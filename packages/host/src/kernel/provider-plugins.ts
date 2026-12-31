/**
 * Extensible Provider Plugin system for @rokbot/host-native.
 * Allows installing additional AI model providers (API-key or OAuth, with optional
 * custom sanitized SVG icons, media models, and quota hints) via the built-in
 * marketplace, custom JSON manifests, or SSRF-guarded HTTPS manifest URLs.
 */

import dns from 'node:dns/promises';
import { sanitizeInlineSvg } from '../server/provider-icons.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, forbidden, notFound } from '../util/http.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../util/ssrf.js';
import { validateOAuthUrl } from './oauth-providers.js';
import type { FetchLike } from './providers/types.js';

const NATIVE_FETCH = globalThis.fetch;
const NATIVE_DNS_LOOKUP = dns.lookup;
const MAX_PLUGIN_MANIFEST_BYTES = 256 * 1024;

export type ProviderPluginCategory =
  | 'subscription'
  | 'global'
  | 'cn'
  | 'local'
  | 'aggregator'
  | 'custom';

export interface ProviderPluginMediaModel {
  id: string;
  displayName: string;
  modality: 'image' | 'video' | 'stt' | 'tts' | 'realtime' | 'decision';
}

export interface ProviderPluginOAuthConfig {
  flowType: 'pkce' | 'device';
  authUrl: string;
  tokenUrl: string;
  clientId?: string;
  scopes?: string[];
  redirectUri?: string;
}

export interface ProviderPluginQuotaConfig {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  usedPath?: string;
  limitPath?: string;
  balancePath?: string;
  unit?: string;
}

export interface ProviderPluginManifest {
  schemaVersion: 1;
  id: string;
  name: string;
  nameZh?: string;
  version: string;
  author?: string;
  description?: string;
  descriptionZh?: string;
  category: ProviderPluginCategory;
  iconKey?: string;
  iconSvg?: string;
  riskNotice?: string;
  websiteUrl?: string;
  apiKeyUrl?: string;
  authType: 'api-key' | 'oauth' | 'none';
  apiFormat: 'openai' | 'openai-responses' | 'anthropic';
  baseUrl: string;
  defaultHeaders?: Record<string, string>;
  defaultModels: string[];
  mediaModels?: ProviderPluginMediaModel[];
  oauth?: ProviderPluginOAuthConfig;
  quota?: ProviderPluginQuotaConfig;
}

export interface InstalledProviderPlugin {
  manifest: ProviderPluginManifest;
  enabled: boolean;
  source: 'marketplace' | 'custom-json' | 'url';
  sourceUrl?: string;
  installedAtMs: number;
  updatedAtMs: number;
}

export interface MarketplaceProviderPluginItem extends ProviderPluginManifest {
  installed: boolean;
  enabled: boolean;
}

const SCOPE_KEY = 'model_provider_plugins';

