import os from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { NOTIFICATION_SOUND_IDS, type NotificationSound, type TolerantTranscriptEntry } from '@rokbot/protocol';
import type { AuthContext } from '../../../auth/service.js';
import { isUserVoiceHabitCandidate } from '../../../kernel/kernel.js';
import type { FetchLike } from '../../../kernel/providers/types.js';
import type { AgentRecord, HostDatabase } from '../../../storage/db.js';
import { badRequest, forbidden, HttpError } from '../../../util/http.js';
import { sha256Hex, uuid } from '../../../util/ids.js';
import { RateLimiter } from '../../../util/rate-limit.js';
import type { LocalDeps } from '../../route-deps.js';

export interface LocalRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  pathname: string;
  method: string;
  auth: AuthContext;
  deps: LocalDeps;
  origin: string;
}

export const migrateUploadLimiter = new RateLimiter();
export const mediaQuotaLimiter = new RateLimiter();
export const skillEvalLimiter = new RateLimiter();

export function startOfUtcDayMs(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function enforceMemberMediaQuota(
  db: HostDatabase,
  auth: AuthContext,
  group: 'search' | 'suggestions' | 'voice' | 'avatar',
  opts?: { checkDailySpend?: boolean },
): void {
  if (auth.user.role === 'admin') return;
  const quota = db.getUserQuota(auth.user.id);
  if (!quota.enabled) {
    throw forbidden('account quota disabled by admin');
  }
  const rpmLimit = quota.mediaRpmLimit != null && quota.mediaRpmLimit > 0 ? quota.mediaRpmLimit : 30;
  const rate = mediaQuotaLimiter.check(`${auth.user.id}:${group}`, rpmLimit, 60_000);
  if (!rate.ok) {
    throw new HttpError(429, `rate limit exceeded for ${group} (${rpmLimit}/min)`, {
      'Retry-After': String(rate.retryAfterSec),
    });
  }
  if (opts?.checkDailySpend !== false && quota.dailySpendLimitUsd != null && quota.dailySpendLimitUsd > 0) {
    const spent = db.getUserSpendAndTokens(auth.user.id, startOfUtcDayMs()).spendUsd;
    if (spent >= quota.dailySpendLimitUsd) {
      throw new HttpError(429, 'daily spend quota exceeded');
    }
  }
}


const KNOWN_CONNECTOR_IDS = new Set([
  'gmail',
  'google-calendar',
  'google-drive',
  'slack',
  'notion',
  'github',
  'gitlab',
  'linear',
  'jira',
  'figma',
  'stripe',
  'discord',
  'airtable',
  'asana',
  'trello',
  'hubspot',
  'salesforce',
  'shopify',
  'zendesk',
  'dropbox',
  'x',
  'telegram',
  'feishu',
  'dingtalk',
]);

export function detectCanvasRequiredConnectors(
  sourceTsx?: string | null,
  html?: string | null,
): string[] {
  const combined = `${sourceTsx ?? ''}\n${html ?? ''}`;
  if (!combined.trim()) return [];
  const found = new Set<string>();
  const addId = (raw: string) => {
    const clean = raw.trim().toLowerCase().replace(/^['"]|['"]$/g, '');
    if (KNOWN_CONNECTOR_IDS.has(clean)) found.add(clean);
  };
  for (const m of combined.matchAll(/data-(?:rokbot-)?connector=["']([a-z0-9_-]+)["']/gi)) {
    if (m[1]) addId(m[1]);
  }
  for (const m of combined.matchAll(/requiredConnectors\s*[:=]\s*\[([^\]]+)\]/gi)) {
    if (m[1]) {
      for (const item of m[1].split(',')) addId(item);
    }
  }
  for (const m of combined.matchAll(/useConnector\(\s*["']([a-z0-9_-]+)["']/gi)) {
    if (m[1]) addId(m[1]);
  }
  for (const m of combined.matchAll(/\/local\/connectors\/([a-z0-9_-]+)/gi)) {
    if (m[1]) addId(m[1]);
  }
  return Array.from(found);
}
export type SynthesizeSpeechAudioFn = (opts: {
  text: string;
  voice?: string;
  speed?: number;
  dataDir?: string;
  fetchImpl?: FetchLike;
}) => Promise<{ buffer: Buffer; contentType: string; isFallback: boolean }>;


export const MAX_SUGGESTION_PROMPT_LENGTH = 2000;

export const DEFAULT_SUGGESTIONS_SETTINGS = {
  enabled: true,
  aiEnabled: true,
  completionEnabled: true,
  learningEnabled: true,
  localCompletionEnabled: true,
  runningChipsEnabled: true,
  displayStyle: 'strip' as 'popover' | 'strip',
  aiPrompt: '',
  completionPrompt: '',
  quickPhrases: [
    { id: 'qp-1', text: 'Summarize our status' },
    { id: 'qp-2', text: 'Run checks and report' },
  ],
};

export function validateSuggestionPromptInput(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value !== 'string') {
    throw badRequest(`${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_SUGGESTION_PROMPT_LENGTH) {
    throw badRequest(`${fieldName} must be at most ${MAX_SUGGESTION_PROMPT_LENGTH} characters`);
  }
  return trimmed;
}

export function normalizeQuickPhrasesList(raw: unknown): Array<{ id: string; text: string }> {
  if (!Array.isArray(raw)) throw badRequest('quickPhrases must be an array');
  if (raw.length > 50) throw badRequest('quickPhrases max count is 50');
  const seenTexts = new Set<string>();
  const cleaned: Array<{ id: string; text: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    const text = typeof p.text === 'string' ? p.text.replace(/\s+/g, ' ').trim() : '';
    if (!text || text.length > 200) throw badRequest('quickPhrase text must be 1..200 chars');
    const key = text.toLowerCase();
    if (seenTexts.has(key)) continue;
    seenTexts.add(key);
    const id = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `qp-${uuid().slice(0, 8)}`;
    cleaned.push({ id, text });
  }
  return cleaned;
}

export function hashSuggestionPrompt(prompt: string): string {
  const trimmed = prompt.trim();
  if (!trimmed) return 'default';
  return sha256Hex(trimmed).slice(0, 12);
}

export interface SuggestionsCacheEntry {
  expiresAtMs?: number;
  aiSuggestions: string[];
  source?: 'model' | 'fallback';
}

export interface NormalizedSuggestionQuote {
  id: string;
  text: string;
}

export const MAX_SUGGESTIONS_CACHE_ENTRIES = 256;
export const suggestionsMemoryCache = new Map<string, SuggestionsCacheEntry>();

export interface LastAgentSuggestionsEntry {
  aiSuggestions: string[];
  contextDigest: string;
  lastEntryId: string;
  updatedAtMs: number;
}

export const lastAgentSuggestionsCache = new Map<string, LastAgentSuggestionsEntry>();

export function getLastAgentSuggestionsEntry(key: string): LastAgentSuggestionsEntry | undefined {
  const entry = lastAgentSuggestionsCache.get(key);
  if (!entry) return undefined;
  lastAgentSuggestionsCache.delete(key);
  lastAgentSuggestionsCache.set(key, entry);
  return entry;
}

export function setLastAgentSuggestionsEntry(key: string, entry: LastAgentSuggestionsEntry): void {
  if (lastAgentSuggestionsCache.has(key)) {
    lastAgentSuggestionsCache.delete(key);
  }
  lastAgentSuggestionsCache.set(key, entry);
  while (lastAgentSuggestionsCache.size > MAX_SUGGESTIONS_CACHE_ENTRIES) {
    const oldestKey = lastAgentSuggestionsCache.keys().next().value;
    if (oldestKey === undefined) break;
    lastAgentSuggestionsCache.delete(oldestKey);
  }
}

export function getSuggestionsCacheEntry(key: string): SuggestionsCacheEntry | undefined {
  const entry = suggestionsMemoryCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= Date.now()) {
    suggestionsMemoryCache.delete(key);
    return undefined;
  }
  suggestionsMemoryCache.delete(key);
  suggestionsMemoryCache.set(key, entry);
  return entry;
}

export function setSuggestionsCacheEntry(key: string, entry: SuggestionsCacheEntry): void {
  if (suggestionsMemoryCache.has(key)) {
    suggestionsMemoryCache.delete(key);
  }
  suggestionsMemoryCache.set(key, entry);
  while (suggestionsMemoryCache.size > MAX_SUGGESTIONS_CACHE_ENTRIES) {
    const oldestKey = suggestionsMemoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    suggestionsMemoryCache.delete(oldestKey);
  }
}

export type SuggestionGenSource =
  | 'model'
  | 'fallback'
  | 'model-error'
  | 'model-unavailable'
  | 'busy'
  | 'saturated';

export const inFlightSuggestionPromises = new Map<
  string,
  Promise<{ aiSuggestions: string[]; source: SuggestionGenSource }>
>();
export const MAX_PASSWORD_FAILURE_TRACKER_ENTRIES = 1024;
export const PASSWORD_FAILURE_WINDOW_MS = 15 * 60_000;
const PASSWORD_FAILURE_SWEEP_INTERVAL_OPS = 64;
const PASSWORD_FAILURE_SWEEP_INTERVAL_MS = 60_000;

export interface PasswordFailureRecord {
  count: number;
  resetAtMs: number;
}

export const passwordFailureTracker = new Map<string, PasswordFailureRecord>();
let passwordFailureOps = 0;
let lastPasswordFailureSweepAtMs = 0;

/** Delete all expired entries from `passwordFailureTracker`. */
export function sweepExpiredPasswordFailures(now = Date.now()): number {
  let removed = 0;
  for (const [key, rec] of passwordFailureTracker) {
    if (rec.resetAtMs <= now) {
      passwordFailureTracker.delete(key);
      removed += 1;
    }
  }
  lastPasswordFailureSweepAtMs = now;
  return removed;
}

function maybeSweepPasswordFailures(now: number): void {
  passwordFailureOps += 1;
  if (
    passwordFailureOps % PASSWORD_FAILURE_SWEEP_INTERVAL_OPS === 0 ||
    Math.abs(now - lastPasswordFailureSweepAtMs) >= PASSWORD_FAILURE_SWEEP_INTERVAL_MS ||
    passwordFailureTracker.size >= MAX_PASSWORD_FAILURE_TRACKER_ENTRIES
  ) {
    sweepExpiredPasswordFailures(now);
  }
}

/** Look up an active password failure record, expiring stale entries and refreshing LRU order. */
export function getPasswordFailureRecord(key: string, now = Date.now()): PasswordFailureRecord | undefined {
  maybeSweepPasswordFailures(now);
  const rec = passwordFailureTracker.get(key);
  if (!rec) return undefined;
  if (rec.resetAtMs <= now) {
    passwordFailureTracker.delete(key);
    return undefined;
  }
  passwordFailureTracker.delete(key);
  passwordFailureTracker.set(key, rec);
  return rec;
}

/** Record a failed password attempt with periodic expiration sweep and bounded LRU eviction. */
export function recordPasswordFailure(
  key: string,
  now = Date.now(),
  windowMs = PASSWORD_FAILURE_WINDOW_MS,
): PasswordFailureRecord {
  maybeSweepPasswordFailures(now);
  const existing = passwordFailureTracker.get(key);
  let next: PasswordFailureRecord;
  if (!existing || existing.resetAtMs <= now) {
    next = { count: 1, resetAtMs: now + windowMs };
  } else {
    existing.count += 1;
    next = existing;
  }
  if (passwordFailureTracker.has(key)) {
    passwordFailureTracker.delete(key);
  }
  passwordFailureTracker.set(key, next);
  if (passwordFailureTracker.size > MAX_PASSWORD_FAILURE_TRACKER_ENTRIES) {
    sweepExpiredPasswordFailures(now);
    while (passwordFailureTracker.size > MAX_PASSWORD_FAILURE_TRACKER_ENTRIES) {
      const oldestKey = passwordFailureTracker.keys().next().value;
      if (oldestKey === undefined) break;
      passwordFailureTracker.delete(oldestKey);
    }
  }
  return next;
}

export function sanitizeUserVoiceText(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/^[-*•\d.)\s]+(?=\S)/, '')
    .replace(/^["'「『]|["'」』]$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (/^\[\s*["'{]/.test(cleaned) || /^[{[\]},]+$/.test(cleaned) || /",\s*$/.test(cleaned)) return '';
  if (!isUserVoiceHabitCandidate(cleaned)) return '';
  return cleaned;
}

export function normalizeSuggestionQuotes(rawQuotes: unknown): NormalizedSuggestionQuote[] {
  if (!Array.isArray(rawQuotes)) return [];
  const out: NormalizedSuggestionQuote[] = [];
  const seen = new Set<string>();
  for (const item of rawQuotes) {
    if (out.length >= 8) break;
    let id = '';
    let text = '';
    if (typeof item === 'string') {
      text = item.replace(/\s+/g, ' ').trim();
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      id = typeof rec.id === 'string' ? rec.id.trim() : '';
      const rawText = rec.text ?? rec.excerpt ?? rec.content ?? '';
      text = typeof rawText === 'string' ? rawText.replace(/\s+/g, ' ').trim() : '';
    }
    if (!id && !text) continue;
    const key = `${id}\0${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id, text: text.slice(0, 400) });
  }
  return out;
}

function clipSuggestionContextMiddle(text: string, maxChars: number): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  if (chars.length <= maxChars) return chars.join('');
  const head = Math.ceil(maxChars * 0.6);
  const tail = Math.max(0, maxChars - head - 1);
  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`;
}

export function extractSuggestionContext(
  tail: TolerantTranscriptEntry[],
  clientRecentMessages?: unknown,
): {
  formattedTranscript: string;
  plainContextText: string;
  lastDialogueId: string;
  lastDialogueDigest: string;
} {
  const turns: Array<{ id: string; role: 'User' | 'Assistant'; sender?: string; text: string; editedAtMs: number }> = [];

  for (const entry of tail) {
    const rec = entry as Record<string, unknown>;
    if (rec.branched === true || rec.hidden === true || rec.isStreaming === true) continue;
    const id = typeof entry.id === 'string' ? entry.id : '';
    const editedAtMs = typeof rec.editedAtMs === 'number' ? rec.editedAtMs : 0;
    const senderName = typeof rec.senderName === 'string' && rec.senderName.trim() ? rec.senderName.trim() : undefined;

    if (entry.kind === 'message') {
      const roleRaw = (rec.role as string | undefined) ?? 'assistant';
      if (roleRaw === 'system') continue;
      const text = String(rec.content ?? '').trim();
      if (!text) continue;
      turns.push({
        id,
        role: roleRaw === 'user' ? 'User' : 'Assistant',
        sender: senderName,
        text,
        editedAtMs,
      });
    } else if (entry.kind === 'send-message' || entry.kind === 'agent-message') {
      const msg = (rec.message as Record<string, unknown> | undefined) ?? {};
      const text = String(rec.content ?? msg.content ?? msg.text ?? msg.title ?? '').trim();
      if (!text) continue;
      const authorObj = rec.author as { name?: unknown } | undefined;
      const authorName =
        typeof authorObj?.name === 'string' && authorObj.name.trim() ? authorObj.name.trim() : senderName;
      turns.push({
        id,
        role: 'Assistant',
        sender: authorName,
        text,
        editedAtMs,
      });
    } else if (entry.kind === 'user-attachment') {
      const fn = String(rec.file_name ?? rec.fileName ?? 'attachment').trim();
      turns.push({
        id,
        role: 'User',
        text: `[Attachment: ${fn}]`,
        editedAtMs,
      });
    } else if (entry.kind === 'form' || entry.kind === 'widget') {
      const prompt = String(rec.prompt ?? rec.title ?? '').trim();
      if (prompt) {
        turns.push({ id, role: 'Assistant', text: prompt, editedAtMs });
      }
    }
  }

  if (turns.length === 0 && Array.isArray(clientRecentMessages)) {
    for (let i = 0; i < clientRecentMessages.length; i += 1) {
      const item = clientRecentMessages[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const rawText = rec.text ?? rec.content ?? '';
      const text = typeof rawText === 'string' ? rawText.trim() : '';
      if (!text) continue;
      const roleRaw = String(rec.role ?? 'assistant').toLowerCase();
      turns.push({
        id: typeof rec.id === 'string' ? rec.id : `client-${i}`,
        role: roleRaw === 'user' ? 'User' : 'Assistant',
        text,
        editedAtMs: 0,
      });
    }
  }

  const recent = turns.slice(-6);
  const formattedLines = recent.map((t, idx) => {
    const isLatest = idx === recent.length - 1;
    const clipped = clipSuggestionContextMiddle(t.text, isLatest ? 650 : 180);
    const label = t.role === 'Assistant' && t.sender ? `Assistant (${t.sender})` : t.role;
    return `${label}: ${clipped}`;
  });
  const lastTurn = recent[recent.length - 1];
  const lastTailSlice = lastTurn ? lastTurn.text.slice(-160) : '';
  return {
    formattedTranscript: formattedLines.join('\n'),
    plainContextText: recent.map((t) => t.text).join(' '),
    lastDialogueId: lastTurn?.id ?? '',
    lastDialogueDigest: lastTurn
      ? `${lastTurn.id}:${lastTurn.editedAtMs}:${lastTurn.text.length}:${lastTailSlice}`
      : '',
  };
}

export function normalizeSuggestionDedupeKey(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/^[`"'「『]+|[`"'」』.,!?;:，。！？、；：~…]+$/g, '')
    .trim();
}

export function dedupeDiverseSuggestions(
  items: string[],
  opts?: { draft?: string; exclude?: string[]; max?: number },
): string[] {
  const max = opts?.max ?? 3;
  const blocked = new Set<string>();
  const draftKey = opts?.draft ? normalizeSuggestionDedupeKey(opts.draft) : '';
  if (draftKey) blocked.add(draftKey);
  for (const ex of opts?.exclude ?? []) {
    const k = normalizeSuggestionDedupeKey(String(ex ?? ''));
    if (k) blocked.add(k);
  }
  const seenKeys: string[] = [];
  const out: string[] = [];
  for (const raw of items) {
    const cleaned = sanitizeUserVoiceText(raw);
    if (!cleaned) continue;
    const key = normalizeSuggestionDedupeKey(cleaned);
    if (!key || blocked.has(key)) continue;
    const nearDup = seenKeys.some(
      (existing) =>
        existing === key ||
        (key.length >= 6 && existing.startsWith(key) && existing.length - key.length <= 2) ||
        (existing.length >= 6 && key.startsWith(existing) && key.length - existing.length <= 2),
    );
    if (nearDup) continue;
    seenKeys.push(key);
    out.push(cleaned);
    if (out.length >= max) break;
  }
  return out;
}

export function normalizeCompletionSuffix(draft: string, raw: string): string {
  let cleaned = raw
    .replace(/^```(?:[a-z]+)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .replace(/[\r\n]+/g, ' ')
    .trimEnd();
  if (!cleaned.trim()) return '';
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
    (cleaned.startsWith('「') && cleaned.endsWith('」'))
  ) {
    cleaned = cleaned.slice(1, -1).trimEnd();
  }
  const trimmedDraft = draft.trim();
  const trimmedClean = cleaned.trimStart();
  if (trimmedDraft.length > 0 && trimmedClean.toLowerCase().startsWith(trimmedDraft.toLowerCase())) {
    cleaned = trimmedClean.slice(trimmedDraft.length);
  }
  if (!cleaned.trim()) return '';
  const clipped = Array.from(cleaned).slice(0, 80).join('').trimEnd();
  if (!clipped.trim()) return '';
  // Check user-voice safety without rejecting valid continuations on long drafts (>200 chars).
  const probeTail = `${draft.slice(-100)}${clipped}`.trim();
  if (!isUserVoiceHabitCandidate(probeTail.slice(0, 200))) {
    return '';
  }
  return clipped;
}

export function buildSuggestionPromptMessages(opts: {
  lang: string;
  agent: AgentRecord | null;
  transcript: string;
  quotes: NormalizedSuggestionQuote[];
  draft?: string;
  excludeSuggestions?: string[];
  customPrompt?: string;
}): Array<{ role: 'system' | 'user'; content: string }> {
  const zh = isZhLocale(opts.lang);
  const draft = typeof opts.draft === 'string' ? opts.draft.trim() : '';
  const botMeta = opts.agent
    ? [opts.agent.name, opts.agent.title, opts.agent.description]
        .map((s) => (typeof s === 'string' ? s.trim() : ''))
        .filter(Boolean)
        .slice(0, 2)
        .join(' — ')
    : '';
  const baseSystem = zh
    ? [
        `Generate 3 concise next-turn reply suggestions written in the USER's voice (Language: ${opts.lang}).`,
        '你是聊天输入建议助手。站在用户视角生成 3 条用户接下来最可能发送的简短回复、追问或指令（绝对不要用助手口吻，不要说“我可以帮你…”）。',
        draft
          ? '要求：1) 紧扣最近对话上下文与用户当前草稿，给出 3 条不同角度、可直接填入输入框的完整表达（可顺接补全草稿或优化表达，不要原样复读草稿）；2) 每条尽量简短自然（6 到 22 个字）；3) 3 条彼此差异明显；4) 只输出一个 JSON 字符串数组，不要序号、解释、Markdown 或表情符号。'
          : '要求：1) 紧扣最后一条对话或引用消息，直接承接上下文具体内容；2) 每条尽量简短好读（6 到 18 个字，不超过 28 个字）；3) 3 条从不同角度给出选择（如追问细节、确认推进、或提出调整）；4) 只输出一个 JSON 字符串数组，不要序号、解释、Markdown 或表情符号。',
      ].join(' ')
    : [
        `Generate 3 concise next-turn reply suggestions written in the USER's voice (what the user might type next, NOT assistant offers). Language: ${opts.lang}.`,
        draft
          ? 'Rules: 1) Build directly on the recent conversation and the user\'s current draft, providing 3 distinct complete drafts/continuations (do NOT repeat the draft verbatim); 2) Keep each concise and natural (4-12 words); 3) Make all 3 options meaningfully distinct; 4) Return ONLY a JSON array of 3 strings with no numbering, markdown, or emojis.'
          : 'Rules: 1) Directly follow up on the latest assistant message or quoted message; 2) Keep each suggestion short and punchy (4-10 words, max 40 chars); 3) Make the 3 options distinct (e.g., follow-up question, next action, alternative angle); 4) Return ONLY a JSON array of 3 strings with no numbering, markdown, or emojis.',
      ].join(' ');
  const custom = typeof opts.customPrompt === 'string' ? opts.customPrompt.trim() : '';
  const systemContent = custom
    ? [
        baseSystem,
        '',
        `Custom style & focus preferences:\n${custom}`,
        '',
        'CRITICAL OUTPUT CONTRACT (must always be followed regardless of custom preferences above): Output ONLY a valid JSON array of up to 3 concise USER-voice strings (e.g. ["...", "...", "..."]). Do NOT output markdown code fences, numbering, commentary, or assistant offers.',
      ].join('\n')
    : baseSystem;

  const userParts: string[] = [];
  if (botMeta) userParts.push(`Bot: ${botMeta}`);
  userParts.push(`Recent conversation:\n${opts.transcript || '(new conversation)'}`);
  if (opts.quotes.length > 0) {
    const quoteLines = opts.quotes
      .map((q) => (q.text ? `"${clipSuggestionContextMiddle(q.text, 240)}"` : q.id))
      .filter(Boolean);
    if (quoteLines.length > 0) {
      userParts.push(`User is quoting:\n${quoteLines.join('\n')}`);
    }
  }
  if (draft) {
    userParts.push(`User's current draft:\n"${clipSuggestionContextMiddle(draft, 300)}"`);
  }
  const excludes = (opts.excludeSuggestions ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 8);
  if (excludes.length > 0) {
    userParts.push(`Generate DIFFERENT suggestions and do NOT repeat these:\n${excludes.map((s) => `- ${s}`).join('\n')}`);
  }
  return [
    { role: 'system', content: systemContent },
    { role: 'user', content: userParts.join('\n\n') },
  ];
}

export function buildCompletionPromptMessages(opts: {
  lang: string;
  text: string;
  agent?: AgentRecord | null;
  transcript?: string;
  customPrompt?: string;
}): Array<{ role: 'system' | 'user'; content: string }> {
  const baseSystem = `Complete the user's partial message draft in the user's voice (${opts.lang}) using the recent conversation context. Output ONLY the short continuation suffix to append directly after their text (do NOT repeat the user's draft prefix, no quotes, no explanation).`;
  const custom = typeof opts.customPrompt === 'string' ? opts.customPrompt.trim() : '';
  const systemContent = custom
    ? [
        baseSystem,
        '',
        `Custom style & focus preferences:\n${custom}`,
        '',
        'CRITICAL OUTPUT CONTRACT (must always be followed regardless of custom preferences above): Output ONLY the short continuation suffix to append directly after the user draft. Do NOT repeat the draft prefix, and do NOT include quotes, markdown, numbering, or explanations.',
      ].join('\n')
    : baseSystem;
  const botMeta = opts.agent
    ? [opts.agent.name, opts.agent.title, opts.agent.description]
        .map((s) => (typeof s === 'string' ? s.trim() : ''))
        .filter(Boolean)
        .slice(0, 2)
        .join(' — ')
    : '';
  const hasContext = Boolean(botMeta || (opts.transcript && opts.transcript.trim()));
  const userContent = hasContext
    ? [
        ...(botMeta ? [`Bot: ${botMeta}`] : []),
        ...(opts.transcript?.trim() ? [`Recent conversation:\n${opts.transcript}`] : []),
        `Current draft (output ONLY the suffix continuing this text):\n${opts.text}`,
      ].join('\n\n')
    : opts.text;
  return [
    { role: 'system', content: systemContent },
    { role: 'user', content: userContent },
  ];
}

export function isZhLocale(locale: string): boolean {
  return locale.toLowerCase().startsWith('zh');
}

function parseStoredQuickPhrases(raw: unknown): { id: string; text: string }[] | null {
  if (!Array.isArray(raw)) return null;
  return (raw as { id?: unknown; text?: unknown }[])
    .filter((p) => p && typeof p.id === 'string' && typeof p.text === 'string' && p.text.trim())
    .map((p) => ({ id: String(p.id), text: String(p.text).trim() }));
}

export function getUserSuggestionsSettings(db: HostDatabase, userId: string): {
  enabled: boolean;
  aiEnabled: boolean;
  completionEnabled: boolean;
  learningEnabled: boolean;
  localCompletionEnabled: boolean;
  runningChipsEnabled: boolean;
  displayStyle: 'popover' | 'strip';
  quickPhrases: { id: string; text: string }[];
  aiPrompt: string;
  completionPrompt: string;
  tenantAiPrompt: string;
  tenantCompletionPrompt: string;
  effectiveAiPrompt: string;
  effectiveCompletionPrompt: string;
  updatedAt: string | null;
} {
  const scope = `suggestions:${userId}`;
  const existingRow = db.db.prepare('SELECT settings_json FROM host_settings WHERE scope = ?').get(scope) as
    | { settings_json: string }
    | undefined;
  const globalRow = db.db.prepare('SELECT settings_json FROM host_settings WHERE scope = ?').get('suggestions') as
    | { settings_json: string }
    | undefined;

  const tenantCur = globalRow
    ? db.getJsonScope<Record<string, unknown>>('suggestions', {})
    : {};
  const userCur = existingRow
    ? db.getJsonScope<Record<string, unknown>>(scope, {})
    : {};

  const tenantAiPrompt = typeof tenantCur.aiPrompt === 'string' ? tenantCur.aiPrompt.trim() : '';
  const tenantCompletionPrompt =
    typeof tenantCur.completionPrompt === 'string' ? tenantCur.completionPrompt.trim() : '';
  const userAiPrompt = typeof userCur.aiPrompt === 'string' ? userCur.aiPrompt.trim() : '';
  const userCompletionPrompt =
    typeof userCur.completionPrompt === 'string' ? userCur.completionPrompt.trim() : '';

  const effectiveAiPrompt = userAiPrompt || tenantAiPrompt;
  const effectiveCompletionPrompt = userCompletionPrompt || tenantCompletionPrompt;

  const userPhrases = existingRow ? parseStoredQuickPhrases(userCur.quickPhrases) : null;
  const tenantPhrases = globalRow ? parseStoredQuickPhrases(tenantCur.quickPhrases) : null;
  const phrases =
    userPhrases ??
    tenantPhrases ??
    DEFAULT_SUGGESTIONS_SETTINGS.quickPhrases.map((p) => ({ ...p }));

  const pickBool = (key: string): boolean => {
    if (existingRow && typeof userCur[key] === 'boolean') return userCur[key] as boolean;
    if (globalRow && typeof tenantCur[key] === 'boolean') return tenantCur[key] as boolean;
    return true;
  };
  const userHasExplicitStyle =
    existingRow &&
    userCur.displayStyleExplicit === true &&
    (userCur.displayStyle === 'strip' || userCur.displayStyle === 'popover');
  const tenantHasExplicitStyle =
    globalRow &&
    tenantCur.displayStyleExplicit === true &&
    (tenantCur.displayStyle === 'strip' || tenantCur.displayStyle === 'popover');
  // Legacy rows stored 'popover' before v2 without displayStyleExplicit -> migrate to default 'strip'.
  const rawDisplayStyle = userHasExplicitStyle
    ? userCur.displayStyle
    : tenantHasExplicitStyle
      ? tenantCur.displayStyle
      : existingRow && userCur.displayStyle === 'strip'
        ? 'strip'
        : globalRow && tenantCur.displayStyle === 'strip'
          ? 'strip'
          : DEFAULT_SUGGESTIONS_SETTINGS.displayStyle;

  return {
    enabled: pickBool('enabled'),
    aiEnabled: pickBool('aiEnabled'),
    completionEnabled: pickBool('completionEnabled'),
    learningEnabled: pickBool('learningEnabled'),
    localCompletionEnabled: pickBool('localCompletionEnabled'),
    runningChipsEnabled: pickBool('runningChipsEnabled'),
    displayStyle: rawDisplayStyle === 'popover' ? 'popover' : 'strip',
    quickPhrases: phrases,
    aiPrompt: userAiPrompt,
    completionPrompt: userCompletionPrompt,
    tenantAiPrompt,
    tenantCompletionPrompt,
    effectiveAiPrompt,
    effectiveCompletionPrompt,
    updatedAt:
      (existingRow && typeof userCur.updatedAt === 'string' ? userCur.updatedAt : null) ??
      (globalRow && typeof tenantCur.updatedAt === 'string' ? tenantCur.updatedAt : null),
  };
}

export function parseSuggestionArray(raw: string, maxCount = 3): string[] {
  const cleanedRaw = raw.trim();
  const unfenced = cleanedRaw
    .replace(/^```(?:json)?\s*\r?\n?/i, '')
    .replace(/\r?\n?```\s*$/i, '')
    .trim();
  const looksLikeJson = /^[\[{]/.test(unfenced) || /\[\s*["']/.test(unfenced);
  const match = /\[[\s\S]*\]/.exec(unfenced);
  const candidates: string[] = [];
  if (match) {
    try {
      const arr = JSON.parse(match[0]) as unknown[];
      if (Array.isArray(arr)) {
        for (const x of arr) {
          const s = sanitizeUserVoiceText(String(x ?? ''));
          if (s) candidates.push(s);
        }
      }
    } catch {
      if (looksLikeJson) return [];
    }
  }
  if (candidates.length === 0 && unfenced && !looksLikeJson) {
    for (const line of unfenced.split(/\r?\n/)) {
      const s = sanitizeUserVoiceText(line);
      if (s) candidates.push(s);
    }
  }
  return dedupeDiverseSuggestions(candidates, { max: maxCount });
}

export function buildSmartSuggestions(
  locale: string,
  agent: AgentRecord | null,
  lastContextText: string,
  quotes: Array<string | NormalizedSuggestionQuote>,
): string[] {
  const zh = isZhLocale(locale);
  const quoteTexts = quotes
    .map((q) => (typeof q === 'string' ? q : q.text))
    .filter(Boolean);
  const context = `${lastContextText} ${quoteTexts.join(' ')}`.toLowerCase();
  const hasQuote = quoteTexts.length > 0;
  let candidates: string[];
  if (zh) {
    if (hasQuote) {
      candidates = ['解释一下这段的细节', '按这个思路继续推进', '有没有更稳妥的替代做法？'];
    } else if (/报错|错误|bug|失败|异常|error|exception/.test(context)) {
      candidates = ['定位根因并给出修复方案', '检查相关日志和复现步骤', '补一个回归测试验证修复'];
    } else if (/计划|方案|设计|需求|架构/.test(context)) {
      candidates = ['拆解成可执行步骤和优先级', '列出主要风险与备选方案', '先从第一步开始实施'];
    } else if (/代码|实现|重构|pr|提交|测试/.test(context)) {
      candidates = ['跑一下测试确认没有回归', '总结这次改动的核心要点', '检查边界条件和错误处理'];
    } else {
      const botRef = agent?.name ? `给 ${agent.name}：` : '';
      candidates = [
        `${botRef}总结一下当前进度和下一步`,
        '列出待办事项并按优先级排序',
        '帮我快速检查一下关键细节',
      ];
    }
  } else {
    if (hasQuote) {
      candidates = ['Explain this part in more detail', 'Go ahead with this approach', 'Are there any edge cases here?'];
    } else if (/error|bug|fail|crash|exception/.test(context)) {
      candidates = ['Find the root cause and propose a fix', 'Check logs and reproduction steps', 'Add a regression test for this'];
    } else if (/plan|design|spec|architecture/.test(context)) {
      candidates = ['Break this into actionable next steps', 'List key risks and trade-offs', 'Start implementing step 1'];
    } else if (/code|commit|test|refactor|pr/.test(context)) {
      candidates = ['Run the test suite and report results', 'Summarize the key changes', 'Check edge cases and error handling'];
    } else {
      candidates = ['Summarize our current progress', 'List open tasks by priority', 'Run a quick status check'];
    }
  }
  return candidates.map(sanitizeUserVoiceText).filter(Boolean).slice(0, 3);
}

export function buildSmartCompletion(
  text: string,
  _locale: string,
  habitTexts: string[],
  localCompletionEnabled: boolean,
): { completion: string; source: string } {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (localCompletionEnabled && trimmed.length >= 2) {
    for (const h of habitTexts) {
      if (h.toLowerCase().startsWith(lower) && h.length > trimmed.length) {
        const suffix = h.slice(trimmed.length);
        if (suffix.trim() && isUserVoiceHabitCandidate(h)) {
          return { completion: suffix, source: 'habit' };
        }
      }
    }
  }
  // Never return a fixed canned completion fallback such as "，并列出关键结论".
  return { completion: '', source: 'empty' };
}

export function getUserNotificationSettings(db: HostDatabase, userId: string): {
  frequency: 'every-reply' | 'task-complete' | 'action-needed';
  sound: NotificationSound;
  playSound: boolean;
} {
  const key = `notif_settings:${userId}`;
  const raw = db.getJsonScope<Record<string, unknown>>(key, {});
  const freq =
    raw.frequency === 'task-complete' || raw.frequency === 'action-needed' ? raw.frequency : 'every-reply';
  const sound: NotificationSound =
    typeof raw.sound === 'string' && (NOTIFICATION_SOUND_IDS as readonly string[]).includes(raw.sound)
      ? (raw.sound as NotificationSound)
      : 'ping-1-open-blip';
  const playSound = typeof raw.playSound === 'boolean' ? raw.playSound : true;
  return { frequency: freq, sound, playSound };
}

export function buildUserProfilePayload(user: {
  id: string;
  username: string;
  displayName: string;
  role: string;
  avatarDataUrl: string | null;
  updatedAtMs: number;
}) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    hostName: os.hostname(),
    avatarDataUrl: user.avatarDataUrl,
    updatedAt: new Date(user.updatedAtMs).toISOString(),
    updatedAtMs: user.updatedAtMs,
  };
}

export function inferPersonaArchetype(ag: AgentRecord, styleOverride?: string): {
  archetype: 'executive' | 'companion' | 'coach' | 'researcher' | 'concise';
  labelZh: string;
  labelEn: string;
  toneZh: string;
  toneEn: string;
} {
  const catalog = {
    executive: {
      archetype: 'executive' as const,
      labelZh: '执行助理',
      labelEn: 'Executive Assistant',
      toneZh: '条理清晰、精炼高效',
      toneEn: 'Clear, structured, and concise',
    },
    companion: {
      archetype: 'companion' as const,
      labelZh: '贴心伙伴',
      labelEn: 'Companion',
      toneZh: '温和自然、主动关心',
      toneEn: 'Warm, conversational, and supportive',
    },
    coach: {
      archetype: 'coach' as const,
      labelZh: '效率教练',
      labelEn: 'Coach',
      toneZh: '目标导向、积极推进',
      toneEn: 'Goal-oriented and motivating',
    },
    researcher: {
      archetype: 'researcher' as const,
      labelZh: '研究分析',
      labelEn: 'Researcher',
      toneZh: '严谨深入、结构化洞察',
      toneEn: 'Analytical, thorough, and evidence-based',
    },
    concise: {
      archetype: 'concise' as const,
      labelZh: '极简速报',
      labelEn: 'Concise',
      toneZh: '短句直达重点',
      toneEn: 'Ultra-brief bullet points',
    },
  };
  if (styleOverride && styleOverride in catalog) {
    return catalog[styleOverride as keyof typeof catalog];
  }
  const hay = `${ag.name} ${ag.title} ${ag.description}`.toLowerCase();
  if (/research|analyst|study|data|研究|分析|调研/.test(hay)) return catalog.researcher;
  if (/coach|mentor|trainer|fitness|教练|督促/.test(hay)) return catalog.coach;
  if (/friend|companion|chat|life|伙伴|陪伴|生活/.test(hay)) return catalog.companion;
  if (/brief|concise|quick|ops|alert|速报|监控/.test(hay)) return catalog.concise;
  return catalog.executive;
}

export function isWithinQuietHours(startStr: string, endStr: string, now = new Date()): boolean {
  const parseHm = (s: string): number | null => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  };
  const s = parseHm(startStr);
  const e = parseHm(endStr);
  if (s === null || e === null || s === e) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}


export function normalizeDeletableText(entry: TolerantTranscriptEntry): {
  role: 'user' | 'assistant';
  text: string;
} {
  let role: 'user' | 'assistant' = 'assistant';
  let text = '';
  if (entry.kind === 'message') {
    role = (entry as { role?: string }).role === 'user' ? 'user' : 'assistant';
    text = String((entry as { content?: string }).content ?? '');
  } else if (entry.kind === 'send-message') {
    const msg = (entry as { message?: Record<string, unknown> }).message ?? {};
    const t = String(msg.type ?? 'text');
    if (t === 'image') text = `[图片] ${String(msg.content ?? msg.caption ?? '')}`.trim();
    else text = String(msg.content ?? msg.text ?? msg.title ?? '');
  } else if (entry.kind === 'agent-message') {
    text = String((entry as { content?: string }).content ?? '');
  } else if (entry.kind === 'user-attachment') {
    role = 'user';
    const fn = String((entry as { file_name?: string }).file_name ?? 'file');
    const mime = String((entry as { mimeType?: string }).mimeType ?? '');
    const tag = mime.startsWith('image/')
      ? '[图片]'
      : mime.startsWith('video/')
        ? '[视频]'
        : mime.startsWith('audio/')
          ? '[语音]'
          : '[附件]';
    text = `${tag} ${fn}`;
  }
  const normalized = text.replace(/\s+/g, ' ').trim();
  return { role, text: (normalized || '[消息]').slice(0, 500) };
}

export function validateTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function mapCanvasRow(r: Record<string, unknown>, origin: string) {
  const id = String(r.id);
  const publicToken = r.public_token ? String(r.public_token) : null;
  const visibility = String(r.visibility);
  const srcTsx = typeof r.source_tsx === 'string' ? r.source_tsx : null;
  const htmlStr = typeof r.html === 'string' ? r.html : '';
  const requiredConnectors = detectCanvasRequiredConnectors(srcTsx, htmlStr);
  return {
    id,
    agentId: String(r.agent_id),
    title: String(r.title),
    html: htmlStr,
    visibility,
    publicToken,
    version: Number(r.version ?? 1),
    publishedAtMs: r.published_at_ms !== null && r.published_at_ms !== undefined ? Number(r.published_at_ms) : null,
    hasSourceTsx: Boolean(srcTsx),
    requiredConnectors,
    appUrl: `${origin}/canvas/app/${encodeURIComponent(id)}`,
    publicUrl: visibility === 'public' && publicToken ? `${origin}/canvas/${publicToken}` : null,
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms),
  };
}

