import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  collectVersionManagerBinDirs,
  createNdjsonParser,
  enrichAdapterEnv,
  normalizePermissionMode,
  pickFirstUsable,
  stopProcessTree,
  usableBinary,
} from './base.mjs';

const execFileAsync = promisify(execFile);

export const ANTIGRAVITY_APP = Object.freeze({
  id: 'antigravity',
  name: 'Antigravity',
  bundleId: 'com.google.antigravity',
});

/**
 * Parse stdout from `agy models` (skipping ANSI/spinner lines) into `{ id, name }[]`.
 */
export function parseAntigravityModelsOutput(stdout = '') {
  const lines = String(stdout ?? '').split(/\r?\n|\r/);
  const seen = new Set();
  const out = [];
  for (const rawLine of lines) {
    const clean = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
    if (!clean || /fetching available models/i.test(clean) || /^usage:/i.test(clean)) continue;
    const m = /^([a-z0-9][a-z0-9._:-]+)(?:\t|\s{2,})(.+)$/i.exec(clean);
    if (!m) continue;
    const id = m[1].trim();
    const name = m[2].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: name || id });
  }
  return out;
}

const AGY_MODELS_CACHE_TTL_MS = 60_000;
const agyModelsCache = new Map();

/**
 * Discover real models available to the local `agy` binary via `agy models`.
 */
