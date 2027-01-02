import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';
import { Agent } from '../src/agent.ts';
import { streamChat, type ChatMessage } from '../src/llm.ts';
import { parseUsage, addUsage, emptyUsage, costOf } from '../src/usage.ts';

const enc = new TextEncoder();

function sse(chunks: Array<unknown | string>, status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of [...chunks, '[DONE]']) {
        const payload = typeof c === 'string' ? c : JSON.stringify(c);
        controller.enqueue(enc.encode(`data: ${payload}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), { status, headers: { 'content-type': 'application/json' } });
}

interface CallRecord {
  url: string;
  body: Record<string, unknown>;
}

function scriptedFetch(responses: Array<Response | (() => Response)>): { fetchImpl: typeof fetch; calls: CallRecord[] } {
  const calls: CallRecord[] = [];
  let i = 0;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    const next = responses[Math.min(i, responses.length - 1)];
    i++;
    return typeof next === 'function' ? next() : next.clone();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function cfg(overrides: Record<string, string> = {}) {
  return loadConfig({ DEEPSEEK_API_KEY: 'test-key', DEEPCODE_PRICE_INPUT: '1', DEEPCODE_PRICE_CACHE_INPUT: '0.1', DEEPCODE_PRICE_OUTPUT: '2', ...overrides }, process.cwd());
}

test('usage: parsing, adding and cost', () => {
  const u = parseUsage({ prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60, completion_tokens_details: { reasoning_tokens: 5 } });
  assert.deepEqual({ ...emptyUsage(), ...u }, { prompt: 100, completion: 20, reasoning: 5, cacheHit: 40, cacheMiss: 60 });
  const total = addUsage(addUsage(emptyUsage(), u), u);
  assert.equal(total.prompt, 200);
  assert.equal(costOf(total, { input: 1, cacheInput: 0.1, output: 2 }), (120 * 1 + 80 * 0.1 + 40 * 2) / 1_000_000);
  const noCache = parseUsage({ prompt_tokens: 50, completion_tokens: 5 });
  assert.equal(noCache.cacheMiss, 50);
});

test('llm: streamChat accumulates reasoning, content, tool-call deltas and usage', async () => {
  const { fetchImpl, calls } = scriptedFetch([
    sse([
      { choices: [{ delta: { reasoning_content: 'think ' } }] },
      { choices: [{ delta: { reasoning_content: 'more' } }] },
      { choices: [{ delta: { content: 'Hello ' } }] },
      { choices: [{ delta: { content: 'world' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"pa' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60, completion_tokens_details: { reasoning_tokens: 5 } } },
      '[DONE]',
    ]),
  ]);
  const reasoning: string[] = [];
  const content: string[] = [];
  const res = await streamChat({
    apiUrl: 'https://api.deepseek.com/chat/completions',
    apiKey: 'k',
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'read_file', description: 'read', parameters: {} } }],
    thinking: true,
    reasoningEffort: 'low',
    maxTokens: 1000,
    fetchImpl,
    onDelta: { onReasoningDelta: (t) => reasoning.push(t), onContentDelta: (t) => content.push(t) },
  });
  assert.equal(res.content, 'Hello world');
  assert.equal(res.reasoning, 'think more');
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].id, 'call_1');
  assert.equal(res.toolCalls[0].function.name, 'read_file');
  assert.equal(res.toolCalls[0].function.arguments, '{"path":"a.ts"}');
  assert.equal(res.finishReason, 'tool_calls');
  assert.equal(res.usage.prompt, 100);
  assert.equal(res.usage.cacheHit, 40);
  assert.equal(res.usage.reasoning, 5);
  assert.deepEqual(reasoning, ['think ', 'more']);
  assert.deepEqual(content, ['Hello ', 'world']);
  const body = calls[0].body;
  assert.equal(body.model, 'deepseek-flash');
  assert.equal(body.stream, true);
  assert.deepEqual(body.thinking, { type: 'enabled' });
  assert.equal(body.reasoning_effort, 'low');
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.ok(Array.isArray(body.tools));
});

test('llm: rejects an oversized SSE line instead of retaining it indefinitely', async () => {
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(`data: ${'x'.repeat(2 * 1024 * 1024 + 1)}`));
      controller.close();
    },
  }));
  await assert.rejects(
    streamChat({ apiUrl: 'https://api.example.test', apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }], thinking: false, maxTokens: 20, fetchImpl: (async () => response) as typeof fetch }),
    /SSE line larger than 2 MiB/,
  );
});

test('llm: retries transient 503 and falls back when stream_options is rejected', async () => {
  let attempt = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    attempt++;
    if (attempt === 1) return jsonError(400, 'Unknown parameter: stream_options');
    if (attempt === 2) return jsonError(503, 'temporarily unavailable');
    return sse([{ choices: [{ delta: { content: 'ok' } }] }]);
  }) as unknown as typeof fetch;
  const res = await streamChat({
    apiUrl: 'https://x.test', apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }],
    thinking: false, maxTokens: 100, fetchImpl, retryDelayMs: 1,
  });
  assert.equal(res.content, 'ok');
  assert.equal(bodies.length, 3);
  assert.ok('stream_options' in bodies[0]);
  assert.ok(!('stream_options' in bodies[1]), 'fallback request drops stream_options');
  assert.ok(!('stream_options' in bodies[2]));
  assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
  assert.ok(!('reasoning_effort' in bodies[0]));
});

test('llm: abort propagates as AbortError', async () => {
  const controller = new AbortController();
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      setTimeout(() => controller.abort(), 5);
    });
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => streamChat({ apiUrl: 'https://x.test', apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }], thinking: false, maxTokens: 10, fetchImpl, signal: controller.signal }),
    (e: Error) => e.name === 'AbortError',
  );
});

test('agent: content-only turn records messages and usage', async () => {
  const { fetchImpl, calls } = scriptedFetch([
    sse([
      { choices: [{ delta: { reasoning_content: 'plan' } }] },
      { choices: [{ delta: { content: 'Hi there' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4 } },
    ]),
  ]);
  const agent = new Agent({ config: cfg(), cwd: process.cwd(), fetchImpl });
  const deltas: string[] = [];
  const outcome = await agent.runTurn('hello', { onContentDelta: (d) => deltas.push(d) });
  assert.equal(outcome.status, 'done');
  assert.equal(agent.turns, 1);
  assert.equal(agent.usage.prompt, 10);
  assert.equal(agent.usage.completion, 4);
  assert.deepEqual(agent.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(agent.messages[1].content, 'Hi there');
  assert.equal(agent.messages[1].reasoning_content, 'plan');
  const toolNames = (calls[0].body.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
  assert.ok(toolNames.includes('read_file') && toolNames.includes('edit_file') && toolNames.includes('load_tools'), 'core tools + load_tools are always sent');
  assert.ok(!toolNames.includes('web_search'), 'non-core toolsets are not sent by default');

});

test('agent: reasoning is kept within a tool turn and sent back on later turns', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-agent-'));
  try {
    const { fetchImpl, calls } = scriptedFetch([
      sse([
        { choices: [{ delta: { reasoning_content: 'need the list' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'task_list', arguments: '{"action":"add","goal":"Ship it","titles":["Build passes"]}' } }] }, finish_reason: 'tool_calls' }] },
      ]),
      sse([{ choices: [{ delta: { content: 'Recorded.' } }] }]),
      sse([{ choices: [{ delta: { content: 'Next answer.' } }] }]),
    ]);
    const agent = new Agent({ config: cfg(), cwd, fetchImpl });
    const out = await agent.runTurn('record it');
    assert.equal(out.status, 'done');
    assert.deepEqual(agent.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
    const toolMsg = agent.messages[2];
    assert.equal(toolMsg.role, 'tool');
    assert.match(String(toolMsg.content), /Ship it/);
    assert.match(String(toolMsg.content), /Build passes/);
    // Second request (same turn) must carry the assistant reasoning_content for tool-call continuation.
    const msgsInSecond = calls[1].body.messages as ChatMessage[];
    assert.equal(msgsInSecond[0].role, 'system');
    const assistantInSecond = msgsInSecond.find((m) => m.role === 'assistant');
    assert.equal(assistantInSecond?.reasoning_content, 'need the list');
    // New user turn: with tools in the request, DeepSeek wants the reasoning of all earlier turns back.
    const out2 = await agent.runTurn('next question');
    assert.equal(out2.status, 'done');
    const msgsInThird = calls[2].body.messages as ChatMessage[];
    assert.equal(msgsInThird.find((m) => m.role === 'assistant')?.reasoning_content, 'need the list');
    assert.ok(fs.existsSync(path.join(cwd, '.deepcode', 'tasks.json')));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('agent: edit_file approval reject, feedback, and always-allow', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-agent-approve-'));
  try {
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'hello\n');
    const call = (id: string) => ({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: 'edit_file', arguments: '{"path":"a.txt","old_string":"hello","new_string":"bye"}' } }] }, finish_reason: 'tool_calls' }] });
    const { fetchImpl, calls } = scriptedFetch([
      sse([call('c1')]), // reject
      sse([{ choices: [{ delta: { content: 'Not changing.' } }] }]),
    ]);
    const agent = new Agent({ config: cfg(), cwd, fetchImpl });
    let approvals = 0;
    const out = await agent.runTurn('change a.txt', {
      approve: async () => {
        approvals++;
        return { type: 'no' };
      },
    });
    assert.equal(out.status, 'done');
    assert.equal(approvals, 1);
    assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'hello\n');
    assert.match(String(agent.messages[2].content), /rejected this tool call/);
    void calls;

    // Feedback is passed back to the model.
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'hello\n');
    const fb = scriptedFetch([sse([call('c2')]), sse([{ choices: [{ delta: { content: 'ok' } }] }])]);
    const agent2 = new Agent({ config: cfg(), cwd, fetchImpl: fb.fetchImpl });
    await agent2.runTurn('change it', { approve: async () => ({ type: 'feedback', text: 'use goodbye instead' }) });
    assert.match(String(agent2.messages[2].content), /use goodbye instead/);
    assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'hello\n');

    // "always" allows the second edit_file call without asking again.
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'hello\n');
    const two = scriptedFetch([
      sse([call('c3')]),
      sse([call('c4')]),
      sse([{ choices: [{ delta: { content: 'done' } }] }]),
    ]);
    const agent3 = new Agent({ config: cfg(), cwd, fetchImpl: two.fetchImpl });
    let asks = 0;
    const out3 = await agent3.runTurn('edit twice', {
      approve: async () => {
        asks++;
        return { type: 'always' };
      },
    });
    assert.equal(out3.status, 'done');
    assert.equal(asks, 1);
    assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'bye\n');
    assert.ok(agent3.sessionAllow.has('edit_file'));
    assert.equal(agent3.edits.get(path.join(cwd, 'a.txt'))?.before, 'hello\n');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('agent: cancel aborts the running turn', async () => {
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const signal = init?.signal as AbortSignal;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`));
          signal.addEventListener('abort', () => {
            try {
              controller.error(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            } catch {
              // ignore
            }
          });
        },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  const agent = new Agent({ config: cfg(), cwd: process.cwd(), fetchImpl });
  const p = agent.runTurn('hello');
  await new Promise((r) => setTimeout(r, 25));
  agent.cancel();
  const out = await p;
  assert.equal(out.status, 'cancelled');
  assert.equal(agent.busy, false);
  // The partial assistant reply is not committed to history, so the next turn is clean.
  assert.deepEqual(agent.messages.map((m) => m.role), ['user']);
});

