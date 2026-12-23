import { createHash } from "crypto";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import { EMPTY_ANALYSIS, FileAnalysis, SymbolDecl } from "./analysisTypes";
import {
  AffectedDecl,
  ChangeFlowModel,
  ChangeFlowStats,
  FileDetails,
  FlowEdge,
  FlowNode,
  SymbolChange,
  TurnOption,
} from "./changeFlowTypes";
import { CodeAnalysis, resolveSpec } from "./codeAnalysis";
import { DependencyIndex } from "./dependencyIndex";
import { readContent, turnStates } from "./fileMap";
import { ImportLang, importLang } from "./importGraph";
import { LineDiff, diffLines, splitLines } from "./lineDiff";
import { parsePySpec } from "./pyAnalysis";
import { SnapshotManager } from "./snapshotManager";
import { AgentSession, AgentType, ChangeStatus } from "./types";
import { toAbsolutePath } from "./utils";

/** Dependents drawn at most (direct and indirect together). */
const MAX_DEPENDENTS = 200;
/** Unchanged files a message's changed files import, drawn at most. */
const MAX_DEPENDENCIES = 120;
/** How many imports away from a changed file a dependent may be. */
const MAX_DEPTH = 3;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const ANALYSIS_CACHE_LIMIT = 800;
/** Hunk lines sent per file; the rest is one click away in the diff editor. */
const MAX_DETAIL_LINES = 1500;

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  /** There are stored before/after copies to diff. */
  canDiff: boolean;
}

/** What the panel knows about the turn, passed through into the model. */
export interface TurnMeta {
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
}

/**
 * Builds a message's Change Flow: the files it changed, what changed in each
 * (lines, functions, classes), and how those files connect to each other and
 * to the rest of the project.
 *
 * It takes no part in tracking changes. Which files a message changed, and
 * their content before and after, come from the checkpoints and stored
 * copies the extension already keeps (see turnStates in fileMap.ts). Who
 * imports what comes from the shared DependencyIndex, which is kept current
 * from file events, so a message never triggers a scan of the project: only
 * the files in its own graph are read.
 */
export class ChangeFlows {
  private readonly baselines = new Map<string, Promise<Set<string>>>();
  /** content hash → the file's analysis. */
  private readonly analyses = new Map<string, FileAnalysis>();

  constructor(
    private readonly snapshots: SnapshotManager,
    private readonly index: DependencyIndex,
    private readonly code: CodeAnalysis,
  ) {}

