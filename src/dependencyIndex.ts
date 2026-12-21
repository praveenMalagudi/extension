import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import * as vscode from "vscode";
import { CodeAnalysis, resolveSpec } from "./codeAnalysis";
import { ImportLang, PathAliases, Resolver, importLang, pathAliases } from "./importGraph";
import { pathKey } from "./turnTrace";
import { getWorkspaceFolder, isIgnored, toRelativePath } from "./utils";

const CACHE_VERSION = 1;
/** Larger source files are not read: generated bundles, data dumps. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** More source files than this are not indexed (the rest is reported as limited). */
const MAX_SOURCE_FILES = 150_000;
const BATCH = 64;
const SAVE_DEBOUNCE_MS = 2_000;
const ALIAS_CONFIGS = ["tsconfig.json", "jsconfig.json"];

interface Entry {
  path: string;
  lang: ImportLang;
  mtime: number;
  size: number;
  /** Import specifiers, as the analyzer found them. */
  specs: string[];
  /** Workspace files they resolve to now. */
  targets: string[];
}

export interface IndexStats {
  /** Files in the workspace (after ignore rules). */
  files: number;
  /** Source files whose imports are indexed. */
  sourceFiles: number;
  /** Files read in the last build or refresh. */
  parsed: number;
  /** Files whose imports came from the saved index, unread. */
  reused: number;
  ms: number;
  /** The workspace has more source files than the index covers. */
  limited: boolean;
}

/**
 * The workspace's import graph: for every source file, the files it
 * imports, and the reverse. Built once, saved to disk, and kept current
 * from file-system events: a change re-reads only that file. Messages use it
 * to find the files that import what they changed, without scanning the
 * project again. It records which file imports which; what a message
 * changed inside those files is read separately, from the message's own
 * stored copies.
 *
 * The index describes the workspace as it is now. A message from long ago
 * is asked "who imports this file today?", not "who imported it then?".
 */
export class DependencyIndex implements vscode.Disposable {
  private readonly entries = new Map<string, Entry>();
  /** Every workspace file (not only source), by pathKey: what imports can resolve to. */
  private readonly present = new Map<string, string>();
  private readonly importers = new Map<string, Set<string>>();
  private aliases: PathAliases | undefined;
  aliasError: string | undefined;
  private built = false;
  private readonly dirty = new Set<string>();
  private readonly removed = new Set<string>();
  /** Files were created or deleted, or the alias config changed: re-resolve all imports. */
  private structure = true;
  private chain: Promise<unknown> = Promise.resolve();
  private watcher: vscode.FileSystemWatcher | undefined;
  private saveTimer: NodeJS.Timeout | undefined;
  stats: IndexStats = { files: 0, sourceFiles: 0, parsed: 0, reused: 0, ms: 0, limited: false };

  /**
   * @param cacheFile where to save the index between sessions (undefined = don't)
   * @param watch keep the index current from file-system events
   */
  constructor(
    private readonly cacheFile: string | undefined,
    private readonly analysis: CodeAnalysis,
    private readonly watch = true,
  ) {}

  get ready(): boolean {
    return this.built;
  }

