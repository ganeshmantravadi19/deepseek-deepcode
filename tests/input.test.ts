import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeyParser, type Key } from '../src/term.ts';
import { Editor } from '../src/editor.ts';
import { LiveRegion } from '../src/live.ts';

class FakeTerminal {
  written = '';
  handler: ((k: Key) => void) | null = null;
  cols = 80;
  rowsN = 30;
  setHandler(h: ((k: Key) => void) | null): void {
    this.handler = h;
  }
  write(s: string): void {
    this.written += s;
  }
  columns(): number {
    return this.cols;
  }
  rows(): number {
    return this.rowsN;
  }
  feed(...keys: Key[]): void {
    for (const k of keys) this.handler?.(k);
  }
}

test('key parser: sequences split across chunks, paste and control keys', () => {
  const p = new KeyParser();
  assert.deepEqual(p.feed('\x1b['), []);
  assert.deepEqual(p.feed('A'), [{ type: 'up' }]);
  assert.deepEqual(p.feed('\x1b[B\x1b[3~'), [{ type: 'down' }, { type: 'delete' }]);
  assert.deepEqual(p.feed('ab'), [{ type: 'text', text: 'ab' }]);
  assert.deepEqual(p.feed('\r'), [{ type: 'enter' }]);
  assert.deepEqual(p.feed('\n'), [{ type: 'newline' }]);
  assert.deepEqual(p.feed('\x03'), [{ type: 'ctrl-c' }]);
  assert.deepEqual(p.feed('\x7f'), [{ type: 'backspace' }]);
  // Bracketed paste split across chunks, with newlines normalised.
  assert.deepEqual(p.feed('\x1b[200~line1\r'), []);
  const rest = p.feed('\nline2\x1b[201~x');
  assert.deepEqual(rest, [{ type: 'paste', text: 'line1\nline2' }, { type: 'text', text: 'x' }]);
  assert.deepEqual(p.feed('\x1b[13;2u'), [{ type: 'newline' }]);
});

test('editor: typing, newline insertion and submission', async () => {
  const fake = new FakeTerminal();
  const ed = new Editor(fake as never);
  const p = ed.ask({ text: '> ', width: 2 });
  fake.feed({ type: 'text', text: 'hello' }, { type: 'newline' }, { type: 'text', text: 'world' }, { type: 'enter' });
  assert.equal(await p, 'hello\nworld');
  assert.equal(fake.written.includes('hello'), true);
});

test('editor: Ctrl+C clears a non-empty line, double Ctrl+C on empty exits', async () => {
  const fake = new FakeTerminal();
  const ed = new Editor(fake as never);
  let resolved: string | null | undefined;
  const p = ed.ask({ text: '> ', width: 2 }).then((v) => {
    resolved = v;
    return v;
  });
  fake.feed({ type: 'text', text: 'abc' }, { type: 'ctrl-c' });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(resolved, undefined, 'first Ctrl+C with text clears instead of resolving');
  fake.feed({ type: 'text', text: 'ok' }, { type: 'enter' });
  assert.equal(await p, 'ok');

  const p2 = ed.ask({ text: '> ', width: 2 });
  fake.feed({ type: 'ctrl-c' });
  fake.feed({ type: 'ctrl-c' });
  assert.equal(await p2, null);
});

test('editor: history navigation and Ctrl+U / Ctrl+W editing', async () => {
  const fake = new FakeTerminal();
  const ed = new Editor(fake as never);
  ed.setHistory(['first command', 'second command']);
  const p1 = ed.ask({ text: '> ', width: 2 });
  fake.feed({ type: 'up' }, { type: 'enter' });
  assert.equal(await p1, 'second command');
  const p2 = ed.ask({ text: '> ', width: 2 });
  fake.feed({ type: 'up' }, { type: 'up' }, { type: 'enter' });
  assert.equal(await p2, 'first command');
  const p3 = ed.ask({ text: '> ', width: 2 });
  fake.feed({ type: 'text', text: 'keep tail' }, { type: 'ctrl-w' }, { type: 'text', text: 'head' }, { type: 'enter' });
  assert.equal(await p3, 'keep head');
  const p4 = ed.ask({ text: '> ', width: 2 });
  fake.feed({ type: 'text', text: 'junk' }, { type: 'ctrl-u' }, { type: 'text', text: 'clean' }, { type: 'enter' });
  assert.equal(await p4, 'clean');
});

