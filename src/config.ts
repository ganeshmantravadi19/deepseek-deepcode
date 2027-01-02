/**
 * Environment configuration. Deepcode needs only DEEPSEEK_API_KEY; everything
 * else has a default and can be overridden from the environment.
 */
import path from 'node:path';
import os from 'node:os';
import { parseAllowedCommands } from './policy.ts';

export interface Prices {
  /** USD per 1M input tokens (cache miss). */
  input: number;
  /** USD per 1M cached input tokens (cache hit). */
  cacheInput: number;
  /** USD per 1M output tokens (includes reasoning tokens). */
  output: number;
}

export type AutoCompact = 'summary' | 'drop' | 'off';

export interface Config {
  cwd: string;
  apiKey: string | undefined;
  apiUrl: string;
  model: string;
  thinking: 'enabled' | 'disabled';
  reasoningEffort: string;
  maxTokens: number;
  maxIterations: number;
  /** Prompt-token budget before older chat messages are compacted (task memory is kept separately). */
  contextTokens: number;
  /** At that size: let the model write a summary of the older messages, only drop them, or do nothing. */
  autoCompact: AutoCompact;
  /** Toolsets whose schemas are sent to the model (core is always included; "plugins" enables plugin tools). */
  toolsets: string[];
  /** The model runs on this computer: no key is needed and it costs nothing. */
  local?: boolean;
  /** Short prompt and few tools, for models of a few billion parameters (see small.ts). */
  smallModel?: boolean;
  /** Small-model mode with DEEPCODE_THINKING=check: think only when checking finished work and after a failed command. */
  thinkOnCheck?: boolean;
  prices: Prices;
  /** deepcode's own folder, ~/.deepcode. */
  home: string;
  /** Keep conversations for --resume. */
  saveSessions: boolean;
  historyFile: string;
  /** A request that receives no data for this long is treated as lost. */
  idleTimeoutMs?: number;
  /** The larger model that a local small model can hand over to, always after a question. Unset without a real key. */
  handover?: Config;
  /** Skip approval prompts for writes and shell commands (for scripts/tests). */
  autoApprove: boolean;
  /** Ask also for commands that only look. */
  askAlways: boolean;
  /** Explicitly allow or require approval for write-kind tools (edit_file, write_file, etc.). */
  approveEdits?: boolean;
  /** Explicitly allow or require approval for shell/CLI tools (run_command, cloud_cli, kubectl_cli). */
  approveShell?: boolean;
  /** Safe shell command prefixes allowed without interactive confirmation. */
  allowedCommands: string[];
  /** Optional USD budget cap per turn/run (DEEPCODE_MAX_BUDGET_USD). */
  maxBudgetUsd?: number;
  /** Optional MCP config file path or inline JSON (DEEPCODE_MCP_CONFIG). */
  mcpConfig?: string;
  /** Disable MCP server discovery/connection (DEEPCODE_NO_MCP=1). */
  noMcp: boolean;
  /** Connect the servers in project-local mcp.json files (DEEPCODE_TRUST_MCP=1). `plugins trust` does not cover them. */
  trustMcp: boolean;
  /** Optional OTLP HTTP endpoint for OpenTelemetry spans. */
  otelEndpoint?: string;
  /** Optional JSONL file path to append OpenTelemetry spans. */
  otelFile?: string;
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function posNum(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function boolOpt(value: string | undefined): boolean | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const v = value.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'no') return false;
  return undefined;
}

/** Parse DEEPCODE_TOOLSETS ("core,web,gpu" or "all") into a list; empty means the default. */
function parseToolsets(value: string | undefined): string[] {
  if (!value || !value.trim()) return ['core', 'plugins'];
  const names = value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return names.length ? names : ['core', 'plugins'];
}

/** deepcode's own folder: history, user plugins, user instructions and trusted projects. */
export function deepcodeHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DEEPCODE_HOME?.trim() ? path.resolve(env.DEEPCODE_HOME.trim()) : path.join(os.homedir(), '.deepcode');
}

