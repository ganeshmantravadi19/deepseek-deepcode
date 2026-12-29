/**
 * App: the interactive terminal session. Wires the editor, the LiveRegion,
 * the Agent and the visual building blocks into the deepcode experience:
 * banner, status line, streaming thinking box, live Markdown, tool cards,
 * single-key approval prompts, slash commands and Ctrl+C turn cancellation.
 */
import { plainOutput, stripAnsi, stringWidth, truncateAnsi, visibleText } from './ansi.ts';
import { Agent, type ApprovalDecision, type ApprovalRequest, type AssistantInfo, type TurnHooks } from './agent.ts';
import type { Config } from './config.ts';
import { summarizeDiff } from './diff.ts';
import { Editor } from './editor.ts';
import { InputHistory } from './history.ts';
import { LiveRegion } from './live.ts';
import { renderMarkdown } from './markdown.ts';
import { SPINNER_FRAMES, THINK_TAIL_LINES, approvalLine, bannerLines, diffCardLines, errorLines, helpLines, previewToDiffCard, spinnerLine, statsLine, statusLine, thoughtSummary, thinkingFullBox, thinkingTailBox, toolEndLine, userLines } from './ui.ts';
import { palette, t } from './theme.ts';
import { Terminal, type Key } from './term.ts';
import { addUsage, costOf, emptyUsage, fmtCost, fmtTokens, totalTokens } from './usage.ts';
import { ToolError, type ToolResult } from './tools/types.ts';
import { describePlugin, loadPlugins, pluginAliases, readDisabled, setPluginEnabled, trustProjectPlugins, writeDisabled, type LoadedPlugin } from './plugins.ts';

export interface AppOptions {
  config: Config;
  cwd: string;
  initialPrompt?: string;
  /** Headless mode: no TTY, no live regions; approvals auto-resolved by config.autoApprove. */
  headless?: boolean;
  /** With headless: print a single JSON result object instead of plain text. */
  json?: boolean;
  /** Plugins discovered at startup (already registered in the tool registry). */
  plugins?: LoadedPlugin[];
  pluginErrors?: Array<{ file: string; message: string }>;
  /** Things a script should know about, for example plugins that were not loaded. */
  warnings?: string[];
}

type ApproveKey = 'y' | 'n' | 'a' | 'e' | 'cancel';
type ThinkingMode = 'collapse' | 'keep' | 'quiet';

const SLASH_COMMANDS = ['/help', '/clear', '/diff', '/thinking', '/task', '/cost', '/plugins', '/exit'];
const SLASH_USAGE: Record<string, string> = {
  thinking: '[collapse | keep | quiet]',
  task: '[add <title> | start|done|block|pending|cancel <id> | goal <text> | clear]',
  plugins: '[list | enable <name> | disable <name> | trust | reload]',
};
const THINKING_MODES: ThinkingMode[] = ['collapse', 'keep', 'quiet'];

const THINKING_HELP: Record<ThinkingMode, string> = {
  collapse: 'live box while thinking, then a one-line summary',
  keep: 'the full thinking trace stays on screen',
  quiet: 'spinner only; a one-line summary at the end',
};

function shortPath(abs: string, cwd: string): string {
  const rel = abs.startsWith(cwd) ? abs.slice(cwd.length).replace(/^[\\/]/, '') : abs;
  return rel || abs;
}

export class App {
  readonly config: Config;
  readonly cwd: string;
  readonly agent: Agent;
  private readonly term: Terminal;
  private readonly editor: Editor;
  private readonly history: InputHistory;
  private readonly live: LiveRegion;
  private readonly initialPrompt?: string;
  private readonly headless: boolean;
  private readonly jsonMode: boolean;
  private plugins: LoadedPlugin[];
  private pluginErrors: Array<{ file: string; message: string }>;
  private readonly warnings: string[];
  private thinkingMode: ThinkingMode = 'collapse';
  private exiting = false;
  private shownWarning = '';

  constructor(opts: AppOptions) {
    this.config = opts.config;
    this.cwd = opts.cwd;
    this.initialPrompt = opts.initialPrompt;
    this.headless = !!opts.headless;
    this.jsonMode = !!opts.json;
    this.plugins = opts.plugins ?? [];
    this.pluginErrors = opts.pluginErrors ?? [];
    this.warnings = opts.warnings ?? [];
    this.term = new Terminal();
    this.live = new LiveRegion({ write: (s) => this.term.write(s), rows: () => this.term.rows() });
    this.agent = new Agent({ config: opts.config, cwd: opts.cwd });
    this.history = new InputHistory(opts.config.historyFile);
    this.history.load();
    this.editor = new Editor(this.term, { completer: (text) => this.completeSlash(text), hint: (text) => this.slashHint(text) });
    this.editor.setHistory(this.history.items);
  }

  private get width(): number {
    return Math.max(40, Math.min(this.term.columns() - 2, 118));
  }

