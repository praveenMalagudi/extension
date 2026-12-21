import assert from "node:assert/strict";
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";
import { test } from "node:test";
import { extractUserPrompt } from "../src/claudeWatcher";
import { readTurnTrace } from "../src/turnTrace";

const user = (text: string, extra: object = {}) =>
  JSON.stringify({ type: "user", message: { role: "user", content: text }, ...extra });
const toolCall = JSON.stringify({
  type: "assistant", uuid: "a1",
  message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/x/a.ts" } }] },
});
const toolResult = JSON.stringify({
  type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
});
const finalReply = JSON.stringify({
  type: "assistant", uuid: "a2",
  message: { id: "m2", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] },
});
const COMPACT = user("This session is being continued from a previous conversation that ran out of context.", {
  isCompactSummary: true,
  isVisibleInTranscriptOnly: true,
});

async function traceOf(lines: string[]) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "acg-tr-"));
  const file = path.join(dir, "t.jsonl");
  await fsp.writeFile(file, lines.join("\n") + "\n");
  try {
    return await readTurnTrace({ agent: "claude", transcriptPath: file, lineNumber: 1 });
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test("Claude: a compaction summary is not a user message", () => {
  assert.equal(extractUserPrompt(COMPACT), undefined);
  assert.equal(extractUserPrompt(user("fix the bug")), "fix the bug");
});

test("Claude: a turn is complete once the last response does not end in a tool call", async () => {
  assert.equal((await traceOf([user("do it"), toolCall, toolResult, finalReply]))?.complete, true);
});

test("Claude: a turn still working is not complete", async () => {
  assert.equal((await traceOf([user("do it"), toolCall]))?.complete, undefined, "ends in a tool call");
  assert.equal((await traceOf([user("do it"), toolCall, toolResult]))?.complete, undefined, "result came back, no reply yet");
  assert.equal((await traceOf([user("do it")]))?.complete, undefined, "nothing answered yet");
});

test("Claude: a compaction summary inside a turn does not cut the turn short", async () => {
  const trace = await traceOf([user("do it"), toolCall, toolResult, COMPACT, finalReply]);
  assert.equal(trace?.prompt, "do it");
  assert.equal(trace?.complete, true);
});

// ---- Codex ----------------------------------------------------------------------

const cx = (type: string, payload: object) => JSON.stringify({ type, payload });
const cxPrompt = cx("event_msg", { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "do it" }] } });
const cxStarted = cx("event_msg", { type: "task_started", turn_id: "t1" });
const cxCall = cx("response_item", { type: "function_call", name: "exec_command", call_id: "c1", arguments: JSON.stringify({ cmd: "ls" }) });
const cxDone = cx("event_msg", { type: "task_complete", turn_id: "t1" });

async function codexTrace(lines: string[], lineNumber: number) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "acg-cx-"));
  const file = path.join(dir, "rollout.jsonl");
  await fsp.writeFile(file, lines.join("\n") + "\n");
  try {
    return await readTurnTrace({ agent: "codex", transcriptPath: file, lineNumber });
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test("Codex: a turn is complete once its task_complete event is recorded", async () => {
  // task_started comes before the prompt line, task_complete after the work.
  const trace = await codexTrace([cxStarted, cxPrompt, cxCall, cxDone], 2);
  assert.equal(trace?.prompt, "do it");
  assert.equal(trace?.complete, true);
});

test("Codex: a turn still working is not complete", async () => {
  assert.equal((await codexTrace([cxStarted, cxPrompt, cxCall], 2))?.complete, undefined);
  assert.equal((await codexTrace([cxStarted, cxPrompt], 2))?.complete, undefined);
});

test("Codex: the text task_complete inside tool output is not a completion event", async () => {
  const output = cx("response_item", { type: "function_call_output", call_id: "c1", output: 'grep found "task_complete" in a log' });
  assert.equal((await codexTrace([cxStarted, cxPrompt, cxCall, output], 2))?.complete, undefined);
});

test("Codex: a new task after task_complete means the agent is working again", async () => {
  assert.equal((await codexTrace([cxStarted, cxPrompt, cxDone, cxStarted, cxCall], 2))?.complete, undefined);
});

// ---- Interrupted turns -------------------------------------------------------------

const interruptNotice = (text: string) =>
  JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });

test("Claude: an interruption notice is not a user message", () => {
  assert.equal(extractUserPrompt(interruptNotice("[Request interrupted by user]")), undefined);
  assert.equal(extractUserPrompt(interruptNotice("[Request interrupted by user for tool use]")), undefined);
  assert.equal(extractUserPrompt(interruptNotice("please [Request interrupted by user] me")), "please [Request interrupted by user] me");
});

test("Claude: an interrupted turn ends there, and says it was stopped", async () => {
  const stopped = await traceOf([user("do it"), toolCall, interruptNotice("[Request interrupted by user]")]);
  assert.equal(stopped?.complete, true);
  assert.equal(stopped?.interrupted, true);
  const declined = await traceOf([user("do it"), toolCall, interruptNotice("[Request interrupted by user for tool use]")]);
  assert.equal(declined?.interrupted, true);
});

test("Claude: the interruption does not start a turn of its own", async () => {
  // Without the fix the notice began a second turn, so this turn would end before it.
  const trace = await traceOf([user("do it"), toolCall, interruptNotice("[Request interrupted by user]"), user("try again")]);
  assert.equal(trace?.prompt, "do it");
  assert.equal(trace?.interrupted, true);
});

test("Claude: work after an interruption notice means the turn went on", async () => {
  const trace = await traceOf([user("do it"), toolCall, interruptNotice("[Request interrupted by user]"), toolCall]);
  assert.equal(trace?.interrupted, undefined);
  assert.equal(trace?.complete, undefined);
});

const cxAborted = cx("event_msg", { type: "turn_aborted", turn_id: "t1", reason: "interrupted" });

test("Codex: a turn_aborted event ends the turn as stopped", async () => {
  const trace = await codexTrace([cxStarted, cxPrompt, cxCall, cxAborted], 2);
  assert.equal(trace?.complete, true);
  assert.equal(trace?.interrupted, true);
});

test("Codex: a task_complete turn is not marked stopped, and a new task clears a stop", async () => {
  assert.equal((await codexTrace([cxStarted, cxPrompt, cxCall, cxDone], 2))?.interrupted, undefined);
  const resumed = await codexTrace([cxStarted, cxPrompt, cxAborted, cxStarted, cxCall], 2);
  assert.equal(resumed?.complete, undefined);
  assert.equal(resumed?.interrupted, undefined);
});
