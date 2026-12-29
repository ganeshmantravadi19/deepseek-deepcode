import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { stripAnsi } from '../src/ansi.ts';
import { App } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { exitFile, Jobs } from '../src/jobs.ts';
import { repaired, Sessions, type Conversation } from '../src/sessions.ts';
import type { Key } from '../src/term.ts';

function folder(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-sess-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}

const talk = (...messages: any[]): Conversation => ({ messages, usage: { prompt: 5, completion: 1, reasoning: 0, cacheHit: 0, cacheMiss: 5 }, handoverUsage: { prompt: 0, completion: 0, reasoning: 0, cacheHit: 0, cacheMiss: 0 }, turns: 1, compacted: 0, promptTokens: 5, toolsets: ['core', 'web'], jobs: [] });
const user = (content: string): any => ({ role: 'user', content });
const calls = (...ids: string[]): any => ({ role: 'assistant', content: null, tool_calls: ids.map((id) => ({ id, type: 'function', function: { name: 'run_command', arguments: '{}' } })) });

/** A service that answers "reply N" and keeps the requests. */
async function service(t: TestContext, reply?: (n: number, res: http.ServerResponse) => boolean): Promise<{ url: string; sent: any[] }> {
  const sent: any[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      sent.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (reply?.(sent.length, res)) return;
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: `reply ${sent.length}` }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, sent };
}

function screen(cwd: string, url: string, opts: object = {}): { app: any; out: () => string; key: (k: Key) => void } {
  let out = '';
  let handler: ((k: Key) => void) | null = null;
  const app: any = new App({ cwd, config: loadConfig({ DEEPSEEK_API_KEY: 'k', DEEPCODE_API_URL: url, DEEPCODE_SMALL_MODEL: '0', DEEPCODE_HOME: path.join(cwd, 'home') }, cwd), ...opts });
  app.term = { isTTY: true, start() {}, stop() {}, write: (s: string) => { out += s; }, lines: (l: string[]) => { if (l.length) out += l.join('\r\n') + '\r\n'; }, columns: () => 100, rows: () => 30, setHandler: (h: any) => { handler = h; } };
  return { app, out: () => stripAnsi(out), key: (k) => handler!(k) };
}

test('sessions: saved per folder, newest first, without keys, found by id or title', async (t) => {
  const home = folder(t);
  const s = new Sessions(home, path.join(home, 'a'));
  s.save(talk(user('Fix the parser with sk-abcdefghijklmnop1234')), 'm');
  const first = s.current!.id;
  await new Promise((r) => setTimeout(r, 5));
  s.startNew();
  s.save(talk(user('Write the essay')), 'm');
  assert.deepEqual(s.list().map((x) => x.title), ['Write the essay', 'Fix the parser with sk-…']);
  assert.deepEqual(s.find('PARSER').map((x) => x.id), [first]);
  assert.deepEqual(s.find(first.slice(0, 15)).map((x) => x.id), [first]);
  assert.ok(!fs.readFileSync(path.join(s.dir, `${first}.json`), 'utf8').includes('abcdefghij'));
  assert.deepEqual(new Sessions(home, path.join(home, 'b')).list(), []);
  assert.equal(new Sessions(home, path.join(home, 'b')).elsewhere(first), path.join(home, 'a'));
  assert.throws(() => s.open('../../x'), /no conversation/);
  fs.writeFileSync(path.join(s.dir, 'broken.json'), '{');
  assert.equal(s.list().length, 2);
});

test('sessions: two windows with the same conversation do not write over each other; old ones go', (t) => {
  const home = folder(t);
  const a = new Sessions(home, home);
  a.save(talk(user('Shared')), 'm');
  const b = new Sessions(home, home);
  b.open(a.current!.id);
  b.save(talk(user('Shared'), { role: 'assistant', content: 'from b, longer' }), 'm');
  a.save(talk(user('Shared'), { role: 'assistant', content: 'from a' }), 'm');
  assert.notEqual(a.current!.id, b.current!.id);
  assert.match(JSON.stringify(new Sessions(home, home).open(b.current!.id)), /from b/);
  for (let i = 0; i < 55; i++) (a.startNew(), a.save(talk(user(`n${i}`)), 'm'));
  assert.equal(a.list().length, 50);
  assert.ok(a.list().some((x) => x.id === a.current!.id));
});

test('sessions: calls without a result are answered, so that the service accepts the conversation', () => {
  const out = repaired([user('go'), calls('1', '2'), { role: 'tool', tool_call_id: '2', content: 'ok' }, { role: 'tool', tool_call_id: 'x', content: 'stray' }]);
  assert.deepEqual(out.map((m) => m.tool_call_id ?? m.role), ['user', 'assistant', '1', '2']);
  assert.match(String(out[2].content), /not known whether this ran/);
});

