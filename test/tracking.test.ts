// Starting a session, the storage it uses, and opening a window on it.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { receiveMessage } from "../src/agentMessages";
import { activate } from "../src/extension";
import { SessionManager } from "../src/sessionManager";
import { SnapshotManager } from "../src/snapshotManager";
import { AgentTreeProvider } from "../src/treeProvider";
import { TurnTraces } from "../src/turnTrace";
import { AgentSession } from "../src/types";
import { Fixture, makeFixture } from "./helpers";
import { dialogs, executed, registered, setSetting, statusItems, watchers } from "./vscodeStub";

const DAY = 24 * 60 * 60 * 1000;
const at = (fx: Fixture, rel: string) => path.join(fx.root, ...rel.split("/"));
const read = (fx: Fixture, rel: string) => fs.readFileSync(at(fx, rel), "utf8");
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const source = { agent: "claude" as const, transcriptPath: "/none.jsonl", lineNumber: 1 };

/** A workspace whose first session is over, so that a test can start its own. */
async function withClosed(files: Record<string, string>, run: (fx: Fixture) => Promise<void>): Promise<void> {
  const fx = await makeFixture(files);
  try {
    await fx.sessions.endSession();
    dialogs.shown.length = 0;
    await run(fx);
  } finally {
    await fx.sessions.cleanStorage(); // Let the one in the background finish.
    await fx.cleanup();
  }
}

// ---- Changes made while the session is starting --------------------------------

test("start: an edit made while the project is being copied is recorded", async () => {
  await withClosed({ "a.txt": "a1", "gone.txt": "g1" }, async (fx) => {
    const real = fx.snapshots.createBaseline.bind(fx.snapshots);
    fx.snapshots.createBaseline = async (session, since) => {
      const report = await real(session, since);
      // The copies are made, but the session has not started yet.
      const watcher = watchers[watchers.length - 1];
      assert.equal(watcher.disposed, false, "already watching");
      await fx.write("a.txt", "a2");
      watcher.fire("change", at(fx, "a.txt"));
      await fx.write("new.txt", "n1");
      watcher.fire("create", at(fx, "new.txt"));
      await fx.remove("gone.txt");
      watcher.fire("delete", at(fx, "gone.txt"));
      return report;
    };
    const session = await fx.sessions.startSession("first message", "claude", { label: "first message", source });
    assert.deepEqual(session.changedFiles, [
      { path: "a.txt", status: "modified" },
      { path: "new.txt", status: "created" },
      { path: "gone.txt", status: "deleted" },
    ]);
    assert.deepEqual(session.checkpoints, [], "they belong to the first message, not to a turn before it");
    assert.equal(session.currentTurnLabel, "first message");
    await fx.sessions.revertSession(session.id);
    assert.equal(read(fx, "a.txt"), "a1");
    assert.equal(read(fx, "gone.txt"), "g1");
    assert.equal(fs.existsSync(at(fx, "new.txt")), false);
  });
});

test("start: an edit made before the file could be copied is never taken for the original", async () => {
  await withClosed({ "a.txt": "a1", "b.txt": "b1" }, async (fx) => {
    await pause(20);
    const sentAt = Date.now();
    await pause(20);
    await fx.write("a.txt", "already edited by the agent");
    const session = await fx.sessions.startSession("m", "claude", { label: "m", source, sentAt });
    assert.equal(fx.snapshots.hasBaseline(session.id, "a.txt"), false);
    assert.equal(fx.snapshots.hasBaseline(session.id, "b.txt"), true);
    assert.deepEqual(session.changedFiles, [{ path: "a.txt", status: "modified" }]);
    const { skipped, deleted } = await fx.sessions.revertSession(session.id);
    assert.equal(deleted, 0);
    assert.equal(skipped[0].path, "a.txt");
    assert.match(skipped[0].reason, /changed before the session could make its first copy/);
    assert.equal(read(fx, "a.txt"), "already edited by the agent");
  });
});

test("start: an old message or a file time in the future does not make files uncopyable", async () => {
  await withClosed({ "a.txt": "a1", "b.txt": "b1" }, async (fx) => {
    const future = new Date(Date.now() + 400 * DAY);
    fs.utimesSync(at(fx, "b.txt"), future, future);
    const session = await fx.sessions.startSession("m", "claude", { label: "m", source, sentAt: Date.now() - DAY });
    assert.equal(fx.snapshots.hasBaseline(session.id, "a.txt"), true);
    assert.equal(fx.snapshots.hasBaseline(session.id, "b.txt"), true);
    assert.deepEqual(session.changedFiles, []);
  });
});

