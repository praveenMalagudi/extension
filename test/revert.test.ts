// Revert and Restore write to and delete the user's files, so these tests pin
// what they must never do: remove or overwrite something the session cannot
// prove it is safe to touch.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Fixture, makeFixture, waitFor } from "./helpers";
import { setSetting, trash, watchers } from "./vscodeStub";

/** Just over the 1 MB limit the tests set. */
const LARGE = "x".repeat(1024 * 1024 + 1);

const at = (fx: Fixture, rel: string) => path.join(fx.root, ...rel.split("/"));
const exists = (fx: Fixture, rel: string) => fs.existsSync(at(fx, rel));
const read = (fx: Fixture, rel: string) => fs.readFileSync(at(fx, rel), "utf8");

async function withFixture(
  files: Record<string, string>,
  run: (fx: Fixture) => Promise<void>,
): Promise<void> {
  setSetting("agentChangeGuard.maxFileSizeMB", 1);
  const fx = await makeFixture(files);
  try {
    await run(fx);
  } finally {
    await fx.cleanup();
    setSetting("agentChangeGuard.maxFileSizeMB", undefined);
  }
}

test("revert session: undoes edits, brings back deleted files, removes new ones", async () => {
  await withFixture({ "a.txt": "a1", "gone.txt": "g1" }, async (fx) => {
    await fx.write("a.txt", "a2");
    await fx.write("new.txt", "n1");
    await fx.remove("gone.txt");
    await fx.sessions.reconcile();
    await fx.sessions.revertSession(fx.session.id);
    assert.equal(read(fx, "a.txt"), "a1");
    assert.equal(read(fx, "gone.txt"), "g1");
    assert.equal(exists(fx, "new.txt"), false);
  });
});

test("revert session: keeps a large file that was there before the session", async () => {
  await withFixture({ "a.txt": "a1", "demo.mp4": LARGE }, async (fx) => {
    await fx.write("a.txt", "a2");
    await fx.sessions.reconcile(); // what a window reload runs
    await fx.sessions.revertSession(fx.session.id);
    assert.equal(read(fx, "a.txt"), "a1");
    assert.equal(exists(fx, "demo.mp4"), true, "demo.mp4 was deleted");
    assert.equal(read(fx, "demo.mp4"), LARGE);
  });
});

test("restore checkpoint: keeps a large file that was there before the session", async () => {
  await withFixture({ "a.txt": "a1", "demo.mp4": LARGE }, async (fx) => {
    await fx.write("a.txt", "a2");
    await fx.turn("turn 1", ["a.txt"]);
    await fx.write("a.txt", "a3");
    await fx.sessions.reconcile();
    await fx.sessions.restoreToCheckpoint(fx.session.id, 0);
    assert.equal(read(fx, "a.txt"), "a2");
    assert.equal(exists(fx, "demo.mp4"), true, "demo.mp4 was deleted");
  });
});

test("revert session: keeps a file that was ignored when the session started", async () => {
  await withFixture({ ".gitignore": ".env\nprivate/\n", ".env": "KEY=1", "private/notes.txt": "mine" }, async (fx) => {
    await fx.write(".gitignore", "# nothing is ignored now\n");
    await fx.sessions.reconcile();
    await fx.sessions.revertSession(fx.session.id);
    assert.equal(exists(fx, ".env"), true, ".env was deleted");
    assert.equal(exists(fx, "private/notes.txt"), true, "private/notes.txt was deleted");
  });
});

test("accepted session: Restore does not delete files whose stored copies are gone", async () => {
  await withFixture({ "a.txt": "a1", "b.txt": "b1" }, async (fx) => {
    await fx.write("a.txt", "a2");
    await fx.turn("turn 1", ["a.txt"]);
    await fx.write("b.txt", "b2");
    await fx.turn("turn 2", ["b.txt"]);
    await fx.sessions.markAccepted(fx.session.id);
    await fx.sessions.restoreToCheckpoint(fx.session.id, 0);
    assert.equal(exists(fx, "b.txt"), true, "b.txt was deleted");
    assert.equal(read(fx, "b.txt"), "b2");
  });
});

