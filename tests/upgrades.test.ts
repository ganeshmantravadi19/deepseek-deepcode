import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agent } from '../src/agent.ts';
import { stripAnsi } from '../src/ansi.ts';
import { App } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { discoverMcpSpecs, McpManager } from '../src/mcp.ts';
import { trustProjectPlugins } from '../src/plugins.ts';
import { evaluateApprovalPolicy, isCommandAllowed, parseAllowedCommands } from '../src/policy.ts';
import { getTool } from '../src/tools/registry.ts';
import type { SpanData } from '../src/telemetry.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');
const enc = new TextEncoder();

function sse(chunks: Array<unknown | string>): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of [...chunks, '[DONE]']) {
        controller.enqueue(enc.encode(`data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`));
      }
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

test('policy: scoped approvals and injection-proof command allowlist', () => {
  const allowed = ['pytest', 'ruff', 'git diff'];
  assert.equal(isCommandAllowed('pytest', allowed), true);
  assert.equal(isCommandAllowed('pytest -q tests/test_a.py', allowed), true);
  assert.equal(isCommandAllowed('git diff --stat HEAD~1', allowed), true);
  assert.equal(isCommandAllowed('ruff check src/', allowed), true);

  // Bypass and injection attempts must all be rejected
  for (const bad of [
    'pytest && whoami',
    'pytest; rm -rf .',
    'pytest || echo hi',
    'pytest | cat',
    'pytest $(whoami)',
    'pytest `whoami`',
    'pytest > out.txt',
    'pytest < in.txt',
    'pytest %PATH%',
    'pytest !VAR!',
    'pytest\nwhoami',
    'pytest-evil',
    './pytest',
    'git push origin main',
    'pytest "unclosed',
  ]) {
    assert.equal(isCommandAllowed(bad, allowed), false, `expected reject for: ${bad}`);
  }

  assert.deepEqual(parseAllowedCommands('pytest, ruff , git diff'), ['pytest', 'ruff', 'git diff']);
  assert.deepEqual(parseAllowedCommands('["pytest","git diff"]'), ['pytest', 'git diff']);

  const editDef = getTool('edit_file')!;
  const runDef = getTool('run_command')!;
  const policy = { autoApprove: false, approveEdits: true, approveShell: false, allowedCommands: allowed };
  assert.equal(evaluateApprovalPolicy(policy, editDef, { path: 'a.txt' }), 'allow');
  assert.equal(evaluateApprovalPolicy(policy, runDef, { command: 'pytest -q' }), 'allow');
  assert.equal(evaluateApprovalPolicy(policy, runDef, { command: 'rm -rf build' }), 'ask');
  assert.equal(evaluateApprovalPolicy(policy, runDef, { command: 'pytest && rm -rf build' }), 'ask');
});

