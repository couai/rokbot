import { validateBrowserUrl } from './box-browser.js';

export type OasisOp = 'open' | 'observe' | 'act' | 'print' | 'screenshot' | 'close';

export interface OasisClientConfig {
  bridgeUrl?: string;
  bridgeToken?: string;
  fetchImpl?: typeof fetch;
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

  const bridgeUrl = resolveBridgeUrl(cfg);
  if (bridgeUrl) {
    const fetchFn = cfg?.fetchImpl ?? fetch;
    const token = resolveBridgeToken(cfg);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const resp = await fetchFn(`${bridgeUrl}/v1/${op}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...sanitizedArgs, sessionId }),
    });
    const text = await resp.text();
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
      const oasisMod = (await import('@oasiswww/browser' as string)) as {
        launch: (opts?: Record<string, unknown>) => Promise<Record<string, unknown>>;
      };
      const session = (await oasisMod.launch({
        headless: true,
        allowWithoutVmModules: true,
        allowPrivateNetwork: false,
      })) as Record<string, (...a: unknown[]) => Promise<unknown>> & { url?: string; title?: string; revision?: string };
      try {
        if (sanitizedArgs.html) {
          await session.loadHtml!(String(sanitizedArgs.html));
        } else if (sanitizedArgs.url) {
          await session.open!(String(sanitizedArgs.url));
        }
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
          return {
            output: { ok: true, engine: 'oasis', pdfBase64: buf.toString('base64'), byteLength: buf.length, url: session.url, title: session.title },
          };
        }
        if (op === 'screenshot') {
          const bytes = (await session.renderPng!({
            fullDocument: Boolean(sanitizedArgs.fullDocument),
          })) as Uint8Array;
          const buf = Buffer.from(bytes);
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
