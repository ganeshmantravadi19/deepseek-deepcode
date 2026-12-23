/**
 * DeepSeek Chat Completions client over native fetch: streaming SSE, tool-call
 * deltas, reasoning_content (thinking), usage accounting, retries on transient
 * failures, and graceful fallback when optional request fields are rejected.
 */
import { parseUsage, type Usage } from './usage.ts';

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: ChatRole;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  /** DeepSeek thinking trace for this assistant message (kept within a tool-call turn, stripped between turns). */
  reasoning_content?: string;
}

export interface ToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatResult {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: Partial<Usage>;
}

export interface StreamCallbacks {
  onReasoningDelta?: (text: string) => void;
  onContentDelta?: (text: string) => void;
}

export interface StreamRequest {
  apiUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  thinking: boolean;
  reasoningEffort?: string;
  maxTokens: number;
  signal?: AbortSignal;
  onDelta?: StreamCallbacks;
  /** Injection point for tests. */
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
}

export class LlmError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  constructor(message: string, status: number | null, retryable: boolean) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
    this.retryable = retryable;
  }
}

export function isAbortError(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError';
}

function abortError(): Error {
  const e = new Error('Aborted');
  e.name = 'AbortError';
  return e;
}

interface BodyFlags {
  streamOptions: boolean;
  reasoningContent: boolean;
  reasoningEffort: boolean;
  thinkingParam: boolean;
}

function serializeMessages(messages: ChatMessage[], keepReasoning: boolean): Record<string, unknown>[] {
  return messages.map((m) => {
    const out: Record<string, unknown> = { role: m.role, content: m.content };
    if (m.role === 'assistant') {
      if (m.tool_calls && m.tool_calls.length) out.tool_calls = m.tool_calls;
      if (keepReasoning && m.reasoning_content) out.reasoning_content = m.reasoning_content;
    }
    if (m.role === 'tool' && m.tool_call_id) out.tool_call_id = m.tool_call_id;
    return out;
  });
}

function buildBody(req: StreamRequest, flags: BodyFlags): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    messages: serializeMessages(req.messages, req.thinking && flags.reasoningContent),
    stream: true,
    max_tokens: req.maxTokens,
  };
  if (flags.streamOptions) body.stream_options = { include_usage: true };
  if (req.tools && req.tools.length) {
    body.tools = req.tools;
    body.tool_choice = 'auto';
  }
  if (flags.thinkingParam) body.thinking = { type: req.thinking ? 'enabled' : 'disabled' };
  if (req.thinking && flags.reasoningEffort && req.reasoningEffort) body.reasoning_effort = req.reasoningEffort;
  return body;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function errorMessageFromBody(status: number, raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    const msg =
      typeof parsed.error === 'string'
        ? parsed.error
        : parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string'
          ? parsed.error.message
          : typeof parsed.message === 'string'
            ? parsed.message
            : '';
    if (msg) return msg;
  } catch {
    // fall through
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 300) : `HTTP ${status}`;
}

interface ToolAcc {
  id: string;
  name: string;
  args: string;
}

