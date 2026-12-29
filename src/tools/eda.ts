/** data_explore: exploratory data analysis of a table, computed by code so the model never estimates a number. */
import path from 'node:path';
import { pipeTable } from '../office/blocks.ts';
import { loadXls } from '../office/legacy.ts';
import { loadXlsx, type SheetData } from '../office/xlsx.ts';
import { loadFile, unlocked } from './documents.ts';
import { ToolError, type ToolDef } from './types.ts';
import { decode1252 } from '../cp1252.ts';

export interface Table {
  header: string[];
  rows: string[][];
  notes: string[];
}

export function parseCsv(text: string, delimiter?: string, notes?: string[]): string[][] {
  let d = delimiter;
  if (!d) {
    // The delimiter is the candidate that splits the first lines into the same number of fields.
    const head = text.slice(0, 20_000);
    let best = 0;
    d = ',';
    for (const c of [',', ';', '\t', '|']) {
      const widths = parseCsv(head, c).slice(0, 20).map((r) => r.length);
      if (widths.length > 2) widths.pop(); // may be cut off
      const score = widths[0] > 1 ? (widths.filter((w) => w === widths[0]).length / widths.length) * Math.log2(widths[0] + 1) : 0;
      if (score > best) {
        best = score;
        d = c;
      }
    }
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;
  while (i <= text.length) {
    let cell = '';
    if (text[i] === '"') {
      let closed = false;
      const from = i;
      for (i++; i < text.length; i++) {
        if (text[i] !== '"') cell += text[i];
        else if (text[i + 1] === '"') cell += text[i++];
        else {
          i++;
          closed = true;
          break;
        }
      }
      if (!closed) notes?.push(`the quote that opens on line ${text.slice(0, from).split('\n').length} is never closed, so everything after it was read as one value; the rows after it are missing here`);
    }
    let e = i;
    while (e < text.length && text[e] !== d && text[e] !== '\n' && text[e] !== '\r') e++;
    row.push(cell + text.slice(i, e));
    if (e >= text.length || text[e] !== d) {
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      if (e >= text.length) break;
      if (text[e] === '\r' && text[e + 1] === '\n') e++;
    }
    i = e + 1;
  }
  return rows;
}

function decodeText(buf: Buffer, notes: string[]): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    notes.push('the file is not UTF-8; it was read as Windows-1252');
    return decode1252(buf);
  }
}

const MISSING = new Set(['', 'na', 'n/a', '#n/a', 'nan', 'null', '-']);
const isMissing = (s: string | undefined): boolean => s === undefined || MISSING.has(s.trim().toLowerCase());

/** Plain, grouped (1,234.5), currency, percent and (negative) numbers. Codes such as 00123 are text. */
export function toNumber(raw: string): number | null {
  let s = raw.trim();
  let sign = 1;
  if (/^\(.+\)$/.test(s)) {
    s = s.slice(1, -1);
    sign = -1;
  }
  s = s.replace(/^([+-]?)\s*[$€£₹¥]\s*/, '$1').replace(/\s*%$/, '');
  if (/^[+-]?0\d/.test(s)) return null;
  if (/^[+-]?\d{1,3}(,\d{2,3})*,\d{3}(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? sign * n : null;
}

function toDate(s: string): number | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?\s*(?:Z|[+-]\d\d:?\d\d)?)?$/.exec(s.trim());
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  return new Date(t).toISOString().slice(0, 10) === `${m[1]}-${m[2]}-${m[3]}` ? t : null;
}

/** 1.234,56 as many countries write it: read such columns as numbers when nothing else fits. */
function decimalCommas(grid: string[][], notes: string[]): void {
  const width = grid.reduce((w, r) => Math.max(w, r.length), 0);
  const names: string[] = [];
  for (let c = 0; c < width; c++) {
    const cells = grid.slice(1).map((r) => r[c]).filter((v) => !isMissing(v));
    const comma = cells.filter((v) => /^\s*[+-]?(\d+|\d{1,3}(\.\d{3})+),\d+\s*%?\s*$/.test(v));
    // "1,234" alone could be a thousand: only a value that cannot be one settles it.
    if (!comma.some((v) => !/^\s*[+-]?\d{1,3}(,\d{3})+\s*%?\s*$/.test(v))) continue;
    if (!cells.every((v) => comma.includes(v) || /^\s*[+-]?(\d+|\d{1,3}(\.\d{3})+)\s*%?\s*$/.test(v))) continue;
    for (const r of grid.slice(1)) if (!isMissing(r[c])) r[c] = r[c].replace(/\./g, '').replace(',', '.');
    names.push(grid[0][c] || `col${c + 1}`);
  }
  if (names.length) notes.push(`${names.map((n) => `"${n}"`).join(', ')}: read as numbers with a decimal comma (1.234,56)`);
}

