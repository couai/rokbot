import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { truncateUtf16Safe } from '../util/text-safe.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import { formatCardAssistantPrompt } from './widget-selection.js';

export const MAX_REPLY_CONTEXT_EXCERPT_CHARS = 500;
export const UNAVAILABLE_REPLY_CONTEXT = '[引用: 原消息已删除或不可用]';

function extractAttachmentLabel(att: Record<string, unknown>): string {
  const fileName =
    typeof att.fileName === 'string' && att.fileName.trim()
      ? att.fileName.trim()
      : typeof att.file_name === 'string' && att.file_name.trim()
        ? att.file_name.trim()
        : typeof att.name === 'string' && att.name.trim()
          ? att.name.trim()
          : '';
  if (fileName) return fileName;

  const rawPath =
    typeof att.path === 'string' && att.path.trim()
      ? att.path.trim()
      : typeof att.file_path === 'string' && att.file_path.trim()
        ? att.file_path.trim()
        : typeof att.filePath === 'string' && att.filePath.trim()
          ? att.filePath.trim()
          : '';
  if (rawPath) {
    const base = path.basename(rawPath);
    if (base) return base;
  }

  const kind = typeof att.kind === 'string' && att.kind.trim() ? att.kind.trim() : '';
  const mime =
    typeof att.mimeType === 'string' && att.mimeType.trim()
      ? att.mimeType.trim()
      : typeof att.mime_type === 'string' && att.mime_type.trim()
        ? att.mime_type.trim()
        : '';
  return kind || mime || 'file';
}

function collectAttachmentLabelsFromRecord(rec: Record<string, unknown>): {
  labels: string[];
  transcripts: string[];
} {
  const labels: string[] = [];
  const transcripts: string[] = [];
  const seenLabels = new Set<string>();
  const pushLabel = (label: string) => {
    const clean = label.trim();
    if (!clean || seenLabels.has(clean)) return;
    seenLabels.add(clean);
    labels.push(clean);
  };

  for (const field of ['attachments', 'files', 'media', 'images', 'selectedImages'] as const) {
    const list = rec[field];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const att = item as Record<string, unknown>;
      if (typeof att.transcript === 'string' && att.transcript.trim()) {
        transcripts.push(att.transcript.trim());
      }
      pushLabel(extractAttachmentLabel(att));
    }
  }

  if (Array.isArray(rec.attachmentPaths)) {
    for (const raw of rec.attachmentPaths) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const base = path.basename(raw.trim());
      if (base) pushLabel(base);
    }
  }

  return { labels, transcripts };
}

function normalizeInlineText(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

function resolveBatchSiblings(
  db: HostDatabase,
  conversationAgentId: string,
  target: TolerantTranscriptEntry,
): TolerantTranscriptEntry[] {
  const rec = target as { clientNonce?: unknown; batchId?: unknown };
  const clientNonce = typeof rec.clientNonce === 'string' && rec.clientNonce.trim() ? rec.clientNonce.trim() : '';
  const batchId = typeof rec.batchId === 'string' && rec.batchId.trim() ? rec.batchId.trim() : '';
  if (!clientNonce && !batchId) return [];

  try {
    const rows = clientNonce
      ? (db.db
          .prepare(
            'SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND client_nonce = ? AND branched = 0 ORDER BY seq',
          )
          .all(conversationAgentId, clientNonce) as Array<{ payload_json: string }>)
      : (db.db
          .prepare(
            'SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND batch_id = ? AND branched = 0 ORDER BY seq',
          )
          .all(conversationAgentId, batchId) as Array<{ payload_json: string }>);
    const siblings: TolerantTranscriptEntry[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload_json) as TolerantTranscriptEntry;
        if (parsed && !(parsed as { branched?: boolean }).branched) {
          if (batchId && (parsed as { batchId?: string }).batchId && (parsed as { batchId?: string }).batchId !== batchId) {
            continue;
          }
          siblings.push(parsed);
        }
      } catch {
        // ignore malformed row
      }
    }
    return siblings;
  } catch {
    return [];
  }
}

