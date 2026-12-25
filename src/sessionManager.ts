import * as fs from "fs";
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  SnapshotManager,
  isFile,
  isMissing,
  isPresent,
  noteChecked,
} from "./snapshotManager";
import { TurnTraces } from "./turnTrace";
import {
  AgentChangedFile,
  AgentMessageSource,
  AgentSession,
  AgentType,
  ChangeStatus,
  Checkpoint,
  CheckpointFile,
  SessionUsage,
  TurnUsage,
  UndoFile,
  UndoPoint,
} from "./types";
import { reportOnce } from "./agentMessages";
import { addTurnUsage, cloneSessionUsage } from "./usage";
import {
  errorReason,
  generateId,
  getMaxSnapshotBytes,
  getWorkspaceFolder,
  hashFile,
  isIgnored,
  toAbsolutePath,
  toRelativePath,
} from "./utils";

const STORAGE_KEY = "agentChangeGuard.sessions";
const PERSIST_DEBOUNCE_MS = 250;
/** How often views are refreshed while the in-progress turn's transcript grows. */
const LIVE_USAGE_REFRESH_MS = 5000;
/** Reverts and restores kept undoable per session; older copies are deleted. */
const MAX_UNDOS = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A message older than this when it is noticed is not what is being worked on
 * (a transcript copied by forking a chat, say), so its time is not used.
 */
const FRESH_MESSAGE_MS = 60_000;

/**
 * A file's resolved state at a given checkpoint boundary.
 * - blob:     content is the stored blob
 * - baseline: content is the session-start baseline copy
 * - absent:   the file did not exist at that point. `assumed` = there is no
 *             copy, but also no proof that it did not exist (sessions started
 *             by 0.3.0 or older): fine for display, never a reason to delete it
 * - unknown:  the file existed, but no copy was stored (too large, or ignored
 *             when the session started). `late` = it changed before the first
 *             copy of it could be made. `size` and `mtime` are what a
 *             checkpoint noted instead of a copy
 */
export type FileState =
  | { kind: "blob"; hash: string }
  | { kind: "baseline" }
  | { kind: "absent"; assumed?: boolean }
  | { kind: "unknown"; late?: boolean; size?: number; mtime?: number };

/** The agent message that starts a session. */
export interface FirstMessage {
  label: string;
  source?: AgentMessageSource;
  /** When it was sent, if the transcript says. */
  sentAt?: number;
}

/** What a revert or restore does to one file. */
export type FileAction =
  /** Put the stored copy at `from` back. */
  | { kind: "write"; path: string; from: string }
  /** Remove it: it is known not to have existed at that point. */
  | { kind: "delete"; path: string }
  /** Leave it alone, and say why. */
  | { kind: "keep"; path: string; reason: string };

export interface SkippedFile {
  path: string;
  reason: string;
}

/** What a revert, restore or undo did. */
export interface ApplyResult {
  written: number;
  deleted: number;
  /** Files left as they were. */
  skipped: SkippedFile[];
  /** Set when the operation can be undone. */
  undoId?: string;
}

/**
 * Owns all session state: persistence, the active session, the file watcher,
 * checkpoints, and the revert/accept/restore operations. Fires onDidChange
 * whenever the tree should refresh.
 */
export class SessionManager {
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  private sessions: AgentSession[];
  private activeSessionId: string | undefined;
  private watcher: vscode.FileSystemWatcher | undefined;
  private persistTimer: NodeJS.Timeout | undefined;
  private liveUsageTimer: NodeJS.Timeout | undefined;
  private toldTooBroad = false;
  /** Set while a session is being started (its baseline is being copied). */
  private starting: Promise<AgentSession> | undefined;
  /** Files that changed while the baseline was being copied. */
  private touchedWhileStarting: Set<string> | undefined;
  private startProblem: string | undefined;
  private cleaning: Promise<void> | undefined;

