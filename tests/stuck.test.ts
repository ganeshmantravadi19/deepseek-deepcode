import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent, type ApprovalRequest, type HandoverRequest } from '../src/agent.ts';
import { loadConfig } from '../src/config.ts';
import { brokenAfter, editWarnings, failedCount, moveHint } from '../src/small.ts';

const LOCAL = { DEEPCODE_API_URL: 'http://localhost:11434/v1/chat/completions', DEEPCODE_MODEL: 'qwen2.5:3b' };
const KEY = 'sk-0123456789abcdef';

function project(t: TestContext, files: Record<string, string>): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-stuck-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [n, text] of Object.entries(files)) fs.writeFileSync(path.join(cwd, n), text);
  return cwd;
}

const call = (name: string, args: unknown) => ({ tool_calls: [{ index: 0, id: `c${Math.random()}`, function: { name, arguments: JSON.stringify(args) } }] });
const write = (content: string) => call('write_file', { path: 'a.mjs', content });
const runTests = call('run_command', { command: 'node --test a.test.mjs' });

/** A small model on this computer and a larger one, told apart by the address, each with its own replies. */
function models(cwd: string, small: unknown[], large: unknown[] = [], env: Record<string, string> = {}) {
  const sent: Array<{ url: string; auth: string; body: any }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const mine = String(url).includes('localhost') ? small : large;
    sent.push({ url: String(url), auth: new Headers(init.headers).get('authorization') ?? '', body: JSON.parse(String(init.body)) });
    const nth = sent.filter((s) => s.url === String(url)).length;
    const delta = mine[Math.min(nth, mine.length) - 1];
    return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 100 } })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }) as unknown as typeof fetch;
  return { a: new Agent({ cwd, config: loadConfig({ DEEPCODE_HOME: cwd, ...LOCAL, ...env }, cwd), fetchImpl }), sent };
}

