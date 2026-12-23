import * as fs from "fs";
import * as fsp from "fs/promises";
import {
  ImportLang,
  PathAliases,
  PyImport,
  Resolver,
  importLang,
  isUnreadCode,
  parseJsImports,
  parsePyImports,
  pathAliases,
  resolveJsImport,
  resolvePyImport,
} from "./importGraph";
import { SnapshotManager } from "./snapshotManager";
import { pathKey } from "./turnTrace";
import { AgentSession, ChangeStatus, CheckpointFile } from "./types";
import { toAbsolutePath } from "./utils";

/** Files larger than this are not read for imports (bundles, generated code). */
const MAX_PARSE_BYTES = 2 * 1024 * 1024;
/** Source files read per map when looking for files that use a changed file. */
const MAX_SCAN_FILES = 30_000;
/** Files that use a changed file, kept per map; the rest are counted. */
const MAX_DEPENDENTS = 300;
const READ_BATCH = 48;
const PARSE_CACHE_LIMIT = 60_000;
const RESULT_CACHE_LIMIT = 20;
const BASELINE_CACHE_LIMIT = 4;
const ALIAS_CONFIGS = ["tsconfig.json", "jsconfig.json"];

export interface MapNode {
  path: string;
  /** changed = changed in this turn; dependent = imports a changed file, not changed. */
  role: "changed" | "dependent";
  status?: ChangeStatus;
}

export interface MapEdge {
  /** The importing file. */
  from: string;
  /** The imported file. */
  to: string;
  /**
   * import = imports it; added = the import is new this turn (in a file that
   * existed before); broken = imports a file this turn deleted.
   */
  kind: "import" | "added" | "broken";
}

/** One turn's file map, sent to the Turn Flow webview as JSON. */
export interface FileMap {
  /** Set when no map can be built; everything else is then empty. */
  unavailable?: string;
  /** Built from the files on disk (in-progress turn), not stored copies. */
  live: boolean;
  nodes: MapNode[];
  edges: MapEdge[];
  /** Changed files in languages whose imports are not read. */
  notRead: string[];
  /** Changed files in a read language whose content could not be read. */
  unreadable: string[];
  /** Files that use a changed file, before the MAX_DEPENDENTS cap. */
  dependentsTotal: number;
  /** Source files read to find the files that use changed files. */
  scanned: number;
  /** Source files skipped while looking: too large, binary or unreadable. */
  skipped: number;
  /** The search stopped at MAX_SCAN_FILES files. */
  scanLimited: boolean;
  /** The config path aliases were read from. */
  aliasSource?: string;
  /** Why the alias config could not be used. */
  aliasError?: string;
}

/** Where a file's content at some point of the session can be read. */
export type ContentState =
  | { kind: "blob"; hash: string }
  | { kind: "baseline" }
  | { kind: "workspace" }
  | { kind: "absent" }
  /** Changed but too large to store. */
  | { kind: "unknown" };

type Parsed =
  | { lang: "js"; specs: string[] }
  | { lang: "py"; imports: PyImport[] };

const ABSENT: ContentState = { kind: "absent" };
const BASELINE: ContentState = { kind: "baseline" };
const WORKSPACE: ContentState = { kind: "workspace" };
const UNKNOWN: ContentState = { kind: "unknown" };

/**
 * Where each file's content stood at the start and at the end of a turn, from
 * the same stored copies the turn's diffs use (checkpoint blobs and the
 * session baseline). The in-progress turn's changed files are read from disk.
 * Shared by the File map and Change Flow.
 */
export interface TurnStates {
  closed: boolean;
  /** The last stored state of every path before this turn. */
  before: Map<string, CheckpointFile>;
  /** The turn's own checkpoint files; undefined for the in-progress turn. */
  turnFiles: Map<string, CheckpointFile> | undefined;
  /** Changed files that are read from disk (the in-progress turn). */
  onDisk: Set<string>;
  diskStats: Map<string, fs.Stats | undefined>;
  stateBefore(p: string): ContentState;
  stateAfter(p: string): ContentState;
  existsAfter(p: string): boolean;
}

