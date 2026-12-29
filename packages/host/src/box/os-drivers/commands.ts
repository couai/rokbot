import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { clampTimeout, DEFAULT_HOST_OS_TIMEOUT_MS } from './safety.js';

const execFileAsync = promisify(execFile);

export function defaultHostCommandExists(cmd: string): boolean {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(checker, [cmd], { stdio: 'ignore', timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

export async function defaultHostExecRunner(
  file: string,
  args: string[],
  opts?: { timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  const timeout = clampTimeout(opts?.timeoutMs ?? DEFAULT_HOST_OS_TIMEOUT_MS);
  if (opts?.input !== undefined) {
    return await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const child = spawn(file, args, {
        env: opts.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        reject(new Error(`Command ${file} timed out after ${timeout}ms`));
      }, timeout);
      timer.unref?.();
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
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
    maxBuffer: 16 * 1024 * 1024,
    env: opts?.env ?? process.env,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

export function encodeUtf8Base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}
