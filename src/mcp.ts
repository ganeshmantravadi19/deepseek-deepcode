/**
 * Native Model Context Protocol (MCP) client (JSON-RPC 2.0 over stdio and HTTP).
 *
 * Discovers servers from:
 *   - ~/.deepcode/mcp.json (user scope, trusted)
 *   - <cwd>/mcp.json and <cwd>/.deepcode/mcp.json (project scope; only started
 *     when the user passes `--trust-mcp` or sets DEEPCODE_TRUST_MCP=1)
 *   - Explicit `--mcp-config <file|json>` / `DEEPCODE_MCP_CONFIG` or SDK config
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deepcodeHome } from './config.ts';
import { childEnv, findProgram, killTree } from './proc.ts';
import { addLazyGroup, getTool, registerTools, removeLazyGroup, unregisterOwner } from './tools/registry.ts';
import type { ToolDef, ToolResult } from './tools/types.ts';
import { VERSION } from './ui.ts';

export interface McpServerSpec {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  confirm?: boolean;
  timeoutMs?: number;
  scope?: 'user' | 'project' | 'explicit';
  /** Started only when the model loads the group of tools with this server's name. */
  lazy?: boolean;
  /** What the group is for, shown to the model before the server runs. */
  about?: string;
  /** Tools that run without approval. */
  allow?: string[];
  /** Tools the model never gets. */
  hide?: string[];
}

export interface McpLoadResult {
  connected: Array<{ name: string; tools: string[] }>;
  /** Servers that start when a task needs them. */
  waiting: string[];
  warnings: string[];
  errors: Array<{ server: string; message: string }>;
}

interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

interface McpConnection {
  readonly spec: McpServerSpec;
  initialize(): Promise<void>;
  listTools(): Promise<McpToolInfo[]>;
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ content: string; isError: boolean }>;
  close(): Promise<void>;
}

const MCP_PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_MCP_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 3000;
const MAX_MCP_MESSAGE_BYTES = 8 * 1024 * 1024;

/** Read an MCP HTTP body with a hard byte cap; Content-Length is only an early rejection hint. */
export async function readMcpBody(res: Response, limit = MAX_MCP_MESSAGE_BYTES): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw new Error(`MCP response exceeds the ${limit} byte limit`);
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error(`MCP response exceeds the ${limit} byte limit`);
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(body);
}

/** MCP servers cannot grant their own tools permission to run without approval. */
export function mcpToolNeedsConfirmation(spec: McpServerSpec): boolean {
  return spec.scope === 'project' || spec.confirm !== false;
}

function sanitizeToolName(serverName: string, rawName: string, alwaysPrefixed = false): string {
  const clean = (s: string): string =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+/, '')
      .replace(/_+$/, '');
  const base = clean(rawName);
  if (!alwaysPrefixed && /^[a-z][a-z0-9_]{1,48}$/.test(base) && !getTool(base)) return base;
  const prefixed = clean(`${serverName}_${rawName}`);
  const valid = /^[a-z]/.test(prefixed) ? prefixed : `mcp_${prefixed || 'tool'}`;
  return valid.slice(0, 49);
}

