/**
 * LineEditor: raw-mode multi-line input with history, cursor movement,
 * bracketed-paste support, slash-command tab completion, and Ctrl+C that
 * clears the line (or asks to press again when empty) instead of exiting.
 */
import { charWidth, stringWidth, style, wrapAnsi } from './ansi.ts';
import type { Key, Terminal } from './term.ts';

export interface EditorPrompt {
  /** Styled prompt string. */
  text: string;
  /** Visible width of the prompt. */
  width: number;
}

interface VisualRow {
  start: number;
  end: number;
}

function isHighSurrogate(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff;
}
function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}

export class Editor {
  private readonly term: Terminal;
  private readonly completer: ((text: string) => string[]) | null;
  private hint: ((text: string) => string | null) | null = null;
  private history: string[] = [];
  private buf = '';
  private cursor = 0;
  private histIndex = -1;
  private draft = '';
  private ctrlCArmed = false;
  private drawnRows = 0;
  private drawnCursorRow = 0;
  private tabState: { base: string; cands: string[]; index: number } | null = null;
  private prompt: EditorPrompt = { text: '> ', width: 2 };
  private resolveFn: ((value: string | null) => void) | null = null;

  constructor(term: Terminal, opts: { completer?: (text: string) => string[]; hint?: (text: string) => string | null } = {}) {
    this.term = term;
    this.completer = opts.completer ?? null;
    this.hint = opts.hint ?? null;
  }

  setHistory(items: string[]): void {
    this.history = items;
  }

  /** Read one input. Resolves with the trimmed text, or null to exit (Ctrl+D / double Ctrl+C). */
  ask(prompt: EditorPrompt): Promise<string | null> {
    this.prompt = prompt;
    this.buf = '';
    this.cursor = 0;
    this.histIndex = -1;
    this.draft = '';
    this.ctrlCArmed = false;
    this.tabState = null;
    this.drawnRows = 0;
    this.drawnCursorRow = 0;
    return new Promise((resolve) => {
      this.resolveFn = resolve;
      this.term.setHandler((k) => this.onKey(k));
      this.redraw();
    });
  }

  // -------------------------------------------------------------------------
  // Layout & drawing
  // -------------------------------------------------------------------------

  private layout(): { rows: VisualRow[]; cursorRow: number; cursorCol: number } {
    const cols = this.term.columns();
    const pw = this.prompt.width;
    const avail = Math.max(10, cols - pw - 1);
    const buf = this.buf;
    const rows: VisualRow[] = [];
    let rowStart = 0;
    let w = 0;
    for (let i = 0; i < buf.length; ) {
      const ch = buf[i];
      if (ch === '\n') {
        rows.push({ start: rowStart, end: i });
        i++;
        rowStart = i;
        w = 0;
        continue;
      }
      const cp = buf.codePointAt(i) as number;
      const cw = charWidth(cp);
      const len = cp > 0xffff ? 2 : 1;
      if (w + cw > avail && i > rowStart) {
        rows.push({ start: rowStart, end: i });
        rowStart = i;
        w = 0;
      }
      w += cw;
      i += len;
    }
    rows.push({ start: rowStart, end: buf.length });
    let cursorRow = rows.length - 1;
    for (let k = 0; k < rows.length; k++) {
      if (this.cursor >= rows[k].start && this.cursor <= rows[k].end) {
        cursorRow = k;
        break;
      }
    }
    const row = rows[cursorRow];
    const cursorCol = stringWidth(buf.slice(row.start, this.cursor));
    return { rows, cursorRow, cursorCol };
  }

  private redraw(): void {
    const { rows, cursorRow, cursorCol } = this.layout();
    const hintText = this.hint && this.buf.trimStart().startsWith('/') ? this.hint(this.buf) : null;
    const hintLines = hintText ? wrapAnsi(hintText, Math.max(12, this.term.columns() - this.prompt.width - 2)) : [];
    let out = '\x1b[?25l';
    if (this.drawnRows > 0) {
      if (this.drawnCursorRow > 0) out += `\x1b[${this.drawnCursorRow}A`;
      out += '\r\x1b[J';
    } else {
      out += '\r';
    }
    const contPad = ' '.repeat(this.prompt.width);
    rows.forEach((r, k) => {
      if (k > 0) out += '\r\n';
      out += (k === 0 ? this.prompt.text : contPad) + this.buf.slice(r.start, r.end);
    });
    for (const hl of hintLines) out += '\r\n' + contPad + style(hl, { fg: '#6b7488', italic: true });
    const total = rows.length + hintLines.length;
    const up = total - 1 - cursorRow;
    if (up > 0) out += `\x1b[${up}A`;
    out += '\r';
    const column = this.prompt.width + cursorCol;
    if (column > 0) out += `\x1b[${column}C`;
    out += '\x1b[?25h';
    this.term.write(out);
    this.drawnRows = total;
    this.drawnCursorRow = cursorRow;
  }