test("start: only one session starts, and a message sent meanwhile becomes its turn", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    const first = fx.sessions.startSession("by hand");
    await assert.rejects(fx.sessions.startSession("at the same time"), /already active/);
    await receiveMessage(fx.sessions, { text: "hello", source }, true);
    const session = await first;
    assert.equal(fx.sessions.getActiveSession(), session);
    assert.equal(session.currentTurnLabel, "hello");
    assert.equal(fx.sessions.getSessions().filter((s) => s.status === "active").length, 1);
  });
});

test("start: undoing a revert meanwhile does not make a second session active", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    const old = await fx.sessions.startSession("old");
    await fx.write("a.txt", "a2");
    await fx.sessions.reconcile();
    const { undoId } = await fx.sessions.revertSession(old.id);
    const starting = fx.sessions.startSession("new");
    await fx.sessions.undo(old.id, undoId!);
    const session = await starting;
    assert.equal(old.status, "ended");
    assert.equal(fx.sessions.getActiveSession(), session);
  });
});

test("start: names the files it could not read", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  await withClosed({ "a.txt": "a1", "secret.txt": "s" }, async (fx) => {
    fs.chmodSync(at(fx, "secret.txt"), 0o000);
    const session = await fx.sessions.startSession("m");
    assert.match(dialogs.shown.find((d) => d.level === "warning")?.text ?? "", /could not read "secret\.txt"/);
    assert.deepEqual(session.changedFiles, []);
  });
});

test("start: leaves nothing behind when it fails", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    const blocked = path.join(fx.storage, "skipped");
    fs.rmSync(blocked, { recursive: true });
    fs.writeFileSync(blocked, "");
    const before = fs.readdirSync(path.join(fx.storage, "snapshots"));
    await assert.rejects(fx.sessions.startSession("m"));
    assert.deepEqual(fs.readdirSync(path.join(fx.storage, "snapshots")), before);
    assert.equal(fx.sessions.getActiveSession(), undefined);
    assert.equal(watchers[watchers.length - 1].disposed, true);
    fs.rmSync(blocked);
    await fx.sessions.startSession("again");
    assert.equal(fx.sessions.getActiveSession()?.title, "again");
  });
});

test("a turn whose files could not be saved is reported", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    const session = await fx.sessions.startSession("m");
    fs.writeFileSync(path.join(fx.storage, "blobs"), "in the way");
    await fx.write("a.txt", "a2");
    await fx.sessions.reconcile();
    const checkpoint = await fx.sessions.createCheckpoint(session, "turn 1");
    assert.deepEqual(checkpoint?.files.map((f) => [f.path, f.status, f.blobHash]), [["a.txt", "modified", undefined]]);
    assert.match(dialogs.shown.find((d) => d.level === "warning")?.text ?? "", /could not save "a\.txt" for the turn "turn 1"/);
  });
});

// ---- Opening a window ----------------------------------------------------------

/** Replace a file's content without its size or time giving it away. */
function swap(fx: Fixture, rel: string, text: string): void {
  const { atime, mtime } = fs.statSync(at(fx, rel));
  assert.equal(text.length, read(fx, rel).length);
  fs.writeFileSync(at(fx, rel), text);
  fs.utimesSync(at(fx, rel), atime, mtime);
}

function age(fx: Fixture, rel: string, ms: number): void {
  const time = new Date(Date.now() - ms);
  fs.utimesSync(at(fx, rel), time, time);
}

test("opening a window does not read files again that have not been written to", async () => {
  await withClosed({ "a.txt": "a1", "b.txt": "b1" }, async (fx) => {
    age(fx, "a.txt", DAY);
    const session = await fx.sessions.startSession("m");
    swap(fx, "a.txt", "XX"); // Only noticed by reading the file.
    await fx.sessions.reconcile();
    assert.deepEqual(session.changedFiles, [], "a.txt was read");
    age(fx, "a.txt", 60_000); // Any other time or size, and it is read.
    await fx.sessions.reconcile();
    assert.deepEqual(session.changedFiles, [{ path: "a.txt", status: "modified" }]);
  });
});

test("opening a window: a session of an older version is read once, then remembered", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    const session = await fx.sessions.startSession("m");
    fs.rmSync(path.join(fx.storage, "checked"), { recursive: true });
    age(fx, "a.txt", 60_000);
    await fx.sessions.reconcile();
    swap(fx, "a.txt", "XX");
    await fx.sessions.reconcile();
    assert.deepEqual(session.changedFiles, []);
  });
});

