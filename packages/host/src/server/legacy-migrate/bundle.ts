export const LEGACY_EXPORT_SCHEMA = 'rokbot-legacy-host-bundle/v1';
export const LEGACY_CONFIG_BACKUP_KIND = 'rokbot-host-config-backup';

export type LegacyMigrationSourceKind =
  | 'remote-full'
  | 'remote-compat'
  | 'archive-tgz'
  | 'archive-zip'
  | 'directory'
  | 'bundle-json'
  | 'config-backup-json';

export type LegacyConflictStrategy = 'merge' | 'overwrite' | 'skip';

export interface LegacyProviderEntry {
  id: string;
  name: string;
  apiFormat: string;
  baseUrl: string;
  apiKey?: string;
  hasApiKey?: boolean;
  authType?: string;
  oauthProviderId?: string;
  oauthAccountId?: string;
  accountLabel?: string;
  oauthStatus?: string;
  oauthExpiresAtMs?: number;
}

export interface LegacyModelRouting {
  version: number;
  providers: LegacyProviderEntry[];
  profiles: Array<Record<string, unknown>>;
  defaultRoute: Record<string, unknown> | null;
  botRoutes: Record<string, Record<string, unknown>>;
  scenarioRoutes?: Record<string, Record<string, unknown>>;
  adaptiveRouting?: unknown;
  jevApiKey?: string;
}

export interface LegacyAttachmentItem {
  name: string;
  sizeBytes?: number;
  mimeType?: string;
  inlineBase64?: string;
  localPath?: string;
  downloadable?: boolean;
}

export interface LegacyTranscriptEntry {
  seq?: number;
  id?: string;
  entry?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface LegacyAgentEntry {
  id: string;
  ownerUserId?: string;
  profile?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  origin?: string;
  unreadState?: unknown;
  instructions?: string;
  memory?: string;
  avatarImage?: { mimeType?: string; base64: string } | null;
  isGroup?: boolean;
  groupMemberIds?: string[];
  transcriptEntries?: LegacyTranscriptEntry[];
  automations?: Array<Record<string, unknown>>;
  attachments?: LegacyAttachmentItem[];
  assets?: LegacyAttachmentItem[];
  tasks?: Array<Record<string, unknown>>;
  voiceCalls?: Array<Record<string, unknown>>;
  createdAtMs?: number;
  lastActivityAtMs?: number;
}

export interface LegacyUserEntry {
  id: string;
  username: string;
  displayName?: string;
  role?: 'admin' | 'member';
  disabled?: boolean;
  isPrimary?: boolean;
  createdAt?: string | null;
  passwordScrypt?: { salt: string; hash: string } | null;
  passwordHash?: string | null;
}

export interface LegacyHostMigrationBundle {
  schema: string;
  sourceKind: LegacyMigrationSourceKind;
  exportedAt: string;
  includesCredentials: boolean;
  modelRouting: LegacyModelRouting | null;
  externalServices: Record<string, Record<string, unknown>>;
  users: LegacyUserEntry[];
  userMemories: Record<string, string>;
  agents: LegacyAgentEntry[];
  skills: Array<Record<string, unknown>>;
  connectors: Array<Record<string, unknown>>;
  oauthApps: Array<Record<string, unknown>>;
  autoApprove: { mode?: string; rules: Array<Record<string, unknown>> };
  webhooks: Array<Record<string, unknown>>;
  automationWebhookCredentials: Record<string, unknown>;
  canvases: Array<Record<string, unknown>>;
  proactive: Record<string, Record<string, unknown>>;
  settings: Record<string, unknown>;
  usage: Array<Record<string, unknown>>;
  devices?: Array<Record<string, unknown>>;
  userProfiles?: Record<string, Record<string, unknown>>;
  suggestionHabits?: Record<string, unknown>;
  warnings: string[];
}

export interface LegacyMigrationPreview {
  previewId: string;
  sourceKind: LegacyMigrationSourceKind;
  exportedAt: string;
  includesCredentials: boolean;
  counts: {
    providers: number;
    profiles: number;
    users: number;
    agents: number;
    transcripts: number;
    memories: number;
    attachments: number;
    skills: number;
    automations: number;
    connectors: number;
    autoApproveRules: number;
    webhooks: number;
    canvases: number;
    proactive: number;
    externalServices: number;
    usage: number;
    hasSettings: boolean;
  };
  providers: Array<{
    id: string;
    name: string;
    apiFormat: string;
    baseUrl: string;
    hasApiKey: boolean;
    authType?: string;
  }>;
  missingApiKeyProviders: Array<{
    id: string;
    name: string;
    apiFormat: string;
    baseUrl: string;
  }>;
  bots: Array<{
    id: string;
    name: string;
    title: string;
    messagesCount: number;
    attachmentsCount: number;
    automationsCount: number;
    hasMemory: boolean;
    hasAvatar: boolean;
  }>;
  warnings: string[];
}

export interface LegacyMigrationImportOptions {
  selectedSections?: string[];
  conflictStrategy?: LegacyConflictStrategy;
  apiKeyOverrides?: Record<string, string>;
  pauseImportedAutomations?: boolean;
  selectedBotIds?: string[];
  preservePrimaryPassword?: boolean;
  includeDevices?: boolean;
  rewriteDockerInternalHost?: boolean;
}

export interface LegacyMigrationImportResult {
  ok: boolean;
  sourceKind: LegacyMigrationSourceKind;
  conflictStrategy: LegacyConflictStrategy;
  restored: {
    modelRouting: number;
    modelProvidersWithKeys: number;
    externalServices: number;
    users: number;
    agents: number;
    transcripts: number;
    memories: number;
    attachments: number;
    assets: number;
    avatars: number;
    skills: number;
    automations: number;
    tasks: number;
    voiceCalls: number;
    devices: number;
    suggestionHabits: number;
    connectors: number;
    autoApproveRules: number;
    webhooks: number;
    canvases: number;
    proactive: number;
    settings: number;
    usage: number;
  };
  skipped: Record<string, number>;
  missingApiKeyProviders: Array<{ id: string; name: string; baseUrl: string }>;
  warnings: string[];
}

export const VALID_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

export function emptyBundle(sourceKind: LegacyMigrationSourceKind): LegacyHostMigrationBundle {
  return {
    schema: LEGACY_EXPORT_SCHEMA,
    sourceKind,
    exportedAt: new Date().toISOString(),
    includesCredentials: false,
    modelRouting: null,
    externalServices: {},
    users: [],
    userMemories: {},
    agents: [],
    skills: [],
    connectors: [],
    oauthApps: [],
    autoApprove: { mode: 'off', rules: [] },
    webhooks: [],
    automationWebhookCredentials: {},
    canvases: [],
    proactive: {},
    settings: {},
    usage: [],
    devices: [],
    userProfiles: {},
    suggestionHabits: {},
    warnings: [],
  };
}
