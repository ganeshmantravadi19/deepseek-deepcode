import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');

interface Recorded {
  body: Record<string, unknown>;
}

function startMockDeepSeek(): Promise<{ port: number; calls: Recorded[]; close: () => Promise<void> }> {
  const calls: Recorded[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      calls.push({ body });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (obj: unknown): void => {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      };
      const messages = body.messages as Array<{ role: string }>;
      const toolMessages = messages.filter((m) => m.role === 'tool').length;
      if (toolMessages === 0) {
        // Turn 1: think, then ask to edit greeting.txt
        send({ choices: [{ delta: { reasoning_content: 'I should read then edit greeting.txt.' } }] });
        send({ choices: [{ delta: { content: 'Editing greeting.txt now.\n' } }] });
        send({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_edit_1',
                    function: {
                      name: 'edit_file',
                      arguments: JSON.stringify({ path: 'greeting.txt', old_string: 'Hello world', new_string: 'Hello deepcode' }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        });
        send({ choices: [], usage: { prompt_tokens: 1200, completion_tokens: 40, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 400, completion_tokens_details: { reasoning_tokens: 12 } } });
      } else {
        // Turn 2: final answer after seeing the tool result
        const toolMsg = messages[messages.length - 1] as { content?: string };
        send({ choices: [{ delta: { content: `Done editing. Tool said: ${String(toolMsg.content ?? '').slice(0, 40)}\n` } }] });
        send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1400, completion_tokens: 20 } });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        calls,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function runCli(args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    child.stdin?.end(input);
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (d) => (stdout += d));
    child.stderr!.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('e2e: CLI one-shot JSON run with plugins, streaming and an approved edit against a mock API', async () => {
  const mock = await startMockDeepSeek();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-e2e-cwd-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-e2e-home-'));
  try {
    fs.writeFileSync(path.join(cwd, 'greeting.txt'), 'Hello world\nThis is a demo file.\n');
    const pdir = path.join(home, '.deepcode', 'plugins');
    fs.mkdirSync(pdir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'plugins', 'graphics.plugin.mjs'), path.join(pdir, 'graphics.plugin.mjs'));
    fs.copyFileSync(path.join(ROOT, 'plugins', 'gpu.plugin.mjs'), path.join(pdir, 'gpu.plugin.mjs'));

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DEEPSEEK_API_KEY: 'test-key',
      DEEPCODE_API_URL: `http://127.0.0.1:${mock.port}/chat/completions`,
      DEEPCODE_HOME: path.join(home, '.deepcode'),
      DEEPCODE_TOOLSETS: 'all',
      HOME: home,
      USERPROFILE: home,
    };
    const res = await runCli(['-p', '--json', '--auto-approve', '--cwd', cwd, 'update greeting.txt'], env);
    assert.equal(res.code, 0, `stderr: ${res.stderr}\nstdout: ${res.stdout}\n`);
    const out = JSON.parse(res.stdout) as {
      status: string;
      text: string;
      tools: Array<{ name: string; ok: boolean }>;
      edits: string[];
      usage: { prompt_tokens: number; completion_tokens: number; cache_hit_tokens: number };
      cost_usd: number;
      model: string;
    };
    assert.equal(out.status, 'done');
    assert.match(out.text, /Done editing\. Tool said: Edited greeting\.txt/);
    assert.equal(out.tools.length, 1);
    assert.equal(out.tools[0].name, 'edit_file');
    assert.equal(out.tools[0].ok, true);
    assert.deepEqual(out.edits, ['greeting.txt']);
    assert.equal(out.usage.prompt_tokens, 2600);
    assert.equal(out.usage.completion_tokens, 60);
    assert.equal(out.usage.cache_hit_tokens, 800);
    assert.ok(out.cost_usd > 0);
    assert.equal(out.model, 'deepseek-flash');
    assert.equal(fs.readFileSync(path.join(cwd, 'greeting.txt'), 'utf8'), 'Hello deepcode\nThis is a demo file.\n');

    // The request carried the full tool list including plugin tools and plugin_skill.
    assert.equal(mock.calls.length, 2);
    const tools = (mock.calls[0].body.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    for (const name of ['read_file', 'edit_file', 'task_list', 'plugin_skill', 'svg_chart', 'gpu_fit', 'web_search', 'patent_fetch', 'gdpr_guide']) {
      assert.ok(tools.includes(name), `tool ${name} should be sent to the model`);
    }
    assert.equal(mock.calls[0].body.stream, true);
    assert.deepEqual(mock.calls[0].body.thinking, { type: 'enabled' });
    // The system prompt lists the plugin skills by name only (bodies stay out until plugin_skill is called).
    const sys = (mock.calls[0].body.messages as Array<{ role: string; content: string }>)[0];
    assert.equal(sys.role, 'system');
    assert.match(sys.content, /Plugin skills/);
    assert.match(sys.content, /chart-craft/);
    assert.match(sys.content, /Task memory/);
    assert.match(sys.content, /Goal: update greeting\.txt/);
    assert.ok(!sys.content.includes('# Chart craft'), 'skill body must not be in the system prompt');
    // Second request carries the tool result for the edit.
    const secondMsgs = mock.calls[1].body.messages as Array<{ role: string; content: string | null }>;
    const toolMsg = secondMsgs.find((m) => m.role === 'tool');
    assert.ok(toolMsg && /Edited greeting\.txt/.test(String(toolMsg.content)));

    // Plain (non-JSON) one-shot prints only the final text on stdout.
    fs.writeFileSync(path.join(cwd, 'greeting.txt'), 'Hello world\n');
    mock.calls.length = 0;
    const plain = await runCli(['-p', '--auto-approve', '--cwd', cwd, 'update greeting.txt'], env);
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stdout, /^Done editing\./);
    assert.ok(!plain.stdout.includes('\x1b['), 'no ANSI in piped output');
  } finally {
    await mock.close();
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('e2e: missing DEEPSEEK_API_KEY fails clearly; --version and plugins list work', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.DEEPSEEK_API_KEY;
  const ver = await runCli(['--version'], env);
  assert.equal(ver.code, 0);
  assert.match(ver.stdout, /^deepcode \d+\.\d+\.\d+/);
  const noKey = await runCli(['-p', '--json', 'hello'], env);
  assert.equal(noKey.code, 1);
  const parsed = JSON.parse(noKey.stdout) as { status: string; error: string };
  assert.equal(parsed.status, 'error');
  assert.match(parsed.error, /DEEPSEEK_API_KEY/);
  const list = await runCli(['plugins', 'list'], env);
  assert.equal(list.code, 0);
  assert.match(list.stdout, /Bundled plugins:.*graphics/);
  assert.match(list.stdout, /Bundled plugins:.*gpu/);
});

/** A server that always gives the same reply and records what was asked. */
async function fixedReply(content: string, finish: string): Promise<{ url: string; prompts: string[]; close: () => void }> {
  const prompts: string[] = [];
  const server = http.createServer((q, r) => {
    let body = '';
    q.on('data', (d) => (body += String(d)));
    q.on('end', () => {
      const messages = (JSON.parse(body) as { messages: Array<{ role: string; content: string }> }).messages;
      prompts.push(messages[messages.length - 1].content);
      r.writeHead(200, { 'content-type': 'text/event-stream' });
      r.end(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, prompts, close: () => server.close() };
}

test('e2e: exit codes, standard input and wrong usage', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-cli-'));
  const good = await fixedReply('fine \x1b[2J', 'stop');
  const cut = await fixedReply('half', 'length');
  try {
    const env = (url: string): NodeJS.ProcessEnv => ({ ...process.env, DEEPSEEK_API_KEY: 'test-key', DEEPCODE_API_URL: url, DEEPCODE_HOME: path.join(cwd, 'home'), DEEPCODE_AUTO_APPROVE: '' });
    const [both, piped, partial, noPrompt, noValue, badDir, badOption] = await Promise.all([
      runCli(['-p', '--cwd', cwd, 'summarise', '-'], env(good.url), '\ufeffthe notes'),
      runCli(['--json', '--cwd', cwd], env(good.url), '\ufeffonly stdin'),
      runCli(['-p', '--cwd', cwd, 'x'], env(cut.url)),
      runCli(['-p', '--json', '--cwd', cwd], env(good.url)),
      runCli(['-p', 'x', '-m'], env(good.url)),
      runCli(['-p', '--json', '--cwd', path.join(cwd, 'gone'), 'x'], env(good.url)),
      runCli(['--json', '--nonsense'], env(good.url)),
    ]);
    assert.equal(both.code, 0, both.stderr);
    assert.equal((JSON.parse(piped.stdout) as { status: string }).status, 'done');
    assert.deepEqual(good.prompts.sort(), ['only stdin', 'summarise\n\nthe notes']);
    assert.equal(partial.code, 1);
    assert.equal(partial.stdout, 'half\n');
    assert.match(partial.stderr, /cut off/);
    for (const r of [noPrompt, noValue, badDir, badOption]) assert.notEqual(r.code, 0);
    assert.match(noValue.stderr, /-m needs a value/);
    for (const r of [noPrompt, badDir, badOption]) assert.equal((JSON.parse(r.stdout) as { status: string }).status, 'error');
  } finally {
    good.close();
    cut.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('e2e: project plugins run only after "plugins trust"', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-trust-'));
  const good = await fixedReply('fine', 'stop');
  try {
    const mark = path.join(cwd, 'ran.txt');
    fs.mkdirSync(path.join(cwd, '.deepcode', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.deepcode', 'plugins', 'p.plugin.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(mark)}, ''); export default { name: 'p', tools: [] };`);
    const env: NodeJS.ProcessEnv = { ...process.env, DEEPSEEK_API_KEY: 'test-key', DEEPCODE_API_URL: good.url, DEEPCODE_HOME: path.join(cwd, 'home') };
    const [run, list] = await Promise.all([runCli(['-p', '--json', '--cwd', cwd, 'x'], env), runCli(['plugins', 'list', '--cwd', cwd], env)]);
    assert.match((JSON.parse(run.stdout) as { warnings: string[] }).warnings.join(), /not trusted: p/);
    assert.match(list.stdout, /not trusted/);
    assert.ok(!fs.existsSync(mark));
    const trust = await runCli(['plugins', 'trust', '--cwd', cwd], env);
    assert.equal(trust.code, 0, trust.stderr);
    await runCli(['-p', '--cwd', cwd, 'x'], env);
    assert.ok(fs.existsSync(mark));
  } finally {
    good.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
