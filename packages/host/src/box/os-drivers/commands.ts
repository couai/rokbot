import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { clampTimeout, DEFAULT_HOST_OS_TIMEOUT_MS } from './safety.js';

const execFileAsync = promisify(execFile);
export const DEFAULT_HOST_EXEC_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function isExecutableFileSync(filePath: string): boolean {
  const st = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return false;
  if (process.platform === 'win32') return true;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function defaultHostCommandExists(cmd: string): boolean {
  const trimmed = String(cmd ?? '').trim();
  if (!trimmed || trimmed.includes('\0')) return false;
  const hasSep = trimmed.includes('/') || (process.platform === 'win32' && trimmed.includes('\\'));
  const pathExts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];

  const checkWithExts = (base: string): boolean => {
    if (process.platform !== 'win32' || path.extname(base)) {
      return isExecutableFileSync(base);
    }
    if (isExecutableFileSync(base)) return true;
    for (const ext of pathExts) {
      if (isExecutableFileSync(`${base}${ext}`)) return true;
    }
    return false;
  };

  if (hasSep) {
    return checkWithExts(path.resolve(trimmed));
  }
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    if (checkWithExts(path.join(dir, trimmed))) return true;
  }
  return false;
}

export async function defaultHostExecRunner(
  file: string,
  args: string[],
  opts?: { timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv; maxBufferBytes?: number },
): Promise<{ stdout: string; stderr: string }> {
  const timeout = clampTimeout(opts?.timeoutMs ?? DEFAULT_HOST_OS_TIMEOUT_MS);
  const maxBuffer =
    typeof opts?.maxBufferBytes === 'number' && Number.isFinite(opts.maxBufferBytes) && opts.maxBufferBytes > 0
      ? Math.floor(opts.maxBufferBytes)
      : DEFAULT_HOST_EXEC_MAX_BUFFER_BYTES;
  if (opts?.input !== undefined) {
    return await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const child = spawn(file, args, {
        env: opts.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const terminateChild = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGKILL');
            }
          } catch {
            // ignore
          }
        }, 1_500);
        killTimer.unref?.();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        terminateChild();
        reject(new Error(`Command ${file} timed out after ${timeout}ms`));
      }, timeout);
      timer.unref?.();
      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxBuffer) {
          settled = true;
          clearTimeout(timer);
          terminateChild();
          reject(new Error(`${file} stdout maxBuffer length exceeded (${maxBuffer} bytes)`));
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (settled) return;
        stderrBytes += chunk.length;
        if (stderrBytes > maxBuffer) {
          settled = true;
          clearTimeout(timer);
          terminateChild();
          reject(new Error(`${file} stderr maxBuffer length exceeded (${maxBuffer} bytes)`));
          return;
        }
        stderrChunks.push(chunk);
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          reject(new Error(stderr.trim() || `${file} exited with code ${code ?? -1}`));
        }
      });
      try {
        child.stdin?.write(opts.input);
        child.stdin?.end();
      } catch {
        // ignore broken pipe
      }
    });
  }
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout,
    maxBuffer,
    env: opts?.env ?? process.env,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

export function encodeUtf8Base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}
