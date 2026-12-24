/**
 * Best-effort git status for the "Non-committed work" section of task memory.
 * Read-only, never throws; returns null when git is missing or cwd is not a
 * working tree.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { childEnv, findProgram } from './proc.ts';

export interface GitChange {
  /** Short porcelain status code, e.g. "M", "A", "D", "??", "R". */
  code: string;
  path: string;
}

export interface GitStatusSummary {
  branch: string;
  changes: GitChange[];
  total: number;
}

/**
 * A repository's own config can name programs that git runs while it only reports the status
 * (core.fsmonitor and content filters). Switch those off; filters from the user's config stay.
 */
function safeGitArgs(run: (args: string[]) => string): string[] {
  const off = ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];
  let listed = '';
  try {
    listed = run(['config', '--show-scope', '--name-only', '-z', '--get-regexp', '^filter\\..*\\.(clean|process|required)$']);
  } catch {
    return off; // none configured
  }
  const parts = listed.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] === 'local' || parts[i] === 'worktree') off.push('-c', parts[i + 1].endsWith('.required') ? `${parts[i + 1]}=false` : `${parts[i + 1]}=`);
  }
  return off;
}

function inRepository(cwd: string): boolean {
  if (process.env.GIT_DIR) return true;
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

export function gitStatusSummary(cwd: string, timeoutMs = 4000): GitStatusSummary | null {
  if (!inRepository(cwd)) return null; // saves starting git before every request
  const git = findProgram('git', cwd);
  if (!git) return null;
  const run = (args: string[]): string =>
    execFileSync(git, ['--no-optional-locks', '-C', cwd, ...args], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env: childEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
  let out: string;
  try {
    out = run([...safeGitArgs(run), 'status', '--porcelain=v1', '-b', '--ignore-submodules=dirty']);
  } catch {
    return null;
  }
  let branch = '';
  const changes: GitChange[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('## ')) {
      const rest = line.slice(3).trim();
      if (rest.startsWith('No commits yet on ')) branch = rest.slice('No commits yet on '.length).split(/[\s.]/)[0] ?? '';
      else if (rest.startsWith('Initial commit')) branch = '';
      else branch = rest.split(/\.\.\.|\s/)[0] ?? '';
      continue;
    }
    const code = line.slice(0, 2).trim() || '?';
    let p = line.slice(3).trim();
    if (p.includes(' -> ')) p = p.split(' -> ').pop() ?? p;
    p = p.replace(/^"|"$/g, '');
    // deepcode's own state folder is not the user's work.
    if (p && !/(^|\/)\.deepcode(\/|$)/.test(p)) changes.push({ code, path: p });
  }
  return { branch, changes, total: changes.length };
}

export function formatGitSummary(g: GitStatusSummary | null, maxFiles = 8): string {
  if (!g) return 'not a git repository (or git is unavailable)';
  if (g.total === 0) return `${g.branch ? `branch ${g.branch} · ` : ''}working tree clean (nothing uncommitted)`;
  const shown = g.changes.slice(0, maxFiles).map((c) => `${c.code} ${c.path}`).join(', ');
  const more = g.total > maxFiles ? `, … +${g.total - maxFiles} more` : '';
  return `${g.branch ? `branch ${g.branch} · ` : ''}${g.total} uncommitted change${g.total === 1 ? '' : 's'}: ${shown}${more}`;
}
