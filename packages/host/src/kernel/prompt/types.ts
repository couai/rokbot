import type { BoxMode, ScenarioKey } from '@rokbot/protocol';
import type { AgentRecord } from '../../storage/db.js';
import type { ToolSpec } from '../providers/types.js';

export type PromptRole = 'parent' | 'automation' | 'generalPurpose' | 'computerUse' | 'browserUse';
export type PromptLocale = 'en' | 'zh';

export const PROMPT_ROLES: readonly PromptRole[] = [
  'parent',
  'automation',
  'generalPurpose',
  'computerUse',
  'browserUse',
];

export function normalizePromptLocale(value: unknown): PromptLocale | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (v === 'zh' || v === 'zh-cn' || v === 'zh-hans') return 'zh';
  if (v === 'en' || v === 'en-us' || v === 'en-gb') return 'en';
  return null;
}

export interface ExecutionPromptEnv {
  /** Full permitted catalog, independent of which deferred schemas are active. */
  permittedTools?: readonly Pick<ToolSpec, 'name' | 'source'>[];
  boxMode?: BoxMode;
  boxAvailable?: boolean;
  boxWorkspaceRoot?: string;
  boxGuiAvailable?: boolean;
  boxVncAvailable?: boolean;
  boxHostname?: string;
  boxPlatform?: string;
  boxArch?: string;
  hostFullFs?: boolean;
  hostAllowedRoots?: string[];
  oasisAvailable?: boolean;
  cuaAvailable?: boolean;
  tryCuaDriverAvailable?: boolean;
}

/** Standalone presets lack a live catalog. A connector namesake is not a built-in. */
export function permitsBuiltin(env: ExecutionPromptEnv | undefined, name: string): boolean {
  return env?.permittedTools?.some(t => t.name === name && (!t.source || t.source === 'builtin')) ?? true;
}

export interface PromptSection {
  tier: 'cohort' | 'bot' | 'conversation';
  key: string;
  content: string;
}

export interface AssemblePromptParams extends ExecutionPromptEnv {
  role?: PromptRole;
  locale?: PromptLocale;
  speaker: AgentRecord;
  conversation: AgentRecord;
  userId: string;
  isGroup?: boolean;
  voiceCallMode?: boolean;
  proactiveCallEnabled?: boolean;
  sessionCallEnabled?: boolean;
  publicUrl?: string;
  scenario?: ScenarioKey;
  modelSupportsVision?: boolean;
  syncedAttachments?: Array<{ name: string; hostPath: string; boxPath: string }>;
  extraRuntimeSections?: Array<{ key: string; content: string }>;
  /** Optional skill catalog override for read-only ablation evaluation replay. */
  skillOverride?: ReadonlyArray<{ id: string; name: string; description: string }>;
}

export interface RuntimeContextSection {
  key: string;
  content: string;
}

export interface AssembledPrompt {
  role: PromptRole;
  promptId: string;
  prompt: string;
  sections: PromptSection[];
  staticDigest: string;
  runtimeContext: {
    sections: RuntimeContextSection[];
    digest: string;
  };
}