  /**
   * Make the index current: the first call builds it; later calls re-read
   * only files that changed. Calls are queued, so concurrent callers share
   * the work.
   */
  ensure(progress?: (done: number, total: number) => void): Promise<IndexStats> {
    const run = () => this.run(progress);
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Forget everything and build again (the "rebuild index" escape hatch). */
  reset(): void {
    this.built = false;
    this.structure = true;
    this.entries.clear();
    this.present.clear();
    this.importers.clear();
    this.dirty.clear();
    this.removed.clear();
  }

  // ---- Queries ----------------------------------------------------------------

  /** A resolver over the workspace as indexed, with optional per-message overrides. */
  resolver(overlay?: { present?: Iterable<string>; absent?: Iterable<string> }): Resolver {
    const add = new Map<string, string>();
    for (const p of overlay?.present ?? []) {
      add.set(pathKey(p), p);
    }
    const gone = new Set<string>();
    for (const p of overlay?.absent ?? []) {
      gone.add(pathKey(p));
    }
    return {
      exists: (p) => {
        const key = pathKey(p);
        return gone.has(key) ? undefined : (add.get(key) ?? this.present.get(key));
      },
      aliases: this.aliases,
    };
  }

  /** Files that import `target` (as the workspace is now). */
  importersOf(target: string): string[] {
    return [...(this.importers.get(target) ?? [])].sort();
  }

  /**
   * Files whose imports name `target` although it no longer exists: what a
   * deleted file leaves broken. Only imports that would resolve to it count.
   */
  importersOfMissing(target: string): string[] {
    const ext = path.posix.extname(target);
    let base = path.posix.basename(target, ext);
    if (base === "index" || base === "__init__") {
      base = path.posix.basename(path.posix.dirname(target));
    }
    const overlay = this.resolver({ present: [target] });
    const out: string[] = [];
    for (const e of this.entries.values()) {
      if (e.path === target) {
        continue;
      }
      const hit = e.specs.some((spec) => {
        const tail = spec.startsWith("py|") ? spec : spec.split("/").pop() ?? spec;
        return tail.includes(base) && resolveSpec(e.path, e.lang, spec, overlay).includes(target);
      });
      if (hit) {
        out.push(e.path);
      }
    }
    return out.sort();
  }

  /** The files `path` imports (as indexed). */
  targetsOf(file: string): string[] {
    return this.entries.get(file)?.targets ?? [];
  }

  has(file: string): boolean {
    return this.present.has(pathKey(file));
  }

  // ---- Build and refresh ---------------------------------------------------------

  private async run(progress?: (done: number, total: number) => void): Promise<IndexStats> {
    const started = Date.now();
    if (!this.built) {
      await this.fullBuild(progress);
    } else {
      await this.refresh();
    }
    this.stats.ms = Date.now() - started;
    return this.stats;
  }

  private root(): string | undefined {
    return getWorkspaceFolder()?.uri.fsPath;
  }

  private async fullBuild(progress?: (done: number, total: number) => void): Promise<void> {
    const root = this.root();
    this.entries.clear();
    this.present.clear();
    this.importers.clear();
    this.dirty.clear();
    this.removed.clear();
    if (!root) {
      this.built = true;
      return;
    }
    const saved = await this.loadCache();
    const sources: string[] = [];
    await walk(root, root, (rel) => {
      this.present.set(pathKey(rel), rel);
      if (importLang(rel)) {
        sources.push(rel);
      }
    });
    const limited = sources.length > MAX_SOURCE_FILES;
    const toRead = limited ? sources.slice(0, MAX_SOURCE_FILES) : sources;
    let parsed = 0;
    let reused = 0;
    for (let i = 0; i < toRead.length; i += BATCH) {
      await Promise.all(
        toRead.slice(i, i + BATCH).map(async (rel) => {
          const entry = await this.read(rel, saved.get(rel));
          if (entry === "reused") {
            reused++;
          } else if (entry) {
            parsed++;
          }
        }),
      );
      progress?.(Math.min(i + BATCH, toRead.length), toRead.length);
    }
    await this.loadAliases(root);
    this.resolveAll();
    this.structure = false;
    this.built = true;
    this.stats = { files: this.present.size, sourceFiles: this.entries.size, parsed, reused, ms: 0, limited };
    if (this.watch) {
      this.startWatching();
    }
    this.scheduleSave();
  }

  /**
   * Read one source file's imports into the index, unless the saved copy
   * still matches the file. Returns "reused", the new entry, or undefined if
   * the file is unreadable.
   */
  private async read(
    rel: string,
    saved?: { mtime: number; size: number; specs: string[] },
  ): Promise<Entry | "reused" | undefined> {
    const root = this.root();
    const lang = importLang(rel);
    if (!root || !lang) {
      return undefined;
    }
    const abs = path.join(root, ...rel.split("/"));
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(abs);
    } catch {
      return undefined;
    }
    if (!stat.isFile()) {
      return undefined;
    }
    let specs: string[];
    let hit = false;
    if (saved && saved.mtime === stat.mtimeMs && saved.size === stat.size) {
      specs = saved.specs;
      hit = true;
    } else if (stat.size > MAX_FILE_BYTES) {
      specs = [];
    } else {
      try {
        specs = this.analysis.scanSpecs(rel, await fsp.readFile(abs, "utf8"));
      } catch {
        specs = [];
      }
    }
    const previous = this.entries.get(rel);
    const entry: Entry = {
      path: rel,
      lang,
      mtime: stat.mtimeMs,
      size: stat.size,
      specs,
      targets: previous?.targets ?? [],
    };
    this.entries.set(rel, entry);
    return hit ? "reused" : entry;
  }

  private async loadAliases(root: string): Promise<void> {
    this.aliases = undefined;
    this.aliasError = undefined;
    for (const name of ALIAS_CONFIGS) {
      if (!this.present.has(pathKey(name))) {
        continue;
      }
      try {
        const text = await fsp.readFile(path.join(root, name), "utf8");
        this.aliases = pathAliases(text, "");
      } catch (err) {
        this.aliasError = `${name} could not be read (${(err as Error).message})`;
      }
      return;
    }
  }

  /** Resolve every entry's specifiers against the files now present. */
  private resolveAll(): void {
    this.importers.clear();
    const resolver = this.resolver();
    for (const e of this.entries.values()) {
      e.targets = this.targetsFor(e, resolver);
      this.link(e);
    }
  }

  private targetsFor(e: Entry, resolver: Resolver): string[] {
    const targets = new Set<string>();
    for (const spec of e.specs) {
      for (const t of resolveSpec(e.path, e.lang, spec, resolver)) {
        if (t !== e.path) {
          targets.add(t);
        }
      }
    }
    return [...targets].sort();
  }

  private link(e: Entry): void {
    for (const t of e.targets) {
      let set = this.importers.get(t);
      if (!set) {
        set = new Set();
        this.importers.set(t, set);
      }
      set.add(e.path);
    }
  }

  private unlink(e: Entry): void {
    for (const t of e.targets) {
      this.importers.get(t)?.delete(e.path);
    }
  }

