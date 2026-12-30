import path from 'node:path';
import { BOT_AVATAR_STYLE_IDS, type BotAvatarStyle, type HostSettings, type LocalToolPermission, type TolerantTranscriptEntry } from '@rokbot/protocol';
import { stripThinkTagBlocks } from '../kernel/providers/think-tag-filter.js';
import { hasVisibleText, stripInvisibleChars } from '../util/silent-reply.js';
import { badRequest } from '../util/http.js';
import type { AgentRecord, SidebarSectionEntry, CanonicalTaskStatus, AgentTaskRow } from './db-types.js';

export const DEFAULT_HOST_SETTINGS: HostSettings = {
  notifications: { isEnabled: true },
  mcpCustomInstructions: {},
  mcpCustomInstructionsByServerId: {},
  mcpDisabledToolsByServerId: {},
  mcpHeldAccountScopes: [],
  mcpBoxServers: [],
  autoReviewInstructions: { isEnabled: false, allowInstructions: [], blockInstructions: [] },
  localToolPermission: 'ask',
  highRiskCommandApprovalEnabled: true,
  webauthnProxyEnabled: true,
  pinnedAgentIds: [],
  sidebarSections: [],
  collapsedSectionIds: [],
  hapticFeedbackEnabled: true,
  botColorInChatEnabled: false,
  streamingReplies: false,
  notificationSound: 'ping-1-open-blip',
  playNotificationSound: true,
  userTimeZone: 'Asia/Shanghai',
  userTimeZoneOverride: false,
  hasSeenOnboarding: true,
  publicCanvasSharingEnabled: true,
  defaultBotAvatarStyle: 'orb',
};

export const USER_SCOPED_SETTING_KEYS = new Set<string>([
  'pinnedAgentIds',
  'sidebarSections',
  'collapsedSectionIds',
  'hapticFeedbackEnabled',
  'botColorInChatEnabled',
  'streamingReplies',
  'notificationSound',
  'playNotificationSound',
  'userTimeZone',
  'userTimeZoneOverride',
  'osLocale',
  'notifications',
  'mainAgentId',
  'defaultBotAvatarStyle',
]);

export const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isLocalToolPermission(value: unknown): value is LocalToolPermission {
  return value === 'always' || value === 'ask' || value === 'never';
}

export function isValidMachinePermissionKey(key: string): boolean {
  return key.length > 0 && key.length <= 128 && !FORBIDDEN_RECORD_KEYS.has(key);
}

export function sanitizeLocalToolPermissionMap(raw: unknown): Record<string, LocalToolPermission> {
  const clean: Record<string, LocalToolPermission> = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...clean };
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const trimmed = key.trim();
    if (isValidMachinePermissionKey(trimmed) && isLocalToolPermission(value)) {
      clean[trimmed] = value;
    }
  }
  return { ...clean };
}

export function resolveLocalToolPermission(
  settings: Pick<HostSettings, 'localToolPermission' | 'localToolPermissionByMachineId'>,
  machineIds?: string | readonly (string | undefined | null)[],
): LocalToolPermission {
  const byMachine = sanitizeLocalToolPermissionMap(settings.localToolPermissionByMachineId);
  const candidates = Array.isArray(machineIds) ? machineIds : machineIds ? [machineIds] : [];
  for (const rawId of candidates) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (isValidMachinePermissionKey(id) && Object.prototype.hasOwnProperty.call(byMachine, id)) {
      const mode = byMachine[id];
      if (isLocalToolPermission(mode)) {
        return mode;
      }
    }
  }
  return isLocalToolPermission(settings.localToolPermission) ? settings.localToolPermission : 'ask';
}

export const INTERNAL_PEER_CHANNEL = 'internal-peer';

export function isInternalPeerEntry(entry: TolerantTranscriptEntry | null | undefined): boolean {
  if (!entry || typeof entry !== 'object') return false;
  return (entry as { channel?: unknown }).channel === INTERNAL_PEER_CHANNEL;
}

