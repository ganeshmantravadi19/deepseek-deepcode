/**
 * Zero-dependency OpenTelemetry (OTel) span recorder & OTLP/JSON exporter.
 *
 * - Generates W3C trace/span IDs (honoring incoming TRACEPARENT if set).
 * - Opportunistically bridges to `@opentelemetry/api` if installed in the host.
 * - Exports spans to `DEEPCODE_OTEL_FILE` (JSONL) and/or `DEEPCODE_OTEL_ENDPOINT`
 *   / `OTEL_EXPORTER_OTLP_ENDPOINT` (OTLP/HTTP JSON), and invokes `onSpan`.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { VERSION } from './ui.ts';

export type SpanAttributeValue = string | number | boolean;

export interface SpanData {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 'INTERNAL' | 'CLIENT';
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  attributes: Record<string, SpanAttributeValue>;
  status: {
    code: 'UNSET' | 'OK' | 'ERROR';
    message?: string;
  };
}

export interface TelemetryOptions {
  otelEndpoint?: string;
  otelFile?: string;
  onSpan?: (span: SpanData) => void;
  traceparent?: string;
}

interface OtelApiSpan {
  setAttribute?: (k: string, v: SpanAttributeValue) => void;
  setStatus?: (s: { code: number; message?: string }) => void;
  end?: () => void;
}

interface OtelApiTracer {
  startSpan?: (name: string, opts?: Record<string, unknown>) => OtelApiSpan;
}

interface OtelApiModule {
  trace?: {
    getTracer?: (name: string, version?: string) => OtelApiTracer;
  };
}

export interface ActiveSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 'INTERNAL' | 'CLIENT';
  startMs: number;
  startHr: bigint;
  attributes: Record<string, SpanAttributeValue>;
  otelSpan?: OtelApiSpan;
}

let cachedOtelTracer: OtelApiTracer | null | undefined;

async function loadOtelTracer(): Promise<OtelApiTracer | null> {
  if (cachedOtelTracer !== undefined) return cachedOtelTracer;
  try {
    const modName: string = '@opentelemetry/api';
    const mod = (await import(modName)) as OtelApiModule;
    cachedOtelTracer = mod.trace?.getTracer?.('deepseek-deepcode', VERSION) ?? null;
  } catch {
    cachedOtelTracer = null;
  }
  return cachedOtelTracer;
}

export function parseTraceparent(value: string | undefined): { traceId: string; parentSpanId: string } | null {
  if (!value) return null;
  const m = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i.exec(value.trim());
  if (!m) return null;
  if (/^0+$/.test(m[1]) || /^0+$/.test(m[2])) return null;
  return { traceId: m[1].toLowerCase(), parentSpanId: m[2].toLowerCase() };
}

function hexId(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function toUnixNano(ms: number): string {
  return (BigInt(Math.floor(ms)) * 1_000_000n).toString();
}

function toOtlpAttr(key: string, value: SpanAttributeValue): Record<string, unknown> {
  if (typeof value === 'string') return { key, value: { stringValue: value } };
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  if (Number.isInteger(value)) return { key, value: { intValue: String(value) } };
  return { key, value: { doubleValue: value } };
}

function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export class TelemetryTracer {
  readonly traceId: string;
  readonly rootParentSpanId?: string;
  private readonly otelEndpoint?: string;
  private readonly otelFile?: string;
  private readonly onSpan?: (span: SpanData) => void;
  private readonly completed: SpanData[] = [];
  private otelTracer: OtelApiTracer | null = null;

  constructor(opts: TelemetryOptions = {}) {
    const parsed = parseTraceparent(opts.traceparent ?? process.env.TRACEPARENT);
    this.traceId = parsed?.traceId ?? hexId(16);
    this.rootParentSpanId = parsed?.parentSpanId;
    this.otelEndpoint = opts.otelEndpoint?.trim() || undefined;
    this.otelFile = opts.otelFile?.trim() || undefined;
    this.onSpan = opts.onSpan;
    void loadOtelTracer().then((t) => {
      this.otelTracer = t;
    });
  }

  get spans(): readonly SpanData[] {
    return this.completed;
  }

  startSpan(
    name: string,
    attributes: Record<string, SpanAttributeValue | undefined> = {},
    parentSpanId?: string,
    kind: 'INTERNAL' | 'CLIENT' = 'INTERNAL',
  ): ActiveSpan {
    const cleanAttrs: Record<string, SpanAttributeValue> = {};
    for (const [k, v] of Object.entries(attributes)) {
      if (v !== undefined) cleanAttrs[k] = v;
    }
    const otelSpan = this.otelTracer?.startSpan?.(name, { attributes: cleanAttrs });
    return {
      traceId: this.traceId,
      spanId: hexId(8),
      parentSpanId: parentSpanId ?? this.rootParentSpanId,
      name,
      kind,
      startMs: Date.now(),
      startHr: process.hrtime.bigint(),
      attributes: cleanAttrs,
      otelSpan,
    };
  }

  endSpan(
    active: ActiveSpan,
    extraAttrs: Record<string, SpanAttributeValue | undefined> = {},
    errorMessage?: string,
  ): SpanData {
    for (const [k, v] of Object.entries(extraAttrs)) {
      if (v !== undefined) {
        active.attributes[k] = v;
        active.otelSpan?.setAttribute?.(k, v);
      }
    }
    const elapsedNs = process.hrtime.bigint() - active.startHr;
    const durationMs = Number(elapsedNs) / 1_000_000;
    const startNano = BigInt(Math.floor(active.startMs)) * 1_000_000n;
    const endNano = startNano + (elapsedNs > 0n ? elapsedNs : 0n);

    const status: SpanData['status'] = errorMessage
      ? { code: 'ERROR', message: errorMessage }
      : { code: 'OK' };

    if (active.otelSpan) {
      active.otelSpan.setStatus?.({ code: errorMessage ? 2 : 1, message: errorMessage });
      active.otelSpan.end?.();
    }

    const span: SpanData = {
      traceId: active.traceId,
      spanId: active.spanId,
      ...(active.parentSpanId ? { parentSpanId: active.parentSpanId } : {}),
      name: active.name,
      kind: active.kind,
      startTimeUnixNano: startNano.toString(),
      endTimeUnixNano: endNano > startNano ? endNano.toString() : toUnixNano(Date.now()),
      durationMs: Number(durationMs.toFixed(3)),
      attributes: { ...active.attributes },
      status,
    };

    this.completed.push(span);
    try {
      this.onSpan?.(span);
    } catch {
      // telemetry hooks must never break agent execution
    }
    if (this.otelFile) {
      try {
        fs.mkdirSync(path.dirname(path.resolve(this.otelFile)), { recursive: true });
        fs.appendFileSync(this.otelFile, JSON.stringify(span) + '\n', 'utf8');
      } catch {
        // best effort
      }
    }
    return span;
  }

  async flush(): Promise<void> {
    if (!this.otelEndpoint || this.completed.length === 0) return;
    const url = this.otelEndpoint.endsWith('/v1/traces')
      ? this.otelEndpoint
      : `${this.otelEndpoint.replace(/\/+$/, '')}/v1/traces`;
    const body = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              toOtlpAttr('service.name', 'deepseek-deepcode'),
              toOtlpAttr('service.version', VERSION),
            ],
          },
          scopeSpans: [
            {
              scope: { name: 'deepseek-deepcode', version: VERSION },
              spans: this.completed.map((s) => ({
                traceId: s.traceId,
                spanId: s.spanId,
                parentSpanId: s.parentSpanId ?? '',
                name: s.name,
                kind: s.kind === 'CLIENT' ? 3 : 1,
                startTimeUnixNano: s.startTimeUnixNano,
                endTimeUnixNano: s.endTimeUnixNano,
                attributes: Object.entries(s.attributes).map(([k, v]) => toOtlpAttr(k, v)),
                status: {
                  code: s.status.code === 'ERROR' ? 2 : s.status.code === 'OK' ? 1 : 0,
                  message: s.status.message ?? '',
                },
              })),
            },
          ],
        },
      ],
    };
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS),
    };
    try {
      await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // best-effort telemetry export
    }
  }
}
