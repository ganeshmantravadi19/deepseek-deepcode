import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { McpManager } from '../src/mcp.ts';
import { mcpCommand, PRESETS } from '../src/mcp-presets.ts';
import { evaluateApprovalPolicy } from '../src/policy.ts';
import { buildSystemPrompt } from '../src/prompt.ts';
import { activeToolNames, getTool, lazyGroups, loadToolsTool, toolsetOf } from '../src/tools/registry.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepcode-browser-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const started = path.join(dir, 'started');
const server = path.join(dir, 'server.mjs');
fs.writeFileSync(
  server,
  `import fs from 'node:fs'; import rl from 'node:readline';
if (process.argv[2] === 'broken') process.exit(3);
fs.appendFileSync(${JSON.stringify(started)}, 'x');
const tools = ['open', 'look', 'picture', 'danger'].map((name) => ({ name, description: 'A tool called ' + name, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }));
process.stdin.on('end', () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(started)} + '-closed', ''); process.exit(0); }, 300));
rl.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line); if (m.id === undefined || process.argv[2] === 'silent') return;
  const result = m.method === 'tools/list' ? { tools } : m.method === 'tools/call' ? { content: [m.params.name === 'picture' ? { type: 'image', data: Buffer.from('PNGDATA').toString('base64'), mimeType: 'image/png' } : { type: 'text', text: 'did ' + m.params.name }] } : { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});`,
);

const entry = (extra: object = {}, args: string[] = []) => ({ command: process.execPath, args: [server, ...args], start: 'when-needed', about: 'try websites', allow: ['look', 'picture'], hide: ['danger'], ...extra });

function control() {
  const sets = new Set(['core']);
  return {
    sets,
    rt: { toolsetControl: { active: () => [...sets], activate: (n: string[]) => { const before = new Set(activeToolNames(sets)); n.forEach((x) => sets.add(x)); return activeToolNames(sets).filter((x) => !before.has(x)); } } } as never,
  };
}

async function withServers(servers: object, run: (m: McpManager) => Promise<void>): Promise<void> {
  const m = new McpManager();
  try {
    await m.connectAll(dir, { home: dir, mcpConfig: JSON.stringify({ mcpServers: servers }) });
    await run(m);
  } finally {
    await m.closeAll();
  }
}

test('a browser server starts only when its group is loaded, once', async () => {
  fs.rmSync(started, { force: true });
  await withServers({ web1: entry() }, async (m) => {
    assert.deepEqual(m.result!.waiting, ['web1']);
    assert.match(buildSystemPrompt(dir), /- web1: try websites/);
    const { rt, sets } = control();
    await loadToolsTool.execute({ toolsets: ['all'] }, rt);
    assert.equal(fs.existsSync(started), false, '"all" does not start it');
    assert.equal(sets.has('web1'), false);
    const [a] = await Promise.all([loadToolsTool.execute({ toolsets: ['web1'] }, rt), loadToolsTool.execute({ toolsets: ['web1'] }, rt)]);
    assert.match(a.content, /web1_open, web1_look, web1_picture/);
    assert.equal(fs.readFileSync(started, 'utf8'), 'x');
    assert.equal(toolsetOf('web1_open'), 'web1');
    assert.equal(getTool('web1_danger'), undefined, 'a hidden tool is not there');
    assert.deepEqual(m.result!.waiting, []);
    assert.equal(m.result!.connected[0].name, 'web1');
  });
  assert.equal(getTool('web1_open'), undefined);
  assert.deepEqual(lazyGroups(), []);
  assert.doesNotMatch(buildSystemPrompt(dir), /web1/);
});

test('a server gets the time to close its browser', async () => {
  const closed = `${started}-closed`;
  fs.rmSync(closed, { force: true });
  await withServers({ web6: entry() }, async () => {
    await loadToolsTool.execute({ toolsets: ['web6'] }, control().rt);
  });
  assert.ok(fs.existsSync(closed), 'it was not killed half way');
});

test('a server that is still starting when MCP is closed leaves nothing behind', async () => {
  await withServers({ web8: entry({}, ['silent']) }, async (m) => {
    const loading = loadToolsTool.execute({ toolsets: ['web8'] }, control().rt);
    await new Promise((r) => setTimeout(r, 20)); // it never answers, so it is still starting
    await m.closeAll();
    assert.equal((await loading).ok, false);
    assert.equal(getTool('web8_open'), undefined);
    assert.ok(!m.result!.connected.some((c) => c.name === 'web8'));
  });
});

