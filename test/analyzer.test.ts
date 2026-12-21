import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze, scanImports } from "../src/analyzer";

const SRC = `import def, { a, b as bb, type T } from "./lib";
import * as ns from "./ns";
import type { Only } from "./types";
export { a as renamed } from "./re";
export * from "./all";
import "./side";
const fs = require("fs");
const { x, y: why } = require("./cjs");

export function foo(p: T) {
  const a = 1; // shadows the import
  return a + bb(p) + ns.helper() + x;
}
export class K extends def {
  m() { return why; }
  static s = () => ns.other;
  get g() { return a; }
}
export const arrow = () => a;
interface I { prop: Only }
function priv() {}
priv();
export default K;
`;

const decl = (a: ReturnType<typeof analyze>, name: string) => {
  const d = a.decls.find((x) => x.name === name);
  assert.ok(d, `declaration ${name} not found in ${a.decls.map((x) => x.name)}`);
  return d;
};
const use = (u: { spec: string; imported: string; member?: string }) =>
  `${u.spec}:${u.imported}${u.member ? "." + u.member : ""}`;

test("analyzer: imports, re-exports and specifiers", () => {
  const a = analyze(SRC, "src/m.ts");
  assert.equal(a.method, "ast");
  assert.deepEqual([...a.specs].sort(), ["./all", "./cjs", "./lib", "./ns", "./re", "./side", "./types", "fs"]);
  const b = (local: string) => a.bindings.find((x) => x.local === local)!;
  assert.deepEqual([b("def").imported, b("bb").imported, b("ns").imported, b("why").imported], ["default", "b", "*", "y"]);
  assert.equal(b("T").typeOnly, true);
  assert.equal(b("Only").typeOnly, true);
  assert.equal(b("a").typeOnly, false);
  assert.deepEqual(a.reexports, [
    { spec: "./re", names: [{ imported: "a", exported: "renamed" }] },
    { spec: "./all", names: "*" },
  ]);
});

test("analyzer: declarations, kinds and exports", () => {
  const a = analyze(SRC, "src/m.ts");
  assert.deepEqual(
    a.decls.map((d) => `${d.name}:${d.kind}:${d.exported ? "exp" : "loc"}`).sort(),
    [
      "(top level):module:loc",
      "I:interface:loc",
      "K:class:exp",
      "K.get g:method:exp",
      "K.m:method:exp",
      "K.s:method:exp",
      "arrow:function:exp",
      "foo:function:exp",
      "priv:function:loc",
    ].sort(),
  );
  assert.ok(a.exports.some((e) => e.exported === "default" && e.decl === "K"));
  assert.ok(a.exports.some((e) => e.exported === "foo" && e.decl === "foo"));
});

test("analyzer: uses are proven by the tree, and shadowed names are not guessed", () => {
  const a = analyze(SRC, "src/m.ts");
  // `a` is declared inside foo, so foo's `a` is not the import.
  assert.deepEqual(decl(a, "foo").uses.map(use).sort(), ["./cjs:x", "./lib:T", "./lib:b", "./ns:*.helper"]);
  assert.deepEqual(decl(a, "K").uses.map(use), ["./lib:default"]);
  assert.deepEqual(decl(a, "K.m").uses.map(use), ["./cjs:y"]);
  assert.deepEqual(decl(a, "K.s").uses.map(use), ["./ns:*.other"]);
  assert.deepEqual(decl(a, "K.get g").uses.map(use), ["./lib:a"]);
  assert.deepEqual(decl(a, "arrow").uses.map(use), ["./lib:a"]);
  assert.deepEqual(decl(a, "I").uses.map(use), ["./types:Only"]);
});

test("analyzer: property names are not uses", () => {
  const a = analyze(`import { a } from "./x";\nexport const o = { a: 1 };\nexport const p = o.a;\n`, "p.ts");
  assert.deepEqual(decl(a, "o").uses, []);
  assert.deepEqual(decl(a, "p").uses, []);
});

test("analyzer: hash ignores formatting and comments but not code", () => {
  const base = analyze("export function f(a) { return a + 1; }\n", "f.ts");
  const spaced = analyze("export   function f( a )\n{\n  // note\n  return a   +   1 ;\n}\n", "f.ts");
  const edited = analyze("export function f(a) { return a + 2; }\n", "f.ts");
  assert.equal(decl(base, "f").hash, decl(spaced, "f").hash);
  assert.notEqual(decl(base, "f").hash, decl(edited, "f").hash);
});

test("analyzer: line ranges", () => {
  const a = analyze("// c\n\nexport function f() {\n  return 1;\n}\n\nexport const g = 2;\n", "f.ts");
  assert.deepEqual([decl(a, "f").line, decl(a, "f").endLine], [3, 5]);
  assert.deepEqual([decl(a, "g").line, decl(a, "g").endLine], [7, 7]);
});

test("analyzer: CommonJS exports", () => {
  const a = analyze(
    `const u = require("./u");\nfunction run() { return u.go(); }\nexports.helper = function () { return u.h; };\nmodule.exports = { run };\n`,
    "c.js",
  );
  assert.ok(a.exports.some((e) => e.exported === "helper" && e.decl === "helper"));
  assert.ok(a.exports.some((e) => e.exported === "run" && e.decl === "run"));
  assert.deepEqual(decl(a, "run").uses.map(use), ["./u:*.go"]);
  assert.deepEqual(decl(a, "helper").uses.map(use), ["./u:*.h"]);
});

test("analyzer: JSX uses and a Vue script block keep their line numbers", () => {
  const tsx = analyze(`import { Button } from "./ui";\nexport const A = () => <Button />;\n`, "a.tsx");
  assert.deepEqual(decl(tsx, "A").uses.map(use), ["./ui:Button"]);

  const vue = analyze(`<template>\n  <div>hi</div>\n</template>\n<script lang="ts">\nimport { a } from "./a";\nexport const v = a;\n</script>\n`, "c.vue");
  assert.deepEqual(vue.specs, ["./a"]);
  assert.equal(decl(vue, "v").line, 6);
});

test("scanImports: finds real imports, not text that looks like one", () => {
  const text = `// import x from "nope"\nconst s = "import y from 'nope2'";\nimport a from "./a";\nconst m = await import("./dyn");\nconst r = require("./req");\n`;
  assert.deepEqual(scanImports(text, "x.ts").sort(), ["./a", "./dyn", "./req"]);
});