test("accepted session: Revert does not delete the files that were accepted", async () => {
  await withFixture({ "a.txt": "a1" }, async (fx) => {
    await fx.write("new.txt", "n1");
    await fx.sessions.reconcile();
    await fx.sessions.markAccepted(fx.session.id);
    await fx.sessions.revertSession(fx.session.id);
    assert.equal(exists(fx, "new.txt"), true, "new.txt was deleted");
  });
});

test("a file that was skipped at the start is never listed as created", async () => {
  await withFixture({ "a.txt": "a1", "demo.mp4": LARGE, "gone.mp4": LARGE }, async (fx) => {
    await fx.sessions.reconcile();
    assert.deepEqual(fx.session.changedFiles, [], "untouched files are not changes");
    await fx.write("demo.mp4", `${LARGE}more`);
    await fx.sessions.reconcile();
    assert.deepEqual(fx.session.changedFiles, [{ path: "demo.mp4", status: "modified" }]);
    // It cannot be put back, so it is left alone and the user is told.
    const result = await fx.sessions.revertSession(fx.session.id);
    assert.equal(read(fx, "demo.mp4"), `${LARGE}more`);
    assert.deepEqual(result.skipped.map((s) => s.path), ["demo.mp4"]);
    assert.equal(fx.session.status, "active", "nothing was reverted, so the session goes on");
  });
});

test("restore checkpoint: removes only what later turns created", async () => {
  await withFixture({ "a.txt": "a1", "b.txt": "b1" }, async (fx) => {
    await fx.write("a.txt", "a2");
    await fx.write("one.txt", "1");
    await fx.turn("turn 1", ["a.txt", "one.txt"]);
    await fx.write("two.txt", "2");
    await fx.write("b.txt", "b2");
    await fx.turn("turn 2", ["two.txt", "b.txt"]);
    await fx.sessions.restoreToCheckpoint(fx.session.id, 0);
    assert.equal(read(fx, "a.txt"), "a2");
    assert.equal(read(fx, "one.txt"), "1");
    assert.equal(read(fx, "b.txt"), "b1");
    assert.equal(exists(fx, "two.txt"), false);
  });
});

test("session from an older version: files that may have existed are not deleted", async () => {
  await withFixture({ "a.txt": "a1", "demo.mp4": LARGE }, async (fx) => {
    fs.rmSync(path.join(fx.storage, "skipped"), { recursive: true });
    await fx.write("a.txt", "a2");
    await fx.write("new.txt", "n1");
    await fx.sessions.reconcile();
    const result = await fx.sessions.revertSession(fx.session.id);
    assert.equal(read(fx, "a.txt"), "a1");
    assert.equal(exists(fx, "demo.mp4"), true);
    assert.equal(exists(fx, "new.txt"), true);
    assert.deepEqual(result.skipped.map((s) => s.path).sort(), ["demo.mp4", "new.txt"]);
  });
});

test("undo: brings back everything a session revert changed, and resumes the session", async () => {
  await withFixture({ "a.txt": "a1", "gone.txt": "g1" }, async (fx) => {
    await fx.write("a.txt", "a2 with my own edit");
    await fx.write("dir/new.txt", "n1");
    await fx.remove("gone.txt");
    await fx.sessions.reconcile();
    const before = JSON.stringify(sorted(fx.session.changedFiles));
    const { undoId } = await fx.sessions.revertSession(fx.session.id);
    assert.equal(fx.session.status, "reverted");
    assert.ok(undoId);
    assert.deepEqual(await fx.sessions.editedSince(fx.session.id, fx.session.undos![0]), []);

    const result = await fx.sessions.undo(fx.session.id, undoId);
    assert.deepEqual(result, { written: 2, deleted: 1, skipped: [] });
    assert.equal(read(fx, "a.txt"), "a2 with my own edit");
    assert.equal(read(fx, "dir/new.txt"), "n1");
    assert.equal(exists(fx, "gone.txt"), false);
    assert.equal(fx.session.status, "active");
    assert.equal(fx.sessions.getActiveSession()?.id, fx.session.id);
    assert.equal(JSON.stringify(sorted(fx.session.changedFiles)), before);
    assert.equal(fx.sessions.latestUndo(), undefined);
  });
});

