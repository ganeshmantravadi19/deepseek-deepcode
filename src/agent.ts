/**
 * Agent loop: stream an assistant reply, run any tool calls under the approval
 * policy, feed results back, repeat until the model answers without tools.
 */
import { emptyUsage, addUsage, type Usage } from './usage.ts';
import path from 'node:path';
import type { Config } from './config.ts';
import { TaskStore } from './tasks.ts';
import { gitStatusSummary, type GitStatusSummary } from './gitinfo.ts';
import { buildSystemPrompt } from './prompt.ts';
import { defaultFlags, streamChat, isAbortError, LlmError, type ChatMessage, type ToolCall } from './llm.ts';
import { activeToolNames, activeToolSpecs, toolsetOf, getTool, listSkills, parseToolArgs, toolsetNames } from './tools/registry.ts';
import { connectedFiles, DO_IT_NOW, editHint, editWarnings, finalCheck, readOrEmpty, recoverToolCall, searchHint, SMALL_TOOLS, stoppedAtPlan, withoutLineNumbers } from './small.ts';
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
  onReasoningDelta?: (delta: string) => void;
  onContentDelta?: (delta: string) => void;
  onAssistantMessage?: (info: AssistantInfo) => void;
  onToolCall?: (call: ToolCall, def: ToolDef | undefined, args: Record<string, unknown> | null, parseError?: string) => void;
  approve?: (req: ApprovalRequest) => Promise<ApprovalDecision>;
  onToolStart?: (call: ToolCall, def: ToolDef, args: Record<string, unknown>) => void;
  onToolEnd?: (call: ToolCall, def: ToolDef | undefined, result: ToolResult, args: Record<string, unknown> | null) => void;
  onOutput?: (chunk: string) => void;
  onIterationLimit?: (limit: number) => void;
  /** Called when older chat messages are dropped or old tool outputs trimmed to stay within the context budget (task memory is kept). */
  onCompacted?: (droppedMessages: number, estimatedTokens: number, trimmedToolResults: number) => void;
}

export interface TurnOutcome {
  /** 'incomplete': the reply was cut off or withheld; its text, if any, is partial. */
  status: 'done' | 'cancelled' | 'limit' | 'incomplete' | 'error';
  error?: string;
  /** Why the model's last reply ended, as reported by the API. */
  finishReason?: string | null;
}

