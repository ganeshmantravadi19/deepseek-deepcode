/**
 * Persistent task memory for the agent.
 *
 * Weaker models forget what the user asked for across long tool loops, after
 * context compaction, or when a session is resumed. deepcode therefore keeps
 * the goal, the task list, the user's requests and the edited files in
 * `.deepcode/tasks.json`, and injects a compact, code-rendered "Task memory"
 * block into EVERY model request (system prompt). The model updates the list
 * through the `task_list` tool; the block is rebuilt from disk each time, so
 * it cannot drift or be forgotten.
 */
import fs from 'node:fs';
import path from 'node:path';
import { formatGitSummary, type GitStatusSummary } from './gitinfo.ts';

export type TaskStatus = 'pending' | 'in_progress' | 'done' | 'blocked' | 'cancelled';

export const TASK_STATUSES: TaskStatus[] = ['pending', 'in_progress', 'done', 'blocked', 'cancelled'];

export interface TaskItem {
  id: string;
  title: string;
  status: TaskStatus;
  note?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskState {
  goal: string;
  goalUpdatedAt: string;
  tasks: TaskItem[];
  /** Recent user messages (oldest → newest), so the original request survives compaction and restarts. */
  requests: string[];
  nextId: number;
}

export interface TaskCounts {
  total: number;
  done: number;
  inProgress: number;
  pending: number;
  blocked: number;
  cancelled: number;
}

const MAX_GOAL = 400;
const MAX_TITLE = 200;
const MAX_NOTE = 300;
const MAX_REQUEST = 300;
const MAX_REQUESTS = 30;

export function taskCounts(state: TaskState): TaskCounts {
  const c: TaskCounts = { total: state.tasks.length, done: 0, inProgress: 0, pending: 0, blocked: 0, cancelled: 0 };
  for (const t of state.tasks) {
    if (t.status === 'done') c.done++;
    else if (t.status === 'in_progress') c.inProgress++;
    else if (t.status === 'pending') c.pending++;
    else if (t.status === 'blocked') c.blocked++;
    else if (t.status === 'cancelled') c.cancelled++;
  }
  return c;
}

function emptyState(): TaskState {
  return { goal: '', goalUpdatedAt: '', tasks: [], requests: [], nextId: 1 };
}

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

const STATUS_MARK: Record<TaskStatus, string> = {
  pending: '[ ]',
  in_progress: '[~]',
  done: '[x]',
  blocked: '[!]',
  cancelled: '[-]',
};

export function checklistLines(state: TaskState): string[] {
  return state.tasks.map((t) => {
    const extra = [t.status === 'in_progress' ? 'in progress' : t.status === 'blocked' ? 'blocked' : t.status === 'cancelled' ? 'cancelled' : '', t.note ? t.note : '']
      .filter(Boolean)
      .join(' — ');
    return `${STATUS_MARK[t.status]} ${t.id} ${t.title}${extra ? ` — ${extra}` : ''}`;
  });
}

export function nextTask(state: TaskState): TaskItem | undefined {
  return state.tasks.find((t) => t.status === 'in_progress') ?? state.tasks.find((t) => t.status === 'pending');
}

export interface MemoryBlockOptions {
  /** How many older messages were dropped by context compaction (shown as a note). */
  compactedMessages?: number;
  /** Files changed this session (shown so the model remembers its footprint). */
  editedFiles?: string[];
  /** Optional deterministic reminder appended at the end of the block. */
  nudge?: string;
  /** Git working-tree status (uncommitted changes), when cwd is a git repo. */
  git?: GitStatusSummary | null;
}

/**
 * Render the task-memory block injected into the system prompt on every request.
 * Deterministic; built purely from state so it never drifts.
 */
export function renderMemoryBlock(state: TaskState, opts: MemoryBlockOptions = {}): string {
  const hasContent = state.goal || state.tasks.length || state.requests.length || (opts.editedFiles && opts.editedFiles.length) || opts.compactedMessages;
  if (!hasContent) return '';
  const lines: string[] = ['## Task memory (persisted by deepcode in .deepcode/tasks.json; rebuilt from disk on every request — trust it over your recollection)'];
  lines.push(`Goal: ${state.goal ? clip(state.goal, MAX_GOAL) : '(no goal recorded yet — call task_list set_goal with the user\'s request)'}`);
  if (state.requests.length) {
    const recent = state.requests.slice(-12);
    const omitted = state.requests.length - recent.length;
    lines.push('User requests so far (oldest → newest):');
    if (omitted > 0) lines.push(`  … ${omitted} older request(s) omitted`);
    recent.forEach((r, i) => lines.push(`  ${omitted + i + 1}. ${clip(r, 180)}`));
  }
  if (state.tasks.length) {
    const c = taskCounts(state);
    lines.push(`Tasks (${c.done}/${c.total} done${c.inProgress ? `, ${c.inProgress} in progress` : ''}${c.blocked ? `, ${c.blocked} blocked` : ''}):`);
    const shown = state.tasks.slice(0, 40);
    for (const l of checklistLines({ ...state, tasks: shown })) lines.push('  ' + l);
    if (state.tasks.length > shown.length) lines.push(`  … ${state.tasks.length - shown.length} more task(s)`);
    const nxt = nextTask(state);
    if (nxt) lines.push(`Next: ${nxt.id} ${nxt.title}`);
  } else {
    lines.push('Tasks: (none recorded yet)');
  }
  // "Non-committed work": everything still outstanding — unfinished tasks, uncommitted
  // files in git and files deepcode touched this session. It is rebuilt from disk every
  // request, so it is the reliable hand-off list after context compaction.
  const inProgress = state.tasks.filter((t) => t.status === 'in_progress');
  const pending = state.tasks.filter((t) => t.status === 'pending');
  const blocked = state.tasks.filter((t) => t.status === 'blocked');
  const fmtT = (t: TaskItem): string => `${t.id} ${t.title}${t.note ? ` — ${t.note}` : ''}`;
  const edited = opts.editedFiles ?? [];
  const gitDirty = !!opts.git && opts.git.total > 0;
  const gitText = formatGitSummary(opts.git ?? null);
  const anythingOutstanding = inProgress.length + pending.length + blocked.length > 0 || gitDirty || edited.length > 0;
  // Only shown when something is actually outstanding: if the code is fresh (clean tree,
  // nothing pending, nothing edited) this section is omitted entirely to keep the prompt lean.
  if (anythingOutstanding) {
    lines.push('', 'Non-committed work (outstanding — not finished / not committed; finish or commit these before wrapping up):');
    if (inProgress.length) lines.push(`  In progress: ${inProgress.map(fmtT).join('; ')}`);
    if (pending.length) lines.push(`  Pending: ${pending.map((t) => `${t.id} ${t.title}`).join('; ')}`);
    if (blocked.length) lines.push(`  Blocked: ${blocked.map(fmtT).join('; ')}`);
    if (gitDirty || pending.length + inProgress.length + blocked.length > 0 || edited.length > 0) lines.push(`  Git working tree: ${gitText}`);
    if (edited.length) lines.push(`  Files changed by deepcode this session: ${edited.slice(0, 25).join(', ')}${edited.length > 25 ? `, … +${edited.length - 25}` : ''}`);
  }
  if (opts.compactedMessages) lines.push(`Note: ${opts.compactedMessages} older chat message(s) were dropped to stay within the context limit; the goal, tasks, non-committed work, user requests and changed files above are kept.`);
  if (opts.nudge) lines.push(opts.nudge);
  return lines.join('\n');
}

export class TaskStore {
  readonly file: string;
  readonly dir: string;
  private state: TaskState;