  private completeSlash(text: string): string[] {
    if (!text.startsWith('/') || text.includes('\n')) return [];
    if (text.startsWith('/thinking ')) {
      return THINKING_MODES.map((m) => `/thinking ${m}`).filter((c) => c.startsWith(text) && c !== text);
    }
    if (text.startsWith('/plugins ')) {
      const names = this.plugins.map((p) => p.name);
      return [...names.map((n) => `/plugins enable ${n}`), ...names.map((n) => `/plugins disable ${n}`), '/plugins trust', '/plugins reload'].filter((c) => c.startsWith(text) && c !== text);
    }
    if (text.startsWith('/task ')) {
      return ['/task add ', '/task start ', '/task done ', '/task block ', '/task goal ', '/task clear'].map((c) => c.trimEnd()).filter((c) => c.startsWith(text.replace(/\s+$/, '') ) || text.startsWith(c + ' '));
    }
    if (text.includes(' ')) return [];
    return SLASH_COMMANDS.filter((c) => c.startsWith(text) && c !== text);
  }

  /** Live hint shown under the prompt while the user types a slash command. */
  private slashHint(text: string): string | null {
    const t = text.trimStart();
    if (!t.startsWith('/')) return null;
    const space = t.indexOf(' ');
    if (space > 0) {
      const name = t.slice(1, space).toLowerCase();
      const usage = SLASH_USAGE[name];
      return usage ? `/${name} ${usage}` : null;
    }
    const q = t.slice(1).toLowerCase();
    if (q === '') return 'commands: ' + SLASH_COMMANDS.join('  ');
    const matches = SLASH_COMMANDS.filter((c) => c.slice(1).startsWith(q));
    if (matches.length === 0) return 'no command starts with /' + q + ' — commands: ' + SLASH_COMMANDS.join('  ');
    return matches.join('  ') + (matches.length > 1 ? '   · Tab to complete' : '');
  }

  private thinkingLabel(): string {
    return this.config.thinking === 'enabled' ? this.thinkingMode : 'off';
  }

  private printBanner(): void {
    const lines = bannerLines({
      model: this.config.model,
      local: this.config.local,
      cwd: this.cwd,
      thinking: this.config.thinking === 'enabled' ? 'on' : 'off',
      approveMode: this.config.autoApprove ? 'auto' : 'ask',
      width: this.term.columns() - 4,
      plugins: this.plugins
        .filter((p) => p.enabled)
        .map((p) => ({ name: p.name, tools: p.tools.map((t) => t.name), skills: p.skills.map((sk) => sk.name) })),
    });
    this.term.lines(lines.map((l) => '  ' + l));
  }

  private printPluginNotice(): void {
    const waiting = this.plugins.filter((p) => p.untrusted);
    if (!waiting.length) return;
    this.term.lines([
      '  ' + t.yellow(`⚠ This project brings ${waiting.length === 1 ? 'a plugin' : `${waiting.length} plugins`} that can run code on this computer: ${waiting.map((p) => visibleText(p.name)).join(', ')}.`),
      '  ' + t.dim('Not loaded. Check the files in .deepcode/plugins, then type /plugins trust to use them.'),
    ]);
  }

  private printStatusLine(): void {
    this.term.lines([
      statusLine({
        model: this.config.model,
        thinking: this.thinkingLabel(),
        tokens: totalTokens(this.agent.usage),
        costUsd: costOf(this.agent.usage, this.config.prices),
        edits: this.agent.edits.size,
        tasks: { done: this.agent.tasks.counts().done, total: this.agent.tasks.counts().total },
      }),
    ]);
  }

  private promptInfo(): { text: string; width: number } {
    return { text: t.brand('❯ '), width: 2 };
  }

  async run(): Promise<void> {
    if (this.headless) {
      const prompt = this.initialPrompt ?? '';
      await this.runTurnHeadless(prompt);
      return;
    }
    this.term.start();
    this.printBanner();
    this.printPluginNotice();
    if (this.initialPrompt && this.initialPrompt.trim()) {
      this.editor.setHistory(this.history.items);
      await this.handleInput(this.initialPrompt.trim());
    }
    while (!this.exiting) {
      this.printStatusLine();
      if (this.agent.tasks.warning && this.agent.tasks.warning !== this.shownWarning) {
        this.shownWarning = this.agent.tasks.warning;
        this.term.lines(['  ' + t.yellow('⚠ ' + visibleText(this.shownWarning))]);
      }
      const input = await this.editor.ask(this.promptInfo());
      if (input === null) break;
      this.editor.setHistory(this.history.items);
      await this.handleInput(input);
    }
    this.term.stop();
    this.printExitSummary();
  }

  private printExitSummary(): void {
    const u = this.agent.usage;
    const parts = [`${this.agent.turns} turn${this.agent.turns === 1 ? '' : 's'}`, `${fmtTokens(totalTokens(u))} tokens`];
    if (totalTokens(u) > 0) parts.push(`≈${fmtCost(costOf(u, this.config.prices))}`);
    this.term.lines(['', '  ' + t.dim(`Session ended · ${parts.join(' · ')}`)]);
  }