  async build(
    session: AgentSession,
    checkpointIndex: number | undefined,
    changed: ChangedFile[],
    meta: TurnMeta,
    progress?: (done: number, total: number) => void,
  ): Promise<ChangeFlowModel> {
    if (!this.snapshots.hasSessionData(session.id)) {
      return this.empty(
        meta,
        "The stored copies for this session were deleted (this happens when a session is accepted or gets old), so this message's changes can no longer be read.",
      );
    }
    const indexStats = await this.index.ensure(progress);
    const baseline = await this.baselineFiles(session.id);
    const states = await turnStates(session, checkpointIndex, changed, baseline);
    const changedSet = new Set(changed.map((f) => f.path));
    const notes: string[] = [];

    // ---- 1. What changed in each file --------------------------------------
    interface Side {
      before: FileAnalysis;
      after: FileAnalysis;
      existedBefore: boolean;
      existsAfter: boolean;
    }
    const sides = new Map<string, Side>();
    const nodes = new Map<string, FlowNode>();
    const afterAnalysis = new Map<string, FileAnalysis>();
    const impacted = new Map<string, Map<string, Set<string>>>();
    let unreadable = 0;

    for (const f of changed) {
      const p = f.path;
      const beforeState = states.stateBefore(p);
      const existedBefore = beforeState.kind !== "absent";
      const existsAfter = states.existsAfter(p);
      const beforeText = existedBefore ? await readContent(this.snapshots, session.id, p, beforeState, undefined) : undefined;
      const afterText = existsAfter
        ? await readContent(this.snapshots, session.id, p, states.stateAfter(p), states.diskStats.get(p))
        : undefined;
      if ((existedBefore && beforeText === undefined) || (existsAfter && afterText === undefined)) {
        unreadable++;
      }

      let added: number | undefined;
      let removed: number | undefined;
      let approximate = false;
      if (beforeText !== undefined && afterText !== undefined) {
        const d = diffLines(beforeText, afterText);
        [added, removed, approximate] = [d.added, d.removed, d.approximate];
      } else if (!existedBefore && afterText !== undefined) {
        added = splitLines(afterText).length;
        removed = 0;
      } else if (!existsAfter && beforeText !== undefined) {
        added = 0;
        removed = splitLines(beforeText).length;
      }

      const before = beforeText !== undefined ? this.analyze(p, beforeText) : EMPTY_ANALYSIS;
      const after = afterText !== undefined ? this.analyze(p, afterText) : EMPTY_ANALYSIS;
      sides.set(p, { before, after, existedBefore, existsAfter });
      afterAnalysis.set(p, after);
      const symbols = compareDecls(before, after);
      impacted.set(p, impactedExports(symbols));
      nodes.set(p, {
        id: p,
        role: "changed",
        depth: 0,
        status: f.status,
        ...(added !== undefined ? { added, removed } : {}),
        ...(approximate ? { approximate } : {}),
        symbols,
        affected: [],
        analyzed: analyzedKind(existsAfter ? after : before),
        canDiff: f.canDiff,
      });
    }

    // ---- 2. Imports of the changed files -------------------------------------
    const present = changed.filter((f) => sides.get(f.path)!.existsAfter).map((f) => f.path);
    const deleted = changed.filter((f) => sides.get(f.path)!.existedBefore && !sides.get(f.path)!.existsAfter).map((f) => f.path);
    const deletedSet = new Set(deleted);
    const rAfter = this.index.resolver({
      present,
      absent: changed.filter((f) => !sides.get(f.path)!.existsAfter).map((f) => f.path),
    });
    const rWithDeleted = this.index.resolver({ present: [...present, ...deleted] });
    const rBefore = this.index.resolver({
      present: changed.filter((f) => sides.get(f.path)!.existedBefore).map((f) => f.path),
      absent: changed.filter((f) => !sides.get(f.path)!.existedBefore).map((f) => f.path),
    });

    const edges = new Map<string, FlowEdge & { valueUse: boolean }>();
    const edgeFor = (from: string, to: string, kind: FlowEdge["kind"]): FlowEdge & { valueUse: boolean } => {
      const key = `${from}\u0000${to}`;
      let e = edges.get(key);
      if (!e) {
        e = { from, to, kind, names: [], impact: [], typeOnly: false, valueUse: false };
        edges.set(key, e);
      } else if (kind === "broken" || (kind === "added" && e.kind === "import")) {
        e.kind = kind;
      }
      return e;
    };
    /** Specifier → the files it names now, and the deleted files it still names. */
    const resolveCache = new Map<string, { hits: string[]; lost: string[] }>();
    const resolveFor = (from: string, spec: string) => {
      const key = `${from}\u0000${spec}`;
      let r = resolveCache.get(key);
      if (!r) {
        const lang = importLang(from);
        const hits = resolveSpec(from, lang, spec, rAfter);
        const lost = hits.length || !deletedSet.size
          ? []
          : resolveSpec(from, lang, spec, rWithDeleted).filter((h) => deletedSet.has(h));
        r = { hits, lost };
        resolveCache.set(key, r);
      }
      return r;
    };
    const unchangedNode = (p: string, role: FlowNode["role"], depth: number): FlowNode => {
      let n = nodes.get(p);
      if (!n) {
        n = { id: p, role, depth, symbols: [], affected: [], analyzed: "none", canDiff: false };
        nodes.set(p, n);
      }
      return n;
    };
    let droppedDependencies = 0;

    /** Add the edges for one analyzed file: what it imports, among the nodes so far. */
    const wire = (from: string, a: FileAnalysis, mayCreate: boolean, previous?: Set<string>): void => {
      for (const spec of a.specs) {
        const { hits, lost } = resolveFor(from, spec);
        for (const to of lost) {
          if (nodes.has(to)) {
            edgeFor(from, to, "broken");
          }
        }
        for (const to of hits) {
          if (to === from) {
            continue;
          }
          if (!nodes.has(to)) {
            if (!mayCreate) {
              continue;
            }
            if ([...nodes.values()].filter((n) => n.role === "dependency").length >= MAX_DEPENDENCIES) {
              droppedDependencies++;
              continue;
            }
            unchangedNode(to, "dependency", 1);
          }
          edgeFor(from, to, previous && !previous.has(to) ? "added" : "import");
        }
      }
      // The names each import brings in, for the edge labels.
      const lang = importLang(from);
      for (const b of a.bindings) {
        const named = new Set(
          bindingSpecs(a, b.spec, lang).flatMap((spec) => resolveFor(from, spec).hits),
        );
        for (const to of named) {
          const e = edges.get(`${from}\u0000${to}`);
          if (e) {
            if (!e.names.includes(b.imported)) {
              e.names.push(b.imported);
            }
            e.valueUse ||= !b.typeOnly;
          }
        }
      }
      for (const r of a.reexports) {
        for (const to of resolveFor(from, r.spec).hits) {
          const e = edges.get(`${from}\u0000${to}`);
          if (e) {
            e.valueUse = true;
            const names = r.names === "*" ? ["*"] : r.names.map((n) => n.imported);
            for (const n of names) {
              if (!e.names.includes(n)) {
                e.names.push(n);
              }
            }
          }
        }
      }
    };

    for (const f of changed) {
      const s = sides.get(f.path)!;
      if (!s.existsAfter) {
        continue;
      }
      // Imports the file already had before the message, to tell which are new.
      let previous: Set<string> | undefined;
      if (s.existedBefore && s.before.method !== "none") {
        const lang = importLang(f.path);
        previous = new Set(s.before.specs.flatMap((spec) => resolveSpec(f.path, lang, spec, rBefore)));
      }
      wire(f.path, s.after, true, previous);
    }

    // ---- 3. Files that import the changed files -------------------------------
    let omitted = 0;
    let frontier = [...changed.map((f) => f.path)];
    let dependentCount = 0;
    for (let depth = 1; depth <= MAX_DEPTH && frontier.length; depth++) {
      const candidates = new Set<string>();
      for (const x of frontier) {
        const users = deletedSet.has(x) ? this.index.importersOfMissing(x) : this.index.importersOf(x);
        for (const d of users) {
          const known = nodes.get(d);
          if (!changedSet.has(d) && (!known || known.role !== "dependent")) {
            candidates.add(d);
          }
        }
      }
      let list = [...candidates].sort();
      const room = MAX_DEPENDENTS - dependentCount;
      if (list.length > room) {
        omitted += list.length - Math.max(room, 0);
        list = rankByCloseness(list, [...changedSet]).slice(0, Math.max(room, 0));
      }
      const level = new Set(frontier);
      const accepted: string[] = [];
      for (const d of list) {
        const text = await readWorkspaceText(d);
        if (text === undefined) {
          continue;
        }
        const a = this.analyze(d, text);
        // Keep only files whose own source imports something at the last level.
        const reaches = a.specs.some((spec) => {
          const { hits, lost } = resolveFor(d, spec);
          return [...hits, ...lost].some((h) => level.has(h));
        });
        if (!reaches) {
          continue;
        }
        const node = nodes.get(d);
        if (node) {
          node.role = "dependent";
          node.depth = depth;
          node.analyzed = analyzedKind(a);
        } else {
          unchangedNode(d, "dependent", depth).analyzed = analyzedKind(a);
        }
        afterAnalysis.set(d, a);
        accepted.push(d);
        dependentCount++;
      }
      for (const d of accepted) {
        wire(d, afterAnalysis.get(d)!, false);
      }
      frontier = accepted;
    }
    // Unchanged files the changed ones import, that were not found as dependents, are dependencies.
    for (const n of nodes.values()) {
      if (n.role === "dependency" && !afterAnalysis.has(n.id)) {
        n.analyzed = "none";
      }
    }

    // ---- 4. Which changed symbols each file uses ---------------------------------
    const usage = new Map<string, Map<string, Set<string>>>(); // file → exported name → users
    const order = [...nodes.values()].sort((a, b) => a.depth - b.depth);
    for (const node of order) {
      const a = afterAnalysis.get(node.id);
      if (!a || a.method === "none") {
        continue;
      }
      const lang = importLang(node.id);
      const affected = new Map<string, AffectedDecl>();
      const mine = impacted.get(node.id) ?? new Map<string, Set<string>>();
      /** The changed symbols of `to` that a use of `imported[.member]` reaches. */
      const reach = (to: string, imported: string, member?: string): string[] => {
        const names = impacted.get(to);
        if (!names) {
          return [];
        }
        if (imported === "*") {
          return member && names.has(member) ? [member] : [];
        }
        return names.has(imported) ? [imported] : [];
      };
      const noteUse = (to: string, name: string): void => {
        const e = edges.get(`${node.id}\u0000${to}`);
        if (e && !e.impact.includes(name)) {
          e.impact.push(name);
        }
        let users = usage.get(to);
        if (!users) {
          users = new Map();
          usage.set(to, users);
        }
        let set = users.get(name);
        if (!set) {
          set = new Set();
          users.set(name, set);
        }
        set.add(node.id);
      };
      for (const decl of a.decls) {
        for (const u of decl.uses) {
          for (const spec of bindingSpecs(a, u.spec, lang)) {
            for (const to of resolveFor(node.id, spec).hits) {
              for (const name of reach(to, u.imported, u.member)) {
                noteUse(to, name);
                const d = affected.get(decl.name) ?? {
                  name: decl.name,
                  kind: decl.kind,
                  line: decl.line,
                  endLine: decl.endLine,
                  uses: [],
                };
                const label = `${path.posix.basename(to)}: ${name}`;
                if (!d.uses.includes(label)) {
                  d.uses.push(label);
                }
                affected.set(decl.name, d);
              }
            }
          }
        }
      }
      // Imports used outside any declaration still make the edge matter.
      for (const b of a.bindings) {
        for (const spec of bindingSpecs(a, b.spec, lang)) {
          for (const to of resolveFor(node.id, spec).hits) {
            if (b.imported !== "*") {
              for (const name of reach(to, b.imported)) {
                noteUse(to, name);
              }
            }
          }
        }
      }
      if (node.role !== "changed") {
        node.affected = [...affected.values()];
        // Pass the effect on: what this file re-exports, and what it exports that uses a changed symbol.
        for (const r of a.reexports) {
          for (const to of resolveFor(node.id, r.spec).hits) {
            const theirs = impacted.get(to);
            if (!theirs) {
              continue;
            }
            const pairs =
              r.names === "*"
                ? [...theirs.keys()].filter((k) => k !== "default").map((k) => ({ imported: k, exported: k }))
                : r.names;
            for (const { imported, exported } of pairs) {
              if (theirs.has(imported)) {
                mine.set(exported, theirs.get(imported)!);
              }
            }
          }
        }
        for (const ex of a.exports) {
          const decl = ex.decl;
          if (decl && [...affected.keys()].some((k) => k === decl || k.startsWith(`${decl}.`))) {
            mine.set(ex.exported, new Set([decl]));
          }
        }
        if (mine.size) {
          impacted.set(node.id, mine);
        }
      }
    }

    // ---- 5. Finish: counts, shared files, notes ------------------------------------
    for (const [file, users] of usage) {
      const node = nodes.get(file);
      if (!node) {
        continue;
      }
      for (const s of node.symbols) {
        const files = new Set<string>();
        for (const name of s.exportedAs) {
          users.get(name)?.forEach((u) => files.add(u));
        }
        s.usedBy = files.size;
      }
    }
    const touching = new Map<string, Set<string>>();
    for (const e of edges.values()) {
      for (const [other, mine] of [[e.from, e.to], [e.to, e.from]] as const) {
        if (changedSet.has(mine) && !changedSet.has(other)) {
          let set = touching.get(other);
          if (!set) {
            set = new Set();
            touching.set(other, set);
          }
          set.add(mine);
        }
      }
    }
    for (const [file, set] of touching) {
      if (set.size >= 2) {
        const n = nodes.get(file);
        if (n) {
          n.shared = true;
        }
      }
    }

    const method = this.analysisMethod(nodes);
    if (!this.code.astAvailable) {
      notes.push(
        `The TypeScript analyzer could not be loaded (${this.code.error ?? "unknown error"}). Files are read from the text of their import statements only, so no functions or classes are shown.`,
      );
    }
    if ([...nodes.values()].some((n) => n.analyzed === "text" && /\.pyi?$/.test(n.id))) {
      notes.push(
        "Python files are read from the text of their statements, not with a parser: functions and classes are found by indentation, and uses of imported names by word match.",
      );
    }
    if (checkpointIndex !== undefined) {
      notes.push("Files that import the changed files are found as the project is now; edits made after this message may have changed them.");
    }
    if (omitted > 0) {
      notes.push(`${omitted} more file${omitted === 1 ? "" : "s"} import the changed files; only the ${MAX_DEPENDENTS} closest are shown.`);
    }
    if (droppedDependencies > 0) {
      notes.push(`${droppedDependencies} more imported file${droppedDependencies === 1 ? " is" : "s are"} not shown.`);
    }
    if (unreadable > 0) {
      notes.push(`${unreadable} changed file${unreadable === 1 ? " was" : "s were"} too large or not text, so ${unreadable === 1 ? "its" : "their"} lines and symbols are not shown.`);
    }
    if (indexStats.limited) {
      notes.push("The project has more source files than the dependency index covers, so some dependents may be missing.");
    }
    if (this.index.aliasError) {
      notes.push(`Path aliases are not used: ${this.index.aliasError}.`);
    }

    const list = [...nodes.values()];
    const stats = tally(list, changed);
    return {
      key: meta.key,
      sessionTitle: meta.sessionTitle,
      agent: meta.agent,
      position: meta.position,
      label: meta.label,
      prompt: meta.prompt,
      time: meta.time,
      live: meta.live,
      hasPrev: meta.hasPrev,
      hasNext: meta.hasNext,
      turns: meta.turns,
      nodes: list,
      edges: [...edges.values()].map(({ valueUse, ...e }) => ({ ...e, typeOnly: e.names.length > 0 && !valueUse })),
      stats,
      analysis: {
        method,
        ...(this.code.astAvailable ? {} : { error: this.code.error }),
        textFiles: list.filter((n) => n.analyzed === "text").length,
      },
      index: {
        files: indexStats.files,
        sourceFiles: indexStats.sourceFiles,
        parsed: indexStats.parsed,
        reused: indexStats.reused,
        ms: indexStats.ms,
        limited: indexStats.limited,
      },
      notes,
      omitted,
    };
  }