export function loadTable(cwd: string, file: string, sheet?: string, password?: string): Table {
  const buf = loadFile(cwd, file);
  const ext = path.extname(file).toLowerCase();
  const notes: string[] = [];
  let grid: string[][] = [];
  if (ext === '.xlsx' || ext === '.xlsm' || ext === '.xls') {
    let book: SheetData[];
    try {
      if (ext === '.xls') book = loadXls(buf);
      else {
        const read = loadXlsx(unlocked(buf, password));
        book = read.sheets;
        // A formula without a saved result has no value yet; its text must not count as data.
        let waiting = 0;
        for (const s of book) for (const r of s.rows) r.cells.forEach((c, i) => {
          if (r.open?.includes(i)) {
            r.cells[i] = '';
            waiting++;
          }
        });
        if (waiting) notes.push(`${waiting} cell(s) hold formulas with no saved result and were counted as missing; open and save the file in Excel, then run this again`);
      }
    } catch (e) {
      throw new ToolError(`Could not read "${file}": ${(e as Error).message}`);
    }
    if (sheet !== undefined && !book.some((g) => g.name.toLowerCase() === sheet.toLowerCase())) throw new ToolError(`No sheet named "${sheet}". Sheets: ${book.map((g) => g.name).join(', ')}`);
    const filled = book.filter((g) => g.rows.length && (sheet === undefined || g.name.toLowerCase() === sheet.toLowerCase()));
    if (!filled.length) throw new ToolError(`"${file}" has no cells.`);
    if (filled.length > 1) notes.push(`only sheet "${filled[0].name}" was analysed; others: ${filled.slice(1).map((g) => g.name).join(', ')}`);
    grid = filled[0].rows.map((r) => Array.from(r.cells, (c) => c ?? ''));
    if (grid.length > 1 && grid[0].filter(Boolean).length === 1 && grid[1].filter(Boolean).length > 1) notes.push('the first row looks like a title, not column names; the table may start lower');
  } else if (['.json', '.jsonl', '.ndjson'].includes(ext)) {
    const text = decodeText(buf, notes);
    let data: unknown;
    try {
      data = ext === '.json' ? JSON.parse(text) : text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as unknown);
    } catch (e) {
      throw new ToolError(`Invalid JSON in "${file}": ${(e as Error).message}`);
    }
    if (data && !Array.isArray(data) && typeof data === 'object') {
      const lists = Object.entries(data).filter(([, v]) => Array.isArray(v) && v.length && typeof v[0] === 'object');
      if (lists.length === 1) {
        notes.push(`the records are in "${lists[0][0]}"`);
        data = lists[0][1];
      }
    }
    if (!Array.isArray(data) || !data.length || !data.every((r) => r && typeof r === 'object' && !Array.isArray(r))) throw new ToolError(`"${file}" is not a list of records.`);
    const records = data as Array<Record<string, unknown>>;
    const header = [...new Set(records.flatMap((r) => Object.keys(r)))];
    const cell = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
    grid = [header, ...records.map((r) => header.map((h) => cell(r[h])))];
  } else if (['.csv', '.tsv', '.txt'].includes(ext)) grid = parseCsv(decodeText(buf, notes), ext === '.tsv' ? '\t' : undefined, notes);
  else throw new ToolError(`data_explore reads .csv, .tsv, .xlsx, .xls, .json and .jsonl, not "${ext || file}".`);
  decimalCommas(grid, notes);
  if (grid.length < 2) throw new ToolError(`"${file}" has no data rows.`);
  let [first, ...rows] = grid;
  if (first.length > 0 && first.every((c) => toNumber(c) !== null || toDate(c) !== null)) {
    notes.push('the first row holds only numbers or dates, so it was treated as data; columns are named col1, col2, …');
    rows = grid;
    first = first.map(() => '');
  }
  const width = rows.reduce((w, r) => Math.max(w, r.length), first.length);
  const uneven = rows.filter((r) => r.length !== first.length).length;
  if (uneven && !ext.startsWith('.xls')) notes.push(`${uneven} row(s) have a different number of fields than the header`);
  const seen = new Map<string, number>();
  const header = Array.from({ length: width }, (_, i) => {
    const h = (first[i] ?? '').trim() || `col${i + 1}`;
    const k = (seen.get(h) ?? 0) + 1;
    seen.set(h, k);
    return k > 1 ? `${h} (${k})` : h;
  });
  return { header, rows, notes };
}

