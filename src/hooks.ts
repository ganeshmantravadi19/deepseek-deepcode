/**
 * Hooks: commands of the user that run at fixed points of the work. They stand in ~/.deepcode/hooks.json, in the form Claude Code uses:
 *   {"hooks": {"PreToolUse": [{"matcher": "run_command|powershell", "hooks": [{"type": "command", "command": "node check.mjs", "timeout": 30}]}]}}
 * Each gets a JSON object on standard input. Exit code 2, or {"decision": "block", "reason": "..."} as output, blocks or sends the work on;
 * the output is the reason. A hook can only forbid: it never answers an approval question. Hooks of a project are not read, because they
 * would run programs that the user has not seen.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { capture, childEnv } from './proc.ts';

export const HOOK_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface Hook {
  event: HookEvent;
  matcher: string;
  command: string;
  timeoutMs: number;
}

export interface HookAnswer {
  /** Why the step is blocked; undefined when it goes on. */
  block?: string;
  /** What the hooks that let it pass wrote. */
  output: string;
  /** Hooks that did not work. */
  warnings: string[];
}

/** Throws when the file cannot be understood: work must not go on without a guard that the user believes is there. */
export function loadHooks(home: string): Hook[] {
  const file = path.join(home, 'hooks.json');
  if (!fs.existsSync(file)) return [];
  const bad = (why: string): Error => new Error(`${file}: ${why}. Correct or remove it; until then nothing runs, because your hooks would be skipped.`);
  let raw: { hooks?: Record<string, unknown> };
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as typeof raw;
  } catch (e) {
    throw bad((e as Error).message);
  }
  const events = raw?.hooks;
  if (!events || typeof events !== 'object' || Array.isArray(events)) throw bad('it needs {"hooks": {...}}');
  const out: Hook[] = [];
  for (const [event, groups] of Object.entries(events)) {
    if (!(HOOK_EVENTS as readonly string[]).includes(event)) throw bad(`unknown event "${event}"; there are ${HOOK_EVENTS.join(', ')}`);
    if (!Array.isArray(groups)) throw bad(`"${event}" must be a list`);
    for (const g of groups as Array<{ matcher?: unknown; hooks?: unknown }>) {
      const matcher = typeof g?.matcher === 'string' && g.matcher !== '*' ? g.matcher : '';
      try {
        new RegExp(matcher);
      } catch {
        throw bad(`the matcher "${matcher}" is no regular expression`);
      }
      if (!Array.isArray(g?.hooks)) throw bad(`each entry of "${event}" needs a list "hooks"`);
      for (const h of g.hooks as Array<{ command?: unknown; timeout?: unknown }>) {
        if (typeof h?.command !== 'string' || !h.command.trim()) throw bad(`a hook of "${event}" has no command`);
        out.push({ event: event as HookEvent, matcher, command: h.command.trim(), timeoutMs: Math.min(600, Math.max(1, Number(h.timeout) || 60)) * 1000 });
      }
    }
  }
  return out;
}

export async function runHooks(hooks: Hook[], event: HookEvent, data: Record<string, unknown>, cwd: string, signal?: AbortSignal): Promise<HookAnswer> {
  const answer: HookAnswer = { output: '', warnings: [] };
  const tool = typeof data.tool_name === 'string' ? data.tool_name : '';
  for (const h of hooks) {
    if (h.event !== event || (h.matcher && !new RegExp(`^(?:${h.matcher})$`).test(tool))) continue;
    let text = '';
    let code: number | null = null;
    try {
      const r = await capture(() => {
        const child = spawn(h.command, [], { cwd, env: { ...childEnv(), DEEPCODE_PROJECT_DIR: cwd }, shell: process.env.DEEPCODE_SHELL?.trim() || true, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdin.on('error', () => undefined); // a hook need not read it
        child.stdin.end(JSON.stringify({ hook_event_name: event, cwd, ...data }));
        return child;
      }, { timeoutMs: h.timeoutMs, signal });
      if (r.cancelled) return answer;
      text = r.output.trim().slice(0, 10_000);
      code = r.code;
      if (r.timedOut) {
        if (event === 'PreToolUse') return { ...answer, block: `the hook "${h.command}" gave no answer in time` };
        answer.warnings.push(`hook "${h.command}" ran out of time`);
        continue;
      }
    } catch (e) {
      if (event === 'PreToolUse') return { ...answer, block: `the hook "${h.command}" could not be started (${(e as Error).message})` };
      answer.warnings.push(`hook "${h.command}" could not be started: ${(e as Error).message}`);
      continue;
    }
    if (code === 2) return { ...answer, block: text || `blocked by the hook "${h.command}"` };
    if (code !== 0) {
      answer.warnings.push(`hook "${h.command}" failed with exit code ${code}: ${text.split('\n')[0].slice(0, 200)}`);
      continue;
    }
    try {
      const j = JSON.parse(text) as { decision?: string; reason?: string; hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string } };
      const own = j.hookSpecificOutput;
      if (j.decision === 'block' || own?.permissionDecision === 'deny') return { ...answer, block: j.reason ?? own?.permissionDecisionReason ?? `blocked by the hook "${h.command}"` };
      text = own?.additionalContext ?? '';
    } catch {
      // plain text
    }
    if (text) answer.output += `${answer.output ? '\n' : ''}${text}`;
  }
  return answer;
}
