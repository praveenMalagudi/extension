import * as fsp from "fs/promises";
import { diffLines } from "./lineDiff";
import { FileState, SessionManager, closedAt } from "./sessionManager";
import { SnapshotManager } from "./snapshotManager";
import { TurnTraces, pathKey, unexplainedChanges } from "./turnTrace";
import {
  AgentChangedFile,
  AgentMessageSource,
  AgentSession,
  AgentType,
  ChangeStatus,
  SessionStatus,
  StepKind,
  StepStatus,
  TurnStep,
  TurnTrace,
  TurnUsage,
  UsageAgent,
} from "./types";
import {
  AGENT_NAME,
  AGENT_SHORT_NAME,
  PARTIAL_TURN_NOTE,
  USAGE_AGENTS,
  formatTokens,
  totalTokens,
  usageRows,
  usageSummary,
} from "./usage";
import { promptLabel, toAbsolutePath } from "./utils";

/** Files larger than this are listed without line counts. */
const MAX_COUNT_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_COUNTS = 5000;
/** Messages listed for one session in the results of a search. */
const MAX_HITS = 20;
/** Far more than anyone types: only a pasted log or file is longer. */
const MAX_PROMPT_CHARS = 50_000;

/** The key of the turn that is not a checkpoint (yet). */
export const CURRENT = "current";

/** Everything the sidebar's page draws. Sent as JSON. */
export interface SidebarModel {
  sessions: SessionRow[];
  /** The one session that is shown. Undefined when there are none. */
  session?: SessionView;
  /** Sending an agent a message starts a session. */
  autoStart: boolean;
}

/** A session in the list to choose from. */
export interface SessionRow {
  id: string;
  title: string;
  status: SessionStatus;
  /** When it was last worked with. */
  at: number;
  files: number;
  messages: number;
  /** Not accepted, but its stored copies are gone all the same. */
  copiesDeleted: boolean;
  /** "1.2M", or "≥ 1.2M" when some turns are not counted. */
  tokens?: string;
}

/** What a search found in a session. */
export interface SessionHits {
  id: string;
  /** Newest first. Empty when only the session's name matches. */
  messages: {
    /** Checkpoint id, or CURRENT. */
    turn: string;
    n: number;
    label: string;
    /** The changed file that matches, when the message itself does not. */
    file?: string;
  }[];
  /** How many more messages match than are listed. */
  more: number;
}

export interface SessionView {
  id: string;
  title: string;
  status: SessionStatus;
  startedAt: number;
  endedAt?: number;
  agent: AgentType;
  /** Its stored copies are there: it can be compared, restored and reverted. */
  rewindable: boolean;
  /** The kind of the last operation that can be undone. */
  undo?: "revert" | "restore";
  /** Oldest first, numbered from 1. */
  turns: TurnView[];
  /** What changed after a closed session's last turn. */
  since: FileView[];
  /** All changes since the session started. */
  files: FileView[];
  /** Lines added and removed in `files`, as far as they can be counted. */
  added?: number;
  removed?: number;
  /** There is something to show in Turn Flow besides the checkpoints. */
  hasCurrent: boolean;
  usage?: SessionUsageView;
}

export interface FileView {
  path: string;
  status: ChangeStatus;
  added?: number;
  removed?: number;
  /** What cannot be done with this file, and why. */
  note?: string;
  reason?: string;
  /** Numbers of the messages that changed it (in `SessionView.files`). */
  messages?: number[];
  canRevert: boolean;
}

export interface TurnView {
  /** Checkpoint id, or CURRENT. */
  key: string;
  n: number;
  label: string;
  agent?: { id: UsageAgent; short: string; name: string };
  /** The agent's own id of the session the message is in. */
  sourceSession?: string;
  /** The in-progress turn of an active session. */
  live: boolean;
  /** When the turn was recorded: for a checkpoint, when it was closed. */
  at?: number;
  files: FileView[];
  canRestore: boolean;
  usage?: UsageView;
  /** Only for CURRENT. The page asks for the others when they are seen. */
  details?: TurnDetails;
}

export interface UsageView {
  /** "1.2M in · 8.4k out" */
  summary: string;
  rows: [string, string][];
  note?: string;
}

export interface SessionUsageView {
  /** "2.6M", or "≥ 2.6M". */
  total: string;
  agents: {
    id: UsageAgent;
    short: string;
    name: string;
    /** "1.9M" */
    text: string;
    /** Part of all tokens, 0 to 1. */
    share: number;
    rows: [string, string][];
  }[];
  notes: string[];
}