test("undo: a restore can be undone, including work no checkpoint had", async () => {
  await withFixture({ "a.txt": "a1" }, async (fx) => {
    await fx.write("a.txt", "a2");
    await fx.turn("turn 1", ["a.txt"]);
    await fx.write("a.txt", "a3, never checkpointed");
    await fx.sessions.reconcile();
    const { undoId } = await fx.sessions.restoreToCheckpoint(fx.session.id, 0);
    assert.equal(read(fx, "a.txt"), "a2");
    await fx.sessions.undo(fx.session.id, undoId!);
    assert.equal(read(fx, "a.txt"), "a3, never checkpointed");
  });
});

test("undo: reports files edited since the revert", async () => {
  await withFixture({ "a.txt": "a1", "b.txt": "b1" }, async (fx) => {
    await fx.write("a.txt", "a2");
    await fx.write("b.txt", "b2");
    await fx.sessions.reconcile();
    await fx.sessions.revertSession(fx.session.id);
    await fx.write("a.txt", "written after the revert");
    const { point } = fx.sessions.latestUndo()!;
    assert.deepEqual(await fx.sessions.editedSince(fx.session.id, point), ["a.txt"]);
  });
});

test("a removed file goes to the trash; without one it can still be undone", async () => {
  await withFixture({ "a.txt": "a1" }, async (fx) => {
    trash.paths.length = 0;
    await fx.write("one.txt", "1");
    await fx.sessions.reconcile();
    await fx.sessions.revertSingleFile(fx.session.id, { path: "one.txt", status: "created" });
    assert.deepEqual(trash.paths, [at(fx, "one.txt")]);
    assert.deepEqual(fx.session.changedFiles, []);

    trash.available = false;
    try {
      await fx.write("two.txt", "2");
      await fx.sessions.reconcile();
      const { undoId } = await fx.sessions.revertSession(fx.session.id);
      assert.equal(exists(fx, "two.txt"), false);
      await fx.sessions.undo(fx.session.id, undoId!);
      assert.equal(read(fx, "two.txt"), "2");
    } finally {
      trash.available = true;
    }
  });
});

test("a deleted folder is recorded as its files, and revert brings them back", async () => {
  await withFixture({ "src/old/a.txt": "a1", "src/old/b.txt": "b1" }, async (fx) => {
    fs.rmSync(at(fx, "src/old"), { recursive: true });
    watchers[watchers.length - 1].fire("delete", at(fx, "src/old"));
    await waitFor(() => fx.session.changedFiles.length === 2);
    assert.deepEqual(sorted(fx.session.changedFiles), [
      { path: "src/old/a.txt", status: "deleted" },
      { path: "src/old/b.txt", status: "deleted" },
    ]);
    await fx.sessions.revertSession(fx.session.id);
    assert.equal(read(fx, "src/old/a.txt"), "a1");
    assert.equal(read(fx, "src/old/b.txt"), "b1");
  });
});

test("a new file standing where a folder was is removed before the folder comes back", async () => {
  await withFixture({ "lib/a.txt": "a1" }, async (fx) => {
    fs.rmSync(at(fx, "lib"), { recursive: true });
    await fx.write("lib", "a file now");
    await fx.sessions.reconcile();
    const { undoId, skipped } = await fx.sessions.revertSession(fx.session.id);
    assert.deepEqual(skipped, []);
    assert.equal(read(fx, "lib/a.txt"), "a1");
    assert.ok(undoId);
  });
});