export async function turnStates(
  session: AgentSession,
  checkpointIndex: number | undefined,
  changed: { path: string; status: ChangeStatus }[],
  baseline: Set<string>,
): Promise<TurnStates> {
  const closed = checkpointIndex !== undefined;
  const prevIndex = closed ? checkpointIndex - 1 : session.checkpoints.length - 1;
  const before = new Map<string, CheckpointFile>();
  for (let i = 0; i <= prevIndex; i++) {
    for (const f of session.checkpoints[i].files) {
      before.set(f.path, f);
    }
  }
  const turnFiles = closed
    ? new Map(session.checkpoints[checkpointIndex].files.map((f) => [f.path, f]))
    : undefined;
  const onDisk = closed ? new Set<string>() : new Set(changed.map((f) => f.path));
  /** Changed files that existed before, whether or not a copy was stored. */
  const existed = new Set(changed.filter((f) => f.status !== "created").map((f) => f.path));

  const stateBefore = (p: string): ContentState => {
    const f = before.get(p);
    return f ? checkpointState(f) : baseline.has(p) ? BASELINE : existed.has(p) ? UNKNOWN : ABSENT;
  };
  const stateAfter = (p: string): ContentState => {
    const f = turnFiles?.get(p);
    if (f) {
      return checkpointState(f);
    }
    return onDisk.has(p) ? WORKSPACE : stateBefore(p);
  };

  const diskStats = new Map<string, fs.Stats | undefined>();
  await Promise.all(
    [...onDisk].map(async (p) => {
      const abs = toAbsolutePath(p);
      diskStats.set(p, abs ? await fsp.stat(abs).catch(() => undefined) : undefined);
    }),
  );
  const existsAfter = (p: string): boolean => {
    const s = stateAfter(p);
    return s.kind === "workspace"
      ? diskStats.get(p)?.isFile() === true
      : s.kind !== "absent";
  };
  return { closed, before, turnFiles, onDisk, diskStats, stateBefore, stateAfter, existsAfter };
}

/**
 * The text of a file in a given state, or undefined when it is absent,
 * unreadable, too large or binary.
 */
export async function readContent(
  snapshots: SnapshotManager,
  sessionId: string,
  relPath: string,
  state: ContentState,
  stat: fs.Stats | undefined,
): Promise<string | undefined> {
  let data: Buffer | undefined;
  switch (state.kind) {
    case "blob":
      data = await snapshots.readBlob(sessionId, state.hash);
      break;
    case "baseline":
      data = await snapshots.readBaseline(sessionId, relPath);
      break;
    case "workspace": {
      const abs = toAbsolutePath(relPath);
      if (abs && (!stat || stat.size <= MAX_PARSE_BYTES)) {
        data = await fsp.readFile(abs).catch(() => undefined);
      }
      break;
    }
    default:
      return undefined;
  }
  if (!data || data.length > MAX_PARSE_BYTES || looksBinary(data)) {
    return undefined;
  }
  return data.toString("utf8");
}

/**
 * Builds a turn's file map: the files it changed, the imports between them,
 * and the files that import a changed file without being changed.
 *
 * Imports are read from the workspace as it was at the end of the turn,
 * using the same stored copies as the turn's diffs (checkpoint blobs and
 * the session baseline), so an old turn is mapped as it was, not as the
 * files are now. The in-progress turn reads its changed files from disk.
 */
export class FileMaps {
  /** contentKey → parsed imports; null = could not be read. */
  private readonly parsed = new Map<string, Parsed | null>();
  /** Closed turns never change: their maps are kept. */
  private readonly results = new Map<string, FileMap>();
  private readonly baselines = new Map<string, Promise<Set<string>>>();

  constructor(private readonly snapshots: SnapshotManager) {}

  /**
   * @param checkpointIndex the turn's checkpoint; undefined = the session's
   *   in-progress (or uncheckpointed) changes.
   * @param changed the files the turn changed, as the panel lists them.
   */
  async build(
    session: AgentSession,
    checkpointIndex: number | undefined,
    changed: { path: string; status: ChangeStatus }[],
  ): Promise<FileMap> {
    const closed = checkpointIndex !== undefined;
    if (!this.snapshots.hasSessionData(session.id)) {
      return emptyMap(
        !closed,
        "The stored copies for this session were deleted (this happens when a session is accepted or gets old), so its imports can no longer be read.",
      );
    }
    const resultKey = closed
      ? `${session.id}:${session.checkpoints[checkpointIndex]?.id}`
      : undefined;
    const cached = resultKey ? this.results.get(resultKey) : undefined;
    if (cached) {
      return cached;
    }
    const map = await this.compute(session, checkpointIndex, changed);
    if (resultKey) {
      this.results.set(resultKey, map);
      trim(this.results, RESULT_CACHE_LIMIT);
    }
    return map;
  }