export function quantile(sorted: ArrayLike<number>, q: number): number {
  const p = (sorted.length - 1) * q;
  const lo = Math.floor(p);
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (p - lo);
}

function moments(x: ArrayLike<number>): { mean: number; sd: number; skew: number } {
  const n = x.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += (x[i] - mean) / (i + 1);
  let m2 = 0;
  let m3 = 0;
  for (let i = 0; i < n; i++) {
    m2 += (x[i] - mean) ** 2;
    m3 += (x[i] - mean) ** 3;
  }
  const g1 = m2 > 0 ? m3 / n / (m2 / n) ** 1.5 : NaN;
  return { mean, sd: n > 1 ? Math.sqrt(m2 / (n - 1)) : NaN, skew: n > 2 ? (g1 * Math.sqrt(n * (n - 1))) / (n - 2) : NaN };
}

export function pearson(x: number[], y: number[]): number {
  const mx = moments(x).mean;
  const my = moments(y).mean;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < x.length; i++) {
    sxy += (x[i] - mx) * (y[i] - my);
    sxx += (x[i] - mx) ** 2;
    syy += (y[i] - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? Math.max(-1, Math.min(1, sxy / Math.sqrt(sxx * syy))) : NaN;
}

/** Ranks from 1, ties share their average rank. */
export function ranks(x: number[]): number[] {
  const idx = x.map((_, i) => i).sort((a, b) => x[a] - x[b]);
  const out = Array<number>(x.length);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j < idx.length && x[idx[j]] === x[idx[i]]) j++;
    for (let k = i; k < j; k++) out[idx[k]] = (i + j + 1) / 2;
    i = j;
  }
  return out;
}

interface Column {
  name: string;
  type: 'number' | 'date' | 'category' | 'text' | 'empty';
  values: Array<string | null>;
  nums: Array<number | null>; // numbers, or milliseconds for dates
  missing: number;
  unique: number;
  id: boolean;
}

const fmt = (n: number): string => {
  if (!Number.isFinite(n)) return '–';
  const a = Math.abs(n);
  if (Number.isInteger(n) && a < 1e15) return n.toLocaleString('en-US');
  return a >= 1e9 || a < 1e-4 ? n.toExponential(3) : a >= 1000 ? n.toLocaleString('en-US', { maximumFractionDigits: 1 }) : String(Number(n.toPrecision(4)));
};
const pct = (a: number, b: number): string => {
  const p = (100 * a) / b;
  return `${p > 0 && p < 0.1 ? '<0.1' : p < 100 && p > 99.9 ? '>99.9' : Number(p.toFixed(1))}%`;
};
const short = (s: string): string => (s.length > 40 ? `${s.slice(0, 39)}…` : s).replace(/\s+/g, ' ');

