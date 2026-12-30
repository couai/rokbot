import { createHash, createSign } from 'node:crypto';
import { dispatchHuawei } from './harmony-push.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { DeviceRow, HostDatabase } from '../storage/db.js';
import { validateWebhookTargetUrl } from '../kernel/webhooks.js';
import { assertSafeFetchUrl, type DnsLookupFn } from '../util/ssrf.js';
import {
  buildApnsLiveActivityPayload,
  type LiveActivityApnsPayloadOptions,
} from './live-activity.js';

/**
 * Cleanroom Push Transport Dispatcher.
 *
 * Supports APNs (ES256 JWT), FCM v1, Bark, Pushover, ntfy, and custom Webhook
 * transports with strict SSRF validation on custom target URLs and clean
 * dry-run / unconfigured status reporting.
 */

export type PushProviderKind = 'apns' | 'fcm' | 'unifiedpush' | 'bark' | 'pushover' | 'ntfy' | 'webhook' | 'sse' | 'none' | 'huawei';

export interface PushPayload {
  title: string;
  body: string;
  deepLink?: string;
  agentId?: string;
  notificationId?: string;
  type?: string;
  priority?: 'normal' | 'high';
  sound?: string;
  playSound?: boolean;
}

const DEFAULT_PUSH_SOUND_SLUG = 'ping-1-open-blip';
const DEFAULT_APNS_BUNDLE_ID = 'dev.rokbot.app';
const PUSH_FETCH_TIMEOUT_MS = 10_000;
const APNS_JWT_TTL_MS = 45 * 60_000;
const MAX_APNS_JWT_CACHE_ENTRIES = 32;
const VALID_PUSH_SOUND_SLUGS = new Set([
  'ping-1-open-blip',
  'ping-2-tick',
  'ping-3-double-tick',
  'ping-4-chime-a',
  'ping-5-chime-b',
  'none',
]);

function normalizePushSoundSlug(raw?: string): string {
  if (!raw || typeof raw !== 'string') return DEFAULT_PUSH_SOUND_SLUG;
  const slug = raw.trim().toLowerCase().replace(/_/g, '-');
  if (VALID_PUSH_SOUND_SLUGS.has(slug)) return slug;
  return DEFAULT_PUSH_SOUND_SLUG;
}