/** What has to be read from a transcript and from stored copies. */
export interface TurnDetails {
  /** The message, in full where the transcript has it, or the turn's own name. */
  prompt: string;
  /** The message of a turn that the user gave a name of its own. */
  sent?: string;
  /** The message is longer than what is given here. */
  cut?: boolean;
  startedAt?: number;
  /** none = no transcript is linked; unavailable = it could not be read. */
  trace: "ok" | "none" | "unavailable";
  /** Undefined when the turn is closed. */
  state?: "running" | "completed" | "stopped";
  /** The turn was too long to read completely. */
  truncated: boolean;
  steps: StepView[];
  /** By path. Only for checkpoints; CURRENT's files carry their own counts. */
  files: Record<string, { added?: number; removed?: number; unexplained?: boolean }>;
}

export interface StepView {
  id: string;
  kind: StepKind;
  tool: string;
  title: string;
  note?: string;
  detail?: string;
  status: StepStatus;
  files: { path: string; wrote: boolean; outside: boolean }[];
  added?: number;
  removed?: number;
  /** The user changed the edit before it was applied. */
  edited?: boolean;
  /** What a click opens. */
  opens?: "diff" | "file";
  steps?: StepView[];
}

interface LineCount {
  added: number;
  removed: number;
}

/** A side of a comparison: a file on disk, null for an empty one, undefined if unknown. */
type Side = string | null | undefined;

export const PARTIAL_NOTE =
  "Some messages are missing from these totals: their transcript could not be " +
  "read, or the session was recorded before usage was tracked.";

export class SidebarModels {
  private readonly counts = new Map<string, LineCount | undefined>();

  constructor(
    private readonly sessions: SessionManager,
    private readonly snapshots: SnapshotManager,
    private readonly traces: TurnTraces,
  ) {}

  /** The model with session `id` shown, or the active or newest one. */
  async build(id: string | undefined, autoStart: boolean): Promise<SidebarModel> {
    const all = this.sessions.getSessions();
    const shown =
      all.find((s) => s.id === id) ?? this.sessions.getActiveSession() ?? all[0];
    return {
      sessions: await Promise.all(all.map((s) => this.row(s))),
      ...(shown ? { session: await this.view(shown) } : {}),
      autoStart,
    };
  }

  private async row(session: AgentSession): Promise<SessionRow> {
    const { totals, partial } = await this.sessions.usageOf(session);
    const tokens = USAGE_AGENTS.reduce(
      (sum, agent) => sum + (totals[agent] ? totalTokens(totals[agent]!) : 0),
      0,
    );
    return {
      id: session.id,
      title: session.title,
      status: session.status,
      at: closedAt(session),
      files: session.changedFiles.length,
      messages: session.checkpoints.length + (currentIsTurn(session) ? 1 : 0),
      copiesDeleted:
        session.status !== "accepted" && !this.sessions.canRewind(session),
      ...(tokens > 0
        ? { tokens: `${partial ? "≥ " : ""}${formatTokens(tokens)}` }
        : {}),
    };
  }

