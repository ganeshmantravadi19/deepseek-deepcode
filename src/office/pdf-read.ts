/** PDF text extraction. Objects are found by scanning the file, so a damaged cross-reference table does not matter. */
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { constants, inflateRawSync, inflateSync } from 'node:zlib';
import { PasswordError } from './cfb.ts';
import { COURIER, glyphText, HELVETICA, HELVETICA_BOLD, MAC_ROMAN, WIN_ANSI } from './pdf-fonts.ts';

class Name { readonly n: string; constructor(n: string) { this.n = n; } }
class Ref { readonly id: number; constructor(id: number) { this.id = id; } }
class Op { readonly op: string; constructor(op: string) { this.op = op; } }
class Str { readonly s: string; constructor(s: string) { this.s = s; } }
type Dict = Map<string, Obj>;
class Stream { readonly dict: Dict; raw: string; readonly num: number; readonly gen: number; constructor(dict: Dict, raw: string, num: number, gen: number) { this.dict = dict; this.raw = raw; this.num = num; this.gen = gen; } }
type Obj = null | boolean | number | Name | Ref | Str | Op | Stream | Dict | Obj[];

const MAX_INFLATED = 120 * 1024 * 1024;
const WS = /[\0\t\n\f\r ]/;
const DELIM = '()<>[]{}/%';

class Lexer {
  readonly s: string;
  p: number;
  constructor(s: string, p = 0) {
    this.s = s;
    this.p = p;
  }
  space(): void {
    while (this.p < this.s.length) {
      if (WS.test(this.s[this.p])) this.p++;
      else if (this.s[this.p] === '%') while (this.p < this.s.length && !/[\r\n]/.test(this.s[this.p])) this.p++;
      else break;
    }
  }
  /** Next object, or undefined at the end. Closing brackets come back as operators. */
  next(depth = 0): Obj | undefined {
    this.space();
    const { s } = this;
    if (this.p >= s.length) return undefined;
    if (depth > 100) throw new Error('PDF objects are nested too deeply');
    const c = s[this.p];
    if (c === '/') {
      let e = ++this.p;
      while (e < s.length && !WS.test(s[e]) && !DELIM.includes(s[e])) e++;
      const n = s.slice(this.p, e).replace(/#([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
      this.p = e;
      return new Name(n);
    }
    if (c === '(') return this.string();
    if (c === '<' && s[this.p + 1] === '<') {
      this.p += 2;
      const d: Dict = new Map();
      for (;;) {
        const k = this.next(depth + 1);
        if (k === undefined || (k instanceof Op && k.op === '>>')) return d;
        if (!(k instanceof Name)) continue;
        const v = this.next(depth + 1);
        if (v === undefined || (v instanceof Op && v.op === '>>')) return d;
        d.set(k.n, v);
      }
    }
    if (c === '<') {
      const e = s.indexOf('>', this.p);
      let h = s.slice(this.p + 1, e < 0 ? undefined : e).replace(/[^0-9a-f]/gi, '');
      if (h.length % 2) h += '0';
      this.p = e < 0 ? s.length : e + 1;
      return new Str(Buffer.from(h, 'hex').toString('latin1'));
    }
    if (c === '[') {
      this.p++;
      const a: Obj[] = [];
      for (;;) {
        const v = this.next(depth + 1);
        if (v === undefined || (v instanceof Op && v.op === ']')) return a;
        a.push(v);
      }
    }
    if (c === '>' && s[this.p + 1] === '>') {
      this.p += 2;
      return new Op('>>');
    }
    if (DELIM.includes(c)) {
      this.p++;
      return new Op(c);
    }
    let e = this.p;
    while (e < s.length && !WS.test(s[e]) && !DELIM.includes(s[e])) e++;
    const w = s.slice(this.p, e);
    this.p = e;
    if (/^[+-]?(\d+\.?\d*|\.\d+)/.test(w)) {
      if (/^\d+$/.test(w)) {
        const m = /^\s+\d+\s+R(?![A-Za-z0-9])/.exec(s.slice(e, e + 24));
        if (m) {
          this.p = e + m[0].length;
          return new Ref(Number(w));
        }
      }
      return parseFloat(w);
    }
    if (w === 'true' || w === 'false') return w === 'true';
    if (w === 'null') return null;
    return new Op(w);
  }
  private string(): Str {
    const { s } = this;
    let out = '';
    let depth = 1;
    let i = this.p + 1;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === '\\') {
        const n = s[++i];
        const oct = /^[0-7]{1,3}/.exec(s.slice(i, i + 3));
        if (oct) {
          out += String.fromCharCode(parseInt(oct[0], 8) & 255);
          i += oct[0].length - 1;
        } else if (n === '\r') {
          if (s[i + 1] === '\n') i++;
        } else if (n !== '\n') out += ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' } as Record<string, string>)[n] ?? n ?? '';
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')' && --depth === 0) break;
      out += c;
    }
    this.p = i + 1;
    return new Str(out);
  }
}

