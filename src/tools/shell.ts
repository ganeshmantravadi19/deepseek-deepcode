/**
 * run_command: run a shell command in the working directory, streaming its
 * output and returning a capped transcript to the model.
 */
import { spawn, type ChildProcess, type SpawnOptions, type StdioOptions } from 'node:child_process';
import path from 'node:path';
import { capture, childEnv, findProgram, type Captured } from '../proc.ts';
import { exitFile, stopCommand, type Jobs } from '../jobs.ts';
import { fmtDuration } from '../usage.ts';
import { ToolError, type ToolDef, type ToolResult, type ToolRuntime } from './types.ts';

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

/**
 * A second Node runs a background command, for two reasons. It leaves the exit code in a file, for a later deepcode. And
 * Windows ends the programs that Node started together with Node, unless they are detached; detached ones have no
 * console, so each program they start opens a window. The second Node is detached and gives the command a hidden console.
 */
function keepRunning(log: string, file: string, args: string[], options: SpawnOptions): ChildProcess {
  const { shell, windowsVerbatimArguments } = options;
  const runner = `const [exitFile, file, args, options] = JSON.parse(process.env.DEEPCODE_JOB); delete process.env.DEEPCODE_JOB;
    const end = (code) => { process.exitCode = code; require('node:fs').writeFileSync(exitFile, String(code), { mode: 0o600 }); };
    const child = require('node:child_process').spawn(file, args, { ...options, windowsHide: true, stdio: ['ignore', 1, 2] });
    child.on('error', (e) => { console.error(e.message); end(127); }).on('exit', (code) => end(code ?? 1));`;
  return spawn(process.execPath, ['-e', runner], { ...options, shell: false, windowsVerbatimArguments: false, detached: true, env: { ...options.env, DEEPCODE_JOB: JSON.stringify([exitFile(log), file, args, { shell, windowsVerbatimArguments }]) } });
}

/** PYTHONUNBUFFERED: Python otherwise holds its output back until it ends, so a long script looks stuck. */
function start(command: string, cmd: boolean, cwd: string, background?: { fd: number; log: string }): ChildProcess {
  const output = background?.fd ?? 'pipe';
  const options = { cwd, env: { PYTHONUNBUFFERED: '1', GIT_OPTIONAL_LOCKS: '0', ...childEnv() }, windowsHide: true, stdio: ['ignore', output, output] as StdioOptions };
  const shell = process.env.DEEPCODE_SHELL?.trim();
  const run = background ? (f: string, a: string[], o: SpawnOptions): ChildProcess => keepRunning(background.log, f, a, o) : spawn;
  if (!cmd) return run(command, [], { ...options, shell: shell || true, detached: process.platform !== 'win32' });
  // cmd.exe writes in an old code page (é becomes \ufffd) unless its console was set to UTF-8 before it started. So one
  // cmd.exe sets that, in the hidden window of its own, and starts a second one for the command. The command goes through
  // a variable that is filled in after parsing (!…!), so its quotes, pipes and & reach the second one as written.
  const file = shell || process.env.ComSpec || 'cmd.exe';
  return run(file, ['/v:on', '/d', '/s', '/c', `"chcp 65001>nul&"${file}" /d /s /c "!DEEPCODE_COMMAND!""`], { ...options, env: { ...options.env, DEEPCODE_COMMAND: command }, windowsVerbatimArguments: true });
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

/** A failed command with no transcript needs an explicit, honest summary for the user and model. */
export function emptyFailureSummary(result: Pick<Captured, 'code' | 'signal' | 'timedOut' | 'cancelled' | 'output'>): string {
  if (result.code === 0 || result.timedOut || result.cancelled || result.output.trim()) return '';
  const status = result.code === null ? `signal ${result.signal ?? 'unknown'}` : `exit code ${result.code}`;
  return `Command failed with ${status} and produced no output, so it gave no diagnostic details.`;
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
    return finished('run_command', command, timeoutMs, () => start(command, cmd, rt.cwd), rt);
  },
};

/** Runs it to the end and describes the result. */
async function finished(tool: string, command: string, timeoutMs: number, begin: () => ChildProcess, rt: ToolRuntime): Promise<ToolResult> {
    let r: Captured;
    try {
      r = await capture(begin, { timeoutMs, signal: rt.signal, onOutput: rt.onOutput });
    } catch (e) {
      throw new ToolError(`Failed to start command: ${(e as Error).message}`);
    }
    const notes: string[] = [];
    if (r.timedOut) notes.push(`timed out after ${fmtDuration(timeoutMs)}`);
    if (r.cancelled) notes.push('cancelled by user');
    if (r.background) notes.push('a background program it started may still be running; its later output is not captured');
    const header = [r.code === null ? `exit ${r.signal ?? 'unknown'}` : `exit code ${r.code}`, fmtDuration(r.ms), ...notes].join(' · ');
    const summary = emptyFailureSummary(r);
    const body = r.output.trim() === '' ? (summary || '(no output)') : capOutput(r.output.replace(/\s+$/, ''));
    // Quoting breaks inline scripts, above all in cmd.exe; models then try variant after variant.
    const hint = r.code !== 0 && /\b(python[\d.]*|py|node)(\.exe)?"?\s[^|&]*-(c|e|p)\s/i.test(command) && /SyntaxError/.test(r.output) ? '\nThe quoting of an inline script often breaks like this. Write the script to a file with write_file and run that file.' : '';
    return {
      content: `[${header}]\n${r.dropped > 0 ? `… [${r.dropped} earlier characters dropped] …\n` : ''}${body}${hint}`,
      display: r.cancelled ? `${tool} cancelled · ${fmtDuration(r.ms)}` : r.timedOut ? `${tool} timed out after ${fmtDuration(timeoutMs)}` : `${tool} · exit ${r.code ?? r.signal ?? '?'} · ${fmtDuration(r.ms)}${summary ? ' · no output' : ''}`,
      ok: r.code === 0 && !r.timedOut && !r.cancelled,
    };
}

