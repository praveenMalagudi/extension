import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";
import { SessionManager } from "../src/sessionManager";
import { SnapshotManager } from "../src/snapshotManager";
import { TurnTraces } from "../src/turnTrace";
import { AgentSession } from "../src/types";
import { setWorkspace } from "./vscodeStub";

/** Wait for something the code under test does in the background. */
export async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** An in-memory stand-in for a Memento. */
class Memory {
  private data = new Map<string, unknown>();
  get<T>(key: string, fallback?: T): T | undefined {
    return (this.data.has(key) ? this.data.get(key) : fallback) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
}

export interface Fixture {
  /** The extension context the session manager was made with. */
  context: any;
  root: string;
  storage: string;
  snapshots: SnapshotManager;
  sessions: SessionManager;
  session: AgentSession;
  write(rel: string, text: string): Promise<void>;
  remove(rel: string): Promise<void>;
  /** Record `paths` as the in-progress turn's changes and close it as a checkpoint. */
  turn(label: string, paths: string[]): Promise<void>;
  cleanup(): Promise<void>;
}

/**
 * A real workspace on disk with a real session: files are written, the
 * session baseline is taken by the extension's own SnapshotManager, and
 * turns are closed with SessionManager.createCheckpoint, so checkpoints and
 * blobs are exactly what the extension stores.
 */
export async function makeFixture(initial: Record<string, string>): Promise<Fixture> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "acg-ws-"));
  const storage = await fsp.mkdtemp(path.join(os.tmpdir(), "acg-store-"));
  setWorkspace(root);
  const write = async (rel: string, text: string) => {
    const abs = path.join(root, ...rel.split("/"));
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, text);
  };
  for (const [rel, text] of Object.entries(initial)) {
    await write(rel, text);
  }
  const context: any = {
    storageUri: { fsPath: storage },
    globalStorageUri: { fsPath: storage },
    workspaceState: new Memory(),
  };
  const snapshots = new SnapshotManager(context);
  const sessions = new SessionManager(context, snapshots, new TurnTraces());
  const session = await sessions.startSession("test session");
  return {
    context,
    root,
    storage,
    snapshots,
    sessions,
    session,
    write,
    remove: (rel) => fsp.rm(path.join(root, ...rel.split("/")), { force: true }),
    async turn(label, paths) {
      session.pendingFiles = [];
      for (const p of paths) {
        const abs = path.join(root, ...p.split("/"));
        const exists = await fsp.stat(abs).then(() => true, () => false);
        const hadBaseline = snapshots.hasBaseline(session.id, p);
        session.pendingFiles.push({
          path: p,
          status: !exists ? "deleted" : hadBaseline ? "modified" : "created",
        });
      }
      await sessions.createCheckpoint(session, label);
    },
    async cleanup() {
      sessions.dispose();
      await fsp.rm(root, { recursive: true, force: true });
      await fsp.rm(storage, { recursive: true, force: true });
      setWorkspace(undefined);
    },
  };
}
