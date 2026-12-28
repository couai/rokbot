/**
 * Shared helpers for detecting invisible-only Unicode text and silent sentinel replies
 * across Host kernel, tools, group orchestrator, and database visibility checks.
 */

export const INVISIBLE_CHAR_RE = /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]/gu;

const LEADING_BLANK_OR_INVISIBLE_LINES_RE =
  /^(?:[ \t\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]*\r?\n)+/u;

const LEADING_INVISIBLE_EDGE_RE =
  /^[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]+/u;

const TRAILING_INVISIBLE_EDGE_RE =
  /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]+$/u;

const SILENT_SENTINEL_PHRASES = new Set([
  'no reply needed',
  'no response needed',
  'no reply',
  'no response',
  'no action needed',
  'nothing to report',
  'no change',
  'silent',
  'no_reply',
  'no_response',
  'heartbeat_ok',
  'none',
  '无需回复',
  '不用回复',
  '无变化',
  '无回复',
  '无须回复',
  '无需汇报',
  '保持静默',
  '静默结束',
]);

const BRACKETED_OR_SILENT_TURN_PHRASES = new Set(['静默', '略过', 'pass', 'skip']);

const POST_SEND_ACK_PHRASES = new Set([
  'done',
  'sent',
  'ok',
  'okay',
  'completed',
  '完成',
  '已完成',
  '已发送',
  '发好了',
  '好的',
  '收到',
]);

const ENCLOSING_PAIRS: ReadonlyArray<[string, string]> = [
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
  ['<', '>'],
  ['（', '）'],
  ['【', '】'],
  ['「', '」'],
  ['『', '』'],
];

const LEADING_WRAPPER_RE = /^[\s([{<（【「『《"'“‘*`_~]+/;
const TRAILING_WRAPPER_RE = /[\s)\]}>）】」』》"'”’*`_~.。!！…]+$/;
const PUNCT_ONLY_RE = /^[.。…\-–—·•\s]+$/;

export function stripInvisibleChars(text: string): string {
  return String(text ?? '').replace(INVISIBLE_CHAR_RE, '');
}

export function hasVisibleText(text: string): boolean {
  return stripInvisibleChars(text).trim().length > 0;
}

export function containsOnlyInvisibleNonWhitespace(text: string): boolean {
  const s = String(text ?? '');
  return s.trim().length > 0 && !hasVisibleText(s);
}

export function stripLeadingBlankOrInvisible(text: string): string {
  return String(text ?? '')
    .replace(LEADING_BLANK_OR_INVISIBLE_LINES_RE, '')
    .replace(LEADING_INVISIBLE_EDGE_RE, '')
    .replace(TRAILING_INVISIBLE_EDGE_RE, '');
}

function isWrappedInDelimiters(visible: string): boolean {
  const s = visible.replace(/^[*`_~]+/, '').replace(/[*`_~]+$/, '').trim();
  return s.length >= 2 && ENCLOSING_PAIRS.some(([open, close]) => s.startsWith(open) && s.endsWith(close));
}

function normalizeCandidate(visible: string): string {
  let out = visible;
  for (let i = 0; i < 3; i++) {
    const next = out.replace(LEADING_WRAPPER_RE, '').replace(TRAILING_WRAPPER_RE, '').trim();
    if (next === out) break;
    out = next;
  }
  return out.replace(/\s+/g, ' ').toLowerCase();
}

export interface SilentSentinelOptions {
  afterSend?: boolean;
  silenceAllowed?: boolean;
}

export function isSilentSentinelText(text: string, opts?: SilentSentinelOptions): boolean {
  if (!hasVisibleText(text)) return true;
  const visible = stripInvisibleChars(String(text ?? '')).trim();
  const normalized = normalizeCandidate(visible);

  if (SILENT_SENTINEL_PHRASES.has(normalized)) return true;
  if ((isWrappedInDelimiters(visible) || opts?.silenceAllowed) && BRACKETED_OR_SILENT_TURN_PHRASES.has(normalized)) {
    return true;
  }
  if (opts?.silenceAllowed && PUNCT_ONLY_RE.test(visible)) return true;
  if (opts?.afterSend && visible.length <= 24) {
    const ackNormalized = normalized.replace(/^[.,;:!?，。；：！？\s]+|[.,;:!?，。；：！？\s]+$/g, '');
    if (POST_SEND_ACK_PHRASES.has(ackNormalized)) return true;
  }
  return false;
}

export function isExplicitSilentReply(text: string, opts?: SilentSentinelOptions): boolean {
  return containsOnlyInvisibleNonWhitespace(text) || (hasVisibleText(text) && isSilentSentinelText(text, opts));
}

export function shouldBufferSilentPrefix(text: string, opts?: SilentSentinelOptions): boolean {
  if (!hasVisibleText(text)) return true;
  const visible = stripInvisibleChars(String(text ?? '')).trim();
  if (visible.length >= 32) return false;
  if (opts?.silenceAllowed || opts?.afterSend) return true;
  return /^[\s([{<（【「『*`_~]/.test(text);
}
