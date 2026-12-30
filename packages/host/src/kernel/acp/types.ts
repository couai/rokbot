export type AcpSandboxMode = 'workspace-write' | 'read-only' | 'none';

export const ACP_SETTINGS_SCOPE = 'acp_agents';

export interface AcpMcpInjectionConfig {
  url: string;
  token: string;
  name?: string;
  stdioBridgeCommand?: {
    command: string;
    args: string[];
    env?: Record<string, string>;
  };
}

export type AcpAccessScope = 'admin' | 'all';

export interface AcpAgentProfile {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  defaultMode?: string;
  defaultModel?: string;
  sandbox: AcpSandboxMode;
  accessScope?: AcpAccessScope;
  allowedAgentIds?: string[];
  allowedCwds?: string[];
  extraReadPaths?: string[];
  extraWritePaths?: string[];
  idleTtlMs?: number;
  injectRokbotMcp?: boolean;
  timeoutMs?: number;
  enabled: boolean;
  presetId?: string;
  description?: string;
  updatedAtMs?: number;
}

export interface AcpAgentPreset {
  id: string;
  name: string;
  description: string;
  command: string;
  args: string[];
  sandbox: AcpSandboxMode;
  recommendedReadPaths?: string[];
  installHint?: string;
  docsUrl?: string;
}

export const BUILTIN_ACP_PRESETS: readonly AcpAgentPreset[] = [
  {
    id: 'claude-code',
    name: 'Claude Code (ACP)',
    description: 'Anthropic Claude Code via claude-agent-acp bridge',
    command: 'claude-agent-acp',
    args: [],
    sandbox: 'workspace-write',
    recommendedReadPaths: ['~/.claude'],
    installHint: 'npm i -g @zed-industries/claude-agent-acp',
  },
  {
    id: 'codex',
    name: 'Codex CLI (ACP)',
    description: 'OpenAI Codex CLI via codex-acp bridge',
    command: 'codex-acp',
    args: [],
    sandbox: 'workspace-write',
    recommendedReadPaths: ['~/.codex'],
    installHint: 'npm i -g @zed-industries/codex-acp',
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI (ACP)',
    description: 'Google Gemini CLI with --experimental-acp',
    command: 'gemini',
    args: ['--experimental-acp'],
    sandbox: 'workspace-write',
    recommendedReadPaths: ['~/.gemini'],
    installHint: 'npm i -g @google/gemini-cli',
  },
  {
    id: 'opencode',
    name: 'OpenCode (ACP)',
    description: 'OpenCode coding agent via acp subcommand',
    command: 'opencode',
    args: ['acp'],
    sandbox: 'workspace-write',
    recommendedReadPaths: ['~/.config/opencode'],
    installHint: 'brew install opencode (or curl -fsSL https://opencode.ai/install | bash)',
  },
  {
    id: 'agy',
    name: 'Antigravity (ACP)',
    description: 'Google Antigravity CLI via agy acp',
    command: 'agy',
    args: ['acp'],
    sandbox: 'workspace-write',
    recommendedReadPaths: ['~/.gemini/antigravity'],
    installHint: 'Install Antigravity CLI and ensure `agy` is in PATH',
  },
];

export interface AcpModeInfo {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  description?: string;
  type?: string;
  currentValue?: string;
  category?: string;
  options?: AcpConfigOptionValue[];
}

export interface AcpAuthMethod {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities: Record<string, unknown>;
  authMethods: AcpAuthMethod[];
}

export interface AcpPlanEntry {
  content: string;
  priority?: string;
  status?: string;
}

export interface AcpToolCallLocation {
  path: string;
  line?: number;
}

export interface AcpToolCallState {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  command?: string;
  locations?: AcpToolCallLocation[];
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
  text?: string;
  changes?: Array<{ path: string; kind?: string; diff?: string }>;
}

export interface AcpUsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  used?: number;
  size?: number;
  costUsd?: number;
  currency?: string;
}

export type AcpSessionUpdate =
  | { type: 'agent_message_chunk'; text: string }
  | { type: 'agent_thought_chunk'; text: string }
  | { type: 'tool_call'; toolCall: AcpToolCallState }
  | { type: 'tool_call_update'; toolCall: AcpToolCallState }
  | { type: 'plan'; entries: AcpPlanEntry[] }
  | { type: 'current_mode_update'; modeId: string }
  | { type: 'config_option_update'; configOptions: AcpConfigOption[] }
  | { type: 'usage_update'; usage: AcpUsageInfo }
  | { type: 'available_commands_update'; commands: Array<{ name: string; description?: string }> }
  | { type: 'session_info_update'; title?: string; info?: Record<string, unknown> }
  | { type: 'notice'; level?: string; message: string };

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpPermissionRequest {
  id: string;
  method: 'session/request_permission' | 'fs/write_text_file';
  title: string;
  detail: string;
  kind: string;
  command?: string;
  filePath?: string;
  cwd: string;
  options: AcpPermissionOption[];
  rawToolCall?: Record<string, unknown>;
}

export type AcpPermissionDecision =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' };

export type AcpElicitationRequest = {
  id: string;
  mode: 'form' | 'url';
  message: string;
  url?: string;
  requestedSchema?: Record<string, unknown>;
  rawParams: Record<string, unknown>;
};

export type AcpElicitationDecision =
  | { action: 'accept'; content?: Record<string, unknown> }
  | { action: 'decline' }
  | { action: 'cancel' };

export type AcpRunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface AcpRunRecord {
  id: string;
  agentId: string;
  conversationAgentId: string;
  ownerUserId: string;
  profileId: string;
  sessionId: string | null;
  cwd: string;
  prompt: string;
  status: AcpRunStatus;
  mode: string | null;
  model: string | null;
  stopReason: string | null;
  resultText: string;
  thoughtText: string;
  plan: AcpPlanEntry[] | null;
  toolCalls: AcpToolCallState[];
  usage: AcpUsageInfo | null;
  error: string | null;
  startedAtMs: number;
  endedAtMs: number | null;
  updatedAtMs: number;
}
