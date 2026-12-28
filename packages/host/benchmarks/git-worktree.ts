import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface PreparedHostBinary {
  kind: 'local' | 'external';
  label: string;
  ref: string;
  commitSha?: string;
  cliPath?: string;
  url?: string;
  cleanup: () => Promise<void>;
}

async function runCmd(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(cmd, args, {
    cwd,
    maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, CI: '1' },
  });
}

async function buildHost(cwd: string): Promise<void> {
  await runCmd('pnpm', ['--filter', '@rokbot/host', 'build'], cwd);
}

export async function prepareHostBinary(
  target: string,
  repoRoot: string,
  opts: { noBuild?: boolean } = {},
): Promise<PreparedHostBinary> {
  const trimmed = target.trim();

  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return {
      kind: 'external',
      label: trimmed,
      ref: trimmed,
      url: trimmed.replace(/\/+$/, ''),
      cleanup: async () => {},
    };
  }

  if (trimmed.toUpperCase() === 'WORKTREE') {
    let commitSha = 'worktree';
    try {
      const { stdout } = await runCmd('git', ['rev-parse', '--short', 'HEAD'], repoRoot);
      commitSha = `${stdout.trim()}+wt`;
    } catch {
      // ignore
    }
    if (!opts.noBuild) {
      await buildHost(repoRoot);
    }
    const cliPath = path.join(repoRoot, 'packages/host/dist/cli.js');
    if (!fs.existsSync(cliPath)) {
      throw new Error(`Built host CLI not found at ${cliPath}`);
    }
    return {
      kind: 'local',
      label: `WORKTREE (${commitSha})`,
      ref: 'WORKTREE',
      commitSha,
      cliPath,
      cleanup: async () => {},
    };
  }

  // Git ref -> detached worktree in os.tmpdir()
  const { stdout: shaOut } = await runCmd('git', ['rev-parse', '--short', trimmed], repoRoot);
  const shortSha = shaOut.trim();
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), `rokbot-bench-wt-${shortSha}-`));

  const cleanup = async () => {
    try {
      await runCmd('git', ['worktree', 'remove', '--force', wtDir], repoRoot);
    } catch {
      // fallback prune
    }
    try {
      fs.rmSync(wtDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    try {
      await runCmd('git', ['worktree', 'prune'], repoRoot);
    } catch {
      // ignore
    }
  };

  try {
    await runCmd('git', ['worktree', 'add', '--detach', wtDir, trimmed], repoRoot);

    try {
      await runCmd(
        'pnpm',
        ['install', '--frozen-lockfile', '--offline', '--filter', '@rokbot/host...'],
        wtDir,
      );
    } catch {
      await runCmd(
        'pnpm',
        ['install', '--frozen-lockfile', '--filter', '@rokbot/host...'],
        wtDir,
      );
    }

    await buildHost(wtDir);
    const cliPath = path.join(wtDir, 'packages/host/dist/cli.js');
    if (!fs.existsSync(cliPath)) {
      throw new Error(`Built host CLI not found in worktree at ${cliPath}`);
    }

    return {
      kind: 'local',
      label: `${trimmed}@${shortSha}`,
      ref: trimmed,
      commitSha: shortSha,
      cliPath,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
