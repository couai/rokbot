import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { badRequest, notFound, optStr, str } from '../../util/http.js';
import type { RpcCall } from './context.js';

export function clearDraft({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  deps.db.setJsonScope(`draft:${auth.user.id}:${agentId}`, {
    agentId,
    text: '',
    replyTo: null,
    updatedAtMs: Date.now(),
  });
  return null;
}

export function setDraft({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const text = optStr(args, 'text', method) ?? '';
  if (Buffer.byteLength(text, 'utf8') > 64 * 1024) {
    throw badRequest(`${method}: draft text exceeds 64 KB`);
  }
  let replyTo: string | null = null;
  if (args.replyTo !== undefined && args.replyTo !== null) {
    if (typeof args.replyTo !== 'string') {
      throw badRequest(`${method}: replyTo must be a string or null`);
    }
    const trimmed = args.replyTo.trim();
    replyTo = trimmed ? trimmed.slice(0, 256) : null;
  }
  const draft = { agentId, text, replyTo, updatedAtMs: Date.now() };
  deps.db.setJsonScope(`draft:${auth.user.id}:${agentId}`, draft);
  return { ok: true, draft };
}

export function getDraft({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  const draft = deps.db.getJsonScope<{ text?: string; replyTo?: string | null; updatedAtMs?: number }>(
    `draft:${auth.user.id}:${agentId}`,
    { text: '', replyTo: null, updatedAtMs: 0 },
  );
  return {
    ok: true,
    agentId,
    text: draft.text ?? '',
    replyTo: draft.replyTo ?? null,
    updatedAtMs: draft.updatedAtMs ?? 0,
  };
}

export function reactToMessage({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  const entryId = optStr(args, 'entryId', method) ?? str(args, 'messageId', method, { min: 1 });
  const emoji = optStr(args, 'emoji', method) ?? str(args, 'reaction', method, { min: 1, max: 32 });
  if (emoji.length < 1 || emoji.length > 32) throw badRequest(`${method}: args.emoji: invalid`);
  const action = optStr(args, 'action', method) ?? 'toggle';
  if (!['toggle', 'add', 'remove'].includes(action)) {
    throw badRequest(`${method}: args.action: must be toggle|add|remove`);
  }
  const rec = deps.auth.assertAgentAccess(auth, agentId);
  const entry = deps.db.getTranscriptEntry(agentId, entryId);
  if (!entry) throw notFound(`entry not found: ${entryId}`);
  const reactions: Record<string, string[]> = {};
  const prev = (entry as { reactions?: unknown }).reactions;
  if (prev && typeof prev === 'object') {
    for (const [k, v] of Object.entries(prev as Record<string, unknown>)) {
      if (Array.isArray(v)) reactions[k] = [...new Set(v.filter((x): x is string => typeof x === 'string'))];
    }
  }
  const users = reactions[emoji] ?? [];
  const has = users.includes(auth.user.id);
  const reacted = action === 'toggle' ? !has : action === 'add';
  const next = users.filter((u) => u !== auth.user.id);
  if (reacted) next.push(auth.user.id);
  if (next.length > 0) reactions[emoji] = next;
  else delete reactions[emoji];
  const updated = deps.db.updateTranscriptEntry(agentId, { ...entry, reactions } as TolerantTranscriptEntry);
  deps.bus.publish(
    'transcript',
    { type: 'updated', agentId, activeAgentId: agentId, entry: updated },
    { ownerUserId: rec.ownerUserId, agentId },
  );
  return {
    ok: true,
    agentId,
    entryId,
    emoji,
    reacted,
    reactions: (updated as { reactions?: Record<string, string[]> }).reactions ?? {},
  };
}

export function voteFeedback({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  const entryId = optStr(args, 'entryId', method) ?? str(args, 'messageId', method, { min: 1 });
  const vote = args.vote;
  if (vote !== null && vote !== 'up' && vote !== 'down') {
    throw badRequest(`${method}: args.vote: must be 'up'|'down'|null`);
  }
  const rec = deps.auth.assertAgentAccess(auth, agentId);
  const entry = deps.db.getTranscriptEntry(agentId, entryId);
  if (!entry) throw notFound(`entry not found: ${entryId}`);
  const current = (entry as { feedback?: 'up' | 'down' | null }).feedback ?? null;
  const nextVote: 'up' | 'down' | null = vote === current ? null : vote;
  const updated = deps.db.updateTranscriptEntry(agentId, { ...entry, feedback: nextVote } as TolerantTranscriptEntry);
  deps.bus.publish(
    'transcript',
    { type: 'updated', agentId, activeAgentId: agentId, entry: updated },
    { ownerUserId: rec.ownerUserId, agentId },
  );
  return { ok: true, agentId, entryId, vote: nextVote };
}
