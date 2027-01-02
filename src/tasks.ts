/**
 * Persistent task memory for the agent.
 *
 * Weaker models forget what the user asked for across long tool loops, after
 * context compaction, or when a session is resumed. deepcode therefore keeps
 * the goal, the task list, the user's requests and the edited files in
 * `.deepcode/tasks.json`, and injects a compact, code-rendered "Task memory"
 * block into every model request (system prompt). The model updates the list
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
const MAX_REQUEST = 4000;
/** The newest requests are shown in full: "continue" often stands for the one before it. */
const FULL_REQUESTS = 3;
const SHOWN_DONE = 5;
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

/** Keys that a user pastes along with a request do not belong in a project file. */
export const withoutKeys = (s: string): string => s.replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-…');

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
  /** When this conversation was reopened. */
  resumed?: string;
  /** Commands started in the background, one line each. */
  jobs?: string[];
  /** Git working-tree status (uncommitted changes), when cwd is a git repo. */
  git?: GitStatusSummary | null;
}

/**
 * Render the task-memory block injected into the system prompt on every request.
 * Deterministic; built purely from state so it never drifts.
 */
export function renderMemoryBlock(state: TaskState, opts: MemoryBlockOptions = {}): string {
  const hasContent = state.goal || state.tasks.length || state.requests.length || (opts.editedFiles && opts.editedFiles.length) || opts.jobs?.length || opts.compactedMessages;
  if (!hasContent) return '';
  const lines: string[] = ['## Task memory (persisted by deepcode in .deepcode/tasks.json; as it was when this request of the user began or the chat was last shortened. Trust it over your recollection; only task_list results further down are newer)'];
  lines.push(`Goal: ${state.goal ? clip(state.goal, MAX_GOAL) : '(no goal recorded yet — call task_list set_goal with the user\'s request)'}`);
  if (state.requests.length) {
    const recent = state.requests.slice(-12);
    const omitted = state.requests.length - recent.length;
    lines.push('User requests so far (oldest → newest):');
    if (omitted > 0) lines.push(`  … ${omitted} older request(s) omitted`);
    recent.forEach((r, i) => lines.push(`  ${omitted + i + 1}. ${clip(r, i >= recent.length - FULL_REQUESTS ? MAX_REQUEST : 180)}`));
  }
  if (state.tasks.length) {
    const c = taskCounts(state);
    lines.push(`Tasks (${c.done}/${c.total} done${c.inProgress ? `, ${c.inProgress} in progress` : ''}${c.blocked ? `, ${c.blocked} blocked` : ''}):`);
    // Every open task, and of the finished ones only the last few.
    const finished = state.tasks.filter((t) => t.status === 'done' || t.status === 'cancelled');
    const old = new Set(finished.slice(0, -SHOWN_DONE));
    if (old.size) lines.push(`  … ${old.size} earlier task${old.size === 1 ? ' is' : 's are'} done or cancelled (task_list show lists them)`);
    const shown = state.tasks.filter((t) => !old.has(t));
    for (const l of checklistLines({ ...state, tasks: shown.slice(0, 40) })) lines.push('  ' + l);
    if (shown.length > 40) lines.push(`  … ${shown.length - 40} more task(s)`);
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
  if (opts.compactedMessages) lines.push(`Note: ${opts.compactedMessages} older chat message(s) were dropped or replaced by a summary to save context; the goal, tasks, non-committed work, user requests and changed files above are kept.`);
  if (opts.jobs?.length) lines.push('', 'Background commands of this session:', ...opts.jobs.map((j) => `  ${j}`));
  if (opts.resumed) lines.push(`Note: this conversation was reopened on ${opts.resumed}. Files may have changed since then, so read them again before you change them.`);
  if (opts.nudge) lines.push(opts.nudge);
  return lines.join('\n');
}

/** Wait without giving up the thread; only used for the moment another process holds the lock. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class TaskStore {
  readonly file: string;
  readonly dir: string;
  /** Set when the memory could not be read or saved; meant for the user. */
  warning = '';
  private state: TaskState = emptyState();
  /** Identifies the version of the file that `state` came from. */
  private stamp = '';
  /** The folder cannot be written: keep the memory for this session only. */
  private memoryOnly = false;

  constructor(cwd: string) {
    this.dir = path.join(cwd, '.deepcode');
    this.file = path.join(this.dir, 'tasks.json');
    this.refresh();
  }

  private fileStamp(): string {
    try {
      const s = fs.statSync(this.file, { bigint: true });
      return `${s.mtimeNs}:${s.size}:${s.ino}`;
    } catch {
      return '';
    }
  }

  /** Pick up changes made by another deepcode process or by hand. */
  private refresh(): void {
    if (this.memoryOnly) return;
    const stamp = this.fileStamp();
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    this.state = stamp ? this.read() : emptyState();
  }

  private read(): TaskState {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.warning = `Task memory could not be read (${(e as Error).message}).`;
      return emptyState();
    }
    let raw: Partial<TaskState>;
    try {
      raw = JSON.parse(text) as Partial<TaskState>;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
    } catch {
      // Keep the damaged file for the user instead of writing over it.
      const kept = `${this.file}.damaged-${Date.now()}`;
      try {
        fs.renameSync(this.file, kept);
        this.warning = `Task memory was damaged, so a new one was started. The old file is kept as ${kept}.`;
      } catch {
        this.memoryOnly = true;
        this.warning = `Task memory in ${this.file} is damaged and could not be moved aside, so tasks are kept for this session only.`;
      }
      return emptyState();
    }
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
  }

  getState(): TaskState {
    this.refresh();
    return this.state;
  }

  counts(): TaskCounts {
    return taskCounts(this.getState());
  }

  exists(): boolean {
    return fs.existsSync(this.file);
  }

  /** Apply one change to the newest version on disk, one process at a time. Never throws because of the disk. */
  private change<T>(apply: (state: TaskState) => T): T {
    if (this.memoryOnly) return apply(this.state);
    const lock = `${this.file}.lock`;
    let locked = false;
    let done: { value: T } | undefined;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      for (let i = 0; i < 100 && !locked; i++) {
        try {
          fs.closeSync(fs.openSync(lock, 'wx'));
          locked = true;
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (code !== 'EEXIST' && code !== 'EPERM') throw e;
          try {
            // Left behind by a process that was killed.
            if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.unlinkSync(lock);
          } catch {
            // just released
          }
          pause(20);
        }
      }
      if (!locked) throw new Error('the file is locked or the folder is read-only');
      this.refresh();
      done = { value: apply(this.state) };
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
      for (let i = 0; ; i++) {
        try {
          fs.renameSync(tmp, this.file);
          break;
        } catch (e) {
          // Windows refuses while another program has the file open for a moment.
          if (i >= 20) {
            fs.rmSync(tmp, { force: true });
            throw e;
          }
          pause(20);
        }
      }
      this.stamp = this.fileStamp();
      return done.value;
    } catch (e) {
      this.memoryOnly = true;
      this.warning = `Task memory could not be saved in ${this.dir} (${(e as Error).message}), so tasks are kept for this session only.`;
      return done ? done.value : apply(this.state);
    } finally {
      if (locked) fs.rmSync(lock, { force: true });
    }
  }

  private now(): string {
    return new Date().toISOString();
  }

  setGoal(goal: string): string {
    const g = clip(withoutKeys(goal), MAX_GOAL);
    this.change((s) => {
      s.goal = g;
      s.goalUpdatedAt = this.now();
    });
    return g;
  }

  /** Remember a user message (truncated); keeps the most recent MAX_REQUESTS. */
  recordRequest(text: string): void {
    const r = clip(withoutKeys(text), MAX_REQUEST);
    if (!r) return;
    this.change((s) => {
      s.requests.push(r);
      if (s.requests.length > MAX_REQUESTS) s.requests.splice(0, s.requests.length - MAX_REQUESTS);
    });
  }

  /** A request that stands on its own: it becomes the goal, and finished work of earlier runs is dropped. Unfinished tasks stay. */
  startRequest(text: string): void {
    this.change((s) => {
      s.goal = clip(withoutKeys(text), MAX_GOAL);
      s.goalUpdatedAt = this.now();
      s.requests = [clip(withoutKeys(text), MAX_REQUEST)];
      s.tasks = s.tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
    });
  }

  add(title: string, status: TaskStatus = 'pending', note?: string): TaskItem {
    return this.change((s) => {
      const t: TaskItem = {
        id: `T${s.nextId++}`,
        title: clip(title, MAX_TITLE) || '(untitled task)',
        status: TASK_STATUSES.includes(status) ? status : 'pending',
        createdAt: this.now(),
        updatedAt: this.now(),
      };
      if (note) t.note = clip(note, MAX_NOTE);
      s.tasks.push(t);
      return t;
    });
  }

  find(id: string, state: TaskState = this.getState()): TaskItem | undefined {
    const norm = id.trim().toUpperCase().replace(/^#/, '');
    return state.tasks.find((t) => t.id.toUpperCase() === norm || t.id.toUpperCase() === `T${norm}`);
  }

  update(id: string, patch: { status?: TaskStatus; title?: string; note?: string }): TaskItem | undefined {
    if (!this.find(id)) return undefined;
    return this.change((s) => {
      const t = this.find(id, s);
      if (!t) return undefined;
      if (patch.status) t.status = patch.status;
      if (patch.title !== undefined && patch.title.trim()) t.title = clip(patch.title, MAX_TITLE);
      if (patch.note !== undefined) {
        const n = clip(patch.note, MAX_NOTE);
        if (n) t.note = n;
        else delete t.note;
      }
      t.updatedAt = this.now();
      return t;
    });
  }

  remove(id: string): boolean {
    if (!this.find(id)) return false;
    return this.change((s) => {
      const t = this.find(id, s);
      s.tasks = s.tasks.filter((x) => x !== t);
      return !!t;
    });
  }

  /** Reset goal, tasks and request log (the file stays, empty). */
  clear(): void {
    this.change((s) => Object.assign(s, emptyState()));
  }

  memoryBlock(opts: MemoryBlockOptions = {}): string {
    return renderMemoryBlock(this.getState(), opts);
  }
}
