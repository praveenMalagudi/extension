// Shared types for Agent Change Guard.

/** Which agent produced the changes. "manual" = user-driven session. */
export type AgentType = "manual" | "claude" | "codex" | "cursor";

/** How a file changed relative to its baseline snapshot. */
export type ChangeStatus = "created" | "modified" | "deleted";

/** Lifecycle status of a session. */
export type SessionStatus = "active" | "ended" | "accepted" | "reverted";

export interface AgentChangedFile {
  /** Workspace-relative path (POSIX separators). */
  path: string;
  status: ChangeStatus;
}

/** A file's state as captured at the end of a checkpoint interval. */
export interface CheckpointFile {
  /** Workspace-relative path (POSIX separators). */
  path: string;
  /** Status relative to the file's state at the previous checkpoint. */
  status: ChangeStatus;
  /**
   * Content-addressed blob holding the file's bytes at checkpoint time.
   * Undefined for deleted files and for files over the size limit
   * (those cannot be diffed or restored for this checkpoint).
   */
  blobHash?: string;
  /**
   * Size and modification time of a file that has no blob: all there is to
   * tell whether it changed again. Missing in checkpoints made by 0.3.0 or older.
   */
  size?: number;
  mtime?: number;
}

/** Location of the agent message that produced a turn, when known. */
export interface AgentMessageSource {
  agent: Extract<AgentType, "claude" | "codex">;
  /** Local transcript JSONL path, used as a reliable fallback target. */
  transcriptPath: string;
  /** Claude/Codex session or thread id, when the platform exposes one. */
  sessionId?: string;
  /** 1-based line number in the local transcript JSONL file. */
  lineNumber?: number;
}

// ---- Token usage ------------------------------------------------------------

/** An agent whose transcripts record what each turn consumed. */
export type UsageAgent = AgentMessageSource["agent"];

/**
 * Tokens an agent consumed, as its own transcript reports them. The four
 * token counts do not overlap: together they are everything the model
 * processed. Neither agent records credits or money, only tokens.
 */
export interface TokenUsage {
  /** Input tokens sent fresh, i.e. not served from the prompt cache. */
  input: number;
  /** Input tokens read back from the prompt cache. */
  cacheRead: number;
  /** Input tokens written to the prompt cache. */
  cacheWrite: number;
  /** Output tokens, including reasoning/thinking. */
  output: number;
  /** Model requests the tokens were spent on. */
  requests: number;
}

/** What one turn (one user message) consumed. */
export interface TurnUsage extends TokenUsage {
  /** Models that answered, in order of first use. */
  models?: string[];
  /** The turn was too long to read completely: the counts are a lower bound. */
  partial?: boolean;
}

/** What all counted turns of one agent consumed in a session. */
export interface AgentUsageTotal extends TokenUsage {
  /** Turns (user messages) counted, whether or not they changed files. */
  turns: number;
}

export type SessionUsage = Partial<Record<UsageAgent, AgentUsageTotal>>;

/**
 * A checkpoint marks an agent-turn boundary (one user message → one turn of
 * work). It records every file that changed since the previous checkpoint
 * (or since the session baseline, for the first one).
 */
export interface Checkpoint {
  id: string;
  /** Usually the user message that started the turn. */
  label: string;
  /** Original agent message location, if the watcher could identify it. */
  source?: AgentMessageSource;
  createdAt: number;
  files: CheckpointFile[];
  /**
   * Tokens the turn consumed, stored when the turn closes so it outlives the
   * agent's transcript. Undefined for manual checkpoints and for turns whose
   * transcript could not be read.
   */
  usage?: TurnUsage;
}

// ---- Turn traces (read on demand from agent transcripts, never persisted) ---

/** What an agent step did. "message" = text the agent wrote to the user. */
export type StepKind =
  | "read"
  | "search"
  | "edit"
  | "write"
  | "delete"
  | "command"
  | "agent"
  | "web"
  | "message"
  | "other";

/** Outcome of a step. "running" = no result recorded yet. */
export type StepStatus = "ok" | "error" | "rejected" | "interrupted" | "running";

