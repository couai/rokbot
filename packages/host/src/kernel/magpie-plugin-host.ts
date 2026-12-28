/**
 * Native Magpie / OpenCode 1.x Provider Plugin Host for @rokbot/host-native.
 *
 * Supports installing, loading, signing into, syncing models from, reading usage
 * quotas from, and routing inference requests through real @magpie-community/*
 * (and compatible OpenCode 1.x) npm plugins directly inside Host.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { OAuthAccountSummary, SyncedModelEntry } from '@rokbot/protocol';
import { sanitizeInlineSvg } from '../server/provider-icons.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, notFound } from '../util/http.js';
import { uuid } from '../util/ids.js';
import { decryptVaultSecret, encryptVaultSecret, type EncryptedSecretBlob } from '../util/vault-crypto.js';
import { classifyModelModality, inferModelContextWindow } from './model-catalog.js';
import { validateOAuthUrl, type ModelOAuthManager } from './oauth-providers.js';
import { EFFORTS, resolveModelCapabilities } from './providers/model-policy.js';
import type { FetchLike } from './providers/types.js';

export const MAGPIE_MARKET_URL = 'https://raw.githubusercontent.com/yetone/magpie/main/internal/plugin/market.json';
const MAGPIE_MARKET_CACHE_TTL_MS = 15 * 60 * 1000;
const MAGPIE_TARBALL_MAX_BYTES = 30 * 1024 * 1024;
const PLUGINS_SCOPE = 'magpie_provider_plugins';
const AUTH_BLOBS_SCOPE = 'magpie_plugin_auth_blobs';

const NPM_PKG_SPEC_RE =
  /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[a-z0-9-._^+~]+)?$/i;

const INDEX_FILES = ['opencode.mjs', 'index.mjs', 'index.js'] as const;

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

export const CURATED_MAGPIE_PLUGINS: readonly MagpieCuratedPluginMeta[] = [
  {
    package: '@magpie-community/opencode-zen-free-auth',
    name: 'OpenCode Zen Free',
    nameZh: 'OpenCode Zen 免费模型',
    providers: ['opencode-zen-free'],
    iconKey: 'opencode',
    description: 'Zero-key free coding models via OpenCode Zen public gateway.',
    descriptionZh: '免密钥接入 OpenCode Zen 免费编码模型网关。',
    freeTier: true,
  },
  {
    package: '@magpie-community/opencode-grok-auth',
    name: 'Grok / SuperGrok',
    nameZh: 'Grok / SuperGrok',
    providers: ['grok'],
    iconKey: 'grok',
    description: 'Connect Grok web & SuperGrok subscription models via Magpie plugin.',
    descriptionZh: '通过 Magpie 插件接入 Grok / SuperGrok 订阅账号模型。',
  },
  {
    package: '@magpie-community/opencode-kiro-auth',
    name: 'Kiro',
    nameZh: 'Kiro',
    providers: ['kiro'],
    iconKey: 'kiro',
    description: 'Connect Kiro agentic coding subscription via OAuth plugin.',
    descriptionZh: '通过 Magpie 插件接入 Kiro 订阅模型与额度监控。',
  },
  {
    package: '@magpie-community/opencode-workbuddy-auth',
    name: 'WorkBuddy',
    nameZh: 'WorkBuddy / 国际版',
    providers: ['workbuddy', 'workbuddy-ai'],
    iconKey: 'workbuddy',
    description: 'Tencent WorkBuddy (CN & International) coding subscription plugin.',
    descriptionZh: '接入 WorkBuddy 国内版与国际版订阅模型。',
    riskNotice: '有封号风险',
  },
  {
    package: '@magpie-community/opencode-zcode-auth',
    name: 'ZCode',
    nameZh: 'ZCode 智谱编程计划',
    providers: ['zcode'],
    iconKey: 'zcode',
    description: 'Connect ZCode / BigModel Coding Plan subscription models.',
    descriptionZh: '接入 ZCode / 智谱 Coding Plan 订阅模型。',
  },
  {
    package: '@magpie-community/opencode-qoder-auth',
    name: 'Qoder',
    nameZh: 'Qoder / QwenWork',
    providers: ['qoder', 'qoder-cn', 'qwenwork', 'qwenwork-enterprise'],
    iconKey: 'qoder',
    description: 'Connect Qoder, Qoder CN, and QwenWork enterprise subscriptions.',
    descriptionZh: '接入 Qoder、Qoder 国内版及 QwenWork 订阅模型。',
  },
  {
    package: '@magpie-community/opencode-cursor-auth',
    name: 'Cursor',
    nameZh: 'Cursor',
    providers: ['cursor'],
    iconKey: 'cursor',
    description: 'Magpie plugin for Cursor subscription (also built-in above).',
    descriptionZh: 'Cursor 订阅插件（上方「订阅」栏已内置开箱即用）。',
    builtinAvailable: true,
  },
  {
    package: '@magpie-community/opencode-devin-auth',
    name: 'Devin',
    nameZh: 'Devin',
    providers: ['devin'],
    iconKey: 'devin',
    description: 'Connect Devin subscription models via Magpie OAuth plugin.',
    descriptionZh: '通过 Magpie 插件接入 Devin 订阅模型。',
  },
  {
    package: '@magpie-community/opencode-zed-auth',
    name: 'Zed',
    nameZh: 'Zed',
    providers: ['zed'],
    iconKey: 'zed',
    description: 'Connect Zed AI subscription models via Magpie plugin.',
    descriptionZh: '通过 Magpie 插件接入 Zed AI 订阅模型。',
  },
  {
    package: '@magpie-community/opencode-factory-auth',
    name: 'Factory Droid',
    nameZh: 'Factory Droid',
    providers: ['factory'],
    iconKey: 'factory',
    description: 'Connect Factory Droid coding subscription models.',
    descriptionZh: '通过 Magpie 插件接入 Factory Droid 订阅模型。',
  },
  {
    package: '@magpie-community/opencode-commandcode-auth',
    name: 'Command Code',
    nameZh: 'Command Code',
    providers: ['commandcode-plan'],
    iconKey: 'commandcode',
    description: 'Connect Command Code plan subscription models.',
    descriptionZh: '通过 Magpie 插件接入 Command Code 订阅模型。',
  },
  {
    package: '@magpie-community/opencode-mimo-auth',
    name: 'Xiaomi MiMo',
    nameZh: '小米 MiMo',
    providers: ['mimo-app'],
    iconKey: 'mimo',
    description: 'Connect Xiaomi MiMo app models via Magpie plugin.',
    descriptionZh: '通过 Magpie 插件接入小米 MiMo 模型。',
  },
];

const CURATED_BY_PKG = new Map<string, MagpieCuratedPluginMeta>(
  CURATED_MAGPIE_PLUGINS.map((m) => [m.package.toLowerCase(), m]),
);

function mapNpmToApiFormat(npm?: string | null): 'openai' | 'openai-responses' | 'anthropic' {
  const low = String(npm || '').toLowerCase();
  if (low.includes('anthropic')) return 'anthropic';
  if (low === '@ai-sdk/openai' || low.includes('openai-responses')) return 'openai-responses';
  return 'openai';
}

function guessIconKey(providerId: string, pkgName?: string): string {
  const hay = `${providerId} ${pkgName || ''}`.toLowerCase();
  if (hay.includes('opencode') || hay.includes('zen')) return 'opencode';
  if (hay.includes('zcode')) return 'zcode';
  if (hay.includes('qoder') || hay.includes('qwenwork')) return 'qoder';
  if (hay.includes('devin')) return 'devin';
  if (hay.includes('factory')) return 'factory';
  if (hay.includes('commandcode')) return 'commandcode';
  if (hay.includes('mimo')) return 'mimo';
  if (hay.includes('zed')) return 'zed';
  if (hay.includes('grok')) return 'grok';
  if (hay.includes('kiro')) return 'kiro';
  if (hay.includes('workbuddy')) return 'workbuddy';
  if (hay.includes('cursor')) return 'cursor';
  if (hay.includes('trae')) return 'trae';
  if (hay.includes('claude') || hay.includes('anthropic')) return 'claude';
  if (hay.includes('gemini')) return 'gemini';
  if (hay.includes('qwen')) return 'qwen';
  if (hay.includes('deepseek')) return 'deepseek';
  if (hay.includes('copilot')) return 'githubcopilot';
  if (hay.includes('minimax')) return 'minimax';
  return 'custom-oauth';
}

export function parseNpmPackageSpec(raw: string): { pkgName: string; versionTag: string } {
  const spec = String(raw || '').trim();
  if (!spec || spec.length > 214) {
    throw badRequest('Invalid npm package specification');
  }
  if (
    spec.includes('..') ||
    spec.includes('\\') ||
    /\s/.test(spec) ||
    /^(?:file|http|https|git|ssh|ftp):/i.test(spec) ||
    !NPM_PKG_SPEC_RE.test(spec)
  ) {
    throw badRequest('Invalid npm package name; expected e.g. @magpie-community/opencode-grok-auth');
  }

  if (spec.startsWith('@')) {
    const slashIdx = spec.indexOf('/');
    if (slashIdx <= 1) throw badRequest('Invalid scoped npm package name');
    const atIdx = spec.indexOf('@', slashIdx + 1);
    if (atIdx === -1) return { pkgName: spec, versionTag: 'latest' };
    const pkgName = spec.slice(0, atIdx);
    const versionTag = spec.slice(atIdx + 1) || 'latest';
    if (!pkgName || pkgName.endsWith('/')) throw badRequest('Invalid scoped npm package name');
    return { pkgName, versionTag };
  }

  const atIdx = spec.indexOf('@');
  if (atIdx === -1) return { pkgName: spec, versionTag: 'latest' };
  const pkgName = spec.slice(0, atIdx);
  const versionTag = spec.slice(atIdx + 1) || 'latest';
  if (!pkgName) throw badRequest('Invalid npm package name');
  return { pkgName, versionTag };
}

function encodeNpmPackageName(pkgName: string): string {
  if (pkgName.startsWith('@')) {
    return `@${encodeURIComponent(pkgName.slice(1))}`;
  }
  return encodeURIComponent(pkgName);
}

function safePluginDirName(pkgName: string): string {
  return pkgName
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9._-]+/g, '__')
    .replace(/\.{2,}/g, '_')
    .slice(0, 120);
}

function pickExportPath(val: unknown): string | null {
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if (typeof obj.import === 'string' && obj.import.trim()) return obj.import.trim();
    if (typeof obj.default === 'string' && obj.default.trim()) return obj.default.trim();
  }
  return null;
}

function resolvePluginEntryFile(targetDir: string): string {
  const realRoot = path.resolve(targetDir);
  const candidates: string[] = [];
  const add = (rel: unknown) => {
    if (typeof rel !== 'string' || !rel.trim()) return;
    const resolved = path.resolve(realRoot, rel.trim());
    if (!resolved.startsWith(realRoot + path.sep)) return;
    candidates.push(resolved);
  };

  const pkgPath = path.join(realRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
      const ex = pkg.exports;
      if (ex && typeof ex === 'object' && !Array.isArray(ex)) {
        add(pickExportPath((ex as Record<string, unknown>)['./server']));
      }
      add(pkg.main);
      if (ex && typeof ex === 'object' && !Array.isArray(ex)) {
        add(pickExportPath((ex as Record<string, unknown>)['.']));
      } else if (typeof ex === 'string') {
        add(ex);
      }
    } catch {
      // fall through to index files
    }
  }
  for (const f of INDEX_FILES) {
    add(f);
  }
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  throw badRequest('Package does not expose a loadable OpenCode/Magpie entry file (main/exports/opencode.mjs)');
}

function extractPluginServerFns(mod: Record<string, unknown>): Array<(input: unknown) => Promise<Record<string, unknown>>> {
  const def = mod.default;
  if (def && typeof def === 'object' && !Array.isArray(def)) {
    const obj = def as Record<string, unknown>;
    if ('server' in obj || 'id' in obj || 'tui' in obj) {
      return typeof obj.server === 'function'
        ? [obj.server as (input: unknown) => Promise<Record<string, unknown>>]
        : [];
    }
  }
  const seen = new Set<unknown>();
  const out: Array<(input: unknown) => Promise<Record<string, unknown>>> = [];
  for (const v of Object.values(mod)) {
    if (seen.has(v)) continue;
    seen.add(v);
    if (typeof v === 'function') {
      out.push(v as (input: unknown) => Promise<Record<string, unknown>>);
    } else if (v && typeof v === 'object' && typeof (v as Record<string, unknown>).server === 'function') {
      out.push((v as Record<string, unknown>).server as (input: unknown) => Promise<Record<string, unknown>>);
    }
  }
  return out;
}

function verifyTarballSafety(tarPath: string): void {
  const listing = execFileSync('tar', ['-tvzf', tarPath], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  const lines = listing.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) {
    throw badRequest('Empty plugin tarball');
  }
  for (const line of lines) {
    const typeChar = line[0];
    if (typeChar === 'l' || typeChar === 'h' || typeChar === 'b' || typeChar === 'c') {
      throw badRequest('Plugin tarball contains forbidden link or device entry');
    }
    const parts = line.trim().split(/\s+/);
    const entryName = parts[parts.length - 1] || '';
    if (!entryName) continue;
    const normalized = entryName.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
      throw badRequest(`Plugin tarball contains unsafe absolute path: ${entryName}`);
    }
    const segments = normalized.split('/');
    if (segments.some((seg) => seg === '..')) {
      throw badRequest(`Plugin tarball contains unsafe path traversal: ${entryName}`);
    }
  }
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

interface RawPluginHookBundle {
  packageName: string;
  providerId: string;
  providerConfig: Record<string, unknown>;
  hooks: Record<string, unknown>;
  auth: Record<string, unknown>;
  summary: MagpiePluginProviderSummary;
}

interface PendingAuthSession {
  sessionId: string;
  providerId: string;
  packageName: string;
  mode: 'auto' | 'code';
  url: string;
  instructions: string;
  status: 'pending' | 'completed' | 'error' | 'cancelled';
  error: string | null;
  account: OAuthAccountSummary | null;
  linkedProviderId: string | null;
  abortController: AbortController;
  callbackFn: (code?: string, ctx?: { signal: AbortSignal }) => Promise<Record<string, unknown>>;
  createdAtMs: number;
}

export interface MagpiePluginHostOptions {
  dataDir?: string;
  fetchImpl?: FetchLike;
  npmRegistry?: string;
  onAccountConnected?: (info: { accountId: string; providerId: string; oauthProviderId: string }) => Promise<void> | void;
}

export class MagpiePluginHost {
  private readonly dataDir: string;
  private readonly pluginsRoot: string;
  private readonly fetchImpl: FetchLike;
  private readonly npmRegistry: string;
  private readonly onAccountConnected?: MagpiePluginHostOptions['onAccountConnected'];
  private readonly authScope = new AsyncLocalStorage<{ providerId: string; accountId: string }>();
  private readonly loadedByPkg = new Map<string, RawPluginHookBundle[]>();
  private readonly providerIndex = new Map<string, RawPluginHookBundle>();
  private readonly pendingSessions = new Map<string, PendingAuthSession>();
  private marketCache: { items: MagpieCuratedPluginMeta[]; fetchedAtMs: number } | null = null;

  constructor(
    private readonly db: HostDatabase,
    private readonly oauthManager: ModelOAuthManager,
    opts: MagpiePluginHostOptions = {},
  ) {
    this.dataDir = opts.dataDir ?? db.dataDir;
    this.pluginsRoot = path.join(this.dataDir, 'magpie-plugins');
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as FetchLike);
    this.npmRegistry = (
      opts.npmRegistry ||
      process.env.ROKBOT_NPM_REGISTRY ||
      process.env.npm_config_registry ||
      'https://registry.npmjs.org'
    ).replace(/\/+$/, '');
    this.onAccountConnected = opts.onAccountConnected;
  }

  private getRecordsMap(): Record<string, InstalledMagpiePluginRecord> {
    return this.db.getJsonScope<Record<string, InstalledMagpiePluginRecord>>(PLUGINS_SCOPE, {});
  }

  private saveRecordsMap(map: Record<string, InstalledMagpiePluginRecord>): void {
    this.db.setJsonScope(PLUGINS_SCOPE, map);
  }

  readStoredAuth(accountId: string): Record<string, unknown> | null {
    const blobs = this.db.getJsonScope<Record<string, EncryptedSecretBlob>>(AUTH_BLOBS_SCOPE, {});
    const blob = blobs[accountId];
    if (!blob) return null;
    try {
      const plain = decryptVaultSecret(this.dataDir, blob);
      if (!plain) return null;
      const parsed = JSON.parse(plain) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  saveStoredAuth(accountId: string, authPayload: Record<string, unknown>): void {
    const blobs = this.db.getJsonScope<Record<string, EncryptedSecretBlob>>(AUTH_BLOBS_SCOPE, {});
    blobs[accountId] = encryptVaultSecret(this.dataDir, JSON.stringify(authPayload));
    this.db.setJsonScope(AUTH_BLOBS_SCOPE, blobs);
  }

  deleteStoredAuth(accountId: string): void {
    const blobs = this.db.getJsonScope<Record<string, EncryptedSecretBlob>>(AUTH_BLOBS_SCOPE, {});
    if (accountId in blobs) {
      delete blobs[accountId];
      this.db.setJsonScope(AUTH_BLOBS_SCOPE, blobs);
    }
  }

  listInstalled(): InstalledMagpiePluginRecord[] {
    const map = this.getRecordsMap();
    return Object.values(map).sort((a, b) => a.installedAtMs - b.installedAtMs);
  }

  listInstalledSubscriptionProviders(): MagpieSubscriptionEntry[] {
    const out: MagpieSubscriptionEntry[] = [];
    for (const rec of this.listInstalled()) {
      if (!rec.enabled) continue;
      const curated = CURATED_BY_PKG.get(rec.packageName.toLowerCase());
      for (const p of rec.providers) {
        out.push({
          oauthProviderId: `magpie:${p.providerId}`,
          magpieProviderId: p.providerId,
          magpiePackage: rec.packageName,
          displayName: p.name,
          shortName: p.name,
          iconKey: p.iconKey || guessIconKey(p.providerId, rec.packageName),
          ...(p.iconSvg ? { iconSvg: p.iconSvg } : {}),
          apiFormat: p.apiFormat,
          defaultBaseUrl: p.baseUrl,
          suggestedModels: p.staticModels,
          isMagpiePlugin: true,
          flowType: 'pkce',
          supportsManualPaste: true,
          supportsCustomEndpoints: false,
          supportsClientSecret: false,
          defaultScopes: [],
          ...(curated?.riskNotice ? { riskNotice: curated.riskNotice } : {}),
        });
      }
    }
    return out;
  }

  getProviderDisplayName(magpieProviderId: string): string | null {
    const loaded = this.providerIndex.get(magpieProviderId);
    if (loaded) return loaded.summary.name;
    for (const rec of this.listInstalled()) {
      const hit = rec.providers.find((p) => p.providerId === magpieProviderId);
      if (hit) return hit.name;
    }
    return null;
  }

  async listMarketplace(opts: { refresh?: boolean } = {}): Promise<MagpieMarketplaceItem[]> {
    const now = Date.now();
    let marketMeta: MagpieCuratedPluginMeta[] = [...CURATED_MAGPIE_PLUGINS];

    if (!opts.refresh && this.marketCache && now - this.marketCache.fetchedAtMs < MAGPIE_MARKET_CACHE_TTL_MS) {
      marketMeta = this.marketCache.items;
    } else if (process.env.VITEST !== 'true' || opts.refresh) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5_000);
        timer.unref?.();
        try {
          const resp = await this.fetchImpl(MAGPIE_MARKET_URL, {
            method: 'GET',
            headers: { Accept: 'application/json', 'User-Agent': 'rokbot-host-native' },
            signal: ctrl.signal,
          });
          if (resp.ok) {
            const json = (await resp.json()) as { plugins?: Array<Record<string, unknown>> };
            const rows = Array.isArray(json.plugins) ? json.plugins : [];
            const merged = new Map<string, MagpieCuratedPluginMeta>();
            for (const c of CURATED_MAGPIE_PLUGINS) {
              merged.set(c.package.toLowerCase(), c);
            }
            for (const r of rows) {
              const pkg = typeof r.package === 'string' ? r.package.trim() : '';
              const provs = Array.isArray(r.providers) ? r.providers.map(String).filter(Boolean) : [];
              if (!pkg || provs.length === 0) continue;
              const existing = merged.get(pkg.toLowerCase());
              if (existing) {
                merged.set(pkg.toLowerCase(), {
                  ...existing,
                  providers: provs,
                });
              } else {
                const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : pkg;
                merged.set(pkg.toLowerCase(), {
                  package: pkg,
                  name,
                  nameZh: name,
                  providers: provs,
                  iconKey: guessIconKey(provs[0]!, pkg),
                  description: `Magpie community plugin for ${provs.join(', ')}.`,
                  descriptionZh: `Magpie 生态插件，支持接入 ${provs.join(' / ')}。`,
                });
              }
            }
            marketMeta = Array.from(merged.values());
            this.marketCache = { items: marketMeta, fetchedAtMs: now };
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Offline / blocked GitHub fallback to curated snapshot
      }
    }

    const installedMap = this.getRecordsMap();
    return marketMeta.map((item) => {
      const rec = installedMap[item.package];
      return {
        ...item,
        installed: Boolean(rec),
        enabled: rec ? rec.enabled : false,
        ...(rec ? { installedVersion: rec.version } : {}),
      };
    });
  }

  async installPackage(pkgSpec: string): Promise<InstalledMagpiePluginRecord> {
    const { pkgName, versionTag } = parseNpmPackageSpec(pkgSpec);
    const metaUrl = `${this.npmRegistry}/${encodeNpmPackageName(pkgName)}/${encodeURIComponent(versionTag)}`;
    const metaResp = await this.fetchImpl(metaUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'rokbot-host-native' },
    });
    if (!metaResp.ok) {
      throw badRequest(`npm registry lookup failed for ${pkgName}@${versionTag} (HTTP ${metaResp.status})`);
    }
    const meta = (await metaResp.json()) as {
      name?: string;
      version?: string;
      dist?: { tarball?: string };
    };
    const tarballUrl = meta.dist?.tarball;
    if (!tarballUrl || typeof tarballUrl !== 'string') {
      throw badRequest(`npm metadata for ${pkgName} is missing dist.tarball`);
    }
    const isLocalTestRegistry =
      (process.env.VITEST === 'true' ||
        this.npmRegistry.startsWith('http://127.0.0.1') ||
        this.npmRegistry.startsWith('http://localhost')) &&
      (tarballUrl.startsWith('http://127.0.0.1:') || tarballUrl.startsWith('http://localhost:'));
    if (!isLocalTestRegistry) {
      validateOAuthUrl(tarballUrl, 'tarballUrl');
    }

    const tbResp = await this.fetchImpl(tarballUrl, {
      method: 'GET',
      headers: { 'User-Agent': 'rokbot-host-native' },
    });
    if (!tbResp.ok) {
      throw badRequest(`Failed to download tarball for ${pkgName} (HTTP ${tbResp.status})`);
    }
    const arr = await tbResp.arrayBuffer();
    if (arr.byteLength > MAGPIE_TARBALL_MAX_BYTES) {
      throw badRequest('Plugin tarball exceeds maximum allowed size (30MB)');
    }
    return this.installFromTarballBuffer(
      meta.name || pkgName,
      meta.version || versionTag,
      Buffer.from(arr),
    );
  }

  async installFromTarballBuffer(
    pkgName: string,
    version: string,
    tarballBuf: Buffer,
  ): Promise<InstalledMagpiePluginRecord> {
    parseNpmPackageSpec(pkgName);
    if (tarballBuf.byteLength === 0) throw badRequest('Plugin tarball is empty');
    if (tarballBuf.byteLength > MAGPIE_TARBALL_MAX_BYTES) {
      throw badRequest('Plugin tarball exceeds maximum allowed size (30MB)');
    }

    const dirName = safePluginDirName(pkgName);
    const tmpDir = path.join(this.pluginsRoot, '.tmp');
    const stageDir = path.join(tmpDir, `stage-${dirName}-${uuid().slice(0, 8)}`);
    const tmpTar = path.join(tmpDir, `${dirName}-${uuid().slice(0, 8)}.tgz`);
    const targetDir = path.join(this.pluginsRoot, dirName);

    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(stageDir, { recursive: true });

    try {
      fs.writeFileSync(tmpTar, tarballBuf);
      verifyTarballSafety(tmpTar);
      execFileSync('tar', ['-xzf', tmpTar, '-C', stageDir, '--strip-components=1'], {
        stdio: 'pipe',
      });

      const pkgJsonPath = path.join(stageDir, 'package.json');
      if (fs.existsSync(pkgJsonPath)) {
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
          version?: string;
          dependencies?: Record<string, string>;
        };
        if (pkgJson.version && typeof pkgJson.version === 'string') {
          version = pkgJson.version;
        }
        if (pkgJson.dependencies && Object.keys(pkgJson.dependencies).length > 0) {
          execFileSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], {
            cwd: stageDir,
            timeout: 60_000,
            stdio: 'pipe',
          });
        }
      }

      const entryAbs = resolvePluginEntryFile(stageDir);
      const entryRel = path.relative(stageDir, entryAbs);

      // Atomic swap into targetDir
      const backupDir = `${targetDir}.bak-${uuid().slice(0, 6)}`;
      if (fs.existsSync(targetDir)) {
        fs.renameSync(targetDir, backupDir);
      }
      try {
        fs.renameSync(stageDir, targetDir);
        if (fs.existsSync(backupDir)) {
          fs.rmSync(backupDir, { recursive: true, force: true });
        }
      } catch (swapErr) {
        if (fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
          fs.renameSync(backupDir, targetDir);
        }
        throw swapErr;
      }

      const now = Date.now();
      const map = this.getRecordsMap();
      const prev = map[pkgName];
      const rec: InstalledMagpiePluginRecord = {
        packageName: pkgName,
        version,
        dirName,
        entryFile: entryRel,
        enabled: true,
        installedAtMs: prev?.installedAtMs ?? now,
        updatedAtMs: now,
        providers: [],
      };
      map[pkgName] = rec;
      this.saveRecordsMap(map);

      // Load and inspect providers immediately
      const bundles = await this.loadPlugin(pkgName, true);
      rec.providers = bundles.map((b) => b.summary);
      delete rec.loadError;
      map[pkgName] = rec;
      this.saveRecordsMap(map);
      return rec;
    } finally {
      fs.rmSync(tmpTar, { force: true });
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }

  private createPluginInputShim() {
    const self = this;
    return {
      client: {
        auth: {
          async set(arg: { path?: { id?: string }; body?: Record<string, unknown> }) {
            const scoped = self.authScope.getStore();
            if (scoped && arg?.body && typeof arg.body === 'object') {
              self.saveStoredAuth(scoped.accountId, arg.body);
            }
            return { data: true };
          },
        },
      },
      project: { id: 'rokbot', worktree: self.dataDir, vcs: undefined, time: { created: Date.now() } },
      directory: self.dataDir,
      worktree: self.dataDir,
      experimental_workspace: { register() {} },
      serverUrl: new URL('http://127.0.0.1:18990'),
      magpie: {
        option: () => undefined,
        options: () => ({}),
        load: () => {},
        tag: () => {},
        usage: () => {},
        account: () => '',
        cardActions: false,
        askedOnlySearches: false,
        chatSearches: false,
        searchCards: false,
        checkinActionRequired: false,
      },
    };
  }

  private evictPackageFromCache(pkgName: string): void {
    const prev = this.loadedByPkg.get(pkgName);
    if (prev) {
      for (const b of prev) {
        if (this.providerIndex.get(b.providerId) === b) {
          this.providerIndex.delete(b.providerId);
        }
      }
      this.loadedByPkg.delete(pkgName);
    }
  }

  async loadPlugin(pkgName: string, forceReload = false): Promise<RawPluginHookBundle[]> {
    if (!forceReload && this.loadedByPkg.has(pkgName)) {
      return this.loadedByPkg.get(pkgName)!;
    }
    const map = this.getRecordsMap();
    const rec = map[pkgName];
    if (!rec) throw notFound(`Magpie plugin not installed: ${pkgName}`);
    if (!rec.enabled) return [];

    const targetDir = path.join(this.pluginsRoot, rec.dirName);
    const entryAbs = rec.entryFile
      ? path.resolve(targetDir, rec.entryFile)
      : resolvePluginEntryFile(targetDir);
    if (!entryAbs.startsWith(path.resolve(targetDir) + path.sep) || !fs.existsSync(entryAbs)) {
      throw badRequest(`Entry file missing for plugin ${pkgName}`);
    }

    const importUrl = `${pathToFileURL(entryAbs).href}?v=${rec.updatedAtMs}`;
    const mod = (await import(importUrl)) as Record<string, unknown>;
    const fns = extractPluginServerFns(mod);
    if (fns.length === 0) {
      throw badRequest(`Plugin ${pkgName} exports no callable OpenCode/Magpie plugin functions`);
    }

    this.evictPackageFromCache(pkgName);
    const bundles: RawPluginHookBundle[] = [];
    const input = this.createPluginInputShim();

    for (const fn of fns) {
      const hooks = (await fn(input)) ?? {};
      const cfg: { provider: Record<string, Record<string, unknown>> } = { provider: {} };
      if (typeof hooks.config === 'function') {
        await hooks.config(cfg);
      }
      const auth =
        hooks.auth && typeof hooks.auth === 'object'
          ? (hooks.auth as Record<string, unknown>)
          : null;
      if (!auth || typeof auth.provider !== 'string' || !auth.provider.trim()) {
        continue;
      }
      const providerId = auth.provider.trim();
      const pCfg = cfg.provider?.[providerId] ?? {};
      const npm = typeof pCfg.npm === 'string' ? pCfg.npm : '@ai-sdk/openai-compatible';
      const apiFormat = mapNpmToApiFormat(npm);
      const baseUrl =
        typeof pCfg.api === 'string' && pCfg.api.trim()
          ? pCfg.api.trim()
          : 'https://magpie-plugin.local/v1';
      const name =
        typeof pCfg.name === 'string' && pCfg.name.trim()
          ? pCfg.name.trim()
          : CURATED_BY_PKG.get(pkgName.toLowerCase())?.nameZh || providerId;
      const modelsObj =
        pCfg.models && typeof pCfg.models === 'object' && !Array.isArray(pCfg.models)
          ? (pCfg.models as Record<string, unknown>)
          : {};
      const staticModels = Object.keys(modelsObj);
      const rawIcon = typeof auth.icon === 'string' ? sanitizeInlineSvg(auth.icon) : null;
      const methods = Array.isArray(auth.methods) ? auth.methods : [];
      const hasModelsHook =
        Boolean(hooks.provider && typeof hooks.provider === 'object' && typeof (hooks.provider as Record<string, unknown>).models === 'function');

      const summary: MagpiePluginProviderSummary = {
        providerId,
        name,
        apiFormat,
        baseUrl,
        npm,
        staticModels,
        hasLoader: typeof auth.loader === 'function',
        hasUsage: typeof auth.usage === 'function',
        hasModelsHook,
        methodCount: methods.length,
        iconKey: guessIconKey(providerId, pkgName),
        ...(rawIcon ? { iconSvg: rawIcon } : {}),
      };
      const bundle: RawPluginHookBundle = {
        packageName: pkgName,
        providerId,
        providerConfig: { id: providerId, name, npm, api: baseUrl, ...pCfg },
        hooks,
        auth,
        summary,
      };
      bundles.push(bundle);
      this.providerIndex.set(providerId, bundle);
    }

    this.loadedByPkg.set(pkgName, bundles);
    return bundles;
  }

  private async ensureProviderLoaded(magpieProviderId: string): Promise<RawPluginHookBundle> {
    const cached = this.providerIndex.get(magpieProviderId);
    if (cached) return cached;

    for (const rec of this.listInstalled()) {
      if (!rec.enabled) continue;
      if (rec.providers.some((p) => p.providerId === magpieProviderId)) {
        await this.loadPlugin(rec.packageName);
        const found = this.providerIndex.get(magpieProviderId);
        if (found) return found;
      }
    }
    throw notFound(`Magpie provider plugin not found or disabled: ${magpieProviderId}`);
  }

  async getAuthMethods(magpieProviderId: string): Promise<MagpieAuthMethodInfo[]> {
    const bundle = await this.ensureProviderLoaded(magpieProviderId);
    const methods = Array.isArray(bundle.auth.methods) ? bundle.auth.methods : [];
    return methods.map((mRaw, index) => {
      const m = (mRaw ?? {}) as Record<string, unknown>;
      const type = m.type === 'oauth' ? 'oauth' : 'api';
      const label = typeof m.label === 'string' && m.label.trim() ? m.label.trim() : type.toUpperCase();
      const promptsRaw = Array.isArray(m.prompts) ? m.prompts : [];
      const prompts: MagpieAuthPrompt[] = promptsRaw.map((pRaw) => {
        const p = (pRaw ?? {}) as Record<string, unknown>;
        return {
          key: String(p.key || 'input'),
          type: p.type === 'select' ? 'select' : p.type === 'password' ? 'password' : 'text',
          message: String(p.message || p.key || ''),
          ...(typeof p.placeholder === 'string' ? { placeholder: p.placeholder } : {}),
          ...(Array.isArray(p.options)
            ? {
                options: p.options.map((o) => {
                  const oo = (o ?? {}) as Record<string, unknown>;
                  return {
                    label: String(oo.label ?? oo.value ?? ''),
                    value: String(oo.value ?? ''),
                    ...(typeof oo.hint === 'string' ? { hint: oo.hint } : {}),
                  };
                }),
              }
            : {}),
        };
      });
      if (type === 'api' && prompts.length === 0) {
        prompts.push({
          key: 'key',
          type: 'password',
          message: 'API Key',
          placeholder: 'sk-...',
        });
      }
      return { index, type, label, prompts };
    });
  }

  private async finalizeAuthSuccess(
    bundle: RawPluginHookBundle,
    authObj: Record<string, unknown>,
  ): Promise<{ account: OAuthAccountSummary; linkedProviderId: string }> {
    const isOAuth = authObj.type === 'oauth' || Boolean(authObj.access) || Boolean(authObj.refresh);
    const accessToken = String(authObj.access || authObj.key || 'magpie-plugin-session').trim();
    const refreshToken = typeof authObj.refresh === 'string' && authObj.refresh.trim() ? authObj.refresh.trim() : undefined;
    const expiresAtMs = parseTimestampMs(authObj.expires) ?? undefined;
    const accountEmail =
      (typeof authObj.accountId === 'string' && authObj.accountId.trim()) ||
      (typeof authObj.email === 'string' && authObj.email.trim()) ||
      (typeof authObj.user === 'string' && authObj.user.trim()) ||
      undefined;
    const planType = typeof authObj.plan === 'string' && authObj.plan.trim() ? authObj.plan.trim() : undefined;

    const storedPayload: Record<string, unknown> = isOAuth
      ? { ...authObj, type: 'oauth', access: accessToken, ...(refreshToken ? { refresh: refreshToken } : {}) }
      : { ...authObj, type: 'api', key: accessToken };

    const { account, providerId: linkedProviderId } = this.oauthManager.upsertExternalPluginAccount({
      oauthProviderId: `magpie:${bundle.providerId}`,
      providerDisplayName: bundle.summary.name,
      providerBaseUrl: bundle.summary.baseUrl,
      apiFormat: bundle.summary.apiFormat,
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresAtMs ? { expiresAtMs } : {}),
      ...(accountEmail ? { accountEmail } : {}),
      ...(planType ? { planType } : {}),
      defaultModels: bundle.summary.staticModels,
    });

    this.saveStoredAuth(account.id, storedPayload);

    if (this.onAccountConnected) {
      await this.onAccountConnected({
        accountId: account.id,
        providerId: linkedProviderId,
        oauthProviderId: `magpie:${bundle.providerId}`,
      });
    }

    return { account, linkedProviderId };
  }

  async startAuth(
    magpieProviderId: string,
    methodIndex = 0,
    inputs: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    const bundle = await this.ensureProviderLoaded(magpieProviderId);
    const methods = Array.isArray(bundle.auth.methods) ? bundle.auth.methods : [];
    const m = (methods[methodIndex] ?? methods[0]) as Record<string, unknown> | undefined;
    if (!m) throw badRequest(`Plugin provider ${magpieProviderId} exposes no sign-in methods`);

    const authType = m.type === 'oauth' ? 'oauth' : 'api';
    if (authType === 'api') {
      let result: Record<string, unknown> | null = null;
      if (typeof m.authorize === 'function') {
        const out = (await m.authorize(inputs, { signal: new AbortController().signal })) as Record<string, unknown>;
        if (!out || out.type !== 'success') {
          throw badRequest(String(out?.error || 'API sign-in failed'));
        }
        result = out;
      } else {
        const key = String(inputs.key ?? inputs.apiKey ?? '').trim();
        if (!key) throw badRequest('API key is required');
        result = { type: 'api', key };
      }
      const finalized = await this.finalizeAuthSuccess(bundle, result);
      return {
        ok: true,
        status: 'completed',
        account: finalized.account,
        providerId: finalized.linkedProviderId,
      };
    }

    if (typeof m.authorize !== 'function') {
      throw badRequest(`OAuth method for ${magpieProviderId} has no authorize() handler`);
    }

    const abortController = new AbortController();
    const prompts = Array.isArray(m.prompts) ? m.prompts : [];
    const authRes = (await m.authorize(
      prompts.length > 0 ? inputs : undefined,
      { signal: abortController.signal },
    )) as Record<string, unknown>;

    if (!authRes || typeof authRes !== 'object') {
      throw badRequest('Plugin authorize() returned empty response');
    }
    if (authRes.type === 'failed') {
      throw badRequest(String(authRes.error || 'Plugin authorization failed'));
    }
    if (authRes.type === 'success') {
      const finalized = await this.finalizeAuthSuccess(bundle, authRes);
      return {
        ok: true,
        status: 'completed',
        account: finalized.account,
        providerId: finalized.linkedProviderId,
      };
    }

    const mode: 'auto' | 'code' = authRes.method === 'code' ? 'code' : 'auto';
    const url = typeof authRes.url === 'string' ? authRes.url : '';
    const instructions = typeof authRes.instructions === 'string' ? authRes.instructions : '';
    const callbackFn =
      typeof authRes.callback === 'function'
        ? (authRes.callback as PendingAuthSession['callbackFn'])
        : null;
    if (!callbackFn) {
      throw badRequest('Plugin authorize() did not return a callback function');
    }

    const sessionId = `mps_${uuid().slice(0, 16)}`;
    const session: PendingAuthSession = {
      sessionId,
      providerId: bundle.providerId,
      packageName: bundle.packageName,
      mode,
      url,
      instructions,
      status: 'pending',
      error: null,
      account: null,
      linkedProviderId: null,
      abortController,
      callbackFn,
      createdAtMs: Date.now(),
    };
    this.pendingSessions.set(sessionId, session);

    if (mode === 'auto') {
      void (async () => {
        try {
          const cbRes = await session.callbackFn(undefined, { signal: session.abortController.signal });
          if (session.status !== 'pending') return;
          if (!cbRes || cbRes.type !== 'success') {
            session.status = 'error';
            session.error = String(cbRes?.error || 'Authorization failed');
            return;
          }
          const finalized = await this.finalizeAuthSuccess(bundle, cbRes);
          session.account = finalized.account;
          session.linkedProviderId = finalized.linkedProviderId;
          session.status = 'completed';
        } catch (err) {
          if (session.status === 'pending') {
            session.status = 'error';
            session.error = err instanceof Error ? err.message : String(err);
          }
        }
      })();
    }

    return {
      ok: true,
      sessionId,
      status: 'pending',
      mode,
      url,
      instructions,
    };
  }

  getAuthSession(sessionId: string): Record<string, unknown> {
    const s = this.pendingSessions.get(sessionId);
    if (!s) throw notFound(`Magpie auth session not found: ${sessionId}`);
    return {
      ok: true,
      sessionId: s.sessionId,
      providerId: s.providerId,
      status: s.status,
      mode: s.mode,
      url: s.url,
      instructions: s.instructions,
      error: s.error,
      account: s.account,
      linkedProviderId: s.linkedProviderId,
    };
  }

  async completeAuth(sessionId: string, code: string): Promise<Record<string, unknown>> {
    const s = this.pendingSessions.get(sessionId);
    if (!s) throw notFound(`Magpie auth session not found: ${sessionId}`);
    if (s.status === 'completed') {
      return {
        ok: true,
        status: 'completed',
        account: s.account,
        providerId: s.linkedProviderId,
      };
    }
    const bundle = await this.ensureProviderLoaded(s.providerId);
    try {
      const cbRes = await s.callbackFn(code ?? '', { signal: s.abortController.signal });
      if (!cbRes || cbRes.type !== 'success') {
        s.status = 'error';
        s.error = String(cbRes?.error || 'Authorization failed');
        throw badRequest(s.error);
      }
      const finalized = await this.finalizeAuthSuccess(bundle, cbRes);
      s.account = finalized.account;
      s.linkedProviderId = finalized.linkedProviderId;
      s.status = 'completed';
      return {
        ok: true,
        status: 'completed',
        account: finalized.account,
        providerId: finalized.linkedProviderId,
      };
    } catch (err) {
      s.status = 'error';
      s.error = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  cancelAuthSession(sessionId: string): { ok: true } {
    const s = this.pendingSessions.get(sessionId);
    if (s) {
      s.status = 'cancelled';
      s.abortController.abort();
      this.pendingSessions.delete(sessionId);
    }
    return { ok: true };
  }

  async createRuntimeFetch(
    magpieProviderId: string,
    accountId: string,
    ctx?: { sessionId?: string; modelId?: string; agentId?: string },
  ): Promise<{
    baseUrl: string;
    apiKey: string;
    headers: Record<string, string>;
    fetchImpl?: FetchLike;
  }> {
    const bundle = await this.ensureProviderLoaded(magpieProviderId);
    const loaderFn = bundle.auth.loader;
    const getAuth = async () => this.readStoredAuth(accountId);
    const stored = await getAuth();
    const fallbackKey = String(stored?.access || stored?.key || 'magpie-plugin-session');

    let baseUrl = bundle.summary.baseUrl;
    let apiKey = fallbackKey;
    const headers: Record<string, string> = {};
    let fetchImpl: FetchLike | undefined;

    if (typeof loaderFn === 'function') {
      const opts = await this.authScope.run({ providerId: magpieProviderId, accountId }, async () =>
        (await loaderFn(getAuth, JSON.parse(JSON.stringify(bundle.providerConfig)))) as Record<string, unknown> | null,
      );
      baseUrl =
        typeof opts?.baseURL === 'string' && opts.baseURL.trim()
          ? opts.baseURL.trim()
          : bundle.summary.baseUrl;
      apiKey = typeof opts?.apiKey === 'string' ? opts.apiKey : fallbackKey;
      if (opts?.headers && typeof opts.headers === 'object') {
        for (const [k, v] of Object.entries(opts.headers as Record<string, unknown>)) {
          if (typeof v === 'string') headers[k] = v;
        }
      }
      fetchImpl = typeof opts?.fetch === 'function' ? (opts.fetch as FetchLike) : undefined;
    }

    const chatHeadersHook = bundle.hooks['chat.headers'];
    if (typeof chatHeadersHook === 'function') {
      try {
        const hookOut: { headers: Record<string, string> } = { headers: { ...headers } };
        await this.authScope.run({ providerId: magpieProviderId, accountId }, async () =>
          (chatHeadersHook as (i: unknown, o: { headers: Record<string, string> }) => Promise<void> | void)(
            {
              sessionID: ctx?.sessionId ?? '',
              agent: ctx?.agentId ?? '',
              model: { id: ctx?.modelId ?? '', providerID: magpieProviderId },
              provider: { info: { id: magpieProviderId } },
            },
            hookOut,
          ),
        );
        if (hookOut.headers && typeof hookOut.headers === 'object') {
          for (const [k, v] of Object.entries(hookOut.headers)) {
            if (typeof v === 'string') headers[k] = v;
          }
        }
      } catch {
        // Never allow a misbehaving third-party plugin chat.headers hook to break inference.
      }
    }

    return {
      baseUrl,
      apiKey,
      headers,
      ...(fetchImpl ? { fetchImpl } : {}),
    };
  }

  async fetchModels(magpieProviderId: string, accountId: string): Promise<SyncedModelEntry[]> {
    const bundle = await this.ensureProviderLoaded(magpieProviderId);
    const provHook = bundle.hooks.provider as Record<string, unknown> | undefined;
    const modelsFn = provHook && typeof provHook.models === 'function' ? provHook.models : null;

    let rawMap: Record<string, Record<string, unknown>> = {};
    if (modelsFn) {
      const authObj = this.readStoredAuth(accountId);
      try {
        const res = await this.authScope.run({ providerId: magpieProviderId, accountId }, async () =>
          (await modelsFn(JSON.parse(JSON.stringify(bundle.providerConfig)), {
            auth: authObj,
            refresh: true,
          })) as Record<string, Record<string, unknown>> | null,
        );
        if (res && typeof res === 'object') rawMap = res;
      } catch {
        // Fallback to static config models below
      }
    }

    if (Object.keys(rawMap).length === 0) {
      const staticMap = bundle.providerConfig.models;
      if (staticMap && typeof staticMap === 'object' && !Array.isArray(staticMap)) {
        rawMap = staticMap as Record<string, Record<string, unknown>>;
      }
    }

    const entries: SyncedModelEntry[] = [];
    for (const [id, m] of Object.entries(rawMap)) {
      if (!id || (m && m.status === 'deprecated')) continue;
      const limit = (m?.limit ?? {}) as Record<string, unknown>;
      const ctxNum = Number(limit.context);
      const outNum = Number(limit.output);
      const name = typeof m?.name === 'string' && m.name.trim() ? m.name.trim() : id;
      const rawVariants =
        m?.variants && typeof m.variants === 'object' && !Array.isArray(m.variants)
          ? Object.keys(m.variants as Record<string, unknown>)
          : [];
      const normalizedVariants = new Set(
        rawVariants.map((v) => {
          const low = v.trim().toLowerCase();
          return low === 'off' ? 'none' : low;
        }),
      );
      const matchedEfforts = EFFORTS.filter((e) => normalizedVariants.has(e));
      const efforts =
        matchedEfforts.length > 0 ? [...matchedEfforts] : resolveModelCapabilities(id).efforts;
      const modality = classifyModelModality(id);
      const rawCtx = Number.isFinite(ctxNum) && ctxNum > 0 ? Math.round(ctxNum) : undefined;
      const contextWindowTokens = modality === 'chat' ? inferModelContextWindow(id, rawCtx) : rawCtx;
      entries.push({
        id,
        displayName: name,
        modality,
        ...(contextWindowTokens ? { contextWindowTokens } : {}),
        ...(Number.isFinite(outNum) && outNum > 0 ? { maxOutputTokens: Math.round(outNum) } : {}),
        ...(efforts.length > 0 ? { efforts } : {}),
        source: modelsFn ? 'live' : 'builtin',
      });
    }
    return entries;
  }

  async fetchUsage(magpieProviderId: string, accountId: string): Promise<MagpieUsageResult> {
    const bundle = await this.ensureProviderLoaded(magpieProviderId);
    const usageFn = bundle.auth.usage;
    if (typeof usageFn !== 'function') {
      return { windows: [], error: null };
    }
    const getAuth = async () => this.readStoredAuth(accountId);
    const res = await this.authScope.run({ providerId: magpieProviderId, accountId }, async () =>
      (await usageFn(getAuth, JSON.parse(JSON.stringify(bundle.providerConfig)))) as Record<string, unknown> | null,
    );
    if (!res || typeof res !== 'object') {
      return { windows: [], error: null };
    }

    const rawWins = Array.isArray(res.windows) ? res.windows : [];
    const windows: MagpieUsageWindowResult[] = [];
    for (const wRaw of rawWins) {
      const w = (wRaw ?? {}) as Record<string, unknown>;
      const name = typeof w.name === 'string' && w.name.trim() ? w.name.trim() : 'Usage';
      const used = typeof w.used === 'number' && Number.isFinite(w.used) ? w.used : 0;
      const resetsAtMs = parseTimestampMs(w.resetsAt);
      const startsAtMs = parseTimestampMs(w.startsAt);
      const spanSec = typeof w.span === 'number' && w.span > 0 ? w.span : null;
      let display = typeof w.display === 'string' ? w.display : typeof w.balanceText === 'string' ? w.balanceText : undefined;
      if (!display && typeof w.amount === 'number' && typeof w.limit === 'number') {
        const unit = typeof w.unit === 'string' ? ` ${w.unit}` : '';
        display = `${w.amount} / ${w.limit}${unit}`;
      }
      windows.push({
        name,
        usedPercent: used,
        resetsAtMs,
        startsAtMs,
        spanSec,
        ...(display ? { display } : {}),
      });
    }

    const balance =
      typeof res.balance === 'number' && Number.isFinite(res.balance) ? res.balance : null;
    return {
      planType: typeof res.plan === 'string' && res.plan.trim() ? res.plan.trim() : null,
      accountLabel: typeof res.user === 'string' && res.user.trim() ? res.user.trim() : null,
      creditsBalance: balance,
      windows,
      error: typeof res.error === 'string' && res.error.trim() ? res.error.trim() : null,
    };
  }

  togglePlugin(pkgName: string, enabled: boolean): InstalledMagpiePluginRecord {
    const map = this.getRecordsMap();
    const rec = map[pkgName];
    if (!rec) throw notFound(`Magpie plugin not installed: ${pkgName}`);
    rec.enabled = enabled;
    rec.updatedAtMs = Date.now();
    map[pkgName] = rec;
    this.saveRecordsMap(map);
    if (!enabled) {
      this.evictPackageFromCache(pkgName);
    }
    return rec;
  }

  uninstallPlugin(pkgName: string): { ok: true; packageName: string } {
    const map = this.getRecordsMap();
    const rec = map[pkgName];
    if (!rec) throw notFound(`Magpie plugin not installed: ${pkgName}`);
    this.evictPackageFromCache(pkgName);
    delete map[pkgName];
    this.saveRecordsMap(map);
    const targetDir = path.join(this.pluginsRoot, rec.dirName);
    if (targetDir.startsWith(path.resolve(this.pluginsRoot) + path.sep)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    return { ok: true, packageName: pkgName };
  }
}