function column(name: string, raw: Array<string | undefined>, warn: string[]): Column {
  const values = raw.map((v) => (isMissing(v) ? null : v!));
  const present = values.filter((v) => v !== null);
  const unique = new Set(present).size;
  const base = { name, values, missing: values.length - present.length, unique, id: false };
  if (!present.length) {
    warn.push(`"${name}" is empty`);
    return { ...base, type: 'empty', nums: [] };
  }
  const nums = values.map((v) => (v === null ? null : toNumber(v)));
  const numeric = nums.filter((v) => v !== null).length;
  const dates = values.map((v) => (v === null ? null : toDate(v)));
  const dated = dates.filter((v) => v !== null).length;
  const odd = (parsed: Array<number | null>): string => [...new Set(values.filter((v, i) => v !== null && parsed[i] === null))].slice(0, 4).map((v) => `"${short(v!)}"`).join(', ');
  if (unique === 1) warn.push(`"${name}" has one value everywhere (${short(present[0])})`);
  if (numeric >= 0.95 * present.length || dated >= 0.95 * present.length) {
    const isNum = numeric >= dated;
    const parsed = isNum ? nums : dates;
    const bad = present.length - Math.max(numeric, dated);
    if (bad) warn.push(`"${name}": ${bad} value(s) are not ${isNum ? 'numbers' : 'dates'} and were left out: ${odd(parsed)}`);
    const ok = parsed.filter((v) => v !== null);
    // Whole numbers that never repeat and run without gaps are row ids.
    const id = isNum && ok.length > 10 && unique === ok.length && ok.every(Number.isInteger) && ok.reduce((a, b) => Math.max(a, b), -Infinity) - ok.reduce((a, b) => Math.min(a, b), Infinity) === ok.length - 1;
    if (isNum) {
      for (const s of [-999, -9999, 999, 9999, -99]) {
        const n = ok.filter((v) => v === s).length;
        if (n > 1 && ok.filter((v) => v !== s).every((v) => Math.abs(v) < Math.abs(s) / 2)) warn.push(`"${name}": ${s} appears ${n} times and is far from the rest; it may be a code for "missing"`);
      }
      const styles = new Set(present.filter((v) => toNumber(v) !== null).map((v) => (/%\s*$/.test(v) ? '%' : /[$€£₹¥]/.exec(v)?.[0] ?? '')));
      if (styles.size > 1) warn.push(`"${name}" mixes units: ${[...styles].map((s) => s || 'plain').join(', ')}`);
    }
    return { ...base, type: isNum ? 'number' : 'date', nums: parsed, id };
  }
  if (numeric >= 0.5 * present.length) warn.push(`"${name}" mixes numbers (${pct(numeric, present.length)}) with text (${odd(nums)}); it was treated as text`);
  const slashed = present.filter((v) => /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/.test(v.trim())).length;
  if (slashed > 0.9 * present.length) warn.push(`"${name}" looks like dates in day/month or month/day order; write them as YYYY-MM-DD to analyse them`);
  const folded = new Map<string, Set<string>>();
  for (const v of new Set(present)) {
    const k = v.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!folded.has(k)) folded.set(k, new Set());
    folded.get(k)!.add(v);
  }
  const variants = [...folded.values()].filter((s) => s.size > 1);
  if (variants.length) warn.push(`"${name}": ${variants.length} value(s) are written in more than one way, e.g. ${[...variants[0]].slice(0, 3).map((v) => JSON.stringify(short(v))).join(' / ')}`);
  const category = unique <= 50 || unique <= 0.05 * present.length;
  return { ...base, type: category ? 'category' : 'text', nums: [], id: unique === present.length && present.length > 10 };
}

const BARS = '▁▂▃▄▅▆▇█';
function histogram(sorted: number[]): string {
  const lo = sorted[0];
  const hi = sorted[sorted.length - 1];
  if (hi === lo) return '';
  const bins = Array<number>(10).fill(0);
  for (const v of sorted) bins[Math.min(9, Math.floor(((v - lo) / (hi - lo)) * 10))]++;
  const top = Math.max(...bins);
  return bins.map((b) => (b ? BARS[Math.min(7, Math.floor((b / top) * 7.999))] : ' ')).join('');
}