function lzw(data: Buffer, early: number): Buffer {
  const out: Buffer[] = [];
  let table: Buffer[] = [];
  const reset = (): void => {
    table = Array.from({ length: 258 }, (_, i) => Buffer.from([i & 255]));
  };
  reset();
  let bits = 0;
  let acc = 0;
  let size = 9;
  let total = 0;
  let prev: Buffer | null = null;
  for (const b of data) {
    acc = ((acc << 8) | b) & 0xffffff;
    bits += 8;
    if (bits < size) continue;
    const code = (acc >> (bits - size)) & ((1 << size) - 1);
    bits -= size;
    if (code === 257) break;
    if (code === 256) {
      reset();
      size = 9;
      prev = null;
      continue;
    }
    const entry: Buffer | null = code < table.length ? table[code] : prev ? Buffer.concat([prev, prev.subarray(0, 1)]) : null;
    if (!entry) break;
    out.push(entry);
    total += entry.length;
    if (total > MAX_INFLATED) throw new Error('a PDF stream unpacks to more than 120 MB');
    if (prev && table.length < 4096) table.push(Buffer.concat([prev, entry.subarray(0, 1)]));
    prev = entry;
    const n = table.length + early;
    size = n >= 2048 ? 12 : n >= 1024 ? 11 : n >= 512 ? 10 : 9;
  }
  return Buffer.concat(out);
}

function ascii85(text: string): Buffer {
  const out: number[] = [];
  let g: number[] = [];
  const flush = (n: number): void => {
    let v = 0;
    for (let i = 0; i < 5; i++) v = v * 85 + (g[i] ?? 84);
    for (let i = 0; i < n; i++) out.push(Math.floor(v / 256 ** (3 - i)) & 255);
    g = [];
  };
  for (const c of text.replace(/^\s*<~/, '')) {
    if (c === '~') break;
    if (c === 'z' && !g.length) out.push(0, 0, 0, 0);
    else if (c >= '!' && c <= 'u') {
      g.push(c.charCodeAt(0) - 33);
      if (g.length === 5) flush(4);
    }
  }
  if (g.length > 1) flush(g.length - 1);
  return Buffer.from(out);
}

function unpredict(data: Buffer, predictor: number, colors: number, bpc: number, columns: number): Buffer {
  const bpp = Math.max(1, (colors * bpc) >> 3);
  const row = (colors * bpc * columns + 7) >> 3;
  if (predictor === 2) {
    const out = Buffer.from(data);
    if (bpc === 8) for (let r = 0; r < out.length; r += row) for (let i = bpp; i < row && r + i < out.length; i++) out[r + i] = (out[r + i] + out[r + i - bpp]) & 255;
    return out;
  }
  const rows = Math.ceil(data.length / (row + 1));
  const out = Buffer.alloc(rows * row);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (row + 1)];
    for (let i = 0; i < row; i++) {
      const x = data[r * (row + 1) + 1 + i] ?? 0;
      const a = i >= bpp ? out[r * row + i - bpp] : 0;
      const b = r ? out[(r - 1) * row + i] : 0;
      const c = r && i >= bpp ? out[(r - 1) * row + i - bpp] : 0;
      let add = 0;
      if (type === 1) add = a;
      else if (type === 2) add = b;
      else if (type === 3) add = (a + b) >> 1;
      else if (type === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[r * row + i] = (x + add) & 255;
    }
  }
  return out;
}

interface Font {
  wide: boolean;
  width: (code: number) => number;
  text: (code: number) => string | null;
}

type Matrix = [number, number, number, number, number, number];
const mul = (m: Matrix, n: Matrix): Matrix => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];

interface Piece {
  units: string[]; // text glyph by glyph, left to right
  start: number; // position along the writing direction
  end: number;
  line: number; // position across it
  size: number;
  dir: number; // writing direction in whole degrees
}

const md5 = (...b: Buffer[]): Buffer => createHash('md5').update(Buffer.concat(b)).digest();

function rc4(key: Buffer, data: Buffer): Buffer {
  const s = Uint8Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    const a = s[i];
    j = (j + a) & 255;
    s[i] = s[j];
    s[j] = a;
    out[n] = data[n] ^ s[(s[i] + a) & 255];
  }
  return out;
}

function aesCbc(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const d = createDecipheriv(`aes-${key.length * 8}-cbc`, key, iv);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(data.subarray(0, data.length & ~15)), d.final()]);
}

/** Hash of PDF 2.0 (revision 6); revision 5 is one SHA-256. */
function hash2(rev: number, pw: Buffer, salt: Buffer, user: Buffer): Buffer {
  let k = createHash('sha256').update(Buffer.concat([pw, salt, user])).digest();
  if (rev < 6) return k;
  for (let i = 0, last = 0; i < 64 || last > i - 32; i++) {
    const block = Buffer.concat([pw, k, user]);
    const c = createCipheriv('aes-128-cbc', k.subarray(0, 16), k.subarray(16, 32));
    c.setAutoPadding(false);
    const e = c.update(Buffer.concat(Array<Buffer>(64).fill(block)));
    const mod = e.subarray(0, 16).reduce((a, b) => a + b, 0) % 3;
    k = createHash(['sha256', 'sha384', 'sha512'][mod]).update(e).digest();
    last = e[e.length - 1];
  }
  return k.subarray(0, 32);
}

const PAD = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');

class Pdf {
  private readonly objects = new Map<number, Obj>();
  private readonly fonts = new Map<Obj, Font>();
  private inflated = 0;
  locked = false;
  private trailer: Dict = new Map();
  undecoded = 0;
  /** Set when a stream ends too early: some of its content is lost. */
  cut = false;

