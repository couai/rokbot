import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { HttpError } from '../../util/http.js';
import { parseImageRef } from './registry.js';
import type { DockerContainerSummary, DockerRequestFn } from './types.js';

export function isDocker2xx(status: number): boolean {
  return status >= 200 && status < 300;
}

export function isDockerStartOrStopOk(status: number): boolean {
  return isDocker2xx(status) || status === 304;
}

export function isDockerDeleteOk(status: number): boolean {
  return isDocker2xx(status) || status === 404;
}

function stripUnixPrefix(raw?: string): string {
  if (!raw) return '';
  const s = raw.trim();
  if (s.startsWith('unix://')) return s.slice('unix://'.length);
  return '';
}

export function resolveDockerSocketPath(opts: {
  dockerRequestFn?: DockerRequestFn;
  dockerSocketPath?: string;
}): string | null {
  if (opts.dockerRequestFn) {
    return opts.dockerSocketPath || 'mock://docker';
  }
  if (opts.dockerSocketPath) {
    return fs.existsSync(opts.dockerSocketPath) ? opts.dockerSocketPath : null;
  }
  const home = os.homedir();
  const candidates = [
    process.env.ROKBOT_DOCKER_SOCKET?.trim() || '',
    stripUnixPrefix(process.env.DOCKER_HOST),
    '/var/run/docker.sock',
    path.join(home, '.colima/default/docker.sock'),
    path.join(home, '.orbstack/run/docker.sock'),
    path.join(home, '.docker/run/docker.sock'),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

export const MAX_DOCKER_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_NDJSON_LINE_BYTES = 1024 * 1024;
const MAX_PULL_TAIL_LINES = 128;
const MAX_PULL_RETAINED_BYTES = 1024 * 1024;

export function requestDockerSocket(
  socketPath: string,
  method: string,
  apiPath: string,
  opts: { body?: unknown; timeoutMs?: number; rawStream?: boolean; maxResponseBytes?: number },
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const maxBytes =
      typeof opts.maxResponseBytes === 'number' && Number.isFinite(opts.maxResponseBytes) && opts.maxResponseBytes > 0
        ? Math.floor(opts.maxResponseBytes)
        : MAX_DOCKER_RESPONSE_BYTES;
    let settled = false;
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const finishResolve = (res: { status: number; text: string }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const req = http.request(
      {
        socketPath,
        method,
        path: apiPath,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }
          : undefined,
        timeout: opts.timeoutMs ?? 20_000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (opts.rawStream) {
          const lineCapBytes = Math.min(maxBytes, MAX_NDJSON_LINE_BYTES);
          const retainedCapBytes = Math.min(maxBytes, MAX_PULL_RETAINED_BYTES);
          const tailLines: string[] = [];
          const errorLines: string[] = [];
          let tailBytes = 0;
          let errorBytes = 0;
          let pendingLine = '';
          let non2xxBytes = 0;
          const non2xxChunks: Buffer[] = [];

          const pushTailLine = (line: string) => {
            if (!line) return;
            if (line.includes('"errorDetail"') || line.includes('"error":')) {
              try {
                const parsed = JSON.parse(line) as { error?: string; errorDetail?: { message?: string } };
                if (parsed.error || parsed.errorDetail?.message) {
                  if (errorBytes + line.length <= retainedCapBytes) {
                    errorLines.push(line);
                    errorBytes += line.length + 1;
                  }
                  return;
                }
              } catch {
                // fall through to normal tail ring
              }
            }
            if (line.length > retainedCapBytes) return;
            tailLines.push(line);
            tailBytes += line.length + 1;
            while (tailLines.length > MAX_PULL_TAIL_LINES || tailBytes > retainedCapBytes) {
              const dropped = tailLines.shift();
              if (!dropped) break;
              tailBytes -= dropped.length + 1;
            }
          };

          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            if (status < 200 || status >= 300) {
              const remaining = retainedCapBytes - non2xxBytes;
              if (remaining > 0) {
                const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
                non2xxChunks.push(slice);
                non2xxBytes += slice.length;
              }
              return;
            }
            pendingLine += chunk.toString('utf8');
            let nlIdx = pendingLine.indexOf('\n');
            while (nlIdx !== -1) {
              const line = pendingLine.slice(0, nlIdx).trim();
              pendingLine = pendingLine.slice(nlIdx + 1);
              pushTailLine(line);
              nlIdx = pendingLine.indexOf('\n');
            }
            if (Buffer.byteLength(pendingLine, 'utf8') > lineCapBytes) {
              const err = new Error(`Docker Engine API stream line exceeded ${lineCapBytes} bytes: ${method} ${apiPath}`);
              req.destroy(err);
              finishReject(err);
            }
          });
          res.on('end', () => {
            if (status < 200 || status >= 300) {
              finishResolve({ status, text: Buffer.concat(non2xxChunks).toString('utf8') });
              return;
            }
            if (pendingLine.trim()) {
              pushTailLine(pendingLine.trim());
            }
            const combined = [...tailLines, ...errorLines];
            finishResolve({ status, text: combined.join('\n') });
          });
          res.on('error', finishReject);
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            const err = new Error(`Docker Engine API response exceeded ${maxBytes} bytes: ${method} ${apiPath}`);
            req.destroy(err);
            finishReject(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finishResolve({
            status,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', finishReject);
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Docker Engine API timeout: ${method} ${apiPath}`));
    });
    req.on('error', finishReject);
    if (payload) req.write(payload);
    req.end();
  });
}

export function selectBoxContainer(
  items: DockerContainerSummary[],
  containerName: string,
): DockerContainerSummary | null {
  const normName = (c: DockerContainerSummary) => (c.Names?.[0] || '').replace(/^\/+/, '');
  const preferred = containerName || process.env.ROKBOT_BOX_CONTAINER?.trim() || '';
  if (preferred) {
    const exact = items.find((c) => normName(c) === preferred);
    if (exact) return exact;
  }
  const byName = items.find((c) => {
    const n = normName(c);
    return n === 'rokbot-box' || n === 'rokbot-box-native';
  });
  if (byName) return byName;
  const byLabel = items.find((c) => {
    const svc = c.Labels?.['com.docker.compose.service'] || '';
    return svc === 'box' || svc.startsWith('box-');
  });
  return byLabel ?? null;
}

export function imagePullPath(imageRef: string): string {
  const parsed = parseImageRef(imageRef);
  const slashIdx = imageRef.indexOf('/');
  const hasCustomReg =
    slashIdx > 0 &&
    (imageRef.slice(0, slashIdx).includes('.') ||
      imageRef.slice(0, slashIdx).includes(':') ||
      imageRef.slice(0, slashIdx) === 'localhost');
  const fromImage = hasCustomReg
    ? `${parsed.registryHost}/${parsed.repository}`
    : parsed.repository.replace(/^library\//, '');
  return parsed.digest
    ? `/images/create?fromImage=${encodeURIComponent(fromImage)}@${encodeURIComponent(parsed.digest)}`
    : `/images/create?fromImage=${encodeURIComponent(fromImage)}&tag=${encodeURIComponent(parsed.tag)}`;
}

export function assertImagePulled(res: { status: number; text: string }): void {
  if (res.status < 200 || res.status >= 300) {
    throw new HttpError(502, `Docker pull failed (HTTP ${res.status}): ${res.text.slice(0, 300)}`);
  }
  if (res.text.includes('"errorDetail"') || res.text.includes('"error":')) {
    const lines = res.text.trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsedLine = JSON.parse(lines[i]!) as { error?: string; errorDetail?: { message?: string } };
        if (parsedLine.error || parsedLine.errorDetail?.message) {
          throw new HttpError(502, `Docker pull error: ${parsedLine.errorDetail?.message || parsedLine.error}`);
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
      }
    }
  }
}
