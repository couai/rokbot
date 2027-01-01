import { createHmac, timingSafeEqual } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext } from '../auth/service.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { validateWebhookTargetUrl } from '../kernel/kernel.js';
import { badRequest, forbidden, notFound, readBody, readJson, sendJson } from '../util/http.js';
import { newToken, uuid } from '../util/ids.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  type DnsLookupFn,
} from '../util/ssrf.js';

const NATIVE_FETCH = globalThis.fetch;
const FEDERATION_WINDOW_MS = 5 * 60 * 1000;
const FEDERATION_REPLAY_MAX_ENTRIES = 4096;

const seenFederationReplays = new Map<string, number>();

/** Clears the in-memory federation replay cache (intended for tests). */
export function clearFederationReplayCache(): void {
  seenFederationReplays.clear();
}

function pruneFederationReplays(nowMs: number): void {
  for (const [key, expiresAtMs] of seenFederationReplays) {
    if (expiresAtMs <= nowMs) {
      seenFederationReplays.delete(key);
    } else if (seenFederationReplays.size <= FEDERATION_REPLAY_MAX_ENTRIES) {
      break;
    } else {
      seenFederationReplays.delete(key);
    }
  }
}

function markFederationRequestFresh(replayKey: string, nowMs = Date.now()): boolean {
  pruneFederationReplays(nowMs);
  const existingExp = seenFederationReplays.get(replayKey);
  if (existingExp !== undefined && existingExp > nowMs) {
    return false;
  }
  if (seenFederationReplays.size >= FEDERATION_REPLAY_MAX_ENTRIES) {
    const oldestKey = seenFederationReplays.keys().next().value;
    if (oldestKey !== undefined) {
      seenFederationReplays.delete(oldestKey);
    }
  }
  seenFederationReplays.set(replayKey, nowMs + FEDERATION_WINDOW_MS);
  return true;
}

/**
 * Cleanroom Multi-Host Federation Registry & HMAC-SHA256 Signed Relay.
 */

export interface FederationPeer {
  id: string;
  name: string;
  baseUrl: string;
  sharedSecret: string;
  enabled: boolean;
  lastPingAtMs: number | null;
  lastStatus: string | null;
  createdAtMs: number;
}

export function signFederationPayload(secret: string, ts: string, bodyText: string): string {
  return createHmac('sha256', secret).update(`${ts}.${bodyText}`).digest('hex');
}

export function verifyFederationSignature(secret: string, ts: string, bodyText: string, sig: string): boolean {
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > FEDERATION_WINDOW_MS) {
    return false;
  }
  const expected = signFederationPayload(secret, ts, bodyText);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig.trim(), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function handlePublicFederationIncoming(
  req: IncomingMessage,
  res: ServerResponse,
  db: HostDatabase,
): Promise<void> {
  const peerId = String(req.headers['x-rokbot-fed-peer'] ?? '').trim();
  const ts = String(req.headers['x-rokbot-fed-ts'] ?? '').trim();
  const sig = String(req.headers['x-rokbot-fed-sig'] ?? '').trim();
  const rawNonce = req.headers['x-rokbot-fed-nonce'];
  const nonce = (Array.isArray(rawNonce) ? rawNonce[0] ?? '' : rawNonce ?? '').trim();
  const peers = db.getJsonScope<FederationPeer[]>('federation_peers', []);
  const peer = peers.find((p) => p.id === peerId && p.enabled);
  if (!peer) throw notFound('federation peer not registered');

  const rawBuf = await readBody(req, 512 * 1024);
  const rawText = rawBuf.toString('utf8');
  if (!verifyFederationSignature(peer.sharedSecret, ts, rawText, sig)) {
    throw forbidden('invalid or expired federation HMAC signature');
  }
  const replayKey = nonce ? `${peer.id}:${nonce}:${ts}:${sig}` : `${peer.id}:${ts}:${sig}`;
  if (!markFederationRequestFresh(replayKey)) {
    throw forbidden('replayed federation request');
  }

  let body: Record<string, unknown> = {};
  try {
    body = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
  } catch {
    throw badRequest('invalid federation JSON payload');
  }

  if (body.kind === 'ping') {
    sendJson(res, 200, { ok: true, pong: true, peerId: peer.id, serverTimeMs: Date.now() });
    return;
  }

  db.recordSecurityAudit({
    eventType: 'federation_incoming',
    targetId: peer.id,
    outcome: 'allowed',
    detail: { kind: String(body.kind ?? 'relay') },
  });
  sendJson(res, 200, { ok: true, accepted: true, kind: String(body.kind ?? 'relay') });
}

async function assertSafeFederationBaseUrl(
  rawUrl: string,
  fetchImpl: FetchLike,
  lookupFn?: DnsLookupFn,
): Promise<LookupAddress[]> {
  const isCustomFetch = fetchImpl !== NATIVE_FETCH && fetchImpl !== globalThis.fetch;
  try {
    if (isCustomFetch && !lookupFn) {
      assertSafeEndpointUrlSync(rawUrl, false);
      return [];
    }
    const { addresses } = await assertSafeFetchAddresses(rawUrl, false, lookupFn);
    return addresses;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'blocked federation peer URL';
    if (/SSRF blocked/i.test(msg)) throw forbidden(msg);
    throw badRequest(msg);
  }
}

