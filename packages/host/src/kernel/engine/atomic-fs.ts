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

/** Flush a snapshot off the event loop. A newer checkpoint may supersede it during I/O. */
export async function publishJsonSnapshot(
  filePath: string, value: unknown, stillCurrent: () => boolean,
): Promise<void> {
  const target = path.resolve(filePath);
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  await fs.promises.mkdir(dir, { recursive: true });
  if (!stillCurrent()) return;
  const data = `${JSON.stringify(value, null, 2)}\n`;
  const file = await fs.promises.open(tmp, 'wx', 0o600);
  let published = false;
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    // No await between the generation check and rename. A synchronous progress
    // checkpoint or shutdown must never be overwritten by an older admission.
    if (!stillCurrent()) return;
    fs.renameSync(tmp, target);
    published = true;
    const directory = await fs.promises.open(dir, 'r').catch(() => null);
    if (directory) {
      try {
        await directory.sync().catch(() => {});
      } finally {
        await directory.close();
      }
    }
  } finally {
    if (!published) await fs.promises.unlink(tmp).catch(() => {});
  }
}
