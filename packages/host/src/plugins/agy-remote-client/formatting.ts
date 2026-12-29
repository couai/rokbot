export function stripFileScheme(uri: unknown): string {
  if (typeof uri !== 'string' || !uri) return '';
  if (uri.startsWith('file://')) {
    try {
      return decodeURIComponent(new URL(uri).pathname);
    } catch {
      return uri.slice('file://'.length);
    }
  }
  return uri;
}

export function clipText(text: unknown, maxChars = 1500): string {
  const s = String(text ?? '').trim();
  if (!s || s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function compactSummary(text: unknown, maxChars = 80): string {
  return clipText(String(text ?? '').replace(/\s+/g, ' '), maxChars);
}
