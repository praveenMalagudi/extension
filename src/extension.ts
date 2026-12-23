import * as path from "path";
import * as vscode from "vscode";
import { reportOnce } from "./agentMessages";
import { ChangeFlows } from "./changeFlow";
import { ChangeFlowActions, ChangeFlowPanel } from "./changeFlowPanel";
import { ClaudeWatcher } from "./claudeWatcher";
import { CodexWatcher } from "./codexWatcher";
import { CodeAnalysis } from "./codeAnalysis";
import { AgentDecorationProvider } from "./decorations";
import { DependencyIndex } from "./dependencyIndex";
import { FileMaps } from "./fileMap";
import {
  ApplyResult,
  FileAction,
  FileState,
  SessionManager,
  SkippedFile,
} from "./sessionManager";
import { SnapshotManager } from "./snapshotManager";
import { AgentTreeProvider, TreeNode } from "./treeProvider";
import { TurnFlowActions, TurnFlowPanel, TurnRef } from "./turnFlowPanel";
import { TurnTraces } from "./turnTrace";
import { AgentMessageSource, AgentSession } from "./types";
import { getWorkspaceFolder, isProbablyBinary, toAbsolutePath } from "./utils";

/** Old copies are looked for once the window has settled, not while it opens. */
const CLEAN_STORAGE_MS = 30_000;

/** Virtual scheme used to show an empty side in a diff (created/deleted). */
const EMPTY_SCHEME = "agentguard-empty";

export function activate(context: vscode.ExtensionContext): void {
  const snapshots = new SnapshotManager(context);
  const traces = new TurnTraces();
  const maps = new FileMaps(snapshots);
  // Change Flow: the TypeScript analyzer is its own bundle, loaded on first use,
  // and the dependency index is built on first use and kept current after that.
  const storage = context.storageUri ?? context.globalStorageUri;
  const code = new CodeAnalysis(
    path.join(context.extensionUri.fsPath, "out", "analyzer.js"),
  );
  const dependencyIndex = new DependencyIndex(
    path.join(storage.fsPath, "index", "imports.json"),
    code,
  );
  const changeFlows = new ChangeFlows(snapshots, dependencyIndex, code);
  const sessions = new SessionManager(context, snapshots, traces);
  const tree = new AgentTreeProvider(sessions, traces);
  const statusBar = createStatusBar(sessions);
  const flowActions: TurnFlowActions = {
    openDiff: (node, column) => openDiff(sessions, snapshots, node, column),
    openSource: (source) => openSourceMessage(source),
    openChangeFlow: (ref) => openChangeFlow(ref),
  };
  const changeFlowActions: ChangeFlowActions = {
    openDiff: (node, column) => openDiff(sessions, snapshots, node, column),
    openTurnFlow: (ref) => openTurnFlow(ref),
  };
  const openTurnFlow = (ref: TurnRef) =>
    TurnFlowPanel.show(context.extensionUri, sessions, traces, maps, flowActions, ref);
  const openChangeFlow = (ref: TurnRef) =>
    ChangeFlowPanel.show(context.extensionUri, sessions, changeFlows, changeFlowActions, ref);

  context.subscriptions.push(
    sessions,
    dependencyIndex,
    statusBar,
    new AgentDecorationProvider(sessions),
    new ClaudeWatcher(sessions),
    new CodexWatcher(sessions),
    vscode.window.registerTreeDataProvider("agentChangesView", tree),
    // Provides empty content for the "missing" side of created/deleted diffs.
    vscode.workspace.registerTextDocumentContentProvider(EMPTY_SCHEME, {
      provideTextDocumentContent: () => "",
    }),
  );

  // A session may have been active when the window closed; pick up anything
  // that changed while we were not watching.
  if (sessions.getActiveSession()) {
    void sessions
      .reconcile()
      .catch((err) =>
        reportOnce("changes made while the window was closed could not be read", err),
      );
  }
  const cleaning = setTimeout(async () => {
    await sessions.removeOrphans();
    await sessions.cleanStorage();
  }, CLEAN_STORAGE_MS);
  context.subscriptions.push({ dispose: () => clearTimeout(cleaning) });
  // Sessions recorded by versions without token usage: fill it in from the
  // transcripts that still exist.
  void sessions.backfillUsage().catch((err) =>
    console.error("Agent Change Guard: could not backfill token usage", err),
  );

  const register = (
    command: string,
    handler: (...args: unknown[]) => unknown,
  ) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(command, handler),
    );

  register("agentChangeGuard.refresh", () => tree.refresh());

  register("agentChangeGuard.startSession", () =>
    startSession(sessions),
  );

  register("agentChangeGuard.endSession", (node?: unknown) =>
    sessions.endSession(asSession(node)?.id),
  );

  register("agentChangeGuard.createCheckpoint", () =>
    createCheckpoint(sessions),
  );

  register("agentChangeGuard.restoreCheckpoint", async (node?: unknown) =>
    restoreCheckpoint(sessions, asCheckpoint(node)),
  );

  register("agentChangeGuard.openSourceMessage", async (node?: unknown) =>
    openSourceMessage(sourceFromNode(node)),
  );

  register("agentChangeGuard.showTurnFlow", async (node?: unknown) => {
    const ref = turnRefFromNode(node) ?? (await pickTurn(sessions));
    if (ref) {
      openTurnFlow(ref);
    }
  });

  register("agentChangeGuard.showChangeFlow", async (node?: unknown) => {
    const ref = turnRefFromNode(node) ?? (await pickTurn(sessions));
    if (ref) {
      openChangeFlow(ref);
    }
  });

  register("agentChangeGuard.openDiff", async (node?: unknown) =>
    openDiff(
      sessions,
      snapshots,
      asFileNode(node) ?? (await pickFile(sessions)),
    ),
  );

  register("agentChangeGuard.revertFile", async (node?: unknown) =>
    revertFile(
      sessions,
      asFileNode(node) ??
        (await pickFile(sessions, (s) => sessions.canRewind(s))),
    ),
  );

  register("agentChangeGuard.revertSession", async (node?: unknown) =>
    revertSession(
      sessions,
      asSession(node) ??
        (await pickSession(sessions, (s) => sessions.canRewind(s))),
    ),
  );

  register("agentChangeGuard.undoRevert", async () => undoLatest(sessions));

  register("agentChangeGuard.markAccepted", async (node?: unknown) =>
    markAccepted(sessions, asSession(node) ?? (await pickSession(sessions))),
  );

  register("agentChangeGuard.removeSession", async (node?: unknown) =>
    removeSession(sessions, asSession(node) ?? (await pickSession(sessions))),
  );
}