export const OFF_CHAT_PREFIXES = ['voice:', 'meeting:', 'meeting-request:'];

export function isChatEntry(entry: TolerantTranscriptEntry): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if ((entry as { branched?: boolean }).branched === true) return false;
  if (entry.kind === 'message') {
    if (isInternalPeerEntry(entry)) return false;
    const ch = (entry as { channel?: string }).channel;
    if (typeof ch === 'string' && OFF_CHAT_PREFIXES.some((p) => ch.startsWith(p))) return false;
    return true;
  }
  return entry.kind === 'send-message' || entry.kind === 'user-attachment';
}

export const APPROVAL_SEND_MESSAGE_TYPES = new Set([
  'auto-review-approval',
  'local-tool-permission',
  'connector-grant',
  'device-action-approval',
  'approval',
  'approval-request',
]);

export function isOffChatChannel(ch: unknown): boolean {
  return typeof ch === 'string' && (ch === 'voice' || OFF_CHAT_PREFIXES.some((p) => ch.startsWith(p)));
}

export function nonEmptyTrimmedString(v: unknown): string {
  return typeof v === 'string' && hasVisibleText(v) ? v.trim() : '';
}

export function extractBotReplyPreview(entry: TolerantTranscriptEntry): string | null {
  if (!entry || typeof entry !== 'object') return null;
  if ((entry as { branched?: boolean }).branched === true) return null;
  if (entry.kind === 'send-message') {
    const msg = (entry as { message?: Record<string, unknown> }).message ?? {};
    const msgType = typeof msg.type === 'string' ? msg.type : '';
    if (APPROVAL_SEND_MESSAGE_TYPES.has(msgType)) return null;
    const ch = (typeof msg.channel === 'string' ? msg.channel : undefined) ?? (entry as { channel?: string }).channel;
    if (msgType !== 'voice-call-receipt' && isOffChatChannel(ch)) return null;
    if (msgType === 'voice-call-receipt') {
      return (nonEmptyTrimmedString(msg.summary) || nonEmptyTrimmedString(msg.content) || '[Voice call]').slice(0, 200);
    }
    const atts = Array.isArray(msg.attachments) ? (msg.attachments as Record<string, unknown>[]) : [];
    if (msgType === 'image' || atts.length > 0) {
      const firstAtt = atts[0];
      const firstKind = firstAtt
        ? String(firstAtt.kind ?? extensionToKind(String(firstAtt.fileName ?? ''), String(firstAtt.mimeType ?? '')))
        : 'image';
      return (
        nonEmptyTrimmedString(stripThinkTagBlocks(nonEmptyTrimmedString(msg.content))) ||
        nonEmptyTrimmedString(msg.caption) ||
        nonEmptyTrimmedString(firstAtt?.transcript) ||
        `[${firstKind}]`
      ).slice(0, 200);
    }
    const text = stripThinkTagBlocks(String(msg.content ?? msg.text ?? msg.title ?? '')).trim();
    return hasVisibleText(text) ? text.slice(0, 200) : null;
  }
  if (entry.kind === 'message') {
    if (isInternalPeerEntry(entry)) return null;
    const role = (entry as { role?: string }).role;
    if (role === 'user' || role === 'system') return null;
    if ((entry as { toAgent?: unknown }).toAgent != null) return null;
    if ((entry as { fromAgent?: unknown }).fromAgent != null) return null;
    if (isOffChatChannel((entry as { channel?: string }).channel)) return null;
    const text = stripThinkTagBlocks(String((entry as { content?: string }).content ?? '')).trim();
    return hasVisibleText(text) ? text.slice(0, 200) : null;
  }
  if (entry.kind === 'agent-message') {
    const msg = (entry as { message?: Record<string, unknown> }).message;
    const text = stripThinkTagBlocks(
      String(msg?.content ?? msg?.text ?? (entry as { content?: string }).content ?? ''),
    ).trim();
    return hasVisibleText(text) ? text.slice(0, 200) : null;
  }
  if (entry.kind === 'render-card') {
    const rec = entry as { title?: unknown; summary?: unknown; subtitle?: unknown };
    return (
      nonEmptyTrimmedString(rec.title) ||
      nonEmptyTrimmedString(rec.summary) ||
      nonEmptyTrimmedString(rec.subtitle) ||
      '[Card]'
    ).slice(0, 200);
  }
  if (entry.kind === 'voice-call-receipt') {
    const rec = entry as { summary?: unknown };
    return (nonEmptyTrimmedString(rec.summary) || '[Voice call]').slice(0, 200);
  }
  return null;
}

