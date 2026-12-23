/**
 * Line diff (LCS based) and hunking for edit previews, /diff and tool results.
 */

export type DiffOpType = 'eq' | 'del' | 'add';

export interface DiffOp {
  type: DiffOpType;
  text: string;
}

export interface DiffRow {
  kind: 'eq' | 'del' | 'add' | 'hunk';
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

/** Split into lines without line terminators. A trailing newline does not add an empty line. */
export function splitLines(s: string): string[] {
  if (s === '') return [];
  const lines = s.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const MAX_CELLS = 6_000_000;

function lcsDiff(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((text) => ({ type: 'add' as const, text }));
  if (m === 0) return a.map((text) => ({ type: 'del' as const, text }));
  if ((n + 1) * (m + 1) > MAX_CELLS) {
    // Too large for a full table: block replace.
    return [
      ...a.map((text) => ({ type: 'del' as const, text })),
      ...b.map((text) => ({ type: 'add' as const, text })),
    ];
  }
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * w;
    const next = (i + 1) * w;
    for (let j = m - 1; j >= 0; j--) {
      dp[row + j] = a[i] === b[j] ? dp[next + j + 1] + 1 : Math.max(dp[next + j], dp[row + j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'eq', text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      ops.push({ type: 'del', text: a[i] });
      i++;
    } else {
      ops.push({ type: 'add', text: b[j] });
      j++;
    }
  }
  while (i < n) ops.push({ type: 'del', text: a[i++] });
  while (j < m) ops.push({ type: 'add', text: b[j++] });
  return ops;
}

export function diffArrays(a: string[], b: string[]): DiffOp[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  ) {
    suf++;
  }
  const ops: DiffOp[] = [];
  for (let i = 0; i < pre; i++) ops.push({ type: 'eq', text: a[i] });
  ops.push(...lcsDiff(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf)));
  for (let i = a.length - suf; i < a.length; i++) ops.push({ type: 'eq', text: a[i] });
  return ops;
}

export function diffLines(before: string, after: string): DiffOp[] {
  return diffArrays(splitLines(before), splitLines(after));
}

export function diffStats(ops: DiffOp[]): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const op of ops) {
    if (op.type === 'add') add++;
    else if (op.type === 'del') del++;
  }
  return { add, del };
}

/**
 * Turn diff ops into display rows with line numbers and unified-style hunks.
 * Returns [] when there are no changes.
 */
export function buildRows(ops: DiffOp[], context = 3): DiffRow[] {
  // Annotate every op with its line numbers.
  const rows: DiffRow[] = [];
  let oldNo = 1;
  let newNo = 1;
  for (const op of ops) {
    if (op.type === 'eq') rows.push({ kind: 'eq', oldNo: oldNo++, newNo: newNo++, text: op.text });
    else if (op.type === 'del') rows.push({ kind: 'del', oldNo: oldNo++, newNo: null, text: op.text });
    else rows.push({ kind: 'add', oldNo: null, newNo: newNo++, text: op.text });
  }
  const changed: number[] = [];
  rows.forEach((r, i) => {
    if (r.kind !== 'eq') changed.push(i);
  });
  if (changed.length === 0) return [];

  // Group change indexes into hunks.
  const groups: Array<[number, number]> = [];
  let start = changed[0];
  let prev = changed[0];
  for (let k = 1; k < changed.length; k++) {
    const idx = changed[k];
    if (idx - prev <= context * 2 + 1) prev = idx;
    else {
      groups.push([start, prev]);
      start = idx;
      prev = idx;
    }
  }
  groups.push([start, prev]);

  const out: DiffRow[] = [];
  const multi = groups.length > 1;
  groups.forEach(([s, e], gi) => {
    const hs = Math.max(0, s - context);
    const he = Math.min(rows.length - 1, e + context);
    if (multi) {
      let o = 1;
      let n = 1;
      for (let k = 0; k < hs; k++) {
        if (rows[k].kind !== 'add') o++;
        if (rows[k].kind !== 'del') n++;
      }
      let oLen = 0;
      let nLen = 0;
      for (let k = hs; k <= he; k++) {
        if (rows[k].kind !== 'add') oLen++;
        if (rows[k].kind !== 'del') nLen++;
      }
      if (gi > 0) out.push({ kind: 'hunk', oldNo: null, newNo: null, text: '⋮' });
      out.push({ kind: 'hunk', oldNo: null, newNo: null, text: `@@ -${o},${oLen} +${n},${nLen} @@` });
    }
    for (let k = hs; k <= he; k++) out.push(rows[k]);
  });
  return out;
}

export interface DiffSummary {
  add: number;
  del: number;
  rows: DiffRow[];
}

export function summarizeDiff(before: string, after: string, context = 3): DiffSummary {
  const ops = diffLines(before, after);
  const { add, del } = diffStats(ops);
  return { add, del, rows: buildRows(ops, context) };
}