  private async view(session: AgentSession): Promise<SessionView> {
    const active = session.status === "active";
    const rewindable = this.sessions.canRewind(session);
    const { totals, current, partial } = await this.sessions.usageOf(session);

    const turns: TurnView[] = session.checkpoints.map((checkpoint, index) => ({
      key: checkpoint.id,
      n: index + 1,
      label: checkpoint.label,
      ...agentOf(checkpoint.source),
      live: false,
      at: checkpoint.createdAt,
      files: checkpoint.files.map((file) => ({
        path: file.path,
        status: file.status,
        canRevert: false,
        ...(rewindable ? this.turnFileNote(session, index, file) : {}),
      })),
      canRestore: rewindable,
      ...usageView(checkpoint.usage),
    }));
    const pending: FileView[] = [];
    for (const file of session.pendingFiles) {
      const left = this.sessions.wasInTurn(session, file.path)
        ? this.stateSide(session, session.checkpoints.length - 1, file.path)
        : this.baselineSide(session, file);
      pending.push(await this.changedFile(session, file, left, rewindable));
    }
    const isTurn = currentIsTurn(session);
    if (isTurn) {
      turns.push({
        key: CURRENT,
        n: turns.length + 1,
        label: session.currentTurnLabel ?? "Current turn",
        ...agentOf(session.currentTurnSource),
        live: active,
        at: session.currentTurnAt,
        files: pending,
        canRestore: false,
        ...usageView(current),
        details: await this.currentDetails(session),
      });
    }

    const files: FileView[] = [];
    for (const file of session.changedFiles) {
      files.push({
        ...(await this.changedFile(
          session,
          file,
          this.baselineSide(session, file),
          rewindable,
        )),
        messages: turns
          .filter((t) => t.files.some((f) => f.path === file.path))
          .map((t) => t.n),
      });
    }
    const counted = files.filter((f) => f.added !== undefined);
    const undo = session.undos?.[session.undos.length - 1]?.kind;
    const used = USAGE_AGENTS.flatMap((agent) =>
      totals[agent] ? [{ agent, total: totals[agent]! }] : [],
    );
    const tokens = used.reduce((sum, u) => sum + totalTokens(u.total), 0);
    const notes = [
      ...(current ? ["Includes the message in progress."] : []),
      ...(partial ? [PARTIAL_NOTE] : []),
    ];
    return {
      id: session.id,
      title: session.title,
      status: session.status,
      startedAt: session.startedAt,
      ...(session.endedAt ? { endedAt: session.endedAt } : {}),
      agent: session.agent,
      rewindable,
      ...(undo ? { undo } : {}),
      turns,
      since: isTurn || turns.length === 0 ? [] : pending,
      files,
      ...(counted.length > 0
        ? {
            added: counted.reduce((sum, f) => sum + f.added!, 0),
            removed: counted.reduce((sum, f) => sum + f.removed!, 0),
          }
        : {}),
      hasCurrent: active || pending.length > 0,
      ...(tokens > 0
        ? {
            usage: {
              total: `${partial ? "≥ " : ""}${formatTokens(tokens)}`,
              agents: used.map(({ agent, total }) => ({
                id: agent,
                short: AGENT_SHORT_NAME[agent],
                name: AGENT_NAME[agent],
                text: formatTokens(totalTokens(total)),
                share: totalTokens(total) / tokens,
                rows: [
                  ...usageRows(total),
                  ["Messages", String(total.turns)] as [string, string],
                ],
              })),
              notes,
            },
          }
        : {}),
    };
  }

  // ---- Search --------------------------------------------------------------

  /**
   * Messages whose text or files contain `text`, and sessions with such a name.
   * Of a message only its label is kept, so that is what is searched.
   */
  search(text: string): SessionHits[] {
    const q = text.replace(/\s+/g, " ").trim().toLowerCase();
    if (!q) {
      return [];
    }
    const has = (value: string) => value.toLowerCase().includes(q);
    return this.sessions.getSessions().flatMap((session) => {
      const { checkpoints } = session;
      const turns = checkpoints.map((c, index) => ({
        turn: c.id,
        n: index + 1,
        label: c.label,
        files: c.files as { path: string }[],
      }));
      if (currentIsTurn(session)) {
        turns.push({
          turn: CURRENT,
          n: checkpoints.length + 1,
          label: session.currentTurnLabel ?? "Current turn",
          files: session.pendingFiles,
        });
      }
      const messages = turns.reverse().flatMap(({ files, ...turn }) => {
        const file = has(turn.label) ? undefined : files.find((f) => has(f.path));
        return has(turn.label) || file
          ? [{ ...turn, ...(file ? { file: file.path } : {}) }]
          : [];
      });
      return messages.length > 0 || has(session.title)
        ? [
            {
              id: session.id,
              messages: messages.slice(0, MAX_HITS),
              more: Math.max(0, messages.length - MAX_HITS),
            },
          ]
        : [];
    });
  }

  // ---- Turn details --------------------------------------------------------

  /** Details of a closed turn. Undefined when it is not (or no longer) there. */
  async details(
    session: AgentSession,
    checkpointId: string,
  ): Promise<TurnDetails | undefined> {
    const index = session.checkpoints.findIndex((c) => c.id === checkpointId);
    const checkpoint = session.checkpoints[index];
    if (!checkpoint) {
      return undefined;
    }
    const { source, label } = checkpoint;
    const trace = source ? await this.traces.get(source, true, label) : undefined;
    const unexplained = trace
      ? unexplainedChanges(checkpoint.files, trace)
      : new Set<string>();
    const files: TurnDetails["files"] = {};
    const rewindable = this.sessions.canRewind(session);
    for (const file of checkpoint.files) {
      const right: Side =
        file.status === "deleted"
          ? null
          : file.blobHash && this.snapshots.blobPath(session.id, file.blobHash);
      files[file.path] = {
        ...(rewindable
          ? await this.countLines(this.stateSide(session, index - 1, file.path), right)
          : {}),
        ...(unexplained.has(file.path) ? { unexplained: true } : {}),
      };
    }
    return {
      ...describe(trace, source !== undefined, label, checkpoint.files),
      files,
    };
  }