function resolveSenderLabel(target: TolerantTranscriptEntry): string {
  if (target.kind === 'user-attachment') return 'user';
  if (target.kind === 'message') {
    const m = target as {
      role?: string;
      fromAgent?: { id?: string; name?: string };
      author?: { id?: string; name?: string };
      senderName?: string;
    };
    if (m.fromAgent) {
      const peerName = m.fromAgent.name?.trim() || m.fromAgent.id?.trim() || 'peer agent';
      return `${peerName} (agent)`;
    }
    if (m.role === 'user') return 'user';
    const authorName = m.author?.name?.trim() || m.senderName?.trim();
    return authorName ? `${authorName} (assistant)` : 'assistant';
  }
  if (target.kind === 'send-message' || target.kind === 'render-card' || target.kind === 'voice-call' || target.kind === 'agent-message') {
    const rec = target as { author?: { name?: string }; senderName?: string };
    const authorName = rec.author?.name?.trim() || rec.senderName?.trim();
    return authorName ? `${authorName} (assistant)` : 'assistant';
  }
  return 'message';
}

export function collectUserEntryDetails(
  db: HostDatabase,
  conversationAgentId: string,
  target: TolerantTranscriptEntry,
): { text: string; labels: string[]; transcripts: string[]; replyTo?: string } {
  const labels: string[] = [];
  const transcripts: string[] = [];
  const seenLabels = new Set<string>();
  const addLabel = (l: string) => {
    const clean = l.trim();
    if (!clean || seenLabels.has(clean)) return;
    seenLabels.add(clean);
    labels.push(clean);
  };

  let text = '';
  let replyTo =
    typeof (target as { replyTo?: unknown }).replyTo === 'string' &&
    (target as { replyTo: string }).replyTo.trim()
      ? (target as { replyTo: string }).replyTo.trim()
      : undefined;

  if (target.kind === 'message') {
    const m = target as {
      role?: string;
      content?: unknown;
      caption?: unknown;
      message?: Record<string, unknown>;
    } & Record<string, unknown>;
    const rawText =
      typeof m.content === 'string' && m.content
        ? m.content
        : typeof m.caption === 'string' && m.caption
          ? m.caption
          : typeof m.message?.content === 'string'
            ? m.message.content
            : '';
    text = rawText;

    const inlineAtts = collectAttachmentLabelsFromRecord(m);
    for (const l of inlineAtts.labels) addLabel(l);
    transcripts.push(...inlineAtts.transcripts);
    if (m.message) {
      const msgAtts = collectAttachmentLabelsFromRecord(m.message);
      for (const l of msgAtts.labels) addLabel(l);
      transcripts.push(...msgAtts.transcripts);
    }

    for (const sib of resolveBatchSiblings(db, conversationAgentId, target)) {
      if (sib.kind !== 'user-attachment') continue;
      const att = sib as Record<string, unknown>;
      addLabel(extractAttachmentLabel(att));
      if (typeof att.transcript === 'string' && att.transcript.trim()) {
        transcripts.push(att.transcript.trim());
      }
      if (!replyTo && typeof (sib as { replyTo?: unknown }).replyTo === 'string' && (sib as { replyTo: string }).replyTo.trim()) {
        replyTo = (sib as { replyTo: string }).replyTo.trim();
      }
    }
  } else if (target.kind === 'user-attachment') {
    const att = target as Record<string, unknown>;
    addLabel(extractAttachmentLabel(att));
    if (typeof att.transcript === 'string' && att.transcript.trim()) {
      transcripts.push(att.transcript.trim());
    }
    text =
      typeof att.content === 'string' && att.content.trim()
        ? att.content
        : typeof att.caption === 'string' && att.caption.trim()
          ? att.caption
          : '';
    for (const sib of resolveBatchSiblings(db, conversationAgentId, target)) {
      if (sib.id === target.id) continue;
      if (sib.kind === 'user-attachment') {
        const sibAtt = sib as Record<string, unknown>;
        addLabel(extractAttachmentLabel(sibAtt));
        if (typeof sibAtt.transcript === 'string' && sibAtt.transcript.trim()) {
          transcripts.push(sibAtt.transcript.trim());
        }
      } else if (sib.kind === 'message' && (sib as { role?: string }).role === 'user' && !normalizeInlineText(text)) {
        const sibContent = (sib as { content?: unknown }).content;
        if (typeof sibContent === 'string' && sibContent.trim()) {
          text = sibContent;
        }
      }
      if (!replyTo && typeof (sib as { replyTo?: unknown }).replyTo === 'string' && (sib as { replyTo: string }).replyTo.trim()) {
        replyTo = (sib as { replyTo: string }).replyTo.trim();
      }
    }
  }

  return { text, labels, transcripts: [...new Set(transcripts.filter(Boolean))], replyTo };
}

