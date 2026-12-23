import { createHash, randomUUID } from "crypto";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as path from "path";
import * as vscode from "vscode";
import { pathKey } from "./turnTrace";
import { AgentSession } from "./types";
import {
  getIgnoredDirs,
  getMaxSnapshotBytes,
  getWorkspaceFolder,
  isIgnored,
} from "./utils";

/**
 * What is known about a path at the moment its session started.
 * - copied:     it existed, and its content is in the baseline
 * - absent:     it did not exist
 * - skipped:    it existed (or its folder did) but was not copied: too large,
 *               ignored, a link, or unreadable. `size` and `mtime` are set when
 *               the path itself was recorded, not just a folder above it.
 *               `late` = it changed after the session's first message but
 *               before it could be copied, so its earlier content (or whether
 *               it was there at all) is not known
 * - unrecorded: the session has no record of what was skipped (it was started
 *               by 0.3.0 or older), so a missing copy proves nothing
 */
export type StartState =
  | { kind: "copied" }
  | { kind: "absent" }
  | { kind: "skipped"; size?: number; mtime?: number; late?: boolean }
  | { kind: "unrecorded" };

interface SkippedInfo {
  size?: number;
  mtime?: number;
  late?: boolean;
}

/** How taking a baseline went, beyond the files that were copied. */
export interface BaselineReport {
  /** Files that changed after the session began, before they were copied. */
  late: string[];
  /** Files and folders that could not be read, so they cannot be put back. */
  unreadable: string[];
}

const SKIPPED_VERSION = 1;
const CHECKED_VERSION = 1;
/** Files copied at the same time while taking a baseline. */
const COPY_PARALLEL = 16;
/**
 * A file written this recently may be written again without its time
 * changing (some file systems only keep whole seconds), so its size and time
 * are not yet proof that its content is the same.
 */
const SETTLED_MS = 2000;
/** Stored data without a session is kept this long: it may be about to get one. */
const ORPHAN_MS = 24 * 60 * 60 * 1000;
const SESSION_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Manages baseline snapshots of workspace files.
 *
 * Raw file contents are copied into a hidden extension storage folder. We
 * never touch git state. A baseline is the content of a file at the moment
 * the session started; revert restores from these copies.
 *
 * Layout:
 *   <storageRoot>/snapshots/<sessionId>/<relative/path/to/file>   (baseline)
 *   <storageRoot>/skipped/<sessionId>.json      (existed at start, not copied)
 *   <storageRoot>/blobs/<sessionId>/<sha1>                        (checkpoints)
 *   <storageRoot>/undo/<sessionId>/<undoId>/<relative/path>  (before a revert)
 *   <storageRoot>/checked/<sessionId>.json     (size and time of files known to
 *                                               still be as in the baseline)
 */
export class SnapshotManager {
  private readonly storageRoot: string;
  private readonly blobRoot: string;
  private readonly skippedRoot: string;
  private readonly undoRoot: string;
  private readonly checkedRoot: string;
  /** False without a workspace: the storage is then shared by all windows. */
  private readonly ownStorage: boolean;
  /** Skipped paths per session, by pathKey; undefined = the session has no record. */
  private readonly skipped = new Map<string, Map<string, SkippedInfo> | undefined>();

  constructor(context: vscode.ExtensionContext) {
    // storageUri is per-workspace; fall back to global storage if absent.
    const base = context.storageUri ?? context.globalStorageUri;
    this.storageRoot = path.join(base.fsPath, "snapshots");
    this.blobRoot = path.join(base.fsPath, "blobs");
    this.skippedRoot = path.join(base.fsPath, "skipped");
    this.undoRoot = path.join(base.fsPath, "undo");
    this.checkedRoot = path.join(base.fsPath, "checked");
    this.ownStorage = context.storageUri !== undefined;
  }

  private sessionDir(sessionId: string): string {
    return path.join(this.storageRoot, sessionId);
  }

  /** Absolute path of a file's baseline copy inside the snapshot store. */
  baselinePath(sessionId: string, relPath: string): string {
    return path.join(this.sessionDir(sessionId), ...relPath.split("/"));
  }

  /** URI to a file's baseline copy (used as the left side of a diff). */
  baselineUri(sessionId: string, relPath: string): vscode.Uri {
    return vscode.Uri.file(this.baselinePath(sessionId, relPath));
  }

