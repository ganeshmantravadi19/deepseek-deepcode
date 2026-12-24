/**
 * Minimal, streaming-tolerant Markdown renderer for the terminal.
 * Returns an array of styled lines (no trailing newlines), wrapped to `width`.
 */
import { RESET, padEndAnsi, stringWidth, style, truncateAnsi, wrapAnsi, charWidth, visibleText, type Style } from './ansi.ts';
import { palette } from './theme.ts';

const CODE_FG = '#f5e0b8';
const CODE_BG = '#1c2230';

function merge(base: Style, extra: Style): Style {
  return { ...base, ...extra };
}

function isWordChar(ch: string | undefined): boolean {
  return !!ch && /[0-9A-Za-z_]/.test(ch);
}

function findClosingDouble(src: string, marker: string, from: number): number {
  let idx = src.indexOf(marker, from);
  while (idx !== -1) {
    if (idx > from) return idx; // non-empty content
    idx = src.indexOf(marker, idx + 2);
  }
  return -1;
}

function findClosingSingle(src: string, ch: string, from: number): number {
  for (let j = from; j < src.length; j++) {
    if (src[j] !== ch) continue;
    if (src[j - 1] === ch || src[j + 1] === ch) continue; // part of a double marker
    if (/\s/.test(src[j - 1] ?? '')) continue; // closing marker cannot follow a space
    if (ch === '_' && isWordChar(src[j + 1])) continue; // snake_case
    return j;
  }
  return -1;
}

/** Render inline Markdown (bold, italic, code, strikethrough, links) to ANSI. */
export function renderInline(src: string, base: Style = {}): string {
  let out = '';
  let plain = '';
  const flush = (): void => {
    if (plain) {
      out += style(plain, base);
      plain = '';
    }
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    // Backslash escapes.
    if (ch === '\\' && i + 1 < src.length && /[\\`*_{}\[\]()#+\-.!~|<>]/.test(src[i + 1])) {
      plain += src[i + 1];
      i += 2;
      continue;
    }
    // Inline code.
    if (ch === '`') {
      let run = 0;
      while (src[i + run] === '`') run++;
      const fence = '`'.repeat(run);
      const close = src.indexOf(fence, i + run);
      flush();
      const codeStyle = merge(base, { fg: palette.code, bg: palette.codeBg, italic: false });
      if (close === -1) {
        out += style(src.slice(i + run), codeStyle);
        i = src.length;
      } else {
        let inner = src.slice(i + run, close);
        if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim() !== '') {
          inner = inner.slice(1, -1);
        }
        out += style(inner, codeStyle);
        i = close + run;
      }
      continue;
    }
    // Bold **text** / __text__.
    if (src.startsWith('**', i) || src.startsWith('__', i)) {
      const marker = src.slice(i, i + 2);
      const close = findClosingDouble(src, marker, i + 2);
      const inner = src.slice(i + 2, close === -1 ? src.length : close);
      if (inner.trim().length > 0) {
        flush();
        out += renderInline(inner, merge(base, { bold: true }));
        i = close === -1 ? src.length : close + 2;
        continue;
      }
      plain += marker;
      i += 2;
      continue;
    }
    // Strikethrough ~~text~~.
    if (src.startsWith('~~', i)) {
      const close = findClosingDouble(src, '~~', i + 2);
      const inner = src.slice(i + 2, close === -1 ? src.length : close);
      if (inner.trim().length > 0) {
        flush();
        out += renderInline(inner, merge(base, { strike: true, dim: true }));
        i = close === -1 ? src.length : close + 2;
        continue;
      }
      plain += '~~';
      i += 2;
      continue;
    }
    // Italic *text* or _text_.
    if (ch === '*' || (ch === '_' && !isWordChar(src[i - 1]) && src[i + 1] && !/\s/.test(src[i + 1]))) {
      const close = findClosingSingle(src, ch, i + 1);
      const inner = src.slice(i + 1, close === -1 ? src.length : close);
      if (inner.length > 0 && !/^\s/.test(inner) && !src.startsWith(ch + ch, i)) {
        flush();
        out += renderInline(inner, merge(base, { italic: true }));
        i = close === -1 ? src.length : close + 1;
        continue;
      }
    }
    // Links [text](url).
    if (ch === '[') {
      const m = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(src.slice(i));
      if (m) {
        flush();
        out += renderInline(m[1], merge(base, { fg: palette.blue, underline: true }));
        if (m[2] !== m[1]) out += style(` (${m[2]})`, merge(base, { fg: palette.faint }));
        i += m[0].length;
        continue;
      }
    }
    // Autolinks <https://...>.
    if (ch === '<') {
      const m = /^<(https?:\/\/[^>\s]+)>/.exec(src.slice(i));
      if (m) {
        flush();
        out += style(m[1], merge(base, { fg: palette.blue, underline: true }));
        i += m[0].length;
        continue;
      }
    }
    plain += ch;
    i++;
  }
  flush();
  return out;
}

