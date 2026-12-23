/**
 * Best-effort git status for the "Non-committed work" section of task memory.
 * Read-only, never throws; returns null when git is missing or cwd is not a
 * working tree.
 */
import { execFileSync } from 'node:child_process';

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

export function gitStatusSummary(cwd: string, timeoutMs = 1500): GitStatusSummary | null {
  let out: string;
  try {
    out = execFileSync('git', ['-C', cwd, 'status', '--porcelain=v1', '-b'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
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
    if (p) changes.push({ code, path: p.replace(/^"|"$/g, '') });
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