const START = 'export const f = (x) => 0;\n';
const FILES = { 'a.mjs': START, 'a.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { f } from './a.mjs';\nfor (const [x, y] of [[1, 2], [2, 4], [3, 6]]) test('t' + x, () => assert.equal(f(x), y));\n" };
const body = (expr: string): string => `export const f = (x) => ${expr};\n`;

test('failedCount reads coloured Node test summaries', () => {
  assert.equal(failedCount('\u001b[32mℹ tests 3\u001b[39m\n\u001b[32mℹ pass 2\u001b[39m\n\u001b[33mℹ fail 1\u001b[39m'), 1);
});

test('attempts: each starts from the same files, and the one with the fewest failing tests stays', async (t) => {
  const cwd = project(t, FILES);
  // Attempt 1 fails 3 tests, attempt 2 fails 1, attempt 3 fails 2. Two runs without progress end an attempt.
  const replies = [write(body('7')), runTests, write(body('8')), runTests, write(body('x < 3 ? x * 2 : 0')), runTests, write(body('x < 3 ? x + x : 1')), runTests, write(body('x === 1 ? 2 : 0')), runTests, write(body('x === 1 ? 2 : 5')), runTests];
  const { a, sent } = models(cwd, replies);
  const asked: string[] = [];
  const seen: string[] = [];
  const outcome = await a.runTurn('make the tests pass', { approve: async (r: ApprovalRequest) => {
    if (r.def.name === 'restore_files') asked.push(r.summary);
    else if (r.def.name === 'write_file') seen.push(fs.readFileSync(path.join(cwd, 'a.mjs'), 'utf8'));
    return { type: 'yes' };
  } });
  assert.deepEqual([outcome.status, outcome.stuck], ['incomplete', true]);
  assert.match(outcome.error!, /three different attempts.*the best attempt, with 1 failing test\./);
  assert.equal(fs.readFileSync(path.join(cwd, 'a.mjs'), 'utf8'), body('x < 3 ? x * 2 : 0'));
  assert.deepEqual(asked, ['Undo attempt 1 to try another way', 'Undo attempt 2 to try another way', 'Keep the best attempt (1 failing)']);
  assert.deepEqual([seen[0], seen[2], seen[4]], [START, START, START]);
  assert.equal(sent.length, replies.length);
});

test('attempts: without permission nothing is put back, and a file changed by someone else is left alone', async (t) => {
  const cwd = project(t, FILES);
  const replies = [write(body('7')), runTests, write(body('8')), runTests, { content: 'I stop here.' }];
  const no = await models(cwd, replies).a.runTurn('go', { approve: async (r) => ({ type: r.def.name === 'restore_files' ? 'no' : 'yes' }) });
  assert.equal(fs.readFileSync(path.join(cwd, 'a.mjs'), 'utf8'), body('8'));
  assert.ok(no.status !== 'error');

  fs.writeFileSync(path.join(cwd, 'a.mjs'), START);
  const asked: string[] = [];
  let runs = 0;
  await models(cwd, replies).a.runTurn('go', { approve: async (r) => {
    if (r.def.name === 'restore_files') asked.push(r.summary);
    if (r.def.name === 'run_command' && ++runs === 2) fs.writeFileSync(path.join(cwd, 'a.mjs'), '// mine\n');
    return { type: 'yes' };
  } });
  assert.equal(fs.readFileSync(path.join(cwd, 'a.mjs'), 'utf8'), '// mine\n');
  assert.deepEqual(asked, []);
});

test('a model that is done but repeats a step is asked for its answer, without tools', async (t) => {
  const cwd = project(t, { 'a.mjs': START });
  const del = call('run_command', { command: 'rm x.mjs' });
  const { a, sent } = models(cwd, [write(body('x')), del, del, del, { content: 'I changed f.' }]);
  const outcome = await a.runTurn('change f', { approve: async (r) => ({ type: r.def.name === 'run_command' ? 'no' : 'yes' }) });
  assert.equal(outcome.status, 'done');
  assert.equal(sent.length, 5);
  assert.equal(sent[4].body.tools, undefined);
  assert.match(sent[4].body.messages.at(-1).content, /keep repeating the same step/);
});

test('a model that repeats an edit that fails is not called done', async (t) => {
  const cwd = project(t, { 'a.mjs': START });
  const bad = call('edit_file', { path: 'a.mjs', old_string: 'nope', new_string: 'x' });
  const outcome = await models(cwd, [bad, bad, bad, { content: 'All done.' }]).a.runTurn('change f', { approve: async () => ({ type: 'yes' }) });
  assert.deepEqual([outcome.status, outcome.stuck], ['incomplete', true]);
});

const LOOP = [call('edit_file', { path: 'a.mjs', old_string: 'nope', new_string: 'x' }), call('edit_file', { path: 'a.mjs', old_string: 'nope', new_string: 'x' }), call('edit_file', { path: 'a.mjs', old_string: 'nope', new_string: 'x' }), { content: 'Done.' }];

test('handover: only after a yes; the larger model gets the key, the request and what went wrong, and its cost is counted', async (t) => {
  const cwd = project(t, { 'a.mjs': START });
  const { a, sent } = models(cwd, [...LOOP, { content: 'Hello.' }], [write(body('2 * x')), { content: 'f doubles now.' }], { DEEPSEEK_API_KEY: KEY });
  const asked: HandoverRequest[] = [];
  const approvals: string[] = [];
  const outcome = await a.runTurn('double it', { handover: async (r) => (asked.push(r), true), approve: async (r) => (approvals.push(r.def.name), { type: 'yes' }) });
  assert.deepEqual([outcome.status, outcome.handedTo], ['done', 'deepseek-flash']);
  assert.deepEqual([asked.length, asked[0].model, asked[0].host], [1, 'deepseek-flash', 'api.deepseek.com']);
  assert.equal(fs.readFileSync(path.join(cwd, 'a.mjs'), 'utf8'), body('2 * x'));
  assert.equal(approvals.at(-1), 'write_file'); // it asks before it writes, too
  const [mine, theirs] = [sent.filter((s) => s.url.includes('localhost')), sent.filter((s) => !s.url.includes('localhost'))];
  assert.ok(mine.every((s) => !s.auth.includes(KEY)));
  assert.ok(theirs.length === 2 && theirs.every((s) => s.auth.includes(KEY)));
  assert.match(theirs[0].body.messages[1].content, /^double it\n\n---\n\nA smaller model tried this and stopped: The model repeats/);
  assert.equal(a.usage.prompt, 4000);
  assert.equal(a.totalUsage.prompt, 6000);
  assert.ok(Math.abs(a.costUsd - (2000 * 0.28 + 200 * 0.42) / 1e6) < 1e-9);
  assert.equal(a.edits.get(path.join(cwd, 'a.mjs'))!.before, START);
  // The small model goes on with the result, not with its failed steps.
  await a.runTurn('hi');
  assert.deepEqual(sent.at(-1)!.body.messages.slice(1).map((m: any) => m.content), ['double it', 'f doubles now.', 'hi']);
});

test('handover: nothing leaves this computer after a no, without a question, or without a real key', async (t) => {
  const cwd = project(t, { 'a.mjs': START });
  const yes = { approve: async () => ({ type: 'yes' as const }) };
  let asked = 0;
  const cases: Array<[Record<string, string>, object]> = [
    [{ DEEPSEEK_API_KEY: KEY }, { handover: async () => (asked++, false) }],
    [{ DEEPSEEK_API_KEY: KEY, DEEPCODE_AUTO_APPROVE: '1' }, {}],
    [{}, { handover: async () => true }],
    [{ DEEPSEEK_API_KEY: 'your-api-key-here' }, { handover: async () => true }],
    [{ DEEPSEEK_API_KEY: KEY, DEEPCODE_HANDOVER: '0' }, { handover: async () => true }],
  ];
  for (const [env, hooks] of cases) {
    const { a, sent } = models(cwd, LOOP, [{ content: 'x' }], env);
    assert.equal((await a.runTurn('double it', { ...yes, ...hooks })).status, 'incomplete');
    assert.ok(sent.every((s) => s.url.includes('localhost')), JSON.stringify(env));
  }
  assert.equal(asked, 1);
});

test('handover: the conversation stays in order when older messages are gone or a reminder was left over', async (t) => {
  const cwd = project(t, { 'a.mjs': START });
  const { a, sent } = models(cwd, [...LOOP, { content: 'Hello.' }], [{ content: 'Solved.' }], { DEEPSEEK_API_KEY: KEY });
  const left = { role: 'user' as const, content: 'an old reminder' };
  a.messages = [{ role: 'user', content: 'before' }, { role: 'assistant', content: 'ok' }, left];
  Object.assign(a, { reminder: left });
  await a.runTurn('double it', { handover: async () => true, approve: async () => ({ type: 'yes' }) });
  assert.deepEqual(a.messages.map((m) => m.content), ['before', 'ok', 'double it', 'Solved.']);
  assert.equal(sent.at(-1)!.url.includes('localhost'), false);
});

test('handover: Ctrl+C also stops the larger model', async (t) => {
  const cwd = project(t, { 'a.mjs': START });
  const { a } = models(cwd, LOOP, [write(body('1')), { content: 'x' }], { DEEPSEEK_API_KEY: KEY });
  let handed = false;
  const outcome = await a.runTurn('double it', { handover: async () => (handed = true), approve: async () => {
    if (handed) a.cancel();
    return { type: 'yes' };
  } });
  assert.equal(outcome.status, 'cancelled');
  assert.equal(a.busy, false);
  assert.equal(fs.readFileSync(path.join(cwd, 'a.mjs'), 'utf8'), START);
});

test('a model that writes the same content again and again is asked for its answer', async (t) => {
  const cwd = project(t, { 'a.mjs': START });
  const { a, sent } = models(cwd, [write(body('2')), write(body('2')), write(body('2')), { content: 'f gives 2 now.' }]);
  assert.equal((await a.runTurn('make f give 2', { approve: async () => ({ type: 'yes' }) })).status, 'done');
  assert.equal(sent.length, 4);
});

test('small mode: moving or renaming by hand is pointed to the tool once, and the same call then goes through', async (t) => {
  const cwd = project(t, { 'a.mjs': START, 'b.mjs': "import { f } from './a.mjs';\nexport const g = () => f(1);\n" });
  const move = call('write_file', { path: 'c.mjs', content: START });
  const { a, sent } = models(cwd, [move, move, { content: 'ok' }]);
  const asked: string[] = [];
  await a.runTurn('move f to c.mjs', { approve: async (r) => (asked.push(r.def.name), { type: 'yes' }) });
  assert.match(sent[1].body.messages.at(-1).content, /move_code \{"name":"f","from":"a\.mjs","to":"c\.mjs"\}/);
  assert.deepEqual(asked, ['write_file']);
  const hint = (tool: string, args: Record<string, unknown>): string => moveHint(cwd, tool, args);
  fs.rmSync(path.join(cwd, 'c.mjs'));
  assert.match(hint('edit_file', { path: 'a.mjs', old_string: 'const f', new_string: 'const h' }), /rename_code \{"path":"a\.mjs","name":"f","new_name":"h"\}/);
  assert.equal(hint('edit_file', { path: 'a.mjs', old_string: '=> 0', new_string: '=> 1' }), '');
  assert.equal(hint('write_file', { path: 'd.mjs', content: 'export const other = 1;\n' }), '');
  assert.equal(hint('write_file', { path: '../x.mjs', content: START }), '');
});

test('three equal calls in one reply are not a loop, and a model that only fails to read is not called done', async (t) => {
  const cwd = project(t, { 'a.mjs': START });
  const three = { tool_calls: [0, 1, 2].map((index) => ({ index, id: `r${index}`, function: { name: 'read_file', arguments: '{}' } })) };
  const approve = async () => ({ type: 'yes' as const });
  const first = models(cwd, [three, write(body('2')), { content: 'f gives 2 now.' }]);
  assert.equal((await first.a.runTurn('make f give 2', { approve })).status, 'done');
  assert.equal(fs.readFileSync(path.join(cwd, 'a.mjs'), 'utf8'), body('2'));
  const second = await models(cwd, [three, three, three, { content: 'All done.' }]).a.runTurn('change f', { approve });
  assert.deepEqual([second.status, second.stuck], ['incomplete', true]);
});

test('small mode: code removed before it stands elsewhere is pointed to move_code, if the request names the target', (t) => {
  const cwd = project(t, { 'a.mjs': 'export const LIVES = 3;\nexport const start = () => LIVES;\n', 'b.mjs': 'export const SPEED = 2;\n' });
  const cut = { path: 'a.mjs', old_string: 'export const LIVES = 3;\n', new_string: '' };
  assert.match(moveHint(cwd, 'edit_file', cut, 'Move LIVES from a.mjs to b.mjs.'), /move_code \{"name":"LIVES","from":"a\.mjs","to":"b\.mjs"\}/);
  for (const request of ['', 'Delete LIVES from a.mjs, b.mjs has its own.', 'Move LIVES to b.mjs or c.mjs.', 'Move SPEED to b.mjs.', 'Move LIVES to ../b.mjs.']) assert.equal(moveHint(cwd, 'edit_file', cut, request), '', request);
});

test('small mode: a name used without its import is reported, and then the work is not called done', async (t) => {
  const cwd = project(t, { 'a.mjs': 'export const start = () => ({ lives: LIVES });\n', 'b.mjs': 'export const LIVES = 3;\nexport const name = 1;\n' });
  assert.match(editWarnings(cwd, path.join(cwd, 'a.mjs'), ''), /a\.mjs uses LIVES but does not import it; b\.mjs exports it/);
  assert.equal(brokenAfter(cwd, ['a.mjs']).length, 1);
  const fine = ["import { LIVES } from './b.mjs';\nexport const s = LIVES;\n", 'export const s = (LIVES) => LIVES;\n', "// LIVES\nexport const s = 'LIVES' + ({}).LIVES;\n", 'export const s = { LIVES: 1, name };\n', "import * as b from './b.mjs';\nexport const s = b.LIVES;\n"];
  for (const text of fine) {
    fs.writeFileSync(path.join(cwd, 'a.mjs'), text);
    assert.deepEqual(brokenAfter(cwd, ['a.mjs']).filter((x) => x.includes('LIVES')), [], text);
  }
  fs.writeFileSync(path.join(cwd, 't.ts'), 'export function f(o: {\n  a: string;\n  LIVES: number;\n}): number {\n  return o.LIVES;\n}\n');
  assert.deepEqual(brokenAfter(cwd, ['t.ts']), []);
  // The model says done, repeats a refused check, and the file is broken: not done.
  fs.writeFileSync(path.join(cwd, 'a.mjs'), "import { LIVES } from './b.mjs';\nexport const start = () => LIVES;\n");
  const check = call('run_command', { command: 'node a.mjs' });
  const cut = call('edit_file', { path: 'a.mjs', old_string: "import { LIVES } from './b.mjs';\n", new_string: '' });
  const { a } = models(cwd, [cut, check, check, check, { content: 'All done.' }]);
  assert.equal((await a.runTurn('tidy up a.mjs', { approve: async (r) => ({ type: r.def.name === 'run_command' ? 'no' : 'yes' }) })).status, 'incomplete');
});
