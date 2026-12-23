import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { parseMarkdown } from '../src/office/blocks.ts';
import { readDocx, writeDocx } from '../src/office/docx.ts';
import { editDocx, editXlsx } from '../src/office/edit.ts';
import { loadPdf, parsePages, readPdf } from '../src/office/pdf-read.ts';
import { writePdf } from '../src/office/pdf-write.ts';
import { readXlsx, serialToIso, writeXlsx } from '../src/office/xlsx.ts';
import { joinLines, toHtml } from '../src/office/system.ts';
import { ZipFile } from '../src/office/zip.ts';
import { documentEditTool, documentReadTool, documentWriteTool } from '../src/tools/documents.ts';
import { explore, parseCsv, pearson, quantile, ranks, toNumber, dataExploreTool } from '../src/tools/eda.ts';
import { readFileTool } from '../src/tools/fs-tools.ts';
import type { ToolRuntime } from '../src/tools/types.ts';

const MD = '## Café & <co>\n\nThe *quick* **brown** `x_y` [site](https://e.com/?a=1&b=2)\n\n3. three\n4. four\n   - sub\n\n| A | B |\n|---|--:|\n| 1 \\| 2 | x |\n\n> said\n\n```\ndef f():\n    pass\n```\n';

async function inTmp(fn: (rt: ToolRuntime, dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-doc-'));
  try {
    await fn({ cwd: dir }, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('documents: Word round trip keeps headings, list numbers, tables, links, quotes and code indentation', () => {
  const { text } = readDocx(writeDocx(MD, { title: 'T' }));
  assert.equal(text, '# T\n\n## Café & <co>\n\nThe quick brown x_y [site](https://e.com/?a=1&b=2)\n\n3. three\n4. four\n   - sub\n\n| A | B |\n| --- | --- |\n| 1 \\| 2 | x |\n\n> said\n\n```\ndef f():\n    pass\n```');
});

test('documents: PDF round trip, page breaks, page ranges, and characters it cannot draw', () => {
  const pdf = writePdf(`${MD}\n\\newpage\n\nLast (page) \\\\ €5 →`, { title: 'T' });
  const all = readPdf(pdf);
  assert.equal(all.total, 2);
  assert.match(all.text, /^--- page 1 of 2 ---\nT\nCafé & <co>\nThe quick brown x_y site\n/);
  assert.match(all.text, /3\. three\n4\. four\n– sub/);
  assert.match(all.text, /def f\(\):\n {4}pass/);
  assert.match(readPdf(pdf, '2').text, /^--- page 2 of 2 ---\nLast \(page\) \\ €5 ->/);
  assert.throws(() => writePdf('हिन्दी'), /cannot draw/);
  assert.deepEqual(parsePages('3-,1', 4), [1, 3, 4]);
  assert.throws(() => parsePages('9', 4), /no such page/);
  assert.throws(() => parsePages('x', 4), /must look like/);
});

test('documents: PDF with object streams, a ToUnicode map and no usable xref', () => {
  const z = (s: string): string => deflateSync(Buffer.from(s, 'latin1')).toString('latin1');
  const stream = (d: string, s: string): string => `<< ${d} /Filter /FlateDecode /Length ${z(s).length} >>\nstream\n${z(s)}\nendstream`;
  const inner = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /Contents 11 0 R /Resources << /Font << /F 4 0 R >> >> >>', '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /DescendantFonts [<< /DW 500 >>] /ToUnicode 12 0 R >>'];
  let head = '';
  let body = '';
  inner.forEach((o, i) => {
    head += `${i + 1} ${body.length} `;
    body += `${o} `;
  });
  const src =
    `%PDF-1.5\n10 0 obj\n${stream(`/Type /ObjStm /N 4 /First ${head.length}`, head + body)}\nendobj\n` +
    `11 0 obj\n${stream('', 'BT /F 10 Tf 50 700 Td [<00010002> -400 <0001>] TJ 0 -12 Td <0002> Tj ET')}\nendobj\n` +
    `12 0 obj\n${stream('', '1 beginbfchar <0001> <0905> endbfchar 1 beginbfrange <0002> <0003> <03A9> endbfrange')}\nendobj\n` +
    '13 0 obj\n<< /Type /XRef /Root 1 0 R >>\nstream\nx\nendstream\nendobj\n';
  assert.equal(readPdf(Buffer.from(src, 'latin1')).text, '--- page 1 of 1 ---\nअΩ अ\nΩ');
  assert.throws(() => readPdf(Buffer.from(`${src}trailer << /Encrypt 9 0 R >>`, 'latin1')), /encryption that is not supported/);
});

test('documents: Excel keeps types, and refuses what Excel would reject', () => {
  const buf = writeXlsx([{ name: 'Q&A', rows: [['day', 'n', 'ok', 't'], ['2026-03-01', 1.5, true, '007'], ['2026-02-30', '=B2*2', null, 'a\nb']] }]);
  assert.equal(readXlsx(buf).text, '## Sheet: Q&A\n| row | A | B | C | D |\n| --- | --- | --- | --- | --- |\n| 1 | day | n | ok | t |\n| 2 | 2026-03-01 | 1.5 | TRUE | 007 |\n| 3 | 2026-02-30 | =B2*2 |  | a<br>b |');
  assert.match(new ZipFile(buf).text('xl/worksheets/sheet1.xml')!, /<c r="A2" s="2"><v>46082<\/v>/);
  assert.match(readXlsx(buf, { startRow: 2, maxRows: 1 }).text, /1 more row\(s\).*start_row 3/);
  assert.throws(() => readXlsx(buf, { sheet: 'nope' }), /Sheets: Q&A/);
  assert.throws(() => writeXlsx([{ name: 'a/b', rows: [] }]), /does not allow/);
  assert.throws(() => writeXlsx([{ name: 'a', rows: [[NaN]] }]), /finite/);
  assert.equal(serialToIso(46082.5), '2026-03-01 12:00:00');
  assert.equal(serialToIso(0.25), '06:00:00');
});

test('documents: tools stay inside the folder, warn before replacing, and explain bad files', () =>
  inTmp(async (rt, dir) => {
    await assert.rejects(documentWriteTool.execute({ path: '../x.docx', content: 'a' }, rt), /outside the working directory/);
    await assert.rejects(documentWriteTool.execute({ path: 'x.xlsx', content: 'a' }, rt), /takes "sheets"/);
    const p = await documentWriteTool.preview!({ path: 'a.docx', content: 'Hello' }, rt);
    assert.equal(p?.isNewFile, true);
    assert.equal(fs.existsSync(path.join(dir, 'a.docx')), false, 'a preview writes nothing');
    await documentWriteTool.execute({ path: 'a.docx', content: 'Hello' }, rt);
    assert.match((await documentReadTool.execute({ path: 'a.docx' }, rt)).content, /\nHello$/);
    assert.ok((await documentWriteTool.preview!({ path: 'a.docx', content: 'Hello' }, rt))?.noop);
    assert.match((await documentWriteTool.preview!({ path: 'a.docx', content: 'Bye' }, rt))!.title, /REPLACES/);
    await assert.rejects(readFileTool.execute({ path: 'a.docx' }, rt), /document_read/);
    fs.writeFileSync(path.join(dir, 'bad.docx'), 'not a zip');
    await assert.rejects(documentReadTool.execute({ path: 'bad.docx' }, rt), /not a ZIP-based document/);
    await assert.rejects(documentReadTool.execute({ path: 'old.rtf' }, rt), /Save the file as/);
  }));

test('documents: Markdown blocks', () => {
  assert.deepEqual(parseMarkdown('a_b_c 2*3*4\nnext').map((b) => (b.type === 'para' ? b.runs : b.type)), [[{ text: 'a_b_c 2' }, { text: '3', italic: true }, { text: '4 next' }]]);
  assert.deepEqual(parseMarkdown('- a\n\n- b\n\ntext\n\n1. c').map((b) => (b.type === 'item' ? b.list : b.type)), [1, 1, 'para', 2]);
});

test('data: numbers, CSV and statistics', () => {
  assert.deepEqual(['1,234.5', '$12', '(3)', '45%', '1e3', '007', '1,2', 'x', '-.5'].map(toNumber), [1234.5, 12, -3, 45, 1000, null, null, null, -0.5]);
  assert.deepEqual(parseCsv('a;b\n"x;""1""\ny";2\r\n;3\n'), [['a', 'b'], ['x;"1"\ny', '2'], ['', '3']]);
  assert.equal(quantile([1, 2, 3, 4], 0.25), 1.75);
  assert.deepEqual(ranks([10, 20, 10]), [1.5, 3, 1.5]);
  assert.ok(Math.abs(pearson([1, 2, 3, 4], [1, 3, 2, 5]) - 0.8315) < 1e-4);
});

test('data: explore finds quality problems and ranks links with a target', () =>
  inTmp(async (rt, dir) => {
    const rows = Array.from({ length: 40 }, (_, i) => [i + 1, i % 10 ? i : '', i * 2 + (i % 3), i % 2 ? 'yes' : i % 4 ? 'no' : 'No ', i < 3 ? -999 : i % 7, 'same']);
    const csv = ['id,x,y,flag,code,const', ...rows.map((r) => r.join(',')), rows[5].join(',')].join('\n');
    fs.writeFileSync(path.join(dir, 'd.csv'), csv);
    const { content } = await dataExploreTool.execute({ path: 'd.csv', target: 'Y' }, rt);
    assert.match(content, /41 rows × 6 columns/);
    assert.match(content, /\| x \| number \| 4 \(9\.8%\) \| 36 \|/);
    assert.match(content, /1 row\(s\) are exact copies/);
    assert.match(content, /- x: rows 1, 11, 21, 31 \(exactly every 10 rows, so not random\)/);
    assert.match(content, /- code: -999 \(row 1\), -999 \(row 2\), -999 \(row 3\)/);
    assert.match(content, /"flag": 1 value\(s\) are written in more than one way/);
    assert.match(content, /"code": -999 appears 3 times/);
    assert.match(content, /"const" has one value everywhere/);
    assert.match(content, /strongest first\n- (x|id): Pearson 1\.00/);
    await assert.rejects(dataExploreTool.execute({ path: 'd.csv', target: 'zzz' }, rt), /No column "zzz"/);
    assert.match(explore({ header: ['a'], rows: [['1'], ['x']], notes: [] }), /mixes numbers \(50%\) with text/);
  }));

const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURES, name));
const fixtures: ToolRuntime = { cwd: FIXTURES };
const read = async (args: Parameters<typeof documentReadTool.execute>[0]): Promise<string> => (await documentReadTool.execute(args, fixtures)).content;

test('documents: old .doc and .xls files give the same text as the new formats', async () => {
  const doc = await read({ path: 'w.doc' });
  assert.match(doc, /Budget plan\n\nThe total is EUR 1,200 for “phase one” in café తెలుగు\.\n\n\| Item \| Cost \|\n\| --- \| --- \|\n\| Bolt \| 5 \|/);
  const body = (s: string): string => s.slice(s.indexOf('##'), s.indexOf('\n\nNotes'));
  const xls = body(await read({ path: 'x.xls' }));
  assert.equal(xls, body(await read({ path: 'x.xlsx' })));
  assert.match(xls, /\| 2 \| 2025-12-11 \| 3 \| 6 \| #DIV\/0! \|/);
  assert.match((await dataExploreTool.execute({ path: 'x.xls', sheet: 'Data' }, fixtures)).content, /7 rows × 5 columns|6 rows × 5 columns/);
});

test('documents: locked files open with the right password only', async () => {
  for (const [file, text] of [['wlock.docx', /Budget plan/], ['xlock.xlsx', /Sheet: Data/], ['rc40.pdf', /Locked text number 42/], ['rc128.pdf', /number 42/], ['aes128.pdf', /number 42/], ['aes256.pdf', /number 42/]] as const) {
    await assert.rejects(read({ path: file }), /ask the user for the password/, file);
    await assert.rejects(read({ path: file, password: 'wrong' }), /password is wrong/, file);
    assert.match(await read({ path: file, password: 'secret' }), text, file);
  }
  const plain = loadPdf(fixture('aes256.pdf'), undefined, 'secret').plain!();
  assert.match(readPdf(plain).text, /number 42/);
});

test('documents: editing Word changes the text and nothing else', () => {
  const src = fixture('w.docx');
  const out = editDocx(src, [
    { find: 'EUR 1,200 for "phase', replace: 'EUR 1,500\nfor "stage' },
    { find: 'Header text', replace: 'H & <1>' },
    { find: 'The total', insert_after: 'Added' },
  ]);
  assert.match(readDocx(out).text, /The total is EUR 1,500\nfor "stage one” in café తెలుగు\.\n\nAdded\n\n\[image\][^]*\[page header: H & <1>\]$/);
  const [a, b] = [new ZipFile(src), new ZipFile(out)];
  assert.deepEqual(a.names(), b.names());
  assert.deepEqual(a.names().filter((n) => a.text(n) !== b.text(n)), ['word/document.xml', 'word/header2.xml']);
  assert.match(b.text('word/document.xml')!, /<w:r><w:t xml:space="preserve">Added<\/w:t>/, 'the bold of a later run is not copied');
  assert.throws(() => editDocx(src, [{ find: 'nope', replace: '' }]), /is not in the document/);
  assert.throws(() => editDocx(src, [{ find: 'e', replace: '' }]), /appears \d+ times/);
  assert.throws(() => editDocx(src, [{ find: 'Bolt' }]), /either "replace" or "insert_after"/);
});

test('documents: editing Excel keeps formats, charts and tables, and drops stale results', () => {
  const src = fixture('x.xlsx');
  const out = editXlsx(src, [{ sheet: 'Data', cell: 'B3', value: 100 }, { sheet: 'data', cell: 'A4', value: '2026-05-01' }, { sheet: 'Data', cell: 'G9', value: '2026-06-01' }, { sheet: 'Data', cell: 'E4', value: null }], [{ sheet: 'Data', rows: [['new', '=SUM(B2:B3)']] }]);
  const { text } = readXlsx(out);
  assert.match(text, /\| 3 \| 2025-12-12 \| 100 \| =\(shared formula\) \| ="x"&B2 \|/);
  assert.match(text, /\| 9 \| .*2026-06-01 \|\n\| 10 \| new \| =SUM\(B2:B3\)/, 'appended rows go below edited ones');
  assert.match(text, /=Data!B8/, 'results on other sheets are dropped too');
  const [a, b] = [new ZipFile(src), new ZipFile(out)];
  for (const n of a.names().filter((x) => /chart|drawing|table|theme|sharedStrings/i.test(x) && !/calcChain/i.test(x))) assert.equal(b.text(n), a.text(n), n);
  assert.ok(!b.names().some((n) => /calcChain/i.test(n)) && !/calcChain/i.test(b.text('[Content_Types].xml')!));
  assert.match(b.text('xl/worksheets/sheet1.xml')!, /<c r="B3" s="3"><v>100<\/v>/);
  assert.throws(() => editXlsx(src, [{ sheet: 'Tab', cell: 'A1', value: 1 }], []), /header of an Excel table/);
  assert.throws(() => editXlsx(src, [{ sheet: 'Data', cell: 'C2', value: 1 }], []), /fills several cells/);
  assert.throws(() => editXlsx(src, [{ cell: 'A2', value: 1 }], []), /name one: Data, Tab/);
});

test('documents: document_edit previews, saves as a new name, and refuses other types', () =>
  inTmp(async (rt, dir) => {
    fs.writeFileSync(path.join(dir, 'a.docx'), fixture('w.docx'));
    const args = { path: 'a.docx', save_as: 'b.docx', edits: [{ find: 'Bolt', replace: 'Nut' }] };
    assert.match((await documentEditTool.preview!(args, rt))!.title, /keeps images/);
    assert.equal(fs.existsSync(path.join(dir, 'b.docx')), false);
    assert.match((await documentEditTool.execute(args, rt)).content, /- \| Bolt \| 5 \|\n\+ \| Nut \| 5 \|/);
    assert.ok(fs.readFileSync(path.join(dir, 'a.docx')).equals(fixture('w.docx')), 'the original is untouched');
    await assert.rejects(documentEditTool.execute(args, rt), /already exists/);
    await assert.rejects(documentEditTool.execute({ path: 'a.pdf', edits: [] }, rt), /not \.pdf/);
  }));

test('documents: HTML for the browser is escaped, and OCR lines join into rows', () => {
  const html = toHtml('<script>x</script> [a](javascript:1) **తె**', { title: '<b>' });
  assert.ok(!/<script|javascript:/.test(html.replace(/&lt;script/g, '')));
  assert.match(html, /<div class="t">&lt;b&gt;<\/div>/);
  assert.match(html, /default-src 'none'/);
  assert.equal(joinLines([{ t: 'b', x: 200, y: 11, h: 10 }, { t: 'c', x: 0, y: 40, h: 10 }, { t: 'a', x: 0, y: 10, h: 10 }]), 'a  b\nc');
});