export interface StepFile {
  /** Workspace-relative POSIX path, or the absolute path when outside it. */
  path: string;
  inWorkspace: boolean;
  access: "read" | "write";
  /** For writes, how the step changed the file, when the transcript says. */
  change?: ChangeStatus;
}

/** One tool call (or message) the agent made during a turn. */
export interface TurnStep {
  id: string;
  kind: StepKind;
  /** Tool name as the agent called it, e.g. "Edit" or "exec_command". */
  tool: string;
  /** One-line summary: a path, a command, a query. */
  title: string;
  /** The agent's own short description of the step, when it gave one. */
  note?: string;
  /** Full command, subagent prompt or message text (truncated). */
  detail?: string;
  timestamp?: number;
  status: StepStatus;
  files: StepFile[];
  /** Lines added/removed, when the transcript records the patch. */
  added?: number;
  removed?: number;
  /** The user changed the proposed edit before it was applied. */
  userModified?: boolean;
  /** Steps run by a subagent this step launched. */
  children?: TurnStep[];
}

/** Everything the agent did between one user message and the next. */
export interface TurnTrace {
  agent: AgentMessageSource["agent"];
  /** Full text of the user message that started the turn. */
  prompt?: string;
  startedAt?: number;
  /** Timestamp of the last recorded entry of the turn. */
  endedAt?: number;
  steps: TurnStep[];
  /** True when the turn was too long to read completely. */
  truncated: boolean;
  /**
   * True when the transcript shows the agent finished the turn: its last
   * response did not end in a tool call. Absent when that is not known (a
   * running turn, or an agent whose transcript does not say).
   */
  complete?: boolean;
  /** The user stopped the turn before the agent finished it (implies complete). */
  interrupted?: boolean;
  /** Tokens the turn consumed, when the transcript records any. */
  usage?: TurnUsage;
}

/** A file as it was just before a revert or restore touched it. */
export interface UndoFile {
  /** Workspace-relative path (POSIX separators). */
  path: string;
  /** False = there was no such file, so undoing removes it again. */
  existed: boolean;
  /** Hash of what the operation left there; undefined = it removed the file. */
  leftHash?: string;
}

/**
 * Everything needed to undo one revert or restore. The files' contents are
 * kept in the snapshot store under this id.
 */
export interface UndoPoint {
  id: string;
  kind: "revert" | "restore";
  createdAt: number;
  files: UndoFile[];
  /** What the session's status was, when the operation changed it. */
  status?: SessionStatus;
  /** The session's lists before the operation. */
  changedFiles: AgentChangedFile[];
  pendingFiles: AgentChangedFile[];
  rewound?: string[];
}

export interface AgentSession {
  id: string;
  title: string;
  agent: AgentType;
  startedAt: number;
  endedAt?: number;
  /** Cumulative changes vs the session baseline. */
  changedFiles: AgentChangedFile[];
  /** Turn-by-turn history. Empty for purely manual sessions. */
  checkpoints: Checkpoint[];
  /**
   * Changes since the last checkpoint (the in-progress turn). Unlike in
   * `changedFiles`, the status is relative to that checkpoint.
   */
  pendingFiles: AgentChangedFile[];
  /** Label for the in-progress turn (the latest user message). */
  currentTurnLabel?: string;
  /** Source for the in-progress turn's latest user message. */
  currentTurnSource?: AgentMessageSource;
  /** When the in-progress turn's message was noticed. */
  currentTurnAt?: number;
  status: SessionStatus;
  /** Tokens consumed by the turns closed so far, per agent. */
  usage?: SessionUsage;
  /** The in-progress turn's usage is already included in `usage`. */
  currentTurnCounted?: boolean;
  /**
   * `usage` is known to miss turns: a transcript was unreadable, or the
   * session predates usage tracking and was filled in afterwards.
   */
  usagePartial?: boolean;
  /** Set once usage is tracked (or was backfilled) for this session. */
  usageVersion?: 1;
  /** Reverts and restores that can still be undone, oldest first. */
  undos?: UndoPoint[];
  /**
   * Files a revert put back after the session was closed. They no longer are
   * as the last turn left them, which restoring to a turn has to know. (While
   * a session is active, that is what `pendingFiles` says.)
   */
  rewound?: string[];
}
