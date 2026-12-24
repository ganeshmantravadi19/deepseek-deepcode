/**
 * ANSI-aware text utilities: styling, visible width, truncation and wrapping.
 * No dependencies. Everything degrades to plain text when colour is disabled.
 */

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
}

const SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SGR_ONLY_RE = /^\x1b\[([0-9;]*)m$/;

let colorOn = true;

export function setColorEnabled(on: boolean): void {
  colorOn = on;
}

export function isColorEnabled(): boolean {
  return colorOn;
}

/** Decide colour from env + TTY. Respects NO_COLOR and FORCE_COLOR. */
export function initColor(isTTY: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  const forced = env.FORCE_COLOR;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '0') colorOn = false;
  else if (forced !== undefined && forced !== '0' && forced !== 'false') colorOn = true;
  else colorOn = isTTY;
  return colorOn;
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = Number.parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function sgrCode(s: Style): string {
  const parts: string[] = [];
  if (s.bold) parts.push('1');
  if (s.dim) parts.push('2');
  if (s.italic) parts.push('3');
  if (s.underline) parts.push('4');
  if (s.strike) parts.push('9');
  if (s.fg) {
    const [r, g, b] = hexToRgb(s.fg);
    parts.push(`38;2;${r};${g};${b}`);
  }
  if (s.bg) {
    const [r, g, b] = hexToRgb(s.bg);
    parts.push(`48;2;${r};${g};${b}`);
  }
  return parts.join(';');
}

export const RESET = '\x1b[0m';

/** Wrap text in the given style. Empty text or disabled colour returns text unchanged. */
export function style(text: string, s: Style): string {
  if (!colorOn || !text) return text;
  const code = sgrCode(s);
  if (!code) return text;
  return `\x1b[${code}m${text}${RESET}`;
}

/**
 * Make text from the model, files, commands or the web safe to print: every character that could
 * move the cursor, hide text or reorder it is shown as a visible mark. Tabs and line breaks stay.
 */
export function visibleText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu, (c) => {
    const cp = c.codePointAt(0)!;
    if (cp < 0x20) return String.fromCharCode(0x2400 + cp);
    if (cp === 0x7f) return '\u2421';
    return `<U+${cp.toString(16).toUpperCase().padStart(4, '0')}>`;
  });
}

/** visibleText for output of programs: colour and cursor codes are removed first, as they are normal there. */
export function plainOutput(text: string): string {
  // eslint-disable-next-line no-control-regex
  return visibleText(text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''));
}

const WORD = /^[0-9A-Za-z_]/;

// ---------------------------------------------------------------------------
// Visible width
// ---------------------------------------------------------------------------

function isZeroWidth(cp: number): boolean {
  return (
    cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff ||
    cp === 0xfe0e || cp === 0xfe0f ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  );
}

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

export function charWidth(cp: number): number {
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (isZeroWidth(cp)) return 0;
  if (isWide(cp)) return 2;
  return 1;
}

export function stripAnsi(s: string): string {
  return s.replace(SGR_RE, '');
}

/** Display width of a string, ignoring ANSI escapes and handling wide characters. */
export function stringWidth(s: string): number {
  const plain = stripAnsi(s);
  let w = 0;
  for (const ch of plain) w += charWidth(ch.codePointAt(0) as number);
  return w;
}

