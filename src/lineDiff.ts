// A line diff with unified-style hunks, for the Change Flow details panel and
// for counting the lines a message added and removed. Pure: no vscode, no
// file system. Myers' O(ND) algorithm, after trimming the common head and
// tail; a diff too large to finish within MAX_EDITS reports its counts as
// approximate instead of running for long.

export interface DiffLine {
  /** " " = unchanged context, "+" = added, "-" = removed. */
  t: " " | "+" | "-";
  s: string;
}

export interface Hunk {
  /** 1-based first line in the old text (0 when the hunk has no old lines). */
  oldStart: number;
  oldLines: number;
  /** 1-based first line in the new text (0 when the hunk has no new lines). */
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface LineDiff {
  added: number;
  removed: number;
  hunks: Hunk[];
  /** True when the diff was too large to compute exactly: counts are upper bounds. */
  approximate: boolean;
}

/** Edit distance beyond which the diff is not computed exactly. */
const MAX_EDITS = 3000;
const CONTEXT = 3;

/** Split text into lines; a trailing newline does not make an extra empty line. */
export function splitLines(text: string): string[] {
  if (text === "") {
    return [];
  }
  const lines = text.split(/\r\n|\n|\r/);
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

type Op = { t: " " | "+" | "-"; s: string; a: number; b: number };

export function diffLines(oldText: string, newText: string): LineDiff {
  return diffLineArrays(splitLines(oldText), splitLines(newText));
}

export function diffLineArrays(a: string[], b: string[]): LineDiff {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) {
    head++;
  }
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);

  const ops: Op[] = [];
  for (let i = 0; i < head; i++) {
    ops.push({ t: " ", s: a[i], a: i + 1, b: i + 1 });
  }
  const mid = myers(midA, midB);
  let approximate = false;
  if (mid === undefined) {
    approximate = true;
    midA.forEach((s, i) => ops.push({ t: "-", s, a: head + i + 1, b: 0 }));
    midB.forEach((s, i) => ops.push({ t: "+", s, a: 0, b: head + i + 1 }));
  } else {
    let ai = head;
    let bi = head;
    for (const m of mid) {
      if (m === " ") {
        ops.push({ t: " ", s: a[ai], a: ai + 1, b: bi + 1 });
        ai++;
        bi++;
      } else if (m === "-") {
        ops.push({ t: "-", s: a[ai], a: ai + 1, b: 0 });
        ai++;
      } else {
        ops.push({ t: "+", s: b[bi], a: 0, b: bi + 1 });
        bi++;
      }
    }
  }
  for (let i = 0; i < tail; i++) {
    const ao = a.length - tail + i;
    const bo = b.length - tail + i;
    ops.push({ t: " ", s: a[ao], a: ao + 1, b: bo + 1 });
  }

  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.t === "+") {
      added++;
    } else if (op.t === "-") {
      removed++;
    }
  }
  return { added, removed, hunks: toHunks(ops), approximate };
}

/** Edit script turning a into b, or undefined if it needs more than MAX_EDITS edits. */
function myers(a: string[], b: string[]): (" " | "+" | "-")[] | undefined {
  const n = a.length;
  const m = b.length;
  if (n === 0) {
    return b.map(() => "+");
  }
  if (m === 0) {
    return a.map(() => "-");
  }
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) {
    return undefined;
  }
  // Walk the trace backwards to recover the edits.
  const script: (" " | "+" | "-")[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prev[offset + k - 1] < prev[offset + k + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      script.push(" ");
      x--;
      y--;
    }
    script.push(x === prevX ? "+" : "-");
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    script.push(" ");
    x--;
    y--;
  }
  return script.reverse();
}

function toHunks(ops: Op[]): Hunk[] {
  const hunks: Hunk[] = [];
  let i = 0;
  while (i < ops.length) {
    while (i < ops.length && ops[i].t === " ") {
      i++;
    }
    if (i >= ops.length) {
      break;
    }
    const start = Math.max(0, i - CONTEXT);
    let end = i;
    let lastChange = i;
    for (let j = i; j < ops.length; j++) {
      if (ops[j].t !== " ") {
        lastChange = j;
        end = j;
      } else if (j - lastChange > CONTEXT * 2) {
        break;
      }
    }
    end = Math.min(ops.length, lastChange + CONTEXT + 1);
    const slice = ops.slice(start, end);
    const olds = slice.filter((o) => o.t !== "+");
    const news = slice.filter((o) => o.t !== "-");
    hunks.push({
      oldStart: olds.length ? olds[0].a : 0,
      oldLines: olds.length,
      newStart: news.length ? news[0].b : 0,
      newLines: news.length,
      lines: slice.map((o) => ({ t: o.t, s: o.s })),
    });
    i = end;
  }
  return hunks;
}
