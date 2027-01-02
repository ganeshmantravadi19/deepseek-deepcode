/**
 * App: the interactive terminal session. Wires the editor, the LiveRegion,
 * the Agent and the visual building blocks into the deepcode experience:
 * banner, status line, streaming thinking box, live Markdown, tool cards,
 * single-key approval prompts, slash commands and Ctrl+C turn cancellation.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { plainOutput, stripAnsi, stringWidth, truncateAnsi, visibleText, wrapAnsi } from './ansi.ts';
import { Agent, type ApprovalDecision, type ApprovalRequest, type AssistantInfo, type HandoverRequest, type TurnHooks } from './agent.ts';
import { isPlaceholderKey, keySetupHint, type Config } from './config.ts';
import { completeFile, fillCommand, ownCommands, parseTokens, type OwnCommand } from './commands.ts';
import { summarizeDiff } from './diff.ts';
import { cleanInput, Editor, type MenuItem } from './editor.ts';
import { InputHistory } from './history.ts';
import { stopCommand } from './jobs.ts';
import { HOOK_EVENTS, loadHooks } from './hooks.ts';
import { LiveRegion } from './live.ts';
import { ago, Sessions, type SessionInfo } from './sessions.ts';
import { renderMarkdown } from './markdown.ts';
import { OutputPreview, SPINNER_FRAMES, THINK_TAIL_LINES, APPROVAL_KEYS, approvalLines, bannerLines, diffCardLines, errorLines, helpLines, previewToDiffCard, spinnerLine, statsLine, statusLine, thoughtSummary, thinkingFullBox, thinkingTailBox, toolEndLine, userLines } from './ui.ts';
import { palette, t } from './theme.ts';
import { Terminal, type Key } from './term.ts';
import { addUsage, costOf, emptyUsage, fmtCost, fmtTokens, totalTokens } from './usage.ts';
import { ToolError, type ToolResult } from './tools/types.ts';
import { ARTIFACTS } from './tools/web-app.ts';
import { describePlugin, loadPlugins, pluginAliases, readDisabled, setPluginEnabled, trustProjectPlugins, writeDisabled, type LoadedPlugin } from './plugins.ts';
import { mcpCommand } from './mcp-presets.ts';
import type { McpManager, McpServerSpec } from './mcp.ts';
import type { RpcBridge } from './rpc.ts';

export interface AppOptions {
  config: Config;
  cwd: string;
  initialPrompt?: string;
  /** Headless mode: no TTY, no live regions; approvals auto-resolved by policy / RPC bridge. */
  headless?: boolean;
  /** With headless: print a single JSON result object instead of plain text. */
  json?: boolean;
  /** With headless: stream newline-delimited JSON (NDJSON) events in real time. */
  streamJson?: boolean;
  /** Optional bidirectional stdio RPC bridge (used by Python SDK for callbacks). */
  rpcBridge?: RpcBridge;
  /** MCP servers connected at startup, for /mcp. */
  mcp?: McpManager;
  /** Plugins discovered at startup (already registered in the tool registry). */
  plugins?: LoadedPlugin[];
  pluginErrors?: Array<{ file: string; message: string }>;
  /** Go on with the last conversation of this folder, or with the one that an id or words of its title name ("": choose). */
  continueLast?: boolean;
  resume?: string;
  /** Things a script should know about, for example plugins that were not loaded. */
  warnings?: string[];
}

type ApproveKey = 'y' | 'n' | 'a' | 'e' | 'cancel';
type ThinkingMode = 'collapse' | 'keep' | 'quiet';

/** In the order of the menu; the text stands next to each. */
const COMMANDS: Record<string, string> = {
  help: 'how to use deepcode',
  plan: 'look and plan only; nothing changes until you agree',
  undo: 'put the files of the last request back',
  diff: 'every change of this session',
  btw: 'ask something on the side',
  compact: 'replace the conversation by a summary',
  context: 'what fills the context, and when it is compacted',
  model: 'choose the model',
  effort: 'how much the model thinks',
  resume: 'go back to an earlier conversation',
  clear: 'start a new conversation',
  task: 'the task list',
  bg: 'start a command in the background',
  jobs: 'what runs in the background',
  open: 'open a page in your browser',
  init: 'write DEEPCODE.md, the guide to this project',
  cost: 'tokens and cost so far',
  claude: 'ask Claude Code',
  agy: 'ask Antigravity',
  thinking: 'how thinking is shown',
  mcp: 'servers that bring more tools',
  plugins: 'additions to deepcode',
  hooks: 'your commands that run at fixed points',
  exit: 'quit',
};
const SLASH_COMMANDS = Object.keys(COMMANDS).map((c) => `/${c}`);
/** These need something after them, so the menu does not send them yet. */
const NEED_TEXT = new Set(['plan', 'btw', 'bg', 'claude', 'agy']);

type Mode = 'ask' | 'edits' | 'plan';

const SLASH_USAGE: Record<string, string> = {
  resume: '[id or words of the title]',
  thinking: '[collapse | keep | quiet]',
  task: '[add <title> | start|done|block|pending|cancel <id> | goal <text> | clear]',
  plugins: '[list | enable <name> | disable <name> | trust | reload]',
  mcp: '[list | reload | trust]',
  plan: '<request>   looks and plans, changes nothing',
  btw: '<question>   a question on the side, also while deepcode works',
  open: '[<artifact> | <file.html> | <address>]',
  claude: '<question>   asks Claude Code with your Claude account',
  agy: '<question>   asks Antigravity with your Google account',
  help: '[tools]',
  compact: '[what to keep above all]',
  context: '[<size>, e.g. 128k | summary | drop | off]',
  model: '[<name>]',
  effort: '[off | low | medium | high | max]',
  bg: '<command>   runs on in the background; see /jobs',
};
const INIT_PROMPT = `Look at this project and write DEEPCODE.md in its main folder: the guide that coding agents read before they work here. Read the README, the package or build files and a few central source files first. Include how to build, run and test it (also one single test), how the main parts fit together, and conventions or pitfalls that are not obvious. Leave out what anyone sees at a glance and general advice, and never write a password or key into it. If DEEPCODE.md exists, improve it with small edits. If only CLAUDE.md, AGENTS.md or GEMINI.md exists, take over what is still true.`;

