import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { maskCode, moveCodeTool, planMove, planRename, renameCodeTool } from '../src/tools/refactor.ts';

function project(t: TestContext, files: Record<string, string>): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-refactor-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [n, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, n)), { recursive: true });
    fs.writeFileSync(path.join(cwd, n), text);
  }
  return cwd;
}
const read = (cwd: string, f: string): string => fs.readFileSync(path.join(cwd, f), 'utf8');
const run = (cwd: string, f: string): string => {
  const r = spawnSync(process.execPath, [f], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return stripVTControlCharacters(r.stdout).trim();
};
/** Every file, to show that a refusal wrote nothing. */
const state = (cwd: string): string => JSON.stringify(fs.readdirSync(cwd, { recursive: true }).map(String).sort().map((f) => [f, fs.statSync(path.join(cwd, f)).isFile() ? read(cwd, f) : '']));

const SHOP = {
  'lib/price.mjs': "import { round } from './round.mjs';\nimport { tax } from './tax.mjs';\n\nconst RATE = 2;\n\n// Adds the fee.\nexport function total(items) {\n  return round(sum(items) * RATE);\n}\n\nfunction sum(items) {\n  return items.reduce((a, b) => a + b, 0);\n}\n\nexport const gross = (x) => tax(total([x]));\n",
  'lib/round.mjs': 'export const round = (x) => Math.round(x);\n',
  'lib/tax.mjs': 'export const tax = (x) => x + 1;\n',
  'lib/index.mjs': "export * from './price.mjs';\n",
  'main.mjs': "import { total as t, gross } from './lib/price.mjs';\nimport { total } from './lib/index.mjs';\nconst o = { total, x: { total: 1 } };\nconsole.log(t([1, 2]), gross(3), o.total([4]), o.x.total, 'total');\n",
};

test('move_code: takes private helpers along, corrects every import, and the program still gives the same result', async (t) => {
  const cwd = project(t, SHOP);
  const before = run(cwd, 'main.mjs');
  const r = await moveCodeTool.execute({ name: 'total', from: 'lib/price.mjs', to: 'core/total.mjs' }, { cwd });
  assert.equal(run(cwd, 'main.mjs'), before);
  assert.equal(read(cwd, 'core/total.mjs'), "import { round } from '../lib/round.mjs';\n\nconst RATE = 2;\n\n// Adds the fee.\nexport function total(items) {\n  return round(sum(items) * RATE);\n}\n\nfunction sum(items) {\n  return items.reduce((a, b) => a + b, 0);\n}\n");
  assert.equal(read(cwd, 'lib/price.mjs'), "import { tax } from './tax.mjs';\nimport { total } from '../core/total.mjs';\n\nexport const gross = (x) => tax(total([x]));\n");
  assert.match(read(cwd, 'main.mjs'), /import \{ total as t \} from '\.\/core\/total\.mjs';/);
  assert.match(r.content, /RATE, sum moved too/);
});

test('rename_code: renames through re-exports and keeps properties, strings and other names', async (t) => {
  const cwd = project(t, SHOP);
  const before = run(cwd, 'main.mjs');
  await renameCodeTool.execute({ path: 'lib/price.mjs', name: 'total', new_name: 'sumUp' }, { cwd });
  assert.equal(run(cwd, 'main.mjs'), before);
  assert.equal(read(cwd, 'main.mjs'), "import { sumUp as t, gross } from './lib/price.mjs';\nimport { sumUp } from './lib/index.mjs';\nconst o = { total: sumUp, x: { total: 1 } };\nconsole.log(t([1, 2]), gross(3), o.total([4]), o.x.total, 'total');\n");
});

test('move_code: a constant goes above the code that already uses it, and Windows line endings stay', (t) => {
  const cwd = project(t, { 'a.mjs': 'export const LIMIT = 3;\r\nexport const other = 1;\r\n', 'b.mjs': "import { LIMIT, other } from './a.mjs';\r\n\r\nexport const twice = LIMIT * 2 + other;\r\nconsole.log(twice);\r\n" });
  const { changes } = planMove(cwd, { name: 'LIMIT', from: 'a.mjs', to: 'b.mjs' });
  for (const c of changes) {
    assert.doesNotMatch(c.after!, /[^\r]\n/);
    fs.writeFileSync(path.join(cwd, c.rel), c.after!);
  }
  assert.equal(run(cwd, 'b.mjs'), '7');
});

test('move_code and rename_code refuse what they cannot place with certainty, and write nothing', (t) => {
  const cwd = project(t, {
    'a.mjs': "export function f(x) {\n  return x;\n}\nexport let count = 0;\nexport function bump() {\n  count++;\n}\nexport default function main() {}\n",
    'local.mjs': "import { f } from './a.mjs';\nexport const g = (list) => list.map((f) => f + 1);\nexport const h = f(1);\n",
    'ns.mjs': "import * as a from './a.mjs';\nexport const z = a.bump();\n",
    'c.cjs': "const x = require('./d.js');\nmodule.exports = x;\nfunction k() {}\n",
    'taken.mjs': 'export const f = 1;\nexport const bump = 2;\n',
    'lazy.mjs': "export const p = () => import('./solo.mjs').then((m) => m.solo());\n",
    'solo.mjs': 'export function solo() {}\n',
    'notes.py': 'x = 1\n',
  });
  const before = state(cwd);
  const refused: Array<[() => unknown, RegExp]> = [
    [() => planRename(cwd, { path: 'a.mjs', name: 'f', new_name: 'q' }), /local\.mjs also uses f for something local \(line 2\)/],
    [() => planRename(cwd, { path: 'a.mjs', name: 'f', new_name: 'bump' }), /already uses the name bump/],
    [() => planRename(cwd, { path: 'a.mjs', name: 'nope', new_name: 'q' }), /has no top-level .* It has: f, count, bump, main/],
    [() => planRename(cwd, { path: 'a.mjs', name: 'f', new_name: 'class' }), /one plain name/],
    [() => planRename(cwd, { path: 'solo.mjs', name: 'solo', new_name: 'q' }), /import\(\) or require\(\)/],
    [() => planMove(cwd, { name: 'bump', from: 'a.mjs', to: 'new.mjs' }), /changes the variable count/],
    [() => planMove(cwd, { name: 'count', from: 'a.mjs', to: 'new.mjs' }), /cannot be assigned/],
    [() => planMove(cwd, { name: 'main', from: 'a.mjs', to: 'new.mjs' }), /default export/],
    [() => planMove(cwd, { name: 'f', from: 'a.mjs', to: 'taken.mjs' }), /already has something called f/],
    [() => planMove(cwd, { name: 'k', from: 'c.cjs', to: 'new.mjs' }), /only knows import and export/],
    [() => planMove(cwd, { name: 'x', from: 'notes.py', to: 'new.py' }), /not a JavaScript or TypeScript file/],
    [() => planMove(cwd, { name: 'f', from: 'a.mjs', to: '../out.mjs' }), /outside the working directory/],
  ];
  for (const [fn, why] of refused) assert.throws(fn, why);
  assert.equal(state(cwd), before);
});

test('move_code: the preview shows a diff for each file, and a failed write leaves everything as it was', async (t) => {
  const cwd = project(t, SHOP);
  const p = await moveCodeTool.preview!({ name: 'total', from: 'lib/price.mjs', to: 'core/total.mjs' }, { cwd });
  assert.deepEqual(p!.files!.map((f) => [f.path, f.isNewFile]).sort(), [['core/total.mjs', true], ['lib/index.mjs', false], ['lib/price.mjs', false], ['main.mjs', false]]);
  fs.writeFileSync(path.join(cwd, 'core'), 'a file where the folder should go');
  const before = state(cwd);
  await assert.rejects(() => moveCodeTool.execute({ name: 'total', from: 'lib/price.mjs', to: 'core/total.mjs' }, { cwd }));
  assert.equal(state(cwd), before);
});

test('scanner: strings, comments, templates and regular expressions are blanked, code inside templates is not', () => {
  const m = maskCode("a('x'); // b\n/* c */ `t ${d(`in ${e}`)} u`; /f'\\/[/]/.test(g) / 2;")!;
  assert.deepEqual(m.match(/[a-z]+/g), ['a', 'd', 'e', 'test', 'g']);
  assert.equal(maskCode("'open\n"), null);
  assert.equal(maskCode('`open ${a}'), null);
});
