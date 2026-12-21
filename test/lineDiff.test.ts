import assert from "node:assert/strict";
import { test } from "node:test";
import { diffLines } from "../src/lineDiff";

const lines = (...l: string[]) => l.join("\n") + "\n";

test("lineDiff: identical text has no hunks", () => {
  const d = diffLines(lines("a", "b"), lines("a", "b"));
  assert.deepEqual([d.added, d.removed, d.hunks.length], [0, 0, 0]);
});

test("lineDiff: counts additions, removals and a modification", () => {
  const d = diffLines(lines("a", "b", "c", "d"), lines("a", "B", "c", "d", "e"));
  assert.equal(d.added, 2); // B and e
  assert.equal(d.removed, 1); // b
  assert.equal(d.approximate, false);
});

test("lineDiff: hunk line numbers and context", () => {
  const old = lines(...Array.from({ length: 20 }, (_, i) => `l${i + 1}`));
  const next = old.replace("l10\n", "L10\n");
  const d = diffLines(old, next);
  assert.equal(d.hunks.length, 1);
  const h = d.hunks[0];
  assert.deepEqual([h.oldStart, h.oldLines, h.newStart, h.newLines], [7, 7, 7, 7]);
  assert.deepEqual(
    h.lines.filter((l) => l.t !== " ").map((l) => `${l.t}${l.s}`),
    ["-l10", "+L10"],
  );
});

test("lineDiff: far-apart changes make separate hunks", () => {
  const old = lines(...Array.from({ length: 40 }, (_, i) => `l${i + 1}`));
  const next = old.replace("l2\n", "X\n").replace("l38\n", "Y\n");
  assert.equal(diffLines(old, next).hunks.length, 2);
});

test("lineDiff: created and deleted files", () => {
  const created = diffLines("", lines("a", "b"));
  assert.deepEqual([created.added, created.removed, created.hunks[0].oldStart, created.hunks[0].newStart], [2, 0, 0, 1]);
  const deleted = diffLines(lines("a", "b", "c"), "");
  assert.deepEqual([deleted.added, deleted.removed], [0, 3]);
});

test("lineDiff: CRLF and LF compare equal line by line", () => {
  const d = diffLines("a\r\nb\r\n", "a\nb\n");
  assert.deepEqual([d.added, d.removed], [0, 0]);
});

test("lineDiff: a huge rewrite stays fast and is flagged approximate", () => {
  const a = Array.from({ length: 6000 }, (_, i) => `old ${i}`).join("\n");
  const b = Array.from({ length: 6000 }, (_, i) => `new ${i}`).join("\n");
  const t = Date.now();
  const d = diffLines(a, b);
  assert.ok(Date.now() - t < 5000, "diff took too long");
  assert.equal(d.approximate, true);
  assert.equal(d.added, 6000);
  assert.equal(d.removed, 6000);
});

test("lineDiff: fuzz — hunks rebuild the new text and counts match the LCS", () => {
  let seed = 12345;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (let round = 0; round < 300; round++) {
    const a = Array.from({ length: rnd(25) }, () => String.fromCharCode(97 + rnd(4)));
    const b = Array.from({ length: rnd(25) }, () => String.fromCharCode(97 + rnd(4)));
    const d = diffLines(a.join("\n"), b.join("\n"));
    // Reference: LCS length by dynamic programming.
    const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const lcs = dp[0][0];
    assert.equal(d.removed, a.length - lcs, `removed for ${a} -> ${b}`);
    assert.equal(d.added, b.length - lcs, `added for ${a} -> ${b}`);
    // Rebuild b: old lines outside hunks are unchanged.
    const out: string[] = [];
    let oldPos = 1;
    for (const h of d.hunks) {
      const firstOld = h.oldLines ? h.oldStart : oldPos;
      while (oldPos < firstOld) {
        out.push(a[oldPos - 1]);
        oldPos++;
      }
      for (const l of h.lines) {
        if (l.t !== "-") {
          out.push(l.s);
        }
        if (l.t !== "+") {
          oldPos++;
        }
      }
    }
    while (oldPos <= a.length) {
      out.push(a[oldPos - 1]);
      oldPos++;
    }
    assert.deepEqual(out, b, `rebuild ${a} -> ${b}`);
  }
});
