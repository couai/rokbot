import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  BOT_AVATAR_STYLE_IDS,
  NOTIFICATION_SOUND_IDS,
  derivePendingAction,
  normalizeLocaleCode,
  type AgentSummary,
  type BotAvatarStyle,
  type ExternalMemoryProviderKind,
  type ExternalMemoryProviderMode,
  type HostSettings,
  type LastEntry,
  type LocalToolPermission,
  type MemoryCategory,
  type MemoryExtractionSettings,
  type MemoryStatus,
  type ModelRoutingConfig,
  type NotificationSound,
  type PushMessageContent,
  type SupportedLocale,
  type TolerantTranscriptEntry,
} from '@rokbot/protocol';
import { openSqlite } from './schema.js';
import { SearchIndex } from './search.js';
import { newToken } from '../util/ids.js';
import { stripThinkTagBlocks } from '../kernel/providers/think-tag-filter.js';
import { formatSemanticToolStep } from '../kernel/engine/turn-steer.js';
import { badRequest, forbidden } from '../util/http.js';
import { uuid } from '../util/ids.js';
import { decryptVaultSecret, encryptVaultSecret } from '../util/vault-crypto.js';

export type UserRole = 'admin' | 'member';

export interface SubagentSessionRow {
  id: string;
  parentAgentId: string;
  conversationAgentId: string;
  subagentType: string;
  prompt: string;
  status: string;
  model?: string;
  messagesJson: string;
  result?: string;
  error?: string;
  stepsCompleted: number;
  tokensUsed: number;
  worktreePath?: string;
  worktreeBranch?: string;
  baseCommit?: string;
  background: boolean;
  startedAtMs: number;
  endedAtMs?: number;
  updatedAtMs: number;
}

export interface TeamTaskRow {
  id: string;
  conversationAgentId: string;
  title: string;
  description: string;
  status: 'open' | 'claimed' | 'done' | 'blocked';
  ownerId: string | null;
  dependsOn: string[];
  result: string | null;
  version: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface MemoryItemRow {
  id: string;
  scope: 'agent' | 'user';
  ownerId: string;
  category: MemoryCategory;
  status: MemoryStatus;
  title: string;
  content: string;
  tags: string[];
  importance: number;
  confidence: number;
  pinned: boolean;
  source: string;
  evidenceCount: number;
  supersededBy: string | null;
  validAtMs: number | null;
  invalidAtMs: number | null;
  sourceEntryIds: string[];
  contentHash: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface MemoryExtractionCursorRow {
  agentId: string;
  lastExtractedSeq: number;
  lastExtractedAtMs: number;
  lastDreamAtMs: number;
  itemsSinceDream: number;
  lastError: string | null;
  updatedAtMs: number;
}

export interface StoredEncryptedSecret {
  cipherText: string;
  iv: string;
  authTag: string;
  keyVersion?: number;
}

export interface RawMemoryConfig {
  enabled: boolean;
  fallbackToChatModel: boolean;
  extractFromCron: boolean;
  extractFromGroupChat: boolean;
  minNewTurns: number;
  idleSeconds: number;
  preCompactionFlush: boolean;
  autoDreamEnabled: boolean;
  dreamIdleMinutes: number;
  dreamIntervalHours: number;
  dreamMinNewItems: number;
  promptBudgetChars: number;
  perBotDisabledAgentIds: string[];
  externalProvider: {
    provider: ExternalMemoryProviderKind;
    mode: ExternalMemoryProviderMode;
    baseUrl: string;
    apiKeyEncrypted?: StoredEncryptedSecret | null;
    apiKeyMasked?: string;
    namespace: string;
    timeoutMs: number;
    allowLocalhost: boolean;
    headers: Record<string, string>;
  };
}

export interface UserRow {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  passwordHash: string;
  avatarDataUrl: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface DeviceRow {
  id: string;
  userId: string;
  deviceName: string;
  platform: string;
  clientKind: string;
  clientDeviceId: string;
  bundleId: string;
  appVersion: string;
  tokenHash: string;
  adminTrusted: boolean;
  pushCapable: boolean;
  pushConfig: Record<string, unknown>;
  revokedAtMs: number | null;
  createdAtMs: number;
  lastSeenAtMs: number;
}

export interface AgentRecord {
  id: string;
  ownerUserId: string;
  name: string;
  title: string;
  description: string;
  instructions?: string;
  role: string;
  avatarPath: string | null;
  avatarVersion: number;
  avatarShape: string;
  avatarColor: string;
  avatarStyle?: BotAvatarStyle;
  isActive: boolean;
  isRunning: boolean;
  isComposingMessage: boolean;
  hasUnread: boolean;
  unreadCount: number;
  lastViewedAtMs: number;
  lastActivityAtMs: number;
  awaitingUserResponse: unknown | null;
  activeProgress: Record<string, unknown> | null;
  notificationsEnabled: boolean;
  notifyOnUpdatesEnabled: boolean;
  isHiddenFromSidebar: boolean;
  origin: string;
  isGroup: boolean;
  voice: Record<string, unknown>;
  createdAtMs: number;
  updatedAtMs: number;
}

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
  dualBrainFrontdesk: false,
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
]);

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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

const OFF_CHAT_PREFIXES = ['voice:', 'meeting:', 'meeting-request:'];

function isChatEntry(entry: TolerantTranscriptEntry): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if ((entry as { branched?: boolean }).branched === true) return false;
  if (entry.kind === 'message') {
    const ch = (entry as { channel?: string }).channel;
    if (typeof ch === 'string' && OFF_CHAT_PREFIXES.some((p) => ch.startsWith(p))) return false;
    return true;
  }
  return entry.kind === 'send-message' || entry.kind === 'user-attachment';
}

const APPROVAL_SEND_MESSAGE_TYPES = new Set([
  'auto-review-approval',
  'local-tool-permission',
  'connector-grant',
  'device-action-approval',
  'approval',
  'approval-request',
]);

function isOffChatChannel(ch: unknown): boolean {
  return typeof ch === 'string' && (ch === 'voice' || OFF_CHAT_PREFIXES.some((p) => ch.startsWith(p)));
}

function nonEmptyTrimmedString(v: unknown): string {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : '';
}

function extractBotReplyPreview(entry: TolerantTranscriptEntry): string | null {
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
        stripThinkTagBlocks(nonEmptyTrimmedString(msg.content)).trim() ||
        nonEmptyTrimmedString(msg.caption) ||
        nonEmptyTrimmedString(firstAtt?.transcript) ||
        `[${firstKind}]`
      ).slice(0, 200);
    }
    const text = stripThinkTagBlocks(String(msg.content ?? msg.text ?? msg.title ?? '')).trim();
    return text ? text.slice(0, 200) : null;
  }
  if (entry.kind === 'message') {
    const role = (entry as { role?: string }).role;
    if (role === 'user' || role === 'system') return null;
    if ((entry as { toAgent?: unknown }).toAgent != null) return null;
    if ((entry as { fromAgent?: unknown }).fromAgent != null) return null;
    if (isOffChatChannel((entry as { channel?: string }).channel)) return null;
    const text = stripThinkTagBlocks(String((entry as { content?: string }).content ?? '')).trim();
    return text ? text.slice(0, 200) : null;
  }
  if (entry.kind === 'agent-message') {
    const msg = (entry as { message?: Record<string, unknown> }).message;
    const text = stripThinkTagBlocks(
      String(msg?.content ?? msg?.text ?? (entry as { content?: string }).content ?? ''),
    ).trim();
    return text ? text.slice(0, 200) : null;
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

function isVisibleBotChatEntry(entry: TolerantTranscriptEntry): boolean {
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
    return stripThinkTagBlocks(String(msg.content ?? msg.text ?? msg.title ?? '')).trim().length > 0;
  }
  if (entry.kind === 'message') {
    const role = (entry as { role?: string }).role;
    if (role === 'user' || role === 'system') return false;
    if ((entry as { toAgent?: unknown }).toAgent != null) return false;
    if ((entry as { fromAgent?: unknown }).fromAgent != null) return false;
    if (isOffChatChannel((entry as { channel?: string }).channel)) return false;
    return stripThinkTagBlocks(String((entry as { content?: string }).content ?? '')).trim().length > 0;
  }
  return (
    entry.kind === 'agent-message' ||
    entry.kind === 'voice-call-receipt' ||
    entry.kind === 'approval' ||
    entry.kind === 'form' ||
    entry.kind === 'render-card'
  );
}

