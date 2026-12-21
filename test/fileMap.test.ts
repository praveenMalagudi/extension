// Pins the File map's behaviour so it can be refactored safely.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FileMaps } from "../src/fileMap";
import { makeFixture } from "./helpers";

test("file map: changed files, dependents and edge kinds", async () => {
  const fx = await makeFixture({
    "src/a.ts": 'import { b } from "./b";\nexport const a = b + 1;\n',
    "src/b.ts": "export const b = 1;\n",
    "src/c.ts": 'import { a } from "./a";\nexport const c = a;\n',
    "src/util.ts": "export const u = 1;\n",
  });
  try {
    // Turn 1: a.ts gains an import of a new file d.ts; b.ts is deleted.
    await fx.write("src/a.ts", 'import { b } from "./b";\nimport { d } from "./d";\nexport const a = b + d;\n');
    await fx.write("src/d.ts", "export const d = 2;\n");
    await fx.remove("src/b.ts");
    await fx.turn("turn 1", ["src/a.ts", "src/d.ts", "src/b.ts"]);

    const session = fx.session;
    assert.equal(session.checkpoints.length, 1);
    const maps = new FileMaps(fx.snapshots);
    const map = await maps.build(session, 0, session.checkpoints[0].files.map((f) => ({ path: f.path, status: f.status })));

    assert.equal(map.unavailable, undefined);
    const roles = Object.fromEntries(map.nodes.map((n) => [n.path, n.role + (n.status ? `:${n.status}` : "")]));
    assert.deepEqual(roles, {
      "src/a.ts": "changed:modified",
      "src/b.ts": "changed:deleted",
      "src/d.ts": "changed:created",
      "src/c.ts": "dependent",
    });
    const edges = map.edges.map((e) => `${e.from}->${e.to}:${e.kind}`).sort();
    assert.deepEqual(edges, ["src/a.ts->src/b.ts:broken", "src/a.ts->src/d.ts:added", "src/c.ts->src/a.ts:import"]);
    assert.equal(map.dependentsTotal, 1);
  } finally {
    await fx.cleanup();
  }
});