  constructor(cwd: string) {
    this.dir = path.join(cwd, '.deepcode');
    this.file = path.join(this.dir, 'tasks.json');
    this.state = this.read();
  }

  private read(): TaskState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<TaskState>;
      const tasks: TaskItem[] = Array.isArray(raw.tasks)
        ? raw.tasks
            .filter((t): t is TaskItem => !!t && typeof t.id === 'string' && typeof t.title === 'string')
            .map((t) => ({ ...t, status: TASK_STATUSES.includes(t.status) ? t.status : 'pending' }))
        : [];
      const maxId = tasks.reduce((m, t) => {
        const n = Number(/^T(\d+)$/.exec(t.id)?.[1] ?? 0);
        return Math.max(m, n);
      }, 0);
      return {
        goal: typeof raw.goal === 'string' ? raw.goal : '',
        goalUpdatedAt: typeof raw.goalUpdatedAt === 'string' ? raw.goalUpdatedAt : '',
        tasks,
        requests: Array.isArray(raw.requests) ? raw.requests.filter((r): r is string => typeof r === 'string').slice(-MAX_REQUESTS) : [],
        nextId: Math.max(typeof raw.nextId === 'number' ? raw.nextId : 1, maxId + 1),
      };
    } catch {
      return emptyState();
    }
  }

  getState(): TaskState {
    return this.state;
  }

  counts(): TaskCounts {
    return taskCounts(this.state);
  }

  exists(): boolean {
    return fs.existsSync(this.file);
  }

  save(): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
  }

  private now(): string {
    return new Date().toISOString();
  }

  setGoal(goal: string): string {
    const g = clip(goal, MAX_GOAL);
    this.state.goal = g;
    this.state.goalUpdatedAt = this.now();
    this.save();
    return g;
  }

  /** Remember a user message (truncated); keeps the most recent MAX_REQUESTS. */
  recordRequest(text: string): void {
    const r = clip(text, MAX_REQUEST);
    if (!r) return;
    this.state.requests.push(r);
    if (this.state.requests.length > MAX_REQUESTS) this.state.requests.splice(0, this.state.requests.length - MAX_REQUESTS);
    this.save();
  }

  add(title: string, status: TaskStatus = 'pending', note?: string): TaskItem {
    const t: TaskItem = {
      id: `T${this.state.nextId++}`,
      title: clip(title, MAX_TITLE) || '(untitled task)',
      status: TASK_STATUSES.includes(status) ? status : 'pending',
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    if (note) t.note = clip(note, MAX_NOTE);
    this.state.tasks.push(t);
    this.save();
    return t;
  }

  find(id: string): TaskItem | undefined {
    const norm = id.trim().toUpperCase().replace(/^#/, '');
    return this.state.tasks.find((t) => t.id.toUpperCase() === norm || t.id.toUpperCase() === `T${norm}`);
  }

  update(id: string, patch: { status?: TaskStatus; title?: string; note?: string }): TaskItem | undefined {
    const t = this.find(id);
    if (!t) return undefined;
    if (patch.status) t.status = patch.status;
    if (patch.title !== undefined && patch.title.trim()) t.title = clip(patch.title, MAX_TITLE);
    if (patch.note !== undefined) {
      const n = clip(patch.note, MAX_NOTE);
      if (n) t.note = n;
      else delete t.note;
    }
    t.updatedAt = this.now();
    this.save();
    return t;
  }

  remove(id: string): boolean {
    const t = this.find(id);
    if (!t) return false;
    this.state.tasks = this.state.tasks.filter((x) => x !== t);
    this.save();
    return true;
  }

  /** Reset goal, tasks and request log (the file stays, empty). */
  clear(): void {
    const keepReq = false;
    this.state = emptyState();
    if (keepReq) return;
    this.save();
  }

  memoryBlock(opts: MemoryBlockOptions = {}): string {
    return renderMemoryBlock(this.state, opts);
  }
}