// ---------------------------------------------------------------------------
// Syntax highlighting for fenced code blocks
// ---------------------------------------------------------------------------

const KEYWORDS: Record<string, Set<string>> = {
  js: new Set('const let var function return if else for while do switch case break continue new class extends import export from default async await try catch finally throw typeof instanceof in of this super null undefined true false interface type enum implements public private protected readonly static void delete yield as satisfies get set'.split(' ')),
  py: new Set('def class return if elif else for while in not and or is None True False import from as with try except finally raise lambda pass break continue yield async await global nonlocal assert del match case'.split(' ')),
  sh: new Set('if then else elif fi for while do done case esac function return in export local readonly echo exit set unset source alias'.split(' ')),
  clike: new Set('int char void return if else for while do switch case break continue struct class public private static const unsigned long short float double bool true false null nullptr new delete using namespace include define template typename auto function package import func var let go defer chan map range type interface enum impl fn pub mut match where trait use mod crate self Self Some None Ok Err async await throw try catch finally extends implements instanceof this super'.split(' ')),
  json: new Set('true false null'.split(' ')),
  sql: new Set('select from where insert into values update set delete create table drop alter index join inner left right outer on group by order having limit offset and or not null as distinct union'.split(' ')),
  rb: new Set('def end class module if elsif else unless while until do return nil true false self require include attr_accessor'.split(' ')),
};

interface LangInfo {
  family: 'js' | 'py' | 'sh' | 'clike' | 'json' | 'sql' | 'rb' | 'plain';
  slash: boolean;
  hash: boolean;
  dash: boolean;
}

function langInfo(lang: string): LangInfo {
  const l = lang.toLowerCase();
  const base: LangInfo = { family: 'plain', slash: false, hash: false, dash: false };
  if (['js', 'javascript', 'ts', 'typescript', 'jsx', 'tsx', 'mjs', 'cjs', 'mts', 'cts'].includes(l)) {
    return { family: 'js', slash: true, hash: false, dash: false };
  }
  if (['py', 'python'].includes(l)) return { family: 'py', slash: false, hash: true, dash: false };
  if (['sh', 'bash', 'zsh', 'shell', 'console', 'powershell', 'ps1'].includes(l)) {
    return { family: 'sh', slash: false, hash: true, dash: false };
  }
  if (['json', 'jsonc'].includes(l)) return { family: 'json', slash: l === 'jsonc', hash: false, dash: false };
  if (['sql'].includes(l)) return { family: 'sql', slash: false, hash: false, dash: true };
  if (['rb', 'ruby'].includes(l)) return { family: 'rb', slash: false, hash: true, dash: false };
  if (['yaml', 'yml', 'toml', 'ini', 'dockerfile', 'makefile', 'conf', 'r'].includes(l)) {
    return { ...base, hash: true };
  }
  if (['c', 'h', 'cpp', 'c++', 'cc', 'hpp', 'java', 'go', 'golang', 'rs', 'rust', 'cs', 'csharp', 'kotlin', 'kt', 'swift', 'php', 'scala', 'dart', 'css', 'scss', 'less'].includes(l)) {
    return { family: 'clike', slash: true, hash: false, dash: false };
  }
  if (['lua', 'hs', 'haskell'].includes(l)) return { ...base, dash: true };
  return base;
}

