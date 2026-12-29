import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { stringWidth, stripAnsi } from '../src/ansi.ts';
import { App } from '../src/app.ts';
import { isPlaceholderKey, loadConfig } from '../src/config.ts';
import type { Key } from '../src/term.ts';
import { OutputPreview, approvalLine, bannerLines, commandCardLines, errorLines } from '../src/ui.ts';

const until = async (ok: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 1000; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`never happened: ${what}`);
};

test('screen: a running command and every wait for the model show that work goes on', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-app-'));
  fs.writeFileSync(path.join(cwd, 'slow.mjs'), "for (let i = 1; i <= 30; i++) console.log('line ' + i);\nsetTimeout(() => {}, 700);\n");
  let requests = 0;
  const server = http.createServer((_req, res) => {
    const n = ++requests;
    const delta = n === 1 ? { tool_calls: [{ index: 0, id: 'c1', function: { name: 'run_command', arguments: '{"command":"node slow.mjs"}' } }] } : { content: 'All done.' };
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: n === 1 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
    }, 300);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => {
    server.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  let out = '';
  let handler: ((k: Key) => void) | null = null;
  const term = { isTTY: true, write: (s: string) => { out += s; }, lines: (l: string[]) => { if (l.length) out += l.join('\r\n') + '\r\n'; }, columns: () => 100, rows: () => 30, setHandler: (h: typeof handler) => { handler = h; } };
  const app = new App({ cwd, config: loadConfig({ DEEPSEEK_API_KEY: 'k', DEEPCODE_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, DEEPCODE_HOME: cwd }, cwd) });
  Object.assign(app, { term });
  const turn = (app as unknown as { runTurn(s: string): Promise<void> }).runTurn('go');

  await until(() => out.includes('Run this command?'), 'the question');
  handler!({ type: 'enter' });
  assert.match(stripAnsi(out), /press y, n, a or e/); // Enter is answered, not ignored
  const asked = out.length;
  handler!({ type: 'text', text: 'y' });
  await until(() => /Running .*Ctrl\+C stops it · \d+ more lines/.test(stripAnsi(out.slice(asked))), 'the running line');
  await until(() => out.includes('exit 0'), 'the result');
  const ended = out.indexOf('exit 0');
  await turn;
  const screen = stripAnsi(out);
  assert.match(stripAnsi(out.slice(ended)), /Thinking/); // also while waiting for the second step
  assert.match(screen, /line 6\r\n/);
  assert.doesNotMatch(screen, /line 7\r\n/);
  assert.match(screen, /… 20 more lines \(the model gets them\)\r\n.*line 27\r\n.*line 28\r\n.*line 29\r\n.*line 30\r\n/);
  assert.match(screen, /All done\./);
});

test('screen: output preview keeps the start and the end', () => {
  const p = new OutputPreview();
  assert.deepEqual(['a', '', '', 'b'].map((l) => p.add(l)), [true, true, false, true]);
  assert.deepEqual(p.rest(), []);
  const q = new OutputPreview();
  for (let i = 1; i <= 8; i++) q.add(String(i));
  assert.deepEqual(q.rest(), ['7', '8']); // nothing left out, so no note
});

test('screen: boxes have one width and the question fits a normal window', () => {
  const w = 96;
  const widths = [bannerLines({ model: 'm', cwd: '/x', thinking: 'on', approveMode: 'ask', width: w }), commandCardLines('ls', w), errorLines('bad', w)].flat().map((l) => stringWidth(l));
  assert.deepEqual([...new Set(widths)], [w]);
  for (const kind of ['command', 'diff'] as const) assert.ok(stringWidth(approvalLine('run_command', kind)) < 80);
});

test('example text in place of the API key is recognised, real-looking keys are not', () => {
  for (const k of ['your-api-key-here', 'sk-your-key', 'YOUR_API_KEY', 'sk-xxxxxxxx', 'changeme']) assert.equal(isPlaceholderKey(k), true, k);
  for (const k of [undefined, '', 'k', 'sk-0123456789abcdef0123456789abcdef', 'ollama']) assert.equal(isPlaceholderKey(k), false, String(k));
});

