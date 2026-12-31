/**
 * Agent loop: stream an assistant reply, run any tool calls under the approval
 * policy, feed results back, repeat until the model answers without tools.
 */
import { emptyUsage, addUsage, costOf, type Usage } from './usage.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.ts';
import { TaskStore } from './tasks.ts';
import { gitStatusSummary, type GitStatusSummary } from './gitinfo.ts';
import { Jobs } from './jobs.ts';
import { onlyLooks } from './readonly.ts';
import type { Conversation } from './sessions.ts';
import { buildSystemPrompt } from './prompt.ts';
import { defaultFlags, streamChat, isAbortError, LlmError, type ChatMessage, type ToolCall } from './llm.ts';
import { activeToolNames, activeToolSpecs, toolsetOf, getTool, listSkills, parseToolArgs, toolsetNames } from './tools/registry.ts';
import { connectedFiles, DO_IT_NOW, editHint, editWarnings, brokenAfter, failedCount, finalCheck, freshStart, hasScripts, isTestCommand, moveHint, readOrEmpty, recoverToolCall, searchHint, SMALL_TOOLS, stillFails, stoppedAtPlan, withoutLineNumbers, WRAP_UP } from './small.ts';
import { applyChanges, previewChanges, type FileChange } from './tools/refactor.ts';
import { evaluateApprovalPolicy, type ApprovalPolicy } from './policy.ts';
import { TelemetryTracer, type SpanData } from './telemetry.ts';
import type { ToolDef, ToolPreview, ToolResult, ToolRuntime } from './tools/types.ts';

export type ApprovalDecision =
  | { type: 'yes' }
  | { type: 'no' }
  | { type: 'always' }
  | { type: 'feedback'; text: string };

export interface ApprovalRequest {
  call: ToolCall;
  def: ToolDef;
  args: Record<string, unknown>;
  preview: ToolPreview | null;
  summary: string;
}

export interface AssistantInfo {
  content: string;
  reasoning: string;
  usage: Partial<Usage>;
  toolCalls: ToolCall[];
  finishReason: string | null;
  durationMs: number;
  iteration: number;
}

export interface TurnHooks {
  onTurnStart?: (info: { prompt: string; model: string }) => void;
  onTurnEnd?: (info: { outcome: TurnOutcome; usage: Usage; costUsd: number; durationMs: number }) => void;
  onReasoningDelta?: (delta: string) => void;
  onContentDelta?: (delta: string) => void;
  onAssistantMessage?: (info: AssistantInfo) => void;
  onToolCall?: (call: ToolCall, def: ToolDef | undefined, args: Record<string, unknown> | null, parseError?: string) => void;
  /** Asks whether a larger model should take over. Without it, nothing is handed over. */
  handover?: (req: HandoverRequest) => Promise<boolean>;
  approve?: (req: ApprovalRequest) => Promise<ApprovalDecision>;
  onToolStart?: (call: ToolCall, def: ToolDef, args: Record<string, unknown>) => void;
  onToolEnd?: (call: ToolCall, def: ToolDef | undefined, result: ToolResult, args: Record<string, unknown> | null) => void;
  onOutput?: (chunk: string) => void;
  onIterationLimit?: (limit: number) => void;
  onBudgetLimit?: (costUsd: number, limitUsd: number) => void;
  onSpan?: (span: SpanData) => void;
  /** Called when older chat messages are dropped or old tool outputs trimmed to stay within the context budget (task memory is kept). */
  /** The step limit is reached: true allows as many steps again. Without this hook the turn ends with a status report. */
  moreSteps?: (used: number) => Promise<boolean>;
  onCompacted?: (droppedMessages: number, estimatedTokens: number, trimmedToolResults: number) => void;
}

export interface TurnOutcome {
  /** 'incomplete': the reply was cut off or withheld; its text, if any, is partial. */
  status: 'done' | 'cancelled' | 'limit' | 'budget_exceeded' | 'incomplete' | 'error';
  error?: string;
  /** Why the model's last reply ended, as reported by the API. */
  finishReason?: string | null;
  /** A small model got no further; a larger one may. */
  stuck?: boolean;
  /** The larger model that took over, after the user agreed. */
  handedTo?: string;
}

export interface HandoverRequest {
  /** Why the small model stopped. */
  reason: string;
  model: string;
  /** Where the request and the files it reads would go. */
  host: string;
}

export interface SessionEdit {
  before: string | null;
  after: string;
}

const WHERE_IT_STANDS = 'The step limit of this turn is reached, so call no more tools. Say briefly what is done, what is still open, and which programs you started that may still be running. Claim nothing you have not checked.';

const MAX_TOOL_RESULT_CHARS = 100_000;

function capForModel(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text;
  const head = Math.floor(MAX_TOOL_RESULT_CHARS * 0.4);
  const tail = MAX_TOOL_RESULT_CHARS - head - 80;
  return `${text.slice(0, head)}\n… [${text.length - head - tail} characters omitted] …\n${text.slice(text.length - tail)}`;
}

export class Agent {
  readonly config: Config;
  readonly cwd: string;
  /** Persistent task memory (.deepcode/tasks.json). */
  tasks: TaskStore;
  messages: ChatMessage[] = [];
  usage: Usage = emptyUsage();
  turns = 0;
  /** Tools the user chose to always allow for this session ("a"). */
  sessionAllow = new Set<string>();
  /** Files changed this session: first-seen content before, latest content after. */
  edits = new Map<string, SessionEdit>();
  private controller: AbortController | null = null;
  /** The larger model at work, and what such models used in this session. */
  private helper: Agent | null = null;
  handoverUsage: Usage = emptyUsage();
  readonly fetchImpl: typeof fetch | undefined;
  /** Prompt tokens reported by the last API response (used to trigger context compaction). */
  private lastPromptTokens = 0;
  private compactedMessagesTotal = 0;
  private readonly bodyFlags = defaultFlags();
  /** Commands running in the background; they outlive a turn. */
  jobs = new Jobs();
  /** Called whenever the conversation has moved on, to save it. */
  onProgress: (() => void) | undefined;
  private resumed: string | undefined;
  /**
   * The system prompt of this turn. DeepSeek bills text it has seen before at a small part of the price, but only up to
   * the first change. With a task list that changed at every step, each step cost up to ten times as much.
   */
  private turnPrompt: string | null = null;
  private gitCache: { at: number; value: GitStatusSummary | null } | null = null;
  /** Toolsets whose schemas are sent to the model; "core" is always kept. */
  private activeToolsets: Set<string>;