function isLocal(url: string): boolean {
  try {
    return /^((.+\.)?localhost\.?|127(\.\d+){3}|\[::1\])$/.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Config {
  const home = deepcodeHome(env);
  const apiUrl = env.DEEPCODE_API_URL?.trim() || env.DEEPSEEK_API_URL?.trim() || 'https://api.deepseek.com/chat/completions';
  // One of the names of DeepSeek's own API at a local address is a proxy to DeepSeek, not a model on this computer.
  const proxy = /^deepseek-(flash|pro|chat|reasoner)$/.test(env.DEEPCODE_MODEL?.trim() || 'deepseek-flash');
  const local = isLocal(apiUrl) && !proxy;
  const small = env.DEEPCODE_SMALL_MODEL?.trim();
  const smallModel = small ? small !== '0' : local;
  let handover: Config | undefined;
  if (local && smallModel && env.DEEPCODE_HANDOVER?.trim() !== '0' && env.DEEPSEEK_API_KEY?.trim() && !isPlaceholderKey(env.DEEPSEEK_API_KEY)) {
    // The settings of this session are for the small model, so the larger one starts from the defaults.
    const { DEEPCODE_HANDOVER_URL: url, DEEPCODE_HANDOVER_MODEL: model, DEEPSEEK_API_KEY, DEEPCODE_HOME, DEEPCODE_TIMEOUT } = env;
    handover = loadConfig({ DEEPSEEK_API_KEY, DEEPCODE_HOME, DEEPCODE_TIMEOUT, DEEPCODE_API_URL: url, DEEPCODE_MODEL: model, DEEPCODE_SMALL_MODEL: '0' }, cwd);
  }
  return {
    cwd,
    handover,
    // A server on this computer needs no key, and does not get the real one.
    apiKey: local ? 'local' : env.DEEPSEEK_API_KEY?.trim() || undefined,
    apiUrl,
    local,
    smallModel,
    thinkOnCheck: smallModel && local && env.DEEPCODE_THINKING?.trim() === 'check',
    model: env.DEEPCODE_MODEL?.trim() || 'deepseek-flash',
    // Thinking makes a small local model many times slower, so there it is off unless asked for.
    thinking: (env.DEEPCODE_THINKING?.trim().replace(/^check$/, '') || (smallModel ? 'disabled' : 'enabled')) === 'disabled' ? 'disabled' : 'enabled',
    reasoningEffort: env.DEEPCODE_REASONING_EFFORT?.trim() || 'low',
    maxTokens: Math.max(256, Math.floor(num(env.DEEPCODE_MAX_TOKENS, 16000))),
    maxIterations: Math.max(1, Math.floor(num(env.DEEPCODE_MAX_ITERATIONS, 30))),
    contextTokens: Math.max(4000, Math.floor(num(env.DEEPCODE_CONTEXT_TOKENS, 64000))),
    autoCompact: (['summary', 'drop', 'off'] as const).find((m) => m === env.DEEPCODE_AUTO_COMPACT?.trim().toLowerCase()) ?? (smallModel ? 'drop' : 'summary'),
    toolsets: smallModel && !env.DEEPCODE_TOOLSETS?.trim() ? ['core'] : parseToolsets(env.DEEPCODE_TOOLSETS),
    prices: {
      input: num(env.DEEPCODE_PRICE_INPUT, local ? 0 : 0.28),
      cacheInput: num(env.DEEPCODE_PRICE_CACHE_INPUT, local ? 0 : 0.028),
      output: num(env.DEEPCODE_PRICE_OUTPUT, local ? 0 : 0.42),
    },
    home,
    saveSessions: env.DEEPCODE_NO_SESSIONS !== '1',
    historyFile: path.join(home, 'history.jsonl'),
    idleTimeoutMs: Math.max(5, num(env.DEEPCODE_TIMEOUT, 120)) * 1000,
    askAlways: env.DEEPCODE_ASK_ALWAYS === '1',
    autoApprove: env.DEEPCODE_AUTO_APPROVE === '1' || env.DEEPCODE_AUTO_APPROVE === 'true',
    approveEdits: boolOpt(env.DEEPCODE_APPROVE_EDITS),
    approveShell: boolOpt(env.DEEPCODE_APPROVE_SHELL),
    allowedCommands: parseAllowedCommands(env.DEEPCODE_ALLOWED_COMMANDS),
    maxBudgetUsd: posNum(env.DEEPCODE_MAX_BUDGET_USD),
    mcpConfig: env.DEEPCODE_MCP_CONFIG?.trim() || undefined,
    noMcp: env.DEEPCODE_NO_MCP === '1' || env.DEEPCODE_NO_MCP === 'true',
    trustMcp: env.DEEPCODE_TRUST_MCP === '1' || env.DEEPCODE_TRUST_MCP === 'true',
    otelEndpoint: env.DEEPCODE_OTEL_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || undefined,
    otelFile: env.DEEPCODE_OTEL_FILE?.trim() || undefined,
  };
}

/** Example text such as "your-api-key-here", copied from a guide and never replaced. */
export function isPlaceholderKey(key: string | undefined): boolean {
  return !!key && /your.*key|key.*here|\bhere$|x{4,}|placeholder|change-?me/i.test(key);
}

export function keySetupHint(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32'
    ? 'To save your key for good, run in PowerShell: [Environment]::SetEnvironmentVariable("DEEPSEEK_API_KEY", "<your key>", "User"), then open a new terminal.'
    : 'Set your key with: export DEEPSEEK_API_KEY="<your key>" (add the line to your shell profile to keep it).';
}