  /**
   * True while the session's stored copies exist. Accepting a session
   * deletes them, after which no earlier state can be read.
   */
  hasSessionData(sessionId: string): boolean {
    return fs.existsSync(this.sessionDir(sessionId));
  }

  /** True if a baseline copy exists for this file (i.e. it existed at start). */
  hasBaseline(sessionId: string, relPath: string): boolean {
    return isFile(this.baselinePath(sessionId, relPath));
  }

  /**
   * What is known about a path when the session started. A missing baseline
   * copy alone does not mean the file is new: only "absent" does.
   */
  startState(sessionId: string, relPath: string): StartState {
    if (this.hasBaseline(sessionId, relPath)) {
      return { kind: "copied" };
    }
    const skipped = this.skippedAtStart(sessionId);
    if (!skipped) {
      return { kind: "unrecorded" };
    }
    const own = skipped.get(pathKey(relPath));
    if (own) {
      return { kind: "skipped", ...own };
    }
    // Inside a folder that was skipped whole. "" is the workspace root.
    for (let dir = relPath; dir !== ""; ) {
      const slash = dir.lastIndexOf("/");
      dir = slash === -1 ? "" : dir.slice(0, slash);
      if (skipped.has(pathKey(dir))) {
        return { kind: "skipped" };
      }
    }
    return { kind: "absent" };
  }

  private skippedFile(sessionId: string): string {
    return path.join(this.skippedRoot, `${sessionId}.json`);
  }