/** PowerShell 7 if it is there, else the one that comes with Windows; null where there is none. */
export const findPowerShell = (cwd: string): string | null => findProgram('pwsh', cwd) ?? (process.platform === 'win32' ? findProgram('powershell', cwd) : null);

export const powershellTool: ToolDef<RunArgs> = {
  name: 'powershell',
  description:
    'Run a PowerShell script in the working directory and return its exit code and output. Several lines are fine. Use it for Windows tasks that cmd.exe cannot do well: services, the registry, objects, multi-line scripts. The user sees the exact script and must approve it. It cannot answer prompts. Time limits are those of run_command.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The PowerShell script to run.' },
      timeout_ms: { type: 'integer', description: 'Timeout in milliseconds (default 120000, max 600000).' },
    },
    required: ['command'],
  },
  kind: 'exec',
  confirm: true,
  summarize: (a) => (a.command ?? '').split('\n')[0].slice(0, 80),
  async preview(args) {
    if (typeof args.command !== 'string' || !args.command.trim()) throw new ToolError('command must be a non-empty string.');
    return { kind: 'command', title: 'powershell', command: args.command.trim() };
  },
  async execute(args, rt) {
    if (typeof args.command !== 'string' || !args.command.trim()) throw new ToolError('command must be a non-empty string.');
    const file = findPowerShell(rt.cwd);
    if (!file) throw new ToolError('PowerShell is not installed here. Use run_command.');
    const command = args.command.trim();
    // Not -EncodedCommand: with it, PowerShell 5 writes its errors as XML.
    const script = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n${command}\nif ($?) { exit 0 } elseif ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 }`;
    if (script.length > 30_000) throw new ToolError('This script is too long to pass on. Write it to a .ps1 file and run that.');
    const raw = Number(args.timeout_ms);
    const timeoutMs = Number.isFinite(raw) && raw > 0 ? Math.min(MAX_TIMEOUT_MS, Math.max(500, Math.floor(raw))) : DEFAULT_TIMEOUT_MS;
    return finished('powershell', command, timeoutMs, () => spawn(file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-Command', script], { cwd: rt.cwd, env: { PYTHONUNBUFFERED: '1', GIT_OPTIONAL_LOCKS: '0', ...childEnv() }, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }), rt);
  },
};

function jobsOf(rt: ToolRuntime): Jobs {
  if (!rt.jobs) throw new ToolError('Background commands are not available here.');
  return rt.jobs;
}

export const runBackgroundTool: ToolDef<{ command: string }> = {
  name: 'run_background',
  description:
    'Start a shell command that runs on in the background and return at once with its id. Use it for anything that may take longer than a few minutes (training, long test suites, downloads) or that does not end by itself (a development server). Output goes to a log; read it with background_status. The user must approve it. Do not use "start /b", "&" or nohup in run_command for this.',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string', description: 'The shell command to run.' } },
    required: ['command'],
  },
  kind: 'exec',
  confirm: true,
  summarize: (a) => (a.command ?? '').split('\n')[0].slice(0, 80),
  async preview(args) {
    return { kind: 'command', title: 'run_background', command: checkedCommand(args.command).command };
  },
  async execute(args, rt) {
    const { command, cmd } = checkedCommand(args.command);
    const jobs = jobsOf(rt);
    try {
      const job = await jobs.start(command, (fd, log) => start(command, cmd, rt.cwd, { fd, log }));
      return {
        content: `${job.id} started. Log: ${job.log}\nIt runs on while you work, also after deepcode ends. You are told when it ends during a request. To look or wait: background_status. To stop it: run_command with ${stopCommand(job)}`,
        display: `run_background · ${job.id} started`,
        ok: true,
      };
    } catch (e) {
      throw new ToolError(`Failed to start command: ${(e as Error).message}`);
    }
  },
};

export const backgroundStatusTool: ToolDef<{ id?: string; wait_seconds?: number }> = {
  name: 'background_status',
  description:
    'Show the commands started with run_background: whether they still run, how they ended and the end of their output. With "id" and "wait_seconds" (max 600) it waits until that one ends or the time is up. When the rest of the work depends on a command that needs much longer, do not keep waiting: tell the user what runs and how far it is, and end your reply.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Id such as "J1" (default: all).' },
      wait_seconds: { type: 'integer', description: 'Wait up to this long for it to end (default 0).' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.id ?? 'all'}${a.wait_seconds ? ` · waits up to ${a.wait_seconds} s` : ''}`,
  async execute(args, rt) {
    const jobs = jobsOf(rt);
    const id = String(args.id ?? '').trim().toUpperCase();
    const chosen = id ? jobs.list.filter((j) => j.id === id) : jobs.list;
    if (id && !chosen.length) throw new ToolError(`No background command "${args.id}" in this session.`);
    if (!chosen.length) return { content: 'No background commands in this session.', display: 'background_status · none', ok: true };
    if (id) await jobs.wait(chosen[0], Math.min(600, Math.max(0, Number(args.wait_seconds) || 0)) * 1000, rt.signal);
    for (const j of chosen) if (j.ended) j.told = true;
    return {
      content: chosen.map((j) => `${jobs.line(j)}\n${jobs.tail(j, id ? 12_000 : 1500) || '(no output yet)'}`).join('\n\n'),
      display: `background_status · ${chosen.map((j) => `${j.id} ${j.ended || 'running'}`).join(', ')}`,
      ok: true,
    };
  },
};