  private async currentDetails(session: AgentSession): Promise<TurnDetails> {
    const active = session.status === "active";
    const source = session.currentTurnSource;
    const label = session.currentTurnLabel;
    const trace = source
      ? await this.traces.get(source, !active, label)
      : undefined;
    return {
      ...describe(
        trace,
        source !== undefined,
        label ?? "Current turn",
        session.pendingFiles,
      ),
      // The turn stays open until the next message arrives, but the agent may
      // already have finished it: its transcript says so.
      ...(active
        ? {
            state: !trace?.complete
              ? "running"
              : trace.interrupted
                ? "stopped"
                : "completed",
          }
        : {}),
      files: {},
    };
  }

  /** The trace of a turn the page shows, to find a step it names. */
  traceOf(session: AgentSession, key: string): Promise<TurnTrace | undefined> {
    const checkpoint = session.checkpoints.find((c) => c.id === key);
    const source = checkpoint ? checkpoint.source : session.currentTurnSource;
    if (!source || (!checkpoint && key !== CURRENT)) {
      return Promise.resolve(undefined);
    }
    return checkpoint
      ? this.traces.get(source, true, checkpoint.label)
      : this.traces.get(
          source,
          session.status !== "active",
          session.currentTurnLabel,
        );
  }

  // ---- Files ---------------------------------------------------------------

  private turnFileNote(
    session: AgentSession,
    index: number,
    file: { path: string; status: ChangeStatus; blobHash?: string },
  ): Pick<FileView, "note"> {
    if (file.status !== "deleted" && !file.blobHash) {
      return { note: "Too large to compare" };
    }
    return this.stateSide(session, index - 1, file.path) === undefined
      ? { note: "No earlier copy to compare with" }
      : {};
  }

  /** A file as it is now, compared with `left`. */
  private async changedFile(
    session: AgentSession,
    file: AgentChangedFile,
    left: Side,
    rewindable: boolean,
  ): Promise<FileView> {
    const view: FileView = {
      path: file.path,
      status: file.status,
      canRevert: rewindable,
    };
    if (!rewindable) {
      return view;
    }
    const keep = this.sessions
      .planRevert(session, [file.path])
      .find((a) => a.kind === "keep");
    if (keep?.kind === "keep") {
      view.reason = keep.reason;
    }
    if (left === undefined) {
      view.note = keep
        ? "Can’t be compared or reverted"
        : "No earlier copy to compare with";
      return view;
    }
    if (keep) {
      view.note = "Can’t be reverted";
    }
    const right = file.status === "deleted" ? null : toAbsolutePath(file.path);
    return { ...view, ...(await this.countLines(left, right)) };
  }

  /** Where the session started from, for its cumulative changes. */
  private baselineSide(session: AgentSession, file: AgentChangedFile): Side {
    if (file.status === "created") {
      return null;
    }
    return this.snapshots.hasBaseline(session.id, file.path)
      ? this.snapshots.baselinePath(session.id, file.path)
      : undefined;
  }

  private stateSide(session: AgentSession, index: number, relPath: string): Side {
    const state: FileState = this.sessions.resolveStateAt(session, index, relPath);
    switch (state.kind) {
      case "blob":
        return this.snapshots.blobPath(session.id, state.hash);
      case "baseline":
        return this.snapshots.baselinePath(session.id, relPath);
      case "absent":
        return null;
      case "unknown":
        return undefined;
    }
  }

  /** Lines added and removed between two sides. Empty when they cannot be counted. */
  private async countLines(left: Side, right: Side): Promise<Partial<LineCount>> {
    if (left === undefined || right === undefined) {
      return {};
    }
    const [a, b] = await Promise.all([identify(left), identify(right)]);
    if (a === undefined || b === undefined) {
      return {};
    }
    const key = `${a}|${b}`;
    if (!this.counts.has(key)) {
      const [from, to] = await Promise.all([readText(left), readText(right)]);
      const diff =
        from === undefined || to === undefined ? undefined : diffLines(from, to);
      this.counts.set(key, diff && { added: diff.added, removed: diff.removed });
      if (this.counts.size > MAX_CACHED_COUNTS) {
        this.counts.delete(this.counts.keys().next().value!);
      }
    }
    return this.counts.get(key) ?? {};
  }
}

