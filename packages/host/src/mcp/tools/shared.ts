import { uuid } from '../../util/ids.js';
import type { BuiltinMcpToolDeps } from './deps.js';

export function clip(text: string, maxChars: number): string {
  const s = text.trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function publishNotificationRow(
  deps: BuiltinMcpToolDeps,
  opts: {
    userId: string;
    agentId: string;
    title: string;
    body: string;
    deepLink?: string;
    kind?: string;
    payload?: Record<string, unknown>;
  },
): { id: string; deepLink: string } {
  const now = Date.now();
  const id = `mcp-notif-${uuid().slice(0, 12)}`;
  const createdAt = new Date(now).toISOString();
  const deepLink = opts.deepLink?.trim() || `rokbot-local://agent/${encodeURIComponent(opts.agentId)}`;
  try {
    deps.db.db
      .prepare(
        `INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms)
         VALUES (?, ?, ?, 'mcp', ?, ?, ?, ?, ?)`,
      )
      .run(id, opts.userId, opts.agentId, opts.title, opts.body, deepLink, createdAt, now);
  } catch {
    // ignore schema variation
  }
  try {
    deps.db.db
      .prepare(
        `INSERT INTO activity_inbox (id, user_id, agent_id, kind, title, body, status, payload_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 'unread', ?, ?, ?)`,
      )
      .run(
        `act-${id}`,
        opts.userId,
        opts.agentId,
        opts.kind ?? 'mcp-event',
        opts.title,
        opts.body,
        JSON.stringify(opts.payload ?? { source: 'mcp' }),
        now,
        now,
      );
  } catch {
    // ignore schema variation
  }
  const notif = {
    id,
    type: 'mcp',
    agentId: opts.agentId,
    title: opts.title,
    body: opts.body,
    deepLink,
    createdAt,
    read: false,
  };
  deps.bus.publishNotification(opts.userId, notif);
  if (deps.push) {
    void deps.push.dispatchToUserDevices(opts.userId, notif).catch(() => {});
  }
  return { id, deepLink };
}

export function appendMcpNoteToChat(
  deps: BuiltinMcpToolDeps,
  opts: {
    agentId: string;
    ownerUserId: string;
    content: string;
    title?: string;
    handoffId?: string;
    clientName?: string;
    markUnread?: boolean;
  },
): string {
  const entry = deps.db.appendTranscriptEntry(opts.agentId, {
    kind: 'send-message',
    id: `mcp-${uuid().slice(0, 12)}`,
    author: opts.clientName || 'MCP',
    message: {
      type: 'markdown',
      ...(opts.title ? { title: opts.title } : {}),
      content: opts.content,
      source: 'mcp',
      ...(opts.handoffId ? { handoffId: opts.handoffId } : {}),
    },
    timestampMs: Date.now(),
  });
  deps.bus.publish(
    'transcript',
    { type: 'appended', agentId: opts.agentId, entry },
    { ownerUserId: opts.ownerUserId, agentId: opts.agentId },
  );
  const rec = deps.db.getAgentRecord(opts.agentId);
  if (rec) {
    const updated = deps.db.updateAgentFields(opts.agentId, {
      lastActivityAtMs: Date.now(),
      ...(opts.markUnread
        ? { hasUnread: true, unreadCount: (rec.unreadCount ?? 0) + 1 }
        : {}),
    });
    if (updated) {
      deps.bus.publish(
        'agent-upserted',
        { activeAgentId: opts.agentId, agent: deps.db.toAgentSummary(updated, false) },
        { ownerUserId: updated.ownerUserId, agentId: updated.id },
      );
    }
  }
  return String(entry.id);
}