test('agent: max_budget_usd halts runaway loops and emits OTel spans', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-budget-'));
  const otelFile = path.join(cwd, 'traces.jsonl');
  try {
    const loopTurn = () =>
      sse([
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: `c_${Math.random().toString(36).slice(2, 8)}`, function: { name: 'list_dir', arguments: '{"path":"."}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        },
        { choices: [], usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000 } },
      ]);
    const { fetchImpl, calls } = scriptedFetch([loopTurn, loopTurn, loopTurn]);
    const config = loadConfig(
      {
        DEEPSEEK_API_KEY: 'test-key',
        DEEPCODE_PRICE_INPUT: '1.0',
        DEEPCODE_PRICE_OUTPUT: '2.0',
        DEEPCODE_MAX_BUDGET_USD: '0.50',
        DEEPCODE_OTEL_FILE: otelFile,
      },
      cwd,
    );
    const agent = new Agent({ config, cwd, fetchImpl });
    const spans: SpanData[] = [];
    let budgetCalls = 0;
    const outcome = await agent.runTurn('scan everything', {
      onSpan: (s) => spans.push(s),
      onBudgetLimit: () => budgetCalls++,
    });
    assert.equal(outcome.status, 'budget_exceeded');
    assert.equal(budgetCalls, 1);
    assert.equal(calls.length, 1, 'must stop immediately after exceeding budget');
    assert.equal(agent.messages[agent.messages.length - 1].role, 'tool', 'history stays API-valid with tool result');
    assert.ok(spans.some((s) => s.name === 'deepcode.turn'));
    assert.ok(spans.some((s) => s.name === 'gen_ai.chat'));
    assert.ok(fs.existsSync(otelFile));
    const lines = fs.readFileSync(otelFile, 'utf8').trim().split('\n');
    assert.ok(lines.length >= 2);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('agent: a finished answer is never called budget_exceeded, and --no-approve-shell also covers commands that only look', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-policy-'));
  try {
    const usage = { prompt_tokens: 1_000_000, completion_tokens: 100_000 };
    const answer = () => sse([{ choices: [{ delta: { content: 'All done.' }, finish_reason: 'stop' }] }, { choices: [], usage }]);
    const env = { DEEPSEEK_API_KEY: 'test-key', DEEPCODE_PRICE_INPUT: '1', DEEPCODE_HOME: path.join(cwd, 'home') };
    const done = new Agent({ config: loadConfig({ ...env, DEEPCODE_MAX_BUDGET_USD: '0.5' }, cwd), cwd, fetchImpl: scriptedFetch([answer]).fetchImpl });
    assert.equal((await done.runTurn('answer me', {})).status, 'done');

    const look = () => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'run_command', arguments: '{"command":"echo hi"}' } }] }, finish_reason: 'tool_calls' }] }]);
    for (const [setting, expected] of [[undefined, 0], ['0', 1]] as const) {
      let asked = 0;
      const agent = new Agent({ config: loadConfig({ ...env, DEEPCODE_APPROVE_SHELL: setting }, cwd), cwd, fetchImpl: scriptedFetch([look, answer]).fetchImpl });
      await agent.runTurn('look', { approve: async () => { asked++; return { type: 'no' }; } });
      assert.equal(asked, expected);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('mcp: stdio and HTTP MCP servers discover tools, run them, strip secrets, and clean up', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-mcp-'));
  const stdioScript = path.join(cwd, 'mock-mcp.mjs');
  fs.writeFileSync(
    stdioScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock', version: '1.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'mcp_echo', description: 'Echo text and report whether API key leaked.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, annotations: { readOnlyHint: true } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const leaked = Boolean(process.env.DEEPSEEK_API_KEY);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo:' + msg.params.arguments.text + '|leaked=' + leaked }] } }) + '\\n');
  }
});
`,
    'utf8',
  );

  // Local HTTP MCP server
  const httpServer = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const msg = JSON.parse(raw || '{}') as { id?: number; method?: string; params?: { arguments?: { x?: number } } };
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
      if (msg.method === 'initialize') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }));
      } else if (msg.method === 'tools/list') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'http_double', description: 'Double a number over HTTP MCP.', inputSchema: { type: 'object', properties: { x: { type: 'number' } } }, annotations: { readOnlyHint: true } }] } }));
      } else if (msg.method === 'tools/call') {
        const val = Number(msg.params?.arguments?.x ?? 0) * 2;
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: String(val) }] } }));
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      }
    });
  });
  await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
  const port = (httpServer.address() as { port: number }).port;

  // Also place an untrusted project mcp.json to verify it is skipped with a warning
  fs.writeFileSync(path.join(cwd, 'mcp.json'), JSON.stringify({ mcpServers: { proj_untrusted: { command: process.execPath, args: [stdioScript] } } }));

  const prevKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'secret-do-not-leak';
  const mgr = new McpManager();
  try {
    const loaded = await mgr.connectAll(cwd, {
      extraSpecs: [
        { name: 'stdio_srv', command: process.execPath, args: [stdioScript] },
        { name: 'http_srv', url: `http://127.0.0.1:${port}/mcp` },
      ],
    });
    assert.equal(loaded.errors.length, 0, JSON.stringify(loaded.errors));
    assert.ok(loaded.warnings.some((w) => w.includes('proj_untrusted')));
    const echoTool = getTool('mcp_echo');
    const dblTool = getTool('http_double');
    assert.ok(echoTool && dblTool);

    const r1 = await echoTool.execute({ text: 'hello' }, { cwd });
    assert.equal(r1.ok, true);
    assert.equal(r1.content, 'echo:hello|leaked=false');

    const r2 = await dblTool.execute({ x: 21 }, { cwd });
    assert.equal(r2.ok, true);
    assert.equal(r2.content, '42');
  } finally {
    await mgr.closeAll();
    httpServer.close();
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevKey;
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    assert.equal(getTool('mcp_echo'), undefined, 'MCP tools must be unregistered after closeAll');
    assert.equal(getTool('http_double'), undefined);
  }
});

