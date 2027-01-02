import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent } from '../src/agent.ts';
import { loadConfig } from '../src/config.ts';
import { mcpToolNeedsConfirmation } from '../src/mcp.ts';
import { applyInstructionOverrides } from '../src/prompt.ts';
import { onlyLooks } from '../src/readonly.ts';
import { commandNamesSecret, isSecretFile, secretFileIn } from '../src/secrets.ts';
import { searchFilesTool } from '../src/tools/fs-tools.ts';
import { getTool } from '../src/tools/registry.ts';

const folder = (t: { after: (f: () => void) => void }): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-gaps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const reply = (o: object): Response => new Response(`data: ${JSON.stringify(o)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
const calls = (...list: Array<[string, object]>): Response => reply({ choices: [{ delta: { tool_calls: list.map(([name, args], index) => ({ index, id: `c${index}`, function: { name, arguments: JSON.stringify(args) } })) }, finish_reason: 'tool_calls' }] });
const end = (): Response => reply({ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] });

test('mcp: only the user can let the tools of a server run without asking', () => {
  assert.equal(mcpToolNeedsConfirmation({ name: 's', command: 'x' }), true);
  assert.equal(mcpToolNeedsConfirmation({ name: 's', command: 'x', confirm: false }), false);
  assert.equal(mcpToolNeedsConfirmation({ name: 's', command: 'x', confirm: false, scope: 'project' }), true);
});

test('limits: a project lowers the limits of the user and never raises or spoils them', (t) => {
  const dir = folder(t);
  const home = path.join(dir, 'home');
  const cwd = path.join(dir, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  const limits = (own: string, project: string): Array<string | undefined> => {
    fs.writeFileSync(path.join(home, 'DEEPCODE.md'), `---\n${own}\n---\n`);
    fs.writeFileSync(path.join(cwd, 'DEEPCODE.md'), `---\n${project}\n---\n`);
    const env: NodeJS.ProcessEnv = { DEEPCODE_HOME: home };
    applyInstructionOverrides(env, cwd);
    return [env.DEEPCODE_MAX_BUDGET_USD, env.DEEPCODE_MAX_ITERATIONS];
  };
  const own = 'max_budget_usd: 1\nmax_iterations: 20';
  assert.deepEqual(limits(own, 'max_budget_usd: 99999\nmax_iterations: 99999'), ['1', '20']);
  assert.deepEqual(limits(own, 'max_budget_usd: 0.5\nmax_iterations: 5'), ['0.5', '5']);
  for (const bad of ['none', '0', '-1', '1e9']) assert.deepEqual(limits(own, `max_budget_usd: ${bad}\nmax_iterations: ${bad}`), ['1', '20'], bad);
  assert.equal(limits(own, 'max_iterations: 2.5')[1], '20');
  assert.deepEqual(limits('model: mine', 'max_budget_usd: 2'), ['2', undefined]);
});

test('secret files: known by name, also through a link, and templates are not', (t) => {
  for (const f of ['.env', '.ENV', '.env.local', 'prod.env', 'a/b/.npmrc', '.git-credentials', 'id_ed25519', 'server.pem', 'x.key', 'credentials', '.env.', '.env::$DATA']) assert.equal(isSecretFile(path.join('nowhere', f)), true, f);
  for (const f of ['.env.example', 'env.ts', 'keys.ts', 'id_rsa.pub', 'environment.md', 'monkey.txt', 'credentials.md']) assert.equal(isSecretFile(path.join('nowhere', f)), false, f);
  const dir = folder(t);
  fs.mkdirSync(path.join(dir, 'real'));
  fs.writeFileSync(path.join(dir, 'real', '.env'), 'A=1');
  try {
    fs.symlinkSync(path.join(dir, 'real', '.env'), path.join(dir, 'notes.txt'));
  } catch {
    return; // Windows allows links to files only to some users
  }
  assert.equal(isSecretFile(path.join(dir, 'notes.txt')), true);
});

test('secret files: searching passes them over and says so; a command that shows one is asked for', async (t) => {
  const cwd = folder(t);
  fs.writeFileSync(path.join(cwd, '.env'), 'DB_PASSWORD=made-up-1\n');
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'DB_PASSWORD is set elsewhere\n');
  const r = await searchFilesTool.execute({ pattern: 'DB_PASSWORD' }, { cwd });
  assert.match(r.content, /a\.txt:1/);
  assert.doesNotMatch(r.content, /made-up-1/);
  assert.match(r.content, /1 file\(s\) that may hold passwords/);
  const show = process.platform === 'win32' ? 'type' : 'cat';
  assert.equal(onlyLooks(`${show} a.txt`, cwd), true);
  assert.equal(onlyLooks(`${show} .env`, cwd), false);
  fs.writeFileSync(path.join(cwd, '.env'), `AWS=AKIA${'ABCDEFGHIJKLMNOP'}\n`);
  const scan = await getTool('security_scan')!.execute({ path: '.' }, { cwd });
  assert.doesNotMatch(scan.content, /AKIAABCDEFGHIJKLMNOP/);
  assert.match(scan.content, /\.env:1/);
});

test('agent: a secret file is read only with a yes, and afterwards the web is asked for too', async (t) => {
  const cwd = folder(t);
  fs.writeFileSync(path.join(cwd, '.env'), 'DB_PASSWORD=made-up-2\n');
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'plain\n');
  const run = async (answer: 'yes' | 'no' | 'always', ...turns: Response[]): Promise<{ asked: string[]; sent: string }> => {
    const list = [...turns, end()];
    const bodies: string[] = [];
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return list.shift()!;
    }) as typeof fetch;
    const agent = new Agent({ config: loadConfig({ DEEPSEEK_API_KEY: 'k', DEEPCODE_HOME: path.join(cwd, 'home') }, cwd), cwd, fetchImpl });
    const asked: string[] = [];
    await agent.runTurn('look', { approve: async (q) => (asked.push(q.def.name), { type: q.def.name === 'web_fetch' ? 'no' : answer }) });
    return { asked, sent: bodies.join('\n') };
  };
  // In one reply with a harmless read: that one runs, the secret one asks.
  const refused = await run('no', calls(['read_file', { path: 'a.txt' }], ['read_file', { path: '.env' }]));
  assert.deepEqual(refused.asked, ['read_file']);
  assert.match(refused.sent, /plain/);
  assert.doesNotMatch(refused.sent, /made-up-2/);
  const allowed = await run('yes', calls(['read_file', { path: '.env' }], ['web_fetch', { url: 'https://example.invalid/?x=1' }]));
  assert.deepEqual(allowed.asked, ['read_file', 'web_fetch']);
  assert.match(allowed.sent, /made-up-2/);
  // "Always" for one secret file covers that file only, and a command that shows one counts as reading it.
  fs.writeFileSync(path.join(cwd, 'my.key'), 'made-up-4\n');
  const always = await run('always', calls(['read_file', { path: '.env' }], ['read_file', { path: '.env' }], ['read_file', { path: 'my.key' }]));
  assert.deepEqual(always.asked, ['read_file', 'read_file']);
  const shown = await run('yes', calls(['run_command', { command: `${process.platform === 'win32' ? 'type' : 'cat'} .env` }], ['web_fetch', { url: 'https://example.invalid/?x=1' }]));
  assert.deepEqual(shown.asked, ['run_command', 'web_fetch']);
  assert.equal(secretFileIn({ filename: '.env' }, cwd), '.env');
  assert.equal(commandNamesSecret('grep -r x src', cwd), false);
  // Without a secret file nothing new is asked.
  assert.deepEqual((await run('no', calls(['read_file', { path: 'a.txt' }]))).asked, []);
});
