/**
 * Built-in mathematics tools:
 *   math_eval   — exact rational arithmetic calculator (BigInt fractions) with
 *                 common functions; no eval(), no dependencies
 *   oeis_search — search the On-Line Encyclopedia of Integer Sequences
 */
import { fetchText, trimSnippet } from './net.ts';
import { ToolError, type ToolDef } from './types.ts';

// ---------------------------------------------------------------------------
// Exact rational arithmetic
// ---------------------------------------------------------------------------

export interface Q {
  n: bigint;
  d: bigint;
}

type Val = { kind: 'q'; q: Q } | { kind: 'f'; v: number };

export class CalcError extends Error {}

function bigAbs(a: bigint): bigint {
  return a < 0n ? -a : a;
}

function gcd(a: bigint, b: bigint): bigint {
  a = bigAbs(a);
  b = bigAbs(b);
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

function q(n: bigint, d: bigint = 1n): Q {
  if (d === 0n) throw new CalcError('Division by zero.');
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d) || 1n;
  return { n: n / g, d: d / g };
}

function addQ(a: Q, b: Q): Q {
  return q(a.n * b.d + b.n * a.d, a.d * b.d);
}
function subQ(a: Q, b: Q): Q {
  return q(a.n * b.d - b.n * a.d, a.d * b.d);
}
function mulQ(a: Q, b: Q): Q {
  return q(a.n * b.n, a.d * b.d);
}
function divQ(a: Q, b: Q): Q {
  if (b.n === 0n) throw new CalcError('Division by zero.');
  return q(a.n * b.d, a.d * b.n);
}

function isInt(v: Val): v is { kind: 'q'; q: Q } {
  return v.kind === 'q' && v.q.d === 1n;
}

function toNum(v: Val): number {
  return v.kind === 'q' ? Number(v.q.n) / Number(v.q.d) : v.v;
}

function toInt(v: Val, what: string): bigint {
  if (v.kind === 'q' && v.q.d === 1n) return v.q.n;
  if (v.kind === 'f' && Number.isInteger(v.v) && Math.abs(v.v) < 1e15) return BigInt(v.v);
  throw new CalcError(`${what} requires an integer.`);
}

function powBig(base: bigint, exp: bigint): bigint {
  let r = 1n;
  let b = base;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) r *= b;
    b *= b;
    e >>= 1n;
  }
  return r;
}

function powV(a: Val, b: Val): Val {
  if (b.kind === 'q' && b.q.d === 1n && a.kind === 'q') {
    const e = b.q.n;
    if (e > 20000n || e < -20000n) throw new CalcError('Exponent out of range (|exponent| must be at most 20000 for exact powers).');
    const ei = Number(e);
    if (a.q.n === 0n) {
      if (ei < 0) throw new CalcError('Zero cannot be raised to a negative power.');
      return { kind: 'q', q: q(ei === 0 ? 1n : 0n) };
    }
    let r = q(powBig(a.q.n, BigInt(Math.abs(ei))), powBig(a.q.d, BigInt(Math.abs(ei))));
    if (ei < 0) r = q(r.d, r.n);
    return { kind: 'q', q: r };
  }
  const base = toNum(a);
  const ex = toNum(b);
  if (base < 0 && !Number.isInteger(ex)) throw new CalcError('Negative base with a non-integer exponent is not a real number.');
  return { kind: 'f', v: Math.pow(base, ex) };
}

function floorDiv(n: bigint, d: bigint): bigint {
  // d > 0
  return n >= 0n ? n / d : -((-n + d - 1n) / d);
}

function isqrt(n: bigint): bigint {
  if (n <= 0n) return 0n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n)))) + 1n;
  let y = (x + n / x) >> 1n;
  while (y < x) {
    x = y;
    y = (x + n / x) >> 1n;
  }
  return x;
}