test("opening a window: a file written moments ago is not trusted to be unchanged", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    const session = await fx.sessions.startSession("m"); // a.txt is brand new.
    swap(fx, "a.txt", "XX");
    await fx.sessions.reconcile();
    assert.deepEqual(session.changedFiles, [{ path: "a.txt", status: "modified" }]);
  });
});

test("opening a window: a new file that is gone again is no longer listed", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    const session = await fx.sessions.startSession("m");
    await fx.write("new.txt", "n");
    await fx.sessions.reconcile();
    assert.equal(session.changedFiles.length, 1);
    await fx.remove("new.txt");
    await fx.sessions.reconcile();
    assert.deepEqual(session.changedFiles, []);
  });
});

/** What a new window does: load the stored sessions and look at the files. */
async function reopen(fx: Fixture): Promise<SessionManager> {
  const sessions = new SessionManager(fx.context, new SnapshotManager(fx.context), new TurnTraces());
  await sessions.reconcile();
  return sessions;
}

/** Turn 1 edits a.txt, creates new.txt and deletes gone.txt; b.txt is edited after it. */
async function oneTurnAndAnEdit(fx: Fixture): Promise<AgentSession> {
  const session = await fx.sessions.startSession("m");
  await fx.write("a.txt", "a2");
  await fx.write("new.txt", "n1");
  await fx.remove("gone.txt");
  await fx.sessions.reconcile();
  await fx.sessions.createCheckpoint(session, "turn 1");
  await fx.write("b.txt", "b2");
  return session;
}

const START = { "a.txt": "a1", "b.txt": "b1", "gone.txt": "g1" };
const listed = (files: { path: string; status: string }[]) => files.map((f) => `${f.path}:${f.status}`).sort();

test("opening a window: the current turn lists only what changed since the last one", async () => {
  await withClosed(START, async (fx) => {
    const { id } = await oneTurnAndAnEdit(fx);
    const sessions = await reopen(fx);
    const session = sessions.getSession(id)!;
    assert.deepEqual(listed(session.pendingFiles), ["b.txt:modified"]);
    assert.deepEqual(
      listed(session.changedFiles),
      ["a.txt:modified", "b.txt:modified", "gone.txt:deleted", "new.txt:created"],
      "the session as a whole still has them all",
    );
    assert.deepEqual(
      sessions.planRestore(session, 0).map((a) => a.path),
      ["b.txt"],
      "restoring announces only the files that differ",
    );

    // Files of an earlier turn that change again are listed, as compared with that turn.
    await fx.write("a.txt", "a3");
    await fx.write("new.txt", "n2");
    await fx.write("gone.txt", "back");
    await sessions.reconcile();
    assert.deepEqual(listed(session.pendingFiles), ["a.txt:modified", "b.txt:modified", "gone.txt:created", "new.txt:modified"]);
    const checkpoint = await sessions.createCheckpoint(session, "turn 2");
    assert.deepEqual(listed(checkpoint!.files), ["a.txt:modified", "b.txt:modified", "gone.txt:created", "new.txt:modified"]);
    sessions.dispose();
  });
});

test("opening a window: a file too large to store is not taken for changed again", async () => {
  setSetting("agentChangeGuard.maxFileSizeMB", 1);
  try {
    await withClosed({ "a.txt": "a1" }, async (fx) => {
      const { id } = await fx.sessions.startSession("m");
      await fx.write("big.bin", "x".repeat(1024 * 1024 + 1));
      await fx.sessions.reconcile();
      await fx.sessions.createCheckpoint(fx.sessions.getSession(id)!, "turn 1");
      const sessions = await reopen(fx);
      const session = sessions.getSession(id)!;
      assert.deepEqual(session.pendingFiles, []);
      await fx.write("big.bin", "y".repeat(1024 * 1024 + 2));
      await sessions.reconcile();
      assert.deepEqual(listed(session.pendingFiles), ["big.bin:modified"]);
      assert.deepEqual(listed((await sessions.createCheckpoint(session, "turn 2"))!.files), ["big.bin:modified"]);
      sessions.dispose();
    });
  } finally {
    setSetting("agentChangeGuard.maxFileSizeMB", undefined);
  }
});

// ---- Storage -------------------------------------------------------------------

/** Make a closed session look `days` old. */
function backdate(session: AgentSession, days: number): void {
  session.startedAt = session.endedAt = Date.now() - days * DAY;
}

