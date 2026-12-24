import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface CodexStatus {
  available: boolean;
  path?: string;
  version?: string;
}

/**
 * Probes for the Codex CLI binary (env override, standard PATH, or common install locations)
 * without failing when absent.
 */
export async function probeCodexCli(options?: { env?: NodeJS.ProcessEnv; extraPaths?: string[] }): Promise<CodexStatus> {
  const env = options?.env ?? process.env;
  const candidates: string[] = [];

  if (env.ROKBOT_CODEX_PATH?.trim()) {
    candidates.push(env.ROKBOT_CODEX_PATH.trim());
  }

  const exeName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
  const pathDirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, exeName));
    if (process.platform === 'win32') {
      candidates.push(path.join(dir, 'codex.exe'));
    }
  }

  const defaults = [
    path.join(os.homedir(), '.local', 'bin', exeName),
    '/usr/local/bin/codex',
    '/opt/homebrew/bin/codex',
    ...(options?.extraPaths ?? []),
  ];
  for (const d of defaults) {
    if (!candidates.includes(d)) candidates.push(d);
  }

  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      const { stdout } = await execFileAsync(candidate, ['--version'], { timeout: 3000 });
      const version = stdout.trim().split(/\r?\n/)[0]?.trim() || undefined;
      return { available: true, path: candidate, version };
    } catch {
      // Probe next candidate.
    }
  }

  return { available: false };
}
