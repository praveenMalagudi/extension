import assert from "node:assert/strict";
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";
import { test } from "node:test";
import { CodeAnalysis } from "../src/codeAnalysis";
import { DependencyIndex } from "../src/dependencyIndex";
import { setWorkspace, watchers } from "./vscodeStub";

const analyzer = () => new CodeAnalysis(path.join(__dirname, "analyzer.js"));

async function workspace(files: Record<string, string>) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "acg-idx-"));
  setWorkspace(root);
  const write = async (rel: string, text: string) => {
    const abs = path.join(root, ...rel.split("/"));
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, text);
  };
  for (const [rel, text] of Object.entries(files)) {
    await write(rel, text);
  }
  return { root, write, abs: (rel: string) => path.join(root, ...rel.split("/")), done: () => fsp.rm(root, { recursive: true, force: true }) };
}

test("index: builds the import graph and its reverse", async () => {
  const ws = await workspace({
    "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
    "src/b.ts": "export const b = 1;\n",
    "src/c.ts": 'import { a } from "./a";\nimport { b } from "./b";\nimport React from "react";\n',
    "py/x.py": "from .y import f\n",
    "py/y.py": "def f(): pass\n",
    "node_modules/pkg/i.js": 'require("../../src/a");\n',
  });
  try {
    const index = new DependencyIndex(undefined, analyzer(), false);
    const stats = await index.ensure();
    assert.equal(stats.sourceFiles, 6 - 1, "node_modules is ignored");
    assert.deepEqual(index.importersOf("src/b.ts"), ["src/a.ts", "src/c.ts"]);
    assert.deepEqual(index.importersOf("src/a.ts"), ["src/c.ts"]);
    assert.deepEqual(index.importersOf("py/y.py"), ["py/x.py"]);
    assert.deepEqual(index.targetsOf("src/c.ts"), ["src/a.ts", "src/b.ts"], "react is a package, not a workspace file");
  } finally {
    await ws.done();
  }
});

test("index: the saved index is reused and only changed files are read again", async () => {
  const ws = await workspace({
    "src/a.ts": 'import "./b";\n',
    "src/b.ts": "export {};\n",
  });
  const cache = path.join(ws.root, "..", `acg-cache-${Date.now()}.json`);
  try {
    const first = new DependencyIndex(cache, analyzer(), false);
    const s1 = await first.ensure();
    assert.deepEqual([s1.parsed, s1.reused], [2, 0]);
    first.dispose(); // flushes the pending save
    await new Promise((r) => setTimeout(r, 100));

    await ws.write("src/b.ts", "export const changed = true;\n");
    const second = new DependencyIndex(cache, analyzer(), false);
    const s2 = await second.ensure();
    assert.deepEqual([s2.parsed, s2.reused], [1, 1], "b.ts changed; a.ts came from the saved index");
    assert.deepEqual(second.importersOf("src/b.ts"), ["src/a.ts"]);
  } finally {
    await ws.done();
    await fsp.rm(cache, { force: true });
  }
});

test("index: file events update only what changed", async () => {
  const ws = await workspace({
    "src/a.ts": 'import "./b";\nimport "./later";\n',
    "src/b.ts": "export {};\n",
    "src/c.ts": "export {};\n",
  });
  try {
    const index = new DependencyIndex(undefined, analyzer(), true);
    await index.ensure();
    const watcher = watchers[watchers.length - 1];
    assert.deepEqual(index.importersOf("src/b.ts"), ["src/a.ts"]);
    assert.deepEqual(index.importersOf("src/later.ts"), [], "not created yet");

    // c.ts starts importing b.ts: one file is read again.
    await ws.write("src/c.ts", 'import "./b";\n');
    watcher.fire("change", ws.abs("src/c.ts"));
    const s = await index.ensure();
    assert.equal(s.parsed, 1);
    assert.deepEqual(index.importersOf("src/b.ts"), ["src/a.ts", "src/c.ts"]);

    // Creating the missing file satisfies a.ts's import.
    await ws.write("src/later.ts", "export {};\n");
    watcher.fire("create", ws.abs("src/later.ts"));
    await index.ensure();
    assert.deepEqual(index.importersOf("src/later.ts"), ["src/a.ts"]);

    // Deleting b.ts removes it from the graph; its importers are still findable.
    await fsp.rm(ws.abs("src/b.ts"));
    watcher.fire("delete", ws.abs("src/b.ts"));
    await index.ensure();
    assert.deepEqual(index.importersOf("src/b.ts"), []);
    assert.equal(index.has("src/b.ts"), false);
    assert.deepEqual(index.importersOfMissing("src/b.ts"), ["src/a.ts", "src/c.ts"]);
    index.dispose();
  } finally {
    await ws.done();
  }
});

test("index: tsconfig path aliases resolve", async () => {
  const ws = await workspace({
    "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["src/lib/*"] } } }),
    "src/lib/util.ts": "export {};\n",
    "src/app.ts": 'import "@lib/util";\n',
  });
  try {
    const index = new DependencyIndex(undefined, analyzer(), false);
    await index.ensure();
    assert.deepEqual(index.importersOf("src/lib/util.ts"), ["src/app.ts"]);
  } finally {
    await ws.done();
  }
});

test("index: falls back to import-statement reading when the analyzer is missing, and says so", async () => {
  const ws = await workspace({ "a.ts": 'import "./b";\n', "b.ts": "export {};\n" });
  try {
    const missing = new CodeAnalysis(path.join(os.tmpdir(), "no-such-analyzer.js"));
    const index = new DependencyIndex(undefined, missing, false);
    await index.ensure();
    assert.deepEqual(index.importersOf("b.ts"), ["a.ts"]);
    assert.equal(missing.astAvailable, false);
    assert.match(missing.error ?? "", /could not be loaded/);
  } finally {
    await ws.done();
  }
});
