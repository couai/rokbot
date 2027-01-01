import type { IncomingMessage } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import os from 'node:os';

import { getPluginEngine } from '../../../plugins/engine.js';
import { DEFAULT_CUSTOM_HTTP_ENDPOINTS, DEFAULT_EXTERNAL_MEMORY_BASE_URLS, createExternalMemoryProvider } from '../../../kernel/engine/memory-providers.js';

import { badRequest, forbidden, HttpError, readJson, sendJson } from '../../../util/http.js';
import { assertSafeEndpointUrlSync } from '../../../util/ssrf.js';

import { buildLegacyMigrationPreview, globalLegacyMigrationStaging, importLegacyHostBundle, parseLegacyArchiveFile, parseLegacyDataDirectory, pullFromLegacyHost, type LegacyConflictStrategy } from '../../legacy-migrate.js';

import type { AdminRouteContext } from './context.js';
import { adminRateLimiter } from './context.js';

const MAX_MULTIPART_HEADER_BYTES = 64 * 1024;

function isWithinSafeRoot(candidatePath: string, rootPath: string): boolean {
  return candidatePath === rootPath || candidatePath.startsWith(rootPath + path.sep);
}

function getSafeLocalMigrationRoots(dataDir: string): string[] {
  const roots = [
    os.tmpdir(),
    path.join(dataDir, 'backups'),
    path.join(dataDir, 'imports'),
    path.join(dataDir, 'migrate'),
  ];
  const envRoots = process.env.ROKBOT_MIGRATE_SAFE_DIRS;
  if (envRoots) {
    for (const part of envRoots.split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) roots.push(trimmed);
    }
  }
  return roots.map((r) => path.resolve(r));
}

function resolveSafeLocalMigrationPath(rawLocalPath: string, dataDir: string): string {
  const trimmed = rawLocalPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw badRequest('请提供有效的备份文件路径或数据目录路径');
  }
  if (trimmed.split(/[/\\]+/).includes('..')) {
    throw badRequest('localPath 不允许包含路径穿越片段 (..)');
  }
  const resolved = path.resolve(trimmed);
  const allowAny = process.env.ROKBOT_MIGRATE_ALLOW_ANY_LOCAL_PATH === '1';
  const safeRoots = getSafeLocalMigrationRoots(dataDir);
  if (!allowAny && !safeRoots.some((root) => isWithinSafeRoot(resolved, root))) {
    throw forbidden('localPath 仅允许访问受信任的备份目录或临时目录');
  }
  if (!fs.existsSync(resolved)) {
    throw badRequest(`路径不存在: ${resolved}`);
  }
  const realTarget = fs.realpathSync(resolved);
  if (!allowAny) {
    const realRoots: string[] = [];
    for (const root of safeRoots) {
      try {
        if (fs.existsSync(root)) realRoots.push(fs.realpathSync(root));
      } catch {
        // ignore non-existent optional root
      }
    }
    if (!realRoots.some((root) => isWithinSafeRoot(realTarget, root))) {
      throw forbidden('localPath 符号链接越界，拒绝访问');
    }
  }
  return realTarget;
}

async function writeToStream(stream: fs.WriteStream, data: Buffer): Promise<void> {
  if (data.length === 0) return;
  if (!stream.write(data)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        stream.off('drain', onDrain);
        stream.off('error', onError);
      };
      stream.on('drain', onDrain);
      stream.on('error', onError);
    });
  }
}

/**
 * Stream a multipart/form-data file upload directly to disk without buffering the
 * full payload in RAM (bounded tail/header buffers only).
 */