  constructor(src: string, password?: string) {
    const packed: Stream[] = [];
    const at = new Map<number, number>();
    const re = /(\d+)[\0\t\n\f\r ]+(\d+)[\0\t\n\f\r ]+obj(?![a-z])|\btrailer(?=\s*<<)/g;
    const order = new Map<Stream, number>();
    for (let m = re.exec(src); m; m = re.exec(src)) {
      const lex = new Lexer(src, re.lastIndex);
      let v: Obj | undefined;
      try {
        v = lex.next();
      } catch {
        continue;
      }
      if (v === undefined) break;
      if (!m[1]) {
        if (v instanceof Map) for (const [k, x] of v) this.trailer.set(k, x);
        re.lastIndex = lex.p;
        continue;
      }
      if (v instanceof Map) {
        const after = lex.p;
        lex.space();
        if (src.startsWith('stream', lex.p)) {
          let start = lex.p + 6;
          if (src[start] === '\r') start++;
          if (src[start] === '\n') start++;
          const len = this.get(v.get('Length'));
          let end = typeof len === 'number' && len >= 0 && /^\s*endstream/.test(src.slice(start + len, start + len + 20)) ? start + len : src.indexOf('endstream', start);
          if (end < 0) {
            end = src.length;
            this.cut = true;
          }
          v = new Stream(v, src.slice(start, end), Number(m[1]), Number(m[2]));
          lex.p = end;
          const type = v.dict.get('Type');
          if (type instanceof Name && type.n === 'ObjStm') {
            packed.push(v);
            order.set(v, m.index);
          }
          if (type instanceof Name && type.n === 'XRef') for (const [k, x] of v.dict) if (k === 'Root' || k === 'Encrypt' || k === 'ID') this.trailer.set(k, x);
        } else lex.p = after;
      }
      this.objects.set(Number(m[1]), v);
      at.set(Number(m[1]), m.index);
      re.lastIndex = lex.p;
    }
    if (this.trailer.has('Encrypt')) {
      this.unlock(password);
      this.locked = true;
    }
    for (const s of packed) {
      const text = this.data(s).toString('latin1');
      const lex = new Lexer(text);
      const n = Number(this.get(s.dict.get('N')) ?? 0);
      const first = Number(this.get(s.dict.get('First')) ?? 0);
      const heads: Array<[number, number]> = [];
      for (let i = 0; i < n; i++) heads.push([Number(lex.next()), Number(lex.next())]);
      for (const [id, off] of heads) {
        // The later definition in the file is the current one.
        if (!Number.isInteger(id) || (at.get(id) ?? -1) > order.get(s)!) continue;
        const v = new Lexer(text, first + off).next();
        if (v !== undefined) {
          this.objects.set(id, v);
          at.set(id, order.get(s)!);
        }
      }
    }
  }

  /** Work out the file key from the password and decrypt every stream. Strings outside streams are not needed for text. */
  private unlock(password?: string): void {
    const d = this.dict(this.trailer.get('Encrypt'));
    const bytes = (k: string): Buffer => {
      const v = this.get(d.get(k));
      return Buffer.from(v instanceof Str ? v.s : '', 'latin1');
    };
    const int = (k: string, def: number): number => {
      const v = this.get(d.get(k));
      return typeof v === 'number' ? v : def;
    };
    const filter = this.get(d.get('Filter'));
    const V = int('V', 0);
    const R = int('R', 0);
    if (!(filter instanceof Name && filter.n === 'Standard') || ![1, 2, 4, 5].includes(V)) throw new Error('the PDF uses a kind of encryption that is not supported (for example a certificate)');
    const O = bytes('O');
    const U = bytes('U');
    let method = 'V2';
    if (V >= 4) {
      const name = this.get(d.get('StmF'));
      const cfm = name instanceof Name ? this.get(this.dict(this.dict(d.get('CF')).get(name.n)).get('CFM')) : null;
      method = cfm instanceof Name ? cfm.n : 'None';
    }
    let key: Buffer | null = null;
    if (V === 5) {
      const pw = Buffer.from((password ?? '').normalize('NFKC'), 'utf8').subarray(0, 127);
      const u48 = U.subarray(0, 48);
      const none = Buffer.alloc(0);
      const iv = Buffer.alloc(16);
      if (hash2(R, pw, U.subarray(32, 40), none).equals(U.subarray(0, 32))) key = aesCbc(hash2(R, pw, U.subarray(40, 48), none), iv, bytes('UE').subarray(0, 32));
      else if (hash2(R, pw, O.subarray(32, 40), u48).equals(O.subarray(0, 32))) key = aesCbc(hash2(R, pw, O.subarray(40, 48), u48), iv, bytes('OE').subarray(0, 32));
    } else {
      const n = V === 1 ? 5 : V === 4 ? 16 : Math.min(16, Math.max(5, int('Length', 40) >> 3));
      const idv = this.get(this.trailer.get('ID'));
      const id0 = Array.isArray(idv) ? this.get(idv[0]) : null;
      const id = Buffer.from(id0 instanceof Str ? id0.s : '', 'latin1');
      const P = Buffer.alloc(4);
      P.writeInt32LE(int('P', 0) | 0);
      const pad = (b: Buffer): Buffer => Buffer.concat([b, PAD]).subarray(0, 32);
      const rounds = (k: Buffer, data: Buffer, up: boolean): Buffer => {
        for (let i = 0; i < 20; i++) data = rc4(Buffer.from(k.map((b) => b ^ (up ? i : 19 - i))), data);
        return data;
      };
      const tryUser = (pw: Buffer): Buffer | null => {
        let k = md5(pad(pw), O.subarray(0, 32), P, id, R >= 4 && this.get(d.get('EncryptMetadata')) === false ? Buffer.alloc(4, 255) : Buffer.alloc(0));
        if (R >= 3) for (let i = 0; i < 50; i++) k = md5(k.subarray(0, n));
        k = k.subarray(0, n);
        const ok = R === 2 ? rc4(k, PAD).equals(U.subarray(0, 32)) : rounds(k, md5(PAD, id), true).equals(U.subarray(0, 16));
        return ok ? k : null;
      };
      const pw = Buffer.from(password ?? '', 'latin1');
      key = tryUser(pw);
      if (!key) {
        let k = md5(pad(pw));
        if (R >= 3) for (let i = 0; i < 50; i++) k = md5(k);
        k = k.subarray(0, n);
        key = tryUser(R === 2 ? rc4(k, O.subarray(0, 32)) : rounds(k, O.subarray(0, 32), false));
      }
    }
    if (!key) throw new PasswordError(password === undefined ? 'the PDF is password-protected; ask the user for the password and pass it as "password"' : 'the password is wrong');
    if (method === 'None') return;
    for (const s of this.objects.values()) {
      if (!(s instanceof Stream)) continue;
      const type = s.dict.get('Type');
      if (type instanceof Name && type.n === 'XRef') continue;
      const raw = Buffer.from(s.raw, 'latin1');
      let k = key;
      if (V < 5) {
        const salt = Buffer.from([s.num & 255, (s.num >> 8) & 255, (s.num >> 16) & 255, s.gen & 255, (s.gen >> 8) & 255]);
        k = md5(key, salt, method === 'AESV2' ? Buffer.from('sAlT') : Buffer.alloc(0)).subarray(0, Math.min(16, key.length + 5));
      }
      if (method === 'V2') s.raw = rc4(k, raw).toString('latin1');
      else if (raw.length >= 32) {
        const out = aesCbc(k, raw.subarray(0, 16), raw.subarray(16));
        const fill = out[out.length - 1];
        s.raw = out.subarray(0, out.length - (fill >= 1 && fill <= 16 ? fill : 0)).toString('latin1');
      } else s.raw = '';
    }
  }

