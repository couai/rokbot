import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  collectVersionManagerBinDirs,
  createNdjsonParser,
  enrichAdapterEnv,
  normalizePermissionMode,
  pickFirstUsable,
  stopProcessTree,
  usableBinary,
} from './base.mjs';

export const CLAUDE_APP = Object.freeze({
  id: 'claude',
  name: 'Claude Code',
  bundleId: 'com.anthropic.claudecode',
});

/**
 * Locate the local `claude` CLI binary across macOS, Linux, and Windows.
 */
export async function findClaude({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  usableFn = usableBinary,
} = {}) {
  const override = typeof env?.ROKBOT_CLAUDE_PATH === 'string' ? env.ROKBOT_CLAUDE_PATH.trim() : '';
  if (override) {
    return (await usableFn(override)) ? override : undefined;
  }

  const candidates = [];
  if (platform === 'win32') {
    const dirs = (env?.PATH ?? env?.Path ?? '').split(';').filter(Boolean);
    for (const dir of dirs) {
      candidates.push(path.win32.join(dir, 'claude.exe'));
      candidates.push(path.win32.join(dir, 'claude.cmd'));
    }
    const appData = env?.APPDATA || (home ? path.win32.join(home, 'AppData', 'Roaming') : '');
    if (appData) {
      candidates.push(path.win32.join(appData, 'npm', 'claude.cmd'));
      candidates.push(path.win32.join(appData, 'npm', 'claude.exe'));
    }
    const localAppData = env?.LOCALAPPDATA || (home ? path.win32.join(home, 'AppData', 'Local') : '');
    if (localAppData) {
      candidates.push(path.win32.join(localAppData, 'Programs', 'claude', 'claude.exe'));
    }
    const userProfile = env?.USERPROFILE || home;
    if (userProfile) {
      candidates.push(path.win32.join(userProfile, '.local', 'bin', 'claude.exe'));
      candidates.push(path.win32.join(userProfile, '.claude', 'local', 'claude.exe'));
    }
  } else {
    const dirs = (env?.PATH ?? '').split(':').filter(Boolean);
    for (const dir of dirs) {
      candidates.push(path.posix.join(dir, 'claude'));
    }
    if (home) {
      candidates.push(path.posix.join(home, '.local', 'bin', 'claude'));
      candidates.push(path.posix.join(home, '.claude', 'local', 'claude'));
    }
    for (const dir of collectVersionManagerBinDirs(home, platform)) {
      candidates.push(path.posix.join(dir, 'claude'));
    }
    candidates.push('/opt/homebrew/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude');
  }

  return pickFirstUsable(candidates, usableFn);
}

/**
 * Detect whether the local `claude` CLI is installed and usable.
 */
export async function detectClaude({
  env = process.env,
  home = homedir(),
  platform = process.platform,
  findExecutable = findClaude,
} = {}) {
  const executable = await findExecutable({ env, home, platform });
  return {
    ...CLAUDE_APP,
    available: Boolean(executable),
    executable: executable ?? null,
  };
}

/**
 * Read local Claude Code CLI configuration (`~/.claude/settings.json`) plus official CLI aliases.
 */
export async function discoverClaudeModels({
  home = homedir(),
  env = process.env,
  readFileImpl = readFile,
} = {}) {
  let defaultModel = '';
  const configDir = typeof env?.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
    ? env.CLAUDE_CONFIG_DIR.trim()
    : (home ? path.join(home, '.claude') : '');
  if (configDir) {
    try {
      const raw = JSON.parse(await readFileImpl(path.join(configDir, 'settings.json'), 'utf8'));
      if (typeof raw?.model === 'string' && raw.model.trim()) {
        defaultModel = raw.model.trim();
      }
    } catch {}
  }

  const models = [];
  const seen = new Set();
  if (defaultModel) {
    seen.add(defaultModel);
    models.push({ id: defaultModel, name: `${defaultModel} (CLI 默认)`, isDefault: true });
  }
  for (const alias of [
    { id: 'opus', name: 'Opus (Claude CLI Alias)' },
    { id: 'sonnet', name: 'Sonnet (Claude CLI Alias)' },
    { id: 'haiku', name: 'Haiku (Claude CLI Alias)' },
  ]) {
    if (!seen.has(alias.id)) {
      seen.add(alias.id);
      models.push(alias);
    }
  }
  return { models, defaultModel };
}

function serializeToolOutput(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const textParts = content
      .filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text);
    if (textParts.length) return textParts.join('\n');
  }
  if (content == null) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

/**
 * Create a session adapter wrapping `claude --print ... stream-json`.
 */
