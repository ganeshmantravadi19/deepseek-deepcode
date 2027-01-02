/** claude_code and antigravity: hand a question or a piece of work to another agent on this computer, with the account that is signed in there. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capture, childEnv, findProgram, type Captured } from '../proc.ts';
import { ToolError, type ToolDef } from './types.ts';

interface HelperArgs {
  task: string;
  may_edit?: boolean;
}

const LOOK = 'Read,Grep,Glob';
const TIME_LIMIT = 900_000;

/** The settings and MCP servers of the project are left out: with -p, Claude Code does not ask whether the folder is trusted. */
export function claudeArgs(edit: boolean, model = process.env.DEEPCODE_CLAUDE_MODEL?.trim()): string[] {
  return ['-p', '--output-format', 'json', '--tools', edit ? `${LOOK},Edit,Write` : LOOK, ...(edit ? ['--permission-mode', 'acceptEdits'] : []), '--setting-sources', 'user', '--strict-mcp-config', ...(model ? ['--model', model] : [])];
}

/** Claude Code talks to Anthropic and to nobody else, also where the user has sent it to another service for other work. */
export function anthropicEnv(env: NodeJS.ProcessEnv = childEnv()): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of Object.keys(out)) if (/^(ANTHROPIC_(BASE_URL|AUTH_TOKEN|MODEL|SMALL_FAST_MODEL|DEFAULT_\w+|CUSTOM_HEADERS)|CLAUDE_CODE_USE_\w+)$/i.test(key)) delete out[key];
  return out;
}

/** The other service that the user's own Claude Code settings name, or null. */
export function otherService(home = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude')): string | null {
  try {
    const env = (JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')) as { env?: Record<string, unknown> }).env ?? {};
    const url = String(env.ANTHROPIC_BASE_URL ?? '');
    if (url && !/^https:\/\/api\.anthropic\.com\/?$/i.test(url)) return url;
    return Object.keys(env).find((k) => /^CLAUDE_CODE_USE_/.test(k) && !/^(0|false)?$/i.test(String(env[k]))) ?? null;
  } catch {
    return null;
  }
}

/** What Claude Code was not allowed to do. That is for the user to decide: no other model or agent is sent after it. */
export function blockedNote(denials: unknown): string {
  if (!Array.isArray(denials) || !denials.length) return '';
  const lines = denials.slice(0, 10).map((d) => {
    const { tool_name: tool, tool_input: input } = (d ?? {}) as { tool_name?: unknown; tool_input?: unknown };
    return `- ${String(tool ?? 'a tool')}: ${(JSON.stringify(input) ?? '').slice(0, 300)}`;
  });
  return `\n\nBLOCKED in Claude Code (${denials.length}):\n${lines.join('\n')}\nDo not get the same done another way, with another model or another agent. Tell the user what was blocked and let them decide.`;
}

/** The answer out of what `claude -p --output-format json` prints. */
export function claudeAnswer(output: string): { text: string; ok: boolean } {
  for (const line of output.split(/\r?\n/).reverse()) {
    if (!line.startsWith('{')) continue;
    try {
      const r = JSON.parse(line) as { result?: unknown; is_error?: boolean; subtype?: string; permission_denials?: unknown };
      if (typeof r.result === 'string' || r.subtype) return { text: String(r.result ?? `Claude Code ended without an answer (${r.subtype}).`) + blockedNote(r.permission_denials), ok: !r.is_error && typeof r.result === 'string' };
    } catch {
      // not the result
    }
  }
  return { text: output.trim().slice(-2000) || '(no output)', ok: false };
}

/** Antigravity has no list of tools to leave out, so its own deny rules, which hold in every mode, forbid the rest. */
export function agyArgs(task: string, edit: boolean): string[] {
  const deny = ['command(*)', 'mcp(*)', 'execute_url(*)', ...(edit ? [] : ['write_file(*)'])];
  return ['-p', edit ? task : `${task}\n\n(Only read and answer. Changing files and running commands is switched off, so do not try.)`, '--output-format', 'stream-json', ...(edit ? ['--mode', 'accept-edits'] : []), '--settings', JSON.stringify({ permissions: { deny } })];
}

/** The answer out of what `agy -p --output-format stream-json` prints; without an end, what it had said so far. */
export function agyAnswer(output: string): { text: string; ok: boolean } {
  let said = '';
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      const e = JSON.parse(line) as { result?: { status?: string; response?: string; error?: string }; step_update?: { step_type?: string; text_delta?: string } };
      if (e.result) return { text: (e.result.response ?? '').trim() || e.result.error || said.trim() || '(no answer)', ok: e.result.status === 'SUCCESS' && !!e.result.response?.trim() };
      if (e.step_update?.step_type === 'agent_response') said += e.step_update.text_delta ?? '';
    } catch {
      // not an event
    }
  }
  return { text: `It did not finish.${said.trim() ? ` So far: ${said.trim()}` : ` ${output.trim().slice(-1000)}`}`, ok: false };
}