function fmtQ(v: Q, digits = 15): string {
  if (v.d === 1n) return v.n.toString();
  const neg = v.n < 0n;
  const n = neg ? -v.n : v.n;
  if (n * 1_000_000n < v.d && n !== 0n) {
    // Too small for the digits below: 1.5e-20 instead of 0.
    let e = v.d.toString().length - n.toString().length;
    if (n * 10n ** BigInt(e) < v.d) e++;
    const scaled = n * 10n ** BigInt(e + digits - 1);
    let mantissa = ((scaled * 2n + v.d) / (v.d * 2n)).toString();
    if (mantissa.length > digits) {
      mantissa = mantissa.slice(0, -1);
      e--;
    }
    const tail = mantissa.slice(1).replace(/0+$/, '');
    return `${neg ? '-' : ''}${mantissa[0]}${tail ? '.' + tail : ''}e-${e}`;
  }
  const int = n / v.d;
  let rem = n % v.d;
  let frac = '';
  for (let i = 0; i < digits + 1 && rem !== 0n; i++) {
    rem *= 10n;
    frac += (rem / v.d).toString();
    rem %= v.d;
  }
  // Round away noise at the end (e.g. 0.3333333333333333 → 0.333333333333333)
  let rounded = frac.slice(0, digits);
  if (frac.length > digits && Number(frac[digits]) >= 5) {
    let carry = 1;
    const arr = rounded.split('');
    for (let i = arr.length - 1; i >= 0 && carry; i--) {
      const dv = Number(arr[i]) + carry;
      arr[i] = String(dv % 10);
      carry = dv >= 10 ? 1 : 0;
    }
    rounded = arr.join('');
    if (carry) return (neg ? '-' : '') + (int + 1n).toString(10);
  }
  rounded = rounded.replace(/0+$/, '');
  return (neg ? '-' : '') + int.toString() + (rounded ? '.' + rounded : '');
}

function fmtFloat(v: number): string {
  if (!Number.isFinite(v)) throw new CalcError('Result is not a finite real number.');
  if (Number.isInteger(v) && Math.abs(v) < 1e21) return v.toString();
  return String(Number(v.toPrecision(12)));
}

function fmtVal(v: Val): string {
  if (v.kind === 'q') {
    if (v.q.d === 1n) return v.q.n.toString();
    return `${fmtQ(v.q)}  (= ${v.q.n}/${v.q.d})`;
  }
  return fmtFloat(v.v);
}

// ---------------------------------------------------------------------------
// Tokenizer & parser
// ---------------------------------------------------------------------------

interface Tok {
  t: 'num' | 'id' | 'op' | '(' | ')' | ',';
  v: string;
}

function tokenize(input: string): Tok[] {
  const src = input
    .replace(/×/g, '*')
    .replace(/·/g, '*')
    .replace(/÷/g, '/')
    .replace(/−/g, '-')
    .replace(/π/g, 'pi')
    .replace(/\*\*/g, '^');
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(c)) {
      const m = /^(?:\d[\d_]*)?(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?/.exec(src.slice(i));
      if (!m || !/[0-9]/.test(m[0])) throw new CalcError(`Unexpected character "${c}" at position ${i + 1}.`);
      toks.push({ t: 'num', v: m[0].replace(/_/g, '') });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      toks.push({ t: 'id', v: m[0] });
      i += m[0].length;
      continue;
    }
    if ('+-*/^%!'.includes(c)) {
      toks.push({ t: 'op', v: c });
      i++;
      continue;
    }
    if (c === '(' || c === ')' || c === ',') {
      toks.push({ t: c, v: c });
      i++;
      continue;
    }
    throw new CalcError(`Unexpected character "${c}" at position ${i + 1}.`);
  }
  return toks;
}

function parseDecimalString(s: string): Q {
  const m = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m || (!m[1] && !m[2])) throw new CalcError(`Invalid number "${s}".`);
  const intPart = m[1] || '';
  const fracPart = m[2] || '';
  const exp = m[3] ? Number.parseInt(m[3], 10) : 0;
  if (Math.abs(exp) > 400) throw new CalcError('Exponent too large.');
  const digits = BigInt((intPart + fracPart) || '0');
  const scale = fracPart.length - exp;
  if (scale >= 0) return q(digits, 10n ** BigInt(scale));
  return q(digits * 10n ** BigInt(-scale));
}

