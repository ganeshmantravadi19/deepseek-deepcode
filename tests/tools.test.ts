import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolRuntime } from '../src/tools/types.ts';
import { atomicWriteInside, editFileTool, listDirTool, readFileTool, searchFilesTool, writeFileTool } from '../src/tools/fs-tools.ts';
import { emptyFailureSummary, runCommandTool } from '../src/tools/shell.ts';
import { evaluateMath } from '../src/tools/math.ts';
import { dijkstra, factorize, isPrime, kruskal, lcsLength, levenshtein, tarjanScc, topoSort, zFunction } from '../src/tools/algo.ts';
import { rocAuc } from '../src/tools/ml.ts';
import { lintMermaid } from '../src/tools/mermaid.ts';
import { buildDrawioXml } from '../src/tools/drawio.ts';
import { lintVql } from '../src/tools/veeva.ts';
import { buildPalette, contrastRatio, nearestAccessible, parseHex, buildScale } from '../src/tools/ui-tools.ts';
import { parseNistConstants } from '../src/tools/physics.ts';
import { parseGooglePatents } from '../src/tools/patent.ts';
import { parseDuckDuckGoHtml, parseDuckDuckGoLite, htmlToText, decodeEntities } from '../src/tools/web.ts';
import { reviewFile, type Finding } from '../src/tools/review.ts';
import { evaluateHeaders } from '../src/tools/secaudit.ts';
import { TOOLS, getTool } from '../src/tools/registry.ts';

function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dc-test-'));
}

function rt(cwd: string, extra: Partial<ToolRuntime> = {}): ToolRuntime {
  return { cwd, ...extra };
}

