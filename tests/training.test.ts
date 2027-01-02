import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { claudeAnswer } from '../src/tools/helpers.ts';
import { getTool, toolNamesIn } from '../src/tools/registry.ts';
import { exampleOf, memoryNeed, metricRows, runNotes } from '../src/tools/training.ts';

function folder(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepcode-train-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const lines = (...rows: unknown[]): string => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

test('training: the three tools are one toolset, and only the one that starts programs asks', () => {
  assert.deepEqual(toolNamesIn('training'), ['train_check', 'train_data', 'train_status']);
  assert.deepEqual(toolNamesIn('training').map((n) => getTool(n)!.confirm), [true, false, false]);
});

test('train_data: reads the usual shapes', () => {
  assert.deepEqual(exampleOf({ messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] }), ['a', 'b']);
  assert.deepEqual(exampleOf({ conversations: [{ from: 'human', value: 'a' }, { from: 'gpt', value: 'b' }] }), ['a', 'b']);
  assert.deepEqual(exampleOf({ instruction: 'a', input: 'x', output: 'b' }), ['a\nx', 'b']);
  assert.deepEqual(exampleOf({ text: 'whole' }), ['', 'whole']);
  for (const no of [null, 3, [], {}, { prompt: 'a' }, { messages: [{ role: 'user', content: 'a' }] }]) assert.equal(exampleOf(no), null);
});

test('train_data: finds broken, empty, repeated and contradicting examples, and a test that leaks', async (t) => {
  const cwd = folder(t);
  fs.writeFileSync(path.join(cwd, 'train.jsonl'), '\uFEFF' + lines({ prompt: 'What is 2+2?', answer: '4' }, { prompt: 'what is 2 2', answer: '4' }, { prompt: 'What is 2+2?', answer: '5' }, { prompt: 'Empty', answer: ' ' }, '{broken', { other: 1 }));
  fs.writeFileSync(path.join(cwd, 'test.jsonl'), lines({ prompt: 'WHAT is 2+2', answer: '4' }, { prompt: 'Secret question', answer: 'x' }));
  const r = await getTool('train_data')!.execute({ path: 'train.jsonl', test_path: 'test.jsonl' }, { cwd });
  for (const want of [/^4 examples, 2 different requests/, /2 line\(s\) cannot be used: line 5 is not JSON; line 6 has no/, /1 example\(s\) with an empty answer/, /1 repeated/, /1 time\(s\) a request comes again/, /1 of 2 test requests are also in the training file/]) assert.match(r.content, want);
  assert.doesNotMatch(r.content, /Secret/);
  await assert.rejects(getTool('train_data')!.execute({ path: '../train.jsonl' }, { cwd }), /outside the working directory/);
  await assert.rejects(getTool('train_data')!.execute({ path: 'none.jsonl' }, { cwd }), /not found/);
});

test('train_status: reads JSON, Python dicts and trainer_state.json', () => {
  assert.deepEqual(metricRows('start\n{"step": 50, "loss": 1.5}\n 10%|#  | {\'loss\': \'0.5\', \'epoch\': 1.0}\n'), [{ step: 50, loss: 1.5 }, { loss: 0.5, epoch: 1 }]);
  assert.deepEqual(metricRows('{"log_history": [{"loss": 2, "step": 1}], "best": null}'), [{ loss: 2, step: 1 }]);
  assert.ok(Number.isNaN(metricRows("{'loss': nan, 'epoch': 1}")[0].loss));
  assert.ok(!Number.isFinite(metricRows('{"loss": -inf}')[0].loss));
  assert.deepEqual(metricRows('nothing here'), []);
});

test('train_status: warns about what a person would notice, and is silent otherwise', async (t) => {
  const run = (key: string, v: number[]): Array<Record<string, number>> => v.map((x) => ({ [key]: x }));
  assert.match(runNotes(run('loss', [1, NaN])).join(), /no longer a number/);
  assert.match(runNotes(run('eval_loss', [1, 0.5, 0.6, 0.8])).join(), /best at check 2 of 4.*by heart/);
  assert.match(runNotes(run('loss', [4, 3, 2, 1, 1, 1, 1, 1])).join(), /flat/);
  assert.match(runNotes(run('loss', [4, 3, 2, 1, 1, 1, 2, 2])).join(), /rising/);
  assert.deepEqual(runNotes(run('loss', [8, 7, 6, 5, 4, 3, 2, 1])), []);
  const cwd = folder(t);
  fs.writeFileSync(path.join(cwd, 'a.log'), '{"step": 1, "loss": 2}\n{"step": 2, "loss": 1}\n');
  const r = await getTool('train_status')!.execute({ paths: ['a.log'] }, { cwd });
  assert.match(r.content, /at step 2\n- loss: first 2, last 1/);
});

test('train_check: larger models need more, and lighter ways need less', async (t) => {
  const need = memoryNeed(1.7e9).map((m) => m.bytes);
  assert.deepEqual([...need].sort((a, b) => b - a), need);
  await assert.rejects(getTool('train_check')!.execute({ parameters_billion: -1 }, { cwd: folder(t) }), /positive number/);
});

test('claude_code: what was blocked is told to the user, not worked around', () => {
  const r = claudeAnswer(JSON.stringify({ type: 'result', is_error: false, result: 'Could not write.', permission_denials: [{ tool_name: 'Write', tool_input: { file_path: 'a.txt' } }] }));
  assert.match(r.text, /^Could not write\.\n\nBLOCKED in Claude Code \(1\):\n- Write: \{"file_path":"a\.txt"\}\nDo not get the same done another way/);
});