export function deactivate(): void {
  // Subscriptions handle cleanup.
}

// ---- Status bar ------------------------------------------------------------

function createStatusBar(sessions: SessionManager): vscode.StatusBarItem {
  const item = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    50,
  );
  item.command = "workbench.view.extension.agentChangeGuard";
  const update = () => {
    const active = sessions.getActiveSession();
    item.backgroundColor = undefined;
    if (!active) {
      if (sessions.problem === undefined) {
        item.hide();
        return;
      }
      item.text = "$(warning) Changes not tracked";
      item.tooltip = `Agent Change Guard could not start a session: ${sessions.problem}. The next message tries again.`;
      item.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      item.show();
      return;
    }
    const count = active.changedFiles.length;
    const turns = active.checkpoints.length;
    item.text = `$(shield) ${count} change${count === 1 ? "" : "s"}${
      turns > 0 ? ` · ${turns} turn${turns === 1 ? "" : "s"}` : ""
    }`;
    item.tooltip = `Agent Change Guard — recording "${active.title}". Click to open.`;
    item.show();
  };
  sessions.onDidChange(update);
  update();
  return item;
}

// ---- Command implementations ---------------------------------------------

async function startSession(sessions: SessionManager): Promise<void> {
  if (!getWorkspaceFolder()) {
    vscode.window.showErrorMessage(
      "Agent Change Guard needs an open workspace folder.",
    );
    return;
  }
  if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) {
    vscode.window.showWarningMessage(
      "Multi-root workspace detected: only the first folder is tracked.",
    );
  }
  if (sessions.getActiveSession()) {
    vscode.window.showWarningMessage(
      "A session is already active. End it before starting a new one.",
    );
    return;
  }
  const title = await vscode.window.showInputBox({
    title: "Start Agent Session",
    prompt: "Describe what the agent is about to work on",
    placeHolder: "e.g. Fix login refresh issue",
  });
  if (!title) {
    return;
  }
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Snapshotting workspace…" },
    async () => {
      try {
        const session = await sessions.startSession(title.trim());
        vscode.window.showInformationMessage(
          `Started session "${session.title}". Watching for changes.`,
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          `Could not start session: ${(err as Error).message}`,
        );
      }
    },
  );
}

