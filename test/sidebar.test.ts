// The sidebar, from the extension's side: what the page is told to draw, and
// what happens when it says something was clicked.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { CURRENT, StepView } from "../src/sidebarModel";
import { SessionManager } from "../src/sessionManager";
import { AgentMessageSource, AgentSession } from "../src/types";
import { Sidebar, openSidebar, withExtension } from "./extensionFixture";
import { Fixture } from "./helpers";
import { contentProviders, dialogs, executed, missingCommands, registered, setSetting } from "./vscodeStub";

const at = (fx: Fixture, rel: string) => path.join(fx.root, ...rel.split("/"));
const read = (fx: Fixture, rel: string) => fs.readFileSync(at(fx, rel), "utf8");

const PROMPT = "Fix the totals\nand say what was wrong";

/** One Claude Code message that reads a file, runs a command that fails and edits a file. */
function transcript(fx: Fixture): AgentMessageSource {
  const file = path.join(fx.storage, "transcript.jsonl");
  const use = (id: string, name: string, input: object, usage?: object) => ({
    type: "assistant",
    message: { id: `m-${id}`, role: "assistant", model: "claude-opus-5-6", stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }], ...(usage ? { usage } : {}) },
  });
  const result = (id: string, content: string, isError = false) => ({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] },
  });
  const lines = [
    { type: "user", timestamp: "2026-12-20T10:00:00.000Z", message: { role: "user", content: PROMPT } },
    use("t1", "Read", { file_path: at(fx, "b.txt") }, { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 }),
    result("t1", "b1"),
    use("t2", "Bash", { command: "npm test" }),
    result("t2", "1 failing", true),
    use("t3", "Edit", { file_path: at(fx, "a.txt"), old_string: "a1", new_string: "a2" }),
    result("t3", "ok"),
    { type: "assistant", message: { id: "m-end", role: "assistant", model: "claude-opus-5-6", stop_reason: "end_turn", content: [{ type: "text", text: "Fixed." }] } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return { agent: "claude", transcriptPath: file, lineNumber: 1, sessionId: "claude-1" };
}

/** Two messages: the first with a transcript, the second made by hand and in progress after it. */
async function withTurns(
  run: (fx: Fixture, sessions: SessionManager, session: AgentSession, sidebar: Sidebar) => Promise<void>,
): Promise<void> {
  await withExtension({ "a.txt": "a1\n", "b.txt": "b1\n", "gone.txt": "g1\ng2\n" }, async (fx, sessions) => {
    const session = sessions.getActiveSession()!;
    await fx.write("a.txt", "a2\nmore\n");
    fs.rmSync(at(fx, "gone.txt"));
    await sessions.reconcile();
    await sessions.createCheckpoint(session, "Fix the totals and say what was wrong", transcript(fx));
    await fx.write("a.txt", "a3\nmore\n");
    await fx.write("src/new.txt", "n1\n");
    await sessions.reconcile();
    await run(fx, sessions, session, await openSidebar());
  });
}

test("sidebar: shows messages, files with line counts, and which messages changed a file", async () => {
  await withTurns(async (_fx, _sessions, session, sidebar) => {
    const { session: view, sessions } = await sidebar.model();
    assert.equal(sessions.length, 1);
    assert.deepEqual([sessions[0].files, sessions[0].messages, sessions[0].copiesDeleted], [3, 2, false]);
    assert.equal(view!.rewindable, true);
    assert.deepEqual(view!.turns.map((t) => [t.n, t.label, t.live, t.canRestore]), [
      [1, "Fix the totals and say what was wrong", false, true],
      [2, "Current turn", true, false],
    ]);
    assert.deepEqual([view!.turns[0].agent?.name, view!.turns[0].sourceSession], ["Claude Code", "claude-1"]);
    const all = Object.fromEntries(view!.files.map((f) => [f.path, f]));
    assert.deepEqual([all["a.txt"].added, all["a.txt"].removed, all["a.txt"].messages], [2, 1, [1, 2]]);
    assert.deepEqual([all["gone.txt"].status, all["gone.txt"].removed, all["gone.txt"].messages], ["deleted", 2, [1]]);
    assert.deepEqual([all["src/new.txt"].status, all["src/new.txt"].added], ["created", 1]);
    assert.deepEqual([view!.added, view!.removed], [3, 3]);
    // The current message is compared with what the last one left.
    const current = view!.turns[1].files.find((f) => f.path === "a.txt")!;
    assert.deepEqual([current.added, current.removed, current.canRevert], [1, 1, true]);
    assert.equal(session.pendingFiles.length, 2);
  });
});

test("sidebar: details of a message are read when asked for", async () => {
  await withTurns(async (fx, _sessions, session, sidebar) => {
    const turn = session.checkpoints[0].id;
    await sidebar.send({ type: "details", session: session.id, turn });
    const { details } = sidebar.last("details");
    assert.equal(details.prompt, PROMPT, "the whole message, not the cut label");
    assert.equal(details.trace, "ok");
    assert.deepEqual(details.files["a.txt"], { added: 2, removed: 1 });
    assert.deepEqual(details.files["gone.txt"], { added: 0, removed: 2, unexplained: true }, "no step deleted it");
    const steps: StepView[] = details.steps;
    assert.deepEqual(steps.map((s) => [s.kind, s.status, s.opens]), [["read", "ok", "file"], ["command", "error", undefined], ["edit", "ok", "diff"]]);

    // A step opens this message's diff of the file it wrote, or the file it read.
    executed.length = 0;
    await sidebar.send({ type: "openStep", session: session.id, turn, step: steps[2].id });
    assert.equal(executed[0][0], "vscode.diff");
    assert.equal(executed[0][3], "a.txt (turn 1)");
    await sidebar.send({ type: "openStep", session: session.id, turn, step: steps[0].id });
    assert.deepEqual([executed[1][0], executed[1][1].fsPath], ["vscode.open", at(fx, "b.txt")]);
  });
});

/** What each side of the diffs in the tab says, by path. Null for an empty side. */
async function tab(fx: Fixture): Promise<{ title: string; files: Record<string, (string | null)[]> }> {
  assert.equal(executed.length, 1);
  const [command, title, resources] = executed[0];
  assert.equal(command, "vscode.changes");
  const files: Record<string, (string | null)[]> = {};
  for (const [file, ...sides] of resources) {
    const texts: (string | null)[] = [];
    for (const uri of sides) {
      if (uri) {
        assert.equal(uri.fsPath, file.fsPath, "the tab takes a file's name from the URI of its content");
      }
      texts.push(!uri ? null : uri.scheme === "file" ? fs.readFileSync(uri.fsPath, "utf8") : await contentProviders.get(uri.scheme).provideTextDocumentContent(uri));
    }
    files[path.relative(fx.root, file.fsPath).split(path.sep).join("/")] = texts;
  }
  return { title, files };
}

test("sidebar: a message opens all its diffs in one tab", async () => {
  await withTurns(async (fx, _sessions, session, sidebar) => {
    executed.length = 0;
    await sidebar.send({ type: "openDiffs", session: session.id, turn: session.checkpoints[0].id });
    assert.deepEqual(await tab(fx), {
      title: "Message 1: Fix the totals and say what was wrong",
      files: { "a.txt": ["a1\n", "a2\nmore\n"], "gone.txt": ["g1\ng2\n", null] },
    });

    // The current one: from what the last message left to the files as they are.
    executed.length = 0;
    await sidebar.send({ type: "openDiffs", session: session.id, turn: CURRENT });
    assert.deepEqual(await tab(fx), {
      title: "Message 2: Current turn",
      files: { "a.txt": ["a2\nmore\n", "a3\nmore\n"], "src/new.txt": [null, "n1\n"] },
    });
    assert.equal(executed[0][2][0][2].scheme, "file", "can be edited in the tab");
    assert.equal(sidebar.last("notice"), undefined);
    assert.deepEqual(dialogs.shown, []);
  });
});

test("sidebar: files that are left out of the tab are named", async () => {
  await withTurns(async (fx, sessions, session, sidebar) => {
    await fx.write("logo.png", "\0\0");
    await sessions.reconcile();
    executed.length = 0;
    await sidebar.send({ type: "openDiffs", session: session.id, turn: CURRENT });
    assert.deepEqual(Object.keys((await tab(fx)).files).sort(), ["a.txt", "src/new.txt"]);
    assert.deepEqual([sidebar.last("notice").level, sidebar.last("notice").text], ["info", "Not in the diff tab: logo.png (binary)."]);

    // Nothing left to show: no empty tab.
    executed.length = 0;
    fs.rmSync(path.join(fx.storage, "blobs"), { recursive: true });
    await sidebar.send({ type: "openDiffs", session: session.id, turn: session.checkpoints[0].id });
    assert.deepEqual(Object.keys((await tab(fx)).files), ["gone.txt"], "its earlier copy is the one from the start");
    assert.match(sidebar.last("notice").text, /a\.txt \(no longer there\)/);
    executed.length = 0;
    fs.rmSync(path.join(fx.storage, "snapshots"), { recursive: true });
    await sidebar.send({ type: "openDiffs", session: session.id, turn: session.checkpoints[0].id });
    assert.deepEqual(executed, []);
    assert.equal(sidebar.last("notice").level, "warning");
    assert.match(sidebar.last("notice").text, /None of these files can be compared: a\.txt \(stored copies deleted\), gone\.txt/);
  });
});

test("sidebar: an editor without such a tab says so, and only stored copies can be read", async () => {
  await withTurns(async (fx, _sessions, session, sidebar) => {
    const turn = session.checkpoints[0].id;
    await sidebar.send({ type: "openDiffs", session: session.id, turn });
    const [, copy] = executed[0][2][0];
    const provider = contentProviders.get(copy.scheme);
    assert.equal(await provider.provideTextDocumentContent(copy), "a1\n");
    const ask = (change: object, fsPath = copy.fsPath) =>
      provider.provideTextDocumentContent({ ...copy, fsPath, query: JSON.stringify({ ...JSON.parse(copy.query), ...change }) });
    await assert.rejects(ask({ session: "../.." }), /not a copy/);
    await assert.rejects(ask({ hash: "../../secret" }), /not a copy/);
    await assert.rejects(ask({}, path.join(fx.root, "..", "secret.txt")), /not a copy/);
    await assert.rejects(ask({ hash: "abc123" }), /is gone/);

    missingCommands.add("vscode.changes");
    try {
      await sidebar.send({ type: "openDiffs", session: session.id, turn });
    } finally {
      missingCommands.clear();
    }
    assert.match(dialogs.shown[0].text, /cannot show several diffs in one tab/);
  });
});

test("sidebar: the message is given in full, also for a checkpoint with a name of its own", async () => {
  await withTurns(async (fx, sessions, session, sidebar) => {
    const source = transcript(fx);
    const long = `Fix this:\n${"a line of a log\n".repeat(400)}`.trim();
    const lines = fs.readFileSync(source.transcriptPath, "utf8").split("\n");
    lines[0] = JSON.stringify({ type: "user", message: { role: "user", content: long } });
    source.transcriptPath = path.join(fx.storage, "long.jsonl");
    fs.writeFileSync(source.transcriptPath, lines.join("\n"));
    const named = await sessions.createCheckpoint(session, "before the refactor", source);
    await sidebar.send({ type: "details", session: session.id, turn: named!.id });
    const { details } = sidebar.last("details");
    assert.deepEqual([details.prompt, details.sent, details.cut], ["before the refactor", long, undefined]);
  });
});

test("sidebar: search finds messages, their files and sessions, in all sessions", async () => {
  await withTurns(async (fx, sessions, session, sidebar) => {
    const turn = session.checkpoints[0].id;
    const search = async (q: string) => {
      await sidebar.send({ type: "search", q });
      assert.equal(sidebar.last("found").q, q);
      return sidebar.last("found").hits;
    };
    const first = { turn, n: 1, label: "Fix the totals and say what was wrong" };
    assert.deepEqual(await search("  FIX the\ntotals "), [{ id: session.id, messages: [first], more: 0 }]);
    assert.deepEqual(await search("gone.t"), [{ id: session.id, messages: [{ ...first, file: "gone.txt" }], more: 0 }]);
    assert.deepEqual((await search("a.txt"))[0].messages.map((m: any) => m.n), [2, 1], "newest first");
    assert.deepEqual(await search("src/new"), [{ id: session.id, messages: [{ turn: CURRENT, n: 2, label: "Current turn", file: "src/new.txt" }], more: 0 }]);
    assert.deepEqual(await search("nothing like this"), []);
    assert.deepEqual(await search("  "), []);

    // Accepted sessions and ones that are not shown are searched too.
    await sessions.endSession();
    const other = await sessions.startSession("Second try", "manual");
    for (let i = 0; i < 23; i++) {
      await fx.write("b.txt", `b${i}\n`);
      await sessions.reconcile();
      await sessions.createCheckpoint(other!, `step ${i}`);
    }
    const [steps] = await search("step ");
    assert.deepEqual([steps.id, steps.messages.length, steps.more, steps.messages[0].n], [other!.id, 20, 3, 23]);
    assert.deepEqual(await search("second TRY"), [{ id: other!.id, messages: [], more: 0 }]);
    assert.equal((await search("fix the"))[0].id, session.id);
    const { sessions: rows } = await sidebar.model();
    const at = Object.fromEntries(rows.map((r) => [r.id, r.at]));
    assert.ok(at[session.id] <= at[other!.id] && at[session.id] > Date.now() - 60_000);
  });
});

test("sidebar: a revert is asked in the sidebar, done, reported and undone", async () => {
  await withTurns(async (fx, _sessions, session, sidebar) => {
    const reverting = sidebar.send({ type: "revertSession", session: session.id });
    const question = await sidebar.question();
    assert.deepEqual(question.groups.map((g: any) => [g.kind, g.lines]), [["write", ["a.txt", "gone.txt"]], ["delete", ["src/new.txt"]]]);
    assert.equal(question.danger, true);
    assert.equal(read(fx, "a.txt"), "a3\nmore\n", "nothing happens before the answer");
    await sidebar.send({ type: "answer", id: question.id, value: "" });
    await reverting;
    assert.equal(read(fx, "a.txt"), "a1\n");
    assert.equal(fs.existsSync(at(fx, "src/new.txt")), false);
    const notice = sidebar.last("notice");
    assert.match(notice.text, /2 files put back, 1 file removed/);
    assert.equal(notice.undo, true);
    assert.deepEqual(dialogs.shown, [], "no dialog");
    assert.equal((await sidebar.model()).session!.undo, "revert");

    await sidebar.send({ type: "undoNotice" });
    assert.equal(read(fx, "a.txt"), "a3\nmore\n");
    assert.equal(read(fx, "src/new.txt"), "n1\n");
    assert.equal(session.status, "active");
  });
});

test("sidebar: cancelling changes nothing, and a stale answer is ignored", async () => {
  await withTurns(async (fx, _sessions, session, sidebar) => {
    const first = sidebar.send({ type: "revertSession", session: session.id });
    const question = await sidebar.question();
    const second = sidebar.send({ type: "acceptSession", session: session.id });
    const other = await sidebar.question(question.id);
    await first; // Replaced by the second question: cancelled.
    await sidebar.send({ type: "answer", id: question.id, value: "" });
    assert.equal(session.status, "active");
    await sidebar.send({ type: "answer", id: other.id });
    await second;
    assert.equal(session.status, "active");
    assert.equal(read(fx, "a.txt"), "a3\nmore\n");
    assert.equal(fx.snapshots.hasSessionData(session.id), true);
  });
});

test("sidebar: asks again when the files changed while the question was open", async () => {
  await withTurns(async (fx, sessions, session, sidebar) => {
    const reverting = sidebar.send({ type: "revertSession", session: session.id });
    const question = await sidebar.question();
    await fx.write("late.txt", "l1");
    await sessions.reconcile();
    await sidebar.send({ type: "answer", id: question.id, value: "" });
    const again = await sidebar.question(question.id);
    assert.match(again.text, /^Files changed while this was open/);
    assert.deepEqual(again.groups[1].lines, ["src/new.txt", "late.txt"]);
    assert.equal(read(fx, "a.txt"), "a3\nmore\n", "nothing was done yet");
    await sidebar.send({ type: "answer", id: again.id });
    await reverting;
    assert.equal(read(fx, "late.txt"), "l1");
  });
});

test("sidebar: restore, revert one file, checkpoint, end, accept and remove", async () => {
  await withTurns(async (fx, sessions, session, sidebar) => {
    /** Send something that asks a question, and answer it. */
    const answered = async (message: Record<string, unknown>, value = "") => {
      const asked = sidebar.last("question")?.id;
      const run = sidebar.send({ session: session.id, ...message });
      await sidebar.send({ type: "answer", id: (await sidebar.question(asked)).id, value });
      await run;
    };
    await answered({ type: "restore", turn: session.checkpoints[0].id });
    assert.equal(read(fx, "a.txt"), "a2\nmore\n");
    assert.equal(fs.existsSync(at(fx, "src/new.txt")), false);

    await answered({ type: "revertFile", path: "gone.txt" });
    assert.equal(read(fx, "gone.txt"), "g1\ng2\n");

    await fx.write("b.txt", "b2\n");
    await sessions.reconcile();
    await answered({ type: "createCheckpoint" }, "by hand");
    assert.equal(session.checkpoints[1].label, "by hand");

    await sidebar.send({ type: "endSession", session: session.id });
    assert.equal(session.status, "ended");
    await answered({ type: "acceptSession" });
    assert.equal(session.status, "accepted");
    const { session: view } = await sidebar.model();
    assert.equal(view!.rewindable, false);
    assert.equal(view!.added, undefined, "nothing left to count lines with");

    await answered({ type: "removeSession" });
    assert.deepEqual(sessions.getSessions(), []);
    assert.equal((await sidebar.model()).session, undefined);

    await answered({ type: "startSession" }, "  a new one ");
    assert.equal(sessions.getActiveSession()!.title, "a new one");
    assert.equal((await sidebar.model()).session!.title, "a new one");
    assert.deepEqual(dialogs.shown, [], "all of it in the sidebar");
  });
});

test("sidebar: + while a session is recording offers to end it", async () => {
  await withTurns(async (_fx, sessions, session, sidebar) => {
    const run = registered.get("agentChangeGuard.startSession")!();
    const question = await sidebar.question();
    assert.match(question.title, /already active/);
    await sidebar.send({ type: "answer", id: question.id, value: "" });
    await run;
    assert.equal(session.status, "ended");
    assert.equal(sessions.getActiveSession(), undefined);
  });
});

test("sidebar: only what the session lists can be opened or reverted", async () => {
  await withTurns(async (fx, _sessions, session, sidebar) => {
    executed.length = 0;
    const outside = "../secret.txt";
    for (const type of ["openDiff", "revertFile"]) {
      await sidebar.send({ type, session: session.id, path: outside });
      await sidebar.send({ type, session: session.id, turn: CURRENT, path: "b.txt" });
      await sidebar.send({ type, session: session.id, turn: "nope", path: "a.txt" });
      await sidebar.send({ type, session: "nope", path: "a.txt" });
    }
    await sidebar.send({ type: "restore", session: session.id, turn: "nope" });
    await sidebar.send({ type: "openDiffs", session: session.id, turn: "nope" });
    await sidebar.send({ type: "openStep", session: session.id, turn: session.checkpoints[0].id, step: "nope" });
    assert.deepEqual(executed, []);
    assert.equal(sidebar.last("question"), undefined);
    assert.equal(read(fx, "a.txt"), "a3\nmore\n");
  });
});

test("sidebar: while it is hidden, commands ask in a dialog", async () => {
  await withTurns(async (_fx, sessions, _session, sidebar) => {
    sidebar.setVisible(false);
    const before = sidebar.posted.length;
    dialogs.answer = "End Session";
    await registered.get("agentChangeGuard.startSession")!();
    assert.match(dialogs.shown[0].text, /already active/);
    assert.equal(sessions.getActiveSession(), undefined);
    assert.equal(sidebar.posted.length, before);
  });
});

test("sidebar: a session with one message that ended still shows it", async () => {
  await withExtension({ "a.txt": "a1" }, async (fx, sessions) => {
    const session = sessions.getActiveSession()!;
    session.currentTurnLabel = "the only message";
    await fx.write("a.txt", "a2");
    await sessions.reconcile();
    await sessions.endSession();
    const { session: view } = await (await openSidebar()).model();
    assert.deepEqual(view!.turns.map((t) => [t.key, t.label, t.live, t.files.length]), [[CURRENT, "the only message", false, 1]]);
    assert.deepEqual(view!.since, []);
  });
});

test("sidebar: files that cannot be compared or reverted say so", async () => {
  const large = "x".repeat(1024 * 1024 + 1);
  setSetting("agentChangeGuard.maxFileSizeMB", 1);
  try {
    await withExtension({ "demo.mp4": large }, async (fx, sessions) => {
      await fx.write("demo.mp4", `${large}y`);
      await fx.write("made.bin", "\0\0");
      await sessions.reconcile();
      const { session: view } = await (await openSidebar()).model();
      const files = Object.fromEntries(view!.files.map((f) => [f.path, f]));
      assert.equal(files["demo.mp4"].note, "Can’t be compared or reverted");
      assert.match(files["demo.mp4"].reason!, /too large/);
      assert.equal(files["made.bin"].note, undefined);
      assert.equal(files["made.bin"].added, undefined, "binary: no line counts");
    });
  } finally {
    setSetting("agentChangeGuard.maxFileSizeMB", undefined);
  }
});
