import { randomBytes } from "crypto";
import * as fsp from "fs/promises";
import * as vscode from "vscode";
import { ChangeFlows, ChangedFile, TurnMeta } from "./changeFlow";
import { ChangeFlowModel, TurnOption } from "./changeFlowTypes";
import { SessionManager } from "./sessionManager";
import { TreeNode } from "./treeProvider";
import type { TurnRef } from "./turnFlowPanel";
import { AgentSession } from "./types";
import { toAbsolutePath } from "./utils";

const REFRESH_MS = 800;

/** Editor actions the panel delegates back to the extension. */
export interface ChangeFlowActions {
  openDiff(
    node: Extract<TreeNode, { kind: "file" }>,
    column: vscode.ViewColumn,
  ): Promise<void>;
  openTurnFlow(ref: TurnRef): void;
}

/**
 * The Change Flow webview: one message's changes drawn as a graph of the
 * files it changed and the files connected to them. A single panel is reused;
 * it follows the in-progress message live and keeps showing it once it
 * becomes a checkpoint.
 */
export class ChangeFlowPanel {
  static readonly viewType = "agentChangeGuard.changeFlow";
  private static current: ChangeFlowPanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private ref: TurnRef;
  private model: ChangeFlowModel | undefined;
  private refreshSeq = 0;
  private refreshTimer: NodeJS.Timeout | undefined;
  private building = false;
  private buildAgain = false;
  private disposed = false;