async function createCheckpoint(sessions: SessionManager): Promise<void> {
  const session = sessions.getActiveSession();
  if (!session) {
    vscode.window.showInformationMessage(
      "No active session — start one first.",
    );
    return;
  }
  if (session.pendingFiles.length === 0) {
    vscode.window.showInformationMessage(
      "No changes since the last checkpoint.",
    );
    return;
  }
  const label = await vscode.window.showInputBox({
    title: "Create Checkpoint",
    prompt: "Label for the work since the last checkpoint",
    value: session.currentTurnLabel ?? "",
    placeHolder: "e.g. Added retry logic to the API client",
  });
  if (!label) {
    return;
  }
  const checkpoint = await sessions.createCheckpoint(session, label.trim());
  if (checkpoint) {
    vscode.window.showInformationMessage(
      `Checkpoint "${checkpoint.label}" created (${checkpoint.files.length} files).`,
    );
  } else {
    vscode.window.showInformationMessage(
      "All pending files matched their previous state — nothing to checkpoint.",
    );
  }
}

async function restoreCheckpoint(
  sessions: SessionManager,
  node: Extract<TreeNode, { kind: "checkpoint" }> | undefined,
): Promise<void> {
  if (!node) {
    return;
  }
  const session = sessions.getSession(node.sessionId);
  if (!session) {
    return;
  }
  const { label } = node.checkpoint;
  const plan = sessions.planRestore(session, node.index);
  const confirmed = await confirmPlan(
    `Restore the workspace to the end of "${label}"?`,
    "Files changed since then, by later turns or by a revert, go back to how that turn left them. Other files are kept.",
    plan,
    "Restore",
  );
  if (!confirmed) {
    return;
  }
  const result = await sessions.restoreToCheckpoint(session.id, node.index, plan);
  void reportResult(sessions, session.id, `Restored to "${label}"`, result);
}

// ---- Confirming, reporting and undoing reverts ------------------------------

/** "a.ts, b.ts, c.ts and 4 more" */
function fileList(paths: string[], max = 5): string {
  const shown = paths.slice(0, max).join(", ");
  return paths.length > max ? `${shown} and ${paths.length - max} more` : shown;
}

function fileCount(count: number): string {
  return `${count} file${count === 1 ? "" : "s"}`;
}

/** "demo.mp4 (no earlier copy was stored…); a.ts, b.ts (…)" */
function skippedList(skipped: SkippedFile[]): string {
  const byReason = new Map<string, string[]>();
  for (const { path: p, reason } of skipped) {
    byReason.set(reason, [...(byReason.get(reason) ?? []), p]);
  }
  return [...byReason]
    .map(([reason, paths]) => `${fileList(paths)} (${reason})`)
    .join("; ");
}

/**
 * Say exactly what will happen to the user's files, and ask. False when the
 * user declines, or when there is nothing that can be done.
 */
async function confirmPlan(
  question: string,
  context: string,
  plan: FileAction[],
  button: string,
): Promise<boolean> {
  const writes = plan.filter((a) => a.kind === "write");
  const deletes = plan.filter((a) => a.kind === "delete");
  const kept = plan.flatMap((a) => (a.kind === "keep" ? [a] : []));
  if (writes.length + deletes.length === 0) {
    if (kept.length > 0) {
      vscode.window.showWarningMessage(
        `Nothing was changed. Left as they are: ${skippedList(kept)}.`,
      );
    } else {
      vscode.window.showInformationMessage("There is nothing to change.");
    }
    return false;
  }
  const detail = [context];
  if (writes.length > 0) {
    detail.push(
      `${fileCount(writes.length)} will be put back to an earlier version: ` +
        `${fileList(writes.map((a) => a.path))}. Edits you made to ` +
        `${writes.length === 1 ? "it" : "them"} yourself since then are undone too.`,
    );
  }
  if (deletes.length > 0) {
    detail.push(
      `${fileCount(deletes.length)} did not exist then and will be DELETED ` +
        `(moved to the trash, if there is one): ${fileList(deletes.map((a) => a.path), 15)}.`,
    );
  }
  if (kept.length > 0) {
    detail.push(`Left as they are: ${skippedList(kept)}.`);
  }
  detail.push("You can undo this afterwards.");
  const choice = await vscode.window.showWarningMessage(
    question,
    { modal: true, detail: detail.join("\n\n") },
    button,
  );
  return choice === button;
}

