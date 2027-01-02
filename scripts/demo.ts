/**
 * Render a static preview of the deepcode UI components (no API key or TTY needed).
 * Usage: node scripts/demo.ts [--plain]
 */
import { setColorEnabled, stripAnsi } from '../src/ansi.ts';
import { summarizeDiff } from '../src/diff.ts';
import { renderMarkdown } from '../src/markdown.ts';
import { approvalLines, bannerLines, commandCardLines, diffCardLines, helpLines, spinnerLine, statsLine, statusLine, thoughtSummary, thinkingTailBox, toolEndLine } from '../src/ui.ts';

const plain = process.argv.includes('--plain');
setColorEnabled(!plain);
const width = 86;
const out: string[] = [];
const push = (...lines: string[]): void => {
  out.push(...lines);
};

push(...bannerLines({ model: 'deepseek-flash', cwd: 'C:\\Users\\you\\projects\\acme-api', thinking: 'on', approveMode: 'ask', width, plugins: [{ name: 'graphics', tools: ['svg_chart', 'ascii_chart'], skills: ['chart-craft'] }, { name: 'gpu', tools: ['gpu_status', 'gpu_fit'], skills: ['gpu-tuning'] }] }).map((l) => '  ' + l));
push('');
push(statusLine({ model: 'deepseek-flash', thinking: 'collapse', tokens: 12430, costUsd: 0.0041, edits: 2 }));
push('');
push('  ' + '\x1b[1m\x1b[38;2;94;234;212m❯ \x1b[0m' + '\x1b[38;2;248;250;252mwhy does the retry test flake?\x1b[0m');
push('');
push(...thinkingTailBox('The test asserts len(retries) == 3, but the client backs off with jitter; sometimes the third attempt is still sleeping when the assertion runs.\nI should read tests/test_retry.py and client.py before editing.', width, '1.8s · 212 chars').map((l) => '  ' + l));
push('');
push(thoughtSummary(4200, 1830, true));
push('');
push(...renderMarkdown('The flake is a **race condition** in `tests/test_retry.py`: the test patches `sleep` but the client calls `asyncio.sleep`.\n\n1. Patch `client.asyncio.sleep` instead\n2. Await the background task before asserting\n\n```python\nasync def test_retry(monkeypatch):\n    monkeypatch.setattr(client.asyncio, "sleep", fake_sleep)\n```\n\n| Step | Status |\n|---|---|\n| Read test | done |\n| Fix patch target | pending |', width).map((l) => '  ' + l));
push('');
push('  ' + statsLine({ prompt: 5120, completion: 342, reasoning: 1180, costUsd: 0.0017, durationMs: 4200 }));
push('');
push(toolEndLine('read_file', { content: '', display: 'read_file tests/test_retry.py · 84 lines', ok: true }));
push('  ' + toolEndLine('run_command', { content: '', display: 'run_command · exit 1 · 0.8s', ok: false }).trimStart());
push('');
const diff = summarizeDiff('async def test_retry(monkeypatch):\n    monkeypatch.setattr(client, "sleep", fake_sleep)\n    await run()\n', 'async def test_retry(monkeypatch):\n    monkeypatch.setattr(client.asyncio, "sleep", fake_sleep)\n    await run()\n    await client.drain()\n', 3);
push(...diffCardLines({ title: 'edit_file · tests/test_retry.py', rows: diff.rows, add: diff.add, del: diff.del, width }).map((l) => '  ' + l));
push(...approvalLines('edit_file', 'diff', 0));
push('');
push(...commandCardLines('pytest tests/test_retry.py -x -q --count=20', width).map((l) => '  ' + l));
push(...approvalLines('run_command', 'command', 1));
push('');
push('  ' + spinnerLine('⠹', 'Thinking', 1234, '340 chars'));
push('');
push(...helpLines(width).slice(0, 8).map((l) => '  ' + l));

const text = out.join('\n') + '\n';
process.stdout.write(plain ? stripAnsi(text) : text);