function extensionToKind(name: string, mime?: string): string {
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

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface SidebarSectionEntry {
  id: string;
  title: string;
  name: string;
  agentIds: string[];
  collapsed?: boolean;
  [key: string]: unknown;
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
  if (raw && (BOT_AVATAR_STYLE_IDS as readonly string[]).includes(raw)) {
    return raw as BotAvatarStyle;
  }
  return 'orb';
}

export type CanonicalTaskStatus = 'queued' | 'in_progress' | 'for_review' | 'done' | 'canceled';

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

export interface AgentTaskRow {
  id: string;
  key: string;
  agentId: string;
  title: string;
  status: CanonicalTaskStatus;
  notes: string;
  done: boolean;
  read: boolean;
  pinned: boolean;
  createdAtMs?: number;
  updatedAtMs: number;
}

export interface SearchHitRow {
  kind: 'message';
  agentId: string;
  agentName: string;
  entryId: string;
  seq: number;
  role: 'user' | 'assistant';
  snippet: string;
  matchStart: number;
  matchEnd: number;
  timestamp: number;
  timestampMs: number;
}

export interface SuggestionHabitRow {
  id: string;
  userId: string;
  agentId: string;
  normalizedKey: string;
  text: string;
  tapCount: number;
  sendCount: number;
  dismissCount: number;
  lastUsedAtMs: number;
}

export interface LibraryPinRow {
  id: string;
  agentId: string;
  userId: string;
  targetKind: 'file' | 'doc' | 'canvas' | 'message' | 'link';
  targetId: string;
  title: string;
  subtitle: string;
  metadata: Record<string, unknown>;
  pinnedAtMs: number;
}

export interface LibraryDocRow {
  id: string;
  agentId: string;
  userId: string;
  title: string;
  content: string;
  format: string;
  version: number;
  createdAtMs: number;
  updatedAtMs: number;
}

function sanitizeTranscriptEntryForRead(entry: TolerantTranscriptEntry): TolerantTranscriptEntry {
  if (!entry || typeof entry !== 'object') return entry;
  if (entry.kind === 'send-message') {
    const rec = entry as Record<string, unknown>;
    const msg = rec.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object') return entry;
    let nextMsg: Record<string, unknown> | null = null;
    for (const key of ['content', 'text'] as const) {
      const val = msg[key];
      if (typeof val === 'string' && val.includes('<')) {
        const cleaned = stripThinkTagBlocks(val);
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
    if (typeof content === 'string' && content.includes('<')) {
      const cleaned = stripThinkTagBlocks(content);
      if (cleaned !== content) return { ...rec, content: cleaned } as TolerantTranscriptEntry;
    }
    return entry;
  }
  if (entry.kind === 'agent-message') {
    const rec = entry as Record<string, unknown>;
    let nextRec: Record<string, unknown> | null = null;
    if (typeof rec.content === 'string' && rec.content.includes('<')) {
      const cleaned = stripThinkTagBlocks(rec.content);
      if (cleaned !== rec.content) {
        nextRec = { ...rec, content: cleaned };
      }
    }
    const msg = rec.message as Record<string, unknown> | undefined;
    if (msg && typeof msg === 'object') {
      let nextMsg: Record<string, unknown> | null = null;
      for (const key of ['content', 'text'] as const) {
        const val = msg[key];
        if (typeof val === 'string' && val.includes('<')) {
          const cleaned = stripThinkTagBlocks(val);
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

function extractSearchableText(entry: TolerantTranscriptEntry): { text: string; role: 'user' | 'assistant' } | null {
  if (!entry || typeof entry !== 'object') return null;
  if ((entry as { branched?: boolean }).branched === true) return null;
  if (entry.kind === 'message') {
    const ch = (entry as { channel?: string }).channel;
    if (typeof ch === 'string' && OFF_CHAT_PREFIXES.some((p) => ch.startsWith(p))) return null;
    const roleRaw = (entry as { role?: string }).role;
    if (roleRaw === 'system') return null;
    const rawText = String((entry as { content?: string }).content ?? '');
    const text = roleRaw === 'assistant' ? stripThinkTagBlocks(rawText) : rawText;
    return text.trim() ? { text, role: roleRaw === 'user' ? 'user' : 'assistant' } : null;
  }
  if (entry.kind === 'send-message') {
    const msg = (entry as { message?: Record<string, unknown> }).message;
    if (!msg || typeof msg !== 'object') return null;
    const ch = typeof msg.channel === 'string' ? msg.channel : '';
    if (ch && OFF_CHAT_PREFIXES.some((p) => ch.startsWith(p))) return null;
    const parts: string[] = [];
    for (const key of ['content', 'text', 'title', 'caption'] as const) {
      const val = msg[key];
      if (typeof val === 'string' && val.trim()) {
        const cleaned = key === 'content' || key === 'text' ? stripThinkTagBlocks(val).trim() : val.trim();
        if (cleaned) parts.push(cleaned);
      }
    }
    const combined = parts.join(' ').trim();
    return combined ? { text: combined, role: 'assistant' } : null;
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

function buildCenteredSnippet(text: string, matchIdx: number, matchLen: number): {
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

const LEGACY_TASK_COUNTER_RE =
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

function pickLeadOpenTask(tasks: readonly AgentTaskRow[]): AgentTaskRow | null {
  return (
    tasks.find((t) => !t.done && t.status === 'in_progress') ??
    tasks.find((t) => !t.done && t.status === 'for_review') ??
    tasks.find((t) => !t.done && t.status === 'queued') ??
    null
  );
}

export interface CompactionArchiveRestoreReport {
  /** Conversations with hidden entries below a compaction boundary that were examined. */
  examinedAgents: number;
  /** Entries hidden by an old auto-compaction checkpoint that are visible again. */
  restoredEntries: number;
  /** Hidden entries that an edit or a regeneration had superseded; left hidden. */
  keptSupersededEntries: number;
  /** Conversations left untouched because their hidden entries cannot be attributed unambiguously. */
  ambiguousAgents: string[];
}

export class HostDatabase {
  readonly db: Database.Database;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly agentsDir: string;
  readonly userMemoryDir: string;
  readonly voiceCacheDir: string;
  readonly linkPreviewCacheDir: string;
  readonly search: SearchIndex;
  readonly snapshotEpoch: number = Date.now();
  private snapshotSeqCounter = 0;
  onTaskCompleted?: (agentId: string, task: { id: string; title: string; status: string }) => void;
  getLiveWorkersForAgent?: (agentId: string) => Array<{
    kind: string;
    workId: string;
    title: string;
    status: string;
    elapsedMs: number;
    toolCallCount: number;
    lastActivity: string;
    stalled: boolean;
    model?: string;
    startedAtMs?: number;
    background?: boolean;
  }>;
  getLiveBackgroundJobsForAgent?: (agentId: string) => Array<{
    jobId: string;
    agentId: string;
    command: string;
    status: string;
    startedAtMs: number;
    endedAtMs?: number;
    exitCode?: number | null;
    outputBytes?: number;
    cwd?: string;
    pid?: number;
  }>;
  getLiveStepForAgent?: (agentId: string) => {
    stepIndex: number;
    toolName?: string;
    detail?: string;
    label?: string;
    startedAtMs: number;
  } | null;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.agentsDir = path.join(this.dataDir, 'agents');
    fs.mkdirSync(this.agentsDir, { recursive: true });
    this.userMemoryDir = path.join(this.dataDir, 'user-memory');
    fs.mkdirSync(this.userMemoryDir, { recursive: true });
    this.voiceCacheDir = path.join(this.dataDir, 'voice-cache');
    fs.mkdirSync(this.voiceCacheDir, { recursive: true });
    this.linkPreviewCacheDir = path.join(this.dataDir, 'link-preview-cache');
    fs.mkdirSync(this.linkPreviewCacheDir, { recursive: true });
    this.dbPath = path.join(this.dataDir, 'host.db');
    this.db = openSqlite(this.dbPath);
    this.search = new SearchIndex(this.db);
    this.ensureR14SchemaAndIndexes();
    this.seedDefaults();
  }

  private ensureR14SchemaAndIndexes(): void {
    try {
      const cols = this.db.prepare('PRAGMA table_info(webhooks)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'direction')) {
        this.db.exec("ALTER TABLE webhooks ADD COLUMN direction TEXT NOT NULL DEFAULT 'both'");
      }
      if (!cols.some((c) => c.name === 'events_json')) {
        this.db.exec('ALTER TABLE webhooks ADD COLUMN events_json TEXT NOT NULL DEFAULT \'["*"]\'');
      }
    } catch {
      // ignore for schema compatibility
    }

    try {
      const compCols = this.db.prepare('PRAGMA table_info(registered_computers)').all() as { name: string }[];
      const compColNames = new Set(compCols.map((c) => c.name));
      const compAdditions: Array<[string, string]> = [
        ['app_version', 'ALTER TABLE registered_computers ADD COLUMN app_version TEXT'],
        ['update_channel', 'ALTER TABLE registered_computers ADD COLUMN update_channel TEXT'],
        ['update_state', "ALTER TABLE registered_computers ADD COLUMN update_state TEXT NOT NULL DEFAULT 'idle'"],
        ['update_progress', 'ALTER TABLE registered_computers ADD COLUMN update_progress INTEGER NOT NULL DEFAULT 0'],
        ['latest_version', 'ALTER TABLE registered_computers ADD COLUMN latest_version TEXT'],
        ['update_error', 'ALTER TABLE registered_computers ADD COLUMN update_error TEXT'],
        ['update_updated_at_ms', 'ALTER TABLE registered_computers ADD COLUMN update_updated_at_ms INTEGER'],
      ];
      for (const [col, ddl] of compAdditions) {
        if (!compColNames.has(col)) this.db.exec(ddl);
      }
    } catch {
      // ignore for schema compatibility
    }

    const indexStatements = [
      'CREATE INDEX IF NOT EXISTS idx_webhooks_agent_enabled ON webhooks(agent_id, enabled)',
      'CREATE INDEX IF NOT EXISTS idx_plugins_enabled ON plugins(enabled)',
      'CREATE INDEX IF NOT EXISTS idx_transcript_agent_ts ON transcript_entries(agent_id, timestamp_ms)',
      'CREATE INDEX IF NOT EXISTS idx_transcript_agent_branched_kind_seq ON transcript_entries(agent_id, branched, kind, seq DESC)',
    ];
    for (const ddl of indexStatements) {
      try {
        this.db.exec(ddl);
      } catch {
        // table/column may not exist in older or partial schemas
      }
    }
  }

  close(): void {
    this.db.close();
  }

  private seedDefaults(): void {
    const now = Date.now();
    const existingSettings = this.db.prepare('SELECT scope FROM host_settings WHERE scope = ?').get('global');
    if (!existingSettings) {
      this.db
        .prepare('INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?)')
        .run('global', JSON.stringify(DEFAULT_HOST_SETTINGS), now);
    }

    const existingModel = this.db.prepare('SELECT id FROM model_config WHERE id = 1').get();
    if (!existingModel) {
      const defaultModelCfg: ModelRoutingConfig = {
        version: 1,
        providers: [
          {
            id: 'prov-demo',
            name: 'Built-in Demo Provider',
            apiFormat: 'openai',
            baseUrl: 'demo://local',
          },
        ],
        profiles: [
          {
            id: 'prof-demo',
            name: 'Demo Model',
            providerId: 'prov-demo',
            model: 'rokbot-demo-1',
            efforts: ['default', 'low', 'medium', 'high'],
            contextWindowTokens: 128_000,
            summaryThresholdTokens: 96_000,
          },
        ],
        defaultRoute: {
          profileId: 'prof-demo',
          effort: 'default',
          fallbacks: [],
        },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      };
      this.db
        .prepare(
          'INSERT INTO model_config (id, config_json, revision, reload_status, updated_at_iso) VALUES (1, ?, 1, ?, ?)',
        )
        .run(JSON.stringify(defaultModelCfg), 'ok', new Date(now).toISOString());
    }

    const existingSuggestions = this.db.prepare('SELECT scope FROM host_settings WHERE scope = ?').get('suggestions');
    if (!existingSuggestions) {
      this.db
        .prepare('INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?)')
        .run(
          'suggestions',
          JSON.stringify({
            enabled: true,
            aiEnabled: true,
            completionEnabled: true,
            learningEnabled: true,
            localCompletionEnabled: true,
            quickPhrases: [
              { id: 'qp-1', text: 'Summarize our status' },
              { id: 'qp-2', text: 'Run checks and report' },
            ],
            updatedAt: new Date(now).toISOString(),
          }),
          now,
        );
    }

    const existingComputerControl = this.getJsonScope<{ enabled?: boolean }>('computer_control', {});
    if (typeof existingComputerControl?.enabled !== 'boolean') {
      const legacyCua = this.db.prepare('SELECT enabled FROM plugins WHERE id = ?').get('cua-driver') as
        | { enabled: number }
        | undefined;
      this.setJsonScope('computer_control', {
        enabled: legacyCua ? Boolean(legacyCua.enabled) : true,
      });
    }
  }

  /* -------------------------------- Users -------------------------------- */

  countUsers(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
    return row.c;
  }

  hasAdminUser(): boolean {
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get() as { c: number };
    return row.c > 0;
  }

  getUserById(id: string): UserRow | null {
    const r = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapUser(r) : null;
  }

  getUserByUsername(username: string): UserRow | null {
    const r = this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as Record<string, unknown> | undefined;
    return r ? this.mapUser(r) : null;
  }

  getFirstAdminUser(): UserRow | null {
    const r = this.db
      .prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY created_at_ms ASC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    return r ? this.mapUser(r) : null;
  }

  listUsers(): UserRow[] {
    const rows = this.db.prepare('SELECT * FROM users ORDER BY created_at_ms ASC').all() as Record<string, unknown>[];
    return rows.map((r) => this.mapUser(r));
  }

  insertUser(user: UserRow): void {
    this.db
      .prepare(
        `INSERT INTO users (id, username, display_name, role, password_hash, avatar_data_url, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        user.id,
        user.username,
        user.displayName,
        user.role,
        user.passwordHash,
        user.avatarDataUrl,
        user.createdAtMs,
        user.updatedAtMs,
      );
  }

  updateUserProfile(userId: string, patch: { displayName?: string; avatarDataUrl?: string | null }): UserRow | null {
    const u = this.getUserById(userId);
    if (!u) return null;
    const now = Date.now();
    const displayName = patch.displayName !== undefined ? patch.displayName : u.displayName;
    const avatarDataUrl = patch.avatarDataUrl !== undefined ? patch.avatarDataUrl : u.avatarDataUrl;
    this.db
      .prepare('UPDATE users SET display_name = ?, avatar_data_url = ?, updated_at_ms = ? WHERE id = ?')
      .run(displayName, avatarDataUrl, now, userId);
    return this.getUserById(userId);
  }

  updateUserPassword(userId: string, passwordHash: string): void {
    this.db
      .prepare('UPDATE users SET password_hash = ?, updated_at_ms = ? WHERE id = ?')
      .run(passwordHash, Date.now(), userId);
  }

  updateUserAdmin(userId: string, patch: { displayName?: string; role?: UserRole }): UserRow | null {
    const u = this.getUserById(userId);
    if (!u) return null;
    const nextDisplay = patch.displayName !== undefined ? patch.displayName : u.displayName;
    const nextRole = patch.role !== undefined ? patch.role : u.role;
    this.db
      .prepare('UPDATE users SET display_name = ?, role = ?, updated_at_ms = ? WHERE id = ?')
      .run(nextDisplay, nextRole, Date.now(), userId);
    return this.getUserById(userId);
  }

  deleteUser(userId: string): boolean {
    const res = this.db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    return res.changes > 0;
  }

  private mapUser(r: Record<string, unknown>): UserRow {
    return {
      id: String(r.id),
      username: String(r.username),
      displayName: String(r.display_name),
      role: r.role as UserRole,
      passwordHash: String(r.password_hash),
      avatarDataUrl: typeof r.avatar_data_url === 'string' ? r.avatar_data_url : null,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  /* ------------------------------- Devices ------------------------------- */

  countActiveDevices(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM devices WHERE revoked_at_ms IS NULL').get() as { c: number };
    return row.c;
  }

  getDeviceByTokenHash(tokenHash: string): DeviceRow | null {
    const r = this.db
      .prepare('SELECT * FROM devices WHERE token_hash = ? AND revoked_at_ms IS NULL')
      .get(tokenHash) as Record<string, unknown> | undefined;
    return r ? this.mapDevice(r) : null;
  }

  getDeviceById(id: string): DeviceRow | null {
    const r = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapDevice(r) : null;
  }

  findDeviceByInstall(platform: string, clientDeviceId: string, userId: string): DeviceRow | null {
    const r = this.db
      .prepare('SELECT * FROM devices WHERE platform = ? AND client_device_id = ? AND user_id = ?')
      .get(platform, clientDeviceId, userId) as Record<string, unknown> | undefined;
    return r ? this.mapDevice(r) : null;
  }

  upsertDevice(dev: DeviceRow): void {
    const existing = this.getDeviceById(dev.id);
    if (existing) {
      this.db
        .prepare(
          `UPDATE devices
           SET device_name = ?, client_kind = ?, client_device_id = ?, bundle_id = ?, app_version = ?, token_hash = ?,
               admin_trusted = ?, push_capable = ?, push_config_json = ?, revoked_at_ms = NULL, last_seen_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          dev.deviceName,
          dev.clientKind,
          dev.clientDeviceId,
          dev.bundleId,
          dev.appVersion,
          dev.tokenHash,
          dev.adminTrusted ? 1 : 0,
          dev.pushCapable ? 1 : 0,
          JSON.stringify(dev.pushConfig),
          dev.lastSeenAtMs,
          dev.id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO devices
           (id, user_id, device_name, platform, client_kind, client_device_id, bundle_id, app_version, token_hash,
            admin_trusted, push_capable, push_config_json, revoked_at_ms, created_at_ms, last_seen_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          dev.id,
          dev.userId,
          dev.deviceName,
          dev.platform,
          dev.clientKind,
          dev.clientDeviceId,
          dev.bundleId,
          dev.appVersion,
          dev.tokenHash,
          dev.adminTrusted ? 1 : 0,
          dev.pushCapable ? 1 : 0,
          JSON.stringify(dev.pushConfig),
          dev.createdAtMs,
          dev.lastSeenAtMs,
        );
    }
  }

  touchDevice(deviceId: string): void {
    this.db.prepare('UPDATE devices SET last_seen_at_ms = ? WHERE id = ?').run(Date.now(), deviceId);
  }

  revokeDevice(deviceId: string): void {
    this.db.prepare('UPDATE devices SET revoked_at_ms = ? WHERE id = ?').run(Date.now(), deviceId);
  }

  deleteDevice(deviceId: string): boolean {
    const res = this.db.prepare('DELETE FROM devices WHERE id = ?').run(deviceId);
    return res.changes > 0;
  }

  deleteRevokedDevices(): number {
    const res = this.db.prepare('DELETE FROM devices WHERE revoked_at_ms IS NOT NULL').run();
    return res.changes;
  }

  revokeOtherDevices(userId: string, exceptDeviceId: string | null): number {
    const now = Date.now();
    const res = exceptDeviceId
      ? this.db
          .prepare('UPDATE devices SET revoked_at_ms = ? WHERE user_id = ? AND id != ? AND revoked_at_ms IS NULL')
          .run(now, userId, exceptDeviceId)
      : this.db
          .prepare('UPDATE devices SET revoked_at_ms = ? WHERE user_id = ? AND revoked_at_ms IS NULL')
          .run(now, userId);
    return res.changes;
  }

  deleteAdminSessionsForUser(userId: string, exceptSessionHash?: string | null): number {
    const res = exceptSessionHash
      ? this.db.prepare('DELETE FROM admin_sessions WHERE user_id = ? AND id != ?').run(userId, exceptSessionHash)
      : this.db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(userId);
    return res.changes;
  }

  listDevices(userId?: string): DeviceRow[] {
    const rows = userId
      ? (this.db.prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY last_seen_at_ms DESC, created_at_ms DESC').all(userId) as Record<string, unknown>[])
      : (this.db.prepare('SELECT * FROM devices ORDER BY last_seen_at_ms DESC, created_at_ms DESC').all() as Record<string, unknown>[]);
    return rows.map((r) => this.mapDevice(r));
  }

  private mapDevice(r: Record<string, unknown>): DeviceRow {
    return {
      id: String(r.id),
      userId: String(r.user_id),
      deviceName: String(r.device_name),
      platform: String(r.platform),
      clientKind: String(r.client_kind),
      clientDeviceId: String(r.client_device_id),
      bundleId: String(r.bundle_id ?? ''),
      appVersion: String(r.app_version ?? ''),
      tokenHash: String(r.token_hash),
      adminTrusted: Boolean(r.admin_trusted),
      pushCapable: Boolean(r.push_capable),
      pushConfig: safeJsonParse(String(r.push_config_json ?? '{}'), { provider: 'none' }),
      revokedAtMs: r.revoked_at_ms !== null && r.revoked_at_ms !== undefined ? Number(r.revoked_at_ms) : null,
      createdAtMs: Number(r.created_at_ms),
      lastSeenAtMs: Number(r.last_seen_at_ms),
    };
  }

  /* -------------------------------- Agents ------------------------------- */

  getAgentRecord(id: string): AgentRecord | null {
    const r = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapAgentRecord(r) : null;
  }

  private getAvatarSecret(): string {
    const cur = this.getJsonScope<{ key?: string }>('avatar_ticket_secret', {});
    if (cur?.key && cur.key.length >= 16) return cur.key;
    const key = newToken();
    this.setJsonScope('avatar_ticket_secret', { key });
    return key;
  }

  signAvatarUrl(agentId: string, version: number | string): string {
    return createHmac('sha256', this.getAvatarSecret())
      .update(`${agentId}|${String(version)}`)
      .digest('hex')
      .slice(0, 32);
  }

  verifyAvatarSig(agentId: string, version: number | string | null | undefined, sig: string | null | undefined): boolean {
    if (!sig || version === null || version === undefined || version === '') return false;
    const expected = this.signAvatarUrl(agentId, version);
    if (sig.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) {
      diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
    }
    return diff === 0;
  }

  listOwnedAgentRecords(userId: string): AgentRecord[] {
    if (!userId) return [];
    const rows = this.db
      .prepare('SELECT * FROM agents WHERE owner_user_id = ? ORDER BY updated_at_ms DESC')
      .all(userId) as Record<string, unknown>[];
    return rows.map((r) => this.mapAgentRecord(r));
  }

  listAllAgentRecords(filter?: { ownerUserId?: string }): AgentRecord[] {
    const rows = filter?.ownerUserId
      ? (this.db
          .prepare('SELECT * FROM agents WHERE owner_user_id = ? ORDER BY updated_at_ms DESC')
          .all(filter.ownerUserId) as Record<string, unknown>[])
      : (this.db.prepare('SELECT * FROM agents ORDER BY updated_at_ms DESC').all() as Record<string, unknown>[]);
    return rows.map((r) => this.mapAgentRecord(r));
  }

  listAgentRecordsForUser(userId: string, _role: UserRole): AgentRecord[] {
    // Strictly owner-scoped: even admins cannot read other users' Bots.
    return this.listOwnedAgentRecords(userId);
  }

  canUserAccessAgent(userId: string, _role: UserRole, agentId: string): AgentRecord | null {
    const rec = this.getAgentRecord(agentId);
    if (!rec) return null;
    return rec.ownerUserId === userId ? rec : null;
  }

  insertAgent(rec: AgentRecord, memberIds: string[] = []): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO agents (
             id, owner_user_id, name, title, description, instructions, role,
             avatar_path, avatar_version, avatar_shape, avatar_color, avatar_style,
             is_active, is_running, is_composing_message, has_unread, unread_count,
             last_viewed_at_ms, last_activity_at_ms, awaiting_user_response_json, active_progress_json,
             notifications_enabled, notify_on_updates_enabled, is_hidden_from_sidebar, origin, is_group,
             voice_json, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rec.id,
          rec.ownerUserId,
          rec.name,
          rec.title,
          rec.description,
          rec.instructions ?? '',
          rec.role,
          rec.avatarPath,
          rec.avatarVersion,
          rec.avatarShape,
          rec.avatarColor,
          normalizeAvatarStyle(rec.avatarStyle),
          rec.isActive ? 1 : 0,
          rec.isRunning ? 1 : 0,
          rec.isComposingMessage ? 1 : 0,
          rec.hasUnread ? 1 : 0,
          rec.unreadCount,
          rec.lastViewedAtMs,
          rec.lastActivityAtMs,
          rec.awaitingUserResponse === null ? null : JSON.stringify(rec.awaitingUserResponse),
          rec.activeProgress === null ? null : JSON.stringify(rec.activeProgress),
          rec.notificationsEnabled ? 1 : 0,
          rec.notifyOnUpdatesEnabled ? 1 : 0,
          rec.isHiddenFromSidebar ? 1 : 0,
          rec.origin,
          rec.isGroup ? 1 : 0,
          JSON.stringify(rec.voice),
          rec.createdAtMs,
          rec.updatedAtMs,
        );
      if (memberIds.length > 0) {
        const ins = this.db.prepare('INSERT INTO group_members (group_id, member_agent_id, position) VALUES (?, ?, ?)');
        memberIds.forEach((m, idx) => ins.run(rec.id, m, idx));
      }
    });
    tx();
  }

  updateAgentFields(id: string, patch: Partial<AgentRecord>): AgentRecord | null {
    const cur = this.getAgentRecord(id);
    if (!cur) return null;
    const next: AgentRecord = {
      ...cur,
      ...patch,
      updatedAtMs: patch.updatedAtMs ?? Date.now(),
    };
    this.db
      .prepare(
        `UPDATE agents SET
           name = ?, title = ?, description = ?, instructions = ?, role = ?,
           avatar_path = ?, avatar_version = ?, avatar_shape = ?, avatar_color = ?, avatar_style = ?,
           is_active = ?, is_running = ?, is_composing_message = ?,
           has_unread = ?, unread_count = ?, last_viewed_at_ms = ?, last_activity_at_ms = ?,
           awaiting_user_response_json = ?, active_progress_json = ?,
           notifications_enabled = ?, notify_on_updates_enabled = ?,
           is_hidden_from_sidebar = ?, voice_json = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        next.name,
        next.title,
        next.description,
        next.instructions ?? '',
        next.role,
        next.avatarPath,
        next.avatarVersion,
        next.avatarShape,
        next.avatarColor,
        normalizeAvatarStyle(next.avatarStyle),
        next.isActive ? 1 : 0,
        next.isRunning ? 1 : 0,
        next.isComposingMessage ? 1 : 0,
        next.hasUnread ? 1 : 0,
        next.unreadCount,
        next.lastViewedAtMs,
        next.lastActivityAtMs,
        next.awaitingUserResponse === null ? null : JSON.stringify(next.awaitingUserResponse),
        next.activeProgress === null ? null : JSON.stringify(next.activeProgress),
        next.notificationsEnabled ? 1 : 0,
        next.notifyOnUpdatesEnabled ? 1 : 0,
        next.isHiddenFromSidebar ? 1 : 0,
        JSON.stringify(next.voice),
        next.updatedAtMs,
        id,
      );
    return this.getAgentRecord(id);
  }

  setActiveAgent(id: string): void {
    const tx = this.db.transaction(() => {
      const row = this.db.prepare('SELECT owner_user_id FROM agents WHERE id = ?').get(id) as
        | { owner_user_id?: string }
        | undefined;
      if (!row?.owner_user_id) return;
      this.db.prepare('UPDATE agents SET is_active = 0 WHERE owner_user_id = ?').run(row.owner_user_id);
      this.db.prepare('UPDATE agents SET is_active = 1 WHERE id = ?').run(id);
    });
    tx();
  }

  deleteAgents(ids: string[]): string[] {
    const deleted: string[] = [];
    const tx = this.db.transaction(() => {
      const del = this.db.prepare('DELETE FROM agents WHERE id = ?');
      for (const id of ids) {
        const res = del.run(id);
        if (res.changes > 0) {
          this.search.removeAgent(id);
          deleted.push(id);
        }
      }
    });
    tx();
    return deleted;
  }

  getGroupMemberIds(groupId: string): string[] {
    const rows = this.db
      .prepare('SELECT member_agent_id FROM group_members WHERE group_id = ? ORDER BY position ASC')
      .all(groupId) as { member_agent_id: string }[];
    return rows.map((r) => r.member_agent_id);
  }

  setGroupMembers(groupId: string, memberIds: string[]): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM group_members WHERE group_id = ?').run(groupId);
      const ins = this.db.prepare('INSERT INTO group_members (group_id, member_agent_id, position) VALUES (?, ?, ?)');
      memberIds.forEach((m, idx) => ins.run(groupId, m, idx));
      this.db.prepare('UPDATE agents SET updated_at_ms = ? WHERE id = ?').run(Date.now(), groupId);
    });
    tx();
  }

  toAgentSummary(rec: AgentRecord, slimAvatar = false): AgentSummary {
    const tail = this.getTranscriptTail(rec.id, undefined, 48).entries;
    const chatEntries = tail.filter(isChatEntry);
    let newestChat = chatEntries.length > 0 ? chatEntries[chatEntries.length - 1]! : null;
    if (!newestChat) {
      const fallbackRow = this.db
        .prepare(
          `SELECT payload_json FROM transcript_entries
           WHERE agent_id = ? AND branched = 0
             AND kind IN ('message', 'send-message', 'agent-message', 'user-attachment', 'voice-call', 'voice-call-receipt')
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(rec.id) as { payload_json: string } | undefined;
      if (fallbackRow) {
        const parsed = safeJsonParse<TolerantTranscriptEntry | null>(fallbackRow.payload_json, null);
        if (parsed && isChatEntry(parsed)) newestChat = parsed;
      }
    }
    const newestAny = tail.length > 0 ? tail[tail.length - 1]! : null;

    let lastEntry: LastEntry | null = null;
    let lastMessageId: string | null = null;
    let lastMessagePreview: string | null = null;
    let lastMessageAuthorId: string | null = null;
    let lastMessagePreviewSource: 'user' | 'assistant' | null = null;
    let lastMessageAt: number | null = null;

    if (newestChat) {
      lastMessageAt = newestChat.timestampMs ?? null;
      lastMessageId = newestChat.id ?? null;
      const isUserChat =
        newestChat.kind === 'user-attachment' ||
        (newestChat.kind === 'message' && (newestChat as { role?: string }).role === 'user');
      if (isUserChat) {
        lastMessageAuthorId = 'user';
        lastMessagePreviewSource = 'user';
      } else {
        const author = (newestChat as { author?: { id?: string } }).author;
        lastMessageAuthorId = typeof author?.id === 'string' && author.id.length > 0 ? author.id : null;
        lastMessagePreviewSource = 'assistant';
      }

      if (newestChat.kind === 'message') {
        const rawText = String((newestChat as { content?: string }).content ?? '');
        const text = isUserChat ? rawText : stripThinkTagBlocks(rawText);
        lastEntry = { kind: 'text', text };
        lastMessagePreview = text.slice(0, 200);
      } else if (newestChat.kind === 'send-message') {
        const msg = (newestChat as { message?: Record<string, unknown> }).message ?? {};
        const msgType = String(msg.type ?? 'text');
        const atts = Array.isArray(msg.attachments) ? (msg.attachments as Record<string, unknown>[]) : [];
        if (msgType === 'image' || atts.length > 0) {
          const counts = new Map<string, number>();
          for (const a of atts) {
            const k = String(a.kind ?? extensionToKind(String(a.fileName ?? ''), String(a.mimeType ?? '')));
            counts.set(k, (counts.get(k) ?? 0) + 1);
          }
          if (counts.size === 0) counts.set('image', 1);
          const kinds = [...counts.entries()].map(([kind, count]) => ({ kind, count }));
          const total = kinds.reduce((acc, k) => acc + k.count, 0);
          lastEntry = { kind: 'attachment', count: total, kinds };
          const nonEmptyStr = (v: unknown): string => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : '');
          const previewText =
            stripThinkTagBlocks(nonEmptyStr(msg.content)) ||
            nonEmptyStr(msg.caption) ||
            nonEmptyStr(atts[0]?.transcript) ||
            `[${kinds[0]?.kind ?? 'attachment'}]`;
          lastMessagePreview = previewText.slice(0, 200);
        } else {
          const text = stripThinkTagBlocks(String(msg.content ?? msg.text ?? msg.title ?? ''));
          lastEntry = { kind: 'text', text };
          lastMessagePreview = text.slice(0, 200);
        }
      } else if (newestChat.kind === 'user-attachment') {
        const fileName = String((newestChat as { file_name?: string }).file_name ?? 'file');
        const mime = (newestChat as { mimeType?: string }).mimeType;
        const k = extensionToKind(fileName, mime);
        lastEntry = { kind: 'attachment', count: 1, kinds: [{ kind: k, count: 1 }] };
        lastMessagePreview = `[${k}] ${fileName}`;
      } else if (newestChat.kind === 'voice-call' || newestChat.kind === 'voice-call-receipt') {
        const vc = newestChat as { summary?: unknown; durationMs?: unknown };
        const rawSummary = typeof vc.summary === 'string' && vc.summary.trim().length > 0 ? vc.summary.trim() : '';
        const secs =
          typeof vc.durationMs === 'number' && Number.isFinite(vc.durationMs)
            ? Math.max(0, Math.round(vc.durationMs / 1000))
            : 0;
        const summary = rawSummary || `Voice call (${secs}s)`;
        lastEntry = { kind: 'text', text: `[Voice call]: ${summary}`.slice(0, 200) };
        lastMessagePreview = summary.slice(0, 200);
      }
    }

    const sendMessages = tail.filter((e) => e.kind === 'send-message');
    let pushMessageContent: PushMessageContent | null = null;
    if (sendMessages.length >= 2) {
      const pred = sendMessages[sendMessages.length - 2]!;
      const latest = sendMessages[sendMessages.length - 1]! as Record<string, unknown>;
      pushMessageContent = {
        v: 1,
        predecessorMessageId: pred.id ?? '',
        message: {
          kind: 'send-message',
          id: String(latest.id),
          message: (latest.message as Record<string, unknown>) ?? { type: 'text', content: '' },
          ...(latest.author ? { author: latest.author as { id: string; name: string; kind?: string } } : {}),
          ...(typeof latest.replyTo === 'string' ? { replyTo: latest.replyTo } : {}),
          ...(typeof latest.batchId === 'string' ? { batchId: latest.batchId } : {}),
          ...(latest.voice_memo ? { voice_memo: true } : {}),
          timestampMs: Number(latest.timestampMs),
        },
      };
    }

    let avatarDataUrl: string | null = null;
    const hasAvatarFile = Boolean(rec.avatarPath && fs.existsSync(rec.avatarPath));
    if (!slimAvatar && hasAvatarFile && rec.avatarPath) {
      const b64 = fs.readFileSync(rec.avatarPath).toString('base64');
      avatarDataUrl = `data:image/png;base64,${b64}`;
    }

    const pendingAction = derivePendingAction(tail, Date.now());
    const memberIds = rec.isGroup ? this.getGroupMemberIds(rec.id) : [];

    let activeProgress = rec.activeProgress;
    if (activeProgress && typeof activeProgress === 'object') {
      const ap = activeProgress as Record<string, unknown>;
      const storedWorkers =
        typeof ap.runningWorkers === 'number' && Number.isFinite(ap.runningWorkers)
          ? ap.runningWorkers
          : 0;
      const liveWorkersList = this.getLiveWorkersForAgent
        ? this.getLiveWorkersForAgent(rec.id)
        : null;
      const liveWorkers = liveWorkersList ? liveWorkersList.length : storedWorkers;
      const storedJobs =
        typeof ap.runningJobs === 'number' && Number.isFinite(ap.runningJobs)
          ? ap.runningJobs
          : 0;
      const liveJobs = this.getLiveBackgroundJobsForAgent
        ? this.getLiveBackgroundJobsForAgent(rec.id).filter((j) => j.status === 'running').length
        : storedJobs;
      const open = Number(ap.open ?? 0);
      const blocked = Number(ap.blocked ?? 0);
      const pendingApprovals = Number(ap.pendingApprovals ?? 0);
      const planStatus = typeof ap.planStatus === 'string' ? ap.planStatus : '';
      const goalStatus = typeof ap.goalStatus === 'string' ? ap.goalStatus : '';
      const hasLiveStep = Boolean(rec.isRunning && ap.liveStep && typeof ap.liveStep === 'object');
      const hasPlanSignal = planStatus === 'awaiting_approval' || planStatus === 'planning';
      const hasGoalSignal = goalStatus === 'active' || goalStatus === 'blocked';
      const hasAnySignal =
        open > 0 ||
        blocked > 0 ||
        liveWorkers > 0 ||
        liveJobs > 0 ||
        hasLiveStep ||
        pendingApprovals > 0 ||
        hasPlanSignal ||
        hasGoalSignal;
      if (!hasAnySignal) {
        activeProgress = null;
      } else {
        let next: Record<string, unknown> = { ...ap };
        if (!rec.isRunning && next.liveStep !== undefined) {
          delete next.liveStep;
        }
        const totalBg = liveWorkers + liveJobs;
        const nextLane: 'main' | 'worker' | 'hybrid' | undefined =
          totalBg > 0 && rec.isRunning ? 'hybrid' : totalBg > 0 ? 'worker' : rec.isRunning ? 'main' : undefined;
        if (!rec.isRunning && totalBg === 0 && (ap.phase === 'working' || storedWorkers > 0 || storedJobs > 0)) {
          next = {
            ...next,
            phase:
              pendingApprovals > 0 || planStatus === 'awaiting_approval' || goalStatus === 'blocked' || blocked > 0
                ? 'blocked'
                : open > 0 || hasGoalSignal || hasPlanSignal
                  ? 'waiting'
                  : 'idle',
            runningWorkers: 0,
            runningJobs: 0,
          };
        } else {
          if (this.getLiveWorkersForAgent && liveWorkers !== storedWorkers) {
            next = {
              ...next,
              runningWorkers: liveWorkers,
              ...(liveWorkers > 0 && ap.phase !== 'blocked' ? { phase: 'working' } : {}),
            };
          }
          if (this.getLiveBackgroundJobsForAgent && liveJobs !== storedJobs) {
            next = {
              ...next,
              runningJobs: liveJobs,
              ...(liveJobs > 0 && ap.phase !== 'blocked' ? { phase: 'working' } : {}),
            };
          }
          if (nextLane && next.lane !== nextLane) {
            next = { ...next, lane: nextLane };
          }
        }
        const curSummary = typeof next.summary === 'string' ? next.summary.trim() : '';
        const curTitle = typeof next.title === 'string' ? next.title.trim() : '';
        if (
          (open > 0 || blocked > 0) &&
          (!curTitle || LEGACY_TASK_COUNTER_RE.test(curSummary))
        ) {
          const lead = pickLeadOpenTask(this.listAgentTasks(rec.id));
          const shortTitle = formatTaskShortTitle(lead?.title, 36);
          if (shortTitle) {
            next = {
              ...next,
              title: shortTitle,
              summary: shortTitle,
            };
          }
        }
        activeProgress = next;
      }
    }

    const ownerUser = rec.ownerUserId ? this.getUserById(rec.ownerUserId) : null;
    const avatarSig = hasAvatarFile ? this.signAvatarUrl(rec.id, rec.avatarVersion) : '';
    return {
      id: rec.id,
      name: rec.name,
      title: rec.title,
      description: rec.description,
      instructions: rec.instructions ?? '',
      role: rec.role,
      ownerUserId: rec.ownerUserId,
      ...(ownerUser ? { ownerUsername: ownerUser.username, ownerDisplayName: ownerUser.displayName } : {}),
      avatarDataUrl,
      avatarUrl: hasAvatarFile ? `/avatars/${encodeURIComponent(rec.id)}?v=${rec.avatarVersion}&sig=${avatarSig}` : null,
      avatarVersion: hasAvatarFile ? rec.avatarVersion : null,
      avatarShape: rec.avatarShape,
      avatarColor: rec.avatarColor,
      avatarStyle: normalizeAvatarStyle(rec.avatarStyle),
      createdAt: rec.createdAtMs,
      createdAtMs: rec.createdAtMs,
      updatedAt: rec.updatedAtMs,
      updatedAtMs: rec.updatedAtMs,
      isActive: rec.isActive,
      isRunning: rec.isRunning,
      isComposingMessage: rec.isComposingMessage,
      lastEntry,
      lastMessageId,
      lastMessagePreview,
      lastMessagePreviewSource,
      lastMessageAuthorId,
      lastMessageAt,
      pushMessageContent,
      newestEntryId: newestAny?.id ?? null,
      hasUnread: rec.hasUnread,
      unreadCount: rec.unreadCount,
      unreadThreadCount: 0,
      snapshotEpoch: this.snapshotEpoch,
      snapshotSeq: ++this.snapshotSeqCounter,
      lastViewedAt: rec.lastViewedAtMs,
      lastActivityAt: rec.lastActivityAtMs || rec.updatedAtMs,
      awaitingUserResponse: rec.awaitingUserResponse,
      pendingAction,
      activeProgress,
      notificationsEnabled: rec.notificationsEnabled,
      notifyOnUpdatesEnabled: rec.notifyOnUpdatesEnabled,
      isHiddenFromSidebar: rec.isHiddenFromSidebar,
      origin: rec.origin,
      isMain: this.getMainAgentId(rec.ownerUserId) === rec.id,
      isGroup: rec.isGroup,
      memberIds,
    };
  }

  getMainAgentId(userId: string): string | null {
    const row = this.db
      .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
      .get(`user:${userId}`) as { settings_json: string } | undefined;
    if (!row) return null;
    const parsed = safeJsonParse<Record<string, unknown>>(row.settings_json, {});
    return typeof parsed.mainAgentId === 'string' && parsed.mainAgentId.trim()
      ? parsed.mainAgentId.trim()
      : null;
  }

  setMainAgentId(userId: string, agentId: string | null): void {
    const now = Date.now();
    const row = this.db
      .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
      .get(`user:${userId}`) as { settings_json: string } | undefined;
    const cur = safeJsonParse<Record<string, unknown>>(row?.settings_json, {});
    cur.mainAgentId = agentId;
    this.db
      .prepare(
        'INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms',
      )
      .run(`user:${userId}`, JSON.stringify(cur), now);
  }

  listTrays(userId: string) {
    const rows = this.db
      .prepare('SELECT * FROM trays WHERE user_id = ? AND COALESCE(dismissed, 0) = 0 ORDER BY created_at_ms DESC')
      .all(userId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      agentId: r.agent_id ? String(r.agent_id) : null,
      category: String(r.category ?? r.kind ?? 'system'),
      severity: (r.severity === 'info' || r.severity === 'error' ? r.severity : 'warning') as 'info' | 'warning' | 'error',
      kind: String(r.kind ?? r.category ?? 'system'),
      title: String(r.title ?? ''),
      body: String(r.body ?? ''),
      resourceId: r.resource_id ? String(r.resource_id) : null,
      actionLabel: r.action_label ? String(r.action_label) : null,
      deepLink: r.deep_link ? String(r.deep_link) : null,
      dismissed: Boolean(r.dismissed),
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  addTray(params: {
    userId: string;
    agentId?: string | null;
    category: string;
    severity?: 'info' | 'warning' | 'error';
    title: string;
    body: string;
    resourceId?: string | null;
    actionLabel?: string | null;
    deepLink?: string | null;
  }): string {
    const id = `tray-${uuid().slice(0, 12)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO trays (id, user_id, agent_id, title, body, kind, category, severity, resource_id, action_label, deep_link, dismissed, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        id,
        params.userId,
        params.agentId ?? null,
        params.title,
        params.body,
        params.category,
        params.category,
        params.severity ?? 'warning',
        params.resourceId ?? null,
        params.actionLabel ?? null,
        params.deepLink ?? null,
        now,
      );
    return id;
  }

  dismissTray(userId: string, trayId: string): void {
    this.db.prepare('UPDATE trays SET dismissed = 1 WHERE id = ? AND user_id = ?').run(trayId, userId);
  }

  clearTrays(userId: string): void {
    this.db.prepare('UPDATE trays SET dismissed = 1 WHERE user_id = ?').run(userId);
  }

  private mapAgentRecord(r: Record<string, unknown>): AgentRecord {
    return {
      id: String(r.id),
      ownerUserId: String(r.owner_user_id),
      name: String(r.name),
      title: String(r.title ?? ''),
      description: String(r.description ?? ''),
      instructions: typeof r.instructions === 'string' ? r.instructions : '',
      role: String(r.role ?? 'assistant'),
      avatarPath: typeof r.avatar_path === 'string' ? r.avatar_path : null,
      avatarVersion: Number(r.avatar_version ?? 1),
      avatarShape: String(r.avatar_shape ?? 'circle'),
      avatarColor: String(r.avatar_color ?? 'blue'),
      avatarStyle: normalizeAvatarStyle(typeof r.avatar_style === 'string' ? r.avatar_style : undefined),
      isActive: Boolean(r.is_active),
      isRunning: Boolean(r.is_running),
      isComposingMessage: Boolean(r.is_composing_message),
      hasUnread: Boolean(r.has_unread),
      unreadCount: Number(r.unread_count ?? 0),
      lastViewedAtMs: Number(r.last_viewed_at_ms ?? 0),
      lastActivityAtMs: Number(r.last_activity_at_ms ?? 0),
      awaitingUserResponse: r.awaiting_user_response_json
        ? safeJsonParse(String(r.awaiting_user_response_json), null)
        : null,
      activeProgress: r.active_progress_json
        ? safeJsonParse(String(r.active_progress_json), null)
        : null,
      notificationsEnabled: Boolean(r.notifications_enabled),
      notifyOnUpdatesEnabled: Boolean(r.notify_on_updates_enabled),
      isHiddenFromSidebar: Boolean(r.is_hidden_from_sidebar),
      origin: String(r.origin ?? 'user'),
      isGroup: Boolean(r.is_group),
      voice: safeJsonParse(String(r.voice_json ?? '{}'), {}),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  /* ------------------------------ Transcript ----------------------------- */

  nextSeq(agentId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM transcript_entries WHERE agent_id = ?')
      .get(agentId) as { m: number };
    return row.m + 1;
  }

  getLatestVisibleBotEntryTimestampMsAfterSeq(agentId: string, afterSeq: number): number | null {
    const rows = this.db
      .prepare(
        `SELECT payload_json, timestamp_ms FROM transcript_entries
         WHERE agent_id = ? AND seq > ? AND branched = 0
         ORDER BY seq DESC LIMIT 200`,
      )
      .all(agentId, afterSeq) as Array<{ payload_json: string; timestamp_ms: number }>;
    for (const row of rows) {
      const parsed = safeJsonParse<TolerantTranscriptEntry | null>(row.payload_json, null);
      if (parsed && isVisibleBotChatEntry(parsed)) {
        return typeof parsed.timestampMs === 'number' && Number.isFinite(parsed.timestampMs)
          ? parsed.timestampMs
          : Number(row.timestamp_ms ?? 0);
      }
    }
    return null;
  }

  getLatestVisibleBotReplyAfterSeq(
    agentId: string,
    afterSeq: number,
  ): { timestampMs: number; preview: string } | null {
    const rows = this.db
      .prepare(
        `SELECT payload_json, timestamp_ms FROM transcript_entries
         WHERE agent_id = ? AND seq > ? AND branched = 0
         ORDER BY seq DESC LIMIT 200`,
      )
      .all(agentId, afterSeq) as Array<{ payload_json: string; timestamp_ms: number }>;
    for (const row of rows) {
      const parsed = safeJsonParse<TolerantTranscriptEntry | null>(row.payload_json, null);
      if (!parsed) continue;
      const preview = extractBotReplyPreview(parsed);
      if (preview !== null) {
        const timestampMs =
          typeof parsed.timestampMs === 'number' && Number.isFinite(parsed.timestampMs)
            ? parsed.timestampMs
            : Number(row.timestamp_ms ?? 0);
        return { timestampMs, preview };
      }
    }
    return null;
  }

  /** Who posted what (`send-message`) after `afterSeq`, oldest first. `text` is empty for cards and files. */
  listBotPostsAfterSeq(agentId: string, afterSeq: number): Array<{ authorId: string | null; text: string }> {
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM transcript_entries
         WHERE agent_id = ? AND seq > ? AND branched = 0 AND kind = 'send-message'
         ORDER BY seq`,
      )
      .all(agentId, afterSeq) as Array<{ payload_json: string }>;
    return rows.map((row) => {
      const post = safeJsonParse<{ author?: { id?: unknown }; message?: { content?: unknown } }>(row.payload_json, {});
      const authorId = post.author?.id;
      const text = post.message?.content;
      return { authorId: typeof authorId === 'string' ? authorId : null, text: typeof text === 'string' ? text : '' };
    });
  }

  appendTranscriptEntry(agentId: string, entry: TolerantTranscriptEntry): TolerantTranscriptEntry {
    const tx = this.db.transaction(() => {
      const seq = typeof entry.seq === 'number' && entry.seq > 0 ? entry.seq : this.nextSeq(agentId);
      const ts = typeof entry.timestampMs === 'number' ? entry.timestampMs : Date.now();
      const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : uuid();
      const full = { ...entry, id, seq, timestampMs: ts } as TolerantTranscriptEntry;
      this.db
        .prepare(
          `INSERT INTO transcript_entries
           (id, agent_id, seq, kind, timestamp_ms, branched, client_nonce, batch_id, request_id, reply_to, payload_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          agentId,
          seq,
          full.kind,
          ts,
          (full as { branched?: boolean }).branched ? 1 : 0,
          (full as { clientNonce?: string }).clientNonce ?? null,
          (full as { batchId?: string }).batchId ?? null,
          (full as { requestId?: string }).requestId ?? null,
          (full as { replyTo?: string }).replyTo ?? null,
          JSON.stringify(full),
        );
      if (!(full as { streaming?: boolean }).streaming) {
        this.search.indexTranscriptEntry(agentId, full);
      }
      return full;
    });
    return tx();
  }

  updateTranscriptEntry(
    agentId: string,
    entry: TolerantTranscriptEntry,
    opts?: { skipSearchIndex?: boolean; knownSeq?: number; knownTimestampMs?: number },
  ): TolerantTranscriptEntry {
    const id = String(entry.id);
    const hasSeq = typeof entry.seq === 'number' || typeof opts?.knownSeq === 'number';
    const hasTs = typeof entry.timestampMs === 'number' || typeof opts?.knownTimestampMs === 'number';
    const existing = hasSeq && hasTs ? null : this.getTranscriptEntry(agentId, id);
    const seq = typeof entry.seq === 'number' ? entry.seq : opts?.knownSeq ?? existing?.seq ?? this.nextSeq(agentId);
    const ts = typeof entry.timestampMs === 'number' ? entry.timestampMs : opts?.knownTimestampMs ?? existing?.timestampMs ?? Date.now();
    const full = { ...entry, id, seq, timestampMs: ts } as TolerantTranscriptEntry;
    this.db
      .prepare(
        `INSERT INTO transcript_entries
           (id, agent_id, seq, kind, timestamp_ms, branched, client_nonce, batch_id, request_id, reply_to, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, id) DO UPDATE SET
           kind = excluded.kind,
           branched = excluded.branched,
           payload_json = excluded.payload_json`,
      )
      .run(
        id,
        agentId,
        seq,
        full.kind,
        ts,
        (full as { branched?: boolean }).branched ? 1 : 0,
        (full as { clientNonce?: string }).clientNonce ?? null,
        (full as { batchId?: string }).batchId ?? null,
        (full as { requestId?: string }).requestId ?? null,
        (full as { replyTo?: string }).replyTo ?? null,
        JSON.stringify(full),
      );
    if (!opts?.skipSearchIndex && !(full as { streaming?: boolean }).streaming) {
      this.search.indexTranscriptEntry(agentId, full);
    }
    return full;
  }

  getTranscriptEntry(agentId: string, entryId: string): TolerantTranscriptEntry | null {
    const r = this.db
      .prepare('SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND id = ?')
      .get(agentId, entryId) as { payload_json: string } | undefined;
    return r ? safeJsonParse<TolerantTranscriptEntry | null>(r.payload_json, null) : null;
  }

  getTranscriptTail(
    agentId: string,
    beforeSeq?: number,
    limit = 500,
  ): { entries: TolerantTranscriptEntry[]; nextBeforeSeq?: number } {
    const capped = Math.max(1, Math.min(5000, limit));
    const rows =
      beforeSeq !== undefined
        ? (this.db
            .prepare(
              "SELECT seq, payload_json FROM transcript_entries WHERE agent_id = ? AND seq < ? AND kind NOT IN ('reasoning', 'thinking', 'runtime-context') ORDER BY seq DESC LIMIT ?",
            )
            .all(agentId, beforeSeq, capped + 1) as { seq: number; payload_json: string }[])
        : (this.db
            .prepare(
              "SELECT seq, payload_json FROM transcript_entries WHERE agent_id = ? AND kind NOT IN ('reasoning', 'thinking', 'runtime-context') ORDER BY seq DESC LIMIT ?",
            )
            .all(agentId, capped + 1) as { seq: number; payload_json: string }[]);

    const hasMore = rows.length > capped;
    const sliced = hasMore ? rows.slice(0, capped) : rows;
    sliced.reverse(); // ascending by seq
    const entries = sliced.map((r) => sanitizeTranscriptEntryForRead(JSON.parse(r.payload_json) as TolerantTranscriptEntry));
    const nextBeforeSeq = hasMore && entries.length > 0 ? entries[0]!.seq : undefined;
    return nextBeforeSeq !== undefined ? { entries, nextBeforeSeq } : { entries };
  }

  getPromptBaseline(cacheKey: string): {
    cacheKey: string;
    agentId: string;
    staticDigest: string;
    pinnedSystemPrompt: string;
    initialRuntimeDigest: string;
    lastRuntimeSectionsJson: string;
    lastRuntimeDigest: string;
    updatedAtMs: number;
  } | null {
    const r = this.db
      .prepare('SELECT * FROM prompt_baselines WHERE cache_key = ?')
      .get(cacheKey) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      cacheKey: String(r.cache_key),
      agentId: String(r.agent_id),
      staticDigest: String(r.static_digest),
      pinnedSystemPrompt: String(r.pinned_system_prompt),
      initialRuntimeDigest: String(r.initial_runtime_digest),
      lastRuntimeSectionsJson: String(r.last_runtime_sections_json),
      lastRuntimeDigest: String(r.last_runtime_digest),
      updatedAtMs: Number(r.updated_at_ms ?? 0),
    };
  }

  upsertPromptBaseline(row: {
    cacheKey: string;
    agentId: string;
    staticDigest: string;
    pinnedSystemPrompt: string;
    initialRuntimeDigest: string;
    lastRuntimeSectionsJson: string;
    lastRuntimeDigest: string;
    updatedAtMs?: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO prompt_baselines (
           cache_key, agent_id, static_digest, pinned_system_prompt,
           initial_runtime_digest, last_runtime_sections_json, last_runtime_digest, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           agent_id = excluded.agent_id,
           static_digest = excluded.static_digest,
           pinned_system_prompt = excluded.pinned_system_prompt,
           initial_runtime_digest = excluded.initial_runtime_digest,
           last_runtime_sections_json = excluded.last_runtime_sections_json,
           last_runtime_digest = excluded.last_runtime_digest,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        row.cacheKey,
        row.agentId,
        row.staticDigest,
        row.pinnedSystemPrompt,
        row.initialRuntimeDigest,
        row.lastRuntimeSectionsJson,
        row.lastRuntimeDigest,
        row.updatedAtMs ?? Date.now(),
      );
  }

  clearPromptBaselines(agentId: string): void {
    this.db.prepare('DELETE FROM prompt_baselines WHERE agent_id = ?').run(agentId);
  }

  getLatestActiveCompaction(
    agentId: string,
  ): { seq: number; id: string; summary: string; compactedThroughSeq?: number; timestampMs?: number } | null {
    const row = this.db
      .prepare(
        "SELECT seq, id, timestamp_ms, payload_json FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND kind = 'context-compaction' ORDER BY seq DESC LIMIT 1",
      )
      .get(agentId) as { seq: number; id: string; timestamp_ms: number; payload_json: string } | undefined;
    if (!row) return null;
    const parsed = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
    const summary = typeof parsed.summary === 'string' ? parsed.summary : '';
    const compactedThroughSeq =
      typeof parsed.compactedThroughSeq === 'number' && Number.isFinite(parsed.compactedThroughSeq)
        ? parsed.compactedThroughSeq
        : undefined;
    return {
      seq: row.seq,
      id: row.id,
      summary,
      ...(compactedThroughSeq !== undefined ? { compactedThroughSeq } : {}),
      timestampMs: row.timestamp_ms,
    };
  }

  getActiveTranscriptAfterSeq(
    agentId: string,
    afterSeq: number,
    limit = 200,
    opts?: { windowStride?: number; excludeTurnMarkers?: boolean },
  ): TolerantTranscriptEntry[] {
    const capped = Math.max(1, Math.min(5000, limit));
    const kindFilter = opts?.excludeTurnMarkers
      ? "kind NOT IN ('reasoning', 'thinking', 'context-compaction', 'turn-started', 'turn-ended')"
      : "kind NOT IN ('reasoning', 'thinking', 'context-compaction')";
    let keepCount = capped;
    const rawStride = opts?.windowStride;
    if (typeof rawStride === 'number' && Number.isFinite(rawStride) && rawStride >= 1 && rawStride < capped) {
      const stride = Math.max(1, Math.min(capped - 1, Math.floor(rawStride)));
      const countRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND seq > ? AND ${kindFilter}`,
        )
        .get(agentId, afterSeq) as { cnt: number } | undefined;
      const total = countRow?.cnt ?? 0;
      const dropCount = total > capped ? Math.ceil((total - capped) / stride) * stride : 0;
      keepCount = Math.max(1, total - dropCount);
    }
    const rows = this.db
      .prepare(
        `SELECT seq, payload_json FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND seq > ? AND ${kindFilter} ORDER BY seq DESC LIMIT ?`,
      )
      .all(agentId, afterSeq, keepCount) as { seq: number; payload_json: string }[];
    rows.reverse();
    return rows.map((r) => JSON.parse(r.payload_json) as TolerantTranscriptEntry);
  }

  getTranscriptWindowForDisplay(
    agentId: string,
    beforeSeq?: number,
    limit = 80,
  ): { entries: TolerantTranscriptEntry[]; nextBeforeSeq?: number } {
    const capped = Math.max(1, Math.min(500, limit));
    const hasBefore = beforeSeq !== undefined;
    const visWhere =
      "kind NOT IN ('reasoning', 'thinking', 'runtime-context', 'tool-call', 'tool-result', 'turn-started', 'turn-ended') OR (kind = 'turn-ended' AND payload_json LIKE '%\"status\":\"error\"%')";

    const visibleSeqRows = hasBefore
      ? (this.db
          .prepare(
            `SELECT seq FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND seq < ? AND (${visWhere}) ORDER BY seq DESC LIMIT ?`,
          )
          .all(agentId, beforeSeq, capped + 1) as { seq: number }[])
      : (this.db
          .prepare(
            `SELECT seq FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND (${visWhere}) ORDER BY seq DESC LIMIT ?`,
          )
          .all(agentId, capped + 1) as { seq: number }[]);

    if (visibleSeqRows.length === 0) {
      return this.getTranscriptTail(agentId, beforeSeq, Math.min(40, capped));
    }

    const hasMore = visibleSeqRows.length > capped;
    const keptRows = hasMore ? visibleSeqRows.slice(0, capped) : visibleSeqRows;
    const minVisibleSeq = keptRows[keptRows.length - 1]!.seq;
    const nextBeforeSeq = hasMore ? minVisibleSeq : undefined;

    const rangeRows = hasBefore
      ? (this.db
          .prepare(
            "SELECT seq, kind, payload_json FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND seq >= ? AND seq < ? AND kind NOT IN ('reasoning', 'thinking', 'runtime-context') ORDER BY seq ASC",
          )
          .all(agentId, minVisibleSeq, beforeSeq) as { seq: number; kind: string; payload_json: string }[])
      : (this.db
          .prepare(
            "SELECT seq, kind, payload_json FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND seq >= ? AND kind NOT IN ('reasoning', 'thinking', 'runtime-context') ORDER BY seq ASC",
          )
          .all(agentId, minVisibleSeq) as { seq: number; kind: string; payload_json: string }[]);

    // Keep latest turn's turn-started / turn-ended when loading newest window so active/error indicators stay accurate.
    let latestTurnRowSeq: number | null = null;
    if (!hasBefore) {
      for (let i = rangeRows.length - 1; i >= 0; i -= 1) {
        if (rangeRows[i]!.kind === 'turn-started' || rangeRows[i]!.kind === 'turn-ended') {
          latestTurnRowSeq = rangeRows[i]!.seq;
          break;
        }
      }
    }

    // Collect screenshot-bearing tool-results (and their paired tool-calls) + up to newest 16 tool rows on initial window.
    const includeToolSeqs = new Set<number>();
    const screenshotCallIds = new Set<string>();
    const toolRows: { seq: number; kind: string; payload_json: string }[] = [];
    for (const r of rangeRows) {
      if (r.kind === 'tool-call' || r.kind === 'tool-result') {
        toolRows.push(r);
        if (
          r.kind === 'tool-result' &&
          (r.payload_json.includes('screenshotUrl') ||
            r.payload_json.includes('imageUrl') ||
            r.payload_json.includes('screenshotPath'))
        ) {
          includeToolSeqs.add(r.seq);
          const parsed = safeJsonParse<Record<string, unknown> | null>(r.payload_json, null);
          const callId =
            typeof parsed?.toolCallId === 'string'
              ? parsed.toolCallId
              : typeof parsed?.callId === 'string'
                ? parsed.callId
                : '';
          if (callId) screenshotCallIds.add(callId);
        }
      }
    }
    if (screenshotCallIds.size > 0) {
      for (const r of toolRows) {
        if (r.kind !== 'tool-call') continue;
        const parsed = safeJsonParse<Record<string, unknown> | null>(r.payload_json, null);
        const callId =
          typeof parsed?.toolCallId === 'string'
            ? parsed.toolCallId
            : typeof parsed?.callId === 'string'
              ? parsed.callId
              : '';
        if (callId && screenshotCallIds.has(callId)) includeToolSeqs.add(r.seq);
      }
    }
    if (!hasBefore) {
      const start = Math.max(0, toolRows.length - 16);
      for (let i = start; i < toolRows.length; i += 1) {
        includeToolSeqs.add(toolRows[i]!.seq);
      }
    }

    const entries: TolerantTranscriptEntry[] = [];
    for (const r of rangeRows) {
      if (r.kind === 'tool-call' || r.kind === 'tool-result') {
        if (!includeToolSeqs.has(r.seq)) continue;
      } else if (r.kind === 'turn-started') {
        if (r.seq !== latestTurnRowSeq) continue;
      } else if (r.kind === 'turn-ended') {
        const isErr = r.payload_json.includes('"status":"error"');
        if (!isErr && r.seq !== latestTurnRowSeq) continue;
      }
      entries.push(sanitizeTranscriptEntryForRead(JSON.parse(r.payload_json) as TolerantTranscriptEntry));
    }

    return nextBeforeSeq !== undefined ? { entries, nextBeforeSeq } : { entries };
  }

  getAgentExchange(agentId: string, peerAgentId: string, limit = 100): TolerantTranscriptEntry[] {
    const capped = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM transcript_entries
         WHERE agent_id = ? AND branched = 0
           AND kind IN ('message', 'agent-message', 'send-message')
         ORDER BY seq ASC`,
      )
      .all(agentId) as { payload_json: string }[];
    const matches: TolerantTranscriptEntry[] = [];
    for (const r of rows) {
      const entry = safeJsonParse<TolerantTranscriptEntry | null>(r.payload_json, null);
      if (!entry) continue;
      const fromId = (entry as { fromAgent?: { id?: string } }).fromAgent?.id;
      const toId = (entry as { toAgent?: { id?: string } }).toAgent?.id;
      if (fromId === peerAgentId || toId === peerAgentId) {
        matches.push(entry);
      }
    }
    return matches.slice(-capped);
  }

  deleteTranscriptEntries(agentId: string, ids: string[]): string[] {
    const deleted: string[] = [];
    const tx = this.db.transaction(() => {
      const del = this.db.prepare('DELETE FROM transcript_entries WHERE agent_id = ? AND id = ?');
      for (const id of ids) {
        const res = del.run(agentId, id);
        if (res.changes > 0) deleted.push(id);
      }
    });
    tx();
    for (const id of deleted) {
      try {
        this.search.removeTranscriptEntry(agentId, id);
      } catch {
        // non-fatal search index cleanup
      }
    }
    return deleted;
  }

  countTranscriptEntries(agentId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM transcript_entries WHERE agent_id = ?')
      .get(agentId) as { c: number };
    return row.c;
  }

  markBranchedAfter(agentId: string, toEntryId: string): boolean {
    return this.markBranchedAfterReturningIds(agentId, toEntryId).ok;
  }

  markBranchedAfterReturningIds(agentId: string, toEntryId: string): { ok: boolean; branchedIds: string[] } {
    const target = this.getTranscriptEntry(agentId, toEntryId);
    if (!target || typeof target.seq !== 'number') return { ok: false, branchedIds: [] };
    const branchedIds = this.markBranchedFromSeq(agentId, target.seq + 1);
    return { ok: true, branchedIds };
  }

  markBranchedFromSeq(agentId: string, minSeq: number, compactionBoundarySeq?: number): string[] {
    const compactionBoundary = compactionBoundarySeq ?? minSeq;
    const rows = this.db
      .prepare(
        'SELECT id, kind, payload_json FROM transcript_entries WHERE agent_id = ? AND seq >= ? AND branched = 0 ORDER BY seq ASC',
      )
      .all(agentId, minSeq) as { id: string; kind: string; payload_json: string }[];
    const ids: string[] = [];
    const tx = this.db.transaction(() => {
      const upd = this.db.prepare(
        'UPDATE transcript_entries SET branched = 1, payload_json = ? WHERE agent_id = ? AND id = ?',
      );
      for (const r of rows) {
        const obj = JSON.parse(r.payload_json) as Record<string, unknown>;
        if (r.kind === 'context-compaction') {
          const compactedThroughSeq = obj.compactedThroughSeq;
          // A compaction checkpoint whose compacted range lies strictly before the compaction
          // boundary contains no discarded history and must stay active instead of being voided.
          // The boundary defaults to minSeq; editMessage passes the edited message's own seq so a
          // checkpoint that compacted that (now-modified) message is still branched.
          if (
            typeof compactedThroughSeq === 'number' &&
            Number.isFinite(compactedThroughSeq) &&
            compactedThroughSeq < compactionBoundary
          ) {
            continue;
          }
        }
        obj.branched = true;
        upd.run(JSON.stringify(obj), agentId, r.id);
        ids.push(r.id);
      }
    });
    tx();
    for (const id of ids) {
      try {
        this.search.removeTranscriptEntry(agentId, id);
      } catch {
        // non-fatal search index cleanup
      }
    }
    return ids;
  }

  /**
   * Undo the effect of auto-compaction checkpoints written before archiving stopped flagging
   * entries `branched`: those entries vanished from chat history and search although nothing had
   * superseded them. Only entries below the latest active checkpoint's boundary that are provably
   * archived are restored. A conversation whose hidden entries do not add up is left untouched
   * and reported instead of guessed at. Idempotent.
   */
  restoreCompactionArchivedEntries(): CompactionArchiveRestoreReport {
    const report: CompactionArchiveRestoreReport = {
      examinedAgents: 0,
      restoredEntries: 0,
      keptSupersededEntries: 0,
      ambiguousAgents: [],
    };
    const agentIds = (
      this.db
        .prepare("SELECT DISTINCT agent_id FROM transcript_entries WHERE kind = 'context-compaction'")
        .all() as { agent_id: string }[]
    ).map((r) => r.agent_id);
    const archivedByCheckpoints = this.db.prepare(
      `SELECT COALESCE(SUM(CAST(json_extract(payload_json, '$.compactedCount') AS INTEGER)), 0) AS archived
       FROM transcript_entries
       WHERE agent_id = ? AND kind = 'context-compaction'
         AND branched = 0
         AND json_type(payload_json, '$.compactedCount') = 'integer'
         AND json_extract(payload_json, '$.compactedThroughSeq') <= ?`,
    );
    const hiddenUpTo = this.db.prepare(
      "SELECT seq, id, payload_json FROM transcript_entries WHERE agent_id = ? AND branched = 1 AND kind != 'runtime-context' AND seq <= ? ORDER BY seq ASC",
    );
    const unbranch = this.db.prepare(
      'UPDATE transcript_entries SET branched = 0, payload_json = ? WHERE agent_id = ? AND id = ?',
    );

    for (const agentId of agentIds) {
      // A checkpoint without `compactedThroughSeq` (manual compaction) never hid anything.
      const boundary = this.getLatestActiveCompaction(agentId)?.compactedThroughSeq;
      if (typeof boundary !== 'number') continue;
      const hidden = hiddenUpTo.all(agentId, boundary) as { seq: number; id: string; payload_json: string }[];
      if (hidden.length === 0) continue;
      report.examinedAgents += 1;

      const superseded = this.supersededTranscriptSeqRanges(agentId);
      const provablySuperseded = hidden.filter((r) =>
        superseded.some(([from, to]) => r.seq >= from && r.seq < to),
      );
      const archived = (archivedByCheckpoints.get(agentId, boundary) as { archived: number }).archived;
      const unexplained = hidden.length - provablySuperseded.length - archived;
      if (unexplained > 0) {
        report.ambiguousAgents.push(agentId);
        continue;
      }

      const provablySupersededSeqs = new Set<number>(provablySuperseded.map((r) => r.seq));
      const restored: TolerantTranscriptEntry[] = [];
      this.db.transaction(() => {
        for (const row of hidden) {
          if (provablySupersededSeqs.has(row.seq)) continue;
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(row.payload_json) as Record<string, unknown>;
          } catch {
            continue;
          }
          delete payload.branched;
          unbranch.run(JSON.stringify(payload), agentId, row.id);
          restored.push({ ...payload, id: row.id, seq: row.seq } as TolerantTranscriptEntry);
        }
      })();
      for (const entry of restored) {
        try {
          this.search.indexTranscriptEntry(agentId, entry);
        } catch {
          // non-fatal search index rebuild
        }
      }
      report.restoredEntries += restored.length;
      report.keptSupersededEntries += provablySuperseded.length;
    }
    return report;
  }

  /**
   * Half-open `[from, to)` seq ranges that an edit with rerun or a regeneration cut out of a
   * conversation, derived only from marks those operations leave on the transcript itself: a
   * regeneration stamps its replacement with `regeneratedFromEntryId`; an edit stamps the edited
   * entry with `editedAtMs`, and its rerun opens a turn at once. A rollback leaves no mark, so it
   * is deliberately not inferred here.
   */
  private supersededTranscriptSeqRanges(agentId: string): Array<[number, number]> {
    type Row = { seq: number; payload: Record<string, unknown> };
    const rows = (
      this.db
        .prepare('SELECT seq, payload_json FROM transcript_entries WHERE agent_id = ? ORDER BY seq ASC')
        .all(agentId) as { seq: number; payload_json: string }[]
    ).flatMap((r): Row[] => {
      try {
        return [{ seq: r.seq, payload: JSON.parse(r.payload_json) as Record<string, unknown> }];
      } catch {
        return [];
      }
    });
    const isUserEntry = (p: Record<string, unknown>) =>
      (p.kind === 'message' && p.role === 'user') || p.kind === 'user-attachment';
    // An edit or regeneration cuts after the whole batch of user entries that share its batch id
    // or client nonce, exactly as `editMessage` and `regenerateMessage` do.
    const batchEndSeq = (index: number): number => {
      const first = rows[index]!.payload;
      for (let j = index + 1; j < rows.length; j += 1) {
        const next = rows[j]!.payload;
        const sameBatch =
          isUserEntry(next) &&
          ((Boolean(first.batchId) && next.batchId === first.batchId) ||
            (Boolean(first.clientNonce) && next.clientNonce === first.clientNonce));
        if (!sameBatch) return rows[j - 1]!.seq;
      }
      return rows[rows.length - 1]!.seq;
    };
    const userEntryBefore = (seq: number): Row | undefined => {
      for (let j = rows.length - 1; j >= 0; j -= 1) {
        if (rows[j]!.seq >= seq) continue;
        if (isUserEntry(rows[j]!.payload)) return rows[j];
      }
      return undefined;
    };

    const ranges: Array<[number, number]> = [];
    const byId = new Map(rows.map((r) => [r.payload.id, r] as const));
    const firstReplacementSeq = new Map<string, number>();
    for (const r of rows) {
      const origin = r.payload.regeneratedFromEntryId;
      if (typeof origin !== 'string') continue;
      firstReplacementSeq.set(origin, Math.min(firstReplacementSeq.get(origin) ?? Infinity, r.seq));
    }
    // Regeneration cuts after the user batch and stamps the replacement with `regeneratedFromEntryId`.
    for (const [originId, replacementSeq] of firstReplacementSeq) {
      const origin = byId.get(originId);
      if (!origin) continue;
      const question = isUserEntry(origin.payload) ? origin : userEntryBefore(origin.seq);
      const from = question ? batchEndSeq(rows.indexOf(question)) + 1 : origin.seq;
      // The replacement turn opens with its own `turn-started` marker, which is not superseded.
      const before = rows[rows.findIndex((r) => r.seq === replacementSeq) - 1];
      const to = before?.payload.kind === 'turn-started' ? before.seq : replacementSeq;
      if (from < to) ranges.push([from, to]);
    }
    // An edit with rerun leaves no mark on the new turn. It is recognisable because the turn starts
    // at once without a new user entry: the first `turn-started` after the edited batch began right
    // at the edit, and nothing was written after the edit before it. An edit without rerun starts
    // no turn, and a later user message is itself written before its `turn-started`.
    for (let i = 0; i < rows.length; i += 1) {
      const edited = rows[i]!.payload;
      if (!isUserEntry(edited) || typeof edited.editedAtMs !== 'number') continue;
      const from = batchEndSeq(i) + 1;
      const editedAt = edited.editedAtMs;
      const createdAfterEdit = (r: Row) =>
        typeof r.payload.timestampMs === 'number' && r.payload.timestampMs > editedAt;
      const turnStart = rows.find(
        (r) =>
          r.seq >= from &&
          r.payload.kind === 'turn-started' &&
          typeof r.payload.timestampMs === 'number' &&
          r.payload.timestampMs >= editedAt &&
          r.payload.timestampMs - editedAt <= 10_000,
      );
      if (!turnStart || rows.some((r) => r.seq >= from && r.seq < turnStart.seq && createdAfterEdit(r))) continue;
      if (from < turnStart.seq) ranges.push([from, turnStart.seq]);
    }

    ranges.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const range of ranges) {
      const last = merged[merged.length - 1];
      if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
      else merged.push([range[0], range[1]]);
    }
    return merged;
  }

  expirePendingApprovalsForEntries(agentId: string, entryIds: string[]): number {
    if (entryIds.length === 0) return 0;
    const now = Date.now();
    let changed = 0;
    const stmt = this.db.prepare(
      "UPDATE approvals SET status = 'expired', resolved_at_ms = ? WHERE agent_id = ? AND entry_id = ? AND status = 'pending'",
    );
    const tx = this.db.transaction(() => {
      for (const eid of entryIds) {
        changed += stmt.run(now, agentId, eid).changes;
      }
    });
    tx();
    return changed;
  }

  recomputeLastActivityAt(agentId: string): AgentRecord | null {
    const rec = this.getAgentRecord(agentId);
    if (!rec) return null;
    const tail = this.getTranscriptTail(agentId, undefined, 200).entries;
    const chatEntries = tail.filter(isChatEntry);
    const newest = chatEntries.length > 0 ? chatEntries[chatEntries.length - 1]! : null;
    const nextActivity = newest && typeof newest.timestampMs === 'number' ? newest.timestampMs : rec.createdAtMs;
    return this.updateAgentFields(agentId, { lastActivityAtMs: nextActivity });
  }

  searchTranscriptEntries(params: {
    agents: AgentRecord[];
    query: string;
    limit: number;
    cursorOffset: number;
    beforeSeq?: number;
    singleAgentId?: string;
    perBotCap?: number;
  }): { matches: SearchHitRow[]; nextCursor?: string; scannedUntilMs?: number; isComplete: boolean; nextBeforeSeq?: number } {
    const agentNamesById = new Map(params.agents.map((a) => [a.id, a.name]));
    return this.search.searchMessages({
      agentNamesById,
      query: params.query,
      limit: params.limit,
      cursorOffset: params.cursorOffset,
      beforeSeq: params.beforeSeq,
      singleAgentId: params.singleAgentId,
      perBotCap: params.perBotCap,
    });
  }

  searchMediaEntries(params: {
    allowedAgentIds: string[];
    query?: string;
    kinds?: Set<string> | null;
    limit: number;
    cursorOffset: number;
  }) {
    return this.search.searchMedia(params);
  }

  listCanvasAnnotations(canvasId: string): Array<{
    id: string;
    canvasId: string;
    userId: string;
    xPct: number;
    yPct: number;
    selector: string;
    comment: string;
    status: 'open' | 'resolved';
    createdAtMs: number;
  }> {
    const rows = this.db
      .prepare('SELECT * FROM canvas_annotations WHERE canvas_id = ? ORDER BY created_at_ms ASC')
      .all(canvasId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      canvasId: String(r.canvas_id),
      userId: String(r.user_id),
      xPct: Number(r.x_pct),
      yPct: Number(r.y_pct),
      selector: String(r.selector ?? ''),
      comment: String(r.comment ?? ''),
      status: r.status === 'resolved' ? 'resolved' : 'open',
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  createCanvasAnnotation(input: {
    canvasId: string;
    userId: string;
    xPct: number;
    yPct: number;
    selector?: string;
    comment: string;
  }) {
    const id = `cann-${uuid().slice(0, 12)}`;
    const now = Date.now();
    const xPct = Math.max(0, Math.min(100, Number(input.xPct)));
    const yPct = Math.max(0, Math.min(100, Number(input.yPct)));
    const selector = String(input.selector ?? '').slice(0, 240);
    const comment = String(input.comment ?? '').trim().slice(0, 2000);
    this.db
      .prepare(
        `INSERT INTO canvas_annotations (id, canvas_id, user_id, x_pct, y_pct, selector, comment, status, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      )
      .run(id, input.canvasId, input.userId, xPct, yPct, selector, comment, now);
    return {
      id,
      canvasId: input.canvasId,
      userId: input.userId,
      xPct,
      yPct,
      selector,
      comment,
      status: 'open' as const,
      createdAtMs: now,
    };
  }

  updateCanvasAnnotationStatus(canvasId: string, annotationId: string, status: 'open' | 'resolved') {
    const res = this.db
      .prepare('UPDATE canvas_annotations SET status = ? WHERE canvas_id = ? AND id = ?')
      .run(status, canvasId, annotationId);
    if (res.changes === 0) return null;
    const r = this.db
      .prepare('SELECT * FROM canvas_annotations WHERE canvas_id = ? AND id = ?')
      .get(canvasId, annotationId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      canvasId: String(r.canvas_id),
      userId: String(r.user_id),
      xPct: Number(r.x_pct),
      yPct: Number(r.y_pct),
      selector: String(r.selector ?? ''),
      comment: String(r.comment ?? ''),
      status: (r.status === 'resolved' ? 'resolved' : 'open') as 'open' | 'resolved',
      createdAtMs: Number(r.created_at_ms),
    };
  }

  deleteCanvasAnnotation(canvasId: string, annotationId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM canvas_annotations WHERE canvas_id = ? AND id = ?')
      .run(canvasId, annotationId);
    return res.changes > 0;
  }

  clearTranscript(agentId: string): void {
    this.db.prepare('DELETE FROM transcript_entries WHERE agent_id = ?').run(agentId);
    this.search.removeAgent(agentId);
  }

  /* ---------------------------- Host Settings ---------------------------- */

  getHostSettings(userId: string): HostSettings {
    const globalRow = this.db
      .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
      .get('global') as { settings_json: string } | undefined;
    const globalSettings = safeJsonParse<Record<string, unknown>>(globalRow?.settings_json, { ...DEFAULT_HOST_SETTINGS });

    const userRow = this.db
      .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
      .get(`user:${userId}`) as { settings_json: string } | undefined;
    const userSettings = safeJsonParse<Record<string, unknown>>(userRow?.settings_json, {});

    const merged = {
      ...DEFAULT_HOST_SETTINGS,
      ...globalSettings,
      ...userSettings,
    } as HostSettings;
    const rawAuto = merged.autoReviewInstructions as Partial<HostSettings['autoReviewInstructions']> | undefined;
    merged.autoReviewInstructions = {
      isEnabled: Boolean(rawAuto?.isEnabled),
      allowInstructions: Array.isArray(rawAuto?.allowInstructions) ? rawAuto.allowInstructions.map(String) : [],
      blockInstructions: Array.isArray(rawAuto?.blockInstructions) ? rawAuto.blockInstructions.map(String) : [],
    };
    merged.highRiskCommandApprovalEnabled = globalSettings.highRiskCommandApprovalEnabled !== false;
    merged.dualBrainFrontdesk = globalSettings.dualBrainFrontdesk === true;
    if (!Array.isArray(merged.pinnedAgentIds)) {
      merged.pinnedAgentIds = [];
    }
    if (Array.isArray(merged.sidebarSections)) {
      try {
        merged.sidebarSections = normalizeSidebarSections(merged.sidebarSections, { strictLength: false });
      } catch {
        merged.sidebarSections = [];
      }
    } else {
      merged.sidebarSections = [];
    }
    if (!Array.isArray(merged.collapsedSectionIds)) {
      merged.collapsedSectionIds = [];
    }
    if (merged.localToolPermissionByMachineId !== undefined) {
      const sanitized = sanitizeLocalToolPermissionMap(merged.localToolPermissionByMachineId);
      const user = this.getUserById(userId);
      if (user && user.role !== 'admin') {
        const ownedRows = this.db
          .prepare('SELECT id FROM registered_computers WHERE user_id = ?')
          .all(userId) as Array<{ id: string }>;
        const ownedIds = new Set(ownedRows.map((r) => r.id));
        const syntheticBoxIds = new Set(['boxd-primary', 'local-virtual', 'host-local']);
        const scoped: Record<string, LocalToolPermission> = {};
        for (const [mid, mode] of Object.entries(sanitized)) {
          if (ownedIds.has(mid) || syntheticBoxIds.has(mid)) {
            scoped[mid] = mode;
          }
        }
        merged.localToolPermissionByMachineId = scoped;
      } else {
        merged.localToolPermissionByMachineId = sanitized;
      }
    }
    delete (merged as Record<string, unknown>).localToolPermissionMachineId;
    return merged;
  }

  setHostSettings(userId: string, role: UserRole, patch: Record<string, unknown>): { settings: HostSettings; fields: string[]; userScopedOnly: boolean } {
    const now = Date.now();
    const fields: string[] = [];

    const globalRow = this.db
      .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
      .get('global') as { settings_json: string } | undefined;
    const globalSettings = safeJsonParse<Record<string, unknown>>(globalRow?.settings_json, { ...DEFAULT_HOST_SETTINGS });

    const userRow = this.db
      .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
      .get(`user:${userId}`) as { settings_json: string } | undefined;
    const userSettings = safeJsonParse<Record<string, unknown>>(userRow?.settings_json, {});

    let globalDirty = false;
    let userDirty = false;
    let memberOwnedMachineUpdated = false;
    const hasMachineIdParam = patch.localToolPermissionMachineId !== undefined;
    const rawMachineId =
      typeof patch.localToolPermissionMachineId === 'string' ? patch.localToolPermissionMachineId.trim() : '';
    if (hasMachineIdParam && (!rawMachineId || !isValidMachinePermissionKey(rawMachineId))) {
      throw badRequest('localToolPermissionMachineId is invalid');
    }
    const targetMachineId = rawMachineId;

    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || k === 'localToolPermissionMachineId') continue;
      if (USER_SCOPED_SETTING_KEYS.has(k)) {
        if (k === 'sidebarSections') {
          userSettings[k] = normalizeSidebarSections(v, { strictLength: true });
        } else if (k === 'collapsedSectionIds') {
          userSettings[k] = normalizeCollapsedSectionIds(v);
        } else if (
          k === 'hapticFeedbackEnabled' ||
          k === 'botColorInChatEnabled' ||
          k === 'streamingReplies' ||
          k === 'playNotificationSound'
        ) {
          if (typeof v !== 'boolean') throw badRequest(`${k} must be a boolean`);
          userSettings[k] = v;
        } else if (k === 'notificationSound') {
          if (typeof v !== 'string' || !(NOTIFICATION_SOUND_IDS as readonly string[]).includes(v)) {
            throw badRequest(`notificationSound must be one of: ${NOTIFICATION_SOUND_IDS.join(', ')}`);
          }
          userSettings[k] = v as NotificationSound;
        } else if (k === 'osLocale') {
          if (typeof v !== 'string' || !v.trim() || v.trim().length > 32) {
            throw badRequest('osLocale must be a non-empty locale string (<= 32 chars)');
          }
          userSettings[k] = normalizeLocaleCode(v);
        } else {
          userSettings[k] = v;
        }
        userDirty = true;
        fields.push(k);
      } else if (role === 'admin') {
        if (k === 'highRiskCommandApprovalEnabled' && typeof v !== 'boolean') {
          throw badRequest('highRiskCommandApprovalEnabled must be a boolean');
        }
        if (k === 'dualBrainFrontdesk' && typeof v !== 'boolean') {
          throw badRequest('dualBrainFrontdesk must be a boolean');
        }
        if (k === 'localToolPermission') {
          if (!isLocalToolPermission(v)) {
            throw badRequest('localToolPermission must be one of: always, ask, never');
          }
          delete globalSettings.localToolPermissionMachineId;
          if (targetMachineId) {
            globalSettings.localToolPermissionByMachineId = {
              ...sanitizeLocalToolPermissionMap(globalSettings.localToolPermissionByMachineId),
              [targetMachineId]: v,
            };
            globalDirty = true;
            fields.push('localToolPermissionByMachineId');
          } else {
            globalSettings.localToolPermission = v;
            globalDirty = true;
            fields.push('localToolPermission');
          }
          continue;
        }
        if (k === 'localToolPermissionByMachineId') {
          if (!v || typeof v !== 'object' || Array.isArray(v)) {
            throw badRequest('localToolPermissionByMachineId must be an object');
          }
          const entries = Object.entries(v as Record<string, unknown>);
          if (entries.length > 500) {
            throw badRequest('localToolPermissionByMachineId has too many entries');
          }
          const validated: Record<string, LocalToolPermission> = {};
          for (const [mk, mv] of entries) {
            const trimmedKey = mk.trim();
            if (!isValidMachinePermissionKey(trimmedKey)) {
              throw badRequest(`Invalid machineId in localToolPermissionByMachineId: ${mk}`);
            }
            if (!isLocalToolPermission(mv)) {
              throw badRequest(`Invalid permission for machineId ${trimmedKey}`);
            }
            validated[trimmedKey] = mv;
          }
          delete globalSettings.localToolPermissionMachineId;
          globalSettings.localToolPermissionByMachineId = validated;
          globalDirty = true;
          fields.push('localToolPermissionByMachineId');
          continue;
        }
        globalSettings[k] = v;
        globalDirty = true;
        fields.push(k);
      } else if (k === 'localToolPermission' && targetMachineId) {
        if (!isLocalToolPermission(v)) {
          throw badRequest('localToolPermission must be one of: always, ask, never');
        }
        const owned = this.db
          .prepare('SELECT user_id FROM registered_computers WHERE id = ?')
          .get(targetMachineId) as { user_id: string | null } | undefined;
        if (!owned || owned.user_id !== userId) {
          throw forbidden(`Access denied to computer ${targetMachineId}`);
        }
        delete globalSettings.localToolPermissionMachineId;
        globalSettings.localToolPermissionByMachineId = {
          ...sanitizeLocalToolPermissionMap(globalSettings.localToolPermissionByMachineId),
          [targetMachineId]: v,
        };
        globalDirty = true;
        memberOwnedMachineUpdated = true;
        fields.push('localToolPermissionByMachineId');
      }
    }

    if (globalDirty) {
      this.db
        .prepare(
          'INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms',
        )
        .run('global', JSON.stringify(globalSettings), now);
    }
    if (userDirty) {
      this.db
        .prepare(
          'INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms',
        )
        .run(`user:${userId}`, JSON.stringify(userSettings), now);
    }

    return {
      settings: this.getHostSettings(userId),
      fields,
      userScopedOnly: (userDirty || memberOwnedMachineUpdated) && role !== 'admin' ? true : userDirty && !globalDirty,
    };
  }

  /* ---------------------------- Device & User Locale ---------------------------- */

  setDeviceLocale(deviceId: string, rawLocale: string): SupportedLocale {
    const normalized = normalizeLocaleCode(rawLocale);
    const map = { ...this.getJsonScope<Record<string, string>>('device_locales', {}) };
    map[deviceId] = normalized;
    const keys = Object.keys(map);
    if (keys.length > 200) {
      const existingRows = this.db.prepare('SELECT id FROM devices').all() as Array<{ id: string }>;
      const validIds = new Set(existingRows.map((r) => r.id));
      for (const k of keys) {
        if (!validIds.has(k)) delete map[k];
      }
    }
    this.setJsonScope('device_locales', map);
    return normalized;
  }

  getDeviceLocale(deviceId: string): SupportedLocale | undefined {
    const map = this.getJsonScope<Record<string, string>>('device_locales', {});
    const val = map[deviceId];
    return typeof val === 'string' && val.trim() ? normalizeLocaleCode(val) : undefined;
  }

  resolveUserPreferredLocale(
    userId: string,
    opts?: { deviceId?: string; fallbackLocale?: string },
  ): SupportedLocale {
    if (opts?.deviceId) {
      const devLocale = this.getDeviceLocale(opts.deviceId);
      if (devLocale) return devLocale;
    }

    const userRow = this.db
      .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
      .get(`user:${userId}`) as { settings_json: string } | undefined;
    const userSettings = safeJsonParse<Record<string, unknown>>(userRow?.settings_json, {});
    if (typeof userSettings.osLocale === 'string' && userSettings.osLocale.trim()) {
      return normalizeLocaleCode(userSettings.osLocale);
    }

    const map = this.getJsonScope<Record<string, string>>('device_locales', {});
    for (const dev of this.listDevices(userId)) {
      if (dev.revokedAtMs != null) continue;
      const loc = map[dev.id];
      if (typeof loc === 'string' && loc.trim()) {
        return normalizeLocaleCode(loc);
      }
    }

    if (opts?.fallbackLocale && opts.fallbackLocale.trim()) {
      return normalizeLocaleCode(opts.fallbackLocale);
    }

    const envRaw = (process.env.ROKBOT_LOCALE || process.env.LC_ALL || process.env.LANG || '').trim();
    if (envRaw) {
      const cleaned = envRaw.split('.')[0]?.split('@')[0]?.trim() ?? '';
      if (cleaned && cleaned !== 'C' && cleaned !== 'POSIX') {
        const normalized = normalizeLocaleCode(cleaned);
        const primary = cleaned.toLowerCase().replace(/_/g, '-').split('-')[0] || '';
        if (normalized !== 'en' || primary === 'en') {
          return normalized;
        }
      }
    }

    try {
      const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
      if (intlLocale) {
        const normalized = normalizeLocaleCode(intlLocale);
        const primary = intlLocale.toLowerCase().replace(/_/g, '-').split('-')[0] || '';
        if (normalized !== 'en' || primary === 'en') {
          return normalized;
        }
      }
    } catch {
      // ignore Intl errors
    }

    return 'en';
  }

  /* ---------------------------- Agent Tasks & Progress ---------------------------- */

  listAgentTasks(agentId: string): AgentTaskRow[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_tasks WHERE agent_id = ? ORDER BY pinned DESC, updated_at_ms DESC, created_at_ms DESC')
      .all(agentId) as Record<string, unknown>[];
    return rows.map((r) => {
      const id = String(r.id);
      const done = Boolean(r.done);
      const status = normalizeTaskStatus(r.status, done);
      return {
        id,
        key: typeof r.task_key === 'string' && r.task_key.trim() ? r.task_key.trim() : id,
        agentId: String(r.agent_id),
        title: String(r.title),
        status,
        notes: typeof r.notes === 'string' ? r.notes : '',
        done: done || status === 'done',
        read: Boolean(r.read),
        pinned: Boolean(r.pinned),
        createdAtMs: Number(r.created_at_ms ?? 0),
        updatedAtMs: Number(r.updated_at_ms),
      };
    });
  }

  recomputeActiveProgress(agentId: string): Record<string, unknown> | null {
    const agent = this.getAgentRecord(agentId);
    if (!agent) return null;
    const tasks = this.listAgentTasks(agentId);
    const done = tasks.filter((t) => t.status === 'done' || t.done).length;
    const blocked = tasks.filter((t) => t.status === 'for_review').length;
    const open = tasks.filter((t) => t.status === 'queued' || t.status === 'in_progress' || t.status === 'for_review').length;
    const total = done + open;
    const liveWorkers = this.getLiveWorkersForAgent?.(agentId) ?? [];
    const runningWorkers = liveWorkers.length;
    const allJobs = this.getLiveBackgroundJobsForAgent?.(agentId) ?? [];
    const runningJobsList = allJobs.filter((j) => j.status === 'running');
    const runningJobs = runningJobsList.length;
    const totalBg = runningWorkers + runningJobs;
    const hasOpenTasks = open > 0 || blocked > 0;

    let pendingApprovals = 0;
    try {
      const pendingRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = ? AND status = 'pending'")
        .get(agentId) as { cnt?: number } | undefined;
      pendingApprovals = Math.max(0, Number(pendingRow?.cnt ?? 0));
    } catch {
      pendingApprovals = 0;
    }

    let plan: ReturnType<HostDatabase['getAgentPlan']> = null;
    try {
      plan = this.getAgentPlan(agentId);
    } catch {
      plan = null;
    }
    const planActive = Boolean(
      plan && (plan.status === 'awaiting_approval' || plan.status === 'planning'),
    );

    let goal: ReturnType<HostDatabase['getAgentGoal']> = null;
    try {
      goal = this.getAgentGoal(agentId);
    } catch {
      goal = null;
    }
    const goalActive = Boolean(goal && (goal.status === 'active' || goal.status === 'blocked'));

    let workingState: ReturnType<HostDatabase['getAgentWorkingState']> = null;
    try {
      workingState = this.getAgentWorkingState(agentId);
    } catch {
      workingState = null;
    }
    const touchedFilesCount = workingState?.touchedFiles?.length ?? 0;
    const lastVerif =
      workingState?.verifications && workingState.verifications.length > 0
        ? workingState.verifications[workingState.verifications.length - 1]
        : null;
    const lastVerificationPassed = lastVerif ? Boolean(lastVerif.passed) : null;

    const liveStepFromHook = agent.isRunning ? this.getLiveStepForAgent?.(agentId) ?? null : null;
    const prevLiveStep =
      agent.isRunning &&
      agent.activeProgress &&
      typeof agent.activeProgress === 'object' &&
      (agent.activeProgress as Record<string, unknown>).liveStep &&
      typeof (agent.activeProgress as Record<string, unknown>).liveStep === 'object'
        ? ((agent.activeProgress as Record<string, unknown>).liveStep as {
            stepIndex: number;
            toolName?: string;
            detail?: string;
            startedAtMs: number;
          })
        : null;
    const liveStep = liveStepFromHook
      ? {
          stepIndex: liveStepFromHook.stepIndex,
          ...(liveStepFromHook.toolName ? { toolName: liveStepFromHook.toolName } : {}),
          ...(liveStepFromHook.detail ? { detail: liveStepFromHook.detail } : {}),
          startedAtMs: liveStepFromHook.startedAtMs,
        }
      : prevLiveStep;

    const isNeedsYou =
      pendingApprovals > 0 ||
      plan?.status === 'awaiting_approval' ||
      goal?.status === 'blocked' ||
      agent.awaitingUserResponse != null;

    const kind: 'needs_you' | 'workers' | 'goal' | 'plan' | 'live_step' | 'tasks' | 'idle' =
      isNeedsYou
        ? 'needs_you'
        : totalBg > 0
          ? 'workers'
          : goal?.status === 'active'
            ? 'goal'
            : plan?.status === 'planning'
              ? 'plan'
              : liveStep
                ? 'live_step'
                : hasOpenTasks
                  ? 'tasks'
                  : 'idle';

    const lane: 'main' | 'worker' | 'hybrid' | undefined =
      totalBg > 0 && agent.isRunning
        ? 'hybrid'
        : totalBg > 0
          ? 'worker'
          : agent.isRunning || liveStep
            ? 'main'
            : undefined;

    const workerModel = liveWorkers.find((w) => w.model && w.model.trim())?.model?.trim();

    const phase: 'idle' | 'waiting' | 'working' | 'blocked' =
      isNeedsYou || blocked > 0
        ? 'blocked'
        : agent.isRunning || totalBg > 0 || goal?.status === 'active'
          ? 'working'
          : open > 0 || plan?.status === 'planning'
            ? 'waiting'
            : 'idle';

    const leadTask = pickLeadOpenTask(tasks);
    const liveStepLabel =
      liveStepFromHook?.label?.trim() ||
      (liveStep
        ? formatSemanticToolStep(liveStep.toolName ?? '', liveStep.detail, 'zh')
        : '');

    const currentStep = (() => {
      if (pendingApprovals > 0) return `待确认操作（${pendingApprovals}）`;
      if (plan?.status === 'awaiting_approval') {
        return formatTaskShortTitle(plan.title ? `计划待确认：${plan.title}` : '计划待确认', 48);
      }
      if (goal?.status === 'blocked') {
        return formatTaskShortTitle(goal.blockReason || goal.objective || '目标受阻', 48);
      }
      if (agent.awaitingUserResponse != null) return '等待你的回复';
      if (liveStepLabel && agent.isRunning) return formatTaskShortTitle(liveStepLabel, 48);
      if (liveWorkers.length > 0) {
        return formatTaskShortTitle(liveWorkers[0]!.lastActivity || liveWorkers[0]!.title, 48);
      }
      if (runningJobsList.length > 0) {
        return formatTaskShortTitle(runningJobsList[0]!.command, 48);
      }
      if (goal?.status === 'active') {
        return formatTaskShortTitle(goal.objective, 48);
      }
      if (plan?.status === 'planning') {
        return formatTaskShortTitle(plan.title || '正在制定计划', 48);
      }
      if (leadTask) return formatTaskShortTitle(leadTask.title, 48);
      return '';
    })();

    const shortTitle = leadTask
      ? formatTaskShortTitle(leadTask.title, 36)
      : planActive && plan?.title
        ? formatTaskShortTitle(plan.title, 36)
        : goalActive && goal?.objective
          ? formatTaskShortTitle(goal.objective, 36)
          : liveWorkers.length > 0
            ? formatTaskShortTitle(liveWorkers[0]!.title, 36)
            : runningJobsList.length > 0
              ? formatTaskShortTitle(runningJobsList[0]!.command, 36)
              : liveStepLabel
                ? formatTaskShortTitle(liveStepLabel, 36)
                : '';

    const summary = shortTitle
      ? shortTitle
      : currentStep
        ? currentStep
        : hasOpenTasks
          ? `${done}/${total} tasks done${blocked > 0 ? ` (${blocked} for review)` : ''}`
          : totalBg > 0
            ? `${totalBg} background task${totalBg > 1 ? 's' : ''} running`
            : agent.isRunning
              ? 'Working'
              : 'Idle';

    const shouldPersist =
      hasOpenTasks ||
      totalBg > 0 ||
      Boolean(liveStep) ||
      pendingApprovals > 0 ||
      planActive ||
      goalActive;

    const nowForPreview = Date.now();
    const workersPreview = [
      ...liveWorkers.map((w) => {
        const rawAct = (w.lastActivity ?? '').trim();
        const isRawToken =
          /^[a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+)+$/.test(rawAct) ||
          /^(?:computer|box|cua|oasis|mcp)[_a-zA-Z0-9.:-]*$/i.test(rawAct);
        const cleanActivity = rawAct
          ? isRawToken
            ? formatSemanticToolStep(rawAct, undefined, 'zh')
            : formatTaskShortTitle(rawAct, 40)
          : undefined;
        return {
          id: w.workId,
          title: formatTaskShortTitle(w.title, 44) || '处理中',
          ...(cleanActivity ? { activity: cleanActivity } : {}),
          ...(w.model && w.model.trim() ? { model: w.model.trim() } : {}),
          ...(Number.isFinite(w.toolCallCount) ? { steps: Math.max(0, Math.floor(w.toolCallCount)) } : {}),
          startedAtMs:
            typeof w.startedAtMs === 'number' && Number.isFinite(w.startedAtMs)
              ? w.startedAtMs
              : Math.max(0, nowForPreview - Math.max(0, w.elapsedMs)),
          kind: 'subagent' as const,
        };
      }),
      ...runningJobsList.map((j) => ({
        id: j.jobId,
        title: formatTaskShortTitle(j.command, 44) || '后台命令',
        activity: formatSemanticToolStep('box_exec', j.command, 'zh'),
        startedAtMs: j.startedAtMs,
        kind: 'job' as const,
      })),
    ].slice(0, 4);

    const activeProgress = shouldPersist
      ? {
          ...(shortTitle ? { title: shortTitle } : {}),
          summary,
          ...(currentStep ? { currentStep } : {}),
          phase,
          kind,
          ...(lane ? { lane } : {}),
          ...(workerModel ? { workerModel } : {}),
          done,
          total,
          open,
          blocked,
          runningWorkers,
          ...(runningJobs > 0 ? { runningJobs } : {}),
          ...(pendingApprovals > 0 ? { pendingApprovals } : {}),
          ...(plan && plan.status !== 'inactive'
            ? { planStatus: plan.status, ...(plan.title ? { planTitle: plan.title } : {}) }
            : {}),
          ...(goal
            ? {
                goalStatus: goal.status,
                ...(goal.objective ? { goalObjective: goal.objective } : {}),
                goalRound: goal.roundsCompleted,
                goalMaxRounds: goal.maxRounds,
              }
            : {}),
          ...(touchedFilesCount > 0 ? { touchedFilesCount } : {}),
          ...(lastVerificationPassed !== null ? { lastVerificationPassed } : {}),
          ...(liveStep ? { liveStep } : {}),
          ...(workersPreview.length > 0 ? { workersPreview } : {}),
        }
      : null;
    this.updateAgentFields(agentId, { activeProgress });
    return activeProgress;
  }

  getAgentProgressSnapshot(agentId: string) {
    const agent = this.getAgentRecord(agentId);
    if (!agent) return null;
    const tasks = this.listAgentTasks(agentId);
    const activeProgress = this.recomputeActiveProgress(agentId);
    const workers = this.getLiveWorkersForAgent?.(agentId) ?? [];
    const backgroundJobs = this.getLiveBackgroundJobsForAgent?.(agentId) ?? [];
    let plan: ReturnType<HostDatabase['getAgentPlan']> = null;
    let goal: ReturnType<HostDatabase['getAgentGoal']> = null;
    let workingState: ReturnType<HostDatabase['getAgentWorkingState']> = null;
    let pendingApprovalsCount = 0;
    let fileSnapshotsCount = 0;
    try {
      plan = this.getAgentPlan(agentId);
    } catch {
      plan = null;
    }
    try {
      goal = this.getAgentGoal(agentId);
    } catch {
      goal = null;
    }
    try {
      workingState = this.getAgentWorkingState(agentId);
    } catch {
      workingState = null;
    }
    try {
      const pRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = ? AND status = 'pending'")
        .get(agentId) as { cnt?: number } | undefined;
      pendingApprovalsCount = Math.max(0, Number(pRow?.cnt ?? 0));
    } catch {
      pendingApprovalsCount = 0;
    }
    try {
      const sRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM turn_file_snapshots WHERE agent_id = ?')
        .get(agentId) as { cnt?: number } | undefined;
      fileSnapshotsCount = Math.max(0, Number(sRow?.cnt ?? 0));
    } catch {
      fileSnapshotsCount = 0;
    }
    const activity = tasks.slice(0, 10).map((t) => ({
      kind: 'task',
      label: `${t.title} (${t.status})`,
      atMs: t.updatedAtMs,
    }));
    return {
      agentId: agent.id,
      name: agent.name,
      isRunning: agent.isRunning,
      activeProgress,
      tasks,
      workers,
      backgroundJobs,
      plan,
      goal,
      workingState,
      pendingApprovalsCount,
      fileSnapshotsCount,
      activity,
    };
  }

  getTasksOverview(userId: string, role: UserRole) {
    const agents = this.listAgentRecordsForUser(userId, role);
    const items: Record<string, unknown>[] = [];
    for (const ag of agents) {
      const tasks = this.listAgentTasks(ag.id);
      const openTaskCount = tasks.filter((t) => t.status === 'queued' || t.status === 'in_progress' || t.status === 'for_review').length;
      const blockedTaskCount = tasks.filter((t) => t.status === 'for_review').length;
      const runningWorkerCount = (this.getLiveWorkersForAgent?.(ag.id) ?? []).length;
      const hasStaleWorking = Boolean(
        ag.activeProgress &&
          typeof ag.activeProgress === 'object' &&
          (ag.activeProgress as { phase?: unknown }).phase === 'working',
      );
      const activeProgress =
        tasks.length > 0 || ag.isRunning || runningWorkerCount > 0 || hasStaleWorking
          ? this.recomputeActiveProgress(ag.id)
          : ag.activeProgress;
      if (ag.isRunning || tasks.length > 0 || runningWorkerCount > 0 || activeProgress) {
        items.push({
          agentId: ag.id,
          name: ag.name,
          isRunning: ag.isRunning,
          isGroup: ag.isGroup,
          openTaskCount,
          blockedTaskCount,
          runningWorkerCount,
          activeProgress: activeProgress ?? null,
        });
      }
    }
    return items;
  }

  mutateAgentTask(
    agentId: string,
    payload: {
      op: string;
      id?: string;
      key?: string;
      title?: string;
      status?: string;
      notes?: string;
      done?: boolean;
      read?: boolean;
      pinned?: boolean;
    },
  ) {
    const now = Date.now();
    const op = String(payload.op ?? '');
    const findTask = () => {
      const candidates: string[] = [];
      const rawId = typeof payload.id === 'string' ? payload.id.trim() : '';
      const rawKey = typeof payload.key === 'string' ? payload.key.trim() : '';
      if (rawId) candidates.push(rawId);
      if (rawKey && rawKey !== rawId) candidates.push(rawKey);
      for (const cand of candidates) {
        const exact = this.db
          .prepare('SELECT * FROM agent_tasks WHERE agent_id = ? AND (id = ? OR task_key = ?) LIMIT 1')
          .get(agentId, cand, cand) as Record<string, unknown> | undefined;
        if (exact) return exact;
        const prefixed = this.db
          .prepare('SELECT * FROM agent_tasks WHERE agent_id = ? AND id = ? LIMIT 1')
          .get(agentId, `${agentId}:${cand}`) as Record<string, unknown> | undefined;
        if (prefixed) return prefixed;
        const ciKey = this.db
          .prepare('SELECT * FROM agent_tasks WHERE agent_id = ? AND LOWER(task_key) = LOWER(?) LIMIT 1')
          .get(agentId, cand) as Record<string, unknown> | undefined;
        if (ciKey) return ciKey;
      }
      return undefined;
    };

    let completedTask: { id: string; title: string; status: string } | null = null;

    if (op === 'create') {
      const title = String(payload.title ?? '').trim();
      if (!title) throw badRequest('task title is required');
      const rawKey = payload.key?.trim() || '';
      const status = normalizeTaskStatus(payload.status, payload.done);
      const done = status === 'done' || payload.done === true ? 1 : 0;
      const notes = typeof payload.notes === 'string' ? payload.notes : '';
      const pinned = payload.pinned ? 1 : 0;
      const read = payload.read ? 1 : 0;
      const existingOpen = rawKey
        ? (this.db
            .prepare(
              "SELECT * FROM agent_tasks WHERE agent_id = ? AND LOWER(task_key) = LOWER(?) AND done = 0 AND status NOT IN ('done', 'canceled') ORDER BY updated_at_ms DESC LIMIT 1",
            )
            .get(agentId, rawKey) as Record<string, unknown> | undefined)
        : undefined;
      if (existingOpen) {
        const exId = String(existingOpen.id);
        this.db
          .prepare(
            `UPDATE agent_tasks SET title = ?, status = ?, notes = ?, done = ?, read = ?, pinned = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?`,
          )
          .run(title, done ? 'done' : status, notes || String(existingOpen.notes ?? ''), done, read, pinned, now, exId, agentId);
        if (done === 1) {
          completedTask = { id: exId, title, status: 'done' };
        }
      } else {
        const id = payload.id?.trim() || `task-${uuid().slice(0, 10)}`;
        const key = rawKey || id;
        this.db
          .prepare(
            `INSERT INTO agent_tasks (id, agent_id, task_key, title, status, notes, done, read, pinned, kind, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'task', ?, ?)`,
          )
          .run(id, agentId, key, title, done ? 'done' : status, notes, done, read, pinned, now, now);
        if (done === 1) {
          completedTask = { id, title, status: 'done' };
        }
      }
    } else if (op === 'update') {
      const cur = findTask();
      if (!cur) throw badRequest('task not found');
      const curDone = Boolean(cur.done);
      let nextStatus = payload.status !== undefined ? normalizeTaskStatus(payload.status, payload.done) : normalizeTaskStatus(cur.status, curDone);
      let nextDone = payload.done !== undefined ? payload.done : nextStatus === 'done';
      if (payload.status !== undefined && payload.done === undefined) {
        nextDone = nextStatus === 'done';
      } else if (payload.done !== undefined && payload.status === undefined) {
        nextStatus = nextDone ? 'done' : nextStatus === 'done' ? 'in_progress' : nextStatus;
      }
      const nextTitle = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : String(cur.title);
      const nextNotes = typeof payload.notes === 'string' ? payload.notes : String(cur.notes ?? '');
      const nextRead = payload.read !== undefined ? (payload.read ? 1 : 0) : Number(cur.read);
      const nextPinned = payload.pinned !== undefined ? (payload.pinned ? 1 : 0) : Number(cur.pinned);
      this.db
        .prepare(
          `UPDATE agent_tasks SET title = ?, status = ?, notes = ?, done = ?, read = ?, pinned = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?`,
        )
        .run(nextTitle, nextStatus, nextNotes, nextDone ? 1 : 0, nextRead, nextPinned, now, String(cur.id), agentId);
      const matchedByKeyOnly = !payload.id?.trim() && Boolean(payload.key?.trim());
      if (matchedByKeyOnly && (nextDone || nextStatus === 'done' || nextStatus === 'canceled')) {
        this.db
          .prepare(
            "UPDATE agent_tasks SET status = ?, done = ?, updated_at_ms = ? WHERE agent_id = ? AND LOWER(task_key) = LOWER(?) AND id != ? AND done = 0 AND status NOT IN ('done', 'canceled')",
          )
          .run(nextStatus, nextDone ? 1 : 0, now, agentId, payload.key!.trim(), String(cur.id));
      }
      if (!curDone && nextDone) {
        completedTask = { id: String(cur.id), title: nextTitle, status: nextStatus };
      }
    } else if (op === 'delete') {
      const cur = findTask();
      if (cur) {
        this.db.prepare('DELETE FROM agent_tasks WHERE id = ? AND agent_id = ?').run(String(cur.id), agentId);
      }
    } else if (op === 'mark_done') {
      const cur = findTask();
      if (cur) {
        const done = payload.done !== undefined ? payload.done : true;
        const nextStatus: CanonicalTaskStatus = done ? 'done' : 'in_progress';
        this.db
          .prepare('UPDATE agent_tasks SET done = ?, status = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?')
          .run(done ? 1 : 0, nextStatus, now, String(cur.id), agentId);
        const matchedByKeyOnly = !payload.id?.trim() && Boolean(payload.key?.trim());
        if (matchedByKeyOnly && done) {
          this.db
            .prepare(
              "UPDATE agent_tasks SET done = 1, status = 'done', updated_at_ms = ? WHERE agent_id = ? AND LOWER(task_key) = LOWER(?) AND id != ? AND done = 0 AND status NOT IN ('done', 'canceled')",
            )
            .run(now, agentId, payload.key!.trim(), String(cur.id));
        }
        if (!Boolean(cur.done) && done) {
          completedTask = { id: String(cur.id), title: String(cur.title ?? ''), status: nextStatus };
        }
      }
    } else if (op === 'mark_read') {
      const cur = findTask();
      if (cur) {
        const read = payload.read !== undefined ? payload.read : true;
        this.db
          .prepare('UPDATE agent_tasks SET read = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?')
          .run(read ? 1 : 0, now, String(cur.id), agentId);
      }
    } else if (op === 'clear_done') {
      this.db
        .prepare("DELETE FROM agent_tasks WHERE agent_id = ? AND (done = 1 OR status IN ('done', 'canceled'))")
        .run(agentId);
    } else {
      throw badRequest(`unsupported task mutation op: ${op}`);
    }

    if (completedTask && this.onTaskCompleted) {
      try {
        this.onTaskCompleted(agentId, completedTask);
      } catch {
        // non-blocking hook
      }
    }

    return this.getAgentProgressSnapshot(agentId)!;
  }

  /* ---------------------------- Suggestion Habits ---------------------------- */

  recordSuggestionHabit(
    userId: string,
    agentId: string,
    text: string,
    action: 'send' | 'tap' | 'dismiss',
  ): void {
    const cleaned = text.replace(/\s+/g, ' ').trim();
    if (cleaned.length < 2 || cleaned.length > 200) return;
    const normalizedKey = cleaned.toLowerCase();
    const now = Date.now();
    const sendInc = action === 'send' ? 1 : 0;
    const tapInc = action === 'tap' ? 1 : 0;
    const dismissInc = action === 'dismiss' ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO suggestion_habits (id, user_id, agent_id, normalized_key, text, tap_count, send_count, dismiss_count, last_used_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, agent_id, normalized_key) DO UPDATE SET
           text = excluded.text,
           tap_count = suggestion_habits.tap_count + excluded.tap_count,
           send_count = suggestion_habits.send_count + excluded.send_count,
           dismiss_count = suggestion_habits.dismiss_count + excluded.dismiss_count,
           last_used_at_ms = excluded.last_used_at_ms`,
      )
      .run(uuid(), userId, agentId, normalizedKey, cleaned, tapInc, sendInc, dismissInc, now);
  }

  listSuggestionHabits(userId: string, agentId?: string, limit = 100): SuggestionHabitRow[] {
    const rows = agentId
      ? (this.db
          .prepare(
            `SELECT * FROM suggestion_habits
             WHERE user_id = ? AND (agent_id = ? OR agent_id = '')
             ORDER BY (send_count * 2 + tap_count * 3 - dismiss_count) DESC, last_used_at_ms DESC
             LIMIT ?`,
          )
          .all(userId, agentId, limit) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM suggestion_habits
             WHERE user_id = ?
             ORDER BY (send_count * 2 + tap_count * 3 - dismiss_count) DESC, last_used_at_ms DESC
             LIMIT ?`,
          )
          .all(userId, limit) as Record<string, unknown>[]);
    return rows.map((r) => ({
      id: String(r.id),
      userId: String(r.user_id),
      agentId: String(r.agent_id),
      normalizedKey: String(r.normalized_key),
      text: String(r.text),
      tapCount: Number(r.tap_count),
      sendCount: Number(r.send_count),
      dismissCount: Number(r.dismiss_count),
      lastUsedAtMs: Number(r.last_used_at_ms),
    }));
  }

  clearSuggestionHabits(userId: string): number {
    const res = this.db.prepare('DELETE FROM suggestion_habits WHERE user_id = ?').run(userId);
    this.setJsonScope(`habits:${userId}`, []);
    return res.changes;
  }

  /* ---------------------------- Library Pins & Docs ---------------------------- */

  listLibraryPins(agentId: string): LibraryPinRow[] {
    const rows = this.db
      .prepare('SELECT * FROM library_pins WHERE agent_id = ? ORDER BY pinned_at_ms DESC')
      .all(agentId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      agentId: String(r.agent_id),
      userId: String(r.user_id),
      targetKind: r.target_kind as LibraryPinRow['targetKind'],
      targetId: String(r.target_id),
      title: String(r.title ?? ''),
      subtitle: String(r.subtitle ?? ''),
      metadata: safeJsonParse<Record<string, unknown>>(String(r.metadata_json ?? '{}'), {}),
      pinnedAtMs: Number(r.pinned_at_ms),
    }));
  }

  setLibraryPin(params: {
    agentId: string;
    userId: string;
    targetKind: LibraryPinRow['targetKind'];
    targetId: string;
    pinned: boolean;
    title?: string;
    subtitle?: string;
    metadata?: Record<string, unknown>;
  }): { pinned: boolean; pin: LibraryPinRow | null; pins: LibraryPinRow[] } {
    if (!params.pinned) {
      this.db
        .prepare('DELETE FROM library_pins WHERE agent_id = ? AND target_kind = ? AND target_id = ?')
        .run(params.agentId, params.targetKind, params.targetId);
      return { pinned: false, pin: null, pins: this.listLibraryPins(params.agentId) };
    }
    const now = Date.now();
    const id = uuid();
    this.db
      .prepare(
        `INSERT INTO library_pins (id, agent_id, user_id, target_kind, target_id, title, subtitle, metadata_json, pinned_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, target_kind, target_id) DO UPDATE SET
           title = excluded.title,
           subtitle = excluded.subtitle,
           metadata_json = excluded.metadata_json,
           pinned_at_ms = excluded.pinned_at_ms`,
      )
      .run(
        id,
        params.agentId,
        params.userId,
        params.targetKind,
        params.targetId,
        params.title ?? '',
        params.subtitle ?? '',
        JSON.stringify(params.metadata ?? {}),
        now,
      );
    const pins = this.listLibraryPins(params.agentId);
    const pin = pins.find((p) => p.targetKind === params.targetKind && p.targetId === params.targetId) ?? null;
    return { pinned: true, pin, pins };
  }

  deleteLibraryPin(pinId: string): LibraryPinRow | null {
    const r = this.db.prepare('SELECT * FROM library_pins WHERE id = ?').get(pinId) as Record<string, unknown> | undefined;
    if (!r) return null;
    this.db.prepare('DELETE FROM library_pins WHERE id = ?').run(pinId);
    return {
      id: String(r.id),
      agentId: String(r.agent_id),
      userId: String(r.user_id),
      targetKind: r.target_kind as LibraryPinRow['targetKind'],
      targetId: String(r.target_id),
      title: String(r.title ?? ''),
      subtitle: String(r.subtitle ?? ''),
      metadata: safeJsonParse<Record<string, unknown>>(String(r.metadata_json ?? '{}'), {}),
      pinnedAtMs: Number(r.pinned_at_ms),
    };
  }

  listLibraryDocs(agentId: string): LibraryDocRow[] {
    const rows = this.db
      .prepare('SELECT * FROM library_docs WHERE agent_id = ? ORDER BY updated_at_ms DESC')
      .all(agentId) as Record<string, unknown>[];
    return rows.map((r) => this.mapLibraryDoc(r));
  }

  getLibraryDoc(id: string): LibraryDocRow | null {
    const r = this.db.prepare('SELECT * FROM library_docs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapLibraryDoc(r) : null;
  }

  createLibraryDoc(params: {
    agentId: string;
    userId: string;
    title: string;
    content: string;
    format?: string;
  }): LibraryDocRow {
    const id = `doc-${uuid().slice(0, 12)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO library_docs (id, agent_id, user_id, title, content, format, version, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(id, params.agentId, params.userId, params.title, params.content, params.format ?? 'markdown', now, now);
    return this.getLibraryDoc(id)!;
  }

  updateLibraryDoc(id: string, patch: { title?: string; content?: string; format?: string }): LibraryDocRow | null {
    const cur = this.getLibraryDoc(id);
    if (!cur) return null;
    const now = Date.now();
    this.db
      .prepare('UPDATE library_docs SET title = ?, content = ?, format = ?, version = version + 1, updated_at_ms = ? WHERE id = ?')
      .run(
        patch.title !== undefined ? patch.title : cur.title,
        patch.content !== undefined ? patch.content : cur.content,
        patch.format !== undefined ? patch.format : cur.format,
        now,
        id,
      );
    return this.getLibraryDoc(id);
  }

  deleteLibraryDoc(id: string): boolean {
    const res = this.db.prepare('DELETE FROM library_docs WHERE id = ?').run(id);
    return res.changes > 0;
  }

  private mapLibraryDoc(r: Record<string, unknown>): LibraryDocRow {
    return {
      id: String(r.id),
      agentId: String(r.agent_id),
      userId: String(r.user_id),
      title: String(r.title),
      content: String(r.content),
      format: String(r.format ?? 'markdown'),
      version: Number(r.version ?? 1),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  getJsonScope<T>(scope: string, fallback: T): T {
    const r = this.db.prepare('SELECT settings_json FROM host_settings WHERE scope = ?').get(scope) as
      | { settings_json: string }
      | undefined;
    return safeJsonParse<T>(r?.settings_json, fallback);
  }

  /* ----------------------------- Memory Stores ---------------------------- */

  getAgentMemoryPath(agentId: string): string {
    return path.join(this.agentsDir, agentId, 'memory', 'profile.md');
  }

  getUserMemoryPath(userId?: string): string {
    if (!userId) {
      return path.join(this.userMemoryDir, 'profile.md');
    }
    const safeUserId = userId.replace(/[^A-Za-z0-9._-]/g, '_');
    return path.join(this.userMemoryDir, `${safeUserId}.md`);
  }

  getAgentMemory(agentId: string): { agentId: string; content: string; updatedAtMs: number } {
    const row = this.db
      .prepare('SELECT content, updated_at_ms FROM agent_memory WHERE agent_id = ?')
      .get(agentId) as { content: string; updated_at_ms: number } | undefined;
    if (row) {
      return { agentId, content: row.content, updatedAtMs: Number(row.updated_at_ms) };
    }
    const diskPath = this.getAgentMemoryPath(agentId);
    if (fs.existsSync(diskPath)) {
      try {
        const content = fs.readFileSync(diskPath, 'utf8');
        const st = fs.statSync(diskPath);
        return { agentId, content, updatedAtMs: Math.round(st.mtimeMs) };
      } catch {
        // ignore disk read errors
      }
    }
    return { agentId, content: '', updatedAtMs: 0 };
  }

  setAgentMemory(agentId: string, content: string): { agentId: string; content: string; updatedAtMs: number } {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO agent_memory (agent_id, content, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET content = excluded.content, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(agentId, content, now);
    const diskPath = this.getAgentMemoryPath(agentId);
    fs.mkdirSync(path.dirname(diskPath), { recursive: true });
    fs.writeFileSync(diskPath, content, 'utf8');
    return { agentId, content, updatedAtMs: now };
  }

  getUserMemory(userId: string): { userId: string; content: string; updatedAtMs: number } {
    const row = this.db
      .prepare('SELECT content, updated_at_ms FROM user_memory WHERE user_id = ?')
      .get(userId) as { content: string; updated_at_ms: number } | undefined;
    if (row) {
      return { userId, content: row.content, updatedAtMs: Number(row.updated_at_ms) };
    }
    const diskPath = this.getUserMemoryPath(userId);
    if (fs.existsSync(diskPath)) {
      try {
        const content = fs.readFileSync(diskPath, 'utf8');
        const st = fs.statSync(diskPath);
        return { userId, content, updatedAtMs: Math.round(st.mtimeMs) };
      } catch {
        // ignore disk read errors
      }
    }
    // Legacy global profile.md fallback is strictly limited to the primary admin account (never members).
    const firstAdmin = this.getFirstAdminUser();
    if (firstAdmin && firstAdmin.id === userId) {
      const legacyPath = path.join(this.userMemoryDir, 'profile.md');
      if (fs.existsSync(legacyPath)) {
        try {
          const content = fs.readFileSync(legacyPath, 'utf8');
          const st = fs.statSync(legacyPath);
          return { userId, content, updatedAtMs: Math.round(st.mtimeMs) };
        } catch {
          // ignore
        }
      }
    }
    return { userId, content: '', updatedAtMs: 0 };
  }

  setUserMemory(userId: string, content: string): { userId: string; content: string; updatedAtMs: number } {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO user_memory (user_id, content, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET content = excluded.content, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(userId, content, now);
    const diskPath = this.getUserMemoryPath(userId);
    fs.mkdirSync(path.dirname(diskPath), { recursive: true });
    fs.writeFileSync(diskPath, content, 'utf8');
    return { userId, content, updatedAtMs: now };
  }

  setJsonScope(scope: string, val: unknown): void {
    this.db
      .prepare(
        'INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms',
      )
      .run(scope, JSON.stringify(val), Date.now());
  }

  /* ----------------------------- Model Config ---------------------------- */

  getModelConfigRow(): {
    config: ModelRoutingConfig;
    revision: number;
    status: string;
    error: string | null;
    updatedAt: string;
  } {
    const r = this.db.prepare('SELECT * FROM model_config WHERE id = 1').get() as Record<string, unknown>;
    return {
      config: JSON.parse(String(r.config_json)) as ModelRoutingConfig,
      revision: Number(r.revision),
      status: String(r.reload_status),
      error: typeof r.reload_error === 'string' ? r.reload_error : null,
      updatedAt: String(r.updated_at_iso),
    };
  }

  saveModelConfig(config: ModelRoutingConfig, status = 'ok', error: string | null = null): {
    revision: number;
    status: string;
    error: string | null;
    updatedAt: string;
  } {
    const res = this.mutateModelConfig(() => ({ config, status, error }));
    return {
      revision: res.revision,
      status: res.status,
      error: res.error,
      updatedAt: res.updatedAt,
    };
  }

  mutateModelConfig<T = void>(
    updater: (config: ModelRoutingConfig) => {
      config: ModelRoutingConfig;
      result?: T;
      status?: string;
      error?: string | null;
    },
  ): {
    revision: number;
    status: string;
    error: string | null;
    updatedAt: string;
    config: ModelRoutingConfig;
    result: T;
  } {
    const tx = this.db.transaction(() => {
      const cur = this.getModelConfigRow();
      const cloned = JSON.parse(JSON.stringify(cur.config)) as ModelRoutingConfig;
      const out = updater(cloned);
      const revision = cur.revision + 1;
      const status = out.status ?? 'ok';
      const error = out.error ?? null;
      const updatedAt = new Date().toISOString();
      this.db
        .prepare(
          'UPDATE model_config SET config_json = ?, revision = ?, reload_status = ?, reload_error = ?, updated_at_iso = ? WHERE id = 1',
        )
        .run(JSON.stringify(out.config), revision, status, error, updatedAt);
      return {
        revision,
        status,
        error,
        updatedAt,
        config: out.config,
        result: out.result as T,
      };
    });
    return tx();
  }

  /* ----------------------------- Usage Ledger ---------------------------- */

  recordUsage(entry: {
    id?: string;
    createdAtMs?: number;
    userId: string;
    agentId: string;
    subagentId?: string;
    providerId: string;
    profileId: string;
    model: string;
    kind?: string;
    status?: string;
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    latencyMs?: number;
    ttftMs?: number;
    generationMs?: number;
    costUsd?: number;
  }): void {
    const id = entry.id || uuid();
    const createdAtMs =
      typeof entry.createdAtMs === 'number' && Number.isFinite(entry.createdAtMs)
        ? Math.floor(entry.createdAtMs)
        : Date.now();
    const subagentId = entry.subagentId?.trim() || null;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO usage_ledger
         (id, user_id, agent_id, subagent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, ttft_ms, generation_ms, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.userId,
        entry.agentId,
        subagentId,
        entry.providerId,
        entry.profileId,
        entry.model,
        entry.kind ?? 'chat',
        entry.status ?? 'ok',
        entry.input,
        entry.output,
        entry.cacheRead ?? 0,
        entry.cacheWrite ?? 0,
        entry.reasoning ?? 0,
        entry.ttftMs ?? null,
        entry.generationMs ?? null,
        createdAtMs,
      );

    this.db
      .prepare(
        `INSERT OR IGNORE INTO token_usage_events
         (id, user_id, agent_id, subagent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens, cached_tokens, reasoning_tokens, latency_ms, ttft_ms, generation_ms, cost_usd, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.userId,
        entry.agentId,
        subagentId,
        entry.providerId,
        entry.profileId,
        entry.model,
        entry.kind ?? 'chat',
        entry.status ?? 'ok',
        entry.input,
        entry.output,
        entry.cacheRead ?? 0,
        entry.reasoning ?? 0,
        entry.latencyMs ?? null,
        entry.ttftMs ?? null,
        entry.generationMs ?? null,
        entry.costUsd ?? null,
        createdAtMs,
      );
  }

  getSubagentUsageTotals(agentId: string): Map<
    string,
    {
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd: number;
      requests: number;
    }
  > {
    const out = new Map<
      string,
      {
        totalTokens: number;
        inputTokens: number;
        outputTokens: number;
        cachedTokens: number;
        costUsd: number;
        requests: number;
      }
    >();
    try {
      const rows = this.db
        .prepare(
          `SELECT subagent_id,
                  COUNT(*) AS reqs,
                  SUM(input_tokens) AS inp,
                  SUM(output_tokens) AS outp,
                  SUM(cached_tokens) AS cached,
                  SUM(COALESCE(cost_usd, 0)) AS cost
           FROM token_usage_events
           WHERE agent_id = ? AND subagent_id IS NOT NULL AND subagent_id != ''
           GROUP BY subagent_id`,
        )
        .all(agentId) as Array<{
          subagent_id: string;
          reqs: number;
          inp: number;
          outp: number;
          cached: number;
          cost: number;
        }>;
      for (const r of rows) {
        const inputTokens = Number(r.inp ?? 0);
        const outputTokens = Number(r.outp ?? 0);
        out.set(String(r.subagent_id), {
          totalTokens: inputTokens + outputTokens,
          inputTokens,
          outputTokens,
          cachedTokens: Number(r.cached ?? 0),
          costUsd: Number(r.cost ?? 0),
          requests: Number(r.reqs ?? 0),
        });
      }
    } catch {
      // Older DB without column
    }
    return out;
  }

  /* --------------------------- Activity Inbox ---------------------------- */

  createActivityItem(params: {
    userId: string;
    agentId?: string | null;
    kind: string;
    title: string;
    body?: string;
    payload?: Record<string, unknown>;
  }) {
    const id = `act-${uuid().slice(0, 12)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO activity_inbox
         (id, user_id, agent_id, kind, title, body, status, payload_json, read_at_ms, resolved_at_ms, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 'unread', ?, NULL, NULL, ?, ?)`,
      )
      .run(id, params.userId, params.agentId ?? null, params.kind, params.title, params.body ?? '', JSON.stringify(params.payload ?? {}), now, now);
    return {
      id,
      userId: params.userId,
      agentId: params.agentId ?? null,
      kind: params.kind,
      title: params.title,
      body: params.body ?? '',
      status: 'unread',
      payload: params.payload ?? {},
      readAtMs: null,
      resolvedAtMs: null,
      createdAtMs: now,
      updatedAtMs: now,
    };
  }

  listActivityInbox(userId: string, opts: { status?: string; unreadOnly?: boolean; agentId?: string; limit?: number } = {}) {
    const cap = Math.max(1, Math.min(200, opts.limit ?? 50));
    const where: string[] = ['user_id = ?'];
    const params: unknown[] = [userId];
    const effectiveStatus = opts.status ?? (opts.unreadOnly === true ? 'unread' : undefined);
    if (effectiveStatus === 'unread' || effectiveStatus === 'read' || effectiveStatus === 'resolved') {
      where.push('status = ?');
      params.push(effectiveStatus);
    } else if (effectiveStatus === 'unresolved') {
      where.push("status != 'resolved'");
    }
    if (opts.agentId) {
      where.push('agent_id = ?');
      params.push(opts.agentId);
    }
    const rows = this.db
      .prepare(`SELECT * FROM activity_inbox WHERE ${where.join(' AND ')} ORDER BY created_at_ms DESC LIMIT ?`)
      .all(...params, cap) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      userId: String(r.user_id),
      agentId: r.agent_id ? String(r.agent_id) : null,
      kind: String(r.kind),
      title: String(r.title),
      body: String(r.body ?? ''),
      status: String(r.status),
      payload: safeJsonParse<Record<string, unknown>>(String(r.payload_json ?? '{}'), {}),
      readAtMs: r.read_at_ms !== null && r.read_at_ms !== undefined ? Number(r.read_at_ms) : null,
      resolvedAtMs: r.resolved_at_ms !== null && r.resolved_at_ms !== undefined ? Number(r.resolved_at_ms) : null,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    }));
  }

  markActivityRead(userId: string, itemId?: string): number {
    const now = Date.now();
    if (itemId) {
      return this.db
        .prepare("UPDATE activity_inbox SET status = CASE WHEN status = 'unread' THEN 'read' ELSE status END, read_at_ms = COALESCE(read_at_ms, ?), updated_at_ms = ? WHERE id = ? AND user_id = ?")
        .run(now, now, itemId, userId).changes;
    }
    return this.db
      .prepare("UPDATE activity_inbox SET status = 'read', read_at_ms = COALESCE(read_at_ms, ?), updated_at_ms = ? WHERE user_id = ? AND status = 'unread'")
      .run(now, now, userId).changes;
  }

  resolveActivityItem(userId: string, itemId: string, resolution?: string): boolean {
    const now = Date.now();
    const row = this.db
      .prepare('SELECT payload_json FROM activity_inbox WHERE id = ? AND user_id = ?')
      .get(itemId, userId) as { payload_json: string } | undefined;
    if (!row) return false;
    const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
    if (resolution) payload.resolution = resolution;
    this.db
      .prepare("UPDATE activity_inbox SET status = 'resolved', read_at_ms = COALESCE(read_at_ms, ?), resolved_at_ms = ?, payload_json = ?, updated_at_ms = ? WHERE id = ? AND user_id = ?")
      .run(now, now, JSON.stringify(payload), now, itemId, userId);
    return true;
  }

  markAgentActivityRead(userId: string, agentId: string, opts?: { includeApprovals?: boolean }): number {
    const now = Date.now();
    if (opts?.includeApprovals) {
      return this.db
        .prepare(
          "UPDATE activity_inbox SET status = 'read', read_at_ms = COALESCE(read_at_ms, ?), updated_at_ms = ? WHERE user_id = ? AND agent_id = ? AND status = 'unread'",
        )
        .run(now, now, userId, agentId).changes;
    }
    return this.db
      .prepare(
        "UPDATE activity_inbox SET status = 'read', read_at_ms = COALESCE(read_at_ms, ?), updated_at_ms = ? WHERE user_id = ? AND agent_id = ? AND status = 'unread' AND kind != 'approval-needed'",
      )
      .run(now, now, userId, agentId).changes;
  }

  resolveApprovalActivityItems(
    userId: string,
    agentId: string,
    entryId?: string,
    resolution?: string,
  ): number {
    const now = Date.now();
    const rows = this.db
      .prepare(
        "SELECT id, payload_json FROM activity_inbox WHERE user_id = ? AND agent_id = ? AND kind = 'approval-needed' AND status != 'resolved'",
      )
      .all(userId, agentId) as Array<{ id: string; payload_json: string }>;
    let updated = 0;
    for (const row of rows) {
      const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
      if (entryId && typeof payload.entryId === 'string' && payload.entryId !== entryId) {
        continue;
      }
      if (resolution) payload.resolution = resolution;
      const res = this.db
        .prepare(
          "UPDATE activity_inbox SET status = 'resolved', read_at_ms = COALESCE(read_at_ms, ?), resolved_at_ms = COALESCE(resolved_at_ms, ?), payload_json = ?, updated_at_ms = ? WHERE id = ? AND user_id = ?",
        )
        .run(now, now, JSON.stringify(payload), now, row.id, userId);
      updated += res.changes;
    }
    return updated;
  }

  reconcileStaleApprovalActivities(): number {
    const now = Date.now();
    const rows = this.db
      .prepare("SELECT id, agent_id, payload_json FROM activity_inbox WHERE kind = 'approval-needed' AND status != 'resolved'")
      .all() as Array<{ id: string; agent_id: string | null; payload_json: string }>;
    let resolved = 0;
    for (const row of rows) {
      const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
      const entryId = typeof payload.entryId === 'string' ? payload.entryId : '';
      let stillPending = false;
      if (row.agent_id && entryId) {
        const apr = this.db
          .prepare('SELECT status, expires_at_ms FROM approvals WHERE agent_id = ? AND entry_id = ?')
          .get(row.agent_id, entryId) as { status?: string; expires_at_ms?: number | null } | undefined;
        if (apr && apr.status === 'pending' && (apr.expires_at_ms == null || Number(apr.expires_at_ms) > now)) {
          stillPending = true;
        }
      }
      if (!stillPending) {
        payload.resolution = payload.resolution ?? 'expired';
        const res = this.db
          .prepare(
            "UPDATE activity_inbox SET status = 'resolved', read_at_ms = COALESCE(read_at_ms, ?), resolved_at_ms = COALESCE(resolved_at_ms, ?), payload_json = ?, updated_at_ms = ? WHERE id = ?",
          )
          .run(now, now, JSON.stringify(payload), now, row.id);
        resolved += res.changes;
      }
    }
    return resolved;
  }

  setActivityItemState(
    userId: string,
    itemId: string,
    state: 'unread' | 'read' | 'resolved',
    resolution?: string,
  ) {
    const now = Date.now();
    const row = this.db
      .prepare('SELECT * FROM activity_inbox WHERE id = ? AND user_id = ?')
      .get(itemId, userId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const payload = safeJsonParse<Record<string, unknown>>(String(row.payload_json ?? '{}'), {});
    if (resolution !== undefined && resolution.trim()) {
      payload.resolution = resolution.trim().slice(0, 500);
    }
    const readAtMs =
      state === 'unread'
        ? null
        : row.read_at_ms !== null && row.read_at_ms !== undefined
          ? Number(row.read_at_ms)
          : now;
    const resolvedAtMs = state === 'resolved' ? now : null;
    this.db
      .prepare(
        `UPDATE activity_inbox
         SET status = ?, read_at_ms = ?, resolved_at_ms = ?, payload_json = ?, updated_at_ms = ?
         WHERE id = ? AND user_id = ?`,
      )
      .run(state, readAtMs, resolvedAtMs, JSON.stringify(payload), now, itemId, userId);
    const updated = this.db
      .prepare('SELECT * FROM activity_inbox WHERE id = ? AND user_id = ?')
      .get(itemId, userId) as Record<string, unknown> | undefined;
    if (!updated) return null;
    return {
      id: String(updated.id),
      userId: String(updated.user_id),
      agentId: updated.agent_id ? String(updated.agent_id) : null,
      kind: String(updated.kind),
      title: String(updated.title),
      body: String(updated.body ?? ''),
      status: String(updated.status),
      payload: safeJsonParse<Record<string, unknown>>(String(updated.payload_json ?? '{}'), {}),
      readAtMs: updated.read_at_ms !== null && updated.read_at_ms !== undefined ? Number(updated.read_at_ms) : null,
      resolvedAtMs: updated.resolved_at_ms !== null && updated.resolved_at_ms !== undefined ? Number(updated.resolved_at_ms) : null,
      createdAtMs: Number(updated.created_at_ms),
      updatedAtMs: Number(updated.updated_at_ms),
    };
  }

  recordSecurityAudit(entry: {
    eventType: string;
    actorUserId?: string | null;
    actorDeviceId?: string | null;
    remoteIp?: string | null;
    targetId?: string | null;
    outcome?: string;
    detail?: Record<string, unknown>;
  }): void {
    try {
      this.db
        .prepare(
          `INSERT INTO security_audit_logs
           (id, event_type, actor_user_id, actor_device_id, remote_ip, target_id, outcome, detail_json, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          uuid(),
          entry.eventType,
          entry.actorUserId ?? null,
          entry.actorDeviceId ?? null,
          entry.remoteIp ?? null,
          entry.targetId ?? null,
          entry.outcome ?? 'ok',
          JSON.stringify(entry.detail ?? {}),
          Date.now(),
        );
    } catch {
      // avoid cascading failure inside error paths
    }
  }

  listSecurityAuditLogs(limit = 100, eventType?: string): Array<{
    id: string;
    eventType: string;
    actorUserId: string | null;
    actorDeviceId: string | null;
    remoteIp: string | null;
    targetId: string | null;
    outcome: string;
    detail: Record<string, unknown>;
    createdAtMs: number;
  }> {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = (
      eventType
        ? this.db
            .prepare(
              'SELECT * FROM security_audit_logs WHERE event_type = ? ORDER BY created_at_ms DESC LIMIT ?',
            )
            .all(eventType, safeLimit)
        : this.db.prepare('SELECT * FROM security_audit_logs ORDER BY created_at_ms DESC LIMIT ?').all(safeLimit)
    ) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      eventType: String(r.event_type),
      actorUserId: r.actor_user_id ? String(r.actor_user_id) : null,
      actorDeviceId: r.actor_device_id ? String(r.actor_device_id) : null,
      remoteIp: r.remote_ip ? String(r.remote_ip) : null,
      targetId: r.target_id ? String(r.target_id) : null,
      outcome: String(r.outcome),
      detail: (() => {
        try {
          const parsed = typeof r.detail_json === 'string' ? JSON.parse(r.detail_json) : null;
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
        } catch {
          return {};
        }
      })(),
      createdAtMs: Number(r.created_at_ms),
    }));
  }

  /* ------------------------------ User Quotas ------------------------------ */

  getUserQuota(userId: string): {
    userId: string;
    enabled: boolean;
    allowedProfileIds: string[] | null;
    allowedProviderIds: string[] | null;
    dailySpendLimitUsd: number | null;
    monthlySpendLimitUsd: number | null;
    dailyTokenLimit: number | null;
    concurrencyLimit: number | null;
    mediaRpmLimit: number | null;
    updatedAtMs: number;
  } {
    const row = this.db
      .prepare('SELECT * FROM user_quotas WHERE user_id = ?')
      .get(userId) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        userId,
        enabled: true,
        allowedProfileIds: null,
        allowedProviderIds: null,
        dailySpendLimitUsd: null,
        monthlySpendLimitUsd: null,
        dailyTokenLimit: null,
        concurrencyLimit: null,
        mediaRpmLimit: null,
        updatedAtMs: 0,
      };
    }
    const parseOptArr = (raw: unknown): string[] | null => {
      if (typeof raw !== 'string' || !raw.trim()) return null;
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map(String) : null;
      } catch {
        return null;
      }
    };
    const parseOptNum = (raw: unknown): number | null =>
      typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    return {
      userId,
      enabled: row.enabled !== 0,
      allowedProfileIds: parseOptArr(row.allowed_profile_ids_json),
      allowedProviderIds: parseOptArr(row.allowed_provider_ids_json),
      dailySpendLimitUsd: parseOptNum(row.daily_spend_limit_usd),
      monthlySpendLimitUsd: parseOptNum(row.monthly_spend_limit_usd),
      dailyTokenLimit: parseOptNum(row.daily_token_limit),
      concurrencyLimit: parseOptNum(row.concurrency_limit),
      mediaRpmLimit: parseOptNum(row.media_rpm_limit),
      updatedAtMs: Number(row.updated_at_ms ?? 0),
    };
  }

  setUserQuota(
    userId: string,
    patch: {
      enabled?: boolean;
      allowedProfileIds?: string[] | null;
      allowedProviderIds?: string[] | null;
      dailySpendLimitUsd?: number | null;
      monthlySpendLimitUsd?: number | null;
      dailyTokenLimit?: number | null;
      concurrencyLimit?: number | null;
      mediaRpmLimit?: number | null;
    },
  ) {
    const cur = this.getUserQuota(userId);
    const now = Date.now();
    const next = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
      allowedProfileIds:
        patch.allowedProfileIds !== undefined ? patch.allowedProfileIds : cur.allowedProfileIds,
      allowedProviderIds:
        patch.allowedProviderIds !== undefined ? patch.allowedProviderIds : cur.allowedProviderIds,
      dailySpendLimitUsd:
        patch.dailySpendLimitUsd !== undefined ? patch.dailySpendLimitUsd : cur.dailySpendLimitUsd,
      monthlySpendLimitUsd:
        patch.monthlySpendLimitUsd !== undefined ? patch.monthlySpendLimitUsd : cur.monthlySpendLimitUsd,
      dailyTokenLimit:
        patch.dailyTokenLimit !== undefined ? patch.dailyTokenLimit : cur.dailyTokenLimit,
      concurrencyLimit:
        patch.concurrencyLimit !== undefined ? patch.concurrencyLimit : cur.concurrencyLimit,
      mediaRpmLimit:
        patch.mediaRpmLimit !== undefined ? patch.mediaRpmLimit : cur.mediaRpmLimit,
    };
    this.db
      .prepare(
        `INSERT INTO user_quotas (
           user_id, enabled, allowed_profile_ids_json, allowed_provider_ids_json,
           daily_spend_limit_usd, monthly_spend_limit_usd, daily_token_limit,
           concurrency_limit, media_rpm_limit, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           enabled = excluded.enabled,
           allowed_profile_ids_json = excluded.allowed_profile_ids_json,
           allowed_provider_ids_json = excluded.allowed_provider_ids_json,
           daily_spend_limit_usd = excluded.daily_spend_limit_usd,
           monthly_spend_limit_usd = excluded.monthly_spend_limit_usd,
           daily_token_limit = excluded.daily_token_limit,
           concurrency_limit = excluded.concurrency_limit,
           media_rpm_limit = excluded.media_rpm_limit,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        userId,
        next.enabled ? 1 : 0,
        next.allowedProfileIds !== null ? JSON.stringify(next.allowedProfileIds) : null,
        next.allowedProviderIds !== null ? JSON.stringify(next.allowedProviderIds) : null,
        next.dailySpendLimitUsd,
        next.monthlySpendLimitUsd,
        next.dailyTokenLimit,
        next.concurrencyLimit,
        next.mediaRpmLimit,
        now,
      );
    return this.getUserQuota(userId);
  }

  getUserSpendAndTokens(userId: string, sinceMs: number): { spendUsd: number; totalTokens: number } {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS spend_usd,
           COALESCE(SUM(input_tokens + output_tokens + cached_tokens + reasoning_tokens), 0) AS total_tokens
         FROM token_usage_events
         WHERE user_id = ? AND created_at_ms >= ?`,
      )
      .get(userId, sinceMs) as { spend_usd?: number; total_tokens?: number } | undefined;
    return {
      spendUsd: Number(row?.spend_usd ?? 0),
      totalTokens: Number(row?.total_tokens ?? 0),
    };
  }

  getProviderSpendUsd(providerId: string, sinceMs: number): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS spend_usd
         FROM token_usage_events
         WHERE provider_id = ? AND created_at_ms >= ?`,
      )
      .get(providerId, sinceMs) as { spend_usd?: number } | undefined;
    return Number(row?.spend_usd ?? 0);
  }

  /* ------------------------ Subagent Sessions (Durable) ------------------------ */

  private mapSubagentSessionRow(r: Record<string, unknown>): SubagentSessionRow {
    return {
      id: String(r.id),
      parentAgentId: String(r.parent_agent_id),
      conversationAgentId: String(r.conversation_agent_id),
      subagentType: String(r.subagent_type),
      prompt: String(r.prompt),
      status: String(r.status),
      ...(r.model ? { model: String(r.model) } : {}),
      messagesJson: String(r.messages_json ?? '[]'),
      ...(r.result !== null && r.result !== undefined ? { result: String(r.result) } : {}),
      ...(r.error !== null && r.error !== undefined ? { error: String(r.error) } : {}),
      stepsCompleted: Number(r.steps_completed ?? 0),
      tokensUsed: Number(r.tokens_used ?? 0),
      ...(r.worktree_path ? { worktreePath: String(r.worktree_path) } : {}),
      ...(r.worktree_branch ? { worktreeBranch: String(r.worktree_branch) } : {}),
      ...(r.base_commit ? { baseCommit: String(r.base_commit) } : {}),
      background: Boolean(r.background),
      startedAtMs: Number(r.started_at_ms ?? 0),
      ...(r.ended_at_ms !== null && r.ended_at_ms !== undefined ? { endedAtMs: Number(r.ended_at_ms) } : {}),
      updatedAtMs: Number(r.updated_at_ms ?? 0),
    };
  }

  upsertSubagentSession(row: Omit<SubagentSessionRow, 'updatedAtMs'> & { updatedAtMs?: number }): SubagentSessionRow {
    const now = row.updatedAtMs ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO subagent_sessions (
          id, parent_agent_id, conversation_agent_id, subagent_type, prompt, status, model,
          messages_json, result, error, steps_completed, tokens_used,
          worktree_path, worktree_branch, base_commit, background,
          started_at_ms, ended_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          model = COALESCE(excluded.model, subagent_sessions.model),
          messages_json = excluded.messages_json,
          result = excluded.result,
          error = excluded.error,
          steps_completed = excluded.steps_completed,
          tokens_used = excluded.tokens_used,
          worktree_path = COALESCE(excluded.worktree_path, subagent_sessions.worktree_path),
          worktree_branch = COALESCE(excluded.worktree_branch, subagent_sessions.worktree_branch),
          base_commit = COALESCE(excluded.base_commit, subagent_sessions.base_commit),
          ended_at_ms = excluded.ended_at_ms,
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        row.id,
        row.parentAgentId,
        row.conversationAgentId,
        row.subagentType,
        row.prompt,
        row.status,
        row.model ?? null,
        row.messagesJson ?? '[]',
        row.result ?? null,
        row.error ?? null,
        row.stepsCompleted,
        row.tokensUsed,
        row.worktreePath ?? null,
        row.worktreeBranch ?? null,
        row.baseCommit ?? null,
        row.background ? 1 : 0,
        row.startedAtMs,
        row.endedAtMs ?? null,
        now,
      );
    return this.getSubagentSession(row.id)!;
  }

  getSubagentSession(id: string): SubagentSessionRow | null {
    const r = this.db.prepare('SELECT * FROM subagent_sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this.mapSubagentSessionRow(r) : null;
  }

  listSubagentSessionsForParent(parentAgentId: string, limit = 50): SubagentSessionRow[] {
    const rows = this.db
      .prepare('SELECT * FROM subagent_sessions WHERE parent_agent_id = ? ORDER BY started_at_ms DESC LIMIT ?')
      .all(parentAgentId, Math.max(1, Math.min(200, limit))) as Record<string, unknown>[];
    return rows.map((r) => this.mapSubagentSessionRow(r));
  }

  listSubagentSessionsForConversation(conversationAgentId: string, limit = 50): SubagentSessionRow[] {
    const rows = this.db
      .prepare('SELECT * FROM subagent_sessions WHERE conversation_agent_id = ? ORDER BY started_at_ms DESC LIMIT ?')
      .all(conversationAgentId, Math.max(1, Math.min(200, limit))) as Record<string, unknown>[];
    return rows.map((r) => this.mapSubagentSessionRow(r));
  }

  deleteSubagentSession(id: string): boolean {
    const res = this.db.prepare('DELETE FROM subagent_sessions WHERE id = ?').run(id);
    return res.changes > 0;
  }

  pruneOldSubagentSessions(parentAgentId: string, keep = 50): number {
    const rows = this.db
      .prepare(
        `SELECT id FROM subagent_sessions
         WHERE parent_agent_id = ? AND status != 'running'
         ORDER BY COALESCE(ended_at_ms, updated_at_ms) DESC
         LIMIT -1 OFFSET ?`,
      )
      .all(parentAgentId, Math.max(5, keep)) as Array<{ id: string }>;
    if (rows.length === 0) return 0;
    const del = this.db.prepare('DELETE FROM subagent_sessions WHERE id = ?');
    for (const r of rows) del.run(r.id);
    return rows.length;
  }

  /* ----------------------------- Shared Team Tasks ----------------------------- */

  private mapTeamTaskRow(r: Record<string, unknown>): TeamTaskRow {
    return {
      id: String(r.id),
      conversationAgentId: String(r.conversation_agent_id),
      title: String(r.title),
      description: String(r.description ?? ''),
      status: String(r.status) as TeamTaskRow['status'],
      ownerId: r.owner_id ? String(r.owner_id) : null,
      dependsOn: safeJsonParse<string[]>(String(r.depends_on_json ?? '[]'), []),
      result: r.result !== null && r.result !== undefined ? String(r.result) : null,
      version: Number(r.version ?? 1),
      createdAtMs: Number(r.created_at_ms ?? 0),
      updatedAtMs: Number(r.updated_at_ms ?? 0),
    };
  }

  createTeamTask(params: {
    conversationAgentId: string;
    title: string;
    description?: string;
    dependsOn?: string[];
  }): TeamTaskRow {
    const id = `tt-${uuid().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO team_tasks (
          id, conversation_agent_id, title, description, status, owner_id, depends_on_json, result, version, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, 'open', NULL, ?, NULL, 1, ?, ?)`,
      )
      .run(
        id,
        params.conversationAgentId,
        params.title.trim(),
        (params.description ?? '').trim(),
        JSON.stringify(params.dependsOn ?? []),
        now,
        now,
      );
    const row = this.db.prepare('SELECT * FROM team_tasks WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapTeamTaskRow(row);
  }

  listTeamTasks(conversationAgentId: string): TeamTaskRow[] {
    const rows = this.db
      .prepare('SELECT * FROM team_tasks WHERE conversation_agent_id = ? ORDER BY created_at_ms ASC')
      .all(conversationAgentId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTeamTaskRow(r));
  }

  claimTeamTask(
    conversationAgentId: string,
    taskId: string,
    ownerId: string,
    expectedVersion?: number,
  ): { ok: boolean; task?: TeamTaskRow; error?: string } {
    const now = Date.now();
    const res =
      expectedVersion !== undefined
        ? this.db
            .prepare(
              `UPDATE team_tasks SET status = 'claimed', owner_id = ?, version = version + 1, updated_at_ms = ?
               WHERE id = ? AND conversation_agent_id = ? AND status = 'open' AND version = ?`,
            )
            .run(ownerId, now, taskId, conversationAgentId, expectedVersion)
        : this.db
            .prepare(
              `UPDATE team_tasks SET status = 'claimed', owner_id = ?, version = version + 1, updated_at_ms = ?
               WHERE id = ? AND conversation_agent_id = ? AND status = 'open'`,
            )
            .run(ownerId, now, taskId, conversationAgentId);
    const row = this.db
      .prepare('SELECT * FROM team_tasks WHERE id = ? AND conversation_agent_id = ?')
      .get(taskId, conversationAgentId) as Record<string, unknown> | undefined;
    if (!row) return { ok: false, error: `Team task not found: ${taskId}` };
    if (res.changes === 0) {
      return { ok: false, error: 'Task is not open or version conflict', task: this.mapTeamTaskRow(row) };
    }
    return { ok: true, task: this.mapTeamTaskRow(row) };
  }

  completeTeamTask(
    conversationAgentId: string,
    taskId: string,
    result?: string,
  ): { ok: boolean; task?: TeamTaskRow; error?: string } {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE team_tasks SET status = 'done', result = ?, version = version + 1, updated_at_ms = ?
         WHERE id = ? AND conversation_agent_id = ?`,
      )
      .run(result ?? null, now, taskId, conversationAgentId);
    if (res.changes === 0) return { ok: false, error: `Team task not found: ${taskId}` };
    const row = this.db
      .prepare('SELECT * FROM team_tasks WHERE id = ? AND conversation_agent_id = ?')
      .get(taskId, conversationAgentId) as Record<string, unknown>;
    return { ok: true, task: this.mapTeamTaskRow(row) };
  }

  blockTeamTask(
    conversationAgentId: string,
    taskId: string,
    reason?: string,
  ): { ok: boolean; task?: TeamTaskRow; error?: string } {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE team_tasks SET status = 'blocked', result = ?, version = version + 1, updated_at_ms = ?
         WHERE id = ? AND conversation_agent_id = ?`,
      )
      .run(reason ?? null, now, taskId, conversationAgentId);
    if (res.changes === 0) return { ok: false, error: `Team task not found: ${taskId}` };
    const row = this.db
      .prepare('SELECT * FROM team_tasks WHERE id = ? AND conversation_agent_id = ?')
      .get(taskId, conversationAgentId) as Record<string, unknown>;
    return { ok: true, task: this.mapTeamTaskRow(row) };
  }

  /* -------------------------------- Agent Plans -------------------------------- */

  getAgentPlan(agentId: string): {
    agentId: string;
    status: 'inactive' | 'planning' | 'awaiting_approval' | 'approved' | 'rejected';
    title: string;
    content: string;
    feedback: string;
    version: number;
    updatedAtMs: number;
  } | null {
    const r = this.db.prepare('SELECT * FROM agent_plans WHERE agent_id = ?').get(agentId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      agentId: String(r.agent_id),
      status: String(r.status) as 'inactive' | 'planning' | 'awaiting_approval' | 'approved' | 'rejected',
      title: String(r.title ?? ''),
      content: String(r.content ?? ''),
      feedback: String(r.feedback ?? ''),
      version: Number(r.version ?? 1),
      updatedAtMs: Number(r.updated_at_ms ?? 0),
    };
  }

  upsertAgentPlan(plan: {
    agentId: string;
    status: 'inactive' | 'planning' | 'awaiting_approval' | 'approved' | 'rejected';
    title: string;
    content: string;
    feedback: string;
    version: number;
    updatedAtMs: number;
  }) {
    this.db
      .prepare(
        `INSERT INTO agent_plans (agent_id, status, title, content, feedback, version, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           status = excluded.status,
           title = excluded.title,
           content = excluded.content,
           feedback = excluded.feedback,
           version = excluded.version,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(plan.agentId, plan.status, plan.title, plan.content, plan.feedback, plan.version, plan.updatedAtMs);
    return plan;
  }

  /* --------------------------- Agent Working State ----------------------------- */

  getAgentWorkingState(agentId: string): {
    touchedFiles: string[];
    verifications: Array<{ command: string; passed: boolean; summary: string; atMs: number }>;
    keyDecisions: string[];
    activeConstraints: string[];
    updatedAtMs?: number;
  } | null {
    const r = this.db
      .prepare('SELECT state_json, updated_at_ms FROM agent_working_states WHERE agent_id = ?')
      .get(agentId) as { state_json?: string; updated_at_ms?: number } | undefined;
    if (!r?.state_json) return null;
    const parsed = safeJsonParse<{
      touchedFiles: string[];
      verifications: Array<{ command: string; passed: boolean; summary: string; atMs: number }>;
      keyDecisions: string[];
      activeConstraints: string[];
    } | null>(r.state_json, null);
    if (!parsed) return null;
    return {
      ...parsed,
      ...(typeof r.updated_at_ms === 'number' ? { updatedAtMs: r.updated_at_ms } : {}),
    };
  }

  upsertAgentWorkingState(
    agentId: string,
    state: {
      touchedFiles: string[];
      verifications: Array<{ command: string; passed: boolean; summary: string; atMs: number }>;
      keyDecisions: string[];
      activeConstraints: string[];
    },
  ): void {
    this.db
      .prepare(
        `INSERT INTO agent_working_states (agent_id, state_json, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           state_json = excluded.state_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(agentId, JSON.stringify(state), Date.now());
  }

  /* -------------------------------- Agent Goals -------------------------------- */

  getAgentGoal(agentId: string): {
    agentId: string;
    objective: string;
    acceptanceCriteria: string;
    status: 'active' | 'paused' | 'completed' | 'blocked';
    mode: 'same_session' | 'ralph_fresh';
    roundsCompleted: number;
    maxRounds: number;
    tokensUsed: number;
    maxTokenBudget: number | null;
    consecutiveNoProgress: number;
    consecutiveErrors: number;
    lastProgressFingerprint: string;
    lastHandoff: string;
    blockCode: string | null;
    blockReason: string | null;
    version: number;
    updatedAtMs: number;
  } | null {
    const r = this.db.prepare('SELECT * FROM agent_goals WHERE agent_id = ?').get(agentId) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    return {
      agentId: String(r.agent_id),
      objective: String(r.objective),
      acceptanceCriteria: String(r.acceptance_criteria ?? ''),
      status: String(r.status) as 'active' | 'paused' | 'completed' | 'blocked',
      mode: String(r.mode) as 'same_session' | 'ralph_fresh',
      roundsCompleted: Number(r.rounds_completed ?? 0),
      maxRounds: Number(r.max_rounds ?? 64),
      tokensUsed: Number(r.tokens_used ?? 0),
      maxTokenBudget:
        r.max_token_budget !== null && r.max_token_budget !== undefined ? Number(r.max_token_budget) : null,
      consecutiveNoProgress: Number(r.consecutive_no_progress ?? 0),
      consecutiveErrors: Number(r.consecutive_errors ?? 0),
      lastProgressFingerprint: String(r.last_progress_fingerprint ?? ''),
      lastHandoff: String(r.last_handoff ?? ''),
      blockCode: r.block_code ? String(r.block_code) : null,
      blockReason: r.block_reason ? String(r.block_reason) : null,
      version: Number(r.version ?? 1),
      updatedAtMs: Number(r.updated_at_ms ?? 0),
    };
  }

  upsertAgentGoal(goal: {
    agentId: string;
    objective: string;
    acceptanceCriteria: string;
    status: 'active' | 'paused' | 'completed' | 'blocked';
    mode: 'same_session' | 'ralph_fresh';
    roundsCompleted: number;
    maxRounds: number;
    tokensUsed: number;
    maxTokenBudget: number | null;
    consecutiveNoProgress: number;
    consecutiveErrors: number;
    lastProgressFingerprint: string;
    lastHandoff: string;
    blockCode: string | null;
    blockReason: string | null;
    version: number;
    updatedAtMs: number;
  }) {
    this.db
      .prepare(
        `INSERT INTO agent_goals (
          agent_id, objective, acceptance_criteria, status, mode, rounds_completed, max_rounds,
          tokens_used, max_token_budget, consecutive_no_progress, consecutive_errors,
          last_progress_fingerprint, last_handoff, block_code, block_reason, version, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id) DO UPDATE SET
          objective = excluded.objective,
          acceptance_criteria = excluded.acceptance_criteria,
          status = excluded.status,
          mode = excluded.mode,
          rounds_completed = excluded.rounds_completed,
          max_rounds = excluded.max_rounds,
          tokens_used = excluded.tokens_used,
          max_token_budget = excluded.max_token_budget,
          consecutive_no_progress = excluded.consecutive_no_progress,
          consecutive_errors = excluded.consecutive_errors,
          last_progress_fingerprint = excluded.last_progress_fingerprint,
          last_handoff = excluded.last_handoff,
          block_code = excluded.block_code,
          block_reason = excluded.block_reason,
          version = excluded.version,
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        goal.agentId,
        goal.objective,
        goal.acceptanceCriteria,
        goal.status,
        goal.mode,
        goal.roundsCompleted,
        goal.maxRounds,
        goal.tokensUsed,
        goal.maxTokenBudget,
        goal.consecutiveNoProgress,
        goal.consecutiveErrors,
        goal.lastProgressFingerprint,
        goal.lastHandoff,
        goal.blockCode,
        goal.blockReason,
        goal.version,
        goal.updatedAtMs,
      );
    return goal;
  }

  clearAgentGoal(agentId: string): void {
    this.db.prepare('DELETE FROM agent_goals WHERE agent_id = ?').run(agentId);
  }

  /* --------------------------- Hybrid Memory Items ----------------------------- */

  private mapMemoryItemRow(r: Record<string, unknown>): MemoryItemRow {
    const rawCat = String(r.category ?? 'fact');
    const validCats = new Set(['profile', 'preference', 'feedback', 'project', 'fact', 'reference']);
    const rawStatus = String(r.status ?? 'active');
    const validStatuses = new Set(['active', 'superseded', 'archived', 'rejected']);
    return {
      id: String(r.id),
      scope: String(r.scope) as 'agent' | 'user',
      ownerId: String(r.owner_id),
      category: (validCats.has(rawCat) ? rawCat : 'fact') as MemoryCategory,
      status: (validStatuses.has(rawStatus) ? rawStatus : 'active') as MemoryStatus,
      title: String(r.title ?? ''),
      content: String(r.content ?? ''),
      tags: safeJsonParse<string[]>(String(r.tags_json ?? '[]'), []),
      importance: Number(r.importance ?? 1.0),
      confidence: Number.isFinite(Number(r.confidence)) ? Number(r.confidence) : 1.0,
      pinned: Boolean(r.pinned),
      source: String(r.source ?? 'manual'),
      evidenceCount: Math.max(1, Math.floor(Number(r.evidence_count ?? 1) || 1)),
      supersededBy: r.superseded_by ? String(r.superseded_by) : null,
      validAtMs: r.valid_at_ms !== null && r.valid_at_ms !== undefined ? Number(r.valid_at_ms) : null,
      invalidAtMs: r.invalid_at_ms !== null && r.invalid_at_ms !== undefined ? Number(r.invalid_at_ms) : null,
      sourceEntryIds: safeJsonParse<string[]>(String(r.source_entry_ids_json ?? '[]'), []),
      contentHash: String(r.content_hash ?? ''),
      createdAtMs: Number(r.created_at_ms ?? 0),
      updatedAtMs: Number(r.updated_at_ms ?? 0),
    };
  }

  private syncMemoryItemFtsRow(row: MemoryItemRow): void {
    try {
      this.db.prepare('DELETE FROM memory_items_fts WHERE item_id = ?').run(row.id);
      if (row.status !== 'active') return;
      this.db
        .prepare(
          'INSERT INTO memory_items_fts (item_id, scope, owner_id, title, content, tags) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(row.id, row.scope, row.ownerId, row.title, row.content, row.tags.join(' '));
    } catch {
      // FTS5 may be unavailable; ignore cleanly.
    }
  }

  getMemoryItemById(id: string): MemoryItemRow | null {
    const row = this.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMemoryItemRow(row) : null;
  }

  upsertMemoryItem(params: {
    scope: 'agent' | 'user';
    ownerId: string;
    category?: MemoryCategory;
    status?: MemoryStatus;
    title: string;
    content: string;
    tags: string[];
    importance: number;
    confidence?: number;
    pinned: boolean;
    source: string;
    contentHash: string;
    validAtMs?: number | null;
    sourceEntryIds?: string[];
  }): MemoryItemRow {
    const now = Date.now();
    const category = params.category ?? 'fact';
    const status = params.status ?? 'active';
    const confidence = Math.max(0.1, Math.min(1.0, params.confidence ?? 1.0));
    const entryIds = Array.isArray(params.sourceEntryIds) ? [...new Set(params.sourceEntryIds.filter(Boolean))].slice(0, 20) : [];
    const existing = this.db
      .prepare('SELECT * FROM memory_items WHERE scope = ? AND owner_id = ? AND content_hash = ?')
      .get(params.scope, params.ownerId, params.contentHash) as Record<string, unknown> | undefined;
    const id = existing ? String(existing.id) : `mem-${uuid().slice(0, 10)}`;
    if (existing) {
      const prevIds = safeJsonParse<string[]>(String(existing.source_entry_ids_json ?? '[]'), []);
      const mergedIds = [...new Set([...prevIds, ...entryIds])].slice(-20);
      const nextStatus = existing.status === 'rejected' ? 'rejected' : status;
      this.db
        .prepare(
          `UPDATE memory_items
           SET category = ?, status = ?, title = ?, content = ?, tags_json = ?,
               importance = MAX(importance, ?), confidence = MAX(confidence, ?),
               pinned = MAX(pinned, ?), evidence_count = evidence_count + 1,
               source_entry_ids_json = ?, invalid_at_ms = CASE WHEN ? = 'active' THEN NULL ELSE invalid_at_ms END,
               updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          params.category ? category : String(existing.category ?? category),
          nextStatus,
          params.title || String(existing.title ?? ''),
          params.content,
          JSON.stringify(params.tags.length > 0 ? params.tags : safeJsonParse<string[]>(String(existing.tags_json ?? '[]'), [])),
          params.importance,
          confidence,
          params.pinned ? 1 : 0,
          JSON.stringify(mergedIds),
          nextStatus,
          now,
          id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO memory_items (
            id, scope, owner_id, category, status, title, content, tags_json,
            importance, confidence, pinned, source, evidence_count,
            superseded_by, valid_at_ms, invalid_at_ms, source_entry_ids_json,
            content_hash, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.scope,
          params.ownerId,
          category,
          status,
          params.title,
          params.content,
          JSON.stringify(params.tags),
          params.importance,
          confidence,
          params.pinned ? 1 : 0,
          params.source,
          params.validAtMs ?? now,
          JSON.stringify(entryIds),
          params.contentHash,
          now,
          now,
        );
    }
    const row = this.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as Record<string, unknown>;
    const mapped = this.mapMemoryItemRow(row);
    this.syncMemoryItemFtsRow(mapped);
    return mapped;
  }

  updateMemoryItem(
    id: string,
    patch: Partial<{
      title: string;
      content: string;
      contentHash: string;
      category: MemoryCategory;
      status: MemoryStatus;
      tags: string[];
      importance: number;
      confidence: number;
      pinned: boolean;
      supersededBy: string | null;
      validAtMs: number | null;
      invalidAtMs: number | null;
      sourceEntryIds: string[];
    }>,
  ): MemoryItemRow | null {
    const existing = this.getMemoryItemById(id);
    if (!existing) return null;
    const now = Date.now();
    const nextContent = patch.content !== undefined ? patch.content.trim() : existing.content;
    if (!nextContent) return existing;
    const nextHash =
      patch.contentHash ??
      (patch.content !== undefined
        ? createHash('sha256').update(nextContent.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 24)
        : existing.contentHash);
    const nextStatus = patch.status ?? existing.status;
    const nextInvalid =
      patch.invalidAtMs !== undefined
        ? patch.invalidAtMs
        : nextStatus === 'active'
          ? null
          : existing.invalidAtMs ?? now;
    try {
      this.db
        .prepare(
          `UPDATE memory_items
           SET category = ?, status = ?, title = ?, content = ?, tags_json = ?,
               importance = ?, confidence = ?, pinned = ?, superseded_by = ?,
               valid_at_ms = ?, invalid_at_ms = ?, source_entry_ids_json = ?,
               content_hash = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          patch.category ?? existing.category,
          nextStatus,
          patch.title ?? existing.title,
          nextContent,
          JSON.stringify(patch.tags ?? existing.tags),
          patch.importance !== undefined ? Math.max(0.1, Math.min(2.0, patch.importance)) : existing.importance,
          patch.confidence !== undefined ? Math.max(0.1, Math.min(1.0, patch.confidence)) : existing.confidence,
          patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned ? 1 : 0,
          patch.supersededBy !== undefined ? patch.supersededBy : existing.supersededBy,
          patch.validAtMs !== undefined ? patch.validAtMs : existing.validAtMs,
          nextInvalid,
          JSON.stringify(patch.sourceEntryIds ?? existing.sourceEntryIds),
          nextHash,
          now,
          id,
        );
    } catch {
      // Unique constraint collision on content_hash: keep metadata update without hash change
      this.db
        .prepare(
          `UPDATE memory_items
           SET category = ?, status = ?, title = ?, tags_json = ?,
               importance = ?, confidence = ?, pinned = ?, superseded_by = ?,
               valid_at_ms = ?, invalid_at_ms = ?, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          patch.category ?? existing.category,
          nextStatus,
          patch.title ?? existing.title,
          JSON.stringify(patch.tags ?? existing.tags),
          patch.importance !== undefined ? Math.max(0.1, Math.min(2.0, patch.importance)) : existing.importance,
          patch.confidence !== undefined ? Math.max(0.1, Math.min(1.0, patch.confidence)) : existing.confidence,
          patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned ? 1 : 0,
          patch.supersededBy !== undefined ? patch.supersededBy : existing.supersededBy,
          patch.validAtMs !== undefined ? patch.validAtMs : existing.validAtMs,
          nextInvalid,
          now,
          id,
        );
    }
    const updated = this.getMemoryItemById(id);
    if (updated) this.syncMemoryItemFtsRow(updated);
    return updated;
  }

  supersedeMemoryItem(oldId: string, newId: string, nowMs = Date.now()): boolean {
    if (!oldId || !newId || oldId === newId) return false;
    const res = this.db
      .prepare(
        `UPDATE memory_items
         SET status = 'superseded', superseded_by = ?, invalid_at_ms = ?, updated_at_ms = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(newId, nowMs, nowMs, oldId);
    if (res.changes > 0) {
      try {
        this.db.prepare('DELETE FROM memory_items_fts WHERE item_id = ?').run(oldId);
      } catch {
        // ignore if FTS unavailable
      }
      return true;
    }
    return false;
  }

  reinforceMemoryItem(id: string, nowMs = Date.now(), addEntryIds: string[] = []): MemoryItemRow | null {
    const existing = this.getMemoryItemById(id);
    if (!existing) return null;
    const mergedIds = [...new Set([...existing.sourceEntryIds, ...addEntryIds.filter(Boolean)])].slice(-20);
    this.db
      .prepare(
        `UPDATE memory_items
         SET evidence_count = evidence_count + 1,
             confidence = MIN(1.0, confidence + 0.05),
             source_entry_ids_json = ?,
             updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(JSON.stringify(mergedIds), nowMs, id);
    return this.getMemoryItemById(id);
  }

  deleteMemoryItem(id: string): boolean {
    const res = this.db.prepare('DELETE FROM memory_items WHERE id = ?').run(id);
    try {
      this.db.prepare('DELETE FROM memory_items_fts WHERE item_id = ?').run(id);
    } catch {
      // ignore if FTS unavailable
    }
    return res.changes > 0;
  }

  listMemoryItems(params: {
    owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>;
    status?: MemoryStatus | 'all';
    category?: MemoryCategory | string;
    limit?: number;
  }): MemoryItemRow[] {
    if (params.owners.length === 0) return [];
    const ownerClause = params.owners.map(() => '(scope = ? AND owner_id = ?)').join(' OR ');
    const where: string[] = [`(${ownerClause})`];
    const bind: unknown[] = [];
    for (const o of params.owners) {
      bind.push(o.scope, o.ownerId);
    }
    if (params.status && params.status !== 'all') {
      where.push('status = ?');
      bind.push(params.status);
    }
    if (params.category && params.category !== 'all') {
      where.push('category = ?');
      bind.push(params.category);
    }
    bind.push(Math.max(1, Math.min(500, params.limit ?? 250)));
    const rows = this.db
      .prepare(`SELECT * FROM memory_items WHERE ${where.join(' AND ')} ORDER BY pinned DESC, updated_at_ms DESC LIMIT ?`)
      .all(...bind) as Record<string, unknown>[];
    return rows.map((r) => this.mapMemoryItemRow(r));
  }

  listMemoryItemsForOwners(
    owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>,
    limit = 250,
  ): MemoryItemRow[] {
    return this.listMemoryItems({ owners, status: 'active', limit });
  }

  getMemoryExtractionCursor(agentId: string): MemoryExtractionCursorRow {
    const row = this.db
      .prepare('SELECT * FROM memory_extraction_cursors WHERE agent_id = ?')
      .get(agentId) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        agentId,
        lastExtractedSeq: 0,
        lastExtractedAtMs: 0,
        lastDreamAtMs: 0,
        itemsSinceDream: 0,
        lastError: null,
        updatedAtMs: 0,
      };
    }
    return {
      agentId: String(row.agent_id),
      lastExtractedSeq: Number(row.last_extracted_seq ?? 0),
      lastExtractedAtMs: Number(row.last_extracted_at_ms ?? 0),
      lastDreamAtMs: Number(row.last_dream_at_ms ?? 0),
      itemsSinceDream: Number(row.items_since_dream ?? 0),
      lastError: row.last_error ? String(row.last_error) : null,
      updatedAtMs: Number(row.updated_at_ms ?? 0),
    };
  }

  upsertMemoryExtractionCursor(
    agentId: string,
    patch: Partial<Omit<MemoryExtractionCursorRow, 'agentId' | 'updatedAtMs'>>,
  ): MemoryExtractionCursorRow {
    const cur = this.getMemoryExtractionCursor(agentId);
    const now = Date.now();
    const next: MemoryExtractionCursorRow = {
      agentId,
      lastExtractedSeq: patch.lastExtractedSeq ?? cur.lastExtractedSeq,
      lastExtractedAtMs: patch.lastExtractedAtMs ?? cur.lastExtractedAtMs,
      lastDreamAtMs: patch.lastDreamAtMs ?? cur.lastDreamAtMs,
      itemsSinceDream: patch.itemsSinceDream ?? cur.itemsSinceDream,
      lastError: patch.lastError !== undefined ? patch.lastError : cur.lastError,
      updatedAtMs: now,
    };
    this.db
      .prepare(
        `INSERT INTO memory_extraction_cursors
          (agent_id, last_extracted_seq, last_extracted_at_ms, last_dream_at_ms, items_since_dream, last_error, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           last_extracted_seq = excluded.last_extracted_seq,
           last_extracted_at_ms = excluded.last_extracted_at_ms,
           last_dream_at_ms = excluded.last_dream_at_ms,
           items_since_dream = excluded.items_since_dream,
           last_error = excluded.last_error,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        next.agentId,
        next.lastExtractedSeq,
        next.lastExtractedAtMs,
        next.lastDreamAtMs,
        next.itemsSinceDream,
        next.lastError,
        next.updatedAtMs,
      );
    return next;
  }

  getMemoryStats(): {
    totalActive: number;
    totalArchived: number;
    totalSuperseded: number;
    agentActive: number;
    userActive: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS total_active,
           SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS total_archived,
           SUM(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END) AS total_superseded,
           SUM(CASE WHEN status = 'active' AND scope = 'agent' THEN 1 ELSE 0 END) AS agent_active,
           SUM(CASE WHEN status = 'active' AND scope = 'user' THEN 1 ELSE 0 END) AS user_active
         FROM memory_items`,
      )
      .get() as Record<string, unknown> | undefined;
    return {
      totalActive: Number(row?.total_active ?? 0),
      totalArchived: Number(row?.total_archived ?? 0),
      totalSuperseded: Number(row?.total_superseded ?? 0),
      agentActive: Number(row?.agent_active ?? 0),
      userActive: Number(row?.user_active ?? 0),
    };
  }

  getMemoryConfigRaw(): RawMemoryConfig {
    const defaults: RawMemoryConfig = {
      enabled: true,
      fallbackToChatModel: true,
      extractFromCron: false,
      extractFromGroupChat: true,
      minNewTurns: 3,
      idleSeconds: 90,
      preCompactionFlush: true,
      autoDreamEnabled: true,
      dreamIdleMinutes: 120,
      dreamIntervalHours: 24,
      dreamMinNewItems: 12,
      promptBudgetChars: 4000,
      perBotDisabledAgentIds: [],
      externalProvider: {
        provider: 'none',
        mode: 'recall_only',
        baseUrl: '',
        apiKeyEncrypted: null,
        apiKeyMasked: '',
        namespace: '',
        timeoutMs: 15000,
        allowLocalhost: true,
        headers: {},
      },
    };
    const stored = this.getJsonScope<Partial<RawMemoryConfig>>('memory_config', {});
    const ext = stored.externalProvider ?? ({} as Partial<RawMemoryConfig['externalProvider']>);
    const validProviders = new Set<ExternalMemoryProviderKind>(['none', 'mem0', 'supermemory', 'honcho', 'hindsight']);
    const provider = validProviders.has(ext.provider as ExternalMemoryProviderKind)
      ? (ext.provider as ExternalMemoryProviderKind)
      : 'none';
    const mode: ExternalMemoryProviderMode = ext.mode === 'recall_and_write' ? 'recall_and_write' : 'recall_only';
    return {
      enabled: stored.enabled !== undefined ? Boolean(stored.enabled) : defaults.enabled,
      fallbackToChatModel:
        stored.fallbackToChatModel !== undefined ? Boolean(stored.fallbackToChatModel) : defaults.fallbackToChatModel,
      extractFromCron: stored.extractFromCron !== undefined ? Boolean(stored.extractFromCron) : defaults.extractFromCron,
      extractFromGroupChat:
        stored.extractFromGroupChat !== undefined ? Boolean(stored.extractFromGroupChat) : defaults.extractFromGroupChat,
      minNewTurns: Math.max(1, Math.min(20, Math.round(Number(stored.minNewTurns ?? defaults.minNewTurns) || defaults.minNewTurns))),
      idleSeconds: Math.max(10, Math.min(3600, Math.round(Number(stored.idleSeconds ?? defaults.idleSeconds) || defaults.idleSeconds))),
      preCompactionFlush:
        stored.preCompactionFlush !== undefined ? Boolean(stored.preCompactionFlush) : defaults.preCompactionFlush,
      autoDreamEnabled:
        stored.autoDreamEnabled !== undefined ? Boolean(stored.autoDreamEnabled) : defaults.autoDreamEnabled,
      dreamIdleMinutes: Math.max(5, Math.min(1440, Math.round(Number(stored.dreamIdleMinutes ?? defaults.dreamIdleMinutes) || defaults.dreamIdleMinutes))),
      dreamIntervalHours: Math.max(1, Math.min(168, Math.round(Number(stored.dreamIntervalHours ?? defaults.dreamIntervalHours) || defaults.dreamIntervalHours))),
      dreamMinNewItems: Math.max(2, Math.min(200, Math.round(Number(stored.dreamMinNewItems ?? defaults.dreamMinNewItems) || defaults.dreamMinNewItems))),
      promptBudgetChars: Math.max(500, Math.min(16000, Math.round(Number(stored.promptBudgetChars ?? defaults.promptBudgetChars) || defaults.promptBudgetChars))),
      perBotDisabledAgentIds: Array.isArray(stored.perBotDisabledAgentIds)
        ? [...new Set(stored.perBotDisabledAgentIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))]
        : [],
      externalProvider: {
        provider,
        mode,
        baseUrl: typeof ext.baseUrl === 'string' ? ext.baseUrl.trim() : '',
        apiKeyEncrypted: ext.apiKeyEncrypted ?? null,
        apiKeyMasked: typeof ext.apiKeyMasked === 'string' ? ext.apiKeyMasked : '',
        namespace: typeof ext.namespace === 'string' ? ext.namespace.trim() : '',
        timeoutMs: Math.max(2000, Math.min(30000, Math.round(Number(ext.timeoutMs ?? 15000) || 15000))),
        allowLocalhost: ext.allowLocalhost !== undefined ? Boolean(ext.allowLocalhost) : true,
        headers: ext.headers && typeof ext.headers === 'object' ? { ...ext.headers } : {},
      },
    };
  }

  getMemoryConfigPublic(): MemoryExtractionSettings {
    const raw = this.getMemoryConfigRaw();
    return {
      enabled: raw.enabled,
      fallbackToChatModel: raw.fallbackToChatModel,
      extractFromCron: raw.extractFromCron,
      extractFromGroupChat: raw.extractFromGroupChat,
      minNewTurns: raw.minNewTurns,
      idleSeconds: raw.idleSeconds,
      preCompactionFlush: raw.preCompactionFlush,
      autoDreamEnabled: raw.autoDreamEnabled,
      dreamIdleMinutes: raw.dreamIdleMinutes,
      dreamIntervalHours: raw.dreamIntervalHours,
      dreamMinNewItems: raw.dreamMinNewItems,
      promptBudgetChars: raw.promptBudgetChars,
      perBotDisabledAgentIds: raw.perBotDisabledAgentIds,
      externalProvider: {
        provider: raw.externalProvider.provider,
        mode: raw.externalProvider.mode,
        baseUrl: raw.externalProvider.baseUrl,
        hasApiKey: Boolean(raw.externalProvider.apiKeyEncrypted),
        apiKeyMasked: raw.externalProvider.apiKeyMasked ?? '',
        namespace: raw.externalProvider.namespace,
        timeoutMs: raw.externalProvider.timeoutMs,
        allowLocalhost: raw.externalProvider.allowLocalhost,
        headers: raw.externalProvider.headers,
      },
    };
  }

  getExternalMemoryApiKey(): string | null {
    const blob = this.getMemoryConfigRaw().externalProvider.apiKeyEncrypted;
    if (!blob) return null;
    try {
      return decryptVaultSecret(this.dataDir, blob);
    } catch {
      return null;
    }
  }

  saveMemoryConfig(patch: {
    enabled?: boolean;
    fallbackToChatModel?: boolean;
    extractFromCron?: boolean;
    extractFromGroupChat?: boolean;
    minNewTurns?: number;
    idleSeconds?: number;
    preCompactionFlush?: boolean;
    autoDreamEnabled?: boolean;
    dreamIdleMinutes?: number;
    dreamIntervalHours?: number;
    dreamMinNewItems?: number;
    promptBudgetChars?: number;
    perBotDisabledAgentIds?: string[];
    externalProvider?: {
      provider?: ExternalMemoryProviderKind;
      mode?: ExternalMemoryProviderMode;
      baseUrl?: string;
      apiKey?: string;
      clearApiKey?: boolean;
      namespace?: string;
      timeoutMs?: number;
      allowLocalhost?: boolean;
      headers?: Record<string, string>;
    };
  }): MemoryExtractionSettings {
    const cur = this.getMemoryConfigRaw();
    const extPatch = patch.externalProvider;
    let apiKeyEncrypted = cur.externalProvider.apiKeyEncrypted ?? null;
    let apiKeyMasked = cur.externalProvider.apiKeyMasked ?? '';
    if (extPatch?.clearApiKey) {
      apiKeyEncrypted = null;
      apiKeyMasked = '';
    } else if (typeof extPatch?.apiKey === 'string' && extPatch.apiKey.trim().length > 0) {
      const plain = extPatch.apiKey.trim();
      apiKeyEncrypted = encryptVaultSecret(this.dataDir, plain);
      apiKeyMasked = plain.length <= 8 ? '••••••••' : `${plain.slice(0, 3)}••••${plain.slice(-4)}`;
    }
    const next: RawMemoryConfig = {
      enabled: patch.enabled ?? cur.enabled,
      fallbackToChatModel: patch.fallbackToChatModel ?? cur.fallbackToChatModel,
      extractFromCron: patch.extractFromCron ?? cur.extractFromCron,
      extractFromGroupChat: patch.extractFromGroupChat ?? cur.extractFromGroupChat,
      minNewTurns: patch.minNewTurns !== undefined ? Math.max(1, Math.min(20, Math.round(patch.minNewTurns))) : cur.minNewTurns,
      idleSeconds: patch.idleSeconds !== undefined ? Math.max(10, Math.min(3600, Math.round(patch.idleSeconds))) : cur.idleSeconds,
      preCompactionFlush: patch.preCompactionFlush ?? cur.preCompactionFlush,
      autoDreamEnabled: patch.autoDreamEnabled ?? cur.autoDreamEnabled,
      dreamIdleMinutes: patch.dreamIdleMinutes !== undefined ? Math.max(5, Math.min(1440, Math.round(patch.dreamIdleMinutes))) : cur.dreamIdleMinutes,
      dreamIntervalHours: patch.dreamIntervalHours !== undefined ? Math.max(1, Math.min(168, Math.round(patch.dreamIntervalHours))) : cur.dreamIntervalHours,
      dreamMinNewItems: patch.dreamMinNewItems !== undefined ? Math.max(2, Math.min(200, Math.round(patch.dreamMinNewItems))) : cur.dreamMinNewItems,
      promptBudgetChars: patch.promptBudgetChars !== undefined ? Math.max(500, Math.min(16000, Math.round(patch.promptBudgetChars))) : cur.promptBudgetChars,
      perBotDisabledAgentIds: patch.perBotDisabledAgentIds !== undefined
        ? [...new Set(patch.perBotDisabledAgentIds.filter((s) => typeof s === 'string' && s.trim().length > 0))]
        : cur.perBotDisabledAgentIds,
      externalProvider: {
        provider: extPatch?.provider ?? cur.externalProvider.provider,
        mode: extPatch?.mode ?? cur.externalProvider.mode,
        baseUrl: extPatch?.baseUrl !== undefined ? extPatch.baseUrl.trim().replace(/\/+$/, '') : cur.externalProvider.baseUrl,
        apiKeyEncrypted,
        apiKeyMasked,
        namespace: extPatch?.namespace !== undefined ? extPatch.namespace.trim() : cur.externalProvider.namespace,
        timeoutMs: extPatch?.timeoutMs !== undefined ? Math.max(2000, Math.min(30000, Math.round(extPatch.timeoutMs))) : cur.externalProvider.timeoutMs,
        allowLocalhost: extPatch?.allowLocalhost ?? cur.externalProvider.allowLocalhost,
        headers: extPatch?.headers !== undefined ? { ...extPatch.headers } : cur.externalProvider.headers,
      },
    };
    this.setJsonScope('memory_config', next);
    return this.getMemoryConfigPublic();
  }

  setAgentMemoryLearnEnabled(agentId: string, learnEnabled: boolean): boolean {
    const cur = this.getMemoryConfigRaw();
    const set = new Set(cur.perBotDisabledAgentIds);
    if (learnEnabled) set.delete(agentId);
    else set.add(agentId);
    this.saveMemoryConfig({ perBotDisabledAgentIds: [...set] });
    return learnEnabled;
  }

  isAgentMemoryLearnEnabled(agentId: string): boolean {
    const cur = this.getMemoryConfigRaw();
    return cur.enabled && !cur.perBotDisabledAgentIds.includes(agentId);
  }

  searchMemoryItemsFts(
    owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>,
    query: string,
    limit = 60,
  ): Map<string, number> {
    const out = new Map<string, number>();
    if (owners.length === 0 || !query.trim()) return out;
    const tokens = query
      .replace(/["'*()^~:-]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2)
      .slice(0, 8);
    if (tokens.length === 0) return out;
    const matchExpr = tokens.map((t) => `"${t}"*`).join(' OR ');
    const clauses = owners.map(() => '(scope = ? AND owner_id = ?)').join(' OR ');
    const params: unknown[] = [matchExpr];
    for (const o of owners) params.push(o.scope, o.ownerId);
    params.push(Math.max(1, Math.min(100, limit)));
    try {
      const rows = this.db
        .prepare(
          `SELECT item_id, bm25(memory_items_fts) AS rank
           FROM memory_items_fts
           WHERE memory_items_fts MATCH ? AND (${clauses})
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(...params) as Array<{ item_id: string; rank: number }>;
      for (const r of rows) {
        const normalized = 1 / (1 + Math.abs(Number(r.rank ?? 0)));
        out.set(String(r.item_id), normalized);
      }
    } catch {
      // Fallback gracefully if FTS5 query syntax or extension unavailable
    }
    return out;
  }

  /* --------------------------- Turn File Snapshots --------------------------- */

  recordTurnFileSnapshot(row: TurnFileSnapshotRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO turn_file_snapshots
           (id, agent_id, request_id, file_path, existed, before_content_b64, before_sha256, after_sha256, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.agentId,
        row.requestId,
        row.filePath,
        row.existed ? 1 : 0,
        row.beforeContentB64 ?? null,
        row.beforeSha256 ?? null,
        row.afterSha256 ?? null,
        row.createdAtMs,
      );
  }

  listTurnFileSnapshots(agentId: string, limit = 100): TurnFileSnapshotRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, agent_id, request_id, file_path, existed, before_content_b64, before_sha256, after_sha256, created_at_ms
         FROM turn_file_snapshots
         WHERE agent_id = ?
         ORDER BY created_at_ms DESC
         LIMIT ?`,
      )
      .all(agentId, Math.max(1, Math.min(500, Math.floor(limit)))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      agentId: String(r.agent_id),
      requestId: String(r.request_id),
      filePath: String(r.file_path),
      existed: Number(r.existed ?? 0) === 1,
      beforeContentB64: r.before_content_b64 == null ? null : String(r.before_content_b64),
      beforeSha256: r.before_sha256 == null ? null : String(r.before_sha256),
      afterSha256: r.after_sha256 == null ? null : String(r.after_sha256),
      createdAtMs: Number(r.created_at_ms ?? 0),
    }));
  }

  listTurnFileSnapshotsForRequests(
    agentId: string,
    requestIds: readonly string[],
  ): TurnFileSnapshotRow[] {
    const unique = [...new Set(requestIds.map((x) => String(x).trim()).filter(Boolean))];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT id, agent_id, request_id, file_path, existed, before_content_b64, before_sha256, after_sha256, created_at_ms
         FROM turn_file_snapshots
         WHERE agent_id = ? AND request_id IN (${placeholders})
         ORDER BY created_at_ms ASC`,
      )
      .all(agentId, ...unique) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      agentId: String(r.agent_id),
      requestId: String(r.request_id),
      filePath: String(r.file_path),
      existed: Number(r.existed ?? 0) === 1,
      beforeContentB64: r.before_content_b64 == null ? null : String(r.before_content_b64),
      beforeSha256: r.before_sha256 == null ? null : String(r.before_sha256),
      afterSha256: r.after_sha256 == null ? null : String(r.after_sha256),
      createdAtMs: Number(r.created_at_ms ?? 0),
    }));
  }

  deleteTurnFileSnapshots(agentId: string, ids?: readonly string[]): number {
    if (!ids) {
      const res = this.db.prepare('DELETE FROM turn_file_snapshots WHERE agent_id = ?').run(agentId);
      return res.changes;
    }
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return 0;
    const placeholders = unique.map(() => '?').join(', ');
    const res = this.db
      .prepare(`DELETE FROM turn_file_snapshots WHERE agent_id = ? AND id IN (${placeholders})`)
      .run(agentId, ...unique);
    return res.changes;
  }
}

export interface TurnFileSnapshotRow {
  id: string;
  agentId: string;
  requestId: string;
  filePath: string;
  existed: boolean;
  beforeContentB64: string | null;
  beforeSha256: string | null;
  afterSha256: string | null;
  createdAtMs: number;
}