/** Full-length visible text of a finalized bot reply for recent duplicate suppression. */
export function extractVisibleBotReplyText(entry: TolerantTranscriptEntry): string | null {
  if (!entry || typeof entry !== 'object') return null;
  if ((entry as { branched?: boolean }).branched === true) return null;
  if (entry.kind === 'send-message') {
    if ((entry as { streaming?: boolean }).streaming === true) return null;
    const msg = (entry as { message?: Record<string, unknown> }).message ?? {};
    const msgType = typeof msg.type === 'string' ? msg.type : '';
    if (
      APPROVAL_SEND_MESSAGE_TYPES.has(msgType) ||
      msgType === 'voice-call-receipt' ||
      msgType === 'widget' ||
      msgType === 'form'
    ) {
      return null;
    }
    const ch = (typeof msg.channel === 'string' ? msg.channel : undefined) ?? (entry as { channel?: string }).channel;
    if (isOffChatChannel(ch)) return null;
    const atts = Array.isArray(msg.attachments) ? (msg.attachments as Record<string, unknown>[]) : [];
    const rawContent = stripThinkTagBlocks(String(msg.content ?? msg.text ?? msg.title ?? '')).trim();
    if (hasVisibleText(rawContent)) return rawContent;
    const caption = nonEmptyTrimmedString(msg.caption);
    if (caption) return caption;
    for (const att of atts) {
      const tr = nonEmptyTrimmedString(att?.transcript);
      if (tr) return tr;
    }
    return null;
  }
  if (entry.kind === 'message') {
    const role = (entry as { role?: string }).role;
    if (role !== 'assistant') return null;
    if ((entry as { toAgent?: unknown }).toAgent != null) return null;
    if ((entry as { fromAgent?: unknown }).fromAgent != null) return null;
    if (isOffChatChannel((entry as { channel?: string }).channel)) return null;
    const text = stripThinkTagBlocks(String((entry as { content?: string }).content ?? '')).trim();
    return hasVisibleText(text) ? text : null;
  }
  return null;
}

export function isVisibleBotChatEntry(entry: TolerantTranscriptEntry): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if ((entry as { branched?: boolean }).branched === true) return false;
  if (entry.kind === 'send-message') {
    const msg = (entry as { message?: Record<string, unknown> }).message ?? {};
    const msgType = typeof msg.type === 'string' ? msg.type : '';
    const ch = (typeof msg.channel === 'string' ? msg.channel : undefined) ?? (entry as { channel?: string }).channel;
    if (msgType !== 'voice-call-receipt' && isOffChatChannel(ch)) return false;
    const atts = Array.isArray(msg.attachments) ? (msg.attachments as Record<string, unknown>[]) : [];
    if (
      APPROVAL_SEND_MESSAGE_TYPES.has(msgType) ||
      msgType === 'voice-call-receipt' ||
      msgType === 'image' ||
      msgType === 'widget' ||
      msgType === 'form' ||
      atts.length > 0
    ) {
      return true;
    }
    return hasVisibleText(stripThinkTagBlocks(String(msg.content ?? msg.text ?? msg.title ?? '')));
  }
  if (entry.kind === 'message') {
    if (isInternalPeerEntry(entry)) return false;
    const role = (entry as { role?: string }).role;
    if (role === 'user' || role === 'system') return false;
    if ((entry as { toAgent?: unknown }).toAgent != null) return false;
    if ((entry as { fromAgent?: unknown }).fromAgent != null) return false;
    if (isOffChatChannel((entry as { channel?: string }).channel)) return false;
    return hasVisibleText(stripThinkTagBlocks(String((entry as { content?: string }).content ?? '')));
  }
  return (
    entry.kind === 'agent-message' ||
    entry.kind === 'voice-call-receipt' ||
    entry.kind === 'approval' ||
    entry.kind === 'form' ||
    entry.kind === 'render-card'
  );
}