test('screen: the handover question names the model and where the files go, and only y agrees', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-app-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const bad = { tool_calls: [{ index: 0, id: 'c', function: { name: 'read_file', arguments: '{"path":"nope.txt"}' } }] };
  for (const answer of ['y', 'n']) {
    let out = '';
    let handler: ((k: Key) => void) | null = null;
    const hosts: string[] = [];
    const term = { isTTY: true, write: (s: string) => { out += s; }, lines: (l: string[]) => { if (l.length) out += l.join('\r\n') + '\r\n'; }, columns: () => 100, rows: () => 30, setHandler: (h: typeof handler) => { handler = h; } };
    const app = new App({ cwd, config: loadConfig({ DEEPSEEK_API_KEY: 'sk-0123456789abcdef', DEEPCODE_API_URL: 'http://localhost:1/v1/chat/completions', DEEPCODE_MODEL: 'qwen3:8b', DEEPCODE_HOME: cwd }, cwd) });
    const fetchImpl = async (url: string): Promise<Response> => {
      hosts.push(new URL(url).host);
      const delta = url.includes('localhost') ? (hosts.length <= 3 ? bad : { content: '' }) : { content: 'Solved it.' };
      return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    };
    Object.assign(app, { term });
    Object.assign(app.agent, { fetchImpl });
    const turn = (app as unknown as { runTurn(s: string): Promise<void> }).runTurn('go');
    await until(() => out.includes('Hand over to deepseek-flash?'), 'the question');
    handler!({ type: 'enter' }); // not an answer
    assert.ok(!hosts.includes('api.deepseek.com'));
    handler!({ type: 'text', text: answer });
    await turn;
    const screen = stripAnsi(out).replace(/\s+/g, ' ');
    assert.match(screen, /sent to api\.deepseek\.com, and uses your DeepSeek balance/);
    assert.equal(hosts.includes('api.deepseek.com'), answer === 'y');
    assert.equal(screen.includes('Solved it.'), answer === 'y');
  }
});

test('screen: at the step limit it asks whether to go on; no gives a status report, Ctrl+C just stops', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-app-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [answer, requests, shown] of [['y', 3, 'All done.'], ['n', 3, 'Half is done.'], ['ctrl-c', 2, 'Turn cancelled']] as const) {
    let out = '';
    let handler: ((k: Key) => void) | null = null;
    let calls = 0;
    const term = { isTTY: true, write: (s: string) => { out += s; }, lines: (l: string[]) => { if (l.length) out += l.join('\r\n') + '\r\n'; }, columns: () => 100, rows: () => 30, setHandler: (h: typeof handler) => { handler = h; } };
    const app = new App({ cwd, config: loadConfig({ DEEPSEEK_API_KEY: 'sk-0123456789abcdef', DEEPCODE_API_URL: 'https://api.example.test/v1', DEEPCODE_MAX_ITERATIONS: '2', DEEPCODE_HOME: cwd }, cwd) });
    const fetchImpl = async (_url: string, init: { body: string }): Promise<Response> => {
      calls++;
      const closing = /step limit of this turn/.test(init.body);
      const delta = calls <= 2 ? { tool_calls: [{ index: 0, id: `c${calls}`, function: { name: 'list_dir', arguments: '{"path":"."}' } }] } : { content: closing ? 'Half is done.' : 'All done.' };
      return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: calls <= 2 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    };
    Object.assign(app, { term });
    Object.assign(app.agent, { fetchImpl });
    const turn = (app as unknown as { runTurn(s: string): Promise<void> }).runTurn('go');
    await until(() => out.includes('Go on for up to 2 more?'), 'the question');
    handler!(answer === 'ctrl-c' ? { type: 'ctrl-c' } : { type: 'text', text: answer });
    await turn;
    assert.equal(calls, requests, answer);
    assert.ok(stripAnsi(out).includes(shown), answer);
  }
});
