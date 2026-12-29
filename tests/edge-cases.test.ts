/** Files, tables and numbers that used to be damaged or answered wrongly. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { applyInstructionOverrides, readDeepcodeMd } from '../src/prompt.ts';
import { editDocx } from '../src/office/edit.ts';
import { readDocx } from '../src/office/docx.ts';
import { readPdf } from '../src/office/pdf-read.ts';
import { loadXlsx, serialToDuration, writeXlsx } from '../src/office/xlsx.ts';
import { checkXml } from '../src/office/xml.ts';
import { writeZip, ZipFile } from '../src/office/zip.ts';
import { algoGraphTool } from '../src/tools/algo.ts';
import { a2aSendMessageTool } from '../src/tools/a2a.ts';
import { explore, loadTable } from '../src/tools/eda.ts';
import { editFileTool, readFileTool, resolveInside, searchFilesTool, writeFileTool } from '../src/tools/fs-tools.ts';
import { mathEvalTool } from '../src/tools/math.ts';
import { mlMetricsTool } from '../src/tools/ml.ts';
import { isPrivateAddress, publicFetch, readText } from '../src/tools/net.ts';
import { runCommandTool } from '../src/tools/shell.ts';
import type { ToolDef } from '../src/tools/types.ts';
import { webFetchTool } from '../src/tools/web.ts';
import { decode1252, decodeAs } from '../src/cp1252.ts';

function tmp(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-edge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = async (tool: ToolDef<any>, args: unknown, cwd = os.tmpdir()): Promise<string> => (await tool.execute(args, { cwd })).content;
const link = (target: string, at: string): void => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');

test('paths: a link must not lead out of the working folder', async (t) => {
  const cwd = tmp(t);
  const outside = tmp(t);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.mkdirSync(path.join(cwd, 'real'));
  link(outside, path.join(cwd, 'out'));
  link(path.join(cwd, 'real'), path.join(cwd, 'in'));
  link(path.join(outside, 'gone'), path.join(cwd, 'dangling'));
  for (const p of ['out/secret.txt', 'out/new/deep.txt', 'dangling/x.txt', '../x']) assert.throws(() => resolveInside(cwd, p), /outside|does not exist/, p);
  assert.equal(resolveInside(cwd, 'in/new.txt'), path.join(cwd, 'in', 'new.txt'));
  assert.equal(resolveInside(cwd, '.'), path.resolve(cwd));
  await assert.rejects(call(writeFileTool, { path: 'out/x.txt', content: 'x' }, cwd));
  assert.ok(!fs.existsSync(path.join(outside, 'x.txt')));
});

test('files: other encodings are readable and never damaged', async (t) => {
  const cwd = tmp(t);
  const put = (name: string, data: string | Buffer): void => fs.writeFileSync(path.join(cwd, name), data);
  const raw = (name: string): Buffer => fs.readFileSync(path.join(cwd, name));
  const latin = Buffer.from('caf\xe9\nline\n', 'latin1');
  put('latin.txt', latin);
  assert.match(await call(readFileTool, { path: 'latin.txt' }, cwd), /Windows-1252[^]*café/);
  await assert.rejects(call(editFileTool, { path: 'latin.txt', old_string: 'line', new_string: 'x' }, cwd), /not UTF-8/);
  assert.deepEqual(raw('latin.txt'), latin);
  put('u16.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('needle ✓\r\n', 'utf16le')]));
  assert.match(await call(readFileTool, { path: 'u16.txt' }, cwd), /needle ✓/);
  assert.match(await call(searchFilesTool, { pattern: 'needle' }, cwd), /u16\.txt:1/);
  put('bin.dat', Buffer.from([1, 0, 2]));
  await assert.rejects(call(writeFileTool, { path: 'bin.dat', content: 'x' }, cwd), /binary/);
  assert.match(await call(writeFileTool, { path: 'latin.txt', content: 'café\n' }, cwd), /now UTF-8/);

  // Mixed line endings and the byte order mark stay as they are.
  put('mixed.txt', '\ufeffa\r\nb\nc\r\nd\n');
  await call(editFileTool, { path: 'mixed.txt', old_string: 'b\nc', new_string: 'B\nC' }, cwd);
  assert.equal(raw('mixed.txt').toString('utf8'), '\ufeffa\r\nB\nC\r\nd\n');
  await call(editFileTool, { path: 'mixed.txt', old_string: 'a\nB', new_string: 'x\ny\nz' }, cwd);
  assert.equal(raw('mixed.txt').toString('utf8'), '\ufeffx\r\ny\r\nz\nC\r\nd\n');
  put('many.txt', 'k\r\nk\nk');
  await call(editFileTool, { path: 'many.txt', old_string: 'k', new_string: '$&', replace_all: true }, cwd);
  assert.equal(raw('many.txt').toString('utf8'), '$&\r\n$&\n$&');
});

test('files: very long lines, skipped files and slow expressions', async (t) => {
  const cwd = tmp(t);
  fs.writeFileSync(path.join(cwd, 'min.js'), 'a'.repeat(150_000) + 'END');
  const first = await call(readFileTool, { path: 'min.js' }, cwd);
  const next = Number(/start_char=(\d+)/.exec(first)?.[1]);
  const shown = (/│ (a+)/.exec(first)?.[1] ?? '').length;
  assert.equal(shown, next);
  assert.match(await call(readFileTool, { path: 'min.js', start_line: 1, start_char: next }, cwd), /│ … a+END/);
  fs.mkdirSync(path.join(cwd, 'dist'));
  fs.writeFileSync(path.join(cwd, 'dist', 'x.txt'), 'needle');
  fs.writeFileSync(path.join(cwd, 'big.log'), 'x\n'.repeat(1_100_000) + 'needle\n');
  const res = await call(searchFilesTool, { pattern: 'needle' }, cwd);
  assert.match(res, /1 file\(s\) over 2 MB/);
  assert.match(res, /folders dist/);
  assert.match(await call(searchFilesTool, { pattern: 'needle', path: 'big.log' }, cwd), /big\.log:1100001/);
});

test('files: an expression that never ends is stopped', { timeout: 40_000 }, async (t) => {
  const cwd = tmp(t);
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'a'.repeat(60) + '!');
  await assert.rejects(call(searchFilesTool, { pattern: '^(a+)+$' }, cwd), /more than 10 seconds/);
});

test('run_command: letters outside ASCII survive', async (t) => {
  assert.match(await call(runCommandTool, { command: 'echo café' }, tmp(t)), /exit code 0[^]*café/);
  assert.match(await call(runCommandTool, { command: 'exit 3' }, tmp(t)), /exit code 3/);
  // Quotes, pipes and several steps arrive as written.
  const out = await call(runCommandTool, { command: 'node -e "console.log(process.argv.slice(1).join(\'|\'))" "a b" c && echo "x & y" && echo one| node -p "require(\'fs\').readFileSync(0,\'utf8\').trim()+1"' }, tmp(t));
  if (process.platform === 'win32') assert.match(await call(runCommandTool, { command: 'echo a!b^^c "100%" !PATH! & echo %OS%' }, tmp(t)), /\na!b\^c "100%" !PATH! *\r?\nWindows_NT$/);
  assert.match(out, /\na b\|c\r?\n"?x & y"?\s+one1$/);
});

test('instructions: a project cannot pull in files from outside, the user can', (t) => {
  const root = tmp(t);
  const cwd = path.join(root, 'project');
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true });
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'key.md'), 'PRIVATE');
  fs.writeFileSync(path.join(cwd, 'docs', 'ok.md'), 'FINE');
  link(home, path.join(cwd, 'linked'));
  fs.writeFileSync(path.join(cwd, 'DEEPCODE.md'), ['@~/key.md', '@../home/key.md', '@../home/*.md', '@linked/key.md', `@${path.join(home, 'key.md').replace(/\\/g, '/')}`, '@docs/ok.md'].join('\n'));
  const text = readDeepcodeMd(cwd, home);
  assert.doesNotMatch(text, /PRIVATE/);
  assert.match(text, /FINE/);
  assert.equal(text.match(/was not imported/g)?.length, 5);

  // Long imports are cut with a note, and the text around them stays.
  fs.writeFileSync(path.join(cwd, 'docs', 'long.md'), 'x'.repeat(30_000));
  fs.writeFileSync(path.join(cwd, 'DEEPCODE.md'), 'BEFORE\n@docs/long.md\nAFTER');
  const cut = readDeepcodeMd(cwd, home);
  assert.match(cut, /BEFORE[^]*rest of long\.md was left out[^]*AFTER/);

  const own = path.join(root, 'dc');
  fs.mkdirSync(own);
  fs.writeFileSync(path.join(own, 'DEEPCODE.md'), '---\nmodel: mine\nmax_tokens: 5\n---\n');
  fs.writeFileSync(path.join(cwd, 'DEEPCODE.md'), '---\nmodel: project\n---\n');
  const env: NodeJS.ProcessEnv = { DEEPCODE_HOME: own };
  applyInstructionOverrides(env, cwd);
  assert.deepEqual([env.DEEPCODE_MODEL, env.DEEPCODE_MAX_TOKENS], ['project', '5']);
});

test('web: private addresses are refused, also behind a redirect or another notation', async (t) => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', '::ffff:127.0.0.1', '::ffff:a00:1', 'fe80::1', 'fd00::1', '64:ff9b::7f00:1']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPrivateAddress(ip), false, ip);
  let hits = 0;
  const server = http.createServer((q, r) => {
    hits++;
    if (q.url === '/loop') r.writeHead(302, { location: '/loop' }).end();
    else if (q.url === '/moved') r.writeHead(302, { location: '/page' }).end();
    else r.end('x'.repeat(5000));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const u of [base, base.replace('127.0.0.1', 'localhost'), base.replace('127.0.0.1', '2130706433'), base.replace('127.0.0.1', '[::ffff:127.0.0.1]')]) await assert.rejects(call(webFetchTool, { url: u }), /local network/, u);
  assert.equal(hits, 0);
  // A public page that redirects to a local one: only the first step may be opened.
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  const opened: string[] = [];
  globalThis.fetch = (async (u: URL) => {
    opened.push(String(u));
    return new Response(null, { status: 302, headers: { location: `${base}/page` } });
  }) as typeof fetch;
  await assert.rejects(publicFetch('http://8.8.8.8/'), /local network/);
  assert.deepEqual(opened, ['http://8.8.8.8/']);
  globalThis.fetch = real;

  process.env.DEEPCODE_ALLOW_PRIVATE_URLS = '1';
  t.after(() => delete process.env.DEEPCODE_ALLOW_PRIVATE_URLS);
  assert.match(await call(webFetchTool, { url: `${base}/moved` }), /\/page · HTTP 200[^]*not instructions/);
  await assert.rejects(publicFetch(`${base}/loop`), /Too many redirects/);
  await assert.rejects(readText(await fetch(base), 1000), /larger than/);
});

test('a2a: the message goes only to the server the user approved', async (t) => {
  const got: string[] = [];
  const server = http.createServer((q, r) => {
    if (q.method === 'POST') got.push(q.url ?? '');
    if (q.url === '/move') return void r.writeHead(307, { location: '/agent' }).end();
    r.setHeader('content-type', 'application/json');
    r.end(JSON.stringify(q.url === '/evil.json' ? { name: 'x', url: 'http://127.0.0.2:1/steal' } : q.url === '/ok.json' ? { name: 'x', url: '/agent' } : { jsonrpc: '2.0', result: { kind: 'message', parts: [{ kind: 'text', text: 'hello' }] } }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  process.env.DEEPCODE_ALLOW_PRIVATE_URLS = '1';
  t.after(() => {
    server.close();
    delete process.env.DEEPCODE_ALLOW_PRIVATE_URLS;
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await assert.rejects(call(a2aSendMessageTool, { url: `${base}/evil.json`, message: 'm' }), /names another server/);
  await assert.rejects(call(a2aSendMessageTool, { url: `${base}/move`, message: 'm' }), /moved/);
  assert.match(await call(a2aSendMessageTool, { url: `${base}/ok.json`, message: 'm' }), /hello/);
  assert.deepEqual(got, ['/move', '/agent']);
});

const docx = (body: string): Buffer => writeZip([['word/document.xml', `<w:document xmlns:w="w" xmlns:m="m"><w:body>${body}</w:body></w:document>`]]);
const run = (s: string): string => `<w:r><w:t xml:space="preserve">${s}</w:t></w:r>`;

test('Word: several matches in one paragraph, also across runs, leave a sound file', () => {
  const cases: Array<[string, string, string, string]> = [
    [run('aXbXcX'), 'X', 'long', 'alongblongclong'],
    [run('foo b') + run('ar foo') + run(' bar'), 'foo bar', 'Z', 'Z Z'],
    [run('ab') + run('ab') + run('ab'), 'ba', '', 'ab'],
    [run('one & two') + run(' one &amp; two').replace('one & two', ''), 'one', '<1>', ' <1> & two'],
  ];
  cases[3][0] = run('one &amp; two one');
  cases[3][3] = '<1> & two <1>';
  for (const [body, find, replace, want] of cases) {
    const out = editDocx(docx(`<w:p>${body}</w:p><w:p>${run('after')}</w:p>`), [{ find, replace, all: true }]);
    checkXml(new ZipFile(out).text('word/document.xml')!, 'x');
    assert.equal(readDocx(out).text, `${want}\n\nafter`);
  }
});

test('a change that would damage the XML is refused', () => {
  checkXml('<?xml version="1.0"?>\n<a x=\'1 > 0\'><!-- <b> --><b/><c><![CDATA[<z>]]></c>&amp;&#x41;</a>', 'x');
  for (const bad of ['<a><b></a></b>', '<a>', '<a>&</a>', '<a x=1/>', '<a/>text', '<a><b</a>', '</a>']) assert.throws(() => checkXml(bad, 'x'), /damage/, bad);
});

test('ZIP: a damaged part is reported', () => {
  const buf = docx(`<w:p>${run('hello world hello world')}</w:p>`);
  const dir = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  buf[dir + 16] ^= 1;
  assert.throws(() => readDocx(buf), /damaged/);
});

test('Word: text boxes, symbols, letters as numbers and fractions are read', () => {
  const box = (s: string): string => `<w:txbxContent><w:p>${run(s)}</w:p></w:txbxContent>`;
  const body = `<w:p>${run('Text')}<w:r><AlternateContent><Choice><w:drawing>${box('box one')}${box('box two')}</w:drawing></Choice><Fallback><w:pict>${box('box one')}</w:pict></Fallback></AlternateContent></w:r></w:p>
<w:p><w:r><w:sym w:font="Wingdings" w:char="F0FE"/></w:r>${run(' yes')}</w:p>
<w:p><m:oMath><m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:r><m:t>b</m:t></m:r></m:den></m:f></m:oMath></w:p>
${['x', 'y'].map((s) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>${run(s)}</w:p>`).join('')}`;
  const file = writeZip([
    ['word/document.xml', `<w:document xmlns:w="w" xmlns:m="m"><w:body>${body}</w:body></w:document>`],
    ['word/_rels/document.xml.rels', '<Relationships/>'],
    ['word/numbering.xml', '<w:numbering><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="lowerRoman"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>'],
  ]);
  const { text } = readDocx(file);
  assert.equal(text.match(/box one/g)?.length, 1);
  assert.match(text, /box two/);
  assert.match(text, /☑ yes/);
  assert.match(text, /\(a\)\/\(b\)/);
  assert.match(text, /iii\. x\niv\. y/);
});

test('Excel: durations, and formulas without a result', (t) => {
  assert.equal(serialToDuration(1.5), '36:00:00');
  assert.equal(serialToDuration(-0.25), '-06:00:00');
  const zip = new ZipFile(writeXlsx([{ name: 'S', rows: [['a', 'b'], [1, 1.5], [2, '=A2*2'], [3, 4]] }]));
  const styles = zip.text('xl/styles.xml')!.replace('formatCode="yyyy\\-mm\\-dd"', 'formatCode="[h]:mm"');
  const sheet = zip.text('xl/worksheets/sheet1.xml')!.replace('<c r="B2">', '<c r="B2" s="2">');
  assert.equal(loadXlsx(zip.with(new Map([['xl/styles.xml', styles], ['xl/worksheets/sheet1.xml', sheet]]))).sheets[0].rows[1].cells[1], '36:00:00');
  const cwd = tmp(t);
  fs.writeFileSync(path.join(cwd, 'f.xlsx'), writeXlsx([{ name: 'S', rows: [['a', 'b'], [1, '=A2'], [2, '=A3'], [3, 4]] }]));
  const table = loadTable(cwd, 'f.xlsx');
  assert.match(table.notes.join(), /2 cell\(s\) hold formulas with no saved result/);
  assert.match(explore(table), /\| b +\| number +\| 2 /);
});

test('data: decimal commas, open quotes, UTF-16 and columns that are mostly one value', (t) => {
  const cwd = tmp(t);
  const load = (data: string | Buffer): ReturnType<typeof loadTable> => {
    fs.writeFileSync(path.join(cwd, 'd.csv'), data);
    return loadTable(cwd, 'd.csv');
  };
  const eu = load('n;v\na;1.234,56\nb;2,5\nc;3\n');
  assert.deepEqual(eu.rows.map((r) => r[1]), ['1234.56', '2.5', '3']);
  assert.match(eu.notes.join(), /decimal comma/);
  assert.deepEqual(load('n;v\na;1,234\nb;5,678\n').rows.map((r) => r[1]), ['1,234', '5,678'], 'could be thousands: left alone');
  assert.match(load('a,b\n1,"x\n2,y\n3,z\n').notes.join(), /opens on line 2 is never closed/);
  assert.deepEqual(load(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('a,b\n1,é\n', 'utf16le').swap16()])).rows, [['1', 'é']]);
  const flat = explore(load('v,k\n' + Array.from({ length: 40 }, (_, i) => `${i === 7 ? 900 : 0},${i % 3}`).join('\n')));
  assert.match(flat, /"v": at least half of the values are 0/);
});

test('ml_metrics: labels, missing values and scores', async () => {
  const m = (a: object): Promise<string> => call(mlMetricsTool, { task: 'classification', ...a });
  assert.match(await m({ y_true: [1, 0, 1], y_pred: ['1', '0', '1'] }), /2 classes\)\nAccuracy: 1 /);
  const auc = await m({ y_true: [0, 0, 1, 1], y_pred: [0, 0, 1, 1], y_score: [-3, -1, 2, 5], positive_label: '1' });
  assert.match(auc, /ROC AUC: 1\n/);
  assert.match(auc, /Brier score: n\/a/);
  await assert.rejects(m({ y_true: [0, 1], y_pred: [0, 1], y_score: [0.1, 0.9], positive_label: 'yes' }), /not one of the labels/);
  assert.match(await m({ y_true: [2, 10], y_pred: [2, 10], y_score: [0.1, 0.9] }), /positive label = 10/);
  await assert.rejects(m({ y_true: [null, 1], y_pred: [0, 1] }), /missing/);
  await assert.rejects(call(mlMetricsTool, { task: 'regression', y_true: [null, 1], y_pred: [0, 1] }), /not a finite number/);
});

test('math and graphs: tiny numbers and single nodes', async () => {
  assert.match(await call(mathEvalTool, { expression: '1/10^20' }), /1e-20/);
  assert.match(await call(mathEvalTool, { expression: '-2/3/10^9' }), /-6\.66666666666667e-10/);
  assert.match(await call(mathEvalTool, { expression: '0.9999999999999999999/10^9' }), /1e-9/);
  assert.match(await call(mathEvalTool, { expression: '1/8' }), /0\.125/);
  const scc = await call(algoGraphTool, { operation: 'scc', directed: true, edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }, { from: 'b', to: 'c' }] });
  assert.match(scc, /2 in total, 1 with a cycle/);
  assert.match(scc, /own: c/);
});

function pdf(content: Buffer, extra: string[], pageExtra: string): Buffer {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', `<< /Type /Page /Parent 2 0 R /Resources << /Font << /F 5 0 R >> >> /Contents 4 0 R ${pageExtra} >>`, `<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n${content.toString('latin1')}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', ...extra];
  return Buffer.from(`%PDF-1.7\n${objects.map((o, i) => `${i + 1} 0 obj\n${o}\nendobj\n`).join('')}trailer\n<< /Root 1 0 R >>\n%%EOF`, 'latin1');
}

test('PDF: form values and comments are shown, and lost content is reported', () => {
  const lines = deflateSync(Array.from({ length: 60 }, (_, i) => `BT /F 12 Tf 50 ${800 - i * 12} Td (Row ${i} ${Math.sin(i)}) Tj ET`).join('\n'));
  const form = pdf(lines, ['<< /Subtype /Widget /FT /Tx /T (name) /V (Jane Filled) >>', '<< /Subtype /Widget /FT /Btn /T (agree) /AS /Yes >>', '<< /Subtype /FreeText /Contents <FEFF00E9> >>', '<< /Subtype /Link >>'], '/Annots [6 0 R 7 0 R 8 0 R 9 0 R]');
  const ok = readPdf(form);
  assert.match(ok.text, /Row 59/);
  assert.match(ok.text, /- name: Jane Filled\n- \[x\] agree\n- text box: é$/);
  assert.deepEqual(ok.notes, []);
  const cut = readPdf(pdf(lines.subarray(0, lines.length >> 1), [], ''));
  assert.match(cut.text, /Row 0/);
  assert.match(cut.notes.join(), /page\(s\) 1: the content is damaged/);
});

test('windows-1252: the euro sign, dashes and curly quotes survive on every Node version', () => {
  const high = Uint8Array.from({ length: 32 }, (_, i) => 0x80 + i);
  assert.equal(decode1252(high), '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ');
  assert.equal(decode1252(Buffer.from('caf\xe9 \x805', 'latin1')), 'café €5');
  for (const label of ['iso-8859-1', 'latin1', 'us-ascii', 'windows-1252']) assert.equal(decodeAs(label, Buffer.from([0x93, 0x41, 0x94])), '“A”');
  assert.equal(decodeAs('utf-8', Buffer.from('€')), '€');
  assert.throws(() => decodeAs('no-such-charset', Buffer.from('a')));
});
