import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setColorEnabled, stringWidth, stripAnsi, style, truncateAnsi, wrapAnsi } from '../src/ansi.ts';
import { buildRows, diffArrays, diffLines, diffStats, splitLines, summarizeDiff } from '../src/diff.ts';
import { renderInline, renderMarkdown } from '../src/markdown.ts';

setColorEnabled(true);

test('ansi: stringWidth ignores ANSI and counts wide chars', () => {
  assert.equal(stringWidth('\x1b[31mhello\x1b[0m'), 5);
  assert.equal(stringWidth('你好'), 4);
  assert.equal(stripAnsi(style('hi', { fg: '#ff0000', bold: true })), 'hi');
});

test('ansi: wrapAnsi keeps every visible line within width and preserves words', () => {
  const text = 'the quick brown fox jumps over the lazy dog and keeps running far away';
  const lines = wrapAnsi(text, 20);
  for (const l of lines) assert.ok(stringWidth(l) <= 20, `line too wide: ${JSON.stringify(l)}`);
  assert.equal(lines.join(' ').replace(/\s+/g, ' '), text);
});

test('ansi: wrapAnsi carries styles across line breaks without leaking', () => {
  const styled = style('one two three four five six', { fg: '#ff0000', bold: true });
  const lines = wrapAnsi(styled, 8);
  assert.ok(lines.length > 1);
  for (const l of lines) {
    assert.ok(l.startsWith('\x1b['), 'continuation line should re-open the style');
    assert.ok(l.endsWith('\x1b[0m'), 'line should be reset');
    assert.ok(stringWidth(l) <= 8);
  }
});

test('ansi: truncateAnsi respects visible width', () => {
  const s = style('abcdefghij', { fg: '#00ff00' });
  const cut = truncateAnsi(s, 6);
  assert.ok(stringWidth(cut) <= 6);
  assert.ok(stripAnsi(cut).endsWith('…'));
  assert.ok(stripAnsi(cut).startsWith('abcde'));
});

test('diff: identical content has no rows', () => {
  const s = 'a\nb\nc\n';
  const ops = diffLines(s, s);
  assert.equal(diffStats(ops).add, 0);
  assert.equal(diffStats(ops).del, 0);
  assert.deepEqual(buildRows(ops), []);
});

test('diff: replace/insert/delete are represented and rebuild both sides', () => {
  const a = ['one', 'two', 'three', 'four', 'five'];
  const b = ['one', 'TWO', 'three', 'inserted', 'four', 'five', 'six'];
  const ops = diffArrays(a, b);
  const rebuiltA = ops.filter((o) => o.type !== 'add').map((o) => o.text);
  const rebuiltB = ops.filter((o) => o.type !== 'del').map((o) => o.text);
  assert.deepEqual(rebuiltA, a);
  assert.deepEqual(rebuiltB, b);
  const stats = diffStats(ops);
  assert.equal(stats.add, 3);
  assert.equal(stats.del, 1);
  const rows = buildRows(ops, 3);
  assert.ok(rows.some((r) => r.kind === 'del' && r.text === 'two'));
  assert.ok(rows.some((r) => r.kind === 'add' && r.text === 'TWO'));
});

test('diff: multiple far-apart changes produce hunk headers', () => {
  const a = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  const b = [...a];
  b[2] = 'changed 2';
  b[25] = 'changed 25';
  const s = summarizeDiff(a.join('\n'), b.join('\n'), 2);
  assert.equal(s.add, 2);
  assert.equal(s.del, 2);
  assert.ok(s.rows.some((r) => r.kind === 'hunk' && r.text.startsWith('@@')));
  assert.ok(s.rows.some((r) => r.kind === 'hunk' && r.text === '⋮'));
});

test('diff: splitLines drops a single trailing newline only', () => {
  assert.deepEqual(splitLines('a\nb\n'), ['a', 'b']);
  assert.deepEqual(splitLines('a\n\n'), ['a', '']);
  assert.deepEqual(splitLines(''), []);
});

test('markdown: inline formatting strips markers and keeps text', () => {
  const out = stripAnsi(renderInline('**bold** and *italic* and `code` and ~~old~~ and [site](https://x.test)'));
  assert.ok(out.includes('bold'));
  assert.ok(!out.includes('**'));
  assert.ok(out.includes('code'));
  assert.ok(out.includes('old'));
  assert.ok(out.includes('site'));
  assert.ok(out.includes('https://x.test'));
});

test('markdown: blocks render headings, lists, code and tables without overflowing width', () => {
  const md = [
    '# Title',
    '',
    'Intro paragraph with **bold** text that is long enough to wrap across several lines at a narrow width setting.',
    '',
    '- first item',
    '- second item with `code`',
    '  1. nested numbered',
    '',
    '```ts',
    'const x: number = 1; // comment',
    'console.log("hi", x)',
    '```',
    '',
    '| Name | Value |',
    '|---|---|',
    '| alpha | 1 |',
    '| beta | 22 |',
    '',
    '> a quoted line',
    '',
    '---',
  ].join('\n');
  const width = 46;
  const lines = renderMarkdown(md, width);
  const plain = lines.map((l) => stripAnsi(l));
  for (const l of plain) assert.ok(stringWidth(l) <= width, `line exceeds width (${stringWidth(l)}): ${l}`);
  assert.ok(plain.some((l) => l.includes('Title')));
  assert.ok(plain.some((l) => l.includes('•') && l.includes('first item')));
  assert.ok(plain.some((l) => l.includes('ts') && l.includes('╭')));
  assert.ok(plain.some((l) => l.includes('const x: number = 1')));
  assert.ok(plain.some((l) => l.includes('alpha') && l.includes('│')));
  assert.ok(plain.some((l) => l.includes('│') && l.includes('quoted line')));
  assert.ok(lines.length > 10);
});

test('markdown: streaming partial fence does not crash and closes the box', () => {
  const partial = 'Here is code:\n\n```python\ndef f():\n    return 1';
  const lines = renderMarkdown(partial, 60);
  const plain = lines.map((l) => stripAnsi(l));
  assert.ok(plain.some((l) => l.includes('def f():')));
  assert.ok(plain[plain.length - 1].includes('╰'));
});

test('markdown: empty input yields no lines', () => {
  assert.deepEqual(renderMarkdown('', 50), []);
  assert.deepEqual(renderMarkdown('   \n\n', 50), []);
});
