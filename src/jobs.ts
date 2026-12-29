/**
 * Commands that run on in the background, such as a training run of an hour. Their output goes to a log file, not
 * through a pipe, so they also run on after deepcode has ended.
 */
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fmtDuration } from './usage.ts';

const MAX_RUNNING = 8;

export interface Job {
  id: string;
  command: string;
  log: string;
  pid: number;
  startedAt: number;
  endedAt?: number;
  /** How it ended, such as "exit code 0"; empty while it runs. */
  ended: string;
  /** The model has seen that it ended. */
  told: boolean;
}

/** The program that runs a command leaves its exit code here, for a later deepcode. */
export const exitFile = (log: string): string => `${log}.exit`;

/** How a command of an earlier deepcode stands. Its number may belong to another program after a restart of the computer. */
function look(job: Job): void {
  try {
    const code = fs.readFileSync(exitFile(job.log), 'utf8').trim();
    job.ended = `exit code ${code || '?'}`;
    job.endedAt = fs.statSync(exitFile(job.log)).mtimeMs;
    return;
  } catch {
    // no exit code yet
  }
  let alive = job.startedAt > Date.now() - os.uptime() * 1000;
  try {
    if (alive) process.kill(job.pid, 0);
  } catch (e) {
    alive = (e as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (alive) return;
  job.ended = 'an unknown exit code';
  job.endedAt = Date.now();
}

export class Jobs {
  private readonly all: Job[] = [];
  /** Commands that an earlier deepcode started: nothing tells us when they end. */
  private readonly earlier = new Set<Job>();
  private dir = '';
  private readonly waiting = new Set<() => void>();

  get list(): readonly Job[] {
    for (const j of this.earlier) {
      look(j);
      if (j.ended) this.earlier.delete(j);
    }
    return this.all;
  }

  /** Take over the commands of a saved conversation. */
  restore(jobs: Job[]): void {
    for (const j of jobs) {
      if (!j || typeof j.id !== 'string' || typeof j.command !== 'string' || typeof j.log !== 'string' || !Number.isInteger(j.pid) || j.pid <= 0) continue;
      const job = { ...j, ended: String(j.ended ?? '') };
      this.all.push(job);
      if (!job.ended) this.earlier.add(job);
    }
  }

  get running(): Job[] {
    return this.list.filter((j) => !j.ended);
  }

  /** `start` gets the log file to write to. */
  async start(command: string, start: (fd: number, log: string) => ChildProcess): Promise<Job> {
    if (this.running.length >= MAX_RUNNING) throw new Error(`${MAX_RUNNING} background commands are running already`);
    this.dir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'deepcode-jobs-'));
    const id = `J${this.all.length + 1}`;
    const log = path.join(this.dir, `${id}.log`);
    const fd = fs.openSync(log, 'w', 0o600);
    let child: ChildProcess;
    try {
      child = start(fd, log);
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } finally {
      fs.closeSync(fd);
    }
    const job: Job = { id, command, log, pid: child.pid!, startedAt: Date.now(), ended: '', told: false };
    this.all.push(job);
    child.on('error', () => undefined);
    child.once('exit', (code, signal) => {
      job.ended = code === null ? `signal ${signal ?? '?'}` : `exit code ${code}`;
      job.endedAt = Date.now();
      for (const wake of [...this.waiting]) wake();
    });
    child.unref(); // does not keep deepcode open
    return job;
  }

  /** Wait until the job ends, the time is up or the turn is cancelled. */
  wait(job: Job, ms: number, signal?: AbortSignal): Promise<void> {
    if (job.ended || ms <= 0 || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        clearInterval(poll);
        this.waiting.delete(check);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const check = (): void => {
        if (job.ended) finish();
      };
      const timer = setTimeout(finish, ms);
      const poll = setInterval(() => void (this.list, check()), 500);
      this.waiting.add(check);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  /** The end of a job's output. */
  tail(job: Job, chars: number): string {
    try {
      const fd = fs.openSync(job.log, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const buf = Buffer.alloc(Math.min(size, chars * 4));
        const read = fs.readSync(fd, buf, 0, buf.length, size - buf.length);
        const text = buf.toString('utf8', 0, read).trimEnd();
        return text.length > chars || size > buf.length ? `… [earlier output is in ${job.log}] …\n${text.slice(-chars)}` : text;
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      return `(the log could not be read: ${(e as Error).message})`;
    }
  }

  line(job: Job): string {
    const command = job.command.replace(/\s+/g, ' ');
    return `${job.id} · ${job.ended ? `ended with ${job.ended}` : 'running'} · ${fmtDuration((job.endedAt ?? Date.now()) - job.startedAt)} · ${command.length > 120 ? command.slice(0, 119) + '…' : command}`;
  }
}

/** How to stop a job, for the model. */
export const stopCommand = (job: Job): string => (process.platform === 'win32' ? `taskkill /PID ${job.pid} /T /F` : `kill -- -${job.pid}`);
