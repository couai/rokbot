import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const DEFAULT_BUFFER_LIMIT = 32 * 1024 * 1024;
const DEFAULT_STDERR_LIMIT = 2048;
const MAX_TOOL_LIST_PAGES = 10;

async function defaultUsable(candidate, platform = process.platform) {
  try {
    await access(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the `cua-driver` binary across macOS, Windows, and Linux.
 * Checks `ROKBOT_CUA_DRIVER_PATH`, system PATH, and standard Cua installer locations.
 */
export async function findCuaDriver({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  usableFn,
} = {}) {
  const usable = usableFn ?? (candidate => defaultUsable(candidate, platform));
  const candidates = [];

  const override = typeof env?.ROKBOT_CUA_DRIVER_PATH === 'string' ? env.ROKBOT_CUA_DRIVER_PATH.trim() : '';
  if (override) {
    if (await usable(override)) return override;
    return undefined;
  }

  if (platform === 'win32') {
    const pathEntries = (env?.PATH ?? env?.Path ?? '').split(';').filter(Boolean);
    for (const dir of pathEntries) {
      candidates.push(path.win32.join(dir, 'cua-driver.exe'));
    }
    const localAppData = env?.LOCALAPPDATA || (home ? path.win32.join(home, 'AppData', 'Local') : '');
    if (localAppData) {
      candidates.push(path.win32.join(localAppData, 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe'));
      candidates.push(path.win32.join(localAppData, 'Programs', 'Cua', 'cua-driver.exe'));
    }
    const userProfile = env?.USERPROFILE || home;
    if (userProfile) {
      candidates.push(path.win32.join(userProfile, '.cua-driver', 'packages', 'current', 'cua-driver.exe'));
      candidates.push(path.win32.join(userProfile, '.local', 'bin', 'cua-driver.exe'));
      candidates.push(path.win32.join(userProfile, '.cua', 'bin', 'cua-driver.exe'));
    }
  } else if (platform === 'darwin') {
    const pathEntries = (env?.PATH ?? '').split(':').filter(Boolean);
    for (const dir of pathEntries) {
      candidates.push(path.posix.join(dir, 'cua-driver'));
    }
    if (home) {
      candidates.push(path.posix.join(home, '.local', 'bin', 'cua-driver'));
      candidates.push(path.posix.join(home, '.cua', 'bin', 'cua-driver'));
      candidates.push(path.posix.join(home, 'Applications', 'CuaDriver.app', 'Contents', 'MacOS', 'cua-driver'));
    }
    candidates.push(
      '/opt/homebrew/bin/cua-driver',
      '/usr/local/bin/cua-driver',
      '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      '/Applications/CuaDriver.app/Contents/Resources/cua-driver',
    );
  } else {
    const pathEntries = (env?.PATH ?? '').split(':').filter(Boolean);
    for (const dir of pathEntries) {
      candidates.push(path.posix.join(dir, 'cua-driver'));
    }
    if (home) {
      candidates.push(path.posix.join(home, '.local', 'bin', 'cua-driver'));
      candidates.push(path.posix.join(home, '.cua', 'bin', 'cua-driver'));
    }
    candidates.push('/usr/local/bin/cua-driver', '/usr/bin/cua-driver');
  }

  for (const candidate of new Set(candidates)) {
    if (await usable(candidate)) return candidate;
  }
  return undefined;
}

/** Terminate the spawned process tree cleanly on Unix and Windows. */
function stopTree(child, force) {
  if (!child?.pid) return;
  if (process.platform !== 'win32') {
    try { child.kill(force ? 'SIGKILL' : 'SIGTERM'); } catch {}
    return;
  }
  spawn('taskkill.exe', ['/pid', String(child.pid), '/T', ...(force ? ['/F'] : [])], {
    stdio: 'ignore',
    windowsHide: true,
  }).on('error', () => {
    try { child.kill(); } catch {}
  });
}

function abortErrorFromSignal(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  if (typeof signal?.reason === 'string' && signal.reason) return new Error(signal.reason);
  return new Error('Cua Driver request cancelled');
}

/**
 * Stdio JSON-RPC 2.0 client for `cua-driver mcp`.
 * Reuses a persistent child process so window element tokens remain valid across calls.
 */
export class CuaProcess {
  constructor({
    executable,
    args = ['mcp'],
    cwd,
    onExit = () => {},
    env = process.env,
    spawnImpl = spawn,
  }) {
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    this.stderrTail = '';

    this.child = spawnImpl(executable, args, {
      cwd,
      env: { ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });

    this.child.stderr?.setEncoding?.('utf8');
    this.child.stderr?.on('data', chunk => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-DEFAULT_STDERR_LIMIT);
    });
    this.child.stdin?.on('error', () => {});

    let buffer = '';
    this.child.stdout?.setEncoding?.('utf8');
    this.child.stdout?.on('data', chunk => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > DEFAULT_BUFFER_LIMIT) {
        this.close();
        return;
      }
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          // Ignore non-JSON diagnostic log lines emitted on stdout.
          continue;
        }
        if (message && message.id !== undefined && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) {
          const waiting = this.pending.get(message.id);
          if (!waiting) continue;
          this.pending.delete(message.id);
          waiting.cleanup();
          if (message.error) {
            const err = new Error(message.error.message || 'Cua Driver request failed');
            if (message.error.code !== undefined) err.code = message.error.code;
            waiting.reject(err);
          } else {
            waiting.resolve(message.result);
          }
        }
      }
    });

    const exited = error => {
      if (this.closed) return;
      this.closed = true;
      const tail = this.stderrTail.trim();
      const finalError = tail && error && !error.message.includes(tail)
        ? new Error(`${error.message}: ${tail}`)
        : error;
      for (const waiting of this.pending.values()) {
        waiting.cleanup();
        waiting.reject(finalError);
      }
      this.pending.clear();
      onExit(finalError);
    };

    this.child.once('error', error => exited(new Error(`Cua Driver could not start: ${error.code ?? error.message}`)));
    this.child.once('exit', code => exited(new Error(`Cua Driver process stopped${code !== null && code !== undefined ? ` (exit ${code})` : ''}`)));
  }

  send(value) {
    if (this.closed || !this.child?.stdin?.writable) {
      throw new Error('Cua Driver process is unavailable');
    }
    this.child.stdin.write(JSON.stringify(value) + '\n');
  }

  request(method, params, { timeoutMs = 30000, signal } = {}) {
    if (signal?.aborted) return Promise.reject(abortErrorFromSignal(signal));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        cleanup();
        try {
          this.send({
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: id, reason: 'Cancelled by client' },
          });
        } catch {}
        reject(abortErrorFromSignal(signal));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        cleanup();
        reject(new Error(`Cua Driver ${method} timed out`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        cleanup,
        resolve: value => {
          if (settled) return;
          settled = true;
          resolve(value);
        },
        reject: err => {
          if (settled) return;
          settled = true;
          reject(err);
        },
      });

      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        this.send({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        reject(error);
      }
    });
  }

  async initialize({ timeoutMs = 15000 } = {}) {
    await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'rokbot_local', title: 'RokBot', version: '1.0.0' },
    }, { timeoutMs });
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async listTools({ timeoutMs = 15000 } = {}) {
    const tools = [];
    let cursor;
    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
      const result = await this.request('tools/list', cursor ? { cursor } : {}, { timeoutMs });
      if (Array.isArray(result?.tools)) {
        tools.push(...result.tools);
      }
      if (!result?.nextCursor) break;
      cursor = result.nextCursor;
    }
    return tools;
  }

  async callTool(name, args = {}, { timeoutMs = 120000, signal } = {}) {
    return await this.request('tools/call', { name, arguments: args }, { timeoutMs, signal });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const waiting of this.pending.values()) {
      waiting.cleanup();
      waiting.reject(new Error('Cua Driver process closed'));
    }
    this.pending.clear();
    try { this.child?.stdin?.end(); } catch {}
    stopTree(this.child, false);
    const timer = setTimeout(() => stopTree(this.child, true), 3000);
    timer.unref?.();
  }
}
