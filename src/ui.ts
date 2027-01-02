/**
 * Visual building blocks for the deepcode terminal UI: banner, status line,
 * thinking boxes, diff cards, command boxes, approval prompts and help.
 * Every function returns plain/styled strings; no I/O happens here.
 */
import {
  padEndAnsi,
  stringWidth,
  style,
  truncateAnsi,
  visibleText,
  wrapAnsi,
  type Style,
} from './ansi.ts';
import { palette, glyph, S } from './theme.ts';
import type { DiffRow } from './diff.ts';
import type { ToolPreview, ToolResult } from './tools/types.ts';

export const VERSION = '1.4.0';
export const THINK_TAIL_LINES = 6;
export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const DIM_SEP = () => style(' · ', { fg: palette.faint });

// ---------------------------------------------------------------------------
// Box helpers
// ---------------------------------------------------------------------------

function hBorder(
  total: number,
  left: string,
  right: string,
  label: string,
  labelStyle: Style,
  rightText: string,
  rightStyle: Style,
  borderStyle: Style,
): string {
  const inner = Math.max(0, total - 2);
  let labelStr = label ? ` ${visibleText(label).replace(/\s+/g, ' ')} ` : '';
  let rightStr = rightText ? ` ${rightText} ` : '';
  const rW = rightStr ? stringWidth(rightStr) + 1 : 0;
  let need = (labelStr ? stringWidth(labelStr) + 1 : 0) + rW;
  if (need > inner) {
    const roomForLabel = Math.max(0, inner - rW - 1);
    if (labelStr && roomForLabel >= 4) {
      const cut = truncateAnsi(labelStr, roomForLabel);
      labelStr = cut;
    } else {
      labelStr = '';
    }
    need = (labelStr ? stringWidth(labelStr) + 1 : 0) + rW;
  }
  if (need > inner) {
    rightStr = '';
    need = labelStr ? stringWidth(labelStr) + 1 : 0;
  }
  const fill = Math.max(0, inner - need - 1);
  return (
    style(left + '─', borderStyle) +
    (labelStr ? style(labelStr, labelStyle) + style('─', borderStyle) : '') +
    style('─'.repeat(fill), borderStyle) +
    (rightStr ? style(rightStr, rightStyle) + style('─', borderStyle) : '') +
    style(right, borderStyle)
  );
}

function boxRow(content: string, innerW: number, borderStyle: Style): string {
  const cut = truncateAnsi(content, innerW);
  return style('│ ', borderStyle) + padEndAnsi(cut, innerW) + style(' │', borderStyle);
}

// ---------------------------------------------------------------------------
// Banner & status
// ---------------------------------------------------------------------------

export interface BannerInfo {
  model: string;
  /** The model runs on this computer. */
  local?: boolean;
  cwd: string;
  thinking: string;
  approveMode: 'ask' | 'auto';
  width: number;
  plugins?: Array<{ name: string; tools: string[]; skills: string[] }>;
}

export function bannerLines(info: BannerInfo): string[] {
  const total = Math.max(48, Math.min(info.width, 96));
  const innerW = total - 4;
  const border: Style = { fg: palette.borderAccent };
  const out: string[] = [];
  out.push(hBorder(total, '╭', '╮', `${glyph.diamond} deepcode v${VERSION}`, { fg: palette.brand, bold: true }, '', {}, border));

  const line1 = `${style(visibleText(info.model), { fg: palette.accent, bold: true })}${DIM_SEP()}${style(`thinking ${info.thinking}`, { fg: palette.dim })}${DIM_SEP()}${style(info.local ? 'local model' : 'DeepSeek', { fg: palette.dim })}`;
  const cwdText = truncateAnsi(visibleText(info.cwd), Math.max(10, innerW - 2));
  const line2 = style(cwdText, { fg: palette.text });
  const line3 =
    (info.approveMode === 'auto'
      ? style('auto-approve enabled (DEEPCODE_AUTO_APPROVE)', { fg: palette.yellow })
      : style('asks before changes', { fg: palette.dim })) +
    DIM_SEP() +
    style('/', { fg: palette.cyan }) +
    style(' commands', { fg: palette.dim }) +
    DIM_SEP() +
    style('Shift+Tab plan or accept edits', { fg: palette.dim }) +
    DIM_SEP() +
    style('Ctrl+C stops', { fg: palette.dim });
  for (const l of [line1, line2, line3]) out.push(boxRow(l, innerW, border));
  if (info.plugins && info.plugins.length) {
    const parts = info.plugins.map((p) => {
      const bits = [...p.tools];
      if (p.skills.length) bits.push(`skill ${p.skills.join(', ')}`);
      return `${style(p.name, { fg: palette.accent, bold: true })}${style(` (${bits.join(', ')})`, { fg: palette.dim })}`;
    });
    out.push(boxRow(style(`${glyph.map} plugins: `, { fg: palette.brand, bold: true }) + parts.join(style(' · ', { fg: palette.faint })), innerW, border));
  }
  out.push(style('╰' + '─'.repeat(total - 2) + '╯', border));
  return out;
}