  /** The message's diff of one changed file, for the details panel. */
  async details(
    session: AgentSession,
    checkpointIndex: number | undefined,
    changed: ChangedFile[],
    file: string,
  ): Promise<FileDetails> {
    const baseline = await this.baselineFiles(session.id);
    const states = await turnStates(session, checkpointIndex, changed, baseline);
    const beforeState = states.stateBefore(file);
    const existsBefore = beforeState.kind !== "absent";
    const existsAfter = states.existsAfter(file);
    const before = existsBefore ? await readContent(this.snapshots, session.id, file, beforeState, undefined) : "";
    const after = existsAfter
      ? await readContent(this.snapshots, session.id, file, states.stateAfter(file), states.diskStats.get(file))
      : "";
    if (before === undefined || after === undefined) {
      return { path: file, hunks: [], truncated: false, note: "This file is too large or is not text, so its changes cannot be shown here." };
    }
    return limitDetails(file, diffLines(before, after));
  }

  /** Forget the dependency index and build it again on next use. */
  resetIndex(): void {
    this.index.reset();
  }

  // ---- Helpers ---------------------------------------------------------------------

  private analyze(relPath: string, text: string): FileAnalysis {
    const key = createHash("sha1").update(path.posix.extname(relPath)).update("\u0000").update(text).digest("hex");
    const hit = this.analyses.get(key);
    if (hit) {
      return hit;
    }
    const result = this.code.analyze(relPath, text);
    this.analyses.set(key, result);
    for (const k of this.analyses.keys()) {
      if (this.analyses.size <= ANALYSIS_CACHE_LIMIT) {
        break;
      }
      this.analyses.delete(k);
    }
    return result;
  }