  private erase(): void {
    if (this.drawnRows > 0) {
      let out = '';
      if (this.drawnCursorRow > 0) out += `\x1b[${this.drawnCursorRow}A`;
      out += '\r\x1b[J';
      this.term.write(out);
      this.drawnRows = 0;
      this.drawnCursorRow = 0;
    }
  }

  /** Print a notice line above the editor and redraw the input. */
  private notice(text: string): void {
    this.erase();
    this.term.write(text + '\r\n');
    this.drawnRows = 0;
    this.drawnCursorRow = 0;
    this.redraw();
  }

  private done(value: string | null): void {
    this.term.setHandler(null);
    this.erase();
    const resolve = this.resolveFn;
    this.resolveFn = null;
    resolve?.(value);
  }

  // -------------------------------------------------------------------------
  // Editing primitives
  // -------------------------------------------------------------------------

  private prevCp(pos: number): number {
    if (pos <= 0) return 0;
    if (pos >= 2 && isLowSurrogate(this.buf.charCodeAt(pos - 1)) && isHighSurrogate(this.buf.charCodeAt(pos - 2))) return pos - 2;
    return pos - 1;
  }

  private nextCp(pos: number): number {
    if (pos >= this.buf.length) return this.buf.length;
    if (isHighSurrogate(this.buf.charCodeAt(pos)) && pos + 1 < this.buf.length) return pos + 2;
    return pos + 1;
  }

  private lineStart(pos: number): number {
    if (pos <= 0) return 0;
    return this.buf.lastIndexOf('\n', pos - 1) + 1;
  }

  private lineEnd(pos: number): number {
    const idx = this.buf.indexOf('\n', pos);
    return idx === -1 ? this.buf.length : idx;
  }

  private insertText(raw: string): void {
    const text = raw.replace(/\t/g, '  ').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
    if (!text) return;
    this.buf = this.buf.slice(0, this.cursor) + text + this.buf.slice(this.cursor);
    this.cursor += text.length;
    this.histIndex = -1;
    this.ctrlCArmed = false;
    this.tabState = null;
    this.redraw();
  }

  private historyUp(): void {
    if (!this.history.length) return;
    if (this.histIndex === -1) {
      this.draft = this.buf;
      this.histIndex = this.history.length - 1;
    } else if (this.histIndex > 0) {
      this.histIndex--;
    } else return;
    this.buf = this.history[this.histIndex];
    this.cursor = this.buf.length;
  }

  private historyDown(): void {
    if (this.histIndex === -1) return;
    if (this.histIndex < this.history.length - 1) {
      this.histIndex++;
      this.buf = this.history[this.histIndex];
    } else {
      this.histIndex = -1;
      this.buf = this.draft;
    }
    this.cursor = this.buf.length;
  }

  private tabComplete(): void {
    if (!this.completer || this.buf.includes('\n')) return;
    const t = this.tabState;
    let cands: string[];
    let index: number;
    if (t && (this.buf === t.base || this.buf === t.cands[t.index])) {
      cands = t.cands;
      index = (t.index + 1) % cands.length;
    } else {
      cands = this.completer(this.buf);
      index = 0;
    }
    if (!cands || cands.length === 0) {
      this.tabState = null;
      return;
    }
    const base = t && (this.buf === t.base || this.buf === t.cands[t.index]) ? t.base : this.buf;
    this.tabState = { base, cands, index };
    this.buf = cands[index];
    this.cursor = this.buf.length;
    this.histIndex = -1;
  }

