import type { NotificationItem } from '@rokbot/protocol';

/**
 * Tolerantly parses `/notifications/events` SSE frames from both native Host and Legacy Host.
 * Handles null optional fields, numeric `createdAt`/`createdAtMs`, and missing `type`.
 */
export function parseTolerantNotificationItem(
  raw: unknown,
  eventName?: string,
): NotificationItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id =
    typeof obj.id === 'string' && obj.id.trim()
      ? obj.id.trim()
      : typeof obj.messageId === 'string' && obj.messageId.trim()
        ? obj.messageId.trim()
        : `notif-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const rawType = typeof obj.type === 'string' && obj.type.trim() ? obj.type.trim() : '';
  const type = rawType || (eventName && eventName.trim() ? eventName.trim() : 'notification');

  const rawTs = obj.createdAt ?? obj.createdAtMs ?? obj.timestampMs;
  let createdAt: string;
  if (typeof rawTs === 'string' && rawTs.trim()) {
    createdAt = rawTs.trim();
  } else if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    const ms = rawTs < 1e12 ? rawTs * 1000 : rawTs;
    createdAt = new Date(ms).toISOString();
  } else {
    createdAt = new Date().toISOString();
  }

  const title =
    typeof obj.title === 'string'
      ? obj.title
      : typeof obj.agentName === 'string'
        ? obj.agentName
        : 'RokBot';
  const body =
    typeof obj.body === 'string'
      ? obj.body
      : typeof obj.message === 'string'
        ? obj.message
        : typeof obj.text === 'string'
          ? obj.text
          : '';
  const agentId = typeof obj.agentId === 'string' && obj.agentId.trim() ? obj.agentId.trim() : undefined;
  const deepLink = typeof obj.deepLink === 'string' && obj.deepLink.trim() ? obj.deepLink.trim() : undefined;

  return {
    ...obj,
    id,
    type,
    title,
    body,
    createdAt,
    read: Boolean(obj.read ?? obj.isRead ?? false),
    ...(agentId ? { agentId } : { agentId: undefined }),
    ...(deepLink ? { deepLink } : { deepLink: undefined }),
  } as NotificationItem;
}
