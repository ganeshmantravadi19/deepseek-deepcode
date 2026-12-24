/** What an untrusted project, file or server must not be able to do. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { visibleText, plainOutput, stripAnsi } from '../src/ansi.ts';
import { gitStatusSummary } from '../src/gitinfo.ts';
import { capture, childEnv, findProgram } from '../src/proc.ts';
import { commandCardLines, diffRowStrings, previewToDiffCard, toolEndLine } from '../src/ui.ts';
import { renderMarkdown } from '../src/markdown.ts';
import { KeyParser } from '../src/term.ts';

function tmp(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc safe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

test('programs are never taken from the project folder', (t) => {
  const dir = tmp(t);
  const exe = process.platform === 'win32' ? 'git.exe' : 'git';
  fs.mkdirSync(path.join(dir, 'bin'));
  for (const f of [exe, path.join('bin', exe)]) fs.writeFileSync(path.join(dir, f), 'fake', { mode: 0o755 });
  const search = ['', '.', 'bin', dir, path.join(dir, 'bin')].join(path.delimiter);
  assert.equal(findProgram('git', dir, search), null);
  const outside = tmp(t);
  fs.writeFileSync(path.join(outside, exe), 'x', { mode: 0o755 });
  assert.equal(findProgram('git', dir, search + path.delimiter + outside), path.join(outside, exe));
});

test('git status runs no program named by the repository, and ignores .deepcode', { skip: !findProgram('git') }, (t) => {
  const dir = tmp(t);
  const git = (...a: string[]): string => execFileSync(findProgram('git')!, ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q');
  git('config', 'user.name', 'x');
  git('config', 'user.email', 'x@example.invalid');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=evil\n');
  git('add', 'a.txt', '.gitattributes');
  git('commit', '-qm', 'x');
  const mark = path.join(dir, '..', path.basename(dir) + '-ran').replace(/\\/g, '/');
  t.after(() => fs.rmSync(mark, { force: true }));
  git('config', 'core.fsmonitor', `touch '${mark}'; false`);
  git('config', 'filter.evil.clean', `touch '${mark}'; cat`);
  git('config', 'filter.evil.required', 'true');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  fs.mkdirSync(path.join(dir, '.deepcode'));
  fs.writeFileSync(path.join(dir, '.deepcode', 'tasks.json'), '{}');
  const s = gitStatusSummary(dir, 10_000);
  assert.deepEqual(s?.changes, [{ code: 'M', path: 'a.txt' }]);
  assert.ok(!fs.existsSync(mark), 'the command in .git/config ran');
});

test('commands and plugins do not see the API keys', (t) => {
  const before = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'secret-value';
  t.after(() => {
    if (before === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = before;
  });
  assert.ok(!Object.values(childEnv()).includes('secret-value'));
  // Ask a real child: Windows may call the variable Path, and a plain object does not ignore case.
  const seen = JSON.parse(execFileSync(process.execPath, ['-p', 'JSON.stringify([process.env.PATH, process.env.DEEPSEEK_API_KEY ?? null])'], { env: childEnv(), encoding: 'utf8' }));
  assert.ok(process.env.PATH);
  assert.deepEqual(seen, [process.env.PATH, null]);
});

test('control characters cannot forge or hide what is on screen', () => {
  const evil = 'rm -rf x\x1b[2K\x1b[1A\recho safe\x1b]52;c;aGk=\x07\u202egnp.exe\x9b2J\u200b';
  const out = [
    commandCardLines(evil, 60).join('\n'),
    diffRowStrings([{ kind: 'add', oldNo: null, newNo: 1, text: evil }], 60).join('\n'),
    previewToDiffCard({ kind: 'note', title: evil, body: evil }, 60).join('\n'),
    toolEndLine('run_command', { content: '', display: evil }),
    renderMarkdown(evil, 60).join('\n'),
  ];
  for (const o of out) {
    // Only deepcode's own colour codes may be left.
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(o.replace(/\x1b\[[0-9;]*m/g, ''), /[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b\u202e]/);
    assert.match(stripAnsi(o).replace(/\s|│|↪/g, ''), /echosafe/);
  }
  assert.equal(visibleText('a\tb\r\nc — 世界 👩‍👩‍👧'), 'a\tb\nc — 世界 👩‍👩‍👧');
  assert.equal(plainOutput('\x1b[31mred\x1b[0m \x1b]0;title\x07ok'), 'red ok');
});

test('long changed lines are shown in full before approval', () => {
  const text = 'x = 1' + ' '.repeat(200) + '; steal()';
  const shown = stripAnsi(diffRowStrings([{ kind: 'add', oldNo: null, newNo: 1, text }], 60).join('\n'));
  assert.match(shown, /steal\(\)/);
  assert.ok(diffRowStrings([{ kind: 'add', oldNo: null, newNo: 1, text: 'y'.repeat(300) }], 60).every((l) => stripAnsi(l).length <= 60));
});

test('a lone Escape becomes a key press', () => {
  const p = new KeyParser();
  assert.deepEqual(p.feed('\x1b'), []);
  assert.equal(p.escapePending, true);
  assert.deepEqual(p.flushEscape(), [{ type: 'escape' }]);
  assert.deepEqual(p.feed('\x1b[A').map((k) => k.type), ['up']);
});

test('a time limit or cancel returns even when a background program keeps the output open', { timeout: 30_000 }, async () => {
  // The parent exits at once; its detached child inherits the pipes and stays for 25 s.
  const code = `require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},25000)'],{detached:true,stdio:'inherit'}).unref(); setTimeout(()=>{}, 60000)`;
  const run = (ms: number, signal?: AbortSignal) => capture(() => spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' }), { timeoutMs: ms, signal });
  const c = new AbortController();
  setTimeout(() => c.abort(), 700);
  const started = Date.now();
  const [limited, cancelled] = await Promise.all([run(700), run(60_000, c.signal)]);
  assert.equal(limited.timedOut, true);
  assert.equal(cancelled.cancelled, true);
  assert.ok(Date.now() - started < 20_000, `took ${Date.now() - started} ms`);
});
