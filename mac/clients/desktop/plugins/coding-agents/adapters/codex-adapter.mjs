import { CodexProcess, findCodex as findRawCodex } from '../../../codex-process.mjs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { collectVersionManagerBinDirs, enrichAdapterEnv, normalizePermissionMode } from './base.mjs';

export function findCodex({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  if (platform === 'win32') return findRawCodex({ env, home, platform });
  const extra = collectVersionManagerBinDirs(home, platform);
  const mergedPath = [...new Set([...(env?.PATH ?? '').split(':').filter(Boolean), ...extra])].join(':');
  return findRawCodex({ env: { ...env, PATH: mergedPath }, home, platform });
}

export const CODEX_APP = Object.freeze({
  id: 'codex',
  name: 'Codex',
  bundleId: 'com.openai.codex',
});

/**
 * Detect whether the local `codex` CLI is installed and usable.
 */
export async function detectCodex({
  env = process.env,
  home,
  platform = process.platform,
  findExecutable = findCodex,
} = {}) {
  const executable = await findExecutable({ env, home, platform });
  return {
    ...CODEX_APP,
    available: Boolean(executable),
    executable: executable ?? null,
  };
}

/**
 * Read local Codex CLI configuration (`~/.codex/config.toml` & `models_cache.json`).
 */
export async function discoverCodexModels({
  home = homedir(),
  env = process.env,
  readFileImpl = readFile,
} = {}) {
  const codexHome = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim()
    ? env.CODEX_HOME.trim()
    : (home ? path.join(home, '.codex') : '');
  let defaultModel = '';
  let defaultEffort = '';
  const models = [];
  const seen = new Set();

  if (codexHome) {
    try {
      const toml = await readFileImpl(path.join(codexHome, 'config.toml'), 'utf8');
      const m = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(String(toml ?? ''));
      if (m?.[1]?.trim()) {
        defaultModel = m[1].trim();
        seen.add(defaultModel);
        models.push({ id: defaultModel, name: `${defaultModel} (CLI 默认)`, isDefault: true });
      }
      const eff = /^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m.exec(String(toml ?? ''));
      if (eff?.[1]?.trim()) {
        defaultEffort = eff[1].trim().toLowerCase();
      }
    } catch {}

    try {
      const cache = JSON.parse(await readFileImpl(path.join(codexHome, 'models_cache.json'), 'utf8'));
      const list = Array.isArray(cache) ? cache : (Array.isArray(cache?.models) ? cache.models : []);
      for (const entry of list) {
        const id = String(typeof entry === 'string' ? entry : (entry?.slug ?? entry?.id ?? entry?.model ?? '')).trim();
        const name = String(typeof entry === 'string' ? entry : (entry?.display_name ?? entry?.name ?? id)).trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({ id, name: name || id });
      }
    } catch {}
  }

  return { models, defaultModel, ...(defaultEffort ? { defaultEffort } : {}) };
}

function mapPermissionConfig(permissionMode, cwd) {
  const mode = normalizePermissionMode(permissionMode);
  if (mode === 'acceptEdits') {
    return {
      approvalPolicy: 'on-failure',
      sandbox: 'workspace-write',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: true },
    };
  }
  if (mode === 'plan') {
    return {
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      sandboxPolicy: { type: 'readOnly' },
    };
  }
  return {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: true },
  };
}

function formatInputAnswers(questions, response) {
  const source = response && typeof response === 'object' && response.answers && typeof response.answers === 'object'
    ? response.answers
    : (response && typeof response === 'object' ? response : {});
  const out = {};
  for (const question of questions ?? []) {
    const id = question?.id;
    if (!id) continue;
    const raw = source[id];
    const list = Array.isArray(raw)
      ? raw.map(String)
      : (Array.isArray(raw?.answers) ? raw.answers.map(String) : (raw != null ? [String(raw)] : []));
    out[id] = { answers: list };
  }
  return { answers: out };
}

/**
 * Create a session adapter wrapping `codex app-server` via `CodexProcess`.
 */
