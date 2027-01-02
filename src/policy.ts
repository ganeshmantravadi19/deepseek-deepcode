/**
 * Granular approval policy for confirm tools (edits, shell, command allowlist).
 */
import path from 'node:path';
import type { ToolDef } from './tools/types.ts';

export interface ApprovalPolicy {
  /** Approve all confirm tools unless explicitly restricted by approveEdits/approveShell. */
  autoApprove: boolean;
  /** Explicitly allow (true) or require approval for (false) write-kind tools. */
  approveEdits?: boolean;
  /** Explicitly allow (true) or require approval for (false) shell/CLI exec tools. */
  approveShell?: boolean;
  /** Safe shell command prefixes allowed without interactive confirmation. */
  allowedCommands?: string[];
}

/** powershell never matches the list of allowed commands: its syntax is another one than tokenizeCommand knows. */
const SHELL_TOOLS = new Set(['run_command', 'powershell', 'cloud_cli', 'kubectl_cli']);

/**
 * Characters that enable command chaining, piping, redirection, subshells,
 * multiline injection, or Windows/POSIX variable & command substitution.
 */
// eslint-disable-next-line no-control-regex
const DANGEROUS_SHELL_RE = /[;&|><`$()\r\n\x00%!]/;

/** Parse DEEPCODE_ALLOWED_COMMANDS / --allowed-commands (JSON array or comma-separated list). */
export function parseAllowedCommands(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter(Boolean);
      }
    } catch {
      // fall through to comma-separated parsing
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Tokenize a single shell command into argv tokens without executing it.
 * Returns null if the command contains dangerous shell metacharacters,
 * unclosed quotes, or trailing escapes.
 */
export function tokenizeCommand(command: string): string[] | null {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (DANGEROUS_SHELL_RE.test(trimmed)) return null;

  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < trimmed.length && (trimmed[i + 1] === '"' || trimmed[i + 1] === '\\')) {
        cur += trimmed[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < trimmed.length && (trimmed[i + 1] === ' ' || trimmed[i + 1] === '"' || trimmed[i + 1] === "'")) {
      cur += trimmed[++i];
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }

  if (quote !== null) return null;
  if (hasToken) tokens.push(cur);
  return tokens.length ? tokens : null;
}

function tokenMatches(actual: string, pattern: string, isFirst: boolean): boolean {
  if (actual === pattern) return true;
  if (isFirst && !pattern.includes('/') && !pattern.includes('\\')) {
    // Allow pytest.exe to match "pytest" on Windows, but never "./pytest" or "pytest-evil".
    if (actual.includes('/') || actual.includes('\\')) return false;
    const normActual = path.win32.basename(actual).replace(/\.exe$/i, '').toLowerCase();
    const normPat = pattern.replace(/\.exe$/i, '').toLowerCase();
    return normActual === normPat && process.platform === 'win32';
  }
  return false;
}

/**
 * Return true iff `command` is a single safe command (no chaining, pipes,
 * redirection, subshells, or variable substitution) whose leading argv tokens
 * match one of `allowedCommands`.
 */
export function isCommandAllowed(command: string, allowedCommands: readonly string[]): boolean {
  if (!allowedCommands || allowedCommands.length === 0) return false;
  const cmdTokens = tokenizeCommand(command);
  if (!cmdTokens || cmdTokens.length === 0) return false;

  for (const rawPattern of allowedCommands) {
    const patTokens = tokenizeCommand(rawPattern);
    if (!patTokens || patTokens.length === 0) continue;
    if (cmdTokens.length < patTokens.length) continue;
    let matched = true;
    for (let i = 0; i < patTokens.length; i++) {
      if (!tokenMatches(cmdTokens[i], patTokens[i], i === 0)) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/** Extract a normalized command string for allowlist evaluation of shell/CLI tools. */
export function commandStringForTool(toolName: string, args: Record<string, unknown>): string | null {
  if (toolName === 'run_command') {
    return typeof args.command === 'string' ? args.command : null;
  }
  if (toolName === 'cloud_cli') {
    const provider = typeof args.provider === 'string' ? args.provider.trim() : '';
    const list = Array.isArray(args.args) ? args.args.map((x) => String(x)) : [];
    return provider ? [provider, ...list].join(' ') : null;
  }
  if (toolName === 'kubectl_cli') {
    const list = Array.isArray(args.args) ? args.args.map((x) => String(x)) : [];
    return ['kubectl', ...list].join(' ');
  }
  return null;
}

/**
 * Decide whether a tool call is automatically allowed by the active policy
 * or must ask the user / approval callback.
 */
export function evaluateApprovalPolicy(
  policy: ApprovalPolicy,
  def: ToolDef,
  args: Record<string, unknown>,
  sessionAllow?: ReadonlySet<string>,
): 'allow' | 'ask' {
  if (!def.confirm) return 'allow';
  if (sessionAllow?.has(def.allowAs?.(args) ?? def.name)) return 'allow';

  if (def.kind === 'write') {
    if (policy.approveEdits === true) return 'allow';
    if (policy.approveEdits === false) return 'ask';
  }

  if (SHELL_TOOLS.has(def.name)) {
    const cmdStr = commandStringForTool(def.name, args);
    if (cmdStr && policy.allowedCommands && policy.allowedCommands.length > 0 && isCommandAllowed(cmdStr, policy.allowedCommands)) {
      return 'allow';
    }
    if (policy.approveShell === true) return 'allow';
    if (policy.approveShell === false) return 'ask';
  }

  return policy.autoApprove ? 'allow' : 'ask';
}