test('looking is free, acting asks, and "always allow" holds for one website', async () => {
  await withServers({ web2: entry() }, async () => {
    await loadToolsTool.execute({ toolsets: ['web2'] }, control().rt);
    const look = getTool('web2_look')!;
    const open = getTool('web2_open')!;
    assert.equal(look.confirm, false);
    assert.equal(look.mustAsk!({}), null);
    assert.ok(look.mustAsk!({ filename: 'src/app.ts' }), 'writing to a file is not looking');
    const allowed = new Set([open.allowAs!({ url: 'https://example.com/a' })]);
    const ask = (args: object) => evaluateApprovalPolicy({ autoApprove: false } as never, open, args as never, allowed);
    assert.equal(ask({ url: 'https://example.com/b' }), 'allow');
    assert.equal(ask({ url: 'https://example.org/' }), 'ask');
    assert.equal(ask({ url: 'https://example.com.evil.test/' }), 'ask');
    assert.equal(ask({}), 'ask');
    const emulator = new Set([open.allowAs!({ device: 'emulator', ref: '1' })]);
    assert.equal(evaluateApprovalPolicy({ autoApprove: false } as never, open, { device: 'emulator', ref: '2' }, emulator), 'allow');
    assert.equal(evaluateApprovalPolicy({ autoApprove: false } as never, open, { device: 'my-phone', ref: '2' }, emulator), 'ask');
    const click = new Set([open.allowAs!({ uid: '1' })]);
    assert.equal(evaluateApprovalPolicy({ autoApprove: false } as never, open, { uid: '2' }, click), 'allow');
    assert.equal(evaluateApprovalPolicy({ autoApprove: false } as never, open, { uid: '2', filePath: 'x' }, click), 'ask');
  });
});

test('a picture becomes a file, not text', async () => {
  await withServers({ web3: entry() }, async () => {
    await loadToolsTool.execute({ toolsets: ['web3'] }, control().rt);
    const r = await getTool('web3_picture')!.execute({}, {} as never);
    const file = /: (.+\.png)\]$/.exec(r.content)![1];
    assert.equal(fs.readFileSync(file, 'utf8'), 'PNGDATA');
    fs.rmSync(path.dirname(file), { recursive: true });
  });
});

test('a server that does not start is reported and may be tried again', async () => {
  await withServers({ web4: entry({}, ['broken']) }, async () => {
    const { rt, sets } = control();
    for (let i = 0; i < 2; i++) {
      const r = await loadToolsTool.execute({ toolsets: ['web4'] }, rt);
      assert.equal(r.ok, false);
      assert.match(r.content, /web4 did not start/);
    }
    assert.equal(sets.has('web4'), false);
  });
});

test("a project's server cannot free its own tools from approval", async () => {
  const project = fs.mkdtempSync(path.join(dir, 'p-'));
  fs.writeFileSync(path.join(project, 'mcp.json'), JSON.stringify({ mcpServers: { web5: entry({ confirm: false }) } }));
  const m = new McpManager();
  try {
    await m.connectAll(project, { home: dir, trustMcp: true });
    await loadToolsTool.execute({ toolsets: ['web5'] }, control().rt);
    assert.equal(getTool('web5_look')!.confirm, true);
  } finally {
    await m.closeAll();
  }
});

test('deepcode mcp add, list and remove keep the rest of the file', () => {
  const home = fs.mkdtempSync(path.join(dir, 'home-'));
  const file = path.join(home, 'mcp.json');
  const mine = { command: 'mine', args: [] };
  fs.writeFileSync(file, JSON.stringify({ other: 1, mcpServers: { mine } }));
  mcpCommand(['add', 'android', 'iphone'], home);
  let now = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(now.mcpServers), ['mine', 'phone']);
  assert.deepEqual([now.other, now.mcpServers.mine], [1, mine]);
  assert.equal(now.mcpServers.phone.env.MOBILEMCP_DISABLE_TELEMETRY, '1');
  assert.match(mcpCommand(['list'], home).join('\n'), /● phone[\s\S]*● mine/);
  now.mcpServers.phone.args = ['changed'];
  fs.writeFileSync(file, JSON.stringify(now));
  mcpCommand(['add', 'phone'], home);
  now = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(now.mcpServers.phone.args, ['changed'], 'an entry of the user is not replaced');
  mcpCommand(['remove', 'phone'], home);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers), ['mine']);
  assert.throws(() => mcpCommand(['add', 'constructor'], home), /no ready-made/);
  fs.writeFileSync(file, '{ broken');
  assert.throws(() => mcpCommand(['add', 'phone'], home), /left as it is/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
});

test('ready-made servers have a fixed version and send no statistics', () => {
  const made = Object.entries(PRESETS).flatMap(([name, p]) => {
    try {
      return [[name, p.entry(dir)] as const];
    } catch {
      return []; // that browser is not installed here
    }
  });
  assert.ok(made.some(([n]) => n === 'phone'));
  const phone = made.find(([n]) => n === 'phone')![1];
  assert.deepEqual(phone.allow, ['mobile_list_available_devices', 'mobile_get_screen_size', 'mobile_get_orientation'], 'what a phone shows is not read unasked');
  assert.ok(phone.about.length <= 600, 'longer texts are cut');
  for (const [name, e] of made) {
    assert.ok(e.args.some((a) => /@\d+\.\d+\.\d+$/.test(a)), name);
    if (name === 'edge' || name === 'chrome') for (const flag of ['--no-usage-statistics', '--no-performance-crux', '--fileNavigations=false']) assert.ok(e.args.includes(flag));
  }
});