export function extensionToKind(name: string, mime?: string): string {
  const m = (mime ?? '').toLowerCase();
  const ext = path.extname(name).toLowerCase().replace(/^\./, '');
  if (m.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) return 'image';
  if (m.startsWith('video/') || ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'mpeg', 'mpg', 'ogv'].includes(ext)) return 'video';
  if (m.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac'].includes(ext)) return 'audio';
  if (ext === 'pdf' || m === 'application/pdf') return 'pdf';
  if (['md', 'markdown'].includes(ext)) return 'markdown';
  if (ext === 'csv' || ext === 'tsv') return 'table';
  if (ext === 'json') return 'json';
  if (['txt', 'log'].includes(ext) || m.startsWith('text/')) return 'text';
  if (['doc', 'docx', 'rtf', 'odt'].includes(ext)) return 'document';
  if (['zip', 'tar', 'gz', 'tgz', '7z', 'rar'].includes(ext)) return 'archive';
  return 'file';
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function sanitizeSidebarSectionTitle(raw: string): string {
  // Strip C0/C1 control characters and collapse all whitespace/newlines into a single ASCII space.
  return raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeSidebarSections(
  raw: unknown,
  opts: { strictLength?: boolean } = {},
): SidebarSectionEntry[] {
  const strictLength = opts.strictLength !== false;
  if (!Array.isArray(raw)) {
    throw badRequest('sidebarSections must be an array');
  }
  const seenIds = new Set<string>();
  const globalSeenAgents = new Set<string>();
  const result: SidebarSectionEntry[] = [];
  for (let i = 0; i < raw.length && result.length < 64; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw badRequest(`sidebarSections[${i}] must be an object`);
    }
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const rawTitle = typeof obj.title === 'string' ? obj.title : typeof obj.name === 'string' ? obj.name : '';
    if (!id || id.length > 80) {
      throw badRequest(`sidebarSections[${i}].id must be a non-empty string (<= 80 chars)`);
    }
    const sanitized = sanitizeSidebarSectionTitle(rawTitle);
    if (!sanitized) {
      if (strictLength) {
        throw badRequest(`sidebarSections[${i}].title must be a non-empty string (<= 32 chars)`);
      }
      continue;
    }
    const chars = Array.from(sanitized);
    let finalTitle = sanitized;
    if (chars.length > 32) {
      if (strictLength) {
        throw badRequest(`sidebarSections[${i}].title must be <= 32 characters`);
      }
      finalTitle = chars.slice(0, 32).join('').trim();
    }
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    if (obj.agentIds !== undefined && !Array.isArray(obj.agentIds)) {
      throw badRequest(`sidebarSections[${i}].agentIds must be an array of strings`);
    }
    const agentIds: string[] = [];
    if (Array.isArray(obj.agentIds)) {
      for (const a of obj.agentIds) {
        if (typeof a !== 'string') continue;
        const trimmed = a.trim();
        if (trimmed && !globalSeenAgents.has(trimmed)) {
          globalSeenAgents.add(trimmed);
          agentIds.push(trimmed);
        }
      }
    }
    const entry: SidebarSectionEntry = { id, title: finalTitle, name: finalTitle, agentIds };
    if (typeof obj.collapsed === 'boolean') {
      entry.collapsed = obj.collapsed;
    }
    result.push(entry);
  }
  return result;
}

export function normalizeCollapsedSectionIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw badRequest('collapsedSectionIds must be an array of strings');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 80) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length >= 128) break;
    }
  }
  return out;
}