export function highlightCode(line: string, lang: string): string {
  const info = langInfo(lang);
  if (info.family === 'plain' && !info.hash && !info.dash && !info.slash) {
    return style(line, { fg: CODE_FG });
  }
  const kw = KEYWORDS[info.family] ?? new Set<string>();
  const tokenRe = /(\s+)|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)|(\/\/.*$)|(#.*$)|(--.*$)|(.)/g;
  let out = '';
  let m: RegExpExecArray | null;
  let prevWord = '';
  while ((m = tokenRe.exec(line)) !== null) {
    const [tok, ws, str, num, word, slashC, hashC, dashC, other] = m;
    if (ws !== undefined) {
      out += ws;
    } else if (slashC !== undefined && info.slash) {
      out += style(slashC, { fg: palette.faint, italic: true });
    } else if (hashC !== undefined && info.hash) {
      out += style(hashC, { fg: palette.faint, italic: true });
    } else if (dashC !== undefined && info.dash) {
      out += style(dashC, { fg: palette.faint, italic: true });
    } else if (str !== undefined) {
      // JSON keys: a string followed by a colon.
      const rest = line.slice(tokenRe.lastIndex);
      if (info.family === 'json' && /^\s*:/.test(rest)) out += style(str, { fg: palette.blue });
      else out += style(str, { fg: '#a5e8b0' });
    } else if (num !== undefined) {
      out += style(num, { fg: palette.orange });
    } else if (word !== undefined) {
      if (kw.has(word)) {
        out += style(word, { fg: '#c4a5ff', bold: info.family === 'json' || info.family === 'sql' });
      } else if (['true', 'false', 'null', 'True', 'False', 'None', 'nil'].includes(word)) {
        out += style(word, { fg: palette.orange });
      } else if (info.family === 'py' && /^\s*(def|class)\s*$/.test(line.slice(0, m.index))) {
        out += style(word, { fg: palette.yellow });
      } else {
        out += style(word, { fg: CODE_FG });
      }
      prevWord = word;
    } else if (other !== undefined) {
      out += style(other, { fg: CODE_FG });
    }
  }
  void prevWord;
  return out;
}

function hardWrap(text: string, width: number): string[] {
  if (text === '') return [''];
  const rows: string[] = [];
  let cur = '';
  let w = 0;
  for (const ch of text) {
    const cw = charWidth(ch.codePointAt(0) as number);
    if (w + cw > width && cur.length > 0) {
      rows.push(cur);
      cur = '';
      w = 0;
    }
    cur += ch;
    w += cw;
  }
  rows.push(cur);
  return rows;
}

function renderCodeBlock(lang: string, codeLines: string[], width: number): string[] {
  const total = Math.max(20, width);
  const innerW = total - 4; // "│ " + content + " │"
  const borderStyle: Style = { fg: palette.borderAccent };
  const out: string[] = [];
  const label = lang.trim();
  const topFill = Math.max(0, total - 4 - (label ? stringWidth(label) + 4 : 0));
  const top =
    style('╭─', borderStyle) +
    (label ? style(` ${label} `, { fg: palette.accent, bold: true }) + style('──', borderStyle) : '') +
    style('─'.repeat(topFill) + '╮', borderStyle);
  out.push(top);
  for (const raw of codeLines) {
    const pieces = hardWrap(raw.replace(/\t/g, '  '), innerW);
    for (const piece of pieces) {
      const hl = highlightCode(piece, label);
      out.push(style('│ ', borderStyle) + padEndAnsi(hl, innerW) + style(' │', borderStyle));
    }
  }
  out.push(style('╰' + '─'.repeat(total - 2) + '╯', borderStyle));
  return out;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  return line.includes('|') && /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(line);
}

