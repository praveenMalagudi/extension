import assert from "node:assert/strict";
import * as path from "path";
import { test } from "node:test";
import { ChangeFlows, ChangedFile, TurnMeta, compareDecls } from "../src/changeFlow";
import { analyze } from "../src/analyzer";
import { CodeAnalysis } from "../src/codeAnalysis";
import { DependencyIndex } from "../src/dependencyIndex";
import { Fixture, makeFixture } from "./helpers";

const meta: TurnMeta = {
  key: "k", sessionTitle: "t", agent: "claude", position: "Turn 1", label: "l", prompt: "p",
  time: 0, live: false, hasPrev: false, hasNext: false, turns: [],
};

const LIB = `export function compute(x) { return x + 1; }
export function stable() { return 1; }
export class Box { size() { return 1; } }
`;

async function project() {
  return makeFixture({
    "src/lib.ts": LIB,
    "src/a.ts": 'import { compute, stable } from "./lib";\nexport function useA() { return compute(1) + stable(); }\nexport function other() { return stable(); }\n',
    "src/b.ts": 'import { useA } from "./a";\nexport const run = () => useA();\n',
    "src/c.ts": 'import * as lib from "./lib";\nexport const c = () => lib.compute(2);\n',
    "src/d.ts": 'import { stable } from "./lib";\nexport const d = stable();\n',
    "src/e.ts": 'import { d } from "./d";\nexport const e = d;\n',
    "src/util.ts": "export const u = 1;\n",
    "src/gone.ts": "export const g = 1;\n",
    "src/h.ts": 'import { g } from "./gone";\nexport const h = g;\n',
    "src/unrelated.ts": "export const z = 1;\n",
  });
}

function flows(fx: Fixture) {
  const code = new CodeAnalysis(path.join(__dirname, "analyzer.js"));
  const index = new DependencyIndex(undefined, code, false);
  const f = new ChangeFlows(fx.snapshots, index, code);
  const changedOf = (i: number): ChangedFile[] =>
    fx.session.checkpoints[i].files.map((x) => ({ path: x.path, status: x.status, canDiff: x.blobHash !== undefined || x.status === "deleted" }));
  return { f, changedOf };
}