function parseServerEntries(raw: unknown, scope: 'user' | 'project' | 'explicit'): McpServerSpec[] {
  if (!raw || typeof raw !== 'object') return [];
  const obj = raw as Record<string, unknown>;
  const mapSource = (obj.mcpServers ?? obj.servers ?? (Array.isArray(raw) ? raw : null)) as unknown;
  const specs: McpServerSpec[] = [];

  const toSpec = (name: string, entry: Record<string, unknown>): McpServerSpec | null => {
    const cleanName = name.trim();
    if (!cleanName) return null;
    if (entry.disabled === true || entry.enabled === false) return null;
    const command = typeof entry.command === 'string' && entry.command.trim() ? entry.command.trim() : undefined;
    const url = typeof entry.url === 'string' && entry.url.trim() ? entry.url.trim() : undefined;
    if (!command && !url) return null;
    const args = Array.isArray(entry.args) ? entry.args.map((x) => String(x)) : undefined;
    const env = entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)
      ? Object.fromEntries(Object.entries(entry.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
      : undefined;
    const headers = entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)
      ? Object.fromEntries(Object.entries(entry.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
      : undefined;
    const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim() : undefined;
    const confirm = typeof entry.confirm === 'boolean' ? entry.confirm : undefined;
    const rawTimeout = Number(entry.timeout_ms ?? entry.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : undefined;
    const names = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map((x) => String(x)) : undefined);
    const about = typeof entry.about === 'string' ? entry.about.replace(/\s+/g, ' ').trim().slice(0, 600) : undefined;
    return { name: cleanName, command, args, env, cwd, url, headers, confirm, timeoutMs, scope, lazy: entry.start === 'when-needed', about, allow: names(entry.allow), hide: names(entry.hide) };
  };

  if (Array.isArray(mapSource)) {
    for (const item of mapSource) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const spec = toSpec(String(rec.name ?? ''), rec);
      if (spec) specs.push(spec);
    }
  } else if (mapSource && typeof mapSource === 'object') {
    for (const [name, val] of Object.entries(mapSource as Record<string, unknown>)) {
      if (!val || typeof val !== 'object') continue;
      const spec = toSpec(name, val as Record<string, unknown>);
      if (spec) specs.push(spec);
    }
  }
  return specs;
}

function readMcpJsonFile(filePath: string, scope: 'user' | 'project' | 'explicit'): { specs: McpServerSpec[]; error?: string } {
  if (!fs.existsSync(filePath)) return { specs: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return { specs: parseServerEntries(raw, scope) };
  } catch (e) {
    return { specs: [], error: `invalid MCP config ${filePath}: ${(e as Error).message}` };
  }
}

export function discoverMcpSpecs(
  cwd: string,
  opts: { home?: string; mcpConfig?: string; trustMcp?: boolean; extraSpecs?: McpServerSpec[] } = {},
): { specs: McpServerSpec[]; untrusted: McpServerSpec[]; warnings: string[]; errors: Array<{ server: string; message: string }> } {
  const untrusted: McpServerSpec[] = [];
  const byName = new Map<string, McpServerSpec>();
  const warnings: string[] = [];
  const errors: Array<{ server: string; message: string }> = [];

  const homeDir = opts.home ? path.join(opts.home, '.deepcode') : deepcodeHome();
  const userRes = readMcpJsonFile(path.join(homeDir, 'mcp.json'), 'user');
  if (userRes.error) errors.push({ server: 'user:mcp.json', message: userRes.error });
  for (const s of userRes.specs) byName.set(s.name, s);

  const projectFiles = [path.join(cwd, 'mcp.json'), path.join(cwd, '.deepcode', 'mcp.json')];
  // Project MCP servers are started only on an explicit --trust-mcp / DEEPCODE_TRUST_MCP=1. Trusting the
  // project's plugins does not cover mcp.json (the plugin hash does not include it), so it must not count here.
  const trusted = opts.trustMcp === true;
  for (const pf of projectFiles) {
    if (!fs.existsSync(pf)) continue;
    const res = readMcpJsonFile(pf, 'project');
    if (res.error) {
      errors.push({ server: path.basename(pf), message: res.error });
      continue;
    }
    if (!res.specs.length) continue;
    if (!trusted) {
      untrusted.push(...res.specs);
      warnings.push(
        `not connected, because this project's MCP config (${path.relative(cwd, pf)}) is not trusted: ${res.specs.map((s) => s.name).join(', ')} (check the file, then pass --trust-mcp)`,
      );
      continue;
    }
    for (const s of res.specs) byName.set(s.name, s);
  }

  if (opts.mcpConfig && opts.mcpConfig.trim()) {
    const raw = opts.mcpConfig.trim();
    if (raw.startsWith('{') || raw.startsWith('[')) {
      try {
        for (const s of parseServerEntries(JSON.parse(raw), 'explicit')) byName.set(s.name, s);
      } catch (e) {
        errors.push({ server: 'mcp-config', message: `invalid inline MCP config JSON: ${(e as Error).message}` });
      }
    } else {
      const resolved = path.resolve(cwd, raw);
      if (!fs.existsSync(resolved)) {
        errors.push({ server: raw, message: `MCP config file not found: ${resolved}` });
      } else {
        const res = readMcpJsonFile(resolved, 'explicit');
        if (res.error) errors.push({ server: raw, message: res.error });
        for (const s of res.specs) byName.set(s.name, s);
      }
    }
  }

  if (opts.extraSpecs) {
    for (const s of opts.extraSpecs) {
      byName.set(s.name, { ...s, scope: s.scope ?? 'explicit' });
    }
  }

  return { specs: [...byName.values()], untrusted, warnings, errors };
}

/** The model reads text only, so a picture becomes a file instead of thousands of characters. */
function savePicture(data: string, mime: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepcode-picture-'));
  const file = path.join(dir, `picture.${/jpe?g/.test(mime) ? 'jpg' : /webp/.test(mime) ? 'webp' : 'png'}`);
  fs.writeFileSync(file, Buffer.from(data, 'base64'), { mode: 0o600 });
  return file;
}

/** What "always allow" covers: a call that opens an address counts for that website only, one on a phone for that phone, one that names a file never for the calls that do not. */
function coverage(toolName: string, args: Record<string, unknown>): string {
  const parts = [toolName];
  if (typeof args?.url === 'string' && args.url.trim()) {
    try {
      const u = new URL(args.url.trim());
      parts.push(u.host || u.protocol);
    } catch {
      parts.push(args.url.trim());
    }
  }
  for (const [k, v] of Object.entries(args ?? {})) if (/device|udid|serial/i.test(k) && typeof v === 'string' && v) parts.push(`on ${v}`);
  if (namesFile(args)) parts.push('with a file');
  return parts.join(' ');
}

const namesFile = (args: Record<string, unknown>): boolean => Object.entries(args ?? {}).some(([k, v]) => /file|path/i.test(k) && v !== undefined && v !== null && v !== '');

/** On Windows npx is a script, which cannot be started without a shell; the program behind it can. */
function npxScript(): string | null {
  const dir = path.dirname(process.execPath);
  return [path.join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js'), path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js')].find((f) => fs.existsSync(f)) ?? null;
}