  // -------------------------------------------------------------------------
  // Input handling
  // -------------------------------------------------------------------------

  private async handleInput(input: string): Promise<void> {
    const trimmed = input.trim();
    if (!trimmed) return;
    this.history.add(trimmed);
    this.term.lines(userLines(trimmed, this.term.columns() - 2));
    if (/^\/(?:[A-Za-z]+(?:\s|$)|$)/.test(trimmed)) {
      await this.handleSlash(trimmed);
      return;
    }
    await this.runTurn(trimmed);
  }

  // -------------------------------------------------------------------------
  // Turn execution with live UI
  // -------------------------------------------------------------------------

  private async runTurn(input: string): Promise<void> {
    const term = this.term;
    const live = this.live;
    const width = this.width;
    const rowsLimit = Math.max(4, term.rows() - 1);
    const prices = this.config.prices;

    type Phase = 'waiting' | 'thinking' | 'content' | 'tool' | 'idle';
    let phase: Phase = 'waiting';
    let spinnerTimer: NodeJS.Timeout | null = null;
    let spinnerFrame = 0;
    let requestStart = Date.now();
    let thinkingText = '';
    let thinkingStart = 0;
    let thinkingExpanded = this.thinkingMode === 'keep';
    let thinkingTimer: NodeJS.Timeout | null = null;
    let contentText = '';
    let contentPending = false;
    let contentTimer: NodeJS.Timeout | null = null;
    let cmdBuf = '';
    let cmdLinesShown = 0;
    let cmdHidden = false;
    let turnAbortedByUser = false;
    let turnUsage = emptyUsage();
    const turnStart = Date.now();

    const stopSpinner = (): void => {
      if (spinnerTimer) clearInterval(spinnerTimer);
      spinnerTimer = null;
    };
    const stopTimers = (): void => {
      stopSpinner();
      if (thinkingTimer) clearTimeout(thinkingTimer);
      if (contentTimer) clearTimeout(contentTimer);
      thinkingTimer = null;
      contentTimer = null;
    };

    const showSpinner = (): void => {
      stopSpinner();
      requestStart = Date.now();
      const tick = (): void => {
        if (phase !== 'waiting') return;
        live.update([spinnerLine(SPINNER_FRAMES[spinnerFrame++ % SPINNER_FRAMES.length], 'Thinking', Date.now() - requestStart)], 1);
      };
      tick();
      spinnerTimer = setInterval(tick, 90);
    };

    const thinkingRight = (): string => `${((Date.now() - thinkingStart) / 1000).toFixed(1)}s · ${thinkingText.length.toLocaleString('en-US')} chars`;

    const drawThinking = (): void => {
      thinkingTimer = null;
      if (phase !== 'thinking') return;
      if (this.thinkingMode === 'quiet' && !thinkingExpanded) {
        live.update([spinnerLine(SPINNER_FRAMES[spinnerFrame++ % SPINNER_FRAMES.length], 'Thinking', Date.now() - thinkingStart, `${thinkingText.length.toLocaleString('en-US')} chars`)], 1);
        return;
      }
      if (thinkingExpanded) {
        // Stable header (no live timer) so committed top lines stay valid.
        live.update(thinkingFullBox(thinkingText, width), rowsLimit);
      } else {
        live.update(thinkingTailBox(thinkingText, width, thinkingRight(), THINK_TAIL_LINES), Math.min(rowsLimit, THINK_TAIL_LINES + 2));
      }
    };
    const scheduleThinking = (): void => {
      if (thinkingTimer) return;
      thinkingTimer = setTimeout(drawThinking, 35);
    };

    const beginThinking = (): void => {
      stopSpinner();
      phase = 'thinking';
      thinkingText = '';
      thinkingStart = Date.now();
      thinkingExpanded = this.thinkingMode === 'keep';
      live.clear();
      live.reset();
    };

    const endThinking = (): void => {
      stopSpinner();
      if (thinkingTimer) {
        clearTimeout(thinkingTimer);
        thinkingTimer = null;
      }
      if (phase !== 'thinking') return;
      const duration = Date.now() - thinkingStart;
      const chars = thinkingText.length;
      if (this.thinkingMode === 'quiet' || (this.thinkingMode === 'collapse' && !thinkingExpanded)) {
        live.clear();
        live.reset();
        // Skip sub-second thoughts — they are noise, not reasoning worth surfacing.
        if (duration >= 1000) term.lines([thoughtSummary(duration, chars, this.thinkingMode === 'collapse' && !thinkingExpanded)]);
      } else {
        live.finish(thinkingFullBox(thinkingText, width));
        live.reset();
      }
      phase = 'idle';
    };

    const flushContent = (): void => {
      contentTimer = null;
      if (phase !== 'content') return;
      live.update(renderMarkdown(contentText, width), rowsLimit);
    };
    const scheduleContent = (): void => {
      if (contentTimer) return;
      contentTimer = setTimeout(flushContent, 35);
    };


    const emitCommandLine = (line: string): void => {
      if (cmdLinesShown >= 40) {
        if (!cmdHidden) {
          term.lines(['  ' + t.faint('│ ') + t.faint('… more output (not shown here; the model still receives it)')]);
          cmdHidden = true;
        }
        return;
      }
      cmdLinesShown++;
      const shown = truncateAnsi(t.dim(plainOutput(line).replace(/\t/g, '  ')), Math.max(10, term.columns() - 6));
      term.lines(['  ' + t.faint('│ ') + shown]);
    };
    const flushCommandRest = (): void => {
      if (cmdBuf.trim() && !cmdHidden) emitCommandLine(cmdBuf);
      cmdBuf = '';
    };

    // --- turn key handler (Ctrl+C cancels; "t" keeps the thinking trace) ---
    const onTurnKey = (key: Key): void => {
      if (key.type === 'ctrl-c') {
        turnAbortedByUser = true;
        this.agent.cancel();
        return;
      }
      if (key.type === 'text' && key.text === 't' && phase === 'thinking' && !thinkingExpanded) {
        thinkingExpanded = true;
        this.thinkingMode = this.thinkingMode === 'collapse' ? 'keep' : this.thinkingMode;
        live.clear();
        live.reset();
        drawThinking();
      }
    };
    term.setHandler(onTurnKey);

    const askApprovalKey = (): Promise<ApproveKey> =>
      new Promise((resolve) => {
        let done = false;
        term.setHandler((key: Key) => {
          if (done) return;
          const finish = (k: ApproveKey): void => {
            done = true;
            resolve(k);
          };
          if (key.type === 'ctrl-c') return finish('cancel');
          if (key.type === 'ctrl-d') return finish('cancel');
          if (key.type === 'escape') return finish('n');
          if (key.type === 'text' && key.text.length) {
            const ch = key.text[0].toLowerCase();
            if (ch === 'y' || ch === 'n' || ch === 'a' || key.text[0].toLowerCase() === 'e') {
              // consume the rest of a pasted burst normally
              finish(ch as ApproveKey);
            }
          }
        });
      });

    const approve = async (req: ApprovalRequest): Promise<ApprovalDecision> => {
      if (phase === 'thinking') endThinking();
      else if (phase === 'waiting') {
        stopSpinner();
        live.clear();
        live.reset();
      }
      phase = 'tool';
      // Without a preview, show the exact arguments: nothing is approved unseen.
      const shown = req.preview && (req.preview.kind !== 'note' || req.preview.body) ? req.preview : { kind: 'note' as const, title: req.preview?.title ?? req.def.name, body: `Arguments:\n${JSON.stringify(req.args, null, 2)}` };
      term.lines(previewToDiffCard(shown, width).map((l) => '  ' + l));
      const kind = req.preview?.kind ?? 'note';
      term.write(approvalLine(req.def.name, kind === 'diff' ? 'diff' : kind === 'command' ? 'command' : 'note'));
      const key = await askApprovalKey();
      term.write('\r\n');
      if (key === 'cancel') {
        turnAbortedByUser = true;
        this.agent.cancel();
        term.setHandler(onTurnKey);
        return { type: 'no' };
      }
      if (key === 'e') {
        const fbPrompt = t.yellow('✎ ') + t.dim('feedback ') + t.accentBold('❯ ');
        const feedback = await this.editor.ask({ text: fbPrompt, width: stringWidth(stripAnsi(fbPrompt)) });
        term.setHandler(onTurnKey);
        if (feedback === null) {
          turnAbortedByUser = true;
          this.agent.cancel();
          return { type: 'no' };
        }
        if (!feedback.trim()) return { type: 'no' };
        return { type: 'feedback', text: feedback.trim() };
      }
      term.setHandler(onTurnKey);
      if (key === 'y') return { type: 'yes' };
      if (key === 'a') {
        term.lines(['  ' + t.green('✓ ') + t.dim(`always allowing ${req.def.name} for the rest of this session`)]);
        return { type: 'always' };
      }
      return { type: 'no' };
    };

    const hooks: TurnHooks = {
      onReasoningDelta: (delta) => {
        if (phase === 'waiting') beginThinking();
        if (phase !== 'thinking') return;
        thinkingText += delta;
        scheduleThinking();
      },
      onContentDelta: (delta) => {
        if (phase === 'waiting') {
          stopSpinner();
          live.clear();
          live.reset();
          phase = 'content';
          contentText = '';
        } else if (phase === 'thinking') {
          endThinking();
          phase = 'content';
          contentText = '';
        }
        if (phase !== 'content') return;
        contentText += delta;
        contentPending = true;
        scheduleContent();
      },
      onAssistantMessage: (info: AssistantInfo) => {
        stopSpinner();
        contentPending = false;
        if (phase === 'thinking') endThinking();
        if (contentTimer) {
          clearTimeout(contentTimer);
          contentTimer = null;
        }
        const text = info.content;
        if (text.trim()) {
          live.finish(renderMarkdown(text, width));
          live.reset();
        } else {
          live.clear();
          live.reset();
        }
        // Accumulate usage for the single turn-end summary instead of printing per step.
        if (info.usage) turnUsage = addUsage(turnUsage, info.usage);
        phase = info.toolCalls.length ? 'tool' : 'idle';
      },
      onToolCall: () => {
        // result lines are printed in onToolEnd
      },
      onToolStart: (_call, def) => {
        cmdBuf = '';
        cmdLinesShown = 0;
        cmdHidden = false;
        void def;
      },
      approve,
      onOutput: (chunk: string) => {
        cmdBuf += chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        let idx: number;
        while ((idx = cmdBuf.indexOf('\n')) !== -1) {
          const line = cmdBuf.slice(0, idx);
          cmdBuf = cmdBuf.slice(idx + 1);
          emitCommandLine(line);
        }
      },
      onToolEnd: (call, def, result: ToolResult) => {
        flushCommandRest();
        const name = def?.name ?? call.function.name;
        // task_list is bookkeeping the model does between every step; its state is
        // already visible in the status line and /task, so keep the scroll quiet.
        if (name !== 'task_list') term.lines([toolEndLine(name, result)]);
        phase = 'idle';
      },
      onIterationLimit: (limit: number) => {
        term.lines(['  ' + t.yellow(`⚠ stopped after ${limit} model steps without a final answer`)]);
      },
      onCompacted: (dropped: number, tokens: number, trimmedTools: number) => {
        if (phase === 'waiting') {
          stopSpinner();
          live.clear();
          live.reset();
        }
        const what = dropped > 0
          ? `dropped ${dropped} older message${dropped === 1 ? '' : 's'}`
          : `trimmed ${trimmedTools} older tool output${trimmedTools === 1 ? '' : 's'}`;
        term.lines(['  ' + t.dim(`↻ context compacted: ${what} (≈${fmtTokens(tokens)} prompt tokens); goal, tasks, requests and changed files are kept in task memory.`)]);
      },
    };

    live.reset();
    phase = 'waiting';
    showSpinner();
    let outcome;
    try {
      outcome = await this.agent.runTurn(input, hooks);
    } catch (e) {
      stopTimers();
      if (live.liveHeight > 0) {
        live.clear();
        live.reset();
      }
      term.setHandler(null);
      throw e;
    }
    stopTimers();
    if (outcome.status !== 'done' && contentPending && contentText.trim()) {
      // The turn ended while an answer was arriving: keep what the user already saw.
      live.finish(renderMarkdown(contentText, width));
      live.reset();
    }
    if (live.liveHeight > 0) {
      live.clear();
      live.reset();
    }
    term.setHandler(null);
    if (outcome.status === 'cancelled') {
      term.lines(['  ' + t.yellow(turnAbortedByUser ? '⚠ Turn cancelled — back at the prompt.' : '⚠ Turn cancelled.')]);
    } else if (outcome.status === 'incomplete') {
      term.lines(['  ' + t.yellow(`⚠ ${outcome.error} The answer above is not complete.`)]);
    } else if (outcome.status === 'error') {
      const msg = outcome.error ?? 'Unknown error';
      const hint = /401|authentication|invalid.*key|unauthori[sz]ed/i.test(msg)
        ? '\nCheck that DEEPSEEK_API_KEY is set correctly in your environment.'
        : /402|insufficient|balance|quota/i.test(msg)
          ? '\nThe DeepSeek account may be out of balance.'
          : /429|rate.?limit/i.test(msg)
            ? '\nRate limited — wait a moment and try again.'
            : '';
      term.lines(errorLines(msg + hint, width).map((l) => '  ' + l));
    }
    // One summary line for the whole turn, instead of one after every model step.
    if (turnUsage.prompt || turnUsage.completion) {
      term.lines([
        statsLine({
          prompt: turnUsage.prompt,
          completion: turnUsage.completion,
          reasoning: turnUsage.reasoning || undefined,
          costUsd: costOf(turnUsage, prices),
          durationMs: Date.now() - turnStart,
        }),
      ]);
    }
  }

