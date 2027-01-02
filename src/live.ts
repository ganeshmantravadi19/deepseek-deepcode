/**
 * LiveRegion: redraws a block of lines in place at the bottom of the terminal.
 *
 * The live area is capped to one line less than the screen height; when the
 * content grows past that, top lines are committed permanently to scrollback
 * and only the tail stays live. This keeps cursor-up escapes inside the
 * visible screen.
 */

export interface LiveWriter {
  write: (s: string) => void;
  rows: () => number;
}

export class LiveRegion {
  private readonly out: LiveWriter;
  /** Lines printed permanently above the live area (counted against the current logical line list). */
  private committed = 0;
  /** Number of lines currently drawn in the live area. */
  private drawn = 0;
  private footer: string[] = [];
  private last: { lines: string[]; max?: number } = { lines: [] };

  constructor(out: LiveWriter) {
    this.out = out;
  }

  get committedCount(): number {
    return this.committed;
  }

  get liveHeight(): number {
    return this.drawn;
  }

  private maxLive(): number {
    const rows = Math.max(6, this.out.rows());
    return Math.max(1, rows - 1);
  }

  /** Lines that stay below the live content, each at most one screen row. They are never committed to scrollback. */
  setFooter(lines: string[]): void {
    this.footer = lines;
    if (this.drawn > 0) this.update(this.last.lines, this.last.max);
  }

  private eraseLive(): void {
    if (this.drawn > 0) {
      const up = this.drawn - 1;
      this.out.write(`${up > 0 ? `\x1b[${up}A` : ''}\r\x1b[J`);
      this.drawn = 0;
    }
  }

  /**
   * Replace the live content with `lines`. Lines before `this.committedCount`
   * are already on screen. When more than maxLive lines remain, the excess is
   * printed permanently (with a trailing newline) before drawing the tail.
   */
  update(lines: string[], maxLiveOverride?: number): void {
    this.last = { lines, max: maxLiveOverride };
    const room = Math.max(1, this.maxLive() - this.footer.length);
    const maxLive = Math.max(1, Math.min(maxLiveOverride ?? room, room));
    this.eraseLive();
    if (lines.length < this.committed) {
      // Content shrank (e.g. a re-render changed line count). Restart commit tracking gracefully:
      // treat all previously committed lines as fixed and draw from there.
      this.committed = Math.min(this.committed, lines.length);
    }
    const pending = lines.length - this.committed;
    if (pending > maxLive) {
      const toCommit = pending - maxLive;
      const chunk = lines.slice(this.committed, this.committed + toCommit);
      if (chunk.length) {
        this.out.write(chunk.join('\r\n') + '\r\n');
        this.committed += chunk.length;
      }
    }
    const live = [...lines.slice(this.committed), ...this.footer];
    if (live.length) {
      this.out.write(live.join('\r\n'));
      this.drawn = live.length;
    }
  }

  /** Erase the live area, leaving committed lines in place. */
  clear(): void {
    this.eraseLive();
  }

  /** Erase the live area and print the remaining (uncommitted) lines permanently. */
  finish(lines: string[]): void {
    this.eraseLive();
    const remaining = lines.slice(Math.min(this.committed, lines.length));
    if (remaining.length) {
      this.out.write(remaining.join('\r\n') + '\r\n');
    }
    this.committed = lines.length;
  }

  /** Reset after finishing so the region can be reused. */
  reset(): void {
    this.committed = 0;
    this.drawn = 0;
  }
}