  private async compute(
    session: AgentSession,
    checkpointIndex: number | undefined,
    changed: { path: string; status: ChangeStatus }[],
  ): Promise<FileMap> {
    const baseline = await this.baselineFiles(session.id);
    const { closed, before, turnFiles, onDisk, diskStats, stateBefore, stateAfter, existsAfter } =
      await turnStates(session, checkpointIndex, changed, baseline);

    const universe = new Set<string>([
      ...baseline,
      ...before.keys(),
      ...(turnFiles?.keys() ?? []),
      ...onDisk,
    ]);
    const afterIndex = new Map<string, string>();
    for (const p of universe) {
      if (existsAfter(p)) {
        afterIndex.set(pathKey(p), p);
      }
    }
    const beforeIndex = new Map(afterIndex);
    const deletedIndex = new Map<string, string>();
    const existedBefore = new Set<string>();
    for (const { path: p } of changed) {
      const was = stateBefore(p).kind !== "absent";
      const is = afterIndex.has(pathKey(p));
      if (was) {
        existedBefore.add(p);
        beforeIndex.set(pathKey(p), p);
        if (!is) {
          deletedIndex.set(pathKey(p), p);
        }
      } else if (is) {
        beforeIndex.delete(pathKey(p));
      }
    }

    // Path aliases, as the root config stood at the end of the turn.
    let aliases: PathAliases | undefined;
    let aliasSource: string | undefined;
    let aliasError: string | undefined;
    for (const name of ALIAS_CONFIGS) {
      const state = stateAfter(name);
      if (!existsAfter(name)) {
        continue;
      }
      const text = await this.readText(session.id, name, state, diskStats.get(name));
      if (text === undefined) {
        aliasError = `${name} could not be read`;
        break;
      }
      try {
        aliases = pathAliases(text, "");
        aliasSource = aliases ? name : undefined;
      } catch (err) {
        aliasError = `${name} could not be parsed (${(err as Error).message})`;
      }
      break;
    }

    const after: Resolver = { exists: (p) => afterIndex.get(pathKey(p)), aliases };
    const prior: Resolver = { exists: (p) => beforeIndex.get(pathKey(p)), aliases };
    const gone: Resolver = { exists: (p) => deletedIndex.get(pathKey(p)), aliases };

    const changedSet = new Set(changed.map((f) => f.path));
    const notRead: string[] = [];
    const unreadable: string[] = [];
    /** Imports of each changed file: target → edge kind. */
    const changedImports = new Map<string, Map<string, MapEdge["kind"]>>();

    for (const { path: p } of changed) {
      if (!existsAfter(p)) {
        continue; // Deleted: nothing to read.
      }
      const lang = importLang(p);
      if (!lang) {
        if (isUnreadCode(p)) {
          notRead.push(p);
        }
        continue;
      }
      const parsed = await this.parse(session.id, p, lang, stateAfter(p), diskStats.get(p));
      if (!parsed) {
        unreadable.push(p);
        continue;
      }
      const { targets, broken } = importsOf(p, parsed, after, gone);
      // Imports the file already had, to tell which are new this turn.
      let previous: Set<string> | undefined;
      if (existedBefore.has(p)) {
        const old = await this.parse(session.id, p, lang, stateBefore(p), undefined);
        previous = old ? importsOf(p, old, prior, undefined).targets : undefined;
      }
      const edges = new Map<string, MapEdge["kind"]>();
      for (const t of targets) {
        edges.set(t, previous && !previous.has(t) ? "added" : "import");
      }
      for (const t of broken) {
        edges.set(t, "broken");
      }
      changedImports.set(p, edges);
    }

    // Every other source file that imports a changed file.
    const others = [...universe]
      .filter((p) => !changedSet.has(p) && importLang(p) && existsAfter(p))
      .sort();
    const scanLimited = others.length > MAX_SCAN_FILES;
    const toScan = scanLimited ? others.slice(0, MAX_SCAN_FILES) : others;
    let skipped = 0;
    const dependents = new Map<string, Map<string, MapEdge["kind"]>>();
    for (let i = 0; i < toScan.length; i += READ_BATCH) {
      await Promise.all(
        toScan.slice(i, i + READ_BATCH).map(async (p) => {
          const parsed = await this.parse(session.id, p, importLang(p)!, stateAfter(p), undefined);
          if (!parsed) {
            skipped++;
            return;
          }
          const { targets, broken } = importsOf(p, parsed, after, gone);
          const edges = new Map<string, MapEdge["kind"]>();
          for (const t of targets) {
            if (changedSet.has(t)) {
              edges.set(t, "import");
            }
          }
          for (const t of broken) {
            edges.set(t, "broken");
          }
          if (edges.size) {
            dependents.set(p, edges);
          }
        }),
      );
    }

    const dependentPaths = [...dependents.keys()].sort().slice(0, MAX_DEPENDENTS);
    const onMap = new Set([...changedSet, ...dependentPaths]);
    const edges: MapEdge[] = [];
    for (const [from, targets] of [
      ...changedImports,
      ...dependentPaths.map((p) => [p, dependents.get(p)!] as const),
    ]) {
      for (const [to, kind] of targets) {
        if (to !== from && onMap.has(to)) {
          edges.push({ from, to, kind });
        }
      }
    }

    return {
      live: !closed,
      nodes: [
        ...changed.map((f): MapNode => ({ path: f.path, role: "changed", status: f.status })),
        ...dependentPaths.map((p): MapNode => ({ path: p, role: "dependent" })),
      ],
      edges,
      notRead,
      unreadable,
      dependentsTotal: dependents.size,
      scanned: toScan.length - skipped,
      skipped,
      scanLimited,
      ...(aliasSource ? { aliasSource } : {}),
      ...(aliasError ? { aliasError } : {}),
    };
  }