export const BUILTIN_PROVIDER_PLUGIN_MARKETPLACE: readonly ProviderPluginManifest[] = [
  {
    schemaVersion: 1,
    id: 'plugin-trae',
    name: 'Trae',
    nameZh: 'Trae (字节)',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Connect Trae compatible coding models via API gateway.',
    descriptionZh: '接入 Trae 兼容编码模型接口。',
    category: 'cn',
    iconKey: 'trae',
    websiteUrl: 'https://www.trae.ai',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://api.trae.ai/v1',
    defaultModels: ['claude-sonnet-4-6', 'gpt-4.1'],
  },
  {
    schemaVersion: 1,
    id: 'plugin-kiro',
    name: 'Kiro',
    nameZh: 'Kiro',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Kiro agentic coding model endpoint.',
    descriptionZh: 'Kiro 编程模型服务接入插件。',
    category: 'global',
    iconKey: 'kiro',
    websiteUrl: 'https://kiro.dev',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://api.kiro.dev/v1',
    defaultModels: ['claude-sonnet-4-6', 'claude-haiku-4-5'],
  },
  {
    schemaVersion: 1,
    id: 'plugin-poe',
    name: 'Poe',
    nameZh: 'Poe API',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Quora Poe OpenAI-compatible API across frontier bots.',
    descriptionZh: '通过 Poe OpenAI 兼容接口统一调用多家前沿模型。',
    category: 'aggregator',
    iconKey: 'poe',
    websiteUrl: 'https://poe.com',
    apiKeyUrl: 'https://poe.com/api_key',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://api.poe.com/v1',
    defaultModels: ['Claude-Sonnet-4', 'GPT-4.1', 'Gemini-2.5-Pro'],
  },
  {
    schemaVersion: 1,
    id: 'plugin-novita',
    name: 'Novita AI',
    nameZh: 'Novita AI',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Serverless LLM & image generation API on Novita AI.',
    descriptionZh: 'Novita AI 高性价比开源模型与图像生成接口。',
    category: 'aggregator',
    iconKey: 'novita',
    websiteUrl: 'https://novita.ai',
    apiKeyUrl: 'https://novita.ai/settings/key-management',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://api.novita.ai/v3/openai',
    defaultModels: ['deepseek/deepseek-r1', 'meta-llama/llama-3.3-70b-instruct'],
  },
  {
    schemaVersion: 1,
    id: 'plugin-chutes',
    name: 'Chutes AI',
    nameZh: 'Chutes AI',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Decentralized serverless inference via Chutes AI.',
    descriptionZh: 'Chutes AI 分布式开源大模型推理接口。',
    category: 'global',
    iconKey: 'chutes',
    websiteUrl: 'https://chutes.ai',
    apiKeyUrl: 'https://chutes.ai/app/api',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://llm.chutes.ai/v1',
    defaultModels: ['deepseek-ai/DeepSeek-V3-0324', 'deepseek-ai/DeepSeek-R1'],
  },
  {
    schemaVersion: 1,
    id: 'plugin-cloudflare',
    name: 'Cloudflare Workers AI',
    nameZh: 'Cloudflare Workers AI',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Edge inference via Cloudflare Workers AI (replace ACCOUNT_ID).',
    descriptionZh: 'Cloudflare 边缘推理接口（请替换 ACCOUNT_ID）。',
    category: 'global',
    iconKey: 'cloudflare',
    websiteUrl: 'https://developers.cloudflare.com/workers-ai/',
    apiKeyUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/ai/v1',
    defaultModels: ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/qwen/qwen2.5-coder-32b-instruct'],
  },
  {
    schemaVersion: 1,
    id: 'plugin-cohere',
    name: 'Cohere',
    nameZh: 'Cohere',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Cohere compatibility API for Command A & Rerank models.',
    descriptionZh: 'Cohere 官方兼容接口，支持 Command A 与企业检索增强。',
    category: 'global',
    iconKey: 'cohere',
    websiteUrl: 'https://cohere.com',
    apiKeyUrl: 'https://dashboard.cohere.com/api-keys',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://api.cohere.ai/compatibility/v1',
    defaultModels: ['command-a-03-2025', 'command-r-plus-08-2024'],
  },
  {
    schemaVersion: 1,
    id: 'plugin-replicate',
    name: 'Replicate',
    nameZh: 'Replicate',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Run FLUX, SDXL & open LLMs on Replicate.',
    descriptionZh: '接入 Replicate 平台运行 FLUX 生图与开源模型。',
    category: 'global',
    iconKey: 'replicate',
    websiteUrl: 'https://replicate.com',
    apiKeyUrl: 'https://replicate.com/account/api-tokens',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://api.replicate.com/v1',
    defaultModels: ['meta/meta-llama-3.1-405b-instruct'],
    mediaModels: [
      { id: 'black-forest-labs/flux-1.1-pro', displayName: 'FLUX 1.1 Pro', modality: 'image' },
    ],
  },
  {
    schemaVersion: 1,
    id: 'plugin-giteeai',
    name: 'Gitee AI',
    nameZh: 'Gitee AI 模力方舟',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Domestic Serverless API hosted on Gitee AI.',
    descriptionZh: '国内高速模力方舟 Serverless API。',
    category: 'cn',
    iconKey: 'giteeai',
    websiteUrl: 'https://ai.gitee.com',
    apiKeyUrl: 'https://ai.gitee.com/dashboard/settings/tokens',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://ai.gitee.com/v1',
    defaultModels: ['DeepSeek-R1', 'Qwen2.5-72B-Instruct'],
  },
  {
    schemaVersion: 1,
    id: 'plugin-infinigence',
    name: 'Infini-AI',
    nameZh: '无问芯穹 Infini-AI',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Multi-chip accelerated domestic LLM API.',
    descriptionZh: '无问芯穹多芯片异构加速大模型 API。',
    category: 'cn',
    iconKey: 'infinigence',
    websiteUrl: 'https://cloud.infini-ai.com',
    apiKeyUrl: 'https://cloud.infini-ai.com/iam/secret/key',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://cloud.infini-ai.com/maas/v1',
    defaultModels: ['deepseek-r1', 'qwen2.5-72b-instruct'],
  },
  {
    schemaVersion: 1,
    id: 'plugin-packyapi',
    name: 'PackyAPI',
    nameZh: 'PackyAPI',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Unified multi-model relay gateway compatible with OpenAI/Claude.',
    descriptionZh: 'PackyAPI 多模型聚合中转网关。',
    category: 'aggregator',
    iconKey: 'packyapi',
    websiteUrl: 'https://www.packyapi.com',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://www.packyapi.com/v1',
    defaultModels: ['claude-sonnet-4-6', 'gpt-5.4'],
  },
  {
    schemaVersion: 1,
    id: 'plugin-wenxin',
    name: 'Baidu Wenxin',
    nameZh: '百度文心 Wenxin',
    version: '1.0.0',
    author: 'RokBot Ecosystem',
    description: 'Baidu ERNIE / Wenxin OpenAI-compatible gateway.',
    descriptionZh: '百度文心一言 OpenAI 兼容接入插件。',
    category: 'cn',
    iconKey: 'wenxin',
    websiteUrl: 'https://yiyan.baidu.com',
    apiKeyUrl: 'https://console.bce.baidu.com/iam/#/iam/apikey/list',
    authType: 'api-key',
    apiFormat: 'openai',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    defaultModels: ['ernie-4.5-turbo-128k', 'ernie-x1-turbo-32k'],
  },
];

