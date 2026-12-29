import { badRequest, notFound, optBool, optNum, optStr, str } from '../../util/http.js';
import type { RpcCall } from './context.js';

export function seedConversationName({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, id);
  const tail = deps.db.getTranscriptTail(id, undefined, 10).entries;
  const firstUser = tail.find((e) => e.kind === 'message' && (e as { role?: string }).role === 'user');
  const nextName =
    firstUser && typeof (firstUser as { content?: string }).content === 'string'
      ? (firstUser as { content: string }).content.trim().slice(0, 36) || rec.name
      : rec.name;
  const updated = deps.db.updateAgentFields(id, { name: nextName })!;
  return { agent: deps.db.toAgentSummary(updated, slim) };
}

export function setAgentUnread({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, id);
  const unread = optBool(args, 'isUnread', method) ?? optBool(args, 'unread', method);
  if (unread === undefined) throw badRequest(`${method}: args.isUnread: must be boolean`);
  const tailNewestTs = deps.db.getTranscriptTail(id, undefined, 24).entries.reduce(
    (max, e) => Math.max(max, typeof e.timestampMs === 'number' ? e.timestampMs : 0),
    0,
  );
  const safeViewedAt = Math.max(Date.now(), rec.lastActivityAtMs ?? 0, tailNewestTs);
  const updated = deps.db.updateAgentFields(id, {
    hasUnread: unread,
    unreadCount: unread ? Math.max(1, rec.unreadCount) : 0,
    ...(!unread ? { lastViewedAtMs: safeViewedAt } : {}),
  })!;
  deps.bus.publish('agent-upserted', { activeAgentId: id, agent: deps.db.toAgentSummary(updated, slim) }, { ownerUserId: updated.ownerUserId, agentId: id });
  if (!unread) {
    const readAct = deps.db.markAgentActivityRead(auth.user.id, id);
    if (readAct > 0) {
      deps.bus.publish(
        'activity-inbox',
        { action: 'updated', agentId: id },
        { ownerUserId: auth.user.id, agentId: id },
      );
    }
  }
  return null;
}

