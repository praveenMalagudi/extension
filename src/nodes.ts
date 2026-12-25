import { AgentChangedFile, AgentSession, Checkpoint } from "./types";

/**
 * What a command acts on. The sidebar and the flow panels pass one; from the
 * command palette there is none, and the command asks.
 */
export type TreeNode =
  | { kind: "session"; session: AgentSession }
  | {
      kind: "checkpoint";
      sessionId: string;
      index: number;
      checkpoint: Checkpoint;
    }
  /** The in-progress turn, or what changed after a closed session's last turn. */
  | { kind: "pendingGroup"; session: AgentSession }
  | {
      kind: "file";
      sessionId: string;
      file: AgentChangedFile;
      /** Set when the file belongs to a checkpoint (turn diff). */
      checkpointIndex?: number;
      blobHash?: string;
      /** Belongs to the in-progress turn: its diff is against the last turn. */
      pending?: boolean;
    };