  private onKey(key: Key): void {
    if (key.type !== 'tab') this.tabState = null;
    switch (key.type) {
      case 'text':
        this.insertText(key.text);
        return;
      case 'paste':
        this.insertText(key.text);
        return;
      case 'enter': {
        this.ctrlCArmed = false;
        const value = this.buf.replace(/[ \t]+$/gm, '').replace(/\s+$/, '');
        if (value.trim() === '') {
          if (this.buf) {
            this.buf = '';
            this.cursor = 0;
            this.histIndex = -1;
            this.redraw();
          }
          return;
        }
        this.done(value);
        return;
      }
      case 'newline':
        this.insertText('\n');
        return;
      case 'tab':
        this.tabComplete();
        return;
      case 'backspace': {
        if (this.cursor === 0) return;
        const p = this.prevCp(this.cursor);
        this.buf = this.buf.slice(0, p) + this.buf.slice(this.cursor);
        this.cursor = p;
        this.histIndex = -1;
        this.ctrlCArmed = false;
        this.redraw();
        return;
      }
      case 'delete': {
        if (this.cursor >= this.buf.length) return;
        const n = this.nextCp(this.cursor);
        this.buf = this.buf.slice(0, this.cursor) + this.buf.slice(n);
        this.histIndex = -1;
        this.ctrlCArmed = false;
        this.redraw();
        return;
      }
      case 'left':
      case 'ctrl-b':
        this.cursor = this.prevCp(this.cursor);
        this.ctrlCArmed = false;
        this.redraw();
        return;
      case 'right':
      case 'ctrl-f':
        this.cursor = this.nextCp(this.cursor);
        this.ctrlCArmed = false;
        this.redraw();
        return;
      case 'home':
      case 'ctrl-a':
        this.cursor = this.lineStart(this.cursor);
        this.ctrlCArmed = false;
        this.redraw();
        return;
      case 'end':
      case 'ctrl-e':
        this.cursor = this.lineEnd(this.cursor);
        this.ctrlCArmed = false;
        this.redraw();
        return;
      case 'up':
        this.ctrlCArmed = false;
        this.historyUp();
        this.redraw();
        return;
      case 'down':
        this.ctrlCArmed = false;
        this.historyDown();
        this.redraw();
        return;
      case 'ctrl-u': {
        const s = this.lineStart(this.cursor);
        this.buf = this.buf.slice(0, s) + this.buf.slice(this.cursor);
        this.cursor = s;
        this.histIndex = -1;
        this.ctrlCArmed = false;
        this.redraw();
        return;
      }
      case 'ctrl-k': {
        const e = this.lineEnd(this.cursor);
        this.buf = this.buf.slice(0, this.cursor) + this.buf.slice(e);
        this.histIndex = -1;
        this.ctrlCArmed = false;
        this.redraw();
        return;
      }
      case 'ctrl-w': {
        let p = this.cursor;
        while (p > 0 && /\s/.test(this.buf[p - 1])) p--;
        while (p > 0 && !/\s/.test(this.buf[p - 1])) p--;
        this.buf = this.buf.slice(0, p) + this.buf.slice(this.cursor);
        this.cursor = p;
        this.histIndex = -1;
        this.ctrlCArmed = false;
        this.redraw();
        return;
      }
      case 'ctrl-l':
        this.term.write('\x1b[2J\x1b[3J\x1b[H');
        this.drawnRows = 0;
        this.drawnCursorRow = 0;
        this.redraw();
        return;
      case 'ctrl-c': {
        if (this.buf.length > 0) {
          this.buf = '';
          this.cursor = 0;
          this.histIndex = -1;
          this.draft = '';
          this.ctrlCArmed = false;
          this.notice('  ^C  input cleared — Ctrl+C again on an empty line exits');
          return;
        }
        if (this.ctrlCArmed) {
          this.done(null);
          return;
        }
        this.ctrlCArmed = true;
        this.notice('  Press Ctrl+C again to exit, or Ctrl+D');
        return;
      }
      case 'ctrl-d':
        if (this.buf.length === 0) {
          this.done(null);
          return;
        }
        if (this.cursor < this.buf.length) {
          const n = this.nextCp(this.cursor);
          this.buf = this.buf.slice(0, this.cursor) + this.buf.slice(n);
          this.histIndex = -1;
          this.redraw();
        }
        return;
      case 'escape':
        if (this.buf.length > 0) {
          this.buf = '';
          this.cursor = 0;
          this.histIndex = -1;
          this.redraw();
        }
        return;
      case 'ctrl-t':
      case 'pageup':
      case 'pagedown':
      case 'unknown':
      default:
        return;
    }
  }
}
