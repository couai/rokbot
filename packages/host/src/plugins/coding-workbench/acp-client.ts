import os from 'node:os';
import path from 'node:path';
import { AcpAgentConnection } from '../../kernel/acp/client.js';
import type { AcpMcpInjectionConfig, AcpPermissionDecision, AcpPermissionOption, AcpSessionUpdate } from '../../kernel/acp/types.js';
import { probeCliBinary } from './codex-bridge.js';
import type {
  WorkbenchApprovalDecision,
  WorkbenchEngineInfo,
  WorkbenchPermissionMode,
} from './types.js';

export type { AcpMcpInjectionConfig };

export interface AcpToolCallUpdate {
  toolCallId: string;
  title?: string;
  kind?: 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | string;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | string;
  command?: string;
  text?: string;
  changes?: Array<{ path: string; kind?: string; diff?: string }>;
}

export interface AcpAgentClientCallbacks {
  onTextDelta: (text: string) => void;
  onThoughtDelta: (text: string) => void;
  onToolCall: (update: AcpToolCallUpdate) => void;
  onApprovalRequest: (req: {
    id: string;
    kind: 'command' | 'file_change';
    title: string;
    detail: string;
    command?: string;
    filePath?: string;
    cwd?: string;
  }) => Promise<WorkbenchApprovalDecision>;
  onExit: (err?: Error) => void;
}

export interface AcpAgentClientOptions {
  executable: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  permissionMode?: WorkbenchPermissionMode;
  mcpConfig?: AcpMcpInjectionConfig | null;
  callbacks: AcpAgentClientCallbacks;
}

function parseCommandString(raw: string): { command: string; args: string[] } | null {
  const s = raw.trim();
  if (!s) return null;
  const parts: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        parts.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  if (parts.length === 0) return null;
  return { command: parts[0]!, args: parts.slice(1) };
}

function pickOption(options: readonly AcpPermissionOption[], preferredKinds: string[]): AcpPermissionOption | undefined {
  return options.find((o) => o.kind && preferredKinds.includes(o.kind)) ?? options[0];
}

export interface ProbedAcpEngines {
  agy: WorkbenchEngineInfo & { defaultArgs: string[] };
  acp: WorkbenchEngineInfo & { defaultArgs: string[]; agentLabel?: string };
}