export async function handleFederationLocalRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: AuthContext,
  db: HostDatabase,
  fetchImpl: FetchLike = globalThis.fetch as FetchLike,
  lookupFn?: DnsLookupFn,
): Promise<boolean> {
  const pathname = url.pathname;
  const method = (req.method ?? 'GET').toUpperCase();

  if (pathname === '/local/federation/peers' && method === 'GET') {
    if (auth.user.role !== 'admin') throw forbidden('admin required to list federation peers');
    const peers = db.getJsonScope<FederationPeer[]>('federation_peers', []);
    sendJson(res, 200, {
      ok: true,
      peers: peers.map(({ sharedSecret: _secret, ...rest }) => ({ ...rest, hasSecret: true })),
    });
    return true;
  }

  if (pathname === '/local/federation/peers' && method === 'POST') {
    if (auth.user.role !== 'admin') throw forbidden('admin required to register federation peer');
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const name = String(body.name ?? '').trim();
    const baseUrl = String(body.baseUrl ?? '').trim().replace(/\/+$/, '');
    if (!name || !baseUrl) throw badRequest('name and baseUrl are required');
    const urlCheck = validateWebhookTargetUrl(baseUrl);
    if (!urlCheck.ok) throw badRequest(urlCheck.reason);
    await assertSafeFederationBaseUrl(baseUrl, fetchImpl, lookupFn);

    const peers = db.getJsonScope<FederationPeer[]>('federation_peers', []);
    const peer: FederationPeer = {
      id: typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `peer-${uuid().slice(0, 8)}`,
      name,
      baseUrl,
      sharedSecret: typeof body.sharedSecret === 'string' && body.sharedSecret.trim() ? body.sharedSecret.trim() : newToken(),
      enabled: body.enabled !== false,
      lastPingAtMs: null,
      lastStatus: null,
      createdAtMs: Date.now(),
    };
    peers.unshift(peer);
    db.setJsonScope('federation_peers', peers);
    sendJson(res, 201, {
      ok: true,
      peer: {
        id: peer.id,
        name: peer.name,
        baseUrl: peer.baseUrl,
        sharedSecret: peer.sharedSecret,
        enabled: peer.enabled,
      },
    });
    return true;
  }

  const pingMatch = /^\/local\/federation\/ping\/([^/]+)$/.exec(pathname);
  if (pingMatch && method === 'POST') {
    if (auth.user.role !== 'admin') throw forbidden('admin required to ping federation peer');
    const peerId = decodeURIComponent(pingMatch[1]!);
    const peers = db.getJsonScope<FederationPeer[]>('federation_peers', []);
    const peer = peers.find((p) => p.id === peerId);
    if (!peer) throw notFound(`peer not found: ${peerId}`);

    const addresses = await assertSafeFederationBaseUrl(peer.baseUrl, fetchImpl, lookupFn);
    const isCustomFetch = fetchImpl !== NATIVE_FETCH && fetchImpl !== globalThis.fetch;
    const safeFetch: FetchLike =
      !isCustomFetch && addresses.length > 0
        ? (createPinnedFetch(addresses, { defaultMethod: 'POST' }) as FetchLike)
        : fetchImpl;
    const ts = String(Date.now());
    const nonce = uuid();
    const payload = JSON.stringify({ kind: 'ping', fromPeerId: peer.id, sentAtMs: Number(ts) });
    const sig = signFederationPayload(peer.sharedSecret, ts, payload);
    const resp = await safeFetch(`${peer.baseUrl}/api/federation/incoming`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-fed-peer': peer.id,
        'x-rokbot-fed-ts': ts,
        'x-rokbot-fed-nonce': nonce,
        'x-rokbot-fed-sig': sig,
      },
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    await resp.body?.cancel?.().catch(() => {});
    if (resp.status >= 300 && resp.status < 400) {
      throw forbidden(`federation peer redirects are not allowed (HTTP ${resp.status})`);
    }
    const ok = resp.ok;
    peer.lastPingAtMs = Date.now();
    peer.lastStatus = ok ? 'ok' : `http_${resp.status}`;
    db.setJsonScope('federation_peers', peers);
    sendJson(res, ok ? 200 : 502, { ok, statusCode: resp.status, peerId: peer.id });
    return true;
  }

  const delMatch = /^\/local\/federation\/peers\/([^/]+)$/.exec(pathname);
  if (delMatch && method === 'DELETE') {
    if (auth.user.role !== 'admin') throw forbidden('admin required');
    const peerId = decodeURIComponent(delMatch[1]!);
    const peers = db.getJsonScope<FederationPeer[]>('federation_peers', []);
    db.setJsonScope('federation_peers', peers.filter((p) => p.id !== peerId));
    sendJson(res, 200, { ok: true, id: peerId });
    return true;
  }

  return false;
}
