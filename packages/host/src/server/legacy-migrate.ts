import { createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { FetchLike } from '../kernel/providers/types.js';
import { isValidCron } from '../kernel/scheduler.js';
import { badRequest, HttpError } from '../util/http.js';
import { sha256Hex, uuid } from '../util/ids.js';
import { extractTarFileToDir } from '../util/tar.js';
import { parseZipBuffer } from '../util/zip.js';
import { normalizeTaskStatus } from '../storage/db.js';
import type { AdminDeps } from './admin-routes.js';
import { mimeForFilename, validateFilename } from './attachments.js';
import { clearExternalServiceConfigCache } from './external-services.js';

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

const VALID_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const STAGING_TTL_MS = 15 * 60 * 1000;
const STAGING_MAX_ENTRIES = 8;

interface StagedEntry {
  id: string;
  ownerUserId: string;
  bundle: LegacyHostMigrationBundle;
  tempDirs: string[];
  createdAtMs: number;
}

export class LegacyMigrationStagingStore {
  private readonly entries = new Map<string, StagedEntry>();

  put(ownerUserId: string, bundle: LegacyHostMigrationBundle, tempDirs: string[] = []): string {
    this.gc();
    while (this.entries.size >= STAGING_MAX_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.remove(oldestKey);
    }
    const id = `lmig-${uuid().slice(0, 12)}`;
    this.entries.set(id, {
      id,
      ownerUserId,
      bundle,
      tempDirs,
      createdAtMs: Date.now(),
    });
    return id;
  }

  get(id: string, ownerUserId: string): StagedEntry | null {
    this.gc();
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.ownerUserId !== ownerUserId) return null;
    return entry;
  }

  remove(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    for (const d of entry.tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }

  gc(): void {
    const cutoff = Date.now() - STAGING_TTL_MS;
    for (const [id, entry] of this.entries.entries()) {
      if (entry.createdAtMs < cutoff) {
        this.remove(id);
      }
    }
  }
}

export const globalLegacyMigrationStaging = new LegacyMigrationStagingStore();

function safeReadJson(filePath: string): unknown | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function safeReadText(filePath: string): string {
  try {
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function parseEnvFile(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1);
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function normalizeApiFormat(raw: unknown): 'openai' | 'openai-responses' | 'anthropic' {
  const s = String(raw ?? 'openai').trim().toLowerCase();
  if (s === 'anthropic' || s === 'claude') return 'anthropic';
  if (s === 'openai-responses' || s === 'responses') return 'openai-responses';
  return 'openai';
}

function parseModelEnvToRouting(modelEnvRaw: string, warnings: string[]): LegacyModelRouting | null {
  const env = parseEnvFile(modelEnvRaw);
  const routingStr = env.ROKBOT_MODEL_ROUTING || env.GROKBOT_MODEL_ROUTING || '';
  if (routingStr) {
    try {
      const parsed = JSON.parse(routingStr) as Record<string, unknown>;
      if (isPlainObject(parsed) && Array.isArray(parsed.providers) && Array.isArray(parsed.profiles)) {
        const providers: LegacyProviderEntry[] = parsed.providers
          .filter(isPlainObject)
          .map((p) => {
            const apiKey = typeof p.apiKey === 'string' && p.apiKey.length > 0 ? p.apiKey : undefined;
            return {
              id: String(p.id ?? '').trim() || `prov-${uuid().slice(0, 6)}`,
              name: String(p.name ?? p.id ?? 'Provider').trim(),
              apiFormat: normalizeApiFormat(p.apiFormat),
              baseUrl: String(p.baseUrl ?? '').trim(),
              ...(apiKey ? { apiKey, hasApiKey: true } : { hasApiKey: Boolean(p.hasApiKey) }),
              ...(typeof p.authType === 'string' ? { authType: p.authType } : {}),
              ...(typeof p.oauthProviderId === 'string' ? { oauthProviderId: p.oauthProviderId } : {}),
              ...(typeof p.oauthAccountId === 'string' ? { oauthAccountId: p.oauthAccountId } : {}),
              ...(typeof p.accountLabel === 'string' ? { accountLabel: p.accountLabel } : {}),
              ...(typeof p.oauthStatus === 'string' ? { oauthStatus: p.oauthStatus } : {}),
              ...(typeof p.oauthExpiresAtMs === 'number' ? { oauthExpiresAtMs: p.oauthExpiresAtMs } : {}),
            };
          })
          .filter((p) => p.baseUrl.length > 0);
        const profiles = parsed.profiles.filter(isPlainObject);
        const defaultRoute = isPlainObject(parsed.defaultRoute) ? parsed.defaultRoute : null;
        const botRoutes: Record<string, Record<string, unknown>> = {};
        if (isPlainObject(parsed.botRoutes)) {
          for (const [k, v] of Object.entries(parsed.botRoutes)) {
            if (isPlainObject(v)) botRoutes[k] = v;
          }
        }
        const scenarioRoutes: Record<string, Record<string, unknown>> = {};
        if (isPlainObject(parsed.scenarioRoutes)) {
          for (const [k, v] of Object.entries(parsed.scenarioRoutes)) {
            if (isPlainObject(v)) scenarioRoutes[k] = v;
          }
        }
        return {
          version: 1,
          providers,
          profiles,
          defaultRoute,
          botRoutes,
          ...(Object.keys(scenarioRoutes).length > 0 ? { scenarioRoutes } : {}),
          ...(parsed.adaptiveRouting !== undefined ? { adaptiveRouting: parsed.adaptiveRouting } : {}),
          ...(env.JEV_API_KEY ? { jevApiKey: env.JEV_API_KEY } : {}),
        };
      }
    } catch (err) {
      warnings.push(`解析 ROKBOT_MODEL_ROUTING 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Fallback to legacy OPENAI_* env vars
  const baseUrl = (env.OPENAI_BASE_URL || '').trim();
  const model = (env.OPENAI_MODEL || '').trim();
  if (!baseUrl || !model) return null;
  const apiKey = (env.OPENAI_API_KEY || '').trim();
  const ctx = Number(env.OPENAI_CONTEXT_WINDOW_TOKENS || '0');
  const providerId = 'prov-legacy';
  const profileId = 'prof-legacy-default';
  return {
    version: 1,
    providers: [
      {
        id: providerId,
        name: 'Legacy Default Provider',
        apiFormat: normalizeApiFormat(env.MODEL_API_FORMAT),
        baseUrl,
        ...(apiKey ? { apiKey, hasApiKey: true } : { hasApiKey: false }),
      },
    ],
    profiles: [
      {
        id: profileId,
        name: model,
        providerId,
        model,
        efforts: ['default'],
        ...(Number.isFinite(ctx) && ctx > 0 ? { contextWindowTokens: ctx } : {}),
      },
    ],
    defaultRoute: { profileId, effort: 'default', fallbacks: [] },
    botRoutes: {},
    ...(env.JEV_API_KEY ? { jevApiKey: env.JEV_API_KEY } : {}),
  };
}

function normalizeModelRoutingObject(raw: unknown): LegacyModelRouting | null {
  if (!isPlainObject(raw)) return null;
  const rawProviders = Array.isArray(raw.providers) ? raw.providers : [];
  const rawProfiles = Array.isArray(raw.profiles) ? raw.profiles : [];
  if (rawProviders.length === 0 || rawProfiles.length === 0) return null;
  const providers: LegacyProviderEntry[] = rawProviders
    .filter(isPlainObject)
    .map((p) => {
      const apiKey = typeof p.apiKey === 'string' && p.apiKey.length > 0 ? p.apiKey : undefined;
      return {
        id: String(p.id ?? '').trim() || `prov-${uuid().slice(0, 6)}`,
        name: String(p.name ?? p.id ?? 'Provider').trim(),
        apiFormat: normalizeApiFormat(p.apiFormat),
        baseUrl: String(p.baseUrl ?? '').trim(),
        ...(apiKey ? { apiKey, hasApiKey: true } : { hasApiKey: Boolean(p.hasApiKey) }),
        ...(typeof p.authType === 'string' ? { authType: p.authType } : {}),
        ...(typeof p.oauthProviderId === 'string' ? { oauthProviderId: p.oauthProviderId } : {}),
        ...(typeof p.oauthAccountId === 'string' ? { oauthAccountId: p.oauthAccountId } : {}),
        ...(typeof p.accountLabel === 'string' ? { accountLabel: p.accountLabel } : {}),
        ...(typeof p.oauthStatus === 'string' ? { oauthStatus: p.oauthStatus } : {}),
        ...(typeof p.oauthExpiresAtMs === 'number' ? { oauthExpiresAtMs: p.oauthExpiresAtMs } : {}),
      };
    })
    .filter((p) => p.baseUrl.length > 0);
  if (providers.length === 0) return null;
  const profiles = rawProfiles.filter(isPlainObject);
  const botRoutes: Record<string, Record<string, unknown>> = {};
  if (isPlainObject(raw.botRoutes)) {
    for (const [k, v] of Object.entries(raw.botRoutes)) {
      if (isPlainObject(v)) botRoutes[k] = v;
    }
  }
  const scenarioRoutes: Record<string, Record<string, unknown>> = {};
  if (isPlainObject(raw.scenarioRoutes)) {
    for (const [k, v] of Object.entries(raw.scenarioRoutes)) {
      if (isPlainObject(v)) scenarioRoutes[k] = v;
    }
  }
  return {
    version: 1,
    providers,
    profiles,
    defaultRoute: isPlainObject(raw.defaultRoute) ? raw.defaultRoute : null,
    botRoutes,
    ...(Object.keys(scenarioRoutes).length > 0 ? { scenarioRoutes } : {}),
    ...(raw.adaptiveRouting !== undefined ? { adaptiveRouting: raw.adaptiveRouting } : {}),
    ...(typeof raw.jevApiKey === 'string' && raw.jevApiKey ? { jevApiKey: raw.jevApiKey } : {}),
  };
}

function unsealLegacyConnectorValue(keyBuf: Buffer | null, value: unknown): Record<string, unknown> | null {
  if (!value) return null;
  if (!keyBuf) return null;
  if (!isPlainObject(value)) return null;
  if (typeof value.iv !== 'string' || typeof value.tag !== 'string' || typeof value.data !== 'string') return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyBuf, Buffer.from(value.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
    const dec = Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()]);
    const parsed = JSON.parse(dec.toString('utf8')) as unknown;
    return isPlainObject(parsed) ? parsed : { value: parsed };
  } catch {
    return null;
  }
}

function readMemoryDir(memoryDir: string): string {
  const parts: string[] = [];
  if (!fs.existsSync(memoryDir)) return '';
  const profile = safeReadText(path.join(memoryDir, 'profile.md')).trim();
  if (profile) parts.push(profile);
  const logDir = path.join(memoryDir, 'log');
  if (fs.existsSync(logDir)) {
    const files = fs
      .readdirSync(logDir)
      .filter((f) => f.endsWith('.md'))
      .sort();
    for (const f of files) {
      const content = safeReadText(path.join(logDir, f)).trim();
      if (content) parts.push(`## ${f}\n\n${content}`);
    }
  }
  return parts.join('\n\n').trim();
}

function parseLegacyKvValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    if (/^[0-9a-f]+$/i.test(raw) && raw.length >= 2 && raw.length % 2 === 0) {
      try {
        return JSON.parse(Buffer.from(raw, 'hex').toString('utf8'));
      } catch {
        // fall through to raw string
      }
    }
    return raw;
  }
}

function isLegacyBlankDraftAgent(input: {
  agentId: string;
  isGroup: boolean;
  transcriptCount: number;
  automationsCount: number;
  attachmentsCount: number;
  assetsCount: number;
  tasksCount: number;
  voiceCallsCount: number;
  memory: string;
  instructions: string;
  hasAvatar: boolean;
  referencedAgentIds: Set<string>;
  profile: Record<string, unknown>;
  kvMeta: Record<string, unknown>;
}): boolean {
  if (input.isGroup) return false;
  if (
    input.transcriptCount > 0 ||
    input.automationsCount > 0 ||
    input.attachmentsCount > 0 ||
    input.assetsCount > 0 ||
    input.tasksCount > 0 ||
    input.voiceCallsCount > 0
  ) {
    return false;
  }
  if (input.memory.trim() || input.instructions.trim() || input.hasAvatar) return false;
  if (input.referencedAgentIds.has(input.agentId)) return false;
  const description = typeof input.profile.description === 'string' ? input.profile.description.trim() : '';
  const title = typeof input.profile.title === 'string' ? input.profile.title.trim() : '';
  if (description || title) return false;
  const namedBy = typeof input.profile.namedBy === 'string' ? input.profile.namedBy : '';
  if (namedBy === 'user') return false;
  const rawName =
    typeof input.profile.name === 'string'
      ? input.profile.name
      : typeof input.kvMeta.name === 'string'
        ? input.kvMeta.name
        : '';
  const name = rawName.trim();
  return name === '' || name === 'New Agent' || name === 'New Bot';
}

function normalizeLegacySuggestionsSettings(raw: Record<string, unknown>): {
  enabled: boolean;
  aiEnabled: boolean;
  completionEnabled: boolean;
  learningEnabled: boolean;
  localCompletionEnabled: boolean;
  quickPhrases: Array<{ id: string; text: string }>;
  updatedAt: string;
} {
  const seen = new Set<string>();
  const quickPhrases: Array<{ id: string; text: string }> = [];
  if (Array.isArray(raw.quickPhrases)) {
    for (const item of raw.quickPhrases) {
      const rawText = typeof item === 'string' ? item : isPlainObject(item) ? item.text : undefined;
      if (typeof rawText !== 'string') continue;
      const text = rawText.replace(/\s+/g, ' ').trim();
      if (!text || text.length > 200) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const rawId = isPlainObject(item) && typeof item.id === 'string' ? item.id.trim() : '';
      const id = rawId && /^[A-Za-z0-9_-]{1,64}$/.test(rawId) ? rawId : `p_${uuid().slice(0, 12)}`;
      quickPhrases.push({ id, text });
      if (quickPhrases.length >= 50) break;
    }
  }
  return {
    enabled: raw.enabled !== false,
    aiEnabled: raw.aiEnabled !== false,
    completionEnabled: raw.completionEnabled !== false,
    learningEnabled: raw.learningEnabled !== false,
    localCompletionEnabled: raw.localCompletionEnabled !== false,
    quickPhrases,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : new Date().toISOString(),
  };
}

function readLegacyAgentStoreDb(
  agentDir: string,
  warnings: string[],
): { kv: Record<string, unknown>; transcriptEntries: LegacyTranscriptEntry[] } {
  const dbPath = path.join(agentDir, 'store.db');
  if (!fs.existsSync(dbPath)) return { kv: {}, transcriptEntries: [] };
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-old-agent-db-'));
  let db: Database.Database | null = null;
  try {
    fs.copyFileSync(dbPath, path.join(workDir, 'store.db'));
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = dbPath + suffix;
      if (fs.existsSync(sidecar)) {
        fs.copyFileSync(sidecar, path.join(workDir, `store.db${suffix}`));
      }
    }
    db = new Database(path.join(workDir, 'store.db'));
    const kv: Record<string, unknown> = {};
    const wanted = new Set(['metadata', 'origin', 'unreadState', 'agentProfilePromptSnapshot']);
    try {
      const rows = db.prepare('SELECT key, value FROM kv').all() as Array<{ key: string; value: string }>;
      for (const row of rows) {
        if (!wanted.has(row.key)) continue;
        kv[row.key] = parseLegacyKvValue(row.value);
      }
    } catch {
      // kv table absent
    }
    const transcriptEntries: LegacyTranscriptEntry[] = [];
    try {
      const rows = db
        .prepare('SELECT seq, id, entry FROM transcript_entries ORDER BY seq ASC')
        .all() as Array<{ seq: number; id: string; entry: string }>;
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.entry) as Record<string, unknown>;
          transcriptEntries.push({
            seq: Number(row.seq),
            id: String(row.id),
            entry: parsed,
          });
        } catch {
          // skip corrupt row
        }
      }
    } catch {
      // transcript_entries table absent
    }
    return { kv, transcriptEntries };
  } catch (err) {
    warnings.push(`读取 Bot ${path.basename(agentDir)} 的 store.db 失败: ${err instanceof Error ? err.message : String(err)}`);
    return { kv: {}, transcriptEntries: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function readAgentAvatarFile(agentDir: string): { mimeType: string; base64: string } | null {
  const candidates = [
    'avatar.png',
    'avatar.webp',
    'avatar.jpg',
    'avatar.jpeg',
    path.join('assets', 'avatar.png'),
    path.join('assets', 'avatar.webp'),
    path.join('assets', 'avatar.jpg'),
    path.join('assets', 'avatar.jpeg'),
  ];
  for (const rel of candidates) {
    const full = path.join(agentDir, rel);
    try {
      if (!fs.existsSync(full)) continue;
      const lst = fs.lstatSync(full);
      if (!lst.isFile() || lst.isSymbolicLink() || lst.size <= 0 || lst.size > 5 * 1024 * 1024) continue;
      const buf = fs.readFileSync(full);
      return { mimeType: mimeForFilename(full), base64: buf.toString('base64') };
    } catch {
      // try next
    }
  }
  return null;
}

function emptyBundle(sourceKind: LegacyMigrationSourceKind): LegacyHostMigrationBundle {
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

function rewriteDockerInternalUrls<T>(value: T): T {
  if (typeof value === 'string') {
    return value.replace(/^(https?:\/\/)host\.docker\.internal:/i, '$1127.0.0.1:') as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteDockerInternalUrls(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = rewriteDockerInternalUrls(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Parses a legacy RokBot Host data directory, `backup.py` directory (containing `manifest.json` +
 * `*_host-data.tar.gz`), or direct `runtime/host-data/` directory.
 */
export async function parseLegacyDataDirectory(
  inputDir: string,
  opts: {
    sourceKind?: LegacyMigrationSourceKind;
    includeTranscripts?: boolean;
    includeAttachments?: boolean;
    includeUsage?: boolean;
    tempDirsToCleanup?: string[];
  } = {},
): Promise<LegacyHostMigrationBundle> {
  const absDir = path.resolve(inputDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw badRequest(`legacy data directory not found: ${absDir}`);
  }
  const bundle = emptyBundle(opts.sourceKind ?? 'directory');
  const includeTranscripts = opts.includeTranscripts !== false;
  const includeAttachments = opts.includeAttachments !== false;
  const includeUsage = Boolean(opts.includeUsage);

  // Detect backup.py directory layout: manifest.json + *_host-data.tar.gz
  let dataDir = absDir;
  const manifestObj = safeReadJson(path.join(absDir, 'manifest.json'));
  if (isPlainObject(manifestObj) && Array.isArray(manifestObj.volumes)) {
    const hostVol = manifestObj.volumes.find(
      (v) => isPlainObject(v) && (v.suffix === 'host-data' || String(v.file ?? '').includes('host-data')),
    ) as Record<string, unknown> | undefined;
    if (hostVol && typeof hostVol.file === 'string') {
      const archivePath = path.join(absDir, path.basename(hostVol.file));
      if (fs.existsSync(archivePath)) {
        const innerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-backuppy-extract-'));
        opts.tempDirsToCleanup?.push(innerDir);
        await extractTarFileToDir(archivePath, innerDir);
        dataDir = innerDir;
      }
    }
  }

  // Handle single top-level wrapper folder (e.g. from zip/tar archive)
  const hasRootMarkers = (d: string) =>
    fs.existsSync(path.join(d, 'model.env')) ||
    fs.existsSync(path.join(d, 'auth.json')) ||
    fs.existsSync(path.join(d, 'runtime', 'host-data')) ||
    fs.existsSync(path.join(d, 'agents'));
  if (!hasRootMarkers(dataDir)) {
    const entries = fs.readdirSync(dataDir);
    if (entries.length === 1) {
      const sub = path.join(dataDir, entries[0]!);
      if (fs.statSync(sub).isDirectory() && hasRootMarkers(sub)) {
        dataDir = sub;
      }
    }
  }

  const hostDataDir = fs.existsSync(path.join(dataDir, 'runtime', 'host-data'))
    ? path.join(dataDir, 'runtime', 'host-data')
    : dataDir;

  // 1. model.env
  const modelEnvRaw = safeReadText(path.join(dataDir, 'model.env'));
  if (modelEnvRaw) {
    bundle.modelRouting = parseModelEnvToRouting(modelEnvRaw, bundle.warnings);
    if (bundle.modelRouting?.providers.some((p) => Boolean(p.apiKey))) {
      bundle.includesCredentials = true;
    }
  }

  // 2. External services (voice.json, speech.json, media.json, web-services.json)
  for (const [key, fname] of [
    ['voice', 'voice.json'],
    ['speech', 'speech.json'],
    ['media', 'media.json'],
    ['webServices', 'web-services.json'],
  ] as const) {
    const obj = safeReadJson(path.join(dataDir, fname));
    if (isPlainObject(obj)) {
      bundle.externalServices[key] = obj;
    }
  }

  // 3. auth.json (convert {salt, hash} -> scrypt$n=32768$salt$hash)
  const authObj = safeReadJson(path.join(dataDir, 'auth.json'));
  if (isPlainObject(authObj)) {
    const users = Array.isArray(authObj.users) ? authObj.users : [];
    if (users.length > 0) {
      for (const u of users) {
        if (!isPlainObject(u)) continue;
        const ph = isPlainObject(u.passwordHash) ? u.passwordHash : null;
        bundle.users.push({
          id: String(u.id ?? 'default'),
          username: String(u.username ?? 'admin'),
          displayName: String(u.displayName ?? u.username ?? 'Admin'),
          role: u.role === 'admin' ? 'admin' : 'member',
          disabled: Boolean(u.disabled),
          isPrimary: Boolean(u.isPrimary),
          createdAt: typeof u.createdAt === 'string' ? u.createdAt : null,
          ...(ph && typeof ph.salt === 'string' && typeof ph.hash === 'string'
            ? { passwordScrypt: { salt: ph.salt, hash: ph.hash } }
            : {}),
        });
      }
      if (bundle.users.some((u) => Boolean(u.passwordScrypt))) bundle.includesCredentials = true;
    } else if (isPlainObject(authObj.admin) && typeof authObj.admin.salt === 'string' && typeof authObj.admin.hash === 'string') {
      bundle.users.push({
        id: 'default',
        username: 'admin',
        displayName: 'Admin',
        role: 'admin',
        disabled: false,
        isPrimary: true,
        passwordScrypt: { salt: authObj.admin.salt, hash: authObj.admin.hash },
      });
      bundle.includesCredentials = true;
    }
    const rawDevices = Array.isArray(authObj.devices) ? authObj.devices : [];
    const devices: Array<Record<string, unknown>> = [];
    for (const d of rawDevices) {
      if (!isPlainObject(d)) continue;
      if (d.revokedAt) continue;
      if (typeof d.hash !== 'string' || !d.hash.trim()) continue;
      devices.push(d);
    }
    bundle.devices = devices;
  }

  // 3b. User profiles (user-profile.json + tenants/<uid>/profile.json)
  const userProfiles: Record<string, Record<string, unknown>> = {};
  const rootUserProfile = safeReadJson(path.join(dataDir, 'user-profile.json'));
  if (isPlainObject(rootUserProfile)) {
    userProfiles.default = rootUserProfile;
  }
  const tenantsProfileRoot = path.join(dataDir, 'tenants');
  if (fs.existsSync(tenantsProfileRoot) && fs.statSync(tenantsProfileRoot).isDirectory()) {
    for (const tenantName of fs.readdirSync(tenantsProfileRoot)) {
      const tp = safeReadJson(path.join(tenantsProfileRoot, tenantName, 'profile.json'));
      if (isPlainObject(tp)) userProfiles[tenantName] = tp;
    }
  }
  bundle.userProfiles = userProfiles;

  // 4. tenants.json & tenants/bot-owners.json for agent ownership
  const ownerByAgent = new Map<string, string>();
  const applyOwnerMap = (obj: unknown) => {
    if (!isPlainObject(obj)) return;
    for (const key of ['botOwners', 'agentOwners', 'owners', 'agents']) {
      const m = obj[key];
      if (!isPlainObject(m)) continue;
      for (const [aid, owner] of Object.entries(m)) {
        if (typeof owner === 'string' && owner.trim()) {
          ownerByAgent.set(aid, owner.trim());
        } else if (isPlainObject(owner)) {
          const oid =
            typeof owner.ownerId === 'string' && owner.ownerId.trim()
              ? owner.ownerId.trim()
              : typeof owner.userId === 'string' && owner.userId.trim()
                ? owner.userId.trim()
                : '';
          if (oid) ownerByAgent.set(aid, oid);
        }
      }
    }
  };
  const tenantsObj =
    safeReadJson(path.join(dataDir, 'tenants.json')) ??
    safeReadJson(path.join(hostDataDir, 'tenants.json'));
  applyOwnerMap(tenantsObj);
  const tenantsObjAlt = safeReadJson(path.join(hostDataDir, 'tenants.json'));
  if (tenantsObjAlt && tenantsObjAlt !== tenantsObj) applyOwnerMap(tenantsObjAlt);
  const botOwnersObj = safeReadJson(path.join(hostDataDir, 'tenants', 'bot-owners.json'));
  applyOwnerMap(botOwnersObj);

  // 5. user-memory
  const primaryMem = [
    safeReadText(path.join(hostDataDir, 'USER.md')).trim(),
    readMemoryDir(path.join(hostDataDir, 'user-memory')),
  ]
    .filter(Boolean)
    .join('\n\n')
    .trim();
  if (primaryMem) bundle.userMemories.default = primaryMem;
  const tenantsMemRoot = path.join(hostDataDir, 'tenants');
  if (fs.existsSync(tenantsMemRoot) && fs.statSync(tenantsMemRoot).isDirectory()) {
    for (const tenantName of fs.readdirSync(tenantsMemRoot)) {
      const tm = readMemoryDir(path.join(tenantsMemRoot, tenantName, 'user-memory'));
      if (tm) bundle.userMemories[tenantName] = tm;
    }
  }

  // Pre-load host-data/settings.json so blank-draft filtering never skips pinned/sectioned agents.
  const hostDataSettings = safeReadJson(path.join(hostDataDir, 'settings.json'));
  const referencedAgentIds = new Set<string>();
  if (isPlainObject(hostDataSettings)) {
    if (Array.isArray(hostDataSettings.pinnedAgentIds)) {
      for (const id of hostDataSettings.pinnedAgentIds) {
        if (typeof id === 'string' && id.trim()) referencedAgentIds.add(id.trim());
      }
    }
    if (Array.isArray(hostDataSettings.sidebarSections)) {
      for (const sec of hostDataSettings.sidebarSections) {
        if (!isPlainObject(sec) || !Array.isArray(sec.agentIds)) continue;
        for (const id of sec.agentIds) {
          if (typeof id === 'string' && id.trim()) referencedAgentIds.add(id.trim());
        }
      }
    }
  }

  // 6. agents/*
  let skippedBlankDrafts = 0;
  const agentsRoot = path.join(hostDataDir, 'agents');
  if (fs.existsSync(agentsRoot) && fs.statSync(agentsRoot).isDirectory()) {
    for (const agentId of fs.readdirSync(agentsRoot).sort()) {
      if (!VALID_ID_RE.test(agentId)) continue;
      const agentDir = path.join(agentsRoot, agentId);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(agentDir);
      } catch {
        continue;
      }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;

      const profileJson = safeReadJson(path.join(agentDir, 'profile.json'));
      const settingsJson = safeReadJson(path.join(agentDir, 'settings.json'));
      const directMem = safeReadText(path.join(agentDir, 'MEMORY.md')).trim();
      const subMem = readMemoryDir(path.join(agentDir, 'memory'));
      const memory = [directMem, subMem].filter(Boolean).join('\n\n').trim();
      const instructions =
        safeReadText(path.join(agentDir, 'instructions.md')).trim() ||
        safeReadText(path.join(agentDir, 'SOUL.md')).trim();
      const avatarImage = readAgentAvatarFile(agentDir);
      const sqliteData = includeTranscripts
        ? readLegacyAgentStoreDb(agentDir, bundle.warnings)
        : { kv: {}, transcriptEntries: [] };

      const automations: Array<Record<string, unknown>> = [];
      const autoDir = path.join(agentDir, 'automations');
      if (fs.existsSync(autoDir) && fs.statSync(autoDir).isDirectory()) {
        for (const entryName of fs.readdirSync(autoDir).sort()) {
          const entryPath = path.join(autoDir, entryName);
          let entryStat: fs.Stats;
          try {
            entryStat = fs.lstatSync(entryPath);
          } catch {
            continue;
          }
          if (entryStat.isSymbolicLink()) continue;
          if (entryStat.isFile() && entryName.endsWith('.json')) {
            const parsed = safeReadJson(entryPath);
            if (isPlainObject(parsed)) {
              automations.push({ slug: entryName.replace(/\.json$/i, ''), ...parsed });
            }
          } else if (entryStat.isDirectory()) {
            const nestedAuto = safeReadJson(path.join(entryPath, 'automation.json'));
            if (isPlainObject(nestedAuto)) {
              automations.push({ slug: entryName, ...nestedAuto });
            }
          }
        }
      }

      const attachments: LegacyAttachmentItem[] = [];
      const assets: LegacyAttachmentItem[] = [];
      if (includeAttachments) {
        const attDir = path.join(agentDir, 'attachments');
        if (fs.existsSync(attDir) && fs.statSync(attDir).isDirectory()) {
          for (const fname of fs.readdirSync(attDir).sort()) {
            const full = path.join(attDir, fname);
            try {
              const lst = fs.lstatSync(full);
              if (!lst.isFile() || lst.isSymbolicLink()) continue;
              attachments.push({
                name: fname,
                sizeBytes: lst.size,
                mimeType: mimeForFilename(fname),
                localPath: full,
              });
            } catch {
              // ignore
            }
          }
        }
        const assetDir = path.join(agentDir, 'assets');
        if (fs.existsSync(assetDir) && fs.statSync(assetDir).isDirectory()) {
          for (const fname of fs.readdirSync(assetDir).sort()) {
            const full = path.join(assetDir, fname);
            try {
              const lst = fs.lstatSync(full);
              if (!lst.isFile() || lst.isSymbolicLink()) continue;
              assets.push({
                name: fname,
                sizeBytes: lst.size,
                mimeType: mimeForFilename(fname),
                localPath: full,
              });
            } catch {
              // ignore
            }
          }
        }
      }

      const groupJson = safeReadJson(path.join(agentDir, 'group.json'));
      const isGroup = isPlainObject(groupJson) && Array.isArray(groupJson.memberIds);
      const groupMemberIds = isGroup
        ? (groupJson.memberIds as unknown[]).map((m) => String(m).trim()).filter(Boolean)
        : undefined;

      const trackedTasksObj = safeReadJson(path.join(agentDir, 'tracked-tasks.json'));
      const tasks: Array<Record<string, unknown>> =
        isPlainObject(trackedTasksObj) && Array.isArray(trackedTasksObj.tasks)
          ? trackedTasksObj.tasks.filter(isPlainObject)
          : [];

      const voiceCalls: Array<Record<string, unknown>> = [];
      const vcDir = path.join(agentDir, 'voice-calls');
      if (fs.existsSync(vcDir) && fs.statSync(vcDir).isDirectory()) {
        for (const fname of fs.readdirSync(vcDir).filter((n) => n.endsWith('.json')).sort()) {
          const parsed = safeReadJson(path.join(vcDir, fname));
          if (isPlainObject(parsed)) voiceCalls.push(parsed);
        }
      }

      let minTs = Number.POSITIVE_INFINITY;
      let maxTs = 0;
      for (const te of sqliteData.transcriptEntries) {
        const inner = isPlainObject(te.entry) ? te.entry : te;
        const ts =
          typeof inner.timestampMs === 'number' && Number.isFinite(inner.timestampMs)
            ? inner.timestampMs
            : typeof inner.createdAtMs === 'number' && Number.isFinite(inner.createdAtMs)
              ? inner.createdAtMs
              : 0;
        if (ts > 0) {
          if (ts < minTs) minTs = ts;
          if (ts > maxTs) maxTs = ts;
        }
      }

      const kvMeta = isPlainObject(sqliteData.kv.metadata) ? sqliteData.kv.metadata : {};
      const profileObjForCheck = isPlainObject(profileJson) ? profileJson : {};
      if (
        isLegacyBlankDraftAgent({
          agentId,
          isGroup,
          transcriptCount: sqliteData.transcriptEntries.length,
          automationsCount: automations.length,
          attachmentsCount: attachments.length,
          assetsCount: assets.length,
          tasksCount: tasks.length,
          voiceCallsCount: voiceCalls.length,
          memory,
          instructions,
          hasAvatar: Boolean(avatarImage),
          referencedAgentIds,
          profile: profileObjForCheck,
          kvMeta,
        })
      ) {
        skippedBlankDrafts += 1;
        continue;
      }

      const metaCreatedMs =
        typeof kvMeta.createdAtMs === 'number' && Number.isFinite(kvMeta.createdAtMs) && kvMeta.createdAtMs > 0
          ? Math.floor(kvMeta.createdAtMs)
          : typeof kvMeta.createdAt === 'number' && Number.isFinite(kvMeta.createdAt) && kvMeta.createdAt > 0
            ? Math.floor(kvMeta.createdAt)
            : typeof kvMeta.createdAt === 'string'
              ? Date.parse(kvMeta.createdAt) || 0
              : 0;
      const unreadObj = isPlainObject(sqliteData.kv.unreadState) ? sqliteData.kv.unreadState : {};
      const unreadTs =
        typeof unreadObj.lastActivityAt === 'number' && Number.isFinite(unreadObj.lastActivityAt) && unreadObj.lastActivityAt > 0
          ? Math.floor(unreadObj.lastActivityAt)
          : typeof unreadObj.lastViewedAt === 'number' && Number.isFinite(unreadObj.lastViewedAt) && unreadObj.lastViewedAt > 0
            ? Math.floor(unreadObj.lastViewedAt)
            : 0;
      let storeMtimeMs = 0;
      if (metaCreatedMs <= 0 && unreadTs <= 0) {
        try {
          const storePath = path.join(agentDir, 'store.db');
          if (fs.existsSync(storePath)) {
            const mt = Math.floor(fs.statSync(storePath).mtimeMs);
            if (Number.isFinite(mt) && mt > 0) storeMtimeMs = mt;
          }
        } catch {
          // ignore
        }
      }
      const createdAtMs =
        Number.isFinite(minTs) && minTs > 0
          ? minTs
          : metaCreatedMs > 0
            ? metaCreatedMs
            : unreadTs > 0
              ? unreadTs
              : storeMtimeMs > 0
                ? storeMtimeMs
                : undefined;
      const lastActivityAtMs = maxTs > 0 ? maxTs : createdAtMs;

      bundle.agents.push({
        id: agentId,
        ownerUserId: ownerByAgent.get(agentId) ?? 'default',
        profile: profileObjForCheck,
        settings: isPlainObject(settingsJson) ? settingsJson : {},
        metadata: kvMeta,
        origin: typeof sqliteData.kv.origin === 'string' ? sqliteData.kv.origin : 'user',
        unreadState: sqliteData.kv.unreadState ?? null,
        instructions,
        memory,
        avatarImage,
        ...(isGroup ? { isGroup: true, groupMemberIds } : {}),
        transcriptEntries: sqliteData.transcriptEntries,
        automations,
        attachments,
        assets,
        tasks,
        voiceCalls,
        ...(createdAtMs ? { createdAtMs } : {}),
        ...(lastActivityAtMs ? { lastActivityAtMs } : {}),
      });
    }
    if (skippedBlankDrafts > 0) {
      bundle.warnings.push(`已跳过 ${skippedBlankDrafts} 个旧版空白草稿 Bot（无对话记录且未命名）`);
    }
  }

  // 7. Skills (skill-catalog.json + managed-skills/skills/*/SKILL.md)
  const skillCatalog = safeReadJson(path.join(dataDir, 'skill-catalog.json'));
  if (isPlainObject(skillCatalog) && Array.isArray(skillCatalog.skills)) {
    for (const s of skillCatalog.skills) {
      if (!isPlainObject(s)) continue;
      bundle.skills.push({
        id: String(s.id ?? uuid().slice(0, 10)),
        name: String(s.name ?? s.id ?? 'Skill'),
        description: String(s.description ?? ''),
        content: typeof s.current === 'string' ? s.current : typeof s.baseline === 'string' ? s.baseline : '',
        enabled: s.enabled !== false,
        source: String(s.source ?? 'host'),
      });
    }
  }
  const managedSkillsDir = path.join(hostDataDir, 'managed-skills', 'skills');
  if (fs.existsSync(managedSkillsDir) && fs.statSync(managedSkillsDir).isDirectory()) {
    for (const dirName of fs.readdirSync(managedSkillsDir).sort()) {
      const skillMd = path.join(managedSkillsDir, dirName, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;
      const content = safeReadText(skillMd);
      if (!content.trim()) continue;
      if (!bundle.skills.some((s) => s.id === dirName || s.name === dirName)) {
        bundle.skills.push({
          id: dirName,
          name: dirName,
          description: '',
          content,
          enabled: true,
          source: 'managed',
        });
      }
    }
  }
  const workflowsDir = path.join(hostDataDir, 'workflows');
  if (fs.existsSync(workflowsDir) && fs.statSync(workflowsDir).isDirectory()) {
    for (const dirName of fs.readdirSync(workflowsDir).sort()) {
      const skillMd = path.join(workflowsDir, dirName, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;
      const content = safeReadText(skillMd);
      if (!content.trim()) continue;
      if (!bundle.skills.some((s) => s.id === dirName || s.name === dirName)) {
        bundle.skills.push({
          id: dirName,
          name: dirName,
          description: '',
          content,
          enabled: true,
          source: 'workflow',
        });
      }
    }
  }

  // 8. Connectors & encryption.key decryption
  const keyPath = path.join(dataDir, 'connectors', 'encryption.key');
  let connKeyBuf: Buffer | null = null;
  if (fs.existsSync(keyPath)) {
    try {
      const raw = fs.readFileSync(keyPath);
      if (raw.length === 32) connKeyBuf = raw;
    } catch {
      connKeyBuf = null;
    }
  }
  const catalogJson = safeReadJson(path.join(dataDir, 'connectors', 'catalog.json'));
  if (isPlainObject(catalogJson)) {
    const rawConns = Array.isArray(catalogJson.connectors) ? catalogJson.connectors : [];
    const states = Array.isArray(catalogJson.states) ? catalogJson.states : [];
    for (const c of rawConns) {
      if (!isPlainObject(c) || c.builtin) continue;
      const stRow = states.find((s) => isPlainObject(s) && s.id === c.id) as Record<string, unknown> | undefined;
      const unsealed =
        unsealLegacyConnectorValue(connKeyBuf, stRow?.sealedCredential) ??
        unsealLegacyConnectorValue(connKeyBuf, c.sealedCredential);
      bundle.connectors.push({
        id: c.id,
        name: c.name,
        description: c.description ?? '',
        transport: c.transport ?? 'streamable-http',
        url: c.url ?? '',
        enabled: c.enabled !== false,
        customInstructions: c.customInstructions ?? '',
        disabledTools: Array.isArray(c.disabledTools) ? c.disabledTools : [],
        tools: Array.isArray(c.tools) ? c.tools : [],
        auth: isPlainObject(c.auth) ? c.auth : { type: 'none' },
        ...(unsealed ? { credentials: unsealed } : {}),
      });
      if (unsealed) bundle.includesCredentials = true;
    }
    const rawOAuthApps = Array.isArray(catalogJson.oauthApps) ? catalogJson.oauthApps : [];
    for (const app of rawOAuthApps) {
      if (!isPlainObject(app)) continue;
      const accts = isPlainObject(app.accounts) && Array.isArray(app.accounts.items) ? app.accounts.items : [];
      bundle.oauthApps.push({
        id: app.id,
        enabled: app.enabled !== false,
        accounts: accts.filter(isPlainObject).map((acct) => {
          const cred = unsealLegacyConnectorValue(connKeyBuf, acct.sealedCredential);
          if (cred) bundle.includesCredentials = true;
          return {
            id: acct.id,
            label: acct.label ?? '',
            email: acct.email ?? null,
            scopes: Array.isArray(acct.scopes) ? acct.scopes : [],
            ...(cred ? { credential: cred } : {}),
          };
        }),
      });
    }
  }

  // 9. auto-approve-rules.json
  const autoApproveObj =
    safeReadJson(path.join(dataDir, 'auto-approve-rules.json')) ??
    safeReadJson(path.join(hostDataDir, 'auto-approve-rules.json'));
  if (isPlainObject(autoApproveObj)) {
    bundle.autoApprove = {
      mode: typeof autoApproveObj.mode === 'string' ? autoApproveObj.mode : 'off',
      rules: Array.isArray(autoApproveObj.rules) ? autoApproveObj.rules.filter(isPlainObject) : [],
    };
  }

  // 10. webhooks.json & automation-webhooks.json
  const webhooksObj = safeReadJson(path.join(dataDir, 'webhooks.json'));
  if (isPlainObject(webhooksObj) && Array.isArray(webhooksObj.hooks)) {
    for (const h of webhooksObj.hooks) {
      if (isPlainObject(h)) {
        bundle.webhooks.push(h);
        if (typeof h.secret === 'string' || typeof h.key === 'string') bundle.includesCredentials = true;
      }
    }
  }
  const autoHooksObj = safeReadJson(path.join(dataDir, 'automation-webhooks.json'));
  if (isPlainObject(autoHooksObj) && isPlainObject(autoHooksObj.credentials)) {
    bundle.automationWebhookCredentials = autoHooksObj.credentials;
  }

  // 11. canvases/*
  const canvasesDir = path.join(dataDir, 'canvases');
  if (fs.existsSync(canvasesDir) && fs.statSync(canvasesDir).isDirectory()) {
    for (const cname of fs.readdirSync(canvasesDir).sort()) {
      const cdir = path.join(canvasesDir, cname);
      if (!fs.statSync(cdir).isDirectory()) continue;
      const meta = safeReadJson(path.join(cdir, 'meta.json'));
      if (!isPlainObject(meta)) continue;
      const bundleJs = safeReadText(path.join(cdir, 'bundle.js'));
      bundle.canvases.push({
        ...meta,
        sourceTsx: safeReadText(path.join(cdir, 'source.canvas.tsx')) || safeReadText(path.join(cdir, 'source.tsx')),
        html: safeReadText(path.join(cdir, 'index.html')) || safeReadText(path.join(cdir, 'bundle.html')),
        ...(bundleJs ? { bundleJs } : {}),
      });
    }
  }

  // 12. proactive-settings.json
  const rootProactive = safeReadJson(path.join(dataDir, 'proactive-settings.json'));
  if (isPlainObject(rootProactive)) bundle.proactive.default = rootProactive;
  const dataTenantsDir = path.join(dataDir, 'tenants');
  if (fs.existsSync(dataTenantsDir) && fs.statSync(dataTenantsDir).isDirectory()) {
    for (const tname of fs.readdirSync(dataTenantsDir)) {
      const tp = safeReadJson(path.join(dataTenantsDir, tname, 'proactive-settings.json'));
      if (isPlainObject(tp)) bundle.proactive[tname] = tp;
    }
  }

  // 13. Settings files
  const settings: Record<string, unknown> = {};
  const profileObj = safeReadJson(path.join(dataDir, 'profile.json'));
  if (profileObj) settings.profile = profileObj;
  const harnessObj =
    safeReadJson(path.join(dataDir, 'harness-settings.json')) ??
    safeReadJson(path.join(dataDir, 'harness.json'));
  if (harnessObj) settings.harness = harnessObj;
  const notifObj = safeReadJson(path.join(dataDir, 'notification-settings.json'));
  if (notifObj) settings.notificationSettings = notifObj;
  const compObj = safeReadJson(path.join(dataDir, 'auto-compaction.json'));
  if (compObj) settings.autoCompaction = compObj;
  const suggObj = safeReadJson(path.join(dataDir, 'suggestions-settings.json'));
  if (suggObj) settings.suggestions = suggObj;
  const promptCat = safeReadJson(path.join(dataDir, 'prompt-catalog.json'));
  if (promptCat) settings.prompts = isPlainObject(promptCat) && promptCat.entries ? promptCat.entries : promptCat;
  if (hostDataSettings) settings.hostDataSettings = hostDataSettings;
  const agentSectionsObj = safeReadJson(path.join(dataDir, 'agent-sections.json'));
  if (agentSectionsObj) settings.agentSections = agentSectionsObj;
  if (isPlainObject(tenantsObj) && isPlainObject(tenantsObj.userSettings)) {
    settings.tenantUserSettings = tenantsObj.userSettings;
  }
  bundle.settings = settings;

  // 13b. suggestions-habits.json
  const habitsObj = safeReadJson(path.join(dataDir, 'suggestions-habits.json'));
  if (isPlainObject(habitsObj)) {
    bundle.suggestionHabits = habitsObj;
  }

  // 14. Optional usage/*.jsonl
  if (includeUsage) {
    const usageDir = path.join(dataDir, 'usage');
    if (fs.existsSync(usageDir) && fs.statSync(usageDir).isDirectory()) {
      for (const f of fs.readdirSync(usageDir).filter((n) => n.endsWith('.jsonl')).sort()) {
        const text = safeReadText(path.join(usageDir, f));
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as unknown;
            if (isPlainObject(parsed)) bundle.usage.push(parsed);
          } catch {
            // ignore
          }
        }
      }
      if (bundle.usage.length > 300_000) bundle.usage.splice(0, bundle.usage.length - 300_000);
    }
  }

  return bundle;
}

export function parseLegacyBundleJson(
  rawObj: Record<string, unknown>,
  sourceKind?: LegacyMigrationSourceKind,
): LegacyHostMigrationBundle {
  // Format A: rokbot-legacy-host-bundle/v1
  if (rawObj.schema === LEGACY_EXPORT_SCHEMA) {
    const bundle = emptyBundle(sourceKind ?? 'bundle-json');
    bundle.exportedAt = typeof rawObj.exportedAt === 'string' ? rawObj.exportedAt : bundle.exportedAt;
    bundle.includesCredentials = Boolean(rawObj.includesCredentials);
    bundle.modelRouting = normalizeModelRoutingObject(rawObj.modelRouting);
    if (isPlainObject(rawObj.externalServices)) {
      for (const [k, v] of Object.entries(rawObj.externalServices)) {
        if (isPlainObject(v)) bundle.externalServices[k] = v;
      }
    }
    bundle.users = Array.isArray(rawObj.users) ? (rawObj.users.filter(isPlainObject) as unknown as LegacyUserEntry[]) : [];
    if (isPlainObject(rawObj.userMemories)) {
      for (const [k, v] of Object.entries(rawObj.userMemories)) {
        if (typeof v === 'string' && v.trim()) bundle.userMemories[k] = v;
      }
    }
    bundle.agents = Array.isArray(rawObj.agents) ? (rawObj.agents.filter(isPlainObject) as unknown as LegacyAgentEntry[]) : [];
    bundle.skills = Array.isArray(rawObj.skills) ? rawObj.skills.filter(isPlainObject) : [];
    bundle.connectors = Array.isArray(rawObj.connectors) ? rawObj.connectors.filter(isPlainObject) : [];
    bundle.oauthApps = Array.isArray(rawObj.oauthApps) ? rawObj.oauthApps.filter(isPlainObject) : [];
    if (isPlainObject(rawObj.autoApprove)) {
      bundle.autoApprove = {
        mode: typeof rawObj.autoApprove.mode === 'string' ? rawObj.autoApprove.mode : 'off',
        rules: Array.isArray(rawObj.autoApprove.rules) ? rawObj.autoApprove.rules.filter(isPlainObject) : [],
      };
    }
    bundle.webhooks = Array.isArray(rawObj.webhooks) ? rawObj.webhooks.filter(isPlainObject) : [];
    if (isPlainObject(rawObj.automationWebhookCredentials)) {
      bundle.automationWebhookCredentials = rawObj.automationWebhookCredentials;
    }
    bundle.canvases = Array.isArray(rawObj.canvases) ? rawObj.canvases.filter(isPlainObject) : [];
    if (isPlainObject(rawObj.proactive)) {
      for (const [k, v] of Object.entries(rawObj.proactive)) {
        if (isPlainObject(v)) bundle.proactive[k] = v;
      }
    }
    bundle.settings = isPlainObject(rawObj.settings) ? rawObj.settings : {};
    bundle.usage = Array.isArray(rawObj.usage) ? rawObj.usage.filter(isPlainObject) : [];
    bundle.warnings = Array.isArray(rawObj.warnings) ? rawObj.warnings.map(String) : [];
    return bundle;
  }

  // Format B: rokbot-host-config-backup (redacted snapshot from old config-backup.mjs)
  if (rawObj.kind === LEGACY_CONFIG_BACKUP_KIND && isPlainObject(rawObj.sections)) {
    const secs = rawObj.sections;
    const bundle = emptyBundle('config-backup-json');
    bundle.exportedAt = typeof rawObj.exportedAt === 'string' ? rawObj.exportedAt : bundle.exportedAt;
    bundle.includesCredentials = false;
    bundle.settings = {
      ...(isPlainObject(secs.profile) ? { profile: secs.profile } : {}),
      ...(isPlainObject(secs.harness) ? { harness: secs.harness } : {}),
      ...(isPlainObject(secs.notificationSettings) ? { notificationSettings: secs.notificationSettings } : {}),
      ...(isPlainObject(secs.autoCompaction) ? { autoCompaction: secs.autoCompaction } : {}),
      ...(isPlainObject(secs.suggestions) ? { suggestions: secs.suggestions } : {}),
      ...(isPlainObject(secs.prompts) ? { prompts: secs.prompts } : {}),
    };
    if (Array.isArray(secs.skills)) {
      for (const s of secs.skills) {
        if (!isPlainObject(s)) continue;
        let content = '';
        if (Array.isArray(s.files)) {
          const md = s.files.find((f) => isPlainObject(f) && String(f.path ?? '').toLowerCase().endsWith('.md')) as
            | Record<string, unknown>
            | undefined;
          if (md && typeof md.content === 'string') {
            content = md.encoding === 'base64' ? Buffer.from(md.content, 'base64').toString('utf8') : md.content;
          }
        } else if (typeof s.content === 'string') {
          content = s.content;
        }
        bundle.skills.push({
          id: String(s.id ?? uuid().slice(0, 10)),
          name: String(s.name ?? s.id ?? 'Skill'),
          description: String(s.description ?? ''),
          content,
          enabled: s.enabled !== false,
          source: 'host',
        });
      }
    }
    if (Array.isArray(secs.connectors)) {
      bundle.connectors = secs.connectors.filter(isPlainObject);
    }
    if (Array.isArray(secs.webhooks)) {
      bundle.webhooks = secs.webhooks.filter(isPlainObject);
    }
    bundle.warnings.push('此文件为旧版脱敏配置备份（rokbot-host-config-backup），不包含模型 API Key 与聊天记录。');
    return bundle;
  }

  throw badRequest('无法识别的旧版 Host 迁移 JSON 格式');
}

export async function parseLegacyArchiveFile(
  archivePath: string,
  filename: string,
  opts: { includeTranscripts?: boolean; includeAttachments?: boolean; includeUsage?: boolean } = {},
): Promise<{ bundle: LegacyHostMigrationBundle; tempDirs: string[] }> {
  const tempDirs: string[] = [];
  const lower = filename.toLowerCase();

  // Detect by magic bytes too in case filename lacks extension
  const head = Buffer.alloc(4);
  const fd = fs.openSync(archivePath, 'r');
  try {
    fs.readSync(fd, head, 0, 4, 0);
  } finally {
    fs.closeSync(fd);
  }
  const isGzip = head[0] === 0x1f && head[1] === 0x8b;
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;

  if (lower.endsWith('.json') && !isGzip && !isZip) {
    const raw = JSON.parse(fs.readFileSync(archivePath, 'utf8')) as unknown;
    if (!isPlainObject(raw)) throw badRequest('迁移 JSON 必须是对象');
    return { bundle: parseLegacyBundleJson(raw), tempDirs };
  }

  if (isGzip || lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.tar')) {
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tgz-extract-'));
    tempDirs.push(extractDir);
    await extractTarFileToDir(archivePath, extractDir);
    const bundle = await parseLegacyDataDirectory(extractDir, {
      ...opts,
      sourceKind: 'archive-tgz',
      tempDirsToCleanup: tempDirs,
    });
    return { bundle, tempDirs };
  }

  if (isZip || lower.endsWith('.zip')) {
    const buf = fs.readFileSync(archivePath);
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-zip-extract-'));
    tempDirs.push(extractDir);
    const entries = parseZipBuffer(buf, { maxTotalUncompressedBytes: 512 * 1024 * 1024 });
    for (const entry of entries) {
      const cleaned = entry.name.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
      if (!cleaned || cleaned.split('/').includes('..')) continue;
      const target = path.resolve(extractDir, cleaned);
      if (!target.startsWith(extractDir + path.sep)) continue;
      if (entry.name.endsWith('/')) {
        fs.mkdirSync(target, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, entry.readBuffer());
      }
    }
    const bundle = await parseLegacyDataDirectory(extractDir, {
      ...opts,
      sourceKind: 'archive-zip',
      tempDirsToCleanup: tempDirs,
    });
    return { bundle, tempDirs };
  }

  // Fallback: try parsing as JSON
  try {
    const raw = JSON.parse(fs.readFileSync(archivePath, 'utf8')) as unknown;
    if (isPlainObject(raw)) {
      return { bundle: parseLegacyBundleJson(raw), tempDirs };
    }
  } catch {
    // ignore
  }
  throw badRequest('不支持的迁移文件格式，请上传 .tar.gz、.tgz、.tar、.zip 或 .json 文件');
}

function validateRemoteHostUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw badRequest('旧版 Host 地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('旧版 Host 地址仅支持 http:// 或 https://');
  }
  if (parsed.username || parsed.password) {
    throw badRequest('旧版 Host 地址不能包含内嵌账号密码');
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === '100.100.100.200' || host === 'metadata.google.internal') {
    throw badRequest('禁止访问云元数据地址');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

function extractSetCookieHeader(res: Response): string {
  const hdrs = res.headers as unknown as { getSetCookie?: () => string[] };
  const list = typeof hdrs.getSetCookie === 'function' ? hdrs.getSetCookie() : [];
  if (list.length > 0) {
    return list.map((c) => c.split(';')[0]!.trim()).filter(Boolean).join('; ');
  }
  const single = res.headers.get('set-cookie');
  if (!single) return '';
  return single.split(';')[0]!.trim();
}

export async function pullFromLegacyHost(opts: {
  baseUrl: string;
  username?: string;
  password: string;
  includeCredentials?: boolean;
  includeTranscripts?: boolean;
  includeAttachments?: boolean;
  includeUsage?: boolean;
  fetchImpl?: FetchLike;
}): Promise<{ bundle: LegacyHostMigrationBundle; tempDirs: string[] }> {
  const baseUrl = validateRemoteHostUrl(opts.baseUrl);
  const fetchFn = opts.fetchImpl ?? (globalThis.fetch as FetchLike);
  const includeCredentials = opts.includeCredentials !== false;
  const includeTranscripts = opts.includeTranscripts !== false;
  const includeAttachments = opts.includeAttachments !== false;
  const includeUsage = Boolean(opts.includeUsage);
  const tempDirs: string[] = [];

  if (!opts.password) {
    throw badRequest('请提供旧版 Host 管理员密码');
  }

  let cookieHeader = '';
  let pairedDeviceId: string | null = null;

  const adminHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
    Origin: new URL(baseUrl).origin,
    'x-rokbot-csrf': '1',
    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    ...extra,
  });

  // 1. Login to legacy Host admin API
  const loginRes = await fetchFn(`${baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: adminHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      ...(opts.username?.trim() ? { username: opts.username.trim() } : {}),
      password: opts.password,
    }),
  });
  if (!loginRes.ok) {
    const errText = await loginRes.text().catch(() => '');
    throw new HttpError(
      loginRes.status === 401 ? 401 : 502,
      `登录旧版 Host 失败 (${loginRes.status}): ${errText.slice(0, 200)}`,
    );
  }
  cookieHeader = extractSetCookieHeader(loginRes);

  try {
    // 2. Prefer full authenticated export endpoint (includes API keys & secrets)
    const expRes = await fetchFn(`${baseUrl}/admin/api/migrate/host-export`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        password: opts.password,
        includeCredentials,
        includeTranscripts,
        includeAttachments,
        includeUsage,
      }),
    });

    if (expRes.ok) {
      const expJson = (await expRes.json()) as Record<string, unknown>;
      const bundle = parseLegacyBundleJson(expJson, 'remote-full');

      // Download large non-inline attachments into staging temp dir
      if (includeAttachments) {
        const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-remote-att-'));
        let downloadedAny = false;
        for (const ag of bundle.agents) {
          for (const att of ag.attachments ?? []) {
            if (!att.downloadable || att.inlineBase64) continue;
            try {
              const attRes = await fetchFn(
                `${baseUrl}/admin/api/migrate/host-export/attachment?agentId=${encodeURIComponent(ag.id)}&name=${encodeURIComponent(att.name)}`,
                { method: 'GET', headers: adminHeaders() },
              );
              if (attRes.ok) {
                const buf = Buffer.from(await attRes.arrayBuffer());
                const safeAgentDir = path.join(dlDir, ag.id.replace(/[^A-Za-z0-9._-]/g, '_'));
                fs.mkdirSync(safeAgentDir, { recursive: true });
                const outFile = path.join(safeAgentDir, path.basename(att.name));
                fs.writeFileSync(outFile, buf);
                att.localPath = outFile;
                downloadedAny = true;
              } else {
                bundle.warnings.push(`附件 ${ag.id}/${att.name} 下载失败 (HTTP ${attRes.status})`);
              }
            } catch (err) {
              bundle.warnings.push(`附件 ${ag.id}/${att.name} 下载失败: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
        if (downloadedAny) tempDirs.push(dlDir);
        else fs.rmSync(dlDir, { recursive: true, force: true });
      }

      return { bundle, tempDirs };
    }

    if (expRes.status !== 404) {
      const errText = await expRes.text().catch(() => '');
      throw new HttpError(
        expRes.status === 401 ? 401 : 502,
        `旧版 Host 导出失败 (${expRes.status}): ${errText.slice(0, 200)}`,
      );
    }

    // 3. Compatibility fallback for older un-upgraded Hosts (404 on /host-export)
    const bundle = emptyBundle('remote-compat');
    bundle.includesCredentials = false;
    bundle.warnings.push(
      '目标旧版 Host 尚未升级完整导出接口 (/admin/api/migrate/host-export)，已自动使用兼容模式拉取。由于旧版接口会脱敏 API Key，请在下方补填缺失的 API Key 后再执行导入。',
    );

    const fetchJsonOpt = async (urlPath: string, init: RequestInit = {}): Promise<Record<string, unknown> | null> => {
      try {
        const r = await fetchFn(`${baseUrl}${urlPath}`, {
          ...init,
          headers: adminHeaders((init.headers as Record<string, string>) ?? {}),
        });
        if (!r.ok) return null;
        const j = (await r.json()) as unknown;
        return isPlainObject(j) ? j : null;
      } catch {
        return null;
      }
    };

    const modelRes = await fetchJsonOpt('/admin/api/model');
    if (modelRes) {
      bundle.modelRouting = normalizeModelRoutingObject(modelRes.routing ?? modelRes.config ?? modelRes);
    }

    const backupRes = await fetchJsonOpt('/admin/api/backup/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (backupRes && isPlainObject(backupRes.sections)) {
      const parsedBackup = parseLegacyBundleJson(backupRes, 'remote-compat');
      bundle.settings = parsedBackup.settings;
      bundle.skills = parsedBackup.skills;
      bundle.connectors = parsedBackup.connectors;
      bundle.webhooks = parsedBackup.webhooks;
    }

    const aaRes = await fetchJsonOpt('/admin/api/auto-approve');
    if (aaRes) {
      bundle.autoApprove = {
        mode: typeof aaRes.mode === 'string' ? aaRes.mode : 'off',
        rules: Array.isArray(aaRes.rules) ? aaRes.rules.filter(isPlainObject) : [],
      };
    }

    const usersRes = await fetchJsonOpt('/admin/api/users');
    if (usersRes && Array.isArray(usersRes.users)) {
      for (const u of usersRes.users) {
        if (!isPlainObject(u)) continue;
        bundle.users.push({
          id: String(u.id ?? 'default'),
          username: String(u.username ?? 'admin'),
          displayName: String(u.displayName ?? u.username ?? 'User'),
          role: u.role === 'admin' ? 'admin' : 'member',
          disabled: Boolean(u.disabled),
          isPrimary: Boolean(u.isPrimary),
        });
      }
    }

    const voiceRes = await fetchJsonOpt('/admin/api/voice');
    if (voiceRes) bundle.externalServices.voice = voiceRes;
    const speechRes = await fetchJsonOpt('/admin/api/speech');
    if (speechRes) bundle.externalServices.speech = speechRes;
    const proactiveRes = await fetchJsonOpt('/admin/api/proactive');
    if (proactiveRes) bundle.proactive.default = proactiveRes;

    // Create temporary paired device to fetch agents, avatars, transcripts, memories, automations
    const pairKeyRes = await fetchJsonOpt('/admin/api/pairing-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const pairingCode =
      typeof pairKeyRes?.code === 'string'
        ? pairKeyRes.code
        : typeof pairKeyRes?.key === 'string'
          ? pairKeyRes.key
          : typeof pairKeyRes?.pairingKey === 'string'
            ? pairKeyRes.pairingKey
            : '';

    if (pairingCode) {
      const pairRes = await fetchFn(`${baseUrl}/connect/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: pairingCode,
          pairingKey: pairingCode,
          deviceName: 'RokBot Migration Puller',
          platform: 'web',
          clientDeviceId: `mig-${uuid().slice(0, 12)}`,
        }),
      });
      if (pairRes.ok) {
        const pairData = (await pairRes.json()) as Record<string, unknown>;
        const deviceToken = String(pairData.token ?? pairData.accessToken ?? '');
        pairedDeviceId =
          typeof pairData.deviceId === 'string'
            ? pairData.deviceId
            : isPlainObject(pairData.device) && typeof pairData.device.id === 'string'
              ? pairData.device.id
              : null;

        if (deviceToken) {
          const devHeaders = { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' };
          const rpcCall = async (rpcName: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown> | null> => {
            try {
              const r = await fetchFn(`${baseUrl}/api/${rpcName}`, {
                method: 'POST',
                headers: devHeaders,
                body: JSON.stringify(body),
              });
              if (!r.ok) return null;
              const j = (await r.json()) as unknown;
              return isPlainObject(j) ? j : null;
            } catch {
              return null;
            }
          };

          const listAgentsRes = await rpcCall('listAgents', {});
          const rawAgents = Array.isArray(listAgentsRes?.agents) ? listAgentsRes.agents : [];
          for (const ra of rawAgents) {
            if (!isPlainObject(ra) || typeof ra.id !== 'string') continue;
            const agentId = ra.id;
            const entry: LegacyAgentEntry = {
              id: agentId,
              ownerUserId: 'default',
              profile: {
                name: ra.name ?? ra.title ?? agentId,
                title: ra.title ?? '',
                description: ra.description ?? '',
                avatarShape: ra.avatarShape ?? 'circle',
                avatarColor: ra.avatarColor ?? 'blue',
              },
              transcriptEntries: [],
              automations: [],
              attachments: [],
            };

            if (includeAttachments) {
              try {
                const avRes = await fetchFn(`${baseUrl}/avatars/${encodeURIComponent(agentId)}`, {
                  headers: { Authorization: `Bearer ${deviceToken}` },
                });
                if (avRes.ok) {
                  const buf = Buffer.from(await avRes.arrayBuffer());
                  if (buf.length > 0 && buf.length <= 5 * 1024 * 1024) {
                    entry.avatarImage = {
                      mimeType: avRes.headers.get('content-type') || 'image/png',
                      base64: buf.toString('base64'),
                    };
                  }
                }
              } catch {
                // ignore
              }
            }

            if (includeTranscripts) {
              const trRes =
                (await rpcCall('getTranscript', { agentId, limit: 500 })) ??
                (await rpcCall('getTranscriptWindow', { agentId, limit: 500 }));
              const items = Array.isArray(trRes?.entries)
                ? trRes.entries
                : Array.isArray(trRes?.messages)
                  ? trRes.messages
                  : [];
              entry.transcriptEntries = items.filter(isPlainObject).map((m, idx) => ({ seq: idx + 1, id: String(m.id ?? uuid()), entry: m }));
            }

            const memRes = await rpcCall('getAgentMemory', { agentId });
            if (typeof memRes?.content === 'string') entry.memory = memRes.content;

            const autoRes = await rpcCall('getAgentAutomations', { agentId });
            if (Array.isArray(autoRes?.automations)) {
              entry.automations = autoRes.automations.filter(isPlainObject);
            }

            bundle.agents.push(entry);
          }

          const uMemRes = await rpcCall('getUserMemory', {});
          if (typeof uMemRes?.content === 'string' && uMemRes.content.trim()) {
            bundle.userMemories.default = uMemRes.content;
          }
        }
      }
    }

    return { bundle, tempDirs };
  } finally {
    if (pairedDeviceId) {
      await fetchFn(`${baseUrl}/admin/api/devices/${encodeURIComponent(pairedDeviceId)}/revoke`, {
        method: 'POST',
        headers: adminHeaders({ 'Content-Type': 'application/json' }),
        body: '{}',
      }).catch(() => {});
    }
    await fetchFn(`${baseUrl}/admin/api/logout`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: '{}',
    }).catch(() => {});
  }
}

export function buildLegacyMigrationPreview(previewId: string, bundle: LegacyHostMigrationBundle): LegacyMigrationPreview {
  const providers = (bundle.modelRouting?.providers ?? []).map((p) => {
    const hasKey = Boolean(p.apiKey && p.apiKey.length > 0);
    return {
      id: p.id,
      name: p.name,
      apiFormat: p.apiFormat,
      baseUrl: p.baseUrl,
      hasApiKey: hasKey,
      ...(p.authType ? { authType: p.authType } : {}),
    };
  });
  const missingApiKeyProviders = providers
    .filter((p) => !p.hasApiKey && p.baseUrl !== 'demo://local' && p.authType !== 'oauth')
    .map(({ id, name, apiFormat, baseUrl }) => ({ id, name, apiFormat, baseUrl }));

  let transcripts = 0;
  let attachments = 0;
  let automations = 0;
  let memories = Object.keys(bundle.userMemories).length;

  const bots = bundle.agents.map((a) => {
    const msgCnt = a.transcriptEntries?.length ?? 0;
    const attCnt = a.attachments?.length ?? 0;
    const autoCnt = a.automations?.length ?? 0;
    transcripts += msgCnt;
    attachments += attCnt;
    automations += autoCnt;
    if (a.memory?.trim()) memories += 1;
    const prof = a.profile ?? {};
    const meta = a.metadata ?? {};
    return {
      id: a.id,
      name: String(prof.name ?? meta.name ?? a.id),
      title: String(prof.title ?? meta.title ?? ''),
      messagesCount: msgCnt,
      attachmentsCount: attCnt,
      automationsCount: autoCnt,
      hasMemory: Boolean(a.memory?.trim()),
      hasAvatar: Boolean(a.avatarImage?.base64),
    };
  });

  return {
    previewId,
    sourceKind: bundle.sourceKind,
    exportedAt: bundle.exportedAt,
    includesCredentials: bundle.includesCredentials,
    counts: {
      providers: providers.length,
      profiles: bundle.modelRouting?.profiles.length ?? 0,
      users: bundle.users.length,
      agents: bundle.agents.length,
      transcripts,
      memories,
      attachments,
      skills: bundle.skills.length,
      automations,
      connectors: bundle.connectors.length,
      autoApproveRules: bundle.autoApprove.rules.length,
      webhooks: bundle.webhooks.length,
      canvases: bundle.canvases.length,
      proactive: Object.keys(bundle.proactive).length,
      externalServices: Object.keys(bundle.externalServices).length,
      usage: bundle.usage.length,
      hasSettings: Object.keys(bundle.settings).length > 0,
    },
    providers,
    missingApiKeyProviders,
    bots,
    warnings: [...bundle.warnings],
  };
}

function parseAvatarStyle(
  v: unknown,
): 'orb' | 'chassis' | 'antenna' | 'visor' | 'pixel' | 'official' | undefined {
  if (v === 'orb' || v === 'chassis' || v === 'antenna' || v === 'visor' || v === 'pixel' || v === 'official') {
    return v;
  }
  return undefined;
}

function writePrivateJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function normalizeLegacyTranscriptEntry(raw: LegacyTranscriptEntry, fallbackTs: number): Record<string, unknown> | null {
  const inner = isPlainObject(raw.entry) ? raw.entry : raw;
  const id = String(raw.id ?? inner.id ?? uuid());
  const kind = typeof inner.kind === 'string' && inner.kind ? inner.kind : 'message';
  const timestampMs =
    typeof inner.timestampMs === 'number' && Number.isFinite(inner.timestampMs)
      ? inner.timestampMs
      : typeof inner.createdAtMs === 'number'
        ? inner.createdAtMs
        : fallbackTs;

  if (kind === 'send-message') {
    const msgObj = isPlainObject(inner.message) ? inner.message : {};
    const msgType = typeof msgObj.type === 'string' ? msgObj.type.trim().toLowerCase() : '';
    if (!msgType || msgType === 'text') {
      const content = typeof msgObj.content === 'string' ? msgObj.content : String(inner.content ?? '');
      return {
        ...inner,
        id,
        kind: 'message',
        role: 'assistant',
        content,
        timestampMs,
      };
    }
    return {
      ...inner,
      id,
      kind: 'send-message',
      timestampMs,
    };
  }
  return {
    ...inner,
    id,
    kind,
    timestampMs,
  };
}

function rewriteLegacyAttachmentPaths(
  entry: Record<string, unknown>,
  pathMap: Map<string, string>,
  assetPathMap: Map<string, string> = new Map(),
): Record<string, unknown> {
  if (pathMap.size === 0 && assetPathMap.size === 0) return entry;
  let serialized = JSON.stringify(entry);
  for (const [legacyFileName, newAbsPath] of pathMap.entries()) {
    const escaped = legacyFileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:/data/runtime/host-data)?/agents/[^/"'\\\\]+/attachments/${escaped}`, 'g');
    serialized = serialized.replace(re, newAbsPath.replace(/\\/g, '\\\\'));
  }
  for (const [legacyFileName, newAbsPath] of assetPathMap.entries()) {
    const escaped = legacyFileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:/data/runtime/host-data)?/agents/[^/"'\\\\]+/assets/${escaped}`, 'g');
    serialized = serialized.replace(re, newAbsPath.replace(/\\/g, '\\\\'));
  }
  try {
    return JSON.parse(serialized) as Record<string, unknown>;
  } catch {
    return entry;
  }
}

export function importLegacyHostBundle(
  deps: AdminDeps,
  actorUserId: string,
  bundle: LegacyHostMigrationBundle,
  opts: LegacyMigrationImportOptions = {},
): LegacyMigrationImportResult {
  const conflictStrategy: LegacyConflictStrategy =
    opts.conflictStrategy === 'overwrite' || opts.conflictStrategy === 'skip' ? opts.conflictStrategy : 'merge';
  const pauseImportedAutomations = opts.pauseImportedAutomations !== false;
  const selected =
    Array.isArray(opts.selectedSections) && opts.selectedSections.length > 0
      ? new Set(opts.selectedSections)
      : null;
  const wants = (section: string) => !selected || selected.has(section);
  const selectedBots =
    Array.isArray(opts.selectedBotIds) && opts.selectedBotIds.length > 0 ? new Set(opts.selectedBotIds) : null;
  const overrides = opts.apiKeyOverrides ?? {};

  const now = Date.now();
  const warnings = [...bundle.warnings];
  const restored = {
    modelRouting: 0,
    modelProvidersWithKeys: 0,
    externalServices: 0,
    users: 0,
    agents: 0,
    transcripts: 0,
    memories: 0,
    attachments: 0,
    assets: 0,
    avatars: 0,
    skills: 0,
    automations: 0,
    tasks: 0,
    voiceCalls: 0,
    devices: 0,
    suggestionHabits: 0,
    connectors: 0,
    autoApproveRules: 0,
    webhooks: 0,
    canvases: 0,
    proactive: 0,
    settings: 0,
    usage: 0,
  };
  const skipped: Record<string, number> = {};
  const bumpSkip = (k: string) => {
    skipped[k] = (skipped[k] ?? 0) + 1;
  };
  const missingApiKeyProviders: Array<{ id: string; name: string; baseUrl: string }> = [];

  // 1. Model routing (with apiKeyOverrides + merge preservation)
  if (wants('modelRouting') && bundle.modelRouting) {
    try {
      const existingCfg = deps.db.getModelConfigRow().config;
      const existingProvById = new Map(existingCfg.providers.map((p) => [p.id, p]));
      const existingProvByUrl = new Map(existingCfg.providers.map((p) => [p.baseUrl.replace(/\/+$/, ''), p]));

      const providers = bundle.modelRouting.providers.map((p) => {
        const overrideKey = overrides[p.id] ?? overrides[p.name] ?? overrides[p.baseUrl] ?? '';
        const baseUrl = opts.rewriteDockerInternalHost ? rewriteDockerInternalUrls(p.baseUrl) : p.baseUrl;
        const prev = existingProvById.get(p.id) ?? existingProvByUrl.get(baseUrl.replace(/\/+$/, '')) ?? existingProvByUrl.get(p.baseUrl.replace(/\/+$/, ''));
        const apiKey = overrideKey.trim() || p.apiKey || (conflictStrategy === 'merge' ? prev?.apiKey : undefined);
        if (apiKey) restored.modelProvidersWithKeys += 1;
        else if (baseUrl !== 'demo://local' && p.authType !== 'oauth') {
          missingApiKeyProviders.push({ id: p.id, name: p.name, baseUrl });
        }
        return {
          ...p,
          baseUrl,
          apiFormat: normalizeApiFormat(p.apiFormat),
          ...(apiKey ? { apiKey } : {}),
        };
      });

      const validProviderIds = new Set(providers.map((p) => p.id));
      const profiles = bundle.modelRouting.profiles.filter(
        (pr) => typeof pr.providerId === 'string' && validProviderIds.has(pr.providerId),
      );

      if (providers.length > 0 && profiles.length > 0) {
        const validProfileIds = new Set(profiles.map((pr) => String(pr.id)));
        const fallbackDefaultProfile = String(profiles[0]!.id);
        const defaultRoute =
          bundle.modelRouting.defaultRoute &&
          typeof bundle.modelRouting.defaultRoute.profileId === 'string' &&
          validProfileIds.has(bundle.modelRouting.defaultRoute.profileId)
            ? bundle.modelRouting.defaultRoute
            : { profileId: fallbackDefaultProfile, effort: 'default', fallbacks: [] };

        deps.router.updateConfig(
          {
            version: 1,
            providers,
            profiles,
            defaultRoute,
            botRoutes: bundle.modelRouting.botRoutes ?? {},
            ...(bundle.modelRouting.scenarioRoutes ? { scenarioRoutes: bundle.modelRouting.scenarioRoutes } : {}),
            ...(bundle.modelRouting.adaptiveRouting !== undefined
              ? { adaptiveRouting: bundle.modelRouting.adaptiveRouting }
              : {}),
          },
          true,
        );
        restored.modelRouting = 1;
      }
    } catch (err) {
      warnings.push(`导入模型路由失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. External services (voice.json, speech.json, media.json, web-services.json)
  if (wants('externalServices') && Object.keys(bundle.externalServices).length > 0) {
    const fileMap: Record<string, string> = {
      voice: 'voice.json',
      speech: 'speech.json',
      media: 'media.json',
      webServices: 'web-services.json',
    };
    for (const [key, fname] of Object.entries(fileMap)) {
      const val = bundle.externalServices[key];
      if (!val || !isPlainObject(val)) continue;
      const target = path.join(deps.db.dataDir, fname);
      if (conflictStrategy === 'skip' && fs.existsSync(target)) {
        bumpSkip('externalServices');
        continue;
      }
      const nextVal = opts.rewriteDockerInternalHost ? rewriteDockerInternalUrls(val) : val;
      writePrivateJson(target, nextVal);
      restored.externalServices += 1;
    }
    clearExternalServiceConfigCache();
  }

  // 3. Users (map old primary admin -> current actorUserId so operator never locks out)
  const userIdMap = new Map<string, string>();
  userIdMap.set('default', actorUserId);
  if (wants('users')) {
    for (const u of bundle.users) {
      if (u.isPrimary || u.id === 'default') {
        userIdMap.set(u.id, actorUserId);
        if (opts.preservePrimaryPassword && u.passwordScrypt?.salt && u.passwordScrypt?.hash) {
          const nextHash = `scrypt$n=32768$${u.passwordScrypt.salt}$${u.passwordScrypt.hash}`;
          deps.db.db
            .prepare('UPDATE users SET password_hash = ?, updated_at_ms = ? WHERE id = ?')
            .run(nextHash, now, actorUserId);
        }
        continue;
      }
      const existingById = deps.db.getUserById(u.id);
      const existingByName = deps.db.getUserByUsername(u.username);
      if (existingById || existingByName) {
        const target = existingById ?? existingByName!;
        userIdMap.set(u.id, target.id);
        bumpSkip('users');
        continue;
      }
      const passwordHash =
        u.passwordScrypt?.salt && u.passwordScrypt?.hash
          ? `scrypt$n=32768$${u.passwordScrypt.salt}$${u.passwordScrypt.hash}`
          : u.passwordHash
            ? u.passwordHash
            : `scrypt$n=32768$${randomBytes(16).toString('hex')}$${randomBytes(64).toString('hex')}`;
      const newUid = VALID_ID_RE.test(u.id) ? u.id : `usr-${uuid().slice(0, 10)}`;
      deps.db.insertUser({
        id: newUid,
        username: u.username,
        displayName: u.displayName || u.username,
        role: u.role === 'admin' ? 'admin' : 'member',
        passwordHash,
        avatarDataUrl: null,
        createdAtMs: u.createdAt ? Date.parse(u.createdAt) || now : now,
        updatedAtMs: now,
      });
      userIdMap.set(u.id, newUid);
      restored.users += 1;
    }
  }

  // 3b. User profiles (display_name + avatar_data_url)
  if (wants('users') && bundle.userProfiles && isPlainObject(bundle.userProfiles)) {
    for (const [oldUid, prof] of Object.entries(bundle.userProfiles)) {
      if (!isPlainObject(prof)) continue;
      const targetUid = userIdMap.get(oldUid) ?? (oldUid === 'default' ? actorUserId : null);
      if (!targetUid) continue;
      const curUser = deps.db.getUserById(targetUid);
      if (!curUser) continue;
      const displayName =
        typeof prof.displayName === 'string' && prof.displayName.trim()
          ? prof.displayName.trim().slice(0, 80)
          : curUser.displayName;
      const avatarDataUrl =
        typeof prof.avatarDataUrl === 'string' && prof.avatarDataUrl.startsWith('data:image/')
          ? prof.avatarDataUrl
          : curUser.avatarDataUrl;
      deps.db.db
        .prepare('UPDATE users SET display_name = ?, avatar_data_url = ?, updated_at_ms = ? WHERE id = ?')
        .run(displayName, avatarDataUrl, now, targetUid);
    }
  }

  // 3c. Active paired devices (optional)
  if (opts.includeDevices && Array.isArray(bundle.devices) && bundle.devices.length > 0) {
    const insertDeviceStmt = deps.db.db.prepare(
      `INSERT OR IGNORE INTO devices (
         id, user_id, device_name, platform, client_kind, client_device_id,
         bundle_id, app_version, token_hash, admin_trusted, push_capable,
         push_config_json, revoked_at_ms, created_at_ms, last_seen_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    );
    const txDevices = deps.db.db.transaction(() => {
      for (const d of bundle.devices ?? []) {
        if (!isPlainObject(d) || d.revokedAt) continue;
        const tokenHash = typeof d.hash === 'string' ? d.hash.trim() : '';
        if (!tokenHash) continue;
        const id = typeof d.id === 'string' && d.id.trim() ? d.id.trim() : uuid();
        const ownerId =
          typeof d.userId === 'string' && userIdMap.has(d.userId)
            ? userIdMap.get(d.userId)!
            : actorUserId;
        const ownerRow = deps.db.getUserById(ownerId);
        const rawPlat = typeof d.platform === 'string' ? d.platform.toLowerCase() : 'desktop';
        const platform = ['desktop', 'android', 'ios', 'web'].includes(rawPlat) ? rawPlat : 'desktop';
        const clientKind = typeof d.clientKind === 'string' && d.clientKind.trim() ? d.clientKind.trim() : platform;
        const clientDeviceId =
          typeof d.clientDeviceId === 'string' && d.clientDeviceId.trim() ? d.clientDeviceId.trim() : id;
        const deviceName =
          typeof d.name === 'string' && d.name.trim() ? d.name.trim().slice(0, 80) : id;
        const createdAtMs = typeof d.createdAt === 'string' ? Date.parse(d.createdAt) || now : now;
        const lastSeenAtMs = typeof d.lastSeenAt === 'string' ? Date.parse(d.lastSeenAt) || createdAtMs : createdAtMs;
        const res = insertDeviceStmt.run(
          id,
          ownerId,
          deviceName,
          platform,
          clientKind,
          clientDeviceId,
          typeof d.bundleId === 'string' ? d.bundleId : '',
          typeof d.appVersion === 'string' ? d.appVersion : '',
          tokenHash,
          ownerRow?.role === 'admin' ? 1 : 0,
          d.pushCapable ? 1 : 0,
          JSON.stringify(isPlainObject(d.pushConfig) ? d.pushConfig : { provider: 'none' }),
          createdAtMs,
          lastSeenAtMs,
        );
        if (res.changes > 0) restored.devices += 1;
      }
    });
    txDevices();
  }

  // 4. User memories
  if (wants('memories')) {
    for (const [oldUid, content] of Object.entries(bundle.userMemories)) {
      if (!content.trim()) continue;
      const targetUid = userIdMap.get(oldUid) ?? actorUserId;
      const cur = deps.db.getUserMemory(targetUid).content;
      if (conflictStrategy === 'skip' && cur.trim()) {
        bumpSkip('memories');
        continue;
      }
      const next =
        conflictStrategy === 'overwrite' || !cur.trim()
          ? content.trim()
          : cur.includes(content.trim())
            ? cur
            : `${cur.trim()}\n\n${content.trim()}`;
      if (next !== cur) {
        deps.db.setUserMemory(targetUid, next);
        restored.memories += 1;
      }
    }
  }

  // 5. Agents (+ avatars, memories, attachments, assets, transcripts, tasks, voiceCalls, automations)
  const importedAgentIds = new Map<string, string>();
  const pendingGroupMembers: Array<{ groupId: string; memberIds: string[] }> = [];
  if (wants('agents') || wants('transcripts') || wants('attachments') || wants('memories') || wants('automations')) {
    for (const ag of bundle.agents) {
      if (selectedBots && !selectedBots.has(ag.id)) continue;
      const agentId = VALID_ID_RE.test(ag.id) ? ag.id : `mig-${uuid().slice(0, 10)}`;
      importedAgentIds.set(ag.id, agentId);
      const ownerUserId = userIdMap.get(ag.ownerUserId ?? 'default') ?? actorUserId;
      const prof = ag.profile ?? {};
      const meta = ag.metadata ?? {};
      const sett = ag.settings ?? {};
      const name = String(prof.name ?? meta.name ?? agentId).trim() || agentId;
      const title = String(prof.title ?? meta.title ?? '');
      const description = String(prof.description ?? meta.description ?? '');
      const instructions = ag.instructions ?? String(meta.instructions ?? '');
      const existing = deps.db.getAgentRecord(agentId);
      const agentCreatedAtMs =
        typeof ag.createdAtMs === 'number' && Number.isFinite(ag.createdAtMs) && ag.createdAtMs > 0
          ? Math.floor(ag.createdAtMs)
          : now;
      const agentLastActivityAtMs =
        typeof ag.lastActivityAtMs === 'number' && Number.isFinite(ag.lastActivityAtMs) && ag.lastActivityAtMs > 0
          ? Math.floor(ag.lastActivityAtMs)
          : agentCreatedAtMs;
      const voiceObj = isPlainObject(sett.voice)
        ? sett.voice
        : typeof sett.voiceId === 'string' && sett.voiceId.trim()
          ? { voiceId: sett.voiceId.trim() }
          : {};

      if (wants('agents')) {
        if (!existing) {
          deps.db.insertAgent(
            {
              id: agentId,
              ownerUserId,
              name,
              title,
              description,
              instructions,
              role: 'assistant',
              avatarPath: null,
              avatarVersion: 1,
              avatarShape: typeof prof.avatarShape === 'string' && prof.avatarShape ? prof.avatarShape : 'circle',
              avatarColor: typeof prof.avatarColor === 'string' && prof.avatarColor ? prof.avatarColor : 'blue',
              avatarStyle: parseAvatarStyle(prof.avatarStyle) ?? 'orb',
              isActive: false,
              isRunning: false,
              isComposingMessage: false,
              hasUnread: false,
              unreadCount: 0,
              lastViewedAtMs: agentLastActivityAtMs,
              lastActivityAtMs: agentLastActivityAtMs,
              awaitingUserResponse: null,
              activeProgress: null,
              notificationsEnabled: sett.notificationsEnabled !== false,
              notifyOnUpdatesEnabled: sett.notifyOnAgentUpdates !== false,
              isHiddenFromSidebar: Boolean(sett.hiddenFromSidebar ?? sett.isHiddenFromSidebar),
              origin: ag.origin || 'migration',
              isGroup: Boolean(ag.isGroup),
              voice: voiceObj,
              createdAtMs: agentCreatedAtMs,
              updatedAtMs: agentLastActivityAtMs,
            },
            [],
          );
          restored.agents += 1;
        } else if (conflictStrategy === 'overwrite' || conflictStrategy === 'merge') {
          deps.db.updateAgentFields(agentId, {
            name: conflictStrategy === 'overwrite' ? name : existing.name || name,
            title: conflictStrategy === 'overwrite' ? title : existing.title || title,
            description: conflictStrategy === 'overwrite' ? description : existing.description || description,
            instructions: conflictStrategy === 'overwrite' ? instructions : existing.instructions || instructions,
            ...(typeof prof.avatarShape === 'string' && prof.avatarShape ? { avatarShape: prof.avatarShape } : {}),
            ...(typeof prof.avatarColor === 'string' && prof.avatarColor ? { avatarColor: prof.avatarColor } : {}),
            ...(ag.isGroup ? { isGroup: true } : {}),
            ...(Object.keys(voiceObj).length > 0 ? { voice: voiceObj } : {}),
            ...(ag.lastActivityAtMs ? { lastActivityAtMs: agentLastActivityAtMs } : {}),
          });
          restored.agents += 1;
        } else {
          bumpSkip('agents');
        }
        if (ag.isGroup && Array.isArray(ag.groupMemberIds) && ag.groupMemberIds.length > 0) {
          pendingGroupMembers.push({ groupId: agentId, memberIds: ag.groupMemberIds });
        }
      }

      if (!deps.db.getAgentRecord(agentId)) continue;

      // Avatar bytes
      if (wants('agents') && ag.avatarImage?.base64) {
        try {
          const buf = Buffer.from(ag.avatarImage.base64, 'base64');
          if (buf.length > 0 && buf.length <= 5 * 1024 * 1024) {
            const dir = path.join(deps.db.agentsDir, agentId);
            fs.mkdirSync(dir, { recursive: true });
            const avatarPath = path.join(dir, 'avatar.png');
            fs.writeFileSync(avatarPath, buf);
            const curAg = deps.db.getAgentRecord(agentId)!;
            deps.db.updateAgentFields(agentId, { avatarPath, avatarVersion: curAg.avatarVersion + 1 });
            restored.avatars += 1;
          }
        } catch (err) {
          warnings.push(`导入 Bot ${agentId} 头像失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Agent memory
      if (wants('memories') && ag.memory?.trim()) {
        const curMem = deps.db.getAgentMemory(agentId).content;
        if (conflictStrategy === 'skip' && curMem.trim()) {
          bumpSkip('memories');
        } else {
          const next =
            conflictStrategy === 'overwrite' || !curMem.trim()
              ? ag.memory.trim()
              : curMem.includes(ag.memory.trim())
                ? curMem
                : `${curMem.trim()}\n\n${ag.memory.trim()}`;
          if (next !== curMem) {
            deps.db.setAgentMemory(agentId, next);
            restored.memories += 1;
          }
        }
      }

      // Attachments (dedupe by agent_id + file_name + sha256)
      const attachmentPathMap = new Map<string, string>();
      if (wants('attachments') && Array.isArray(ag.attachments)) {
        const attDir = path.join(deps.db.agentsDir, agentId, 'attachments');
        fs.mkdirSync(attDir, { recursive: true });
        for (const att of ag.attachments) {
          try {
            const safeName = validateFilename(att.name);
            let buf: Buffer | null = null;
            if (att.inlineBase64) {
              buf = Buffer.from(att.inlineBase64, 'base64');
            } else if (att.localPath && fs.existsSync(att.localPath)) {
              const lst = fs.lstatSync(att.localPath);
              if (lst.isFile() && !lst.isSymbolicLink()) {
                buf = fs.readFileSync(att.localPath);
              }
            }
            if (!buf) continue;
            const sha = sha256Hex(buf);
            const dup = deps.db.db
              .prepare('SELECT file_path FROM attachments WHERE agent_id = ? AND file_name = ? AND sha256 = ?')
              .get(agentId, safeName, sha) as { file_path: string } | undefined;
            if (dup) {
              attachmentPathMap.set(att.name, dup.file_path);
              bumpSkip('attachments');
              continue;
            }
            const stored = `${now}-${uuid().slice(0, 8)}-${safeName}`;
            const absPath = path.join(attDir, stored);
            fs.writeFileSync(absPath, buf);
            deps.db.db
              .prepare(
                `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(uuid(), agentId, ownerUserId, safeName, absPath, att.mimeType || mimeForFilename(safeName), buf.length, sha, now);
            attachmentPathMap.set(att.name, absPath);
            restored.attachments += 1;
          } catch (err) {
            warnings.push(`导入附件 ${agentId}/${att.name} 失败: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // Assets (copy directly without symlinks/hardlinks)
      const assetPathMap = new Map<string, string>();
      if (wants('attachments') && Array.isArray(ag.assets) && ag.assets.length > 0) {
        const assetDir = path.join(deps.db.agentsDir, agentId, 'assets');
        fs.mkdirSync(assetDir, { recursive: true });
        for (const asset of ag.assets) {
          try {
            const safeName = validateFilename(asset.name);
            const absPath = path.join(assetDir, safeName);
            if (asset.inlineBase64) {
              fs.writeFileSync(absPath, Buffer.from(asset.inlineBase64, 'base64'));
            } else if (asset.localPath && fs.existsSync(asset.localPath)) {
              const lst = fs.lstatSync(asset.localPath);
              if (!lst.isFile() || lst.isSymbolicLink()) continue;
              if (fs.existsSync(absPath) && conflictStrategy === 'skip') {
                assetPathMap.set(asset.name, absPath);
                bumpSkip('assets');
                continue;
              }
              fs.copyFileSync(asset.localPath, absPath);
            } else {
              continue;
            }
            assetPathMap.set(asset.name, absPath);
            restored.assets += 1;
          } catch (err) {
            warnings.push(`导入资产 ${agentId}/${asset.name} 失败: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // Transcript entries (dedupe by id, batched in transaction)
      if (wants('transcripts') && Array.isArray(ag.transcriptEntries) && ag.transcriptEntries.length > 0) {
        const txTranscripts = deps.db.db.transaction(() => {
          for (const rawEntry of ag.transcriptEntries ?? []) {
            const normalized = normalizeLegacyTranscriptEntry(rawEntry, agentCreatedAtMs);
            if (!normalized) continue;
            const entryId = String(normalized.id);
            if (deps.db.getTranscriptEntry(agentId, entryId)) {
              bumpSkip('transcripts');
              continue;
            }
            const rewritten = rewriteLegacyAttachmentPaths(normalized, attachmentPathMap, assetPathMap);
            deps.db.appendTranscriptEntry(agentId, rewritten as Parameters<typeof deps.db.appendTranscriptEntry>[1]);
            restored.transcripts += 1;
          }
        });
        txTranscripts();
      }

      // Agent tracked tasks
      if (Array.isArray(ag.tasks) && ag.tasks.length > 0) {
        const insertTaskStmt = deps.db.db.prepare(
          `INSERT OR IGNORE INTO agent_tasks (
             id, agent_id, task_key, title, status, notes, done, read, pinned, kind, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const txTasks = deps.db.db.transaction(() => {
          for (const t of ag.tasks ?? []) {
            if (!isPlainObject(t)) continue;
            const titleVal = String(t.title ?? '').trim();
            if (!titleVal) continue;
            const taskKey = typeof t.key === 'string' && t.key.trim() ? t.key.trim() : null;
            const id =
              typeof t.id === 'string' && t.id.trim()
                ? t.id.trim()
                : taskKey
                  ? `${agentId}:${taskKey}`
                  : uuid();
            const status = normalizeTaskStatus(t.status, Boolean(t.done));
            const done = status === 'done' || Boolean(t.done) ? 1 : 0;
            const createdMs = typeof t.createdAtMs === 'number' ? t.createdAtMs : typeof t.createdAt === 'string' ? Date.parse(t.createdAt) || agentCreatedAtMs : agentCreatedAtMs;
            const updatedMs = typeof t.updatedAtMs === 'number' ? t.updatedAtMs : typeof t.updatedAt === 'string' ? Date.parse(t.updatedAt) || createdMs : createdMs;
            const res = insertTaskStmt.run(
              id,
              agentId,
              taskKey,
              titleVal,
              status,
              typeof t.notes === 'string' ? t.notes : '',
              done,
              t.read === false ? 0 : 1,
              t.pinned ? 1 : 0,
              typeof t.kind === 'string' && t.kind.trim() ? t.kind.trim() : 'task',
              createdMs,
              updatedMs,
            );
            if (res.changes > 0) restored.tasks += 1;
          }
        });
        txTasks();
      }

      // Agent voice calls
      if (Array.isArray(ag.voiceCalls) && ag.voiceCalls.length > 0) {
        const insertCallStmt = deps.db.db.prepare(
          `INSERT OR IGNORE INTO voice_calls (
             id, agent_id, user_id, started_at_ms, ended_at_ms, duration_ms, status, turns_json, summary, receipt_entry_id, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const txCalls = deps.db.db.transaction(() => {
          for (const vc of ag.voiceCalls ?? []) {
            if (!isPlainObject(vc)) continue;
            const id = typeof vc.callId === 'string' && vc.callId.trim() ? vc.callId.trim() : typeof vc.id === 'string' && vc.id.trim() ? vc.id.trim() : uuid();
            const startedAtMs = typeof vc.startedAtMs === 'number' && Number.isFinite(vc.startedAtMs) ? Math.floor(vc.startedAtMs) : agentCreatedAtMs;
            const endedAtMs = typeof vc.endedAtMs === 'number' && Number.isFinite(vc.endedAtMs) ? Math.floor(vc.endedAtMs) : null;
            const durationMs = typeof vc.durationMs === 'number' && Number.isFinite(vc.durationMs) ? Math.floor(vc.durationMs) : 0;
            const ending = typeof vc.ending === 'string' ? vc.ending.toLowerCase() : '';
            const status = ending === 'failed' || ending === 'error' ? 'failed' : 'completed';
            const turnsJson = JSON.stringify(Array.isArray(vc.turns) ? vc.turns : []);
            const res = insertCallStmt.run(
              id,
              agentId,
              ownerUserId,
              startedAtMs,
              endedAtMs,
              durationMs,
              status,
              turnsJson,
              typeof vc.summary === 'string' ? vc.summary : '',
              typeof vc.receiptEntryId === 'string' ? vc.receiptEntryId : null,
              startedAtMs,
            );
            if (res.changes > 0) restored.voiceCalls += 1;
          }
        });
        txCalls();
      }

      // Agent automations (supports cron + webhook + manual)
      if (wants('automations') && Array.isArray(ag.automations)) {
        const existingAutos = deps.scheduler.listForAgent(agentId) as Array<{ name?: string; cron?: string; triggerType?: string }>;
        for (const auto of ag.automations) {
          const nameVal = String(auto.name ?? auto.title ?? auto.slug ?? '').trim();
          const promptVal = String(auto.prompt ?? '').trim();
          const isWebhook = isPlainObject(auto.trigger) && String(auto.trigger.type ?? '').toLowerCase() === 'webhook';
          let cronVal = isWebhook
            ? ''
            : String(
                auto.cron ??
                  (typeof auto.schedule === 'string' ? auto.schedule : '') ??
                  (isPlainObject(auto.trigger) ? auto.trigger.schedule : '') ??
                  '',
              ).trim();
          if (cronVal) {
            const everyMin = /^@every\s+(\d+)m$/i.exec(cronVal);
            const everyHr = /^@every\s+(\d+)h$/i.exec(cronVal);
            if (everyMin) {
              const n = Number(everyMin[1]);
              if (n >= 1 && n <= 59) cronVal = `*/${n} * * * *`;
            } else if (everyHr) {
              const n = Number(everyHr[1]);
              if (n >= 1 && n <= 23) cronVal = `0 */${n} * * *`;
            } else if (/^@hourly$/i.test(cronVal)) {
              cronVal = '0 * * * *';
            } else if (/^@daily$/i.test(cronVal)) {
              cronVal = '0 0 * * *';
            }
          }
          const triggerType = isWebhook ? 'webhook' : cronVal ? 'cron' : 'manual';
          if (!nameVal || !promptVal) continue;
          if (triggerType === 'cron' && !isValidCron(cronVal)) {
            warnings.push(`跳过无效 cron 表达式的定时任务 "${nameVal}": ${cronVal}`);
            continue;
          }
          if (existingAutos.some((e) => e.name === nameVal && (e.cron ?? '') === cronVal)) {
            bumpSkip('automations');
            continue;
          }
          deps.scheduler.createAutomation(agentId, {
            name: nameVal,
            triggerType,
            cron: triggerType === 'cron' ? cronVal : undefined,
            triggerPresentation:
              typeof auto.triggerPresentation === 'string' ? auto.triggerPresentation : undefined,
            prompt: promptVal,
            enabled: pauseImportedAutomations ? false : Boolean(auto.enabled ?? auto.isEnabled),
          });
          restored.automations += 1;
        }
      }
    }

    // Second pass: bind group members after all agents exist (avoids FK constraint errors)
    for (const gm of pendingGroupMembers) {
      if (!deps.db.getAgentRecord(gm.groupId)) continue;
      const validMembers = gm.memberIds.filter((mid) => Boolean(deps.db.getAgentRecord(mid)));
      if (validMembers.length > 0) {
        deps.db.setGroupMembers(gm.groupId, validMembers);
      }
    }
  }

  // 6. Skills
  if (wants('skills')) {
    for (const sk of bundle.skills) {
      const name = String(sk.name ?? '').trim();
      if (!name) continue;
      const sid = typeof sk.id === 'string' && sk.id.trim() ? sk.id.trim() : `sk-${uuid().slice(0, 10)}`;
      const rawAgentId = typeof sk.agentId === 'string' ? sk.agentId : typeof sk.agent_id === 'string' ? sk.agent_id : null;
      const agentId = rawAgentId && deps.db.getAgentRecord(rawAgentId) ? rawAgentId : null;
      const exists = deps.db.db.prepare('SELECT id FROM skills WHERE id = ?').get(sid);
      if (exists && conflictStrategy === 'skip') {
        bumpSkip('skills');
        continue;
      }
      deps.db.db
        .prepare(
          `INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, content = excluded.content, updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          sid,
          agentId,
          name,
          String(sk.description ?? ''),
          String(sk.content ?? ''),
          actorUserId,
          sk.enabled === false ? 0 : 1,
          now,
          now,
        );
      restored.skills += 1;
    }
  }

  // 7. Connectors & OAuth app credentials (vault-sealed by ConnectorsManager)
  if (wants('connectors')) {
    for (const c of bundle.connectors) {
      try {
        const id = typeof c.id === 'string' ? c.id : undefined;
        if (id && conflictStrategy === 'skip' && deps.connectors.getConnector(id)) {
          bumpSkip('connectors');
          continue;
        }
        const authObj = isPlainObject(c.auth) ? c.auth : {};
        const credsObj = isPlainObject(c.credentials) ? c.credentials : {};
        const installed = deps.connectors.installConnector({
          id,
          name: String(c.name ?? id ?? 'Connector'),
          kind: c.transport === 'stdio' ? 'mcp-stdio' : 'mcp-http',
          url: typeof c.url === 'string' ? c.url : '',
          enabled: c.enabled !== false,
          config: {
            customInstructions: typeof c.customInstructions === 'string' ? c.customInstructions : '',
            disabledTools: Array.isArray(c.disabledTools) ? c.disabledTools.map(String) : [],
          },
          auth: { ...authObj, ...credsObj },
          tools: Array.isArray(c.tools) ? (c.tools as Parameters<typeof deps.connectors.installConnector>[0]['tools']) : [],
        });
        if (credsObj && Object.keys(credsObj).length > 0 && installed.accounts.length === 0) {
          const accessToken = typeof credsObj.accessToken === 'string' ? credsObj.accessToken : typeof credsObj.token === 'string' ? credsObj.token : undefined;
          const apiKey = typeof credsObj.apiKey === 'string' ? credsObj.apiKey : undefined;
          if (accessToken || apiKey) {
            deps.connectors.addAccount(installed.id, {
              label: 'Migrated account',
              accessToken,
              apiKey,
              extraCredentials: credsObj,
              setDefault: true,
            });
          }
        }
        restored.connectors += 1;
      } catch (err) {
        warnings.push(`导入连接器失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // 8. Auto-approve rules
  if (wants('autoApproveRules')) {
    const existingRules = new Map(deps.connectors.listAutoApproveRules().map((r) => [r.id, r]));
    for (const r of bundle.autoApprove.rules) {
      const instruction = String(r.instruction ?? r.note ?? '').trim();
      if (!instruction) continue;
      const actionRaw = r.action ?? (Array.isArray(r.decisions) && r.decisions[0] === 'deny' ? 'block' : 'allow');
      const action = actionRaw === 'block' || actionRaw === 'ask' ? actionRaw : 'allow';
      const rid = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : undefined;
      if (rid && existingRules.has(rid)) {
        if (conflictStrategy === 'skip') {
          bumpSkip('autoApproveRules');
          continue;
        }
        deps.connectors.updateAutoApproveRule(rid, {
          name: typeof r.name === 'string' ? r.name : instruction.slice(0, 64),
          enabled: r.enabled !== false,
          action,
          instruction,
          agentIds: Array.isArray(r.agentIds) ? r.agentIds.map(String) : undefined,
          toolNames: Array.isArray(r.toolNames) ? r.toolNames.map(String) : undefined,
          priority: typeof r.priority === 'number' ? r.priority : undefined,
        });
      } else {
        deps.connectors.createAutoApproveRule({
          name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : instruction.slice(0, 64),
          enabled: r.enabled !== false,
          action,
          instruction,
          agentIds: Array.isArray(r.agentIds) ? r.agentIds.map(String) : undefined,
          toolNames: Array.isArray(r.toolNames) ? r.toolNames.map(String) : undefined,
          priority: typeof r.priority === 'number' ? r.priority : 0,
        });
      }
      restored.autoApproveRules += 1;
    }
  }

  // 9. Webhooks
  if (wants('webhooks')) {
    for (const h of bundle.webhooks) {
      const name = String(h.name ?? '').trim();
      if (!name) continue;
      const wid = typeof h.id === 'string' && h.id.trim() ? h.id.trim() : uuid();
      const rawAgentId = typeof h.agentId === 'string' ? h.agentId : null;
      const agentId = rawAgentId && deps.db.getAgentRecord(rawAgentId) ? rawAgentId : null;
      const existing = deps.db.db.prepare('SELECT id FROM webhooks WHERE id = ?').get(wid);
      if (existing && conflictStrategy === 'skip') {
        bumpSkip('webhooks');
        continue;
      }
      const secret =
        typeof h.secret === 'string' && h.secret
          ? h.secret
          : typeof h.key === 'string' && h.key
            ? h.key
            : randomBytes(24).toString('hex');
      deps.db.db
        .prepare(
          `INSERT INTO webhooks (id, agent_id, automation_id, name, target_url, secret, enabled, created_at_ms)
           VALUES (?, ?, NULL, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, target_url = excluded.target_url, secret = excluded.secret, enabled = excluded.enabled`,
        )
        .run(wid, agentId, name, String(h.targetUrl ?? ''), secret, h.enabled === false ? 0 : 1, now);
      restored.webhooks += 1;
    }
  }

  // 10. Canvases
  if (wants('canvases')) {
    for (const c of bundle.canvases) {
      const cid = typeof c.id === 'string' && c.id.trim() ? c.id.trim() : uuid();
      const rawAgentId = typeof c.agentId === 'string' ? c.agentId : 'main';
      const targetAgentId = deps.db.getAgentRecord(rawAgentId) ? rawAgentId : deps.db.listAgentRecordsForUser(actorUserId, 'admin')[0]?.id;
      if (!targetAgentId) continue;
      const existing = deps.db.db.prepare('SELECT id FROM canvases WHERE id = ?').get(cid);
      if (existing && conflictStrategy === 'skip') {
        bumpSkip('canvases');
        continue;
      }
      const rawTitle = String(c.title ?? 'Canvas');
      let html = typeof c.html === 'string' ? c.html : '';
      if (!html.trim() && typeof c.bundleJs === 'string' && c.bundleJs.trim()) {
        const safeTitle = rawTitle.replace(/[<>&"]/g, (ch) =>
          ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : '&quot;',
        );
        const safeJs = c.bundleJs.replace(/<\/script>/gi, '<\\/script>');
        html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  html,body{margin:0;padding:0;min-height:100vh;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',system-ui,sans-serif;}
  html[data-theme="dark"],html[data-theme="dark"] body{background:#141414;color:#F5F5F7;}
  html[data-theme="light"],html[data-theme="light"] body{background:#FCFCFC;color:#141414;}
</style>
</head>
<body>
<div id="root"></div>
<script>${safeJs}</script>
</body>
</html>`;
      }
      const sourceTsx = typeof c.sourceTsx === 'string' ? c.sourceTsx : null;
      const visibility = c.visibility === 'public' ? 'public' : 'private';
      const publicToken = typeof c.token === 'string' && c.token ? c.token : typeof c.publicToken === 'string' ? c.publicToken : null;
      deps.db.db
        .prepare(
          `INSERT INTO canvases (id, agent_id, user_id, title, html, visibility, public_token, source_tsx, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET title = excluded.title, html = excluded.html, visibility = excluded.visibility, source_tsx = excluded.source_tsx, updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          cid,
          targetAgentId,
          actorUserId,
          rawTitle,
          html,
          visibility,
          publicToken,
          sourceTsx,
          typeof c.createdAtMs === 'number' ? c.createdAtMs : now,
          now,
        );
      restored.canvases += 1;
    }
  }

  // 11. Proactive configs
  if (wants('proactive')) {
    for (const cfg of Object.values(bundle.proactive)) {
      if (!isPlainObject(cfg)) continue;
      const agentsMap = isPlainObject(cfg.agents) ? cfg.agents : null;
      if (agentsMap) {
        for (const [aid, acfg] of Object.entries(agentsMap)) {
          if (!isPlainObject(acfg) || !deps.db.getAgentRecord(aid)) continue;
          deps.db.db
            .prepare(
              `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, quiet_hours_start, quiet_hours_end, time_zone, updated_at_ms)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(agent_id) DO UPDATE SET enabled = excluded.enabled, cooldown_minutes = excluded.cooldown_minutes, updated_at_ms = excluded.updated_at_ms`,
            )
            .run(
              aid,
              acfg.enabled ? 1 : 0,
              Number(acfg.cooldownMinutes ?? 60),
              typeof acfg.quietHoursStart === 'string' ? acfg.quietHoursStart : null,
              typeof acfg.quietHoursEnd === 'string' ? acfg.quietHoursEnd : null,
              typeof acfg.timeZone === 'string' ? acfg.timeZone : null,
              now,
            );
          restored.proactive += 1;
        }
      }
    }
  }

  // 12. Settings
  if (wants('settings') && Object.keys(bundle.settings).length > 0) {
    const patch: Record<string, unknown> = {};
    const hds = isPlainObject(bundle.settings.hostDataSettings) ? bundle.settings.hostDataSettings : {};
    if (typeof hds.userTimeZone === 'string' && hds.userTimeZone.trim()) {
      patch.userTimeZone = hds.userTimeZone.trim();
    }
    if (Array.isArray(hds.pinnedAgentIds)) {
      patch.pinnedAgentIds = hds.pinnedAgentIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    }
    if (Array.isArray(hds.sidebarSections)) {
      const normalizedSections: Array<Record<string, unknown>> = [];
      for (const sec of hds.sidebarSections) {
        if (!isPlainObject(sec)) continue;
        const secId = typeof sec.id === 'string' ? sec.id.trim() : '';
        const secAgents = Array.isArray(sec.agentIds)
          ? sec.agentIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];
        if (!secId) continue;
        if (secId === '__agents__' && secAgents.length === 0) continue;
        const rawTitle = typeof sec.title === 'string' ? sec.title : typeof sec.name === 'string' ? sec.name : '';
        const cleanTitle = rawTitle.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
        if (!cleanTitle) continue;
        const title = Array.from(cleanTitle).slice(0, 32).join('').trim();
        normalizedSections.push({
          id: secId,
          title,
          name: title,
          agentIds: secAgents,
          collapsed: Boolean(sec.collapsed ?? sec.isCollapsed),
        });
      }
      if (normalizedSections.length > 0) {
        patch.sidebarSections = normalizedSections;
      }
    }
    if (hds.localToolPermission === 'ask' || hds.localToolPermission === 'always' || hds.localToolPermission === 'never') {
      patch.localToolPermission = hds.localToolPermission;
    }
    if (isPlainObject(hds.localToolPermissionByMachineId)) {
      patch.localToolPermissionByMachineId = hds.localToolPermissionByMachineId;
    }
    if (typeof hds.botColorInChatEnabled === 'boolean') {
      patch.botColorInChatEnabled = hds.botColorInChatEnabled;
    }
    if (typeof hds.webauthnProxyEnabled === 'boolean') {
      patch.webauthnProxyEnabled = hds.webauthnProxyEnabled;
    }
    if (isPlainObject(hds.autoReviewInstructions)) {
      patch.autoReviewInstructions = hds.autoReviewInstructions;
    }
    if (isPlainObject(bundle.settings.notificationSettings)) patch.notifications = bundle.settings.notificationSettings;
    if (isPlainObject(bundle.settings.suggestions)) patch.suggestions = bundle.settings.suggestions;
    if (isPlainObject(bundle.settings.autoCompaction)) patch.autoCompaction = bundle.settings.autoCompaction;
    if (isPlainObject(bundle.settings.harness)) patch.harness = bundle.settings.harness;
    if (isPlainObject(bundle.settings.profile)) patch.profile = bundle.settings.profile;
    if (Object.keys(patch).length > 0) {
      deps.db.setHostSettings(actorUserId, 'admin', patch);
      restored.settings = 1;
    }
    if (isPlainObject(bundle.settings.suggestions)) {
      const normalizedSugg = normalizeLegacySuggestionsSettings(bundle.settings.suggestions);
      const isDefaultSeeded = (rawRow: { settings_json: string } | undefined): boolean => {
        if (!rawRow) return false;
        try {
          const parsed = JSON.parse(rawRow.settings_json) as Record<string, unknown>;
          const qp = Array.isArray(parsed.quickPhrases) ? (parsed.quickPhrases as Array<{ id?: unknown; text?: unknown }>) : [];
          return (
            qp.length === 2 &&
            qp[0]?.id === 'qp-1' &&
            qp[0]?.text === 'Summarize our status' &&
            qp[1]?.id === 'qp-2' &&
            qp[1]?.text === 'Run checks and report'
          );
        } catch {
          return false;
        }
      };
      const applySuggestionsScope = (scope: string, allowOverwriteSeededGlobal: boolean): void => {
        const existingRow = deps.db.db
          .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
          .get(scope) as { settings_json: string } | undefined;
        if (conflictStrategy === 'overwrite' || !existingRow) {
          deps.db.setJsonScope(scope, normalizedSugg);
          return;
        }
        if (conflictStrategy === 'skip') {
          if (allowOverwriteSeededGlobal && isDefaultSeeded(existingRow)) {
            deps.db.setJsonScope(scope, normalizedSugg);
          }
          return;
        }
        // merge: migrated quickPhrases first + existing non-default custom phrases
        let existingObj: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(existingRow.settings_json) as unknown;
          if (isPlainObject(parsed)) existingObj = parsed;
        } catch {
          existingObj = {};
        }
        const existingParsed = normalizeLegacySuggestionsSettings(existingObj);
        const existingIsDefault = isDefaultSeeded(existingRow);
        const seenTexts = new Set<string>();
        const mergedPhrases: Array<{ id: string; text: string }> = [];
        const addPhrase = (p: { id: string; text: string }) => {
          const key = p.text.toLowerCase();
          if (seenTexts.has(key) || mergedPhrases.length >= 50) return;
          seenTexts.add(key);
          mergedPhrases.push(p);
        };
        for (const p of normalizedSugg.quickPhrases) addPhrase(p);
        if (!existingIsDefault) {
          for (const p of existingParsed.quickPhrases) addPhrase(p);
        }
        deps.db.setJsonScope(scope, {
          ...normalizedSugg,
          quickPhrases: mergedPhrases,
        });
      };

      applySuggestionsScope('suggestions', true);
      const targetUserIds = new Set<string>([actorUserId]);
      for (const uid of userIdMap.values()) {
        if (uid) targetUserIds.add(uid);
      }
      for (const uid of targetUserIds) {
        applySuggestionsScope(`suggestions:${uid}`, false);
      }
      restored.settings = 1;
    }
    if (isPlainObject(bundle.settings.tenantUserSettings)) {
      for (const [oldUid, us] of Object.entries(bundle.settings.tenantUserSettings)) {
        if (!isPlainObject(us)) continue;
        const targetUid = userIdMap.get(oldUid);
        if (!targetUid || targetUid === actorUserId) continue;
        const userPatch: Record<string, unknown> = {};
        if (typeof us.userTimeZone === 'string' && us.userTimeZone.trim()) userPatch.userTimeZone = us.userTimeZone.trim();
        if (typeof us.userTimeZoneOverride === 'boolean') userPatch.userTimeZoneOverride = us.userTimeZoneOverride;
        if (Object.keys(userPatch).length > 0) {
          deps.db.setHostSettings(targetUid, 'member', userPatch);
        }
      }
    }
  }

  // 12b. Suggestion habits
  if (bundle.suggestionHabits && isPlainObject(bundle.suggestionHabits.agents)) {
    const insertHabitStmt = deps.db.db.prepare(
      `INSERT OR IGNORE INTO suggestion_habits (
         id, user_id, agent_id, normalized_key, text, tap_count, send_count, dismiss_count, last_used_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const txHabits = deps.db.db.transaction(() => {
      const agentsObj = bundle.suggestionHabits!.agents as Record<string, unknown>;
      for (const [aid, entry] of Object.entries(agentsObj)) {
        if (!isPlainObject(entry) || !isPlainObject(entry.profile)) continue;
        const frequent = Array.isArray(entry.profile.frequent) ? entry.profile.frequent : [];
        for (const f of frequent) {
          if (!isPlainObject(f)) continue;
          const text = typeof f.text === 'string' ? f.text.trim() : '';
          const key = typeof f.key === 'string' && f.key.trim() ? f.key.trim() : text.toLowerCase();
          if (!text || !key) continue;
          const count = Number(f.count ?? 1);
          const at = typeof f.at === 'number' && Number.isFinite(f.at) ? Math.floor(f.at) : now;
          const res = insertHabitStmt.run(uuid(), actorUserId, aid, key, text, 0, Math.max(0, count), 0, at);
          if (res.changes > 0) restored.suggestionHabits += 1;
        }
      }
    });
    txHabits();
  }

  // 13. Optional usage ledger (batched in transaction, preserving original id & timestamp)
  if (wants('usage') && bundle.usage.length > 0) {
    const txUsage = deps.db.db.transaction(() => {
      for (const u of bundle.usage) {
        const uid = userIdMap.get(String(u.userId ?? 'default')) ?? actorUserId;
        const aid = String(u.agentId ?? 'main');
        const createdAtMs =
          typeof u.at === 'string'
            ? Date.parse(u.at) || now
            : typeof u.createdAtMs === 'number' && Number.isFinite(u.createdAtMs)
              ? u.createdAtMs
              : now;
        deps.db.recordUsage({
          id: typeof u.id === 'string' && u.id.trim() ? u.id.trim() : undefined,
          createdAtMs,
          userId: uid,
          agentId: aid,
          providerId: String(u.providerId ?? 'legacy'),
          profileId: String(u.profileId ?? 'legacy'),
          model: String(u.model ?? 'unknown'),
          kind: String(u.kind ?? 'chat'),
          status: String(u.status ?? 'ok'),
          input: Number(u.inputTokens ?? u.input ?? 0),
          output: Number(u.outputTokens ?? u.output ?? 0),
          cacheRead: Number(u.cachedTokens ?? u.cacheRead ?? u.cached ?? 0),
          reasoning: Number(u.reasoningTokens ?? u.reasoning ?? 0),
          latencyMs: typeof u.durationMs === 'number' && Number.isFinite(u.durationMs) ? u.durationMs : undefined,
          ttftMs: typeof u.ttftMs === 'number' && Number.isFinite(u.ttftMs) ? u.ttftMs : undefined,
          generationMs: typeof u.generationMs === 'number' && Number.isFinite(u.generationMs) ? u.generationMs : undefined,
        });
        restored.usage += 1;
      }
    });
    txUsage();
  }

  deps.hotReloadConfig?.('all');
  deps.bus.publish('agents-changed', { reason: 'legacy-migration' });
  deps.db.recordSecurityAudit({
    eventType: 'legacy_host_migration',
    actorUserId,
    outcome: 'ok',
    detail: {
      sourceKind: bundle.sourceKind,
      conflictStrategy,
      includesCredentials: bundle.includesCredentials,
      restored,
      skipped,
    },
  });

  return {
    ok: true,
    sourceKind: bundle.sourceKind,
    conflictStrategy,
    restored,
    skipped,
    missingApiKeyProviders,
    warnings,
  };
}