  /** Paths in the session baseline: the workspace when the session started. */
  private baselineFiles(sessionId: string): Promise<Set<string>> {
    let list = this.baselines.get(sessionId);
    if (!list) {
      list = this.snapshots.listBaselineFiles(sessionId).then((paths) => new Set(paths));
      this.baselines.set(sessionId, list);
      trim(this.baselines, BASELINE_CACHE_LIMIT);
    }
    return list;
  }

  /** A file's imports in a given state; null if it cannot be read. */
  private async parse(
    sessionId: string,
    relPath: string,
    lang: ImportLang,
    state: ContentState,
    stat: fs.Stats | undefined,
  ): Promise<Parsed | null> {
    const key = contentKey(sessionId, relPath, lang, state, stat);
    if (key === undefined) {
      return null;
    }
    const hit = this.parsed.get(key);
    if (hit !== undefined) {
      return hit;
    }
    const text = await this.readText(sessionId, relPath, state, stat);
    const parsed: Parsed | null =
      text === undefined
        ? null
        : lang === "js"
          ? { lang, specs: parseJsImports(text) }
          : { lang, imports: parsePyImports(text) };
    // Files on disk may still change: only cache what is keyed by its version.
    this.parsed.set(key, parsed);
    trim(this.parsed, PARSE_CACHE_LIMIT);
    return parsed;
  }

  private readText(
    sessionId: string,
    relPath: string,
    state: ContentState,
    stat: fs.Stats | undefined,
  ): Promise<string | undefined> {
    return readContent(this.snapshots, sessionId, relPath, state, stat);
  }
}

/**
 * Binary content, judged by NUL bytes in the first 8 KB. Only files with a
 * source extension get here, and real source may hold a stray NUL inside a
 * string literal (const SEP = "\0"), so one NUL is not enough: binary files
 * are full of them.
 */
function looksBinary(data: Buffer): boolean {
  const head = data.subarray(0, 8192);
  let nuls = 0;
  for (let i = head.indexOf(0); i !== -1; i = head.indexOf(0, i + 1)) {
    nuls++;
  }
  return nuls > 1 && nuls > head.length / 100;
}

/** The workspace files a parsed file imports, and the deleted files it still imports. */
function importsOf(
  from: string,
  parsed: Parsed,
  after: Resolver,
  gone: Resolver | undefined,
): { targets: Set<string>; broken: Set<string> } {
  const targets = new Set<string>();
  const broken = new Set<string>();
  if (parsed.lang === "js") {
    for (const spec of parsed.specs) {
      const hit = resolveJsImport(from, spec, after);
      const lost = hit || !gone ? undefined : resolveJsImport(from, spec, gone);
      if (hit) {
        targets.add(hit);
      } else if (lost) {
        broken.add(lost);
      }
    }
  } else {
    for (const imp of parsed.imports) {
      const hits = resolvePyImport(from, imp, after);
      for (const hit of hits) {
        targets.add(hit);
      }
      if (!hits.length && gone) {
        for (const lost of resolvePyImport(from, imp, gone)) {
          broken.add(lost);
        }
      }
    }
  }
  targets.delete(from);
  return { targets, broken };
}

function checkpointState(f: CheckpointFile): ContentState {
  if (f.status === "deleted") {
    return ABSENT;
  }
  return f.blobHash ? { kind: "blob", hash: f.blobHash } : { kind: "unknown" };
}

/** Cache key naming one version of a file's content, or undefined if unreadable. */
function contentKey(
  sessionId: string,
  relPath: string,
  lang: ImportLang,
  state: ContentState,
  stat: fs.Stats | undefined,
): string | undefined {
  switch (state.kind) {
    case "blob":
      return `${lang}:blob:${state.hash}`;
    case "baseline":
      return `${lang}:base:${sessionId}:${relPath}`;
    case "workspace":
      return stat ? `${lang}:disk:${relPath}:${stat.mtimeMs}:${stat.size}` : undefined;
    default:
      return undefined;
  }
}

function emptyMap(live: boolean, unavailable: string): FileMap {
  return {
    unavailable,
    live,
    nodes: [],
    edges: [],
    notRead: [],
    unreadable: [],
    dependentsTotal: 0,
    scanned: 0,
    skipped: 0,
    scanLimited: false,
  };
}

/** Drop the oldest entries of an insertion-ordered map beyond `limit`. */
function trim<K, V>(map: Map<K, V>, limit: number): void {
  for (const key of map.keys()) {
    if (map.size <= limit) {
      return;
    }
    map.delete(key);
  }
}