test('editor: tab completes slash commands and cycles candidates', async () => {
  const fake = new FakeTerminal();
  const ed = new Editor(fake as never, { completer: (t) => ['/help', '/clear', '/cost'].filter((c) => c.startsWith(t)) });
  const p = ed.ask({ text: '> ', width: 2 });
  fake.feed({ type: 'text', text: '/c' }, { type: 'tab' }, { type: 'tab' }, { type: 'enter' });
  assert.equal(await p, '/cost');
});

test('LiveRegion: commits overflow lines, finishes the rest, and erases cleanly', () => {
  let out = '';
  const region = new LiveRegion({ write: (s) => (out += s), rows: () => 6 });
  region.update(['l1', 'l2', 'l3', 'l4', 'l5'], 3);
  // maxLive is clamped to rows-1 = 5, so nothing is committed with 5 lines at override 3 → commits 2.
  assert.ok(out.startsWith('l1\r\nl2\r\n'));
  out = '';
  region.update(['l1', 'l2', 'l3', 'l4', 'l5', 'l6'], 3);
  // Previous live lines are erased first (cursor up), l3 committed permanently, then l4..l6 live.
  assert.ok(out.includes('\x1b[2A\r\x1b[J'));
  assert.ok(out.includes('l3\r\n'));
  assert.ok(out.endsWith('l4\r\nl5\r\nl6'));
  out = '';
  region.finish(['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7']);
  assert.ok(out.includes('l7\r\n'));
  assert.ok(out.includes('l4'));
  assert.ok(!out.includes('l1') && !out.includes('l2') && !out.includes('l3'), 'committed lines are not printed again on finish');
  out = '';
  region.reset();
  region.update(['a', 'b'], 5);
  out = '';
  region.clear();
  assert.equal(out, '\x1b[1A\r\x1b[J');
});
test('editor: shows a slash-command hint line while typing a slash', async () => {
  const fake = new FakeTerminal();
  const ed = new Editor(fake as never, { hint: (t) => (t.trimStart().startsWith('/') ? 'HINT:' + t : null) });
  const p = ed.ask({ text: '> ', width: 2 });
  fake.feed({ type: 'text', text: '/th' });
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(fake.written.includes('HINT:/th'), 'hint is rendered under the prompt');
  fake.feed({ type: 'text', text: 'i' });
  fake.feed({ type: 'backspace' });
  fake.feed({ type: 'enter' });
  assert.equal(await p, '/th');
  // Hints disappear once the line no longer starts with a slash command.
  const fake2 = new FakeTerminal();
  const ed2 = new Editor(fake2 as never, { hint: (t) => (t.trimStart().startsWith('/') ? 'HINT:' + t : null) });
  const p2 = ed2.ask({ text: '> ', width: 2 });
  fake2.feed({ type: 'text', text: 'plain text' });
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(!fake2.written.includes('HINT:'), 'no hint for non-slash input');
  fake2.feed({ type: 'enter' });
  assert.equal(await p2, 'plain text');
});

test('editor: the cursor stands right after the typed text, on every row', () => {
  /** Column of the cursor after the last redraw. */
  const column = (fake: FakeTerminal): number => Number(/\r(?:\x1b\[(\d+)C)?\x1b\[\?25h$/.exec(fake.written)?.[1] ?? 0);
  const fake = new FakeTerminal();
  const ed = new Editor(fake as never);
  void ed.ask({ text: '> ', width: 2 });
  assert.equal(column(fake), 2); // empty: after the prompt
  fake.feed({ type: 'text', text: 'hello' });
  assert.equal(column(fake), 7);
  fake.feed({ type: 'left' });
  assert.equal(column(fake), 6);
  fake.feed({ type: 'right' }, { type: 'text', text: '日本' });
  assert.equal(column(fake), 11); // wide characters take two columns
  fake.feed({ type: 'newline' }, { type: 'text', text: 'ab' });
  assert.equal(column(fake), 4); // further rows are indented like the first
});
