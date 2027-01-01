import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildCliProbeEnv, probeCliBinary, resolveWindowsCommandSpawn } from '../codex-bridge.js';
import { stripParentAgentEnv, terminateChildWithGrace } from './codex-app-server.js';
import type { WorkbenchEngineInfo, WorkbenchModelOption, WorkbenchPermissionMode } from './types.js';

async function readClaudeSettingsModel(homeDir: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(homeDir, '.claude', 'settings.json'), 'utf8')) as {
      model?: unknown;
    };
    const model = typeof raw.model === 'string' ? raw.model.trim() : '';
    return model || undefined;
  } catch {
    return undefined;
  }
}

export async function probeClaudeCli(options?: {
  env?: NodeJS.ProcessEnv;
  customPath?: string;
  extraPaths?: string[];
  homeDir?: string;
}): Promise<WorkbenchEngineInfo> {
  const homeDir = options?.homeDir ?? os.homedir();
  const exeName = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const appBundlePaths =
    process.platform === 'darwin' && options?.env === undefined
      ? [
          path.join(homeDir, '.claude', 'local', 'claude'),
          '/Applications/Claude.app/Contents/Resources/claude-cli/bin/claude',
          path.join(homeDir, 'Applications', 'Claude.app', 'Contents', 'Resources', 'claude-cli', 'bin', 'claude'),
        ]
      : [];

  const probe = await probeCliBinary(exeName, {
    env: options?.env,
    envOverrideKey: 'ROKBOT_CLAUDE_PATH',
    customPath: options?.customPath,
    extraPaths: options?.extraPaths,
    appBundlePaths,
    homeDir,
  });

  if (!probe.available || !probe.path) {
    return {
      id: 'claude',
      name: 'Claude Code',
      available: false,
      models: [],
    };
  }

  const settingsModel = await readClaudeSettingsModel(homeDir);
  const models: WorkbenchModelOption[] = [];
  const seen = new Set<string>();
  if (settingsModel) {
    models.push({ id: settingsModel, name: `${settingsModel} (CLI 默认)`, isDefault: true });
    seen.add(settingsModel);
  }
  for (const fallback of [
    { id: 'sonnet', name: settingsModel ? 'Claude Sonnet' : 'Claude Sonnet (默认)', isDefault: !settingsModel },
    { id: 'opus', name: 'Claude Opus' },
    { id: 'haiku', name: 'Claude Haiku' },
  ]) {
    if (!seen.has(fallback.id)) {
      models.push(fallback);
      seen.add(fallback.id);
    }
  }

  return {
    id: 'claude',
    name: 'Claude Code',
    available: true,
    executable: probe.path,
    version: probe.version,
    defaultModel: settingsModel ?? 'sonnet',
    models,
  };
}

export const MAX_CLAUDE_STDOUT_BUFFER_CHARS = 16 * 1024 * 1024;

export interface ClaudeTurnCallbacks {
  onTextDelta: (text: string) => void;
  onReasoningDelta?: (text: string) => void;
  onToolUse: (name: string, detail: string) => void;
  onToolResult?: (detail: string) => void;
  onSessionId: (id: string) => void;
  onComplete: (status: 'completed' | 'failed' | 'interrupted', error?: string) => void;
}