  private baselineFiles(sessionId: string): Promise<Set<string>> {
    let list = this.baselines.get(sessionId);
    if (!list) {
      list = this.snapshots.listBaselineFiles(sessionId).then((paths) => new Set(paths));
      this.baselines.set(sessionId, list);
      for (const k of this.baselines.keys()) {
        if (this.baselines.size <= 4) {
          break;
        }
        this.baselines.delete(k);
      }
    }
    return list;
  }

  private analysisMethod(nodes: Map<string, FlowNode>): "ast" | "partial" | "text" {
    if (!this.code.astAvailable) {
      return "text";
    }
    return [...nodes.values()].some((n) => n.analyzed === "text") ? "partial" : "ast";
  }

  private empty(meta: TurnMeta, unavailable: string): ChangeFlowModel {
    return {
      ...meta,
      nodes: [],
      edges: [],
      stats: tally([], []),
      analysis: { method: this.code.astAvailable ? "ast" : "text", textFiles: 0 },
      index: { files: 0, sourceFiles: 0, parsed: 0, reused: 0, ms: 0, limited: false },
      notes: [],
      omitted: 0,
      unavailable,
    };
  }
}

// ---- Pure helpers (exported for tests) ---------------------------------------------------

/** What a message did to a file's functions, classes and other declarations. */
export function compareDecls(before: FileAnalysis, after: FileAnalysis): SymbolChange[] {
  const out: SymbolChange[] = [];
  const b = new Map(before.decls.map((d) => [d.name, d]));
  const a = new Map(after.decls.map((d) => [d.name, d]));
  const exportedAs = (analysis: FileAnalysis, d: SymbolDecl): string[] => {
    const owner = d.name.includes(".") ? d.name.slice(0, d.name.indexOf(".")) : d.name;
    return analysis.exports.filter((e) => e.decl === owner).map((e) => e.exported);
  };
  const entry = (d: SymbolDecl, change: SymbolChange["change"], analysis: FileAnalysis): SymbolChange => ({
    name: d.name,
    kind: d.kind,
    change,
    exported: d.exported,
    line: d.line,
    endLine: d.endLine,
    exportedAs: exportedAs(analysis, d),
    usedBy: 0,
  });
  for (const d of after.decls) {
    const old = b.get(d.name);
    if (!old) {
      out.push(entry(d, "added", after));
    } else if (old.hash !== d.hash || old.exported !== d.exported) {
      const e = entry(d, "modified", after);
      // A symbol exported under a name before and not now still affects its users.
      for (const name of exportedAs(before, old)) {
        if (!e.exportedAs.includes(name)) {
          e.exportedAs.push(name);
        }
      }
      out.push(e);
    }
  }
  for (const d of before.decls) {
    if (!a.has(d.name)) {
      out.push(entry(d, "removed", before));
    }
  }
  if (JSON.stringify(before.reexports) !== JSON.stringify(after.reexports)) {
    out.push({
      name: "(re-exports)",
      kind: "module",
      change: "modified",
      exported: true,
      line: 0,
      endLine: 0,
      exportedAs: [],
      usedBy: 0,
    });
  }
  return out.sort((x, y) => x.line - y.line || x.name.localeCompare(y.name));
}