async function streamMultipartFileToDisk(
  req: IncomingMessage,
  rawContentType: string,
  uploadFile: string,
  maxBytes: number,
  initialFilename: string,
): Promise<{ filename: string }> {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(rawContentType);
  const boundary = (boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? '').trim();
  if (!boundary) {
    throw badRequest('缺少 multipart boundary');
  }

  const firstMarker = Buffer.from(`--${boundary}`);
  const nextMarker = Buffer.from(`\r\n--${boundary}`);
  const headerDelim = Buffer.from('\r\n\r\n');

  type State = 'PREAMBLE' | 'HEADERS' | 'FILE_BODY' | 'SKIP_BODY' | 'DONE';
  let state: State = 'PREAMBLE';
  let tail: Buffer = Buffer.alloc(0);
  let total = 0;
  let found = false;
  let filename = initialFilename;
  let outStream: fs.WriteStream | null = null;

  const finishFileStream = async () => {
    if (!outStream) return;
    const s = outStream;
    outStream = null;
    await new Promise<void>((resolve, reject) => {
      s.end(() => resolve());
      s.on('error', reject);
    });
  };

  try {
    for await (const rawChunk of req) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      total += buf.length;
      if (total > maxBytes) {
        outStream?.destroy();
        throw new HttpError(413, '上传文件超过 512 MiB 限制，请使用服务端本地路径导入');
      }
      if (state === 'DONE' || buf.length === 0) continue;

      tail = tail.length > 0 ? Buffer.concat([tail, buf]) : buf;

      let progress = true;
      while (progress && state !== 'DONE') {
        progress = false;

        if (state === 'PREAMBLE') {
          const idx = tail.indexOf(firstMarker);
          if (idx === -1) {
            if (tail.length > firstMarker.length) {
              tail = tail.subarray(tail.length - firstMarker.length);
            }
            break;
          }
          if (tail.length < idx + firstMarker.length + 2) {
            tail = tail.subarray(idx);
            break;
          }
          const b0 = tail[idx + firstMarker.length]!;
          const b1 = tail[idx + firstMarker.length + 1]!;
          if (b0 === 0x2d && b1 === 0x2d) {
            state = 'DONE';
            tail = Buffer.alloc(0);
          } else if (b0 === 0x0d && b1 === 0x0a) {
            tail = tail.subarray(idx + firstMarker.length + 2);
            state = 'HEADERS';
            progress = true;
          } else {
            tail = tail.subarray(idx + 1);
            progress = true;
          }
          continue;
        }

        if (state === 'HEADERS') {
          const split = tail.indexOf(headerDelim);
          if (split === -1) {
            if (tail.length > MAX_MULTIPART_HEADER_BYTES) {
              throw badRequest('multipart 头部过大');
            }
            break;
          }
          const hdr = tail.subarray(0, split).toString('utf8');
          tail = tail.subarray(split + headerDelim.length);
          const isTargetPart =
            !found &&
            /content-disposition:[^\r\n]*\b(?:filename=|name="(?:file|bundle|data)")/i.test(hdr);
          if (isTargetPart) {
            const fnMatch = /filename="([^"]+)"/i.exec(hdr);
            if (fnMatch) {
              const base = path.basename(fnMatch[1]!);
              if (base && base !== '.' && base !== '..') filename = base;
            }
            outStream = fs.createWriteStream(uploadFile);
            state = 'FILE_BODY';
          } else {
            state = 'SKIP_BODY';
          }
          progress = true;
          continue;
        }

        // FILE_BODY or SKIP_BODY
        const idx = tail.indexOf(nextMarker);
        if (idx === -1) {
          if (tail.length > nextMarker.length) {
            const safeLen = tail.length - nextMarker.length;
            if (state === 'FILE_BODY' && outStream) {
              await writeToStream(outStream, tail.subarray(0, safeLen));
            }
            tail = tail.subarray(safeLen);
          }
          break;
        }
        if (tail.length < idx + nextMarker.length + 2) {
          if (idx > 0) {
            if (state === 'FILE_BODY' && outStream) {
              await writeToStream(outStream, tail.subarray(0, idx));
            }
            tail = tail.subarray(idx);
          }
          break;
        }
        const b0 = tail[idx + nextMarker.length]!;
        const b1 = tail[idx + nextMarker.length + 1]!;
        if ((b0 === 0x2d && b1 === 0x2d) || (b0 === 0x0d && b1 === 0x0a)) {
          if (state === 'FILE_BODY' && outStream) {
            await writeToStream(outStream, tail.subarray(0, idx));
            await finishFileStream();
            found = true;
          }
          tail = tail.subarray(idx + nextMarker.length + 2);
          state = b0 === 0x2d ? 'DONE' : 'HEADERS';
          if (state === 'DONE') tail = Buffer.alloc(0);
          progress = true;
        } else {
          if (state === 'FILE_BODY' && outStream) {
            await writeToStream(outStream, tail.subarray(0, idx + 1));
          }
          tail = tail.subarray(idx + 1);
          progress = true;
        }
      }
    }

    if (!found) {
      outStream?.destroy();
      throw badRequest('表单中未找到备份文件');
    }
    return { filename };
  } catch (err) {
    outStream?.destroy();
    throw err;
  }
}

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
        allowLocalhost: body.allowLocalhost !== false,
        allowPrivate: false,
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
        allowLocalhost: body.allowLocalhost !== false,
        allowPrivate: false,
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
        const resolved = resolveSafeLocalMigrationPath(String(body.localPath ?? ''), deps.db.dataDir);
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
        if (contentType.startsWith('multipart/form-data')) {
          const parsed = await streamMultipartFileToDisk(
            req,
            String(req.headers['content-type'] ?? ''),
            uploadFile,
            MAX_ARCHIVE_UPLOAD_BYTES,
            uploadedFilename,
          );
          uploadedFilename = parsed.filename;
        } else {
          let total = 0;
          const outStream = fs.createWriteStream(uploadFile);
          try {
            for await (const chunk of req) {
              const buf = chunk as Buffer;
              total += buf.length;
              if (total > MAX_ARCHIVE_UPLOAD_BYTES) {
                outStream.destroy();
                throw new HttpError(413, '上传文件超过 512 MiB 限制，请使用服务端本地路径导入');
              }
              await writeToStream(outStream, buf);
            }
            await new Promise<void>((resolve, reject) => {
              outStream.end(() => resolve());
              outStream.on('error', reject);
            });
          } catch (err) {
            outStream.destroy();
            throw err;
          }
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
      const curExt = deps.db.getMemoryConfigPublic().externalProvider;
      const effectiveAllowLocalhost =
        typeof extRaw?.allowLocalhost === 'boolean' ? extRaw.allowLocalhost : curExt.allowLocalhost;
      const effectiveAllowPrivateNetworks =
        typeof extRaw?.allowPrivateNetworks === 'boolean' ? extRaw.allowPrivateNetworks : curExt.allowPrivateNetworks;
      if (extRaw?.baseUrl && typeof extRaw.baseUrl === 'string' && extRaw.baseUrl.trim()) {
        try {
          assertSafeEndpointUrlSync(extRaw.baseUrl.trim(), effectiveAllowLocalhost, effectiveAllowPrivateNetworks);
        } catch (err) {
          throw badRequest(
            err instanceof Error ? `invalid external memory provider baseUrl: ${err.message}` : 'invalid external memory provider baseUrl',
          );
        }
      }
      const mcpToolsRaw = extRaw?.mcpTools && typeof extRaw.mcpTools === 'object'
        ? (extRaw.mcpTools as Record<string, unknown>)
        : undefined;
      const customEpRaw = extRaw?.customEndpoints && typeof extRaw.customEndpoints === 'object'
        ? (extRaw.customEndpoints as Record<string, unknown>)
        : undefined;
      if (customEpRaw) {
        for (const key of ['health', 'prefetch', 'recall', 'retain', 'forget', 'syncTurn'] as const) {
          const rawVal = customEpRaw[key];
          if (typeof rawVal !== 'string') continue;
          const ep = rawVal.trim();
          if (!ep) continue;
          if (ep.startsWith('//')) {
            throw badRequest(`invalid external memory provider customEndpoints.${key}`);
          }
          if (ep.includes('://') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ep)) {
            try {
              assertSafeEndpointUrlSync(ep, effectiveAllowLocalhost, effectiveAllowPrivateNetworks);
            } catch (err) {
              throw badRequest(
                err instanceof Error
                  ? `invalid external memory provider customEndpoints.${key}: ${err.message}`
                  : `invalid external memory provider customEndpoints.${key}`,
              );
            }
          } else {
            if (/[\s\x00-\x1f\x7f]/.test(ep)) {
              throw badRequest(`invalid external memory provider customEndpoints.${key}`);
            }
            try {
              const parsedRel = new URL(ep.startsWith('/') ? ep : `/${ep}`, 'https://placeholder.invalid');
              if (parsedRel.hostname !== 'placeholder.invalid') {
                throw new Error('host override');
              }
            } catch {
              throw badRequest(`invalid external memory provider customEndpoints.${key}`);
            }
          }
        }
      }
      const assertFiniteOptionalNumber = (val: unknown, field: string): number | undefined => {
        if (val === undefined) return undefined;
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          throw badRequest(`${field} must be a finite number`);
        }
        return val;
      };
      const minNewTurns = assertFiniteOptionalNumber(body.minNewTurns, 'minNewTurns');
      const idleSeconds = assertFiniteOptionalNumber(body.idleSeconds, 'idleSeconds');
      const dreamIdleMinutes = assertFiniteOptionalNumber(body.dreamIdleMinutes, 'dreamIdleMinutes');
      const dreamIntervalHours = assertFiniteOptionalNumber(body.dreamIntervalHours, 'dreamIntervalHours');
      const dreamMinNewItems = assertFiniteOptionalNumber(body.dreamMinNewItems, 'dreamMinNewItems');
      const agentBudgetChars = assertFiniteOptionalNumber(body.agentBudgetChars, 'agentBudgetChars');
      const userBudgetChars = assertFiniteOptionalNumber(body.userBudgetChars, 'userBudgetChars');
      const promptBudgetChars = assertFiniteOptionalNumber(body.promptBudgetChars, 'promptBudgetChars');
      const timeoutMs = assertFiniteOptionalNumber(extRaw?.timeoutMs, 'externalProvider.timeoutMs');
      const retainTimeoutMs = assertFiniteOptionalNumber(extRaw?.retainTimeoutMs, 'externalProvider.retainTimeoutMs');
      const prefetchTimeoutMs = assertFiniteOptionalNumber(extRaw?.prefetchTimeoutMs, 'externalProvider.prefetchTimeoutMs');
      const saved = deps.db.saveMemoryConfig({
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.fallbackToChatModel === 'boolean' ? { fallbackToChatModel: body.fallbackToChatModel } : {}),
        ...(typeof body.extractFromCron === 'boolean' ? { extractFromCron: body.extractFromCron } : {}),
        ...(typeof body.extractFromGroupChat === 'boolean' ? { extractFromGroupChat: body.extractFromGroupChat } : {}),
        ...(minNewTurns !== undefined ? { minNewTurns } : {}),
        ...(idleSeconds !== undefined ? { idleSeconds } : {}),
        ...(typeof body.preCompactionFlush === 'boolean' ? { preCompactionFlush: body.preCompactionFlush } : {}),
        ...(typeof body.autoDreamEnabled === 'boolean' ? { autoDreamEnabled: body.autoDreamEnabled } : {}),
        ...(dreamIdleMinutes !== undefined ? { dreamIdleMinutes } : {}),
        ...(dreamIntervalHours !== undefined ? { dreamIntervalHours } : {}),
        ...(dreamMinNewItems !== undefined ? { dreamMinNewItems } : {}),
        ...(typeof body.writeGuardEnabled === 'boolean' ? { writeGuardEnabled: body.writeGuardEnabled } : {}),
        ...(agentBudgetChars !== undefined ? { agentBudgetChars } : {}),
        ...(userBudgetChars !== undefined ? { userBudgetChars } : {}),
        ...(promptBudgetChars !== undefined ? { promptBudgetChars } : {}),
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
                ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                ...(retainTimeoutMs !== undefined ? { retainTimeoutMs } : {}),
                ...(typeof extRaw.allowLocalhost === 'boolean' ? { allowLocalhost: extRaw.allowLocalhost } : {}),
                ...(typeof extRaw.allowPrivateNetworks === 'boolean' ? { allowPrivateNetworks: extRaw.allowPrivateNetworks } : {}),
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
                ...(prefetchTimeoutMs !== undefined ? { prefetchTimeoutMs } : {}),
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
        retainTimeoutMs: typeof body.retainTimeoutMs === 'number' ? body.retainTimeoutMs : saved.retainTimeoutMs,
        allowLocalhost: typeof body.allowLocalhost === 'boolean' ? body.allowLocalhost : saved.allowLocalhost,
        allowPrivateNetworks:
          typeof body.allowPrivateNetworks === 'boolean' ? body.allowPrivateNetworks : saved.allowPrivateNetworks,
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