  /**
   * Paths we are about to write to during a revert/restore. The watcher
   * ignores events for these so our own writes do not register as changes.
   */
  private readonly suppressed = new Set<string>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly snapshots: SnapshotManager,
    private readonly traces: TurnTraces,
  ) {
    this.sessions = context.workspaceState.get<AgentSession[]>(
      STORAGE_KEY,
      [],
    );
    // Migrate sessions stored by versions without checkpoints.
    for (const session of this.sessions) {
      session.checkpoints ??= [];
      session.pendingFiles ??= [];
    }
    // Recover any session left "active" from a previous window: resume watching.
    this.activeSessionId = this.sessions.find(
      (s) => s.status === "active",
    )?.id;
    // Older versions could start two at once; the other was never followed up.
    for (const session of this.sessions) {
      if (session.status === "active" && session.id !== this.activeSessionId) {
        session.status = "ended";
        session.endedAt ??= lastActivity(session);
      }
    }
    if (this.activeSessionId) {
      this.startWatching();
    }
  }

  // ---- Queries -----------------------------------------------------------

  getSessions(): AgentSession[] {
    return this.sessions;
  }

  getSession(id: string): AgentSession | undefined {
    return this.sessions.find((s) => s.id === id);
  }

  getActiveSession(): AgentSession | undefined {
    return this.activeSessionId
      ? this.getSession(this.activeSessionId)
      : undefined;
  }

  // ---- Persistence -------------------------------------------------------

  /** Write immediately. Used for lifecycle operations (start/end/revert). */
  private async persist(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    await this.context.workspaceState.update(STORAGE_KEY, this.sessions);
    this._onDidChange.fire();
  }

  /**
   * Refresh the UI now but debounce the workspaceState write. Watcher events
   * can arrive in bursts of hundreds; one trailing write is enough.
   */
  private persistSoon(): void {
    this._onDidChange.fire();
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.context.workspaceState.update(STORAGE_KEY, this.sessions);
    }, PERSIST_DEBOUNCE_MS);
  }

  // ---- Session lifecycle -------------------------------------------------

  /**
   * Whether a message may start a session by itself. Starting one copies the
   * workspace, which must not happen unasked to a whole home folder (or
   * anything above it). Says so once.
   */
  mayAutoStart(): boolean {
    const root = getWorkspaceFolder()?.uri.fsPath;
    if (!root) {
      return false;
    }
    // "" = the home folder itself; "me" or "Users/me" = a folder above it.
    const toHome = path.relative(root, os.homedir());
    if (toHome.startsWith("..") || path.isAbsolute(toHome)) {
      return true;
    }
    if (!this.toldTooBroad) {
      this.toldTooBroad = true;
      void vscode.window.showWarningMessage(
        "Agent Change Guard is not tracking this window: it is open on your " +
          "home folder or one above it, and tracking would copy all of it. " +
          "Open a project folder, or run Start Session to track it anyway.",
      );
    }
    return false;
  }

  /**
   * Start a session. `first` is the message that caused it: what changes from
   * the moment it was sent is that message's work.
   */
  async startSession(
    title: string,
    agent: AgentType = "manual",
    first?: FirstMessage,
  ): Promise<AgentSession> {
    if (this.activeSessionId || this.starting) {
      throw new Error(
        "A session is already active. End it before starting a new one.",
      );
    }
    this.starting = this.begin(title, agent, first);
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  /** Wait until no session is being started. */
  async settled(): Promise<void> {
    await this.starting?.catch(() => undefined);
  }

  private async begin(
    title: string,
    agent: AgentType,
    first: FirstMessage | undefined,
  ): Promise<AgentSession> {
    const now = Date.now();
    const sentAt = first?.sentAt;
    const since =
      sentAt !== undefined && sentAt <= now && sentAt > now - FRESH_MESSAGE_MS
        ? sentAt
        : now;
    const session: AgentSession = {
      id: generateId(),
      title,
      agent,
      startedAt: now,
      changedFiles: [],
      checkpoints: [],
      pendingFiles: [],
      status: "active",
      usageVersion: 1,
      ...(first
        ? {
            currentTurnLabel: first.label,
            currentTurnSource: first.source,
            currentTurnAt: now,
            currentTurnCounted: false,
          }
        : {}),
    };
    // Watch before copying: the copy takes a while, and the agent may already
    // be at work. What changes meanwhile is looked at once it is done.
    const touched = (this.touchedWhileStarting = new Set<string>());
    this.startWatching();
    let unreadable: string[];
    try {
      const report = await this.snapshots.createBaseline(session, since);
      unreadable = report.unreadable;
      report.late.forEach((rel) => touched.add(rel));
    } catch (err) {
      this.touchedWhileStarting = undefined;
      this.stopWatching();
      await this.snapshots.deleteSnapshot(session.id).catch(() => undefined);
      throw err;
    }
    this.sessions.unshift(session);
    this.activeSessionId = session.id;
    this.touchedWhileStarting = undefined;
    this.startProblem = undefined;
    for (const rel of touched) {
      await this.recordChange(session, rel, true);
    }
    await this.persist();
    if (unreadable.length > 0) {
      void vscode.window.showWarningMessage(
        `Agent Change Guard could not read ${someFiles(unreadable)}. ` +
          "Changes there cannot be shown or reverted in this session.",
      );
    }
    void this.cleanStorage(); // The new copies may have gone over the limit.
    return session;
  }

  /** Why the last message could not start a session, until one starts. */
  get problem(): string | undefined {
    return this.startProblem;
  }

  /** Keep saying that nothing is being tracked (see the status bar). */
  noteStartFailed(reason: string): void {
    this.startProblem = reason;
    this._onDidChange.fire();
  }

  /**
   * True when the active session was started by a message and has seen none
   * for so long that the next one is better off in a session of its own.
   */
  isIdle(session: AgentSession): boolean {
    const days = setting("newSessionAfterIdleDays", 7);
    return (
      days > 0 &&
      session.agent !== "manual" &&
      lastActivity(session) < Date.now() - days * DAY_MS
    );
  }

  async endSession(id?: string): Promise<void> {
    const sessionId = id ?? this.activeSessionId;
    const session = sessionId ? this.getSession(sessionId) : undefined;
    if (!session) {
      return;
    }
    if (session.status === "active") {
      const usage = await this.closeTurnUsage(session);
      // Fold the in-progress turn into a final checkpoint so the
      // turn-by-turn history is complete (only when there is a history).
      if (session.checkpoints.length > 0 && session.pendingFiles.length > 0) {
        await this.createCheckpoint(
          session,
          session.currentTurnLabel ?? "Final changes",
          session.currentTurnSource,
          usage,
        );
      } else {
        this.attachUsage(session, session.currentTurnSource, usage);
      }
      session.status = "ended";
      session.endedAt = Date.now();
    }
    if (this.activeSessionId === session.id) {
      this.stopWatching();
      this.activeSessionId = undefined;
    }
    await this.persist();
  }

  /** Remove a session from the list and delete its snapshot data. */
  async removeSession(sessionId: string): Promise<void> {
    const session = this.getSession(sessionId);
    if (!session) {
      return;
    }
    if (this.activeSessionId === sessionId) {
      this.stopWatching();
      this.activeSessionId = undefined;
    }
    await this.snapshots.deleteSnapshot(sessionId);
    this.sessions = this.sessions.filter((s) => s.id !== sessionId);
    await this.persist();
  }

  // ---- Checkpoints ---------------------------------------------------------

  /**
   * Resolve a file's state at the end of checkpoint `index` (-1 = baseline):
   * the most recent checkpoint at or before `index` that touched the path,
   * else the session baseline.
   */
  resolveStateAt(
    session: AgentSession,
    index: number,
    relPath: string,
  ): FileState {
    for (let i = Math.min(index, session.checkpoints.length - 1); i >= 0; i--) {
      const f = session.checkpoints[i].files.find((x) => x.path === relPath);
      if (f) {
        if (f.status === "deleted") {
          return { kind: "absent" };
        }
        return f.blobHash
          ? { kind: "blob", hash: f.blobHash }
          : { kind: "unknown", size: f.size, mtime: f.mtime };
      }
    }
    const start = this.snapshots.startState(session.id, relPath);
    switch (start.kind) {
      case "copied":
        return { kind: "baseline" };
      case "skipped":
        return start.late ? { kind: "unknown", late: true } : { kind: "unknown" };
      case "absent":
        return { kind: "absent" };
      case "unrecorded":
        return { kind: "absent", assumed: true };
    }
  }

  /**
   * Close the in-progress turn: capture every pending file's current content
   * as a checkpoint. Files whose content matches their state at the previous
   * boundary are dropped (net no-op turns produce no checkpoint).
   */
  async createCheckpoint(
    session: AgentSession,
    label: string,
    source: AgentMessageSource | undefined = session.currentTurnSource,
    usage?: TurnUsage,
  ): Promise<Checkpoint | undefined> {
    const prevIndex = session.checkpoints.length - 1;
    const maxBytes = getMaxSnapshotBytes();
    const files: CheckpointFile[] = [];
    const unsaved: string[] = [];
    let unsavedReason = "";

    for (const pending of [...session.pendingFiles]) {
      const abs = toAbsolutePath(pending.path);
      if (!abs) {
        continue;
      }
      const pre = this.resolveStateAt(session, prevIndex, pending.path);
      let stat: fs.Stats | undefined;
      try {
        stat = await fsp.stat(abs);
      } catch {
        // File gone.
      }
      if (!stat) {
        if (pre.kind !== "absent") {
          files.push({ path: pending.path, status: "deleted" });
        }
        continue;
      }
      const status: ChangeStatus =
        pre.kind === "absent" ? "created" : "modified";
      if (pre.kind === "unknown" && sameAsNoted(pre, stat)) {
        continue; // No copy to compare with, but not written to either.
      }
      const noted = { size: stat.size, mtime: stat.mtimeMs };
      if (stat.size > maxBytes) {
        // Too large to store: recorded, but not diffable/restorable.
        files.push({ path: pending.path, status, ...noted });
        continue;
      }
      const curHash = await hashFile(abs);
      const preHash = await this.stateHash(session, pre, pending.path);
      if (curHash !== undefined && curHash === preHash) {
        continue; // No net change this turn.
      }
      let blobHash: string | undefined;
      try {
        blobHash = await this.snapshots.storeBlob(session.id, abs);
      } catch (err) {
        if (!isMissing(err) || isPresent(abs)) {
          unsaved.push(pending.path);
          unsavedReason = errorReason(err);
        }
      }
      files.push({ path: pending.path, status, ...(blobHash ? { blobHash } : noted) });
    }
    if (unsaved.length > 0) {
      void vscode.window.showWarningMessage(
        `Agent Change Guard could not save ${someFiles(unsaved)} for the turn ` +
          `"${label}", so that turn cannot be fully compared or restored: ${unsavedReason}`,
      );
    }

    session.pendingFiles = [];
    if (files.length === 0) {
      this.attachUsage(session, source, usage);
      await this.persist();
      return undefined;
    }
    const checkpoint: Checkpoint = {
      id: generateId(),
      label,
      ...(source ? { source } : {}),
      createdAt: Date.now(),
      files,
      ...(usage ? { usage } : {}),
    };
    session.checkpoints.push(checkpoint);
    await this.persist();
    return checkpoint;
  }

  /** Content hash of a resolved file state, for no-op detection. */
  private async stateHash(
    session: AgentSession,
    state: FileState,
    relPath: string,
  ): Promise<string | undefined> {
    if (state.kind === "blob") {
      return state.hash;
    }
    if (state.kind === "baseline") {
      return hashFile(this.snapshots.baselinePath(session.id, relPath));
    }
    return undefined;
  }

  /**
   * A new agent turn started. The changes accumulated so far belong to the
   * *previous* turn: fold them into a checkpoint labelled with that turn's
   * message, then remember the new message as the in-progress turn label.
   */
  async beginTurn(
    session: AgentSession,
    newLabel: string,
    newSource?: AgentMessageSource,
  ): Promise<void> {
    const previousLabel =
      session.currentTurnLabel ??
      (session.checkpoints.length === 0 ? "Changes before first message" : "Turn");
    const previousSource = session.currentTurnSource;
    // The previous turn is complete in its transcript now: count what it
    // consumed, whether or not it changed any files.
    const usage = await this.closeTurnUsage(session);
    if (session.pendingFiles.length > 0) {
      await this.createCheckpoint(session, previousLabel, previousSource, usage);
    } else {
      this.attachUsage(session, previousSource, usage);
    }
    session.currentTurnLabel = newLabel;
    session.currentTurnSource = newSource;
    session.currentTurnAt = Date.now();
    session.currentTurnCounted = false;
    await this.persist();
  }

  // ---- Token usage ---------------------------------------------------------

  /**
   * Add what the in-progress turn consumed to the session's totals, once.
   * Returns that usage so the turn's checkpoint can store it. A turn whose
   * transcript cannot be read is not counted, and the session is flagged so
   * its totals are shown as incomplete rather than silently too low.
   */
  private async closeTurnUsage(
    session: AgentSession,
  ): Promise<TurnUsage | undefined> {
    const source = session.currentTurnSource;
    if (!source || session.currentTurnCounted) {
      return undefined;
    }
    // Set before reading: a second close while the read is running must not
    // count the turn again.
    session.currentTurnCounted = true;
    const trace = await this.traces.get(source, true, session.currentTurnLabel);
    const usage = trace?.usage;
    if (usage) {
      addTurnUsage((session.usage ??= {}), source.agent, usage);
    } else if (!trace) {
      session.usagePartial = true;
    }
    return usage;
  }

  /**
   * A closed turn that produced no checkpoint of its own may still have one
   * from earlier (made by hand mid-turn): show the turn's usage there.
   */
  private attachUsage(
    session: AgentSession,
    source: AgentMessageSource | undefined,
    usage: TurnUsage | undefined,
  ): void {
    if (!source || !usage) {
      return;
    }
    const last = session.checkpoints[session.checkpoints.length - 1];
    if (last?.source && sameTurn(last.source, source) && !last.usage) {
      last.usage = usage;
    }
  }

  /**
   * Usage to display for a session: the closed turns' totals per agent plus,
   * while a turn is running, what it has consumed so far.
   */
  async usageOf(session: AgentSession): Promise<{
    totals: SessionUsage;
    /** The in-progress turn's usage so far, already included in `totals`. */
    current?: TurnUsage;
    /** Some turns are missing from `totals`. */
    partial: boolean;
  }> {
    const totals = cloneSessionUsage(session.usage);
    let partial = session.usagePartial === true;
    let current: TurnUsage | undefined;
    const source = session.currentTurnSource;
    if (session.status === "active" && source && !session.currentTurnCounted) {
      const trace = await this.traces.get(source, false, session.currentTurnLabel);
      current = trace?.usage;
      if (current) {
        addTurnUsage(totals, source.agent, current);
        partial ||= current.partial === true;
      }
    }
    return { totals, ...(current ? { current } : {}), partial };
  }

  /**
   * A transcript got new lines. Steps that change no files (and the answer
   * itself) fire no change event, so while it is the in-progress turn's
   * transcript, refresh the views at a bounded rate to keep usage current.
   */
  transcriptGrew(transcriptPath: string): void {
    const session = this.getActiveSession();
    if (
      this.liveUsageTimer ||
      session?.currentTurnSource?.transcriptPath !== transcriptPath
    ) {
      return;
    }
    this.liveUsageTimer = setTimeout(() => {
      this.liveUsageTimer = undefined;
      this._onDidChange.fire();
    }, LIVE_USAGE_REFRESH_MS);
  }

  /**
   * Sessions recorded before usage was tracked: fill in each turn's usage
   * from its transcript where that still exists. Their totals stay flagged
   * as incomplete, because turns that changed no files were never recorded
   * and agents delete old transcripts. Returns how many turns were filled.
   */
  async backfillUsage(): Promise<{ filled: number; unreadable: number }> {
    let filled = 0;
    let unreadable = 0;
    let touched = false;
    for (const session of [...this.sessions]) {
      if (session.usageVersion) {
        continue;
      }
      touched = true;
      // One turn can have several checkpoints (made by hand mid-turn); its
      // usage belongs on the last of them.
      const lastOfTurn = new Map<string, Checkpoint>();
      for (const checkpoint of session.checkpoints) {
        if (checkpoint.source) {
          lastOfTurn.set(turnKey(checkpoint.source), checkpoint);
        }
      }
      const totals: SessionUsage = {};
      for (const checkpoint of lastOfTurn.values()) {
        const source = checkpoint.source!;
        if (!checkpoint.usage) {
          const trace = await this.traces.get(source, true, checkpoint.label);
          if (trace?.usage) {
            checkpoint.usage = trace.usage;
            filled++;
          } else {
            unreadable++;
          }
        }
        if (checkpoint.usage) {
          addTurnUsage(totals, source.agent, checkpoint.usage);
        }
      }
      session.usage = totals;
      session.usagePartial = true;
      session.usageVersion = 1;
    }
    if (touched) {
      await this.persist();
    }
    return { filled, unreadable };
  }

  // ---- Revert, restore and undo --------------------------------------------
  // These are the only operations that write to or delete the user's files.
  // All three go through the same steps: decide what to do with each file,
  // keep a copy of it as it is now, and only then touch it. A file is deleted
  // only when it is known not to have existed at the point being returned to.

  /** False once the session's stored copies are gone (it was accepted). */
  canRewind(session: AgentSession): boolean {
    return (
      session.status !== "accepted" && this.snapshots.hasSessionData(session.id)
    );
  }

  /** What reverting the session (or only `paths` of it) would do. */
  planRevert(
    session: AgentSession,
    paths: string[] = session.changedFiles.map((f) => f.path),
  ): FileAction[] {
    return paths.flatMap((p) => this.planFile(session, -1, p) ?? []);
  }

  /**
   * What restoring to the end of checkpoint `index` would do. Files changed
   * since then are put back as they were: by later checkpoints, by the
   * in-progress turn, or by a revert. Other files are left alone.
   */
  planRestore(session: AgentSession, index: number): FileAction[] {
    const affected = new Set<string>();
    for (let i = index + 1; i < session.checkpoints.length; i++) {
      for (const f of session.checkpoints[i].files) {
        affected.add(f.path);
      }
    }
    for (const f of session.pendingFiles) {
      affected.add(f.path);
    }
    for (const p of session.rewound ?? []) {
      affected.add(p);
    }
    return [...affected].flatMap((p) => this.planFile(session, index, p) ?? []);
  }

  /** Undefined = nothing to do. */
  private planFile(
    session: AgentSession,
    index: number,
    relPath: string,
  ): FileAction | undefined {
    const keep = (reason: string): FileAction => ({
      kind: "keep",
      path: relPath,
      reason,
    });
    const abs = toAbsolutePath(relPath);
    if (!abs) {
      return keep("no workspace folder is open");
    }
    if (!this.canRewind(session)) {
      return keep("the session's stored copies were deleted");
    }
    const state = this.resolveStateAt(session, index, relPath);
    switch (state.kind) {
      case "unknown":
        return keep(
          state.late
            ? "it was changed before the session could make its first copy of it"
            : "no earlier copy was stored: it was too large, or ignored at the time",
        );
      case "absent":
        if (!isPresent(abs)) {
          return undefined;
        }
        return state.assumed
          ? keep(
              "this session was started by an older version, which did not record whether the file was already there",
            )
          : { kind: "delete", path: relPath };
      case "blob":
      case "baseline": {
        const from =
          state.kind === "blob"
            ? this.snapshots.blobPath(session.id, state.hash)
            : this.snapshots.baselinePath(session.id, relPath);
        return isFile(from)
          ? { kind: "write", path: relPath, from }
          : keep("its stored copy is missing");
      }
    }
  }

  /**
   * Carry out planned actions. Every file is copied before any is touched; a
   * file that cannot be copied is left alone.
   */
  private async apply(
    session: AgentSession,
    kind: UndoPoint["kind"],
    actions: FileAction[],
    changesStatus = false,
  ): Promise<ApplyResult & { touched: string[] }> {
    const result: ApplyResult & { touched: string[] } = {
      written: 0,
      deleted: 0,
      skipped: [],
      touched: [],
    };
    const point: UndoPoint = {
      id: generateId(),
      kind,
      createdAt: Date.now(),
      files: [],
      ...(changesStatus ? { status: session.status } : {}),
      changedFiles: session.changedFiles.map((f) => ({ ...f })),
      pendingFiles: session.pendingFiles.map((f) => ({ ...f })),
      ...(session.rewound ? { rewound: [...session.rewound] } : {}),
    };
    const ready: Exclude<FileAction, { kind: "keep" }>[] = [];
    for (const action of actions) {
      if (action.kind === "keep") {
        result.skipped.push({ path: action.path, reason: action.reason });
        continue;
      }
      try {
        const existed = await this.snapshots.keepForUndo(
          session.id,
          point.id,
          action.path,
          toAbsolutePath(action.path)!,
        );
        const leftHash =
          action.kind === "write" ? await hashFile(action.from) : undefined;
        point.files.push({
          path: action.path,
          existed,
          ...(leftHash ? { leftHash } : {}),
        });
        ready.push(action);
      } catch (err) {
        result.skipped.push({
          path: action.path,
          reason: `it could not be copied first (${(err as Error).message})`,
        });
      }
    }
    if (ready.length === 0) {
      await this.snapshots.deleteUndo(session.id, point.id);
      return result;
    }
    // Saved before anything is touched, so a crash half way can be undone.
    const undos = [...(session.undos ?? []), point];
    const expired = undos.splice(0, Math.max(0, undos.length - MAX_UNDOS));
    session.undos = undos;
    result.undoId = point.id;
    await this.persist();
    for (const old of expired) {
      await this.snapshots.deleteUndo(session.id, old.id);
    }

    // Deletes first: a new file may stand where a folder has to come back.
    ready.sort((a, b) => a.kind.localeCompare(b.kind));
    for (const action of ready) {
      const abs = toAbsolutePath(action.path)!;
      try {
        await this.withSuppressed(action.path, () =>
          action.kind === "write"
            ? this.snapshots.putBack(action.from, abs)
            : this.removeFile(abs),
        );
        action.kind === "write" ? result.written++ : result.deleted++;
        result.touched.push(action.path);
      } catch (err) {
        result.skipped.push({
          path: action.path,
          reason: (err as Error).message,
        });
      }
    }
    return result;
  }

  /** Move a file to the trash, or delete it where there is no trash. */
  private async removeFile(abs: string): Promise<void> {
    try {
      await vscode.workspace.fs.delete(vscode.Uri.file(abs), {
        useTrash: true,
      });
    } catch {
      // Remote and some Linux systems have no trash. The undo copy remains.
      await fsp.rm(abs, { force: true });
    }
  }

  /** Our own writes are hidden from the watcher: tell the active session. */
  private async noteInActiveSession(
    except: AgentSession,
    paths: string[],
  ): Promise<void> {
    const active = this.getActiveSession();
    if (active && active.id !== except.id) {
      for (const p of paths) {
        await this.recordChange(active, p, true);
      }
    }
  }

  /** Restore every file to its state at the end of checkpoint `index`. History is kept. */
  async restoreToCheckpoint(
    sessionId: string,
    index: number,
    actions?: FileAction[],
  ): Promise<ApplyResult> {
    const session = this.getSession(sessionId);
    if (!session) {
      return { written: 0, deleted: 0, skipped: [] };
    }
    const { touched, ...result } = await this.apply(
      session,
      "restore",
      actions ?? this.planRestore(session, index),
      session.status === "reverted",
    );
    if (touched.length > 0 && session.status === "reverted") {
      session.status = "ended"; // Its changes are back, up to that turn.
    }
    // Recompute cumulative + pending status from the restored content.
    for (const relPath of touched) {
      await this.recordChange(session, relPath, true);
    }
    this.setRewound(
      session,
      (session.rewound ?? []).filter((p) => !touched.includes(p)),
    );
    await this.noteInActiveSession(session, touched);
    await this.persist();
    return result;
  }

  /** The most recent revert or restore that can be undone. */
  latestUndo(): { session: AgentSession; point: UndoPoint } | undefined {
    let latest: { session: AgentSession; point: UndoPoint } | undefined;
    for (const session of this.sessions) {
      for (const point of session.undos ?? []) {
        if (!latest || point.createdAt >= latest.point.createdAt) {
          latest = { session, point };
        }
      }
    }
    return latest;
  }

  getUndo(sessionId: string, undoId: string): UndoPoint | undefined {
    return this.getSession(sessionId)?.undos?.find((u) => u.id === undoId);
  }

  /** Files edited since the operation, whose edits undoing it would replace. */
  async editedSince(sessionId: string, point: UndoPoint): Promise<string[]> {
    const edited: string[] = [];
    for (const f of point.files) {
      const abs = toAbsolutePath(f.path);
      const now = abs ? await hashFile(abs) : undefined;
      const before = f.existed
        ? await hashFile(this.snapshots.undoPath(sessionId, point.id, f.path))
        : undefined;
      if (now !== f.leftHash && now !== before) {
        edited.push(f.path);
      }
    }
    return edited;
  }

  /**
   * Put every file back as it was before a revert or restore. Files that
   * fail stay in the undo point, so it can be tried again.
   */
  async undo(sessionId: string, undoId: string): Promise<ApplyResult> {
    const result: ApplyResult = { written: 0, deleted: 0, skipped: [] };
    const session = this.getSession(sessionId);
    const point = this.getUndo(sessionId, undoId);
    if (!session || !point) {
      return result;
    }
    const failed: UndoFile[] = [];
    const done = new Set<string>();
    // Files to remove come first, for the same reason as in apply().
    const files = [...point.files].sort(
      (a, b) => Number(a.existed) - Number(b.existed),
    );
    for (const f of files) {
      const abs = toAbsolutePath(f.path);
      try {
        if (!abs) {
          throw new Error("no workspace folder is open");
        }
        if (f.existed) {
          await this.withSuppressed(f.path, () =>
            this.snapshots.putBack(
              this.snapshots.undoPath(sessionId, undoId, f.path),
              abs,
            ),
          );
          result.written++;
        } else if (isPresent(abs)) {
          await this.withSuppressed(f.path, () => this.removeFile(abs));
          result.deleted++;
        }
        done.add(f.path);
      } catch (err) {
        failed.push(f);
        result.skipped.push({ path: f.path, reason: (err as Error).message });
      }
    }

    const putBack = (now: AgentChangedFile[], before: AgentChangedFile[]) => [
      ...now.filter((f) => !done.has(f.path)),
      ...before.filter((f) => done.has(f.path)),
    ];
    session.changedFiles = putBack(session.changedFiles, point.changedFiles);
    session.pendingFiles = putBack(session.pendingFiles, point.pendingFiles);
    this.setRewound(session, [
      ...(session.rewound ?? []).filter((p) => !done.has(p)),
      ...(point.rewound ?? []).filter((p) => done.has(p)),
    ]);
    if (point.status && done.size > 0) {
      if (point.status !== "active") {
        session.status = point.status;
      } else if (!this.activeSessionId && !this.starting) {
        session.status = "active";
        this.activeSessionId = session.id;
        this.startWatching();
      } else {
        // Another session has started since, or is about to: only one can be active.
        session.status = "ended";
        session.endedAt ??= Date.now();
      }
      point.status = undefined;
    }
    if (failed.length > 0) {
      point.files = failed;
      result.undoId = point.id;
    } else {
      session.undos = session.undos?.filter((u) => u.id !== undoId);
    }
    await this.noteInActiveSession(session, [...done]);
    await this.persist();
    if (failed.length === 0) {
      await this.snapshots.deleteUndo(sessionId, undoId);
    }
    return result;
  }

  // ---- Reconciliation ------------------------------------------------------

  /**
   * Recompute the active session's change list from disk. Catches edits made
   * while the window was closed (the watcher only sees live events).
   */
  async reconcile(): Promise<void> {
    const session = this.getActiveSession();
    if (!session) {
      return;
    }
    const baselineFiles = await this.snapshots.listBaselineFiles(session.id);
    const baselineSet = new Set(baselineFiles);
    // Reading every file twice (it and its copy) takes long in a big project,
    // so files with the size and time they had when last compared are not read
    // again. That says nothing about how a file differs from a checkpoint, so
    // files that ever changed in the session are always compared.
    const checked = await this.snapshots.loadChecked(session.id);
    const everChanged = new Set(
      [
        ...session.changedFiles,
        ...session.pendingFiles,
        ...session.checkpoints.flatMap((c) => c.files),
      ].map((f) => f.path),
    );
    for (const rel of everChanged) {
      if (!isIgnored(rel)) {
        await this.recordChange(session, rel);
      }
    }
    let updated = false;
    for (const rel of baselineFiles) {
      if (everChanged.has(rel) || isIgnored(rel)) {
        continue;
      }
      const abs = toAbsolutePath(rel);
      const stat = abs && (await fsp.stat(abs).catch(() => undefined));
      const last = checked.get(rel);
      if (
        stat &&
        last &&
        stat.isFile() &&
        stat.size === last.size &&
        stat.mtimeMs === last.mtime
      ) {
        continue;
      }
      await this.recordChange(session, rel);
      updated = true;
      if (stat && !session.changedFiles.some((f) => f.path === rel)) {
        noteChecked(checked, rel, stat);
      } else {
        checked.delete(rel);
      }
    }
    // Files present now but absent from the baseline were created.
    await this.walkWorkspace(async (rel) => {
      if (!baselineSet.has(rel) && !everChanged.has(rel)) {
        await this.recordChange(session, rel);
      }
    });
    if (updated && this.snapshots.hasSessionData(session.id)) {
      await this.snapshots.saveChecked(session.id, checked);
    }
    await this.persist();
  }

  private async walkWorkspace(
    cb: (relPath: string) => Promise<void>,
  ): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
      return;
    }
    const walk = async (current: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const abs = path.join(current, entry.name);
        const rel = path.relative(root, abs).split(path.sep).join("/");
        // The slash lets a "logs/" pattern match the folder itself.
        if (isIgnored(entry.isDirectory() ? `${rel}/` : rel)) {
          continue;
        }
        if (entry.isDirectory()) {
          await walk(abs);
        } else if (entry.isFile()) {
          await cb(rel);
        }
      }
    };
    await walk(root);
  }

  // ---- File watching -----------------------------------------------------

  private startWatching(): void {
    if (this.watcher) {
      return;
    }
    // Watch everything under the workspace; ignored paths are filtered below.
    this.watcher = vscode.workspace.createFileSystemWatcher("**/*");
    this.watcher.onDidCreate((uri) => this.handleFsEvent(uri));
    this.watcher.onDidChange((uri) => this.handleFsEvent(uri));
    this.watcher.onDidDelete((uri) => this.handleFsEvent(uri));
  }

  private stopWatching(): void {
    this.watcher?.dispose();
    this.watcher = undefined;
  }

  private handleFsEvent(uri: vscode.Uri): void {
    const early = this.touchedWhileStarting;
    const session = this.getActiveSession();
    if (!session && !early) {
      return;
    }
    const relPath = toRelativePath(uri.fsPath);
    if (!relPath || isIgnored(relPath)) {
      return;
    }
    if (early) {
      early.add(relPath);
      return;
    }
    if (this.suppressed.has(relPath)) {
      return;
    }
    if (session) {
      void this.recordChange(session, relPath, true);
    }
  }

  /**
   * Recompute a file's status from its current content and baseline. A file
   * whose content matches its baseline again (e.g. an undone edit or our own
   * revert) is dropped from the change list — content, not events, decides.
   * Updates both the cumulative list and the in-progress turn's pending list
   * (pending entries are re-checked against the previous checkpoint when the
   * turn is folded into a checkpoint).
   *
   * `touched` = the file is known to have just been written or removed, as
   * opposed to merely being looked at while reconciling.
   */
  private async recordChange(
    session: AgentSession,
    relPath: string,
    touched = false,
  ): Promise<void> {
    const abs = toAbsolutePath(relPath);
    if (!abs) {
      return;
    }
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(abs);
    } catch {
      // Path no longer exists — treated as a potential deletion below.
    }
    if (stat?.isDirectory()) {
      return;
    }
    if (!stat) {
      // A deleted folder arrives as one event for the folder: record the
      // files that were in it, since those are what can be put back.
      const inside = new Set(
        await this.snapshots.listBaselineFiles(session.id, relPath),
      );
      for (const f of session.changedFiles) {
        if (f.path.startsWith(`${relPath}/`)) {
          inside.add(f.path);
        }
      }
      if (inside.size > 0) {
        for (const child of inside) {
          await this.recordChange(session, child, touched);
        }
        return;
      }
    }

    const start = this.snapshots.startState(session.id, relPath);
    let status: ChangeStatus | undefined;
    if (start.kind === "copied") {
      status = !stat
        ? "deleted"
        : (await this.differsFromBaseline(session.id, relPath, abs))
          ? "modified"
          : undefined;
    } else if (start.kind === "skipped" && start.size !== undefined) {
      // It was there, but not copied: size and time are all there is to go by.
      status = !stat
        ? "deleted"
        : stat.size !== start.size || stat.mtimeMs !== start.mtime
          ? "modified"
          : undefined;
    } else if (start.kind === "skipped" && start.late) {
      // It changed after the first message, before it could be copied.
      status = stat ? "modified" : "deleted";
    } else if (start.kind === "skipped") {
      // In a folder that was skipped whole, so whether it was there is not
      // known. Being present now is not a change; being written to is.
      const listed = session.changedFiles.some((f) => f.path === relPath);
      status = stat && (touched || listed) ? "modified" : undefined;
    } else {
      // Not there at the start. A file that was created then deleted within
      // the session is a net no-op.
      status = stat ? "created" : undefined;
    }

    const upsert = (list: AgentChangedFile[], s: ChangeStatus): boolean => {
      const existing = list.find((f) => f.path === relPath);
      if (existing) {
        if (existing.status === s) {
          return false;
        }
        existing.status = s;
        return true;
      }
      list.push({ path: relPath, status: s });
      return true;
    };
    const remove = (list: AgentChangedFile[]): boolean => {
      const before = list.length;
      const filtered = list.filter((f) => f.path !== relPath);
      list.length = 0;
      list.push(...filtered);
      return filtered.length !== before;
    };

    // For a file that an earlier turn changed, the in-progress turn's change
    // is how it differs from what that turn left. It may not differ at all,
    // or be back to how the session started: restoring has to know both.
    const pending = this.wasInTurn(session, relPath)
      ? await this.changeSinceCheckpoint(session, relPath, abs)
      : status;
    let changed =
      status === undefined
        ? remove(session.changedFiles)
        : upsert(session.changedFiles, status);
    changed =
      (pending === undefined
        ? remove(session.pendingFiles)
        : upsert(session.pendingFiles, pending)) || changed;
    if (changed) {
      this.persistSoon();
    }
  }

  /** True if a closed turn changed this file. */
  wasInTurn(session: AgentSession, relPath: string): boolean {
    return session.checkpoints.some((c) => c.files.some((f) => f.path === relPath));
  }

  /** How a file differs from what the last turn that changed it left. */
  private async changeSinceCheckpoint(
    session: AgentSession,
    relPath: string,
    abs: string,
  ): Promise<ChangeStatus | undefined> {
    const last = this.resolveStateAt(
      session,
      session.checkpoints.length - 1,
      relPath,
    );
    const stat = await fsp.stat(abs).catch(() => undefined);
    if (!stat) {
      return last.kind === "absent" ? undefined : "deleted";
    }
    switch (last.kind) {
      case "absent":
        return "created";
      case "unknown":
        return sameAsNoted(last, stat) ? undefined : "modified";
      case "blob": {
        // Another size is another content, without reading either.
        const stored = await fsp
          .stat(this.snapshots.blobPath(session.id, last.hash))
          .catch(() => undefined);
        if (stored && stored.size !== stat.size) {
          return "modified";
        }
      }
    }
    return (await hashFile(abs)) === (await this.stateHash(session, last, relPath))
      ? undefined
      : "modified";
  }

  /** Compare a workspace file against its baseline: size first, then hash. */
  private async differsFromBaseline(
    sessionId: string,
    relPath: string,
    abs: string,
  ): Promise<boolean> {
    const baselineAbs = this.snapshots.baselinePath(sessionId, relPath);
    try {
      const [curStat, baseStat] = await Promise.all([
        fsp.stat(abs),
        fsp.stat(baselineAbs),
      ]);
      if (curStat.size !== baseStat.size) {
        return true;
      }
    } catch {
      return true;
    }
    const [curHash, baseHash] = await Promise.all([
      hashFile(abs),
      hashFile(baselineAbs),
    ]);
    return curHash === undefined || curHash !== baseHash;
  }

  // ---- Revert / accept ---------------------------------------------------

  /** Temporarily ignore watcher events for a path while we write to it. */
  private async withSuppressed(
    relPath: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    this.suppressed.add(relPath);
    try {
      await fn();
    } finally {
      // Clear after a short delay so the trailing fs event is also ignored.
      // Even if a late event slips through, recordChange compares content
      // against the baseline and treats a reverted file as unchanged.
      setTimeout(() => this.suppressed.delete(relPath), 750);
    }
  }

  /** Revert one file to its baseline and drop it from the session's lists. */
  async revertSingleFile(
    sessionId: string,
    file: AgentChangedFile,
    actions?: FileAction[],
  ): Promise<ApplyResult> {
    const session = this.getSession(sessionId);
    if (!session) {
      return { written: 0, deleted: 0, skipped: [] };
    }
    const { touched, ...result } = await this.apply(
      session,
      "revert",
      actions ?? this.planRevert(session, [file.path]),
    );
    if (result.skipped.length === 0) {
      session.changedFiles = session.changedFiles.filter(
        (f) => f.path !== file.path,
      );
      session.pendingFiles = session.pendingFiles.filter(
        (f) => f.path !== file.path,
      );
      if (session.id === this.activeSessionId) {
        // As at the start of the session, but maybe not as the last turn left
        // it. That is then part of the current turn.
        await this.recordChange(session, file.path);
      } else {
        this.setRewound(session, [...(session.rewound ?? []), ...touched]);
      }
    }
    await this.noteInActiveSession(session, touched);
    await this.persist();
    return result;
  }

  /**
   * Revert every changed file in a session and mark it reverted. When no file
   * could be reverted, the session is left as it was.
   */
  async revertSession(
    sessionId: string,
    actions?: FileAction[],
  ): Promise<ApplyResult> {
    const session = this.getSession(sessionId);
    if (!session) {
      return { written: 0, deleted: 0, skipped: [] };
    }
    const { touched, ...result } = await this.apply(
      session,
      "revert",
      actions ?? this.planRevert(session),
      true,
    );
    if (touched.length === 0 && result.skipped.length > 0) {
      await this.persist();
      return result;
    }
    if (session.status === "active") {
      this.attachUsage(
        session,
        session.currentTurnSource,
        await this.closeTurnUsage(session),
      );
    }
    session.status = "reverted";
    session.pendingFiles = [];
    this.setRewound(session, [...(session.rewound ?? []), ...touched]);
    if (this.activeSessionId === session.id) {
      this.stopWatching();
      this.activeSessionId = undefined;
    }
    await this.noteInActiveSession(session, touched);
    await this.persist();
    return result;
  }

  private setRewound(session: AgentSession, paths: string[]): void {
    session.rewound = paths.length > 0 ? [...new Set(paths)] : undefined;
  }

  /** Accept a session: keep files, optionally discard snapshot data. */
  async markAccepted(
    sessionId: string,
    deleteSnapshot = true,
  ): Promise<void> {
    const session = this.getSession(sessionId);
    if (!session) {
      return;
    }
    if (session.status === "active") {
      this.attachUsage(
        session,
        session.currentTurnSource,
        await this.closeTurnUsage(session),
      );
    }
    session.status = "accepted";
    if (!session.endedAt) {
      session.endedAt = Date.now();
    }
    if (this.activeSessionId === session.id) {
      this.stopWatching();
      this.activeSessionId = undefined;
    }
    if (deleteSnapshot) {
      session.undos = undefined; // Their copies are deleted too.
      await this.snapshots.deleteSnapshot(sessionId);
    }
    await this.persist();
  }

  // ---- Storage -------------------------------------------------------------

  /**
   * Delete the stored copies of old closed sessions: those closed longer ago
   * than `storage.keepDays`, then the oldest ones while the project's copies
   * take more than `storage.maxMB`. The active session's are never deleted,
   * and the size limit spares sessions closed in the last day. Sessions stay
   * listed, but can no longer be reverted. Says what was deleted.
   */
  cleanStorage(): Promise<void> {
    this.cleaning ??= this.deleteOldCopies()
      .catch((err) =>
        reportOnce("the saved copies of old sessions could not be deleted", err),
      )
      .finally(() => (this.cleaning = undefined));
    return this.cleaning;
  }

  private async deleteOldCopies(): Promise<void> {
    const keepDays = setting("storage.keepDays", 30);
    const maxBytes = setting("storage.maxMB", 1024) * 1024 * 1024;
    const now = Date.now();
    const closed = this.sessions
      .filter((s) => s.status !== "active" && this.snapshots.hasSessionData(s.id))
      .sort((a, b) => closedAt(a) - closedAt(b));
    const removed: AgentSession[] = [];
    let freed = 0;
    let failed: unknown;
    const drop = async (session: AgentSession, size: number): Promise<void> => {
      if (session.id === this.activeSessionId) {
        return; // An undo has brought it back to life meanwhile.
      }
      session.undos = undefined; // Their copies are deleted too.
      removed.push(session);
      try {
        await this.snapshots.deleteSnapshot(session.id);
        freed += size;
      } catch (err) {
        failed ??= err;
      }
    };
    const kept: AgentSession[] = [];
    for (const session of closed) {
      if (keepDays > 0 && closedAt(session) < now - keepDays * DAY_MS) {
        await drop(session, await this.snapshots.sizeOf(session.id));
      } else {
        kept.push(session);
      }
    }
    if (maxBytes > 0 && kept.length > 0) {
      const sizes = new Map<string, number>();
      let total = 0;
      for (const session of this.sessions) {
        const size = await this.snapshots.sizeOf(session.id);
        sizes.set(session.id, size);
        total += size;
      }
      for (const session of kept) {
        if (total <= maxBytes || closedAt(session) > now - DAY_MS) {
          break; // Oldest first, so the rest are newer still.
        }
        const size = sizes.get(session.id) ?? 0;
        await drop(session, size);
        total -= size;
      }
    }
    if (removed.length === 0) {
      return;
    }
    await this.persist();
    if (failed !== undefined) {
      throw failed;
    }
    const which =
      removed.length === 1
        ? `an old session ("${removed[0].title}")`
        : `${removed.length} old sessions`;
    void vscode.window.showInformationMessage(
      `Agent Change Guard freed ${megabytes(freed)} by deleting the saved copies of ` +
        `${which}, which can no longer be reverted. Your project's files were ` +
        "not touched. The limits are in the settings, under Agent Change Guard: Storage.",
    );
  }

  /** Delete stored data that belongs to no session. Run when a window opens. */
  async removeOrphans(): Promise<void> {
    try {
      await this.snapshots.removeOrphans(new Set(this.sessions.map((s) => s.id)));
    } catch (err) {
      reportOnce("left-over saved copies could not be deleted", err);
    }
  }

  dispose(): void {
    this.stopWatching();
    if (this.liveUsageTimer) {
      clearTimeout(this.liveUsageTimer);
      this.liveUsageTimer = undefined;
    }
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
      // Flush the pending debounced write so no changes are lost on close.
      void this.context.workspaceState.update(STORAGE_KEY, this.sessions);
    }
    this._onDidChange.dispose();
  }
}