export interface SessionEdit {
  before: string | null;
  after: string;
}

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
  /** Persistent task memory (.deepcode/tasks.json), injected into every request. */
  readonly tasks: TaskStore;
  messages: ChatMessage[] = [];
  usage: Usage = emptyUsage();
  turns = 0;
  /** Tools the user chose to always allow for this session ("a"). */
  sessionAllow = new Set<string>();
  /** Files changed this session: first-seen content before, latest content after. */
  edits = new Map<string, SessionEdit>();
  private controller: AbortController | null = null;
  readonly fetchImpl: typeof fetch | undefined;
  /** Prompt tokens reported by the last API response (used to trigger context compaction). */
  private lastPromptTokens = 0;
  private compactedMessagesTotal = 0;
  private readonly bodyFlags = defaultFlags();
  private currentNudge: string | undefined;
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

  private remind(content: string): void {
    this.reminder = { role: 'user', content };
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
    return names.filter((n) => SMALL_TOOLS.includes(n) || asked.has(toolsetOf(n)));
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

  /** The code-rendered task-memory block injected into every request. */
  memoryBlock(): string {
    return this.tasks.memoryBlock({
      compactedMessages: this.compactedMessagesTotal,
      editedFiles: this.editedFiles(),
      nudge: this.currentNudge,
      git: this.gitStatus(),
    });
  }

  /** Reset the conversation, usage, edit log and task memory (used by /clear). */
  clear(): void {
    this.messages = [];
    this.usage = emptyUsage();
    this.edits.clear();
    this.turns = 0;
    this.tasks.clear();
    this.lastPromptTokens = 0;
    this.compactedMessagesTotal = 0;
    this.currentNudge = undefined;
    this.gitCache = null;
    this.activeToolsets = this.resolveToolsets(this.config.toolsets);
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
    if (iteration === 0 || usedTaskTool || this.config.smallModel) return undefined;
    const st = this.tasks.getState();
    if (st.tasks.length === 0) {
      return 'Task memory reminder: no tasks recorded for this request yet. Call task_list { "action": "add", "goal": "<the user\'s request>", "titles": ["step 1", "step 2", ...] } now so the plan is stored before you continue.';
    }
    const hasActive = st.tasks.some((t) => t.status === 'in_progress');
    const hasPending = st.tasks.some((t) => t.status === 'pending');
    if (!hasActive && hasPending) {
      const next = st.tasks.find((t) => t.status === 'pending');
      return `Task memory reminder: mark the task you are working on with task_list { "action": "update", "id": "${next!.id}", "status": "in_progress" } (and mark finished ones "done") so progress is recorded.`;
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
      if (msgs[i].role === 'user' && msgs.length - i >= 2) {
        cut = i;
        break;
      }
    }
    const estimate = this.lastPromptTokens;
    if (cut >= 2 && msgs[msgs.length - 1].role === 'user') {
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

  get busy(): boolean {
    return this.controller !== null;
  }

  /** Cancel the current turn (Ctrl+C). Safe to call when idle. */
  cancel(): void {
    this.controller?.abort();
  }

  private makeRuntime(signal: AbortSignal, hooks: TurnHooks): ToolRuntime {
    return {
      cwd: this.cwd,
      tasks: this.tasks,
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

  /** `newGoal`: this request stands on its own (one-shot runs), so an earlier goal in this folder does not apply. */
  async runTurn(userInput: string, hooks: TurnHooks = {}, opts: { newGoal?: boolean } = {}): Promise<TurnOutcome> {
    if (!this.config.apiKey) {
      return { status: 'error', error: 'DEEPSEEK_API_KEY is not set.' };
    }
    if (this.controller) return { status: 'error', error: 'A turn is already running.' };

    // A reminder that got no reply belongs to the turn that ended.
    if (this.reminder && this.messages.at(-1) === this.reminder) this.messages.pop();
    this.messages.push({ role: 'user', content: userInput });
    // Task memory: remember the request; capture the first request as the goal automatically.
    if (opts.newGoal) this.tasks.startRequest(userInput);
    else {
      this.tasks.recordRequest(userInput);
      if (!this.tasks.getState().goal.trim()) this.tasks.setGoal(userInput);
    }
    this.turns++;
    let usedTaskTool = false;
    let reminders = 0;
    // Small-model mode: files whose text the model has seen, files it changed, and changes since the last check.
    const seen = new Set<string>();
    const changedFiles = new Set<string>();
    let unchecked = false;
    let checks = 0;
    let thinkNext = false;
    let thoughts = 0;
    const controller = new AbortController();
    this.controller = controller;
    const signal = controller.signal;
    const rt = this.makeRuntime(signal, hooks);
    const maxIter = this.config.maxIterations;

    try {
      for (let iteration = 0; iteration < maxIter; iteration++) {
        if (signal.aborted) return { status: 'cancelled' };

        // Refresh the deterministic reminder and compact the chat if the context budget was exceeded.
        this.currentNudge = this.nudgeFor(iteration, usedTaskTool);
        const compacted = this.compactIfNeeded();
        if (compacted.droppedMessages > 0 || compacted.trimmedToolResults > 0) {
          hooks.onCompacted?.(compacted.droppedMessages, compacted.droppedTokens, compacted.trimmedToolResults);
        }

        const startedAt = Date.now();
        const offered = this.offeredTools();
        const think = thinkNext && this.canThink && this.config.thinkOnCheck === true && thoughts < 4;
        thinkNext = false;
        if (think) thoughts++;
        let res;
        try {
          res = await streamChat({
            apiUrl: this.config.apiUrl,
            apiKey: this.config.apiKey as string,
            model: this.config.model,
            messages: [{ role: 'system', content: this.systemPrompt }, ...this.messages],
            tools: activeToolSpecs(this.activeToolsets).filter((t) => offered.includes(t.function.name)),
            // After a reminder a little variation, or the model repeats the same reply.
            temperature: this.config.smallModel ? (reminders ? 0.4 : 0) : undefined,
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
          if (isAbortError(err) || signal.aborted) return { status: 'cancelled' };
          if (think && err instanceof LlmError && /not support thinking/i.test(err.message)) {
            this.canThink = false;
            continue;
          }
          if (err instanceof LlmError) return { status: 'error', error: err.message };
          return { status: 'error', error: (err as Error).message ?? String(err) };
        }
        const durationMs = Date.now() - startedAt;
        if (think && res.finishReason === 'length') {
          // It thought until the limit: ask again without thinking.
          this.usage = addUsage(this.usage, res.usage);
          continue;
        }
        if (this.config.smallModel && !res.toolCalls.length && res.finishReason !== 'length') {
          const call = recoverToolCall(res.content, offered, `text_${this.turns}_${iteration}`);
          if (call) res.toolCalls.push(call);
        }
        this.usage = addUsage(this.usage, res.usage);
        if (typeof res.usage.prompt === 'number' && res.usage.prompt > 0) this.lastPromptTokens = res.usage.prompt;

        const assistantMsg: ChatMessage = {
          role: 'assistant',
          content: res.content || (res.toolCalls.length ? null : ''),
        };
        if (res.toolCalls.length) assistantMsg.tool_calls = res.toolCalls;
        if (this.config.thinking === 'enabled' && res.reasoning) assistantMsg.reasoning_content = res.reasoning;
        this.messages.push(assistantMsg);

        hooks.onAssistantMessage?.({
          content: res.content,
          reasoning: res.reasoning,
          usage: res.usage,
          toolCalls: res.toolCalls,
          finishReason: res.finishReason,
          durationMs,
          iteration,
        });

        if (res.toolCalls.length === 0) {
          const reason = res.finishReason;
          if (this.config.smallModel && reason !== 'length' && reminders < (res.content.trim() ? 1 : 2) && stoppedAtPlan(res.content)) {
            reminders++;
            this.remind(DO_IT_NOW);
            continue;
          }
          if (this.config.smallModel && unchecked && checks < 2 && reason !== 'length') {
            checks++;
            unchecked = false;
            thinkNext = true;
            this.remind(finalCheck(this.cwd, [...changedFiles], userInput));
            continue;
          }
          if (reason === null || reason === 'stop' || reason === 'tool_calls') return { status: 'done', finishReason: reason };
          const why =
            reason === 'length'
              ? `The reply was cut off at the limit of ${this.config.maxTokens} output tokens (DEEPCODE_MAX_TOKENS) or the model's context size.`
              : reason === 'content_filter'
                ? 'The reply was withheld or cut by the API\'s content filter.'
                : `The API ended the reply early (${reason}).`;
          return { status: 'incomplete', error: why, finishReason: reason };
        }

        const calls = res.toolCalls;
        let ci = 0;

        const finishCancelled = (fromIndex: number): TurnOutcome => {
          for (let k = fromIndex; k < calls.length; k++) {
            const c = calls[k];
            if (this.messages[this.messages.length - 1]?.tool_call_id === c.id) continue;
            this.messages.push({ role: 'tool', tool_call_id: c.id, content: 'Cancelled by the user before this tool ran.' });
          }
          return { status: 'cancelled' };
        };

        /** Execute a tool without approval; aborts propagate, other errors become results. */
        const runOne = async (def: ToolDef, args: Record<string, unknown>): Promise<ToolResult> => {
          try {
            const small = this.config.smallModel === true;
            const changes = small && ['edit_file', 'write_file'].includes(def.name) && typeof args.path === 'string' ? path.resolve(this.cwd, args.path) : '';
            const before = changes ? readOrEmpty(changes) : '';
            const result = await def.execute(args, rt);
            if (changes && result.ok !== false) {
              result.content += editWarnings(this.cwd, changes, before);
              changedFiles.add(path.relative(this.cwd, changes).split(path.sep).join('/'));
              unchecked = true;
            }
            if (small && def.name === 'read_file') result.content = withoutLineNumbers(result.content) + (result.ok !== false && typeof args.path === 'string' ? connectedFiles(this.cwd, path.resolve(this.cwd, args.path), seen) : '');
            if (small && def.name === 'search_files' && /^No matches/.test(result.content)) result.content += searchHint(this.cwd, args.pattern);
            return result;
          } catch (err) {
            if (isAbortError(err)) throw err;
            const msg = (err as Error).message ?? String(err);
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
              results = await Promise.all(wave.map((w) => runOne(w.def, w.args)));
            } catch {
              // Aborted mid-wave: every tool_call id must still get a result message.
              for (const w of wave) recordResult(w.call, w.def, w.args, { content: 'Cancelled by the user.', display: `${w.def.name} cancelled`, ok: false });
              return finishCancelled(ci);
            }
            wave.forEach((w, idx) => recordResult(w.call, w.def, w.args, results[idx]));
            continue;
          }

          if (def.confirm && !this.config.autoApprove && !this.sessionAllow.has(def.name)) {
            let preview: ToolPreview | null = null;
            try {
              preview = def.preview ? await def.preview(args, rt) : null;
            } catch (e) {
              const msg = (e as Error).message ?? String(e);
              recordResult(call, def, args, { content: `Error: ${msg}${this.hintFor(def.name, args, msg)}`, display: `${def.name} failed · ${msg.split('\n')[0].slice(0, 80)}`, ok: false });
              ci++;
              continue;
            }
            if (preview?.noop) {
              recordResult(call, def, args, { content: preview.noop, display: `${def.name} · ${preview.noop.slice(0, 80)}`, ok: true });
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
            result = await runOne(def, args);
          } catch (err) {
            if (isAbortError(err) || signal.aborted) return finishCancelled(ci);
            throw err;
          }
          if (signal.aborted) {
            recordResult(call, def, args, { content: 'Cancelled by the user.', display: `${def.name} cancelled`, ok: false });
            return finishCancelled(ci + 1);
          }
          if (def.name === 'run_command' && result.ok === false) thinkNext = true;
          if (def.name === 'task_list' && result.ok !== false) {
            usedTaskTool = true;
            this.currentNudge = undefined;
          }
          recordResult(call, def, args, result);
          ci++;
        }
      }
      hooks.onIterationLimit?.(maxIter);
      return { status: 'limit', error: `Stopped after ${maxIter} model steps without a final answer (DEEPCODE_MAX_ITERATIONS).` };
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }
}