  constructor(opts: { config: Config; cwd: string; fetchImpl?: typeof fetch }) {
    this.config = opts.config;
    this.cwd = opts.cwd;
    this.tasks = new TaskStore(this.cwd);
    this.fetchImpl = opts.fetchImpl;
    this.activeToolsets = this.resolveToolsets(opts.config.toolsets ?? []);
  }

  get systemPrompt(): string {
    const small = this.config.smallModel === true;
    // A small model gets the task memory only once older messages are gone.
    return buildSystemPrompt(this.cwd, listSkills(), small && !this.compactedMessagesTotal ? '' : this.memoryBlock(), small);
  }

  /** False once the server said that the model cannot think. */
  private canThink = true;
  private reminder: ChatMessage | undefined;
  private readonly reminders = new WeakSet<ChatMessage>();

  private remind(content: string): void {
    this.reminder = { role: 'user', content };
    this.reminders.add(this.reminder);
    this.messages.push(this.reminder);
  }

  /** Only for messages about the text itself: those come after the check that the path is inside the project. */
  private hintFor(tool: string, args: Record<string, unknown>, msg: string): string {
    return this.config.smallModel && tool === 'edit_file' && /^(old_string (was not found|occurs|is not unique|matches)|No change)/.test(msg) ? editHint(path.resolve(this.cwd, String(args.path)), args) : '';
  }

  /** Names of the tools offered to the model. A small model gets the basic ones and those of any toolset asked for by name. */
  private offeredTools(): string[] {
    const names = activeToolNames(this.activeToolsets);
    if (!this.config.smallModel) return names;
    const asked = new Set([...this.activeToolsets].filter((s) => s !== 'core'));
    const scripts = hasScripts(this.cwd);
    return names.filter((n) => (SMALL_TOOLS.includes(n) && (scripts || !/^(move|rename)_code$/.test(n))) || asked.has(toolsetOf(n)));
  }

  /** Adds a reminder, and background commands that have ended, to the newest tool result. */
  private addNews(nudge: string | undefined): void {
    const last = this.messages.at(-1);
    if (last?.role !== 'tool' || typeof last.content !== 'string') return;
    const news = nudge ? [nudge] : [];
    for (const j of this.jobs.list) {
      if (!j.ended || j.told) continue;
      j.told = true;
      news.push(`Background command ${j.id} has ended with ${j.ended}. background_status shows its output.`);
    }
    if (news.length) last.content += `\n\n[deepcode] ${news.join('\n')}`;
  }

  private editedFiles(): string[] {
    return [...this.edits.keys()].map((abs) => path.relative(this.cwd, abs).split(path.sep).join('/'));
  }

  /** Git status, cached for a few seconds so it costs almost nothing per request. */
  private gitStatus(): GitStatusSummary | null {
    const now = Date.now();
    if (this.gitCache && now - this.gitCache.at < 3000) return this.gitCache.value;
    const value = gitStatusSummary(this.cwd);
    this.gitCache = { at: now, value };
    return value;
  }

  /** The code-rendered task-memory block of the system prompt. */
  memoryBlock(): string {
    return this.tasks.memoryBlock({
      compactedMessages: this.compactedMessagesTotal,
      editedFiles: this.editedFiles(),
      resumed: this.resumed,
      jobs: this.jobs.list.map((j) => this.jobs.line(j)),
      git: this.gitStatus(),
    });
  }

  /** Reset the conversation, usage, edit log and task memory (used by /clear). */
  clear(): void {
    this.messages = [];
    this.usage = emptyUsage();
    this.handoverUsage = emptyUsage();
    this.edits.clear();
    this.turns = 0;
    this.tasks.clear();
    this.lastPromptTokens = 0;
    this.compactedMessagesTotal = 0;
    this.resumed = undefined;
    this.gitCache = null;
    this.activeToolsets = this.resolveToolsets(this.config.toolsets);
  }

  conversation(): Conversation {
    return {
      messages: this.messages,
      usage: this.usage,
      handoverUsage: addUsage(this.handoverUsage, this.helper?.usage ?? {}),
      turns: this.turns,
      compacted: this.compactedMessagesTotal,
      promptTokens: this.lastPromptTokens,
      toolsets: [...this.activeToolsets],
      jobs: [...this.jobs.list],
    };
  }

  /** Go on with a saved conversation. Task memory belongs to the folder and stays as it is. */
  restore(c: Conversation): void {
    this.messages = c.messages;
    this.usage = c.usage;
    this.handoverUsage = c.handoverUsage;
    this.turns = c.turns;
    this.compactedMessagesTotal = c.compacted;
    this.lastPromptTokens = c.promptTokens;
    this.activeToolsets = this.resolveToolsets([...(this.config.toolsets ?? []), ...c.toolsets]);
    this.jobs = new Jobs();
    this.jobs.restore(c.jobs);
    this.edits.clear();
    this.reminder = undefined;
    this.gitCache = null;
    this.resumed = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }

  /** Normalise a toolset list into an active set: "core" always on, "all" expands, unknown names dropped. */
  private resolveToolsets(names: string[]): Set<string> {
    const known = toolsetNames();
    const set = new Set<string>(['core']);
    for (const n of names) {
      if (n === 'all') for (const g of known) set.add(g);
      else if (known.includes(n)) set.add(n);
    }
    return set;
  }