test("storage: copies of sessions closed long ago are deleted, and nothing else", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    const old = fx.session;
    const recent = await fx.sessions.startSession("recent");
    await fx.sessions.endSession();
    const active = await fx.sessions.startSession("active");
    await fx.sessions.cleanStorage();
    backdate(old, 31);
    backdate(recent, 29);
    active.startedAt = Date.now() - 90 * DAY;
    dialogs.shown.length = 0;
    await fx.sessions.cleanStorage();
    assert.deepEqual(
      [old, recent, active].map((s) => fx.sessions.canRewind(s)),
      [false, true, true],
    );
    assert.equal(fx.sessions.getSessions().length, 3, "all of them stay listed");
    assert.equal(read(fx, "a.txt"), "a1");
    assert.match(dialogs.shown[0].text, /deleting the saved copies of an old session \("test session"\)/);
    assert.deepEqual(fs.readdirSync(path.join(fx.storage, "skipped")).sort(), [active, recent].map((s) => `${s.id}.json`).sort());

    // Reverting a session without copies leaves every file alone.
    old.changedFiles = [{ path: "a.txt", status: "created" }];
    const { skipped } = await fx.sessions.revertSession(old.id);
    assert.equal(skipped.length, 1);
    assert.equal(read(fx, "a.txt"), "a1");
  });
});

test("storage: copies that cannot be deleted are reported, and do not stop the others", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    const second = await fx.sessions.startSession("second");
    await fx.sessions.endSession();
    await fx.sessions.cleanStorage();
    backdate(fx.session, 50);
    backdate(second, 40);
    const real = fx.snapshots.deleteSnapshot.bind(fx.snapshots);
    fx.snapshots.deleteSnapshot = async (id) => {
      if (id === fx.session.id) {
        throw new Error("in use");
      }
      return real(id);
    };
    dialogs.shown.length = 0;
    await fx.sessions.cleanStorage();
    assert.equal(fx.sessions.canRewind(second), false);
    assert.match(dialogs.shown[0].text, /could not be deleted \(in use\)/);
  });
});

test("storage: a session reverted recently counts as recent", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    await fx.write("a.txt", "a2");
    fx.session.changedFiles = [{ path: "a.txt", status: "modified" }];
    const { undoId } = await fx.sessions.revertSession(fx.session.id);
    backdate(fx.session, 60);
    await fx.sessions.cleanStorage();
    await fx.sessions.undo(fx.session.id, undoId!);
    assert.equal(read(fx, "a.txt"), "a2");
  });
});

test("storage: over the limit, the oldest closed sessions go first and the last day is spared", async () => {
  setSetting("agentChangeGuard.storage.maxMB", 0.002); // About 2 KB.
  try {
    await withClosed({ "a.txt": "a".repeat(900) }, async (fx) => {
      const sessions = [fx.session];
      for (const title of ["second", "third"]) {
        sessions.push(await fx.sessions.startSession(title));
        await fx.sessions.endSession();
      }
      const active = await fx.sessions.startSession("active");
      await fx.sessions.cleanStorage();
      backdate(sessions[0], 5);
      backdate(sessions[1], 3);
      const usable = () => [...sessions, active].map((s) => fx.sessions.canRewind(s));
      assert.deepEqual(usable(), [true, true, true, true], "all closed just now, so all are kept");
      await fx.sessions.cleanStorage();
      assert.deepEqual(usable(), [false, false, true, true]);
    });
  } finally {
    setSetting("agentChangeGuard.storage.maxMB", undefined);
  }
});

test("storage: 0 turns both limits off", async () => {
  setSetting("agentChangeGuard.storage.maxMB", 0);
  setSetting("agentChangeGuard.storage.keepDays", 0);
  try {
    await withClosed({ "a.txt": "a1" }, async (fx) => {
      backdate(fx.session, 400);
      await fx.sessions.cleanStorage();
      assert.equal(fx.sessions.canRewind(fx.session), true);
    });
  } finally {
    setSetting("agentChangeGuard.storage.maxMB", undefined);
    setSetting("agentChangeGuard.storage.keepDays", undefined);
  }
});

test("storage: data without a session is deleted once it is a day old", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    const dir = (name: string) => path.join(fx.storage, "snapshots", name);
    const stale = "11111111-1111-4111-8111-111111111111";
    const fresh = "22222222-2222-4222-8222-222222222222";
    for (const name of [stale, fresh, "not-a-session"]) {
      fs.mkdirSync(dir(name));
      fs.writeFileSync(path.join(dir(name), "x.txt"), "x");
    }
    const old = new Date(Date.now() - 2 * DAY);
    for (const name of [stale, "not-a-session", fx.session.id]) {
      fs.utimesSync(dir(name), old, old);
    }
    await fx.sessions.removeOrphans();
    assert.deepEqual(fs.readdirSync(path.join(fx.storage, "snapshots")).sort(), [fresh, fx.session.id, "not-a-session"].sort());
  });
});

