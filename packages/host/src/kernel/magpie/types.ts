import type { AsyncLocalStorage } from 'node:async_hooks';
import type { FetchLike } from '../providers/types.js';

export interface MagpieCuratedPluginMeta {
  package: string;
  name: string;
  nameZh: string;
  providers: string[];
  iconKey: string;
  description: string;
  descriptionZh: string;
  riskNotice?: string;
  freeTier?: boolean;
  builtinAvailable?: boolean;
}

export interface MagpieMarketplaceItem extends MagpieCuratedPluginMeta {
  installed: boolean;
  enabled: boolean;
  installedVersion?: string;
}

export interface MagpiePluginProviderSummary {
  providerId: string;
  name: string;
  apiFormat: 'openai' | 'openai-responses' | 'anthropic';
  baseUrl: string;
  npm: string;
  staticModels: string[];
  hasLoader: boolean;
  hasUsage: boolean;
  hasModelsHook: boolean;
  methodCount: number;
  iconKey: string;
  iconSvg?: string;
}

export interface InstalledMagpiePluginRecord {
  packageName: string;
  version: string;
  dirName: string;
  entryFile: string;
  enabled: boolean;
  installedAtMs: number;
  updatedAtMs: number;
  providers: MagpiePluginProviderSummary[];
  loadError?: string;
}

export interface MagpieAuthPrompt {
  key: string;
  type: 'text' | 'password' | 'select';
  message: string;
  placeholder?: string;
  options?: Array<{ label: string; value: string; hint?: string }>;
}

export interface MagpieAuthMethodInfo {
  index: number;
  type: 'oauth' | 'api';
  label: string;
  prompts: MagpieAuthPrompt[];
}

export interface MagpieUsageWindowResult {
  name: string;
  labelZh?: string;
  usedPercent: number;
  resetsAtMs?: number | null;
  startsAtMs?: number | null;
  spanSec?: number | null;
  unlimited?: boolean;
  display?: string;
}

export interface MagpieUsageResult {
  planType?: string | null;
  accountLabel?: string | null;
  creditsBalance?: number | null;
  windows: MagpieUsageWindowResult[];
  error?: string | null;
}

export interface MagpieSubscriptionEntry {
  oauthProviderId: string;
  magpieProviderId: string;
  magpiePackage: string;
  displayName: string;
  shortName: string;
  iconKey: string;
  iconSvg?: string;
  apiFormat: 'openai' | 'openai-responses' | 'anthropic';
  defaultBaseUrl: string;
  suggestedModels: string[];
  isMagpiePlugin: true;
  flowType: 'pkce';
  supportsManualPaste: boolean;
  supportsCustomEndpoints: boolean;
  supportsClientSecret: boolean;
  defaultScopes: string[];
  riskNotice?: string;
}

export interface MagpiePluginHostOptions {
  dataDir?: string;
  fetchImpl?: FetchLike;
  npmRegistry?: string;
  onAccountConnected?: (info: { accountId: string; providerId: string; oauthProviderId: string }) => Promise<void> | void;
}

export type MagpieAuthScope = AsyncLocalStorage<{ providerId: string; accountId: string }>;

export interface RawPluginHookBundle {
  packageName: string;
  providerId: string;
  providerConfig: Record<string, unknown>;
  hooks: Record<string, unknown>;
  auth: Record<string, unknown>;
  summary: MagpiePluginProviderSummary;
}