export async function discoverAntigravityModels({
  executable,
  env = process.env,
  execFileImpl = execFileAsync,
  force = false,
} = {}) {
  if (!executable) return { models: [], defaultModel: '' };
  const useCache = execFileImpl === execFileAsync;
  if (useCache && !force) {
    const cached = agyModelsCache.get(executable);
    if (cached && (Date.now() - cached.fetchedAt) < AGY_MODELS_CACHE_TTL_MS) {
      return cached.value;
    }
  }
  try {
    const { stdout } = await execFileImpl(executable, ['models'], {
      env: enrichAdapterEnv(env, executable),
      timeout: 8000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    const models = parseAntigravityModelsOutput(stdout);
    const value = {
      models,
      defaultModel: models[0]?.id ?? '',
    };
    if (useCache && models.length > 0) {
      agyModelsCache.set(executable, { fetchedAt: Date.now(), value });
    }
    return value;
  } catch {
    return { models: [], defaultModel: '' };
  }
}

/**
 * Locate the local `agy` (Antigravity) CLI binary across macOS, Linux, and Windows.
 */
export async function findAntigravity({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  usableFn = usableBinary,
} = {}) {
  const override = typeof env?.ROKBOT_AGY_PATH === 'string' ? env.ROKBOT_AGY_PATH.trim() : '';
  if (override) {
    return (await usableFn(override)) ? override : undefined;
  }

  const candidates = [];
  if (platform === 'win32') {
    const dirs = (env?.PATH ?? env?.Path ?? '').split(';').filter(Boolean);
    for (const dir of dirs) {
      candidates.push(path.win32.join(dir, 'agy.exe'));
      candidates.push(path.win32.join(dir, 'agy.cmd'));
    }
    const localAppData = env?.LOCALAPPDATA || (home ? path.win32.join(home, 'AppData', 'Local') : '');
    if (localAppData) {
      candidates.push(path.win32.join(localAppData, 'Programs', 'antigravity', 'agy.exe'));
      candidates.push(path.win32.join(localAppData, 'Programs', 'Antigravity', 'agy.exe'));
    }
    const userProfile = env?.USERPROFILE || home;
    if (userProfile) {
      candidates.push(path.win32.join(userProfile, '.local', 'bin', 'agy.exe'));
    }
  } else {
    const dirs = (env?.PATH ?? '').split(':').filter(Boolean);
    for (const dir of dirs) {
      candidates.push(path.posix.join(dir, 'agy'));
    }
    if (home) {
      candidates.push(path.posix.join(home, '.local', 'bin', 'agy'));
    }
    for (const dir of collectVersionManagerBinDirs(home, platform)) {
      candidates.push(path.posix.join(dir, 'agy'));
    }
    candidates.push('/opt/homebrew/bin/agy', '/usr/local/bin/agy', '/usr/bin/agy');
  }

  return pickFirstUsable(candidates, usableFn);
}

/**
 * Detect whether the local `agy` CLI is installed and usable.
 */
export async function detectAntigravity({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  findExecutable = findAntigravity,
} = {}) {
  const executable = await findExecutable({ env, home, platform });
  return {
    ...ANTIGRAVITY_APP,
    available: Boolean(executable),
    executable: executable ?? null,
  };
}

function selectPermissionOption(options, preference) {
  if (!Array.isArray(options) || !options.length) return null;
  if (preference === 'allow_session') {
    return (
      options.find(opt => opt?.kind === 'allow_always')
      ?? options.find(opt => String(opt?.kind ?? '').startsWith('allow'))
      ?? options[0]
    )?.optionId ?? null;
  }
  return (
    options.find(opt => opt?.kind === 'allow_once')
    ?? options.find(opt => String(opt?.kind ?? '').startsWith('allow'))
    ?? options[0]
  )?.optionId ?? null;
}

/**
 * Create a persistent ACP JSON-RPC 2.0 session adapter for `agy acp --stdio --disable-telemetry`.
 */
export function createAntigravitySessionAdapter({
  executable,
  cwd,
  permissionMode = 'default',
  model,
  onEvent = () => {},
  onApprovalRequest,
  spawnImpl = spawn,
  env = process.env,
} = {}) {
  let child = null;
  let closed = false;
  let nextId = 1;
  let sessionId = null;
  let appliedModel = null;
  let agentCapabilities = {};
  let initPromise = null;
  let activeTurn = null;
  const pending = new Map();

  function emit(event) {
    try {
      onEvent(event);
    } catch {}
  }

  function writeJsonRpc(payload) {
    if (!child || !child.stdin?.writable) {
      throw new Error('Antigravity process is unavailable');
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  function sendRequest(method, params, timeoutMs = 30000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            pending.delete(id);
            reject(new Error(`Antigravity ${method} timed out`));
          }, timeoutMs)
        : null;
      timer?.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        writeJsonRpc({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  function sendNotification(method, params) {
    writeJsonRpc({ jsonrpc: '2.0', method, params });
  }

  function sendResponse(id, result) {
    writeJsonRpc({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message) {
    writeJsonRpc({ jsonrpc: '2.0', id, error: { code, message } });
  }

  function rejectAllPending(err) {
    for (const entry of pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  function handleUpdate(params = {}) {
    const u = params.update ?? params;
    const kind = u.sessionUpdate;
    if (kind === 'agent_message_chunk') {
      const text = String(u.content?.text ?? u.text ?? '');
      if (text && activeTurn) activeTurn.text += text;
      if (text) emit({ type: 'text_delta', text });
      return;
    }
    if (kind === 'agent_thought_chunk') {
      const text = String(u.content?.text ?? u.text ?? '');
      if (text) emit({ type: 'thought_delta', text });
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      emit({
        type: 'tool_call',
        id: u.toolCallId ?? u.id,
        name: u.title ?? u.kind ?? u.name ?? 'tool',
        title: u.title ?? u.kind ?? u.name ?? 'tool',
        status: u.status ?? (kind === 'tool_call' ? 'running' : 'updated'),
        input: u.rawInput,
        output: u.content ?? u.rawOutput,
      });
      return;
    }
    if (kind === 'plan') {
      const text = Array.isArray(u.entries)
        ? u.entries.map(e => `[${e.status ?? 'pending'}] ${e.content ?? e.title ?? ''}`).join('\n')
        : JSON.stringify(u);
      emit({ type: 'thought', text });
      return;
    }
    if (kind === 'available_commands_update' && Array.isArray(u.availableCommands)) {
      emit({
        type: 'commands_discovered',
        engine: 'antigravity',
        commands: u.availableCommands
          .map(c => ({
            name: String(c?.name ?? '').startsWith('/') ? String(c.name) : `/${String(c?.name ?? '').trim()}`,
            description: String(c?.description ?? '').trim(),
          }))
          .filter(c => c.name.length > 1),
      });
    }
  }

  async function handlePermissionRequest(msg) {
    const params = msg.params ?? {};
    const toolCall = params.toolCall ?? {};
    const options = Array.isArray(params.options) ? params.options : [];
    const currentMode = normalizePermissionMode(activeTurn?.permissionMode ?? permissionMode);

    if (
      currentMode === 'acceptEdits'
      && (toolCall.kind === 'edit' || toolCall.kind === 'write')
    ) {
      const optionId = selectPermissionOption(options, 'allow');
      if (optionId) {
        try {
          sendResponse(msg.id, { outcome: { outcome: 'selected', optionId } });
          return;
        } catch {}
      }
    }

    let outcome = { outcome: 'cancelled' };
    if (typeof onApprovalRequest === 'function') {
      try {
        const rawInput = toolCall.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : {};
        const command = String(rawInput.CommandLine ?? rawInput.command ?? '').trim();
        const toolCwd = String(rawInput.Cwd ?? rawInput.cwd ?? '').trim();
        const filePath = String(rawInput.TargetFile ?? rawInput.AbsolutePath ?? rawInput.file_path ?? rawInput.path ?? '').trim();
        const decision = await onApprovalRequest({
          id: String(msg.id),
          kind: toolCall.kind ?? 'permission',
          title: toolCall.title ?? 'Approve action',
          detail: command || filePath || JSON.stringify(toolCall.rawInput ?? toolCall),
          ...(command ? { command } : {}),
          ...(toolCwd ? { cwd: toolCwd } : {}),
          ...(filePath ? { filePath } : {}),
          rawInput,
          options,
          rawParams: params,
        });
        if (typeof decision === 'object' && decision !== null) {
          if (decision.optionId) {
            outcome = { outcome: 'selected', optionId: decision.optionId };
          } else if (decision.decision === 'allow' || decision.decision === 'allow_session') {
            const optionId = selectPermissionOption(options, decision.decision);
            if (optionId) outcome = { outcome: 'selected', optionId };
          }
        } else if (decision === 'allow' || decision === 'allow_session') {
          const optionId = selectPermissionOption(options, decision);
          if (optionId) outcome = { outcome: 'selected', optionId };
        }
      } catch {
        outcome = { outcome: 'cancelled' };
      }
    }

    try {
      sendResponse(msg.id, { outcome });
    } catch {}
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.method) {
      if (msg.id !== undefined) {
        if (msg.method === 'session/request_permission') {
          void handlePermissionRequest(msg);
        } else {
          try { sendError(msg.id, -32601, `Unsupported method: ${msg.method}`); } catch {}
        }
        return;
      }
      if (msg.method === 'session/update') {
        handleUpdate(msg.params);
      }
      return;
    }

    if (msg.id !== undefined) {
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (msg.error) {
        waiter.reject(new Error(msg.error.message || 'Antigravity request failed'));
      } else {
        waiter.resolve(msg.result);
      }
    }
  }

  async function ensureTransport() {
    if (closed) throw new Error('Antigravity adapter is closed');
    if (initPromise) return initPromise;
    if (!executable) throw new Error('Antigravity executable is not configured');

    const spawned = spawnImpl(executable, ['acp', '--stdio', '--disable-telemetry'], {
      cwd,
      env: enrichAdapterEnv(env, executable),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    child = spawned;

    const parser = createNdjsonParser({
      onOverflow() {
        stopProcessTree(spawned, true);
      },
      onMessage: handleMessage,
    });

    spawned.stdout?.setEncoding('utf8');
    spawned.stdout?.on('data', chunk => parser.push(chunk));
    spawned.stderr?.on('data', () => {});
    spawned.stdin?.on('error', () => {});

    const onProcessStopped = err => {
      if (child === spawned) {
        child = null;
        initPromise = null;
      }
      rejectAllPending(err);
    };

    spawned.once('error', error => {
      onProcessStopped(new Error(`Antigravity could not start: ${error.code ?? error.message ?? 'unknown error'}`));
    });
    spawned.once('exit', () => {
      onProcessStopped(new Error('Antigravity process stopped'));
    });

    initPromise = (async () => {
      const initResult = await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'rokbot', version: '1.0.0' },
      });
      agentCapabilities = initResult?.agentCapabilities ?? {};
      return initResult;
    })().catch(err => {
      initPromise = null;
      if (child === spawned) {
        stopProcessTree(spawned, false);
        child = null;
      }
      throw err;
    });

    return initPromise;
  }

  async function ensureSession(requestedSessionId) {
    if (sessionId && (!requestedSessionId || requestedSessionId === sessionId)) {
      return sessionId;
    }
    if (requestedSessionId && agentCapabilities.loadSession) {
      try {
        const loaded = await sendRequest('session/load', {
          sessionId: requestedSessionId,
          cwd,
          mcpServers: [],
        });
        sessionId = loaded?.sessionId ?? requestedSessionId;
        if (Array.isArray(loaded?.models?.availableModels) && loaded.models.availableModels.length > 0) {
          emit({
            type: 'models_discovered',
            engine: 'antigravity',
            models: loaded.models.availableModels
              .map(m => ({ id: String(m.modelId ?? m.id ?? '').trim(), name: String(m.name ?? m.modelId ?? m.id ?? '').trim() }))
              .filter(m => m.id),
            currentModelId: String(loaded.models.currentModelId ?? ''),
          });
        }
        return sessionId;
      } catch {}
    }
    const created = await sendRequest('session/new', {
      cwd,
      mcpServers: [],
    });
    sessionId = created?.sessionId ?? null;
    if (!sessionId) throw new Error('Antigravity did not return a sessionId');
    if (Array.isArray(created?.models?.availableModels) && created.models.availableModels.length > 0) {
      emit({
        type: 'models_discovered',
        engine: 'antigravity',
        models: created.models.availableModels
          .map(m => ({ id: String(m.modelId ?? m.id ?? '').trim(), name: String(m.name ?? m.modelId ?? m.id ?? '').trim() }))
          .filter(m => m.id),
        currentModelId: String(created.models.currentModelId ?? ''),
      });
    }
    return sessionId;
  }

  return {
    engine: 'antigravity',
    get externalSessionId() {
      return sessionId;
    },
    async send(prompt, opts = {}) {
      if (closed) throw new Error('Antigravity adapter is closed');
      if (activeTurn) throw new Error('Antigravity turn is already running');

      await ensureTransport();
      const activeSessionId = await ensureSession(opts.externalSessionId);
      const effectivePermMode = normalizePermissionMode(opts.permissionMode ?? permissionMode);
      const effectiveModel = opts.model ?? model;

      if (effectiveModel && effectiveModel !== appliedModel) {
        await sendRequest('session/set_model', {
          sessionId: activeSessionId,
          modelId: effectiveModel,
        }).then(() => {
          appliedModel = effectiveModel;
        }).catch(() => {});
      }

      const turnState = {
        text: '',
        cancelled: false,
        permissionMode: effectivePermMode,
        model: effectiveModel,
      };
      activeTurn = turnState;

      emit({ type: 'turn_started', externalSessionId: activeSessionId });

      try {
        const result = await sendRequest('session/prompt', {
          sessionId: activeSessionId,
          prompt: [{ type: 'text', text: String(prompt ?? '') }],
        }, 0);

        const status = turnState.cancelled || result?.stopReason === 'cancelled'
          ? 'interrupted'
          : 'completed';
        if (turnState.text) {
          emit({ type: 'assistant_message', text: turnState.text });
        }
        emit({
          type: 'turn_completed',
          status,
          stopReason: result?.stopReason,
          text: turnState.text,
          externalSessionId: activeSessionId,
        });
        return {
          externalSessionId: activeSessionId,
          status,
          stopReason: result?.stopReason,
          text: turnState.text,
        };
      } catch (err) {
        if (turnState.cancelled) {
          emit({
            type: 'turn_completed',
            status: 'interrupted',
            text: turnState.text,
            externalSessionId: activeSessionId,
          });
          return {
            externalSessionId: activeSessionId,
            status: 'interrupted',
            text: turnState.text,
          };
        }
        emit({ type: 'error', message: err.message });
        emit({
          type: 'turn_completed',
          status: 'failed',
          error: err.message,
          externalSessionId: activeSessionId,
        });
        return {
          externalSessionId: activeSessionId,
          status: 'failed',
          error: err.message,
          text: turnState.text,
        };
      } finally {
        if (activeTurn === turnState) activeTurn = null;
      }
    },
    async cancel() {
      if (!activeTurn) return;
      activeTurn.cancelled = true;
      if (child && sessionId) {
        try {
          sendNotification('session/cancel', { sessionId });
        } catch {}
      }
    },
    async close() {
      closed = true;
      if (activeTurn) activeTurn.cancelled = true;
      const current = child;
      child = null;
      initPromise = null;
      rejectAllPending(new Error('Antigravity adapter closed'));
      if (current) {
        try { current.stdin?.end(); } catch {}
        stopProcessTree(current, false);
        const timer = setTimeout(() => {
          if (!current.killed && current.exitCode === null) {
            stopProcessTree(current, true);
          }
        }, 2000);
        timer.unref?.();
      }
    },
  };
}
