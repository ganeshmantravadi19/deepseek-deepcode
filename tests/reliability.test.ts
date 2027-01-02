/** A broken, cut-off or lost reply must never look like a finished one, and task memory must survive. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent } from '../src/agent.ts';
import { loadConfig } from '../src/config.ts';
import { defaultFlags, LlmError, streamChat, type StreamRequest } from '../src/llm.ts';
import { TaskStore } from '../src/tasks.ts';

const enc = new TextEncoder();
const text = (content: string, finish_reason?: string): unknown => ({ choices: [{ delta: { content }, ...(finish_reason ? { finish_reason } : {}) }] });

/** A server reply. `open` leaves the connection hanging; `drop` breaks it. */
function reply(chunks: unknown[], end: 'close' | 'open' | 'drop' = 'close'): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(c) {
        for (const x of chunks) c.enqueue(enc.encode(`data: ${typeof x === 'string' ? x : JSON.stringify(x)}\n\n`));
        await new Promise((r) => setTimeout(r, 5));
        if (end === 'close') c.close();
        else if (end === 'drop') c.error(new Error('socket closed'));
      },
    }),
  );
}
function server(...replies: Array<() => Response>): { fetchImpl: typeof fetch; bodies: Array<Record<string, unknown>> } {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const r = replies[Math.min(bodies.length, replies.length) - 1]();
    init?.signal?.addEventListener('abort', () => undefined);
    if (!r.body) return r;
    // Like real fetch: aborting the signal breaks the body.
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    r.body.pipeTo(writable, { signal: init?.signal ?? undefined }).catch(() => undefined);
    return new Response(readable, { status: r.status });
  }) as typeof fetch;
  return { fetchImpl, bodies };
}
const req = (fetchImpl: typeof fetch, more: Partial<StreamRequest> = {}): StreamRequest => ({ apiUrl: 'http://x', apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }], thinking: true, maxTokens: 100, retryDelayMs: 1, fetchImpl, ...more });
function tmp(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-rel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}
const agentWith = (cwd: string, fetchImpl: typeof fetch, env: Record<string, string> = {}): Agent => new Agent({ config: loadConfig({ DEEPSEEK_API_KEY: 'k', ...env }, cwd), cwd, fetchImpl });

test('a reply that breaks off after answer text is an error and is not sent again', async () => {
  for (const [bad, why] of [
    [() => reply([text('half an ans')]), /before it was complete/],
    [() => reply([text('half an ans')], 'drop'), /interrupted/],
    [() => reply([text('half'), { error: { message: 'server overloaded' } }]), /server overloaded/],
    [() => reply([text('half'), '{"choices":[{"del', text('', 'stop')]), /damaged/],
  ] as const) {
    const s = server(bad);
    await assert.rejects(streamChat(req(s.fetchImpl)), (e: Error) => e instanceof LlmError && why.test(e.message));
    assert.equal(s.bodies.length, 1);
  }
});

test('a reply that breaks off before any answer text is retried', async () => {
  const s = server(() => reply([{ choices: [{ delta: { reasoning_content: 'hm' } }] }], 'drop'), () => reply([text('ok', 'stop')]));
  assert.equal((await streamChat(req(s.fetchImpl))).content, 'ok');
  assert.equal(s.bodies.length, 2);
});

test('a silent server is given up after the time limit', { timeout: 10_000 }, async () => {
  const s = server(() => reply([': '], 'open'));
  await assert.rejects(streamChat(req(s.fetchImpl, { idleTimeoutMs: 100 })), /sent nothing/);
  assert.equal(s.bodies.length, 3);
});

test('a rejected optional field is remembered, and reasoning is not dropped when the server demands it', async () => {
  const no = (m: string) => () => new Response(JSON.stringify({ error: { message: m } }), { status: 400 });
  const flags = defaultFlags();
  const s = server(no('unknown field stream_options'), () => reply([text('a', 'stop')]));
  await streamChat(req(s.fetchImpl, { flags }));
  await streamChat(req(s.fetchImpl, { flags }));
  assert.deepEqual(s.bodies.map((b) => 'stream_options' in b), [true, false, false]);
  const d = server(no('The `reasoning_content` in the thinking mode must be passed back to the API.'));
  await assert.rejects(streamChat(req(d.fetchImpl)), /must be passed back/);
  assert.equal(d.bodies.length, 1);
});

