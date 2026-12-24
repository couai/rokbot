import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stripParentAgentEnv } from './codex-app-server.js';
import type { WorkbenchEngineInfo, WorkbenchPermissionMode } from './types.js';

export async function probeClaudeCli(options?: { env?: NodeJS.ProcessEnv }): Promise<WorkbenchEngineInfo> {
  const env = options?.env ?? process.env;
  const exeName = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const candidates: string[] = [];
  if (env.ROKBOT_CLAUDE_PATH?.trim()) candidates.push(env.ROKBOT_CLAUDE_PATH.trim());
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, exeName));
  }
  candidates.push(
    path.join(os.homedir(), '.local', 'bin', exeName),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
  );
  for (const candidate of new Set(candidates)) {
    try {
      await fs.access(candidate);
      return {
        id: 'claude',
        name: 'Claude Code',
        available: true,
        executable: candidate,
        models: [
          { id: 'sonnet', name: 'Claude Sonnet (默认)', isDefault: true },
          { id: 'opus', name: 'Claude Opus' },
        ],
      };
    } catch {
      // continue
    }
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
    env: stripParentAgentEnv(process.env),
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
