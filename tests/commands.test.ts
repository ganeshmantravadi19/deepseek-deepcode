import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { Agent } from '../src/agent.ts';
import { stripAnsi } from '../src/ansi.ts';
import { App } from '../src/app.ts';
import { completeFile, fillCommand, ownCommands, parseTokens } from '../src/commands.ts';
import { loadConfig } from '../src/config.ts';
import { Editor } from '../src/editor.ts';
import { loadHooks } from '../src/hooks.ts';
import { serveMcp } from '../src/mcp-server.ts';
import { findBrowser } from '../src/office/system.ts';
import { agyAnswer, agyArgs, anthropicEnv, claudeAnswer, claudeArgs, otherService } from '../src/tools/helpers.ts';
import { ToolError } from '../src/tools/types.ts';
import { evaluateApprovalPolicy } from '../src/policy.ts';
import { findPowerShell } from '../src/tools/shell.ts';
import { getTool } from '../src/tools/registry.ts';
import type { Key } from '../src/term.ts';

type Step = { content?: string; tool?: [string, Record<string, unknown>]; tools?: Array<[string, Record<string, unknown>]>; prompt?: number; finish?: string };
type Sent = Array<{ role: string; content: string | null; tool_call_id?: string }>;

function folder(t: { after(f: () => void): void }): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-cmd-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return cwd;
}

/** A model that follows a script; `sent` holds the messages of each request. */
function scripted(cwd: string, steps: Array<Step | ((sent: Sent) => Step)>, env: Record<string, string> = {}) {
  const sent: Sent[] = [];
  let n = 0;
  const fetchImpl = (async (_url: string, init: { body: string; signal?: AbortSignal }) => {
    const messages = (JSON.parse(init.body) as { messages: Sent }).messages;
    sent.push(messages);
    const next = steps[n++] ?? { content: 'End of script.' };
    const s = typeof next === 'function' ? next(messages) : next;
    const calls = s.tools ?? (s.tool ? [s.tool] : []);
    const delta = calls.length ? { tool_calls: calls.map(([name, args], index) => ({ index, id: `c${n}_${index}`, function: { name, arguments: JSON.stringify(args) } })) } : { content: s.content };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: s.finish ?? (calls.length ? 'tool_calls' : 'stop') }], usage: { prompt_tokens: s.prompt ?? 100, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }) as unknown as typeof fetch;
  const config = loadConfig({ DEEPSEEK_API_KEY: 'sk-0123456789abcdef', DEEPCODE_API_URL: 'https://api.example.test/v1', DEEPCODE_HOME: path.join(cwd, 'home'), ...env }, cwd);
  return { agent: new Agent({ config, cwd, fetchImpl }), sent, config, fetchImpl };
}