test("revert does not write through a link that replaced a file", { skip: process.platform === "win32" }, async () => {
  await withFixture({ "a.txt": "a1" }, async (fx) => {
    const outside = path.join(fx.storage, "outside.txt");
    fs.writeFileSync(outside, "not in the workspace");
    fs.rmSync(at(fx, "a.txt"));
    fs.symlinkSync(outside, at(fx, "a.txt"));
    await fx.sessions.reconcile();
    const { undoId } = await fx.sessions.revertSession(fx.session.id);
    assert.equal(read(fx, "a.txt"), "a1");
    assert.equal(fs.readFileSync(outside, "utf8"), "not in the workspace");
    await fx.sessions.undo(fx.session.id, undoId!);
    assert.equal(fs.readlinkSync(at(fx, "a.txt")), outside);
  });
});

test("revert keeps a script executable", { skip: process.platform === "win32" }, async () => {
  await withFixture({ "a.txt": "a1" }, async (fx) => {
    // The fixture's session has started, so use a second one that sees the script.
    await fx.sessions.endSession();
    await fx.write("run.sh", "#!/bin/sh\n");
    fs.chmodSync(at(fx, "run.sh"), 0o755);
    const session = await fx.sessions.startSession("second");
    await fx.remove("run.sh");
    await fx.sessions.reconcile();
    await fx.sessions.revertSession(session.id);
    assert.equal(fs.statSync(at(fx, "run.sh")).mode & 0o777, 0o755);
  });
});

test("reverting an old session is noticed by the one that is active", async () => {
  await withFixture({ "a.txt": "a1" }, async (fx) => {
    await fx.write("a.txt", "a2");
    await fx.sessions.reconcile();
    await fx.sessions.endSession();
    const second = await fx.sessions.startSession("second");
    await fx.sessions.revertSession(fx.session.id);
    assert.equal(read(fx, "a.txt"), "a1");
    assert.deepEqual(second.changedFiles, [{ path: "a.txt", status: "modified" }]);
  });
});

function sorted<T extends { path: string }>(files: T[]): T[] {
  return [...files].sort((a, b) => a.path.localeCompare(b.path));
}

test("restore checkpoint: brings back a file that a later turn deleted or put back", async () => {
  await withFixture({ "a.txt": "a1" }, async (fx) => {
    const watcher = watchers[watchers.length - 1];
    const touch = async (kind: "create" | "change" | "delete", rel: string, listed: () => boolean) => {
      watcher.fire(kind, at(fx, rel));
      await waitFor(listed);
    };
    const pending = (rel: string) => fx.session.pendingFiles.find((f) => f.path === rel)?.status;

    // Turn 1 creates new.txt and edits a.txt.
    await fx.write("new.txt", "n1");
    await touch("create", "new.txt", () => pending("new.txt") === "created");
    await fx.write("a.txt", "a2");
    await touch("change", "a.txt", () => pending("a.txt") === "modified");
    await fx.sessions.createCheckpoint(fx.session, "turn 1");

    // Turn 2 deletes the one and puts the other back to its original content.
    await fx.remove("new.txt");
    await touch("delete", "new.txt", () => pending("new.txt") === "deleted");
    await fx.write("a.txt", "a1");
    await touch("change", "a.txt", () => pending("a.txt") === "modified");
    assert.deepEqual(fx.session.changedFiles, [], "nothing differs from the session start");

    // Restoring works from the running turn, and once it is a checkpoint.
    await fx.sessions.createCheckpoint(fx.session, "turn 2");
    assert.deepEqual(sorted(fx.session.checkpoints[1].files).map((f) => `${f.path}:${f.status}`), [
      "a.txt:modified",
      "new.txt:deleted",
    ]);
    const { skipped } = await fx.sessions.restoreToCheckpoint(fx.session.id, 0);
    assert.deepEqual(skipped, []);
    assert.equal(read(fx, "new.txt"), "n1");
    assert.equal(read(fx, "a.txt"), "a2");
  });
});