test("change flow: one message's files, symbols, lines and verified relationships", async () => {
  const fx = await project();
  try {
    await fx.write("src/lib.ts", LIB.replace("x + 1", "x + 2") + "export function extra() { return 3; }\n");
    await fx.write("src/a.ts", 'import { compute, stable } from "./lib";\nimport { u } from "./util";\nexport function useA() { return compute(1) + stable() + u; }\nexport function other() { return stable(); }\n');
    await fx.remove("src/gone.ts");
    await fx.write("src/new.ts", 'import { stable } from "./lib";\nexport const n = stable();\n');
    await fx.turn("message 1", ["src/lib.ts", "src/a.ts", "src/gone.ts", "src/new.ts"]);

    const { f, changedOf } = flows(fx);
    const m = await f.build(fx.session, 0, changedOf(0), meta);
    assert.equal(m.unavailable, undefined);
    const node = (p: string) => m.nodes.find((n) => n.id === p)!;
    const edge = (a: string, b: string) => m.edges.find((e) => e.from === a && e.to === b);

    // Changed files, with status and lines.
    assert.deepEqual(
      m.nodes.filter((n) => n.role === "changed").map((n) => `${n.id}:${n.status}`).sort(),
      ["src/a.ts:modified", "src/gone.ts:deleted", "src/lib.ts:modified", "src/new.ts:created"],
    );
    assert.deepEqual([node("src/lib.ts").added, node("src/lib.ts").removed], [2, 1]);
    assert.deepEqual([node("src/gone.ts").added, node("src/gone.ts").removed], [0, 1]);
    assert.deepEqual([node("src/new.ts").added, node("src/new.ts").removed], [2, 0]);

    // Functions and classes, by token hash: compute changed, extra added, the rest untouched.
    assert.deepEqual(
      node("src/lib.ts").symbols.map((s) => `${s.name}:${s.change}`).sort(),
      ["compute:modified", "extra:added"],
    );
    assert.deepEqual(node("src/a.ts").symbols.map((s) => `${s.name}:${s.change}`), ["useA:modified"]);

    // Imports of changed files: the new import is marked, the old ones are not.
    assert.equal(edge("src/a.ts", "src/lib.ts")!.kind, "import");
    assert.equal(edge("src/a.ts", "src/util.ts")!.kind, "added");
    assert.equal(node("src/util.ts").role, "dependency");

    // Dependents, proven by their own imports.
    assert.equal(node("src/c.ts").role, "dependent");
    assert.equal(node("src/d.ts").role, "dependent");
    assert.equal(node("src/h.ts").role, "dependent");
    assert.equal(node("src/b.ts").role, "dependent");
    assert.equal(node("src/b.ts").depth, 1, "a is itself a changed file, so b is a direct dependent");
    assert.equal(node("src/e.ts").role, "dependent");
    assert.equal(node("src/e.ts").depth, 2, "e imports d, which imports lib: an indirect dependent");
    assert.equal(m.stats.indirectDependents, 1);
    assert.equal(m.nodes.some((n) => n.id === "src/unrelated.ts"), false, "unrelated files are not drawn");

    // Symbol-level impact: c uses lib.compute through a namespace; d uses only an unchanged symbol.
    assert.deepEqual(edge("src/c.ts", "src/lib.ts")!.impact, ["compute"]);
    assert.deepEqual(edge("src/a.ts", "src/lib.ts")!.impact, ["compute"]);
    assert.deepEqual(edge("src/d.ts", "src/lib.ts")!.impact, [], "d imports lib but not anything that changed");
    assert.deepEqual(edge("src/new.ts", "src/lib.ts")!.impact, []);
    assert.deepEqual(node("src/c.ts").affected.map((x) => `${x.name}: ${x.uses}`), ["c: lib.ts: compute"]);
    assert.equal(node("src/d.ts").affected.length, 0);
    // ...and it travels: a's useA changed, b uses it.
    assert.deepEqual(edge("src/b.ts", "src/a.ts")!.impact, ["useA"]);

    // A file that still imports a file the message deleted.
    assert.equal(edge("src/h.ts", "src/gone.ts")!.kind, "broken");

    // How many files use each changed symbol.
    assert.equal(node("src/lib.ts").symbols.find((s) => s.name === "compute")!.usedBy, 2, "a and c");

    assert.deepEqual(
      [m.stats.created, m.stats.modified, m.stats.deleted, m.stats.symbolsAdded, m.stats.symbolsModified],
      [1, 2, 1, 2, 2], // symbols added: lib's extra and the new file's n; modified: compute and useA
    );
    assert.equal(m.analysis.method, "ast");
  } finally {
    await fx.cleanup();
  }
});

test("change flow: each message has its own graph", async () => {
  const fx = await project();
  try {
    await fx.write("src/lib.ts", LIB.replace("x + 1", "x + 2"));
    await fx.turn("message 1", ["src/lib.ts"]);
    await fx.write("src/lib.ts", LIB.replace("x + 1", "x + 2").replace("return 1; }\nexport class", "return 9; }\nexport class"));
    await fx.write("src/util.ts", "export const u = 2;\n");
    await fx.turn("message 2", ["src/lib.ts", "src/util.ts"]);

    const { f, changedOf } = flows(fx);
    const m1 = await f.build(fx.session, 0, changedOf(0), meta);
    const m2 = await f.build(fx.session, 1, changedOf(1), meta);

    const syms = (m: typeof m1, p: string) => m.nodes.find((n) => n.id === p)?.symbols.map((s) => `${s.name}:${s.change}`);
    assert.deepEqual(syms(m1, "src/lib.ts"), ["compute:modified"]);
    // Message 2 is compared with the file as message 1 left it, so compute is not repeated.
    assert.deepEqual(syms(m2, "src/lib.ts"), ["stable:modified"]);
    assert.equal(m1.nodes.some((n) => n.id === "src/util.ts" && n.role === "changed"), false);
    assert.deepEqual(m2.nodes.filter((n) => n.role === "changed").map((n) => n.id).sort(), ["src/lib.ts", "src/util.ts"]);
    // Message 1 can be rebuilt later and is unchanged by message 2.
    const again = await f.build(fx.session, 0, changedOf(0), meta);
    assert.deepEqual(again.nodes.map((n) => n.id).sort(), m1.nodes.map((n) => n.id).sort());
    assert.deepEqual(syms(again, "src/lib.ts"), ["compute:modified"]);
  } finally {
    await fx.cleanup();
  }
});

