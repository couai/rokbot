import fs from 'node:fs';
import path from 'node:path';

/**
 * Atomically update the CLI-managed pid file when `ROKBOT_PID_FILE` is set.
 * Keeps `rokbot down` / `rokbot restart` pointing at the live Host PID across
 * seamless self-updates and in-process restarts.
 */
export function writePidFileIfConfigured(pid: number, pidPath = process.env.ROKBOT_PID_FILE): boolean {
  const trimmed = pidPath?.trim();
  if (!trimmed) return false;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const tmpPath = `${trimmed}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(trimmed), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmpPath, `${pid}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, trimmed);
    return true;
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    console.warn(`[rokbot-host] Failed to update ROKBOT_PID_FILE (${trimmed}):`, err);
    return false;
  }
}