  private async refresh(): Promise<void> {
    const root = this.root();
    if (!root || (!this.dirty.size && !this.removed.size && !this.structure)) {
      return;
    }
    let parsed = 0;
    const gone = [...this.removed];
    this.removed.clear();
    for (const p of gone) {
      const key = pathKey(p);
      for (const [k, v] of [...this.present]) {
        if (k === key || k.startsWith(`${key}/`)) {
          this.present.delete(k);
          const e = this.entries.get(v);
          if (e) {
            this.unlink(e);
            this.entries.delete(v);
          }
        }
      }
    }
    const changed = [...this.dirty];
    this.dirty.clear();
    for (const p of changed) {
      let stat: fs.Stats | undefined;
      try {
        stat = await fsp.stat(path.join(root, ...p.split("/")));
      } catch {
        // Gone since the event: treat as removed.
      }
      if (!stat) {
        this.removed.add(p);
        continue;
      }
      if (stat.isDirectory()) {
        await walk(root, path.join(root, ...p.split("/")), (rel) => {
          this.present.set(pathKey(rel), rel);
          this.dirty.add(rel);
        });
        this.structure = true;
        continue;
      }
      this.present.set(pathKey(p), p);
      if (ALIAS_CONFIGS.includes(p)) {
        await this.loadAliases(root);
        this.structure = true;
      }
      if (importLang(p)) {
        const old = this.entries.get(p);
        if (old) {
          this.unlink(old);
        }
        const entry = await this.read(p, undefined);
        if (entry && entry !== "reused") {
          parsed++;
          if (!this.structure) {
            entry.targets = this.targetsFor(entry, this.resolver());
            this.link(entry);
          }
        }
      }
    }
    if (this.removed.size || this.dirty.size) {
      // Directories and vanished paths found while refreshing: handle them next.
      await this.refresh();
      return;
    }
    if (this.structure) {
      this.resolveAll();
      this.structure = false;
    }
    this.stats = {
      ...this.stats,
      files: this.present.size,
      sourceFiles: this.entries.size,
      parsed,
      reused: 0,
    };
    if (parsed) {
      this.scheduleSave();
    }
  }

  // ---- Watching ------------------------------------------------------------------

  private startWatching(): void {
    if (this.watcher) {
      return;
    }
    const watcher = vscode.workspace.createFileSystemWatcher("**/*");
    const rel = (uri: vscode.Uri): string | undefined => {
      const p = toRelativePath(uri.fsPath);
      return p && !isIgnored(p) ? p : undefined;
    };
    watcher.onDidCreate((uri) => {
      const p = rel(uri);
      if (p) {
        this.present.set(pathKey(p), p);
        this.dirty.add(p);
        this.removed.delete(p);
        this.structure = true;
      }
    });
    watcher.onDidChange((uri) => {
      const p = rel(uri);
      if (p) {
        this.dirty.add(p);
      }
    });
    watcher.onDidDelete((uri) => {
      const p = rel(uri);
      if (p) {
        this.dirty.delete(p);
        this.removed.add(p);
        this.structure = true;
      }
    });
    this.watcher = watcher;
  }

  // ---- Persistence ---------------------------------------------------------------

  private async loadCache(): Promise<Map<string, { mtime: number; size: number; specs: string[] }>> {
    const out = new Map<string, { mtime: number; size: number; specs: string[] }>();
    if (!this.cacheFile) {
      return out;
    }
    try {
      const data = JSON.parse(await fsp.readFile(this.cacheFile, "utf8"));
      if (data?.v === CACHE_VERSION && Array.isArray(data.entries)) {
        for (const [p, m, s, specs] of data.entries) {
          if (typeof p === "string" && Array.isArray(specs)) {
            out.set(p, { mtime: m, size: s, specs });
          }
        }
      }
    } catch {
      // No saved index, or an unreadable one: build from the files.
    }
    return out;
  }

  private scheduleSave(): void {
    if (!this.cacheFile) {
      return;
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.save();
    }, SAVE_DEBOUNCE_MS);
  }

  private async save(): Promise<void> {
    if (!this.cacheFile) {
      return;
    }
    const data = {
      v: CACHE_VERSION,
      entries: [...this.entries.values()].map((e) => [e.path, e.mtime, e.size, e.specs]),
    };
    try {
      await fsp.mkdir(path.dirname(this.cacheFile), { recursive: true });
      const tmp = `${this.cacheFile}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(data));
      await fsp.rename(tmp, this.cacheFile);
    } catch (err) {
      console.error("Agent Change Guard: could not save the dependency index", err);
    }
  }

  dispose(): void {
    this.watcher?.dispose();
    this.watcher = undefined;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
      void this.save();
    }
  }
}

/** Visit every file under `dir` that the ignore rules allow, as a workspace-relative path. */
async function walk(root: string, dir: string, visit: (rel: string) => void): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = path.relative(root, abs).split(path.sep).join("/");
    if (isIgnored(rel)) {
      continue;
    }
    if (entry.isDirectory()) {
      await walk(root, abs, visit);
    } else if (entry.isFile()) {
      visit(rel);
    }
  }
}