/** Turn 1 edits a.txt and creates new.txt; turn 2 edits b.txt. */
async function twoTurns(fx: Fixture): Promise<void> {
  await fx.write("a.txt", "a2");
  await fx.write("new.txt", "n1");
  await fx.sessions.reconcile();
  await fx.sessions.createCheckpoint(fx.session, "turn 1");
  await fx.write("b.txt", "b2");
  await fx.sessions.reconcile();
  await fx.sessions.createCheckpoint(fx.session, "turn 2");
}

test("restore after a session revert: brings back what the turns up to that one changed", async () => {
  await withFixture({ "a.txt": "a1", "b.txt": "b1" }, async (fx) => {
    await twoTurns(fx);
    await fx.sessions.revertSession(fx.session.id);
    assert.equal(read(fx, "a.txt"), "a1");
    assert.equal(exists(fx, "new.txt"), false);

    const { undoId } = await fx.sessions.restoreToCheckpoint(fx.session.id, 0);
    assert.equal(read(fx, "a.txt"), "a2", "a.txt was left reverted");
    assert.equal(read(fx, "new.txt"), "n1", "new.txt was left deleted");
    assert.equal(read(fx, "b.txt"), "b1", "turn 2 came later");
    assert.equal(fx.session.status, "ended", "it is not reverted any more");

    // Going on to the later turn works too, and so does undoing the restore.
    await fx.sessions.restoreToCheckpoint(fx.session.id, 1);
    assert.equal(read(fx, "a.txt"), "a2");
    assert.equal(read(fx, "b.txt"), "b2");
    await fx.sessions.restoreToCheckpoint(fx.session.id, 0);
    await fx.sessions.undo(fx.session.id, undoId!);
    assert.equal(read(fx, "a.txt"), "a1");
    assert.equal(fx.session.status, "reverted");
    await fx.sessions.restoreToCheckpoint(fx.session.id, 0);
    assert.equal(read(fx, "a.txt"), "a2", "still known to be reverted after the undo");
  });
});

test("restore after a file revert: brings that file back, in a running or a closed session", async () => {
  await withFixture({ "a.txt": "a1", "b.txt": "b1" }, async (fx) => {
    await twoTurns(fx);
    const file = { path: "a.txt", status: "modified" as const };
    await fx.sessions.revertSingleFile(fx.session.id, file);
    assert.equal(read(fx, "a.txt"), "a1");
    assert.ok(!fx.session.changedFiles.some((f) => f.path === "a.txt"), "as at the start again");
    assert.deepEqual(fx.session.pendingFiles, [file], "but not as turn 1 left it");
    await fx.sessions.restoreToCheckpoint(fx.session.id, 1);
    assert.equal(read(fx, "a.txt"), "a2");
    assert.deepEqual(fx.session.pendingFiles, []);

    await fx.sessions.endSession();
    assert.equal(fx.session.checkpoints.length, 2, "nothing is left of the revert");
    await fx.sessions.revertSingleFile(fx.session.id, file);
    assert.equal(read(fx, "a.txt"), "a1");
    assert.deepEqual(fx.session.pendingFiles, [], "a closed session has no running turn");
    await fx.sessions.restoreToCheckpoint(fx.session.id, 1);
    assert.equal(read(fx, "a.txt"), "a2");
  });
});

test("undoing a session revert leaves nothing marked as reverted", async () => {
  await withFixture({ "a.txt": "a1", "b.txt": "b1" }, async (fx) => {
    await twoTurns(fx);
    const { undoId } = await fx.sessions.revertSession(fx.session.id);
    await fx.sessions.undo(fx.session.id, undoId!);
    assert.equal(fx.session.rewound, undefined);
    assert.deepEqual(fx.sessions.planRestore(fx.session, 1), []);
  });
});
