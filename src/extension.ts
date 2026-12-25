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
import { TreeNode } from "./nodes";
import {
  ApplyResult,
  FileAction,
  FileState,
  SessionManager,
  SkippedFile,
} from "./sessionManager";
import { SidebarActions, SidebarView } from "./sidebarView";
import { SnapshotManager, isFile } from "./snapshotManager";
import { StoredCopies } from "./storedCopies";
import { TurnFlowActions, TurnFlowPanel, TurnRef } from "./turnFlowPanel";
import { TurnTraces } from "./turnTrace";
import { AgentMessageSource, AgentSession, UndoPoint } from "./types";
import { QuestionGroup, Ui, dialogUi } from "./ui";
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
  const copies = new StoredCopies(sessions, snapshots);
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
  const sidebarActions: SidebarActions = {
    startSession: (ui) => startSession(sessions, ui),
    endSession: (ui, session) => endSession(sessions, ui, session),
    createCheckpoint: (ui) => createCheckpoint(sessions, ui),
    acceptSession: (ui, session) => markAccepted(sessions, ui, session),
    revertSession: (ui, session) => revertSession(sessions, ui, session),
    undoLatest: (ui, session) => undoLatest(sessions, ui, session),
    removeSession: (ui, session) => removeSession(sessions, ui, session),
    restoreCheckpoint: (ui, node) => restoreCheckpoint(sessions, ui, node),
    revertFile: (ui, node) => revertFile(sessions, ui, node),
    openDiff: (node) => openDiff(sessions, snapshots, node),
    openDiffs: (ui, title, nodes) =>
      openDiffs(sessions, snapshots, copies, ui, title, nodes),
    openSource: (source) => openSourceMessage(source),
    openTurnFlow,
    openChangeFlow,
  };
  const sidebar = new SidebarView(
    context.extensionUri,
    sessions,
    snapshots,
    traces,
    sidebarActions,
  );

  context.subscriptions.push(
    sessions,
    dependencyIndex,
    statusBar,
    new AgentDecorationProvider(sessions),
    new ClaudeWatcher(sessions),
    new CodexWatcher(sessions),
    sidebar,
    vscode.window.registerWebviewViewProvider(SidebarView.viewId, sidebar),
    // Provides empty content for the "missing" side of created/deleted diffs.
    vscode.workspace.registerTextDocumentContentProvider(EMPTY_SCHEME, {
      provideTextDocumentContent: () => "",
    }),
    vscode.workspace.registerTextDocumentContentProvider(
      StoredCopies.scheme,
      copies,
    ),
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

  register("agentChangeGuard.refresh", () => sidebar.refresh(true));

  // These two have a button in the view's title, so the view asks if it is open.
  register("agentChangeGuard.startSession", () =>
    startSession(sessions, sidebar.ui()),
  );

  register("agentChangeGuard.endSession", (node?: unknown) =>
    sessions.endSession(asSession(node)?.id),
  );

  register("agentChangeGuard.createCheckpoint", () =>
    createCheckpoint(sessions, sidebar.ui()),
  );

  register("agentChangeGuard.restoreCheckpoint", async (node?: unknown) =>
    restoreCheckpoint(sessions, dialogUi, asCheckpoint(node)),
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
      dialogUi,
      asFileNode(node) ??
        (await pickFile(sessions, (s) => sessions.canRewind(s))),
    ),
  );

  register("agentChangeGuard.revertSession", async (node?: unknown) =>
    revertSession(
      sessions,
      dialogUi,
      asSession(node) ??
        (await pickSession(sessions, (s) => sessions.canRewind(s))),
    ),
  );

  register("agentChangeGuard.undoRevert", async () =>
    undoLatest(sessions, dialogUi),
  );

  register("agentChangeGuard.markAccepted", async (node?: unknown) =>
    markAccepted(
      sessions,
      dialogUi,
      asSession(node) ?? (await pickSession(sessions)),
    ),
  );

  register("agentChangeGuard.removeSession", async (node?: unknown) =>
    removeSession(
      sessions,
      dialogUi,
      asSession(node) ?? (await pickSession(sessions)),
    ),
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

async function startSession(sessions: SessionManager, ui: Ui): Promise<void> {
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
  const active = sessions.getActiveSession();
  if (active) {
    const end = await ui.confirm({
      title: "A session is already active",
      detail:
        `End "${active.title}" before you start a new one. Its changes stay ` +
        "listed, and you can still revert them.",
      button: "End Session",
      sheet: { button: "End session" },
    });
    if (end) {
      await endSession(sessions, ui, active);
    }
    return;
  }
  const title = await ui.prompt({
    title: "Start agent session",
    prompt: "Describe what the agent is about to work on",
    placeholder: "e.g. Fix login refresh issue",
    button: "Start",
    note: "The project is copied first, which can take a moment.",
  });
  if (!title?.trim()) {
    return;
  }
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Snapshotting workspace…" },
    async () => {
      try {
        const session = await sessions.startSession(title.trim());
        ui.tell(
          "info",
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

async function endSession(
  sessions: SessionManager,
  ui: Ui,
  session: AgentSession,
): Promise<void> {
  await sessions.endSession(session.id);
  ui.tell("info", `Ended session "${session.title}".`);
}

async function createCheckpoint(sessions: SessionManager, ui: Ui): Promise<void> {
  const session = sessions.getActiveSession();
  if (!session) {
    ui.tell("info", "No active session — start one first.");
    return;
  }
  if (session.pendingFiles.length === 0) {
    ui.tell("info", "No changes since the last checkpoint.");
    return;
  }
  const label = await ui.prompt({
    title: "Create checkpoint",
    prompt: "Label for the work since the last checkpoint",
    value: session.currentTurnLabel ?? "",
    placeholder: "e.g. Added retry logic to the API client",
    button: "Create",
  });
  if (!label?.trim()) {
    return;
  }
  const checkpoint = await sessions.createCheckpoint(session, label.trim());
  ui.tell(
    "info",
    checkpoint
      ? `Checkpoint "${checkpoint.label}" created (${fileCount(checkpoint.files.length)}).`
      : "All pending files matched their previous state — nothing to checkpoint.",
  );
}

async function restoreCheckpoint(
  sessions: SessionManager,
  ui: Ui,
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
  const plan = await confirmPlan(
    ui,
    {
      title: `Restore the workspace to the end of "${label}"?`,
      context:
        "Files changed since then, by later turns or by a revert, go back to how that turn left them. Other files are kept.",
      button: "Restore",
      sheet: {
        title: `Restore to the end of message ${node.index + 1}?`,
        text: `Files changed since then, by later messages or by a revert, go back to how “${label}” left them. Other files are kept.`,
      },
    },
    () => sessions.planRestore(session, node.index),
  );
  if (!plan) {
    return;
  }
  const result = await sessions.restoreToCheckpoint(session.id, node.index, plan);
  reportResult(sessions, ui, session.id, `Restored to "${label}"`, result);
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

interface PlanQuestion {
  title: string;
  /** What the files go back to. */
  context: string;
  button: string;
  /** The sidebar's wording, where it differs. */
  sheet?: { title?: string; text?: string; button?: string };
}

/**
 * Say exactly what will happen to the user's files, and ask. Returns what was
 * agreed to: undefined when the user declines, or when there is nothing that
 * can be done. Files can change while the question is open; if that changes
 * what would happen, it is asked again.
 */
async function confirmPlan(
  ui: Ui,
  question: PlanQuestion,
  makePlan: () => FileAction[],
): Promise<FileAction[] | undefined> {
  let changed = "";
  for (;;) {
    const plan = makePlan();
    const writes = plan.filter((a) => a.kind === "write").map((a) => a.path);
    const deletes = plan.filter((a) => a.kind === "delete").map((a) => a.path);
    const kept = plan.flatMap((a) => (a.kind === "keep" ? [a] : []));
    if (writes.length + deletes.length === 0) {
      if (kept.length > 0) {
        ui.tell(
          "warning",
          `Nothing was changed. Left as they are: ${skippedList(kept)}.`,
        );
      } else {
        ui.tell("info", "There is nothing to change.");
      }
      return undefined;
    }
    const detail = [changed + question.context];
    const groups: QuestionGroup[] = [];
    if (writes.length > 0) {
      detail.push(
        `${fileCount(writes.length)} will be put back to an earlier version: ` +
          `${fileList(writes)}. Edits you made to ` +
          `${writes.length === 1 ? "it" : "them"} yourself since then are undone too.`,
      );
      groups.push({
        kind: "write",
        title: `${fileCount(writes.length)} put back to an earlier version`,
        lines: writes,
      });
    }
    if (deletes.length > 0) {
      detail.push(
        `${fileCount(deletes.length)} did not exist then and will be DELETED ` +
          `(moved to the trash, if there is one): ${fileList(deletes, 15)}.`,
      );
      groups.push({
        kind: "delete",
        title: `${fileCount(deletes.length)} deleted (moved to the trash, if there is one)`,
        lines: deletes,
      });
    }
    if (kept.length > 0) {
      detail.push(`Left as they are: ${skippedList(kept)}.`);
      groups.push({
        kind: "keep",
        title: `${fileCount(kept.length)} left as ${kept.length === 1 ? "it is" : "they are"}`,
        lines: kept.map((a) => `${a.path}: ${a.reason}`),
      });
    }
    detail.push("You can undo this afterwards.");
    const { title, text, button } = question.sheet ?? {};
    const agreed = await ui.confirm({
      title: question.title,
      detail: detail.join("\n\n"),
      button: question.button,
      sheet: {
        title,
        text: changed + (text ?? question.context),
        groups,
        note:
          (writes.length > 0
            ? "Edits you made to these files yourself since then are undone too. "
            : "") + "You can undo this afterwards.",
        button,
        danger: true,
      },
    });
    if (!agreed) {
      return undefined;
    }
    if (JSON.stringify(makePlan()) === JSON.stringify(plan)) {
      return plan;
    }
    changed = "Files changed while this was open, so please check again. ";
  }
}

/** Say what was done, name every file that was left alone, and offer Undo. */
function reportResult(
  sessions: SessionManager,
  ui: Ui,
  sessionId: string,
  what: string,
  result: ApplyResult,
): void {
  const { written, deleted, skipped, undoId } = result;
  const parts: string[] = [];
  if (written > 0) {
    parts.push(`${fileCount(written)} put back`);
  }
  if (deleted > 0) {
    parts.push(`${fileCount(deleted)} removed`);
  }
  const undo = undoId
    ? () => undoRewind(sessions, ui, sessionId, undoId)
    : undefined;
  if (skipped.length > 0) {
    ui.tell(
      "warning",
      `${parts.length > 0 ? `${what}: ${parts.join(", ")}` : "Nothing was changed"}. ` +
        `Left as they were: ${skippedList(skipped)}.`,
      undo,
    );
  } else {
    ui.tell("info", `${what}${parts.length > 0 ? `: ${parts.join(", ")}` : ""}.`, undo);
  }
}

/** Undo the most recent revert or restore, of `of` or of any session. */
async function undoLatest(
  sessions: SessionManager,
  ui: Ui,
  of?: AgentSession,
): Promise<void> {
  const latest = of ? lastUndoOf(of) : sessions.latestUndo();
  if (!latest) {
    ui.tell("info", "There is no revert or restore to undo.");
    return;
  }
  const { session, point } = latest;
  const agreed = await ui.confirm({
    title: `Undo the last ${point.kind} in "${session.title}"?`,
    detail:
      `${fileCount(point.files.length)} will be as before the ${point.kind} ` +
      `of ${new Date(point.createdAt).toLocaleString()}: ` +
      `${fileList(point.files.map((f) => f.path))}.`,
    button: "Undo",
    sheet: { title: `Undo the last ${point.kind}?` },
  });
  if (agreed) {
    await undoRewind(sessions, ui, session.id, point.id);
  }
}

function lastUndoOf(
  session: AgentSession,
): { session: AgentSession; point: UndoPoint } | undefined {
  const point = session.undos?.[session.undos.length - 1];
  return point && { session, point };
}

async function undoRewind(
  sessions: SessionManager,
  ui: Ui,
  sessionId: string,
  undoId: string,
): Promise<void> {
  const point = sessions.getUndo(sessionId, undoId);
  if (!point) {
    ui.tell("warning", "This can no longer be undone.");
    return;
  }
  const edited = await sessions.editedSince(sessionId, point);
  if (edited.length > 0) {
    const agreed = await ui.confirm({
      title: `Undo the ${point.kind} and lose newer edits?`,
      detail:
        `Edited since the ${point.kind}: ${fileList(edited)}. ` +
        `Undoing replaces those edits, and they cannot be brought back.`,
      button: "Undo Anyway",
      sheet: { button: "Undo anyway", danger: true },
    });
    if (!agreed) {
      return;
    }
  }
  const { undoId: retry, ...result } = await sessions.undo(sessionId, undoId);
  reportResult(sessions, ui, sessionId, `The ${point.kind} was undone`, result);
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

/** One side of a diff: a stored copy, nothing, or the file as it is now. */
type DiffSide = Exclude<FileState, { kind: "unknown" }> | { kind: "now" };

/** What a diff of a file compares, or why there is none (`short`: in a list). */
type Comparison =
  | { left: DiffSide; right: DiffSide; title: string }
  | { problem: string; short: string };

function compare(
  sessions: SessionManager,
  snapshots: SnapshotManager,
  node: Extract<TreeNode, { kind: "file" }>,
): Comparison | undefined {
  const { sessionId, file } = node;
  if (!snapshots.hasSessionData(sessionId)) {
    return {
      problem: `"${file.path}" cannot be compared: this session's stored copies were deleted, which happens when a session is accepted or gets old.`,
      short: "stored copies deleted",
    };
  }

  const session = sessions.getSession(sessionId);
  const now: DiffSide =
    file.status === "deleted" ? { kind: "absent" } : { kind: "now" };

  if (node.checkpointIndex !== undefined) {
    // Turn diff: state at previous checkpoint ↔ state at this checkpoint.
    if (!session) {
      return undefined;
    }
    if (file.status !== "deleted" && !node.blobHash) {
      return {
        problem: `"${file.path}" was too large to store for this checkpoint and cannot be diffed.`,
        short: "too large to store",
      };
    }
    const left = sessions.resolveStateAt(
      session,
      node.checkpointIndex - 1,
      file.path,
    );
    if (left.kind === "unknown") {
      return {
        problem: `No earlier copy of "${file.path}" was stored (it was too large, or ignored at the time), so it cannot be diffed.`,
        short: "no earlier copy",
      };
    }
    return {
      left,
      right:
        file.status === "deleted"
          ? { kind: "absent" }
          : { kind: "blob", hash: node.blobHash! },
      title: `${file.path} (turn ${node.checkpointIndex + 1})`,
    };
  }

  if (node.pending && session && sessions.wasInTurn(session, file.path)) {
    // In-progress turn: what an earlier turn left ↔ current workspace file. A
    // file no turn has changed yet is still as in the baseline (see below).
    const left = sessions.resolveStateAt(
      session,
      session.checkpoints.length - 1,
      file.path,
    );
    if (left.kind === "unknown") {
      return {
        problem: `No copy of "${file.path}" from the last turn is stored, so it cannot be diffed.`,
        short: "no earlier copy",
      };
    }
    return { left, right: now, title: `${file.path} (last turn ↔ current)` };
  }

  // Cumulative diff: session baseline ↔ current workspace file.
  if (
    file.status !== "created" &&
    !snapshots.hasBaseline(sessionId, file.path)
  ) {
    return {
      problem:
        snapshots.startState(sessionId, file.path).kind === "absent"
          ? `"${file.path}" was not there when the session started, so there is nothing to compare it with. Open the turn that created it to see its content.`
          : `No earlier copy of "${file.path}" is stored, so it cannot be diffed.`,
      short: "no earlier copy",
    };
  }
  return {
    left: file.status === "created" ? { kind: "absent" } : { kind: "baseline" },
    right: now,
    title: `${file.path} (baseline ↔ current)`,
  };
}

/** Where a side's content is on disk. Undefined for an empty side. */
function sidePath(
  snapshots: SnapshotManager,
  sessionId: string,
  relPath: string,
  side: DiffSide,
): string | undefined {
  switch (side.kind) {
    case "blob":
      return snapshots.blobPath(sessionId, side.hash);
    case "baseline":
      return snapshots.baselinePath(sessionId, relPath);
    case "now":
      return toAbsolutePath(relPath);
    case "absent":
      return undefined;
  }
}

async function openDiff(
  sessions: SessionManager,
  snapshots: SnapshotManager,
  node: Extract<TreeNode, { kind: "file" }> | undefined,
  column?: vscode.ViewColumn,
): Promise<void> {
  const diff = node && compare(sessions, snapshots, node);
  if (!node || !diff) {
    return;
  }
  if ("problem" in diff) {
    vscode.window.showWarningMessage(diff.problem);
    return;
  }
  const { sessionId, file } = node;
  const left = sidePath(snapshots, sessionId, file.path, diff.left);
  const right = sidePath(snapshots, sessionId, file.path, diff.right);

  // Binary content renders as garbage in the text diff; warn first.
  const checkPath = right ?? left;
  if (checkPath && (await isProbablyBinary(checkPath))) {
    const choice = await vscode.window.showWarningMessage(
      `"${file.path}" looks like a binary file; the text diff may be unreadable.`,
      "Open Anyway",
    );
    if (choice !== "Open Anyway") {
      return;
    }
  }

  const uri = (side: string | undefined) =>
    side === undefined
      ? vscode.Uri.parse(`${EMPTY_SCHEME}:empty`)
      : vscode.Uri.file(side);
  await vscode.commands.executeCommand(
    "vscode.diff",
    uri(left),
    uri(right),
    diff.title,
    column === undefined ? undefined : { viewColumn: column, preview: true },
  );
}

/** How many files that are not in the tab are named. */
const MAX_LEFT_OUT = 5;

/** All of a message's diffs in one tab, as for a commit. */
async function openDiffs(
  sessions: SessionManager,
  snapshots: SnapshotManager,
  copies: StoredCopies,
  ui: Ui,
  title: string,
  nodes: Extract<TreeNode, { kind: "file" }>[],
): Promise<void> {
  const shown: [vscode.Uri, vscode.Uri | undefined, vscode.Uri | undefined][] = [];
  const leftOut: string[] = [];
  for (const node of nodes) {
    const { sessionId, file } = node;
    const diff = compare(sessions, snapshots, node);
    if (!diff) {
      continue;
    }
    if ("problem" in diff) {
      leftOut.push(`${file.path} (${diff.short})`);
      continue;
    }
    // The editor leaves out what it cannot read without a word, so look first.
    const sides = [diff.left, diff.right].map((side) => ({
      side,
      path: sidePath(snapshots, sessionId, file.path, side),
    }));
    const onDisk = sides.flatMap((s) => (s.path === undefined ? [] : [s.path]));
    const why =
      onDisk.length === 0
        ? "not there before or after"
        : !onDisk.every(isFile)
          ? "no longer there"
          : (await Promise.all(onDisk.map(isProbablyBinary))).includes(true)
            ? "binary"
            : undefined;
    if (why) {
      leftOut.push(`${file.path} (${why})`);
      continue;
    }
    const [left, right] = sides.map(({ side, path: at }) =>
      at === undefined
        ? undefined
        : side.kind === "now"
          ? vscode.Uri.file(at)
          : copies.uri(
              sessionId,
              file.path,
              side.kind === "blob" ? side.hash : undefined,
            ),
    );
    shown.push([vscode.Uri.file(toAbsolutePath(file.path)!), left, right]);
  }

  if (shown.length > 0) {
    try {
      await vscode.commands.executeCommand("vscode.changes", title, shown);
    } catch (err) {
      throw /not found/i.test(String((err as Error)?.message))
        ? new Error(
            "this version of the editor cannot show several diffs in one tab. Open the files one by one instead.",
          )
        : err;
    }
  }
  if (leftOut.length > 0) {
    const more = leftOut.length - MAX_LEFT_OUT;
    const names =
      leftOut.slice(0, MAX_LEFT_OUT).join(", ") + (more > 0 ? ` and ${more} more` : "");
    ui.tell(
      shown.length > 0 ? "info" : "warning",
      shown.length > 0
        ? `Not in the diff tab: ${names}.`
        : `None of these files can be compared: ${names}.`,
    );
  } else if (shown.length === 0) {
    ui.tell("info", "This message has not changed any files.");
  }
}

async function revertFile(
  sessions: SessionManager,
  ui: Ui,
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
  const makePlan = () => sessions.planRevert(session, [node.file.path]);
  // An empty plan means the file already is as it was: just take it off the list.
  const plan =
    makePlan().length === 0
      ? []
      : await confirmPlan(
          ui,
          {
            title: `Revert "${node.file.path}"?`,
            context: `It goes back to how it was when the session started (${new Date(session.startedAt).toLocaleString()}).`,
            button: "Revert File",
            sheet: {
              title: `Revert ${path.posix.basename(node.file.path)}?`,
              button: "Revert file",
            },
          },
          makePlan,
        );
  if (!plan) {
    return;
  }
  const result = await sessions.revertSingleFile(session.id, node.file, plan);
  reportResult(sessions, ui, session.id, `Reverted ${node.file.path}`, result);
}

async function revertSession(
  sessions: SessionManager,
  ui: Ui,
  session: AgentSession | undefined,
): Promise<void> {
  if (!session) {
    return;
  }
  const plan = await confirmPlan(
    ui,
    {
      title: `Revert session "${session.title}"?`,
      context: `Its files go back to how they were when the session started (${new Date(session.startedAt).toLocaleString()}).`,
      button: "Revert Session",
      sheet: { title: "Revert this session?", button: "Revert session" },
    },
    () => sessions.planRevert(session),
  );
  if (!plan) {
    return;
  }
  const result = await sessions.revertSession(session.id, plan);
  reportResult(sessions, ui, session.id, `Reverted session "${session.title}"`, result);
}

async function markAccepted(
  sessions: SessionManager,
  ui: Ui,
  session: AgentSession | undefined,
): Promise<void> {
  if (!session) {
    return;
  }
  if (session.status === "accepted") {
    ui.tell("info", `"${session.title}" is already accepted.`);
    return;
  }
  const agreed = await ui.confirm({
    title: `Accept session "${session.title}"?`,
    detail:
      "Your files stay as they are now. The saved copies and the undo " +
      "history of this session are deleted for good: it can no longer be " +
      "reverted, restored or compared." +
      (session.status === "active" ? " The session also ends." : ""),
    button: "Accept",
    sheet: { title: "Accept this session?" },
  });
  if (!agreed) {
    return;
  }
  await sessions.markAccepted(session.id);
  ui.tell(
    "info",
    `Accepted session "${session.title}". Files kept; saved copies deleted.`,
  );
}

async function removeSession(
  sessions: SessionManager,
  ui: Ui,
  session: AgentSession | undefined,
): Promise<void> {
  if (!session) {
    return;
  }
  const agreed = await ui.confirm({
    title: `Remove session "${session.title}"?`,
    detail:
      "Its saved copies are deleted and its changes can no longer be reverted. " +
      "The files in your project are not touched.",
    button: "Remove Session",
    sheet: { button: "Remove session", danger: true },
  });
  if (!agreed) {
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
// Commands may be invoked with what they act on (see nodes.ts) or from the
// command palette (no argument). These helpers normalise the incoming value.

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

/** The turn a node belongs to; a session maps to its latest turn. */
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