export function setAgentHiddenFromSidebar({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const hidden = optBool(args, 'isHidden', method) ?? optBool(args, 'hidden', method);
  if (hidden === undefined) throw badRequest(`${method}: args.isHidden: must be boolean`);
  const updated = deps.db.updateAgentFields(id, { isHiddenFromSidebar: hidden })!;
  deps.bus.publish('agent-upserted', { activeAgentId: id, agent: deps.db.toAgentSummary(updated, slim) }, { ownerUserId: updated.ownerUserId, agentId: id });
  return null;
}

export function setAgentNotifyOnUpdates({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const enabled = optBool(args, 'enabled', method) ?? optBool(args, 'isEnabled', method);
  if (enabled === undefined) throw badRequest(`${method}: args.enabled: must be boolean`);
  const updated = deps.db.updateAgentFields(id, { notifyOnUpdatesEnabled: enabled })!;
  deps.bus.publish(
    'agent-upserted',
    { activeAgentId: id, agent: deps.db.toAgentSummary(updated, slim) },
    { ownerUserId: updated.ownerUserId, agentId: id },
  );
  return null;
}

export function setAgentVoice({ deps, method, args, auth }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const voice = args.voice && typeof args.voice === 'object' ? (args.voice as Record<string, unknown>) : {};
  deps.db.updateAgentFields(id, { voice });
  return null;
}

export function markAgentRead({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, id);
  const tailNewestTs = deps.db.getTranscriptTail(id, undefined, 24).entries.reduce(
    (max, e) => Math.max(max, typeof e.timestampMs === 'number' ? e.timestampMs : 0),
    0,
  );
  const safeViewedAt = Math.max(Date.now(), rec.lastActivityAtMs ?? 0, tailNewestTs);
  const updated = deps.db.updateAgentFields(id, {
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: safeViewedAt,
  })!;
  deps.bus.publish(
    'agent-upserted',
    { activeAgentId: id, agent: deps.db.toAgentSummary(updated, slim) },
    { ownerUserId: updated.ownerUserId, agentId: id },
  );
  const readAct = deps.db.markAgentActivityRead(auth.user.id, id);
  if (readAct > 0) {
    deps.bus.publish(
      'activity-inbox',
      { action: 'updated', agentId: id },
      { ownerUserId: auth.user.id, agentId: id },
    );
  }
  return null;
}

export function markAgentViewed({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, id);
  const tailNewestTs = deps.db.getTranscriptTail(id, undefined, 24).entries.reduce(
    (max, e) => Math.max(max, typeof e.timestampMs === 'number' ? e.timestampMs : 0),
    0,
  );
  const safeViewedAt = Math.max(Date.now(), rec.lastActivityAtMs ?? 0, tailNewestTs);
  const updated = deps.db.updateAgentFields(id, {
    lastViewedAtMs: safeViewedAt,
    hasUnread: false,
    unreadCount: 0,
  });
  if (updated) {
    deps.bus.publish(
      'agent-upserted',
      { activeAgentId: id, agent: deps.db.toAgentSummary(updated, slim) },
      { ownerUserId: updated.ownerUserId, agentId: id },
    );
  }
  const readAct = deps.db.markAgentActivityRead(auth.user.id, id);
  if (readAct > 0) {
    deps.bus.publish(
      'activity-inbox',
      { action: 'updated', agentId: id },
      { ownerUserId: auth.user.id, agentId: id },
    );
  }
  return null;
}

export function markAllAgentsRead({ deps, auth }: RpcCall): unknown {
  const agents = deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
  const now = Date.now();
  let cleared = 0;
  const tx = deps.db.db.transaction(() => {
    for (const ag of agents) {
      const safeViewedAt = Math.max(now, ag.lastActivityAtMs ?? 0);
      const res = deps.db.db
        .prepare(
          'UPDATE agents SET has_unread = 0, unread_count = 0, last_viewed_at_ms = ?, updated_at_ms = ? WHERE id = ?',
        )
        .run(safeViewedAt, now, ag.id);
      if (ag.hasUnread || ag.unreadCount > 0 || res.changes > 0) cleared += 1;
    }
  });
  tx();
  deps.bus.publishAgentsSnapshot(auth.user.id);
  const readAct = deps.db.markActivityRead(auth.user.id);
  if (readAct > 0) {
    deps.bus.publish(
      'activity-inbox',
      { action: 'read-all' },
      { ownerUserId: auth.user.id },
    );
  }
  return { ok: true, cleared };
}

export function openAgent({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, id);
  deps.db.setActiveAgent(id);
  const updated = deps.db.updateAgentFields(id, {
    lastViewedAtMs: Math.max(Date.now(), rec.lastActivityAtMs ?? 0),
    hasUnread: false,
    unreadCount: 0,
  });
  if (updated) {
    deps.bus.publish(
      'agent-upserted',
      { activeAgentId: id, agent: deps.db.toAgentSummary(updated, slim) },
      { ownerUserId: updated.ownerUserId, agentId: id },
    );
  }
  const readAct = deps.db.markAgentActivityRead(auth.user.id, id);
  if (readAct > 0) {
    deps.bus.publish(
      'activity-inbox',
      { action: 'updated', agentId: id },
      { ownerUserId: auth.user.id, agentId: id },
    );
  }
  return null;
}

export function getActivityInbox({ deps, method, args, auth }: RpcCall): unknown {
  const status = optStr(args, 'status', method);
  const unreadOnly = optBool(args, 'unreadOnly', method);
  const agentId = optStr(args, 'agentId', method);
  if (agentId) {
    deps.auth.assertAgentAccess(auth, agentId);
  }
  const limit = optNum(args, 'limit', method);
  const items = deps.db.listActivityInbox(auth.user.id, { status, unreadOnly, agentId, limit });
  const unreadCount = deps.db.listActivityInbox(auth.user.id, { status: 'unread', limit: 200 }).length;
  return { ok: true, items, unreadCount };
}

export function markActivityRead({ deps, method, args, auth }: RpcCall): unknown {
  const itemId = optStr(args, 'id', method) ?? optStr(args, 'itemId', method);
  const updated = deps.db.markActivityRead(auth.user.id, itemId);
  if (updated > 0) {
    deps.bus.publish(
      'activity-inbox',
      { action: itemId ? 'updated' : 'read-all', ...(itemId ? { itemId } : {}) },
      { ownerUserId: auth.user.id },
    );
  }
  return { ok: true, updated };
}

export function markAllActivityInboxRead({ deps, auth }: RpcCall): unknown {
  const updated = deps.db.markActivityRead(auth.user.id);
  if (updated > 0) {
    deps.bus.publish(
      'activity-inbox',
      { action: 'read-all' },
      { ownerUserId: auth.user.id },
    );
  }
  return { ok: true, updated };
}

export function resolveActivityItem({ deps, method, args, auth }: RpcCall): unknown {
  const itemId = optStr(args, 'id', method) ?? str(args, 'itemId', method, { min: 1 });
  const resolution = optStr(args, 'resolution', method);
  const resolved = deps.db.resolveActivityItem(auth.user.id, itemId, resolution);
  if (resolved) {
    deps.bus.publish(
      'activity-inbox',
      { action: 'updated', itemId },
      { ownerUserId: auth.user.id },
    );
  }
  return { ok: resolved, resolved };
}

export function setActivityInboxState({ deps, method, args, auth }: RpcCall): unknown {
  const itemId = optStr(args, 'id', method) ?? str(args, 'itemId', method, { min: 1 });
  const rawState = optStr(args, 'state', method) ?? optStr(args, 'status', method);
  if (rawState !== 'unread' && rawState !== 'read' && rawState !== 'resolved') {
    throw badRequest(`${method}: state must be unread|read|resolved`);
  }
  const resolution = optStr(args, 'resolution', method);
  const item = deps.db.setActivityItemState(auth.user.id, itemId, rawState, resolution);
  if (!item) {
    throw notFound(`activity item not found: ${itemId}`);
  }
  deps.bus.publish(
    'activity-inbox',
    { action: 'updated', itemId: item.id, agentId: item.agentId },
    { ownerUserId: auth.user.id, ...(item.agentId ? { agentId: item.agentId } : {}) },
  );
  return { ok: true, item };
}