async function streamOnce(req: StreamRequest, flags: BodyFlags, fetchImpl: typeof fetch): Promise<ChatResult> {
  let response: Response;
  try {
    response = await fetchImpl(req.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${req.apiKey}`,
      },
      body: JSON.stringify(buildBody(req, flags)),
      signal: req.signal,
    });
  } catch (err) {
    if (isAbortError(err)) throw err;
    throw new LlmError(`Could not reach the DeepSeek API (${(err as Error).message ?? 'network error'}).`, null, true);
  }

  if (!response.ok) {
    const raw = await response.text().catch(() => '');
    const msg = errorMessageFromBody(response.status, raw);
    const retryable = response.status === 429 || response.status >= 500;
    throw new LlmError(`DeepSeek API error ${response.status}: ${msg}`, response.status, retryable);
  }

  const result: ChatResult = { content: '', reasoning: '', toolCalls: [], finishReason: null, usage: {} };
  if (!response.body) return result;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const toolAccs = new Map<number, ToolAcc>();

  const handleLine = (line: string): void => {
    const trimmed = line.replace(/\r$/, '');
    if (!trimmed || trimmed.startsWith(':') || trimmed.startsWith('event:')) return;
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let chunk: unknown;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return; // ignore malformed keep-alives
    }
    const c = chunk as {
      usage?: unknown;
      choices?: Array<{ delta?: Record<string, unknown>; finish_reason?: string | null; message?: Record<string, unknown> }>;
    };
    if (c.usage) result.usage = parseUsage(c.usage);
    if (!Array.isArray(c.choices) || c.choices.length === 0) return;
    const choice = c.choices[0];
    const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>;

    const rDelta =
      typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string'
          ? delta.reasoning
          : '';
    if (rDelta) {
      result.reasoning += rDelta;
      req.onDelta?.onReasoningDelta?.(rDelta);
    }
    if (typeof delta.content === 'string' && delta.content) {
      result.content += delta.content;
      req.onDelta?.onContentDelta?.(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const raw of delta.tool_calls as Array<Record<string, unknown>>) {
        const idx = typeof raw.index === 'number' ? raw.index : 0;
        const acc = toolAccs.get(idx) ?? { id: '', name: '', args: '' };
        if (typeof raw.id === 'string' && raw.id) acc.id = raw.id;
        const fn = raw.function as Record<string, unknown> | undefined;
        if (fn) {
          if (typeof fn.name === 'string' && fn.name) {
            if (acc.name === fn.name) {
              // repeat of the full name
            } else if (fn.name.startsWith(acc.name)) acc.name = fn.name;
            else acc.name += fn.name;
          }
          if (typeof fn.arguments === 'string') acc.args += fn.arguments;
          else if (fn.arguments && typeof fn.arguments === 'object') acc.args += JSON.stringify(fn.arguments);
        }
        toolAccs.set(idx, acc);
      }
    }
    if (typeof choice.finish_reason === 'string') result.finishReason = choice.finish_reason;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        handleLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) handleLine(line);
    }
  } catch (err) {
    if (isAbortError(err)) throw err;
    throw new LlmError(`The connection to the DeepSeek API was interrupted (${(err as Error).message ?? 'stream error'}).`, null, true);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const indexes = [...toolAccs.keys()].sort((a, b) => a - b);
  result.toolCalls = indexes.map((idx) => {
    const acc = toolAccs.get(idx)!;
    return {
      id: acc.id || `call_${idx}_${Date.now().toString(36)}`,
      type: 'function' as const,
      function: { name: acc.name, arguments: acc.args || '{}' },
    };
  });
  return result;
}

/**
 * Stream one assistant response. Retries transient failures (429/5xx/network)
 * before any output has been delivered; callers must not retry after partial
 * deltas were emitted.
 */
export async function streamChat(req: StreamRequest): Promise<ChatResult> {
  const fetchImpl = req.fetchImpl ?? fetch;
  const flags: BodyFlags = { streamOptions: true, reasoningContent: true, reasoningEffort: true, thinkingParam: true };
  const maxAttempts = 3;
  const baseDelay = req.retryDelayMs ?? 800;
  let attempt = 0;
  let paramRetries = 0;

  for (;;) {
    try {
      return await streamOnce(req, flags, fetchImpl);
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (!(err instanceof LlmError)) throw err;

      // Graceful degradation for optional request fields rejected with 400.
      if (err.status === 400 && paramRetries < 4) {
        const lower = err.message.toLowerCase();
        let changed = false;
        if (flags.streamOptions && lower.includes('stream_options')) {
          flags.streamOptions = false;
          changed = true;
        } else if (flags.reasoningContent && lower.includes('reasoning_content')) {
          flags.reasoningContent = false;
          changed = true;
        } else if (flags.reasoningEffort && lower.includes('reasoning_effort')) {
          flags.reasoningEffort = false;
          changed = true;
        } else if (flags.thinkingParam && lower.includes('thinking')) {
          flags.thinkingParam = false;
          changed = true;
        }
        if (changed) {
          paramRetries++;
          continue;
        }
      }

      attempt++;
      if (!err.retryable || attempt >= maxAttempts) throw err;
      await sleep(baseDelay * attempt, req.signal);
    }
  }
}
