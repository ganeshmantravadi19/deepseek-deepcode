import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { normalizeTool } from '../src/plugins.ts';
import type { ToolDef } from '../src/tools/types.ts';

const mod = await import(new URL('../plugins/rag.plugin.mjs', import.meta.url).href);
const [hyde, scaffold] = (mod.default.tools as unknown[]).map(normalizeTool) as [ToolDef, ToolDef];

function project(t: TestContext, files: Record<string, string>): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-rag-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), text);
  }
  return cwd;
}

const DOCS = {
  'docs/billing.md': 'Invoices are issued monthly. A customer may request reimbursement within 30 days of purchase.\n',
  'docs/money.md': 'Get a money box for coins. People get back home by train.\n',
  'docs/setup.md': 'Install the package and set the key.\n',
  '.env.md': 'reimbursement token\n',
  'aws-credentials.json': '{"reimbursement": "within 30 days"}',
  'node_modules/x/readme.md': 'reimbursement within 30 days of purchase',
};

function env(t: TestContext, values: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(values)) {
    const old = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
  }
}

test('hyde_search: a passage in the documents\' own words finds what the question alone misses', async (t) => {
  env(t, { DEEPCODE_EMBED_URL: undefined, DEEPCODE_EMBED_MODEL: undefined });
  const cwd = project(t, DOCS);
  const question = 'How do people get money back?';
  const first = (s: string): string => /^\[1\] (\S+?):/m.exec(s)?.[1] ?? '';
  const plain = await hyde.execute({ question, hypothetical: [question] }, { cwd });
  assert.equal(first(plain.content), 'docs/money.md');
  const r = await hyde.execute({ question, hypothetical: ['A customer may request reimbursement of the purchase within 14 days.', 'Reimbursement is paid to the customer after a purchase.'] }, { cwd });
  assert.equal(first(r.content), 'docs/billing.md');
  assert.match(r.content, /billing\.md:1-1/);
  assert.match(r.content, /word matching/);
  assert.doesNotMatch(r.content, /14 days|node_modules|credentials|\.env/);
});

test('hyde_search: stays in the project, needs a passage, and says when nothing or not everything was searched', async (t) => {
  env(t, { DEEPCODE_EMBED_URL: undefined });
  const cwd = project(t, { ...DOCS, 'big.txt': 'x '.repeat(600_000) });
  for (const p of ['..', '../other', os.tmpdir()]) assert.match((await hyde.execute({ question: 'q', hypothetical: ['p'], path: p }, { cwd })).content, /outside the project/);
  const outside = project(t, { 'private.md': 'reimbursement' });
  fs.symlinkSync(outside, path.join(cwd, 'link'), 'junction');
  assert.match((await hyde.execute({ question: 'q', hypothetical: ['p'], path: 'link/private.md' }, { cwd })).content, /outside the project/);
  assert.doesNotMatch((await hyde.execute({ question: 'reimbursement', hypothetical: ['reimbursement'] }, { cwd })).content, /private/);
  assert.equal((await hyde.execute({ question: 'q', hypothetical: [] }, { cwd })).ok, false);
  const none = await hyde.execute({ question: 'zebra', hypothetical: ['quagga'], top_k: 'many' }, { cwd });
  assert.match(none.content, /Nothing similar found.*Skipped 1 files over 1 MB/);
});

test('hyde_search: skips files that look like secrets, but not code about them, and says so', async (t) => {
  env(t, { DEEPCODE_EMBED_URL: undefined });
  const secret = ['token.json', 'secrets.md', 'credentials.md', 'secrets/a.txt', 'conf/private-keys/b.md', 'apiKeys.yaml', 'api_key.txt', 'my-service-account.json', 'prod.env.json', 'Passwords.csv', 'accessToken.txt', 'auth.json'];
  const open = ['src/token.ts', 'src/credentials.py', 'docs/tokenizer.md', 'docs/environment.md', 'docs/author.md', 'keyboard.md'];
  const cwd = project(t, Object.fromEntries([...secret, ...open].map((f) => [f, `zebra in ${f}\n`])));
  const ask = { question: 'zebra', hypothetical: ['zebra'], top_k: 20 };
  const r = await hyde.execute(ask, { cwd });
  assert.deepEqual([...r.content.matchAll(/^\[\d+\] (\S+):1-1$/gm)].map((m) => m[1]).sort(), [...open].sort());
  assert.match(r.content, new RegExp(`Skipped ${secret.length} files whose name or folder suggests secrets`));
  for (const p of ['token.json', 'secrets']) assert.match((await hyde.execute({ ...ask, path: p }, { cwd })).content, /^No readable text files there\. Skipped 1 files/);
});