test('fs: write_file, read_file, list_dir, search_files, edit_file', async () => {
  const dir = tmpdir();
  try {
    const w = await writeFileTool.execute({ path: 'src/app.ts', content: 'const a = 1;\nconst b = 2;\nconsole.log(a + b);\n' }, rt(dir));
    assert.equal(w.ok, true);
    const r = await readFileTool.execute({ path: 'src/app.ts', start_line: 2, end_line: 3 }, rt(dir));
    assert.match(r.content, /2│ const b = 2;/);
    assert.match(r.content, /3│ console\.log/);
    const l = await listDirTool.execute({ path: '.', depth: 2 }, rt(dir));
    assert.match(l.content, /src\//);
    assert.match(l.content, /app\.ts/);
    const s = await searchFilesTool.execute({ pattern: 'const\\s+\\w+', glob: '*.ts' }, rt(dir));
    assert.match(s.content, /src\/app\.ts:1:/);
    assert.match(s.content, /2 matches/);

    const preview = await editFileTool.preview!({ path: 'src/app.ts', old_string: 'const b = 2;', new_string: 'const b = 3;' }, rt(dir));
    assert.ok(preview);
    assert.equal(preview.kind, 'diff');
    assert.equal(preview.summary!.add, 1);
    assert.equal(preview.summary!.del, 1);

    let recorded: { before: string | null; after: string } | null = null;
    const e = await editFileTool.execute(
      { path: 'src/app.ts', old_string: 'const b = 2;', new_string: 'const b = 3;' },
      rt(dir, { onFileEdited: (_p, before, after) => (recorded = { before, after }) }),
    );
    assert.match(e.content, /\+1 -1/);
    assert.ok(recorded);
    assert.equal(fs.readFileSync(path.join(dir, 'src/app.ts'), 'utf8'), 'const a = 1;\nconst b = 3;\nconsole.log(a + b);\n');

    await assert.rejects(() => editFileTool.execute({ path: 'src/app.ts', old_string: 'nope', new_string: 'x' }, rt(dir)), /not found/);
    await assert.rejects(() => editFileTool.execute({ path: 'src/app.ts', old_string: 'const', new_string: 'let' }, rt(dir)), /occurs 2 times/);
    await editFileTool.execute({ path: 'src/app.ts', old_string: 'const', new_string: 'let', replace_all: true }, rt(dir));
    assert.match(fs.readFileSync(path.join(dir, 'src/app.ts'), 'utf8'), /^let a = 1;/);
    await assert.rejects(() => readFileTool.execute({ path: '../outside.txt' }, rt(dir)), /outside the working directory/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fs: edit_file preserves CRLF files', async () => {
  const dir = tmpdir();
  try {
    fs.writeFileSync(path.join(dir, 'win.txt'), 'line one\r\nline two\r\n');
    await editFileTool.execute({ path: 'win.txt', old_string: 'line two', new_string: 'line 2' }, rt(dir));
    assert.equal(fs.readFileSync(path.join(dir, 'win.txt'), 'utf8'), 'line one\r\nline 2\r\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fs: atomic writes refuse concurrent changes and stay inside the workspace', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'before');
  assert.equal(atomicWriteInside(dir, 'a.txt', 'after', 'before'), file);
  assert.equal(fs.readFileSync(file, 'utf8'), 'after');
  fs.writeFileSync(file, 'changed elsewhere');
  assert.throws(() => atomicWriteInside(dir, 'a.txt', 'overwrite', 'after'), /changed after it was read/);
  const outside = tmpdir();
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.symlinkSync(outside, path.join(dir, 'out'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => atomicWriteInside(dir, 'out/secret.txt', 'stolen', 'secret'), /outside the working directory/);
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
});

test('shell: run_command returns exit code and output', async (t) => {
  const dir = tmpdir();
  try {
    let ok: { ok?: boolean; content: string };
    try {
      ok = await runCommandTool.execute({ command: 'node -e "console.log(\'hello-shell\')"' }, rt(dir));
    } catch (e) {
      if (/spawn EPERM/.test((e as Error).message)) {
        t.skip('the environment blocks subprocess creation');
        return;
      }
      throw e;
    }
    assert.equal(ok.ok, true);
    assert.match(ok.content, /exit code 0/);
    assert.match(ok.content, /hello-shell/);
    const bad = await runCommandTool.execute({ command: 'node -e "process.exit(3)"' }, rt(dir));
    assert.equal(bad.ok, false);
    assert.match(bad.content, /exit code 3/);
    let streamed = '';
    await runCommandTool.execute({ command: 'node -e "console.log(\'streamed-line\')"' }, rt(dir, { onOutput: (c) => (streamed += c) }));
    assert.match(streamed, /streamed-line/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shell: empty nonzero exit has a user-visible summary', () => {
  const summary = emptyFailureSummary({ code: 255, signal: null, timedOut: false, cancelled: false, output: '' });
  assert.match(summary, /exit code 255/);
  assert.match(summary, /produced no output/);
  assert.equal(emptyFailureSummary({ code: 0, signal: null, timedOut: false, cancelled: false, output: '' }), '');
});

test('math: exact rational evaluation', () => {
  assert.equal(evaluateMath('2^100').exact, '1267650600228229401496703205376');
  assert.equal(evaluateMath('1/3 + 1/6').exact, '0.5');
  assert.equal(evaluateMath('nCr(52, 5)').exact, '2598960');
  assert.equal(evaluateMath('10!').exact, '3628800');
  assert.equal(evaluateMath('gcd(84, 36)').exact, '12');
  assert.equal(evaluateMath('2 + 3 * 4').exact, '14');
  assert.equal(evaluateMath('(2 + 3) * 4').exact, '20');
  assert.equal(evaluateMath('sqrt(144)').exact, '12');
  assert.ok(Math.abs(evaluateMath('sqrt(2)').numeric - Math.SQRT2) < 1e-9);
  assert.ok(Math.abs(evaluateMath('sin(pi/6)').numeric - 0.5) < 1e-9);
  assert.throws(() => evaluateMath('1/0'), /Division by zero/);
  assert.throws(() => evaluateMath('nope(2)'), /Unknown function/);
});

test('algo: graph, string and number algorithms', () => {
  const edges = [
    { from: 'A', to: 'B', weight: 4 },
    { from: 'A', to: 'C', weight: 1 },
    { from: 'C', to: 'B', weight: 2 },
    { from: 'B', to: 'D', weight: 5 },
    { from: 'C', to: 'D', weight: 8 },
  ];
  const nodes = ['A', 'B', 'C', 'D'];
  const d = dijkstra(nodes, edges, 'A', true);
  assert.equal(d.dist.get('D'), 8);
  assert.equal(d.prev.get('D'), 'B');
  const mst = kruskal(nodes, edges);
  assert.equal(mst.total, 8);
  assert.equal(mst.chosen.length, 3);
  const topo = topoSort(nodes, edges);
  assert.equal(topo.order?.length, 4);
  const cycle = topoSort(['A', 'B'], [{ from: 'A', to: 'B', weight: 1 }, { from: 'B', to: 'A', weight: 1 }]);
  assert.ok(cycle.cycleNodes?.length);
  const sccs = tarjanScc(['A', 'B', 'C'], [{ from: 'A', to: 'B', weight: 1 }, { from: 'B', to: 'A', weight: 1 }, { from: 'B', to: 'C', weight: 1 }]);
  assert.equal(sccs.length, 2);
  assert.equal(levenshtein([...'kitten'], [...'sitting']), 3);
  assert.equal(lcsLength([...'ABCBDAB'], [...'BDCABA']).len, 4);
  assert.deepEqual(zFunction('aabxaab'), [7, 1, 0, 0, 3, 1, 0]);
  assert.deepEqual(factorize(360n), [[2n, 3], [3n, 2], [5n, 1]]);
  assert.equal(isPrime(104729n), true);
  assert.equal(isPrime(104730n), false);
  assert.equal(isPrime(2n ** 61n - 1n), true);
});

test('ml: ROC AUC and seeded splits', async () => {
  assert.equal(rocAuc([0, 0, 1, 1], [0.1, 0.4, 0.35, 0.8]), 0.75);
  assert.equal(rocAuc([0, 1, 1, 1], [0.5, 0.5, 0.5, 0.5]), 0.5);
  const mlSplit = getTool('ml_split')!;
  const dir = tmpdir();
  try {
    const a = await mlSplit.execute({ n: 10, test: 0.2, seed: 7 }, rt(dir));
    const b = await mlSplit.execute({ n: 10, test: 0.2, seed: 7 }, rt(dir));
    assert.equal(a.content, b.content);
    const c = await mlSplit.execute({ n: 10, test: 0.2, seed: 8 }, rt(dir));
    assert.notEqual(a.content, c.content);
    assert.match(a.content, /train \(8\)/);
    assert.match(a.content, /test {2}\(2\)/);
    const k = await mlSplit.execute({ labels: ['a', 'a', 'a', 'b', 'b', 'b'], k_folds: 3, seed: 1 }, rt(dir));
    assert.match(k.content, /fold 0/);
    assert.match(k.content, /fold 2/);
    const metrics = getTool('ml_metrics')!;
    const m = await metrics.execute({ task: 'classification', y_true: ['cat', 'dog', 'dog', 'cat'], y_pred: ['cat', 'dog', 'cat', 'cat'], y_score: [0.9, 0.8, 0.3, 0.6], positive_label: 'cat' }, rt(dir));
    assert.match(m.content, /Accuracy: 0\.75/);
    assert.match(m.content, /ROC AUC/);
    const reg = await metrics.execute({ task: 'regression', y_true: [1, 2, 3], y_pred: [1, 2, 5] }, rt(dir));
    assert.match(reg.content, /RMSE/);
    assert.match(reg.content, /R²/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mermaid: lint catches common mistakes', () => {
  assert.equal(lintMermaid('flowchart TD\n  A[Start] --> B[End]\n').ok, true);
  assert.equal(lintMermaid('A --> B').ok, false);
  const sub = lintMermaid('flowchart TD\n  subgraph one\n  A --> B\n');
  assert.equal(sub.ok, false);
  assert.match(sub.issues.map((i) => i.message).join(' '), /not closed/);
  const paren = lintMermaid('flowchart TD\n  A[Call (now)] --> B[Done]\n');
  assert.ok(paren.issues.some((i) => i.level === 'warn' && /parentheses/.test(i.message)));
  const seq = lintMermaid('sequenceDiagram\n  Alice->>Bob: Hi\n  Bob-->>Alice: Hello\n');
  assert.equal(seq.issues.filter((i) => i.level === 'error').length, 0);
});

test('drawio: generates a well-formed diagram with nodes, edges and groups', () => {
  const xml = buildDrawioXml({
    path: 'd.drawio',
    title: 'Flow',
    nodes: [
      { id: 'start', label: 'Start', shape: 'start' },
      { id: 'step', label: 'Process step', shape: 'process', group: 'Phase 1' },
      { id: 'decide', label: 'OK?', shape: 'decision' },
      { id: 'end', label: 'Done', shape: 'end' },
    ],
    edges: [
      { from: 'start', to: 'step' },
      { from: 'step', to: 'decide', label: 'next' },
      { from: 'decide', to: 'end', label: 'yes' },
    ],
  });
  assert.match(xml, /<mxfile/);
  assert.match(xml, /<diagram id="deepcode-diagram" name="Flow">/);
  assert.match(xml, /id="step"/);
  assert.match(xml, /rhombus;/);
  assert.match(xml, /id="grp-1" value="Phase 1"/);
  assert.match(xml, /edge="1" parent="1" source="step" target="decide"/);
  assert.throws(() => buildDrawioXml({ path: 'x.drawio', nodes: [{ id: 'a', label: 'A' }], edges: [{ from: 'a', to: 'missing' }] }), /unknown node/);
});

test('veeva: VQL lint flags unsupported SQL constructs', () => {
  assert.equal(lintVql("SELECT id, name__v FROM product__v WHERE status__v = 'active__v' LIMIT 100").ok, true);
  const join = lintVql('SELECT a.id FROM a JOIN b ON a.id = b.id LIMIT 10');
  assert.equal(join.ok, false);
  assert.ok(join.issues.some((i) => /JOIN is not supported/.test(i.message)));
  const star = lintVql('SELECT * FROM documents');
  assert.ok(star.issues.some((i) => i.level === 'error' && /SELECT \*/.test(i.message)));
  assert.ok(star.issues.some((i) => i.level === 'warn' && /LIMIT/.test(i.message)));
});

test('ui color maths: contrast, accessible fix, scale, palette', () => {
  assert.ok(Math.abs(contrastRatio(parseHex('#ffffff'), parseHex('#000000')) - 21) < 1e-9);
  assert.ok(contrastRatio(parseHex('#777777'), parseHex('#ffffff')) < 4.5);
  const fix = nearestAccessible(parseHex('#777777'), parseHex('#ffffff'), 4.5);
  assert.ok(fix.ratio >= 4.5);
  assert.equal(fix.direction, 'darker');
  const scale = buildScale(parseHex('#6366f1'));
  assert.equal(scale.length, 11);
  assert.equal(scale[0].step, 50);
  const tokens = buildPalette(parseHex('#6366f1'), 'triadic', 'dark');
  const names = tokens.map(([k]) => k);
  for (const k of ['bg', 'surface', 'text', 'text-muted', 'primary', 'accent', 'primary-fg']) assert.ok(names.includes(k), `missing token ${k}`);
  assert.throws(() => parseHex('not-a-colour'));
});

test('parsers: NIST constants, Google Patents, DuckDuckGo, HTML text', () => {
  const nist = parseNistConstants('Header\n---------------------------------------------\nplanck constant                                           6.626 070 15 e-34       (exact)  J Hz^-1\nspeed of light in vacuum                                 299 792 458            (exact)  m s^-1\n');
  assert.equal(nist.length, 2);
  assert.match(nist[0].name, /planck constant/);
  const gp = parseGooglePatents({
    results: {
      total_num_results: 12,
      cluster: [
        {
          result: [
            { patent: { publication_number: 'US1234B2', title: 'A <b>laser</b> thing', snippet: 'snippet', filing_date: '2020-01-01', assignee: 'ACME', inventor: 'A B' } },
          ],
        },
      ],
    },
  });
  assert.equal(gp.total, 12);
  assert.equal(gp.hits[0].title, 'A laser thing');
  const ddg = parseDuckDuckGoHtml('<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi%2Ftest.html&amp;rut=x">Test runner</a><a class="result__snippet" href="x">Run <b>tests</b> with node</a>');
  assert.equal(ddg.length, 1);
  assert.equal(ddg[0].url, 'https://nodejs.org/api/test.html');
  assert.match(ddg[0].snippet, /Run tests with node/);
  const lite = parseDuckDuckGoLite("<a rel=\"nofollow\" href=\"//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F&amp;rut=1\" class='result-link'>Example</a><td class='result-snippet'>An example page</td>");
  assert.equal(lite[0].url, 'https://example.com/');
  assert.equal(lite[0].snippet, 'An example page');
  assert.equal(decodeEntities('a &amp; b &#39;c&#39; &lt;d&gt;'), "a & b 'c' <d>");
  const text = htmlToText('<html><head><title>T</title><style>x{}</style></head><body><h1>Hello</h1><p>World<br>next</p><script>bad()</script></body></html>');
  assert.match(text, /Hello/);
  assert.match(text, /World/);
  assert.ok(!text.includes('bad()'));
});

test('review: security scan finds secrets, redacts them, and flags eval', () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const lines = [
    `const apiKey = "${secret}";`,
    'const x = eval(userInput);',
    'try { work(); } catch (e) {}',
    '// TODO: fix me',
  ];
  const rulesA = reviewFile('src/app.ts', lines, (getTool('security_scan') ? [] : []));
  void rulesA;
  const dir = tmpdir();
  try {
    fs.writeFileSync(path.join(dir, 'app.ts'), lines.join('\n'));
    return securityScan();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  async function securityScan(): Promise<void> {
    const d2 = tmpdir();
    try {
      fs.writeFileSync(path.join(d2, 'app.ts'), lines.join('\n'));
      const res = await getTool('security_scan')!.execute({ path: '.' }, rt(d2));
      assert.match(res.content, /\[secret-openai-style\]/);
      assert.match(res.content, /\[secret-literal\]/);
      assert.match(res.content, /\[eval-call\]/);
      assert.match(res.content, /<redacted/);
      assert.ok(!res.content.includes(secret), 'secret value must be redacted from findings');
      const review = await getTool('code_review')!.execute({ path: '.', severity_min: 'nit' }, rt(d2));
      assert.match(review.content, /broad-catch/);
      assert.match(review.content, /todo-comment/);
    } finally {
      fs.rmSync(d2, { recursive: true, force: true });
    }
  }
});

test('gxp_rtm: reports coverage and gaps', async () => {
  const dir = tmpdir();
  try {
    const res = await getTool('gxp_rtm')!.execute(
      {
        title: 'LIMS CSV',
        requirements: [
          { id: 'URS-001', text: 'Audit trail enabled', risk: 'high' },
          { id: 'URS-002', text: 'Role-based access', risk: 'high' },
          { id: 'URS-003', text: 'Backup restore tested', risk: 'medium' },
        ],
        tests: [
          { id: 'OQ-01', covers: ['URS-001'] },
          { id: 'OQ-02', covers: ['URS-001', 'URS-002', 'URS-999'] },
        ],
      },
      rt(dir),
    );
    assert.match(res.content, /GAP/);
    assert.match(res.content, /URS-003/);
    assert.match(res.content, /2\/3 requirements covered/);
    assert.match(res.content, /Unknown requirement references.*OQ-02 → URS-999/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('header audit: grades missing and present headers', () => {
  const h = new Headers({ 'strict-transport-security': 'max-age=31536000; includeSubDomains', 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'content-security-policy': "default-src 'self'", 'x-frame-options': 'DENY', 'permissions-policy': 'camera=()' });
  const ok = evaluateHeaders('https://example.com', 'https://example.com', 200, h, ['sid=abc; Secure; HttpOnly; SameSite=Lax']);
  assert.ok(ok.score >= 5);
  assert.ok(['A', 'B'].includes(ok.grade));
  const bad = evaluateHeaders('http://example.com', 'http://example.com', 200, new Headers(), ['sid=abc']);
  assert.ok(bad.score <= 1);
  assert.match(bad.lines.join('\n'), /\[FAIL\] HTTPS/);
  assert.match(bad.lines.join('\n'), /missing Secure, HttpOnly, SameSite/);
});

test('registry: every tool has valid schema shape and unique names', () => {
  const names = new Set<string>();
  for (const t of TOOLS) {
    assert.ok(!names.has(t.name), `duplicate tool ${t.name}`);
    names.add(t.name);
    assert.equal(t.parameters.type, 'object');
    assert.ok(t.parameters.properties && typeof t.parameters.properties === 'object');
    assert.ok(t.description.length > 20);
    assert.equal(typeof t.execute, 'function');
  }
  assert.ok(TOOLS.length >= 50);
  assert.ok(TOOLS.filter((t) => t.confirm).every((t) => ['edit_file', 'write_file', 'move_code', 'rename_code', 'artifact_create', 'page_check', 'claude_code', 'antigravity', 'train_check', 'run_command', 'powershell', 'run_background', 'cloud_cli', 'kubectl_cli', 'drawio_create', 'mermaid_create', 'document_write', 'document_edit', 'a2a_send_message'].includes(t.name)));
});