test('agent: a cut-off or withheld answer is "incomplete", not "done"', async (t) => {
  for (const reason of ['length', 'content_filter', 'insufficient_system_resource']) {
    const out = await agentWith(tmp(t), server(() => reply([text('part', reason)])).fetchImpl).runTurn('x');
    assert.equal(out.status, 'incomplete');
    assert.equal(out.finishReason, reason);
    assert.ok(out.error);
  }
});

test('agent: a tool call in a cut-off reply is not run', async (t) => {
  const cwd = tmp(t);
  const call = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'write_file', arguments: '{"path":"a.txt","content":"half"}' } }] }, finish_reason: 'length' }] };
  const agent = agentWith(cwd, server(() => reply([call]), () => reply([text('ok', 'stop')])).fetchImpl, { DEEPCODE_AUTO_APPROVE: '1' });
  assert.equal((await agent.runTurn('x')).status, 'done');
  assert.ok(!fs.existsSync(path.join(cwd, 'a.txt')));
  assert.match(String(agent.messages[2].content), /was not run/);
});

test('agent: a one-shot run uses its own goal, and unfinished tasks stay', async (t) => {
  const cwd = tmp(t);
  const s = server(() => reply([text('ok', 'stop')]));
  await agentWith(cwd, s.fetchImpl).runTurn('Prompt one', {}, { newGoal: true });
  const store = new TaskStore(cwd);
  store.add('older work', 'done');
  store.add('open');
  await agentWith(cwd, s.fetchImpl).runTurn('Prompt two', {}, { newGoal: true });
  const system = String((s.bodies[1].messages as Array<{ content: string }>)[0].content);
  assert.match(system, /Goal: Prompt two/);
  assert.doesNotMatch(system, /Prompt one|older work/);
  assert.match(system, /T2 open/);
});

test('agent: a new request that would not fit drops the large turn before it', async (t) => {
  const cwd = tmp(t);
  const big = 'word '.repeat(20_000);
  const s = server(() => reply([text(big, 'stop'), { choices: [], usage: { prompt_tokens: 30_000, completion_tokens: 1 } }]), () => reply([text('ok', 'stop')]));
  const agent = agentWith(cwd, s.fetchImpl, { DEEPCODE_CONTEXT_TOKENS: '5000', DEEPCODE_AUTO_COMPACT: 'drop' });
  await agent.runTurn('first');
  await agent.runTurn('second');
  await agent.runTurn('third');
  assert.ok(JSON.stringify(s.bodies[2].messages).length < big.length);
});

test('tasks: two processes writing at once lose nothing', { timeout: 60_000 }, async (t) => {
  const cwd = tmp(t);
  const mod = new URL('../src/tasks.ts', import.meta.url).href;
  const code = `const {TaskStore}=await import(${JSON.stringify(mod)});const s=new TaskStore(process.argv[1]);for(let i=0;i<25;i++)s.add(process.argv[2]+i);if(s.warning)throw new Error(s.warning)`;
  await Promise.all(['a', 'b', 'c'].map((n) => new Promise<void>((ok, no) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code, cwd, n], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += String(d)));
    p.on('close', (c) => (c === 0 ? ok() : no(new Error(err))));
  })));
  const st = new TaskStore(cwd).getState();
  assert.equal(st.tasks.length, 75);
  assert.equal(new Set(st.tasks.map((x) => x.id)).size, 75);
  assert.deepEqual(fs.readdirSync(path.join(cwd, '.deepcode')), ['tasks.json']);
});

test('tasks: outside edits are seen, a damaged file is kept, and an unwritable folder does not stop the session', (t) => {
  const cwd = tmp(t);
  const a = new TaskStore(cwd);
  a.setGoal('one');
  new TaskStore(cwd).setGoal('a different goal');
  assert.equal(a.getState().goal, 'a different goal');

  fs.writeFileSync(a.file, '{"goal": "important');
  const b = new TaskStore(cwd);
  assert.match(b.warning, /damaged/);
  b.setGoal('new');
  const kept = fs.readdirSync(b.dir).find((f) => f.includes('damaged'))!;
  assert.match(fs.readFileSync(path.join(b.dir, kept), 'utf8'), /important/);

  const blocked = tmp(t);
  fs.writeFileSync(path.join(blocked, '.deepcode'), 'a file, not a folder');
  const c = new TaskStore(blocked);
  assert.equal(c.add('x').id, 'T1');
  c.setGoal('g');
  assert.match(c.warning, /could not be saved/);
  assert.equal(c.getState().tasks.length, 1);
});