export function statusLine(opts: {
  model: string;
  thinking: string;
  tokens: number;
  costUsd: number;
  edits: number;
  tasks?: { done: number; total: number };
  jobs?: { running: number; total: number };
  /** How full the context is, in percent of the size at which it is compacted. */
  context?: number;
}): string {
  const parts: string[] = [style(visibleText(opts.model), { fg: palette.accent })];
  parts.push(style(`thinking ${opts.thinking}`, { fg: palette.dim }));
  if (opts.tokens > 0) {
    parts.push(style(`${fmtTokensShort(opts.tokens)} tok`, { fg: palette.dim }));
    parts.push(style(`≈${fmtUsd(opts.costUsd)}`, { fg: palette.dim }));
  }
  if (opts.tokens > 0 && opts.context !== undefined) parts.push(style(`context ${opts.context}%`, { fg: opts.context >= 80 ? palette.accent : palette.dim }));
  if (opts.edits > 0) parts.push(style(`${opts.edits} file${opts.edits === 1 ? '' : 's'} changed`, { fg: palette.dim }));
  if (opts.tasks && opts.tasks.total > 0) {
    parts.push(style(`tasks ${opts.tasks.done}/${opts.tasks.total}`, { fg: opts.tasks.done >= opts.tasks.total ? palette.green : palette.accent }));
  }
  if (opts.jobs?.total) parts.push(style(opts.jobs.running ? `${opts.jobs.running} running in the background` : 'background work ended', { fg: palette.accent }) + style(' /jobs', { fg: palette.dim }));
  return '  ' + parts.join(DIM_SEP());
}

function fmtTokensShort(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return (n / 1_000_000).toFixed(2) + 'M';
}

function fmtUsd(usd: number): string {
  if (usd === 0) return '$0.0000';
  if (usd < 0.01) return '$' + usd.toFixed(4);
  if (usd < 1) return '$' + usd.toFixed(3);
  return '$' + usd.toFixed(2);
}

/** The transcript echo of what the user submitted. */
export function userLines(text: string, width: number): string[] {
  const prompt = style(`${glyph.pointer} `, { fg: palette.brand, bold: true });
  const cont = '  ';
  const out: string[] = [];
  const logical = visibleText(text).split('\n');
  logical.forEach((line, li) => {
    const wrapped = line === '' ? [''] : wrapAnsi(style(line, { fg: palette.bright }), Math.max(10, width - 2));
    wrapped.forEach((w, k) => {
      if (li === 0 && k === 0) out.push(prompt + w);
      else out.push(cont + w);
    });
  });
  return out;
}

export function spinnerLine(frame: string, label: string, elapsedMs: number, extra?: string): string {
  const secs = (elapsedMs / 1000).toFixed(1) + 's';
  return (
    '  ' +
    style(frame, { fg: palette.accent, bold: true }) +
    ' ' +
    style(label, { fg: palette.dim }) +
    style(` ${secs}`, { fg: palette.faint }) +
    (extra ? style(` · ${extra}`, { fg: palette.faint }) : '')
  );
}

