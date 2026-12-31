import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FetchLike } from '../../kernel/providers/types.js';
import { badRequest, forbidden, HttpError } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import {
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseBuffer,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../../util/ssrf.js';
import { emptyBundle, isPlainObject, type LegacyAgentEntry, type LegacyHostMigrationBundle } from './bundle.js';
import { normalizeModelRoutingObject } from './model-routing.js';
import { parseLegacyBundleJson } from './read-json.js';

const REMOTE_FETCH_TIMEOUT_MS = 30_000;
const MAX_SMALL_JSON_BYTES = 16 * 1024 * 1024;
const MAX_FULL_EXPORT_JSON_BYTES = 128 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const MAX_ERROR_TEXT_BYTES = 16 * 1024;
const ALWAYS_BLOCKED_METADATA_IPS = new Set(['100.100.100.200']);

async function resolveAndPinRemoteHostUrl(
  rawUrl: string,
  opts: { allowLocalhost: boolean; allowPrivate: boolean; lookupFn?: DnsLookupFn },
): Promise<{ baseUrl: string; addresses: Awaited<ReturnType<typeof assertSafeFetchAddresses>>['addresses'] }> {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest('旧版 Host 地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('旧版 Host 地址仅支持 http:// 或 https://');
  }
  if (parsed.username || parsed.password) {
    throw badRequest('旧版 Host 地址不能包含内嵌账号密码');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (ALWAYS_BLOCKED_METADATA_IPS.has(hostname)) {
    throw forbidden('禁止访问云元数据地址');
  }
  let safe: Awaited<ReturnType<typeof assertSafeFetchAddresses>>;
  try {
    safe = await assertSafeFetchAddresses(trimmed, opts.allowLocalhost, opts.lookupFn, opts.allowPrivate);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/SSRF blocked|Unable to resolve/i.test(msg)) {
      throw forbidden(msg);
    }
    throw badRequest(msg);
  }
  for (const entry of safe.addresses) {
    if (ALWAYS_BLOCKED_METADATA_IPS.has(entry.address)) {
      throw forbidden(`SSRF blocked metadata address: ${entry.address}`);
    }
  }
  return {
    baseUrl: `${safe.url.origin}${safe.url.pathname}`.replace(/\/+$/, ''),
    addresses: safe.addresses,
  };
}

function createSafeRemoteFetch(
  baseFetch: FetchLike,
): FetchLike {
  return async (input, init = {}) => {
    const timeoutSignal = AbortSignal.timeout(REMOTE_FETCH_TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    const res = await baseFetch(input, { ...init, redirect: 'error', signal });
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => {});
      throw new HttpError(502, `unexpected redirect (HTTP ${res.status})`);
    }
    return res;
  };
}

async function readBoundedJsonObject(
  res: Response,
  maxBytes: number,
  label: string,
): Promise<Record<string, unknown>> {
  const { text } = await readBoundedResponseText(res, maxBytes, { throwOnExceed: true, label });
  return JSON.parse(text) as Record<string, unknown>;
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
  allowLocalhost?: boolean;
  allowPrivate?: boolean;
  lookupFn?: DnsLookupFn;
  fetchImpl?: FetchLike;
}): Promise<{ bundle: LegacyHostMigrationBundle; tempDirs: string[] }> {
  const { baseUrl, addresses } = await resolveAndPinRemoteHostUrl(opts.baseUrl, {
    allowLocalhost: opts.allowLocalhost ?? true,
    allowPrivate: opts.allowPrivate ?? false,
    lookupFn: opts.lookupFn,
  });
  const fetchFn = createSafeRemoteFetch(opts.fetchImpl ?? (createPinnedFetch(addresses) as FetchLike));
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
    const errText = (await readBoundedResponseText(loginRes, MAX_ERROR_TEXT_BYTES).catch(() => ({ text: '' }))).text;
    throw new HttpError(
      loginRes.status === 401 ? 401 : 502,
      `登录旧版 Host 失败 (${loginRes.status}): ${errText.slice(0, 200)}`,
    );
  }
  cookieHeader = extractSetCookieHeader(loginRes);
  void loginRes.body?.cancel().catch(() => {});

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
      const expJson = await readBoundedJsonObject(expRes, MAX_FULL_EXPORT_JSON_BYTES, 'Legacy host export');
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
                const { buffer: buf } = await readBoundedResponseBuffer(attRes, MAX_ATTACHMENT_BYTES, {
                  throwOnExceed: true,
                  label: `Attachment ${att.name}`,
                });
                const safeName = path.basename(att.name).replace(/[/\\]/g, '_');
                if (!safeName || safeName === '.' || safeName === '..') continue;
                const safeAgentDir = path.join(dlDir, ag.id.replace(/[^A-Za-z0-9._-]/g, '_'));
                fs.mkdirSync(safeAgentDir, { recursive: true });
                const outFile = path.join(safeAgentDir, safeName);
                fs.writeFileSync(outFile, buf);
                att.localPath = outFile;
                downloadedAny = true;
              } else {
                void attRes.body?.cancel().catch(() => {});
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
      const errText = (await readBoundedResponseText(expRes, MAX_ERROR_TEXT_BYTES).catch(() => ({ text: '' }))).text;
      throw new HttpError(
        expRes.status === 401 ? 401 : 502,
        `旧版 Host 导出失败 (${expRes.status}): ${errText.slice(0, 200)}`,
      );
    }
    void expRes.body?.cancel().catch(() => {});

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
        if (!r.ok) {
          void r.body?.cancel().catch(() => {});
          return null;
        }
        const j = (await readBoundedJsonObject(r, MAX_SMALL_JSON_BYTES, urlPath)) as unknown;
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
        const pairData = await readBoundedJsonObject(pairRes, MAX_SMALL_JSON_BYTES, '/connect/pair');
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
              if (!r.ok) {
                void r.body?.cancel().catch(() => {});
                return null;
              }
              const j = (await readBoundedJsonObject(r, MAX_SMALL_JSON_BYTES, `/api/${rpcName}`)) as unknown;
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
                  const { buffer: buf, truncated } = await readBoundedResponseBuffer(avRes, MAX_AVATAR_BYTES, {
                    throwOnExceed: false,
                  });
                  if (!truncated && buf.length > 0 && buf.length <= MAX_AVATAR_BYTES) {
                    entry.avatarImage = {
                      mimeType: avRes.headers.get('content-type') || 'image/png',
                      base64: buf.toString('base64'),
                    };
                  }
                } else {
                  void avRes.body?.cancel().catch(() => {});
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
      })
        .then((r) => r.body?.cancel().catch(() => {}))
        .catch(() => {});
    }
    await fetchFn(`${baseUrl}/admin/api/logout`, {
      method: 'POST',
      headers: adminHeaders({ 'Content-Type': 'application/json' }),
      body: '{}',
    })
      .then((r) => r.body?.cancel().catch(() => {}))
      .catch(() => {});
  }
}
