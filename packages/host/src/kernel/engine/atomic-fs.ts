import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Crash-safe atomic file writer: `tmp -> fsync(fd) -> close -> rename -> fsync(dir)`.
 * Guarantees readers always observe either the complete previous file or the complete
 * new file, never a half-written or zero-byte JSON mirror after SIGKILL / power loss.
 */
export function atomicWriteFileSync(filePath: string, data: string | Buffer): void {
  const target = path.resolve(filePath);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, target);
    // Best-effort directory fsync for durability on POSIX filesystems.
    try {
      const dirFd = fs.openSync(dir, 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Windows / virtual filesystems may reject directory fsync.
    }
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function atomicWriteJsonSync(filePath: string, value: unknown): void {
  atomicWriteFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