// ---------------------------------------------------------------------------
// Thinking boxes
// ---------------------------------------------------------------------------

function thinkingContentLines(text: string, innerW: number, dimItalic = true): string[] {
  const trimmed = visibleText(text).replace(/\s+$/, '');
  if (!trimmed) return [];
  const base: Style = dimItalic ? { fg: palette.dim, italic: true } : {};
  const rows: string[] = [];
  for (const logical of trimmed.split('\n')) {
    if (logical.trim() === '') {
      rows.push('');
      continue;
    }
    rows.push(...wrapAnsi(style(logical, base), innerW));
  }
  return rows;
}

/** Full framed thinking block (kept permanently when thinking mode is "keep"). */
export function thinkingFullBox(text: string, width: number, right = ''): string[] {
  const total = Math.max(30, width);
  const innerW = total - 4;
  const border: Style = { fg: palette.border };
  const out: string[] = [];
  out.push(
    hBorder(total, '╭', '╮', `${glyph.think} thinking`, { fg: palette.accent, bold: true }, right, { fg: palette.faint }, border),
  );
  const rows = thinkingContentLines(text, innerW);
  for (const r of rows) out.push(boxRow(r, innerW, border));
  if (rows.length === 0) out.push(boxRow('', innerW, border));
  out.push(style('╰' + '─'.repeat(total - 2) + '╯', border));
  return out;
}

/** Compact live preview: the last few wrapped lines inside a small box. */
export function thinkingTailBox(text: string, width: number, right = '', tailLines = THINK_TAIL_LINES): string[] {
  const total = Math.max(30, width);
  const innerW = total - 4;
  const border: Style = { fg: palette.border };
  const all = thinkingContentLines(text, innerW);
  const tail = all.slice(Math.max(0, all.length - tailLines));
  const hidden = all.length - tail.length;
  const label = `${glyph.think} thinking${hidden > 0 ? ` (+${hidden} lines)` : ''}`;
  const out: string[] = [];
  out.push(hBorder(total, '╭', '╮', label, { fg: palette.accent, bold: true }, right, { fg: palette.faint }, border));
  if (tail.length === 0) out.push(boxRow('', innerW, border));
  else for (const r of tail) out.push(boxRow(r, innerW, border));
  out.push(style('╰' + '─'.repeat(total - 2) + '╯', border));
  return out;
}

export function thoughtSummary(durationMs: number, chars: number, hidden?: boolean): string {
  const secs = (durationMs / 1000).toFixed(1) + 's';
  return (
    '  ' +
    style(`${glyph.think} `, { fg: palette.accent }) +
    style(`Thought for ${secs}`, { fg: palette.dim, italic: true }) +
    style(` · ${chars.toLocaleString('en-US')} chars`, { fg: palette.faint }) +
    (hidden ? style(' · /thinking keep to show traces', { fg: palette.faint }) : '')
  );
}

// ---------------------------------------------------------------------------
// Diff card
// ---------------------------------------------------------------------------

export function diffRowStrings(rows: DiffRow[], innerW: number): string[] {
  let maxOld = 0;
  let maxNew = 0;
  for (const r of rows) {
    maxOld = Math.max(maxOld, r.oldNo ?? 0);
    maxNew = Math.max(maxNew, r.newNo ?? 0);
  }
  const ow = Math.max(2, String(Math.max(1, maxOld)).length);
  const nw = Math.max(2, String(Math.max(1, maxNew)).length);
  const out: string[] = [];
  for (const r of rows) {
    if (r.kind === 'hunk') {
      out.push(r.text === '⋮' ? style('  ⋮', { fg: palette.faint }) : style('  ' + r.text, { fg: palette.accentDim }));
      continue;
    }
    const oldS = r.oldNo != null ? String(r.oldNo).padStart(ow) : ' '.repeat(ow);
    const newS = r.newNo != null ? String(r.newNo).padStart(nw) : ' '.repeat(nw);
    const gutter = style(` ${oldS} ${newS} `, { fg: palette.faint });
    const text = visibleText(r.text).replace(/\t/g, '  ');
    if (r.kind === 'eq') {
      out.push(gutter + '  ' + style(text, { fg: palette.dim }));
      continue;
    }
    // Changed lines are wrapped, never cut: the user approves all of the text.
    const [mark, colour, look] = r.kind === 'del' ? ['-', palette.red, { fg: '#fecaca', bg: palette.redBg }] : ['+', palette.green, { fg: '#bbf7d0', bg: palette.greenBg }];
    const room = Math.max(8, innerW - ow - nw - 5);
    wrapAnsi(style(text, look), room).forEach((part, k) => {
      out.push((k ? ' '.repeat(ow + nw + 3) + style('↪', { fg: palette.faint }) : gutter + style(mark, { fg: colour, bold: true })) + style(' ', look) + part);
    });
  }
  return out.map((l) => truncateAnsi(l, innerW));
}

