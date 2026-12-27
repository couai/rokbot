import fs from 'node:fs';
import path from 'node:path';

/**
 * Live toggleable sanitized LLM payload recorder (parity with legacy `model-observation.mjs`).
 * Zero overhead when disabled. Strips base64 images and scrubs secrets before appending JSONL.
 */

export interface ModelObservationEntry {
  atMs?: number;
  agentId: string;
  requestId?: string;
  providerId?: string;
  model?: string;
  scenario?: string;
  request: unknown;
  response?: unknown;
  usage?: unknown;
  durationMs?: number;
  error?: string;
}

const SECRET_KEY_RE = /^(?:authorization|x-api-key|api[-_]?key|password|secret|token|access[-_]?token|refresh[-_]?token|bearer|cookie)$/i;
const SECRET_VALUE_RE = /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g;
const DATA_URI_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/;
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;

export function sanitizeObservationPayload(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[max-depth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const uriMatch = DATA_URI_RE.exec(value);
    if (uriMatch) {
      const approxBytes = Math.floor((uriMatch[2]!.replace(/\s+/g, '').length * 3) / 4);
      return `<base64-image mime=${uriMatch[1]} bytes=${approxBytes}>`;
    }
    const scrubbed = value
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer <REDACTED>')
      .replace(SECRET_VALUE_RE, '<REDACTED_KEY>');
    if (scrubbed.length > 16_000) {
      return `${scrubbed.slice(0, 16_000)}...[truncated ${scrubbed.length} chars]`;
    }
    return scrubbed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => sanitizeObservationPayload(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = '<REDACTED>';
      } else if (k === 'base64' && typeof v === 'string' && v.length > 64) {
        const approxBytes = Math.floor((v.length * 3) / 4);
        out[k] = `<base64 bytes=${approxBytes}>`;
      } else {
        out[k] = sanitizeObservationPayload(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export class ModelObservationRecorder {
  private enabled: boolean;
  private readonly filePath: string;
  private readonly maxFileBytes: number;

  constructor(
    dataDir: string,
    opts: { enabled?: boolean; fileName?: string; maxFileBytes?: number } = {},
  ) {
    this.enabled = opts.enabled ?? process.env.ROKBOT_OBSERVE_MODEL_REQUESTS === '1';
    this.filePath = path.join(path.resolve(dataDir), opts.fileName ?? 'model-observations.jsonl');
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  getFilePath(): string {
    return this.filePath;
  }

  record(entry: ModelObservationEntry): boolean {
    if (!this.enabled) return false;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(this.filePath)) {
        const st = fs.statSync(this.filePath);
        if (st.size >= this.maxFileBytes) {
          const rotated = `${this.filePath}.1`;
          try {
            fs.renameSync(this.filePath, rotated);
          } catch {
            // ignore rotation race
          }
        }
      }
      const lineObj = {
        atMs: entry.atMs ?? Date.now(),
        agentId: entry.agentId,
        ...(entry.requestId ? { requestId: entry.requestId } : {}),
        ...(entry.providerId ? { providerId: entry.providerId } : {}),
        ...(entry.model ? { model: entry.model } : {}),
        ...(entry.scenario ? { scenario: entry.scenario } : {}),
        request: sanitizeObservationPayload(entry.request),
        ...(entry.response !== undefined ? { response: sanitizeObservationPayload(entry.response) } : {}),
        ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        ...(entry.error ? { error: sanitizeObservationPayload(entry.error) } : {}),
      };
      fs.appendFileSync(this.filePath, `${JSON.stringify(lineObj)}\n`, 'utf8');
      return true;
    } catch {
      return false;
    }
  }
}