const CONSTANTS: Record<string, Val> = {
  pi: { kind: 'f', v: Math.PI },
  e: { kind: 'f', v: Math.E },
  tau: { kind: 'f', v: Math.PI * 2 },
  phi: { kind: 'f', v: (1 + Math.sqrt(5)) / 2 },
};

type Fn = (args: Val[]) => Val;

function f1(fn: (x: number) => number): Fn {
  return (a) => {
    if (a.length !== 1) throw new CalcError('Expected 1 argument.');
    return { kind: 'f', v: fn(toNum(a[0])) };
  };
}

function compareVals(a: Val, b: Val): number {
  if (a.kind === 'q' && b.kind === 'q') {
    const l = a.q.n * b.q.d;
    const r = b.q.n * a.q.d;
    return l < r ? -1 : l > r ? 1 : 0;
  }
  const x = toNum(a);
  const y = toNum(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

const FUNCTIONS: Record<string, Fn> = {
  abs: (a) => {
    if (a.length !== 1) throw new CalcError('abs expects 1 argument.');
    return a[0].kind === 'q' ? { kind: 'q', q: q(bigAbs(a[0].q.n), a[0].q.d) } : { kind: 'f', v: Math.abs(a[0].v) };
  },
  sqrt: (a) => {
    if (a.length !== 1) throw new CalcError('sqrt expects 1 argument.');
    const v = a[0];
    if (compareVals(v, { kind: 'q', q: q(0n) }) < 0) throw new CalcError('sqrt of a negative number is not real.');
    if (v.kind === 'q') {
      const rn = isqrt(v.q.n);
      const rd = isqrt(v.q.d);
      if (rn * rn === v.q.n && rd * rd === v.q.d) return { kind: 'q', q: q(rn, rd) };
    }
    return { kind: 'f', v: Math.sqrt(toNum(v)) };
  },
  cbrt: f1(Math.cbrt),
  exp: f1(Math.exp),
  ln: f1(Math.log),
  log: f1(Math.log),
  log10: f1(Math.log10),
  log2: f1(Math.log2),
  sin: f1(Math.sin),
  cos: f1(Math.cos),
  tan: f1(Math.tan),
  asin: f1(Math.asin),
  acos: f1(Math.acos),
  atan: f1(Math.atan),
  sinh: f1(Math.sinh),
  cosh: f1(Math.cosh),
  tanh: f1(Math.tanh),
  floor: (a) => {
    if (a.length !== 1) throw new CalcError('floor expects 1 argument.');
    const v = a[0];
    if (v.kind === 'q') return { kind: 'q', q: q(floorDiv(v.q.n, v.q.d)) };
    return { kind: 'q', q: q(BigInt(Math.floor(v.v))) };
  },
  ceil: (a) => {
    if (a.length !== 1) throw new CalcError('ceil expects 1 argument.');
    const v = a[0];
    if (v.kind === 'q') return { kind: 'q', q: q(-floorDiv(-v.q.n, v.q.d)) };
    return { kind: 'q', q: q(BigInt(Math.ceil(v.v))) };
  },
  round: (a) => {
    if (a.length !== 1) throw new CalcError('round expects 1 argument.');
    const v = a[0];
    if (v.kind === 'q') return { kind: 'q', q: q(floorDiv(2n * v.q.n + v.q.d, 2n * v.q.d)) };
    return { kind: 'q', q: q(BigInt(Math.round(v.v))) };
  },
  trunc: (a) => {
    if (a.length !== 1) throw new CalcError('trunc expects 1 argument.');
    const v = a[0];
    if (v.kind === 'q') return { kind: 'q', q: q(v.q.n / v.q.d) };
    return { kind: 'q', q: q(BigInt(Math.trunc(v.v))) };
  },
  min: (a) => {
    if (a.length !== 2) throw new CalcError('min expects 2 arguments.');
    return compareVals(a[0], a[1]) <= 0 ? a[0] : a[1];
  },
  max: (a) => {
    if (a.length !== 2) throw new CalcError('max expects 2 arguments.');
    return compareVals(a[0], a[1]) >= 0 ? a[0] : a[1];
  },
  gcd: (a) => {
    if (a.length !== 2) throw new CalcError('gcd expects 2 arguments.');
    return { kind: 'q', q: q(gcd(toInt(a[0], 'gcd'), toInt(a[1], 'gcd'))) };
  },
  lcm: (a) => {
    if (a.length !== 2) throw new CalcError('lcm expects 2 arguments.');
    const x = bigAbs(toInt(a[0], 'lcm'));
    const y = bigAbs(toInt(a[1], 'lcm'));
    if (x === 0n || y === 0n) return { kind: 'q', q: q(0n) };
    return { kind: 'q', q: q((x / gcd(x, y)) * y) };
  },
  factorial: (a) => {
    if (a.length !== 1) throw new CalcError('factorial expects 1 argument.');
    const n = toInt(a[0], 'factorial');
    if (n < 0n) throw new CalcError('factorial requires a non-negative integer.');
    if (n > 5000n) throw new CalcError('factorial argument too large (max 5000).');
    let r = 1n;
    for (let i = 2n; i <= n; i++) r *= i;
    return { kind: 'q', q: q(r) };
  },
  ncr: (a) => {
    if (a.length !== 2) throw new CalcError('nCr expects 2 arguments.');
    const n = toInt(a[0], 'nCr');
    const r = toInt(a[1], 'nCr');
    if (n < 0n || r < 0n || r > n) throw new CalcError('nCr requires integers 0 <= r <= n.');
    if (n > 5000n) throw new CalcError('nCr argument too large (max 5000).');
    const k = r < n - r ? r : n - r;
    let num = 1n;
    let den = 1n;
    for (let i = 1n; i <= k; i++) {
      num *= n - k + i;
      den *= i;
    }
    return { kind: 'q', q: q(num, den) };
  },
  npr: (a) => {
    if (a.length !== 2) throw new CalcError('nPr expects 2 arguments.');
    const n = toInt(a[0], 'nPr');
    const r = toInt(a[1], 'nPr');
    if (n < 0n || r < 0n || r > n) throw new CalcError('nPr requires integers 0 <= r <= n.');
    if (n > 5000n) throw new CalcError('nPr argument too large (max 5000).');
    let out = 1n;
    for (let i = 0n; i < r; i++) out *= n - i;
    return { kind: 'q', q: q(out) };
  },
  mod: (a) => {
    if (a.length !== 2) throw new CalcError('mod expects 2 arguments.');
    const x = toNum(a[0]);
    const y = toNum(a[1]);
    if (y === 0) throw new CalcError('Division by zero.');
    return { kind: 'f', v: ((x % y) + y) % y };
  },
};
FUNCTIONS.fact = FUNCTIONS.factorial;
FUNCTIONS.comb = FUNCTIONS.ncr;
FUNCTIONS.perm = FUNCTIONS.npr;

class Parser {
  private toks: Tok[];
  private pos = 0;
  constructor(toks: Tok[]) {
    this.toks = toks;
  }
  private peek(): Tok | undefined {
    return this.toks[this.pos];
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return !!t && t.t === 'op' && t.v === v;
  }
  private take(): Tok {
    const t = this.toks[this.pos++];
    if (!t) throw new CalcError('Unexpected end of expression.');
    return t;
  }
  parse(): Val {
    const v = this.expr();
    if (this.pos < this.toks.length) throw new CalcError(`Unexpected token "${this.toks[this.pos].v}" at position ${this.pos + 1}.`);
    return v;
  }
  private expr(): Val {
    let left = this.term();
    while (this.isOp('+') || this.isOp('-')) {
      const op = this.take().v;
      const right = this.term();
      if (left.kind === 'q' && right.kind === 'q') left = { kind: 'q', q: op === '+' ? addQ(left.q, right.q) : subQ(left.q, right.q) };
      else left = { kind: 'f', v: op === '+' ? toNum(left) + toNum(right) : toNum(left) - toNum(right) };
    }
    return left;
  }
  private term(): Val {
    let left = this.unary();
    while (this.isOp('*') || this.isOp('/') || this.isOp('%')) {
      const op = this.take().v;
      const right = this.unary();
      if (op === '*') {
        if (left.kind === 'q' && right.kind === 'q') left = { kind: 'q', q: mulQ(left.q, right.q) };
        else left = { kind: 'f', v: toNum(left) * toNum(right) };
      } else if (op === '/') {
        if (left.kind === 'q' && right.kind === 'q') left = { kind: 'q', q: divQ(left.q, right.q) };
        else {
          const b = toNum(right);
          if (b === 0) throw new CalcError('Division by zero.');
          left = { kind: 'f', v: toNum(left) / b };
        }
      } else {
        if (left.kind === 'q' && right.kind === 'q' && left.q.d === 1n && right.q.d === 1n) {
          if (right.q.n === 0n) throw new CalcError('Division by zero.');
          left = { kind: 'q', q: q(left.q.n % right.q.n) };
        } else {
          const b = toNum(right);
          if (b === 0) throw new CalcError('Division by zero.');
          left = { kind: 'f', v: ((toNum(left) % b) + b) % b };
        }
      }
    }
    return left;
  }
  private unary(): Val {
    if (this.isOp('-')) {
      this.take();
      const v = this.unary();
      return v.kind === 'q' ? { kind: 'q', q: { n: -v.q.n, d: v.q.d } } : { kind: 'f', v: -v.v };
    }
    if (this.isOp('+')) {
      this.take();
      return this.unary();
    }
    return this.power();
  }
  private power(): Val {
    const base = this.postfix();
    if (this.isOp('^')) {
      this.take();
      const exp = this.unary();
      return powV(base, exp);
    }
    return base;
  }
  private postfix(): Val {
    let v = this.primary();
    while (this.isOp('!')) {
      this.take();
      v = FUNCTIONS.factorial([v]);
    }
    return v;
  }
  private primary(): Val {
    const t = this.take();
    if (t.t === 'num') return { kind: 'q', q: parseDecimalString(t.v) };
    if (t.t === 'id') {
      if (this.peek()?.t === '(') {
        this.take();
        const args: Val[] = [];
        if (this.peek()?.t !== ')') {
          for (;;) {
            args.push(this.expr());
            if (this.peek()?.t === ',') {
              this.take();
              continue;
            }
            break;
          }
        }
        const close = this.take();
        if (close.t !== ')') throw new CalcError('Expected ")".');
        const fn = FUNCTIONS[t.v.toLowerCase()];
        if (!fn) throw new CalcError(`Unknown function "${t.v}". Available: ${Object.keys(FUNCTIONS).sort().join(', ')}.`);
        return fn(args);
      }
      const c = CONSTANTS[t.v.toLowerCase()];
      if (c) return c;
      if (Object.prototype.hasOwnProperty.call(FUNCTIONS, t.v.toLowerCase())) throw new CalcError(`"${t.v}" is a function; call it as ${t.v}(...).`);
      throw new CalcError(`Unknown name "${t.v}". Constants: pi, e, tau, phi.`);
    }
    if (t.t === '(') {
      const v = this.expr();
      const close = this.take();
      if (close.t !== ')') throw new CalcError('Expected ")".');
      return v;
    }
    throw new CalcError(`Unexpected token "${t.v}".`);
  }
}

export function evaluateMath(input: string): { text: string; numeric: number; exact: string } {
  const src = input.trim();
  if (!src) throw new CalcError('Expression is empty.');
  if (src.length > 500) throw new CalcError('Expression too long (max 500 characters).');
  const val = new Parser(tokenize(src)).parse();
  return { text: fmtVal(val), numeric: toNum(val), exact: val.kind === 'q' ? fmtQ(val.q) : fmtFloat(val.v) };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

interface EvalArgs {
  expression: string;
}

export const mathEvalTool: ToolDef<EvalArgs> = {
  name: 'math_eval',
  description:
    'Evaluate a mathematical expression exactly. Integers and fractions use arbitrary-precision rational arithmetic (2^100 is exact; 1/3 is a fraction), and floating functions return 12 significant digits. Operators: + - * / ^ % ! (parentheses; ** is also power). Functions: sqrt, cbrt, abs, floor, ceil, round, trunc, min, max, gcd, lcm, factorial, nCr, nPr, mod, sin, cos, tan, asin, acos, atan, sinh, cosh, tanh, exp, ln, log, log10, log2. Constants: pi, e, tau, phi. Local, deterministic, no network.',
  parameters: {
    type: 'object',
    properties: {
      expression: { type: 'string', description: 'Expression to evaluate, e.g. "23^7 / 17", "nCr(52, 5)", "sqrt(2) * sin(pi/6)".' },
    },
    required: ['expression'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.expression ?? '').slice(0, 80),
  async execute(args) {
    if (typeof args.expression !== 'string' || !args.expression.trim()) throw new ToolError('expression must be a non-empty string.');
    try {
      const r = evaluateMath(args.expression);
      const display = `${args.expression.trim()} = ${r.exact}`;
      return {
        content: `${display}${r.exact !== r.text ? `\nApproximate value: ${r.text}` : ''}`,
        display: `math_eval · ${display.slice(0, 100)}`,
        ok: true,
      };
    } catch (e) {
      if (e instanceof CalcError) throw new ToolError(e.message);
      throw e;
    }
  },
};

// ---------------------------------------------------------------------------
// OEIS
// ---------------------------------------------------------------------------

export interface OeisEntry {
  number?: number;
  name?: string;
  data?: string;
  formula?: string[];
  comment?: string[];
  keyword?: string;
  author?: string;
}

function formatOeisEntry(e: OeisEntry): string {
  const id = typeof e.number === 'number' ? `A${String(e.number).padStart(6, '0')}` : 'A??????';
  const terms = (e.data ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const shown = terms.slice(0, 18).join(', ') + (terms.length > 18 ? ', …' : '');
  const lines = [`${id} · ${trimSnippet(e.name ?? '', 260)}`, `  terms: ${shown}`];
  const formulas = (e.formula ?? []).filter(Boolean).slice(0, 3);
  if (formulas.length) lines.push(`  formula: ${trimSnippet(formulas.join(' ; '), 300)}`);
  if (e.keyword) lines.push(`  keywords: ${e.keyword}`);
  lines.push(`  https://oeis.org/${id}`);
  return lines.join('\n');
}

interface OeisArgs {
  query: string;
  max_results?: number;
}

export const oeisSearchTool: ToolDef<OeisArgs> = {
  name: 'oeis_search',
  description:
    'Search the On-Line Encyclopedia of Integer Sequences (OEIS). Query with comma-separated terms (e.g. "1,1,2,3,5,8"), an A-number ("A000045"), or keywords. Returns A-numbers, names, first terms, formulas and links. Read-only and automatic.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Terms, A-number, or keywords to search for.' },
      max_results: { type: 'integer', description: 'Maximum sequences to return (1–15, default 5).' },
    },
    required: ['query'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.query ?? '').slice(0, 60),
  async execute(args, rt) {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new ToolError('query must be a non-empty string.');
    const max = Math.max(1, Math.min(15, Math.floor(Number(args.max_results) || 5)));
    const q = args.query.trim();
    const { text } = await fetchText(`https://oeis.org/search?q=${encodeURIComponent(q)}&fmt=json`, {
      signal: rt.signal,
      timeoutMs: 25_000,
      headers: { Accept: 'application/json' },
    });
    let entries: OeisEntry[] = [];
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) entries = parsed as OeisEntry[];
      else if (parsed && typeof parsed === 'object') {
        const results = (parsed as { results?: OeisEntry[] }).results;
        if (Array.isArray(results)) entries = results;
      }
    } catch {
      if (/no results/i.test(text)) entries = [];
      else throw new ToolError(`OEIS returned an unreadable response: ${text.replace(/\s+/g, ' ').slice(0, 140)}`);
    }
    if (!entries.length) {
      return { content: `No OEIS sequences found for "${q}".`, display: `oeis_search "${q.slice(0, 40)}" · 0 results`, ok: false };
    }
    const shown = entries.slice(0, max);
    return {
      content: `OEIS results for "${q}" (showing ${shown.length}):\n\n${shown.map(formatOeisEntry).join('\n\n')}`,
      display: `oeis_search "${q.slice(0, 40)}" · ${shown.length} sequence${shown.length === 1 ? '' : 's'}`,
      ok: true,
    };
  },
};
