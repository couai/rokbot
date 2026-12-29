import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeInlineSvg } from '../../server/provider-icons.js';
import { badRequest, notFound } from '../../util/http.js';
import { CURATED_BY_PKG } from './catalog.js';
import { resolvePluginEntryFile } from './installer.js';
import { guessIconKey, mapNpmToApiFormat } from './normalize.js';
import type { InstalledMagpiePluginRecord, MagpieAuthScope, MagpiePluginProviderSummary, RawPluginHookBundle } from './types.js';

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

export function createPluginInputShim(
  dataDir: string,
  authScope: MagpieAuthScope,
  saveStoredAuth: (accountId: string, authPayload: Record<string, unknown>) => void,
) {
  return {
    client: {
      auth: {
        async set(arg: { path?: { id?: string }; body?: Record<string, unknown> }) {
          const scoped = authScope.getStore();
          if (scoped && arg?.body && typeof arg.body === 'object') {
            saveStoredAuth(scoped.accountId, arg.body);
          }
          return { data: true };
        },
      },
    },
    project: { id: 'rokbot', worktree: dataDir, vcs: undefined, time: { created: Date.now() } },
    directory: dataDir,
    worktree: dataDir,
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

interface LoadContext {
  pluginsRoot: string;
  loadedByPkg: Map<string, RawPluginHookBundle[]>;
  providerIndex: Map<string, RawPluginHookBundle>;
  getRecordsMap(): Record<string, InstalledMagpiePluginRecord>;
  evictPackageFromCache(pkgName: string): void;
  createPluginInputShim(): ReturnType<typeof createPluginInputShim>;
}

export async function loadPlugin(ctx: LoadContext, pkgName: string, forceReload: boolean): Promise<RawPluginHookBundle[]> {
  if (!forceReload && ctx.loadedByPkg.has(pkgName)) {
    return ctx.loadedByPkg.get(pkgName)!;
  }
  const map = ctx.getRecordsMap();
  const rec = map[pkgName];
  if (!rec) throw notFound(`Magpie plugin not installed: ${pkgName}`);
  if (!rec.enabled) return [];

  const targetDir = path.join(ctx.pluginsRoot, rec.dirName);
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

  ctx.evictPackageFromCache(pkgName);
  const bundles: RawPluginHookBundle[] = [];
  const input = ctx.createPluginInputShim();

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
    ctx.providerIndex.set(providerId, bundle);
  }

  ctx.loadedByPkg.set(pkgName, bundles);
  return bundles;
}
