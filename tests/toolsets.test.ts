import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';
import { Agent } from '../src/agent.ts';
import { activeToolNames, activeToolSpecs, loadToolsTool, registerTools, toolNamesIn, toolsetNames, unregisterOwner } from '../src/tools/registry.ts';
import type { ToolRuntime } from '../src/tools/types.ts';

const enc = new TextEncoder();

function sse(chunks: Array<unknown | string>): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of [...chunks, '[DONE]']) controller.enqueue(enc.encode(`data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function scriptedFetch(responses: Array<Response | (() => Response)>): { fetchImpl: typeof fetch; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  let i = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body ?? '{}')));
    const next = responses[Math.min(i, responses.length - 1)];
    i++;
    return typeof next === 'function' ? next() : next.clone();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function cfg(overrides: Record<string, string> = {}) {
  return loadConfig({ DEEPSEEK_API_KEY: 'test-key', ...overrides }, process.cwd());
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const toolCall = (id: string, name: string, args: unknown) => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
});

function namesOf(body: unknown): string[] {
  const b = (body ?? {}) as Record<string, unknown>;
  return ((b.tools ?? []) as Array<{ function: { name: string } }>).map((t) => t.function.name);
}

test('toolsets: default config is core+plugins, env var parses, activeToolNames filters', () => {
  const def = cfg();
  assert.deepEqual(def.toolsets, ['core', 'plugins']);
  assert.deepEqual(cfg({ DEEPCODE_TOOLSETS: 'core,web' }).toolsets, ['core', 'web']);
  assert.deepEqual(cfg({ DEEPCODE_TOOLSETS: '  web , security ' }).toolsets, ['web', 'security']);
  assert.deepEqual(cfg({ DEEPCODE_TOOLSETS: 'all' }).toolsets, ['all']);

  const core = activeToolNames(new Set(['core']));
  assert.ok(core.includes('read_file') && core.includes('edit_file') && core.includes('run_command'));
  assert.ok(core.includes('load_tools'), 'load_tools is always sent');
  assert.ok(!core.includes('web_search'));
  const coreWeb = activeToolNames(new Set(['core', 'web']));
  assert.ok(coreWeb.includes('web_search') && coreWeb.includes('web_fetch'));
  assert.deepEqual(toolNamesIn('web'), ['web_search', 'web_fetch']);
  assert.ok(toolsetNames().includes('security'));
  assert.ok(activeToolSpecs(new Set(['core'])).every((t) => t.type === 'function' && !!t.function.name));
});

test('toolsets: load_tools lists, activates, reports unknown and supports "all"', async () => {
  const cwd = tmp('dc-toolsets-');
  try {
    const active = new Set(['core']);
    const rt: ToolRuntime = {
      cwd,
      toolsetControl: {
        active: () => [...active],
        activate: (names) => {
          const before = new Set(activeToolNames(active));
          for (const n of names) active.add(n);
          return activeToolNames(active).filter((n) => !before.has(n));
        },
      },
    };
    const list = await loadToolsTool.execute({}, rt);
    assert.match(list.content, /Toolset catalogue/);
    assert.match(list.content, /\[active\]/);
    assert.match(list.content, /\[available\]/);

    const act = await loadToolsTool.execute({ toolsets: ['web'] }, rt);
    assert.match(act.content, /Activated web/);
    assert.match(act.content, /web_search, web_fetch/);
    assert.ok(active.has('web'));

    const again = await loadToolsTool.execute({ toolsets: ['web'] }, rt);
    assert.match(again.content, /already active/);

    const unknown = await loadToolsTool.execute({ toolsets: ['nope', 'web'] }, rt);
    assert.match(unknown.content, /Unknown toolset\(s\): nope/);

    const all = await loadToolsTool.execute({ toolsets: ['all'] }, rt);
    assert.ok(toolsetNames().every((n) => active.has(n)));
    assert.match(all.content, /Activated/);

    await assert.rejects(() => loadToolsTool.execute({}, { cwd }), /not available/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('agent: default sends core only; load_tools activates a toolset for the next request', async () => {
  const cwd = tmp('dc-agent-toolsets-');
  try {
    const { fetchImpl, calls } = scriptedFetch([
      sse([toolCall('c1', 'load_tools', { toolsets: ['web'] })]),
      sse([toolCall('c2', 'web_search', { query: 'nodejs test runner' })]),
      sse([{ choices: [{ delta: { content: 'found it' } }] }]),
    ]);
    const agent = new Agent({ config: cfg(), cwd, fetchImpl });

    const out = await agent.runTurn('search the web for nodejs test runner');
    assert.equal(out.status, 'done');

    assert.ok(namesOf(calls[0]).includes('load_tools'));
    assert.ok(!namesOf(calls[0]).includes('web_search'), 'web not sent before load_tools');
    assert.ok(namesOf(calls[1]).includes('web_search'), 'web sent after load_tools activates it');
    assert.ok(namesOf(calls[1]).includes('read_file'), 'core tools remain active');

    // The web_search result is recorded against its tool_call id, so history stays valid.
    assert.deepEqual(agent.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
    assert.match(String(agent.messages[4].content), /nodejs test runner/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('agent: consecutive read-only tools run in parallel, writes stay serial', async () => {
  const cwd = tmp('dc-agent-parallel-');
  try {
    const events: string[] = [];
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const readTool = (name: string) => ({
      name,
      description: 'A read-only probe tool used to observe parallel execution in tests.',
      parameters: { type: 'object', properties: {} },
      kind: 'read' as const,
      confirm: false,
      summarize: () => name,
      execute: async () => {
        events.push(`${name}:start`);
        await sleep(60);
        events.push(`${name}:end`);
        return { content: name, display: name, ok: true };
      },
    });
    const added = registerTools('par-test', [readTool('read_a'), readTool('read_b')]);
    assert.deepEqual(added, ['read_a', 'read_b']);
    try {
      const { fetchImpl } = scriptedFetch([
        sse([{ choices: [{ delta: { tool_calls: [
          { index: 0, id: 'ra', function: { name: 'read_a', arguments: '{}' } },
          { index: 1, id: 'rb', function: { name: 'read_b', arguments: '{}' } },
        ] }, finish_reason: 'tool_calls' }] }]),
        sse([{ choices: [{ delta: { content: 'both done' } }] }]),
      ]);
      const agent = new Agent({ config: cfg(), cwd, fetchImpl });
      const out = await agent.runTurn('probe');
      assert.equal(out.status, 'done');
      assert.deepEqual(events, ['read_a:start', 'read_b:start', 'read_a:end', 'read_b:end'], 'both reads start before either finishes');
      assert.deepEqual(agent.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant']);
      // Results are recorded in tool_call order.
      assert.equal(agent.messages[2].tool_call_id, 'ra');
      assert.equal(agent.messages[3].tool_call_id, 'rb');
    } finally {
      unregisterOwner('par-test');
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
