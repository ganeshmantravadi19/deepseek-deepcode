/**
 * Persistent input history: ~/.deepcode/history.jsonl (one JSON string per line).
 */
import fs from 'node:fs';
import path from 'node:path';

export class InputHistory {
  items: string[] = [];
  readonly file: string;
  readonly max: number;

  constructor(file: string, max = 500) {
    this.file = file;
    this.max = max;
  }

  load(): void {
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      const items: string[] = [];
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const v = JSON.parse(line) as unknown;
          if (typeof v === 'string' && v.trim()) items.push(v);
        } catch {
          // skip corrupt line
        }
      }
      this.items = items.slice(-this.max);
    } catch {
      this.items = [];
    }
  }

  add(entry: string): void {
    const t = entry.replace(/\s+$/, '');
    if (!t.trim()) return;
    if (this.items[this.items.length - 1] === t) return;
    this.items.push(t);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // Prompts can hold private text: readable by this user only (POSIX; Windows profiles are private already).
      fs.appendFileSync(this.file, JSON.stringify(t) + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch {
      // history persistence is best-effort
    }
  }
}
