import type { FetchLike } from '../providers/types.js';
import { guessIconKey } from './normalize.js';
import type {
  InstalledMagpiePluginRecord,
  MagpieCuratedPluginMeta,
  MagpieMarketplaceItem,
  MagpieSubscriptionEntry,
} from './types.js';

export const MAGPIE_MARKET_URL = 'https://raw.githubusercontent.com/yetone/magpie/main/internal/plugin/market.json';
const MAGPIE_MARKET_CACHE_TTL_MS = 15 * 60 * 1000;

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

export const CURATED_BY_PKG = new Map<string, MagpieCuratedPluginMeta>(
  CURATED_MAGPIE_PLUGINS.map((m) => [m.package.toLowerCase(), m]),
);

export function subscriptionProviders(records: InstalledMagpiePluginRecord[]): MagpieSubscriptionEntry[] {
  const out: MagpieSubscriptionEntry[] = [];
  for (const rec of records) {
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

interface MarketplaceContext {
  fetchImpl: FetchLike;
  marketCache: { items: MagpieCuratedPluginMeta[]; fetchedAtMs: number } | null;
  saveMarketCache(cache: { items: MagpieCuratedPluginMeta[]; fetchedAtMs: number }): void;
  getRecordsMap(): Record<string, InstalledMagpiePluginRecord>;
}

export async function listMarketplace(
  ctx: MarketplaceContext,
  opts: { refresh?: boolean },
): Promise<MagpieMarketplaceItem[]> {
  const now = Date.now();
  let marketMeta: MagpieCuratedPluginMeta[] = [...CURATED_MAGPIE_PLUGINS];

  if (!opts.refresh && ctx.marketCache && now - ctx.marketCache.fetchedAtMs < MAGPIE_MARKET_CACHE_TTL_MS) {
    marketMeta = ctx.marketCache.items;
  } else if (process.env.VITEST !== 'true' || opts.refresh) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5_000);
      timer.unref?.();
      try {
        const resp = await ctx.fetchImpl(MAGPIE_MARKET_URL, {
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
          ctx.saveMarketCache({ items: marketMeta, fetchedAtMs: now });
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Offline / blocked GitHub fallback to curated snapshot
    }
  }

  const installedMap = ctx.getRecordsMap();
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
