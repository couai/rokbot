import fs from 'node:fs';
import path from 'node:path';

import os from 'node:os';

import { getPluginEngine } from '../../../plugins/engine.js';
import { DEFAULT_CUSTOM_HTTP_ENDPOINTS, DEFAULT_EXTERNAL_MEMORY_BASE_URLS, createExternalMemoryProvider } from '../../../kernel/engine/memory-providers.js';

import { badRequest, HttpError, readJson, sendJson } from '../../../util/http.js';

import { buildLegacyMigrationPreview, globalLegacyMigrationStaging, importLegacyHostBundle, parseLegacyArchiveFile, parseLegacyDataDirectory, pullFromLegacyHost, type LegacyConflictStrategy } from '../../legacy-migrate.js';

import type { AdminRouteContext } from './context.js';
import { adminRateLimiter } from './context.js';

export async function handleAdminMigrateMemoryRoutes(ctx: AdminRouteContext): Promise<boolean> {
  const { req, res, url, method, sub, auth, deps } = ctx;

  /* -------------------- Legacy Host One-Click Migration -------------------- */
  if (sub.startsWith('/migrate/legacy/') && method === 'POST') {
    const MAX_ARCHIVE_UPLOAD_BYTES = 512 * 1024 * 1024;
    const parseImportOpts = (b: Record<string, unknown>) => ({
      selectedSections: Array.isArray(b.selectedSections) ? b.selectedSections.map(String) : undefined,
      selectedBotIds: Array.isArray(b.selectedBotIds) ? b.selectedBotIds.map(String) : undefined,
      conflictStrategy: (b.conflictStrategy === 'overwrite' || b.conflictStrategy === 'skip'
        ? b.conflictStrategy
        : 'merge') as LegacyConflictStrategy,
      apiKeyOverrides:
        b.apiKeyOverrides && typeof b.apiKeyOverrides === 'object' && !Array.isArray(b.apiKeyOverrides)
          ? (b.apiKeyOverrides as Record<string, string>)
          : undefined,
      pauseImportedAutomations: b.pauseImportedAutomations !== false,
      includeDevices: Boolean(b.includeDevices),
      rewriteDockerInternalHost: Boolean(b.rewriteDockerInternalHost),
    });

    if (sub === '/migrate/legacy/remote/preview') {
      if (!adminRateLimiter.check(`legacy-mig-remote:${auth.user.id}`, 10, 60_000).ok) {
        throw new HttpError(429, 'too many migration requests, please retry shortly');
      }
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const baseUrl = String(body.baseUrl ?? '').trim();
      const password = String(body.password ?? '');
      const username = typeof body.username === 'string' ? body.username : undefined;
      if (!baseUrl || !password) throw badRequest('请填写旧版 Host 地址与管理员密码');
      const { bundle, tempDirs } = await pullFromLegacyHost({
        baseUrl,
        username,
        password,
        includeCredentials: body.includeCredentials !== false,
        includeTranscripts: body.includeTranscripts !== false,
        includeAttachments: body.includeAttachments !== false,
        includeUsage: Boolean(body.includeUsage),
      });
      const previewId = globalLegacyMigrationStaging.put(auth.user.id, bundle, tempDirs);
      sendJson(res, 200, { ok: true, preview: buildLegacyMigrationPreview(previewId, bundle) });
      return true;
    }

    if (sub === '/migrate/legacy/remote/execute') {
      if (!adminRateLimiter.check(`legacy-mig-remote:${auth.user.id}`, 10, 60_000).ok) {
        throw new HttpError(429, 'too many migration requests, please retry shortly');
      }
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const previewId = typeof body.previewId === 'string' ? body.previewId.trim() : '';
      if (previewId) {
        const staged = globalLegacyMigrationStaging.get(previewId, auth.user.id);
        if (!staged) throw badRequest('迁移预览已过期或不存在，请重新连接并预览');
        try {
          const result = importLegacyHostBundle(deps, auth.user.id, staged.bundle, parseImportOpts(body));
          sendJson(res, 200, result);
          return true;
        } finally {
          globalLegacyMigrationStaging.remove(previewId);
        }
      }
      const baseUrl = String(body.baseUrl ?? '').trim();
      const password = String(body.password ?? '');
      const username = typeof body.username === 'string' ? body.username : undefined;
      if (!baseUrl || !password) throw badRequest('请填写旧版 Host 地址与管理员密码');
      const { bundle, tempDirs } = await pullFromLegacyHost({
        baseUrl,
        username,
        password,
        includeCredentials: body.includeCredentials !== false,
        includeTranscripts: body.includeTranscripts !== false,
        includeAttachments: body.includeAttachments !== false,
        includeUsage: Boolean(body.includeUsage),
      });
      try {
        const result = importLegacyHostBundle(deps, auth.user.id, bundle, parseImportOpts(body));
        sendJson(res, 200, result);
        return true;
      } finally {
        for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
      }
    }

    if (sub === '/migrate/legacy/archive/preview') {
      if (!adminRateLimiter.check(`legacy-mig-archive:${auth.user.id}`, 10, 60_000).ok) {
        throw new HttpError(429, 'too many migration uploads, please retry shortly');
      }
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      if (contentType.startsWith('application/json')) {
        const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
        const localPath = String(body.localPath ?? '').trim();
        if (!localPath) throw badRequest('请提供有效的备份文件路径或数据目录路径');
        const resolved = path.resolve(localPath);
        if (!fs.existsSync(resolved)) throw badRequest(`路径不存在: ${resolved}`);
        const st = fs.statSync(resolved);
        const tempDirs: string[] = [];
        const bundle = st.isDirectory()
          ? await parseLegacyDataDirectory(resolved, {
              includeTranscripts: body.includeTranscripts !== false,
              includeAttachments: body.includeAttachments !== false,
              includeUsage: Boolean(body.includeUsage),
              tempDirsToCleanup: tempDirs,
            })
          : await (async () => {
              const r = await parseLegacyArchiveFile(resolved, path.basename(resolved), {
                includeTranscripts: body.includeTranscripts !== false,
                includeAttachments: body.includeAttachments !== false,
                includeUsage: Boolean(body.includeUsage),
              });
              tempDirs.push(...r.tempDirs);
              return r.bundle;
            })();
        const previewId = globalLegacyMigrationStaging.put(auth.user.id, bundle, tempDirs);
        sendJson(res, 200, { ok: true, preview: buildLegacyMigrationPreview(previewId, bundle) });
        return true;
      }

      const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mig-upload-'));
      let uploadedFilename = url.searchParams.get('filename') || 'legacy-backup.tgz';
      const uploadFile = path.join(uploadDir, 'upload.bin');
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        const outStream = contentType.startsWith('multipart/form-data') ? null : fs.createWriteStream(uploadFile);
        for await (const chunk of req) {
          const buf = chunk as Buffer;
          total += buf.length;
          if (total > MAX_ARCHIVE_UPLOAD_BYTES) {
            outStream?.destroy();
            throw new HttpError(413, '上传文件超过 512 MiB 限制，请使用服务端本地路径导入');
          }
          if (outStream) {
            if (!outStream.write(buf)) {
              await new Promise<void>((resolve) => outStream.once('drain', resolve));
            }
          } else {
            chunks.push(buf);
          }
        }
        if (outStream) {
          await new Promise<void>((resolve, reject) => {
            outStream.end(() => resolve());
            outStream.on('error', reject);
          });
        } else {
          const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(req.headers['content-type'] ?? ''));
          if (!boundaryMatch) throw badRequest('缺少 multipart boundary');
          const marker = Buffer.from(`--${boundaryMatch[1] ?? boundaryMatch[2]!.trim()}`);
          const full = Buffer.concat(chunks);
          let found = false;
          for (let at = full.indexOf(marker); at >= 0; ) {
            const next = full.indexOf(marker, at + marker.length);
            if (next < 0) break;
            const part = full.subarray(at + marker.length, next);
            const split = part.indexOf('\r\n\r\n');
            if (split > 0) {
              const hdr = part.subarray(0, split).toString('utf8');
              const fnMatch = /filename="([^"]+)"/i.exec(hdr);
              if (fnMatch) uploadedFilename = path.basename(fnMatch[1]!);
              if (/content-disposition:[^\r\n]*\b(?:filename=|name="(?:file|bundle|data)")/i.test(hdr)) {
                fs.writeFileSync(uploadFile, part.subarray(split + 4, part.length - 2));
                found = true;
                break;
              }
            }
            at = next;
          }
          if (!found) throw badRequest('表单中未找到备份文件');
        }

        const { bundle, tempDirs } = await parseLegacyArchiveFile(uploadFile, uploadedFilename, {
          includeTranscripts: url.searchParams.get('includeTranscripts') !== '0',
          includeAttachments: url.searchParams.get('includeAttachments') !== '0',
          includeUsage: url.searchParams.get('includeUsage') === '1',
        });
        const previewId = globalLegacyMigrationStaging.put(auth.user.id, bundle, [uploadDir, ...tempDirs]);
        sendJson(res, 200, { ok: true, preview: buildLegacyMigrationPreview(previewId, bundle) });
        return true;
      } catch (err) {
        fs.rmSync(uploadDir, { recursive: true, force: true });
        throw err;
      }
    }

    if (sub === '/migrate/legacy/archive/execute') {
      const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
      const previewId = typeof body.previewId === 'string' ? body.previewId.trim() : '';
      if (!previewId) throw badRequest('缺少 previewId，请先上传或解析备份文件');
      const staged = globalLegacyMigrationStaging.get(previewId, auth.user.id);
      if (!staged) throw badRequest('迁移预览已过期或不存在，请重新上传或解析');
      try {
        const result = importLegacyHostBundle(deps, auth.user.id, staged.bundle, parseImportOpts(body));
        sendJson(res, 200, result);
        return true;
      } finally {
        globalLegacyMigrationStaging.remove(previewId);
      }
    }
  }

  /* ---------------------- Memory v3 Config & External Providers ---------------------- */
  if (sub === '/memory/config') {
    if (method === 'GET') {
      const cfg = deps.db.getMemoryConfigPublic();
      const stats = deps.db.getMemoryStats();
      const modelCfg = deps.db.getModelConfigRow().config;
      const memoryRoute = modelCfg.scenarioRoutes?.memory ?? null;
      const profile = memoryRoute
        ? modelCfg.profiles.find((p) => p.id === memoryRoute.profileId) ?? null
        : null;
      const availablePlugins = getPluginEngine(deps.db)
        .listEnabledMemoryProviderPlugins()
        .map(({ plugin, def }) => ({
          id: plugin.id,
          name: typeof def.name === 'string' ? def.name : def.name?.zh || def.name?.en || plugin.name,
          scopeSupport: def.scopeSupport ?? 'both',
          defaultBaseUrl: def.defaultBaseUrl ?? '',
        }));
      const availableMcpConnectors = deps.connectors
        ? deps.connectors
            .listInstalledForUser(undefined, 'admin')
            .filter((c) => c.enabled)
            .map((c) => ({
              id: c.id,
              name: c.name,
              tools: (c.tools ?? []).map((t) => t.name),
            }))
        : [];
      sendJson(res, 200, {
        ok: true,
        config: cfg,
        stats,
        defaultBaseUrls: DEFAULT_EXTERNAL_MEMORY_BASE_URLS,
        defaultCustomEndpoints: DEFAULT_CUSTOM_HTTP_ENDPOINTS,
        availablePlugins,
        availableMcpConnectors,
        activeProviderLabel: deps.kernel?.memoryManager?.getActiveProviderLabel(cfg.externalProvider) ?? '',
        scenarioRoute: memoryRoute
          ? {
              profileId: memoryRoute.profileId,
              profileName: profile?.name ?? memoryRoute.profileId,
              model: profile?.model ?? '',
              effort: memoryRoute.effort,
            }
          : null,
      });
      return true;
    }
    if (method === 'PUT' || method === 'PATCH') {
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const extRaw = body.externalProvider && typeof body.externalProvider === 'object'
        ? (body.externalProvider as Record<string, unknown>)
        : undefined;
      const validProviders = new Set(['none', 'mem0', 'supermemory', 'honcho', 'hindsight', 'http_custom', 'plugin', 'mcp']);
      const extProvider = extRaw?.provider !== undefined ? String(extRaw.provider) : undefined;
      if (extProvider !== undefined && !validProviders.has(extProvider)) {
        throw badRequest(`invalid external memory provider: ${extProvider}`);
      }
      if (extRaw?.baseUrl && typeof extRaw.baseUrl === 'string' && extRaw.baseUrl.trim()) {
        try {
          const u = new URL(extRaw.baseUrl.trim());
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            throw new Error('unsupported protocol');
          }
        } catch {
          throw badRequest('invalid external memory provider baseUrl');
        }
      }
      const mcpToolsRaw = extRaw?.mcpTools && typeof extRaw.mcpTools === 'object'
        ? (extRaw.mcpTools as Record<string, unknown>)
        : undefined;
      const customEpRaw = extRaw?.customEndpoints && typeof extRaw.customEndpoints === 'object'
        ? (extRaw.customEndpoints as Record<string, unknown>)
        : undefined;
      const saved = deps.db.saveMemoryConfig({
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.fallbackToChatModel === 'boolean' ? { fallbackToChatModel: body.fallbackToChatModel } : {}),
        ...(typeof body.extractFromCron === 'boolean' ? { extractFromCron: body.extractFromCron } : {}),
        ...(typeof body.extractFromGroupChat === 'boolean' ? { extractFromGroupChat: body.extractFromGroupChat } : {}),
        ...(typeof body.minNewTurns === 'number' ? { minNewTurns: body.minNewTurns } : {}),
        ...(typeof body.idleSeconds === 'number' ? { idleSeconds: body.idleSeconds } : {}),
        ...(typeof body.preCompactionFlush === 'boolean' ? { preCompactionFlush: body.preCompactionFlush } : {}),
        ...(typeof body.autoDreamEnabled === 'boolean' ? { autoDreamEnabled: body.autoDreamEnabled } : {}),
        ...(typeof body.dreamIdleMinutes === 'number' ? { dreamIdleMinutes: body.dreamIdleMinutes } : {}),
        ...(typeof body.dreamIntervalHours === 'number' ? { dreamIntervalHours: body.dreamIntervalHours } : {}),
        ...(typeof body.dreamMinNewItems === 'number' ? { dreamMinNewItems: body.dreamMinNewItems } : {}),
        ...(typeof body.writeGuardEnabled === 'boolean' ? { writeGuardEnabled: body.writeGuardEnabled } : {}),
        ...(typeof body.agentBudgetChars === 'number' ? { agentBudgetChars: body.agentBudgetChars } : {}),
        ...(typeof body.userBudgetChars === 'number' ? { userBudgetChars: body.userBudgetChars } : {}),
        ...(typeof body.promptBudgetChars === 'number' ? { promptBudgetChars: body.promptBudgetChars } : {}),
        ...(extRaw
          ? {
              externalProvider: {
                ...(extProvider !== undefined
                  ? { provider: extProvider as 'none' | 'mem0' | 'supermemory' | 'honcho' | 'hindsight' | 'http_custom' | 'plugin' | 'mcp' }
                  : {}),
                ...(extRaw.mode === 'recall_and_write' || extRaw.mode === 'recall_only'
                  ? { mode: extRaw.mode }
                  : {}),
                ...(typeof extRaw.baseUrl === 'string' ? { baseUrl: extRaw.baseUrl } : {}),
                ...(typeof extRaw.apiKey === 'string' ? { apiKey: extRaw.apiKey } : {}),
                ...(extRaw.clearApiKey === true ? { clearApiKey: true } : {}),
                ...(typeof extRaw.namespace === 'string' ? { namespace: extRaw.namespace } : {}),
                ...(typeof extRaw.timeoutMs === 'number' ? { timeoutMs: extRaw.timeoutMs } : {}),
                ...(typeof extRaw.allowLocalhost === 'boolean' ? { allowLocalhost: extRaw.allowLocalhost } : {}),
                ...(typeof extRaw.pluginId === 'string' ? { pluginId: extRaw.pluginId } : {}),
                ...(typeof extRaw.mcpConnectorId === 'string' ? { mcpConnectorId: extRaw.mcpConnectorId } : {}),
                ...(mcpToolsRaw
                  ? {
                      mcpTools: {
                        ...(typeof mcpToolsRaw.recall === 'string' ? { recall: mcpToolsRaw.recall } : {}),
                        ...(typeof mcpToolsRaw.retain === 'string' ? { retain: mcpToolsRaw.retain } : {}),
                        ...(typeof mcpToolsRaw.forget === 'string' ? { forget: mcpToolsRaw.forget } : {}),
                        ...(typeof mcpToolsRaw.prefetch === 'string' ? { prefetch: mcpToolsRaw.prefetch } : {}),
                      },
                    }
                  : {}),
                ...(extRaw.scopePolicy === 'both' || extRaw.scopePolicy === 'agent_only' || extRaw.scopePolicy === 'user_only'
                  ? { scopePolicy: extRaw.scopePolicy }
                  : {}),
                ...(typeof extRaw.prefetchEnabled === 'boolean' ? { prefetchEnabled: extRaw.prefetchEnabled } : {}),
                ...(typeof extRaw.prefetchTimeoutMs === 'number' ? { prefetchTimeoutMs: extRaw.prefetchTimeoutMs } : {}),
                ...(typeof extRaw.syncTurnEnabled === 'boolean' ? { syncTurnEnabled: extRaw.syncTurnEnabled } : {}),
                ...(typeof extRaw.forgetEnabled === 'boolean' ? { forgetEnabled: extRaw.forgetEnabled } : {}),
                ...(customEpRaw
                  ? {
                      customEndpoints: {
                        ...(typeof customEpRaw.health === 'string' ? { health: customEpRaw.health } : {}),
                        ...(typeof customEpRaw.prefetch === 'string' ? { prefetch: customEpRaw.prefetch } : {}),
                        ...(typeof customEpRaw.recall === 'string' ? { recall: customEpRaw.recall } : {}),
                        ...(typeof customEpRaw.retain === 'string' ? { retain: customEpRaw.retain } : {}),
                        ...(typeof customEpRaw.forget === 'string' ? { forget: customEpRaw.forget } : {}),
                        ...(typeof customEpRaw.syncTurn === 'string' ? { syncTurn: customEpRaw.syncTurn } : {}),
                      },
                    }
                  : {}),
              },
            }
          : {}),
      });
      sendJson(res, 200, { ok: true, config: saved, stats: deps.db.getMemoryStats() });
      return true;
    }
  }

  if (sub === '/memory/provider/test' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const saved = deps.db.getMemoryConfigPublic().externalProvider;
    const validProviders = new Set(['none', 'mem0', 'supermemory', 'honcho', 'hindsight', 'http_custom', 'plugin', 'mcp']);
    const provider = typeof body.provider === 'string' && validProviders.has(body.provider)
      ? (body.provider as 'none' | 'mem0' | 'supermemory' | 'honcho' | 'hindsight' | 'http_custom' | 'plugin' | 'mcp')
      : saved.provider;
    if (provider === 'none') {
      sendJson(res, 200, { ok: false, latencyMs: 0, detail: 'No external memory provider selected' });
      return true;
    }
    const requestedBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : saved.baseUrl;
    const sameOriginAsSaved = (() => {
      try {
        if (!saved.baseUrl?.trim()) return false;
        const a = new URL(requestedBaseUrl || saved.baseUrl);
        const b = new URL(saved.baseUrl);
        return a.origin === b.origin && provider === saved.provider;
      } catch {
        return false;
      }
    })();
    const providedApiKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : null;
    const apiKey = providedApiKey ?? (sameOriginAsSaved ? deps.db.getExternalMemoryApiKey() : null);
    const mcpToolsRaw = body.mcpTools && typeof body.mcpTools === 'object'
      ? (body.mcpTools as Record<string, unknown>)
      : undefined;
    const adapter = createExternalMemoryProvider(
      {
        provider,
        mode: body.mode === 'recall_and_write' ? 'recall_and_write' : saved.mode,
        baseUrl: requestedBaseUrl,
        hasApiKey: Boolean(apiKey),
        apiKeyMasked: '',
        namespace: typeof body.namespace === 'string' ? body.namespace : saved.namespace,
        timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : saved.timeoutMs,
        allowLocalhost: typeof body.allowLocalhost === 'boolean' ? body.allowLocalhost : saved.allowLocalhost,
        headers: sameOriginAsSaved ? saved.headers : {},
        pluginId: typeof body.pluginId === 'string' ? body.pluginId.trim() : saved.pluginId,
        mcpConnectorId: typeof body.mcpConnectorId === 'string' ? body.mcpConnectorId.trim() : saved.mcpConnectorId,
        mcpTools: {
          recall: typeof mcpToolsRaw?.recall === 'string' ? mcpToolsRaw.recall : saved.mcpTools.recall,
          retain: typeof mcpToolsRaw?.retain === 'string' ? mcpToolsRaw.retain : saved.mcpTools.retain,
          forget: typeof mcpToolsRaw?.forget === 'string' ? mcpToolsRaw.forget : saved.mcpTools.forget,
          prefetch: typeof mcpToolsRaw?.prefetch === 'string' ? mcpToolsRaw.prefetch : saved.mcpTools.prefetch,
        },
        scopePolicy: body.scopePolicy === 'agent_only' || body.scopePolicy === 'user_only' ? body.scopePolicy : saved.scopePolicy,
        prefetchEnabled: typeof body.prefetchEnabled === 'boolean' ? body.prefetchEnabled : saved.prefetchEnabled,
        prefetchTimeoutMs: typeof body.prefetchTimeoutMs === 'number' ? body.prefetchTimeoutMs : saved.prefetchTimeoutMs,
        syncTurnEnabled: typeof body.syncTurnEnabled === 'boolean' ? body.syncTurnEnabled : saved.syncTurnEnabled,
        forgetEnabled: typeof body.forgetEnabled === 'boolean' ? body.forgetEnabled : saved.forgetEnabled,
        ...(saved.customEndpoints ? { customEndpoints: saved.customEndpoints } : {}),
      },
      apiKey,
      {
        pluginEngine: getPluginEngine(deps.db),
        connectorsManager: deps.connectors,
        caller: { role: 'admin' },
      },
    );
    if (!adapter) {
      sendJson(res, 200, { ok: false, latencyMs: 0, detail: 'Provider adapter unavailable' });
      return true;
    }
    const result = await adapter.testConnection();
    sendJson(res, 200, result);
    return true;
  }

  if (sub === '/memory/dream' && method === 'POST') {
    const body = (await readJson(req, 16 * 1024).catch(() => ({}))) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (!deps.kernel) {
      throw new HttpError(503, 'agent kernel unavailable');
    }
    const result = await deps.kernel.memoryExtractor.runDreamConsolidation({
      agentId,
      force: true,
    });
    sendJson(res, 200, { ...result, stats: deps.db.getMemoryStats() });
    return true;
  }

  return false;
}
