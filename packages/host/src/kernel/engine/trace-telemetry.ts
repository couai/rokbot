import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight W3C-compatible trace/span collector with zero external OTel dependency.
 * Generates 32-hex `traceId` and 16-hex `spanId`, keeps a bounded in-memory ring buffer,
 * and optionally appends JSONL spans when `ROKBOT_OTEL_EXPORT_FILE` is set.
 */

export interface TraceSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startMs: number;
  endMs?: number;
  durationMs?: number;
  status: 'ok' | 'error' | 'in_progress';
  attributes: Record<string, string | number | boolean | undefined>;
}

const DEFAULT_MAX_SPANS = 500;

const TRACE_SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED_PRIVATE_KEY]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]'],
  [/\bBasic\s+[A-Za-z0-9+/=._-]+/gi, 'Basic [REDACTED]'],
  [/([?&](?:api_?key|key|access_token|token|secret)=)[^&\s#'"]+/gi, '$1[REDACTED]'],
  [/([a-z][a-z0-9+.-]*:\/\/)([^:/@\s]+(?::[^/@\s]*)?)@/gi, '$1[REDACTED]@'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_TOKEN]'],
  [/\b(?:sk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_TOKEN]'],
  [/\b(?:pk|sk)_(?:live|test)_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_TOKEN]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '[REDACTED_TOKEN]'],
  [/\bAIza[0-9A-Za-z_-]{12,}\b/g, '[REDACTED_TOKEN]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, '[REDACTED_TOKEN]'],
  [/\bAKIA[0-9A-Z]{12,}\b/g, '[REDACTED_TOKEN]'],
  [/\b(?:npm|hf)_[A-Za-z0-9]{12,}\b/g, '[REDACTED_TOKEN]'],
  [/\bglpat-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]'],
  [/\bib[kp]_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_TOKEN]'],
];

/** Redact credentials, auth headers, URL userinfo, query keys, and token prefixes from trace strings. */
export function redactTraceAttributeString(value: string): string {
  let out = value;
  for (const [re, replacement] of TRACE_SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

function redactSpanAttributes(
  attributes: Record<string, string | number | boolean | undefined>,
): void {
  for (const [key, val] of Object.entries(attributes)) {
    if (typeof val === 'string') {
      attributes[key] = redactTraceAttributeString(val);
    }
  }
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

export class SpanCollector {
  private readonly maxSpans: number;
  private readonly exportFile: string | null;
  private readonly completed: TraceSpan[] = [];

  constructor(opts: { maxSpans?: number; exportFile?: string | null } = {}) {
    this.maxSpans = Math.max(10, Math.min(5000, opts.maxSpans ?? DEFAULT_MAX_SPANS));
    const envFile = process.env.ROKBOT_OTEL_EXPORT_FILE?.trim();
    this.exportFile = opts.exportFile !== undefined ? opts.exportFile : (envFile || null);
  }

  startSpan(
    name: string,
    attributes: Record<string, string | number | boolean | undefined> = {},
    parent?: Pick<TraceSpan, 'traceId' | 'spanId'>,
  ): TraceSpan {
    return {
      traceId: parent?.traceId ?? randomHex(16),
      spanId: randomHex(8),
      ...(parent?.spanId ? { parentSpanId: parent.spanId } : {}),
      name,
      startMs: Date.now(),
      status: 'in_progress',
      attributes: { ...attributes },
    };
  }

  endSpan(
    span: TraceSpan,
    status: 'ok' | 'error' = 'ok',
    extraAttributes?: Record<string, string | number | boolean | undefined>,
  ): TraceSpan {
    const endMs = Date.now();
    span.endMs = endMs;
    span.durationMs = Math.max(0, endMs - span.startMs);
    span.status = status;
    if (extraAttributes) {
      Object.assign(span.attributes, extraAttributes);
    }
    redactSpanAttributes(span.attributes);
    this.completed.push(span);
    if (this.completed.length > this.maxSpans) {
      this.completed.splice(0, this.completed.length - this.maxSpans);
    }
    if (this.exportFile) {
      try {
        fs.mkdirSync(path.dirname(this.exportFile), { recursive: true });
        fs.appendFileSync(this.exportFile, `${JSON.stringify(span)}\n`, 'utf8');
      } catch {
        // best-effort export
      }
    }
    return span;
  }

  getRecentSpans(limit = 50, agentId?: string): TraceSpan[] {
    const cap = Math.max(1, Math.min(500, Math.floor(limit)));
    const filtered = agentId
      ? this.completed.filter((s) => s.attributes.agentId === agentId)
      : this.completed;
    return filtered.slice(-cap);
  }

  getTrace(traceId: string): TraceSpan[] {
    return this.completed.filter((s) => s.traceId === traceId);
  }

  clear(): void {
    this.completed.length = 0;
  }
}
