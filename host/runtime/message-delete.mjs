import { withBackgroundSessionLease } from './local-harness-bridge.mjs';

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ENTRY_ID_RE = /^[^\x00\r\n]{1,128}$/;

const NON_MESSAGE_KINDS = new Set([
  'request-id',
  'tool-call',
  'tool-result',
  'reasoning',
  'thinking',
  'status',
  'context-compaction',
  'memory-extraction',
  'introduction-pending',
  'runner-event',
  'turn-started',
  'turn-ended',
]);

function normalizeText(raw) {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
}

function extractCardOrMediaSummary(msg) {
  if (!msg || typeof msg !== 'object') return '';
  for (const field of ['content', 'text', 'title', 'caption', 'summary', 'description', 'fileName', 'filename']) {
    const val = normalizeText(msg[field]);
    if (val) return val;
  }
  const type = normalizeText(msg.type).toLowerCase();
  if (type === 'image') return '[图片]';
  if (type === 'audio' || type === 'voice') return '[语音]';
  if (type === 'file' || type === 'attachment') return '[附件]';
  return type ? `[${type}]` : '';
}

/**
 * Extracts a user-facing summary for a deletable transcript bubble, or null for internal entries.
 */
export function extractMessageSummary(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  if (!id) return null;
  const kind = typeof entry.kind === 'string' ? entry.kind.trim() : '';
  if (!kind || NON_MESSAGE_KINDS.has(kind)) return null;

  let role = '';
  let text = '';
  let senderName = typeof entry.senderName === 'string' ? entry.senderName.trim() : '';

  if (kind === 'message') {
    if (entry.role !== 'user' && entry.role !== 'assistant' && entry.role !== 'system') return null;
    if (entry.role === 'system') return null;
    role = entry.role;
    text = normalizeText(entry.content) || extractCardOrMediaSummary(entry.message);
  } else if (kind === 'send-message') {
    role = 'assistant';
    text = extractCardOrMediaSummary(entry.message) || normalizeText(entry.content);
  } else if (kind === 'agent-message') {
    role = entry.role === 'user' ? 'user' : 'assistant';
    text = normalizeText(entry.content) || extractCardOrMediaSummary(entry.message);
  } else if (kind === 'user-attachment') {
    role = 'user';
    const name = normalizeText(entry.file_name || entry.fileName || entry.filename);
    text = name ? `[附件] ${name}` : '[附件]';
  } else {
    return null;
  }

  if (!text) text = '[消息]';
  if (text.length > 500) text = text.slice(0, 500);

  const timestampMs = Number.isFinite(entry.timestampMs)
    ? entry.timestampMs
    : (Number.isFinite(entry.createdAtMs) ? entry.createdAtMs : 0);

  return {
    id,
    kind,
    role,
    text,
    timestampMs,
    ...(senderName ? { senderName } : {}),
  };
}

function validateAgent(agentId) {
  const clean = typeof agentId === 'string' ? agentId.trim() : '';
  if (!clean || !AGENT_ID_RE.test(clean)) {
    const err = new Error('Bot ID 无效');
    err.statusCode = 400;
    throw err;
  }
  return clean;
}

function normalizeEntryIds(rawIds) {
  if (!Array.isArray(rawIds)) {
    const err = new Error('消息 ID 列表无效');
    err.statusCode = 400;
    throw err;
  }
  const seen = new Set();
  const ids = [];
  for (const raw of rawIds) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || !ENTRY_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length > 500) break;
  }
  if (ids.length === 0 || ids.length > 500) {
    const err = new Error('请选择 1 到 500 条消息');
    err.statusCode = 400;
    throw err;
  }
  return ids;
}

async function withSessionForAgent(tm, agentId, fn) {
  const active = tm?.sessions?.activeSession;
  if (active && active.id === agentId && active.db) {
    return await fn(active, true);
  }
  return await withBackgroundSessionLease(tm.sessions, agentId, async (session) => {
    return await fn(session, tm?.sessions?.activeSession?.id === agentId);
  });
}

function isAgentRunningTurn(host, agentId) {
  const lifecycle = host?.transcript?.runLifecycle;
  if (lifecycle) {
    try {
      if (typeof lifecycle.runningAgentIds === 'function' && lifecycle.runningAgentIds()?.has?.(agentId)) {
        return true;
      }
      if (lifecycle.inFlightRunCounts?.get?.(agentId) > 0) {
        return true;
      }
    } catch {}
  }
  return false;
}

/**
 * Lists deletable message bubbles for one Bot, ordered newest-first.
 */
export async function listDeletableMessages(host, agentId, { limit = 200 } = {}) {
  const cleanAgentId = validateAgent(agentId);
  const tm = host?.transcript;
  if (!tm?.sessions) {
    return { ok: false, error: 'unavailable', agentId: cleanAgentId, messages: [] };
  }
  const parsedLimit = Number.isFinite(Number(limit)) ? Math.min(500, Math.max(1, Math.trunc(Number(limit)))) : 200;

  return await withSessionForAgent(tm, cleanAgentId, async (session) => {
    const entries = session?.db?.getTranscriptEntries?.() ?? [];
    const messages = [];
    for (let i = entries.length - 1; i >= 0 && messages.length < parsedLimit; i--) {
      const summary = extractMessageSummary(entries[i]);
      if (summary) messages.push(summary);
    }
    return { ok: true, agentId: cleanAgentId, messages };
  });
}

/**
 * Deletes specific transcript entry IDs from SQLite and broadcasts an updated snapshot.
 */
export async function deleteTranscriptMessages(host, agentId, entryIds) {
  const cleanAgentId = validateAgent(agentId);
  const ids = normalizeEntryIds(entryIds);
  const tm = host?.transcript;
  if (!tm?.sessions) {
    const err = new Error('会话服务暂不可用');
    err.statusCode = 503;
    throw err;
  }

  return await withSessionForAgent(tm, cleanAgentId, async (session, isActive) => {
    const db = session?.db;
    if (!db || typeof db.deleteTranscriptEntry !== 'function' || typeof db.getTranscriptEntries !== 'function') {
      const err = new Error('当前会话不支持删除消息');
      err.statusCode = 500;
      throw err;
    }

    const existing = new Set((db.getTranscriptEntries() ?? []).map((e) => e?.id).filter(Boolean));
    const deletedIds = [];
    for (const id of ids) {
      if (!existing.has(id)) continue;
      if (db.deleteTranscriptEntry(id)) {
        deletedIds.push(id);
      }
    }

    const entries = db.getTranscriptEntries() ?? [];
    if (isActive && typeof tm.sessions.setActiveTranscript === 'function') {
      tm.sessions.setActiveTranscript(cleanAgentId, entries);
    }
    if (deletedIds.length > 0) {
      if (!isAgentRunningTurn(host, cleanAgentId)) {
        try {
          tm.runnerRegistry?.deleteRunner?.(cleanAgentId, session);
        } catch {}
      }
      try {
        tm.roster?.emit?.({ type: 'snapshot', activeAgentId: cleanAgentId, entries });
      } catch {}
      try {
        await tm.roster?.emitAgents?.();
      } catch {}
    }

    return {
      ok: true,
      agentId: cleanAgentId,
      deletedIds,
      remainingCount: entries.length,
    };
  });
}