export async function probeAcpEngines(options?: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  customAgyPath?: string;
  customAcpCommand?: string;
}): Promise<ProbedAcpEngines> {
  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;
  const agyExeName = process.platform === 'win32' ? 'agy.exe' : 'agy';

  const agyProbe = await probeCliBinary(agyExeName, {
    env,
    envOverrideKey: 'ROKBOT_AGY_PATH',
    customPath: options?.customAgyPath,
    appBundlePaths:
      process.platform === 'darwin'
        ? [path.join(homeDir, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy']
        : [path.join(homeDir, '.local', 'bin', agyExeName)],
    homeDir,
  });

  const agyInfo: ProbedAcpEngines['agy'] = {
    id: 'agy',
    name: 'Antigravity (ACP)',
    available: agyProbe.available,
    executable: agyProbe.path,
    defaultArgs: ['acp'],
    models: [],
  };

  let acpInfo: ProbedAcpEngines['acp'] = {
    id: 'acp',
    name: 'ACP Agent',
    available: false,
    defaultArgs: [],
    models: [],
  };

  const customParsed = parseCommandString(options?.customAcpCommand || env.ROKBOT_ACP_COMMAND || '');
  if (customParsed) {
    acpInfo = {
      id: 'acp',
      name: `ACP (${path.basename(customParsed.command)})`,
      available: true,
      executable: customParsed.command,
      defaultArgs: customParsed.args,
      agentLabel: path.basename(customParsed.command),
      models: [],
    };
  } else {
    const candidates: Array<{ bin: string; args: string[]; label: string }> = [
      { bin: 'gemini', args: ['--experimental-acp'], label: 'Gemini CLI' },
      { bin: 'claude-agent-acp', args: [], label: 'Claude ACP' },
      { bin: 'codex-acp', args: [], label: 'Codex ACP' },
      { bin: 'opencode', args: ['acp'], label: 'OpenCode' },
    ];
    for (const c of candidates) {
      const exe = process.platform === 'win32' ? `${c.bin}.exe` : c.bin;
      const p = await probeCliBinary(exe, { env, homeDir });
      if (p.available && p.path) {
        acpInfo = {
          id: 'acp',
          name: `ACP (${c.label})`,
          available: true,
          executable: p.path,
          defaultArgs: c.args,
          agentLabel: c.label,
          models: [],
        };
        break;
      }
    }
  }

  return { agy: agyInfo, acp: acpInfo };
}

/**
 * Backward-compatible Coding Workbench adapter backed by the shared hardened
 * `AcpAgentConnection` in `kernel/acp/client.ts`.
 */
export class AcpAgentClient {
  private readonly conn: AcpAgentConnection;

  constructor(private readonly opts: AcpAgentClientOptions) {
    this.conn = new AcpAgentConnection({
      executable: opts.executable,
      args: opts.args,
      cwd: opts.cwd,
      env: opts.env,
      sandbox: 'none',
      mcpConfig: opts.mcpConfig,
      clientName: 'rokbot-workbench',
      clientVersion: '0.2.1',
      callbacks: {
        onUpdate: (update: AcpSessionUpdate) => {
          if (update.type === 'agent_message_chunk') {
            opts.callbacks.onTextDelta(update.text);
          } else if (update.type === 'agent_thought_chunk') {
            opts.callbacks.onThoughtDelta(update.text);
          } else if (update.type === 'tool_call' || update.type === 'tool_call_update') {
            const tc = update.toolCall;
            opts.callbacks.onToolCall({
              toolCallId: tc.toolCallId,
              title: tc.title,
              kind: tc.kind,
              status: tc.status,
              command: tc.command,
              text: tc.text,
              changes: tc.changes,
            });
          }
        },
        onPermissionRequest: async (req): Promise<AcpPermissionDecision> => {
          if (opts.permissionMode === 'fullAccess') {
            const allow = pickOption(req.options, ['allow_always', 'allow_once']);
            return allow?.optionId
              ? { outcome: 'selected', optionId: allow.optionId }
              : { outcome: 'cancelled' };
          }
          const isFileChange =
            req.method === 'fs/write_text_file' ||
            req.kind === 'edit' ||
            req.kind === 'delete' ||
            req.kind === 'move';
          const decision = await opts.callbacks.onApprovalRequest({
            id: req.id,
            kind: isFileChange ? 'file_change' : 'command',
            title: req.title,
            detail: req.detail,
            command: req.command,
            filePath: req.filePath,
            cwd: req.cwd,
          });
          if (decision === 'decline') {
            const rej = pickOption(req.options, ['reject_once', 'reject_always']);
            return rej?.optionId
              ? { outcome: 'selected', optionId: rej.optionId }
              : { outcome: 'cancelled' };
          }
          const chosen =
            decision === 'acceptForSession'
              ? pickOption(req.options, ['allow_always', 'allow_once'])
              : pickOption(req.options, ['allow_once', 'allow_always']);
          return chosen?.optionId
            ? { outcome: 'selected', optionId: chosen.optionId }
            : { outcome: 'cancelled' };
        },
        onExit: (err) => opts.callbacks.onExit(err),
      },
    });
  }

  get activeSessionId(): string | null {
    return this.conn.activeSessionId;
  }

  async start(): Promise<void> {
    await this.conn.start();
  }

  async ensureSession(cwd: string, externalSessionId?: string): Promise<string> {
    return this.conn.ensureSession(cwd, externalSessionId);
  }

  async promptTurn(prompt: string): Promise<{ stopReason?: string }> {
    const res = await this.conn.promptTurn(prompt);
    return { stopReason: res.stopReason };
  }

  cancel(): void {
    this.conn.cancel();
  }

  close(): void {
    this.conn.close();
  }
}