const EFFORTS = ['off', 'low', 'medium', 'high', 'max'];
const CONTEXT_SIZES = [32_000, 64_000, 128_000, 200_000];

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
  private readonly streamJson: boolean;
  private readonly rpcBridge?: RpcBridge;
  private plugins: LoadedPlugin[];
  private pluginErrors: Array<{ file: string; message: string }>;
  private readonly mcp?: McpManager;
  /** The project's own MCP servers as last shown, and as last trusted: a changed file has to be looked at again. */
  private mcpSeen = '';
  private mcpTrusted = '';
  private readonly warnings: string[];
  private thinkingMode: ThinkingMode = 'collapse';
  private exiting = false;
  /** Messages sent while deepcode was working, in order, and the one being typed. */
  private waiting: string[] = [];
  private draft = '';
  private typedAt = 0;
  /** Questions on the side: those being answered, and answers that wait for a moment when the screen can take them. */
  private asking: string[] = [];
  private answers: string[][] = [];
  private mode: Mode = 'ask';
  /** The setting that "ask" goes back to. */
  private readonly editsAtStart: boolean | undefined;
  private showAnswers: (() => void) | null = null;
  private shownWarning = '';
  private readonly sessions: Sessions;
  private readonly continueLast: boolean;
  private readonly resume?: string;

  constructor(opts: AppOptions) {
    this.config = opts.config;
    this.cwd = opts.cwd;
    this.initialPrompt = opts.initialPrompt;
    this.headless = !!opts.headless;
    this.jsonMode = !!opts.json;
    this.streamJson = !!opts.streamJson;
    this.rpcBridge = opts.rpcBridge;
    this.plugins = opts.plugins ?? [];
    this.pluginErrors = opts.pluginErrors ?? [];
    this.mcp = opts.mcp;
    this.warnings = opts.warnings ?? [];
    this.continueLast = !!opts.continueLast;
    this.resume = opts.resume;
    this.sessions = new Sessions(opts.config.home, opts.cwd);
    this.term = new Terminal();
    this.live = new LiveRegion({ write: (s) => this.term.write(s), rows: () => this.term.rows() });
    this.agent = new Agent({ config: opts.config, cwd: opts.cwd });
    // One-shot runs are saved only when they go on with a saved conversation.
    this.agent.onProgress = () => {
      if (this.config.saveSessions && (!this.headless || this.sessions.current)) this.sessions.save(this.agent.conversation(), this.config.model);
    };
    this.history = new InputHistory(opts.config.historyFile);
    this.history.load();
    this.editor = new Editor(this.term, { completer: (text) => this.completeSlash(text), hint: (text) => this.slashHint(text), menu: (text) => this.menu(text), onMode: () => this.nextMode(), placeholder: 'Say what you want done, or type / for commands' });
    this.editsAtStart = opts.config.approveEdits;
    this.editor.setHistory(this.history.items);
  }

  private get width(): number {
    return Math.max(40, Math.min(this.term.columns() - 4, 96));
  }

  private completeSlash(text: string): string[] {
    if (text.includes('\n')) return [];
    const files = completeFile(text, this.cwd);
    if (files.length || !text.startsWith('/')) return files;
    if (text.startsWith('/effort ')) return EFFORTS.map((e) => `/effort ${e}`).filter((c) => c.startsWith(text) && c !== text);
    if (text.startsWith('/context ')) return ['summary', 'drop', 'off'].map((e) => `/context ${e}`).filter((c) => c.startsWith(text) && c !== text);
    if (text.startsWith('/thinking ')) {
      return THINKING_MODES.map((m) => `/thinking ${m}`).filter((c) => c.startsWith(text) && c !== text);
    }
    if (text.startsWith('/plugins ')) {
      const names = this.plugins.map((p) => p.name);
      return [...names.map((n) => `/plugins enable ${n}`), ...names.map((n) => `/plugins disable ${n}`), '/plugins trust', '/plugins reload'].filter((c) => c.startsWith(text) && c !== text);
    }
    if (text.startsWith('/mcp ')) return ['/mcp add ', '/mcp reload', '/mcp trust'].filter((c) => c.startsWith(text) && c !== text);
    if (text.startsWith('/task ')) {
      return ['/task add ', '/task start ', '/task done ', '/task block ', '/task goal ', '/task clear'].map((c) => c.trimEnd()).filter((c) => c.startsWith(text.replace(/\s+$/, '') ) || text.startsWith(c + ' '));
    }
    if (text.includes(' ')) return [];
    return this.allCommands().filter((c) => c.startsWith(text) && c !== text);
  }

  private own(): OwnCommand[] {
    return ownCommands(this.config.home, this.cwd).filter((c) => !SLASH_COMMANDS.includes(`/${c.name}`) && c.name !== 'quit');
  }

  private allCommands(): string[] {
    return [...SLASH_COMMANDS, ...this.own().map((c) => `/${c.name}`)];
  }

  /** Live hint shown under the prompt while the user types a slash command. */
  private slashHint(text: string): string | null {
    const t = text.trimStart();
    if (!t.startsWith('/')) return null;
    const space = t.indexOf(' ');
    if (space > 0) {
      const name = t.slice(1, space).toLowerCase();
      const usage = SLASH_USAGE[name] ?? this.own().find((c) => c.name === name)?.description;
      return usage ? `/${name} ${usage}` : null;
    }
    const q = t.slice(1).toLowerCase();
    const commands = this.allCommands();
    if (q === '') return 'commands: ' + commands.join('  ');
    const matches = commands.filter((c) => c.slice(1).startsWith(q));
    if (matches.length === 0) return 'no command starts with /' + q + ' — commands: ' + commands.join('  ');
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
      width: this.width,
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

  private printMcpNotice(): void {
    const names = this.mcp?.untrusted().map((s) => visibleText(s.name)) ?? [];
    if (!names.length) return;
    this.term.lines([
      '  ' + t.yellow(`⚠ This project brings ${names.length === 1 ? 'an MCP server' : `${names.length} MCP servers`} that can run programs on this computer: ${names.join(', ')}.`),
      '  ' + t.dim('Not started. Type /mcp to see what it would run.'),
    ]);
  }

  private printKeyNotice(): void {
    if (this.config.local || !isPlaceholderKey(this.config.apiKey)) return;
    this.term.lines([
      '  ' + t.yellow('⚠ DEEPSEEK_API_KEY is still the example text, not a real key, so requests will fail.'),
      '  ' + t.dim(keySetupHint()),
    ]);
  }

  private printStatusLine(): void {
    this.term.lines([
      statusLine({
        model: this.config.model,
        thinking: this.thinkingLabel(),
        tokens: totalTokens(this.agent.totalUsage),
        costUsd: this.agent.costUsd,
        edits: this.agent.edits.size,
        tasks: { done: this.agent.tasks.counts().done, total: this.agent.tasks.counts().total },
        context: this.config.autoCompact === 'off' ? undefined : Math.round((100 * this.agent.contextUse().total) / this.config.contextTokens),
        jobs: { running: this.agent.jobs.running.length, total: this.agent.jobs.list.length },
      }),
    ]);
  }

  private promptInfo(): { text: string; width: number } {
    const label = this.mode === 'plan' ? 'plan only ' : this.mode === 'edits' ? 'accepts edits ' : '';
    return { text: (this.mode === 'plan' ? t.accent(label) : t.yellow(label)) + t.brand('❯ '), width: label.length + 2 };
  }

  /** Shift+Tab: ask first, accept edits (commands still ask), plan only. */
  private nextMode(): { text: string; width: number } {
    this.mode = this.mode === 'ask' ? 'edits' : this.mode === 'edits' ? 'plan' : 'ask';
    this.config.approveEdits = this.mode === 'edits' ? true : this.editsAtStart;
    return this.promptInfo();
  }

  /** What opens under the input line: commands after "/", files after "@". */
  private menu(text: string): MenuItem[] {
    if (text.includes('\n')) return [];
    if (/^\/[\w-]*$/.test(text)) {
      const q = text.slice(1).toLowerCase();
      const all: MenuItem[] = [
        ...Object.entries(COMMANDS).map(([name, about]) => ({ label: `/${name}`, text: about, insert: NEED_TEXT.has(name) ? `/${name} ` : `/${name}`, send: !NEED_TEXT.has(name) })),
        ...this.own().map((c) => ({ label: `/${c.name}`, text: c.description || 'your own command', insert: c.text.includes('$ARGUMENTS') ? `/${c.name} ` : `/${c.name}`, send: !c.text.includes('$ARGUMENTS') })),
      ];
      return all.filter((i) => i.label.slice(1).toLowerCase().startsWith(q));
    }
    return completeFile(text, this.cwd).map((c) => ({ label: c.slice(c.lastIndexOf('@') + 1), text: '', insert: c }));
  }

  /** What was typed, in the mode that is on. */
  private async request(text: string): Promise<void> {
    if (this.mode !== 'plan') {
      await this.runTurn(text);
      return;
    }
    if (!(await this.runTurn(text, { plan: true })) || (await this.askYesNo('Carry out this plan?')) !== 'yes') return;
    this.mode = 'ask';
    await this.runTurn('Carry out the plan above.');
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
    this.printMcpNotice();
    this.printKeyNotice();
    if (this.continueLast) {
      const last = this.sessions.list()[0];
      if (last) this.reopen(last.id);
      else this.term.lines(['  ' + t.yellow('No saved conversation in this folder yet, so this is a new one.')]);
    } else if (this.resume !== undefined) await this.resumeFrom(this.resume);
    if (this.initialPrompt && this.initialPrompt.trim()) {
      this.editor.setHistory(this.history.items);
      await this.handleInput(this.initialPrompt.trim());
    }
    while (!this.exiting) {
      const next = this.waiting.shift();
      if (next === undefined) this.printStatusLine();
      if (this.agent.tasks.warning && this.agent.tasks.warning !== this.shownWarning) {
        this.shownWarning = this.agent.tasks.warning;
        this.term.lines(['  ' + t.yellow('⚠ ' + visibleText(this.shownWarning))]);
      }
      if (this.sessions.warning && this.sessions.warning !== this.shownWarning) {
        this.shownWarning = this.sessions.warning;
        this.term.lines(['  ' + t.yellow('⚠ ' + visibleText(this.shownWarning))]);
      }
      const draft = this.draft;
      if (next === undefined) this.draft = '';
      const input = next ?? (await this.editor.ask(this.promptInfo(), draft));
      if (input === null) break;
      this.editor.setHistory(this.history.items);
      await this.handleInput(input);
    }
    this.term.stop();
    this.printExitSummary();
  }

  /** The one conversation that --continue or --resume names, for runs without a screen to choose on. */
  private wanted(): string {
    if (this.continueLast) {
      const last = this.sessions.list()[0];
      if (!last) throw new Error('there is no saved conversation in this folder');
      return last.id;
    }
    const found = this.resume ? this.sessions.find(this.resume) : [];
    if (found.length === 1) return found[0].id;
    if (!this.resume) throw new Error('--resume needs the id of a conversation here');
    throw new Error(found.length ? `"${visibleText(this.resume)}" fits ${found.length} conversations: ${found.slice(0, 5).map((s) => s.id).join(', ')}` : this.notFound(this.resume));
  }

  /** For runs without a screen: reopen the conversation, or throw with the reason. */
  checkResume(): void {
    if (this.continueLast || this.resume !== undefined) this.reopen(this.wanted());
  }

  private notFound(query: string): string {
    const other = this.sessions.elsewhere(query.trim());
    return other ? `that conversation belongs to another folder: ${visibleText(other)}` : `no conversation of this folder fits "${visibleText(query)}"`;
  }

  private reopen(id: string): void {
    this.agent.restore(this.sessions.open(id));
    if (this.headless) return;
    const s = this.sessions.current!;
    const width = this.width;
    const messages = this.agent.messages;
    const asked = messages.findLastIndex((m) => m.role === 'user');
    const answer = messages.slice(asked + 1).findLast((m) => m.role === 'assistant' && m.content?.trim())?.content ?? '';
    this.term.lines(['', '  ' + t.accentBold('Resumed ') + t.bright(truncateAnsi(visibleText(s.title), width - 10)), '  ' + t.dim(`${s.turns} request${s.turns === 1 ? '' : 's'} · ${ago(s.updatedAt)} · ${s.id}`)]);
    if (asked >= 0) this.term.lines(userLines(visibleText(messages[asked].content ?? '').slice(0, 1500), this.term.columns() - 2));
    if (answer) {
      const rows = renderMarkdown(answer, width);
      this.term.lines([...(rows.length > 20 ? ['  ' + t.dim(`… ${rows.length - 20} lines above`)] : []), ...rows.slice(-20)]);
    }
    if (messages.at(-1)?.role !== 'assistant' || messages.at(-1)?.tool_calls) this.term.lines(['  ' + t.yellow('This request was not finished. Type "continue" to go on with it.')]);
    this.term.lines(['']);
  }

  /** Reopen what `query` names; with several or none named, let the user choose. */
  private async resumeFrom(query: string): Promise<void> {
    const found = this.sessions.find(query).filter((s) => s.id !== this.sessions.current?.id);
    if (!found.length) {
      this.term.lines(['  ' + t.yellow(query ? `${this.notFound(query)}.`.replace(/^./, (c) => c.toUpperCase()) : 'No other saved conversation in this folder.')]);
      return;
    }
    const chosen = query && found.length === 1 ? found[0] : await this.choose(found);
    if (!chosen) return;
    try {
      this.reopen(chosen.id);
    } catch (e) {
      this.term.lines(['  ' + t.yellow(visibleText(`${(e as Error).message}`))]);
    }
  }

  private async choose(all: SessionInfo[]): Promise<SessionInfo | null> {
    const { term, live } = this;
    let at = 0;
    let filter = '';
    const fitting = (): SessionInfo[] => all.filter((s) => `${s.title} ${s.id}`.toLowerCase().includes(filter.toLowerCase()));
    const draw = (): void => {
      const list = fitting();
      at = Math.max(0, Math.min(at, list.length - 1));
      const room = Math.max(3, Math.min(10, term.rows() - 6));
      const from = Math.max(0, Math.min(at - Math.floor(room / 2), list.length - room));
      const width = this.width;
      live.update([
        '  ' + t.accentBold('Resume a conversation') + (filter ? t.dim('  search: ') + t.bright(visibleText(filter)) : ''),
        ...list.slice(from, from + room).map((s, i) => {
          const right = `${ago(s.updatedAt)} · ${s.turns} request${s.turns === 1 ? '' : 's'}`;
          const title = truncateAnsi(visibleText(s.title), Math.max(10, width - right.length - 6));
          return `  ${from + i === at ? t.accentBold('❯ ') + t.bright(title) : '  ' + title}  ${t.dim(right)}`;
        }),
        ...(list.length ? [] : ['    ' + t.dim('nothing fits')]),
        '  ' + t.dim('↑ ↓ choose · Enter opens · type to search · Esc closes the list'),
      ]);
    };
    draw();
    const chosen = await new Promise<SessionInfo | null>((resolve) => {
      term.setHandler((key: Key) => {
        if (key.type === 'enter') {
          const s = fitting()[at];
          if (s) resolve(s);
          return;
        }
        if (key.type === 'escape' || key.type === 'ctrl-c' || key.type === 'ctrl-d') return resolve(null);
        if (key.type === 'up') at--;
        else if (key.type === 'down') at++;
        else if (key.type === 'backspace') filter = filter.slice(0, -1);
        else if (key.type === 'text' || key.type === 'paste') {
          filter += key.text.replace(/\s+/g, ' ');
          at = 0;
        } else return;
        draw();
      });
    });
    term.setHandler(null);
    live.clear();
    live.reset();
    return chosen;
  }

  private printExitSummary(): void {
    const u = this.agent.totalUsage;
    const parts = [`${this.agent.turns} turn${this.agent.turns === 1 ? '' : 's'}`, `${fmtTokens(totalTokens(u))} tokens`];
    if (totalTokens(u) > 0) parts.push(`≈${fmtCost(this.agent.costUsd)}`);
    this.term.lines(['', '  ' + t.dim(`Session ended · ${parts.join(' · ')}`)]);
    if (this.sessions.current) this.term.lines(['  ' + t.dim('To go on with it: ') + t.accent(`deepcode --resume ${this.sessions.current.id}`)]);
    for (const j of this.agent.jobs.running) this.term.lines(['  ' + t.yellow(`Still running: ${visibleText(j.command)}`), t.dim(`    to stop it: ${stopCommand(j)} · log ${j.log}`)]);
  }

  // -------------------------------------------------------------------------
  // Input handling
  // -------------------------------------------------------------------------

  private async handleInput(input: string): Promise<void> {
    const trimmed = input.trim();
    if (!trimmed) return;
    this.history.add(trimmed);
    this.term.lines(userLines(trimmed, this.term.columns() - 2));
    if (/^!\s*\S/.test(trimmed)) {
      await this.runUserCommand(trimmed.slice(1).trim());
      return;
    }
    if (/^\/(?:[A-Za-z][\w-]*(?:\s|$)|$)/.test(trimmed)) {
      await this.handleSlash(trimmed);
      return;
    }
    await this.request(trimmed);
  }

  /** A key pressed while deepcode works edits the next message. False when the key means nothing here. */
  private typeAhead(key: Key): boolean {
    const before = this.draft;
    if (key.type === 'text' || key.type === 'paste') this.draft += cleanInput(key.text);
    else if (key.type === 'newline') this.draft += before ? '\n' : '';
    else if (key.type === 'backspace') this.draft = Array.from(before).slice(0, -1).join('');
    else if (key.type === 'ctrl-w') this.draft = before.replace(/\S*\s*$/, '');
    else if (key.type === 'ctrl-u' || key.type === 'escape') this.draft = '';
    else if (key.type === 'up' && !before && this.waiting.length) this.draft = this.waiting.pop()!;
    else if (key.type === 'enter') {
      const aside = /^\/btw\s+(\S[\s\S]*)$/i.exec(before.trim());
      this.draft = '';
      if (aside) void this.askAside(aside[1]);
      else if (before.trim()) this.waiting.push(before.trim());
    } else return false;
    this.typedAt = key.type === 'escape' ? 0 : Date.now();
    this.live.setFooter(this.waitingLines());
    return true;
  }

  /** The end of the message being typed, on one row. */
  private draftTail(room: number): string {
    const chars = Array.from(visibleText(this.draft).replace(/\n/g, '⏎'));
    let from = chars.length;
    for (let w = 1; from > 0 && (w += stringWidth(chars[from - 1])) <= room; ) from--;
    return (from ? '…' : '') + chars.slice(from).join('');
  }

  /** What stands below the running work: the messages that wait, then the one being typed. */
  private waitingLines(): string[] {
    const room = this.term.columns() - 1;
    const most = Math.min(4, Math.max(1, this.term.rows() - 10)) - (this.draft ? 1 : 0);
    const fits = this.waiting.length <= most ? this.waiting.length : Math.max(0, most - 1);
    const lines = this.waiting.slice(0, fits).map((m) => '  ' + t.accent('⧗ ') + t.dim('waiting: ' + visibleText(m).replace(/\s+/g, ' ')));
    const more = this.waiting.length - fits;
    if (more && most > 0) lines.push('  ' + t.accent('⧗ ') + t.dim(`${more} ${fits ? 'more ' : ''}waiting`));
    if (this.asking.length) lines.unshift('  ' + t.accent('? ') + t.dim(`answering on the side: ${visibleText(this.asking.join(' · ')).replace(/\s+/g, ' ')}`));
    return [...lines.map((l) => truncateAnsi(l, room)), ...(this.draft ? [t.brand('❯ ') + this.draftTail(room - 2)] : [])];
  }

  /** /btw. The answer shows as soon as the screen can take it; neither joins the conversation. */
  private async askAside(question: string): Promise<void> {
    this.asking.push(question);
    this.live.setFooter(this.waitingLines());
    let lines: string[];
    try {
      lines = renderMarkdown(await this.agent.aside(question), this.width);
    } catch (e) {
      lines = ['  ' + t.yellow(visibleText(`No answer: ${(e as Error).message}`))];
    }
    this.asking.splice(this.asking.indexOf(question), 1);
    this.live.setFooter(this.showAnswers ? this.waitingLines() : []);
    this.answers.push(['', '  ' + t.accentBold('By the way: ') + t.bright(truncateAnsi(visibleText(question).replace(/\s+/g, ' '), this.width - 14)), ...lines, '  ' + t.faint('(not part of the conversation)'), '']);
    if (this.showAnswers) this.showAnswers();
    else if (this.editor.active) this.editor.above(this.answers.splice(0).flat());
  }

  /** Something that takes a while outside a turn: a moving line, Ctrl+C stops it, and typing goes on. */
  private async whileWorking<T>(label: string, work: () => Promise<T>): Promise<T> {
    const { term, live } = this;
    const started = Date.now();
    let frame = 0;
    const tick = (): void => live.update([spinnerLine(SPINNER_FRAMES[frame++ % SPINNER_FRAMES.length], label, Date.now() - started, 'Ctrl+C stops it')], 1);
    this.showAnswers = () => {
      live.clear();
      live.reset();
      term.lines(this.answers.splice(0).flat());
    };
    live.setFooter(this.waitingLines());
    term.setHandler((key) => {
      if (key.type === 'ctrl-c') this.agent.cancel();
      else this.typeAhead(key);
    });
    tick();
    const timer = setInterval(tick, 90);
    try {
      return await work();
    } finally {
      clearInterval(timer);
      term.setHandler(null);
      live.setFooter([]);
      live.clear();
      live.reset();
      this.showAnswers = null;
    }
  }

  /** "!command": the user's own command, so nobody is asked. The model sees it with the next request. */
  private async runUserCommand(command: string): Promise<void> {
    const preview = new OutputPreview();
    let rest = '';
    const print = (lines: string[]): void => {
      if (!lines.length) return;
      this.live.clear();
      this.live.reset();
      this.term.lines(lines.map((l) => '  ' + t.faint('│ ') + truncateAnsi(t.dim(plainOutput(l).replace(/\t/g, '  ')), Math.max(10, this.term.columns() - 6))));
    };
    try {
      const result = await this.whileWorking('Running', () => this.agent.runForUser(command, (chunk) => {
        const lines = (rest + chunk.replace(/\r\n?/g, '\n')).split('\n');
        rest = lines.pop()!;
        print(lines.filter((l) => preview.add(l)));
      }));
      if (rest.trim() && preview.add(rest)) print([rest]);
      print(preview.rest());
      this.term.lines([toolEndLine('run_command', result), '  ' + t.faint('deepcode sees this with your next message.')]);
      if (result.ok === false) this.returnWaiting();
    } catch (e) {
      this.term.lines(['  ' + t.yellow(visibleText((e as Error).message))]);
      this.returnWaiting();
    }
  }

  /** A list to choose from with the arrow keys. Null: closed without a choice. */
  private async pick(title: string, rows: string[], at: number): Promise<number | null> {
    const { term, live } = this;
    const draw = (): void => live.update(['  ' + t.accentBold(title), ...rows.map((row, i) => truncateAnsi(i === at ? '  ' + t.accentBold('❯ ') + t.bright(row) : '    ' + row, term.columns() - 1)), '  ' + t.dim('↑ ↓ choose · Enter takes it · Esc leaves it as it is')]);
    draw();
    const chosen = await new Promise<number | null>((resolve) => {
      term.setHandler((key) => {
        if (key.type === 'enter') return resolve(at);
        if (key.type === 'escape' || key.type === 'ctrl-c' || key.type === 'ctrl-d') return resolve(null);
        if (key.type === 'up') at = (at + rows.length - 1) % rows.length;
        else if (key.type === 'down') at = (at + 1) % rows.length;
        else return;
        draw();
      });
    });
    term.setHandler(null);
    live.clear();
    live.reset();
    return chosen;
  }

  /**
   * One question, answered with one key. Text typed ahead must never answer it: while a message is being written, or a key was pressed
   * within the last second, letters go to that message, and Enter or Esc ends it first.
   */
  private async askKey<T>(question: string | (() => string), other: string, pick: (key: Key) => T | undefined, after: ((key: Key) => void) | null): Promise<T> {
    const { term } = this;
    let drawn = '';
    const draw = (text: string): void => {
      // The question goes once it is answered, also when a narrow window wrapped it.
      const up = drawn ? drawn.split('\r\n').reduce((n, row) => n + 1 + Math.floor(Math.max(0, stringWidth(row) - 1) / Math.max(1, term.columns())), -1) : 0;
      term.write(`${up ? `\x1b[${up}A` : ''}\r\x1b[J${text}`);
      drawn = text;
    };
    const show = (note = ''): void => draw((typeof question === 'string' ? question : question()) + (this.draft ? t.yellow('first Enter (send later) or Esc (drop): ') + this.draftTail(24) : note ? t.yellow(note) : ''));
    show();
    const answer = await new Promise<T>((resolve) => {
      term.setHandler((key: Key) => {
        const typing = this.draft !== '' || (Date.now() - this.typedAt < 1000 && key.type !== 'escape');
        if (typing && key.type !== 'ctrl-c' && key.type !== 'ctrl-d' && this.typeAhead(key)) return show();
        const picked = pick(key);
        if (picked === undefined) return show(key.type === 'up' || key.type === 'down' ? '' : other);
        term.setHandler(after);
        resolve(picked);
      });
    });
    draw('');
    return answer;
  }

  private async askYesNo(question: string, after: ((key: Key) => void) | null = null): Promise<'yes' | 'no' | 'cancel'> {
    const line = '  ' + t.bright(question) + '  ' + t.brand('[y]') + ' yes  ' + t.brand('[n]') + ' no  ' + t.accentBold('❯ ');
    const answer = await this.askKey(line, '', (key) => {
      const ch = key.type === 'text' ? key.text[0]?.toLowerCase() : '';
      if (ch === 'y') return 'yes' as const;
      if (ch === 'n' || key.type === 'escape') return 'no' as const;
      return key.type === 'ctrl-c' || key.type === 'ctrl-d' ? ('cancel' as const) : undefined;
    }, after);
    this.term.lines([line + (answer === 'yes' ? t.green('yes') : 'no')]);
    return answer;
  }

  /** After a stop or an error nothing is sent by itself: what waited goes back into the input line. */
  private returnWaiting(): void {
    if (!this.waiting.length) return;
    const n = this.waiting.length;
    this.draft = [...this.waiting, this.draft].filter(Boolean).join('\n');
    this.waiting = [];
    this.term.lines(['  ' + t.dim(`${n === 1 ? 'Your waiting message was' : `Your ${n} waiting messages were`} not sent and ${n === 1 ? 'is' : 'are'} back in the input line.`)]);
  }

  // -------------------------------------------------------------------------
  // Turn execution with live UI
  // -------------------------------------------------------------------------

  private async runTurn(input: string, opts: { plan?: boolean } = {}): Promise<boolean> {
    const term = this.term;
    const live = this.live;
    const width = this.width;
    const rowsLimit = Math.max(4, term.rows() - 1);
    const costBefore = this.agent.costUsd;

    type Phase = 'waiting' | 'running' | 'thinking' | 'content' | 'tool' | 'idle';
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
    let preview = new OutputPreview();
    let running = '';
    let turnAbortedByUser = false;
    let compacting = false;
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
        if (phase !== 'waiting' && phase !== 'running') return;
        const hidden = preview.hidden ? ` · ${preview.hidden} more line${preview.hidden === 1 ? '' : 's'}` : '';
        const [label, extra] = phase === 'running' ? [running, `Ctrl+C stops it${hidden}`] : [compacting ? 'Summarising older messages' : 'Thinking', undefined];
        live.update([spinnerLine(SPINNER_FRAMES[spinnerFrame++ % SPINNER_FRAMES.length], label, Date.now() - requestStart, extra)], 1);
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
      if (preview.add(line)) printCommandLines([line]);
    };
    const printCommandLines = (lines: string[]): void => {
      if (!lines.length) return;
      live.clear();
      live.reset();
      term.lines(lines.map((l) => '  ' + t.faint('│ ') + truncateAnsi(t.dim(plainOutput(l).replace(/\t/g, '  ')), Math.max(10, term.columns() - 6))));
    };
    const flushCommandRest = (): void => {
      if (cmdBuf.trim()) emitCommandLine(cmdBuf);
      cmdBuf = '';
      printCommandLines(preview.rest());
      preview = new OutputPreview();
    };

    // --- turn key handler (Ctrl+C cancels; Ctrl+T keeps the thinking trace; the rest writes the next message) ---
    const onTurnKey = (key: Key): void => {
      if (key.type === 'ctrl-c') {
        turnAbortedByUser = true;
        this.agent.cancel();
        return;
      }
      if (key.type !== 'ctrl-t') this.typeAhead(key);
      else if (phase === 'thinking' && !thinkingExpanded) {
        thinkingExpanded = true;
        this.thinkingMode = this.thinkingMode === 'collapse' ? 'keep' : this.thinkingMode;
        live.clear();
        live.reset();
        drawThinking();
      }
    };
    term.setHandler(onTurnKey);
    // Not in the middle of an answer or a question; then it shows at the next step.
    this.showAnswers = () => {
      if (!this.answers.length || phase === 'content' || phase === 'tool' || (phase === 'thinking' && thinkingExpanded)) return;
      live.clear();
      live.reset();
      term.lines(this.answers.splice(0).flat());
    };

    /** Clears the running line, so that a question stands still. */
    const settle = (): void => {
      if (phase === 'thinking') endThinking();
      else if (phase === 'waiting') {
        stopSpinner();
        live.clear();
        live.reset();
      }
      stopSpinner();
      phase = 'tool';
    };

    const askYesNo = (question: string): Promise<'yes' | 'no' | 'cancel'> => this.askYesNo(question, onTurnKey);

    const waitForModel = (): void => {
      contentText = '';
      phase = 'waiting';
      showSpinner();
    };

    /** Asks each time: this sends code to a service on the internet and costs money. */
    let declined = false;
    const handover = async (req: HandoverRequest): Promise<boolean> => {
      settle();
      term.lines([
        '  ' + t.yellow(`⚠ ${visibleText(req.reason)}`),
        ...wrapAnsi(t.dim(`${visibleText(req.model)} can take over. It gets your request, the project instructions and the files it reads, sent to ${visibleText(req.host)}, ${req.host === 'api.deepseek.com' ? 'and uses your DeepSeek balance' : 'which may cost money'}.`), width - 2).map((l) => '  ' + l),
      ]);
      const yes = (await askYesNo(`Hand over to ${visibleText(req.model)}?`)) === 'yes';
      declined = !yes;
      if (yes) waitForModel();
      return yes;
    };

    const moreSteps = async (used: number): Promise<boolean> => {
      settle();
      const tasks = this.agent.tasks.getState().tasks;
      const done = tasks.length ? ` · ${tasks.filter((x) => x.status === 'done').length} of ${tasks.length} tasks done` : '';
      const cost = this.agent.costUsd - costBefore;
      term.lines(['  ' + t.yellow(`⚠ ${used} model steps used`) + t.dim(`${done}${cost > 0 ? ` · ≈$${cost.toFixed(3)} for this request` : ''}`)]);
      const answer = await askYesNo(`Go on for up to ${this.config.maxIterations} more?`);
      if (answer === 'cancel') this.agent.cancel();
      else waitForModel();
      return answer === 'yes';
    };

    const approve = async (req: ApprovalRequest): Promise<ApprovalDecision> => {
      settle();
      // Without a preview, show the exact arguments: nothing is approved unseen.
      const shown = req.preview && (req.preview.kind !== 'note' || req.preview.body) ? req.preview : { kind: 'note' as const, title: req.preview?.title ?? req.def.name, body: `Arguments:\n${JSON.stringify(req.args, null, 2)}` };
      term.lines(previewToDiffCard(shown, width).map((l) => '  ' + l));
      const kind = req.preview?.kind ?? 'note';
      let at = 0;
      const rows = (): string => [...approvalLines(req.def.name, kind === 'diff' ? 'diff' : kind === 'command' ? 'command' : 'note', at).map((l) => truncateAnsi(l, term.columns() - 1)), '  ' + t.dim('↑ ↓ and Enter, or the letter  ')].join('\r\n');
      const key = await this.askKey(rows, 'press y, a, n or e ', (k): ApproveKey | undefined => {
        if (k.type === 'ctrl-c' || k.type === 'ctrl-d') return 'cancel';
        if (k.type === 'escape') return 'n';
        if (k.type === 'enter') return APPROVAL_KEYS[at];
        if (k.type === 'up' || k.type === 'down') at = (at + (k.type === 'up' ? 3 : 1)) % 4;
        const ch = k.type === 'text' ? k.text[0]?.toLowerCase() : '';
        return APPROVAL_KEYS.find((x) => x === ch);
      }, onTurnKey);
      if (key === 'cancel') {
        turnAbortedByUser = true;
        this.agent.cancel();
        return { type: 'no' };
      }
      if (key === 'e') {
        const fbPrompt = t.yellow('✎ ') + t.dim('feedback ') + t.accentBold('❯ ');
        const feedback = await this.editor.ask({ text: fbPrompt, width: stringWidth(stripAnsi(fbPrompt)) }, '', true);
        term.setHandler(onTurnKey);
        if (feedback === null) {
          turnAbortedByUser = true;
          this.agent.cancel();
          return { type: 'no' };
        }
        if (!feedback.trim()) return { type: 'no' };
        return { type: 'feedback', text: feedback.trim() };
      }
      if (key === 'y') return { type: 'yes' };
      if (key === 'a') {
        term.lines(['  ' + t.green('✓ ') + t.dim(`always allowing ${visibleText(req.def.allowAs?.(req.args) ?? req.def.name)} for the rest of this session`)]);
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
        preview = new OutputPreview();
        // Without this the screen stands still while a command runs, as if deepcode had stopped.
        running = def.name === 'run_command' || def.name === 'powershell' ? 'Running' : `Running ${def.name}`;
        phase = 'running';
        showSpinner();
      },
      approve,
      handover,
      moreSteps,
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
        stopSpinner();
        live.clear();
        live.reset();
        flushCommandRest();
        const name = def?.name ?? call.function.name;
        // task_list is bookkeeping the model does between every step; its state is
        // already visible in the status line and /task, so keep the scroll quiet.
        if (name !== 'task_list') term.lines([toolEndLine(name, result)]);
        // The model gets the result now, so the wait for its next step begins.
        phase = 'waiting';
        contentText = '';
        this.showAnswers?.();
        showSpinner();
      },
      onNote: (text) => {
        live.clear();
        live.reset();
        term.lines(['  ' + t.yellow('⚠ ') + t.dim(visibleText(text))]);
      },
      onCompacting: () => {
        compacting = true;
      },
      onIterationLimit: (limit: number) => {
        settle();
        term.lines(['  ' + t.yellow(`⚠ stopped after ${limit} model steps without a final answer`)]);
        waitForModel();
      },
      onBudgetLimit: (costUsd: number, limitUsd: number) => {
        settle();
        term.lines(['  ' + t.yellow(`⚠ stopped at ${fmtCost(costUsd)} (max_budget_usd ${fmtCost(limitUsd)} reached)`)]);
      },
      onCompacted: (dropped: number, tokens: number, trimmedTools: number, summary?: boolean) => {
        compacting = false;
        if (phase === 'waiting') {
          stopSpinner();
          live.clear();
          live.reset();
        }
        const what = dropped > 0
          ? `${summary ? 'summarised' : 'dropped'} ${dropped} older message${dropped === 1 ? '' : 's'}`
          : `trimmed ${trimmedTools} older tool output${trimmedTools === 1 ? '' : 's'}`;
        term.lines(['  ' + t.dim(`↻ context compacted: ${what} (≈${fmtTokens(tokens)} prompt tokens); goal, tasks, requests and changed files are kept in task memory.`)]);
        if (phase === 'waiting') showSpinner();
      },
    };

    live.reset();
    live.setFooter(this.waitingLines());
    phase = 'waiting';
    showSpinner();
    let outcome;
    try {
      outcome = await this.agent.runTurn(input, hooks, opts);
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
    } else if (declined) {
      // The question has already said why it stopped.
    } else if (outcome.status === 'incomplete') {
      term.lines(['  ' + t.yellow(`⚠ ${outcome.error} The answer above is not complete.`)]);
    } else if (outcome.status === 'budget_exceeded') {
      term.lines(['  ' + t.yellow(`⚠ ${outcome.error ?? 'Budget cap reached.'}`)]);
    } else if (outcome.status === 'error') {
      const msg = outcome.error ?? 'Unknown error';
      const hint = /401|authentication|invalid.*key|unauthori[sz]ed/i.test(msg)
        ? `\n${keySetupHint()}`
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
          costUsd: this.agent.costUsd - costBefore,
          durationMs: Date.now() - turnStart,
        }),
      ]);
    }
    live.setFooter([]);
    this.showAnswers = null;
    if (this.answers.length) term.lines(this.answers.splice(0).flat());
    if (outcome.status !== 'done') this.returnWaiting();
    return outcome.status === 'done';
  }

  /** Non-interactive single turn (stdin piped or -p/--print): prints only the final response text (or one JSON object, or NDJSON events with --stream-json). */
  private async runTurnHeadless(prompt: string): Promise<void> {
    const jsonMode = this.jsonMode;
    const streamJson = this.streamJson;
    const structured = jsonMode || streamJson;
    const emit = (event: Record<string, unknown>): void => {
      if (streamJson) process.stdout.write(JSON.stringify(event) + '\n');
    };
    let content = '';
    let currentIteration = 0;
    let activeTool: { callId: string; name: string } | null = null;
    const toolCalls: Array<{ name: string; arguments: Record<string, unknown> | null; ok: boolean; display?: string; result?: string }> = [];
    const pending = new Map<string, { name: string; arguments: Record<string, unknown> | null; startedAt: number }>();
    const notes: string[] = [];
    const hooks: TurnHooks = {
      onNote: (text) => {
        notes.push(text);
      },
      onReasoningDelta: (d) => {
        emit({ type: 'thinking_delta', delta: d, iteration: currentIteration, ts: Date.now() });
      },
      onContentDelta: (d) => {
        content += d;
        emit({ type: 'text_delta', delta: d, iteration: currentIteration, ts: Date.now() });
      },
      onAssistantMessage: (info) => {
        if (info.content && info.content !== content) content = info.content;
        if (info.toolCalls.length === 0) content = info.content;
        const stepUsage = addUsage(emptyUsage(), info.usage);
        emit({
          type: 'step_complete',
          iteration: info.iteration,
          finish_reason: info.finishReason ?? undefined,
          usage: {
            prompt_tokens: stepUsage.prompt,
            completion_tokens: stepUsage.completion,
            reasoning_tokens: stepUsage.reasoning,
            cache_hit_tokens: stepUsage.cacheHit,
            cache_miss_tokens: stepUsage.cacheMiss,
          },
          cost_usd: Number(costOf(stepUsage, this.config.prices).toFixed(6)),
          duration_ms: info.durationMs,
          ts: Date.now(),
        });
        currentIteration = info.iteration + 1;
      },
      approve: async (req) => {
        if (this.rpcBridge?.approvalEnabled) {
          return await this.rpcBridge.approve(req);
        }
        if (this.config.autoApprove) return { type: 'yes' };
        if (!structured) process.stderr.write(`[skipped ${req.def.name}: approval required and not allowed by policy]\n`);
        return { type: 'no' };
      },
      onToolCall: (call, def, args) => {
        pending.set(call.id, { name: def?.name ?? call.function.name, arguments: args, startedAt: Date.now() });
      },
      onToolStart: (call, def, args) => {
        const name = def.name ?? call.function.name;
        const rec = pending.get(call.id);
        if (rec) rec.startedAt = Date.now();
        else pending.set(call.id, { name, arguments: args, startedAt: Date.now() });
        activeTool = { callId: call.id, name };
        emit({ type: 'tool_start', call_id: call.id, name, arguments: args, iteration: Math.max(0, currentIteration - 1), ts: Date.now() });
      },
      onOutput: (chunk) => {
        if (streamJson && activeTool) {
          emit({ type: 'tool_output', call_id: activeTool.callId, name: activeTool.name, chunk, ts: Date.now() });
        }
      },
      onToolEnd: (call, def, result, args) => {
        const name = def?.name ?? call.function.name;
        const rec = pending.get(call.id);
        const durationMs = rec ? Date.now() - rec.startedAt : 0;
        const toolArgs = args ?? rec?.arguments ?? null;
        const resultText = (result.content ?? '').slice(0, 4000);
        if (activeTool?.callId === call.id) activeTool = null;
        toolCalls.push({
          name,
          arguments: toolArgs,
          ok: result.ok !== false,
          display: result.display,
          result: resultText,
        });
        emit({
          type: 'tool_end',
          call_id: call.id,
          name,
          arguments: toolArgs,
          ok: result.ok !== false,
          display: result.display,
          result: resultText,
          duration_ms: durationMs,
          iteration: Math.max(0, currentIteration - 1),
          ts: Date.now(),
        });
        if (!structured) process.stderr.write(visibleText(`  ${name}: ${result.display ?? (result.ok === false ? 'failed' : 'ok')}`).replace(/\s*\n\s*/g, ' ') + '\n');
      },
    };
    this.rpcBridge?.onCancel(() => this.agent.cancel());
    let interrupts = 0;
    const onInterrupt = (): void => {
      if (++interrupts > 1) process.exit(130);
      this.agent.cancel();
    };
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onInterrupt);
    const outcome = await this.agent.runTurn(prompt, hooks, { newGoal: !this.sessions.current });
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onInterrupt);
    const warnings = [...this.agent.jobs.running.map((j) => `still running in the background: ${j.command} (stop it with ${stopCommand(j)}; log ${j.log})`), ...this.warnings, ...notes, ...(this.agent.tasks.warning ? [this.agent.tasks.warning] : []), ...(this.sessions.warning ? [this.sessions.warning] : [])];
    process.exitCode = outcome.status === 'done' ? 0 : outcome.status === 'cancelled' ? 130 : 1;
    const usage = this.agent.totalUsage;
    const costUsd = Number(this.agent.costUsd.toFixed(6));
    if (structured) {
      const payload = {
        status: outcome.status,
        error: outcome.error,
        finish_reason: outcome.finishReason ?? undefined,
        warnings: warnings.length ? warnings : undefined,
        text: (content ?? '').trim(),
        tools: toolCalls,
        edits: [...this.agent.edits.keys()].map((abs) => shortPath(abs, this.cwd)),
        turns: this.agent.turns,
        session_id: this.sessions.current?.id,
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
      if (streamJson) {
        emit({ type: 'turn_complete', ...payload, ts: Date.now() });
      } else {
        process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      }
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
    const m = /^\/([A-Za-z][\w-]*)\s*([\s\S]*)$/.exec(input);
    const cmd = m ? m[1].toLowerCase() : '';
    const rest = m ? m[2].trim() : '';
    switch (cmd) {
      case '':
        this.term.lines(['  ' + t.dim('Commands: ' + SLASH_COMMANDS.join('  '))]);
        return;
      case 'help':
        this.term.lines(helpLines(this.term.columns() - 4, rest.toLowerCase() === 'tools').map((l) => '  ' + l));
        return;
      case 'init':
        await this.runTurn(INIT_PROMPT);
        return;
      case 'clear':
        this.agent.clear();
        this.sessions.startNew();
        if (this.term.isTTY) this.term.write('\x1b[2J\x1b[3J\x1b[H');
        this.printBanner();
        this.term.lines(['  ' + t.dim('Conversation cleared (task memory was reset too; use /task to see it). /resume brings the conversation back.')]);
        return;
      case 'plan':
        if (!rest) {
          this.term.lines(['  ' + t.dim('Usage: /plan <request>. deepcode looks and answers with a plan; nothing is changed until you agree.')]);
          return;
        }
        this.mode = 'plan';
        this.config.approveEdits = this.editsAtStart;
        await this.request(rest);
        this.mode = 'ask';
        return;
      case 'btw':
        if (!rest) this.term.lines(['  ' + t.dim('Usage: /btw <question>. Answered on the side, also while deepcode works, and not kept in the conversation.')]);
        else await this.whileWorking('Thinking', () => this.askAside(rest));
        return;
      case 'undo':
        try {
          const files = this.agent.undo();
          this.term.lines(['  ' + t.green('✓ ') + t.dim(`Back to how they were before that request: ${visibleText(files.join(', '))}`), '  ' + t.faint('Only changes by deepcode\'s file tools are undone, not what commands did. /undo again goes back one more request.')]);
        } catch (e) {
          this.term.lines(['  ' + t.yellow(visibleText((e as Error).message).replace(/^./, (c) => c.toUpperCase()) + '.')]);
        }
        return;
      case 'compact':
        await this.compact(rest);
        return;
      case 'context':
        await this.handleContext(rest.toLowerCase());
        return;
      case 'model':
        await this.handleModel(rest);
        return;
      case 'effort':
        await this.handleEffort(rest.toLowerCase());
        return;
      case 'bg':
        if (!rest) this.term.lines(['  ' + t.dim('Usage: /bg <command>. It runs on while you work, also after deepcode ends; /jobs shows it.')]);
        else {
          try {
            this.term.lines([toolEndLine('run_background', await this.agent.startForUser(rest)), '  ' + t.faint('/jobs shows it.')]);
          } catch (e) {
            this.term.lines(['  ' + t.yellow(visibleText((e as Error).message))]);
          }
        }
        return;
      case 'open':
        this.open(rest);
        return;
      case 'claude':
      case 'agy': {
        const [tool, title, account] = cmd === 'agy' ? (['antigravity', 'Antigravity', 'Google'] as const) : (['claude_code', 'Claude Code', 'Claude'] as const);
        if (!rest) {
          this.term.lines(['  ' + t.dim(`Usage: /${cmd} <question>. ${title} reads this project and answers; it uses your ${account} account.`)]);
          return;
        }
        try {
          const r = await this.whileWorking(`${title} is working`, () => this.agent.askHelper(tool, rest));
          this.term.lines([...(r.ok === false ? ['  ' + t.yellow(visibleText(r.content))] : renderMarkdown(r.content, this.width)), toolEndLine(tool, r), ...(r.ok === false ? [] : ['  ' + t.faint('deepcode sees this with your next message.')])]);
          if (r.ok === false) this.returnWaiting();
        } catch (e) {
          this.term.lines(['  ' + t.yellow(visibleText((e as Error).message))]);
          this.returnWaiting();
        }
        return;
      }
      case 'hooks':
        this.showHooks();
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
      case 'resume':
        if (!this.config.saveSessions) this.term.lines(['  ' + t.dim('Conversations are not saved (DEEPCODE_NO_SESSIONS=1); older ones can still be opened.')]);
        await this.resumeFrom(rest);
        return;
      case 'jobs':
        this.showJobs(rest);
        return;
      case 'cost':
        this.showCost();
        return;
      case 'plugins':
        await this.handlePlugins(rest);
        return;
      case 'mcp':
        await this.handleMcp(rest.toLowerCase());
        return;
      case 'exit':
      case 'quit':
        this.exiting = true;
        return;
      default: {
        const own = this.own().find((c) => c.name === cmd);
        if (own) {
          await this.runTurn(fillCommand(own.text, rest));
          return;
        }
        this.term.lines(['  ' + t.yellow(`Unknown command "/${cmd}". `) + t.dim('Commands: ' + this.allCommands().join('  '))]);
        return;
      }
    }
  }

  /** /open: a page of this project, or an address, in the user's own browser. */
  private open(name: string): void {
    const dir = path.join(this.cwd, ARTIFACTS);
    if (!name) {
      const pages = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.html')).map((f) => f.slice(0, -5)) : [];
      this.term.lines(pages.length ? pages.map((p) => '  ' + t.accent(visibleText(p)) + t.dim(`   /open ${visibleText(p)}`)) : ['  ' + t.dim('No artifacts here yet. Ask for one, for example: make a dashboard of sales.csv')]);
      return;
    }
    let url = /^https?:\/\/\S+$/i.test(name) ? name : '';
    if (!url) {
      const file = [path.join(dir, `${name}.html`), path.resolve(this.cwd, name)].find((f) => /\.html?$/i.test(f) && fs.existsSync(f));
      if (!file) {
        this.term.lines(['  ' + t.yellow(`There is no page "${visibleText(name)}" here. /open lists the artifacts.`)]);
        return;
      }
      url = pathToFileURL(file).href;
    }
    const [program, ...args] = process.platform === 'win32' ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe'), 'url.dll,FileProtocolHandler', url] : [process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', url];
    const child = spawn(program, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => this.editor.active && this.editor.above(['  ' + t.yellow('The browser did not start. The page: ') + visibleText(url)]));
    child.unref();
    this.term.lines(['  ' + t.green('✓ ') + t.dim(`Opened ${visibleText(url)}`)]);
  }

  private async compact(focus: string): Promise<void> {
    const before = this.agent.contextUse().total;
    try {
      const { messages, summary } = await this.whileWorking('Summarising the conversation', () => this.agent.compact(focus));
      const rows = renderMarkdown(summary, this.width);
      this.term.lines(['  ' + t.green('✓ ') + t.dim(`${messages} messages became this summary: ≈${fmtTokens(before)} → ≈${fmtTokens(this.agent.contextUse().total)} tokens in the next request`), ...rows.slice(0, 24), ...(rows.length > 24 ? ['  ' + t.dim(`… ${rows.length - 24} more lines; the model has them all`)] : [])]);
    } catch (e) {
      this.term.lines(['  ' + t.yellow(visibleText(`Not compacted: ${(e as Error).message}. The conversation is as it was.`))]);
      this.returnWaiting();
    }
  }

  private compactSetting(): string {
    const at = `at ${fmtTokens(this.config.contextTokens)} tokens`;
    return { summary: `${at} the model writes a summary of the older messages, and that takes their place`, drop: `${at} the oldest messages are dropped, without a summary`, off: 'nothing is compacted by itself; a conversation that gets too long for the model ends in an error, so use /compact in time' }[this.config.autoCompact];
  }

  private async handleContext(arg: string): Promise<void> {
    const { config, term } = this;
    const size = parseTokens(arg);
    if (arg === 'summary' || arg === 'drop' || arg === 'off') config.autoCompact = arg;
    else if (size) {
      config.contextTokens = size;
      if (config.autoCompact === 'off') config.autoCompact = 'summary';
    } else if (arg) {
      term.lines(['  ' + t.dim('Usage: /context [<size>, e.g. 128k | summary | drop | off]. The smallest size is 4k.')]);
      return;
    } else {
      const use = this.agent.contextUse();
      const share = Math.min(1, use.total / config.contextTokens);
      const full = Math.round(share * 30);
      term.lines([
        '  ' + t.accentBold('Context ') + (share > 0.8 ? t.yellow : t.green)('█'.repeat(full)) + t.faint('░'.repeat(30 - full)) + t.bright(` ${fmtTokens(use.total)}`) + t.dim(` of ${fmtTokens(config.contextTokens)} tokens${use.counted ? '' : ' (estimated)'}`),
        ...use.parts.filter((p) => p.tokens > 0).map((p) => t.dim(`    ${p.name.padEnd(26)}≈${fmtTokens(p.tokens)}`)),
      ]);
      const sizes = [...new Set([...CONTEXT_SIZES, config.contextTokens])].sort((a, b) => a - b);
      const modes = ['summary', 'drop'] as const;
      const rows = [...sizes.flatMap((n) => modes.map((m) => ({ n, m, text: `${fmtTokens(n).padEnd(7)}${m === 'summary' ? 'then summarise older messages' : 'then only drop them (free)'}` }))), { n: config.contextTokens, m: 'off' as const, text: 'never by itself, only with /compact' }];
      const at = await this.pick('Compact automatically at', rows.map((x) => x.text), Math.max(0, rows.findIndex((x) => x.m === config.autoCompact && x.n === config.contextTokens)));
      if (at === null) return;
      config.contextTokens = rows[at].n;
      config.autoCompact = rows[at].m;
    }
    term.lines(['  ' + t.green('✓ ') + t.dim(`For this session: ${this.compactSetting()}.`), '  ' + t.faint(`To keep it: context_tokens: ${config.contextTokens} and auto_compact: ${config.autoCompact} at the top of ~/.deepcode/DEEPCODE.md, between --- lines.`)]);
  }

  private async handleModel(arg: string): Promise<void> {
    const { config, term } = this;
    let name = arg;
    if (!name) {
      if (config.local) {
        term.lines(['  ' + t.dim(`Model: ${visibleText(config.model)}. /model <name> takes another one of your local server.`)]);
        return;
      }
      const names = [...new Set(['deepseek-flash', 'deepseek-pro', config.model])];
      const at = await this.pick('Model', names, names.indexOf(config.model));
      if (at === null) return;
      name = names[at];
    }
    if (!/^[\w.:/-]{1,100}$/.test(name)) {
      term.lines(['  ' + t.yellow('That is no model name.')]);
      return;
    }
    const changed = name !== config.model;
    config.model = name;
    term.lines(['  ' + t.green('✓ ') + t.dim(`Model for this session: ${name}`), ...(changed && !config.local ? ['  ' + t.faint('The cost shown still uses the prices set with DEEPCODE_PRICE_…, and another model may cost more.')] : [])]);
  }

  private async handleEffort(arg: string): Promise<void> {
    const { config, term } = this;
    let level = arg;
    if (!level) {
      const at = await this.pick('How much the model thinks', EFFORTS, config.thinking === 'disabled' ? 0 : Math.max(1, EFFORTS.indexOf(config.reasoningEffort)));
      if (at === null) return;
      level = EFFORTS[at];
    }
    if (!EFFORTS.includes(level)) {
      term.lines(['  ' + t.dim(`Usage: /effort [${EFFORTS.join(' | ')}]`)]);
      return;
    }
    config.thinking = level === 'off' ? 'disabled' : 'enabled';
    if (level !== 'off') config.reasoningEffort = level;
    term.lines(['  ' + t.green('✓ ') + t.dim(level === 'off' ? 'The model answers without thinking first, for this session.' : `Thinking effort for this session: ${level}`)]);
  }

  private showHooks(): void {
    let hooks;
    try {
      hooks = loadHooks(this.config.home);
    } catch (e) {
      this.term.lines(['  ' + t.red('✗ ') + visibleText((e as Error).message)]);
      return;
    }
    this.term.lines([
      '  ' + t.accentBold(`Hooks (${hooks.length})`),
      ...hooks.map((h) => '  ' + t.accent(h.event.padEnd(18)) + t.dim(`${h.matcher || 'always'} → `) + visibleText(h.command)),
      '  ' + t.faint(`From ${visibleText(this.config.home)}${/\\/.test(this.config.home) ? '\\' : '/'}hooks.json, read again for every request. Events: ${HOOK_EVENTS.join(', ')}. See docs/approvals.md.`),
    ]);
  }

  private showJobs(id: string): void {
    const { jobs } = this.agent;
    const chosen = id ? jobs.list.filter((j) => j.id === id.toUpperCase()) : jobs.list;
    if (!chosen.length) this.term.lines(['  ' + t.dim(id ? `No background command ${visibleText(id)}.` : 'No background commands in this session.')]);
    for (const j of chosen) {
      const rows = visibleText(jobs.tail(j, 6000)).split('\n').slice(id ? -30 : -3);
      this.term.lines(['  ' + (j.ended ? t.dim('■ ') : t.accent('▶ ')) + visibleText(jobs.line(j)), ...rows.map((r) => t.dim(`    ${r}`)), t.dim(`    log ${j.log}`)]);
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

  private async handleMcp(action: string): Promise<void> {
    const { mcp, term } = this;
    if (!mcp?.result) {
      term.lines(['  ' + t.dim('MCP servers are switched off (--no-mcp or DEEPCODE_NO_MCP=1).')]);
      return;
    }
    const [verb, ...names] = action.split(/\s+/);
    if (verb === 'add' || verb === 'remove') {
      try {
        term.lines(mcpCommand([verb, ...names]).map((l) => '  ' + t.dim(visibleText(l))));
      } catch (e) {
        term.lines(['  ' + t.red(visibleText((e as Error).message))]);
        return;
      }
      action = 'reload';
    }
    if (!['', 'list', 'reload', 'trust'].includes(action)) {
      term.lines(['  ' + t.dim('Usage: /mcp [list] · /mcp add <name> · /mcp remove <name> · /mcp reload · /mcp trust')]);
      return;
    }
    const now = JSON.stringify(mcp.untrusted());
    if (action === 'trust') {
      if (now === '[]') {
        term.lines(['  ' + t.dim('This project has no MCP servers waiting for trust.')]);
        return;
      }
      if (now === this.mcpSeen) this.mcpTrusted = now;
      else {
        this.showMcp();
        term.lines(['  ' + t.yellow('Check what these would run, then type /mcp trust again.')]);
        return;
      }
    }
    if (action === 'reload' || action === 'trust') {
      term.lines(['  ' + t.dim('Connecting…')]);
      await mcp.reconnect(now !== '[]' && now === this.mcpTrusted);
    }
    this.showMcp();
  }

  private showMcp(): void {
    const { connected, errors, waiting: lazy } = this.mcp!.result!;
    const waiting = this.mcp!.untrusted();
    const on = new Set(connected.map((c) => c.name));
    const off = JSON.stringify(waiting) === this.mcpTrusted ? waiting.filter((s) => !on.has(s.name) && !errors.some((e) => e.server === s.name)) : waiting;
    this.mcpSeen = JSON.stringify(waiting);
    const runs = (s: McpServerSpec): string => visibleText(s.url ?? [s.command, ...(s.args ?? [])].join(' ')).replace(/\s+/g, ' ');
    const indent = (text: string, style: (s: string) => string): string[] => wrapAnsi(style(text), this.width - 4).map((l) => '      ' + l);
    const lines = ['  ' + t.accentBold(`MCP servers (${connected.length} connected)`)];
    for (const c of connected) lines.push('  ' + t.green('● ') + t.bright(visibleText(c.name)) + t.dim(` · ${c.tools.length} tool${c.tools.length === 1 ? '' : 's'}`), ...(c.tools.length ? indent(c.tools.join(', '), t.dim) : []));
    for (const n of lazy) lines.push('  ' + t.dim('○ ') + t.bright(visibleText(n)) + t.dim(' · starts when a task needs it'));
    for (const e of errors) lines.push('  ' + t.red('✗ ') + t.bright(visibleText(e.server)) + t.red(' · not connected'), ...indent(visibleText(e.message), t.dim));
    for (const s of off) lines.push('  ' + t.yellow('○ ') + t.bright(visibleText(s.name)) + t.yellow(' · from this project, not started'), ...indent(`would ${s.url ? 'connect to' : 'run'}: ${runs(s)}`, t.dim), ...(Object.keys(s.env ?? {}).length ? indent(`with settings: ${visibleText(Object.keys(s.env!).join(', '))}`, t.dim) : []));
    if (lines.length === 1) lines.push('  ' + t.dim('None yet. For a browser or phone: /mcp add playwright (or edge, chrome, phone). List others in ~/.deepcode/mcp.json, then type /mcp reload:'), '  ' + t.dim('{"mcpServers": {"name": {"command": "...", "args": []}}}   or "url" in place of "command"'));
    else lines.push('  ' + t.faint(`/mcp reload reads the files again${off.length ? ' · /mcp trust starts the servers of this project, for this session' : ''}`));
    this.term.lines(lines);
  }

  private showCost(): void {
    const u = this.agent.totalUsage;
    const cost = this.agent.costUsd;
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
