// The data Change Flow sends to its webview, as JSON. Every relationship in
// it comes from the source code: an import statement the parser read, or a
// reference to an imported name that the syntax tree shows.

import { ChangeStatus } from "./types";
import { SymbolKind } from "./analysisTypes";
import { AgentType } from "./types";

export type NodeRole = "changed" | "dependency" | "dependent";

/** One function, class, method, type… that the message added, modified or removed. */
export interface SymbolChange {
  name: string;
  kind: SymbolKind;
  change: "added" | "modified" | "removed";
  exported: boolean;
  /** 1-based lines in the new file (the old file for a removed symbol). */
  line: number;
  endLine: number;
  /** Names it is exported as. */
  exportedAs: string[];
  /** How many files in the graph use it. */
  usedBy: number;
}

/** A function or class in a non-changed file that uses a changed symbol. */
export interface AffectedDecl {
  name: string;
  kind: SymbolKind;
  line: number;
  endLine: number;
  /** The changed symbols it uses, as `file.symbol`. */
  uses: string[];
}

export interface FlowNode {
  /** Workspace-relative path; also the node's id. */
  id: string;
  role: NodeRole;
  /** 0 = changed; for dependents, how many imports away from a changed file. */
  depth: number;
  status?: ChangeStatus;
  added?: number;
  removed?: number;
  /** The line counts are upper bounds: the file was too different to compare exactly. */
  approximate?: boolean;
  symbols: SymbolChange[];
  /** Non-changed files: the functions and classes that use changed symbols. */
  affected: AffectedDecl[];
  /**
   * How the file was read: ast = TypeScript parser, text = from the text of
   * its statements, none = not analyzed (not source code, or too large).
   */
  analyzed: "ast" | "text" | "none";
  /** A non-changed file connected to two or more changed files. */
  shared?: boolean;
  /** Changed file with stored before/after copies to diff. */
  canDiff: boolean;
}

export interface FlowEdge {
  /** The importing file. */
  from: string;
  /** The imported file. */
  to: string;
  /**
   * import = imports it; added = the import is new in this message;
   * broken = still imports a file this message deleted.
   */
  kind: "import" | "added" | "broken";
  /** Names imported ("default", "*" for a whole module). Empty for `import "x"`. */
  names: string[];
  /** Changed symbols of `to` that `from` uses. */
  impact: string[];
  typeOnly: boolean;
}

export interface TurnOption {
  /** Checkpoint id; undefined for the in-progress turn. */
  id?: string;
  label: string;
  files: number;
  current: boolean;
}

export interface ChangeFlowStats {
  created: number;
  modified: number;
  deleted: number;
  added: number;
  removed: number;
  symbolsAdded: number;
  symbolsModified: number;
  symbolsRemoved: number;
  dependencies: number;
  dependents: number;
  indirectDependents: number;
  /** Files that use a changed symbol. */
  impactedFiles: number;
}

export interface ChangeFlowModel {
  /** Identity of the turn, so the webview keeps its view across updates. */
  key: string;
  sessionTitle: string;
  agent: AgentType;
  position: string;
  label: string;
  prompt: string;
  time: number;
  live: boolean;
  hasPrev: boolean;
  hasNext: boolean;
  turns: TurnOption[];
  nodes: FlowNode[];
  edges: FlowEdge[];
  stats: ChangeFlowStats;
  analysis: {
    /** ast = all source read with the parser; partial = some files read as text; text = no parser. */
    method: "ast" | "partial" | "text";
    error?: string;
    textFiles: number;
  };
  /** The shared dependency index behind the dependents. */
  index: {
    files: number;
    sourceFiles: number;
    parsed: number;
    reused: number;
    ms: number;
    limited: boolean;
  };
  /** Things the viewer should know about how complete the graph is. */
  notes: string[];
  /** Dependents found but not drawn, because of the size limits. */
  omitted: number;
  /** Set when the graph could not be built. */
  unavailable?: string;
}

/** What a click on a changed file shows: the message's diff of it. */
export interface FileDetails {
  path: string;
  hunks: import("./lineDiff").Hunk[];
  /** More changed lines than are listed; open the diff to see them all. */
  truncated: boolean;
  /** Why no hunks, when there are none to show. */
  note?: string;
}
