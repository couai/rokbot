import http from 'node:http';
import https from 'node:https';

// Discovery probes reject malformed JSON, while control requests preserve the raw response.
// The Connect RPC client in agy-remote-client has different parsing and timeout semantics.
export const PROBE_TIMEOUT_MS = 1_500;

export function httpGetJson(baseUrl: string, reqPath: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const mod = u.protocol === 'https:' ? https : http;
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
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            resolve({ status: res.statusCode ?? 0, data: parsed });
          } catch {
            reject(new Error(`Invalid JSON from ${u.toString()}`));
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('probe timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

export function httpPostJson(
  baseUrl: string,
  reqPath: string,
  bodyObj: Record<string, unknown>,
  timeoutMs = 3_000,
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const mod = u.protocol === 'https:' ? https : http;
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
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            resolve({ status: res.statusCode ?? 0, data: parsed });
          } catch {
            resolve({ status: res.statusCode ?? 0, data: { raw: text } });
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}
