/**
 * task_list tool: persistent task memory the model updates explicitly.
 * The goal and task list are injected into every model request by the agent
 * (see src/tasks.ts), so the plan survives long tool loops, context
 * compaction and session restarts.
 */
import { TASK_STATUSES, TaskStore, checklistLines, nextTask, taskCounts, type TaskStatus } from '../tasks.ts';
import { ToolError, type ToolDef, type ToolRuntime } from './types.ts';

interface TaskArgs {
  action: 'show' | 'set_goal' | 'add' | 'update' | 'remove' | 'clear';
  goal?: string;
  titles?: string[];
  id?: string;
  status?: TaskStatus;
  title?: string;
  note?: string;
}

function storeOf(rt: ToolRuntime): TaskStore {
  return rt.tasks ?? new TaskStore(rt.cwd);
}

function asStatus(v: unknown): TaskStatus | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v).toLowerCase() as TaskStatus;
  if (!TASK_STATUSES.includes(s)) throw new ToolError(`status must be one of: ${TASK_STATUSES.join(', ')}.`);
  return s;
}

function renderResult(store: TaskStore, message: string, extra?: string): string {
  const st = store.getState();
  const c = taskCounts(st);
  const lines: string[] = [message];
  if (st.goal) lines.push(`Goal: ${st.goal}`);
  if (st.tasks.length) {
    lines.push('', `Tasks (${c.done}/${c.total} done${c.inProgress ? `, ${c.inProgress} in progress` : ''}${c.blocked ? `, ${c.blocked} blocked` : ''}):`);
    for (const l of checklistLines(st)) lines.push('  ' + l);
    const nxt = nextTask(st);
    if (nxt) lines.push('', `Next: ${nxt.id} ${nxt.title}`);
  } else {
    lines.push('', 'Tasks: (none recorded yet)');
  }
  if (extra) lines.push('', extra);
  lines.push('', 'Saved to .deepcode/tasks.json; this list is injected into every request automatically.');
  return lines.join('\n');
}

export const taskListTool: ToolDef<TaskArgs> = {
  name: 'task_list',
  description:
    'Persistent task memory for multi-step work (saved in .deepcode/tasks.json and injected into EVERY model request by deepcode, so the plan survives long tool loops, context compaction and session restarts). Use it for any request that needs more than one step: ' +
    'action "set_goal" (goal: the user\'s request in their own words) then "add" (titles: 2–8 concrete, verifiable steps) — or call "add" with "goal" in the same call; ' +
    '"update" (id, status: in_progress | done | blocked | pending | cancelled; optional note/title) — mark the task you are about to start as in_progress BEFORE working on it and done immediately when it is finished, keep one task in_progress at a time; mark blocked with a note when you cannot proceed; ' +
    '"show" to re-read the list; "remove" (id); "clear" to reset everything. The full list comes back in the result and is also shown to you every request under "Task memory". Read-only bookkeeping — no approval needed.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['show', 'set_goal', 'add', 'update', 'remove', 'clear'], description: 'Operation to perform.' },
      goal: { type: 'string', description: 'set_goal (or add): the user\'s overall request/goal, verbatim when possible.' },
      titles: { type: 'array', items: { type: 'string' }, description: 'add: titles of the tasks to add (concrete, one per step).' },
      id: { type: 'string', description: 'update / remove: task id such as "T2".' },
      status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'blocked', 'cancelled'], description: 'update: new status.' },
      title: { type: 'string', description: 'update: new title (when scope changes).' },
      note: { type: 'string', description: 'update: short note (blocker reason, completion detail).' },
    },
    required: ['action'],
  },
  kind: 'memory',
  confirm: false,
  summarize: (a) => {
    if (a.action === 'add') return `add ${Array.isArray(a.titles) ? a.titles.length : 0} task(s)`;
    if (a.action === 'update') return `update ${a.id ?? '?'} → ${a.status ?? '…'}`;
    if (a.action === 'set_goal') return `goal: ${String(a.goal ?? '').slice(0, 50)}`;
    if (a.action === 'remove') return `remove ${a.id ?? '?'}`;
    return a.action;
  },
  async execute(args, rt) {
    const store = storeOf(rt);
    const action = args.action;
    const goalArg = typeof args.goal === 'string' && args.goal.trim() ? args.goal.trim() : undefined;

    if (action === 'show') {
      return { content: renderResult(store, 'Current task memory:'), display: `task_list · show (${store.counts().done}/${store.counts().total} done)`, ok: true };
    }
    if (action === 'clear') {
      store.clear();
      return { content: 'Task memory cleared (goal, tasks and request log).', display: 'task_list · cleared', ok: true };
    }
    if (action === 'set_goal') {
      if (!goalArg) throw new ToolError('set_goal requires a non-empty "goal".');
      store.setGoal(goalArg);
      return { content: renderResult(store, 'Goal recorded.'), display: `task_list · goal set`, ok: true };
    }
    if (action === 'add') {
      if (!Array.isArray(args.titles) || args.titles.length === 0) throw new ToolError('add requires a non-empty "titles" array.');
      if (args.titles.length > 30) throw new ToolError('add at most 30 tasks per call.');
      if (goalArg) store.setGoal(goalArg);
      const added = [];
      for (const raw of args.titles) {
        if (typeof raw !== 'string' || !raw.trim()) throw new ToolError('every title must be a non-empty string.');
        added.push(store.add(raw.trim()));
      }
      return { content: renderResult(store, `Added ${added.length} task(s): ${added.map((t) => `${t.id} ${t.title}`).join('; ')}`), display: `task_list · added ${added.length} task(s) (${store.counts().done}/${store.counts().total} done)`, ok: true };
    }
    if (action === 'update') {
      if (typeof args.id !== 'string' || !args.id.trim()) throw new ToolError('update requires "id" (e.g. "T2").');
      const status = asStatus(args.status);
      const t = store.update(args.id, { status, title: typeof args.title === 'string' ? args.title : undefined, note: typeof args.note === 'string' ? args.note : undefined });
      if (!t) throw new ToolError(`No task with id "${args.id}". Use task_list show to see the current ids.`);
      if (goalArg) store.setGoal(goalArg);
      const c = store.counts();
      return { content: renderResult(store, `Updated ${t.id} → ${t.status}: ${t.title}`), display: `task_list · ${t.id} → ${t.status} (${c.done}/${c.total} done)`, ok: true };
    }
    if (action === 'remove') {
      if (typeof args.id !== 'string' || !args.id.trim()) throw new ToolError('remove requires "id".');
      const ok = store.remove(args.id);
      if (!ok) throw new ToolError(`No task with id "${args.id}".`);
      return { content: renderResult(store, `Removed ${args.id}.`), display: `task_list · removed ${args.id}`, ok: true };
    }
    throw new ToolError('action must be one of: show, set_goal, add, update, remove, clear.');
  },
};
