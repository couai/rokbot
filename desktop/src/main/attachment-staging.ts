import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

export interface StagedAttachmentMeta {
  stageId: string;
  filename: string;
  mimeType?: string;
  size: number;
  sha256: string;
  createdAtMs: number;
  filePath: string;
}

export interface StagePortLike {
  on(event: 'message', listener: (evt: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
}

export interface AttachmentStagingOptions {
  baseDir: string;
  ttlMs?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxEntries?: number;
  maxConcurrentPorts?: number;
  maxPendingQueueBytes?: number;
  sweepIntervalMs?: number;
  inactivityTimeoutMs?: number;
}

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB safety ceiling
const DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB global staging ceiling
const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_CONCURRENT_PORTS = 16;
const DEFAULT_MAX_PENDING_QUEUE_BYTES = 32 * 1024 * 1024; // 32 MiB per-stream pending RAM cap
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000; // 5 min per-port idle ceiling

function sanitizeFilename(name: string): string {
  const base = path.basename(String(name || 'attachment')).replace(/[\r\n\0/\\]+/g, '_').trim();
  return base.slice(0, 180) || 'attachment';
}

function isValidStageId(stageId: string): boolean {
  return /^stg_[a-f0-9-]{8,64}$/i.test(stageId);
}

async function writeAllToHandle(fh: fsPromises.FileHandle, buf: Buffer, position: number): Promise<void> {
  let written = 0;
  while (written < buf.byteLength) {
    const res = await fh.write(buf, written, buf.byteLength - written, position + written);
    if (res.bytesWritten <= 0) {
      throw new Error('Failed to write attachment chunk to disk');
    }
    written += res.bytesWritten;
  }
}

/**
 * Streams large binary attachments directly from renderer MessagePort transfers to
 * app-private disk storage without JSON/base64 IPC overhead.
 */
export class AttachmentStagingManager {
  private readonly baseDir: string;
  private readonly ttlMs: number;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxEntries: number;
  private readonly maxConcurrentPorts: number;
  private readonly maxPendingQueueBytes: number;
  private readonly sweepIntervalMs: number;
  private readonly inactivityTimeoutMs: number;
  private readonly entries = new Map<string, StagedAttachmentMeta>();
  private readonly activePortCleanups = new Set<() => void>();
  private inFlightBytes = 0;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(opts: AttachmentStagingOptions) {
    this.baseDir = path.resolve(opts.baseDir);
    this.ttlMs = Math.max(1000, opts.ttlMs ?? DEFAULT_TTL_MS);
    this.maxFileBytes = Math.max(1024, opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this.maxTotalBytes = Math.max(1024, opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
    this.maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.maxConcurrentPorts = Math.max(1, Math.floor(opts.maxConcurrentPorts ?? DEFAULT_MAX_CONCURRENT_PORTS));
    this.maxPendingQueueBytes = Math.max(1024, opts.maxPendingQueueBytes ?? DEFAULT_MAX_PENDING_QUEUE_BYTES);
    this.sweepIntervalMs = Math.max(50, opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
    this.inactivityTimeoutMs = Math.max(50, opts.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS);
    fs.mkdirSync(this.baseDir, { recursive: true });
    this.sweepExpired();
    this.sweepTimer = setInterval(() => {
      this.sweepExpired();
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  private getCommittedBytes(): number {
    let total = 0;
    for (const rec of this.entries.values()) {
      total += rec.size;
    }
    return total;
  }

  private rejectPort(port: StagePortLike, message: string): void {
    try {
      port.postMessage({ op: 'error', message });
    } catch {
      // ignore
    }
    try {
      port.close();
    } catch {
      // ignore
    }
  }

  private resolveSafePath(stageId: string): string {
    if (!isValidStageId(stageId)) {
      throw new Error('Invalid staged attachment id');
    }
    const target = path.resolve(this.baseDir, `${stageId}.bin`);
    if (path.dirname(target) !== this.baseDir) {
      throw new Error('Staged attachment path escapes staging root');
    }
    return target;
  }

  openPort(
    port: StagePortLike,
    meta: { filename?: string; mimeType?: string; totalSize?: number },
  ): void {
    if (this.disposed) {
      this.rejectPort(port, 'Attachment staging manager is disposed');
      return;
    }
    this.sweepExpired();
    if (this.activePortCleanups.size >= this.maxConcurrentPorts) {
      this.rejectPort(port, 'Too many concurrent attachment staging ports');
      return;
    }
    if (this.entries.size + this.activePortCleanups.size >= this.maxEntries) {
      this.rejectPort(port, 'Staged attachment entry limit reached');
      return;
    }
    if (typeof meta.totalSize === 'number' && Number.isFinite(meta.totalSize) && meta.totalSize > 0) {
      if (meta.totalSize > this.maxFileBytes) {
        this.rejectPort(port, 'Staged attachment exceeds maximum allowed size');
        return;
      }
      if (this.getCommittedBytes() + this.inFlightBytes + meta.totalSize > this.maxTotalBytes) {
        this.rejectPort(port, 'Total staged attachments exceed maximum allowed bytes');
        return;
      }
    }

    const stageId = `stg_${crypto.randomUUID()}`;
    const filename = sanitizeFilename(meta.filename ?? 'attachment');
    const mimeType = typeof meta.mimeType === 'string' ? meta.mimeType.slice(0, 120) : undefined;
    const filePath = this.resolveSafePath(stageId);
    const hash = crypto.createHash('sha256');
    let fh: fsPromises.FileHandle | null = null;
    let size = 0;
    let queuedSize = 0;
    let pendingQueueBytes = 0;
    let reservedInFlightBytes = 0;
    let closed = false;
    let aborted = false;
    let inactivityTimer: ReturnType<typeof setTimeout> | null = null;

    let chain: Promise<void> = fsPromises.open(filePath, 'w', 0o600).then((opened) => {
      fh = opened;
    });

    const clearInactivityTimer = () => {
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
        inactivityTimer = null;
      }
    };

    const releaseReservedBytes = () => {
      if (reservedInFlightBytes > 0) {
        this.inFlightBytes = Math.max(0, this.inFlightBytes - reservedInFlightBytes);
        reservedInFlightBytes = 0;
      }
    };

    const cleanupFailure = (notifyMessage?: string) => {
      this.entries.delete(stageId);
      releaseReservedBytes();
      if (closed) return;
      closed = true;
      aborted = true;
      clearInactivityTimer();
      this.activePortCleanups.delete(abortPort);
      if (notifyMessage) {
        try {
          port.postMessage({ op: 'error', message: notifyMessage });
        } catch {
          // ignore
        }
        try {
          port.close();
        } catch {
          // ignore
        }
      }
      chain = chain
        .catch(() => undefined)
        .then(async () => {
          const handle = fh;
          fh = null;
          if (handle) {
            await handle.close().catch(() => undefined);
          }
          await fsPromises.unlink(filePath).catch(() => undefined);
        });
    };

    const abortPort = () => {
      cleanupFailure('Attachment staging aborted');
    };
    this.activePortCleanups.add(abortPort);

    const resetInactivityTimer = () => {
      clearInactivityTimer();
      if (closed || aborted) return;
      inactivityTimer = setTimeout(() => {
        cleanupFailure('Attachment staging timed out due to inactivity');
      }, this.inactivityTimeoutMs);
      inactivityTimer.unref?.();
    };

    // Fail cleanly if initial open fails.
    chain.catch((err) => {
      cleanupFailure(err instanceof Error ? err.message : String(err));
    });

    resetInactivityTimer();

    port.on('message', (evt) => {
      if (closed || aborted) return;
      resetInactivityTimer();
      const data = evt?.data;
      if (!data || typeof data !== 'object') {
        cleanupFailure('Invalid stage message');
        return;
      }
      const msg = data as { op?: unknown; seq?: unknown; bytes?: unknown };
      if (msg.op === 'abort') {
        cleanupFailure();
        try {
          port.close();
        } catch {
          // ignore
        }
        return;
      }
      if (msg.op === 'chunk') {
        const raw = msg.bytes;
        let buf: Buffer | null = null;
        if (raw instanceof Uint8Array) {
          buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        } else if (ArrayBuffer.isView(raw)) {
          buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        } else if (raw instanceof ArrayBuffer) {
          buf = Buffer.from(raw);
        }
        if (!buf) {
          cleanupFailure('Chunk payload must be binary bytes');
          return;
        }
        if (queuedSize + buf.byteLength > this.maxFileBytes) {
          cleanupFailure('Staged attachment exceeds maximum allowed size');
          return;
        }
        if (pendingQueueBytes + buf.byteLength > this.maxPendingQueueBytes) {
          cleanupFailure('Staged attachment pending queue exceeds maximum allowed bytes');
          return;
        }
        if (this.getCommittedBytes() + this.inFlightBytes + buf.byteLength > this.maxTotalBytes) {
          cleanupFailure('Total staged attachments exceed maximum allowed bytes');
          return;
        }
        queuedSize += buf.byteLength;
        pendingQueueBytes += buf.byteLength;
        this.inFlightBytes += buf.byteLength;
        reservedInFlightBytes += buf.byteLength;
        const seq = typeof msg.seq === 'number' ? msg.seq : 0;
        const chunkBuf = buf;
        chain = chain
          .then(async () => {
            if (closed || aborted) return;
            if (!fh) throw new Error('Staging file handle is not open');
            if (chunkBuf.byteLength > 0) {
              await writeAllToHandle(fh, chunkBuf, size);
              hash.update(chunkBuf);
              size += chunkBuf.byteLength;
            }
            if (!closed && !aborted) {
              port.postMessage({ op: 'ack', seq, size });
            }
          })
          .finally(() => {
            pendingQueueBytes = Math.max(0, pendingQueueBytes - chunkBuf.byteLength);
          })
          .catch((err) => {
            cleanupFailure(err instanceof Error ? err.message : String(err));
          });
        return;
      }
      if (msg.op === 'finish') {
        clearInactivityTimer();
        chain = chain
          .then(async () => {
            if (closed || aborted) return;
            if (this.disposed) {
              throw new Error('Attachment staging manager is disposed');
            }
            if (this.entries.size >= this.maxEntries) {
              throw new Error('Staged attachment entry limit reached');
            }
            if (this.getCommittedBytes() + size > this.maxTotalBytes) {
              throw new Error('Total staged attachments exceed maximum allowed bytes');
            }
            closed = true;
            this.activePortCleanups.delete(abortPort);
            releaseReservedBytes();
            const handle = fh;
            fh = null;
            if (handle) {
              await handle.close();
            }
            const sha256 = hash.digest('hex');
            const record: StagedAttachmentMeta = {
              stageId,
              filename,
              mimeType,
              size,
              sha256,
              createdAtMs: Date.now(),
              filePath,
            };
            this.entries.set(stageId, record);
            port.postMessage({
              op: 'done',
              stageId,
              size,
              sha256,
              filename,
            });
            try {
              port.close();
            } catch {
              // ignore close failure after done was posted
            }
          })
          .catch((err) => {
            closed = false;
            cleanupFailure(err instanceof Error ? err.message : String(err));
          });
        return;
      }
      cleanupFailure(`Unknown stage op: ${String(msg.op)}`);
    });

    port.on('close', () => {
      if (!closed) {
        cleanupFailure();
      }
    });

    port.start();
  }

  readSlice(stageId: string, offset: number, length: number): Uint8Array {
    const rec = this.entries.get(stageId);
    if (!rec) {
      throw new Error(`Staged attachment not found: ${stageId}`);
    }
    if (Date.now() - rec.createdAtMs > this.ttlMs) {
      this.release(stageId);
      throw new Error(`Staged attachment expired: ${stageId}`);
    }
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    if (safeOffset >= rec.size) {
      return new Uint8Array(0);
    }
    const safeLen = Math.max(0, Math.min(rec.size - safeOffset, Math.floor(Number(length) || 0)));
    if (safeLen === 0) {
      return new Uint8Array(0);
    }
    const buf = Buffer.alloc(safeLen);
    const fd = fs.openSync(rec.filePath, 'r');
    try {
      const read = fs.readSync(fd, buf, 0, safeLen, safeOffset);
      const out = new Uint8Array(read);
      out.set(buf.subarray(0, read));
      return out;
    } finally {
      fs.closeSync(fd);
    }
  }

  getMeta(stageId: string): StagedAttachmentMeta | undefined {
    return this.entries.get(stageId);
  }

  release(stageId: string): boolean {
    const rec = this.entries.get(stageId);
    this.entries.delete(stageId);
    let removed = false;
    try {
      const filePath = rec?.filePath ?? this.resolveSafePath(stageId);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        removed = true;
      }
    } catch {
      // ignore invalid ids or missing files
    }
    return removed || Boolean(rec);
  }

  sweepExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const [id, rec] of this.entries) {
      if (nowMs - rec.createdAtMs > this.ttlMs) {
        if (this.release(id)) removed += 1;
      }
    }
    return removed;
  }

  resetForAccountSwitch(): void {
    for (const abort of [...this.activePortCleanups]) {
      try {
        abort();
      } catch {
        // ignore
      }
    }
    this.activePortCleanups.clear();
    this.inFlightBytes = 0;
    for (const id of [...this.entries.keys()]) {
      this.release(id);
    }
    try {
      for (const name of fs.readdirSync(this.baseDir)) {
        if (name.endsWith('.bin')) {
          try {
            fs.unlinkSync(path.join(this.baseDir, name));
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.resetForAccountSwitch();
  }

  close(): void {
    this.dispose();
  }
}
