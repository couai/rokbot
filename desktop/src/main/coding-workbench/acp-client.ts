import os from 'node:os';
import path from 'node:path';
import {
  resolveContainedAcpPath,
  SharedAcpConnection,
  type SharedAcpMcpConfig,
  type SharedAcpPermissionDecision,
  type SharedAcpPermissionOption,
} from '@rokbot/protocol/acp';
import { probeCliBinary, resolveWindowsCommandSpawn } from '../codex-bridge.js';
import { stripParentAgentEnv } from './codex-app-server.js';
import type {
  WorkbenchApprovalDecision,
  WorkbenchEngineInfo,
  WorkbenchPermissionMode,
} from './types.js';

export type AcpMcpInjectionConfig = SharedAcpMcpConfig;

export interface AcpToolCallUpdate {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: string;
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

function pickOption(options: readonly SharedAcpPermissionOption[], preferredKinds: string[]): SharedAcpPermissionOption | undefined {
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
        : process.platform === 'win32'
          ? [path.join(homeDir, '.local', 'bin', 'agy.exe'), path.join(homeDir, '.local', 'bin', 'agy.cmd')]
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
 * Desktop Coding Workbench ACP client delegating directly to the shared
 * `SharedAcpConnection` in `@rokbot/protocol/acp`.
 */
export class AcpAgentClient {
  private readonly conn: SharedAcpConnection;

  constructor(private readonly opts: AcpAgentClientOptions) {
    const cleanEnv = stripParentAgentEnv(opts.env ?? process.env);
    if (process.platform !== 'win32') {
      const exeDir = path.dirname(opts.executable);
      const existingPath = cleanEnv.PATH ?? '';
      cleanEnv.PATH = [exeDir, path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', existingPath]
        .filter(Boolean)
        .join(':');
    }
    const spawnSpec =
      process.platform === 'win32'
        ? resolveWindowsCommandSpawn(opts.executable, opts.args ?? [], { env: cleanEnv })
        : { command: opts.executable, args: opts.args ?? [] };

    this.conn = new SharedAcpConnection({
      command: spawnSpec.command,
      args: spawnSpec.args,
      cwd: opts.cwd,
      env: cleanEnv,
      mcpConfig: opts.mcpConfig,
      clientName: 'rokbot-workbench',
      clientVersion: '0.3.8',
      validatePath: (relPath) => resolveContainedAcpPath(opts.cwd, relPath),
      callbacks: {
        onUpdate: (update) => {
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
        onPermissionRequest: async (req): Promise<SharedAcpPermissionDecision> => {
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
