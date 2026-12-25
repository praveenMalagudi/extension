import { randomBytes } from "crypto";
import * as vscode from "vscode";
import { TreeNode } from "./nodes";
import { SessionManager } from "./sessionManager";
import { CURRENT, SidebarModels, stepTarget } from "./sidebarModel";
import { SnapshotManager, isFile } from "./snapshotManager";
import type { TurnRef } from "./turnFlowPanel";
import { TurnTraces, walkSteps } from "./turnTrace";
import { AgentMessageSource, AgentSession, TurnStep } from "./types";
import { Question, TextQuestion, Ui, dialogUi, runUndo } from "./ui";
import { toAbsolutePath } from "./utils";

const REFRESH_MS = 200;

/** What the sidebar's buttons do. They ask and report through the given Ui. */
export interface SidebarActions {
  startSession(ui: Ui): Promise<void>;
  endSession(ui: Ui, session: AgentSession): Promise<void>;
  createCheckpoint(ui: Ui): Promise<void>;
  acceptSession(ui: Ui, session: AgentSession): Promise<void>;
  revertSession(ui: Ui, session: AgentSession): Promise<void>;
  undoLatest(ui: Ui, session: AgentSession): Promise<void>;
  removeSession(ui: Ui, session: AgentSession): Promise<void>;
  restoreCheckpoint(
    ui: Ui,
    node: Extract<TreeNode, { kind: "checkpoint" }>,
  ): Promise<void>;
  revertFile(ui: Ui, node: Extract<TreeNode, { kind: "file" }>): Promise<void>;
  openDiff(node: Extract<TreeNode, { kind: "file" }>): Promise<void>;
  /** The diffs of all `nodes` in one tab called `title`. */
  openDiffs(
    ui: Ui,
    title: string,
    nodes: Extract<TreeNode, { kind: "file" }>[],
  ): Promise<void>;
  openSource(source: AgentMessageSource | undefined): Promise<void>;
  openTurnFlow(ref: TurnRef): void;
  openChangeFlow(ref: TurnRef): void;
}

/** A question the page is showing, until it is answered. */
interface OpenQuestion {
  message: { type: "question"; id: number } & Record<string, unknown>;
  answer(value: string | undefined): void;
}

/**
 * The Agent Changes sidebar: one session at a time, its messages newest
 * first, each with the files it changed and the steps the agent took. The
 * page (media/sidebar.js) only draws and says what was clicked. It names
 * things by id, and everything it names is looked up again here.
 */