function renderTable(rows: string[][], width: number): string[] {
  const cols = Math.max(...rows.map((r) => r.length));
  const norm = rows.map((r) => Array.from({ length: cols }, (_, j) => r[j] ?? ''));
  const widths = new Array<number>(cols).fill(1);
  for (const r of norm) {
    r.forEach((c, j) => {
      widths[j] = Math.max(widths[j], stringWidth(renderPlainText(c)));
    });
  }
  const overhead = 4 + (cols - 1) * 3; // "  │ " ... " │"
  const avail = Math.max(cols * 3, width - overhead);
  let sum = widths.reduce((a, b) => a + b, 0);
  while (sum > avail) {
    let idx = 0;
    for (let j = 1; j < cols; j++) if (widths[j] > widths[idx]) idx = j;
    if (widths[idx] <= 3) break;
    widths[idx]--;
    sum--;
  }
  const border: Style = { fg: palette.border };
  const line = (left: string, mid: string, right: string, fill = '─'): string =>
    style('  ' + left + widths.map((w) => fill.repeat(w + 2)).join(mid) + right, border);
  const out: string[] = [];
  out.push(line('╭', '┬', '╮'));
  norm.forEach((r, ri) => {
    const fixed = r.map((cell, j) => {
      const cut = stringWidth(renderPlainText(cell)) > widths[j] ? truncatePlain(cell, widths[j]) : cell;
      const inner = renderInline(cut, ri === 0 ? { bold: true, fg: palette.accent } : {});
      return ' ' + padEndAnsi(inner, widths[j]) + ' ';
    });
    out.push(style('  │', border) + fixed.join(style('│', border)) + style('│', border));
    if (ri === 0) out.push(line('├', '┼', '┤'));
  });
  out.push(line('╰', '┴', '╯'));
  return out;
}