  private skippedAtStart(sessionId: string): Map<string, SkippedInfo> | undefined {
    if (this.skipped.has(sessionId)) {
      return this.skipped.get(sessionId);
    }
    let record: Map<string, SkippedInfo> | undefined;
    try {
      const data = JSON.parse(fs.readFileSync(this.skippedFile(sessionId), "utf8"));
      if (data?.v === SKIPPED_VERSION && Array.isArray(data.paths)) {
        record = new Map(
          (data.paths as [string, number?, number?][]).map(([p, size, mtime]) => [
            pathKey(p),
            size === undefined ? {} : { size, mtime },
          ]),
        );
        for (const p of Array.isArray(data.late) ? (data.late as string[]) : []) {
          record.set(pathKey(p), { late: true });
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.error("Agent Change Guard: could not read what a session skipped", err);
      }
    }
    this.skipped.set(sessionId, record);
    return record;
  }

  /** Read a baseline file's bytes, or undefined if it does not exist. */
  async readBaseline(
    sessionId: string,
    relPath: string,
  ): Promise<Buffer | undefined> {
    const p = this.baselinePath(sessionId, relPath);
    try {
      return await fsp.readFile(p);
    } catch {
      return undefined;
    }
  }

  /**
   * Enumerate the relative paths of every file in a session's baseline.
   * Used to reconcile changes made while the window was closed. `under`
   * limits it to one folder; a path that is not a folder yields nothing.
   */
  async listBaselineFiles(sessionId: string, under = ""): Promise<string[]> {
    const dir = this.sessionDir(sessionId);
    const result: string[] = [];
    const walk = async (current: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const abs = path.join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(abs);
        } else if (entry.isFile()) {
          result.push(path.relative(dir, abs).split(path.sep).join("/"));
        }
      }
    };
    await walk(under ? this.baselinePath(sessionId, under) : dir);
    return result;
  }

  /**
   * Snapshot the current workspace into this session's baseline folder.
   * Captured at session start so we have the original content of every file
   * that might later be modified or deleted. Ignored paths are skipped, as
   * are files larger than the configured limit (those become un-revertable).
   * What was skipped is recorded, so it is never mistaken for a new file.
   *
   * `since` is when the session began (its first message, or now). The agent
   * may already be at work: a file changed after that is not copied, because
   * the copy would pass off the agent's edit as the original.
   *
   * Throws when the copies cannot be stored (a full disk, say); a file that
   * merely cannot be read is reported and skipped.
   */
  async createBaseline(
    session: AgentSession,
    since = Date.now(),
  ): Promise<BaselineReport> {
    const folder = getWorkspaceFolder();
    if (!folder) {
      throw new Error("No workspace folder open.");
    }
    const root = folder.uri.fsPath;
    const dest = this.sessionDir(session.id);
    await fsp.mkdir(dest, { recursive: true });
    const report: BaselineReport = { late: [], unreadable: [] };
    const skipped: [string, number?, number?][] = [];
    const checked: CheckedFiles = new Map();
    const files: string[] = [];
    await this.listTree(root, root, getIgnoredDirs(), files, skipped, report);

    const maxBytes = getMaxSnapshotBytes();
    const copy = async (rel: string): Promise<void> => {
      const abs = path.join(root, ...rel.split("/"));
      let before: fs.Stats;
      try {
        before = await fsp.stat(abs);
      } catch (err) {
        skipped.push([rel]);
        if (!isMissing(err)) {
          report.unreadable.push(rel);
        }
        return;
      }
      if (before.size > maxBytes) {
        skipped.push([rel, before.size, before.mtimeMs]);
        return;
      }
      if (changedAfter(before, since)) {
        report.late.push(rel);
        return;
      }
      const target = path.join(dest, ...rel.split("/"));
      try {
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.copyFile(abs, target, fs.constants.COPYFILE_FICLONE);
        const after = await fsp.stat(abs).catch(() => undefined);
        if (after && !sameStat(after, before)) {
          // Written to while it was copied: the copy may be half and half.
          await fsp.rm(target, { force: true });
          report.late.push(rel);
          return;
        }
      } catch (err) {
        // Never leave part of a file behind: it would be put back as if whole.
        await fsp.rm(target, { force: true }).catch(() => undefined);
        if (isStorageFull(err)) {
          throw err;
        }
        skipped.push([rel, before.size, before.mtimeMs]);
        if (isPresent(abs)) {
          report.unreadable.push(rel);
        }
        return;
      }
      noteChecked(checked, rel, before);
    };

    let next = 0;
    let failed: unknown;
    await Promise.all(
      Array.from({ length: Math.min(COPY_PARALLEL, files.length) }, async () => {
        while (next < files.length && failed === undefined) {
          try {
            await copy(files[next++]);
          } catch (err) {
            failed ??= err;
          }
        }
      }),
    );
    if (failed !== undefined) {
      throw failed;
    }
    await fsp.mkdir(this.skippedRoot, { recursive: true });
    await fsp.writeFile(
      this.skippedFile(session.id),
      JSON.stringify({ v: SKIPPED_VERSION, paths: skipped, late: report.late }),
    );
    this.skipped.delete(session.id);
    await this.saveChecked(session.id, checked);
    return report;
  }

  /** List the files to copy under a folder, and record what is left out. */
  private async listTree(
    root: string,
    current: string,
    ignoredDirs: Set<string>,
    files: string[],
    skipped: [string, number?, number?][],
    report: BaselineReport,
  ): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch (err) {
      if (current === root) {
        throw err;
      }
      const rel = path.relative(root, current).split(path.sep).join("/");
      skipped.push([rel]);
      if (!isMissing(err)) {
        report.unreadable.push(rel);
      }
      return;
    }
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      const rel = path.relative(root, abs).split(path.sep).join("/");
      if (entry.isDirectory()) {
        // The slash lets a "logs/" pattern match the folder itself.
        if (ignoredDirs.has(entry.name) || isIgnored(`${rel}/`)) {
          skipped.push([rel]);
          continue;
        }
        await this.listTree(root, abs, ignoredDirs, files, skipped, report);
      } else if (entry.isFile() && !isIgnored(rel)) {
        files.push(rel);
      } else {
        // Ignored, or not a plain file: links, sockets and the like.
        const stat = await fsp.stat(abs).catch(() => undefined);
        skipped.push(stat?.isFile() ? [rel, stat.size, stat.mtimeMs] : [rel]);
      }
    }
  }

  // ---- Files known to be unchanged ------------------------------------------
  // When a window opens, every file is compared with its baseline copy. One
  // whose size and time are the same as when its content was last compared
  // does not have to be read again.

  private checkedFile(sessionId: string): string {
    return path.join(this.checkedRoot, `${sessionId}.json`);
  }

  async loadChecked(sessionId: string): Promise<CheckedFiles> {
    try {
      const data = JSON.parse(await fsp.readFile(this.checkedFile(sessionId), "utf8"));
      if (data?.v === CHECKED_VERSION && Array.isArray(data.files)) {
        return new Map(
          (data.files as [string, number, number][]).map(([p, size, mtime]) => [
            p,
            { size, mtime },
          ]),
        );
      }
    } catch {
      // Missing (an older session) or damaged: every file is compared once.
    }
    return new Map();
  }

  /** Only saves time, so failing to store it is not worth stopping for. */
  async saveChecked(sessionId: string, checked: CheckedFiles): Promise<void> {
    try {
      await fsp.mkdir(this.checkedRoot, { recursive: true });
      await replaceFile(
        this.checkedFile(sessionId),
        JSON.stringify({
          v: CHECKED_VERSION,
          files: [...checked].map(([p, { size, mtime }]) => [p, size, mtime]),
        }),
      );
    } catch (err) {
      console.error("Agent Change Guard: could not save which files are unchanged", err);
    }
  }

  // ---- Checkpoint blobs ----------------------------------------------------
  // Content-addressed copies of files captured at checkpoint boundaries.
  // Deduplicated per session: a file unchanged across two checkpoints is
  // stored once.

  blobPath(sessionId: string, hash: string): string {
    return path.join(this.blobRoot, sessionId, hash);
  }

  /** URI to a stored blob (used as a diff side). */
  blobUri(sessionId: string, hash: string): vscode.Uri {
    return vscode.Uri.file(this.blobPath(sessionId, hash));
  }

  hasBlob(sessionId: string, hash: string): boolean {
    return fs.existsSync(this.blobPath(sessionId, hash));
  }

  /** Read a blob's bytes, or undefined if missing. */
  async readBlob(
    sessionId: string,
    hash: string,
  ): Promise<Buffer | undefined> {
    try {
      return await fsp.readFile(this.blobPath(sessionId, hash));
    } catch {
      return undefined;
    }
  }

  /**
   * Store a workspace file's current content as a blob and return its hash.
   * Throws when the file cannot be read or its content cannot be stored.
   */
  async storeBlob(sessionId: string, absPath: string): Promise<string> {
    // Read once, so the hash is always that of the bytes that are stored.
    const data = await fsp.readFile(absPath);
    const hash = createHash("sha1").update(data).digest("hex");
    const target = this.blobPath(sessionId, hash);
    if (!fs.existsSync(target)) {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await replaceFile(target, data);
    }
    return hash;
  }

  // ---- Undo copies ----------------------------------------------------------
  // The files a revert or restore is about to touch, as they are right now.

  /** Absolute path of a file's copy in an undo point. */
  undoPath(sessionId: string, undoId: string, relPath: string): string {
    return path.join(this.undoRoot, sessionId, undoId, ...relPath.split("/"));
  }

  /**
   * Keep a workspace file's current content under an undo point. Returns
   * false when there is no such file; throws when it cannot be copied, in
   * which case the caller must not touch it.
   */
  async keepForUndo(
    sessionId: string,
    undoId: string,
    relPath: string,
    abs: string,
  ): Promise<boolean> {
    let info: fs.Stats;
    try {
      info = await fsp.lstat(abs);
    } catch (err) {
      if (isMissing(err)) {
        return false;
      }
      throw err;
    }
    const target = this.undoPath(sessionId, undoId, relPath);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    if (info.isSymbolicLink()) {
      await fsp.symlink(await fsp.readlink(abs), target);
    } else if (info.isFile()) {
      await fsp.copyFile(abs, target, fs.constants.COPYFILE_FICLONE);
    } else {
      throw new Error("it is no longer a file");
    }
    return true;
  }

  /** Put a stored copy (baseline, blob or undo copy) at a workspace path. */
  async putBack(stored: string, abs: string): Promise<void> {
    const info = await fsp.lstat(stored);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    // Never write through a link: its target may be outside the workspace.
    const current = await fsp.lstat(abs).catch(() => undefined);
    if (info.isSymbolicLink() || current?.isSymbolicLink()) {
      await fsp.rm(abs, { force: true });
    }
    if (info.isSymbolicLink()) {
      await fsp.symlink(await fsp.readlink(stored), abs);
      return;
    }
    await fsp.copyFile(stored, abs);
    // The copy can carry the stored file's old time; build tools go by it.
    const now = new Date();
    await fsp.utimes(abs, now, now);
  }

  async deleteUndo(sessionId: string, undoId: string): Promise<void> {
    await fsp.rm(path.join(this.undoRoot, sessionId, undoId), {
      recursive: true,
      force: true,
    });
  }

  /** Everything stored for a session. */
  private pathsOf(sessionId: string): string[] {
    return [
      this.skippedFile(sessionId),
      this.checkedFile(sessionId),
      this.sessionDir(sessionId),
      path.join(this.blobRoot, sessionId),
      path.join(this.undoRoot, sessionId),
    ];
  }

  /** Remove everything stored for a session; throws if any of it is left. */
  async deleteSnapshot(sessionId: string): Promise<void> {
    this.skipped.delete(sessionId);
    let failed: unknown;
    for (const p of this.pathsOf(sessionId)) {
      try {
        await fsp.rm(p, { recursive: true, force: true });
      } catch (err) {
        if (!isMissing(err)) {
          failed ??= err;
        }
      }
    }
    if (failed !== undefined) {
      throw failed;
    }
  }

  // ---- Storage use ----------------------------------------------------------

  /** Bytes stored for a session. */
  async sizeOf(sessionId: string): Promise<number> {
    let total = 0;
    for (const p of this.pathsOf(sessionId)) {
      total += await bytesUnder(p);
    }
    return total;
  }

  /**
   * Remove data that belongs to no session: what is left when the window
   * closed while a baseline was being copied. Returns the bytes freed.
   */
  async removeOrphans(sessionIds: Set<string>): Promise<number> {
    if (!this.ownStorage) {
      return 0;
    }
    let freed = 0;
    for (const dir of [
      this.storageRoot,
      this.blobRoot,
      this.skippedRoot,
      this.undoRoot,
      this.checkedRoot,
    ]) {
      const names = await fsp.readdir(dir).catch(() => [] as string[]);
      for (const name of names) {
        const id = name.replace(/\.json$/, "");
        if (!SESSION_ID_RE.test(id) || sessionIds.has(id)) {
          continue;
        }
        const abs = path.join(dir, name);
        const stat = await fsp.lstat(abs).catch(() => undefined);
        if (stat && stat.mtimeMs < Date.now() - ORPHAN_MS) {
          freed += await bytesUnder(abs);
          await fsp.rm(abs, { recursive: true, force: true });
        }
      }
    }
    return freed;
  }
}

