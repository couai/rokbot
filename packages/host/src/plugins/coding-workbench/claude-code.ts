import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildCliProbeEnv, probeCliBinary } from './codex-bridge.js';
import { stripParentAgentEnv } from './codex-app-server.js';
import type { WorkbenchEngineInfo, WorkbenchModelOption, WorkbenchPermissionMode } from './types.js';

export async function probeClaudeCli(options?: {
  env?: NodeJS.ProcessEnv;
  customPath?: string;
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
    appBundlePaths,
    homeDir,
  });
  if (probe.available && probe.path) {
    let settingsModel: string | undefined;
    try {
      const raw = JSON.parse(await fs.readFile(path.join(homeDir, '.claude', 'settings.json'), 'utf8')) as {
        model?: unknown;
      };
      if (typeof raw.model === 'string' && raw.model.trim()) settingsModel = raw.model.trim();
    } catch {
      // ignore
    }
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
      models,
    };
  }
  return {
    id: 'claude',
    name: 'Claude Code',
    available: false,
    models: [],
  };
}

export interface ClaudeTurnCallbacks {
  onTextDelta: (text: string) => void;
  onToolUse: (name: string, detail: string) => void;
  onSessionId: (id: string) => void;
  onComplete: (status: 'completed' | 'failed' | 'interrupted', error?: string) => void;
}

export function runClaudeStreamTurn(params: {
  executable: string;
  cwd: string;
  prompt: string;
  permissionMode: WorkbenchPermissionMode;
  model?: string;
  externalSessionId?: string;
  callbacks: ClaudeTurnCallbacks;
}): { cancel: () => void } {
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (params.model) args.push('--model', params.model);
  if (params.externalSessionId) args.push('--resume', params.externalSessionId);
  if (params.permissionMode === 'acceptEdits') args.push('--permission-mode', 'acceptEdits');
  else if (params.permissionMode === 'plan') args.push('--permission-mode', 'plan');
  else if (params.permissionMode === 'fullAccess') args.push('--dangerously-skip-permissions');
  args.push(params.prompt);

  let cancelled = false;
  let buffer = '';
  const child: ChildProcessWithoutNullStreams = spawn(params.executable, args, {
    cwd: params.cwd,
    env: buildCliProbeEnv(params.executable, stripParentAgentEnv(process.env)),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof msg.session_id === 'string' && msg.session_id) {
        params.callbacks.onSessionId(msg.session_id);
      }
      if (msg.type === 'assistant' && msg.message && typeof msg.message === 'object') {
        const content = (msg.message as { content?: unknown[] }).content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            const b = block as { type?: string; text?: string; name?: string; input?: unknown };
            if (b.type === 'text' && b.text) {
              params.callbacks.onTextDelta(b.text);
            } else if (b.type === 'tool_use' && b.name) {
              params.callbacks.onToolUse(b.name, JSON.stringify(b.input ?? {}).slice(0, 400));
            }
          }
        }
      }
    }
  });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c: string) => {
    stderr = (stderr + c).slice(-1000);
  });

  child.on('error', (err) => {
    params.callbacks.onComplete('failed', err.message);
  });
  child.on('exit', (code) => {
    if (cancelled) {
      params.callbacks.onComplete('interrupted');
    } else if (code === 0) {
      params.callbacks.onComplete('completed');
    } else {
      params.callbacks.onComplete('failed', stderr.trim() || `Claude CLI exited with code ${code}`);
    }
  });

  return {
    cancel() {
      cancelled = true;
      if (!child.killed) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    },
  };
}