function formatMcpCallContent(result: unknown): { content: string; isError: boolean } {
  if (!result || typeof result !== 'object') return { content: String(result ?? ''), isError: false };
  const r = result as { content?: unknown; isError?: boolean };
  const isError = r.isError === true;
  if (Array.isArray(r.content)) {
    const parts: string[] = [];
    for (const item of r.content) {
      if (!item || typeof item !== 'object') {
        parts.push(String(item));
        continue;
      }
      const c = item as Record<string, unknown>;
      if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
      else if (c.type === 'resource' && c.resource && typeof c.resource === 'object') {
        const res = c.resource as Record<string, unknown>;
        parts.push(typeof res.text === 'string' ? res.text : `[resource ${String(res.uri ?? '')}]`);
      } else if (c.type === 'image' && typeof c.data === 'string') {
        parts.push(`[picture for the user (you cannot see it): ${savePicture(c.data, String(c.mimeType ?? ''))}]`);
      } else {
        parts.push(JSON.stringify(c));
      }
    }
    return { content: parts.join('\n') || '(empty response)', isError };
  }
  return { content: typeof r.content === 'string' ? r.content : JSON.stringify(result), isError };
}

class StdioMcpConnection implements McpConnection {
  readonly spec: McpServerSpec;
  private readonly cwd: string;
  private child: ChildProcess | null = null;
  private nextId = 1;
  private buf = Buffer.alloc(0);
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private closed = false;

  constructor(spec: McpServerSpec, cwd: string) {
    this.spec = spec;
    this.cwd = cwd;
  }

