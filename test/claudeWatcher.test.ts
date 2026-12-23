// Which transcript entries are messages the user sent, and that sending one is
// enough to start tracking.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { ClaudeWatcher, extractUserPrompt } from "../src/claudeWatcher";
import { readTurnTrace } from "../src/turnTrace";
import { makeFixture } from "./helpers";
import { dialogs, setSetting, setWorkspace } from "./vscodeStub";

const HUMAN = { origin: { kind: "human" }, promptSource: "user" };
const OPENED = "<ide_opened_file>The user opened the file /x/a.ts in the IDE.</ide_opened_file>";
const SELECTED = "<ide_selection>The user selected lines 1 to 2:\n<div>\n</div></ide_selection>";

/** A user entry: a string, or one text block per argument. */
const entry = (content: string | string[], extra: object = {}) =>
  JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: typeof content === "string" ? content : content.map((text) => ({ type: "text", text })),
    },
    ...extra,
  });

test("Claude: a message sent with a file open or text selected is a message", () => {
  assert.equal(extractUserPrompt(entry([OPENED, "fix the bug"], HUMAN)), "fix the bug");
  assert.equal(extractUserPrompt(entry([SELECTED, "explain this"], HUMAN)), "explain this");
  assert.equal(extractUserPrompt(entry([OPENED, SELECTED, "do both"], HUMAN)), "do both");
  // Versions of Claude Code that do not record who an entry is from.
  assert.equal(extractUserPrompt(entry([OPENED, "fix the bug"])), "fix the bug");
  assert.equal(extractUserPrompt(entry(`${OPENED}\nfix the bug`)), "fix the bug");
});

test("Claude: editor context alone is not a message", () => {
  assert.equal(extractUserPrompt(entry([OPENED], HUMAN)), undefined);
});

test("Claude: pasted text is part of the message, after the user's own words", () => {
  const paste = '<pasted_content id="5824">\nline 1\nline 2\n</pasted_content id="5824">';
  assert.equal(extractUserPrompt(entry(`${paste}\nwhat is this?`, HUMAN)), "what is this?\n\nline 1\nline 2");
  assert.equal(extractUserPrompt(entry([OPENED, `${paste} what is this?`], HUMAN)), "what is this?\n\nline 1\nline 2");
  assert.equal(extractUserPrompt(entry(paste, HUMAN)), "line 1\nline 2");
  assert.equal(extractUserPrompt(entry(paste)), "line 1\nline 2");
});

test("Claude: a message may start with a tag when the user typed it", () => {
  assert.equal(extractUserPrompt(entry("<div> is not closed, fix it", HUMAN)), "<div> is not closed, fix it");
});

test("Claude: entries Claude Code writes itself are not messages", () => {
  assert.equal(extractUserPrompt(entry("<command-name>/clear</command-name> <command-args></command-args>")), undefined);
  assert.equal(extractUserPrompt(entry("<local-command-stdout>ok</local-command-stdout>")), undefined);
  assert.equal(
    extractUserPrompt(entry("<task-notification>done</task-notification>", { origin: { kind: "task-notification" } })),
    undefined,
  );
  assert.equal(extractUserPrompt(entry([OPENED, "[Request interrupted by user]"])), undefined);
});

/** A message typed while Claude was working, as it is logged. */
const queued = (prompt: unknown, attachment: object = {}, extra: object = {}) =>
  JSON.stringify({
    type: "attachment",
    userType: "external",
    isSidechain: false,
    attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, humanTurn: true, prompt, ...attachment },
    ...extra,
  });

test("Claude: a message typed while Claude is working is a message", () => {
  assert.equal(extractUserPrompt(queued("also fix the tests")), "also fix the tests");
  assert.equal(extractUserPrompt(queued([{ type: "text", text: `${OPENED} and this` }])), "and this");
});

test("Claude: notices delivered while Claude is working are not messages", () => {
  const notice = "<task-notification>done</task-notification>";
  assert.equal(extractUserPrompt(queued(notice, { commandMode: "task-notification", origin: { kind: "task-notification" } })), undefined);
  assert.equal(extractUserPrompt(queued("from another agent", { origin: { kind: "peer" }, isMeta: true })), undefined);
  assert.equal(extractUserPrompt(queued("unknown sender", { origin: undefined })), undefined);
  assert.equal(extractUserPrompt(queued("in a subagent", {}, { isSidechain: true })), undefined);
  assert.equal(extractUserPrompt(JSON.stringify({ type: "attachment", attachment: { type: "file", prompt: "x" } })), undefined);
});

