import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { stopProcessTree } from './adapters/base.mjs';

const MAX_ENTRIES = 400;
const MAX_TOTAL_BYTES = 64 * 1024;
const MAX_HISTORY = 50;
const FLUSH_INTERVAL_MS = 40;

function trimSessionBuffer(buf) {
  while (buf.entries.length > MAX_ENTRIES || (buf.totalBytes > MAX_TOTAL_BYTES && buf.entries.length > 1)) {
    const removed = buf.entries.shift();
    if (removed) {
      buf.totalBytes = Math.max(0, buf.totalBytes - Buffer.byteLength(removed.text || '', 'utf8'));
    }
  }
}

/**
 * Manage bounded per-session worktree terminal command execution and live SSE output streaming.
 */
export function createWorktreeTerminalManager({ emitEvent = () => {} } = {}) {
  const sessions = new Map();

  function getOrCreate(sessionId, cwd = '') {
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        cwd: cwd || '',
        entries: [],
        totalBytes: 0,
        history: [],
        active: null,
      };
      sessions.set(sessionId, state);
    } else if (cwd && !state.cwd) {
      state.cwd = cwd;
    }
    return state;
  }

  function appendEntry(state, entry) {
    const text = String(entry.text ?? '');
    const clipped = Buffer.byteLength(text, 'utf8') > 16 * 1024
      ? Buffer.from(text, 'utf8').subarray(-16 * 1024).toString('utf8')
      : text;
    const item = {
      id: entry.id || randomUUID(),
      kind: entry.kind || 'stdout',
      text: clipped,
      timestamp: entry.timestamp || new Date().toISOString(),
      ...(entry.runId ? { runId: entry.runId } : {}),
      ...(entry.code !== undefined ? { code: entry.code } : {}),
    };
    state.entries.push(item);
    state.totalBytes += Buffer.byteLength(item.text, 'utf8');
    trimSessionBuffer(state);
    return item;
  }

  function getState(sessionId, { cwd = '' } = {}) {
    const state = getOrCreate(sessionId, cwd);
    return {
      sessionId,
      cwd: state.cwd || cwd || '',
      running: Boolean(state.active),
      runId: state.active?.runId ?? null,
      command: state.active?.command ?? null,
      history: [...state.history],
      entries: state.entries.map(e => ({ ...e })),
    };
  }

  async function kill(sessionId) {
    const state = sessions.get(sessionId);
    if (!state?.active) return { killed: false };
    const { child, timer, flush } = state.active;
    if (timer) clearTimeout(timer);
    flush();
    stopProcessTree(child, false);
    const killTimer = setTimeout(() => {
      if (state.active?.child === child) stopProcessTree(child, true);
    }, 1500);
    killTimer.unref?.();
    return { killed: true };
  }

  async function exec(sessionId, { cwd, command }) {
    const cmd = typeof command === 'string' ? command.trim() : '';
    if (!cmd) throw new Error('Terminal command cannot be empty');
    if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('Workspace directory is required');
    const dirStat = await stat(cwd);
    if (!dirStat.isDirectory()) throw new Error('Workspace path is not a directory');

    const state = getOrCreate(sessionId, cwd);
    state.cwd = cwd;

    if (state.active) {
      await kill(sessionId);
      await new Promise(resolve => setTimeout(resolve, 60));
    }

    if (state.history[state.history.length - 1] !== cmd) {
      state.history.push(cmd);
      if (state.history.length > MAX_HISTORY) {
        state.history.splice(0, state.history.length - MAX_HISTORY);
      }
    }

    const runId = randomUUID();
    const cmdEntry = appendEntry(state, { kind: 'command', text: cmd, runId });
    emitEvent('terminal.output', {
      sessionId,
      runId,
      stream: 'command',
      chunk: cmd,
      entry: cmdEntry,
      cwd,
      running: true,
    });

    const isWin = process.platform === 'win32';
    const shellBin = isWin ? (process.env.ComSpec || 'cmd.exe') : (process.env.SHELL || '/bin/zsh');
    const shellArgs = isWin ? ['/d', '/s', '/c', cmd] : ['-lc', cmd];
    const child = spawn(shellBin, shellArgs, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        FORCE_COLOR: '1',
        TERM: 'xterm-256color',
      },
    });

    let pendingStream = null;
    let pendingText = '';
    const flush = () => {
      if (active.timer) {
        clearTimeout(active.timer);
        active.timer = null;
      }
      if (!pendingText) return;
      const stream = pendingStream || 'stdout';
      const chunk = pendingText;
      pendingStream = null;
      pendingText = '';
      const entry = appendEntry(state, { kind: stream, text: chunk, runId });
      emitEvent('terminal.output', {
        sessionId,
        runId,
        stream,
        chunk,
        entry,
        running: state.active === active,
      });
    };

    const queue = (stream, chunk) => {
      const text = chunk.toString('utf8');
      if (!text) return;
      if (pendingStream && pendingStream !== stream) flush();
      pendingStream = stream;
      pendingText += text;
      if (pendingText.length >= 4096) {
        flush();
      } else if (!active.timer) {
        active.timer = setTimeout(flush, FLUSH_INTERVAL_MS);
        active.timer.unref?.();
      }
    };

    const active = {
      runId,
      command: cmd,
      child,
      timer: null,
      flush,
    };
    state.active = active;

    child.stdout?.on('data', chunk => queue('stdout', chunk));
    child.stderr?.on('data', chunk => queue('stderr', chunk));

    child.once('error', err => {
      flush();
      if (state.active === active) state.active = null;
      const entry = appendEntry(state, { kind: 'stderr', text: `${err.message}\n`, runId });
      emitEvent('terminal.output', { sessionId, runId, stream: 'stderr', chunk: entry.text, entry, running: false });
      emitEvent('terminal.exit', { sessionId, runId, code: 1, signal: null });
    });

    child.once('close', (code, signal) => {
      flush();
      if (state.active === active) state.active = null;
      const exitEntry = appendEntry(state, {
        kind: 'meta',
        text: signal ? `Process terminated (${signal})` : `Exited with code ${code ?? 0}`,
        runId,
        code: code ?? 0,
      });
      emitEvent('terminal.exit', {
        sessionId,
        runId,
        code: code ?? 0,
        signal: signal ?? null,
        entry: exitEntry,
      });
    });

    return {
      runId,
      started: true,
      state: getState(sessionId, { cwd }),
    };
  }

  function clear(sessionId, { cwd = '' } = {}) {
    const state = getOrCreate(sessionId, cwd);
    state.entries = [];
    state.totalBytes = 0;
    return getState(sessionId, { cwd });
  }

  async function closeSession(sessionId) {
    await kill(sessionId);
    sessions.delete(sessionId);
  }

  async function closeAll() {
    for (const id of [...sessions.keys()]) {
      await closeSession(id);
    }
  }

  return {
    getState,
    exec,
    kill,
    clear,
    closeSession,
    closeAll,
  };
}