export interface DiffCardOptions {
  title: string;
  rows: DiffRow[];
  add: number;
  del: number;
  width: number;
  truncated?: number;
  isNewFile?: boolean;
  icon?: string;
}

export function diffCardLines(opts: DiffCardOptions): string[] {
  const total = Math.max(40, opts.width);
  const innerW = total - 4;
  const border: Style = { fg: palette.border };
  const out: string[] = [];
  const label = `${opts.icon ?? glyph.edit} ${opts.title}${opts.isNewFile ? '  (new file)' : ''}`;
  const right = `${style('+' + opts.add, { fg: palette.green, bold: true })} ${style('−' + opts.del, { fg: palette.red, bold: true })}`;
  out.push(hBorder(total, '╭', '╮', label, { fg: palette.accent, bold: true }, right, {}, border));
  const rows = diffRowStrings(opts.rows, innerW);
  if (rows.length === 0) out.push(boxRow(style('(no line changes)', { fg: palette.faint }), innerW, border));
  else for (const r of rows) out.push(boxRow(r, innerW, border));
  if (opts.truncated && opts.truncated > 0) {
    out.push(boxRow(style(`… ${opts.truncated} more line${opts.truncated === 1 ? '' : 's'} not shown`, { fg: palette.faint }), innerW, border));
  }
  out.push(style('╰' + '─'.repeat(total - 2) + '╯', border));
  return out;
}

export function commandCardLines(command: string, width: number, title = 'run_command'): string[] {
  const total = Math.max(40, width);
  const innerW = total - 4;
  const border: Style = { fg: palette.borderAccent };
  const out: string[] = [];
  out.push(hBorder(total, '╭', '╮', `$ ${title}`, { fg: palette.brand, bold: true }, '', {}, border));
  const maxCmdW = Math.max(10, innerW - 2);
  const rows: string[] = [];
  for (const logical of visibleText(command).replace(/\t/g, '  ').split('\n')) {
    const wrapped = wrapAnsi(style(logical, { fg: palette.bright, bold: true }), maxCmdW);
    wrapped.forEach((w, k) => rows.push((k === 0 ? style('$ ', { fg: palette.brand, bold: true }) : '  ') + w));
  }
  if (rows.length === 0) rows.push(style('$ ', { fg: palette.brand, bold: true }));
  for (const r of rows) out.push(boxRow(r, innerW, border));
  out.push(style('╰' + '─'.repeat(total - 2) + '╯', border));
  return out;
}

export const APPROVAL_KEYS = ['y', 'a', 'n', 'e'] as const;

/** The question before a change or a command: a list to choose from with the arrow keys, or with the letter at the end of each line. */
export function approvalLines(defName: string, kind: 'diff' | 'command' | 'note', at: number): string[] {
  const question = kind === 'command' ? 'Run this command?' : kind === 'diff' ? 'Apply this change?' : `Allow ${defName}?`;
  const choices = ['Yes', `Yes, and do not ask again for ${defName} in this session`, 'No', 'No, and say what to do instead'];
  return [
    '  ' + style(question, { fg: palette.bright, bold: true }),
    ...choices.map((c, i) => '  ' + style(i === at ? glyph.pointer + ' ' : '  ', { fg: palette.accent, bold: true }) + style(c, i === at ? { fg: palette.bright, bold: true } : { fg: palette.text }) + style(`  ${APPROVAL_KEYS[i]}`, { fg: palette.brand, bold: true })),
  ];
}

