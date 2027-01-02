/**
 * Terminal I/O: raw-mode keyboard capture with a key-sequence parser and a
 * tiny subscription model (the editor, approval prompts and turn-cancel
 * listener each install a handler in turn).
 */

export type Key =
  | { type: 'text'; text: string }
  | { type: 'paste'; text: string }
  | { type: 'enter' }
  | { type: 'newline' }
  | { type: 'tab' }
  | { type: 'shift-tab' }
  | { type: 'backspace' }
  | { type: 'delete' }
  | { type: 'left' }
  | { type: 'right' }
  | { type: 'up' }
  | { type: 'down' }
  | { type: 'home' }
  | { type: 'end' }
  | { type: 'pageup' }
  | { type: 'pagedown' }
  | { type: 'ctrl-a' }
  | { type: 'ctrl-b' }
  | { type: 'ctrl-c' }
  | { type: 'ctrl-d' }
  | { type: 'ctrl-e' }
  | { type: 'ctrl-f' }
  | { type: 'ctrl-k' }
  | { type: 'ctrl-l' }
  | { type: 'ctrl-t' }
  | { type: 'ctrl-u' }
  | { type: 'ctrl-w' }
  | { type: 'escape' }
  | { type: 'unknown' };

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

const SEQUENCES: Array<[string, Key]> = [
  ['\x1b[13;2u', { type: 'newline' }],
  ['\x1b[27;2;13~', { type: 'newline' }],
  ['\x1b\r', { type: 'newline' }],
  ['\x1b\n', { type: 'newline' }],
  ['\x1b[Z', { type: 'shift-tab' }],
  ['\x1b[A', { type: 'up' }],
  ['\x1b[B', { type: 'down' }],
  ['\x1b[C', { type: 'right' }],
  ['\x1b[D', { type: 'left' }],
  ['\x1bOA', { type: 'up' }],
  ['\x1bOB', { type: 'down' }],
  ['\x1bOC', { type: 'right' }],
  ['\x1bOD', { type: 'left' }],
  ['\x1b[H', { type: 'home' }],
  ['\x1b[F', { type: 'end' }],
  ['\x1bOH', { type: 'home' }],
  ['\x1bOF', { type: 'end' }],
  ['\x1b[1~', { type: 'home' }],
  ['\x1b[7~', { type: 'home' }],
  ['\x1b[4~', { type: 'end' }],
  ['\x1b[8~', { type: 'end' }],
  ['\x1b[3~', { type: 'delete' }],
  ['\x1b[5~', { type: 'pageup' }],
  ['\x1b[6~', { type: 'pagedown' }],
];

const CONTROL: Record<string, Key> = {
  '\r': { type: 'enter' },
  '\n': { type: 'newline' },
  '\t': { type: 'tab' },
  '\x7f': { type: 'backspace' },
  '\x08': { type: 'backspace' },
  '\x01': { type: 'ctrl-a' },
  '\x02': { type: 'ctrl-b' },
  '\x03': { type: 'ctrl-c' },
  '\x04': { type: 'ctrl-d' },
  '\x05': { type: 'ctrl-e' },
  '\x06': { type: 'ctrl-f' },
  '\x0b': { type: 'ctrl-k' },
  '\x0c': { type: 'ctrl-l' },
  '\x14': { type: 'ctrl-t' },
  '\x15': { type: 'ctrl-u' },
  '\x17': { type: 'ctrl-w' },
};

export class KeyParser {
  private buf = '';
  private pasting: string | null = null;

  reset(): void {
    this.buf = '';
    this.pasting = null;
  }

  /** True when an Escape key press is waiting to see whether it starts a longer sequence. */
  get escapePending(): boolean {
    return this.pasting === null && this.buf === '\x1b';
  }

  /** Report a waiting Escape as a key of its own. */
  flushEscape(): Key[] {
    if (!this.escapePending) return [];
    this.buf = '';
    return [{ type: 'escape' }];
  }