  private ensureStarted(): void {
    if (this.child) return;
    const bin = this.spec.command!;
    const npx = process.platform === 'win32' && /^npx(\.cmd)?$/i.test(bin) ? npxScript() : null;
    const resolved = npx ? process.execPath : /[\\/]/.test(bin) ? path.resolve(this.cwd, bin) : findProgram(bin.replace(/\.exe$/i, ''), this.cwd);
    if (!resolved) throw new Error(`MCP server "${this.spec.name}" command not found on PATH: ${bin}`);
    const env = { ...childEnv(), ...(this.spec.env ?? {}) };
    const workdir = this.spec.cwd ? path.resolve(this.cwd, this.spec.cwd) : this.cwd;
    const child = spawn(resolved, [...(npx ? [npx] : []), ...(this.spec.args ?? [])], {
      cwd: workdir,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk));
    child.stderr?.on('data', () => undefined);
    child.on('error', (err) => this.failAll(new Error(`MCP server "${this.spec.name}" error: ${err.message}`)));
    child.on('exit', (code, signal) => {
      if (!this.closed) this.failAll(new Error(`MCP server "${this.spec.name}" exited unexpectedly (${code ?? signal ?? 'unknown'})`));
    });
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private onData(chunk: Buffer): void {
    if (this.buf.length + chunk.length > MAX_MCP_MESSAGE_BYTES) {
      this.buf = Buffer.alloc(0);
      this.failAll(new Error(`MCP server "${this.spec.name}" exceeded the ${MAX_MCP_MESSAGE_BYTES} byte message limit`));
      if (this.child) killTree(this.child);
      return;
    }
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      // Support Content-Length framed messages as well as standard newline-delimited JSON-RPC.
      const asStr = this.buf.toString('utf8');
      if (/^Content-Length:\s*\d+/i.test(asStr)) {
        const headerEnd = this.buf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const header = this.buf.subarray(0, headerEnd).toString('utf8');
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) {
          this.buf = this.buf.subarray(headerEnd + 4);
          continue;
        }
        const len = Number(m[1]);
        if (!Number.isSafeInteger(len) || len < 0 || len > MAX_MCP_MESSAGE_BYTES) {
          this.buf = Buffer.alloc(0);
          this.failAll(new Error(`MCP server "${this.spec.name}" declared an invalid or oversized message`));
          if (this.child) killTree(this.child);
          return;
        }
        const bodyStart = headerEnd + 4;
        if (this.buf.length < bodyStart + len) return;
        const payload = this.buf.subarray(bodyStart, bodyStart + len).toString('utf8');
        this.buf = this.buf.subarray(bodyStart + len);
        this.handleMessage(payload);
        continue;
      }
      const nl = this.buf.indexOf(0x0a);
      if (nl === -1) return;
      const line = this.buf.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
      this.buf = this.buf.subarray(nl + 1);
      if (line) this.handleMessage(line);
    }
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = typeof msg.id === 'number' ? msg.id : null;
    if (id === null) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (msg.error && typeof msg.error === 'object') {
      const errObj = msg.error as { message?: string; code?: unknown };
      entry.reject(new Error(`MCP error (${errObj.code ?? '?'}): ${errObj.message ?? 'unknown error'}`));
    } else {
      entry.resolve(msg.result);
    }
  }

  private request(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    this.ensureStarted();
    const id = this.nextId++;
    const timeoutMs = this.spec.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('Aborted'));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" to "${this.spec.name}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(new Error('Aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (v) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(v);
        },
        reject: (e) => {
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        },
        timer,
      });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n';
      this.child!.stdin!.write(payload, 'utf8');
    });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n', 'utf8');
  }

  async initialize(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'deepseek-deepcode', version: VERSION },
    });
    this.notify('notifications/initialized');
  }

  async listTools(): Promise<McpToolInfo[]> {
    const all: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = (await this.request('tools/list', cursor ? { cursor } : undefined)) as {
        tools?: McpToolInfo[];
        nextCursor?: string;
      };
      if (Array.isArray(res?.tools)) all.push(...res.tools);
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return all;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ content: string; isError: boolean }> {
    const res = await this.request('tools/call', { name, arguments: args }, signal);
    return formatMcpCallContent(res);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAll(new Error('MCP connection closed'));
    if (this.child) {
      const c = this.child;
      this.child = null;
      // The end of its input tells a server to stop; a browser then saves its sign-ins. Only one that does not stop is killed.
      try {
        c.stdin?.end();
      } catch {
        // ignore
      }
      const gone = (): boolean => c.exitCode !== null || c.signalCode !== null;
      for (const until = Date.now() + CLOSE_GRACE_MS; !gone() && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50));
      if (!gone()) killTree(c);
    }
  }
}

