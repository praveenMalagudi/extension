// Runs the sidebar page's own script against a small stand-in for a page.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import * as vm from "node:vm";

let active: El | null = null;
let scrolledTo: El | null = null;

/** Only what media/sidebar.js uses of an element. */
class El {
  nodes: (El | string)[] = [];
  parent: El | undefined;
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners: Record<string, ((e: any) => void)[]> = {};
  hidden = false;
  inert = false;
  disabled = false;
  scrollTop = 0;
  value = "";
  constructor(readonly tag: string) {}
  get children(): El[] {
    return this.nodes.filter((n): n is El => n instanceof El);
  }
  private adopt(node: El | string) {
    if (node instanceof El) {
      node.remove();
      node.parent = this;
    }
    return node;
  }
  append(...nodes: (El | string)[]) {
    nodes.forEach((n) => this.nodes.push(this.adopt(n)));
  }
  insertBefore(node: El, before: El | null) {
    this.adopt(node);
    this.nodes.splice(before ? this.nodes.indexOf(before) : this.nodes.length, 0, node);
  }
  replaceChildren(...nodes: (El | string)[]) {
    this.children.forEach((c) => (c.parent = undefined));
    this.nodes = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parent) {
      this.parent.nodes = this.parent.nodes.filter((n) => n !== this);
      this.parent = undefined;
    }
  }
  setAttribute(name: string, value: unknown) {
    this.attrs[name] = String(value);
  }
  getAttribute(name: string) {
    return this.attrs[name] ?? null;
  }
  removeAttribute(name: string) {
    delete this.attrs[name];
  }
  addEventListener(type: string, listener: (e: any) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  getBoundingClientRect() {
    return { left: 10, top: 10, right: 110, bottom: 30, width: 100, height: 20 };
  }
  contains(other: El) {
    return this.all().includes(other);
  }
  matches(selector: string) {
    return selector.startsWith(".") && (this.attrs.class ?? "").split(" ").includes(selector.slice(1));
  }
  closest(selector: string): El | null {
    const k = /^\[data-k="(.*)"\]$/.exec(selector)![1];
    return this.attrs["data-k"] === k ? this : this.parent?.closest(selector) ?? null;
  }
  scrollIntoView() {
    scrolledTo = this;
  }
  focus() {
    active = this;
  }
  select() {}
  get isConnected(): boolean {
    return this.tag === "root" || !!this.parent?.isConnected;
  }
  get textContent(): string {
    return this.nodes.map((n) => (typeof n === "string" ? n : n.textContent)).join("");
  }
  set textContent(text: string) {
    this.replaceChildren(text);
  }
  all(): El[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
  /** Everything that is not inside something hidden. */
  shown(): El[] {
    return this.hidden ? [] : [this, ...this.children.flatMap((c) => c.shown())];
  }
  querySelector(selector: string) {
    if (selector === "[data-first]") {
      return this.all().find((e) => "data-first" in e.attrs) ?? null;
    }
    const k = /^\[data-k="(.*)"\]$/.exec(selector)![1];
    return this.all().find((e) => e.attrs["data-k"] === k) ?? null;
  }
  click() {
    assert.ok(!this.disabled, "clicked a disabled button");
    (this.listeners.click ?? []).forEach((l) => l({ target: this, currentTarget: this, preventDefault() {} }));
  }
}

function openPage(state?: object) {
  active = null;
  const root = new El("root");
  const posted: any[] = [];
  let saved: any = state;
  const onMessage: ((e: any) => void)[] = [];
  const timers: (() => void)[] = [];
  const onDocument: Record<string, ((e: any) => void)[]> = {};
  const page = {
    document: {
      getElementById: () => root,
      createElement: (tag: string) => new El(tag),
      createElementNS: (_ns: string, tag: string) => new El(tag),
      addEventListener: (type: string, l: (e: any) => void) => (onDocument[type] ??= []).push(l),
      get activeElement() {
        return active?.isConnected ? active : null;
      },
    },
    window: { innerWidth: 300, innerHeight: 800, addEventListener: (type: string, l: (e: any) => void) => type === "message" && onMessage.push(l) },
    acquireVsCodeApi: () => ({
      postMessage: (m: any) => posted.push(JSON.parse(JSON.stringify(m))),
      getState: () => saved,
      setState: (s: any) => (saved = JSON.parse(JSON.stringify(s))),
    }),
    CSS: { escape: (s: string) => s },
    setTimeout: (run: () => void) => timers.push(run),
    clearTimeout: (id: number) => delete timers[id - 1],
  };
  vm.runInNewContext(fs.readFileSync("media/sidebar.js", "utf8"), page);
  const visible = () => root.shown();
  const button = (label: string | RegExp) => {
    const found = visible().filter((e) => {
      const name = e.attrs["aria-label"] ?? e.textContent;
      return e.tag === "button" && (typeof label === "string" ? name === label : label.test(name));
    });
    assert.ok(found.length > 0, `no button ${label} in: ${root.textContent}`);
    return found[0];
  };
  return {
    root,
    posted,
    state: () => saved,
    send: (data: any) => onMessage.forEach((l) => l({ data })),
    text: () => visible().map((e) => e.nodes.filter((n) => typeof n === "string").join("").trim()).filter(Boolean).join("|"),
    has: (label: string) => visible().some((e) => e.tag === "button" && (e.attrs["aria-label"] ?? e.textContent) === label),
    button,
    /** Let everything that waits for a moment happen. */
    wait: () => timers.splice(0).forEach((run) => run?.()),
    /** What the tip says, if it is there. */
    tip: () => visible().find((e) => e.attrs.id === "tip")?.textContent,
    point: (type: "mouseenter" | "mouseleave", at: El) => (at.listeners[type] ?? []).forEach((l) => l({ target: at })),
    /** The pointer moves while it is on `at`, as the document is told. */
    move: (at: El) => (onDocument.pointermove ?? []).forEach((l) => l({ target: at, buttons: 0 })),
    /** Click, and return what the extension is told. */
    click(label: string | RegExp) {
      posted.length = 0;
      button(label).click();
      return posted.slice();
    },
  };
}

const STEPS = [
  { id: "s1", kind: "read", tool: "Read", title: "src/a.ts", status: "ok", files: [{ path: "src/a.ts", wrote: false, outside: false }], opens: "file" },
  { id: "s2", kind: "command", tool: "Bash", title: "npm test", detail: "npm test -- --all", note: "Run the tests", status: "error", files: [] },
  { id: "s3", kind: "agent", tool: "Task", title: "Look around", status: "ok", files: [], steps: [{ id: "s4", kind: "search", tool: "Grep", title: "price in src", status: "ok", files: [] }] },
  { id: "s5", kind: "edit", tool: "Edit", title: "src/b.ts", status: "ok", files: [{ path: "src/b.ts", wrote: true, outside: false }], added: 3, removed: 1, opens: "diff" },
];
const CLAUDE = { id: "claude", short: "Claude", name: "Claude Code" };
const usage = { summary: "1.2M in · 8.4k out", rows: [["Total tokens", "1,208,400"], ["Model", "claude-opus-5-6"]] };
const NOW = Date.now();

const session = (over: object = {}) => ({
  id: "S1", title: "Fix the totals", status: "active", startedAt: NOW, agent: "claude", rewindable: true, undo: "revert", hasCurrent: true,
  turns: [
    { key: "c1", n: 1, label: "Fix the totals", agent: CLAUDE, live: false, at: NOW, canRestore: true, usage, files: [{ path: "src/b.ts", status: "modified", canRevert: false }] },
    {
      key: "current", n: 2, label: "Now add tests", agent: CLAUDE, live: true, at: NOW, canRestore: false, usage,
      files: [{ path: "test/b.test.ts", status: "created", added: 9, removed: 0, canRevert: true }],
      details: { prompt: "Now add tests", trace: "ok", state: "running", truncated: false, files: {}, steps: [{ id: "r1", kind: "command", tool: "Bash", title: "npm run lint", status: "running", files: [] }] },
    },
  ],
  since: [],
  files: [
    { path: "src/b.ts", status: "modified", added: 3, removed: 1, messages: [1], canRevert: true },
    { path: "test/b.test.ts", status: "created", added: 9, removed: 0, messages: [2], canRevert: true },
  ],
  added: 12, removed: 1,
  usage: {
    total: "≥ 2.4M", notes: ["Includes the message in progress."],
    agents: [{ ...CLAUDE, text: "2.4M", share: 1, rows: [["Total tokens", "2,416,800"], ["Messages", "2"]] }],
  },
  ...over,
});
const model = (over: object = {}, rows: object[] = []) => ({
  autoStart: true,
  sessions: [
    { id: "S1", title: "Fix the totals", status: "active", at: NOW, files: 2, messages: 2, copiesDeleted: false, tokens: "≥ 2.4M" },
    { id: "S0", title: "An old one", status: "ended", at: new Date(2024, 10, 17).getTime(), files: 4, messages: 0, copiesDeleted: true },
    ...rows,
  ],
  session: session(over),
});
const details = { type: "details", turn: "c1", details: { prompt: "Fix the totals\nplease", startedAt: NOW, trace: "ok", truncated: false, steps: STEPS, files: { "src/b.ts": { added: 3, removed: 1, unexplained: true } } } };

function open(over?: object) {
  const page = openPage();
  page.send({ type: "render", model: model(over) });
  page.send(details);
  return page;
}
const to = (type: string, extra: object = {}) => ({ type, session: "S1", ...extra });

test("sidebar page: every action of a session is there", () => {
  const page = open();
  assert.deepEqual(page.click("Accept all…"), [to("acceptSession")]);
  assert.deepEqual(page.click("Revert all…"), [to("revertSession")]);
  for (const [label, type] of [
    ["Create checkpoint…", "createCheckpoint"], ["End session", "endSession"], ["Accept session…", "acceptSession"],
    ["Revert session…", "revertSession"], ["Undo last revert…", "undoLatest"],
  ]) {
    page.click("Session actions");
    assert.deepEqual(page.click(label), [to(type)]);
  }
  page.click("Session actions");
  assert.match(page.text(), /Started by\|A message to Claude Code/);
  assert.equal(page.has("Remove session…"), false, "not while it is recording");
  assert.equal(page.has("Restore to this message…"), false);

  page.click("Show turn flow…");
  assert.deepEqual(page.click(/^2\. Now add tests/), [to("turnFlow", { turn: "current" })]);
  page.click("Session actions");
  page.click("View change flow…");
  assert.deepEqual(page.click(/^1\. Fix the totals/), [to("changeFlow", { turn: "c1" })]);

  const ended = open({ status: "ended", endedAt: NOW, undo: undefined });
  ended.click("Session actions");
  assert.deepEqual(["Create checkpoint…", "End session", "Undo last revert…"].map(ended.has), [false, false, false]);
  assert.deepEqual(ended.click("Remove session…"), [to("removeSession")]);
});

test("sidebar page: every action of a message, its files and its steps is there", () => {
  const page = open();
  assert.match(page.text(), /In progress\|npm run lint/);
  assert.equal(page.has("Restore…"), false, "the running message cannot be restored to");
  assert.deepEqual(page.click(/^Fix the totals please/), [to("openDiffs", { turn: "c1" })]);
  assert.match(page.text(), /No agent edit/, "it is unfolded too");
  assert.deepEqual(page.click(/^Fix the totals please/), [to("openDiffs", { turn: "c1" })]);
  assert.match(page.text(), /No agent edit/, "and stays so");
  assert.deepEqual(page.click("Restore…"), [to("restore", { turn: "c1" })]);
  assert.deepEqual(page.click("Open original message"), [to("openSource", { turn: "current" })]);
  assert.deepEqual(page.click("Revert file"), [to("revertFile", { turn: "current", path: "test/b.test.ts" })]);
  assert.deepEqual(page.click(/^Mb\.tssrc/), [to("openDiff", { turn: "c1", path: "src/b.ts" })]);

  page.click(/^4 steps,1 failed/);
  assert.deepEqual(page.click(/src\/b\.ts\+3 −1$/), [to("openStep", { turn: "c1", step: "s5" })]);
  assert.deepEqual(page.click(/^src\/a\.ts$/), [to("openStep", { turn: "c1", step: "s1" })]);
  assert.doesNotMatch(page.text(), /price in src/);
  page.click(/^Look around/);
  assert.match(page.text(), /price in src/);
  assert.deepEqual(page.click(/^npm testfailed/), []);
  assert.match(page.text(), /Run (\(Bash\): npm test).*Run the tests.*Status: failed.*npm test -- --all/s);
  page.click("Tokens: 1.2M in · 8.4k out");
  assert.match(page.text(), /1,208,400/);

  const menus = page.root.shown().filter((e) => e.attrs["aria-label"] === "Message actions");
  assert.equal(menus.length, 2);
  menus[1].click();
  assert.deepEqual(page.click("Restore to this message…"), [to("restore", { turn: "c1" })]);
  menus[1].click();
  assert.deepEqual(page.click("Open all diffs"), [to("openDiffs", { turn: "c1" })]);
});

test("sidebar page: a message is folded with its arrow, or a click when it has no diffs", () => {
  const page = open();
  assert.equal(page.has("Restore…"), false);
  assert.deepEqual(page.click("Expand message"), []);
  assert.ok(page.has("Restore…"));
  const folds = page.root.shown().filter((e) => e.attrs["aria-label"] === "Collapse message");
  assert.equal(folds.length, 2);
  folds[1].click();
  assert.equal(page.has("Restore…"), false);

  const empty = open({ turns: [{ ...session().turns[0], files: [] }] });
  assert.ok(empty.has("Restore…"), "the newest is unfolded");
  assert.deepEqual(empty.click(/^Fix the totals please/), []);
  assert.equal(empty.has("Restore…"), false);
  empty.click("Message actions");
  assert.equal(empty.has("Open all diffs"), false);

  const gone = open({ status: "accepted", rewindable: false });
  assert.deepEqual(gone.click(/^Fix the totals please/), [], "nothing left to compare");
});

test("sidebar page: pointing at a message shows all of it, for as long as it is pointed at", () => {
  const long = `Now add tests\n${"and one more line\n".repeat(300)}the end`;
  const live = (step: string, over: object = {}) => {
    const next: any = model();
    Object.assign(next.session.turns[1].details, { prompt: long, ...over });
    next.session.turns[1].details.steps[0].title = step;
    return { type: "render", model: next };
  };
  const page = open();
  page.send(live("npm test"));
  const message = () => page.button(/^Now add tests/);
  assert.ok(message().textContent.length < 600, "the title itself stays short");
  page.point("mouseenter", message());
  assert.equal(page.tip(), undefined, "not at once");
  page.send(live("npm run lint")); // Drawn again before the tip is there.
  page.wait();
  assert.ok(page.tip()!.includes(long));
  assert.match(page.tip()!, /^Message 2Now.*Click to see its diff/s);

  // The agent takes a step: the message is drawn again, and still pointed at.
  const before = message();
  page.send(live("npm run build"));
  assert.notEqual(message(), before);
  assert.ok(page.tip()!.includes(long));
  page.point("mouseleave", message());
  page.wait();
  assert.equal(page.tip(), undefined);

  // Straight from one message to the next, whose tip is up to replace the first.
  const other = () => page.button(/^Fix the totals please/);
  page.point("mouseenter", message());
  page.wait();
  page.point("mouseleave", message());
  page.point("mouseenter", other());
  page.move(other());
  page.wait();
  assert.match(page.tip()!, /^Message 1/);
  page.point("mouseleave", other());
  page.wait();
  assert.equal(page.tip(), undefined);

  // Gone again before the tip was up: it does not come after all.
  page.point("mouseenter", message());
  page.move(page.button("Accept all…"));
  page.wait();
  assert.equal(page.tip(), undefined);

  // After a click it does not come back over what the click showed.
  page.point("mouseenter", message());
  message().click();
  page.point("mouseenter", message());
  page.wait();
  assert.equal(page.tip(), undefined);
  page.point("mouseleave", message());

  // It says so when it is not all of it.
  page.send(live("npm run build", { cut: true }));
  page.point("mouseenter", message());
  page.wait();
  assert.match(page.tip()!, /its end is not shown here/);
  page.send({ ...details, details: { ...details.details, prompt: "before the refactor", sent: "Fix it\nplease" } });
  page.point("mouseenter", page.button(/^before the refactor/));
  page.wait();
  assert.match(page.tip()!, /^Message 1: Fix the totalsFix it\nplease/);
});

test("sidebar page: all files, filter, tokens and the list of sessions", () => {
  const page = open();
  page.click(/^All files/);
  assert.match(page.text(), /Message 1/);
  assert.deepEqual(page.click("Revert file"), [to("revertFile", { path: "src/b.ts" })]);
  assert.deepEqual(page.click("Open diff"), [to("openDiff", { path: "src/b.ts" })]);

  page.click("Filter by file or message");
  assert.equal(active!.attrs["data-k"], "filter-input");
  active!.value = "TEST/";
  active!.listeners.input[0]({});
  assert.deepEqual(page.root.shown().filter((e) => e.attrs.class?.includes("file ") || e.attrs.class === "row file").length, 1);
  active!.value = "nothing like this";
  active!.listeners.input[0]({});
  assert.match(page.text(), /No file or message matches this filter/);

  page.click(/2\.4M tokens/);
  assert.match(page.text(), /2,416,800/);
  assert.match(page.text(), /Includes the message in progress/);

  page.click(/^Fix the totalsRecording since/);
  assert.match(page.text(), /Ended · [^·]*2024[^·]* · 4 files · copies deleted/);
  assert.deepEqual(page.click("Remove session"), [{ type: "removeSession", session: "S0" }]);
  assert.deepEqual(page.click("Start session"), [to("startSession")]);
  assert.deepEqual(page.click(/^An old one/), [{ type: "select", session: "S0" }]);
});

test("sidebar page: sessions are listed in sections, newest first", () => {
  const page = openPage();
  const DAY = 24 * 60 * 60 * 1000;
  const row = (id: string, title: string, days: number) => ({ id, title, status: "accepted", at: NOW - days * DAY, files: 1, messages: 1, copiesDeleted: false });
  page.send({ type: "render", model: model({}, [row("S2", "Six days old", 6), row("S3", "Two days old", 2), row("S4", "Eight days old", 8)]) });
  page.click(/^Fix the totalsRecording since/);
  assert.equal(active!.attrs["data-k"], "find", "ready to type");
  const names = page.root.shown().filter((e) => e.attrs.class === "section" || e.attrs.class === "name cut").map((e) => e.textContent);
  assert.deepEqual(names, ["Recording now1 session", "Fix the totals", "Recent2 sessions", "Two days old", "Six days old", "Older2 sessions", "Eight days old", "An old one"]);

  // Each section says what is in it, when pointed at and when clicked.
  for (const [title, text] of [["Recording now", /in progress/], ["Recent", /in the last 7 days/], ["Older", /more than 7 days ago/]] as const) {
    const info = page.button(`What is in “${title}”?`);
    page.point("mouseenter", info);
    page.wait();
    assert.match(page.tip()!, text);
    page.point("mouseleave", info);
    page.wait();
    assert.equal(page.tip(), undefined);
    assert.deepEqual(page.click(`What is in “${title}”?`), []);
    assert.match(page.tip()!, text);
  }
});

test("sidebar page: a search result leads to its message", () => {
  const page = open();
  const type = (text: string) => {
    page.posted.length = 0;
    active!.value = text;
    active!.listeners.input[0]({});
    return page.posted.slice();
  };
  const key = (name: string) => active!.listeners.keydown[0]({ key: name, preventDefault() {} });
  page.click(/^All files/);
  page.click(/^Fix the totalsRecording since/);
  assert.deepEqual(type("TOTALS"), [to("search", { q: "TOTALS" })]);
  assert.match(page.text(), /Recording now/, "the list stays until the answer is here");
  const hits = [
    { id: "S0", messages: [{ turn: "x1", n: 3, label: "Check it", file: "src/totals.ts" }], more: 4 },
    { id: "S1", messages: [{ turn: "c1", n: 1, label: "Fix the totals" }], more: 0 },
  ];
  page.send({ type: "found", q: "TOTALS", hits });
  assert.match(page.text(), /Results\|6 messages in 2 sessions/);
  assert.match(page.text(), /4 more in this session/);
  assert.equal(page.has("Start session"), false);
  assert.deepEqual(page.root.shown().filter((e) => e.tag === "mark").map((e) => e.textContent), ["totals", "totals", "totals"], "two names and a file");

  // In the session that is shown: at once, whatever was on screen before.
  assert.deepEqual(page.click(/^1Fix the totals$/), []);
  assert.ok(page.has("Restore…"), "unfolded");
  assert.equal(scrolledTo!.attrs["data-turn"], "c1");
  assert.equal(active!.attrs["data-k"], "m:c1");

  // In another one: once it is there. The search starts empty again.
  page.click(/^Fix the totalsRecording since/);
  assert.equal(active!.value, "");
  type("totals");
  page.send({ type: "found", q: "totals", hits });
  scrolledTo = null;
  assert.deepEqual(page.click(/^3Check it/), [{ type: "select", session: "S0", }]);
  page.send({ type: "render", model: model() });
  assert.equal(scrolledTo, null, "not in the wrong session");
  page.send({ type: "render", model: model({ id: "S0", turns: [{ ...session().turns[0], key: "x1", n: 3, label: "Check it" }] }) });
  assert.equal((scrolledTo as El | null)!.attrs["data-turn"], "x1");

  // Enter opens the first result; Escape clears, then closes.
  page.send({ type: "render", model: model() });
  page.click(/^Fix the totalsRecording since/);
  type("totals");
  page.send({ type: "found", q: "totals", hits: [hits[1]] });
  key("Enter");
  assert.equal(active!.attrs["data-k"], "m:c1");
  page.click(/^Fix the totalsRecording since/);
  type("zzz");
  page.send({ type: "found", q: "zzz", hits: [] });
  assert.match(page.text(), /No session, message or file matches/);
  page.posted.length = 0;
  page.send({ type: "render", model: model() });
  assert.deepEqual(page.posted, [to("search", { q: "zzz" })], "searched again when something changed");
  key("Escape");
  assert.match(page.text(), /Recording now/);
  key("Escape");
  assert.doesNotMatch(page.text(), /Recording now/);
});

test("sidebar page: a session without its copies offers nothing that needs them", () => {
  const page = open({ status: "accepted", rewindable: false, undo: undefined, turns: [], since: [], added: undefined, removed: undefined, files: [{ path: "a.ts", status: "modified", messages: [], canRevert: false }] });
  assert.match(page.text(), /saved copies were deleted/);
  assert.deepEqual(["Accept all…", "Revert all…", "Open diff", "Revert file"].map(page.has), [false, false, false, false]);
  assert.match(page.text(), /a\.ts/, "a session without messages opens on its files");

  const accepted = open();
  accepted.click(/^Fix the totals please/);
  assert.match(accepted.text(), /\+3\|−1/);
  accepted.send({ type: "render", model: model({ status: "accepted", rewindable: false }) });
  assert.doesNotMatch(accepted.text(), /\+3\|−1/, "counts it was given before are not shown any more");
});

test("sidebar page: what changed after the last message", () => {
  const page = open({ status: "ended", turns: [session().turns[0]], since: [{ path: "x.ts", status: "deleted", canRevert: true }] });
  assert.match(page.text(), /Changed since the last message/);
  assert.deepEqual(page.click("Turn flow"), [to("turnFlow", { turn: "current" })]);
  assert.deepEqual(page.click("Revert file"), [to("revertFile", { turn: "current", path: "x.ts" })]);
});

test("sidebar page: a question is answered once, with text where it asks for some", () => {
  const page = open();
  page.posted.length = 0;
  const group = { kind: "delete", title: "1 file deleted", lines: ["new.ts"] };
  page.send({ type: "question", id: 7, title: "Revert this session?", text: "…", groups: [group], button: "Revert session", danger: true });
  assert.match(page.text(), /1 file deleted.*new\.ts/s);
  assert.equal(active!.textContent, "Cancel", "Enter does not delete anything");
  assert.deepEqual(page.click("Revert session"), [{ type: "answer", id: 7, value: "" }]);
  assert.equal(page.has("Cancel"), false);

  page.send({ type: "question", id: 8, title: "Create checkpoint", text: "Label", groups: [], button: "Create", input: { value: "", placeholder: "" } });
  assert.equal(page.button("Create").disabled, true);
  active!.value = "retry logic";
  active!.listeners.input[0]({});
  assert.deepEqual(page.click("Create"), [{ type: "answer", id: 8, value: "retry logic" }]);

  page.send({ type: "question", id: 9, title: "A?", text: "", button: "Yes" });
  assert.deepEqual(page.click("Cancel"), [{ type: "answer", id: 9 }]);
});

test("sidebar page: notices, the empty list and failures", () => {
  const page = open();
  page.send({ type: "notice", level: "info", text: "Reverted: 2 files put back.", undo: true });
  assert.match(page.text(), /2 files put back/);
  assert.deepEqual(page.click("Undo"), [to("undoNotice")]);
  assert.doesNotMatch(page.text(), /2 files put back/);

  page.send({ type: "render", model: { autoStart: true, sessions: [] } });
  assert.match(page.text(), /No agent sessions yet/);
  assert.deepEqual(page.click("Start session"), [{ type: "startSession" }]);

  page.send({ type: "failed", text: "disk on fire" });
  assert.match(page.text(), /could not be shown\|disk on fire/);
  page.send({ type: "render", model: model() });
  assert.doesNotMatch(page.text(), /disk on fire/);
  assert.match(page.text(), /Fix the totals/);
});

test("sidebar page: details are asked for once, and unchanged messages are left in place", () => {
  const page = openPage();
  page.posted.length = 0;
  page.send({ type: "render", model: model() });
  page.send({ type: "render", model: model() });
  assert.deepEqual(page.posted, [to("details", { turn: "c1" })]);
  page.send(details);
  const sections = () => page.root.all().filter((e) => e.tag === "section");
  const [current, first] = sections();
  const next = model();
  next.session.turns[1].files = [];
  page.send({ type: "render", model: next });
  assert.notEqual(sections()[0], current);
  assert.equal(sections()[1], first);
  page.posted.length = 0;
  page.send({ type: "render", model: model(), everything: true });
  assert.deepEqual(page.posted, [to("details", { turn: "c1" })], "Refresh reads them again");
});

test("sidebar page: what was open is still open when the view comes back", () => {
  const page = open();
  page.click(/^Fix the totals please/);
  page.click(/2\.4M tokens/);
  const again = openPage(page.state());
  again.send({ type: "render", model: model() });
  assert.ok(again.has("Restore…"));
  assert.match(again.text(), /2,416,800/);
});