test('hyde_search: finds text at the end of a very long line, and reports what it could not read', async (t) => {
  env(t, { DEEPCODE_EMBED_URL: undefined });
  const cwd = project(t, { 'long.md': `first\n${'word '.repeat(3000)}zebra crossing\nlast\n`, 'locked.md': 'zebra' });
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', ((f: string, ...rest: []) => {
    if (String(f).endsWith('locked.md')) throw new Error('EACCES');
    return read(f, ...rest);
  }) as typeof fs.readFileSync);
  const r = await hyde.execute({ question: 'zebra', hypothetical: ['zebra crossing'] }, { cwd });
  assert.match(r.content, /\[1\] long\.md:2-3\n[^]*zebra crossing/);
  assert.match(r.content, /Could NOT read 1 files/);
});

test('hyde_search: an embedding key is not sent over plain http to another computer', async (t) => {
  env(t, { DEEPCODE_EMBED_URL: 'http://embed.example/v1/embeddings', DEEPCODE_EMBED_MODEL: 'm', DEEPCODE_EMBED_KEY: 'k' });
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (u: string) => {
    sent.push(String(u));
    throw new Error('stub');
  });
  const cwd = project(t, DOCS);
  const ask = { question: 'invoices', hypothetical: ['Invoices are issued.'] };
  assert.match((await hyde.execute(ask, { cwd })).content, /embeddings failed: DEEPCODE_EMBED_KEY is sent only over https/);
  assert.deepEqual(sent, []);
  for (const u of ['http://127.0.0.1:9/v1/embeddings', 'https://embed.example/v1/embeddings']) {
    process.env.DEEPCODE_EMBED_URL = u;
    await hyde.execute(ask, { cwd });
  }
  assert.equal(sent.length, 2);
});

test('hyde_search: with an embedding service it ranks by the mean vector, reuses vectors, and falls back openly', async (t) => {
  let sent: string[] = [];
  let broken = false;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (broken) return void res.writeHead(500).end();
      const { input } = JSON.parse(raw) as { input: string[] };
      sent.push(...input);
      const vec = (s: string): number[] => [/refund|reimburse/i.test(s) ? 1 : 0, /install/i.test(s) ? 1 : 0, 0.1];
      res.end(JSON.stringify({ data: input.map((s, index) => ({ index, embedding: vec(s) })).reverse() })); // order is given by index
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  env(t, { DEEPCODE_EMBED_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/embeddings`, DEEPCODE_EMBED_MODEL: 'test' });
  const cwd = project(t, DOCS);
  const args = { question: 'money?', hypothetical: ['A refund is paid.', 'We reimburse customers.'], top_k: 1 };
  const r = await hyde.execute(args, { cwd });
  assert.match(r.content, /embeddings \(test at 127\.0\.0\.1/);
  assert.match(r.content, /\[1\] docs\/billing\.md/);
  assert.ok(!sent.some((s) => /token|credentials/.test(s)), 'files that look secret are not sent');
  sent = [];
  await hyde.execute(args, { cwd });
  assert.deepEqual(sent, []);
  broken = true;
  assert.match((await hyde.execute({ ...args, question: 'new question about invoices' }, { cwd })).content, /word matching \(BM25\); embeddings failed: the embedding service answered 500/);
});

test('dspy_scaffold: asks first, shows everything, writes a new folder and never replaces files', async (t) => {
  const cwd = project(t, {});
  assert.equal(scaffold.confirm, true);
  const shown = await scaffold.preview!({}, { cwd });
  const edited: string[] = [];
  const r = await scaffold.execute({}, { cwd, onFileEdited: (f) => edited.push(path.basename(f)) });
  assert.equal(r.ok, true, r.content);
  assert.deepEqual(edited, ['programs.py', 'optimize.py', 'requirements.txt', 'README.md']);
  for (const f of edited) assert.ok(shown!.body!.includes(fs.readFileSync(path.join(cwd, 'dspy_app', f), 'utf8')));
  fs.writeFileSync(path.join(cwd, 'dspy_app', 'programs.py'), 'mine');
  assert.match((await scaffold.execute({}, { cwd })).content, /already there; nothing was written/);
  assert.equal(fs.readFileSync(path.join(cwd, 'dspy_app', 'programs.py'), 'utf8'), 'mine');
  assert.match((await scaffold.execute({ path: '../x' }, { cwd })).content, /outside the project/);
});