/** Say what was done, name every file that was left alone, and offer Undo. */
async function reportResult(
  sessions: SessionManager,
  sessionId: string,
  what: string,
  result: ApplyResult,
): Promise<void> {
  const { written, deleted, skipped, undoId } = result;
  const parts: string[] = [];
  if (written > 0) {
    parts.push(`${fileCount(written)} put back`);
  }
  if (deleted > 0) {
    parts.push(`${fileCount(deleted)} removed`);
  }
  const buttons = undoId ? ["Undo"] : [];
  const choice =
    skipped.length > 0
      ? await vscode.window.showWarningMessage(
          `${parts.length > 0 ? `${what}: ${parts.join(", ")}` : "Nothing was changed"}. ` +
            `Left as they were: ${skippedList(skipped)}.`,
          ...buttons,
        )
      : await vscode.window.showInformationMessage(
          `${what}${parts.length > 0 ? `: ${parts.join(", ")}` : ""}.`,
          ...buttons,
        );
  if (choice === "Undo" && undoId) {
    try {
      await undoRewind(sessions, sessionId, undoId);
    } catch (err) {
      vscode.window.showErrorMessage(`Undo failed: ${(err as Error).message}`);
    }
  }
}

/** Undo the most recent revert or restore, from the command palette. */
async function undoLatest(sessions: SessionManager): Promise<void> {
  const latest = sessions.latestUndo();
  if (!latest) {
    vscode.window.showInformationMessage(
      "There is no revert or restore to undo.",
    );
    return;
  }
  const { session, point } = latest;
  const choice = await vscode.window.showWarningMessage(
    `Undo the last ${point.kind} in "${session.title}"?`,
    {
      modal: true,
      detail:
        `${fileCount(point.files.length)} will be as before the ${point.kind} ` +
        `of ${new Date(point.createdAt).toLocaleString()}: ` +
        `${fileList(point.files.map((f) => f.path))}.`,
    },
    "Undo",
  );
  if (choice === "Undo") {
    await undoRewind(sessions, session.id, point.id);
  }
}

async function undoRewind(
  sessions: SessionManager,
  sessionId: string,
  undoId: string,
): Promise<void> {
  const point = sessions.getUndo(sessionId, undoId);
  if (!point) {
    vscode.window.showWarningMessage("This can no longer be undone.");
    return;
  }
  const edited = await sessions.editedSince(sessionId, point);
  if (edited.length > 0) {
    const choice = await vscode.window.showWarningMessage(
      `Undo the ${point.kind} and lose newer edits?`,
      {
        modal: true,
        detail:
          `Edited since the ${point.kind}: ${fileList(edited)}. ` +
          `Undoing replaces those edits, and they cannot be brought back.`,
      },
      "Undo Anyway",
    );
    if (choice !== "Undo Anyway") {
      return;
    }
  }
  const { undoId: retry, ...result } = await sessions.undo(sessionId, undoId);
  void reportResult(sessions, sessionId, `The ${point.kind} was undone`, result);
  if (retry) {
    console.error("Agent Change Guard: undo was incomplete", result.skipped);
  }
}

async function openSourceMessage(
  source: AgentMessageSource | undefined,
): Promise<void> {
  if (!source) {
    vscode.window.showInformationMessage(
      "No original agent message link is available for this turn.",
    );
    return;
  }

  const externalUri = sourceExternalUri(source);
  if (externalUri) {
    try {
      const opened = await vscode.env.openExternal(
        vscode.Uri.parse(externalUri),
      );
      if (opened) {
        return;
      }
    } catch {
      // Fall back to the local transcript below.
    }
  }

  await openTranscriptLocation(source);
}

function sourceExternalUri(source: AgentMessageSource): string | undefined {
  if (!source.sessionId) {
    return undefined;
  }
  const id = encodeURIComponent(source.sessionId);
  if (source.agent === "codex") {
    return `codex://threads/${id}`;
  }
  return `${vscode.env.uriScheme}://anthropic.claude-code/open?session=${id}`;
}