/** Strength of the link between two columns, with the measure that fits their types. */
export function association(a: Column, b: Column): { kind: string; value: number; n: number; detail: string } | null {
  const both: number[] = [];
  for (let i = 0; i < a.values.length; i++) {
    if ((a.type === 'category' ? a.values[i] : a.nums[i]) !== null && (b.type === 'category' ? b.values[i] : b.nums[i]) !== null) both.push(i);
  }
  const n = both.length;
  if (n < 5) return null;
  if (a.type !== 'category' && b.type !== 'category') {
    const x = both.map((i) => a.nums[i]!);
    const y = both.map((i) => b.nums[i]!);
    const r = pearson(x, y);
    const s = pearson(ranks(x), ranks(y));
    if (Number.isNaN(r)) return null;
    return { kind: 'r', value: r, n, detail: `Pearson ${r.toFixed(2)}, Spearman ${s.toFixed(2)}${Math.abs(Math.abs(r) - Math.abs(s)) > 0.2 ? ' (they differ: look for outliers or a curve)' : ''}` };
  }
  if (a.type === 'category' && b.type === 'category') {
    const table = new Map<string, number>();
    const ra = new Map<string, number>();
    const rb = new Map<string, number>();
    const inc = (m: Map<string, number>, k: string): void => void m.set(k, (m.get(k) ?? 0) + 1);
    for (const i of both) {
      inc(ra, a.values[i]!);
      inc(rb, b.values[i]!);
      inc(table, JSON.stringify([a.values[i], b.values[i]]));
    }
    const k = Math.min(ra.size, rb.size) - 1;
    if (k < 1) return null;
    let sum = 0;
    for (const [key, o] of table) {
      const [p, q] = JSON.parse(key) as [string, string];
      sum += (o * o) / (ra.get(p)! * rb.get(q)!);
    }
    const v = Math.sqrt(Math.max(0, sum - 1) / k);
    return { kind: 'V', value: v, n, detail: `Cramér's V ${v.toFixed(2)}${n / (ra.size * rb.size) < 5 ? ' (few rows per combination, so probably too high)' : ''}` };
  }
  const [cat, val] = a.type === 'category' ? [a, b] : [b, a];
  const groups = new Map<string, number[]>();
  for (const i of both) {
    const g = groups.get(cat.values[i]!);
    if (g) g.push(val.nums[i]!);
    else groups.set(cat.values[i]!, [val.nums[i]!]);
  }
  if (groups.size < 2 || groups.size > n / 2) return null;
  const mean = moments(both.map((i) => val.nums[i]!)).mean;
  let between = 0;
  let total = 0;
  for (const g of groups.values()) between += g.length * (moments(g).mean - mean) ** 2;
  for (const i of both) total += (val.nums[i]! - mean) ** 2;
  if (!(total > 0)) return null;
  const show = val.type === 'date' ? (t: number): string => new Date(t).toISOString().slice(0, 10) : fmt;
  const top = [...groups].sort((p, q) => q[1].length - p[1].length).slice(0, 5).map(([k, g]) => `${short(k)} ${show(quantile([...g].sort((p, q) => p - q), 0.5))} (n=${g.length})`);
  return { kind: 'eta', value: Math.sqrt(between / total), n, detail: `"${cat.name}" accounts for ${pct(between, total)} of the variance of "${val.name}"; medians: ${top.join(', ')}${groups.size > 5 ? ', …' : ''}` };
}

interface EdaArgs {
  path: string;
  sheet?: string;
  password?: string;
  columns?: string[];
  target?: string;
}

