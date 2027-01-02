import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskStore, renderMemoryBlock } from '../src/tasks.ts';
import { loadConfig } from '../src/config.ts';
import { Agent } from '../src/agent.ts';
import { applyInstructionOverrides, buildSystemPrompt, parseInstructionFrontMatter, readDeepcodeMd } from '../src/prompt.ts';
import { formatGitSummary, gitStatusSummary } from '../src/gitinfo.ts';
import { execFileSync } from 'node:child_process';
import { getTool } from '../src/tools/registry.ts';
import type { ToolRuntime } from '../src/tools/types.ts';
import type { ChatMessage } from '../src/llm.ts';

const enc = new TextEncoder();

function sse(chunks: Array<unknown | string>, status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of [...chunks, '[DONE]']) controller.enqueue(enc.encode(`data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

function scriptedFetch(responses: Array<Response | (() => Response)>): { fetchImpl: typeof fetch; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  let i = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body ?? '{}')));
    const next = responses[Math.min(i, responses.length - 1)];
    i++;
    return typeof next === 'function' ? next() : next.clone();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function cfg(overrides: Record<string, string> = {}) {
  return loadConfig({ DEEPSEEK_API_KEY: 'test-key', ...overrides }, process.cwd());
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('tasks store: goal, tasks, requests, persistence and memory block', () => {
  const cwd = tmp('dc-tasks-');
  try {
    const store = new TaskStore(cwd);
    assert.equal(store.exists(), false);
    store.recordRequest('Fix the flaky retry test and make CI green');
    store.setGoal('Fix the flaky retry test and make CI green');
    const t1 = store.add('Read the retry test');
    const t2 = store.add('Patch the sleep target');
    const t3 = store.add('Run the suite 20 times');
    assert.deepEqual([t1.id, t2.id, t3.id], ['T1', 'T2', 'T3']);
    store.update('T1', { status: 'done' });
    store.update('t2', { status: 'in_progress', note: 'client.py line 42' });
    store.update('T3', { status: 'blocked', note: 'needs approval' });
    store.recordRequest('Use --count=20 for the stress run');
    const counts = store.counts();
    assert.deepEqual([counts.done, counts.inProgress, counts.blocked, counts.total], [1, 1, 1, 3]);

    // Reload from disk: ids continue after the highest existing id.
    const again = new TaskStore(cwd);
    assert.equal(again.getState().goal, 'Fix the flaky retry test and make CI green');
    assert.equal(again.getState().tasks.length, 3);
    assert.equal(again.getState().tasks[1].status, 'in_progress');
    assert.equal(again.add('Final check').id, 'T4');
    assert.deepEqual(again.getState().requests, ['Fix the flaky retry test and make CI green', 'Use --count=20 for the stress run']);

    const block = again.memoryBlock({ editedFiles: ['tests/test_retry.py'], compactedMessages: 6, nudge: 'REMINDER-X', git: { branch: 'feat/retry', changes: [{ code: 'M', path: 'src/client.py' }, { code: '??', path: 'tests/test_retry.py' }], total: 2 } });
    assert.match(block, /Task memory/);
    assert.match(block, /Goal: Fix the flaky retry test/);
    assert.match(block, /Tasks \(1\/4 done/);
    assert.match(block, /\[x\] T1 Read the retry test/);
    assert.match(block, /\[~\] T2 Patch the sleep target — in progress — client\.py line 42/);
    assert.match(block, /\[!\] T3 Run the suite 20 times — blocked — needs approval/);
    assert.match(block, /Non-committed work \(outstanding/);
    assert.match(block, /In progress: T2 Patch the sleep target — client\.py line 42/);
    assert.match(block, /Pending: T4 Final check/);
    assert.match(block, /Blocked: T3 Run the suite 20 times — needs approval/);
    assert.match(block, /Git working tree: branch feat\/retry · 2 uncommitted changes: M src\/client\.py, \?\? tests\/test_retry\.py/);
    assert.match(block, /Files changed by deepcode this session: tests\/test_retry\.py/);
    assert.match(block, /6 older chat message\(s\) were dropped/);
    assert.match(block, /REMINDER-X/);
    assert.equal(renderMemoryBlock({ goal: '', goalUpdatedAt: '', tasks: [], requests: [], nextId: 1 }), '');
    // Fresh code: all tasks done, git clean, nothing edited → no "Non-committed work" section at all.
    const freshStore = new TaskStore(tmp('dc-fresh-'));
    freshStore.setGoal('Done already');
    const done = freshStore.add('Finish the thing');
    freshStore.update(done.id, { status: 'done' });
    const freshBlock = freshStore.memoryBlock({ git: { branch: 'main', changes: [], total: 0 } });
    assert.ok(!/Non-committed work/.test(freshBlock), 'clean tree + finished tasks must omit the non-committed section');
    assert.ok(!/Git working tree/.test(freshBlock));
    // But an uncommitted file in a clean-looking task list still shows the section.
    const dirtyBlock = freshStore.memoryBlock({ git: { branch: 'main', changes: [{ code: 'M', path: 'src/a.ts' }], total: 1 } });
    assert.match(dirtyBlock, /Non-committed work/);
    assert.match(dirtyBlock, /Git working tree: branch main · 1 uncommitted change: M src\/a\.ts/);
    assert.ok(!/Pending:|In progress:/.test(dirtyBlock));
    fs.rmSync(freshStore.dir, { recursive: true, force: true });

    assert.equal(again.remove('T4'), true);
    assert.equal(again.remove('nope'), false);
    again.clear();
    assert.equal(new TaskStore(cwd).getState().tasks.length, 0);
    assert.equal(new TaskStore(cwd).getState().goal, '');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('task_list tool: add with goal, update, show, errors', async () => {
  const cwd = tmp('dc-tasktool-');
  try {
    const store = new TaskStore(cwd);
    const rt: ToolRuntime = { cwd, tasks: store };
    const tool = getTool('task_list')!;
    assert.equal(tool.confirm, false);
    const add = await tool.execute({ action: 'add', goal: 'Ship the fix', titles: ['Read code', 'Edit code', 'Run tests'] }, rt);
    assert.match(add.content, /Added 3 task\(s\)/);
    assert.match(add.content, /Goal: Ship the fix/);
    assert.match(add.display ?? '', /added 3 task/);
    assert.equal(store.getState().tasks.length, 3);
    const upd = await tool.execute({ action: 'update', id: 'T1', status: 'done' }, rt);
    assert.match(upd.display ?? '', /T1 → done \(1\/3 done\)/);
    assert.match(upd.content, /Next: T2 Edit code/);
    await assert.rejects(() => tool.execute({ action: 'update', id: 'T9', status: 'done' }, rt), /No task with id/);
    await assert.rejects(() => tool.execute({ action: 'update', id: 'T2', status: 'bogus' }, rt), /status must be one of/);
    await assert.rejects(() => tool.execute({ action: 'add', titles: [] }, rt), /non-empty "titles"/);
    await assert.rejects(() => tool.execute({ action: 'set_goal' }, rt), /requires a non-empty "goal"/);
    const show = await tool.execute({ action: 'show' }, rt);
    assert.match(show.content, /\[~\] T1|\[x\] T1 Read code/);
    assert.ok(fs.existsSync(path.join(cwd, '.deepcode', 'tasks.json')));
    const cleared = await tool.execute({ action: 'clear' }, rt);
    assert.match(cleared.content, /cleared/);
    assert.equal(store.getState().tasks.length, 0);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('agent: task memory is injected into every request, goal is auto-captured, nudge fires without task_list', async () => {
  const cwd = tmp('dc-agent-task-');
  try {
    const toolCall = (id: string, name: string, args: unknown) => ({
      choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
    });
    const { fetchImpl, calls } = scriptedFetch([
      sse([toolCall('c1', 'list_dir', { path: '.' })]),
      sse([{ choices: [{ delta: { content: 'First done.' } }] }]),
      sse([toolCall('c2', 'task_list', { action: 'add', goal: 'Build the widget', titles: ['Write code', 'Run tests'] })]),
      sse([{ choices: [{ delta: { content: 'Second done.' } }] }]),
    ]);
    const agent = new Agent({ config: cfg(), cwd, fetchImpl });

    const out1 = await agent.runTurn('Please build the widget carefully');
    assert.equal(out1.status, 'done');
    // Request 1: goal was auto-captured before the first request and injected.
    const sys1 = (calls[0].messages as ChatMessage[])[0];
    assert.equal(sys1.role, 'system');
    assert.match(String(sys1.content), /## Task memory/);
    assert.match(String(sys1.content), /Goal: Please build the widget carefully/);
    // Request 2: after one tool round without task_list, the deterministic nudge is present.
    assert.match(String((calls[1].messages as ChatMessage[]).at(-1)!.content), /Task memory reminder: no tasks recorded/);

    // New turn: messages grow, a second request gets the task list written by the tool.
    const out2 = await agent.runTurn('Now use the task list');
    assert.equal(out2.status, 'done');
    // Request 3 = first call of turn 2: recorded request visible, tasks not yet added.
    const sys3 = (calls[2].messages as ChatMessage[])[0];
    assert.match(String(sys3.content), /Now use the task list/);
    // Request 4: task tool ran → no nudge; its result holds the tasks and the goal.
    const sys4 = (calls[3].messages as ChatMessage[]).at(-1)!;
    assert.match(String(sys4.content), /Goal: Build the widget/);
    assert.match(String(sys4.content), /\[ \] T1 Write code/);
    assert.match(String(sys4.content), /Next: T1 Write code/);
    assert.ok(!/no tasks recorded/.test(String(sys4.content)));
    assert.match(String(sys4.content), /Tasks \(0\/2 done/);
    // Persisted to disk.
    const onDisk = JSON.parse(fs.readFileSync(path.join(cwd, '.deepcode', 'tasks.json'), 'utf8')) as { goal: string; tasks: unknown[] };
    assert.equal(onDisk.goal, 'Build the widget');
    assert.equal(onDisk.tasks.length, 2);
    // Edited files are listed in the task memory block.
    agent.edits.set(path.join(cwd, 'src', 'widget.ts'), { before: null, after: 'x' });
    assert.match(agent.memoryBlock(), /Non-committed work \(outstanding/);
    assert.match(agent.memoryBlock(), /Files changed by deepcode this session: src\/widget\.ts/);
    assert.match(agent.memoryBlock(), /Git working tree: not a git repository/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('agent: context compaction drops old turns but keeps the task memory block', async () => {
  const cwd = tmp('dc-agent-compact-');
  try {
    const toolCall = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'list_dir', arguments: '{"path":"."}' } }] }, finish_reason: 'tool_calls' }] };
    const reply = (text: string, promptTokens: number) => sse([{ choices: [{ delta: { content: text } }], usage: { prompt_tokens: promptTokens, completion_tokens: 5 } }]);
    const { fetchImpl, calls } = scriptedFetch([
      sse([toolCall, { choices: [], usage: { prompt_tokens: 9000, completion_tokens: 5 } }]),
      reply('done one', 9500),
      reply('done two', 9800),
      reply('done three', 3000),
    ]);
    const agent = new Agent({ config: cfg({ DEEPCODE_CONTEXT_TOKENS: '4000', DEEPCODE_AUTO_COMPACT: 'drop' }), cwd, fetchImpl });
    let compacted: Array<[number, number, number]> = [];
    const hooks = { onCompacted: (d: number, t: number, tr: number) => compacted.push([d, t, tr]) };

    assert.equal((await agent.runTurn('remember the original goal: refactor auth', hooks)).status, 'done');
    assert.equal(compacted.length, 0, 'nothing to drop inside the first turn (tool output is recent)');
    assert.equal((await agent.runTurn('second message', hooks)).status, 'done');
    assert.equal(compacted.length, 0, 'not enough completed turns yet');
    assert.equal((await agent.runTurn('third message', hooks)).status, 'done');
    assert.equal(compacted.length, 1);
    assert.equal(compacted[0][0], 4, 'u1, assistant(tool_calls), tool, assistant dropped');
    assert.equal(compacted[0][1], 9800);

    // The compacted request starts with the system prompt, then a clean user turn.
    const msgs = calls[3].messages as ChatMessage[];
    assert.equal(msgs[0].role, 'system');
    assert.equal(msgs[1].role, 'user');
    assert.equal(msgs[1].content, 'second message');
    assert.equal(msgs[2].role, 'assistant');
    assert.equal(msgs[2].content, 'done two');
    assert.equal(msgs[3].role, 'user');
    assert.equal(msgs[3].content, 'third message');
    // Task memory survived: original goal is still in the system prompt, with the compaction note.
    assert.match(String(msgs[0].content), /Goal: remember the original goal: refactor auth/);
    assert.match(String(msgs[0].content), /4 older chat message\(s\) were dropped/);
    assert.match(String(msgs[0].content), /1\. remember the original goal: refactor auth/);
    assert.match(String(msgs[0].content), /3\. third message/);
    // The live conversation was trimmed to the kept turn.
    assert.deepEqual(agent.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
    assert.equal(agent.messages[0].content, 'second message');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('agent: long single-turn tool outputs are trimmed when over budget', async () => {
  const cwd = tmp('dc-agent-trim-');
  try {
    fs.writeFileSync(path.join(cwd, 'big.txt'), 'x'.repeat(5000) + '\n');
    const toolCall = (id: string, name: string, args: unknown, usagePrompt?: number) => {
      const chunks: unknown[] = [{ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] }];
      if (usagePrompt) chunks.push({ choices: [], usage: { prompt_tokens: usagePrompt, completion_tokens: 2 } });
      return sse(chunks);
    };
    const { fetchImpl, calls } = scriptedFetch([
      toolCall('c1', 'read_file', { path: 'big.txt' }),
      toolCall('c2', 'math_eval', { expression: '1+1' }, 9000),
      toolCall('c3', 'math_eval', { expression: '2+2' }),
      toolCall('c4', 'math_eval', { expression: '3+3' }),
      toolCall('c5', 'math_eval', { expression: '4+4' }),
      sse([{ choices: [{ delta: { content: 'done' } }] }]),
    ]);
    const agent = new Agent({ config: cfg({ DEEPCODE_CONTEXT_TOKENS: '4000', DEEPCODE_AUTO_COMPACT: 'drop' }), cwd, fetchImpl });
    const compacted: Array<[number, number, number]> = [];
    const out = await agent.runTurn('read the big file and do several small steps', { onCompacted: (d, t, tr) => compacted.push([d, t, tr]) });
    assert.equal(out.status, 'done');
    // Still inside one user turn (no eligible turn boundary), so old tool outputs get trimmed instead.
    assert.ok(compacted.some((c) => c[0] === 0 && c[2] >= 1), `expected trimmed tool results, got ${JSON.stringify(compacted)}`);
    const toolMsgs = agent.messages.filter((m) => m.role === 'tool');
    assert.ok(toolMsgs.length >= 5);
    const first = String(toolMsgs[0].content);
    assert.ok(first.length < 1200, `old big tool result should be trimmed, length ${first.length}`);
    assert.match(first, /trimmed by deepcode to stay within the context budget/);
    // The four most recent tool results stay intact.
    for (const m of toolMsgs.slice(-4)) assert.ok(!/trimmed by deepcode/.test(String(m.content)));
    assert.ok(calls.length === 6);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('DEEPCODE.md: front matter, comments, placeholders and @imports (cycle-safe)', () => {
  const cwd = tmp('dc-prompt-');
  try {
    fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, 'DEEPCODE.md'),
      ['---', 'model: deepseek-test-model', 'reasoning_effort: high', 'thinking: sometimes', 'max_tokens: 5000', 'context_tokens: 96000', '---', '# Project rules', 'Work in {{cwd}} on {{date}}.', '<!-- private note that must not be sent -->', '', '@docs/rules.md', '@docs/*.extra.md', ''].join('\n'),
    );
    fs.writeFileSync(path.join(cwd, 'docs', 'rules.md'), 'RULE-ONE: always run tests.\n@./nested.md\n');
    fs.writeFileSync(path.join(cwd, 'docs', 'nested.md'), 'NESTED-RULE: be careful.\n@../DEEPCODE.md\n'); // cycle back
    fs.writeFileSync(path.join(cwd, 'docs', 'a.extra.md'), 'EXTRA-A');
    fs.writeFileSync(path.join(cwd, 'docs', 'b.extra.md'), 'EXTRA-B');
    fs.writeFileSync(path.join(cwd, 'docs', 'c.other.md'), 'OTHER-NOT-INCLUDED');

    const parsed = parseInstructionFrontMatter(fs.readFileSync(path.join(cwd, 'DEEPCODE.md'), 'utf8'));
    assert.equal(parsed.meta.model, 'deepseek-test-model');
    assert.match(parsed.body, /# Project rules/);
    assert.ok(!parsed.body.includes('model: deepseek-test-model'));

    const text = readDeepcodeMd(cwd, os.homedir());
    assert.match(text, /RULE-ONE: always run tests\./);
    assert.match(text, /NESTED-RULE: be careful\./);
    assert.match(text, /EXTRA-A/);
    assert.match(text, /EXTRA-B/);
    assert.ok(!text.includes('OTHER-NOT-INCLUDED'));
    assert.ok(!text.includes('private note'));
    assert.ok(text.includes(cwd), '{{cwd}} placeholder expanded');
    assert.ok(!text.includes('{{date}}'));
    assert.ok(text.split('RULE-ONE').length - 1 === 1, 'cyclic import included only once');

    const sys = buildSystemPrompt(cwd);
    assert.match(sys, /Project instructions \(DEEPCODE\.md\):/);
    assert.match(sys, /RULE-ONE/);
    assert.ok(!sys.includes('private note'));
    assert.match(sys, /Task memory/);

    // Front-matter overrides fill only unset env vars.
    const env: NodeJS.ProcessEnv = {};
    const applied = applyInstructionOverrides(env, cwd);
    assert.equal(env.DEEPCODE_MODEL, 'deepseek-test-model');
    assert.equal(env.DEEPCODE_REASONING_EFFORT, 'high');
    assert.equal(env.DEEPCODE_MAX_TOKENS, '5000');
    assert.equal(env.DEEPCODE_CONTEXT_TOKENS, '96000');
    assert.equal(env.DEEPCODE_THINKING, undefined, 'invalid thinking value is skipped');
    assert.ok(applied.applied.length >= 4);
    const preset: NodeJS.ProcessEnv = { DEEPCODE_MODEL: 'from-env' };
    applyInstructionOverrides(preset, cwd);
    assert.equal(preset.DEEPCODE_MODEL, 'from-env', 'existing env var wins over front matter');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('instructions: AGENTS.md / CLAUDE.md / GEMINI.md are compatibility fallbacks only without DEEPCODE.md', () => {
  const cwd = tmp('dc-compat-');
  try {
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'AGENTS-RULE-1');
    fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'CLAUDE-RULE-1');
    const a = buildSystemPrompt(cwd);
    assert.match(a, /compatibility fallback/);
    assert.match(a, /AGENTS-RULE-1/);
    assert.ok(!a.includes('CLAUDE-RULE-1'), 'only the first fallback file is read');
    fs.writeFileSync(path.join(cwd, 'DEEPCODE.md'), 'DEEPCODE-RULE-1');
    const b = buildSystemPrompt(cwd);
    assert.match(b, /DEEPCODE-RULE-1/);
    assert.ok(!b.includes('AGENTS-RULE-1'), 'DEEPCODE.md replaces the fallback');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});


test('gitinfo: reports uncommitted changes and clean trees (skipped without git)', () => {
  let hasGit = true;
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    hasGit = false;
  }
  assert.equal(formatGitSummary(null), 'not a git repository (or git is unavailable)');
  if (!hasGit) return;
  const cwd = tmp('dc-git-');
  try {
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
    };
    assert.equal(gitStatusSummary(cwd), null, 'plain directory is not a repo');
    git('init', '-b', 'main');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'one\n');
    git('add', 'a.txt');
    git('commit', '-m', 'init');
    const clean = gitStatusSummary(cwd);
    assert.ok(clean);
    assert.equal(clean.total, 0);
    assert.match(formatGitSummary(clean), /working tree clean/);
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'two\n');
    fs.writeFileSync(path.join(cwd, 'new.txt'), 'new\n');
    const dirty = gitStatusSummary(cwd);
    assert.ok(dirty);
    assert.equal(dirty.branch, 'main');
    assert.equal(dirty.total, 2);
    const codes = dirty.changes.map((c) => `${c.code} ${c.path}`).sort().join(', ');
    assert.match(codes, /M a\.txt/);
    assert.match(codes, /\?\? new\.txt/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