export class SidebarView
  implements vscode.WebviewViewProvider, vscode.Disposable, Ui
{
  static readonly viewId = "agentChangesView";

  private readonly models: SidebarModels;
  private readonly disposables: vscode.Disposable[] = [];
  private view: vscode.WebviewView | undefined;
  /** The page is loaded. It is thrown away while the view is hidden. */
  private pageReady = false;
  private shownId: string | undefined;
  private activeId: string | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private refreshSeq = 0;
  /** The page has to forget the turn details it was given. */
  private everything = false;
  private question: OpenQuestion | undefined;
  private questionSeq = 0;
  private noticeUndo: (() => Promise<void>) | undefined;
  /** Turn details are read one after the other: transcripts can be large. */
  private detailsRun: Promise<void> = Promise.resolve();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly sessions: SessionManager,
    snapshots: SnapshotManager,
    traces: TurnTraces,
    private readonly actions: SidebarActions,
  ) {
    this.models = new SidebarModels(sessions, snapshots, traces);
    this.disposables.push(sessions.onDidChange(() => this.scheduleRefresh()));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.pageReady = false;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    this.disposables.push(
      view.webview.onDidReceiveMessage((msg) => this.onMessage(msg)),
      view.onDidChangeVisibility(() => {
        if (!view.visible) {
          this.pageReady = false; // A new page says "ready" when it is back.
        }
      }),
      view.onDidDispose(() => {
        if (this.view === view) {
          this.view = undefined;
          this.pageReady = false;
          this.question?.answer(undefined);
        }
      }),
    );
    view.webview.html = this.html(view.webview);
  }

  dispose(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.question?.answer(undefined);
    this.disposables.forEach((d) => d.dispose());
  }

  // ---- Asking and telling --------------------------------------------------

  private get onScreen(): boolean {
    return this.view?.visible === true && this.pageReady;
  }

  /** For commands with a button in the view's title: ask in the view if it is open. */
  ui(): Ui {
    return this.onScreen ? this : dialogUi;
  }

  async confirm(question: Question): Promise<boolean> {
    if (!this.onScreen) {
      return dialogUi.confirm(question);
    }
    const { sheet } = question;
    const answer = await this.ask({
      title: sheet?.title ?? question.title,
      text: sheet?.text ?? question.detail,
      groups: sheet?.groups ?? [],
      note: sheet?.note,
      button: sheet?.button ?? question.button,
      danger: sheet?.danger === true,
    });
    return answer !== undefined;
  }

  async prompt(question: TextQuestion): Promise<string | undefined> {
    if (!this.onScreen) {
      return dialogUi.prompt(question);
    }
    return this.ask({
      title: question.title,
      text: question.prompt,
      note: question.note,
      button: question.button,
      input: { value: question.value ?? "", placeholder: question.placeholder },
    });
  }

  tell(level: "info" | "warning", text: string, undo?: () => Promise<void>): void {
    if (!this.onScreen) {
      dialogUi.tell(level, text, undo);
      return;
    }
    this.noticeUndo = undo;
    this.post({ type: "notice", level, text, undo: undo !== undefined });
  }

  /** One question at a time: a new one cancels the one before. */
  private ask(content: Record<string, unknown>): Promise<string | undefined> {
    this.question?.answer(undefined);
    return new Promise((resolve) => {
      const question: OpenQuestion = {
        message: { type: "question", id: ++this.questionSeq, ...content },
        answer: (value) => {
          if (this.question === question) {
            this.question = undefined;
          }
          resolve(value);
        },
      };
      this.question = question;
      this.view?.show(false); // Give the view the keyboard.
      this.post(question.message);
    });
  }

  // ---- Messages from the page ----------------------------------------------

  private async onMessage(msg: any): Promise<void> {
    try {
      await this.handle(msg);
    } catch (err) {
      console.error("Agent Change Guard: a sidebar action failed", err);
      vscode.window.showErrorMessage(
        `Agent Change Guard: ${(err as Error)?.message ?? String(err)}`,
      );
    }
  }

  private async handle(msg: any): Promise<void> {
    switch (msg?.type) {
      case "ready":
        this.pageReady = true;
        await this.refresh();
        if (this.question) {
          this.post(this.question.message);
        }
        return;
      case "answer":
        if (this.question?.message.id === msg.id) {
          this.question!.answer(typeof msg.value === "string" ? msg.value : undefined);
        }
        return;
      case "undoNotice": {
        const undo = this.noticeUndo;
        this.noticeUndo = undefined;
        if (undo) {
          await runUndo(undo);
        }
        return;
      }
      case "search":
        this.post({
          type: "found",
          q: msg.q,
          hits: this.models.search(String(msg.q)),
        });
        return;
      case "startSession":
        return this.actions.startSession(this);
      case "createCheckpoint":
        return this.actions.createCheckpoint(this);
    }

    // The rest is about a session, which may be gone by now.
    const session = this.sessions.getSession(String(msg?.session));
    if (!session) {
      return this.refresh();
    }
    switch (msg.type) {
      case "select":
        this.shownId = session.id;
        return this.refresh();
      case "endSession":
        return this.actions.endSession(this, session);
      case "acceptSession":
        return this.actions.acceptSession(this, session);
      case "revertSession":
        return this.actions.revertSession(this, session);
      case "undoLatest":
        return this.actions.undoLatest(this, session);
      case "removeSession":
        return this.actions.removeSession(this, session);
      case "details":
        return this.sendDetails(session, String(msg.turn));
      case "turnFlow":
      case "changeFlow": {
        const ref = turnRef(session, String(msg.turn));
        if (!ref) {
          return this.refresh();
        }
        return msg.type === "turnFlow"
          ? this.actions.openTurnFlow(ref)
          : this.actions.openChangeFlow(ref);
      }
      case "openSource":
        return this.actions.openSource(
          msg.turn === CURRENT
            ? session.currentTurnSource
            : session.checkpoints.find((c) => c.id === msg.turn)?.source,
        );
      case "restore": {
        const index = session.checkpoints.findIndex((c) => c.id === msg.turn);
        if (index < 0) {
          return this.refresh();
        }
        return this.actions.restoreCheckpoint(this, {
          kind: "checkpoint",
          sessionId: session.id,
          index,
          checkpoint: session.checkpoints[index],
        });
      }
      case "openDiffs": {
        const turn = String(msg.turn);
        const index = session.checkpoints.findIndex((c) => c.id === turn);
        const checkpoint = session.checkpoints[index];
        if (!checkpoint && turn !== CURRENT) {
          return this.refresh();
        }
        const n = checkpoint ? index + 1 : session.checkpoints.length + 1;
        const label = checkpoint
          ? checkpoint.label
          : (session.currentTurnLabel ?? "Current turn");
        return this.actions.openDiffs(
          this,
          `Message ${n}: ${label}`,
          (checkpoint?.files ?? session.pendingFiles).flatMap(
            (f) => fileNode(session, turn, f.path) ?? [],
          ),
        );
      }
      case "openDiff":
      case "revertFile": {
        const node = fileNode(session, msg.turn, String(msg.path));
        if (!node) {
          return this.refresh();
        }
        return msg.type === "openDiff"
          ? this.actions.openDiff(node)
          : this.actions.revertFile(this, node);
      }
      case "openStep":
        return this.openStep(session, String(msg.turn), String(msg.step));
    }
  }

  /** The turn diff of a file the step changed, else the file it read. */
  private async openStep(
    session: AgentSession,
    turn: string,
    stepId: string,
  ): Promise<void> {
    const trace = await this.models.traceOf(session, turn);
    let step: TurnStep | undefined;
    walkSteps(trace?.steps ?? [], (s) => {
      if (s.id === stepId) {
        step ??= s;
      }
    });
    const changed =
      session.checkpoints.find((c) => c.id === turn)?.files ??
      session.pendingFiles;
    const target = step && stepTarget(step, changed);
    if (!target) {
      return;
    }
    if (target.opens === "diff") {
      const node = fileNode(session, turn, target.path);
      return node && this.actions.openDiff(node);
    }
    const abs = toAbsolutePath(target.path);
    if (!abs || !isFile(abs)) {
      vscode.window.showInformationMessage(`"${target.path}" no longer exists.`);
      return;
    }
    await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(abs));
  }

  private sendDetails(session: AgentSession, turn: string): Promise<void> {
    const run = this.detailsRun.then(async () => {
      if (!this.onScreen) {
        return; // The next page asks again.
      }
      const details = await this.models.details(session, turn);
      if (details) {
        this.post({ type: "details", turn, details });
      }
    });
    this.detailsRun = run.catch(() => undefined);
    return run;
  }

  // ---- Drawing -------------------------------------------------------------

  private scheduleRefresh(): void {
    if (!this.onScreen) {
      return;
    }
    // Not pushed back by later changes: an agent at work never stops making them.
    this.refreshTimer ??= setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, REFRESH_MS);
  }

  /** `everything` also reads again what the page has already been given. */
  async refresh(everything = false): Promise<void> {
    if (!this.onScreen) {
      return;
    }
    this.everything ||= everything;
    // A session that starts is the one to look at.
    const active = this.sessions.getActiveSession()?.id;
    if (active && active !== this.activeId) {
      this.shownId = active;
    }
    this.activeId = active;

    const seq = ++this.refreshSeq;
    let message: Record<string, unknown>;
    try {
      const model = await this.models.build(this.shownId, autoStarts());
      message = { type: "render", model };
    } catch (err) {
      console.error("Agent Change Guard: could not build the sidebar", err);
      message = {
        type: "failed",
        text: (err as Error)?.message ?? String(err),
      };
    }
    if (seq === this.refreshSeq) {
      this.post({ ...message, everything: this.everything });
      this.everything = false;
    }
  }

  private post(message: unknown): void {
    void this.view?.webview.postMessage(message);
  }

  private html(webview: vscode.Webview): string {
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    const script = webview.asWebviewUri(vscode.Uri.joinPath(media, "sidebar.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(media, "sidebar.css"));
    const nonce = randomBytes(16).toString("hex");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<title>Agent Changes</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }
}

function autoStarts(): boolean {
  const config = vscode.workspace.getConfiguration("agentChangeGuard");
  return (
    config.get<boolean>("claudeCode.autoStartSession", true) ||
    config.get<boolean>("codex.autoStartSession", true)
  );
}

function turnRef(session: AgentSession, turn: string): TurnRef | undefined {
  if (turn === CURRENT) {
    return { sessionId: session.id };
  }
  return session.checkpoints.some((c) => c.id === turn)
    ? { sessionId: session.id, checkpointId: turn }
    : undefined;
}

/**
 * The file the page names: in a checkpoint, in what is not in one yet
 * (CURRENT), or, without a turn, in the session's list of all changes.
 */
function fileNode(
  session: AgentSession,
  turn: unknown,
  relPath: string,
): Extract<TreeNode, { kind: "file" }> | undefined {
  const sessionId = session.id;
  if (turn === undefined || turn === CURRENT) {
    const pending = turn === CURRENT;
    const file = (pending ? session.pendingFiles : session.changedFiles).find(
      (f) => f.path === relPath,
    );
    return file && { kind: "file", sessionId, file, ...(pending ? { pending } : {}) };
  }
  const index = session.checkpoints.findIndex((c) => c.id === turn);
  const file = session.checkpoints[index]?.files.find((f) => f.path === relPath);
  return (
    file && {
      kind: "file",
      sessionId,
      file: { path: file.path, status: file.status },
      checkpointIndex: index,
      blobHash: file.blobHash,
    }
  );
}
