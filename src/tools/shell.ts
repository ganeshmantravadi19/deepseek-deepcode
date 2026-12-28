/**
 * run_command: run a shell command in the working directory, streaming its
 * output and returning a capped transcript to the model.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { capture, childEnv, type Captured } from '../proc.ts';
import { fmtDuration } from '../usage.ts';
import { ToolError, type ToolDef } from './types.ts';

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
const HEAD_CHARS = 15_000;
const TAIL_CHARS = 45_000;

/** The command, checked. cmd.exe runs only the first line of a multi-line command, so those are refused instead of half-run. */
function checkedCommand(command: unknown): { command: string; cmd: boolean } {
  if (typeof command !== 'string' || command.trim() === '') throw new ToolError('command must be a non-empty string.');
  const text = command.trim();
  const shell = process.env.DEEPCODE_SHELL?.trim() || process.env.ComSpec || 'cmd.exe';
  const cmd = process.platform === 'win32' && /^cmd(\.exe)?$/i.test(path.win32.basename(shell));
  if (cmd && /[\r\n]/.test(text)) {
    throw new ToolError('cmd.exe runs only the first line of a multi-line command, so nothing was run. Join the steps on one line with &&, or write them to a script file and run that.');
  }
  return { command: text, cmd };
}

function start(command: string, cmd: boolean, cwd: string): ChildProcess {
  const options = { cwd, env: childEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'] };
  const shell = process.env.DEEPCODE_SHELL?.trim();
  if (!cmd) return spawn(command, { ...options, shell: shell || true, detached: process.platform !== 'win32' });
  // cmd.exe writes in an old code page (é becomes \ufffd) unless its console was set to UTF-8 before it started. So one
  // cmd.exe sets that, in the hidden window of its own, and starts a second one for the command. The command goes through
  // a variable that is filled in after parsing (!…!), so its quotes, pipes and & reach the second one as written.
  const file = shell || process.env.ComSpec || 'cmd.exe';
  return spawn(file, ['/v:on', '/d', '/s', '/c', `"chcp 65001>nul&"${file}" /d /s /c "!DEEPCODE_COMMAND!""`], { ...options, env: { ...options.env, DEEPCODE_COMMAND: command }, windowsVerbatimArguments: true });
}

export function capOutput(text: string): string {
  if (text.length <= HEAD_CHARS + TAIL_CHARS) return text;
  const omitted = text.length - HEAD_CHARS - TAIL_CHARS;
  return (
    text.slice(0, HEAD_CHARS) +
    `\n… [${omitted} characters of output omitted] …\n` +
    text.slice(text.length - TAIL_CHARS)
  );
}

interface RunArgs {
  command: string;
  timeout_ms?: number;
}

export const runCommandTool: ToolDef<RunArgs> = {
  name: 'run_command',
  description:
    'Run a shell command in the working directory and return its exit code and output (stdout and stderr combined). The user sees the exact command and must approve it. Use it for tests, builds, running scripts and inspecting the environment. Avoid interactive or long-running servers; a timeout kills the command (default 120 s, max 10 min). On Windows with cmd.exe the command must be one line: join steps with &&.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The shell command to run.' },
      timeout_ms: { type: 'integer', description: 'Timeout in milliseconds (default 120000, max 600000).' },
    },
    required: ['command'],
  },
  kind: 'exec',
  confirm: true,
  summarize: (a) => (a.command ?? '').split('\n')[0].slice(0, 80),
  async preview(args) {
    const { command } = checkedCommand(args.command);
    return { kind: 'command', title: 'run_command', command };
  },
  async execute(args, rt) {
    const { command, cmd } = checkedCommand(args.command);
    const rawTimeout = Number(args.timeout_ms);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(MAX_TIMEOUT_MS, Math.max(500, Math.floor(rawTimeout))) : DEFAULT_TIMEOUT_MS;
    let r: Captured;
    try {
      r = await capture(() => start(command, cmd, rt.cwd), { timeoutMs, signal: rt.signal, onOutput: rt.onOutput });
    } catch (e) {
      throw new ToolError(`Failed to start command: ${(e as Error).message}`);
    }
    const notes: string[] = [];
    if (r.timedOut) notes.push(`timed out after ${fmtDuration(timeoutMs)}`);
    if (r.cancelled) notes.push('cancelled by user');
    if (r.background) notes.push('a background program it started may still be running; its later output is not captured');
    const header = [r.code === null ? `exit ${r.signal ?? 'unknown'}` : `exit code ${r.code}`, fmtDuration(r.ms), ...notes].join(' · ');
    const body = r.output.trim() === '' ? '(no output)' : capOutput(r.output.replace(/\s+$/, ''));
    return {
      content: `[${header}]\n${r.dropped > 0 ? `… [${r.dropped} earlier characters dropped] …\n` : ''}${body}`,
      display: r.cancelled ? `run_command cancelled · ${fmtDuration(r.ms)}` : r.timedOut ? `run_command timed out after ${fmtDuration(timeoutMs)}` : `run_command · exit ${r.code ?? r.signal ?? '?'} · ${fmtDuration(r.ms)}`,
      ok: r.code === 0 && !r.timedOut && !r.cancelled,
    };
  },
};