function extractEntrySummary(
  db: HostDatabase,
  conversationAgentId: string,
  target: TolerantTranscriptEntry,
): string {
  const labels: string[] = [];
  const transcripts: string[] = [];
  const seenLabels = new Set<string>();
  const addLabel = (l: string) => {
    const clean = l.trim();
    if (!clean || seenLabels.has(clean)) return;
    seenLabels.add(clean);
    labels.push(clean);
  };

  let text = '';

  if (target.kind === 'message') {
    const m = target as {
      role?: string;
      content?: unknown;
      caption?: unknown;
      message?: Record<string, unknown>;
    } & Record<string, unknown>;
    const rawText =
      typeof m.content === 'string' && m.content
        ? m.content
        : typeof m.caption === 'string' && m.caption
          ? m.caption
          : typeof m.message?.content === 'string'
            ? m.message.content
            : '';
    text = m.role === 'assistant' ? stripThinkTagBlocks(rawText) : rawText;

    const inlineAtts = collectAttachmentLabelsFromRecord(m);
    for (const l of inlineAtts.labels) addLabel(l);
    transcripts.push(...inlineAtts.transcripts);
    if (m.message) {
      const msgAtts = collectAttachmentLabelsFromRecord(m.message);
      for (const l of msgAtts.labels) addLabel(l);
      transcripts.push(...msgAtts.transcripts);
    }

    if (m.role === 'user' && (labels.length === 0 || !normalizeInlineText(text))) {
      for (const sib of resolveBatchSiblings(db, conversationAgentId, target)) {
        if (sib.kind !== 'user-attachment') continue;
        const att = sib as Record<string, unknown>;
        addLabel(extractAttachmentLabel(att));
        if (typeof att.transcript === 'string' && att.transcript.trim()) {
          transcripts.push(att.transcript.trim());
        }
      }
    }
  } else if (target.kind === 'user-attachment') {
    const att = target as Record<string, unknown>;
    addLabel(extractAttachmentLabel(att));
    if (typeof att.transcript === 'string' && att.transcript.trim()) {
      transcripts.push(att.transcript.trim());
    }
    const ownText =
      typeof att.content === 'string' && att.content.trim()
        ? att.content
        : typeof att.caption === 'string' && att.caption.trim()
          ? att.caption
          : '';
    text = ownText;
    for (const sib of resolveBatchSiblings(db, conversationAgentId, target)) {
      if (sib.id === target.id) continue;
      if (sib.kind === 'user-attachment') {
        const sibAtt = sib as Record<string, unknown>;
        addLabel(extractAttachmentLabel(sibAtt));
        if (typeof sibAtt.transcript === 'string' && sibAtt.transcript.trim()) {
          transcripts.push(sibAtt.transcript.trim());
        }
      } else if (sib.kind === 'message' && (sib as { role?: string }).role === 'user' && !normalizeInlineText(text)) {
        const sibContent = (sib as { content?: unknown }).content;
        if (typeof sibContent === 'string' && sibContent.trim()) {
          text = sibContent;
        }
      }
    }
  } else if (target.kind === 'send-message') {
    const sm = target as {
      message?: {
        type?: string;
        content?: unknown;
        text?: unknown;
        title?: unknown;
        caption?: unknown;
        summary?: unknown;
        widget?: Record<string, unknown>;
        form?: Record<string, unknown>;
      } & Record<string, unknown>;
    };
    const msg = sm.message;
    if (msg?.type === 'widget' || msg?.type === 'user-form') {
      const card =
        msg.type === 'widget'
          ? (msg.widget ?? (msg as Record<string, unknown>))
          : (msg.form ?? (msg as Record<string, unknown>));
      text = formatCardAssistantPrompt(card);
    } else if (msg?.type === 'voice-call-receipt') {
      text = String(msg.summary ?? msg.content ?? '[Voice call]');
    } else if (msg) {
      const raw =
        typeof msg.content === 'string' && msg.content.trim()
          ? msg.content
          : typeof msg.text === 'string' && msg.text.trim()
            ? msg.text
            : typeof msg.title === 'string' && msg.title.trim()
              ? msg.title
              : typeof msg.caption === 'string' && msg.caption.trim()
                ? msg.caption
                : '';
      text = stripThinkTagBlocks(raw);
      const msgAtts = collectAttachmentLabelsFromRecord(msg);
      for (const l of msgAtts.labels) addLabel(l);
      transcripts.push(...msgAtts.transcripts);
    }
  } else if (target.kind === 'agent-message') {
    const am = target as { content?: unknown; message?: { content?: unknown; text?: unknown } };
    const raw =
      typeof am.message?.content === 'string'
        ? am.message.content
        : typeof am.message?.text === 'string'
          ? am.message.text
          : typeof am.content === 'string'
            ? am.content
            : '';
    text = stripThinkTagBlocks(raw);
  } else if (target.kind === 'render-card') {
    const rc = target as { title?: unknown; summary?: unknown; subtitle?: unknown };
    text = String(rc.title ?? rc.summary ?? rc.subtitle ?? '[Card]');
  } else if (target.kind === 'voice-call') {
    const vc = target as { summary?: unknown; durationMs?: number };
    text =
      typeof vc.summary === 'string' && vc.summary.trim()
        ? vc.summary
        : `[Voice call (${Math.round((vc.durationMs ?? 0) / 1000)}s)]`;
  }

  const normalizedText = normalizeInlineText(text);
  const uniqueTranscripts = [...new Set(transcripts.map(normalizeInlineText).filter(Boolean))];

  let summary = normalizedText;
  if (!summary && uniqueTranscripts.length > 0) {
    summary = `[语音消息: ${uniqueTranscripts.join(' ')}]`;
  } else if (uniqueTranscripts.length > 0) {
    summary = `${summary} [语音转写: ${uniqueTranscripts.join(' ')}]`;
  }
  if (labels.length > 0) {
    const attPart = `[附件: ${labels.join(', ')}]`;
    summary = summary ? `${summary} ${attPart}` : attPart;
  }
  if (!summary) {
    summary = '[空消息]';
  }

  if (summary.length > MAX_REPLY_CONTEXT_EXCERPT_CHARS) {
    return `${truncateUtf16Safe(summary, MAX_REPLY_CONTEXT_EXCERPT_CHARS - 1).trimEnd()}…`;
  }
  return summary;
}

/**
 * Formats a deterministic, prompt-cache-safe quote-reply context block for a transcript entry.
 */
export function formatReplyToContext(
  db: HostDatabase,
  conversationAgentId: string,
  replyToId: string,
  opts?: {
    entryById?: ReadonlyMap<string, TolerantTranscriptEntry>;
    currentEntryId?: string;
  },
): string {
  const id = replyToId.trim();
  if (!id || id === opts?.currentEntryId) {
    return UNAVAILABLE_REPLY_CONTEXT;
  }
  const target = opts?.entryById?.get(id) ?? db.getTranscriptEntry(conversationAgentId, id);
  if (!target || Boolean((target as { branched?: boolean }).branched)) {
    return UNAVAILABLE_REPLY_CONTEXT;
  }
  const senderLabel = resolveSenderLabel(target);
  const excerpt = extractEntrySummary(db, conversationAgentId, target);
  return `[引用 ${senderLabel}: ${excerpt}]`;
}
