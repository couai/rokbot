import http from 'node:http';
import https from 'node:https';

// Discovery probes reject malformed JSON, while control requests preserve the raw response.
// The Connect RPC client in agy-remote-client has different parsing and timeout semantics.
export const PROBE_TIMEOUT_MS = 1_500;
export const MAX_UPSTREAM_HTTP_RESPONSE_BYTES = 16 * 1024 * 1024;

function readCappedResponseText(
  req: http.ClientRequest,
  res: http.IncomingMessage,
  maxBytes: number,
  onDone: (text: string) => void,
  onError: (err: Error) => void,
): void {
  let settled = false;
  const fail = (err: Error) => {
    if (settled) return;
    settled = true;
    res.destroy();
    req.destroy();
    onError(err);
  };
  const declared = Number(res.headers['content-length'] ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    fail(new Error(`Upstream response exceeded ${maxBytes} bytes`));
    return;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  res.on('data', (c: Buffer) => {
    if (settled) return;
    total += c.length;
    if (total > maxBytes) {
      chunks.length = 0;
      fail(new Error(`Upstream response exceeded ${maxBytes} bytes`));
      return;
    }
    chunks.push(c);
  });
  res.on('end', () => {
    if (settled) return;
    settled = true;
    onDone(Buffer.concat(chunks).toString('utf8'));
  });
  res.on('error', fail);
}

export function httpGetJson(
  baseUrl: string,
  reqPath: string,
  timeoutMs = PROBE_TIMEOUT_MS,
  maxResponseBytes = MAX_UPSTREAM_HTTP_RESPONSE_BYTES,
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const mod = u.protocol === 'https:' ? https : http;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'GET',
        timeout: timeoutMs,
        headers: { Accept: 'application/json' },
      },
      (res) => {
        readCappedResponseText(
          req,
          res,
          maxResponseBytes,
          (text) => {
            if (settled) return;
            settled = true;
            try {
              const parsed = JSON.parse(text) as Record<string, unknown>;
              resolve({ status: res.statusCode ?? 0, data: parsed });
            } catch {
              reject(new Error(`Invalid JSON from ${u.toString()}`));
            }
          },
          fail,
        );
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('probe timeout'));
    });
    req.on('error', fail);
    req.end();
  });
}

export function httpPostJson(
  baseUrl: string,
  reqPath: string,
  bodyObj: Record<string, unknown>,
  timeoutMs = 3_000,
  maxResponseBytes = MAX_UPSTREAM_HTTP_RESPONSE_BYTES,
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const mod = u.protocol === 'https:' ? https : http;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
        },
      },
      (res) => {
        readCappedResponseText(
          req,
          res,
          maxResponseBytes,
          (text) => {
            if (settled) return;
            settled = true;
            try {
              const parsed = JSON.parse(text) as Record<string, unknown>;
              resolve({ status: res.statusCode ?? 0, data: parsed });
            } catch {
              resolve({ status: res.statusCode ?? 0, data: { raw: text } });
            }
          },
          fail,
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', fail);
    req.write(payload);
    req.end();
  });
}
