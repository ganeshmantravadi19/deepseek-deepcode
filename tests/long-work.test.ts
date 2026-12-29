/** Faults seen in real sessions with DeepSeek: long work, long requests and the cost of the task list. */
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent } from '../src/agent.ts';
import { loadConfig } from '../src/config.ts';
import { TaskStore } from '../src/tasks.ts';
import { getTool } from '../src/tools/registry.ts';

/** Windows keeps a folder for a moment after the last program in it has ended. */
async function remove(dir: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if (i === 100) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

function folder(t: TestContext, files: Record<string, string> = {}): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-long-'));
  t.after(() => remove(cwd));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
    fs.writeFileSync(path.join(cwd, f), text);
  }
  return cwd;
}

type Step = { content?: string; tool?: [string, unknown]; prompt?: number };

/** An agent whose model gives these replies; `sent` holds the messages of each request. */
function scripted(cwd: string, steps: Step[], env: Record<string, string> = {}): { agent: Agent; sent: any[][] } {
  const sent: any[][] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)).messages);
    const s = steps[sent.length - 1] ?? { content: 'Done.' };
    const delta = s.tool ? { tool_calls: [{ index: 0, id: `c${sent.length}`, function: { name: s.tool[0], arguments: JSON.stringify(s.tool[1]) } }] } : { content: s.content };
    const chunk = { choices: [{ delta, finish_reason: s.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: s.prompt ?? 100, completion_tokens: 5 } };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  const agent = new Agent({ config: loadConfig({ DEEPSEEK_API_KEY: 'test-key', ...env }, cwd), cwd, fetchImpl });
  after(() => Promise.all(agent.jobs.list.map((j) => remove(path.dirname(j.log)))));
  return { agent, sent };
}

const yes = { approve: async () => ({ type: 'yes' as const }) };

test('within a turn each request only adds to the one before, so DeepSeek can bill it at the cached price', async (t) => {
  const cwd = folder(t, { 'a.txt': 'one\n' });
  const { agent, sent } = scripted(cwd, [
    { tool: ['list_dir', { path: '.' }] },
    { tool: ['task_list', { action: 'add', titles: ['Write', 'Test'] }] },
    { tool: ['task_list', { action: 'update', id: 'T1', status: 'done' }] },
    { tool: ['write_file', { path: 'b.txt', content: 'two\n' }] },
    { content: 'Done.' },
    { content: 'Again.' },
  ]);
  assert.equal((await agent.runTurn('Write b.txt and test it', yes)).status, 'done');
  assert.equal(sent.length, 5);
  for (let i = 1; i < 5; i++) assert.deepEqual(sent[i].slice(0, sent[i - 1].length), sent[i - 1], `request ${i + 1} changed something that was already sent`);
  await agent.runTurn('And now?', yes);
  assert.match(sent[5][0].content, /\[x\] T1 Write/, 'the next turn starts from the newest list');
});

test('a long request is remembered in full, without keys, after the chat is compacted', (t) => {
  const cwd = folder(t);
  const store = new TaskStore(cwd);
  store.setGoal('Improve the essay');
  const long = `Don't retrain. ${'Leave words of the seed out. '.repeat(20)}3. Show per-problem results. Key: sk-${'a1'.repeat(16)}`;
  store.recordRequest(long);
  store.recordRequest('continue');
  const block = new TaskStore(cwd).memoryBlock({ compactedMessages: 4 });
  assert.match(block, /3\. Show per-problem results/);
  assert.ok(!fs.readFileSync(store.file, 'utf8').includes('a1a1a1'));
});

test('old finished tasks do not crowd out the open ones', (t) => {
  const store = new TaskStore(folder(t));
  for (let i = 0; i < 45; i++) store.update(store.add(`Old step ${i}`).id, { status: 'done', note: 'n'.repeat(200) });
  store.add('The open step');
  const block = store.memoryBlock();
  assert.match(block, /\[ \] T46 The open step/);
  assert.match(block, /\[x\] T45/);
  assert.match(block, /40 earlier tasks are done or cancelled/);
  assert.ok(block.length < 3000, `${block.length} characters`);
});

test('at the step limit the request survives compaction', async (t) => {
  const list: Step = { tool: ['list_dir', { path: '.' }], prompt: 9000 };
  const { agent, sent } = scripted(folder(t), [{ content: 'Hello.' }, { ...list, prompt: 100 }, list, { content: 'Half done.' }], { DEEPCODE_MAX_ITERATIONS: '2', DEEPCODE_CONTEXT_TOKENS: '4000' });
  await agent.runTurn('hi');
  assert.equal((await agent.runTurn('Rename the widget', yes)).status, 'limit');
  assert.ok(sent.at(-1)!.some((m) => m.role === 'user' && m.content === 'Rename the widget'));
});