test("Claude: a message sent with a file open ends the turn before it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acg-tr-"));
  const file = path.join(dir, "t.jsonl");
  const read = (id: string) =>
    JSON.stringify({
      type: "assistant", uuid: id,
      message: { id, role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id, name: "Read", input: { file_path: "/x/a.ts" } }] },
    });
  fs.writeFileSync(
    file,
    [entry("first", HUMAN), read("t1"), entry([OPENED, "second"], HUMAN), read("t2"), queued("third"), read("t3"), ""].join("\n"),
  );
  try {
    const at = (lineNumber: number) => readTurnTrace({ agent: "claude", transcriptPath: file, lineNumber });
    assert.deepEqual((await at(1))?.steps.map((s) => s.id), ["t1"]);
    const second = await at(3);
    assert.equal(second?.prompt, "second");
    assert.deepEqual(second?.steps.map((s) => s.id), ["t2"]);
    const third = await at(5);
    assert.equal(third?.prompt, "third");
    assert.deepEqual(third?.steps.map((s) => s.id), ["t3"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- The watcher itself ------------------------------------------------------------

/** Run with a home folder of its own, holding this workspace's transcripts. */
async function withWatcher(
  history: string[],
  run: (w: {
    fx: Awaited<ReturnType<typeof makeFixture>>;
    file: string;
    home: string;
    start(): Promise<void>;
    poll(): Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const fx = await makeFixture({ "a.txt": "a1" });
  await fx.sessions.endSession();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acg-home-"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home;
  setSetting("agentChangeGuard.claudeCode.autoStartSession", true);
  const dir = path.join(home, ".claude", "projects", fx.root.replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "0f0e0d0c-0000-4000-8000-000000000001.jsonl");
  fs.writeFileSync(file, history.map((l) => `${l}\n`).join(""));
  let watcher: any;
  const idle = async () => {
    while (watcher.busy) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  try {
    await run({
      fx,
      file,
      home,
      start: async () => {
        watcher = new ClaudeWatcher(fx.sessions);
        await idle();
      },
      poll: async () => {
        await watcher.poll();
        await idle();
      },
    });
  } finally {
    watcher?.dispose();
    setSetting("agentChangeGuard.claudeCode.autoStartSession", undefined);
    for (const [k, v] of Object.entries(saved)) {
      v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
    await fx.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("watcher: the first message sent with a file open starts a session", async () => {
  await withWatcher([entry("old message", HUMAN), "{}", "{}"], async ({ fx, file, start, poll }) => {
    await start();
    // No second poll before the message: watching begins at once.
    fs.appendFileSync(file, `${entry([OPENED, "add a login page"], HUMAN)}\n`);
    await poll();
    const session = fx.sessions.getActiveSession();
    assert.equal(session?.title, "add a login page");
    assert.equal(session?.currentTurnSource?.lineNumber, 4, "counted past the history");
    fs.appendFileSync(file, `{}\n${entry("next", HUMAN)}\n`);
    await poll();
    assert.equal(session?.currentTurnLabel, "next");
    assert.equal(session?.currentTurnSource?.lineNumber, 6);
  });
});

test("watcher: does not copy a whole home folder by itself", async () => {
  await withWatcher([], async ({ fx, file, home, start, poll }) => {
    setWorkspace(home);
    const dir = path.join(home, ".claude", "projects", home.replace(/[^a-zA-Z0-9]/g, "-"));
    fs.mkdirSync(dir, { recursive: true });
    await start();
    fs.writeFileSync(path.join(dir, path.basename(file)), `${entry("hello", HUMAN)}\n`);
    await poll();
    assert.equal(fx.sessions.getActiveSession(), undefined);
    setWorkspace(fx.root);
  });
});

test("the extension starts with the window, not when its sidebar is opened", () => {
  const manifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
  assert.ok(manifest.activationEvents.includes("onStartupFinished"));
});

test("watcher: a message typed while Claude is working gets a turn of its own", async () => {
  await withWatcher([], async ({ fx, file, start, poll }) => {
    await start();
    fs.appendFileSync(file, `${entry("first", HUMAN)}\n`);
    await poll();
    const session = fx.sessions.getActiveSession()!;
    await fx.write("a.txt", "a2");
    await fx.sessions.reconcile();
    fs.appendFileSync(file, `${queued("and another thing")}\n`);
    await poll();
    assert.deepEqual(session.checkpoints.map((c) => c.label), ["first"]);
    assert.equal(session.currentTurnLabel, "and another thing");
  });
});

test("watcher: says so when tracking could not start, and starts once it can", async () => {
  await withWatcher([], async ({ fx, file, start, poll }) => {
    await start();
    const store = path.join(fx.storage, "snapshots");
    fs.rmSync(store, { recursive: true });
    fs.writeFileSync(store, "in the way"); // Copies cannot be stored.
    dialogs.shown.length = 0;
    fs.appendFileSync(file, `${entry("first", HUMAN)}\n${entry("second", HUMAN)}\n`);
    await poll();
    const errors = dialogs.shown.filter((d) => d.level === "error");
    assert.equal(errors.length, 1, "said once for the same reason");
    assert.match(errors[0].text, /NOT tracking what Claude Code changes/);
    assert.ok(fx.sessions.problem, "the status bar goes on saying it");
    assert.equal(fx.sessions.getActiveSession(), undefined);

    fs.rmSync(store);
    fs.appendFileSync(file, `${entry("third", HUMAN)}\n`);
    await poll();
    assert.equal(fx.sessions.getActiveSession()?.title, "third");
    assert.equal(fx.sessions.problem, undefined);
  });
});

test("watcher: a transcript that cannot be read is reported and read later", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  await withWatcher([], async ({ fx, file, start, poll }) => {
    await start();
    dialogs.shown.length = 0;
    fs.appendFileSync(file, `${entry("first", HUMAN)}\n`);
    fs.chmodSync(file, 0o000);
    await poll();
    assert.match(dialogs.shown[0]?.text ?? "", /could not be read, so turns may be missing/);
    fs.chmodSync(file, 0o644);
    await poll();
    assert.equal(fx.sessions.getActiveSession()?.title, "first", "the message is not lost");
  });
});