  static show(
    extensionUri: vscode.Uri,
    sessions: SessionManager,
    flows: ChangeFlows,
    actions: ChangeFlowActions,
    ref: TurnRef,
  ): void {
    const existing = ChangeFlowPanel.current;
    if (existing) {
      existing.setTurn(ref);
      existing.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      ChangeFlowPanel.viewType,
      "Change Flow",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media")],
        retainContextWhenHidden: true,
      },
    );
    ChangeFlowPanel.current = new ChangeFlowPanel(panel, extensionUri, sessions, flows, actions, ref);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly sessions: SessionManager,
    private readonly flows: ChangeFlows,
    private readonly actions: ChangeFlowActions,
    ref: TurnRef,
  ) {
    this.ref = ref;
    panel.iconPath = vscode.Uri.joinPath(extensionUri, "media", "icon.png");
    panel.webview.html = this.html();
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg)),
      sessions.onDidChange(() => this.scheduleRefresh()),
    );
  }

  private setTurn(ref: TurnRef): void {
    this.ref = ref;
    void this.refresh();
  }

  // ---- Webview messages ----------------------------------------------------

  private onMessage(msg: any): void {
    switch (msg?.type) {
      case "ready":
        void this.refresh();
        return;
      case "navigate":
        this.navigate(msg.delta === -1 ? -1 : 1);
        return;
      case "selectTurn": {
        const resolved = this.resolve();
        if (resolved) {
          this.setTurn({
            sessionId: resolved.session.id,
            checkpointId: typeof msg.id === "string" ? msg.id : undefined,
          });
        }
        return;
      }
      case "details":
        void this.sendDetails(String(msg.path));
        return;
      case "openDiff":
        void this.openDiff(String(msg.path));
        return;
      case "openFile":
        void this.openFile(String(msg.path));
        return;
      case "openTurnFlow": {
        const resolved = this.resolve();
        if (resolved) {
          this.actions.openTurnFlow({
            sessionId: resolved.session.id,
            checkpointId: resolved.checkpoint?.id,
          });
        }
        return;
      }
      case "reindex":
        this.flows.resetIndex();
        void this.refresh();
        return;
    }
  }

  private navigate(delta: -1 | 1): void {
    const resolved = this.resolve();
    if (!resolved) {
      return;
    }
    const { session, index } = resolved;
    const target = index + delta;
    if (target < 0 || target > lastIndex(session)) {
      return;
    }
    this.setTurn({ sessionId: session.id, checkpointId: session.checkpoints[target]?.id });
  }

  private async openDiff(relPath: string): Promise<void> {
    const resolved = this.resolve();
    if (!resolved || !this.isChanged(relPath)) {
      return;
    }
    const { session, checkpoint, index } = resolved;
    let node: Extract<TreeNode, { kind: "file" }> | undefined;
    if (checkpoint) {
      const file = checkpoint.files.find((f) => f.path === relPath);
      node = file && {
        kind: "file",
        sessionId: session.id,
        file: { path: file.path, status: file.status },
        checkpointIndex: index,
        blobHash: file.blobHash,
      };
    } else {
      const file = session.pendingFiles.find((f) => f.path === relPath);
      node = file && { kind: "file", sessionId: session.id, file, pending: true };
    }
    if (node) {
      await this.actions.openDiff(node, this.editorColumn());
    }
  }

  private async openFile(relPath: string): Promise<void> {
    // Only files the graph shows may be opened.
    if (!this.model?.nodes.some((n) => n.id === relPath)) {
      return;
    }
    const abs = toAbsolutePath(relPath);
    try {
      if (!abs || !(await fsp.stat(abs)).isFile()) {
        throw new Error();
      }
    } catch {
      vscode.window.showInformationMessage(`"${relPath}" no longer exists.`);
      return;
    }
    await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(abs), {
      viewColumn: this.editorColumn(),
      preview: true,
    });
  }

  private isChanged(relPath: string): boolean {
    return this.model?.nodes.some((n) => n.id === relPath && n.role === "changed") === true;
  }

  private async sendDetails(relPath: string): Promise<void> {
    const resolved = this.resolve();
    const model = this.model;
    if (!resolved || !model || !this.isChanged(relPath)) {
      return;
    }
    const { session, checkpoint, index } = resolved;
    if (model.key !== turnKey(session, checkpoint)) {
      return; // Another message was chosen; its graph is on the way.
    }
    let message: Record<string, unknown>;
    try {
      const details = await this.flows.details(
        session,
        checkpoint ? index : undefined,
        changedFiles(session, checkpoint),
        relPath,
      );
      message = { type: "details", key: model.key, path: relPath, details };
    } catch (err) {
      console.error("Agent Change Guard: could not read a file's changes", err);
      message = { type: "details", key: model.key, path: relPath, error: (err as Error)?.message ?? String(err) };
    }
    if (!this.disposed) {
      void this.panel.webview.postMessage(message);
    }
  }

  /** Open editors next to the panel rather than on top of it. */
  private editorColumn(): vscode.ViewColumn {
    return this.panel.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
  }

  // ---- Refresh -------------------------------------------------------------

  /** At most one rebuild per interval while the session keeps changing. */
  private scheduleRefresh(): void {
    if (this.refreshTimer) {
      return;
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, REFRESH_MS);
  }

  private async refresh(): Promise<void> {
    if (this.building) {
      this.buildAgain = true;
      return;
    }
    this.building = true;
    try {
      do {
        this.buildAgain = false;
        await this.buildAndSend();
      } while (this.buildAgain && !this.disposed);
    } finally {
      this.building = false;
    }
  }

  private async buildAndSend(): Promise<void> {
    const seq = ++this.refreshSeq;
    const resolved = this.resolve();
    if (!resolved) {
      this.model = undefined;
      void this.panel.webview.postMessage({ type: "render", model: null });
      return;
    }
    const { session, checkpoint, index } = resolved;
    const turns = turnOptions(session, checkpoint);
    const label = checkpoint ? checkpoint.label : (session.currentTurnLabel ?? "Current message");
    const live = !checkpoint && session.status === "active";
    const meta: TurnMeta = {
      key: turnKey(session, checkpoint),
      sessionTitle: session.title,
      agent: checkpoint?.source?.agent ?? session.currentTurnSource?.agent ?? session.agent,
      position: checkpoint
        ? `Message ${index + 1} of ${turns.length}`
        : live
          ? "Current message"
          : "Uncheckpointed changes",
      label,
      prompt: label,
      time: checkpoint?.createdAt ?? session.startedAt,
      live,
      hasPrev: index > 0,
      hasNext: index < lastIndex(session),
      turns,
    };
    try {
      const model = await this.flows.build(
        session,
        checkpoint ? index : undefined,
        changedFiles(session, checkpoint),
        meta,
        (done, total) => {
          if (!this.disposed) {
            void this.panel.webview.postMessage({ type: "progress", key: meta.key, done, total });
          }
        },
      );
      if (seq !== this.refreshSeq || this.disposed) {
        return; // A newer refresh started meanwhile.
      }
      this.model = model;
      this.panel.title = `Change Flow · ${truncate(label, 40)}`;
      void this.panel.webview.postMessage({ type: "render", model });
    } catch (err) {
      console.error("Agent Change Guard: could not build the change flow", err);
      if (!this.disposed) {
        void this.panel.webview.postMessage({
          type: "render",
          model: null,
          error: (err as Error)?.message ?? String(err),
        });
      }
    }
  }

  /** The session and message the panel shows. */
  private resolve():
    | { session: AgentSession; index: number; checkpoint?: AgentSession["checkpoints"][number] }
    | undefined {
    const session = this.sessions.getSession(this.ref.sessionId);
    if (!session) {
      return undefined;
    }
    if (this.ref.checkpointId) {
      const index = session.checkpoints.findIndex((c) => c.id === this.ref.checkpointId);
      if (index === -1) {
        return undefined;
      }
      return { session, index, checkpoint: session.checkpoints[index] };
    }
    const hasPending = session.status === "active" || session.pendingFiles.length > 0;
    if (!hasPending && session.checkpoints.length > 0) {
      // The message we were following has been closed into a checkpoint.
      const index = session.checkpoints.length - 1;
      this.ref = { sessionId: session.id, checkpointId: session.checkpoints[index].id };
      return { session, index, checkpoint: session.checkpoints[index] };
    }
    return { session, index: session.checkpoints.length };
  }

  private html(): string {
    const webview = this.panel.webview;
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    const uri = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name));
    const nonce = randomBytes(16).toString("hex");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri("turnFlow.css")}">
