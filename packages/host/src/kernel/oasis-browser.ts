import { readBoundedResponseText } from '../util/ssrf.js';
import { validateBrowserUrl } from './box-browser.js';

export type OasisOp = 'open' | 'observe' | 'act' | 'print' | 'screenshot' | 'close';

export const OASIS_BRIDGE_TIMEOUT_MS = 45_000;
export const OASIS_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export const OASIS_MAX_HTML_BYTES = 8 * 1024 * 1024;
export const OASIS_MAX_PDF_BYTES = 20 * 1024 * 1024;
export const OASIS_MAX_PNG_BYTES = 16 * 1024 * 1024;

export interface OasisClientConfig {
  bridgeUrl?: string;
  bridgeToken?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

/**
 * Returns true when Oasis is configured via remote companion bridge (`ROKBOT_OASIS_URL`)
 * or explicitly enabled for local in-process mode (`ROKBOT_OASIS_LOCAL=1`).
 */
export function isOasisAvailable(cfg?: OasisClientConfig): boolean {
  const url = resolveBridgeUrl(cfg);
  if (url.length > 0) return true;
  if (process.env.ROKBOT_OASIS_LOCAL === '1') return true;
  return false;
}

function resolveBridgeUrl(cfg?: OasisClientConfig): string {
  const explicit = (cfg?.bridgeUrl ?? '').trim();
  return (explicit || (process.env.ROKBOT_OASIS_URL ?? '').trim()).replace(/\/+$/, '');
}

function resolveBridgeToken(cfg?: OasisClientConfig): string {
  const explicit = (cfg?.bridgeToken ?? '').trim();
  return explicit || (process.env.ROKBOT_OASIS_TOKEN ?? '').trim();
}

function resolveOasisSignal(cfg?: OasisClientConfig): AbortSignal {
  const rawTimeout = cfg?.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(120_000, Math.max(10, Math.floor(rawTimeout)))
      : OASIS_BRIDGE_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return cfg?.signal ? AbortSignal.any([cfg.signal, timeoutSignal]) : timeoutSignal;
}

async function readOasisResponseText(resp: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const contentLenHeader = resp.headers.get('content-length');
  if (contentLenHeader) {
    const declared = Number(contentLenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Oasis bridge response exceeds maximum size (${maxBytes} bytes)`);
    }
  }
  const sourceReader = resp.body ? resp.body.getReader() : null;
  const targetResp = sourceReader
    ? new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { value, done } = await sourceReader.read();
              if (done) {
                try {
                  sourceReader.releaseLock();
                } catch {
                  // already released
                }
                controller.close();
                return;
              }
              if (value) controller.enqueue(value);
            } catch (err) {
              try {
                sourceReader.releaseLock();
              } catch {
                // already released
              }
              throw err;
            }
          },
          cancel(reason) {
            return sourceReader.cancel(reason).finally(() => {
              try {
                sourceReader.releaseLock();
              } catch {
                // already released
              }
            });
          },
        }),
        { status: resp.status, statusText: resp.statusText, headers: resp.headers },
      )
    : resp;

  const readPromise = readBoundedResponseText(targetResp, maxBytes, {
    throwOnExceed: true,
    label: 'Oasis bridge response',
  });
  readPromise.catch(() => {});
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      if (sourceReader) {
        void sourceReader.cancel(signal.reason).catch(() => {});
      }
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException(String(signal.reason ?? 'Aborted'), 'AbortError'),
      );
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  try {
    const { text } = await Promise.race([readPromise, abortPromise]);
    return text;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function runOasisAction(
  sessionId: string,
  op: OasisOp,
  args: Record<string, unknown>,
  cfg?: OasisClientConfig,
): Promise<{ output: Record<string, unknown>; isError?: boolean }> {
  const sanitizedArgs: Record<string, unknown> = { ...args };
  delete sanitizedArgs.sessionId;
  if (typeof sanitizedArgs.url === 'string' && sanitizedArgs.url.trim()) {
    sanitizedArgs.url = validateBrowserUrl(sanitizedArgs.url);
  }
  if (typeof sanitizedArgs.html === 'string') {
    const htmlBytes = Buffer.byteLength(sanitizedArgs.html, 'utf8');
    if (htmlBytes > OASIS_MAX_HTML_BYTES) {
      throw new Error(`Oasis html payload exceeds maximum size (${htmlBytes} bytes > ${OASIS_MAX_HTML_BYTES} bytes)`);
    }
  }

  const signal = resolveOasisSignal(cfg);
  signal.throwIfAborted();

  const bridgeUrl = resolveBridgeUrl(cfg);
  if (bridgeUrl) {
    const fetchFn = cfg?.fetchImpl ?? fetch;
    const token = resolveBridgeToken(cfg);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const maxResponseBytes =
      typeof cfg?.maxResponseBytes === 'number' && Number.isFinite(cfg.maxResponseBytes) && cfg.maxResponseBytes > 0
        ? Math.floor(cfg.maxResponseBytes)
        : OASIS_MAX_RESPONSE_BYTES;

    const resp = await fetchFn(`${bridgeUrl}/v1/${op}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...sanitizedArgs, sessionId }),
      signal,
    });
    const text = await readOasisResponseText(resp, maxResponseBytes, signal);
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { ok: false, error: text.slice(0, 500) };
    }
    return {
      output: parsed,
      isError: !resp.ok || parsed.ok === false,
    };
  }

  // Local in-process mode (macOS arm64 / Windows x64 when ROKBOT_OASIS_LOCAL=1)
  if (process.env.ROKBOT_OASIS_LOCAL === '1') {
    try {
      signal.throwIfAborted();
      const oasisMod = (await import('@oasiswww/browser' as string)) as {
        launch: (opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
      const session = (await oasisMod.launch({
        headless: true,
        allowWithoutVmModules: true,
        allowPrivateNetwork: false,
      })) as Record<string, (...a: unknown[]) => Promise<unknown>> & { url?: string; title?: string; revision?: string };
      try {
        signal.throwIfAborted();
        if (sanitizedArgs.html) {
          await session.loadHtml!(String(sanitizedArgs.html));
        } else if (sanitizedArgs.url) {
          await session.open!(String(sanitizedArgs.url));
        }
        signal.throwIfAborted();
        if (op === 'open' || op === 'observe') {
          const obs = (await session.observeSpatialScene!({
            mode: String(sanitizedArgs.mode ?? 'viewport'),
            maxBytes: Number(sanitizedArgs.maxBytes ?? 16000),
          })) as { sketch?: string; nodes?: unknown[] };
          return {
            output: {
              ok: true,
              engine: 'oasis',
              url: session.url,
              title: session.title,
              revision: session.revision,
              sketch: obs?.sketch ?? JSON.stringify(obs).slice(0, 12000),
            },
          };
        }
        if (op === 'print') {
          const bytes = (await session.renderPdf!({
            format: sanitizedArgs.format ?? 'A4',
            landscape: Boolean(sanitizedArgs.landscape),
            shrinkToFit: true,
            ...(sanitizedArgs.title ? { title: String(sanitizedArgs.title) } : {}),
          })) as Uint8Array;
          const buf = Buffer.from(bytes);
          if (buf.length > OASIS_MAX_PDF_BYTES) {
            return {
              output: { ok: false, error: `Oasis PDF exceeds maximum size (${buf.length} bytes > ${OASIS_MAX_PDF_BYTES} bytes)` },
              isError: true,
            };
          }
          return {
            output: { ok: true, engine: 'oasis', pdfBase64: buf.toString('base64'), byteLength: buf.length, url: session.url, title: session.title },
          };
        }
        if (op === 'screenshot') {
          const bytes = (await session.renderPng!({
            fullDocument: Boolean(sanitizedArgs.fullDocument),
          })) as Uint8Array;
          const buf = Buffer.from(bytes);
          if (buf.length > OASIS_MAX_PNG_BYTES) {
            return {
              output: { ok: false, error: `Oasis PNG exceeds maximum size (${buf.length} bytes > ${OASIS_MAX_PNG_BYTES} bytes)` },
              isError: true,
            };
          }
          return {
            output: { ok: true, engine: 'oasis', pngBase64: buf.toString('base64'), byteLength: buf.length, url: session.url, title: session.title },
          };
        }
        return { output: { ok: false, error: `In-process Oasis mode supports open/observe/print/screenshot; use ROKBOT_OASIS_URL bridge for persistent ${op}` }, isError: true };
      } finally {
        await session.close?.().catch(() => {});
      }
    } catch (err) {
      return { output: { ok: false, error: String((err as Error)?.message ?? err) }, isError: true };
    }
  }

  return {
    output: { ok: false, error: 'Oasis bridge is not configured (set ROKBOT_OASIS_URL or ROKBOT_OASIS_LOCAL=1)' },
    isError: true,
  };
}