export function explore(table: Table, args: Pick<EdaArgs, 'columns' | 'target'> = {}): string {
  const { header, rows, notes } = table;
  const pick = (name: string): number => {
    let i = header.indexOf(name);
    if (i < 0) i = header.findIndex((h) => h.toLowerCase() === String(name).trim().toLowerCase());
    if (i < 0) throw new ToolError(`No column "${name}". Columns: ${header.slice(0, 60).join(', ')}`);
    return i;
  };
  const target = args.target ? pick(args.target) : -1;
  let chosen = args.columns?.length ? [...new Set(args.columns.map(pick))] : header.map((_, i) => i);
  if (target >= 0 && !chosen.includes(target)) chosen.push(target);
  const LIMIT = 60;
  if (chosen.length > LIMIT) {
    notes.push(`only the first ${LIMIT} of ${chosen.length} columns were analysed; name others in "columns"`);
    chosen = [...new Set([...chosen.slice(0, LIMIT), ...(target >= 0 ? [target] : [])])];
  }
  const warn: string[] = [];
  const cols = chosen.map((i) => column(header[i], rows.map((r) => r[i]), warn));
  const n = rows.length;
  const out: string[] = [`${n.toLocaleString('en-US')} rows × ${header.length} columns`];

  const seen = new Set<string>();
  let dup = 0;
  for (const r of rows) {
    const k = JSON.stringify(header.map((_, i) => r[i] ?? ''));
    if (seen.has(k)) dup++;
    else seen.add(k);
  }
  if (dup) warn.unshift(`${dup} row(s) are exact copies of an earlier row (${pct(dup, n)})`);
  const complete = rows.filter((r) => chosen.every((i) => !isMissing(r[i]))).length;

  out.push(`\n## Columns\n${pipeTable([['column', 'type', 'missing', 'distinct'], ...cols.map((c) => [c.name, c.type + (c.id ? ' (id-like)' : ''), c.missing ? `${c.missing} (${pct(c.missing, n)})` : '0', String(c.unique)])])}\nRows with no missing value: ${complete} (${pct(complete, n)})`);

  const gaps = cols.filter((c) => c.missing && c.type !== 'empty');
  if (gaps.length) {
    out.push(
      `\n## Where values are missing (data row 1 is the first row under the header)\n${gaps
        .slice(0, 20)
        .map((c) => {
          const at = c.values.flatMap((v, i) => (v === null ? [i + 1] : []));
          const step = at.length > 2 ? at[1] - at[0] : 0;
          const regular = step > 0 && at.every((v, i) => !i || v - at[i - 1] === step);
          return `- ${c.name}: rows ${at.slice(0, 12).join(', ')}${at.length > 12 ? ', …' : ''}${regular ? ` (${step === 1 ? 'one unbroken stretch' : `exactly every ${step} rows, so not random`})` : ''}`;
        })
        .join('\n')}`,
    );
  }

  const numeric = cols.filter((c) => c.type === 'number');
  if (numeric.length) {
    const extremes: string[] = [];
    const body = numeric.map((c) => {
      const s = c.nums.filter((v) => v !== null).sort((a, b) => a - b);
      const m = moments(s);
      const [q1, q2, q3] = [0.25, 0.5, 0.75].map((q) => quantile(s, q));
      const out2 = q3 > q1 ? s.filter((v) => v < q1 - 1.5 * (q3 - q1) || v > q3 + 1.5 * (q3 - q1)).length : 0;
      if (q3 === q1 && s[0] !== s[s.length - 1]) {
        const other = s.filter((v) => v !== q2).length;
        warn.push(`"${c.name}": at least half of the values are ${fmt(q2)}, so the outlier rule does not work; ${other} value(s) differ, from ${fmt(s[0])} to ${fmt(s[s.length - 1])}`);
      }
      if (out2 && !c.id) {
        const far = (v: number): number => Math.max(q1 - v, v - q3);
        const worst = c.nums.flatMap((v, i) => (v !== null && far(v) > 1.5 * (q3 - q1) ? [{ v, row: i + 1 }] : [])).sort((a, b) => far(b.v) - far(a.v));
        extremes.push(`- ${c.name}: ${worst.slice(0, 6).map((w) => `${fmt(w.v)} (row ${w.row})`).join(', ')}${worst.length > 6 ? ', …' : ''}`);
      }
      if (!c.id && Math.abs(m.skew) > 2) warn.push(`"${c.name}" is strongly skewed (${m.skew.toFixed(1)}); prefer the median to the mean`);
      return [c.name, fmt(m.mean), fmt(m.sd), fmt(s[0]), fmt(q1), fmt(q2), fmt(q3), fmt(s[s.length - 1]), Number.isFinite(m.skew) ? m.skew.toFixed(2) : '–', c.id || q3 === q1 ? '–' : String(out2), histogram(s)];
    });
    out.push(`\n## Numbers\n${pipeTable([['column', 'mean', 'sd', 'min', 'q1', 'median', 'q3', 'max', 'skew', 'outliers', 'shape'], ...body])}\nOutliers lie more than 1.5 × IQR outside the quartiles; that alone does not make them errors.${extremes.length ? ` Furthest out, by data row:\n${extremes.join('\n')}` : ''}`);
  }
  const dates = cols.filter((c) => c.type === 'date');
  if (dates.length) {
    out.push(
      `\n## Dates\n${dates
        .map((c) => {
          const s = c.nums.filter((v) => v !== null).sort((a, b) => a - b);
          const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
          let gap = 0;
          let at = 0;
          for (let i = 1; i < s.length; i++) if (s[i] - s[i - 1] > gap) [gap, at] = [s[i] - s[i - 1], i];
          const years = new Map<string, number>();
          for (const t of s) years.set(day(t).slice(0, 4), (years.get(day(t).slice(0, 4)) ?? 0) + 1);
          return `- ${c.name}: ${day(s[0])} to ${day(s[s.length - 1])}${gap > 86400000 ? `; longest gap ${Math.round(gap / 86400000)} days (${day(s[at - 1])} to ${day(s[at])})` : ''}; by year: ${[...years].slice(-15).map(([y, k]) => `${y} ${k}`).join(', ')}`;
        })
        .join('\n')}`,
    );
  }
  const texts = cols.filter((c) => c.type === 'category' || c.type === 'text');
  if (texts.length) {
    out.push(
      `\n## Categories and text\n${texts
        .map((c) => {
          const present = c.values.filter((v) => v !== null);
          if (c.unique === present.length) return `- ${c.name}: every value is different, e.g. ${present.slice(0, 3).map(short).join(', ')}`;
          const counts = new Map<string, number>();
          for (const v of present) counts.set(v, (counts.get(v) ?? 0) + 1);
          const top = [...counts].sort((a, b) => b[1] - a[1]);
          const rest = top.slice(8).reduce((s, x) => s + x[1], 0);
          return `- ${c.name} (${c.unique}): ${top.slice(0, 8).map(([v, k]) => `${short(v)} ${k} (${pct(k, present.length)})`).join(', ')}${rest ? `, ${c.unique - 8} others ${rest} (${pct(rest, present.length)})` : ''}`;
        })
        .join('\n')}`,
    );
  }
  for (const c of cols) if (c.missing > 0.3 * n && c.type !== 'empty') warn.push(`"${c.name}" is ${pct(c.missing, n)} missing`);

  const usable = cols.filter((c) => (c.type === 'number' || c.type === 'date' || c.type === 'category') && !c.id && c.unique > 1);
  const pairs: Array<[Column, Column]> = [];
  if (target >= 0) {
    const t = cols[chosen.indexOf(target)];
    if (!usable.includes(t)) warn.push(`the target "${t.name}" cannot be compared (${t.id ? 'id-like' : t.unique < 2 ? 'one value' : t.type})`);
    else for (const c of usable) if (c !== t) pairs.push([c, t]);
  } else {
    // Without a target, only pairs of numbers: with every type mixed in, the list is mostly noise.
    const nums = usable.filter((c) => c.type === 'number').slice(0, 40);
    nums.forEach((a, i) => nums.slice(i + 1).forEach((b) => pairs.push([a, b])));
  }
  const links = pairs.flatMap(([a, b]) => {
    const r = association(a, b);
    return r ? [{ a, b, ...r }] : [];
  });
  links.sort((x, y) => Math.abs(y.value) - Math.abs(x.value));
  if (target >= 0 || links.length) {
    const shown = target >= 0 ? links.slice(0, 25) : links.filter((l) => Math.abs(l.value) >= 0.3).slice(0, 15);
    const title = target >= 0 ? `Links with "${header[target]}", strongest first` : 'Strongest correlations between numbers';
    out.push(`\n## ${title}\n${shown.map((l) => `- ${target >= 0 ? l.a.name : `${l.a.name} ~ ${l.b.name}`}: ${l.detail}, n=${l.n}`).join('\n') || '(none of 0.3 or more)'}\n${links.length} pair(s) compared. A link is not a cause, and with many pairs some look strong by chance.`);
    for (const l of links) if (Math.abs(l.value) > 0.98) warn.push(`"${l.a.name}" and "${l.b.name}" carry almost the same information (${l.kind} ${l.value.toFixed(3)})${target >= 0 ? '; check that it is not derived from the target' : ''}`);
  }
  out.push(`\n## Check before trusting this data\n${[...warn, ...notes].map((w) => `- ${w}`).join('\n') || '- nothing suspicious found by these checks'}`);
  return out.join('\n');
}