  /** A deterministic reminder for the model when it has not touched the task list yet this turn. */
  private nudgeFor(iteration: number, usedTaskTool: boolean): string | undefined {
    if (iteration % 10 !== 1 || usedTaskTool || this.config.smallModel) return undefined;
    const st = this.tasks.getState();
    if (st.tasks.length === 0) {
      return 'Task memory reminder: no tasks recorded for this request yet. If it needs more than one step, call task_list { "action": "add", "goal": "<the user\'s request>", "titles": ["step 1", "step 2", ...] } now so the plan is stored before you continue.';
    }
    const hasActive = st.tasks.some((t) => t.status === 'in_progress');
    const hasPending = st.tasks.some((t) => t.status === 'pending');
    if (!hasActive && hasPending) {
      const next = st.tasks.find((t) => t.status === 'pending');
      return `Task memory reminder: if this request is about a recorded task, mark it with task_list { "action": "update", "id": "${next!.id}", "status": "in_progress" } (and mark finished ones "done") so progress is recorded.`;
    }
    return undefined;
  }

  /**
   * Compaction: when the previous request's prompt tokens exceeded the context
   * budget, drop the oldest whole user turns from the chat. The goal, task
   * list, user requests and changed files stay in the system-prompt memory
   * block, so nothing about the task is lost.
   */
  private compactIfNeeded(): { droppedMessages: number; droppedTokens: number; trimmedToolResults: number } {
    const limit = this.config.contextTokens;
    if (this.lastPromptTokens <= limit || this.messages.length < 3) return { droppedMessages: 0, droppedTokens: 0, trimmedToolResults: 0 };
    const msgs = this.messages;
    // 1) Drop whole older user turns: cut at the latest user-message boundary that is not the
    //    first message and leaves the current user turn (at least user + reply) intact.
    let cut = -1;
    for (let i = msgs.length - 1; i >= 2; i--) {
      if (msgs[i].role === 'user' && !this.reminders.has(msgs[i]) && msgs.length - i >= 2) {
        cut = i;
        break;
      }
    }
    const estimate = this.lastPromptTokens;
    if (cut >= 2 && msgs[msgs.length - 1].role === 'user' && !this.reminders.has(msgs[msgs.length - 1])) {
      // A new request has just been added. Keep the turn before it only if that fits the budget.
      const share = (from: number): number => msgs.slice(from).reduce((n, m) => n + JSON.stringify(m).length, 0) / Math.max(1, JSON.stringify(msgs).length);
      if (estimate * share(cut) > limit) cut = msgs.length - 1;
    }
    if (cut >= 2) {
      const dropped = msgs.splice(0, cut);
      this.compactedMessagesTotal += dropped.length;
      this.lastPromptTokens = 0;
      return { droppedMessages: dropped.length, droppedTokens: estimate, trimmedToolResults: 0 };
    }
    // 2) Still inside one long turn: trim older, large tool results (keep the last 4 intact).
    const toolIdx = msgs.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
    const keep = new Set(toolIdx.slice(-4));
    let trimmed = 0;
    for (const i of toolIdx) {
      if (keep.has(i)) continue;
      const m = msgs[i];
      const content = typeof m.content === 'string' ? m.content : '';
      if (content.length > 900) {
        m.content = `${content.slice(0, 300)}\n… [${content.length - 300} characters of this older tool output were trimmed by deepcode to stay within the context budget; task memory is kept]`;
        trimmed++;
      }
    }
    if (trimmed > 0) {
      this.lastPromptTokens = 0;
      return { droppedMessages: 0, droppedTokens: estimate, trimmedToolResults: trimmed };
    }
    return { droppedMessages: 0, droppedTokens: 0, trimmedToolResults: 0 };
  }

  /** Tokens of this session, including those of a larger model that took over. */
  get totalUsage(): Usage {
    return addUsage(this.usage, addUsage(this.handoverUsage, this.helper?.usage ?? {}));
  }

  get costUsd(): number {
    const helped = addUsage(this.handoverUsage, this.helper?.usage ?? {});
    return costOf(this.usage, this.config.prices) + (this.config.handover ? costOf(helped, this.config.handover.prices) : 0);
  }

  get busy(): boolean {
    return this.controller !== null || this.helper !== null;
  }

  /** Cancel the current turn (Ctrl+C). Safe to call when idle. */
  cancel(): void {
    this.controller?.abort();
    this.helper?.cancel();
  }

  private makeRuntime(signal: AbortSignal, hooks: TurnHooks): ToolRuntime {
    return {
      cwd: this.cwd,
      tasks: this.tasks,
      jobs: this.jobs,
      signal,
      onOutput: hooks.onOutput,
      onFileEdited: (absPath, before, after) => {
        const existing = this.edits.get(absPath);
        if (existing) existing.after = after;
        else this.edits.set(absPath, { before, after });
      },
      toolsetControl: {
        active: () => [...this.activeToolsets],
        activate: (names) => {
          const before = new Set(activeToolNames(this.activeToolsets));
          for (const n of names) this.activeToolsets.add(n);
          return activeToolNames(this.activeToolsets).filter((n) => !before.has(n));
        },
      },
    };
  }

