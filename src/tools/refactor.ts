/**
 * move_code and rename_code: change a top-level name of a JavaScript or TypeScript module and every file that imports
 * it, in one step. There is no parser here, only a scanner that knows strings, comments and brackets. So whatever it
 * cannot place with certainty (a local variable of the same name, CommonJS, JSX) is refused, and nothing is written.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { summarizeDiff } from '../diff.ts';
import { projectFiles, resolveImport } from '../small.ts';
import { resolveInside } from './fs-tools.ts';
import { ToolError, type ToolDef, type ToolPreview, type ToolRuntime } from './types.ts';

/** `null` stands for a file that does not exist. */
export interface FileChange {
  rel: string;
  before: string | null;
  after: string | null;
}

const lf = (s: string): string => s.replace(/\r\n/g, '\n');

export function previewChanges(title: string, changes: FileChange[]): ToolPreview {
  const files = changes.map((c): ToolPreview => {
    const summary = summarizeDiff(lf(c.before ?? ''), lf(c.after ?? ''), 2);
    const extra = Math.max(0, summary.rows.length - 80);
    return { kind: 'diff', title: `${c.rel}${c.after === null ? ' (removed)' : ''}`, path: c.rel, summary: { ...summary, rows: summary.rows.slice(0, 80) }, truncated: extra, isNewFile: c.before === null };
  });
  return { kind: 'diff', title, files };
}

/** Writes all files, or none: when one fails, those already written are put back. */
export function applyChanges(changes: FileChange[], rt: ToolRuntime): void {
  const put = (abs: string, text: string | null): void => {
    if (text === null) return fs.rmSync(abs, { force: true });
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text, 'utf8');
  };
  const done: FileChange[] = [];
  try {
    for (const c of changes) {
      const abs = resolveInside(rt.cwd, c.rel);
      done.push(c);
      put(abs, c.after);
    }
  } catch (e) {
    for (const c of done) {
      try {
        put(resolveInside(rt.cwd, c.rel), c.before);
      } catch {
        // the first error is the one to report
      }
    }
    throw new ToolError(`Nothing was changed: ${(e as Error).message}`);
  }
  for (const c of changes) rt.onFileEdited?.(resolveInside(rt.cwd, c.rel), c.before, c.after ?? '');
}

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

