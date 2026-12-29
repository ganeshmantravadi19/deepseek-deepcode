/**
 * Small HTTP helpers shared by the domain tools (bio, patent, physics, math).
 */
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { ToolError } from './types.ts';
import { decodeAs } from '../cp1252.ts';

export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

export function mergedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
// ::ffff:0:0/96 is left out: BlockList already compares IPv4-mapped addresses with the IPv4 rules.
for (const [net, bits] of [['::', 127], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const) PRIVATE.addSubnet(net, bits, 'ipv6');

/** True for this computer, the local network, cloud metadata services and other addresses that are not on the public internet. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  return kind === 0 || PRIVATE.check(ip, kind === 6 ? 'ipv6' : 'ipv4');
}

/** Refuse an address that is not public: a web page could otherwise lead the model to local services without anyone approving it. */
async function assertPublic(url: URL): Promise<void> {
  if (process.env.DEEPCODE_ALLOW_PRIVATE_URLS === '1') return;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ToolError('Only http:// and https:// addresses can be opened.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let ips: string[];
  try {
    ips = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  } catch (e) {
    throw new ToolError(`Could not find the address of ${host}: ${(e as Error).message}`);
  }
  if (ips.some(isPrivateAddress)) {
    throw new ToolError(`${host} is on this computer or the local network. This tool opens only public addresses, because it runs without approval. Use run_command (for example curl), which the user approves, or ask the user to set DEEPCODE_ALLOW_PRIVATE_URLS=1.`);
  }
}

/** fetch for addresses chosen by the model: every step of a redirect is checked before it is opened. */
export async function publicFetch(url: string, init: RequestInit = {}): Promise<Response> {
  let target = new URL(url);
  for (let hop = 0; hop <= 5; hop++) {
    await assertPublic(target);
    const res = await fetch(target, { ...init, redirect: 'manual' });
    const next = [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get('location') : null;
    if (!next) {
      // A hand-followed redirect leaves the last address in `url` already.
      return res;
    }
    await res.body?.cancel().catch(() => undefined);
    target = new URL(next, target);
  }
  throw new ToolError(`Too many redirects from ${url}`);
}

/** The body as text, or an error when it is larger than `maxBytes`, so an endless answer cannot fill the memory. */
export async function readText(res: Response, maxBytes = 30_000_000): Promise<string> {
  if (!res.body) return '';
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > maxBytes) throw new ToolError(`The answer from ${res.url ? new URL(res.url).host : 'the server'} is larger than ${Math.round(maxBytes / 1e6)} MB.`);
    parts.push(part);
  }
  const charset = /charset=["']?([\w-]+)/i.exec(res.headers.get('content-type') ?? '')?.[1];
  const buf = Buffer.concat(parts);
  try {
    return decodeAs(charset ?? 'utf-8', buf);
  } catch {
    return new TextDecoder().decode(buf);
  }
}

export interface FetchOptions {
  /** The address comes from the model or a web page: allow only public ones. */
  publicOnly?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
  method?: string;
  body?: string;
}

async function request(url: string, opts: FetchOptions = {}): Promise<Response> {
  let res: Response;
  try {
    res = await (opts.publicOnly ? publicFetch : fetch)(url, {
      method: opts.method ?? 'GET',
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json, text/plain, */*', ...(opts.headers ?? {}) },
      body: opts.body,
      signal: mergedSignal(opts.signal, opts.timeoutMs ?? 20_000),
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError' || e instanceof ToolError) throw e;
    throw new ToolError(`Network error contacting ${new URL(url).host}: ${(e as Error).message}`);
  }
  return res;
}

export async function fetchText(url: string, opts: FetchOptions = {}): Promise<{ text: string; status: number; contentType: string; url: string }> {
  const res = await request(url, opts);
  const text = await readText(res);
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
