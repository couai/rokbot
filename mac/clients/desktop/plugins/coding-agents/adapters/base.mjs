import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { access, constants, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path, { isAbsolute, parse } from 'node:path';

export const PERMISSION_MODES = Object.freeze(['default', 'acceptEdits', 'plan']);

const PARENT_AGENT_ENV_PATTERNS = [
  /^CODEX_/,
  /^CLAUDECODE$/,
  /^CLAUDE_CODE_/,
  /^AGY_/,
];

/**
 * Check whether a candidate binary path exists and is executable.
 */
export async function usableBinary(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  try {
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate and resolve a project directory.
 * Must be a non-empty absolute path to an existing directory, and must not be
 * the filesystem root or the user's home directory.
 */
export async function validateProjectDir(rawCwd) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim() || !isAbsolute(rawCwd)) {
    throw new Error('Project directory must be an existing absolute path');
  }
  const resolved = await realpath(rawCwd);
  const info = await stat(resolved);
  if (!info.isDirectory()) {
    throw new Error('Project path must be a directory');
  }
  const home = homedir();
  let realHome = home;
  try {
    realHome = await realpath(home);
  } catch {}
  if (resolved === parse(resolved).root || resolved === home || resolved === realHome) {
    throw new Error('Select a project directory, not the home or filesystem root');
  }
  return resolved;
}

/**
 * Terminate a spawned child process (and its process tree on Windows).
 */
export function stopProcessTree(child, force = false) {
  if (!child?.pid) return;
  if (process.platform !== 'win32') {
    try {
      child.kill(force ? 'SIGKILL' : 'SIGTERM');
    } catch {}
    return;
  }
  const args = ['/pid', String(child.pid), '/T', ...(force ? ['/F'] : [])];
  spawn('taskkill.exe', args, { stdio: 'ignore', windowsHide: true })
    .on('error', () => {
      try {
        child.kill();
      } catch {}
    });
}

/**
 * Remove parent coding-agent session/trace environment variables so spawned
 * agent processes run as independent authenticated sessions.
 */
export function stripParentAgentEnv(env = process.env) {
  const next = { ...(env ?? {}) };
  for (const key of Object.keys(next)) {
    if (PARENT_AGENT_ENV_PATTERNS.some(pattern => pattern.test(key))) {
      delete next[key];
    }
  }
  return next;
}

/**
 * Normalize an arbitrary permission mode string to `'default' | 'acceptEdits' | 'plan'`.
 */
export function normalizePermissionMode(mode) {
  if (typeof mode !== 'string') return 'default';
  const normalized = mode.trim();
  if (normalized === 'acceptEdits' || normalized === 'accept_edits') return 'acceptEdits';
  if (normalized === 'plan') return 'plan';
  return 'default';
}

/**
 * Create a bounded newline-delimited JSON parser for stdout streams.
 */
export function createNdjsonParser({ onMessage, onOverflow, maxBufferBytes = 16 * 1024 * 1024 }) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      if (buffer.length > maxBufferBytes) {
        buffer = '';
        onOverflow?.();
        return;
      }
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        onMessage(parsed);
      }
    },
    reset() {
      buffer = '';
    },
  };
}

/**
 * Pick the first usable executable path from an ordered candidate list.
 */
export async function pickFirstUsable(candidates, usableFn = usableBinary) {
  for (const candidate of new Set(candidates)) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    if (await usableFn(candidate)) return candidate;
  }
  return undefined;
}

function compareSemverDesc(a, b) {
  const pa = a.replace(/^v/, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pb[i] || 0) !== (pa[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
  }
  return b.localeCompare(a);
}

/**
 * Discover Node/CLI bin directories from version managers (nvm, fnm, volta, asdf, npm-global)
 * and standard user/Homebrew paths so GUI-launched Electron finds CLIs reliably on macOS/Linux.
 */
export function collectVersionManagerBinDirs(home = homedir(), platform = process.platform) {
  if (platform === 'win32') return [];
  const dirs = [];
  if (home) {
    try {
      const nvmBase = path.posix.join(home, '.nvm', 'versions', 'node');
      const versions = readdirSync(nvmBase, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name)
        .sort(compareSemverDesc);
      for (const ver of versions) {
        dirs.push(path.posix.join(nvmBase, ver, 'bin'));
      }
    } catch {}
    try {
      const fnmBase = path.posix.join(home, '.fnm', 'node-versions');
      const versions = readdirSync(fnmBase, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name)
        .sort(compareSemverDesc);
      for (const ver of versions) {
        dirs.push(path.posix.join(fnmBase, ver, 'installation', 'bin'));
      }
    } catch {}
    dirs.push(
      path.posix.join(home, '.volta', 'bin'),
      path.posix.join(home, '.asdf', 'shims'),
      path.posix.join(home, '.npm-global', 'bin'),
      path.posix.join(home, '.local', 'bin'),
    );
  }
  dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  return [...new Set(dirs)];
}

/**
 * Strip parent agent variables and enrich PATH with the executable's directory
 * plus standard Node/Homebrew bin paths so `#!/usr/bin/env node` CLIs run when launched from Finder.
 */
export function enrichAdapterEnv(env = process.env, executable, home = homedir(), platform = process.platform) {
  const clean = stripParentAgentEnv(env);
  if (platform === 'win32') return clean;
  const currentPath = typeof clean.PATH === 'string' ? clean.PATH : '';
  const parts = currentPath.split(':').filter(Boolean);
  const prepend = [];
  if (typeof executable === 'string' && executable.trim()) {
    prepend.push(path.dirname(executable.trim()));
  }
  prepend.push('/opt/homebrew/bin', '/usr/local/bin');
  if (home) {
    prepend.push(path.posix.join(home, '.local', 'bin'));
  }
  const merged = [...new Set([...prepend, ...parts])];
  clean.PATH = merged.join(':');
  return clean;
}