const CODE = /\.[mc]?[jt]sx?$/i;
const REGEX_AFTER = /(^$|[(,=:[!&|?{};+\-*%~^<>]|(?<![\w$.])(return|typeof|case|in|of|delete|void|throw|new|else|do|await|yield))$/;

/** The text with comments, strings and regular expressions blanked out, at the same positions. Null when they do not add up. */
export function maskCode(text: string): string | null {
  const out = text.split('');
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  const braces: number[] = []; // for each open template expression, the depth of { inside it
  let i = 0;
  let last = ''; // the last characters of code, to tell a regular expression from a division
  const template = (from: number): boolean => {
    let k = from;
    for (; k < text.length; k++) {
      if (text[k] === '\\') k++;
      else if (text[k] === '`') {
        blank(from, k + 1);
        i = k + 1;
        last = 'x';
        return true;
      } else if (text[k] === '$' && text[k + 1] === '{') {
        blank(from, k + 1); // the { stays, so that brackets match
        braces.push(0);
        i = k + 2;
        last = '{';
        return true;
      }
    }
    return false;
  };
  if (text.startsWith('#!')) {
    i = text.indexOf('\n') < 0 ? text.length : text.indexOf('\n');
    blank(0, i);
  }
  while (i < text.length) {
    const c = text[i];
    const two = text.slice(i, i + 2);
    if (two === '//') {
      const end = text.indexOf('\n', i);
      blank(i, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end;
    } else if (two === '/*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return null;
      blank(i, end + 2);
      i = end + 2;
    } else if (c === '"' || c === "'") {
      let k = i + 1;
      while (k < text.length && text[k] !== c && text[k] !== '\n') k += text[k] === '\\' ? 2 : 1;
      if (text[k] !== c) return null;
      blank(i, k + 1);
      i = k + 1;
      last = 'x';
    } else if (c === '`') {
      blank(i, i + 1);
      if (!template(i + 1)) return null;
    } else if (c === '/' && REGEX_AFTER.test(last.trimEnd())) {
      let k = i + 1;
      let set = false;
      for (; k < text.length && text[k] !== '\n' && (set || text[k] !== '/'); k++) {
        if (text[k] === '\\') k++;
        else if (text[k] === '[') set = true;
        else if (text[k] === ']') set = false;
      }
      if (text[k] !== '/') return null;
      k++;
      while (/[a-z]/i.test(text[k] ?? '')) k++;
      blank(i, k);
      i = k;
      last = 'x';
    } else if (c === '}' && braces.length && braces.at(-1) === 0) {
      braces.pop();
      if (!template(i + 1)) return null;
    } else {
      if (braces.length && c === '{') braces[braces.length - 1]++;
      if (braces.length && c === '}') braces[braces.length - 1]--;
      last = (last + (/\s/.test(c) ? ' ' : c)).slice(-14);
      i++;
    }
  }
  return braces.length ? null : out.join('');
}

interface Spec {
  name: string;
  alias: string;
  type: boolean;
}

/** An import, or an export { … } / export … from. */
interface Link {
  kind: 'import' | 'export';
  start: number;
  end: number;
  type: boolean;
  def: string;
  /** import * as ns, export * (then '*'), export * as ns */
  ns: string;
  named: Spec[] | null;
  from: string;
  file: string | null;
  quote: string;
  semi: boolean;
}

interface Decl {
  names: string[];
  kind: string;
  /** With the comment directly above it. */
  start: number;
  at: number;
  end: number;
  exported: boolean;
  isDefault: boolean;
}

const IMPORT = /import\s+(type\s+(?!from\b))?(?:([\w$]+)\s*(?:,\s*|(?=from\b)))?(?:\*\s*as\s+([\w$]+)\s*|\{([^}]*)\}\s*)?from\s*(['"])([^'"\n]+)\5[^\S\n]*(;?)/y;
const EXPORT = /export\s+(type\s+(?=[{*]))?(?:\*(?:\s*as\s+([\w$]+))?|\{([^}]*)\})(?:\s*from\s*(['"])([^'"\n]+)\4)?[^\S\n]*(;?)/y;
const DECL = /^[ \t]*(export\s+)?(default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\b\s*\*?|class\b|const\s+enum\b|const\b|let\b|var\b|interface\b|type\b|enum\b)\s*([\w$]+|[{[])/gm;

function parseSpecs(text: string): Spec[] {
  if (/\/[/*]/.test(text)) throw new ToolError('There is a comment inside an import or export list; change this by hand with edit_file.');
  return text.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const type = /^type\s+(?!as\b)/.test(s);
    const [name, alias] = s.replace(/^type\s+(?!as\b)/, '').split(/\s+as\s+/);
    return { name, alias: alias ?? name, type };
  });
}

class Module {
  readonly rel: string;
  readonly raw: string;
  readonly text: string;
  readonly mask: string;
  /** For each position, the innermost open bracket around it, or -1. */
  private readonly around: Int32Array;
  private readonly close = new Map<number, number>();
  readonly links: Link[] = [];
  readonly decls: Decl[] = [];
  private edits: Array<{ start: number; end: number; text: string }> = [];

  constructor(cwd: string, rel: string, raw: string) {
    this.rel = rel;
    this.raw = raw;
    this.text = lf(raw).replace(/^\uFEFF/, '');
    if (/x$/i.test(rel)) throw new ToolError(`${rel} holds JSX, which this tool cannot change safely. Use edit_file and write_file.`);
    const mask = maskCode(this.text);
    if (mask === null) throw new ToolError(`${rel} could not be read with certainty. Use edit_file and write_file.`);
    this.mask = mask;
    this.around = new Int32Array(mask.length + 1).fill(-1);
    const open: number[] = [];
    for (let i = 0; i < mask.length; i++) {
      if (')]}'.includes(mask[i])) {
        const o = open.pop();
        if (o === undefined || '([{'.indexOf(mask[o]) !== ')]}'.indexOf(mask[i])) throw new ToolError(`The brackets in ${rel} do not match. Fix the file first.`);
        this.close.set(o, i);
      }
      this.around[i] = open.at(-1) ?? -1;
      if ('([{'.includes(mask[i])) open.push(i);
    }
    if (open.length) throw new ToolError(`The brackets in ${rel} do not match. Fix the file first.`);
    if (/\bmodule\s*\.\s*exports\b|(?<![\w$.])(exports\s*\.|require\s*\()/.test(mask)) throw new ToolError(`${rel} uses require or module.exports; this tool only knows import and export. Use edit_file and write_file.`);
    this.readLinks(cwd);
    this.readDecls();
  }

  private readLinks(cwd: string): void {
    for (const m of this.mask.matchAll(/^[ \t]*(import|export)\b/gm)) {
      const start = m.index + m[0].length - m[1].length;
      if (this.around[start] !== -1) continue;
      const re = m[1] === 'import' ? IMPORT : EXPORT;
      re.lastIndex = start;
      const x = re.exec(this.text);
      if (!x) continue;
      const end = start + x[0].length;
      const link = m[1] === 'import'
        ? { type: !!x[1], def: x[2] ?? '', ns: x[3] ?? '', named: x[4] === undefined ? null : parseSpecs(x[4]), quote: x[5], from: x[6], semi: !!x[7] }
        : { type: !!x[1], def: '', ns: x[3] === undefined ? (x[2] ?? '*') : '', named: x[3] === undefined ? null : parseSpecs(x[3]), quote: x[4] ?? "'", from: x[5] ?? '', semi: !!x[6] };
      this.links.push({ kind: m[1] as Link['kind'], start, end, ...link, file: link.from.startsWith('.') ? resolveImport(cwd, this.rel, link.from) : null });
    }
  }

  private skip(i: number): number {
    while (i < this.mask.length && /\s/.test(this.mask[i])) i++;
    return i;
  }

  /** The end of a declaration, or -1. */
  private declEnd(kind: string, from: number): number {
    const m = this.mask;
    let i = from;
    if (/^(function|class|interface|enum|const enum)/.test(kind)) {
      if (kind.startsWith('function')) {
        i = m.indexOf('(', i);
        if (i < 0) return -1;
        i = this.close.get(i)! + 1;
      }
      for (; i < m.length; i++) {
        if (m[i] === ';') return -1;
        if (m[i] === '{') {
          const c = this.close.get(i)!;
          // A return type may hold braces too; only the body ends the line.
          if (!kind.startsWith('function') || /^[^\S\n]*(\n|;|$)/.test(m.slice(c + 1))) return c + 1;
          i = c;
        } else if (m[i] === '(' || m[i] === '[') i = this.close.get(i)!;
      }
      return -1;
    }
    for (; i < m.length; i++) {
      if ('([{'.includes(m[i])) i = this.close.get(i)!;
      else if (m[i] === ';') return i + 1;
      else if (m[i] === '\n') {
        const next = m.slice(this.skip(i));
        const before = m.slice(from, i).trimEnd();
        if (!/([=,+\-*/%&|^?:<>(.!~]|\b(typeof|new|await|extends|in|of|keyof))$/.test(before) && /^($|[\w$@}])/.test(next) && !/^(in|instanceof|extends|as|satisfies)\b/.test(next)) return from + before.length;
      }
    }
    return from + m.slice(from).trimEnd().length;
  }

  private readDecls(): void {
    for (const m of this.mask.matchAll(DECL)) {
      const at = m.index + (/^[ \t]*/.exec(m[0])![0].length);
      if (this.around[at] !== -1 || this.links.some((l) => at >= l.start && at < l.end)) continue;
      const kind = m[3].replace(/\s+/g, ' ').trim();
      const nameAt = m.index + m[0].length - m[4].length;
      const pattern = /[{[]/.test(m[4]);
      if (kind === 'type' && !/^\s*[=<]/.test(this.mask.slice(nameAt + m[4].length))) continue; // a variable called type
      const end = this.declEnd(kind, pattern ? nameAt : nameAt + m[4].length);
      if (end < 0) continue;
      const names = pattern ? [...this.mask.slice(nameAt, this.close.get(nameAt)).matchAll(/([\w$]+)(?=\s*[,}\]=]|\s*$)/g)].map((x) => x[1]) : [m[4]];
      if (/^(const|let|var)$/.test(kind)) {
        for (let i = nameAt + (pattern ? 0 : m[4].length); i < end; i++) {
          if ('([{'.includes(this.mask[i])) i = this.close.get(i)!;
          else if (this.mask[i] === ',') {
            const x = /^,\s*([\w$]+)\s*(=[^=>]|:|,|;|$)/.exec(this.mask.slice(i, end));
            if (x) names.push(x[1]);
          }
        }
      }
      // Comment lines directly above belong to it, except notes to tools and the first line of a script.
      let start = this.mask.lastIndexOf('\n', at - 1) + 1;
      while (start > 0) {
        const prev = this.text.lastIndexOf('\n', start - 2) + 1;
        const line = this.text.slice(prev, start - 1);
        if (!line.trim() || this.mask.slice(prev, start - 1).trim() || /^#!|@ts-|eslint/.test(line)) break;
        start = prev;
      }
      this.decls.push({ names, kind, start, at, end, exported: !!m[1], isDefault: !!m[2] });
    }
  }

  decl(name: string): Decl {
    const found = this.decls.filter((d) => d.names.includes(name));
    if (found.length === 1) return found[0];
    if (found.length) throw new ToolError(`${name} is declared ${found.length} times in ${this.rel}. Use edit_file.`);
    const names = this.decls.flatMap((d) => d.names).slice(0, 30);
    throw new ToolError(`${this.rel} has no top-level function, class, constant or type called ${name}. It has: ${names.join(', ') || 'none'}.`);
  }

  isExported(name: string): boolean {
    return this.decls.some((d) => d.exported && d.names.includes(name)) || this.links.some((l) => l.kind === 'export' && !l.from && l.named?.some((s) => s.name === name));
  }

  private line(at: number): number {
    return this.text.slice(0, at).split('\n').length;
  }

  private isParams(open: number): boolean {
    if (this.mask[open] !== '(') return false;
    const word = /([\w$]+)\s*$/.exec(this.mask.slice(Math.max(0, open - 60), open))?.[1] ?? '';
    return !/^(if|while|for|switch|with)$/.test(word) && /^\s*(=>|\{|:)/.test(this.mask.slice(this.close.get(open)! + 1));
  }

  /** What the name at this place is: a use of the top-level name, a property, { name } in an object, or a local variable. */
  private role(at: number, name: string): 'ref' | 'prop' | 'short' | 'local' | 'unsure' {
    const m = this.mask;
    const before = m.slice(Math.max(0, at - 200), at).trimEnd();
    const after = m.slice(at + name.length, at + name.length + 200).trimStart();
    const prev = before.at(-1) ?? '';
    const open = this.around[at];
    const kind = open < 0 ? '' : m[open];
    if (prev === '#' || (prev === '.' && !before.endsWith('...'))) return 'prop';
    if (/\b(const|let|var|class|interface|enum|type)$|\bfunction\s*\*?$/.test(before)) return 'local';
    if (/^=>/.test(after) || (/\bcatch\s*\($/.test(before))) return 'local';
    if (open >= 0 && this.isParams(open) && /(^|[(,]|\.\.\.)$/.test(before)) return 'local';
    if (kind === '{') {
      const head = m.slice(Math.max(0, open - 300), open);
      const lineStart = m.slice(m.lastIndexOf('\n', at - 1) + 1, at);
      const inClass = /\b(class|interface)\b[^;{}()]*$/.test(head);
      const member = /^\s*[{,;]?\s*((static|async|get|set|readonly|public|private|protected|override|\*)\s*)*$/.test(lineStart) || /[{;,}]$/.test(before);
      if (inClass && member && /^[=(;:?!<]/.test(after)) return 'prop';
      if (/[{,]$/.test(before) && /^\??\s*:/.test(after)) return 'prop';
      if (/^\(/.test(after)) {
        const paren = m.indexOf('(', at);
        if (/^\s*\{/.test(m.slice(this.close.get(paren)! + 1)) && /([{,}]|\b(async|get|set|static)|\*)$/.test(before)) return 'prop';
      }
      if (/[{,]$/.test(before) && /^([,}]|=[^=>])/.test(after)) {
        const outer = this.around[open];
        const binds = /\b(const|let|var)\s*$/.test(head) || /^\s*=(?![=>])/.test(m.slice(this.close.get(open)! + 1)) || (outer >= 0 && (this.isParams(outer) || /[{[]/.test(m[outer]) && /\b(const|let|var)\s*$/.test(m.slice(Math.max(0, outer - 20), outer))));
        if (binds) return 'local';
        return /(=>|\)|\b(else|do|try|finally))\s*$/.test(head) || /^=/.test(after) ? 'unsure' : 'short';
      }
    }
    if (kind === '[' && /[[,]$/.test(before) && (/\b(const|let|var)\s*$/.test(m.slice(Math.max(0, open - 20), open)) || (/^\s*=(?![=>])/.test(m.slice(this.close.get(open)! + 1)) && !/[\w$)\]]\s*$/.test(m.slice(Math.max(0, open - 20), open))))) return 'local';
    if (prev === ',' && kind !== '(' && kind !== '[' && /^(=[^=>]|[,;]|:)/.test(after) && /(^|[;{}\n])\s*(export\s+)?(let|const|var)\b[^;{}]*$/.test(before)) return 'local';
    return 'ref';
  }

  /** Every place outside import and export lists where the name is used, without properties of the same name. */
  uses(name: string, ranges?: Array<{ start: number; end: number }>): Array<{ at: number; role: 'ref' | 'short' | 'local' | 'unsure' }> {
    const own = this.decls.filter((d) => d.names.includes(name));
    const out: Array<{ at: number; role: 'ref' | 'short' | 'local' | 'unsure' }> = [];
    for (const m of this.mask.matchAll(new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g'))) {
      const at = m.index;
      if (this.links.some((l) => at >= l.start && at < l.end)) continue;
      if (ranges && !ranges.some((r) => at >= r.start && at < r.end)) continue;
      const role = this.role(at, name);
      if (role === 'prop') continue;
      const declares = role === 'local' && this.around[at] === -1 && own.some((d) => at >= d.at && at < d.end);
      out.push({ at, role: declares ? 'ref' : role });
    }
    return out;
  }

  /** Refuses names that also stand for something local, because then a use cannot be told apart. */
  sureUses(name: string): Array<{ at: number; role: string }> {
    const uses = this.uses(name);
    const bad = uses.find((u) => u.role === 'local' || u.role === 'unsure');
    if (bad) throw new ToolError(`${this.rel} also uses ${name} for something local (line ${this.line(bad.at)}), so nothing was changed. Use edit_file for this.`);
    return uses;
  }

  assigned(name: string, ranges?: Array<{ start: number; end: number }>): boolean {
    const own = this.decls.find((d) => d.names.includes(name));
    if (own && /^(type|interface)$/.test(own.kind)) return false;
    return this.uses(name, ranges).some((u) => {
      if (own && u.at >= own.at && this.mask.slice(own.at, u.at).match(/^(export\s+)?(let|const|var)\s*$/)) return false;
      return /^\s*(=(?![=>])|(\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])=|\+\+|--)/.test(this.mask.slice(u.at + name.length)) || /(\+\+|--)\s*$/.test(this.mask.slice(0, u.at));
    });
  }

  names(ranges: Array<{ start: number; end: number }>): Set<string> {
    const found = new Set<string>();
    for (const r of ranges) for (const m of this.mask.slice(r.start, r.end).matchAll(/(?<![\w$#])[A-Za-z_$][\w$]*/g)) found.add(m[0]);
    return new Set([...found].filter((n) => this.uses(n, ranges).length));
  }

  edit(start: number, end: number, text: string): void {
    this.edits.push({ start, end, text });
  }

  cut(start: number, end: number): void {
    let to = end;
    while (to < this.text.length && this.text[to] !== '\n' && !this.mask[to].trim()) to++; // a comment on the same line
    while (this.text[to] === '\n') to++;
    const atEnd = to >= this.text.length;
    this.edit(atEnd ? this.text.slice(0, start).trimEnd().length : start, to, atEnd && start > 0 ? '\n' : '');
  }

  /** Rewrites a changed import or export; an empty one goes. */
  relink(l: Link): void {
    if (!l.def && !l.ns && !l.named?.length) {
      let to = l.end;
      if (this.text[to] === '\n') to++;
      return this.edit(l.start, to, '');
    }
    this.edit(l.start, l.end, renderLink(l));
  }

  result(): string {
    let text = this.text;
    for (const e of [...this.edits].sort((a, b) => b.start - a.start || b.end - a.end)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
    return restoreForm(text, this.raw);
  }

  get changed(): boolean {
    return this.edits.length > 0;
  }
}

/** Line endings and byte order mark as in the file that `like` came from. */
function restoreForm(text: string, like: string): string {
  return (like.startsWith('\uFEFF') ? '\uFEFF' : '') + (/\r\n/.test(like) ? text.replace(/\n/g, '\r\n') : text);
}

function renderLink(l: Omit<Link, 'start' | 'end' | 'file'>): string {
  const named = l.named?.length ? `{ ${l.named.map((s) => `${s.type && !l.type ? 'type ' : ''}${s.name}${s.alias === s.name ? '' : ` as ${s.alias}`}`).join(', ')} }` : '';
  const star = l.ns ? (l.kind === 'export' && l.ns === '*' ? '*' : `* as ${l.ns}`) : '';
  return `${l.kind} ${l.type ? 'type ' : ''}${[l.def, star, named].filter(Boolean).join(', ')}${l.from ? ` from ${l.quote}${l.from}${l.quote}` : ''}${l.semi ? ';' : ''}`;
}

// ---------------------------------------------------------------------------
// Project
// ---------------------------------------------------------------------------

const posix = (p: string): string => p.split(path.sep).join('/');

/**
 * Names that this file uses and other files export, but that it neither declares nor imports. `exported` gives the file for
 * each name. Empty for files that cannot be read with certainty, and for names that also stand for something local.
 */
export function missingImports(cwd: string, rel: string, text: string, exported: ReadonlyMap<string, string>): Array<{ name: string; from: string }> {
  let m: Module;
  try {
    m = new Module(cwd, rel, text);
  } catch {
    return [];
  }
  const known = new Set(m.decls.flatMap((d) => d.names));
  for (const l of m.links) if (l.kind === 'import') for (const n of [l.def, l.ns, ...(l.named ?? []).map((s) => s.alias)]) known.add(n);
  const out: Array<{ name: string; from: string }> = [];
  for (const [name, from] of exported) {
    if (known.has(name) || name in globalThis || !m.mask.includes(name)) continue;
    const uses = m.uses(name);
    // { name: string; } is a member of a type, not a use.
    const member = (at: number): boolean => /[{;,]$/.test(m.mask.slice(0, at).trimEnd()) && /^\s*\??\s*:/.test(m.mask.slice(at + name.length));
    if (uses.length && uses.every((u) => (u.role === 'ref' || u.role === 'short') && !member(u.at))) out.push({ name, from });
  }
  return out;
}

class Project {
  readonly cwd: string;
  private readonly files: string[];
  private readonly modules = new Map<string, Module>();
  /** Raw text of new files. */
  readonly created = new Map<string, string>();

  constructor(cwd: string) {
    this.cwd = cwd;
    const all = projectFiles(cwd, 5000);
    if (all.more) throw new ToolError('This project has too many files to find every use. Use edit_file and write_file.');
    this.files = all.files.filter((f) => CODE.test(f) && !/\.d\.[mc]?ts$/i.test(f));
  }

  path(input: string): string {
    const rel = posix(path.relative(this.cwd, resolveInside(this.cwd, input)));
    if (!CODE.test(rel) || /\.d\.[mc]?ts$/i.test(rel)) throw new ToolError(`${rel} is not a JavaScript or TypeScript file. This tool only changes those; use edit_file and write_file.`);
    return rel;
  }

  read(rel: string): string {
    const buf = fs.readFileSync(path.join(this.cwd, rel));
    const text = buf.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(buf)) throw new ToolError(`${rel} is not UTF-8 text.`);
    return text;
  }

  module(rel: string): Module {
    let m = this.modules.get(rel);
    if (!m) {
      let raw: string;
      try {
        raw = this.read(rel);
      } catch (e) {
        if (e instanceof ToolError) throw e;
        throw new ToolError(`File not found: ${rel}.`);
      }
      this.modules.set(rel, (m = new Module(this.cwd, rel, raw)));
    }
    return m;
  }

  /** The files that import from `target`. One that mentions the name but cannot be read stops the change. */
  users(target: string, name: string): Module[] {
    const out: Module[] = [];
    const base = path.posix.basename(target).replace(/\.[^.]+$/, '');
    for (const f of this.files) {
      if (f === target) continue;
      const text = this.read(f);
      const specs = [...text.matchAll(/['"](\.[^'"\n]*)['"]/g)].filter((m) => (m[1].includes(base) || base === 'index') && resolveImport(this.cwd, f, m[1]) === target);
      if (!specs.length) continue;
      const mentions = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(text);
      if (mentions && /\b(import|require)\s*\(\s*['"]\./.test(text) && specs.some((s) => /\b(import|require)\s*\(\s*$/.test(text.slice(0, s.index)))) throw new ToolError(`${f} loads ${target} with import() or require(), which this tool cannot follow. Use edit_file.`);
      if (mentions || /export\s*\*/.test(text)) out.push(this.module(f));
    }
    return out;
  }

  changes(): FileChange[] {
    const out = [...this.modules.values()].filter((m) => m.changed).map((m): FileChange => ({ rel: m.rel, before: m.raw, after: m.result() }));
    for (const [rel, text] of this.created) out.push({ rel, before: null, after: text });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepcode-check-'));
    try {
      for (const c of out.filter((x) => /\.m?js$/i.test(x.rel))) {
        const file = path.join(dir, 'check.mjs');
        fs.writeFileSync(file, c.after!);
        const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 10_000, windowsHide: true, env: { ...process.env, NODE_OPTIONS: '' } });
        if (r.status !== 0) throw new ToolError(`Nothing was changed, because ${c.rel} would no longer be valid JavaScript. Use edit_file and write_file.`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return out;
  }

  /** Other files in which the name still stands, such as documents or imports through an alias. */
  mentions(name: string, changed: FileChange[]): string[] {
    const word = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
    const done = new Set(changed.map((c) => c.rel));
    return projectFiles(this.cwd, 5000).files.filter((f) => !done.has(f) && (CODE.test(f) || /\.(md|json)$/i.test(f)) && word.test(fs.readFileSync(path.join(this.cwd, f), 'utf8'))).slice(0, 10);
  }
}

const RESERVED = /^(await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|false|finally|for|function|if|import|in|instanceof|let|new|null|return|static|super|switch|this|throw|true|try|typeof|var|void|while|with|yield|undefined|arguments|eval)$/;

function checkName(value: unknown, what: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(value) || RESERVED.test(value)) throw new ToolError(`${what} must be one plain name, such as parseDate.`);
  return value;
}

// ---------------------------------------------------------------------------
// rename_code
// ---------------------------------------------------------------------------

interface RenameArgs {
  path: string;
  name: string;
  new_name: string;
}

export function planRename(cwd: string, args: RenameArgs): { changes: FileChange[]; notes: string[] } {
  const name = checkName(args.name, 'name');
  const next = checkName(args.new_name, 'new_name');
  if (name === next) throw new ToolError('name and new_name are the same.');
  const project = new Project(cwd);
  const target = project.path(args.path);
  const home = project.module(target);
  const decl = home.decl(name);

  const within = (m: Module): void => {
    if (m.uses(next).length || m.decls.some((d) => d.names.includes(next)) || m.links.some((l) => l.kind === 'import' && (l.def === next || l.ns === next || l.named?.some((s) => s.alias === next)))) throw new ToolError(`${m.rel} already uses the name ${next}, so nothing was changed. Choose another name.`);
    for (const u of m.sureUses(name)) m.edit(u.at, u.at + name.length, u.role === 'short' ? `${name}: ${next}` : next);
    for (const l of m.links) {
      if (l.kind !== 'export' || l.from || !l.named?.some((s) => s.name === name)) continue;
      m.relink({ ...l, named: l.named.map((s) => (s.name === name ? { ...s, name: next, alias: s.alias === name ? next : s.alias } : s)) });
    }
  };
  within(home);
  if (home.isExported(name) && !decl.isDefault) {
    const providers = [target];
    const seen = new Set(providers);
    const renamed = new Set<string>([target]);
    while (providers.length) {
      const from = providers.shift()!;
      for (const m of project.users(from, name)) {
        for (const l of m.links.filter((x) => x.file === from)) {
          if (l.kind === 'export' && l.ns === '*' && !seen.has(m.rel)) {
            seen.add(m.rel);
            providers.push(m.rel);
          }
          if (l.kind === 'import' && l.ns) {
            for (const u of m.uses(l.ns)) {
              const x = new RegExp(`^\\s*\\??\\.\\s*(${name.replace(/\$/g, '\\$')})(?![\\w$])`).exec(m.mask.slice(u.at + l.ns.length));
              if (x) m.edit(u.at + l.ns.length + x[0].length - name.length, u.at + l.ns.length + x[0].length, next);
            }
          }
          const spec = l.named?.find((s) => s.name === name);
          if (!spec) continue;
          const plain = spec.alias === name;
          m.relink({ ...l, named: l.named!.map((s) => (s === spec ? { ...s, name: next, alias: plain ? next : s.alias } : s)) });
          if (!plain) continue;
          if (l.kind === 'export') {
            if (!seen.has(m.rel)) providers.push(m.rel);
            seen.add(m.rel);
          } else if (!renamed.has(m.rel)) {
            renamed.add(m.rel);
            within(m);
            // It may pass the name on in a list of its own.
            if (!seen.has(m.rel) && m.links.some((x) => x.kind === 'export' && !x.from && x.named?.some((s) => s.name === name && s.alias === name))) {
              seen.add(m.rel);
              providers.push(m.rel);
            }
          }
        }
      }
    }
  }
  const changes = project.changes();
  const left = project.mentions(name, changes);
  return { changes, notes: left.length ? [`${name} also appears in ${left.join(', ')}, which import nothing from here that was renamed. Check whether they mean the same thing.`] : [] };
}

// ---------------------------------------------------------------------------
// move_code
// ---------------------------------------------------------------------------

interface MoveArgs {
  name: string;
  from: string;
  to: string;
}

/** How `user` should write an import of `target`: with or without the file ending, as the project does. */
function specFor(user: string, target: string, samples: Module[]): string {
  let rel = path.posix.relative(path.posix.dirname(user), target);
  if (!rel.startsWith('.')) rel = `./${rel}`;
  const link = samples.flatMap((m) => m.links).find((l) => l.file);
  if (!link) return rel;
  if (!CODE.test(link.from)) return rel.replace(/\.(ts|js)$/i, '');
  return /\.[mc]?js$/i.test(link.from) && /\.[mc]?ts$/i.test(link.file!) ? rel.replace(/\.([mc]?)ts$/i, '.$1js') : rel;
}

export function planMove(cwd: string, args: MoveArgs): { changes: FileChange[]; notes: string[] } {
  const name = checkName(args.name, 'name');
  const project = new Project(cwd);
  const from = project.path(args.from);
  const to = project.path(args.to);
  if (from === to) throw new ToolError('from and to are the same file.');
  const source = project.module(from);
  const main = source.decl(name);
  if (main.names.length > 1) throw new ToolError(`${name} is declared together with ${main.names.filter((n) => n !== name).join(', ')}. Split the declaration first.`);
  if (main.isDefault) throw new ToolError(`${name} is the default export of ${from}. Use edit_file and write_file for this.`);
  const exists = fs.existsSync(path.join(cwd, to));
  // A new file takes its line endings from the old one.
  const target = exists ? project.module(to) : new Module(cwd, to, '');

  // Helpers that only the moved code uses go with it.
  const moved = new Set<Decl>([main]);
  for (let grown = true; grown; ) {
    grown = false;
    const used = source.names([...moved]);
    for (const d of source.decls) {
      if (moved.has(d) || d.isDefault || !d.names.some((n) => used.has(n)) || d.names.some((n) => source.isExported(n))) continue;
      const rest = source.decls.filter((x) => x !== d && !moved.has(x));
      const outside = d.names.some((n) => source.uses(n).some((u) => ![...moved, d].some((x) => u.at >= x.start && u.at < x.end)) || rest.some((x) => x.names.includes(n)));
      if (outside) continue;
      moved.add(d);
      grown = true;
    }
  }
  const ranges = [...moved].sort((a, b) => a.start - b.start);
  const names = ranges.flatMap((d) => d.names);
  const code = ranges.map((d) => source.mask.slice(d.start, d.end)).join('\n');
  if (/\bimport\s*(\.\s*meta|\()|\b__(dirname|filename)\b/.test(code)) throw new ToolError(`${name} depends on the place of its file (import.meta, import() or __dirname). Use edit_file and write_file.`);
  source.sureUses(name);
  const rest: Array<{ start: number; end: number }> = [];
  let at = 0;
  for (const r of [...ranges, { start: source.text.length, end: source.text.length }]) {
    rest.push({ start: at, end: r.start });
    at = r.end;
  }
  if (source.assigned(name, rest)) throw new ToolError(`${from} assigns a new value to ${name}, and an imported name cannot be assigned. Use edit_file and write_file.`);

  // What the moved code needs in its new file.
  const isType = (d: Decl): boolean => /^(interface|type)$/.test(d.kind);
  const need: Array<{ file: string | null; from: string; part: 'def' | 'ns' | 'named'; name: string; alias: string; type: boolean }> = [];
  const used = source.names(ranges);
  for (const n of used) {
    if (names.includes(n)) continue;
    const link = source.links.find((l) => l.kind === 'import' && (l.def === n || l.ns === n || l.named?.some((s) => s.alias === n)));
    const own = source.decls.find((d) => d.names.includes(n));
    if (link) {
      const spec = link.named?.find((s) => s.alias === n);
      need.push({ file: link.file, from: link.from, part: spec ? 'named' : link.def === n ? 'def' : 'ns', name: spec?.name ?? n, alias: n, type: link.type || !!spec?.type });
    } else if (own) {
      if (own.isDefault) throw new ToolError(`${name} uses ${n}, the default export of ${from}. Use edit_file and write_file.`);
      if (source.assigned(n, ranges)) throw new ToolError(`${name} changes the variable ${n} of ${from}, which it could not do from another file. Use edit_file and write_file.`);
      need.push({ file: from, from: '', part: 'named', name: n, alias: n, type: isType(own) });
      if (!source.isExported(n)) source.edit(own.at, own.at, 'export ');
    }
  }

  const add = new Map<Module, Link[]>(); // new imports per file
  const edited = new Map<Link, Link>();
  const now = (l: Link): Link => {
    if (!edited.has(l)) edited.set(l, { ...l, named: l.named ? l.named.map((s) => ({ ...s })) : null });
    return edited.get(l)!;
  };
  const drop = (l: Link, spec: Spec): void => {
    const c = now(l);
    c.named = c.named!.filter((s) => !(s.name === spec.name && s.alias === spec.alias));
  };
  const style = (m: Module): { quote: string; semi: boolean } => {
    const l = m.links.find((x) => x.from) ?? source.links.find((x) => x.from);
    return { quote: l?.quote ?? "'", semi: l ? l.semi : /;[ \t]*$/m.test(m.mask) || /;[ \t]*$/m.test(source.mask) || !m.text };
  };
  const link = (m: Module, kind: Link['kind'], file: string | null, spec: string, part: 'def' | 'ns' | 'named', n: Spec): void => {
    const fits = (l: Link): boolean => l.kind === kind && (file ? l.file === file : l.from === spec) && (!l.type || n.type);
    if (part === 'named') {
      const old = m.links.find((l) => fits(l) && !l.ns && (kind === 'import' || l.named)) ;
      if (old) return void (now(old).named = [...(now(old).named ?? []), n]);
      const fresh = add.get(m)?.find((l) => fits(l) && l.named);
      if (fresh) return void fresh.named!.push(n);
    }
    const type = n.type && (part !== 'named' || kind === 'export');
    add.set(m, [...(add.get(m) ?? []), { kind, start: 0, end: 0, type, def: part === 'def' ? n.alias : '', ns: part === 'ns' ? n.alias : '', named: part === 'named' ? [n] : null, from: spec, file, ...style(m) }]);
  };

  for (const n of names) if (target.decls.some((d) => d.names.includes(n))) throw new ToolError(`${to} already has something called ${n}. Rename one of them first.`);
  const bound = (n: string): { file: string | null; from: string; name: string } | null => {
    for (const l of target.links.filter((x) => x.kind === 'import')) {
      if (l.def === n) return { file: l.file, from: l.from, name: 'default' };
      if (l.ns === n) return { file: l.file, from: l.from, name: '*' };
      const s = l.named?.find((x) => x.alias === n);
      if (s) return { file: l.file, from: l.from, name: s.name };
    }
    return target.decls.some((d) => d.names.includes(n)) ? { file: to, from: '', name: n } : null;
  };
  for (const n of names) {
    const b = bound(n);
    if (b && !(b.file === from && b.name === n)) throw new ToolError(`${to} already imports something else called ${n}. Rename one of them first.`);
  }
  for (const d of need) {
    const wanted = d.part === 'def' ? 'default' : d.part === 'ns' ? '*' : d.name;
    const b = bound(d.alias);
    if (b) {
      if ((d.file ? b.file === d.file : b.from === d.from) && b.name === wanted) continue;
      throw new ToolError(`${name} uses ${d.alias}, but in ${to} that name means something else. Rename one of them first.`);
    }
    if (d.file === to) throw new ToolError(`${name} uses ${d.name} from ${to} under another name (${d.alias}). Use edit_file and write_file.`);
    link(target, 'import', d.file, d.file ? specFor(to, d.file, [target, source]) : d.from, d.part, { name: d.name, alias: d.alias, type: d.type });
  }

  // The old file.
  for (const r of ranges) source.cut(r.start, r.end);
  for (const l of source.links) {
    if (l.kind === 'export' && !l.from) {
      for (const s of l.named ?? []) {
        if (s.name !== name) continue;
        if (s.alias !== name) throw new ToolError(`${from} exports ${name} under another name (${s.alias}). Use edit_file and write_file.`);
        drop(l, s);
      }
    } else if (l.kind === 'import') {
      // Imports that only the moved code used.
      for (const s of l.named ?? []) if (used.has(s.alias) && !source.uses(s.alias, rest).length && !source.isExported(s.alias)) drop(l, s);
      if (l.def && used.has(l.def) && !source.uses(l.def, rest).length && !source.isExported(l.def)) now(l).def = '';
      if (l.ns && used.has(l.ns) && !source.uses(l.ns, rest).length && !source.isExported(l.ns)) now(l).ns = '';
    }
  }
  const spec: Spec = { name, alias: name, type: isType(main) };
  const stillUsed = source.uses(name, rest).length > 0;
  if (stillUsed) link(source, 'import', to, specFor(from, to, [source, target]), 'named', spec);

  // Every file that imports it.
  if (source.isExported(name)) {
    for (const m of project.users(from, name)) {
      for (const l of m.links.filter((x) => x.file === from)) {
        if (l.ns && l.ns !== '*' && (l.kind === 'export' || m.uses(l.ns).some((u) => new RegExp(`^\\s*\\??\\.\\s*${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(m.mask.slice(u.at + l.ns.length))))) throw new ToolError(`${m.rel} uses ${name} through ${l.ns}.${name}. Use edit_file and write_file.`);
        if (l.kind === 'export' && l.ns === '*' && m !== target && !m.links.some((x) => x.kind === 'export' && x.ns === '*' && x.file === to)) link(m, 'export', to, specFor(m.rel, to, [m, source]), 'named', spec);
        for (const s of (l.named ?? []).filter((x) => x.name === name)) {
          drop(l, s);
          if (m === target) {
            if (s.alias !== name) throw new ToolError(`${to} knows ${name} as ${s.alias}. Use edit_file and write_file.`);
          } else link(m, l.kind, to, specFor(m.rel, to, [m, source]), 'named', { ...s, type: s.type || l.type });
        }
      }
    }
  }

  // Write the import lines.
  const top = (m: Module): number => {
    const last = m.links.filter((l) => l.kind === 'import').at(-1);
    if (last) return m.text.indexOf('\n', last.end) < 0 ? m.text.length : m.text.indexOf('\n', last.end) + 1;
    return m.text.startsWith('#!') ? m.text.indexOf('\n') + 1 : 0;
  };
  for (const m of new Set([source, target, ...project.users(from, name)])) {
    for (const l of m.links) if (edited.has(l)) m.relink(edited.get(l)!);
    const fresh = (add.get(m) ?? []).map((l) => `${renderLink(l)}\n`).join('');
    if (fresh && m !== target) m.edit(top(m), top(m), fresh + (m.links.some((l) => l.kind === 'import') || !m.text.trim() ? '' : '\n'));
  }
  const body = ranges
    .map((d) => {
      const text = source.text.slice(d.start, d.end);
      const open = d.at - d.start;
      return d === main && !d.exported ? `${text.slice(0, open)}export ${text.slice(open)}` : text;
    })
    .join('\n\n');
  const fresh = (add.get(target) ?? []).map((l) => `${renderLink(l)}\n`).join('');
  if (exists) {
    // A function may stand below its first use, a constant or class may not.
    const first = !isType(main) && !main.kind.startsWith('function') && target.uses(name).length > 0;
    if (first && need.some((d) => bound(d.alias)?.file === to)) throw new ToolError(`${to} uses ${name} while it loads, and ${name} needs other code of ${to}, so its place cannot be found with certainty. Use edit_file and write_file.`);
    const hasImports = target.links.some((l) => l.kind === 'import');
    const head = fresh + (first ? `${hasImports || fresh ? '\n' : ''}${body}\n` : '') + (hasImports && !first ? '' : '\n');
    if (fresh || first) target.edit(top(target), top(target), head);
    const end = target.text.trimEnd().length;
    if (!first) target.edit(end, target.text.length, `${end ? '\n\n' : ''}${body}\n`);
  } else project.created.set(to, restoreForm(`${fresh}${fresh ? '\n' : ''}${body}\n`, source.raw.replace(/^\uFEFF/, '')));

  const changes = project.changes();
  const notes: string[] = [];
  const extra = names.filter((n) => n !== name);
  if (extra.length) notes.push(`${extra.join(', ')} moved too, because nothing else uses ${extra.length === 1 ? 'it' : 'them'}.`);
  if (stillUsed && need.some((d) => d.file === from)) notes.push(`${from} and ${to} now import each other. That works for functions, but not for values needed while the files load.`);
  const left = project.mentions(name, changes);
  if (left.length) notes.push(`${name} also appears in ${left.join(', ')}. These were not changed; check whether they need it.`);
  return { changes, notes };
}

const listed = (changes: FileChange[]): string => changes.map((c) => c.rel).join(', ');

export const moveCodeTool: ToolDef<MoveArgs> = {
  name: 'move_code',
  description: 'Move one top-level function, class, constant or type from a JavaScript or TypeScript file to another (new or existing) file, and correct the imports in every file of the project. Use this instead of edit_file to move code. The user sees all changes and must approve them.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The name of the function, class, constant or type.' },
      from: { type: 'string', description: 'The file it is in now.' },
      to: { type: 'string', description: 'The file it should go to.' },
    },
    required: ['name', 'from', 'to'],
  },
  kind: 'write',
  confirm: true,
  summarize: (a) => `${a.name}: ${a.from} → ${a.to}`,
  async preview(args, rt) {
    const { changes } = planMove(rt.cwd, args);
    return previewChanges(`move_code · ${args.name}`, changes);
  },
  async execute(args, rt) {
    const { changes, notes } = planMove(rt.cwd, args);
    applyChanges(changes, rt);
    return { content: [`Moved ${args.name} from ${args.from} to ${args.to}. Changed files, imports included: ${listed(changes)}.`, ...notes].join('\n'), display: `moved ${args.name} to ${args.to} · ${changes.length} files`, ok: true };
  },
};

export const renameCodeTool: ToolDef<RenameArgs> = {
  name: 'rename_code',
  description: 'Rename one top-level function, class, constant or type of a JavaScript or TypeScript file, in that file and in every file of the project that imports it. Use this instead of edit_file to rename code. The user sees all changes and must approve them.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'The file that defines it.' },
      name: { type: 'string', description: 'The name it has now.' },
      new_name: { type: 'string', description: 'The new name.' },
    },
    required: ['path', 'name', 'new_name'],
  },
  kind: 'write',
  confirm: true,
  summarize: (a) => `${a.name} → ${a.new_name}`,
  async preview(args, rt) {
    const { changes } = planRename(rt.cwd, args);
    return previewChanges(`rename_code · ${args.name} → ${args.new_name}`, changes);
  },
  async execute(args, rt) {
    const { changes, notes } = planRename(rt.cwd, args);
    applyChanges(changes, rt);
    return { content: [`Renamed ${args.name} to ${args.new_name}. Changed files: ${listed(changes)}.`, ...notes].join('\n'), display: `renamed ${args.name} to ${args.new_name} · ${changes.length} files`, ok: true };
  },
};