interface Helper {
  tool: string;
  title: string;
  program: string;
  account: string;
  goesTo: string;
  /** Throws when it must not be started. */
  check?: () => void;
  args: (task: string, edit: boolean) => string[];
  /** The task goes on standard input, not among the arguments. */
  input?: boolean;
  env: () => NodeJS.ProcessEnv;
  answer: (output: string) => { text: string; ok: boolean };
}

const helperTool = (h: Helper): ToolDef<HelperArgs> => ({
  name: h.tool,
  description: `Ask ${h.title}, if it is installed here, for a second opinion, a review or a piece of work. Only when the user asks for it. It reads this project itself but knows nothing of this conversation, so state the whole task. It runs no commands. With may_edit it may also change files; read those again afterwards. What it reads goes to ${h.goesTo}, and it uses ${h.account}, so the user must approve each call.`,
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The complete task, understandable on its own.' },
      may_edit: { type: 'boolean', description: 'It may create and change files (default false: it only reads).' },
    },
    required: ['task'],
  },
  kind: 'exec',
  confirm: true,
  summarize: (a) => (a.task ?? '').split('\n')[0].slice(0, 80),
  async preview(args) {
    return { kind: 'note', title: `${h.tool} · ${args.may_edit === true ? 'may change files here; /undo does not cover that' : 'only reads'} · uses ${h.account.replace('the user\'s', 'your')}`, body: String(args.task ?? '') };
  },
  async execute(args, rt) {
    if (typeof args.task !== 'string' || !args.task.trim()) throw new ToolError('task must be a non-empty string.');
    if (!h.input && args.task.length > 20_000) throw new ToolError('The task is too long to pass on. Write it to a file here and name that file.');
    const file = findProgram(h.program, rt.cwd);
    if (!file) throw new ToolError(`${h.title} is not installed here as a program ("${h.program}" on PATH).`);
    h.check?.();
    let r: Captured;
    try {
      r = await capture(() => {
        const child = spawn(file, h.args(args.task, args.may_edit === true), { cwd: rt.cwd, env: h.env(), windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin.on('error', () => undefined);
        child.stdin.end(h.input ? args.task : '');
        return child;
      }, { timeoutMs: TIME_LIMIT, signal: rt.signal });
    } catch (e) {
      throw new ToolError(`${h.title} could not be started: ${(e as Error).message}`);
    }
    if (r.cancelled) return { content: 'Cancelled by the user.', display: `${h.tool} cancelled`, ok: false };
    const { text, ok } = h.answer(r.output);
    const late = r.timedOut ? `Stopped after ${TIME_LIMIT / 60_000} minutes. ` : '';
    return { content: late + (text.length > 60_000 ? `${text.slice(0, 60_000)}\n… [cut]` : text), display: `${h.tool} · ${r.timedOut ? 'timed out' : ok ? 'answered' : 'failed'} · ${Math.round(r.ms / 1000)} s`, ok: ok && !r.timedOut };
  },
});

export const claudeCodeTool = helperTool({
  tool: 'claude_code',
  title: 'Claude Code',
  program: 'claude',
  account: "the user's Claude account",
  goesTo: 'Anthropic',
  check: () => {
    const other = otherService();
    if (other) throw new ToolError(`Claude Code is set to use another service than Anthropic (${other} in its settings.json), so it was not started.`);
  },
  args: (_task, edit) => claudeArgs(edit),
  input: true,
  env: () => anthropicEnv(),
  answer: claudeAnswer,
});

export const antigravityTool = helperTool({
  tool: 'antigravity',
  title: 'Antigravity',
  program: 'agy',
  account: "the user's Google account",
  goesTo: 'Google',
  args: agyArgs,
  env: () => childEnv(),
  answer: agyAnswer,
});