test('search_files finds files and folders by name', async (t) => {
  const cwd = folder(t, { '.claude/work/redbarn/llm.py': 'x', 'docs/Red Barn.md': 'x', 'node_modules/redbarn/i.js': 'x', 'other.txt': 'redbarn' });
  const r = await getTool('search_files')!.execute({ pattern: 'red.?barn', names: true }, { cwd });
  assert.match(r.content, /^\.claude\/work\/redbarn\/$/m);
  assert.match(r.content, /^docs\/Red Barn\.md$/m);
  assert.ok(!/other\.txt|i\.js|llm\.py/.test(r.content));
  assert.match(r.content, /Not searched: folders node_modules/);
});

test('a background command runs on while the model works, and the model is told when it ends', { timeout: 60_000 }, async (t) => {
  const cwd = folder(t, {
    'train.mjs': "import fs from 'node:fs';\nconsole.log('step 1');\nconst i = setInterval(() => { if (fs.existsSync('stop')) { clearInterval(i); console.log('loss 0.09'); process.exitCode = 3; } }, 50);\n",
  });
  const { agent, sent } = scripted(cwd, [
    { tool: ['run_background', { command: 'node train.mjs' }] },
    { tool: ['background_status', { id: 'J1', wait_seconds: 1 }] },
    { tool: ['write_file', { path: 'stop', content: '' }] },
    { tool: ['background_status', { id: 'J1', wait_seconds: 30 }] },
    { content: 'Trained.' },
    { content: 'Yes.' },
  ]);
  const asked: string[] = [];
  const began = Date.now();
  await agent.runTurn('Train it', { approve: async (r) => (asked.push(r.def.name), { type: 'yes' }) });
  assert.deepEqual(asked, ['run_background', 'write_file']);
  const result = (i: number): string => sent[i].at(-1).content;
  assert.match(result(1), /J1 started/);
  assert.match(result(2), /J1 · running/);
  assert.match(result(4), /J1 · ended with exit code 3[\s\S]*loss 0\.09/);
  assert.ok(Date.now() - began < 25_000, 'waiting stops when the command ends');
  await agent.runTurn('Did it work?', yes);
  assert.match(sent[5][0].content, /J1 · ended with exit code 3 .*node train\.mjs/);
});

test('a background command that ends during other work is reported once', { timeout: 60_000 }, async (t) => {
  const cwd = folder(t, { 'quick.mjs': "console.log('ok');\n" });
  const wait = { tool: ['run_command', { command: 'node -e "setTimeout(()=>{},2500)"' }] } as Step;
  const { agent, sent } = scripted(cwd, [{ tool: ['run_background', { command: 'node quick.mjs' }] }, wait, { tool: ['list_dir', { path: '.' }] }, { content: 'Fine.' }]);
  await agent.runTurn('Go', yes);
  const told = sent.at(-1)!.filter((m) => m.role === 'tool' && /J1 has ended with exit code 0/.test(m.content));
  assert.equal(told.length, 1);
});

test('a command that ran out of time points to run_background', { timeout: 30_000 }, async (t) => {
  const { agent, sent } = scripted(folder(t), [{ tool: ['run_command', { command: 'node -e "setInterval(()=>{},1000)"', timeout_ms: 600 }] }, { content: 'Hm.' }]);
  await agent.runTurn('Go', yes);
  assert.match(sent[1].at(-1).content, /timed out[\s\S]*run_background/);
});

test('small models are not offered the background tools', async (t) => {
  const { agent } = scripted(folder(t), [], { DEEPCODE_API_URL: 'http://127.0.0.1:9/v1/chat/completions', DEEPCODE_SMALL_MODEL: '1' });
  assert.ok(!(agent as any).offeredTools().some((n: string) => /background/.test(n)));
});

test('a background command goes on after deepcode has closed', { timeout: 60_000 }, async (t) => {
  const cwd = folder(t, { 'slow.mjs': "console.log('é start');\nsetTimeout(() => console.log('end'), 2500);\n" });
  const src = (f: string): string => JSON.stringify(new URL(`../src/${f}`, import.meta.url).href);
  const code = `const { getTool } = await import(${src('tools/registry.ts')}); const { Jobs } = await import(${src('jobs.ts')}); const jobs = new Jobs();
    await getTool('run_background').execute({ command: 'node slow.mjs && echo "a & b"' }, { cwd: process.cwd(), jobs }); console.log(jobs.list[0].log);`;
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { cwd, encoding: 'utf8', timeout: 20_000 });
  const log = r.stdout.trim();
  assert.ok(log, r.stderr);
  t.after(() => remove(path.dirname(log)));
  const read = (): string => fs.readFileSync(log, 'utf8');
  for (let i = 0; i < 100 && !/a & b/.test(read()); i++) await new Promise((done) => setTimeout(done, 100));
  assert.match(read(), /é start\s+end\s+"?a & b/);
});
