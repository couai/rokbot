import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { forbidden, sendJson } from '../../util/http.js';
import { parseByteRangeHeader, serveRangeFile } from '../attachments.js';

const MAX_LIVE_AUDIO_BYTES = 24 * 1024 * 1024;

/**
 * In-memory progressive audio buffer allowing HTTP clients to stream chunks while TTS
 * synthesis is still in progress, replay from byte 0 (e.g., AVPlayer probe + second GET),
 * and automatically switch to HTTP 206 Range serving once finalized to disk.
 */
export class LiveAudioBuffer {
  public contentType = 'audio/mpeg';
  public readonly chunks: Buffer[] = [];
  public totalBytes = 0;
  public started = false;
  public done = false;
  public error: string | null = null;
  public finalAbsPath: string | null = null;
  public finalFileName: string | null = null;
  public activeReaders = 0;
  public readonly abortController = new AbortController();

  private waiters: Array<() => void> = [];
  private overflowed = false;

  setContentType(ct: string): void {
    const clean = ct.trim();
    if (clean) {
      this.contentType = clean;
    }
  }

  push(chunk: Buffer | Uint8Array): void {
    if (this.done) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length === 0) return;
    if (this.totalBytes + buf.length > MAX_LIVE_AUDIO_BYTES) {
      this.overflowed = true;
      this.fail('Live audio stream exceeded memory limit');
      return;
    }
    this.chunks.push(buf);
    this.totalBytes += buf.length;
    this.started = true;
    this.notify();
  }

  finish(finalFile?: { absPath: string; fileName: string }): void {
    if (this.done) return;
    if (finalFile) {
      this.finalAbsPath = finalFile.absPath;
      this.finalFileName = finalFile.fileName;
    }
    this.done = true;
    this.notify();
  }

  fail(message: string): void {
    if (this.done) return;
    this.error = message || 'Audio stream failed';
    this.done = true;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort();
    }
    this.notify();
  }

  abort(): void {
    if (!this.abortController.signal.aborted) {
      this.abortController.abort();
    }
    if (!this.done) {
      this.error ??= 'Audio stream aborted';
      this.done = true;
      this.notify();
    }
  }

  isOverflowed(): boolean {
    return this.overflowed;
  }

  concatBuffer(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) return this.chunks[0]!;
    return Buffer.concat(this.chunks, this.totalBytes);
  }

  waitForChange(signal?: AbortSignal): Promise<void> {
    if (this.done || signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        const idx = this.waiters.indexOf(done);
        if (idx >= 0) this.waiters.splice(idx, 1);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      this.waiters.push(done);
      signal?.addEventListener('abort', done, { once: true });
      if (this.done || signal?.aborted) {
        done();
      }
    });
  }

  private notify(): void {
    if (this.waiters.length === 0) return;
    const list = this.waiters;
    this.waiters = [];
    for (const fn of list) fn();
  }
}

function waitForDrain(res: ServerResponse, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || res.destroyed) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const finish = (ok: boolean) => {
      res.removeListener('drain', onDrain);
      res.removeListener('close', onClose);
      res.removeListener('error', onClose);
      signal.removeEventListener('abort', onClose);
      resolve(ok);
    };
    const onDrain = () => finish(true);
    const onClose = () => finish(false);
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
    signal.addEventListener('abort', onClose, { once: true });
  });
}

function serveInMemoryBufferWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  buf: Buffer,
  contentType: string,
  cacheControl: string,
  fileName: string,
): void {
  const safeName = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\r\n\\]/g, '_');
  const encodedName = encodeURIComponent(fileName);
  const baseHeaders: Record<string, string | number> = {
    'Accept-Ranges': 'bytes',
    'Content-Type': contentType,
    'Content-Disposition': `inline; filename="${safeName}"; filename*=UTF-8''${encodedName}`,
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': cacheControl,
  };
  const method = (req.method ?? 'GET').toUpperCase();
  const parsed = parseByteRangeHeader(req.headers.range, buf.length);

  if (parsed === 'unsatisfiable') {
    res.writeHead(416, {
      ...baseHeaders,
      'Content-Range': `bytes */${buf.length}`,
      'Content-Length': 0,
    });
    res.end();
    return;
  }

  if (parsed) {
    const { start, end } = parsed;
    const slice = buf.subarray(start, end + 1);
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${buf.length}`,
      'Content-Length': slice.length,
    });
    res.end(method === 'HEAD' ? undefined : slice);
    return;
  }

  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': buf.length,
  });
  res.end(method === 'HEAD' || buf.length === 0 ? undefined : buf);
}

/**
 * Streams a `LiveAudioBuffer` to an HTTP response:
 * - While synthesizing: sends `200` chunked HTTP live stream with `X-RokBot-Audio-Live: 1`.
 * - Once finalized to disk: delegates to `serveRangeFile` (HTTP 206 Range).
 * - Once finalized in memory: serves with full RFC 7233 HTTP 206 Range support.
 */
export async function pipeLiveAudioBufferToResponse(
  req: IncomingMessage,
  res: ServerResponse,
  buf: LiveAudioBuffer,
  opts: { cacheControl?: string; fileName?: string } = {},
): Promise<void> {
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    throw forbidden('cross-site media access forbidden');
  }

  const clientAbort = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  const onReqAborted = () => clientAbort.abort();
  res.once('close', onResClose);
  req.once('aborted', onReqAborted);
  buf.activeReaders += 1;

  try {
    while (!buf.started && !buf.done && !clientAbort.signal.aborted) {
      await buf.waitForChange(clientAbort.signal);
    }

    if (clientAbort.signal.aborted || res.destroyed) {
      return;
    }

    if (buf.error) {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: buf.error });
      } else if (!res.destroyed) {
        res.destroy();
      }
      return;
    }

    const fileName = buf.finalFileName || opts.fileName || (buf.contentType.includes('wav') ? 'audio.wav' : 'audio.mp3');
    const cacheControl = opts.cacheControl ?? 'private, max-age=300';

    if (buf.done && buf.finalAbsPath) {
      let st: fs.Stats | null = null;
      try {
        st = await fs.promises.stat(buf.finalAbsPath);
      } catch {
        st = null;
      }
      if (st?.isFile()) {
        serveRangeFile(req, res, {
          absPath: buf.finalAbsPath,
          size: st.size,
          contentType: buf.contentType,
          name: fileName,
          disposition: 'inline',
          cacheControl,
        });
        return;
      }
    }

    if (buf.done && buf.totalBytes > 0) {
      serveInMemoryBufferWithRange(req, res, buf.concatBuffer(), buf.contentType, cacheControl, fileName);
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    res.writeHead(200, {
      'Content-Type': buf.contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-RokBot-Audio-Live': '1',
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }

    let cursor = 0;
    while (!clientAbort.signal.aborted && !res.destroyed) {
      if (buf.error) {
        res.destroy();
        return;
      }
      while (cursor < buf.chunks.length) {
        if (clientAbort.signal.aborted || res.destroyed) return;
        if (buf.error) {
          res.destroy();
          return;
        }
        const chunk = buf.chunks[cursor++]!;
        if (chunk.length === 0) continue;
        const canContinue = res.write(chunk);
        if (!canContinue) {
          const drained = await waitForDrain(res, clientAbort.signal);
          if (!drained) return;
        }
      }
      if (buf.error) {
        if (!res.destroyed) res.destroy();
        return;
      }
      if (buf.done) break;
      await buf.waitForChange(clientAbort.signal);
    }

    if (buf.error) {
      if (!res.destroyed) res.destroy();
      return;
    }

    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  } finally {
    buf.activeReaders = Math.max(0, buf.activeReaders - 1);
    res.removeListener('close', onResClose);
    req.removeListener('aborted', onReqAborted);
  }
}