function renderPlainText(s: string): string {
  // Strip inline markers for width estimation only.
  return s.replace(/[*_`~]/g, '');
}

function truncatePlain(s: string, width: number): string {
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0) as number);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return out + '…';
}

// ---------------------------------------------------------------------------
// Block renderer
// ---------------------------------------------------------------------------

const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)?.*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const HR_RE = /^\s{0,3}((\*\s*){3,}|(-\s*){3,}|(_\s*){3,})$/;
const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;

function isBlockStart(line: string): boolean {
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    LIST_RE.test(line) ||
    /^\s{0,3}>/.test(line) ||
    /^\s*\|/.test(line)
  );
}

export function renderMarkdown(md: string, width: number): string[] {
  const W = Math.max(20, Math.floor(width));
  const lines = visibleText(md.replace(/\r\n?/g, '\n')).split('\n');
  const out: string[] = [];
  let i = 0;

  const addBlank = (): void => {
    if (out.length > 0 && out[out.length - 1] !== '') out.push('');
  };

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === '') {
      addBlank();
      i++;
      continue;
    }

    // Fenced code block.
    const fm = FENCE_RE.exec(line);
    if (fm) {
      const fenceChar = fm[1][0];
      const fenceLen = fm[1].length;
      const lang = fm[2] ?? '';
      const code: string[] = [];
      i++;
      const closeRe = new RegExp(`^\\s*${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        code.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // skip closing fence
      out.push(...renderCodeBlock(lang, code, W));
      continue;
    }

    // Heading.
    const hm = HEADING_RE.exec(line);
    if (hm) {
      const level = hm[1].length;
      const text = hm[2].trim();
      const base: Style =
        level === 1
          ? { bold: true, fg: palette.brand, underline: true }
          : level === 2
            ? { bold: true, fg: palette.accent }
            : { bold: true, fg: palette.bright };
      const marker = style(level === 1 ? '▌ ' : level === 2 ? '▎ ' : '▏ ', { fg: level === 1 ? palette.brand : palette.accent });
      const wrapped = wrapAnsi(renderInline(text, base), W - 2);
      wrapped.forEach((l, k) => out.push((k === 0 ? marker : '  ') + l));
      i++;
      continue;
    }

    // Horizontal rule.
    if (HR_RE.test(line)) {
      out.push(style('─'.repeat(Math.min(W, 48)), { fg: palette.border }));
      i++;
      continue;
    }

    // Table.
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const rows: string[][] = [splitTableRow(line)];
      i += 2;
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|') && !FENCE_RE.test(lines[i])) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      out.push(...renderTable(rows, W));
      continue;
    }

    // Blockquote.
    if (/^\s{0,3}>/.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        inner.push(QUOTE_RE.exec(lines[i])![1]);
        i++;
      }
      const bar = style('│ ', { fg: palette.borderAccent });
      // Group inner lines into paragraphs.
      let buf: string[] = [];
      const flushQuote = (): void => {
        if (!buf.length) return;
        const text = buf.join(' ').trim();
        buf = [];
        if (!text) return;
        for (const l of wrapAnsi(renderInline(text, { fg: palette.dim, italic: true }), W - 2)) out.push(bar + l);
      };
      for (const q of inner) {
        if (q.trim() === '') {
          flushQuote();
          out.push(bar);
        } else buf.push(q.trim());
      }
      flushQuote();
      continue;
    }

    // List item.
    const lm = LIST_RE.exec(line);
    if (lm) {
      const indentRaw = lm[1].replace(/\t/g, '  ');
      const level = Math.min(4, Math.floor(indentRaw.length / 2));
      const markerRaw = lm[2];
      let text = lm[3];
      let marker: string;
      if (/^\d/.test(markerRaw)) {
        marker = markerRaw.replace(')', '.');
      } else if (/^\[[ xX]\]\s+/.test(text)) {
        const done = /^\[[xX]\]/.test(text);
        text = text.replace(/^\[[ xX]\]\s+/, '');
        marker = done ? '☑' : '☐';
      } else {
        marker = level === 0 ? '•' : level === 1 ? '◦' : '▪';
      }
      const contIndent = indentRaw.length + markerRaw.length + 1;
      i++;
      // Continuation lines (indented, not a new block).
      while (i < lines.length) {
        const nxt = lines[i];
        if (nxt.trim() === '' || isBlockStart(nxt)) break;
        const lead = nxt.length - nxt.trimStart().length;
        if (lead < contIndent) break;
        text += ' ' + nxt.trim();
        i++;
      }
      const pad = ' '.repeat(level * 2);
      const mWidth = stringWidth(marker) + 1;
      const contPad = pad + ' '.repeat(mWidth);
      const styledMarker = style(marker, { fg: level === 0 ? palette.accent : palette.dim });
      const wrapped = wrapAnsi(renderInline(text), Math.max(10, W - stringWidth(contPad)));
      wrapped.forEach((l, k) => out.push(k === 0 ? pad + styledMarker + ' ' + l : contPad + l));
      continue;
    }

    // Paragraph.
    const para: string[] = [line.trim()];
    i++;
    while (i < lines.length) {
      const nxt = lines[i];
      if (nxt.trim() === '') break;
      if (isBlockStart(nxt)) break;
      if (nxt.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
      para.push(nxt.trim());
      i++;
    }
    out.push(...wrapAnsi(renderInline(para.join(' ')), W));
  }

  // Trim blank edges and collapse runs of blank lines.
  const cleaned: string[] = [];
  for (const l of out) {
    if (l === '' && (cleaned.length === 0 || cleaned[cleaned.length - 1] === '')) continue;
    cleaned.push(l);
  }
  while (cleaned.length && cleaned[cleaned.length - 1] === '') cleaned.pop();
  return cleaned;
}

/** Convert rendered ANSI lines back to plain text (used by tests and non-TTY output). */
export function stripRendered(lines: string[]): string[] {
  return lines.map((l) => l.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''));
}

export { RESET };
