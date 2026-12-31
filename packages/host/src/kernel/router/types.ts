import type { CompactionDefaults, ContextMode, ModelProvider, ScenarioKey } from '@rokbot/protocol';
import type { ModelVisionCapability } from '../model-catalog.js';
import type { LlmProvider } from '../providers/types.js';

export interface ResolvedCandidate {
  providerId: string;
  profileId: string;
  model: string;
  effort: string;
  efforts?: readonly string[];
  contextWindowTokens: number;
  summaryThresholdTokens: number;
  /** Already the effective mode: `inherit` profiles resolve to the global default here. */
  contextMode?: ContextMode;
  /** Global defaults already read when resolving this candidate (avoids a duplicate DB read per step). */
  compactionDefaults?: CompactionDefaults;
  supportsVision?: boolean;
  visionCapability?: ModelVisionCapability;
  inputModalities?: string[];
  provider: LlmProvider;
  providerConfig?: ModelProvider;
}

export interface TurnRouteSnapshot {
  agentId: string;
  scenario?: ScenarioKey;
  revision: number;
  orderedItems: { profileId: string; effort: string }[];
}

export interface RoutingLogEntry {
  atMs: number;
  agentId: string;
  scenario?: string;
  profileId: string;
  providerId: string;
  model: string;
  attempt: number;
  ok: boolean;
  label?: string | null;
  latencyMs?: number;
  error?: string;
}

// Candidate ranking and streaming share these maps for the lifetime of a router.
export interface RouteState {
  providerCooldownUntil: Map<string, number>;
  routeCooldownUntil: Map<string, number>;
  pinnedCandidate: Map<string, { profileId: string; primaryProfileId: string; expiresAtMs: number }>;
  routePinUsers: Map<string, { active: number }>;
}