test("a message after a week of silence starts a new session; one started by hand goes on", async () => {
  await withClosed({ "a.txt": "a1" }, async (fx) => {
    const auto = await fx.sessions.startSession("auto", "claude", { label: "auto", source });
    await receiveMessage(fx.sessions, { text: "soon after", source }, true);
    assert.equal(fx.sessions.getActiveSession(), auto);
    auto.startedAt = auto.currentTurnAt = Date.now() - 8 * DAY;
    await receiveMessage(fx.sessions, { text: "a week later", source }, true);
    assert.equal(auto.status, "ended");
    assert.equal(fx.sessions.canRewind(auto), true, "it can still be reverted");
    assert.equal(fx.sessions.getActiveSession()?.title, "a week later");
    await fx.sessions.endSession();

    const manual = await fx.sessions.startSession("by hand");
    manual.startedAt = Date.now() - 80 * DAY;
    await receiveMessage(fx.sessions, { text: "hello", source }, true);
    assert.equal(fx.sessions.getActiveSession(), manual);
  });
});

// ---- The extension itself --------------------------------------------------------

/** Run the whole extension on a workspace, with a home folder without transcripts. */
async function withExtension(
  files: Record<string, string>,
  run: (fx: Fixture, sessions: SessionManager) => Promise<void>,
): Promise<void> {
  const fx = await makeFixture(files);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acg-home-"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home;
  const context = { ...fx.context, extensionUri: { fsPath: process.cwd() }, subscriptions: [] as any[] };
  dialogs.shown.length = executed.length = 0;
  try {
    activate(context);
    await run(fx, context.subscriptions[0]);
  } finally {
    dialogs.answer = undefined;
    context.subscriptions.forEach((s: { dispose(): void }) => s.dispose());
    for (const [k, v] of Object.entries(saved)) {
      v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
    await fx.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("Mark as Accepted asks first; the status bar says when nothing is tracked", async () => {
  await withExtension({ "a.txt": "a1" }, async (fx, sessions) => {
    const accept = registered.get("agentChangeGuard.markAccepted")!;
    const node = { kind: "session", session: fx.session };
    dialogs.answer = undefined; // The user closes the question.
    await accept(node);
    assert.match(dialogs.shown[0].text, /^Accept session/);
    assert.equal(fx.session.status, "active");
    assert.equal(fx.snapshots.hasSessionData(fx.session.id), true, "the copies are still there");
    dialogs.answer = "Accept";
    await accept(node);
    assert.equal(fx.session.status, "accepted");
    assert.equal(fx.snapshots.hasSessionData(fx.session.id), false);

    const bar = statusItems[statusItems.length - 1];
    assert.equal(bar.visible, false);
    sessions.noteStartFailed("no space left");
    assert.equal(bar.visible, true);
    assert.match(bar.text, /not tracked/);
    assert.match(bar.tooltip, /no space left/);
  });
});

test("clicking a file of the current turn compares it with the last turn", async () => {
  await withExtension({ "a.txt": "a1", "b.txt": "b1" }, async (fx, sessions) => {
    const session = sessions.getActiveSession()!;
    await fx.write("a.txt", "a2");
    await fx.write("new.txt", "n1");
    await sessions.reconcile();
    await sessions.createCheckpoint(session, "turn 1");
    await fx.write("a.txt", "a3");
    await fx.write("b.txt", "b2");
    await fx.write("new.txt", "n2"); // Created by turn 1, so not in the baseline.
    await sessions.reconcile();

    const nodes = await new AgentTreeProvider(sessions, new TurnTraces()).getChildren({ kind: "pendingGroup", session });
    const before: Record<string, string> = {};
    for (const node of nodes) {
      executed.length = 0;
      await registered.get("agentChangeGuard.openDiff")!(node);
      const [command, left, right] = executed[0] ?? [];
      assert.equal(command, "vscode.diff");
      const rel = path.basename(right.fsPath);
      assert.equal(right.fsPath, at(fx, rel));
      before[rel] = fs.readFileSync(left.fsPath, "utf8");
    }
    assert.deepEqual(before, { "a.txt": "a2", "b.txt": "b1", "new.txt": "n1" });
    assert.deepEqual(dialogs.shown, [], "no warning");
  });
});