/**
 * Whether what is not in a checkpoint is a message of its own: the turn in
 * progress, or the only message of a session that ended before a second one.
 * In other closed sessions it is what a restore, a revert or the user changed.
 */
export function currentIsTurn(session: AgentSession): boolean {
  const known =
    session.currentTurnLabel !== undefined ||
    session.currentTurnSource !== undefined;
  return session.status === "active"
    ? known || session.checkpoints.length > 0
    : known && session.checkpoints.length === 0;
}

/** What a click on a step opens: its change to a file, else a file it used. */
export function stepTarget(
  step: TurnStep,
  changed: { path: string }[],
): { opens: "diff" | "file"; path: string } | undefined {
  const written = changed.find((c) =>
    step.files.some(
      (f) => f.access === "write" && pathKey(f.path) === pathKey(c.path),
    ),
  );
  if (written) {
    return { opens: "diff", path: written.path };
  }
  const used = step.files.find((f) => f.inWorkspace);
  return used && { opens: "file", path: used.path };
}

function describe(
  trace: TurnTrace | undefined,
  linked: boolean,
  label: string,
  changed: { path: string }[],
): Omit<TurnDetails, "files" | "state"> {
  // A turn the user named by hand keeps that name.
  const message = trace?.prompt?.trim();
  const named = message !== undefined && promptLabel(message) !== label;
  const text = message?.slice(0, MAX_PROMPT_CHARS);
  return {
    prompt: named ? label : (text ?? label),
    ...(named ? { sent: text } : {}),
    ...(message && message.length > MAX_PROMPT_CHARS ? { cut: true } : {}),
    ...(trace?.startedAt !== undefined ? { startedAt: trace.startedAt } : {}),
    trace: trace ? "ok" : linked ? "unavailable" : "none",
    truncated: trace?.truncated === true,
    steps: stepViews(trace?.steps ?? [], changed),
  };
}

/** Steps worth listing: tool calls, not the agent's messages. */
function stepViews(steps: TurnStep[], changed: { path: string }[]): StepView[] {
  return steps
    .filter((s) => s.kind !== "message")
    .map((step) => {
      const target = stepTarget(step, changed);
      const children = stepViews(step.children ?? [], changed);
      return {
        id: step.id,
        kind: step.kind,
        tool: step.tool,
        title: step.title,
        ...(step.note ? { note: step.note } : {}),
        ...(step.detail && step.detail !== step.title ? { detail: step.detail } : {}),
        status: step.status,
        files: step.files.map((f) => ({
          path: f.path,
          wrote: f.access === "write",
          outside: !f.inWorkspace,
        })),
        ...(step.added !== undefined || step.removed !== undefined
          ? { added: step.added ?? 0, removed: step.removed ?? 0 }
          : {}),
        ...(step.userModified ? { edited: true } : {}),
        ...(target ? { opens: target.opens } : {}),
        ...(children.length > 0 ? { steps: children } : {}),
      };
    });
}

function agentOf(
  source: AgentMessageSource | undefined,
): Pick<TurnView, "agent" | "sourceSession"> {
  if (!source) {
    return {};
  }
  const { agent: id, sessionId } = source;
  return {
    agent: { id, short: AGENT_SHORT_NAME[id], name: AGENT_NAME[id] },
    ...(sessionId ? { sourceSession: sessionId } : {}),
  };
}

function usageView(usage: TurnUsage | undefined): { usage?: UsageView } {
  if (!usage) {
    return {};
  }
  const rows = usageRows(usage);
  if (usage.models?.length) {
    rows.push([usage.models.length === 1 ? "Model" : "Models", usage.models.join(", ")]);
  }
  return {
    usage: {
      summary: `${usage.partial ? "≥ " : ""}${usageSummary(usage)}`,
      rows,
      ...(usage.partial ? { note: PARTIAL_TURN_NOTE } : {}),
    },
  };
}

/** Changes whenever the file does. Undefined when it is not there. */
async function identify(side: string | null): Promise<string | undefined> {
  if (side === null) {
    return "";
  }
  try {
    const stat = await fsp.stat(side);
    return `${side}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return undefined;
  }
}

/** Undefined for files that are too large, binary or unreadable. */
async function readText(side: string | null): Promise<string | undefined> {
  if (side === null) {
    return "";
  }
  try {
    const stat = await fsp.stat(side);
    if (!stat.isFile() || stat.size > MAX_COUNT_BYTES) {
      return undefined;
    }
    const data = await fsp.readFile(side);
    return data.subarray(0, 8192).includes(0) ? undefined : data.toString("utf8");
  } catch {
    return undefined;
  }
}