export function createCodexSessionAdapter({
  executable,
  cwd,
  permissionMode = 'default',
  model,
  effort,
  onEvent = () => {},
  onApprovalRequest,
  onInputRequest,
  processFactory = options => new CodexProcess(options),
  env = process.env,
} = {}) {
  let proc = null;
  let readyPromise = null;
  let closed = false;
  let threadId = null;
  let activeTurn = null;

  function emit(event) {
    try {
      onEvent(event);
    } catch {}
  }

  function settleTurn(result) {
    if (!activeTurn) return;
    const current = activeTurn;
    activeTurn = null;
    current.resolve(result);
  }

  function failTurn(err) {
    if (!activeTurn) return;
    const current = activeTurn;
    activeTurn = null;
    current.reject(err);
  }

  function handleNotification({ method, params: p = {} }) {
    if (threadId && p.threadId && p.threadId !== threadId) return;

    if (method === 'turn/started') {
      if (activeTurn) activeTurn.turnId = p.turn?.id ?? activeTurn.turnId;
      emit({ type: 'turn_started', turnId: p.turn?.id, threadId: p.threadId ?? threadId, externalSessionId: threadId });
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const text = String(p.delta ?? p.text ?? '');
      if (text && activeTurn) activeTurn.text += text;
      if (text) emit({ type: 'text_delta', text, itemId: p.itemId });
      return;
    }

    if (method.startsWith('item/reasoning/')) {
      const text = String(p.delta ?? p.text ?? '');
      if (text) emit({ type: 'thought_delta', text, itemId: p.itemId });
      return;
    }

    if (method === 'item/started' && p.item) {
      const item = p.item;
      if (item.type === 'commandExecution' || item.type === 'mcpToolCall' || item.type === 'dynamicToolCall' || item.type === 'toolCall') {
        emit({
          type: 'tool_call',
          id: item.id,
          name: item.tool ?? item.name ?? item.type,
          title: item.command ? String(item.command) : (item.tool ?? item.name ?? item.type),
          status: 'running',
          input: item.arguments ?? item.input,
        });
      }
      return;
    }

    if (method === 'item/completed' && p.item) {
      const item = p.item;
      if (item.type === 'agentMessage') {
        const text = String(item.text ?? '');
        if (activeTurn && text) activeTurn.finalText = text;
        emit({ type: 'assistant_message', text, phase: item.phase, itemId: item.id });
      } else if (item.type === 'reasoning') {
        const text = Array.isArray(item.summary)
          ? item.summary.join('\n')
          : String(item.text ?? item.summary ?? '');
        if (text) emit({ type: 'thought', text, itemId: item.id });
      } else if (item.type === 'commandExecution') {
        emit({
          type: 'tool_call',
          id: item.id,
          name: 'commandExecution',
          title: String(item.command ?? 'commandExecution'),
          status: item.status ?? 'completed',
          exitCode: item.exitCode,
          output: item.aggregatedOutput ?? item.output,
        });
      } else if (item.type === 'fileChange') {
        emit({
          type: 'file_change',
          id: item.id,
          status: item.status ?? 'completed',
          changes: Array.isArray(item.changes) ? item.changes : [],
        });
      } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall' || item.type === 'toolCall') {
        emit({
          type: 'tool_call',
          id: item.id,
          name: item.tool ?? item.name ?? item.type,
          title: item.tool ?? item.name ?? item.type,
          status: item.status ?? 'completed',
          input: item.arguments ?? item.input,
          output: item.result ?? item.output,
        });
      }
      return;
    }

    if (method === 'turn/completed') {
      const rawStatus = p.turn?.status ?? 'completed';
      const status = rawStatus === 'completed'
        ? 'completed'
        : (rawStatus === 'interrupted' ? 'interrupted' : 'failed');
      const error = p.turn?.error?.message;
      const text = activeTurn?.finalText || activeTurn?.text || '';
      const turnId = p.turn?.id ?? activeTurn?.turnId;
      emit({
        type: 'turn_completed',
        status,
        error,
        text,
        turnId,
        externalSessionId: threadId,
      });
      settleTurn({ externalSessionId: threadId, turnId, status, text, error });
      return;
    }

    if (method === 'error') {
      const message = p.error?.message ?? p.message ?? 'Codex error';
      emit({ type: 'error', message });
    }
  }

  async function handleServerRequest(message) {
    if (!proc) return;
    const { id, method, params = {} } = message;

    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      const kind = method === 'item/fileChange/requestApproval' ? 'file_change' : 'command';
      const title = kind === 'file_change' ? 'Approve file changes' : 'Approve command execution';
      const commandText = kind === 'command'
        ? (Array.isArray(params.command) ? params.command.join(' ') : String(params.command ?? '').trim())
        : '';
      const filePath = kind === 'file_change' && Array.isArray(params.changes) && params.changes[0]?.path
        ? String(params.changes[0].path)
        : '';
      const detail = kind === 'file_change'
        ? (params.reason ?? JSON.stringify(params.changes ?? params))
        : (commandText || String(params.reason ?? ''));
      let decision = 'decline';
      if (typeof onApprovalRequest === 'function') {
        try {
          const result = await onApprovalRequest({
            id: String(id),
            kind,
            title,
            detail,
            ...(commandText ? { command: commandText } : {}),
            ...(filePath ? { filePath } : {}),
            ...(params.cwd ? { cwd: String(params.cwd) } : {}),
            rawInput: params,
            rawParams: params,
          });
          const raw = typeof result === 'string' ? result : result?.decision;
          decision = raw === 'allow_session' ? 'acceptForSession' : raw === 'allow' ? 'accept' : 'decline';
        } catch {
          decision = 'decline';
        }
      }
      try {
        proc.respond(id, { decision });
      } catch {}
      return;
    }

    if (method === 'item/tool/requestUserInput') {
      const questions = Array.isArray(params.questions) ? params.questions : [];
      let answerPayload = { answers: {} };
      if (typeof onInputRequest === 'function') {
        try {
          const response = await onInputRequest(questions, params);
          answerPayload = formatInputAnswers(questions, response);
        } catch {
          answerPayload = { answers: {} };
        }
      }
      try {
        proc.respond(id, answerPayload);
      } catch {}
      return;
    }

    if (method === 'item/permissions/requestApproval') {
      try { proc.respond(id, { permissions: {}, scope: 'turn' }); } catch {}
      return;
    }

    if (method === 'mcpServer/elicitation/request') {
      try { proc.respond(id, { action: 'decline', content: null }); } catch {}
      return;
    }

    try {
      proc.send({ id, error: { code: -32601, message: 'Unsupported interactive request' } });
    } catch {}
  }

  async function ensureConnected() {
    if (closed) throw new Error('Codex adapter is closed');
    if (readyPromise) return readyPromise;
    if (!executable) throw new Error('Codex executable is not configured');

    proc = processFactory({
      executable,
      cwd,
      env: enrichAdapterEnv(env, executable),
      onEvent: handleNotification,
      onRequest: msg => {
        void handleServerRequest(msg);
      },
      onExit: error => {
        readyPromise = null;
        proc = null;
        if (activeTurn) {
          const err = error instanceof Error ? error : new Error('Codex process stopped');
          emit({ type: 'error', message: err.message });
          failTurn(err);
        }
      },
    });

    readyPromise = proc.initialize()
      .then(() => proc)
      .catch(error => {
        readyPromise = null;
        const current = proc;
        proc = null;
        current?.close?.();
        throw error;
      });
    return readyPromise;
  }

  return {
    engine: 'codex',
    get externalSessionId() {
      return threadId;
    },
    async send(prompt, opts = {}) {
      if (closed) throw new Error('Codex adapter is closed');
      if (activeTurn) throw new Error('Codex turn is already running');
      const client = await ensureConnected();

      const effectiveModel = opts.model ?? model;
      const effectiveEffort = String(opts.effort ?? effort ?? '').trim().toLowerCase();
      const permConfig = mapPermissionConfig(opts.permissionMode ?? permissionMode, cwd);
      const requestedSessionId = opts.externalSessionId ?? threadId;

      if (requestedSessionId && requestedSessionId !== threadId) {
        await client.request('thread/resume', {
          threadId: requestedSessionId,
          cwd,
          approvalPolicy: permConfig.approvalPolicy,
          sandbox: permConfig.sandbox,
          ...(effectiveModel ? { model: effectiveModel } : {}),
        });
        threadId = requestedSessionId;
      } else if (!threadId) {
        const started = await client.request('thread/start', {
          cwd,
          approvalPolicy: permConfig.approvalPolicy,
          sandbox: permConfig.sandbox,
          ...(effectiveModel ? { model: effectiveModel } : {}),
        });
        threadId = started?.thread?.id ?? null;
      }

      const turnPromise = new Promise((resolve, reject) => {
        activeTurn = {
          turnId: null,
          text: '',
          finalText: '',
          resolve,
          reject,
        };
      });

      try {
        const turnStarted = await client.request('turn/start', {
          threadId,
          input: [{ type: 'text', text: String(prompt ?? '') }],
          cwd,
          approvalPolicy: permConfig.approvalPolicy,
          sandboxPolicy: permConfig.sandboxPolicy,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(/^(low|medium|high|xhigh|minimal)$/.test(effectiveEffort) ? { effort: effectiveEffort } : {}),
        });
        if (activeTurn && turnStarted?.turn?.id) {
          activeTurn.turnId = turnStarted.turn.id;
        }
      } catch (error) {
        failTurn(error);
      }

      return turnPromise;
    },
    async cancel() {
      if (!activeTurn) return;
      const turnId = activeTurn.turnId;
      if (proc && threadId && turnId) {
        await proc.request('turn/interrupt', { threadId, turnId }).catch(() => {});
      }
      if (activeTurn) {
        const current = activeTurn;
        emit({
          type: 'turn_completed',
          status: 'interrupted',
          turnId: current.turnId,
          externalSessionId: threadId,
        });
        settleTurn({
          externalSessionId: threadId,
          turnId: current.turnId,
          status: 'interrupted',
          text: current.finalText || current.text || '',
        });
      }
    },
    async close() {
      closed = true;
      if (activeTurn) {
        settleTurn({
          externalSessionId: threadId,
          turnId: activeTurn.turnId,
          status: 'interrupted',
          text: activeTurn.finalText || activeTurn.text || '',
        });
      }
      const current = proc;
      proc = null;
      readyPromise = null;
      current?.close?.();
    },
  };
}