async function openTranscriptLocation(
  source: AgentMessageSource,
): Promise<void> {
  try {
    const document = await vscode.workspace.openTextDocument(
      vscode.Uri.file(source.transcriptPath),
    );
    const editor = await vscode.window.showTextDocument(document, {
      preview: true,
    });
    if (source.lineNumber !== undefined && source.lineNumber > 0) {
      const line = Math.min(source.lineNumber - 1, document.lineCount - 1);
      const range = document.lineAt(line).range;
      editor.selection = new vscode.Selection(range.start, range.end);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
    }
  } catch (err) {
    const agent = source.agent === "claude" ? "Claude Code" : "Codex";
    vscode.window.showWarningMessage(
      `Could not open the ${agent} source message: ${(err as Error).message}`,
    );
  }
}

async function openDiff(
  sessions: SessionManager,
  snapshots: SnapshotManager,
  node: Extract<TreeNode, { kind: "file" }> | undefined,
  column?: vscode.ViewColumn,
): Promise<void> {
  if (!node) {
    return;
  }
  const { sessionId, file } = node;
  const emptyUri = vscode.Uri.parse(`${EMPTY_SCHEME}:empty`);
  if (!snapshots.hasSessionData(sessionId)) {
    vscode.window.showWarningMessage(
      `"${file.path}" cannot be compared: this session's stored copies were deleted, which happens when a session is accepted or gets old.`,
    );
    return;
  }

  const session = sessions.getSession(sessionId);
  let left: vscode.Uri;
  let right: vscode.Uri;
  let title: string;

  if (node.checkpointIndex !== undefined) {
    // Turn diff: state at previous checkpoint ↔ state at this checkpoint.
    if (!session) {
      return;
    }
    if (file.status !== "deleted" && !node.blobHash) {
      vscode.window.showWarningMessage(
        `"${file.path}" was too large to store for this checkpoint and cannot be diffed.`,
      );
      return;
    }
    const pre = sessions.resolveStateAt(
      session,
      node.checkpointIndex - 1,
      file.path,
    );
    const preUri = stateUri(snapshots, sessionId, file.path, pre, emptyUri);
    if (!preUri) {
      vscode.window.showWarningMessage(
        `No earlier copy of "${file.path}" was stored (it was too large, or ignored at the time), so it cannot be diffed.`,
      );
      return;
    }
    left = preUri;
    right =
      file.status === "deleted"
        ? emptyUri
        : snapshots.blobUri(sessionId, node.blobHash!);
    title = `${file.path} (turn ${node.checkpointIndex + 1})`;
  } else if (node.pending && session && sessions.wasInTurn(session, file.path)) {
    // In-progress turn: what an earlier turn left ↔ current workspace file. A
    // file no turn has changed yet is still as in the baseline (see below).
    const last = sessions.resolveStateAt(
      session,
      session.checkpoints.length - 1,
      file.path,
    );
    const lastUri = stateUri(snapshots, sessionId, file.path, last, emptyUri);
    if (!lastUri) {
      vscode.window.showWarningMessage(
        `No copy of "${file.path}" from the last turn is stored, so it cannot be diffed.`,
      );
      return;
    }
    left = lastUri;
    right =
      file.status === "deleted"
        ? emptyUri
        : vscode.Uri.file(toAbsolutePath(file.path)!);
    title = `${file.path} (last turn ↔ current)`;
  } else {
    // Cumulative diff: session baseline ↔ current workspace file.
    const workspaceUri = vscode.Uri.file(toAbsolutePath(file.path)!);
    const baselineUri = snapshots.baselineUri(sessionId, file.path);
    if (
      file.status !== "created" &&
      !snapshots.hasBaseline(sessionId, file.path)
    ) {
      vscode.window.showWarningMessage(
        snapshots.startState(sessionId, file.path).kind === "absent"
          ? `"${file.path}" was not there when the session started, so there is nothing to compare it with. Open the turn that created it to see its content.`
          : `No earlier copy of "${file.path}" is stored, so it cannot be diffed.`,
      );
      return;
    }
    if (file.status === "created") {
      left = emptyUri; // no baseline
      right = workspaceUri;
    } else if (file.status === "deleted") {
      left = baselineUri;
      right = emptyUri; // file no longer exists
    } else {
      left = baselineUri;
      right = workspaceUri;
    }
    title = `${file.path} (baseline ↔ current)`;
  }

  // Binary content renders as garbage in the text diff; warn first.
  const checkPath = right.scheme === "file" ? right.fsPath : left.fsPath;
  if (checkPath && (await isProbablyBinary(checkPath))) {
    const choice = await vscode.window.showWarningMessage(
      `"${file.path}" looks like a binary file; the text diff may be unreadable.`,
      "Open Anyway",
    );
    if (choice !== "Open Anyway") {
      return;
    }
  }

  await vscode.commands.executeCommand(
    "vscode.diff",
    left,
    right,
    title,
    column === undefined ? undefined : { viewColumn: column, preview: true },
  );
}