  feed(chunk: string): Key[] {
    this.buf += chunk;
    const keys: Key[] = [];
    while (this.buf.length > 0) {
      if (this.pasting !== null) {
        const end = this.buf.indexOf(PASTE_END);
        if (end === -1) {
          // Keep a possible partial end-marker at the tail; flush the rest.
          const keep = PASTE_END.length - 1;
          if (this.buf.length > keep) {
            this.pasting += this.buf.slice(0, this.buf.length - keep);
            this.buf = this.buf.slice(this.buf.length - keep);
          }
          break;
        }
        this.pasting += this.buf.slice(0, end);
        this.buf = this.buf.slice(end + PASTE_END.length);
        keys.push({ type: 'paste', text: this.pasting.replace(/\r\n?/g, '\n').replace(/\x1b\[20[01]~/g, '') });
        this.pasting = null;
        continue;
      }
      const s = this.buf;
      if (s.startsWith(PASTE_START)) {
        this.buf = s.slice(PASTE_START.length);
        this.pasting = '';
        continue;
      }
      if (s[0] === '\x1b') {
        const hit = SEQUENCES.find(([seq]) => s.startsWith(seq));
        if (hit) {
          keys.push(hit[1]);
          this.buf = s.slice(hit[0].length);
          continue;
        }
        if (s.length === 1) break; // lone ESC: wait briefly for the rest
        if (/^\x1b\[[0-9;]*$/.test(s) || /^\x1bO$/.test(s)) break; // incomplete sequence
        const csi = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(s);
        if (csi) {
          // Unknown CSI (function keys, focus events, mouse): ignore.
          this.buf = s.slice(csi[0].length);
          continue;
        }
        keys.push({ type: 'escape' });
        this.buf = s.slice(1);
        continue;
      }
      const ch = s[0];
      const ctrl = CONTROL[ch];
      if (ctrl) {
        keys.push(ctrl);
        this.buf = s.slice(1);
        continue;
      }
      if (ch < ' ') {
        keys.push({ type: 'unknown' });
        this.buf = s.slice(1);
        continue;
      }
      // Printable run up to the next control character or escape.
      let j = 1;
      while (j < s.length && s.charCodeAt(j) >= 32 && s[j] !== '\x7f') j++;
      keys.push({ type: 'text', text: s.slice(0, j) });
      this.buf = s.slice(j);
    }
    return keys;
  }
}

export class Terminal {
  readonly isTTY: boolean;
  readonly out: NodeJS.WriteStream;
  private readonly parser = new KeyParser();
  private handler: ((key: Key) => void) | null = null;
  private dataListener: ((chunk: string) => void) | null = null;
  private started = false;
  private escapeTimer: NodeJS.Timeout | undefined;

  constructor() {
    this.out = process.stdout;
    this.isTTY = !!this.out.isTTY && !!process.stdin.isTTY;
  }

  write(s: string): void {
    this.out.write(s);
  }

  /** Print lines permanently (joined with the interactive EOL). */
  lines(lines: string[], eol = this.isTTY ? '\r\n' : '\n'): void {
    if (lines.length) this.out.write(lines.join(eol) + eol);
  }

  columns(): number {
    return Math.max(40, this.out.columns || (this.isTTY ? 100 : 100));
  }

  rows(): number {
    return Math.max(8, this.out.rows || 30);
  }

  start(): void {
    if (!this.isTTY || this.started) return;
    this.started = true;
    try {
      process.stdin.setRawMode?.(true);
    } catch {
      // ignore
    }
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    this.dataListener = (chunk: string) => {
      clearTimeout(this.escapeTimer);
      for (const k of this.parser.feed(chunk)) this.handler?.(k);
      if (this.parser.escapePending) this.escapeTimer = setTimeout(() => this.parser.flushEscape().forEach((k) => this.handler?.(k)), 60);
    };
    process.stdin.on('data', this.dataListener);
    this.out.write('\x1b[?2004h'); // bracketed paste
  }

  stop(): void {
    if (!this.isTTY || !this.started) return;
    this.started = false;
    clearTimeout(this.escapeTimer);
    this.out.write('\x1b[?2004l\x1b[0m\x1b[?25h');
    if (this.dataListener) process.stdin.off('data', this.dataListener);
    try {
      process.stdin.setRawMode?.(false);
    } catch {
      // ignore
    }
    process.stdin.pause();
  }

  setHandler(handler: ((key: Key) => void) | null): void {
    this.handler = handler;
    this.parser.reset();
  }
}