  /** Non-interactive single turn (stdin piped or -p/--print): prints only the final response text (or one JSON object). */
  private async runTurnHeadless(prompt: string): Promise<void> {
    const jsonMode = this.jsonMode;
    let content = '';
    const toolCalls: Array<{ name: string; arguments: Record<string, unknown> | null; ok: boolean; display?: string; result?: string }> = [];
    const pending = new Map<string, { name: string; arguments: Record<string, unknown> | null }>();
    const hooks: TurnHooks = {
      onContentDelta: (d) => {
        content += d;
      },
      onAssistantMessage: (info) => {
        if (info.content && info.content !== content) content = info.content;
        if (info.toolCalls.length === 0) content = info.content;
      },
      approve: async (req) => {
        if (this.config.autoApprove) return { type: 'yes' };
        if (!jsonMode) process.stderr.write(`[skipped ${req.def.name}: approval required and --auto-approve was not given]\n`);
        return { type: 'no' };
      },
      onToolCall: (call, def, args) => {
        pending.set(call.id, { name: def?.name ?? call.function.name, arguments: args });
      },
      onToolEnd: (call, def, result, args) => {
        const name = def?.name ?? call.function.name;
        toolCalls.push({
          name,
          arguments: args ?? pending.get(call.id)?.arguments ?? null,
          ok: result.ok !== false,
          display: result.display,
          result: (result.content ?? '').slice(0, 4000),
        });
        if (!jsonMode) process.stderr.write(visibleText(`  ${name}: ${result.display ?? (result.ok === false ? 'failed' : 'ok')}`).replace(/\s*\n\s*/g, ' ') + '\n');
      },
    };
    let interrupts = 0;
    const onInterrupt = (): void => {
      if (++interrupts > 1) process.exit(130);
      this.agent.cancel();
    };
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onInterrupt);
    const outcome = await this.agent.runTurn(prompt, hooks, { newGoal: true });
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onInterrupt);
    const warnings = [...this.warnings, ...(this.agent.tasks.warning ? [this.agent.tasks.warning] : [])];
    process.exitCode = outcome.status === 'done' ? 0 : outcome.status === 'cancelled' ? 130 : 1;
    const usage = this.agent.usage;
    const costUsd = Number(costOf(usage, this.config.prices).toFixed(6));
    if (jsonMode) {
      const payload = {
        status: outcome.status,
        error: outcome.error,
        finish_reason: outcome.finishReason ?? undefined,
        warnings: warnings.length ? warnings : undefined,
        text: (content ?? '').trim(),
        tools: toolCalls,
        edits: [...this.agent.edits.keys()].map((abs) => shortPath(abs, this.cwd)),
        turns: this.agent.turns,
        usage: {
          prompt_tokens: usage.prompt,
          completion_tokens: usage.completion,
          reasoning_tokens: usage.reasoning,
          cache_hit_tokens: usage.cacheHit,
          cache_miss_tokens: usage.cacheMiss,
        },
        cost_usd: costUsd,
        model: this.config.model,
      };
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      return;
    }
    const text = (content ?? '').trim();
    // Raw for pipes and files; safe to look at on a terminal.
    if (text || outcome.status === 'done') process.stdout.write(((process.stdout.isTTY ? visibleText(text) : text) || '(no reply)') + '\n');
    for (const w of warnings) process.stderr.write(visibleText(`Warning: ${w}`) + '\n');
    if (outcome.status === 'cancelled') process.stderr.write('Cancelled.\n');
    else if (outcome.status !== 'done') process.stderr.write(visibleText(`Error: ${outcome.error}`) + '\n');
  }

  // -------------------------------------------------------------------------
  // Slash commands
  // -------------------------------------------------------------------------

  private async handleSlash(input: string): Promise<void> {
    const m = /^\/([A-Za-z]+)\s*([\s\S]*)$/.exec(input);
    const cmd = m ? m[1].toLowerCase() : '';
    const rest = m ? m[2].trim() : '';
    switch (cmd) {
      case '':
        this.term.lines(['  ' + t.dim('Commands: ' + SLASH_COMMANDS.join('  '))]);
        return;
      case 'help':
        this.term.lines(helpLines(this.term.columns() - 4).map((l) => '  ' + l));
        return;
      case 'clear':
        this.agent.clear();
        if (this.term.isTTY) this.term.write('\x1b[2J\x1b[3J\x1b[H');
        this.printBanner();
        this.term.lines(['  ' + t.dim('Conversation cleared (task memory was reset too; use /task to see it).')]);
        return;
      case 'diff':
        this.showDiff();
        return;
      case 'thinking': {
        const arg = rest.toLowerCase();
        if (arg === 'on') this.thinkingMode = 'collapse';
        else if (arg === 'off') this.thinkingMode = 'quiet';
        else if ((THINKING_MODES as string[]).includes(arg)) this.thinkingMode = arg as ThinkingMode;
        else {
          const idx = THINKING_MODES.indexOf(this.thinkingMode);
          this.thinkingMode = THINKING_MODES[(idx + 1) % THINKING_MODES.length];
        }
        this.term.lines(['  ' + t.accent('Thinking display: ') + t.bright(this.thinkingMode) + t.dim(` — ${THINKING_HELP[this.thinkingMode]}`)]);
        if (this.config.thinking !== 'enabled') this.term.lines(['  ' + t.yellow('Note: thinking is disabled by DEEPCODE_THINKING=disabled; the model will not send a trace.')]);
        return;
      }
      case 'task':
        this.handleTask(rest);
        return;
      case 'cost':
        this.showCost();
        return;
      case 'plugins':
        await this.handlePlugins(rest);
        return;
      case 'exit':
      case 'quit':
        this.exiting = true;
        return;
      default:
        this.term.lines(['  ' + t.yellow(`Unknown command "/${cmd}". `) + t.dim('Commands: ' + SLASH_COMMANDS.join('  '))]);
        return;
    }
  }

  private showDiff(): void {
    if (this.agent.edits.size === 0) {
      this.term.lines(['  ' + t.dim('No file changes in this session.')]);
      return;
    }
    const width = this.width;
    for (const [abs, edit] of this.agent.edits) {
      const rel = shortPath(abs, this.cwd);
      const summary = summarizeDiff(edit.before ?? '', edit.after, 3);
      const shown = summary.rows.length > 160 ? { ...summary, rows: summary.rows.slice(0, 160) } : summary;
      const lines = diffCardLines({
        title: rel,
        rows: shown.rows,
        add: summary.add,
        del: summary.del,
        width,
        truncated: Math.max(0, summary.rows.length - 160),
        isNewFile: edit.before === null,
      });
      this.term.lines(lines.map((l) => '  ' + l));
      this.term.lines(['']);
    }
  }

  private handleTask(rest: string): void {
    const tasks = this.agent.tasks;
    const parts = rest.split(/\s+/).filter(Boolean);
    const sub = (parts[0] ?? '').toLowerCase();
    const arg = parts.slice(1).join(' ');
    const show = (title?: string): void => {
      const st = tasks.getState();
      const c = tasks.counts();
      const lines: string[] = [];
      lines.push('  ' + t.brand('☑ ') + t.accentBold(title ?? 'Task memory') + t.dim(` · ${c.done}/${c.total} done`));
      lines.push('  ' + t.dim('goal: ') + (st.goal ? t.text(visibleText(st.goal)) : t.faint('(none)')));
      if (st.tasks.length) {
        for (const task of st.tasks) {
          const mark = task.status === 'done' ? t.green('☑') : task.status === 'in_progress' ? t.accent('▶') : task.status === 'blocked' ? t.red('!') : task.status === 'cancelled' ? t.faint('–') : t.dim('☐');
          const titleStyle = task.status === 'done' ? t.dim : task.status === 'cancelled' ? t.faint : t.text;
          const extra = [task.status === 'in_progress' ? 'in progress' : task.status === 'blocked' ? 'blocked' : task.status === 'cancelled' ? 'cancelled' : '', task.note ?? ''].filter(Boolean).join(' — ');
          lines.push(`  ${mark} ${t.dim(task.id.padEnd(3))} ${titleStyle(visibleText(task.title))}${extra ? t.faint(' — ' + visibleText(extra)) : ''}`);
        }
      } else lines.push('  ' + t.faint('(no tasks yet)'));
      if (st.requests.length) lines.push('  ' + t.faint(`requests remembered: ${st.requests.length}`));
      lines.push('  ' + t.faint(`stored in ${tasks.file}`));
      this.term.lines(lines);
    };
    if (!sub || sub === 'show') return show();
    if (sub === 'clear') {
      tasks.clear();
      this.term.lines(['  ' + t.green('✓ ') + t.dim('Task memory cleared.')]);
      return;
    }
    if (!arg) {
      this.term.lines(['  ' + t.dim('Usage: /task add <title> · /task start|done|block|pending|cancel <id> · /task goal <text> · /task clear')]);
      return;
    }
    if (sub === 'add') {
      const item = tasks.add(arg);
      return show(`Added ${item.id}`);
    }
    if (sub === 'goal') {
      tasks.setGoal(arg);
      return show('Goal updated');
    }
    const statusMap: Record<string, 'pending' | 'in_progress' | 'done' | 'blocked' | 'cancelled'> = { start: 'in_progress', done: 'done', block: 'blocked', pending: 'pending', cancel: 'cancelled' };
    if (statusMap[sub]) {
      const updated = tasks.update(arg, { status: statusMap[sub] });
      if (!updated) {
        this.term.lines(['  ' + t.yellow(`No task with id "${arg}".`)]);
        return;
      }
      return show(`Updated ${updated.id} → ${updated.status}`);
    }
    this.term.lines(['  ' + t.dim('Usage: /task [show] · add <title> · start|done|block|pending|cancel <id> · goal <text> · clear')]);
  }

  private async handlePlugins(rest: string): Promise<void> {
    const [sub, ...argParts] = rest.split(/\s+/).filter(Boolean);
    const arg = argParts.join(' ');
    const action = (sub ?? '').toLowerCase();
    if (!action || action === 'list') {
      if (!this.plugins.length && !this.pluginErrors.length) {
        this.term.lines(['  ' + t.dim('No plugins found. Put *.plugin.{mjs,js,ts,json} files in ~/.deepcode/plugins or .deepcode/plugins, or run: deepcode plugins install graphics')]);
        return;
      }
      this.term.lines(['  ' + t.accentBold(`Plugins (${this.plugins.length})`)]);
      for (const p of this.plugins) {
        for (const l of describePlugin(p).split('\n')) this.term.lines(['  ' + t.dim(visibleText(l))]);
      }
      for (const e of this.pluginErrors) this.term.lines(['  ' + t.red('✗ load error ') + t.dim(visibleText(`${e.file}: ${e.message}`))]);
      this.term.lines(['  ' + t.faint('Use /plugins disable <name> to drop a plugin (its tools and skills leave the prompt), /plugins enable <name>, /plugins reload.')]);
      return;
    }
    if (action === 'trust' && !this.plugins.some((p) => p.untrusted)) {
      this.term.lines(['  ' + t.dim('This project has no plugins waiting for trust.')]);
      return;
    }
    if (action === 'reload' || action === 'trust') {
      if (action === 'trust') trustProjectPlugins(this.cwd);
      for (const p of this.plugins) setPluginEnabled(p, false, true);
      const res = await loadPlugins(this.cwd, { apply: true });
      this.plugins = res.plugins;
      this.pluginErrors = res.errors;
      const on = this.plugins.filter((p) => p.enabled).map((p) => p.name);
      this.term.lines(['  ' + t.green('✓ ') + t.dim(`Reloaded plugins: ${on.length ? on.join(', ') : 'none enabled'}${this.pluginErrors.length ? ` · ${this.pluginErrors.length} error(s)` : ''}`)]);
      return;
    }
    if (action === 'disable' || action === 'enable') {
      if (!arg) {
        this.term.lines(['  ' + t.dim(`Usage: /plugins ${action} <name>` + (this.plugins.length ? ` (available: ${this.plugins.map((p) => p.name).join(', ')})` : ''))]);
        return;
      }
      const names = arg.split(/\s+/);
      const disabled = new Set(readDisabled(this.cwd));
      for (const name of names) {
        const p = this.plugins.find((x) => x.name === name);
        if (!p) {
          this.term.lines(['  ' + t.yellow(`Unknown plugin "${name}".` + (this.plugins.length ? ` Known: ${this.plugins.map((x) => x.name).join(', ')}` : ''))]);
          continue;
        }
        if (action === 'disable') {
          setPluginEnabled(p, false, true);
          for (const n of pluginAliases(p)) disabled.add(n);
          this.term.lines(['  ' + t.green('✓ ') + t.dim(`Disabled plugin "${p.name}" — its tools and skills are dropped from the prompt (saved to .deepcode/plugins.json).`)]);
        } else {
          try {
            setPluginEnabled(p, true, true);
            for (const n of pluginAliases(p)) disabled.delete(n);
            this.term.lines(['  ' + t.green('✓ ') + t.dim(`Enabled plugin "${p.name}" — tools: ${p.tools.map((x) => x.name).join(', ') || 'none'}${p.skills.length ? ` · skills: ${p.skills.map((x) => x.name).join(', ')}` : ''}`)]);
          } catch (e) {
            this.term.lines(['  ' + t.red('✗ ') + t.red(`Could not enable "${p.name}": ${(e as Error).message}`)]);
          }
        }
      }
      writeDisabled(this.cwd, [...disabled]);
      return;
    }
    this.term.lines(['  ' + t.dim('Usage: /plugins [list] · /plugins enable <name> · /plugins disable <name> · /plugins trust · /plugins reload')]);
  }

  private showCost(): void {
    const u = this.agent.usage;
    const cost = costOf(u, this.config.prices);
    const p = this.config.prices;
    const lines = [
      '  ' + t.accentBold('Session usage') + t.dim(` · ${this.agent.turns} turn${this.agent.turns === 1 ? '' : 's'}`),
      '  ' + t.dim('input:  ') + t.bright(u.prompt.toLocaleString('en-US')) + t.dim(` tokens (cache hit ${u.cacheHit.toLocaleString('en-US')}, cache miss ${u.cacheMiss.toLocaleString('en-US')})`),
      '  ' + t.dim('output: ') + t.bright(u.completion.toLocaleString('en-US')) + t.dim(` tokens${u.reasoning ? ` (reasoning ${u.reasoning.toLocaleString('en-US')})` : ''}`),
      '  ' + t.dim('estimate: ') + t.green(`≈${fmtCost(cost)}`) + t.faint(` · prices per 1M tokens: input $${p.input} · cache $${p.cacheInput} · output $${p.output} (override with DEEPCODE_PRICE_INPUT / DEEPCODE_PRICE_CACHE_INPUT / DEEPCODE_PRICE_OUTPUT)`),
      '  ' + t.faint('The API usage report is authoritative; the cost here is an estimate from those token counts.'),
    ];
    this.term.lines(lines);
  }
}

export { ToolError };
