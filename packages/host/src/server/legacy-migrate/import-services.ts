import fs from 'node:fs';
import path from 'node:path';
import { clearExternalServiceConfigCache } from '../external-services.js';
import { isPlainObject } from './bundle.js';
import type { LegacyImportContext } from './import-context.js';
import { normalizeApiFormat } from './model-routing.js';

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

function writePrivateJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

export function importServices(ctx: LegacyImportContext): void {
  const { deps, bundle, opts, conflictStrategy, overrides, wants, restored, missingApiKeyProviders, warnings, bumpSkip } = ctx;

  // Model routing (with apiKeyOverrides + merge preservation)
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

  // External services (voice.json, speech.json, media.json, web-services.json)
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
}
