/**
 * Small HTTP helpers shared by the domain tools (bio, patent, physics, math).
 */
import { ToolError } from './types.ts';

export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

export function mergedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export interface FetchOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
  method?: string;
  body?: string;
}

async function request(url: string, opts: FetchOptions = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json, text/plain, */*', ...(opts.headers ?? {}) },
      body: opts.body,
      signal: mergedSignal(opts.signal, opts.timeoutMs ?? 20_000),
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ToolError(`Network error contacting ${new URL(url).host}: ${(e as Error).message}`);
  }
  return res;
}

export async function fetchText(url: string, opts: FetchOptions = {}): Promise<{ text: string; status: number; contentType: string; url: string }> {
  const res = await request(url, opts);
  const text = await res.text();
  if (!res.ok) {
    throw new ToolError(`HTTP ${res.status} from ${new URL(url).host}: ${text.replace(/\s+/g, ' ').slice(0, 220)}`);
  }
  return { text, status: res.status, contentType: res.headers.get('content-type') ?? '', url: res.url || url };
}

export async function fetchJson<T = unknown>(url: string, opts: FetchOptions = {}): Promise<T> {
  const { text, status } = await fetchText(url, { ...opts, headers: { Accept: 'application/json', ...(opts.headers ?? {}) } });
  if (status === 204 || text.trim() === '') return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ToolError(`Expected JSON from ${new URL(url).host} but got: ${text.slice(0, 160)}`);
  }
}

export function trimSnippet(s: string | undefined | null, max = 400): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}