const PREVIEW_HEAD = 6;
const PREVIEW_TAIL = 4;

/** What the screen shows of a command's output: the first lines while it runs, and the last ones at the end. */
export class OutputPreview {
  private shown = 0;
  private tail: string[] = [];
  private blank = false;
  /** Lines so far that were not printed. */
  hidden = 0;

  /** True when the line should be printed now. Repeated blank lines count as one. */
  add(line: string): boolean {
    const blank = line.trim() === '';
    if (blank && this.blank) return false;
    this.blank = blank;
    if (this.shown < PREVIEW_HEAD) {
      this.shown++;
      return true;
    }
    this.hidden++;
    this.tail.push(line);
    if (this.tail.length > PREVIEW_TAIL) this.tail.shift();
    return false;
  }

  /** The end of the output, after a note on what was left out. */
  rest(): string[] {
    const left = this.hidden - this.tail.length;
    return [...(left > 0 ? [`… ${left} more line${left === 1 ? '' : 's'} (the model gets them)`] : []), ...this.tail];
  }
}

/** Final one-line result for a finished tool call. */
export function toolEndLine(defName: string, result: ToolResult): string {
  const display = visibleText(result.display ?? defName).replace(/\s+/g, ' ');
  if (result.ok === false) {
    const warn = /cancelled|timed out/i.test(display);
    return '  ' + style(warn ? glyph.warn + ' ' : glyph.cross + ' ', { fg: warn ? palette.yellow : palette.red, bold: true }) + style(display, { fg: warn ? palette.yellow : palette.red });
  }
  if (defName === 'read_file' || defName === 'list_dir' || defName === 'search_files') {
    return '  ' + style(glyph.read + ' ', { fg: palette.faint }) + style(display, { fg: palette.dim }) + ' ' + style(glyph.check, { fg: palette.faint });
  }
  if (defName === 'task_list') {
    return '  ' + style('☑ ', { fg: palette.brand }) + style(display, { fg: palette.dim }) + ' ' + style(glyph.check, { fg: palette.green });
  }
  return '  ' + style(glyph.check + ' ', { fg: palette.green, bold: true }) + style(display, { fg: palette.text });
}

// ---------------------------------------------------------------------------
// Help, errors, cost
// ---------------------------------------------------------------------------

