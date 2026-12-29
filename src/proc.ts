/**
 * Starting and stopping other programs safely.
 *
 * Windows looks for a bare program name in the current folder first, so a project
 * could ship its own git.exe. Programs are therefore looked up on PATH here, and
 * never taken from the project folder.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolError, type ToolResult, type ToolRuntime } from './tools/types.ts';

/** True when `target` is `root` or lies below it (plain path comparison; links are not followed). */
export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || !(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel));
}

/** Absolute path of a program on PATH, or null. Relative PATH entries and entries inside the project are skipped. */
export function findProgram(name: string, cwd: string = process.cwd(), searchPath: string = process.env.PATH ?? ''): string | null {
  const project = path.resolve(cwd);
  // Someone who works from their home folder keeps ordinary user-level programs below it.
  const projectIsHome = isInside(project, os.homedir());
  const exts = process.platform === 'win32' ? ['.exe', '.com'] : [''];
  for (const entry of searchPath.split(path.delimiter)) {
    const dir = entry.replace(/^"|"$/g, '');
    if (!dir || !path.isAbsolute(dir)) continue;
    if (path.resolve(dir) === project || (!projectIsHome && isInside(project, dir))) continue;
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      try {
        if (!fs.statSync(file).isFile()) continue;
        if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {
        // not here
      }
    }
  }
  return null;
}

const SECRET_ENV = ['DEEPSEEK_API_KEY', 'A2A_API_KEY'];

/** Environment for commands and plugins: deepcode's own keys are left out unless DEEPCODE_PASS_KEYS=1. */
export function childEnv(): NodeJS.ProcessEnv {
  if (process.env.DEEPCODE_PASS_KEYS === '1') return process.env;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // with it, node --test passes without running anything
  for (const key of Object.keys(env)) if (SECRET_ENV.includes(key.toUpperCase())) delete env[key];
  return env;
}

/** Kill a program and everything it started. On POSIX the child must have been started with `detached: true`. */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      spawnSync(taskkill, ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    // fall through to child.kill
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // already gone
  }
}

/** How long to wait for output pipes that a background program still holds open. */
const PIPE_GRACE_MS = 2000;
const MAX_CAPTURE = 2_000_000;

export interface Captured {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  /** Characters dropped from the start of the output. */
  dropped: number;
  ms: number;
  timedOut: boolean;
  cancelled: boolean;
  /** The program ended, but something it started still holds its output. */
  background: boolean;
}

/** Run a program to the end, or until the time limit or a cancel, and always return soon after either. */
export function capture(start: () => ChildProcess, opts: { timeoutMs: number; signal?: AbortSignal; onOutput?: (chunk: string) => void }): Promise<Captured> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let child: ChildProcess;
    try {
      child = start();
    } catch (e) {
      reject(e);
      return;
    }
    let output = '';
    let dropped = 0;
    let lastOutput = started;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const append = (chunk: string): void => {
      if (settled) return;
      lastOutput = Date.now();
      output += chunk;
      if (output.length > MAX_CAPTURE) {
        const cut = output.length - MAX_CAPTURE + 200_000;
        output = output.slice(cut);
        dropped += cut;
      }
      opts.onOutput?.(chunk);
    };
    for (const s of [child.stdout, child.stderr]) {
      s?.setEncoding('utf8');
      s?.on('data', append);
      s?.on('error', () => undefined);
    }
    const cleanUp = (): void => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null, background: boolean): void => {
      if (settled) return;
      cleanUp();
      if (background) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
      resolve({ code, signal, output, dropped, ms: Date.now() - started, timedOut, cancelled, background });
    };
    // Leave the output pipes behind if they stay open after the program itself is gone.
    const waitForPipes = (): void => {
      clearTimeout(grace);
      const quiet = Date.now() - lastOutput;
      grace = setTimeout(() => {
        if (timedOut || cancelled || Date.now() - lastOutput >= PIPE_GRACE_MS) finish(child.exitCode, child.signalCode, true);
        else waitForPipes();
      }, timedOut || cancelled ? PIPE_GRACE_MS : Math.max(50, PIPE_GRACE_MS - quiet));
    };
    const stop = (): void => {
      killTree(child);
      waitForPipes();
    };
    const onAbort = (): void => {
      if (settled || cancelled) return;
      cancelled = true;
      stop();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    child.on('error', (err) => {
      if (settled) return;
      cleanUp();
      reject(err);
    });
    child.on('exit', () => {
      if (!settled) waitForPipes();
    });
    child.on('close', (code, signal) => finish(code, signal, false));
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Run an installed command-line program (no shell) for cloud_cli and kubectl_cli. */
export async function runCli(tool: string, bin: string, argv: string[], timeout: unknown, rt: ToolRuntime, missing: string): Promise<ToolResult> {
  const timeoutMs = Math.max(2000, Math.min(300_000, Math.floor(Number(timeout) || 90_000)));
  const file = findProgram(bin, rt.cwd);
  if (!file) throw new ToolError(missing);
  let r: Captured;
  try {
    r = await capture(() => spawn(file, argv, { cwd: rt.cwd, env: childEnv(), shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }), { timeoutMs, signal: rt.signal, onOutput: rt.onOutput });
  } catch (e) {
    throw new ToolError(`Failed to start ${bin}: ${(e as Error).message}`);
  }
  const notes = [r.timedOut ? `timed out after ${r.ms}ms` : '', r.cancelled ? 'cancelled by user' : ''].filter(Boolean);
  const all = r.output.replace(/\s+$/, '');
  const body = all === '' ? '(no output)' : all.length > 60_000 ? `${all.slice(0, 60_000)}\n… [${all.length - 60_000} more characters not shown]` : all;
  const exit = r.code === null ? `exit ${r.signal ?? '?'}` : `exit code ${r.code}`;
  return {
    content: `[${[exit, `${r.ms}ms`, ...notes].join(' · ')}]\n${body}`,
    display: `${tool} ${argv.slice(0, 3).join(' ')} · ${r.timedOut ? 'timed out' : r.cancelled ? 'cancelled' : `exit ${r.code ?? r.signal ?? '?'}`}`,
    ok: r.code === 0 && !r.timedOut && !r.cancelled,
  };
}