test("change flow: details give the message's diff of one file", async () => {
  const fx = await project();
  try {
    await fx.write("src/lib.ts", LIB.replace("x + 1", "x + 2"));
    await fx.turn("message 1", ["src/lib.ts"]);
    const { f, changedOf } = flows(fx);
    const d = await f.details(fx.session, 0, changedOf(0), "src/lib.ts");
    assert.equal(d.hunks.length, 1);
    assert.deepEqual(
      d.hunks[0].lines.filter((l) => l.t !== " ").map((l) => `${l.t}${l.s}`),
      ["-export function compute(x) { return x + 1; }", "+export function compute(x) { return x + 2; }"],
    );
  } finally {
    await fx.cleanup();
  }
});

test("change flow: the in-progress message reads its files from disk", async () => {
  const fx = await project();
  try {
    await fx.write("src/lib.ts", LIB.replace("x + 1", "x + 5"));
    fx.session.pendingFiles = [{ path: "src/lib.ts", status: "modified" }];
    const { f } = flows(fx);
    const m = await f.build(fx.session, undefined, [{ path: "src/lib.ts", status: "modified", canDiff: true }], { ...meta, live: true });
    assert.deepEqual(m.nodes.find((n) => n.id === "src/lib.ts")!.symbols.map((s) => s.name), ["compute"]);
    assert.equal(m.nodes.find((n) => n.id === "src/c.ts")!.role, "dependent");
  } finally {
    await fx.cleanup();
  }
});

test("change flow: Python is read as text and says so", async () => {
  const fx = await makeFixture({
    "pkg/core.py": "def compute(x):\n    return x + 1\n\n\ndef stable():\n    return 1\n",
    "pkg/use.py": "from .core import compute\n\n\ndef go():\n    return compute(2)\n",
  });
  try {
    await fx.write("pkg/core.py", "def compute(x):\n    return x + 2\n\n\ndef stable():\n    return 1\n");
    await fx.turn("message 1", ["pkg/core.py"]);
    const { f, changedOf } = flows(fx);
    const m = await f.build(fx.session, 0, changedOf(0), meta);
    assert.deepEqual(m.nodes.find((n) => n.id === "pkg/core.py")!.symbols.map((s) => `${s.name}:${s.change}`), ["compute:modified"]);
    const e = m.edges.find((x) => x.from === "pkg/use.py" && x.to === "pkg/core.py")!;
    assert.ok(e, "use.py imports core.py");
    assert.deepEqual(e.impact, ["compute"]);
    assert.equal(m.analysis.method, "partial");
    assert.ok(m.notes.some((n) => /Python/.test(n)));
  } finally {
    await fx.cleanup();
  }
});

test("change flow: without the TypeScript analyzer it says so and shows imports only", async () => {
  const fx = await project();
  try {
    await fx.write("src/lib.ts", LIB.replace("x + 1", "x + 2"));
    await fx.turn("message 1", ["src/lib.ts"]);
    const code = new CodeAnalysis(path.join(__dirname, "missing-analyzer.js"));
    const index = new DependencyIndex(undefined, code, false);
    const f = new ChangeFlows(fx.snapshots, index, code);
    const m = await f.build(fx.session, 0, fx.session.checkpoints[0].files.map((x) => ({ path: x.path, status: x.status, canDiff: true })), meta);
    assert.equal(m.analysis.method, "text");
    assert.ok(m.analysis.error);
    assert.ok(m.notes.some((n) => /could not be loaded/.test(n)));
    assert.deepEqual(m.nodes.find((n) => n.id === "src/lib.ts")!.symbols, [], "no symbols are invented");
    assert.equal(m.nodes.find((n) => n.id === "src/c.ts")!.role, "dependent", "import-level dependents still work");
  } finally {
    await fx.cleanup();
  }
});

test("compareDecls: formatting-only edits are not changes", () => {
  const a = analyze("export function f(a) { return a + 1; }\n", "f.ts");
  const b = analyze("export   function f( a ) {\n  // comment\n  return a + 1;\n}\n", "f.ts");
  assert.deepEqual(compareDecls(a, b), []);
});
