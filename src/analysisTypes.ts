// What the code analyzer reports about one source file. Shared by the
// analyzer itself (which runs in its own bundle) and the extension.

export type SymbolKind =
  | "function"
  | "class"
  | "method"
  | "property"
  | "interface"
  | "type"
  | "enum"
  | "namespace"
  | "variable"
  | "module";

/** How an import brings a name into a file. */
export interface ImportBinding {
  /** The module specifier as written ("./a", "react"), or an opaque key for Python. */
  spec: string;
  /** "default", "*" (the whole module) or the exported name. */
  imported: string;
  /** The name it has inside the importing file. */
  local: string;
  typeOnly: boolean;
}

/** `export … from "spec"`: names passed through from another module. */
export interface ReExport {
  spec: string;
  /** "*" re-exports everything; otherwise the names, possibly renamed. */
  names: "*" | { imported: string; exported: string }[];
}

/** A use of an imported name inside one declaration. */
export interface SymbolUse {
  spec: string;
  imported: string;
  /** For a namespace import, the member used (`ns.member`). */
  member?: string;
}

export interface SymbolDecl {
  /** `name`, or `Class.member` for members of a class. */
  name: string;
  kind: SymbolKind;
  /** Part of the file's exports (a member inherits its class's). */
  exported: boolean;
  /** 1-based, inclusive. */
  line: number;
  endLine: number;
  /**
   * Hash of the declaration's tokens: unchanged by whitespace and comments.
   * Two versions of a file differ in a symbol exactly when this differs.
   */
  hash: string;
  uses: SymbolUse[];
}

export interface FileAnalysis {
  /**
   * ast = read with the TypeScript parser; text = read from the text of the
   * statements (Python); none = the file's language is not analyzed.
   */
  method: "ast" | "text" | "none";
  /** Module specifiers the file imports, in source order, without duplicates. */
  specs: string[];
  bindings: ImportBinding[];
  reexports: ReExport[];
  /** Exported name → the declaration behind it, when there is one. */
  exports: { exported: string; decl?: string }[];
  decls: SymbolDecl[];
  /** Set when the file could not be parsed. */
  error?: string;
}

export const EMPTY_ANALYSIS: FileAnalysis = {
  method: "none",
  specs: [],
  bindings: [],
  reexports: [],
  exports: [],
  decls: [],
};

/** The functions the extension needs from the separately bundled analyzer. */
export interface AnalyzerApi {
  version: string;
  /** Module specifiers a JS/TS/Vue/Svelte/Astro file imports (fast: no tree). */
  scanImports(text: string, relPath: string): string[];
  analyze(text: string, relPath: string): FileAnalysis;
}
