/**
 * UTF-16 surrogate-pair safe truncation and slicing helpers, plus UTF-8 byte-boundary truncation.
 * Prevents orphaned high/low surrogates (which break JSON serialization / LLM APIs / UI rendering)
 * when truncating emoji, CJK Extension B+, or mathematical symbols.
 */

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Truncate from the start of `text` to at most `maxChars` UTF-16 code units without
 * splitting a surrogate pair.
 */
export function truncateUtf16Safe(text: string, maxChars: number): string {
  if (!text) return '';
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) return text;
  if (limit === 0) return '';
  let end = limit;
  // If we cut right after a high surrogate whose pair is at `end`, step back by 1.
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Slice up to `maxChars` UTF-16 code units from the END of `text` without
 * splitting a surrogate pair.
 */
export function sliceEndUtf16Safe(text: string, maxChars: number): string {
  if (!text) return '';
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) return text;
  if (limit === 0) return '';
  let start = text.length - limit;
  // If we start on a low surrogate whose high surrogate is at `start - 1`, advance by 1.
  if (isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    start += 1;
  }
  return text.slice(start);
}

/**
 * Return surrogate-safe head and tail segments of `text` when `text.length > headChars + tailChars`.
 */
export function truncateHeadTailUtf16Safe(
  text: string,
  headChars: number,
  tailChars: number,
  separator = '\n...\n',
): string {
  if (!text) return '';
  const headLimit = Math.max(0, Math.floor(headChars));
  const tailLimit = Math.max(0, Math.floor(tailChars));
  if (text.length <= headLimit + tailLimit) return text;
  const head = truncateUtf16Safe(text, headLimit);
  const tail = tailLimit > 0 ? sliceEndUtf16Safe(text, tailLimit) : '';
  return tail ? `${head}${separator}${tail}` : head;
}

/**
 * Truncate `text` so its UTF-8 encoded length does not exceed `maxBytes`, without
 * splitting multi-byte UTF-8 codepoints or surrogate pairs.
 */
export function truncateUtf8BytesSafe(text: string, maxBytes: number): string {
  if (!text) return '';
  const limit = Math.max(0, Math.floor(maxBytes));
  if (limit === 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= limit) return text;
  let end = limit;
  // Back off from UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  // If we stopped at the start of a multi-byte sequence, verify it completes within `limit`.
  if (end < limit && end >= 0) {
    const lead = buf[end]!;
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (end + expectedLen <= limit) {
      end += expectedLen;
    }
  }
  return buf.subarray(0, end).toString('utf8');
}