test('compact: a summary takes the place of the conversation; a failed one changes nothing', async (t) => {
  const { agent, sent } = scripted(folder(t), [{ content: 'One.' }, { content: 'half a summ', finish: 'length' }, { content: 'They want X. Open: Y.' }, { content: 'Three.' }]);
  await assert.rejects(agent.compact(), /nothing to compact/);
  await agent.runTurn('first request');
  await assert.rejects(agent.compact(), /no complete answer/);
  assert.equal(agent.messages[0].content, 'first request');
  const done = await agent.compact('the file names');
  assert.equal(done.messages, 2);
  assert.match(sent[2].at(-1)!.content!, /The user wants this kept above all: the file names/);
  assert.equal(sent[2][1].content, 'first request'); // the whole conversation was read
  await agent.runTurn('next');
  const last = sent[3].slice(1);
  assert.deepEqual(last.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.match(last[0].content!, /replaced by this summary[\s\S]*They want X/);
  assert.equal(last.at(-1)!.content, 'next');
});

test('compact: by itself at the chosen size, by summary, dropping, or not at all', async (t) => {
  for (const mode of ['summary', 'drop', 'off']) {
    const { agent, sent } = scripted(folder(t), [{ content: 'A1' }, { content: 'A2', prompt: 9000 }, ...(mode === 'summary' ? [{ content: 'SUMMARY' }] : []), { content: 'A3' }], { DEEPCODE_CONTEXT_TOKENS: '5000', DEEPCODE_AUTO_COMPACT: mode });
    const seen: unknown[] = [];
    await agent.runTurn('q1');
    await agent.runTurn('q2');
    await agent.runTurn('q3', { onCompacted: (dropped, _t, _r, summary) => seen.push([dropped > 0, summary]) });
    const last = JSON.stringify(sent.at(-1)!.slice(1));
    assert.deepEqual(seen, mode === 'off' ? [] : [[true, mode === 'summary']], mode);
    assert.equal(last.includes('SUMMARY'), mode === 'summary', mode);
    assert.equal(last.includes('"q1"'), mode === 'off', mode);
    assert.ok(last.includes('q3'), mode);
  }
});

test('undo: files go back by request, new ones go, and a file changed since is left alone', async (t) => {
  const cwd = folder(t);
  const file = (n: string): string => path.join(cwd, n);
  fs.writeFileSync(file('a.txt'), 'one\r\n');
  const { agent, sent } = scripted(cwd, [
    { tool: ['edit_file', { path: 'a.txt', old_string: 'one', new_string: 'two' }] }, { tool: ['write_file', { path: 'new.txt', content: 'n' }] }, { content: 'ok' },
    { tool: ['edit_file', { path: 'a.txt', old_string: 'two', new_string: 'three' }] }, { content: 'ok' }, { content: 'ok' },
  ], { DEEPCODE_AUTO_APPROVE: '1' });
  await agent.runTurn('first');
  await agent.runTurn('second');
  await agent.runTurn('only talk');
  assert.deepEqual(agent.undo(), ['a.txt']);
  assert.equal(fs.readFileSync(file('a.txt'), 'utf8'), 'two\r\n');
  fs.writeFileSync(file('a.txt'), 'mine');
  assert.throws(() => agent.undo(), /nothing was undone[\s\S]*a\.txt/);
  assert.ok(fs.existsSync(file('new.txt')));
  fs.writeFileSync(file('a.txt'), 'two\r\n');
  assert.deepEqual(agent.undo().sort(), ['a.txt', 'new.txt']);
  assert.equal(fs.readFileSync(file('a.txt'), 'utf8'), 'one\r\n');
  assert.equal(fs.existsSync(file('new.txt')), false);
  assert.equal(agent.edits.size, 0);
  assert.throws(() => agent.undo(), /no file change left/);
  await agent.runTurn('go on');
  assert.match(sent.at(-1)!.at(-1)!.content!, /^go on[\s\S]*The user undid/);
});

test('plan mode: nothing is changed or started, even when everything is allowed', async (t) => {
  const cwd = folder(t);
  const { agent, sent } = scripted(cwd, [{ tools: [['write_file', { path: 'x.txt', content: 'x' }], ['run_command', { command: 'echo x> y.txt' }], ['run_background', { command: 'echo x> z.txt' }], ['list_dir', { path: '.' }]] }, { content: 'The plan.' }], { DEEPCODE_AUTO_APPROVE: '1' });
  const outcome = await agent.runTurn('build it', {}, { plan: true });
  assert.equal(outcome.status, 'done');
  assert.deepEqual(fs.readdirSync(cwd).filter((f) => f.endsWith('.txt')), []);
  const results = sent[1].filter((m) => m.role === 'tool').map((m) => /^Refused/.test(m.content!));
  assert.deepEqual(results, [true, true, true, false]);
  assert.match(sent[0].at(-1)!.content!, /Plan mode: change nothing/);
});

test('sub_agent: a conversation of its own that only reads; only its answer comes back, its tokens count', async (t) => {
  const cwd = folder(t);
  const { agent, sent } = scripted(cwd, [
    { tool: ['sub_agent', { task: 'Where is the port set?' }] },
    { tools: [['write_file', { path: 'bad.txt', content: 'x' }], ['sub_agent', { task: 'deeper' }], ['task_list', { action: 'clear' }], ['list_dir', { path: '.' }]] },
    { content: 'In server.ts, line 3.' },
    { content: 'Done.' },
  ], { DEEPCODE_AUTO_APPROVE: '1' });
  await agent.runTurn('find the port');
  assert.equal(sent.length, 4);
  assert.ok(!JSON.stringify(sent[1].slice(1)).includes('find the port'));
  assert.equal(fs.existsSync(path.join(cwd, 'bad.txt')), false);
  assert.deepEqual(sent[2].filter((m) => m.role === 'tool').map((m) => /^Refused|not available/.test(m.content!)), [true, true, true, false]);
  assert.match(sent[3].at(-1)!.content!, /^In server\.ts, line 3\./);
  assert.equal(agent.usage.prompt, 400);
  assert.deepEqual(agent.tasks.getState().requests, ['find the port']);
});

test('a question on the side reads the conversation, also in the middle of a turn, and is not kept', async (t) => {
  const { agent, sent } = scripted(folder(t), [{ tool: ['list_dir', { path: '.' }] }, { content: 'Side answer.' }, { content: 'Done.' }]);
  let side: Promise<string> | undefined;
  await agent.runTurn('work', { onToolStart: () => { side = agent.aside('what is this?'); }, onToolEnd: () => undefined });
  const answers = [await side!, agent.messages.at(-1)!.content];
  assert.deepEqual(answers.sort(), ['Done.', 'Side answer.']);
  const asked = sent.find((m) => /what is this\?$/.test(m.at(-1)!.content ?? ''))!;
  assert.equal(asked.length, 3, 'system, the request, the question: no tool call without its result');
  assert.ok(!JSON.stringify(agent.messages).includes('what is this?'));
});

test('hooks: block a request, a tool and the end; add text; a damaged file stops the work', async (t) => {
  const cwd = folder(t);
  const home = path.join(cwd, 'home');
  fs.mkdirSync(home);
  const hook = path.join(cwd, 'hook.mjs');
  fs.writeFileSync(hook, `let s = ''; process.stdin.on('data', (d) => (s += d)).on('end', () => { const d = JSON.parse(s);
    const no = (why) => { console.error(why); process.exitCode = 2; };
    if (d.hook_event_name === 'UserPromptSubmit') return /secret/.test(d.prompt) ? no('no secrets') : console.log('be brief');
    if (d.hook_event_name === 'PreToolUse') return d.tool_input.path === 'locked.txt' ? no('locked') : undefined;
    if (d.hook_event_name === 'PostToolUse') return console.log(JSON.stringify({ decision: 'block', reason: 'now format it' }));
    if (!d.stop_hook_active) no('run the tests'); });`);
  const command = `"${process.execPath}" "${hook}"`;
  const all = (matcher = ''): unknown => [{ matcher, hooks: [{ type: 'command', command }] }];
  fs.writeFileSync(path.join(home, 'hooks.json'), JSON.stringify({ hooks: { UserPromptSubmit: all(), PreToolUse: all('write_file|edit_file'), PostToolUse: all('write_file'), Stop: all() } }));
  const { agent, sent } = scripted(cwd, [{ tools: [['write_file', { path: 'locked.txt', content: 'x' }], ['write_file', { path: 'free.txt', content: 'x' }]] }, { content: 'Finished.' }, { content: 'Tests ran.' }], { DEEPCODE_AUTO_APPROVE: '1' });
  const blocked = await agent.runTurn('a secret');
  assert.match(blocked.error!, /no secrets/);
  assert.equal(sent.length, 0);
  assert.equal(agent.messages.length, 0);
  assert.equal((await agent.runTurn('write')).status, 'done');
  assert.match(sent[0].at(-1)!.content!, /A hook of the user adds: be brief/);
  const [locked, free] = sent[1].filter((m) => m.role === 'tool').map((m) => m.content!);
  assert.match(locked, /Refused by a hook of the user: locked/);
  assert.match(free, /A hook of the user says: now format it/);
  assert.deepEqual([fs.existsSync(path.join(cwd, 'locked.txt')), fs.existsSync(path.join(cwd, 'free.txt'))], [false, true]);
  assert.match(sent[2].at(-1)!.content!, /run the tests/);
  assert.equal(sent.length, 3, 'the second Stop hook lets it end');
  fs.writeFileSync(path.join(home, 'hooks.json'), '{"hooks": {"BeforeTool": []}}');
  assert.match((await agent.runTurn('again')).error!, /unknown event "BeforeTool"/);
  assert.throws(() => loadHooks(home), /nothing runs/);
});

test('powershell: always asks unless shell commands are allowed as a whole, and runs scripts of several lines', { timeout: 60_000 }, async (t) => {
  const def = getTool('powershell')!;
  const args = { command: 'git status' };
  assert.equal(evaluateApprovalPolicy({ autoApprove: false, allowedCommands: ['git'] }, def, args), 'ask');
  assert.equal(evaluateApprovalPolicy({ autoApprove: true, approveShell: false }, def, args), 'ask');
  assert.equal(evaluateApprovalPolicy({ autoApprove: false, approveShell: true }, def, args), 'allow');
  const cwd = folder(t);
  if (!findPowerShell(cwd)) return;
  const good = await def.execute({ command: '$x = "a ""quoted"" é"\nWrite-Output "$x | & %PATH%"' }, { cwd });
  assert.match(good.content, /^\[exit code 0 [\s\S]*\]\na "quoted" é \| & %PATH%$/);
  assert.equal((await def.execute({ command: 'exit 7' }, { cwd })).ok, false);
  const bad = await def.execute({ command: 'Get-Item nothing-here' }, { cwd });
  assert.equal(bad.ok, false);
  assert.doesNotMatch(bad.content, /CLIXML/);
});

test('own commands, @files and sizes', (t) => {
  const cwd = folder(t);
  const home = path.join(cwd, 'home');
  for (const d of ['home/commands', '.deepcode/commands', 'src']) fs.mkdirSync(path.join(cwd, d), { recursive: true });
  fs.writeFileSync(path.join(home, 'commands', 'review.md'), 'mine');
  fs.writeFileSync(path.join(cwd, '.deepcode', 'commands', 'review.md'), '---\ndescription: Check it\n---\nReview $ARGUMENTS now.');
  fs.writeFileSync(path.join(cwd, 'src', 'app.ts'), '');
  const [own] = ownCommands(home, cwd);
  assert.deepEqual([own.name, own.description, own.project, fillCommand(own.text, '$& x')], ['review', 'Check it', true, 'Review $& x now.']);
  assert.equal(fillCommand('Do it.', 'fast'), 'Do it.\n\nfast');
  assert.deepEqual(completeFile('look at @s', cwd), ['look at @src/']);
  assert.deepEqual(completeFile('look at @src/a', cwd), ['look at @src/app.ts']);
  for (const no of ['mail me@s', '@../', '@/', '@C:/']) assert.deepEqual(completeFile(no, cwd), [], no);
  assert.deepEqual(['128k', '96000', '1m', '3999', 'x', ''].map(parseTokens), [128000, 96000, 1000000, null, null, null]);
});

test('screen: context, model, effort, plan, !command and /btw while a turn runs', async (t) => {
  const cwd = folder(t);
  const { config, fetchImpl, sent } = scripted(cwd, [{ content: 'The plan.' }, { content: 'Carried out.' }, { tool: ['run_command', { command: 'node slow.mjs' }] }, { content: 'Side answer.' }, { content: 'Finished.' }]);
  fs.writeFileSync(path.join(cwd, 'slow.mjs'), 'setTimeout(() => {}, 1200)');
  config.autoApprove = true;
  let out = '';
  let handler: ((k: Key) => void) | null = null;
  const term = { isTTY: true, write: (s: string) => { out += s; }, lines: (l: string[]) => { if (l.length) out += l.join('\r\n') + '\r\n'; }, columns: () => 110, rows: () => 40, setHandler: (h: typeof handler) => { handler = h; } };
  const app = new App({ cwd, config });
  Object.assign(app, { term });
  Object.assign(app.agent, { fetchImpl });
  const until = async (re: RegExp): Promise<void> => {
    for (let i = 0; i < 800; i++) {
      if (re.test(stripAnsi(out))) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`never on screen: ${re}\n${stripAnsi(out).slice(-800)}`);
  };
  const press = (...keys: Key[]): void => keys.forEach((k) => handler!(k));
  const say = (s: string): Promise<void> => (app as unknown as { handleInput(s: string): Promise<void> }).handleInput(s);

  const choosing = say('/context');
  await until(/Compact automatically at[\s\S]*❯ 64\.?0?k/);
  press({ type: 'down' }, { type: 'down' }, { type: 'enter' });
  await choosing;
  assert.deepEqual([config.contextTokens, config.autoCompact], [128_000, 'summary']);
  await say('/context off');
  assert.equal(config.autoCompact, 'off');
  await say('/effort high');
  await say('/model deepseek-pro');
  assert.deepEqual([config.reasoningEffort, config.model], ['high', 'deepseek-pro']);

  const planning = say('/plan build it');
  await until(/Carry out this plan\?/);
  press({ type: 'text', text: 'y' });
  await planning;
  assert.match(sent[1].at(-1)!.content!, /^Carry out the plan above/);

  await say('!echo hello-there');
  assert.match(stripAnsi(out), /│ hello-there/);
  out = '';
  const turn = say('run it');
  await until(/Running .*Ctrl\+C stops it/);
  out = '';
  for (const c of '/btw why?') press({ type: 'text', text: c });
  press({ type: 'enter' });
  await until(/By the way: why\?[\s\S]*Side answer\.[\s\S]*not part of the conversation/);
  await turn;
  await until(/Finished\./);
  assert.match(sent[2].at(-1)!.content!, /^run it[\s\S]*ran a command themselves: echo hello-there[\s\S]*hello-there/);
  assert.ok(stripAnsi(out).indexOf('Side answer.') < stripAnsi(out).indexOf('Finished.'));
});

test('artifact_create: a page that works on its own; nothing from the network', async (t) => {
  const cwd = folder(t);
  const def = getTool('artifact_create')!;
  const r = await def.execute({ name: 'Sales', title: 'Sales <2026>', html: '<h1>Sales</h1><a href="https://example.test">source</a>' }, { cwd });
  const html = fs.readFileSync(path.join(cwd, 'artifacts', 'sales.html'), 'utf8');
  assert.equal(r.ok, true);
  assert.match(html, /^<!DOCTYPE html>[\s\S]*viewport[\s\S]*<title>Sales &lt;2026><\/title>[\s\S]*<h1>Sales/);
  for (const bad of ['<script src="https://cdn.test/x.js"></script>', "<link rel=stylesheet href='//fonts.test/a.css'>", '<style>@import url(https://x.test/a.css)</style>', '<img src=https://x.test/a.png>']) {
    await assert.rejects(def.execute({ name: 'bad', title: 'x', html: bad }, { cwd }), /without the network/, bad);
  }
  await assert.rejects(def.execute({ name: '../x', title: 'x', html: 'x' }, { cwd }), /name must be/);
});

test('page_check: uses the page in a real browser and finds what breaks', { timeout: 100_000, skip: !findBrowser() || !!process.env.CI }, async (t) => {
  const cwd = folder(t);
  const def = getTool('page_check')!;
  fs.writeFileSync(path.join(cwd, 'good.html'), '<title>Adder</title><meta name=viewport content="width=device-width"><input id=a><button onclick="out.textContent = Number(a.value) + 1">Add</button><p id=out></p>');
  fs.writeFileSync(path.join(cwd, 'bad.html'), '<title>Bad</title><meta name=viewport content="width=device-width"><div id=w style="width:900px">wide</div><img src="gone.png"><script>nothing.here()</script>');
  const [good, bad] = await Promise.all([
    def.execute({ target: 'good.html', steps: [{ fill: '#a', text: '41' }, { click: 'Add' }] }, { cwd }),
    def.execute({ target: 'bad.html', steps: [{ click: '#absent' }] }, { cwd }),
  ]);
  assert.equal(good.ok, true, good.content);
  assert.match(good.content, /Title: Adder[\s\S]*after the steps:[\s\S]*42/);
  for (const re of [/script error: ReferenceError: nothing is not defined/, /did not load[^\n]*gone\.png/, /too wide: 9\d\d pixels, first at <div#w>/, /step failed: click #absent: not found/]) assert.match(bad.content, re);
  for (const target of ['https://example.com', 'http://localhost.example.com', '../x.html', 'none.html']) await assert.rejects(def.execute({ target }, { cwd }), ToolError, target);
});

test('claude_code: only reads unless told, no project settings, and Anthropic only', (t) => {
  const look = claudeArgs(false, '').join(' ');
  assert.equal(look, '-p --output-format json --tools Read,Grep,Glob --setting-sources user --strict-mcp-config');
  assert.match(claudeArgs(true, '').join(' '), /--tools Read,Grep,Glob,Edit,Write --permission-mode acceptEdits/);
  assert.deepEqual(anthropicEnv({ PATH: 'p', ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: 'x', ANTHROPIC_DEFAULT_OPUS_MODEL: 'other', CLAUDE_CODE_USE_BEDROCK: '1' }), { PATH: 'p', ANTHROPIC_API_KEY: 'k' });
  const home = folder(t);
  const set = (env: object): string | null => {
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ env }));
    return otherService(home);
  };
  assert.deepEqual([set({}), set({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }), set({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com.evil.test' }), set({ CLAUDE_CODE_USE_VERTEX: '1' })], [null, null, 'https://api.anthropic.com.evil.test', 'CLAUDE_CODE_USE_VERTEX']);
  assert.deepEqual(claudeAnswer('warning\n{"type":"result","is_error":false,"result":"4711"}\n'), { text: '4711', ok: true });
  assert.equal(claudeAnswer('{"type":"result","is_error":true,"result":"Not logged in"}').ok, false);
  assert.equal(claudeAnswer('boom').ok, false);
});

test('mcp-serve: another agent hands over a task; only what the options allow is done', async (t) => {
  const cwd = folder(t);
  const { config, fetchImpl, sent } = scripted(cwd, [
    { tools: [['write_file', { path: 'a.txt', content: 'x' }], ['run_command', { command: 'echo x> b.txt' }]] }, { content: 'Wrote a.txt.' },
    { content: 'Still know it.' }, { tool: ['write_file', { path: 'c.txt', content: 'x' }] }, { content: 'Only looked.' },
  ], { DEEPCODE_APPROVE_EDITS: '1' });
  const input = new PassThrough();
  const output = new PassThrough();
  const got: Array<{ id?: number; method?: string; error?: { code: number }; result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean; protocolVersion?: string } }> = [];
  let rest = '';
  output.on('data', (d: Buffer) => {
    const parts = (rest + d.toString()).split('\n');
    rest = parts.pop()!;
    got.push(...parts.map((l) => JSON.parse(l)));
  });
  const serving = serveMcp(config, cwd, input, output, fetchImpl);
  const ask = async (id: number, method: string, params: object = {}): Promise<(typeof got)[number]> => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    for (let i = 0; i < 500; i++) {
      const found = got.find((m) => m.id === id);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 10));
    }
    return assert.fail(`no answer to ${method}`);
  };
  const call = (id: number, args: object): ReturnType<typeof ask> => ask(id, 'tools/call', { name: 'deepcode', arguments: args, _meta: { progressToken: 'p' } });
  assert.equal((await ask(1, 'initialize', { protocolVersion: '2025-06-18' })).result!.protocolVersion, '2025-06-18');
  assert.deepEqual((await ask(2, 'tools/list')).result!.tools!.map((x) => x.name), ['deepcode']);
  assert.equal((await ask(3, 'nothing')).error!.code, -32601);
  const first = (await call(4, { task: 'make a.txt' })).result!;
  assert.match(first.content![0].text, /^Wrote a\.txt\.[\s\S]*Files changed: a\.txt\nRefused[\s\S]*run_command: echo x> b\.txt/);
  assert.deepEqual([fs.existsSync(path.join(cwd, 'a.txt')), fs.existsSync(path.join(cwd, 'b.txt'))], [true, false]);
  assert.ok(got.some((m) => m.method === 'notifications/progress'));
  await call(5, { task: 'and now?', continue: true });
  assert.ok(JSON.stringify(sent[2]).includes('make a.txt'));
  await call(6, { task: 'only look', read_only: true });
  assert.equal(fs.existsSync(path.join(cwd, 'c.txt')), false);
  assert.ok(!JSON.stringify(sent[3].slice(1)).includes('make a.txt'));
  input.end();
  await serving;
});