export const dataExploreTool: ToolDef<EdaArgs> = {
  name: 'data_explore',
  description:
    'Exploratory data analysis of a table (.csv, .tsv, .xlsx, .xls, .json, .jsonl) in the working directory. Code computes everything over all rows: column types, missing values, duplicates, summary statistics, skew, outliers, distributions, date gaps, top categories, correlations, and data-quality warnings. Give "target" to rank what every other column has to do with it. Use this first for any data question, and quote its numbers instead of estimating. It has already read every row: do not page through the file as well. Report links as links, not causes.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Data file, relative to the working directory. The first row holds the column names.' },
      sheet: { type: 'string', description: 'Excel only: sheet name (default: the first with data).' },
      password: { type: 'string', description: 'Excel only: password, if the user gave one.' },
      columns: { type: 'array', items: { type: 'string' }, description: 'Only these columns (default: the first 60).' },
      target: { type: 'string', description: 'Column to explain: ranks its link with every other column.' },
    },
    required: ['path'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.path}${a.target ? ` · target ${a.target}` : ''}`,
  async execute(args, rt) {
    const table = loadTable(rt.cwd, args.path, args.sheet, args.password);
    return { content: `[${args.path}]\n${explore(table, args)}`, display: `data_explore ${args.path} · ${table.rows.length.toLocaleString('en-US')} × ${table.header.length}`, ok: true };
  },
};