/** Size and time of files whose content is known to match the baseline. */
export type CheckedFiles = Map<string, { size: number; mtime: number }>;

/** Remember that a file, as `stat` describes it, matches its baseline. */
export function noteChecked(
  checked: CheckedFiles,
  relPath: string,
  stat: fs.Stats,
): void {
  if (stat.mtimeMs < Date.now() - SETTLED_MS) {
    checked.set(relPath, { size: stat.size, mtime: stat.mtimeMs });
  } else {
    checked.delete(relPath);
  }
}

/** Written after `since`. A time in the future says nothing about when. */
function changedAfter(stat: fs.Stats, since: number): boolean {
  const mtime = Math.floor(stat.mtimeMs);
  return mtime > since && mtime <= Date.now() + SETTLED_MS;
}

function sameStat(a: fs.Stats, b: fs.Stats): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** Write a file so that it is either complete or not there at all. */
async function replaceFile(target: string, data: string | Buffer): Promise<void> {
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await fsp.writeFile(temp, data);
    await fsp.rename(temp, target);
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function bytesUnder(abs: string): Promise<number> {
  const stat = await fsp.lstat(abs).catch(() => undefined);
  if (!stat) {
    return 0;
  }
  if (!stat.isDirectory()) {
    return stat.size;
  }
  let total = 0;
  for (const name of await fsp.readdir(abs).catch(() => [] as string[])) {
    total += await bytesUnder(path.join(abs, name));
  }
  return total;
}

/** True if anything is at this path, including a link that leads nowhere. */
export function isPresent(abs: string): boolean {
  try {
    fs.lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

/** True if there is a regular file at this path (not a folder of that name). */
export function isFile(abs: string): boolean {
  try {
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
}

/** True for "no such file" errors, including a parent that is not a folder. */
export function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Nothing more can be stored, so going on with the next file is pointless. */
function isStorageFull(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOSPC" || code === "EDQUOT" || code === "EROFS";
}