<link rel="stylesheet" href="${uri("changeFlow.css")}">
<title>Change Flow</title>
</head>
<body>
<main id="app" class="app cf-app"></main>
<script nonce="${nonce}" src="${uri("changeFlow.js")}"></script>
</body>
</html>`;
  }

  private dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    ChangeFlowPanel.current = undefined;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.disposables.forEach((d) => d.dispose());
    this.panel.dispose();
  }
}

/** Identifies the message a model was built for. */
function turnKey(
  session: AgentSession,
  checkpoint: AgentSession["checkpoints"][number] | undefined,
): string {
  return `${session.id}:${checkpoint?.id ?? "pending"}`;
}

/** The files a message changed, from the checkpoint (or the pending list). */
function changedFiles(
  session: AgentSession,
  checkpoint: AgentSession["checkpoints"][number] | undefined,
): ChangedFile[] {
  return checkpoint
    ? checkpoint.files.map((f) => ({
        path: f.path,
        status: f.status,
        canDiff: f.status === "deleted" || f.blobHash !== undefined,
      }))
    : session.pendingFiles.map((f) => ({ path: f.path, status: f.status, canDiff: true }));
}

function turnOptions(
  session: AgentSession,
  current: AgentSession["checkpoints"][number] | undefined,
): TurnOption[] {
  const out: TurnOption[] = session.checkpoints.map((c) => ({
    id: c.id,
    label: c.label,
    files: c.files.length,
    current: c.id === current?.id,
  }));
  if (session.status === "active" || session.pendingFiles.length > 0) {
    out.push({
      label: session.currentTurnLabel ?? "Current message",
      files: session.pendingFiles.length,
      current: current === undefined,
    });
  }
  return out;
}

/** Index of the last navigable message: the in-progress one counts when present. */
function lastIndex(session: AgentSession): number {
  const hasPending = session.status === "active" || session.pendingFiles.length > 0;
  return session.checkpoints.length - (hasPending ? 0 : 1);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