/** Cut a (possibly styled) string to a visible width, adding an ellipsis when cut. */
export function truncateAnsi(s: string, width: number, ellipsis = '…'): string {
  if (width <= 0) return '';
  if (stringWidth(s) <= width) return s;
  const ew = stringWidth(ellipsis);
  const limit = Math.max(0, width - ew);
  let out = '';
  let w = 0;
  let i = 0;
  let sawAnsi = false;
  const plain = stripAnsi(s);
  // Walk original string, copying ANSI escapes, counting visible characters.
  while (i < s.length) {
    if (s[i] === '\x1b') {
      SGR_RE.lastIndex = i;
      const m = SGR_RE.exec(s);
      if (m && m.index === i) {
        out += m[0];
        sawAnsi = true;
        i += m[0].length;
        continue;
      }
    }
    const cp = s.codePointAt(i) as number;
    const ch = String.fromCodePoint(cp);
    const cw = charWidth(cp);
    if (w + cw > limit) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  void plain;
  return out + (sawAnsi ? RESET : '') + ellipsis;
}

/** Pad a (possibly styled) string on the right to a visible width. */
export function padEndAnsi(s: string, width: number): string {
  const w = stringWidth(s);
  return w >= width ? s : s + ' '.repeat(width - w);
}

// ---------------------------------------------------------------------------
// Wrapping
// ---------------------------------------------------------------------------

interface Item {
  type: 'ansi' | 'char';
  text: string;
  width: number;
}

function toItems(s: string): Item[] {
  const items: Item[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\x1b') {
      SGR_RE.lastIndex = i;
      const m = SGR_RE.exec(s);
      if (m && m.index === i) {
        items.push({ type: 'ansi', text: m[0], width: 0 });
        i += m[0].length;
        continue;
      }
    }
    if (s[i] === '\n') {
      items.push({ type: 'char', text: '\n', width: 0 });
      i++;
      continue;
    }
    const cp = s.codePointAt(i) as number;
    const ch = String.fromCodePoint(cp);
    items.push({ type: 'char', text: ch, width: charWidth(cp) });
    i += ch.length;
  }
  return items;
}

/**
 * Word-wrap ANSI-styled text to a visible width.
 * SGR state is carried across line breaks so styles do not leak or vanish.
 */
export function wrapAnsi(text: string, width: number): string[] {
  const limit = Math.max(1, Math.floor(width));
  const lines: string[] = [];
  let line = '';
  let lineW = 0;
  let pending = ''; // spaces waiting to be committed if more text follows
  let pendingW = 0;
  let activeSgr: string[] = []; // active SGR open codes (most recent non-reset)

  const flushLine = (): void => {
    let l = line;
    if (activeSgr.length) l += RESET;
    lines.push(l.replace(/\s+$/, ''));
    line = activeSgr.join('');
    lineW = 0;
    pending = '';
    pendingW = 0;
  };

  // Word-based greedy wrap. ANSI escapes are zero-width items kept with their word.
  let wordItems: Item[] = [];
  let wordW = 0;

  const commitPending = (): void => {
    if (pendingW <= 0) return;
    if (lineW > 0 && lineW + pendingW > limit) flushLine();
    else {
      line += pending;
      lineW += pendingW;
    }
    pending = '';
    pendingW = 0;
  };

  const emitWord = (): void => {
    if (wordItems.length === 0) return;
    // Start the word on a new line if it does not fit after the pending spaces.
    if (lineW > 0 && lineW + pendingW + wordW > limit) flushLine();
    else commitPending();
    // A single word longer than the line is hard-broken at the margin.
    for (const it of wordItems) {
      if (it.type === 'ansi') {
        const m = SGR_ONLY_RE.exec(it.text);
        if (m) {
          const codes = m[1];
          if (codes === '' || codes === '0') activeSgr = [];
          else activeSgr = [it.text];
        }
        line += it.text;
        continue;
      }
      if (lineW + it.width > limit && lineW > 0) flushLine();
      line += it.text;
      lineW += it.width;
    }
    wordItems = [];
    wordW = 0;
  };

  for (const it of toItems(text)) {
    if (it.type === 'ansi') {
      wordItems.push(it);
      continue;
    }
    const ch = it.text;
    if (ch === '\n') {
      emitWord();
      flushLine();
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      emitWord();
      pending += ' ';
      pendingW += 1;
      continue;
    }
    wordItems.push(it);
    wordW += it.width;
  }
  emitWord();
  // Trailing spaces are dropped from the final line.
  {
    let l = line;
    if (activeSgr.length) l += RESET;
    lines.push(l.replace(/\s+$/, ''));
  }
  return lines;
}

/** Visible-width-aware slice of plain (unstyled) text. */
export function sliceWidth(text: string, maxWidth: number): string {
  let out = '';
  let w = 0;
  for (const ch of text) {
    const cw = charWidth(ch.codePointAt(0) as number);
    if (w + cw > maxWidth) break;
    out += ch;
    w += cw;
  }
  return out;
}

export { WORD as WORD_START };
