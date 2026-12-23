// Runs the Change Flow page's own script against a small stand-in for a page.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import * as vm from "node:vm";

/** Only what media/changeFlow.js uses of an element. */
class El {
  children: any[] = [];
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners: Record<string, ((e: any) => void)[]> = {};
  hidden = false;
  scrollTop = 0;
  value = "";
  checked = false;
  title = "";
  private classes = new Set<string>();
  classList = {
    add: (...c: string[]) => c.forEach((x) => this.classes.add(x)),
    remove: (...c: string[]) => c.forEach((x) => this.classes.delete(x)),
    contains: (c: string) => this.classes.has(c),
    toggle: (c: string, on = !this.classes.has(c)) => (on ? this.classes.add(c) : this.classes.delete(c), on),
  };
  constructor(readonly tag: string) {}
  append(...nodes: any[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: any[]) {
    this.children = nodes;
    this.scrollTop = 0;
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  addEventListener(type: string, listener: (e: any) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 800, height: 600 };
  }
  get textContent(): string {
    return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(text: string) {
    this.children = [text];
  }
  all(): El[] {
    return [this, ...this.children.flatMap((c) => (c instanceof El ? c.all() : []))];
  }
  querySelector(tag: string) {
    return this.all().find((e) => e !== this && e.tag === tag) ?? null;
  }
}

function openPage() {
  const app = new El("div");
  const posted: any[] = [];
  const onMessage: ((e: any) => void)[] = [];
  const page = {
    document: {
      getElementById: () => app,
      createElement: (tag: string) => new El(tag),
      createElementNS: (_ns: string, tag: string) => new El(tag),
      createTextNode: (text: string) => ({ textContent: text }),
      addEventListener() {},
    },
    window: { addEventListener: (type: string, l: (e: any) => void) => type === "message" && onMessage.push(l) },
    acquireVsCodeApi: () => ({ postMessage: (m: any) => posted.push(m), getState: () => undefined, setState() {} }),
    requestAnimationFrame() {},
  };
  vm.runInNewContext(fs.readFileSync("media/changeFlow.js", "utf8"), page);
  const find = (cls: string) => app.all().find((e) => e.attrs.class === cls)!;
  return {
    posted,
    send: (data: any) => onMessage.forEach((l) => l({ data })),
    details: () => find("cf-details"),
    clickFile: (id: string) =>
      app.all().find((e) => e.attrs["data-id"] === id)!.listeners.click[0]({ stopPropagation() {} }),
    asked: () => posted.filter((m) => m.type === "details").length,
  };
}

const model = (over: object = {}) => ({
  key: "s:pending", live: true, agent: "claude", sessionTitle: "s", label: "m", position: "Current message",
  hasPrev: false, hasNext: false, turns: [], notes: [], edges: [],
  analysis: { method: "ast" },
  index: { sourceFiles: 0, parsed: 0, reused: 0, ms: 0 },
  stats: { created: 0, modified: 1, deleted: 0, added: 1, removed: 1, symbolsAdded: 0, symbolsModified: 0, symbolsRemoved: 0, dependents: 0, indirectDependents: 0, impactedFiles: 0, dependencies: 0 },
  nodes: [{ id: "src/a.ts", role: "changed", status: "modified", symbols: [], affected: [], added: 1, removed: 1, canDiff: true, analyzed: "ast" }],
  ...over,
});
const diff = (line: string) => ({
  type: "details", key: "s:pending", path: "src/a.ts",
  details: { hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ t: "+", s: line }] }] },
});

test("Change Flow: the diff stays, and is updated, while the message is running", () => {
  const page = openPage();
  page.send({ type: "render", model: model() });
  page.clickFile("src/a.ts");
  assert.equal(page.asked(), 1);
  assert.match(page.details().textContent, /Loading the diff/);
  page.send(diff("first version"));
  assert.match(page.details().textContent, /first version/);

  // The agent goes on working: the graph is drawn again.
  page.details().scrollTop = 40;
  page.send({ type: "render", model: model() });
  assert.doesNotMatch(page.details().textContent, /Loading the diff/);
  assert.match(page.details().textContent, /first version/, "shown until the new one is here");
  assert.equal(page.details().scrollTop, 40, "without jumping to the top");
  assert.equal(page.asked(), 2, "the new diff was asked for");
  page.send(diff("second version"));
  assert.match(page.details().textContent, /second version/);
  assert.doesNotMatch(page.details().textContent, /first version/);
});

test("Change Flow: the diff of a finished message is asked for once", () => {
  const page = openPage();
  const done = model({ key: "s:c1", live: false });
  page.send({ type: "render", model: done });
  page.clickFile("src/a.ts");
  page.send({ ...diff("the change"), key: "s:c1" });
  page.send({ type: "render", model: done });
  assert.match(page.details().textContent, /the change/);
  assert.equal(page.asked(), 1);
});