test('agent: at the step limit it asks for more steps, and otherwise ends with a status report', async () => {
  const loopResponse = () => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: `c${Math.random().toString(36).slice(2)}`, function: { name: 'list_dir', arguments: '{"path":"."}' } }] }, finish_reason: 'tool_calls' }] }]);
  const { fetchImpl, calls } = scriptedFetch([loopResponse, loopResponse, loopResponse]);
  const agent = new Agent({ config: cfg({ DEEPCODE_MAX_ITERATIONS: '2' }), cwd: process.cwd(), fetchImpl });
  let limitHit = 0;
  const out = await agent.runTurn('loop', { onIterationLimit: () => limitHit++ });
  assert.equal(out.status, 'limit');
  assert.equal(limitHit, 1);
  // The last request asks where things stand; a tool call in the reply is not run.
  assert.equal(calls.length, 3);
  assert.deepEqual(agent.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'tool', 'user', 'assistant']);
  assert.equal(agent.messages.at(-1)!.tool_calls, undefined);

  const report = () => sse([{ choices: [{ delta: { content: 'Half is done.' }, finish_reason: 'stop' }] }]);
  const asked: number[] = [];
  const second = scriptedFetch([loopResponse, loopResponse, loopResponse, loopResponse, report]);
  const b = new Agent({ config: cfg({ DEEPCODE_MAX_ITERATIONS: '2' }), cwd: process.cwd(), fetchImpl: second.fetchImpl });
  const end = await b.runTurn('loop', { moreSteps: async (used) => (asked.push(used), asked.length === 1) });
  assert.deepEqual([asked, end.status, b.messages.at(-1)!.content, second.calls.length], [[2, 4], 'limit', 'Half is done.', 5]);
});