function assertSafeHttpUrl(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw badRequest(`${label} must be a non-empty URL`);
  }
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest(`invalid ${label}: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest(`${label} must use http or https`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

const VALID_CATEGORIES = new Set<ProviderPluginCategory>([
  'subscription',
  'global',
  'cn',
  'local',
  'aggregator',
  'custom',
]);

export function validateAndNormalizeManifest(raw: unknown): ProviderPluginManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest('provider plugin manifest must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const id = String(obj.id ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  if (!id || id.length < 2) {
    throw badRequest('plugin id is required (min 2 chars)');
  }
  const name = String(obj.name ?? '').trim();
  if (!name) throw badRequest('plugin name is required');
  const version = String(obj.version ?? '1.0.0').trim() || '1.0.0';
  const categoryRaw = String(obj.category ?? 'custom').trim();
  const category: ProviderPluginCategory = VALID_CATEGORIES.has(categoryRaw as ProviderPluginCategory)
    ? (categoryRaw as ProviderPluginCategory)
    : 'custom';
  const authType =
    obj.authType === 'oauth' || obj.authType === 'none' ? obj.authType : 'api-key';
  const apiFormat =
    obj.apiFormat === 'openai-responses' || obj.apiFormat === 'anthropic'
      ? obj.apiFormat
      : 'openai';
  const baseUrl = assertSafeHttpUrl(obj.baseUrl, 'baseUrl');

  const defaultModels = Array.isArray(obj.defaultModels)
    ? obj.defaultModels.map((m) => String(m ?? '').trim()).filter(Boolean).slice(0, 100)
    : Array.isArray(obj.models)
      ? obj.models.map((m) => String(m ?? '').trim()).filter(Boolean).slice(0, 100)
      : [];
  if (defaultModels.length === 0) {
    defaultModels.push('default-model');
  }

  let iconSvg: string | undefined;
  if (typeof obj.iconSvg === 'string' && obj.iconSvg.trim()) {
    const cleaned = sanitizeInlineSvg(obj.iconSvg);
    if (!cleaned) {
      throw badRequest('plugin iconSvg is invalid or contains unsafe markup');
    }
    iconSvg = cleaned;
  }

  let mediaModels: ProviderPluginMediaModel[] | undefined;
  if (Array.isArray(obj.mediaModels)) {
    const validMods = new Set(['image', 'video', 'stt', 'tts', 'realtime', 'decision']);
    const list: ProviderPluginMediaModel[] = [];
    for (const item of obj.mediaModels) {
      if (!item || typeof item !== 'object') continue;
      const m = item as Record<string, unknown>;
      const mid = String(m.id ?? '').trim();
      const mod = String(m.modality ?? '').trim();
      if (mid && validMods.has(mod)) {
        list.push({
          id: mid,
          displayName: String(m.displayName ?? mid).trim() || mid,
          modality: mod as ProviderPluginMediaModel['modality'],
        });
      }
    }
    if (list.length > 0) mediaModels = list;
  }

  let oauth: ProviderPluginOAuthConfig | undefined;
  if (obj.oauth && typeof obj.oauth === 'object' && !Array.isArray(obj.oauth)) {
    const o = obj.oauth as Record<string, unknown>;
    const flowType = o.flowType === 'device' ? 'device' : 'pkce';
    const authUrl = validateOAuthUrl(String(o.authUrl ?? ''), 'oauth.authUrl');
    const tokenUrl = validateOAuthUrl(String(o.tokenUrl ?? ''), 'oauth.tokenUrl');
    oauth = {
      flowType,
      authUrl,
      tokenUrl,
      ...(typeof o.clientId === 'string' && o.clientId.trim() ? { clientId: o.clientId.trim() } : {}),
      ...(Array.isArray(o.scopes) ? { scopes: o.scopes.map(String).filter(Boolean) } : {}),
      ...(typeof o.redirectUri === 'string' && o.redirectUri.trim() ? { redirectUri: o.redirectUri.trim() } : {}),
    };
  }

  let quota: ProviderPluginQuotaConfig | undefined;
  if (obj.quota && typeof obj.quota === 'object' && !Array.isArray(obj.quota)) {
    const q = obj.quota as Record<string, unknown>;
    const qUrl = assertSafeHttpUrl(q.url, 'quota.url');
    quota = {
      url: qUrl,
      method: q.method === 'POST' ? 'POST' : 'GET',
      ...(typeof q.usedPath === 'string' ? { usedPath: q.usedPath.trim() } : {}),
      ...(typeof q.limitPath === 'string' ? { limitPath: q.limitPath.trim() } : {}),
      ...(typeof q.balancePath === 'string' ? { balancePath: q.balancePath.trim() } : {}),
      ...(typeof q.unit === 'string' ? { unit: q.unit.trim() } : {}),
    };
  }

  return {
    schemaVersion: 1,
    id,
    name,
    ...(typeof obj.nameZh === 'string' && obj.nameZh.trim() ? { nameZh: obj.nameZh.trim() } : {}),
    version,
    ...(typeof obj.author === 'string' && obj.author.trim() ? { author: obj.author.trim() } : {}),
    ...(typeof obj.description === 'string' && obj.description.trim() ? { description: obj.description.trim() } : {}),
    ...(typeof obj.descriptionZh === 'string' && obj.descriptionZh.trim() ? { descriptionZh: obj.descriptionZh.trim() } : {}),
    category,
    ...(typeof obj.iconKey === 'string' && obj.iconKey.trim() ? { iconKey: obj.iconKey.trim() } : {}),
    ...(iconSvg ? { iconSvg } : {}),
    ...(typeof obj.riskNotice === 'string' && obj.riskNotice.trim() ? { riskNotice: obj.riskNotice.trim() } : {}),
    ...(typeof obj.websiteUrl === 'string' && obj.websiteUrl.trim() ? { websiteUrl: assertSafeHttpUrl(obj.websiteUrl, 'websiteUrl') } : {}),
    ...(typeof obj.apiKeyUrl === 'string' && obj.apiKeyUrl.trim() ? { apiKeyUrl: assertSafeHttpUrl(obj.apiKeyUrl, 'apiKeyUrl') } : {}),
    authType,
    apiFormat,
    baseUrl,
    defaultModels,
    ...(mediaModels ? { mediaModels } : {}),
    ...(oauth ? { oauth } : {}),
    ...(quota ? { quota } : {}),
  };
}

export class ProviderPluginManager {
  private readonly injectedFetch?: FetchLike;

  constructor(
    private readonly db: HostDatabase,
    fetchImpl?: FetchLike,
  ) {
    this.injectedFetch = fetchImpl;
  }

  listInstalled(): InstalledProviderPlugin[] {
    const raw = this.db.getJsonScope<InstalledProviderPlugin[]>(SCOPE_KEY, []);
    return Array.isArray(raw) ? raw : [];
  }

  private saveInstalled(list: InstalledProviderPlugin[]): void {
    this.db.setJsonScope(SCOPE_KEY, list);
  }

  listMarketplace(): MarketplaceProviderPluginItem[] {
    const installedById = new Map(this.listInstalled().map((p) => [p.manifest.id, p]));
    return BUILTIN_PROVIDER_PLUGIN_MARKETPLACE.map((m) => {
      const inst = installedById.get(m.id);
      return {
        ...m,
        installed: Boolean(inst),
        enabled: inst ? inst.enabled : false,
      };
    });
  }

  getManifest(pluginId: string): ProviderPluginManifest | undefined {
    const inst = this.listInstalled().find((p) => p.manifest.id === pluginId && p.enabled);
    return inst?.manifest;
  }

  installFromMarketplace(pluginId: string): InstalledProviderPlugin {
    const found = BUILTIN_PROVIDER_PLUGIN_MARKETPLACE.find((m) => m.id === pluginId);
    if (!found) throw notFound(`unknown marketplace provider plugin: ${pluginId}`);
    return this.upsertPlugin(found, 'marketplace');
  }

  installFromManifest(raw: unknown, source: 'custom-json' | 'url' = 'custom-json', sourceUrl?: string): InstalledProviderPlugin {
    const manifest = validateAndNormalizeManifest(raw);
    return this.upsertPlugin(manifest, source, sourceUrl);
  }

  async installFromUrl(
    rawUrl: string,
    opts?: { lookupFn?: DnsLookupFn },
  ): Promise<InstalledProviderPlugin> {
    // Enforce HTTPS/public host and block loopback/RFC1918/IPv6-tunneled/metadata SSRF
    const safeUrl = validateOAuthUrl(rawUrl.trim(), 'pluginUrl');
    const activeFetch = this.injectedFetch ?? (globalThis.fetch as FetchLike);
    const isCustomFetch = activeFetch !== NATIVE_FETCH;
    const isMockedDns = dns.lookup !== NATIVE_DNS_LOOKUP;

    let transportFetch: FetchLike;
    try {
      if (!isCustomFetch || opts?.lookupFn || isMockedDns) {
        const { addresses } = await assertSafeFetchAddresses(safeUrl, false, opts?.lookupFn);
        transportFetch = isCustomFetch
          ? activeFetch
          : (createPinnedFetch(addresses, { defaultMethod: 'GET' }) as FetchLike);
      } else {
        assertSafeEndpointUrlSync(safeUrl, false);
        transportFetch = activeFetch;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/SSRF blocked/i.test(msg)) throw forbidden(msg);
      throw badRequest(msg);
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    timer.unref?.();
    let resp: Response;
    try {
      resp = await transportFetch(safeUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel?.().catch(() => {});
      throw badRequest(`unexpected redirect (HTTP ${resp.status})`);
    }
    if (!resp.ok) {
      await resp.body?.cancel?.().catch(() => {});
      throw badRequest(`failed to fetch plugin manifest (${resp.status})`);
    }
    let text: string;
    try {
      ({ text } = await readBoundedResponseText(resp, MAX_PLUGIN_MANIFEST_BYTES, {
        throwOnExceed: true,
        label: 'Plugin manifest',
      }));
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : String(err));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw badRequest('plugin manifest URL did not return valid JSON');
    }
    return this.installFromManifest(parsed, 'url', safeUrl);
  }

  private upsertPlugin(
    manifest: ProviderPluginManifest,
    source: InstalledProviderPlugin['source'],
    sourceUrl?: string,
  ): InstalledProviderPlugin {
    const list = this.listInstalled();
    const now = Date.now();
    const idx = list.findIndex((p) => p.manifest.id === manifest.id);
    const entry: InstalledProviderPlugin = {
      manifest,
      enabled: true,
      source,
      ...(sourceUrl ? { sourceUrl } : {}),
      installedAtMs: idx >= 0 ? list[idx]!.installedAtMs : now,
      updatedAtMs: now,
    };
    if (idx >= 0) {
      list[idx] = entry;
    } else {
      list.push(entry);
    }
    this.saveInstalled(list);
    return entry;
  }

  toggle(pluginId: string, enabled: boolean): InstalledProviderPlugin {
    const list = this.listInstalled();
    const idx = list.findIndex((p) => p.manifest.id === pluginId);
    if (idx < 0) throw notFound(`provider plugin not found: ${pluginId}`);
    const next: InstalledProviderPlugin = {
      ...list[idx]!,
      enabled,
      updatedAtMs: Date.now(),
    };
    list[idx] = next;
    this.saveInstalled(list);
    return next;
  }

  uninstall(pluginId: string): { ok: true; id: string } {
    const list = this.listInstalled();
    const next = list.filter((p) => p.manifest.id !== pluginId);
    if (next.length === list.length) {
      throw notFound(`provider plugin not found: ${pluginId}`);
    }
    this.saveInstalled(next);
    return { ok: true, id: pluginId };
  }
}
