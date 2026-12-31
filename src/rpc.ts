/**
 * Bidirectional NDJSON stdio JSON-RPC bridge (`--rpc-stdio`).
 *
 * Lets a host (such as the Python SDK) drive the Node CLI with:
 *   - Native Python tool callbacks (`tools=[my_func]`)
 *   - Interactive approval callbacks (`on_approval=lambda tool, args: ...`)
 *   - Early cancellation (`{"type": "cancel"}`)
 * while receiving real-time `--stream-json` NDJSON events on stdout.
 */
import type { ApprovalDecision, ApprovalRequest } from './agent.ts';
import type { McpServerSpec } from './mcp.ts';
import type { ApprovalPolicy } from './policy.ts';
import { registerTools, unregisterOwner } from './tools/registry.ts';
import type { ToolDef, ToolResult } from './tools/types.ts';

export interface RemoteToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  confirm?: boolean;
  kind?: 'read' | 'write' | 'exec' | 'memory';
}

export interface RpcStartMessage {
  type: 'start';
  prompt: string;
  tools?: RemoteToolSpec[];
  mcp_servers?: McpServerSpec[];
  policy?: Partial<ApprovalPolicy>;
  max_budget_usd?: number;
  has_approval_callback?: boolean;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

export class RpcBridge {
  private readonly stdin: NodeJS.ReadableStream;
  private readonly stdout: NodeJS.WritableStream;
  private buf = '';
  private nextId = 1;
  private startResolve: ((msg: RpcStartMessage) => void) | null = null;
  private startReject: ((err: Error) => void) | null = null;
  private startMsg: RpcStartMessage | null = null;
  private readonly pending = new Map<string, PendingRpc>();
  private cancelHandler: (() => void) | null = null;
  private hasApprovalCallback = false;
  private registered = false;
  private closed = false;

  constructor(stdin: NodeJS.ReadableStream = process.stdin, stdout: NodeJS.WritableStream = process.stdout) {
    this.stdin = stdin;
    this.stdout = stdout;
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', this.onData);
    this.stdin.on('end', this.onEnd);
    this.stdin.on('error', this.onError);
  }

  get approvalEnabled(): boolean {
    return this.hasApprovalCallback;
  }

  onCancel(fn: () => void): void {
    this.cancelHandler = fn;
  }

  private readonly onData = (chunk: string): void => {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, nl).replace(/\r$/, '').trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this.handleLine(line);
    }
  };

  private readonly onEnd = (): void => {
    if (this.buf.trim()) {
      this.handleLine(this.buf.trim());
      this.buf = '';
    }
    if (this.startReject) {
      const r = this.startReject;
      this.startResolve = null;
      this.startReject = null;
      r(new Error('RPC stdin closed before start message arrived.'));
    }
    this.failPending(new Error('RPC stdin closed while awaiting response.'));
  };

  private readonly onError = (err: Error): void => {
    if (this.startReject) {
      const r = this.startReject;
      this.startResolve = null;
      this.startReject = null;
      r(err);
    }
    this.failPending(err);
  };

  private failPending(err: Error): void {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.type === 'start') {
      const start = msg as unknown as RpcStartMessage;
      this.hasApprovalCallback = start.has_approval_callback === true;
      this.startMsg = start;
      if (this.startResolve) {
        const r = this.startResolve;
        this.startResolve = null;
        this.startReject = null;
        r(start);
      }
      return;
    }
    if (msg.type === 'cancel') {
      this.cancelHandler?.();
      return;
    }
    if (msg.type === 'rpc_response' && typeof msg.id === 'string') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (typeof msg.error === 'string' && msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.result);
    }
  }

  waitForStart(): Promise<RpcStartMessage> {
    if (this.startMsg) return Promise.resolve(this.startMsg);
    return new Promise((resolve, reject) => {
      this.startResolve = resolve;
      this.startReject = reject;
    });
  }

  private callHost(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('RPC bridge is closed.'));
    const id = `rpc_${this.nextId++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.stdout.write(JSON.stringify({ type: 'rpc_request', id, method, params }) + '\n');
    });
  }

  registerRemoteTools(specs: RemoteToolSpec[]): string[] {
    if (!specs.length) return [];
    const defs: ToolDef[] = specs.map((spec) => ({
      name: spec.name,
      description: spec.description && spec.description.trim().length >= 10 ? spec.description.trim() : `${spec.name} (Python callback tool)`,
      parameters: spec.parameters && typeof spec.parameters === 'object' ? spec.parameters : { type: 'object', properties: {} },
      kind: spec.kind ?? (spec.confirm ? 'exec' : 'read'),
      confirm: spec.confirm === true,
      summarize: (args: Record<string, unknown>) => `${spec.name}${Object.keys(args ?? {}).length ? ' ' + JSON.stringify(args).slice(0, 60) : ''}`,
      execute: async (args: Record<string, unknown>): Promise<ToolResult> => {
        try {
          const res = (await this.callHost('tool_call', { name: spec.name, arguments: args })) as {
            content?: unknown;
            display?: string;
            ok?: boolean;
          };
          const content = typeof res?.content === 'string' ? res.content : JSON.stringify(res?.content ?? '');
          return {
            content,
            display: res?.display ?? `${spec.name} · ${res?.ok === false ? 'error' : 'ok'}`,
            ok: res?.ok !== false,
          };
        } catch (e) {
          const msg = (e as Error).message ?? String(e);
          return { content: `Error: ${msg}`, display: `${spec.name} failed`, ok: false };
        }
      },
    }));
    this.registered = true;
    return registerTools('rpc_tools', defs);
  }

  async approve(req: ApprovalRequest): Promise<ApprovalDecision> {
    const res = (await this.callHost('approve', {
      tool: req.def.name,
      arguments: req.args,
      summary: req.summary,
      preview: req.preview,
    })) as { decision?: string; text?: string } | boolean | null;
    if (res === true) return { type: 'yes' };
    if (!res || typeof res !== 'object') return { type: 'no' };
    const dec = String(res.decision ?? 'no').toLowerCase();
    if (dec === 'yes' || dec === 'allow' || dec === 'true') return { type: 'yes' };
    if (dec === 'always') return { type: 'always' };
    if (dec === 'feedback' && typeof res.text === 'string' && res.text.trim()) {
      return { type: 'feedback', text: res.text.trim() };
    }
    return { type: 'no' };
  }

  close(): void {
    this.closed = true;
    if (this.registered) {
      unregisterOwner('rpc_tools');
      this.registered = false;
    }
    this.stdin.off('data', this.onData);
    this.stdin.off('end', this.onEnd);
    this.stdin.off('error', this.onError);
    (this.stdin as NodeJS.ReadableStream & { pause: () => unknown }).pause();
    (this.stdin as unknown as { unref?: () => void }).unref?.();
    this.failPending(new Error('RPC bridge closed.'));
  }
}