  get(o: Obj | undefined): Obj {
    for (let i = 0; o instanceof Ref && i < 50; i++) o = this.objects.get(o.id) ?? null;
    return o === undefined || o instanceof Ref ? null : o;
  }
  dict(o: Obj | undefined): Dict {
    const v = this.get(o);
    return v instanceof Map ? v : v instanceof Stream ? v.dict : new Map();
  }
  private nums(o: Obj | undefined): number[] {
    const v = this.get(o);
    return Array.isArray(v) ? v.map((x) => Number(this.get(x)) || 0) : [];
  }

  data(s: Stream): Buffer {
    const list = (o: Obj | undefined): Obj[] => {
      const v = this.get(o);
      return Array.isArray(v) ? v.map((x) => this.get(x)) : v === null ? [] : [v];
    };
    const filters = list(s.dict.get('Filter') ?? s.dict.get('F'));
    const parms = list(s.dict.get('DecodeParms') ?? s.dict.get('DP'));
    let buf: Buffer = Buffer.from(s.raw, 'latin1');
    filters.forEach((f, i) => {
      const name = f instanceof Name ? f.n : '';
      if (name === 'FlateDecode' || name === 'Fl') {
        const o = { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: MAX_INFLATED };
        try {
          inflateSync(buf, { maxOutputLength: MAX_INFLATED });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'Z_DATA_ERROR' || !/check/.test((e as Error).message)) this.cut = true;
        }
        try {
          buf = inflateSync(buf, o);
        } catch {
          buf = inflateRawSync(buf.subarray(2), o);
        }
      } else if (name === 'LZWDecode' || name === 'LZW') buf = lzw(buf, Number(this.dict(parms[i]).get('EarlyChange') ?? 1));
      else if (name === 'ASCII85Decode' || name === 'A85') buf = ascii85(buf.toString('latin1'));
      else if (name === 'ASCIIHexDecode' || name === 'AHx') buf = Buffer.from(buf.toString('latin1').split('>')[0].replace(/[^0-9a-f]/gi, ''), 'hex');
      else if (name === 'RunLengthDecode' || name === 'RL') {
        const out: Buffer[] = [];
        for (let p = 0; p < buf.length && buf[p] !== 128; ) {
          const n = buf[p++];
          if (n < 128) {
            out.push(buf.subarray(p, p + n + 1));
            p += n + 1;
          } else out.push(Buffer.alloc(257 - n, buf[p++]));
        }
        buf = Buffer.concat(out);
      } else throw new Error(`unsupported PDF filter ${name || '(none)'}`);
      const d = this.dict(parms[i]);
      const num = (k: string, def: number): number => Number(this.get(d.get(k)) ?? def);
      if (num('Predictor', 1) > 1) buf = unpredict(buf, num('Predictor', 1), num('Colors', 1), num('BitsPerComponent', 8), num('Columns', 1));
    });
    this.inflated += buf.length;
    if (this.inflated > 4 * MAX_INFLATED) throw new Error('the PDF unpacks to too much data');
    return buf;
  }

  /** The same document without its lock, for tools that cannot open it. Text strings (titles, links) stay scrambled. */
  plain(): Buffer {
    const write = (o: Obj): string => {
      if (o === null) return 'null';
      if (typeof o !== 'object') return String(o);
      if (o instanceof Name) return `/${o.n.replace(/[^A-Za-z0-9_.+-]/g, (c) => `#${c.charCodeAt(0).toString(16).padStart(2, '0')}`)}`;
      if (o instanceof Ref) return `${o.id} 0 R`;
      if (o instanceof Str) return `<${Buffer.from(o.s, 'latin1').toString('hex')}>`;
      if (o instanceof Op) return 'null';
      if (Array.isArray(o)) return `[${o.map(write).join(' ')}]`;
      if (o instanceof Stream) return `${write(new Map([...o.dict, ['Length', o.raw.length]]))}\nstream\n${o.raw}\nendstream`;
      return `<<${[...o].map(([k, v]) => `${write(new Name(k))} ${write(v)}`).join(' ')}>>`;
    };
    let out = '%PDF-1.7\n';
    const at = new Map<number, number>();
    for (const [id, o] of this.objects) {
      const type = o instanceof Stream ? o.dict.get('Type') : null;
      if (type instanceof Name && (type.n === 'XRef' || type.n === 'ObjStm')) continue;
      at.set(id, out.length);
      out += `${id} 0 obj\n${write(o)}\nendobj\n`;
    }
    const size = Math.max(0, ...at.keys()) + 1;
    const start = out.length;
    out += `xref\n0 ${size}\n`;
    for (let i = 0; i < size; i++) out += at.has(i) ? `${String(at.get(i)).padStart(10, '0')} 00000 n \n` : '0000000000 65535 f \n';
    return Buffer.from(`${out}trailer\n<< /Size ${size} /Root ${write(this.trailer.get('Root') ?? null)} >>\nstartxref\n${start}\n%%EOF\n`, 'latin1');
  }

  pages(): Dict[] {
    const out: Dict[] = [];
    const seen = new Set<Dict>();
    const walk = (o: Obj | undefined, inherited: Obj): void => {
      const d = this.dict(o);
      if (!d.size || seen.has(d)) return;
      seen.add(d);
      const res = d.get('Resources') ?? inherited;
      const kids = this.get(d.get('Kids'));
      if (Array.isArray(kids)) kids.forEach((k) => walk(k, res));
      else {
        if (!d.has('Resources') && res) d.set('Resources', res);
        out.push(d);
      }
    };
    const typed = (t: string): Dict[] => [...this.objects.values()].filter((o): o is Dict => o instanceof Map && (o.get('Type') as Name | undefined)?.n === t);
    walk(this.dict(this.trailer.get('Root')).get('Pages'), null);
    if (!out.length) for (const c of typed('Catalog')) walk(c.get('Pages'), null);
    return out.length ? out : typed('Page');
  }

  private cmap(o: Obj | undefined): Map<number, string> | null {
    const s = this.get(o);
    if (!(s instanceof Stream)) return null;
    const map = new Map<number, string>();
    const lex = new Lexer(this.data(s).toString('latin1'));
    const code = (x: Obj): number => (x instanceof Str ? [...x.s].reduce((n, c) => n * 256 + c.charCodeAt(0), 0) : -1);
    const uni = (x: Obj, add = 0): string => {
      if (!(x instanceof Str)) return '';
      const b = Buffer.from(x.s, 'latin1');
      if (b.length < 2) return b.length ? String.fromCharCode(b[0] + add) : '';
      const t = Buffer.from(b.subarray(0, b.length & ~1)).swap16().toString('utf16le');
      return add ? t.slice(0, -1) + String.fromCharCode(t.charCodeAt(t.length - 1) + add) : t;
    };
    let args: Obj[] = [];
    for (let v = lex.next(); v !== undefined; v = lex.next()) {
      if (!(v instanceof Op)) {
        args.push(v);
        continue;
      }
      if (v.op === 'endbfchar') for (let i = 0; i + 1 < args.length; i += 2) map.set(code(args[i]), uni(args[i + 1]));
      else if (v.op === 'endbfrange') {
        for (let i = 0; i + 2 < args.length; i += 3) {
          const lo = code(args[i]);
          const hi = Math.min(code(args[i + 1]), lo + 65535);
          const to = args[i + 2];
          for (let c = lo; c <= hi; c++) map.set(c, Array.isArray(to) ? uni(to[c - lo] ?? null) : uni(to, c - lo));
        }
      }
      args = [];
    }
    return map;
  }

  private font(o: Obj | undefined): Font {
    const key = o instanceof Ref ? this.get(o) : (o ?? null);
    const cached = this.fonts.get(key);
    if (cached) return cached;
    const d = this.dict(o);
    const str = (x: Obj | undefined): string => {
      const v = this.get(x);
      return v instanceof Name ? v.n : '';
    };
    let uni: Map<number, string> | null = null;
    try {
      uni = this.cmap(d.get('ToUnicode'));
    } catch {
      /* an unreadable map: fall back to the encoding */
    }
    let font: Font;
    if (str(d.get('Subtype')) === 'Type0') {
      const desc = this.get(d.get('DescendantFonts'));
      const cid = this.dict(Array.isArray(desc) ? desc[0] : undefined);
      const widths = new Map<number, number>();
      const w = this.get(cid.get('W'));
      if (Array.isArray(w)) {
        for (let i = 0; i < w.length; ) {
          const first = Number(this.get(w[i]));
          const second = this.get(w[i + 1]);
          if (Array.isArray(second)) {
            second.forEach((x, n) => widths.set(first + n, Number(this.get(x))));
            i += 2;
          } else {
            for (let c = first; c <= Math.min(Number(second), first + 65535); c++) widths.set(c, Number(this.get(w[i + 2])));
            i += 3;
          }
        }
      }
      const dw = Number(this.get(cid.get('DW')) ?? 1000);
      const unicodeCodes = /UCS2|UTF16/.test(str(d.get('Encoding')));
      font = { wide: true, width: (c) => (widths.get(c) ?? dw) / 1000, text: (c) => uni?.get(c) ?? (unicodeCodes ? String.fromCharCode(c) : null) };
    } else {
      const enc = this.get(d.get('Encoding'));
      const base = enc instanceof Name ? enc.n : str(enc instanceof Map ? enc.get('BaseEncoding') : undefined);
      const chars: Array<string | null> = [...(base === 'MacRomanEncoding' ? MAC_ROMAN : WIN_ANSI)];
      const diff = enc instanceof Map ? this.get(enc.get('Differences')) : null;
      if (Array.isArray(diff)) {
        let c = 0;
        for (const x of diff.map((y) => this.get(y))) {
          if (typeof x === 'number') c = x;
          else if (x instanceof Name) chars[c++] = glyphText(x.n);
        }
      }
      const name = str(d.get('BaseFont'));
      const widths = this.nums(d.get('Widths'));
      const first = Number(this.get(d.get('FirstChar')) ?? 0);
      const std = /Courier/i.test(name) ? COURIER : /Bold/i.test(name) ? HELVETICA_BOLD : HELVETICA;
      const scale = str(d.get('Subtype')) === 'Type3' ? Math.abs(this.nums(d.get('FontMatrix'))[0] || 0.001) : 0.001;
      const missing = Number(this.get(this.dict(d.get('FontDescriptor')).get('MissingWidth')) ?? 0);
      font = { wide: false, width: (c) => (widths.length ? (widths[c - first] ?? missing) * scale : std[c] / 1000), text: (c) => uni?.get(c) ?? chars[c] ?? null };
    }
    this.fonts.set(key, font);
    return font;
  }

  pageText(page: Dict): string {
    const c = this.get(page.get('Contents'));
    const parts = (Array.isArray(c) ? c.map((x) => this.get(x)) : [c]).filter((x) => x instanceof Stream);
    const pieces: Piece[] = [];
    this.run(parts.map((s) => this.data(s).toString('latin1')).join('\n'), this.dict(page.get('Resources')), [1, 0, 0, 1, 0, 0], pieces, 0);
    return layout(pieces);
  }

  /** Filled-in form fields and written comments: they are not part of the page's own text. */
  pageExtras(page: Dict): string[] {
    const list = this.get(page.get('Annots'));
    if (!Array.isArray(list) || this.locked) return [];
    const say = (o: Obj | undefined): string => {
      const v = this.get(o);
      if (v instanceof Name) return v.n;
      if (Array.isArray(v)) return v.map(say).filter(Boolean).join(', ');
      if (!(v instanceof Str)) return '';
      if (v.s.startsWith('\xfe\xff')) return Buffer.from(v.s.slice(2, 2 + ((v.s.length - 2) & ~1)), 'latin1').swap16().toString('utf16le');
      return v.s.startsWith('\xef\xbb\xbf') ? Buffer.from(v.s.slice(3), 'latin1').toString('utf8') : v.s;
    };
    const out: string[] = [];
    for (const item of list.slice(0, 5000)) {
      const d = this.dict(item);
      const type = say(d.get('Subtype'));
      if (type === 'Widget') {
        // A field can be split over several levels; the value and the name may sit above.
        const up = (key: string): Obj | undefined => {
          let x = d;
          for (let i = 0; i < 20 && x.size; i++, x = this.dict(x.get('Parent'))) if (x.has(key)) return x.get(key);
          return undefined;
        };
        const kind = say(up('FT'));
        const name = say(up('TU')) || say(up('T')) || 'field';
        if (kind === 'Btn') {
          const state = say(d.get('AS'));
          if (state) out.push(`[${state === 'Off' ? ' ' : 'x'}] ${name}${state === 'Off' || /^(yes|on|1)$/i.test(state) ? '' : ` = ${state}`}`);
        } else {
          const value = say(up('V')).trim();
          if (value) out.push(`${name}: ${value}`);
        }
      } else if (type !== 'Link' && type !== 'Popup') {
        const note = say(d.get('Contents')).trim();
        if (note) out.push(`${type === 'FreeText' ? 'text box' : 'comment'}: ${note}`);
      }
    }
    return [...new Set(out)];
  }

  hasAnnotations(page: Dict): boolean {
    const list = this.get(page.get('Annots'));
    return Array.isArray(list) && list.some((x) => ['Widget', 'FreeText', 'Text'].includes((this.get(this.dict(x).get('Subtype')) as Name | null)?.n ?? ''));
  }

  private run(src: string, res: Dict, ctm: Matrix, out: Piece[], depth: number): void {
    const lex = new Lexer(src);
    const fonts = this.dict(res.get('Font'));
    const forms = this.dict(res.get('XObject'));
    interface State { ctm: Matrix; font: Font | null; size: number; tc: number; tw: number; tz: number; tl: number; rise: number }
    let st: State = { ctm, font: null, size: 1, tc: 0, tw: 0, tz: 1, tl: 0, rise: 0 };
    const stack: State[] = [];
    let tm: Matrix = [1, 0, 0, 1, 0, 0];
    let tlm = tm;
    let a: Obj[] = [];
    let actual: string | null = null;
    const marks: Array<string | null> = [];
    const n = (i: number): number => (typeof a[i] === 'number' ? (a[i] as number) : 0);
    const move = (x: number, y: number): void => {
      tlm = mul([1, 0, 0, 1, x, y], tlm);
      tm = tlm;
    };
    const show = (o: Obj | undefined): void => {
      const { font } = st;
      if (!(o instanceof Str) || !font) return;
      const units: string[] = [];
      const begin = tm;
      for (let i = 0; i < o.s.length; i += font.wide ? 2 : 1) {
        const code = font.wide ? o.s.charCodeAt(i) * 256 + (o.s.charCodeAt(i + 1) || 0) : o.s.charCodeAt(i);
        const t = actual === null ? font.text(code) : '';
        if (t === null) {
          this.undecoded++;
          units.push('\ufffd');
        } else units.push(t);
        tm = mul([1, 0, 0, 1, (font.width(code) * st.size + st.tc + (code === 32 && !font.wide ? st.tw : 0)) * st.tz, 0], tm);
      }
      if (actual) {
        // The file states the text of this span: letters joined into one shape, for example.
        units.unshift(actual);
        actual = '';
      }
      const from = mul([1, 0, 0, 1, 0, st.rise], mul(begin, st.ctm));
      const to = mul([1, 0, 0, 1, 0, st.rise], mul(tm, st.ctm));
      const len = Math.hypot(from[0], from[1]) || 1;
      const ux = from[0] / len;
      const uy = from[1] / len;
      out.push({ units, start: from[4] * ux + from[5] * uy, end: to[4] * ux + to[5] * uy, line: from[5] * ux - from[4] * uy, size: Math.abs(st.size) * (Math.hypot(from[2], from[3]) || 1) || 1, dir: Math.round((Math.atan2(uy, ux) * 180) / Math.PI) });
    };
    for (let v = lex.next(); v !== undefined; v = lex.next()) {
      if (!(v instanceof Op)) {
        a.push(v);
        continue;
      }
      switch (v.op) {
        case 'q': if (stack.length < 500) stack.push({ ...st }); break;
        case 'Q': st = stack.pop() ?? st; break;
        case 'cm': st.ctm = mul([n(0), n(1), n(2), n(3), n(4), n(5)], st.ctm); break;
        case 'BT': tm = tlm = [1, 0, 0, 1, 0, 0]; break;
        case 'Tf': {
          const f = a[0] instanceof Name ? fonts.get(a[0].n) : undefined;
          st.font = this.font(f);
          st.size = n(1);
          break;
        }
        case 'Tc': st.tc = n(0); break;
        case 'Tw': st.tw = n(0); break;
        case 'Tz': st.tz = n(0) / 100; break;
        case 'TL': st.tl = n(0); break;
        case 'Ts': st.rise = n(0); break;
        case 'Td': move(n(0), n(1)); break;
        case 'TD': st.tl = -n(1); move(n(0), n(1)); break;
        case 'Tm': tm = tlm = [n(0), n(1), n(2), n(3), n(4), n(5)]; break;
        case 'T*': move(0, -st.tl); break;
        case 'Tj': show(a[0]); break;
        case "'": move(0, -st.tl); show(a[0]); break;
        case '"': st.tw = n(0); st.tc = n(1); move(0, -st.tl); show(a[2]); break;
        case 'TJ':
          for (const x of Array.isArray(a[0]) ? a[0] : []) {
            if (typeof x === 'number') tm = mul([1, 0, 0, 1, (-x / 1000) * st.size * st.tz, 0], tm);
            else show(x);
          }
          break;
        case 'Do': {
          const f = a[0] instanceof Name ? this.get(forms.get(a[0].n)) : null;
          if (f instanceof Stream && (this.get(f.dict.get('Subtype')) as Name | null)?.n === 'Form' && depth < 12) {
            const m = this.nums(f.dict.get('Matrix'));
            this.run(this.data(f).toString('latin1'), f.dict.has('Resources') ? this.dict(f.dict.get('Resources')) : res, m.length === 6 ? mul(m as Matrix, st.ctm) : st.ctm, out, depth + 1);
          }
          break;
        }
        case 'BMC': marks.push(actual); break;
        case 'BDC': {
          marks.push(actual);
          const p = a[1] instanceof Name ? this.get(this.dict(res.get('Properties')).get(a[1].n)) : a[1];
          const t = p instanceof Map ? this.get(p.get('ActualText')) : null;
          if (t instanceof Str && actual === null) actual = t.s.startsWith('\xfe\xff') ? Buffer.from(t.s.slice(2, 2 + ((t.s.length - 2) & ~1)), 'latin1').swap16().toString('utf16le') : t.s;
          break;
        }
        case 'EMC': actual = marks.pop() ?? null; break;
        case 'ID': {
          // Inline image data: skip to the EI that stands alone.
          const re = /[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/g;
          re.lastIndex = lex.p;
          lex.p = re.exec(src) ? re.lastIndex : src.length;
          break;
        }
      }
      a = [];
    }
  }
}