/** URI for a resolved file state, or undefined if it cannot be shown. */
function stateUri(
  snapshots: SnapshotManager,
  sessionId: string,
  relPath: string,
  state: FileState,
  emptyUri: vscode.Uri,
): vscode.Uri | undefined {
  switch (state.kind) {
    case "blob":
      return snapshots.blobUri(sessionId, state.hash);
    case "baseline":
      return snapshots.baselineUri(sessionId, relPath);
    case "absent":
      return emptyUri;
    case "unknown":
      return undefined;
  }
}

async function revertFile(
  sessions: SessionManager,
  node: Extract<TreeNode, { kind: "file" }> | undefined,
): Promise<void> {
  if (!node) {
    return;
  }
  if (node.checkpointIndex !== undefined) {
    vscode.window.showInformationMessage(
      "Checkpoint entries are history — use \"Restore To Checkpoint\" on the checkpoint, or revert the file from the session's change list.",
    );
    return;
  }
  const session = sessions.getSession(node.sessionId);
  if (!session) {
    return;
  }
  const plan = sessions.planRevert(session, [node.file.path]);
  if (
    plan.length > 0 &&
    !(await confirmPlan(
      `Revert "${node.file.path}"?`,
      `It goes back to how it was when the session started (${new Date(session.startedAt).toLocaleString()}).`,
      plan,
      "Revert File",
    ))
  ) {
    return;
  }
  const result = await sessions.revertSingleFile(session.id, node.file, plan);
  void reportResult(sessions, session.id, `Reverted ${node.file.path}`, result);
}

async function revertSession(
  sessions: SessionManager,
  session: AgentSession | undefined,
): Promise<void> {
  if (!session) {
    return;
  }
  const plan = sessions.planRevert(session);
  const confirmed = await confirmPlan(
    `Revert session "${session.title}"?`,
    `Its files go back to how they were when the session started (${new Date(session.startedAt).toLocaleString()}).`,
    plan,
    "Revert Session",
  );
  if (!confirmed) {
    return;
  }
  const result = await sessions.revertSession(session.id, plan);
  void reportResult(sessions, session.id, `Reverted session "${session.title}"`, result);
}

async function markAccepted(
  sessions: SessionManager,
  session: AgentSession | undefined,
): Promise<void> {
  if (!session) {
    return;
  }
  if (session.status === "accepted") {
    vscode.window.showInformationMessage(`"${session.title}" is already accepted.`);
    return;
  }
  const choice = await vscode.window.showWarningMessage(
    `Accept session "${session.title}"?`,
    {
      modal: true,
      detail:
        "Your files stay as they are now. The saved copies and the undo " +
        "history of this session are deleted for good: it can no longer be " +
        "reverted, restored or compared." +
        (session.status === "active" ? " The session also ends." : ""),
    },
    "Accept",
  );
  if (choice !== "Accept") {
    return;
  }
  await sessions.markAccepted(session.id);
  vscode.window.showInformationMessage(
    `Accepted session "${session.title}". Files kept; saved copies deleted.`,
  );
}

async function removeSession(
  sessions: SessionManager,
  session: AgentSession | undefined,
): Promise<void> {
  if (!session) {
    return;
  }
  const confirm = await vscode.window.showWarningMessage(
    `Remove session "${session.title}"? Its snapshot is deleted and its changes can no longer be reverted. Workspace files are not touched.`,
    { modal: true },
    "Remove Session",
  );
  if (confirm !== "Remove Session") {
    return;
  }
  await sessions.removeSession(session.id);
}

// ---- Command-palette pickers ----------------------------------------------

async function pickSession(
  sessions: SessionManager,
  allowed: (session: AgentSession) => boolean = () => true,
): Promise<AgentSession | undefined> {
  const all = sessions.getSessions().filter(allowed);
  if (all.length === 0) {
    vscode.window.showInformationMessage(
      sessions.getSessions().length === 0
        ? "No agent sessions yet."
        : "No session can be reverted: their stored copies were deleted, which happens when a session is accepted or gets old.",
    );
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    all.map((s) => ({
      label: s.title,
      description: `${s.status} · ${s.changedFiles.length} files`,
      session: s,
    })),
    { title: "Select a session" },
  );
  return picked?.session;
}