  /**
   * `newGoal`: this request stands on its own (one-shot runs), so an earlier goal in this folder does not apply.
   * When a small model gets stuck, `hooks.handover` is asked whether a larger one should go on.
   */
  async runTurn(userInput: string, hooks: TurnHooks = {}, opts: { newGoal?: boolean } = {}): Promise<TurnOutcome> {
    if (this.helper) return { status: 'error', error: 'A turn is already running.' };
    const own = await this.runOwnTurn(userInput, hooks, opts);
    const larger = this.config.handover;
    if (!own.stuck || !larger || !hooks.handover) return own;
    const reason = own.error ?? 'The model got no further.';
    if (!(await hooks.handover({ reason, model: larger.model, host: new URL(larger.apiUrl).host }))) return own;

    // Older messages may have been dropped during the turn, so look the request up.
    const start = Math.max(0, this.messages.findLastIndex((m) => m.role === 'user' && m.content === userInput));
    const helper = new Agent({ config: { ...larger, ...this.policy, maxBudgetUsd: this.config.maxBudgetUsd, otelEndpoint: this.config.otelEndpoint, otelFile: this.config.otelFile }, cwd: this.cwd, fetchImpl: this.fetchImpl });
    // Files count as changed in this session from before the small model touched them.
    helper.edits = this.edits;
    helper.sessionAllow = this.sessionAllow;
    helper.tasks = this.tasks;
    helper.jobs = this.jobs;
    this.helper = helper;
    try {
      let answer = '';
      const outcome = await helper.runOwnTurn(this.handoverText(userInput, reason, start), { ...hooks, onAssistantMessage: (info) => {
        if (!info.toolCalls.length) answer = info.content;
        hooks.onAssistantMessage?.(info);
      } }, { quiet: true });
      // The small model goes on from what was done, without the failed steps in between.
      if (outcome.status === 'done') {
        this.messages.splice(start);
        this.messages.push({ role: 'user', content: userInput }, { role: 'assistant', content: answer || 'Done.' });
      }
      return { ...outcome, handedTo: larger.model };
    } finally {
      this.handoverUsage = addUsage(this.handoverUsage, helper.usage);
      this.helper = null;
      this.onProgress?.();
    }
  }

  private handoverText(request: string, reason: string, start: number): string {
    const files = this.editedFiles();
    const last = this.messages.slice(start).findLast((m) => m.role === 'tool' && /exit code|not ok|Error/i.test(String(m.content)));
    return [
      request,
      '---',
      `A smaller model tried this and stopped: ${reason}`,
      files.length ? `Files it changed: ${files.join(', ')}. They may be wrong or half done, so read them before you go on.` : 'It changed no files.',
      last ? `The last output it saw that points to a problem:\n${String(last.content).slice(0, 1500)}` : '',
      'Finish the request above.',
    ].filter(Boolean).join('\n\n');
  }

  /**
   * Puts files back to an earlier state of this turn. It asks like any other write. Files that someone else changed in the
   * meantime are left alone.
   */
  private get policy(): ApprovalPolicy {
    const { autoApprove, approveEdits, approveShell, allowedCommands } = this.config;
    return { autoApprove, approveEdits, approveShell, allowedCommands };
  }

  private async putBack(title: string, wanted: Map<string, string | null>, written: Map<string, string | null>, hooks: TurnHooks, rt: ToolRuntime): Promise<boolean> {
    const changes: FileChange[] = [];
    for (const [rel, after] of wanted) {
      const abs = path.resolve(this.cwd, rel);
      const before = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
      if (before === after) continue;
      if (before !== (written.get(rel) ?? null)) return false;
      changes.push({ rel, before, after });
    }
    if (!changes.length) return true;
    const def: ToolDef = { name: 'restore_files', description: title, parameters: {}, kind: 'write', confirm: true, summarize: () => title, execute: async () => ({ content: '' }) };
    const call: ToolCall = { id: `restore_${this.turns}`, type: 'function', function: { name: def.name, arguments: '{}' } };
    if (evaluateApprovalPolicy(this.policy, def, {}, this.sessionAllow) === 'ask') {
      const decision = hooks.approve ? await hooks.approve({ call, def, args: {}, preview: { ...previewChanges(title, changes), title }, summary: title }) : { type: 'no' as const };
      if (decision.type === 'always') this.sessionAllow.add(def.name);
      if (decision.type !== 'yes' && decision.type !== 'always') return false;
    }
    try {
      applyChanges(changes, rt);
    } catch {
      return false;
    }
    for (const c of changes) written.set(c.rel, c.after);
    hooks.onToolEnd?.(call, def, { content: title, display: title, ok: true }, {});
    return true;
  }