export function normalizeAvatarStyle(raw: string | null | undefined): BotAvatarStyle {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (normalized && (BOT_AVATAR_STYLE_IDS as readonly string[]).includes(normalized)) {
    return normalized as BotAvatarStyle;
  }
  return 'orb';
}

export function normalizeTaskStatus(raw: unknown, doneHint?: boolean): CanonicalTaskStatus {
  if (raw === 'queued' || raw === 'in_progress' || raw === 'for_review' || raw === 'done' || raw === 'canceled') {
    return raw;
  }
  if (raw === 'open' || raw === 'todo' || raw === 'pending') {
    return doneHint ? 'done' : 'queued';
  }
  if (raw === 'completed') return 'done';
  if (raw === 'cancelled') return 'canceled';
  return doneHint ? 'done' : 'queued';
}

export function sanitizeTranscriptEntryForRead(entry: TolerantTranscriptEntry): TolerantTranscriptEntry {
  if (!entry || typeof entry !== 'object') return entry;
  const normalizeText = (val: string): string => {
    const cleaned = val.includes('<') ? stripThinkTagBlocks(val) : val;
    return hasVisibleText(cleaned) ? cleaned : stripInvisibleChars(cleaned).trim();
  };
  if (entry.kind === 'send-message') {
    const rec = entry as Record<string, unknown>;
    const msg = rec.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object') return entry;
    let nextMsg: Record<string, unknown> | null = null;
    for (const key of ['content', 'text'] as const) {
      const val = msg[key];
      if (typeof val === 'string') {
        const cleaned = normalizeText(val);
        if (cleaned !== val) {
          if (!nextMsg) nextMsg = { ...msg };
          nextMsg[key] = cleaned;
        }
      }
    }
    return nextMsg ? ({ ...rec, message: nextMsg } as TolerantTranscriptEntry) : entry;
  }
  if (entry.kind === 'message') {
    const rec = entry as Record<string, unknown>;
    if (rec.role !== 'assistant') return entry;
    const content = rec.content;
    if (typeof content === 'string') {
      const cleaned = normalizeText(content);
      if (cleaned !== content) return { ...rec, content: cleaned } as TolerantTranscriptEntry;
    }
    return entry;
  }
  if (entry.kind === 'agent-message') {
    const rec = entry as Record<string, unknown>;
    let nextRec: Record<string, unknown> | null = null;
    if (typeof rec.content === 'string') {
      const cleaned = normalizeText(rec.content);
      if (cleaned !== rec.content) {
        nextRec = { ...rec, content: cleaned };
      }
    }
    const msg = rec.message as Record<string, unknown> | undefined;
    if (msg && typeof msg === 'object') {
      let nextMsg: Record<string, unknown> | null = null;
      for (const key of ['content', 'text'] as const) {
        const val = msg[key];
        if (typeof val === 'string') {
          const cleaned = normalizeText(val);
          if (cleaned !== val) {
            if (!nextMsg) nextMsg = { ...msg };
            nextMsg[key] = cleaned;
          }
        }
      }
      if (nextMsg) {
        if (!nextRec) nextRec = { ...rec };
        nextRec.message = nextMsg;
      }
    }
    return (nextRec ?? entry) as TolerantTranscriptEntry;
  }
  return entry;
}