/** Put pieces of text back into lines, in the order the file draws them. */
const RTL = /^[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u200f]+$/;

/** Glyphs run left to right on the page; Hebrew and Arabic stretches are turned back into reading order. */
function reading(units: string[]): string {
  if (!units.some((u) => RTL.test(u))) return units.join('');
  const out: string[] = [];
  for (let i = 0; i < units.length; ) {
    let end = i;
    for (let j = i; j < units.length && (RTL.test(units[j]) || /^\s*$/.test(units[j])); j++) if (RTL.test(units[j])) end = j + 1;
    if (RTL.test(units[i])) {
      out.push(...units.slice(i, end).reverse().map((u) => u.normalize('NFKC')));
      i = end;
    } else out.push(units[i++]);
  }
  return out.join('');
}

/** Scripts whose joined letters are often drawn with wide gaps (Indic, Thai, Khmer, Burmese …). */
const JOINED = /[\u0900-\u109f\u1780-\u17ff]/;

function layout(pieces: Piece[]): string {
  const spaced = pieces.some((p) => p.units.some((u) => /^\s+$/.test(u)));
  let done = '';
  let line: string[] = [];
  const endsBlank = (): boolean => /\s$/.test(line.findLast((u) => u) ?? done);
  let last: Piece | null = null as Piece | null;
  for (const p of pieces) {
    const first = p.units.find((u) => u);
    if (first === undefined) {
      // Shapes without text still take up room.
      if (last && last.dir === p.dir && Math.abs(last.line - p.line) < 0.5 * p.size) last = { ...last, end: Math.max(last.end, p.end) };
      continue;
    }
    if (last) {
      const size = Math.max(last.size, p.size);
      const down = last.line - p.line;
      if (last.dir !== p.dir || Math.abs(down) > 0.5 * size) {
        done = (done + reading(line)).trimEnd() + (last.dir !== p.dir || down > 1.9 * size || down < -size ? '\n\n' : '\n');
        line = [];
      } else {
        const gap = p.start - last.end;
        if ((gap > 1.5 * size || gap < -size) && !endsBlank()) line.push('  ');
        // Where the page draws real spaces, a gap between joined letters is not one.
        else if (gap > (spaced && JOINED.test(first) && JOINED.test(line.findLast((u) => u) ?? '') ? 0.9 : 0.17) * size && !endsBlank() && !/^\s/.test(first)) line.push(' ');
      }
    }
    for (const u of p.units) line.push(u);
    last = p;
  }
  return (done + reading(line)).replace(/[\0-\x08\x0b\x0c\x0e-\x1f]/g, '').replace(/\u00ad/g, '-').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** "1-3,7" -> page numbers within 1..total. */
export function parsePages(spec: string | undefined, total: number): number[] {
  if (!spec?.trim()) return Array.from({ length: total }, (_, i) => i + 1);
  const out = new Set<number>();
  for (const part of spec.split(',')) {
    const m = /^\s*(\d+)\s*(?:(-)\s*(\d*)\s*)?$/.exec(part);
    if (!m) throw new Error(`pages must look like "1-3,7", not "${spec}"`);
    const to = m[2] ? (m[3] ? Number(m[3]) : total) : Number(m[1]);
    for (let p = Math.max(1, Number(m[1])); p <= Math.min(total, to); p++) out.add(p);
  }
  if (!out.size) throw new Error(`no such page: the document has ${total} page(s)`);
  return [...out].sort((x, y) => x - y);
}

export interface PdfText {
  /** `extras`: form values and comments. */
  pages: Array<{ n: number; text: string; extras?: string[] }>;
  notes: string[];
  total: number;
  /** For a locked file: an unlocked copy. */
  plain?: () => Buffer;
}

export function loadPdf(buf: Buffer, pages?: string, password?: string): PdfText {
  const src = buf.toString('latin1');
  if (!src.slice(0, 1024).includes('%PDF-')) throw new Error('not a PDF file');
  const pdf = new Pdf(src, password);
  const all = pdf.pages();
  if (!all.length) throw new Error('no pages found; the PDF is damaged');
  const notes: string[] = [];
  const out: PdfText['pages'] = [];
  const cutPages: number[] = [];
  if (pdf.cut) notes.push('the file is damaged or cut off; text may be missing on any page');
  let hidden = false;
  for (const n of parsePages(pages, all.length)) {
    let text = '';
    let extras: string[] = [];
    pdf.cut = false;
    try {
      text = pdf.pageText(all[n - 1]);
      extras = pdf.pageExtras(all[n - 1]);
      hidden ||= pdf.locked && pdf.hasAnnotations(all[n - 1]);
    } catch (e) {
      notes.push(`page ${n} could not be read: ${(e as Error).message}`);
      continue;
    }
    if (pdf.cut) cutPages.push(n);
    out.push(extras.length ? { n, text, extras } : { n, text });
  }
  if (cutPages.length) notes.push(`page(s) ${cutPages.join(', ')}: the content is damaged and stops early, so text is missing there`);
  if (hidden) notes.push('form fields and comments of a password-protected file are not shown');
  if (pdf.undecoded) notes.push(`${pdf.undecoded} character(s) shown as \ufffd: the PDF does not say which letters they are`);
  return { pages: out, notes, total: all.length, plain: pdf.locked ? () => pdf.plain() : undefined };
}

export function renderPdf(p: PdfText): { text: string; notes: string[] } {
  const empty = p.pages.filter((x) => !x.text && !x.extras).map((x) => x.n);
  const notes = empty.length ? [...p.notes, `no text on page(s) ${empty.join(', ')}: blank, or scanned images`] : p.notes;
  return { text: p.pages.map((x) => `--- page ${x.n} of ${p.total} ---\n${[x.text, x.extras ? `Form fields and comments:\n${x.extras.map((s) => `- ${s}`).join('\n')}` : ''].filter(Boolean).join('\n\n')}`).join('\n\n'), notes };
}

export function readPdf(buf: Buffer, pages?: string, password?: string): { text: string; notes: string[]; total: number } {
  const p = loadPdf(buf, pages, password);
  return { ...renderPdf(p), total: p.total };
}