async function pickFile(
  sessions: SessionManager,
  allowed?: (session: AgentSession) => boolean,
): Promise<Extract<TreeNode, { kind: "file" }> | undefined> {
  const session = await pickSession(sessions, allowed);
  if (!session) {
    return undefined;
  }
  if (session.changedFiles.length === 0) {
    vscode.window.showInformationMessage("This session has no changed files.");
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    session.changedFiles.map((file) => ({
      label: file.path,
      description: file.status,
      file,
    })),
    { title: `Files in "${session.title}"` },
  );
  return picked
    ? { kind: "file", sessionId: session.id, file: picked.file }
    : undefined;
}

async function pickTurn(sessions: SessionManager): Promise<TurnRef | undefined> {
  const session = await pickSession(sessions);
  if (!session) {
    return undefined;
  }
  const items: (vscode.QuickPickItem & { ref: TurnRef })[] =
    session.checkpoints.map((checkpoint, index) => ({
      label: `${index + 1}. ${checkpoint.label}`,
      description: `${checkpoint.files.length} file${checkpoint.files.length === 1 ? "" : "s"}`,
      ref: { sessionId: session.id, checkpointId: checkpoint.id },
    }));
  if (session.status === "active" || session.pendingFiles.length > 0) {
    items.push({
      label: session.currentTurnLabel ?? "Current turn",
      description: "in progress",
      ref: { sessionId: session.id },
    });
  }
  if (items.length === 0) {
    vscode.window.showInformationMessage("This session has no turns yet.");
    return undefined;
  }
  if (items.length === 1) {
    return items[0].ref;
  }
  const picked = await vscode.window.showQuickPick(items.reverse(), {
    title: `Turns in "${session.title}"`,
  });
  return picked?.ref;
}

// ---- Argument coercion ----------------------------------------------------
// Commands may be invoked from a tree node (right-click) or the command
// palette (no argument). These helpers normalise the incoming value.

function asSession(node: unknown): AgentSession | undefined {
  if (
    node &&
    typeof node === "object" &&
    (node as TreeNode).kind === "session"
  ) {
    return (node as Extract<TreeNode, { kind: "session" }>).session;
  }
  return undefined;
}

function asCheckpoint(
  node: unknown,
): Extract<TreeNode, { kind: "checkpoint" }> | undefined {
  if (
    node &&
    typeof node === "object" &&
    (node as TreeNode).kind === "checkpoint"
  ) {
    return node as Extract<TreeNode, { kind: "checkpoint" }>;
  }
  return undefined;
}

function sourceFromNode(node: unknown): AgentMessageSource | undefined {
  if (!node || typeof node !== "object") {
    return undefined;
  }
  const treeNode = node as TreeNode;
  if (treeNode.kind === "checkpoint") {
    return treeNode.checkpoint.source;
  }
  if (treeNode.kind === "pendingGroup") {
    return treeNode.session.currentTurnSource;
  }
  return undefined;
}

/** The turn a tree node belongs to; a session maps to its latest turn. */
function turnRefFromNode(node: unknown): TurnRef | undefined {
  if (!node || typeof node !== "object") {
    return undefined;
  }
  const treeNode = node as TreeNode;
  switch (treeNode.kind) {
    case "checkpoint":
      return {
        sessionId: treeNode.sessionId,
        checkpointId: treeNode.checkpoint.id,
      };
    case "pendingGroup":
      return { sessionId: treeNode.session.id };
    case "session": {
      const { session } = treeNode;
      const latest = session.checkpoints[session.checkpoints.length - 1];
      const pending =
        session.status === "active" || session.pendingFiles.length > 0;
      return {
        sessionId: session.id,
        checkpointId: pending ? undefined : latest?.id,
      };
    }
    default:
      return undefined;
  }
}

function asFileNode(
  node: unknown,
): Extract<TreeNode, { kind: "file" }> | undefined {
  if (
    node &&
    typeof node === "object" &&
    (node as TreeNode).kind === "file"
  ) {
    return node as Extract<TreeNode, { kind: "file" }>;
  }
  return undefined;
}
