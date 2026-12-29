/**
 * Environment configuration. Deepcode needs only DEEPSEEK_API_KEY; everything
 * else has a default and can be overridden from the environment.
 */
import path from 'node:path';
import os from 'node:os';

export interface Prices {
  /** USD per 1M input tokens (cache miss). */
  input: number;
  /** USD per 1M cached input tokens (cache hit). */
  cacheInput: number;
  /** USD per 1M output tokens (includes reasoning tokens). */
  output: number;
}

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
  /** Toolsets whose schemas are sent to the model (core is always included; "plugins" enables plugin tools). */
  toolsets: string[];
  /** The model runs on this computer: no key is needed and it costs nothing. */
  local?: boolean;
  /** Short prompt and few tools, for models of a few billion parameters (see small.ts). */
  smallModel?: boolean;
  /** Small-model mode with DEEPCODE_THINKING=check: think only when checking finished work and after a failed command. */
  thinkOnCheck?: boolean;
  prices: Prices;
  historyFile: string;
  /** A request that receives no data for this long is treated as lost. */
  idleTimeoutMs?: number;
  /** Skip approval prompts for writes and shell commands (for scripts/tests). */
  autoApprove: boolean;
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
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
  return {
    cwd,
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
    toolsets: smallModel && !env.DEEPCODE_TOOLSETS?.trim() ? ['core'] : parseToolsets(env.DEEPCODE_TOOLSETS),
    prices: {
      input: num(env.DEEPCODE_PRICE_INPUT, local ? 0 : 0.28),
      cacheInput: num(env.DEEPCODE_PRICE_CACHE_INPUT, local ? 0 : 0.028),
      output: num(env.DEEPCODE_PRICE_OUTPUT, local ? 0 : 0.42),
    },
    historyFile: path.join(home, 'history.jsonl'),
    idleTimeoutMs: Math.max(5, num(env.DEEPCODE_TIMEOUT, 120)) * 1000,
    autoApprove: env.DEEPCODE_AUTO_APPROVE === '1' || env.DEEPCODE_AUTO_APPROVE === 'true',
  };
}