test('--continue goes on where the last conversation ended, and exit names the command', async (t) => {
  const cwd = folder(t);
  const { url, sent } = await service(t);
  const one = screen(cwd, url);
  await one.app.runTurn('Remember the number 7');
  one.app.printExitSummary();
  const id = /deepcode --resume (\S+)/.exec(one.out())![1];

  const two = screen(cwd, url, { continueLast: true });
  two.app.editor.ask = async () => null;
  await two.app.run();
  assert.match(two.out(), /Resumed Remember the number 7/);
  assert.match(two.out(), /reply 1/);
  await two.app.runTurn('Which number?');
  assert.deepEqual(sent[1].messages.slice(1).map((m: any) => m.content), ['Remember the number 7', 'reply 1', 'Which number?']);
  assert.match(sent[1].messages[0].content, /conversation was reopened/);
  assert.equal(two.app.sessions.current.id, id);

  await two.app.handleSlash('/clear');
  await two.app.runTurn('Something new');
  assert.equal(two.app.sessions.list().length, 2);
});

test('--resume without an id lets the user choose with the arrows or by typing', async (t) => {
  const cwd = folder(t);
  const { url } = await service(t);
  const s = new Sessions(path.join(cwd, 'home'), cwd);
  for (const title of ['Alpha work', 'Beta work', 'Gamma work']) {
    s.startNew();
    s.save(talk(user(title), { role: 'assistant', content: 'ok' }), 'm');
    await new Promise((r) => setTimeout(r, 5));
  }
  const pick = async (keys: Key[]): Promise<string | undefined> => {
    const w = screen(cwd, url);
    const done = w.app.resumeFrom('');
    for (const k of keys) w.key(k);
    await done;
    return w.app.sessions.current?.title;
  };
  assert.equal(await pick([{ type: 'down' }, { type: 'enter' }]), 'Beta work');
  assert.equal(await pick([{ type: 'text', text: 'alp' }, { type: 'enter' }]), 'Alpha work');
  assert.equal(await pick([{ type: 'text', text: 'zzz' }, { type: 'enter' }, { type: 'escape' }]), undefined);
});

function cli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--no-warnings', path.join(import.meta.dirname, '..', 'src', 'cli.ts'), ...args], { env });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.stdin.end();
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('a window closed in the middle of a request loses nothing, and one-shot runs can go on with it', { timeout: 60_000 }, async (t) => {
  const cwd = folder(t);
  const { url, sent } = await service(t, (n, res) => {
    if (n > 2) return false;
    if (n === 2) return true; // never answers: deepcode is killed while it waits
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'list_dir', arguments: '{"path":"."}' } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
    return true;
  });
  const env = { ...process.env, DEEPSEEK_API_KEY: 'k', DEEPCODE_API_URL: url, DEEPCODE_SMALL_MODEL: '0', DEEPCODE_HOME: path.join(cwd, 'home') };
  const src = (f: string): string => JSON.stringify(new URL(`../src/${f}`, import.meta.url).href);
  const victim = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', `const { App } = await import(${src('app.ts')}); const { loadConfig } = await import(${src('config.ts')});
    const app = new App({ cwd: ${JSON.stringify(cwd)}, config: loadConfig(process.env, ${JSON.stringify(cwd)}) }); await app.runTurn('Look around');`], { env, stdio: 'ignore' });
  after(() => victim.kill());
  for (let i = 0; i < 400 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(sent.length, 2);
  victim.kill('SIGKILL');

  const r = await cli(['-p', '--json', '--continue', '--cwd', cwd, 'continue'], env);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.deepEqual(sent[2].messages.slice(1).map((m: any) => m.role), ['user', 'assistant', 'tool', 'user']);
  const id = JSON.parse(r.stdout).session_id;
  const [again, unknown, both, fresh] = await Promise.all([
    cli(['-p', '--json', '--resume', id, '--cwd', cwd, 'more'], env),
    cli(['-p', '--json', '--resume', 'nothing-like-it', '--cwd', cwd, 'x'], env),
    cli(['-p', '--json', '-c', '-r', id, '--cwd', cwd, 'x'], env),
    cli(['-p', '--json', '--cwd', cwd, 'x'], env),
  ]);
  assert.equal(JSON.parse(again.stdout).session_id, id);
  assert.match(JSON.parse(unknown.stdout).error, /no conversation of this folder fits/);
  assert.match(JSON.parse(both.stdout).error, /either --continue or --resume/);
  assert.equal(JSON.parse(fresh.stdout).session_id, undefined);
  assert.equal(new Sessions(path.join(cwd, 'home'), cwd).list().length, 1);
});

test('background commands of a reopened conversation: ended, running or gone', async (t) => {
  const log = path.join(folder(t), 'J1.log');
  const job = { id: 'J1', command: 'train', log, pid: process.pid, startedAt: Date.now(), ended: '', told: false };
  const jobs = new Jobs();
  jobs.restore([job, { ...job, id: 'J2', log: `${log}2`, startedAt: 0 }]);
  assert.deepEqual(jobs.list.map((j) => j.ended), ['', 'an unknown exit code']);
  setTimeout(() => fs.writeFileSync(exitFile(log), '4'), 100);
  await jobs.wait(jobs.list[0], 10_000);
  assert.equal(jobs.list[0].ended, 'exit code 4');
});
