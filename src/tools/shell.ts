/**
 * run_command: run a shell command in the working directory, streaming its
 * output and returning a capped transcript to the model.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fmtDuration } from '../usage.ts';
import { ToolError, type ToolDef } from './types.ts';

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
const MAX_CAPTURE = 2_000_000;
const HEAD_CHARS = 15_000;
const TAIL_CHARS = 45_000;

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    // fall through to child.kill
  }
  try {
    child.kill();
  } catch {
    // already gone
  }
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
    'Run a shell command in the working directory and return its exit code and output (stdout and stderr combined). The user sees the exact command and must approve it. Use it for tests, builds, running scripts and inspecting the environment. Avoid interactive or long-running servers; a timeout kills the command (default 120 s, max 10 min).',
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
    if (typeof args.command !== 'string' || args.command.trim() === '') {
      throw new ToolError('command must be a non-empty string.');
    }
    return { kind: 'command', title: 'run_command', command: args.command };
  },
  async execute(args, rt) {
    if (typeof args.command !== 'string' || args.command.trim() === '') {
      throw new ToolError('command must be a non-empty string.');
    }
    const rawTimeout = Number(args.timeout_ms);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(MAX_TIMEOUT_MS, Math.max(500, Math.floor(rawTimeout))) : DEFAULT_TIMEOUT_MS;
    const started = Date.now();

    return await new Promise((resolve, reject) => {
      const shell = process.env.DEEPCODE_SHELL?.trim() || true;
      let child: ChildProcess;
      try {
        child = spawn(args.command, {
          cwd: rt.cwd,
          shell,
          env: process.env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        reject(new ToolError(`Failed to start command: ${(e as Error).message}`));
        return;
      }

      let output = '';
      let dropped = 0;
      const append = (chunk: string): void => {
        output += chunk;
        if (output.length > MAX_CAPTURE) {
          const cut = output.length - MAX_CAPTURE + 200_000;
          output = output.slice(cut);
          dropped += cut;
        }
        rt.onOutput?.(chunk);
      };
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);

      let timedOut = false;
      let cancelled = false;
      let settled = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null, extraError?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rt.signal?.removeEventListener('abort', onAbort);
        const ms = Date.now() - started;
        const notes: string[] = [];
        if (timedOut) notes.push(`timed out after ${fmtDuration(timeoutMs)}`);
        if (cancelled) notes.push('cancelled by user');
        if (extraError) notes.push(extraError);
        const headerBits = [code === null ? `exit ${signal ?? 'unknown'}` : `exit code ${code}`, fmtDuration(ms), ...notes];
        const body = output.trim() === '' ? '(no output)' : output.replace(/\s+$/, '');
        const content = `[${headerBits.join(' · ')}]\n${dropped > 0 ? `… [${dropped} earlier characters dropped] …\n` : ''}${body}`;
        const status = code === 0 && !timedOut && !cancelled;
        const display = cancelled
          ? `run_command cancelled · ${fmtDuration(ms)}`
          : timedOut
            ? `run_command timed out after ${fmtDuration(timeoutMs)}`
            : `run_command · exit ${code ?? signal ?? '?'} · ${fmtDuration(ms)}`;
        resolve({ content, display, ok: status });
      };

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rt.signal?.removeEventListener('abort', onAbort);
        reject(new ToolError(`Failed to start command: ${err.message}`));
      });
      child.on('close', (code, signal) => finish(code, signal));

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);

      const onAbort = (): void => {
        cancelled = true;
        killTree(child);
      };
      if (rt.signal?.aborted) onAbort();
      else rt.signal?.addEventListener('abort', onAbort, { once: true });
    });
  },
};