/** Exported name → the changed declarations behind it. */
export function impactedExports(symbols: SymbolChange[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const s of symbols) {
    for (const name of s.exportedAs) {
      let set = out.get(name);
      if (!set) {
        set = new Set();
        out.set(name, set);
      }
      set.add(s.name);
    }
  }
  return out;
}

function analyzedKind(a: FileAnalysis): FlowNode["analyzed"] {
  if (a.error) {
    return "none";
  }
  return a.method === "ast" ? "ast" : a.method === "text" ? "text" : "none";
}

/**
 * The specifiers that stand for a binding's import. For JavaScript this is the
 * binding's own specifier; a Python `from m import a` binding names one of
 * the names of its statement's specifier.
 */
function bindingSpecs(a: FileAnalysis, spec: string, lang: ImportLang | undefined): string[] {
  if (lang !== "py") {
    return [spec];
  }
  // A Python binding's spec already names a single imported name: resolvable as it is.
  return parsePySpec(spec) ? [spec] : [];
}

/** Files closest, by shared folders, to the changed files come first. */
function rankByCloseness(files: string[], changed: string[]): string[] {
  const dirs = changed.map((p) => path.posix.dirname(p).split("/"));
  const score = (f: string): number => {
    const parts = path.posix.dirname(f).split("/");
    let best = 0;
    for (const d of dirs) {
      let n = 0;
      while (n < d.length && n < parts.length && d[n] === parts[n]) {
        n++;
      }
      best = Math.max(best, n);
    }
    return best;
  };
  return files
    .map((f) => ({ f, s: score(f) }))
    .sort((x, y) => y.s - x.s || x.f.localeCompare(y.f))
    .map((x) => x.f);
}