export function runClaudeStreamTurn(params: {
  executable: string;
  cwd: string;
  prompt: string;
  images?: Array<{ filePath?: string; name?: string }>;
  permissionMode: WorkbenchPermissionMode;
  model?: string;
  externalSessionId?: string;
  callbacks: ClaudeTurnCallbacks;
}): { cancel: () => void } {
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (params.model) args.push('--model', params.model);
  if (params.externalSessionId) args.push('--resume', params.externalSessionId);
  if (params.permissionMode === 'default') args.push('--permission-mode', 'default');
  else if (params.permissionMode === 'acceptEdits') args.push('--permission-mode', 'acceptEdits');
  else if (params.permissionMode === 'plan') args.push('--permission-mode', 'plan');
  else if (params.permissionMode === 'fullAccess') args.push('--dangerously-skip-permissions');

  const imageLines = (params.images ?? [])
    .filter((img) => typeof img.filePath === 'string' && img.filePath.trim())
    .map((img, i) => `- Image ${i + 1}${img.name ? ` (${img.name})` : ''}: ${img.filePath}`);
  const finalPrompt =
    imageLines.length > 0
      ? `Attached images (inspect them using your file reading tool):\n${imageLines.join('\n')}\n\n${params.prompt}`
      : params.prompt;
  args.push(finalPrompt);

  let cancelled = false;
  let settled = false;
  let buffer = '';
  let discardingOversizedLine = false;

  const processStdoutLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg.session_id === 'string' && msg.session_id) {
      params.callbacks.onSessionId(msg.session_id);
    }
    if (msg.type === 'assistant' && msg.message && typeof msg.message === 'object') {
      const content = (msg.message as { content?: unknown[] }).content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as { type?: string; text?: string; thinking?: string; name?: string; input?: unknown };
          if (b.type === 'text' && b.text) {
            params.callbacks.onTextDelta(b.text);
          } else if (b.type === 'thinking' && b.thinking) {
            params.callbacks.onReasoningDelta?.(b.thinking);
          } else if (b.type === 'tool_use' && b.name) {
            params.callbacks.onToolUse(b.name, JSON.stringify(b.input ?? {}).slice(0, 600));
          }
        }
      }
    } else if (msg.type === 'user' && msg.message && typeof msg.message === 'object') {
      const content = (msg.message as { content?: unknown[] }).content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as { type?: string; content?: unknown };
          if (b.type === 'tool_result' && b.content !== undefined) {
            const text =
              typeof b.content === 'string'
                ? b.content
                : JSON.stringify(b.content);
            if (text.trim()) params.callbacks.onToolResult?.(text.slice(0, 600));
          }
        }
      }
    }
  };

  const finish = (status: 'completed' | 'failed' | 'interrupted', error?: string) => {
    if (settled) return;
    settled = true;
    params.callbacks.onComplete(status, error);
  };

  const childEnv = buildCliProbeEnv(params.executable, stripParentAgentEnv(process.env));
  const resolved = resolveWindowsCommandSpawn(params.executable, args, { env: childEnv });
  const child: ChildProcessWithoutNullStreams = spawn(resolved.command, resolved.args, {
    cwd: params.cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  child.stdin?.on('error', () => {
    // Ignore EPIPE / ERR_STREAM_DESTROYED on unused stdin.
  });
  if (child.stdin && child.stdin.writable && !child.stdin.destroyed) {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (discardingOversizedLine) {
      const nlIdx = chunk.indexOf('\n');
      if (nlIdx < 0) return;
      buffer = chunk.slice(nlIdx + 1);
      discardingOversizedLine = false;
    } else {
      buffer += chunk;
    }
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = idx > MAX_CLAUDE_STDOUT_BUFFER_CHARS ? '' : buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line) processStdoutLine(line);
    }
    if (buffer.length > MAX_CLAUDE_STDOUT_BUFFER_CHARS) {
      buffer = '';
      discardingOversizedLine = true;
    }
  });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c: string) => {
    stderr = (stderr + c).slice(-4096);
  });

  child.on('error', (err) => {
    finish('failed', err.message);
  });
  // Wait for 'close' (not 'exit') so stdout/stderr NDJSON streams flush completely first.
  child.on('close', (code) => {
    if (!discardingOversizedLine && buffer.trim()) {
      const tail = buffer;
      buffer = '';
      processStdoutLine(tail);
    }
    if (cancelled) {
      finish('interrupted');
    } else if (code === 0) {
      finish('completed');
    } else {
      finish('failed', stderr.trim() || `Claude CLI exited with code ${code}`);
    }
  });

  return {
    cancel() {
      cancelled = true;
      terminateChildWithGrace(child);
    },
  };
}