export function createClaudeSessionAdapter({
  executable,
  cwd,
  permissionMode = 'default',
  model,
  effort,
  onEvent = () => {},
  onApprovalRequest,
  spawnImpl = spawn,
  env = process.env,
} = {}) {
  let externalSessionId = null;
  let activeChild = null;
  let activeTurn = null;
  let closed = false;

  function emit(event) {
    try {
      onEvent(event);
    } catch {}
  }

  function terminateChild(child) {
    if (!child) return;
    stopProcessTree(child, false);
    const timer = setTimeout(() => {
      if (!child.killed && child.exitCode === null) {
        stopProcessTree(child, true);
      }
    }, 2000);
    timer.unref?.();
  }

  return {
    engine: 'claude',
    get externalSessionId() {
      return externalSessionId;
    },
    async send(prompt, opts = {}) {
      if (closed) throw new Error('Claude adapter is closed');
      if (activeTurn) throw new Error('Claude turn is already running');
      if (!executable) throw new Error('Claude executable is not configured');

      const effectiveSessionId = opts.externalSessionId ?? externalSessionId;
      const effectiveModel = opts.model ?? model;
      const effectiveEffort = String(opts.effort ?? effort ?? '').trim().toLowerCase();
      const effectivePermMode = normalizePermissionMode(opts.permissionMode ?? permissionMode);

      const args = [
        '--print',
        '--verbose',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--include-partial-messages',
        '--permission-mode', effectivePermMode,
        '--permission-prompts', 'host',
      ];
      if (effectiveSessionId) args.push('--resume', effectiveSessionId);
      if (effectiveModel) args.push('--model', effectiveModel);
      if (/^(low|medium|high|max)$/.test(effectiveEffort)) args.push('--effort', effectiveEffort);

      const child = spawnImpl(executable, args, {
        cwd,
        env: enrichAdapterEnv(env, executable),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      activeChild = child;

      return new Promise((resolve, reject) => {
        let settled = false;
        let cancelled = false;
        let accumulatedText = '';
        let lastAssistantText = '';
        let stderrText = '';

        const finish = (result, err) => {
          if (settled) return;
          settled = true;
          if (activeChild === child) activeChild = null;
          if (activeTurn?.child === child) activeTurn = null;
          if (err) reject(err);
          else resolve(result);
        };

        activeTurn = {
          child,
          cancel() {
            cancelled = true;
            try { child.stdin?.end(); } catch {}
            terminateChild(child);
            emit({
              type: 'turn_completed',
              status: 'interrupted',
              externalSessionId,
            });
            finish({
              externalSessionId,
              status: 'interrupted',
              text: lastAssistantText || accumulatedText,
            });
          },
        };

        async function handleControlRequest(msg) {
          const req = msg.request ?? {};
          let allowed = false;
          if (typeof onApprovalRequest === 'function') {
            try {
              const rawInput = req.input && typeof req.input === 'object' ? req.input : {};
              const command = String(rawInput.command ?? rawInput.cmd ?? '').trim();
              const filePath = String(rawInput.file_path ?? rawInput.path ?? '').trim();
              const result = await onApprovalRequest({
                id: String(msg.request_id ?? ''),
                kind: req.subtype ?? 'permission',
                title: req.tool_name ? `Approve ${req.tool_name}` : 'Approve tool action',
                detail: command || filePath || JSON.stringify(req.input ?? req),
                ...(command ? { command } : {}),
                ...(filePath ? { filePath } : {}),
                rawInput,
                rawParams: msg,
              });
              const decision = typeof result === 'string' ? result : result?.decision;
              allowed = decision === 'allow' || decision === 'allow_session';
            } catch {
              allowed = false;
            }
          }
          if (settled || cancelled || !child.stdin?.writable) return;
          const responsePayload = allowed
            ? { behavior: 'allow', updatedInput: req.input ?? {} }
            : { behavior: 'deny', message: 'User declined permission' };
          try {
            child.stdin.write(`${JSON.stringify({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: msg.request_id,
                response: responsePayload,
              },
            })}\n`);
          } catch {}
        }

        const parser = createNdjsonParser({
          onOverflow() {
            terminateChild(child);
            finish(null, new Error('Claude output exceeded buffer limit'));
          },
          onMessage(msg) {
            if (!msg || typeof msg !== 'object') return;
            if (msg.session_id) externalSessionId = msg.session_id;

            if (msg.type === 'system' && msg.subtype === 'init') {
              if (Array.isArray(msg.slash_commands) || Array.isArray(msg.mcp_servers)) {
                const commands = Array.isArray(msg.slash_commands)
                  ? msg.slash_commands
                      .map(c => (typeof c === 'string'
                        ? { name: c.startsWith('/') ? c : `/${c}`, description: '' }
                        : { name: String(c?.name || '').startsWith('/') ? String(c.name) : `/${String(c?.name || '')}`, description: String(c?.description || '') }))
                      .filter(c => c.name.length > 1)
                  : [];
                const mcpServers = Array.isArray(msg.mcp_servers)
                  ? msg.mcp_servers.map(s => String(typeof s === 'string' ? s : (s?.name || '')).trim()).filter(Boolean)
                  : [];
                if (commands.length > 0 || mcpServers.length > 0) {
                  emit({ type: 'commands_discovered', engine: 'claude', commands, mcpServers });
                }
              }
              emit({
                type: 'turn_started',
                externalSessionId,
                model: msg.model,
              });
              return;
            }

            if (msg.type === 'stream_event' && msg.event) {
              const ev = msg.event;
              if (ev.type === 'content_block_delta' && ev.delta) {
                if (ev.delta.type === 'text_delta' && ev.delta.text) {
                  const text = String(ev.delta.text);
                  accumulatedText += text;
                  emit({ type: 'text_delta', text });
                } else if (ev.delta.type === 'thinking_delta') {
                  const text = String(ev.delta.thinking ?? ev.delta.text ?? '');
                  if (text) emit({ type: 'thought_delta', text });
                }
              }
              return;
            }

            if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
              for (const block of msg.message.content) {
                if (!block || typeof block !== 'object') continue;
                if (block.type === 'tool_use') {
                  emit({
                    type: 'tool_call',
                    id: block.id,
                    name: block.name,
                    title: block.name,
                    status: 'running',
                    input: block.input,
                  });
                } else if (block.type === 'thinking') {
                  const text = String(block.thinking ?? '');
                  if (text) emit({ type: 'thought', text });
                } else if (block.type === 'text') {
                  const text = String(block.text ?? '');
                  if (text) lastAssistantText = text;
                  emit({ type: 'assistant_message', text });
                }
              }
              return;
            }

            if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
              for (const block of msg.message.content) {
                if (block?.type === 'tool_result') {
                  emit({
                    type: 'tool_call',
                    id: block.tool_use_id,
                    status: block.is_error ? 'failed' : 'completed',
                    output: serializeToolOutput(block.content),
                  });
                }
              }
              return;
            }

            if (msg.type === 'control_request') {
              void handleControlRequest(msg);
              return;
            }

            if (msg.type === 'result') {
              try { child.stdin?.end(); } catch {}
              if (msg.is_error) {
                const errMsg = typeof msg.result === 'string' && msg.result
                  ? msg.result
                  : (Array.isArray(msg.errors) && msg.errors.length ? msg.errors.join('; ') : 'Claude turn failed');
                emit({ type: 'error', message: errMsg });
                emit({
                  type: 'turn_completed',
                  status: 'failed',
                  error: errMsg,
                  externalSessionId,
                });
                finish({
                  externalSessionId,
                  status: 'failed',
                  error: errMsg,
                  text: lastAssistantText || accumulatedText,
                });
              } else {
                const finalText = typeof msg.result === 'string' && msg.result
                  ? msg.result
                  : (lastAssistantText || accumulatedText);
                emit({
                  type: 'turn_completed',
                  status: 'completed',
                  text: finalText,
                  externalSessionId,
                });
                finish({
                  externalSessionId,
                  status: 'completed',
                  text: finalText,
                });
              }
            }
          },
        });

        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', chunk => parser.push(chunk));
        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', chunk => {
          if (stderrText.length < 8192) stderrText += chunk;
        });
        child.stdin?.on('error', () => {});

        child.once('error', error => {
          if (settled) return;
          const err = new Error(`Claude could not start: ${error.code ?? error.message ?? 'unknown error'}`);
          emit({ type: 'error', message: err.message });
          finish(null, err);
        });

        child.once('close', code => {
          if (settled) return;
          if (cancelled) {
            finish({
              externalSessionId,
              status: 'interrupted',
              text: lastAssistantText || accumulatedText,
            });
            return;
          }
          if (code === 0) {
            const text = lastAssistantText || accumulatedText;
            emit({ type: 'turn_completed', status: 'completed', text, externalSessionId });
            finish({ externalSessionId, status: 'completed', text });
          } else {
            const errMsg = stderrText.trim() || `Claude exited with code ${code}`;
            emit({ type: 'error', message: errMsg });
            emit({ type: 'turn_completed', status: 'failed', error: errMsg, externalSessionId });
            finish({ externalSessionId, status: 'failed', error: errMsg, text: lastAssistantText || accumulatedText });
          }
        });

        try {
          child.stdin?.write(`${JSON.stringify({
            type: 'user',
            message: { role: 'user', content: String(prompt ?? '') },
          })}\n`);
        } catch (err) {
          finish(null, err);
        }
      });
    },
    async cancel() {
      activeTurn?.cancel();
    },
    async close() {
      closed = true;
      if (activeTurn) activeTurn.cancel();
      if (activeChild) {
        terminateChild(activeChild);
        activeChild = null;
      }
    },
  };
}
