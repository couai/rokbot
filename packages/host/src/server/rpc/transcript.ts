import type { IncomingMessage } from 'node:http';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { AuthContext } from '../../auth/service.js';
import { forbidden, optNum, optStr, str } from '../../util/http.js';
import type { RpcCall } from './context.js';

function isMobileClient(req: IncomingMessage, auth: AuthContext): boolean {
  const plat = auth.device?.platform ?? '';
  if (plat === 'ios' || plat === 'android' || plat === 'harmonyos' || auth.device?.clientKind === 'harmonyos') {
    return true;
  }
  const hdr = String(req.headers['x-rokbot-client'] ?? '').toLowerCase();
  return hdr.includes('ios') || hdr.includes('android');
}

function buildConversationOutline(entries: TolerantTranscriptEntry[]) {
  const items: { entryId: string; title: string; timestampMs: number }[] = [];
  for (const e of entries) {
    if (e.kind === 'message' && (e as { role?: string }).role === 'user') {
      const content = String((e as { content?: string }).content ?? '').trim();
      if (content && e.id) {
        items.push({ entryId: e.id, title: content.slice(0, 80), timestampMs: e.timestampMs ?? 0 });
      }
    }
  }
  return items;
}

export function getTranscriptTail({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  if (optStr(args, 'viewAsUserId', method)?.trim()) {
    throw forbidden(`${method}: cross-tenant bot inspection is disabled to protect user privacy`);
  }
  const rec = deps.auth.assertAgentAccess(auth, id);
  const beforeSeq = optNum(args, 'beforeSeq', method);
  const limit = optNum(args, 'limit', method) ?? 500;
  if (method === 'openAgentTail') {
    deps.db.setActiveAgent(id);
    const updated = deps.db.updateAgentFields(id, {
      lastViewedAtMs: Math.max(Date.now(), rec.lastActivityAtMs ?? 0),
      hasUnread: false,
      unreadCount: 0,
    });
    if (updated) {
      const readAct = deps.db.markAgentActivityRead(auth.user.id, id);
      if (readAct > 0) {
        deps.bus.publish(
          'activity-inbox',
          { action: 'updated', agentId: id },
          { ownerUserId: auth.user.id, agentId: id },
        );
      }
      deps.bus.publish(
        'agent-upserted',
        { activeAgentId: id, agent: deps.db.toAgentSummary(updated, slim) },
        { ownerUserId: updated.ownerUserId, agentId: id },
      );
    }
  }
  return deps.db.getTranscriptTail(id, beforeSeq, limit);
}

export function getAgentTranscript({ deps, method, args, auth }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const beforeSeq = optNum(args, 'beforeSeq', method);
  const limit = optNum(args, 'limit', method) ?? 500;
  const res = deps.db.getTranscriptTail(id, beforeSeq, limit);
  return { entries: res.entries, nextBeforeSeq: res.nextBeforeSeq ?? null, cloudAgentPeerIds: [] };
}

export function getTranscriptWindow({ deps, method, args, auth, req, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  if (optStr(args, 'viewAsUserId', method)?.trim()) {
    throw forbidden(`${method}: cross-tenant bot inspection is disabled to protect user privacy`);
  }
  deps.auth.assertAgentAccess(auth, id);
  const beforeSeq = optNum(args, 'beforeSeq', method);
  const cap = isMobileClient(req, auth) ? 80 : 120;
  const reqLimit = optNum(args, 'limit', method);
  const limit = reqLimit ? Math.min(cap, reqLimit) : cap;
  if (method === 'openAgentWindowed') {
    const rec = deps.db.getAgentRecord(id);
    deps.db.setActiveAgent(id);
    const updated = deps.db.updateAgentFields(id, {
      lastViewedAtMs: Math.max(Date.now(), rec?.lastActivityAtMs ?? 0),
      hasUnread: false,
      unreadCount: 0,
    });
    if (updated) {
      const readAct = deps.db.markAgentActivityRead(auth.user.id, id);
      if (readAct > 0) {
        deps.bus.publish(
          'activity-inbox',
          { action: 'updated', agentId: id },
          { ownerUserId: auth.user.id, agentId: id },
        );
      }
      deps.bus.publish(
        'agent-upserted',
        { activeAgentId: id, agent: deps.db.toAgentSummary(updated, slim) },
        { ownerUserId: updated.ownerUserId, agentId: id },
      );
    }
  }
  const res = deps.db.getTranscriptWindowForDisplay(id, beforeSeq, limit);
  const threadCounts: Record<string, number> = {};
  for (const e of res.entries) {
    if (typeof e.replyTo === 'string' && e.replyTo.length > 0) {
      threadCounts[e.replyTo] = (threadCounts[e.replyTo] ?? 0) + 1;
    }
  }
  return { ...res, threadCounts };
}

export function getAgentThread({ deps, method, args, auth }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  const entryId = str(args, 'entryId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const all = deps.db.getTranscriptTail(id, undefined, 500).entries;
  const entries = all.filter((e) => e.id === entryId || e.replyTo === entryId);
  return { entries };
}

export function getAgentExchange({ deps, method, args, auth }: RpcCall): unknown {
  const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
  const peerAgentId = str(args, 'peerAgentId', method, { min: 1 });
  const limit = optNum(args, 'limit', method) ?? 100;
  deps.auth.assertAgentAccess(auth, id);
  deps.auth.assertAgentAccess(auth, peerAgentId);
  const entries = deps.db.getAgentExchange(id, peerAgentId, limit);
  return { ok: true, agentId: id, peerAgentId, entries };
}

export function getConversationOutline({ deps, method, args, auth }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const all = deps.db.getTranscriptTail(id, undefined, 500).entries;
  return { items: buildConversationOutline(all) };
}