export function extractSearchableText(entry: TolerantTranscriptEntry): { text: string; role: 'user' | 'assistant' } | null {
  if (!entry || typeof entry !== 'object') return null;
  if ((entry as { branched?: boolean }).branched === true) return null;
  if (entry.kind === 'message') {
    const ch = (entry as { channel?: string }).channel;
    if (typeof ch === 'string' && OFF_CHAT_PREFIXES.some((p) => ch.startsWith(p))) return null;
    const roleRaw = (entry as { role?: string }).role;
    if (roleRaw === 'system') return null;
    const rawText = String((entry as { content?: string }).content ?? '');
    const text = roleRaw === 'assistant' ? stripThinkTagBlocks(rawText) : rawText;
    return hasVisibleText(text) ? { text, role: roleRaw === 'user' ? 'user' : 'assistant' } : null;
  }
  if (entry.kind === 'send-message') {
    const msg = (entry as { message?: Record<string, unknown> }).message;
    if (!msg || typeof msg !== 'object') return null;
    const ch = typeof msg.channel === 'string' ? msg.channel : '';
    if (ch && OFF_CHAT_PREFIXES.some((p) => ch.startsWith(p))) return null;
    const parts: string[] = [];
    for (const key of ['content', 'text', 'title', 'caption'] as const) {
      const val = msg[key];
      if (typeof val === 'string' && hasVisibleText(val)) {
        const cleaned = key === 'content' || key === 'text' ? stripThinkTagBlocks(val).trim() : val.trim();
        if (hasVisibleText(cleaned)) parts.push(cleaned);
      }
    }
    const combined = parts.join(' ').trim();
    return hasVisibleText(combined) ? { text: combined, role: 'assistant' } : null;
  }
  if (entry.kind === 'agent-message') {
    const msg = (entry as { message?: Record<string, unknown> }).message;
    const raw =
      typeof (entry as { content?: string }).content === 'string'
        ? (entry as { content: string }).content
        : typeof msg?.content === 'string'
          ? msg.content
          : typeof msg?.text === 'string'
            ? msg.text
            : '';
    const cleaned = stripThinkTagBlocks(raw);
    return cleaned.trim() ? { text: cleaned, role: 'assistant' } : null;
  }
  if (entry.kind === 'user-attachment') {
    const fn = String((entry as { file_name?: string }).file_name ?? '').trim();
    return fn ? { text: fn, role: 'user' } : null;
  }
  return null;
}

export function buildCenteredSnippet(text: string, matchIdx: number, matchLen: number): {
  snippet: string;
  matchStart: number;
  matchEnd: number;
} {
  const flat = text.replace(/\s+/g, ' ');
  const lowerFlat = flat.toLowerCase();
  const target = text.slice(matchIdx, matchIdx + matchLen).replace(/\s+/g, ' ').toLowerCase();
  const idx = Math.max(0, lowerFlat.indexOf(target));
  const len = Math.max(1, target.length);
  const maxWindow = 160;
  if (flat.length <= maxWindow) {
    return { snippet: flat, matchStart: idx, matchEnd: idx + len };
  }
  const lead = 64;
  let start = Math.max(0, idx - lead);
  let end = Math.min(flat.length, start + maxWindow);
  if (end - start < maxWindow) {
    start = Math.max(0, end - maxWindow);
  }
  const hasPrefix = start > 0;
  const hasSuffix = end < flat.length;
  const body = flat.slice(start, end);
  const prefix = hasPrefix ? '…' : '';
  const suffix = hasSuffix ? '…' : '';
  const snippet = `${prefix}${body}${suffix}`;
  const matchStart = idx - start + prefix.length;
  const matchEnd = Math.min(snippet.length - suffix.length, matchStart + len);
  return { snippet, matchStart, matchEnd };
}

export const LEGACY_TASK_COUNTER_RE =
  /^\d+\s*\/\s*\d+\s+tasks?\s+done(?:\s*\(\d+\s+for\s+review\))?$/i;

export function formatTaskShortTitle(raw: string | null | undefined, maxChars = 36): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/\r?\n+/g, ' ')
    .replace(/^\s*(?:[-*#>]+|\[\s*[xX ]?\s*\]|\d+[.)])\s+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`;
}

export function pickLeadOpenTask(tasks: readonly AgentTaskRow[]): AgentTaskRow | null {
  return (
    tasks.find((t) => !t.done && t.status === 'in_progress') ??
    tasks.find((t) => !t.done && t.status === 'for_review') ??
    tasks.find((t) => !t.done && t.status === 'queued') ??
    null
  );
}