/** /help, and with `tools` the list of what the model can use (/help tools). */
export function helpLines(width: number, tools = false): string[] {
  const total = Math.max(48, Math.min(width, 96));
  const innerW = total - 4;
  const border: Style = { fg: palette.border };
  const k = (cmd: string, desc: string): string => style(cmd.padEnd(20), { fg: palette.brand, bold: true }) + style(desc, { fg: palette.text });
  const head = (s: string): string => style(s, { fg: palette.accent, bold: true });
  const lines: string[] = tools ? [
    head('Tools (those that only read run by themselves; changes and commands ask first)'),
    k('read_file · list_dir · search_files', 'explore the repo'),
    k('edit_file · write_file', 'shows the change and asks'),
    k('move_code · rename_code', 'move or rename JS/TS code and correct every import'),
    k('run_command', 'shows the command and asks'),
    k('powershell', 'PowerShell scripts, asked like run_command'),
    k('sub_agent', 'a second agent looks something up and returns only its answer; it changes nothing'),
    k('artifact_create', 'a page that works on its own, in artifacts/'),
    k('page_check', 'use a page or web app in the browser and report what breaks'),
    k('claude_code · antigravity', 'hand a task to Claude Code or Antigravity, with your account there'),
    k('task_list', 'persistent goal + task list (.deepcode/tasks.json)'),
    k('run_background · background_status', 'start a long command, look at it, wait for it'),
    k('web_search · web_fetch', 'web search (DuckDuckGo) and page reading'),
    k('bio_search · bio_fetch', 'PubMed, UniProt, PDB, PubChem, ClinicalTrials.gov'),
    k('patent_search · patent_fetch', 'Google Patents search; abstract, claims, description'),
    k('physics_search · physics_constants', 'arXiv/INSPIRE/OpenAlex; NIST CODATA constants'),
    k('math_eval · oeis_search', 'exact calculator; integer sequences'),
    k('algo_graph · algo_string · algo_number', 'graph, string and number-theory algorithms'),
    k('ontology_* · taxonomy_*', 'EMBL-EBI OLS ontologies; NCBI/GBIF taxonomy'),
    k('gxp_guide · gxp_rtm', 'GxP reference; traceability matrix with gaps'),
    k('gdpr_guide · hipaa_guide · sox_guide', 'privacy and financial compliance reference'),
    k('code_review · security_scan', 'static review and secret/injection scan'),
    k('dep_vuln_scan · header_audit', 'OSV dependency check; HTTP security headers'),
    k('ui_guide · color_tool · font_search', 'UI playbook, palettes/contrast, Google Fonts'),
    k('icon_search · icon_get', 'Lucide icons and SVG markup'),
    k('document_read · document_edit · document_write', 'Word, Excel and PDF files'),
    k('data_explore', 'exploratory data analysis of CSV, Excel and JSON tables'),
    k('drawio_create · mermaid_check · mermaid_create', 'diagrams.net files; Mermaid lint/write'),
    k('veeva_guide · veeva_vql_lint', 'Veeva Vault reference; VQL lint'),
    k('a2a_guide · a2a_agent_card · a2a_send_message', 'Agent2Agent protocol, cards, messages'),
    k('cloud_guide · cloud_cli', 'AWS/Azure/GCP reference; run aws/az/gcloud (approved)'),
    k('palantir_guide · dataiku_guide', 'Foundry and Dataiku reference'),
    k('terraform_guide · pulumi_guide', 'IaC references'),
    k('kubernetes_guide · kubectl_cli', 'Kubernetes reference; run kubectl (approved)'),
    k('ml_metrics · ml_split · ml_guide', 'ML metrics, seeded splits, ML playbook'),
    k('dl_architect · dl_guide', 'deep-learning recipes and troubleshooting'),
    k('plugin_skill', 'read guidance shipped by enabled plugins (skills)'),
    k('load_tools', 'list or activate toolsets (web, bio, security, …); keeps the prompt small — DEEPCODE_TOOLSETS preloads'),
    k('plugins (graphics, gpu, …)', 'from ~/.deepcode/plugins or .deepcode/plugins; see /plugins, "deepcode plugins install <name>"'),
  ] : [
    'Say in your own words what you want done. Before any change or command, deepcode shows it and asks.',
    '',
    head('While you type'),
    k('/', 'opens the menu of commands'),
    k('@file', 'points to a file; Tab completes the name'),
    k('!command', 'runs a command yourself; deepcode sees the output with your next message'),
    k('Shift+Tab', 'changes how it works: ask first → accept edits → plan only'),
    k('Ctrl+J, Shift+Enter', 'new line'),
    k('Up, Down', 'earlier inputs'),
    '',
    head('While deepcode works'),
    k('type and Enter', 'your message waits its turn; Up takes it back'),
    k('/btw <question>', 'answered at once, on the side, and not kept'),
    k('Ctrl+C', 'stops it'),
    k('Ctrl+T', 'keeps the whole thinking on the screen'),
    '',
    head('Work'),
    k('/plan <request>', 'looks and plans; nothing changes until you agree'),
    k('/diff, /undo', 'what was changed; put the files of the last request back'),
    k('/init', 'writes DEEPCODE.md, the guide to this project'),
    k('/task', 'the task list: add <title>, start, done or block <id>, goal <text>, clear'),
    k('/bg <command>, /jobs', 'starts a command in the background; shows what runs'),
    k('/open [name]', 'opens a page that deepcode made, in your browser'),
    k('/claude <question>', 'asks Claude Code, if it is installed; it only reads'),
    k('/agy <question>', 'asks Antigravity, if it is installed; it only reads'),
    '',
    head('Conversation'),
    k('/resume, /clear', 'an earlier conversation; a new one, which also empties the task list'),
    k('/compact [focus]', 'replaces the conversation by a summary to make room'),
    k('/context', 'what fills the context, and when it is compacted'),
    k('/cost', 'tokens and cost so far'),
    '',
    head('Settings'),
    k('/model, /effort', 'which model, and how much it thinks'),
    k('/thinking', 'how thinking is shown: collapse, keep, quiet'),
    k('/plugins, /mcp', 'additions, and servers with more tools; trust loads those of this project'),
    k('/hooks', 'your own commands that run at fixed points'),
    k('/<your own>', 'a text in .deepcode/commands/<name>.md or ~/.deepcode/commands/'),
    k('/help tools', 'every tool the model can use'),
    k('/exit', 'quits; Ctrl+D too'),
  ];
  const out: string[] = [];
  out.push(hBorder(total, '╭', '╮', 'help', { fg: palette.accent, bold: true }, '', {}, border));
  for (const l of lines) out.push(boxRow(l, innerW, border));
  out.push(style('╰' + '─'.repeat(total - 2) + '╯', border));
  return out;
}