test('agent: invalid tool arguments and unknown tools become error tool results', async () => {
  const { fetchImpl } = scriptedFetch([
    sse([{ choices: [{ delta: { tool_calls: [
      { index: 0, id: 'bad1', function: { name: 'list_dir', arguments: '{not json' } },
      { index: 1, id: 'bad2', function: { name: 'does_not_exist', arguments: '{}' } },
    ] }, finish_reason: 'tool_calls' }] }]),
    sse([{ choices: [{ delta: { content: 'ok' } }] }]),
  ]);
  const agent = new Agent({ config: cfg(), cwd: process.cwd(), fetchImpl });
  const out = await agent.runTurn('go');
  assert.equal(out.status, 'done');
  assert.match(String(agent.messages[2].content), /Invalid JSON/);
  assert.match(String(agent.messages[3].content), /unknown tool "does_not_exist"/);
});

test('agent: auto-approve runs write tools and tracks edits', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-agent-auto-'));
  try {
    const { fetchImpl } = scriptedFetch([
      sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'w1', function: { name: 'write_file', arguments: JSON.stringify({ path: 'out/hello.txt', content: 'hi\n' }) } }] }, finish_reason: 'tool_calls' }] }]),
      sse([{ choices: [{ delta: { content: 'created' } }] }]),
    ]);
    const agent = new Agent({ config: cfg({ DEEPCODE_AUTO_APPROVE: '1' }), cwd, fetchImpl });
    const out = await agent.runTurn('write it');
    assert.equal(out.status, 'done');
    assert.equal(fs.readFileSync(path.join(cwd, 'out/hello.txt'), 'utf8'), 'hi\n');
    assert.equal(agent.edits.get(path.join(cwd, 'out/hello.txt'))?.before, null);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