test('editor: the menu opens with "/", arrows and Enter choose, Tab takes over, Shift+Tab changes the mode', async () => {
  let handler: ((k: Key) => void) | null = null;
  let out = '';
  const term = { write: (s: string) => { out += s; }, columns: () => 90, rows: () => 30, setHandler: (h: typeof handler) => { handler = h; } };
  const all = [{ label: '/help', text: 'how', insert: '/help', send: true }, { label: '/plan', text: 'look first', insert: '/plan ', send: false }];
  let modes = 0;
  const ed = new Editor(term as never, { menu: (s) => (/^\/\w*$/.test(s) ? all.filter((i) => i.label.startsWith(s)) : []), onMode: () => ({ text: `m${++modes}> `, width: 4 }), placeholder: 'Say what' });
  const type = (...keys: Key[]): void => keys.forEach((k) => handler!(k));
  let asked = ed.ask({ text: '> ', width: 2 });
  assert.match(stripAnsi(out), /Say what/);
  type({ type: 'text', text: '/' });
  assert.match(stripAnsi(out), /❯ \/help {2}how\r\n {4}\/plan {2}look first/);
  type({ type: 'down' }, { type: 'enter' }, { type: 'text', text: 'x' }, { type: 'enter' });
  assert.equal(await asked, '/plan x');
  asked = ed.ask({ text: '> ', width: 2 });
  type({ type: 'text', text: '/h' }, { type: 'enter' });
  assert.equal(await asked, '/help');
  asked = ed.ask({ text: '> ', width: 2 });
  type({ type: 'shift-tab' }, { type: 'text', text: '/p' }, { type: 'tab' }, { type: 'ctrl-c' }, { type: 'text', text: 'hi' }, { type: 'enter' });
  assert.equal(await asked, 'hi');
  assert.equal(modes, 1);
  asked = ed.ask({ text: '> ', width: 2 }, '', true);
  type({ type: 'shift-tab' }, { type: 'text', text: '/h' }, { type: 'enter' });
  assert.equal(await asked, '/h', 'an answer to a question has no menu');
});

test('antigravity: its deny rules forbid commands, and changes unless told', () => {
  const deny = (edit: boolean): string[] => (JSON.parse(agyArgs('-x "a"', edit).at(-1)!) as { permissions: { deny: string[] } }).permissions.deny;
  assert.deepEqual(agyArgs('-x "a"', true).slice(0, 2), ['-p', '-x "a"']);
  assert.match(agyArgs('look', false)[1], /^look\n\n\(Only read/);
  for (const edit of [true, false]) assert.ok(['command(*)', 'mcp(*)', 'execute_url(*)'].every((r) => deny(edit).includes(r)));
  assert.deepEqual([deny(false).includes('write_file(*)'), deny(true).includes('write_file(*)')], [true, false]);
  const step = JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'half' } });
  assert.deepEqual(agyAnswer(`${step}\n${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '4711\n' } })}`), { text: '4711', ok: true });
  assert.deepEqual(agyAnswer(step), { text: 'It did not finish. So far: half', ok: false });
});