export interface PushDispatchResult {
  provider: PushProviderKind;
  delivered: boolean;
  configured: boolean;
  statusCode?: number;
  error?: string;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeNtfyTitleHeader(raw: string): string {
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return '';
  if (/^[\x20-\x7e]+$/.test(cleaned)) return cleaned;
  return `=?UTF-8?B?${Buffer.from(cleaned, 'utf8').toString('base64')}?=`;
}

function buildApnsJwt(keyId: string, teamId: string, privateKeyPem: string, nowMs = Date.now()): string {
  const header = base64Url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const payload = base64Url(JSON.stringify({ iss: teamId, iat: Math.floor(nowMs / 1000) }));
  const signingInput = `${header}.${payload}`;
  const signer = createSign('SHA256');
  signer.update(signingInput);
  const sig = signer.sign({ key: privateKeyPem, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${base64Url(sig)}`;
}

export class PushDispatcher {
  private readonly apnsJwtCache = new Map<string, { token: string; issuedAtMs: number }>();
  private readonly recentHarmonyPush = new Map<string, number>();

  constructor(
    private readonly db: HostDatabase,
    private readonly fetchImpl: FetchLike = globalThis.fetch as FetchLike,
    private readonly lookupFn?: DnsLookupFn,
    private readonly nowFn: () => number = () => Date.now(),
    private readonly harmonyDeviceForeground?: (deviceId: string) => boolean,
  ) {}

  private getApnsJwt(keyId: string, teamId: string, privateKeyPem: string): string {
    const nowMs = this.nowFn();
    const keyFingerprint = createHash('sha256').update(privateKeyPem).digest('hex').slice(0, 16);
    const cacheKey = `${teamId}:${keyId}:${keyFingerprint}`;
    const cached = this.apnsJwtCache.get(cacheKey);
    if (cached && nowMs - cached.issuedAtMs < APNS_JWT_TTL_MS) {
      return cached.token;
    }
    const token = buildApnsJwt(keyId, teamId, privateKeyPem, nowMs);
    if (this.apnsJwtCache.size >= MAX_APNS_JWT_CACHE_ENTRIES && !this.apnsJwtCache.has(cacheKey)) {
      const oldestKey = this.apnsJwtCache.keys().next().value;
      if (oldestKey !== undefined) this.apnsJwtCache.delete(oldestKey);
    }
    this.apnsJwtCache.set(cacheKey, { token, issuedAtMs: nowMs });
    return token;
  }

  async dispatchToDeviceConfig(
    pushConfig: Record<string, unknown> | undefined,
    msg: PushPayload,
  ): Promise<PushDispatchResult> {
    const provider = String(pushConfig?.provider ?? 'sse') as PushProviderKind;
    if (!pushConfig || provider === 'none' || provider === 'sse') {
      return { provider, delivered: false, configured: provider === 'sse' };
    }
    if (provider === 'huawei') return dispatchHuawei(this.db, this.fetchImpl, pushConfig.huaweiToken, msg);

    if (provider === 'webhook' || provider === 'bark' || provider === 'ntfy') {
      const providerUrl =
        provider === 'bark'
          ? pushConfig.barkUrl
          : provider === 'ntfy'
            ? pushConfig.ntfyUrl
            : pushConfig.webhookUrl;
      const targetUrl =
        [pushConfig.url, providerUrl, pushConfig.serverUrl]
          .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
          ?.trim() ?? '';
      if (!targetUrl) {
        return { provider, delivered: false, configured: false, error: `missing ${provider} url` };
      }
      try {
        await assertSafeFetchUrl(targetUrl, false, this.lookupFn);
      } catch (err) {
        return {
          provider,
          delivered: false,
          configured: false,
          error: err instanceof Error ? err.message : 'blocked push URL',
        };
      }
      const urlCheck = validateWebhookTargetUrl(targetUrl);
      if (!urlCheck.ok) {
        return { provider, delivered: false, configured: false, error: urlCheck.reason };
      }
      try {
        const ntfyTitle = provider === 'ntfy' ? encodeNtfyTitleHeader(msg.title) : '';
        const resp = await this.fetchImpl(targetUrl, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
          headers: {
            'Content-Type': provider === 'ntfy' ? 'text/plain; charset=utf-8' : 'application/json',
            ...(provider === 'ntfy' && ntfyTitle ? { Title: ntfyTitle } : {}),
          },
          body:
            provider === 'ntfy'
              ? msg.body
              : JSON.stringify({
                  title: msg.title,
                  body: msg.body,
                  ...(provider === 'bark' ? { group: 'RokBot' } : {}),
                  deepLink: msg.deepLink ?? '',
                  agentId: msg.agentId ?? '',
                }),
        });
        return { provider, delivered: resp.ok, configured: true, statusCode: resp.status };
      } catch (err) {
        return {
          provider,
          delivered: false,
          configured: true,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (provider === 'pushover') {
      const userKey = String(pushConfig.userKey ?? '').trim();
      const apiToken = String(pushConfig.apiToken ?? '').trim();
      if (!userKey || !apiToken) {
        return { provider, delivered: false, configured: false, error: 'missing pushover userKey/apiToken' };
      }
      try {
        const resp = await this.fetchImpl('https://api.pushover.net/1/messages.json', {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: apiToken, user: userKey, title: msg.title, message: msg.body }),
        });
        return { provider, delivered: resp.ok, configured: true, statusCode: resp.status };
      } catch (err) {
        return { provider, delivered: false, configured: true, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (provider === 'apns') {
      const deviceToken = String(pushConfig.deviceToken ?? '').trim();
      const keyId = String(pushConfig.keyId ?? '').trim() || (process.env.ROKBOT_APNS_KEY_ID ?? '').trim();
      const teamId = String(pushConfig.teamId ?? '').trim() || (process.env.ROKBOT_APNS_TEAM_ID ?? '').trim();
      const privateKey = String(pushConfig.privateKey ?? '').trim() || (process.env.ROKBOT_APNS_PRIVATE_KEY ?? '').trim();
      const topic = String(pushConfig.topic ?? '').trim() || (process.env.ROKBOT_APNS_BUNDLE_ID ?? '').trim() || DEFAULT_APNS_BUNDLE_ID;
      if (!deviceToken || !keyId || !teamId || !privateKey) {
        return { provider, delivered: false, configured: false, error: 'APNs credentials not configured' };
      }
      try {
        const jwt = this.getApnsJwt(keyId, teamId, privateKey);
        const host = pushConfig.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
        const soundSlug = normalizePushSoundSlug(msg.sound);
        const muted = msg.playSound === false || soundSlug === 'none';
        const aps = muted
          ? { alert: { title: msg.title, body: msg.body } }
          : { alert: { title: msg.title, body: msg.body }, sound: `${soundSlug}.wav` };
        const apnsPriority = msg.priority === 'normal' ? '5' : '10';
        const resp = await this.fetchImpl(`${host}/3/device/${encodeURIComponent(deviceToken)}`, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
          headers: {
            authorization: `bearer ${jwt}`,
            'apns-push-type': 'alert',
            'apns-topic': topic,
            'apns-priority': apnsPriority,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ aps }),
        });
        return { provider, delivered: resp.ok, configured: true, statusCode: resp.status };
      } catch (err) {
        return { provider, delivered: false, configured: true, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (provider === 'fcm') {
      const deviceToken = String(pushConfig.deviceToken ?? pushConfig.fcmToken ?? '').trim();
      const projectId = String(pushConfig.projectId ?? '').trim() || (process.env.ROKBOT_FCM_PROJECT_ID ?? '').trim();
      const accessToken = String(pushConfig.accessToken ?? '').trim();
      if (!deviceToken || !projectId || !accessToken) {
        return { provider, delivered: false, configured: false, error: 'FCM v1 credentials not configured' };
      }
      try {
        const soundSlug = normalizePushSoundSlug(msg.sound);
        const muted = msg.playSound === false || soundSlug === 'none';
        const soundUnderscored = soundSlug.replace(/-/g, '_');
        const channelId = muted ? 'messages_v3_silent' : `messages_v3_${soundUnderscored}`;
        const resp = await this.fetchImpl(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: {
              token: deviceToken,
              notification: { title: msg.title, body: msg.body },
              android: {
                notification: {
                  channel_id: channelId,
                  ...(muted ? {} : { sound: soundUnderscored }),
                },
              },
              data: msg.deepLink ? { deepLink: msg.deepLink } : undefined,
            },
          }),
        });
        return { provider, delivered: resp.ok, configured: true, statusCode: resp.status };
      } catch (err) {
        return { provider, delivered: false, configured: true, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (provider === 'unifiedpush') {
      const endpoint = String(pushConfig.endpoint ?? pushConfig.webhookUrl ?? pushConfig.url ?? '').trim();
      if (!endpoint) {
        return { provider, delivered: false, configured: false, error: 'missing unifiedpush endpoint' };
      }
      try {
        await assertSafeFetchUrl(endpoint, false, this.lookupFn);
      } catch (err) {
        return {
          provider,
          delivered: false,
          configured: false,
          error: err instanceof Error ? err.message : 'blocked unifiedpush URL',
        };
      }
      const urlCheck = validateWebhookTargetUrl(endpoint);
      if (!urlCheck.ok) {
        return { provider, delivered: false, configured: false, error: urlCheck.reason };
      }
      try {
        const resp = await this.fetchImpl(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: msg.notificationId ?? '',
            notificationId: msg.notificationId ?? '',
            type: msg.type ?? 'reply',
            agentId: msg.agentId ?? '',
            title: msg.title,
            body: msg.body,
            deepLink: msg.deepLink ?? '',
          }),
        });
        return { provider, delivered: resp.ok, configured: true, statusCode: resp.status };
      } catch (err) {
        return { provider, delivered: false, configured: true, error: err instanceof Error ? err.message : String(err) };
      }
    }

    return { provider, delivered: false, configured: false };
  }

  async dispatchApnsLiveActivity(
    config: {
      token: string;
      topic?: string;
      keyId?: string;
      teamId?: string;
      privateKey?: string;
      sandbox?: boolean;
      priority?: 5 | 10;
    },
    opts: LiveActivityApnsPayloadOptions,
  ): Promise<PushDispatchResult> {
    const token = config.token.trim();
    const keyId = (config.keyId ?? process.env.ROKBOT_APNS_KEY_ID ?? '').trim();
    const teamId = (config.teamId ?? process.env.ROKBOT_APNS_TEAM_ID ?? '').trim();
    const privateKey = (config.privateKey ?? process.env.ROKBOT_APNS_PRIVATE_KEY ?? '').trim();
    const baseBundle = (config.topic ?? process.env.ROKBOT_APNS_BUNDLE_ID ?? DEFAULT_APNS_BUNDLE_ID).trim();
    const liveTopic = baseBundle.endsWith('.push-type.liveactivity')
      ? baseBundle
      : `${baseBundle}.push-type.liveactivity`;
    if (!token || !keyId || !teamId || !privateKey) {
      return { provider: 'apns', delivered: false, configured: false, error: 'APNs Live Activity credentials not configured' };
    }
    try {
      const jwt = this.getApnsJwt(keyId, teamId, privateKey);
      const host = config.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
      const body = buildApnsLiveActivityPayload(opts);
      const priority =
        config.priority ??
        (opts.event !== 'update' ||
        opts.snapshot.phase === 'waiting_approval' ||
        opts.snapshot.phase === 'done' ||
        opts.snapshot.phase === 'error'
          ? 10
          : 5);
      const resp = await this.fetchImpl(`${host}/3/device/${encodeURIComponent(token)}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
        headers: {
          authorization: `bearer ${jwt}`,
          'apns-push-type': 'liveactivity',
          'apns-topic': liveTopic,
          'apns-priority': String(priority),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      return { provider: 'apns', delivered: resp.ok, configured: true, statusCode: resp.status };
    } catch (err) {
      return {
        provider: 'apns',
        delivered: false,
        configured: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async dispatchToUserDevices(
    userId: string,
    msg: PushPayload | ((device: DeviceRow) => PushPayload),
    opts?: { skipForegroundDevices?: boolean },
  ): Promise<PushDispatchResult[]> {
    const devices = this.db.listDevices(userId).filter((dev) => {
      if (dev.revokedAtMs != null || !dev.pushCapable) return false;
      if (opts?.skipForegroundDevices && this.harmonyDeviceForeground?.(dev.id)) return false;
      const prov = String(dev.pushConfig?.provider ?? 'none');
      return prov !== 'none' && prov !== 'sse';
    });
    if (devices.length === 0) return [];
    const stored =
      typeof this.db.getJsonScope === 'function'
        ? this.db.getJsonScope<Record<string, unknown>>(`notif_settings:${userId}`, {})
        : {};
    const defaultSound = typeof stored.sound === 'string' ? stored.sound : undefined;
    const defaultPlaySound = typeof stored.playSound === 'boolean' ? stored.playSound : undefined;
    const settled = await Promise.allSettled(
      devices.map((dev) => {
        const rawMsg = typeof msg === 'function' ? msg(dev) : msg;
        if (dev.pushConfig?.provider === 'huawei') {
          const now = this.nowFn();
          for (const [key, expiry] of this.recentHarmonyPush) {
            if (expiry <= now) this.recentHarmonyPush.delete(key);
          }
          const key = JSON.stringify([dev.id, rawMsg.notificationId ?? [rawMsg.agentId, rawMsg.type, rawMsg.title, rawMsg.body]]);
          if (this.harmonyDeviceForeground?.(dev.id) || this.recentHarmonyPush.has(key)) {
            return { provider: 'huawei' as const, delivered: false, configured: true };
          }
          this.recentHarmonyPush.set(key, now + 20_000);
          return this.dispatchToDeviceConfig(dev.pushConfig, rawMsg).then((result) => {
            if (!result.delivered) this.recentHarmonyPush.delete(key);
            return result;
          });
        }
        const resolvedMsg: PushPayload = {
          ...rawMsg,
          sound: rawMsg.sound ?? defaultSound,
          playSound: rawMsg.playSound ?? defaultPlaySound,
        };
        return this.dispatchToDeviceConfig(dev.pushConfig as Record<string, unknown>, resolvedMsg);
      }),
    );
    return settled.map((res, idx) =>
      res.status === 'fulfilled'
        ? res.value
        : {
            provider: String(devices[idx]?.pushConfig?.provider ?? 'none') as PushProviderKind,
            delivered: false,
            configured: true,
            error: res.reason instanceof Error ? res.reason.message : String(res.reason),
          },
    );
  }
}