/** Not written to since a checkpoint noted its size and time. */
function sameAsNoted(
  noted: { size?: number; mtime?: number },
  stat: fs.Stats,
): boolean {
  return noted.size === stat.size && noted.mtime === stat.mtimeMs;
}

/** When the session last saw a message or closed a turn. */
function lastActivity(session: AgentSession): number {
  const last = session.checkpoints[session.checkpoints.length - 1];
  return Math.max(
    session.startedAt,
    last?.createdAt ?? 0,
    session.currentTurnAt ?? 0,
  );
}

/** When a closed session was last worked with, reverts and restores included. */
export function closedAt(session: AgentSession): number {
  return Math.max(
    lastActivity(session),
    session.endedAt ?? 0,
    ...(session.undos ?? []).map((u) => u.createdAt),
  );
}

/** A number from the extension's settings; anything else counts as the default. */
function setting(key: string, fallback: number): number {
  const value = vscode.workspace
    .getConfiguration("agentChangeGuard")
    .get<number>(key, fallback);
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** "a.ts", or "12 files (a.ts, b.ts, c.ts…)" */
function someFiles(paths: string[]): string {
  if (paths.length === 1) {
    return `"${paths[0]}"`;
  }
  return `${paths.length} files (${paths.slice(0, 3).join(", ")}${paths.length > 3 ? "…" : ""})`;
}

function megabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb < 1 ? "less than 1 MB" : `${Math.round(mb).toLocaleString()} MB`;
}

/** Identity of the turn a message started. */
function turnKey(source: AgentMessageSource): string {
  return `${source.transcriptPath}:${source.lineNumber}`;
}

function sameTurn(a: AgentMessageSource, b: AgentMessageSource): boolean {
  return turnKey(a) === turnKey(b);
}