  private async runOwnTurn(userInput: string, hooks: TurnHooks, opts: { newGoal?: boolean; quiet?: boolean }): Promise<TurnOutcome> {
    if (!this.config.apiKey) {
      return { status: 'error', error: 'DEEPSEEK_API_KEY is not set.' };
    }
    if (this.controller) return { status: 'error', error: 'A turn is already running.' };

    // A reminder that got no reply belongs to the turn that ended.
    if (this.reminder && this.messages.at(-1) === this.reminder) this.messages.pop();
    const request: ChatMessage = { role: 'user', content: userInput };
    this.messages.push(request);
    // Task memory: remember the request; capture the first request as the goal automatically.
    if (opts.quiet) {
      // The request is already recorded.
    } else if (opts.newGoal) this.tasks.startRequest(userInput);
    else {
      this.tasks.recordRequest(userInput);
      if (!this.tasks.getState().goal.trim()) this.tasks.setGoal(userInput);
    }
    this.turns++;
    this.turnPrompt = null;
    let usedTaskTool = false;
    let reminders = 0;
    // Small-model mode: files whose text the model has seen, files it changed, and changes since the last check.
    const seen = new Set<string>();
    const changedFiles = new Set<string>();
    let unchecked = false;
    let checks = 0;
    const originals = new Map<string, string>(); // text of the changed files before this turn
    const missing = new Set<string>(); // those that did not exist
    const written = new Map<string, string | null>(); // what this turn last wrote
    /** The state of the changed files at the test run with the fewest failures. */
    let best = null as { command: string; failed: number; files: Map<string, string | null> } | null;
    let wrapUp: { failedEdit: boolean } | null = null;
    const repeats = new Map<string, number>(); // calls that changed nothing or failed, since the last change
    let failedTests = 0; // runs since the number of failing tests last went down
    let fewest = Infinity;
    let edits = 0;
    let testedAt = -1; // the value of `edits` at the last failed test run
    let failure: { command: string; output: string; edits: number } | null = null; // the last command, if it failed
    let pushes = 0;
    let hints = 0;
    const hinted = new Set<string>(); // files for which moveHint has spoken: once is enough
    let lastFailed = false; // the last call did not work
    let restarts = 0;
    let thinkNext = false;
    let thoughts = 0;
    const controller = new AbortController();
    this.controller = controller;
    const signal = controller.signal;
    const rt = this.makeRuntime(signal, hooks);
    let maxIter = this.config.maxIterations;
    let closing = false; // the limit is reached and the model says where things stand
    const limitReached = (): TurnOutcome => ({ status: 'limit', error: `Stopped after ${maxIter} model steps without a final answer (DEEPCODE_MAX_ITERATIONS).`, stuck: this.config.smallModel });

    const maxBudgetUsd = this.config.maxBudgetUsd;
    const tracer = new TelemetryTracer({
      otelEndpoint: this.config.otelEndpoint,
      otelFile: this.config.otelFile,
      onSpan: hooks.onSpan,
    });
    const turnStartedAt = Date.now();
    let turnUsage = emptyUsage();
    let finalOutcome: TurnOutcome = { status: 'error', error: 'Turn ended unexpectedly.' };
    const turnSpan = tracer.startSpan('deepcode.turn', {
      'gen_ai.system': 'deepseek',
      'gen_ai.request.model': this.config.model,
      'deepcode.cwd': this.cwd,
      'deepcode.max_iterations': this.config.maxIterations,
      ...(maxBudgetUsd !== undefined ? { 'deepcode.max_budget_usd': maxBudgetUsd } : {}),
    });
    hooks.onTurnStart?.({ prompt: userInput, model: this.config.model });

    const finish = (outcome: TurnOutcome): TurnOutcome => {
      finalOutcome = outcome;
      return outcome;
    };

    try {
      for (let iteration = 0; ; iteration++) {
        if (signal.aborted) return finish({ status: 'cancelled' });
        if (iteration >= maxIter) {
          const more = !this.config.smallModel && (await hooks.moreSteps?.(iteration)) === true;
          if (signal.aborted) return finish({ status: 'cancelled' });
          if (more) maxIter += this.config.maxIterations;
          else {
            hooks.onIterationLimit?.(maxIter);
            if (this.config.smallModel) return finish(limitReached());
            closing = true;
            this.remind(WHERE_IT_STANDS);
          }
        }

        const preCost = costOf(turnUsage, this.config.prices);
        if (maxBudgetUsd !== undefined && preCost >= maxBudgetUsd) {
          hooks.onBudgetLimit?.(preCost, maxBudgetUsd);
          return finish({
            status: 'budget_exceeded',
            error: `Stopped at $${preCost.toFixed(6)} because max_budget_usd ($${maxBudgetUsd}) was reached (DEEPCODE_MAX_BUDGET_USD).`,
          });
        }

        // News goes after the last result, so that everything before it stays as it was sent.
        this.addNews(this.nudgeFor(iteration, usedTaskTool));
        const compacted = this.compactIfNeeded();
        if (compacted.droppedMessages > 0 || compacted.trimmedToolResults > 0) {
          this.turnPrompt = null;
          hooks.onCompacted?.(compacted.droppedMessages, compacted.droppedTokens, compacted.trimmedToolResults);
        }

        this.onProgress?.();
        const system = this.config.smallModel ? this.systemPrompt : (this.turnPrompt ??= this.systemPrompt);
        const startedAt = Date.now();
        const offered = wrapUp ? [] : this.offeredTools();
        const think = thinkNext && this.canThink && this.config.thinkOnCheck === true && thoughts < 4;
        thinkNext = false;
        if (think) thoughts++;
        const llmSpan = tracer.startSpan(
          'gen_ai.chat',
          {
            'gen_ai.operation.name': 'chat',
            'gen_ai.system': 'deepseek',
            'gen_ai.request.model': this.config.model,
            'gen_ai.request.max_tokens': this.config.maxTokens,
            'deepcode.iteration': iteration,
          },
          turnSpan.spanId,
          'CLIENT',
        );
        let res;
        try {
          res = await streamChat({
            apiUrl: this.config.apiUrl,
            apiKey: this.config.apiKey as string,
            model: this.config.model,
            messages: [{ role: 'system', content: system }, ...this.messages],
            tools: activeToolSpecs(this.activeToolsets).filter((t) => offered.includes(t.function.name)),
            // After a reminder a little variation, or the model repeats the same reply.
            temperature: this.config.smallModel ? (restarts ? 0.7 : reminders ? 0.4 : 0) : undefined,
            thinking: this.config.thinking === 'enabled' || think,
            // Ollama turns thinking off with "none"; it does not know DeepSeek's "thinking" field.
            reasoningEffort: this.config.local && this.config.thinking === 'disabled' ? (think ? 'low' : 'none') : this.config.reasoningEffort,
            maxTokens: think ? Math.min(this.config.maxTokens, 3000) : this.config.maxTokens,
            signal,
            flags: this.bodyFlags,
            idleTimeoutMs: this.config.idleTimeoutMs,
            fetchImpl: this.fetchImpl,
            onDelta: {
              onReasoningDelta: hooks.onReasoningDelta,
              onContentDelta: hooks.onContentDelta,
            },
          });
        } catch (err) {
          const cancelled = isAbortError(err) || signal.aborted;
          tracer.endSpan(llmSpan, {}, cancelled ? 'cancelled' : ((err as Error).message ?? String(err)));
          if (cancelled) return finish({ status: 'cancelled' });
          if (think && err instanceof LlmError && /not support thinking/i.test(err.message)) {
            this.canThink = false;
            continue;
          }
          if (closing) return finish(limitReached());
          if (err instanceof LlmError) return finish({ status: 'error', error: err.message });
          return finish({ status: 'error', error: (err as Error).message ?? String(err) });
        }
        const durationMs = Date.now() - startedAt;
        if (think && res.finishReason === 'length') {
          // It thought until the limit: ask again without thinking.
          this.usage = addUsage(this.usage, res.usage);
          turnUsage = addUsage(turnUsage, res.usage);
          tracer.endSpan(llmSpan, { 'gen_ai.response.finish_reason': 'length' });
          continue;
        }
        // The tools stay in the request, because without them the whole prompt would be billed at the uncached price.
        if (closing) res.toolCalls = [];
        if (this.config.smallModel && !res.toolCalls.length && res.finishReason !== 'length') {
          const call = recoverToolCall(res.content, offered, `text_${this.turns}_${iteration}`);
          if (call) res.toolCalls.push(call);
        }
        this.usage = addUsage(this.usage, res.usage);
        turnUsage = addUsage(turnUsage, res.usage);
        const stepCost = costOf(addUsage(emptyUsage(), res.usage), this.config.prices);
        tracer.endSpan(llmSpan, {
          'gen_ai.response.finish_reason': res.finishReason ?? 'stop',
          'gen_ai.usage.input_tokens': res.usage.prompt ?? 0,
          'gen_ai.usage.output_tokens': res.usage.completion ?? 0,
          'deepcode.usage.reasoning_tokens': res.usage.reasoning ?? 0,
          'deepcode.usage.cache_hit_tokens': res.usage.cacheHit ?? 0,
          'deepcode.cost_usd': Number(stepCost.toFixed(8)),
        });
        if (typeof res.usage.prompt === 'number' && res.usage.prompt > 0) this.lastPromptTokens = res.usage.prompt;

        const assistantMsg: ChatMessage = {
          role: 'assistant',
          content: res.content || (res.toolCalls.length ? null : ''),
        };
        if (res.toolCalls.length) assistantMsg.tool_calls = res.toolCalls;
        if (this.config.thinking === 'enabled' && res.reasoning) assistantMsg.reasoning_content = res.reasoning;
        this.messages.push(assistantMsg);
        this.onProgress?.();

        hooks.onAssistantMessage?.({
          content: res.content,
          reasoning: res.reasoning,
          usage: res.usage,
          toolCalls: res.toolCalls,
          finishReason: res.finishReason,
          durationMs,
          iteration,
        });

        if (closing) return finish(limitReached());
        const postCost = costOf(turnUsage, this.config.prices);
        if (maxBudgetUsd !== undefined && postCost >= maxBudgetUsd && res.toolCalls.length) {
          for (const c of res.toolCalls) {
            this.messages.push({
              role: 'tool',
              tool_call_id: c.id,
              content: 'Stopped before running this tool because max_budget_usd was reached.',
            });
          }
          hooks.onBudgetLimit?.(postCost, maxBudgetUsd);
          return finish({
            status: 'budget_exceeded',
            error: `Stopped at $${postCost.toFixed(6)} because max_budget_usd ($${maxBudgetUsd}) was reached (DEEPCODE_MAX_BUDGET_USD).`,
            finishReason: res.finishReason,
          });
        }

        if (wrapUp) {
          // Whatever it says, the state of the files decides.
          if (res.toolCalls.length) {
            this.messages.pop();
            this.messages.push({ role: 'assistant', content: res.content || 'Stopped.' });
          }
          if (!failure && !wrapUp.failedEdit && res.content.trim() && res.finishReason !== 'length' && !brokenAfter(this.cwd, [...changedFiles]).length) return finish({ status: 'done', finishReason: 'stop' });
          return finish({ status: 'incomplete', stuck: true, error: 'The model repeats the same step without getting further, so it was stopped. Try a smaller step or a larger model.' });
        }
        if (res.toolCalls.length === 0) {
          const reason = res.finishReason;
          if (this.config.smallModel && failure && changedFiles.size && failure.edits === edits && pushes < 3 && reason !== 'length') {
            pushes++;
            this.remind(stillFails(failure.command, failure.output));
            continue;
          }
          if (this.config.smallModel && reason !== 'length' && reminders < (res.content.trim() ? 1 : 2) && stoppedAtPlan(res.content)) {
            reminders++;
            this.remind(DO_IT_NOW);
            continue;
          }
          if (this.config.smallModel && unchecked && checks < 2 && reason !== 'length') {
            checks++;
            unchecked = false;
            thinkNext = true;
            this.remind(finalCheck(this.cwd, [...changedFiles], userInput, originals));
            continue;
          }
          if (reason === null || reason === 'stop' || reason === 'tool_calls') return finish({ status: 'done', finishReason: reason });
          const why =
            reason === 'length'
              ? `The reply was cut off at the limit of ${this.config.maxTokens} output tokens (DEEPCODE_MAX_TOKENS) or the model's context size.`
              : reason === 'content_filter'
                ? 'The reply was withheld or cut by the API\'s content filter.'
                : `The API ended the reply early (${reason}).`;
          return finish({ status: 'incomplete', error: why, finishReason: reason, stuck: this.config.smallModel && reason === 'length' });
        }

        const calls = res.toolCalls;
        const counted = new Set<string>();
        let ci = 0;

        const finishCancelled = (fromIndex: number): TurnOutcome => {
          for (let k = fromIndex; k < calls.length; k++) {
            const c = calls[k];
            if (this.messages[this.messages.length - 1]?.tool_call_id === c.id) continue;
            this.messages.push({ role: 'tool', tool_call_id: c.id, content: 'Cancelled by the user before this tool ran.' });
          }
          return finish({ status: 'cancelled' });
        };

        /** Execute a tool without approval; aborts propagate, other errors become results. */
        const runOne = async (callId: string, def: ToolDef, args: Record<string, unknown>): Promise<ToolResult> => {
          const toolSpan = tracer.startSpan(
            'gen_ai.execute_tool',
            {
              'gen_ai.operation.name': 'execute_tool',
              'gen_ai.tool.name': def.name,
              'gen_ai.tool.call.id': callId,
              'deepcode.tool.kind': def.kind,
            },
            turnSpan.spanId,
            'INTERNAL',
          );
          const t0 = Date.now();
          try {
            const small = this.config.smallModel === true;
            const touched: Array<{ abs: string; before: string | null; after: string }> = [];
            const result = await def.execute(args, small ? { ...rt, onFileEdited: (abs, before, after) => {
              touched.push({ abs, before, after });
              rt.onFileEdited?.(abs, before, after);
            } } : rt);
            for (const { abs, before, after } of touched) {
              // move_code and rename_code have already followed every import.
              if (def.name === 'edit_file' || def.name === 'write_file') result.content += editWarnings(this.cwd, abs, before ?? '');
              const rel = path.relative(this.cwd, abs).split(path.sep).join('/');
              changedFiles.add(rel);
              if (!originals.has(rel)) {
                originals.set(rel, before ?? '');
                if (before === null) missing.add(rel);
              }
              written.set(rel, after);
              if (after !== before) {
                unchecked = true;
                edits++;
                repeats.clear();
              }
            }
            if (small && def.name === 'read_file') result.content = withoutLineNumbers(result.content) + (result.ok !== false && typeof args.path === 'string' ? connectedFiles(this.cwd, path.resolve(this.cwd, args.path), seen) : '');
            if (small && def.name === 'search_files' && /^No matches/.test(result.content)) result.content += searchHint(this.cwd, args.pattern);
            tracer.endSpan(
              toolSpan,
              { 'deepcode.tool.ok': result.ok !== false, 'deepcode.tool.duration_ms': Date.now() - t0 },
              result.ok === false ? (result.display ?? 'tool error') : undefined,
            );
            return result;
          } catch (err) {
            if (isAbortError(err)) {
              tracer.endSpan(toolSpan, { 'deepcode.tool.ok': false, 'deepcode.tool.duration_ms': Date.now() - t0 }, 'cancelled');
              throw err;
            }
            const msg = (err as Error).message ?? String(err);
            tracer.endSpan(toolSpan, { 'deepcode.tool.ok': false, 'deepcode.tool.duration_ms': Date.now() - t0 }, msg);
            return { content: `Error: ${msg}${this.hintFor(def.name, args, msg)}`, display: `${def.name} failed · ${msg.split('\n')[0].slice(0, 90)}`, ok: false };
          }
        };

        const recordResult = (call: ToolCall, def: ToolDef | undefined, args: Record<string, unknown> | null, result: ToolResult): void => {
          this.messages.push({ role: 'tool', tool_call_id: call.id, content: capForModel(result.content) });
          hooks.onToolEnd?.(call, def, result, args);
        };

        while (ci < calls.length) {
          if (signal.aborted) return finishCancelled(ci);
          const call = calls[ci];
          const repeated = (c: ToolCall = call): void => {
            const key = `${c.function.name} ${c.function.arguments}`;
            // The same call twice in one reply is not yet a loop: the model has not seen the first result.
            if (counted.has(key)) return;
            counted.add(key);
            repeats.set(key, (repeats.get(key) ?? 0) + 1);
          };

          const def = getTool(call.function.name);
          let args: Record<string, unknown> | null = null;
          let parseError: string | undefined;
          try {
            args = parseToolArgs(call.function.arguments);
          } catch (e) {
            parseError = (e as Error).message;
          }
          hooks.onToolCall?.(call, def, args, parseError);

          if (res.finishReason === 'length') {
            // The arguments may be missing their end, so running them could do something else than intended.
            recordResult(call, def, args, { content: 'Error: your reply hit the output limit before this tool call was complete, so it was not run. Use smaller steps, for example write a long file in parts.', display: `${call.function.name} · not run, the reply was cut off`, ok: false });
            ci++;
            continue;
          }
          if (parseError || !args) {
            recordResult(call, def, null, { content: `Error: ${parseError ?? 'could not parse arguments'}`, display: `${call.function.name} · invalid arguments`, ok: false });
            ci++;
            continue;
          }
          if (!def) {
            recordResult(call, undefined, args, { content: `Error: unknown tool "${call.function.name}". Available tools: ${activeToolNames(this.activeToolsets).join(', ')}. Call load_tools to make more toolsets available.`, display: `unknown tool ${call.function.name}`, ok: false });
            ci++;
            continue;
          }

          // Independent read-only tools run concurrently; everything else runs
          // serially (confirm tools also need approval, one at a time).
          if (def.kind === 'read' && !def.confirm) {
            const wave: Array<{ call: ToolCall; def: ToolDef; args: Record<string, unknown> }> = [];
            while (ci < calls.length) {
              const c = calls[ci];
              const d = getTool(c.function.name);
              let a: Record<string, unknown> | null = null;
              let pe: string | undefined;
              try {
                a = parseToolArgs(c.function.arguments);
              } catch (e) {
                pe = (e as Error).message;
              }
              if (d && d.kind === 'read' && !d.confirm && !pe && a) {
                hooks.onToolCall?.(c, d, a, undefined);
                wave.push({ call: c, def: d, args: a });
                ci++;
              } else {
                break;
              }
            }
            for (const w of wave) hooks.onToolStart?.(w.call, w.def, w.args);
            let results: ToolResult[];
            try {
              results = await Promise.all(wave.map((w) => runOne(w.call.id, w.def, w.args)));
            } catch {
              // Aborted mid-wave: every tool_call id must still get a result message.
              for (const w of wave) recordResult(w.call, w.def, w.args, { content: 'Cancelled by the user.', display: `${w.def.name} cancelled`, ok: false });
              return finishCancelled(ci);
            }
            wave.forEach((w, idx) => {
              recordResult(w.call, w.def, w.args, results[idx]);
              repeated(w.call);
              lastFailed = results[idx].ok === false;
            });
            continue;
          }

          const hint = this.config.smallModel && hints < 2 && !hinted.has(String(args.path)) ? moveHint(this.cwd, def.name, args, userInput) : '';
          if (hint) {
            hints++;
            hinted.add(String(args.path));
            recordResult(call, def, args, { content: hint, display: `${def.name} ${String(args.path)} · pointed to a tool that also corrects the imports`, ok: false });
            ci++;
            continue;
          }
          const looks = def.name === 'run_command' && !this.config.askAlways && this.config.approveShell !== false && typeof args.command === 'string' && onlyLooks(args.command, this.cwd);
          if (!looks && evaluateApprovalPolicy(this.policy, def, args, this.sessionAllow) === 'ask') {
            let preview: ToolPreview | null = null;
            try {
              preview = def.preview ? await def.preview(args, rt) : null;
            } catch (e) {
              const msg = (e as Error).message ?? String(e);
              recordResult(call, def, args, { content: `Error: ${msg}${this.hintFor(def.name, args, msg)}`, display: `${def.name} failed · ${msg.split('\n')[0].slice(0, 80)}`, ok: false });
              repeated();
              lastFailed = true;
              ci++;
              continue;
            }
            if (preview?.noop) {
              recordResult(call, def, args, { content: preview.noop, display: `${def.name} · ${preview.noop.slice(0, 80)}`, ok: true });
              repeated();
              ci++;
              continue;
            }
            let decision: ApprovalDecision;
            try {
              decision = hooks.approve
                ? await hooks.approve({ call, def, args, preview, summary: def.summarize(args) })
                : { type: 'no' };
            } catch (err) {
              if (isAbortError(err) || signal.aborted) return finishCancelled(ci);
              throw err;
            }
            if (signal.aborted) return finishCancelled(ci);
            if (decision.type === 'no') {
              recordResult(call, def, args, {
                content: 'The user rejected this tool call. Do not repeat it unchanged; ask how they want to proceed or try a different approach.',
                display: 'rejected by user',
                ok: false,
              });
              repeated();
              ci++;
              continue;
            }
            if (decision.type === 'feedback') {
              const text = decision.text.trim();
              recordResult(call, def, args, {
                content: `The user rejected this tool call and gave this feedback: "${text}". Adjust the approach accordingly; do not repeat the same call unchanged.`,
                display: `rejected with feedback: ${text.slice(0, 100)}`,
                ok: false,
              });
              ci++;
              continue;
            }
            if (decision.type === 'always') this.sessionAllow.add(def.name);
          }

          hooks.onToolStart?.(call, def, args);
          let result: ToolResult;
          try {
            result = await runOne(call.id, def, args);
          } catch (err) {
            if (isAbortError(err) || signal.aborted) return finishCancelled(ci);
            throw err;
          }
          if (signal.aborted) {
            recordResult(call, def, args, { content: 'Cancelled by the user.', display: `${def.name} cancelled`, ok: false });
            return finishCancelled(ci + 1);
          }
          // Nobody was asked, so the screen has not shown the command yet.
          if (looks) result.display = `${String(args.command).trim()} · ${(result.display ?? '').replace(/^run_command\s*(·\s*)?/, '')}`;
          if (def.name === 'run_command' && result.ok === false) thinkNext = true;
          if (def.name === 'run_command' && !this.config.smallModel && /^\[[^\n]*timed out after/.test(result.content)) result.content += '\nIf it needs this long, start it with run_background instead.';
          if (def.name === 'task_list' && result.ok !== false) {
            usedTaskTool = true;
          }
          recordResult(call, def, args, result);
          ci++;
          if (this.config.smallModel) {
            repeated();
            lastFailed = result.ok === false;
            if (def.name === 'run_command') {
              failure = result.ok === false ? { command: String(args.command), output: result.content, edits } : null;
              const failed = failure ? failedCount(result.content) : 0;
              if (isTestCommand(args.command) && written.size && (!best || best.command !== args.command || failed < best.failed)) best = { command: String(args.command), failed, files: new Map(written) };
              if (!isTestCommand(args.command)) {
                // not a test run
              } else if (!failure) failedTests = 0;
              else if (edits !== testedAt) {
                failedTests = failed < fewest ? 1 : failedTests + 1;
                fewest = Math.min(fewest, failed);
                testedAt = edits;
              }
            }
            if (failedTests >= 2 && changedFiles.size && ci >= calls.length) {
              const start = new Map([...originals].map(([f, text]) => [f, missing.has(f) ? null : text]));
              if (restarts === 2) {
                // The tests choose: the attempt with the fewest failures stays.
                const count = best && Number.isFinite(best.failed) ? best.failed : null;
                const now = failedCount(result.content);
                const kept = best && best.failed < now ? await this.putBack(`Keep the best attempt (${count} failing)`, new Map([...start, ...best.files]), written, hooks, rt) : true;
                if (signal.aborted) return finish({ status: 'cancelled' });
                const left = kept ? count : Number.isFinite(now) ? now : null;
                return finish({ status: 'incomplete', stuck: true, error: `The tests still fail after three different attempts, so the model stopped.${left === null ? '' : ` The files hold ${kept ? 'the best attempt' : 'the last attempt'}, with ${left} failing test${left === 1 ? '' : 's'}.`}` });
              }
              // Each attempt starts from the same files, so that a wrong change in one does not stay in the next.
              await this.putBack(`Undo attempt ${restarts + 1} to try another way`, start, written, hooks, rt);
              if (signal.aborted) return finish({ status: 'cancelled' });
              restarts++;
              failedTests = 0;
              fewest = Infinity;
              failure = null;
              repeats.clear();
              const first = this.messages.indexOf(request);
              if (first >= 0) this.messages.splice(first + 1);
              this.remind(freshStart(this.cwd, originals, String(args.command), result.content));
            }
          }
        }
        if (this.config.smallModel && Math.max(0, ...repeats.values()) >= 3) {
          wrapUp = { failedEdit: lastFailed };
          this.remind(WRAP_UP);
        }
      }
    } finally {
      const totalCost = costOf(turnUsage, this.config.prices);
      tracer.endSpan(
        turnSpan,
        {
          'deepcode.status': finalOutcome.status,
          'deepcode.cost_usd': Number(totalCost.toFixed(8)),
          'gen_ai.usage.input_tokens': turnUsage.prompt,
          'gen_ai.usage.output_tokens': turnUsage.completion,
          'deepcode.usage.reasoning_tokens': turnUsage.reasoning,
          'deepcode.usage.cache_hit_tokens': turnUsage.cacheHit,
        },
        finalOutcome.status === 'done' ? undefined : (finalOutcome.error ?? finalOutcome.status),
      );
      hooks.onTurnEnd?.({ outcome: finalOutcome, usage: turnUsage, costUsd: totalCost, durationMs: Date.now() - turnStartedAt });
      await tracer.flush();
      if (this.controller === controller) this.controller = null;
      this.onProgress?.();
    }
  }
}
