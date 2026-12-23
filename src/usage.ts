/**
 * Token accounting and cost estimation for DeepSeek usage reports.
 */
import type { Prices } from './config.ts';

export interface Usage {
  prompt: number;
  completion: number;
  reasoning: number;
  cacheHit: number;
  cacheMiss: number;
}

export function emptyUsage(): Usage {
  return { prompt: 0, completion: 0, reasoning: 0, cacheHit: 0, cacheMiss: 0 };
}

export function addUsage(a: Usage, b: Partial<Usage>): Usage {
  return {
    prompt: a.prompt + (b.prompt ?? 0),
    completion: a.completion + (b.completion ?? 0),
    reasoning: a.reasoning + (b.reasoning ?? 0),
    cacheHit: a.cacheHit + (b.cacheHit ?? 0),
    cacheMiss: a.cacheMiss + (b.cacheMiss ?? 0),
  };
}

export function totalTokens(u: Usage): number {
  return u.prompt + u.completion;
}

/**
 * Parse the `usage` object from a DeepSeek/OpenAI-compatible response.
 * DeepSeek reports prompt_cache_hit_tokens / prompt_cache_miss_tokens and
 * completion_tokens_details.reasoning_tokens.
 */
export function parseUsage(raw: unknown): Partial<Usage> {
  if (!raw || typeof raw !== 'object') return {};
  const u = raw as Record<string, unknown>;
  const prompt = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0;
  const completion = typeof u.completion_tokens === 'number' ? u.completion_tokens : 0;
  let cacheHit = typeof u.prompt_cache_hit_tokens === 'number' ? u.prompt_cache_hit_tokens : 0;
  let cacheMiss = typeof u.prompt_cache_miss_tokens === 'number' ? u.prompt_cache_miss_tokens : 0;
  const pcd = u.prompt_tokens_details;
  if (pcd && typeof pcd === 'object') {
    const hit = (pcd as Record<string, unknown>).cached_tokens;
    if (typeof hit === 'number' && cacheHit === 0) cacheHit = hit;
  }
  if (cacheHit === 0 && cacheMiss === 0) cacheMiss = prompt;
  else if (cacheMiss === 0) cacheMiss = Math.max(0, prompt - cacheHit);
  let reasoning = 0;
  const ctd = u.completion_tokens_details;
  if (ctd && typeof ctd === 'object') {
    const r = (ctd as Record<string, unknown>).reasoning_tokens;
    if (typeof r === 'number') reasoning = r;
  }
  if (typeof u.reasoning_tokens === 'number') reasoning = u.reasoning_tokens;
  return { prompt, completion, reasoning, cacheHit, cacheMiss };
}

export function costOf(u: Usage, prices: Prices): number {
  return (u.cacheMiss * prices.input + u.cacheHit * prices.cacheInput + u.completion * prices.output) / 1_000_000;
}

export function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 100_000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  if (n < 1_000_000) return Math.round(n / 1000) + 'k';
  return (n / 1_000_000).toFixed(2).replace(/\.?0+$/, '') + 'M';
}

export function fmtCost(usd: number): string {
  if (usd === 0) return '$0.0000';
  if (usd < 0.01) return '$' + usd.toFixed(4);
  if (usd < 1) return '$' + usd.toFixed(3);
  return '$' + usd.toFixed(2);
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s % 60)}s`;
}