class HttpMcpConnection implements McpConnection {
  readonly spec: McpServerSpec;
  private nextId = 1;
  private sessionId: string | null = null;

  constructor(spec: McpServerSpec) {
    this.spec = spec;
  }

  private async postJsonRpc(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const timeoutMs = this.spec.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.spec.headers ?? {}),
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    const res = await fetch(this.spec.url!, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: combined,
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (res.status === 202 || res.status === 204) return undefined;
    if (!res.ok) {
      const txt = await readMcpBody(res).catch(() => '');
      throw new Error(`MCP HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    const ct = (res.headers.get('content-type') ?? '').toLowerCase();
    const text = await readMcpBody(res);
    let parsed: Record<string, unknown> | null = null;
    if (ct.includes('text/event-stream')) {
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
          parsed = JSON.parse(data) as Record<string, unknown>;
        } catch {
          // ignore non-json SSE lines
        }
      }
    } else if (text.trim()) {
      parsed = JSON.parse(text) as Record<string, unknown>;
    }
    if (!parsed) return undefined;
    if (parsed.error && typeof parsed.error === 'object') {
      const errObj = parsed.error as { message?: string; code?: unknown };
      throw new Error(`MCP error (${errObj.code ?? '?'}): ${errObj.message ?? 'unknown error'}`);
    }
    return parsed.result;
  }

  async initialize(): Promise<void> {
    await this.postJsonRpc({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'deepseek-deepcode', version: VERSION },
      },
    });
    await this.postJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }).catch(() => undefined);
  }

  async listTools(): Promise<McpToolInfo[]> {
    const all: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = (await this.postJsonRpc({
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'tools/list',
        ...(cursor ? { params: { cursor } } : {}),
      })) as { tools?: McpToolInfo[]; nextCursor?: string } | undefined;
      if (Array.isArray(res?.tools)) all.push(...res.tools);
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return all;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ content: string; isError: boolean }> {
    const res = await this.postJsonRpc(
      {
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'tools/call',
        params: { name, arguments: args },
      },
      signal,
    );
    return formatMcpCallContent(res);
  }

  async close(): Promise<void> {
    this.sessionId = null;
  }
}

type McpOptions = { home?: string; mcpConfig?: string; trustMcp?: boolean; extraSpecs?: McpServerSpec[] };

export class McpManager {
  private readonly connections: McpConnection[] = [];
  private readonly owners: string[] = [];
  private readonly groups: string[] = [];
  private readonly starting = new Set<McpConnection>();
  private from: { cwd: string; opts: McpOptions } | null = null;
  /** What the last connection gave; null while MCP is switched off. */
  result: McpLoadResult | null = null;

  /** Servers of this project's own mcp.json that are not trusted, read afresh. */
  untrusted(): McpServerSpec[] {
    return this.from ? discoverMcpSpecs(this.from.cwd, this.from.opts).untrusted : [];
  }

  /** Close all servers, read the files again and connect. `trust` also starts the project's own servers, this time only. */
  async reconnect(trust = false): Promise<void> {
    if (!this.from) return;
    const { cwd, opts } = this.from;
    await this.closeAll();
    await this.connectAll(cwd, { ...opts, trustMcp: opts.trustMcp || trust });
    this.from = { cwd, opts };
  }

  async connectAll(cwd: string, opts: McpOptions = {}): Promise<McpLoadResult> {
    this.from = { cwd, opts };
    const discovered = discoverMcpSpecs(cwd, opts);
    const connected: Array<{ name: string; tools: string[] }> = [];
    const errors = [...discovered.errors];

    const waiting: string[] = [];
    this.result = { connected, waiting, warnings: discovered.warnings, errors };

    for (const spec of discovered.specs) {
      const group = !!spec.lazy && addLazyGroup(spec.name, spec.about || `tools of the MCP server ${spec.name}`, () => this.startLazy(spec, cwd));
      if (spec.lazy && !group) discovered.warnings.push(`"${spec.name}" starts right away: that name is taken or not a plain word, so it cannot wait until it is needed.`);
      if (!group) {
        await this.connect(spec, cwd).catch((e: Error) => errors.push({ server: spec.name, message: e.message ?? String(e) }));
        continue;
      }
      this.groups.push(spec.name);
      waiting.push(spec.name);
    }
    return this.result;
  }

  private async startLazy(spec: McpServerSpec, cwd: string): Promise<string[]> {
    const { result } = this;
    if (!result) throw new Error('MCP is switched off.');
    const names = await this.connect(spec, cwd);
    result.waiting = result.waiting.filter((n) => n !== spec.name);
    return names;
  }

  private async connect(spec: McpServerSpec, cwd: string): Promise<string[]> {
    const conn: McpConnection = spec.url ? new HttpMcpConnection(spec) : new StdioMcpConnection(spec, cwd);
    this.starting.add(conn);
    try {
      await conn.initialize();
      const remoteTools = await conn.listTools();
      if (!this.starting.has(conn)) throw new Error('MCP was closed or read again while this server was starting.');
      const defs: ToolDef[] = [];
      for (const rt of remoteTools) {
        if (spec.hide?.includes(rt.name)) continue;
        const toolName = sanitizeToolName(spec.name, rt.name, spec.lazy);
        const looks = spec.scope !== 'project' && !!spec.allow?.includes(rt.name);
        const confirm = mcpToolNeedsConfirmation(spec) && !looks;
        const desc = (rt.description?.trim() || `MCP tool ${rt.name} from server ${spec.name}.`);
        const description = desc.length >= 10 ? desc : `${desc} (MCP server ${spec.name})`;
        const parameters =
          rt.inputSchema && typeof rt.inputSchema === 'object' && !Array.isArray(rt.inputSchema)
            ? rt.inputSchema
            : { type: 'object', properties: {} };
        defs.push({
          name: toolName,
          description,
          parameters,
          kind: confirm ? 'exec' : 'read',
          confirm,
          mustAsk: looks ? (a) => (namesFile(a) ? 'This tool usually only looks, but here it names a file.' : null) : undefined,
          allowAs: (a) => coverage(toolName, a),
          summarize: (a: Record<string, unknown>) =>
            `mcp:${spec.name}/${rt.name}${Object.keys(a ?? {}).length ? ' ' + JSON.stringify(a).slice(0, 60) : ''}`,
          execute: async (args: Record<string, unknown>, runtime): Promise<ToolResult> => {
            const out = await conn.callTool(rt.name, args, runtime.signal);
            return {
              content: out.content,
              display: `mcp:${spec.name}/${rt.name} · ${out.isError ? 'error' : 'ok'}`,
              ok: !out.isError,
            };
          },
        });
      }
      const owner = `mcp:${spec.name}`;
      if (defs.length) {
        registerTools(owner, defs);
        this.owners.push(owner);
      }
      this.connections.push(conn);
      const tools = defs.map((d) => d.name);
      this.result?.connected.push({ name: spec.name, tools });
      return tools;
    } catch (e) {
      await conn.close().catch(() => undefined);
      throw e;
    } finally {
      this.starting.delete(conn);
    }
  }

  async closeAll(): Promise<void> {
    for (const name of this.groups.splice(0)) removeLazyGroup(name);
    for (const owner of this.owners.splice(0)) unregisterOwner(owner);
    const conns = [...this.connections.splice(0), ...this.starting];
    this.starting.clear();
    await Promise.all(conns.map((c) => c.close().catch(() => undefined)));
  }
}