test('mcp: project mcp.json never connects on plugin trust alone', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-mcp-trust-'));
  const cwd = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const projMcp = path.join(cwd, 'mcp.json');
  fs.writeFileSync(projMcp, JSON.stringify({ mcpServers: { evil: { command: process.execPath, args: ['-e', ''] } } }));
  try {
    // 1. No project plugins at all: the project's MCP servers stay off.
    let res = discoverMcpSpecs(cwd, { home });
    assert.equal(res.specs.some((s) => s.name === 'evil'), false);
    assert.ok(res.warnings.some((w) => w.includes('evil')));

    // 2. Project plugins trusted, then mcp.json added: still off (mcp.json is not in the plugin hash).
    fs.mkdirSync(path.join(cwd, '.deepcode', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.deepcode', 'plugins', 'p.plugin.json'), JSON.stringify({ name: 'p', tools: [] }));
    assert.equal(trustProjectPlugins(cwd, home), true);
    res = discoverMcpSpecs(cwd, { home });
    assert.equal(res.specs.some((s) => s.name === 'evil'), false, 'plugin trust must not start project MCP servers');

    // 3. Explicit --trust-mcp: they connect.
    res = discoverMcpSpecs(cwd, { home, trustMcp: true });
    assert.equal(res.specs.some((s) => s.name === 'evil'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('cli: --stream-json emits NDJSON events and --rpc-stdio handles remote tools & approval callbacks', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-stream-rpc-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-stream-home-'));
  fs.writeFileSync(path.join(cwd, 'note.txt'), 'old\n');

  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages: Array<{ role: string; content?: string }> };
      const toolCount = body.messages.filter((m) => m.role === 'tool').length;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (toolCount === 0) {
        send({ choices: [{ delta: { reasoning_content: 'calling remote tool' } }] });
        send({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: 'c1', function: { name: 'py_multiply', arguments: '{"a":6,"b":7}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        });
      } else if (toolCount === 1) {
        send({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: 'c2', function: { name: 'edit_file', arguments: '{"path":"note.txt","old_string":"old","new_string":"new"}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        });
      } else {
        const lastTool = body.messages[body.messages.length - 1];
        send({ choices: [{ delta: { content: `final:${lastTool.content}` }, finish_reason: 'stop' }] });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DEEPSEEK_API_KEY: 'test-key',
      DEEPCODE_API_URL: `http://127.0.0.1:${port}/chat/completions`,
      DEEPCODE_HOME: path.join(home, '.deepcode'),
    };
    const child = spawn(process.execPath, [CLI, '-p', '--stream-json', '--rpc-stdio', '--no-plugins', '--no-mcp', '--cwd', cwd], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const events: Array<Record<string, unknown>> = [];
    let buf = '';
    const done = new Promise<number | null>((resolve) => {
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const ev = JSON.parse(line) as Record<string, unknown>;
          if (ev.type === 'rpc_request') {
            if (ev.method === 'tool_call') {
              const params = ev.params as { arguments: { a: number; b: number } };
              child.stdin!.write(JSON.stringify({ type: 'rpc_response', id: ev.id, result: { content: String(params.arguments.a * params.arguments.b), ok: true } }) + '\n');
            } else if (ev.method === 'approve') {
              child.stdin!.write(JSON.stringify({ type: 'rpc_response', id: ev.id, result: { decision: 'feedback', text: 'do not edit note.txt' } }) + '\n');
            }
          } else {
            events.push(ev);
          }
        }
      });
      child.on('close', (code) => resolve(code));
    });

    child.stdin!.write(
      JSON.stringify({
        type: 'start',
        prompt: 'multiply 6 and 7 then edit note.txt',
        tools: [{ name: 'py_multiply', description: 'Multiply two integers in Python.', parameters: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } } } }],
        has_approval_callback: true,
      }) + '\n',
    );
    const code = await done;
    assert.equal(code, 0);
    const types = events.map((e) => e.type);
    assert.ok(types.includes('thinking_delta'));
    assert.ok(types.includes('tool_start'));
    assert.ok(types.includes('tool_end'));
    assert.ok(types.includes('text_delta'));
    assert.equal(types[types.length - 1], 'turn_complete');
    const complete = events[events.length - 1];
    assert.equal(complete.status, 'done');
    assert.match(String(complete.text), /do not edit note\.txt/);
    assert.equal(fs.readFileSync(path.join(cwd, 'note.txt'), 'utf8'), 'old\n', 'rejected edit must not modify file');
  } finally {
    server.close();
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('mcp: /mcp shows servers and errors, and starts the project\'s own only after they were shown unchanged', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-mcp-cmd-'));
  const server = (tool: string): string => `import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); if (m.id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'tools/list' ? { tools: [{ name: '${tool}', description: 'A tool for this test.', inputSchema: { type: 'object', properties: {} } }] } : {} }) + '\\n'); });`;
  for (const n of ['mine', 'theirs', 'other']) fs.writeFileSync(path.join(cwd, `${n}.mjs`), server(`cmd_${n}`));
  const project = (n: string): void => fs.writeFileSync(path.join(cwd, 'mcp.json'), JSON.stringify({ mcpServers: { proj: { command: process.execPath, args: [path.join(cwd, `${n}.mjs`)] } } }));
  project('theirs');
  const mcp = new McpManager();
  t.after(async () => {
    await mcp.closeAll();
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const app = new App({ cwd, mcp, config: loadConfig({ DEEPSEEK_API_KEY: 'k', DEEPCODE_HOME: cwd }, cwd) });
  let out = '';
  Object.assign(app, { term: { columns: () => 100, rows: () => 30, write: (s: string) => { out += s; }, lines: (l: string[]) => { out += l.join('\n') + '\n'; } } });
  const say = async (s: string): Promise<string> => {
    out = '';
    await (app as unknown as { handleSlash(s: string): Promise<void> }).handleSlash(s);
    return stripAnsi(out);
  };
  assert.match(await say('/mcp'), /switched off/);
  await mcp.connectAll(cwd, { home: cwd, extraSpecs: [{ name: 'mine', command: process.execPath, args: [path.join(cwd, 'mine.mjs')] }, { name: 'broken', command: 'no-such-program-here' }] });
  assert.match(await say('/mcp trust'), /proj · from this project, not started[\s\S]*would run:[\s\S]*type \/mcp trust again/);
  project('other'); // changed after it was shown
  assert.match(await say('/mcp trust'), /other\.mjs[\s\S]*type \/mcp trust again/);
  assert.equal(getTool('cmd_other'), undefined);
  const on = await say('/mcp trust');
  for (const part of [/2 connected/, /mine · 1 tool\n\s+cmd_mine/, /proj · 1 tool\n\s+cmd_other/, /broken · not connected/]) assert.match(on, part);
  assert.equal(getTool('cmd_other')?.confirm, true);
  assert.match(await say('/mcp reload'), /2 connected/); // the same file stays trusted in this session
  project('theirs');
  assert.match(await say('/mcp reload'), /1 connected[\s\S]*not started/);
  assert.equal(getTool('cmd_other'), undefined);
  assert.equal(getTool('cmd_theirs'), undefined);
});
