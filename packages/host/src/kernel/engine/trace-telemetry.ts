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