export function errorLines(message: string, width: number): string[] {
  const total = Math.max(40, Math.min(width, 100));
  const innerW = total - 4;
  const border: Style = { fg: palette.red };
  const out: string[] = [hBorder(total, '╭', '╮', `${glyph.cross} error`, { fg: palette.red, bold: true }, '', {}, border)];
  for (const raw of visibleText(message.replace(/\r/g, '')).split('\n')) {
    for (const w of wrapAnsi(raw, innerW)) out.push(boxRow(style(w, { fg: '#fecaca' }), innerW, border));
  }
  out.push(style('╰' + '─'.repeat(total - 2) + '╯', border));
  return out;
}

export function statsLine(opts: {
  prompt: number;
  completion: number;
  reasoning?: number;
  costUsd: number;
  durationMs: number;
}): string {
  const bits: string[] = [];
  if (opts.prompt) bits.push(`${opts.prompt.toLocaleString('en-US')} in`);
  bits.push(`${opts.completion.toLocaleString('en-US')} out`);
  if (opts.reasoning) bits.push(`${opts.reasoning.toLocaleString('en-US')} thinking`);
  const dur = opts.durationMs < 1000 ? `${Math.round(opts.durationMs)}ms` : `${(opts.durationMs / 1000).toFixed(1)}s`;
  return '  ' + style('↳ ', { fg: palette.faint }) + style(bits.join(' · '), { fg: palette.faint }) + style(` · ≈${fmtUsd(opts.costUsd)} · ${dur}`, { fg: palette.faint });
}

export function previewToDiffCard(p: ToolPreview, width: number): string[] {
  if (p.kind === 'command') return commandCardLines(p.command ?? '', width, p.title === 'run_command' ? 'run_command' : p.title);
  if (p.files) return p.files.flatMap((f) => previewToDiffCard(f, width));
  if (p.kind === 'diff' && p.summary) {
    return diffCardLines({
      title: p.title,
      rows: p.summary.rows,
      add: p.summary.add,
      del: p.summary.del,
      width,
      truncated: p.truncated,
      isNewFile: p.isNewFile,
    });
  }
  if (p.kind === 'note') {
    const total = Math.max(40, width);
    const innerW = total - 4;
    const border: Style = { fg: palette.border };
    const out = [hBorder(total, '╭', '╮', `${glyph.edit} ${p.title}`, { fg: palette.accent, bold: true }, '', {}, border)];
    for (const w of visibleText(p.body || '(no details given by this tool)').replace(/\t/g, '  ').split('\n').flatMap((l) => wrapAnsi(l, innerW))) out.push(boxRow(w, innerW, border));
    out.push(style('╰' + '─'.repeat(total - 2) + '╯', border));
    return out;
  }
  return [];
}

export { S, palette };