async function readWorkspaceText(rel: string): Promise<string | undefined> {
  const abs = toAbsolutePath(rel);
  if (!abs) {
    return undefined;
  }
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(abs);
  } catch {
    return undefined;
  }
  if (!stat.isFile() || stat.size > MAX_READ_BYTES) {
    return undefined;
  }
  try {
    return await fsp.readFile(abs, "utf8");
  } catch {
    return undefined;
  }
}

function tally(nodes: FlowNode[], changed: ChangedFile[]): ChangeFlowStats {
  const stats: ChangeFlowStats = {
    created: 0,
    modified: 0,
    deleted: 0,
    added: 0,
    removed: 0,
    symbolsAdded: 0,
    symbolsModified: 0,
    symbolsRemoved: 0,
    dependencies: 0,
    dependents: 0,
    indirectDependents: 0,
    impactedFiles: 0,
  };
  for (const f of changed) {
    stats[f.status]++;
  }
  for (const n of nodes) {
    stats.added += n.added ?? 0;
    stats.removed += n.removed ?? 0;
    for (const s of n.symbols) {
      if (s.name === "(re-exports)") {
        continue;
      }
      if (s.change === "added") {
        stats.symbolsAdded++;
      } else if (s.change === "modified") {
        stats.symbolsModified++;
      } else {
        stats.symbolsRemoved++;
      }
    }
    if (n.role === "dependency") {
      stats.dependencies++;
    } else if (n.role === "dependent") {
      stats.dependents++;
      if (n.depth > 1) {
        stats.indirectDependents++;
      }
      if (n.affected.length) {
        stats.impactedFiles++;
      }
    }
  }
  return stats;
}

function limitDetails(file: string, diff: LineDiff): FileDetails {
  let budget = MAX_DETAIL_LINES;
  const hunks = [];
  let truncated = false;
  for (const h of diff.hunks) {
    if (budget <= 0) {
      truncated = true;
      break;
    }
    if (h.lines.length > budget) {
      hunks.push({ ...h, lines: h.lines.slice(0, budget) });
      truncated = true;
      budget = 0;
      break;
    }
    hunks.push(h);
    budget -= h.lines.length;
  }
  return {
    path: file,
    hunks,
    truncated,
    ...(diff.hunks.length === 0 ? { note: "No line changes." } : {}),
  };
}
