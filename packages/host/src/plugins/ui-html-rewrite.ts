/**
 * Rewrites relative asset references in plugin UI HTML so they keep working
 * inside the sandboxed iframe (`/plugin-ui/<id>/?ticket=<ticket>`).
 *
 * The iframe is sandboxed without `allow-same-origin`, so it has an opaque
 * origin: cookies/Authorization headers are not attached to the requests the
 * page makes for `./app.js` / `./app.css`. Those requests hit the host
 * without the one-time UI ticket and are rejected with 401. Adding the ticket
 * to every same-origin asset URL fixes such pages.
 *
 * Safety rules:
 * - only URLs that resolve inside this plugin's own `/plugin-ui/<id>/` mount get a ticket;
 * - inline `<script>` / `<style>` bodies are raw text and are left untouched
 *   (only the opening tag's attributes may be rewritten);
 * - the original quote delimiter is preserved and `&amp;` entities are round-tripped.
 */

const ATTR_RE = /\b(src|href|poster|data-src)\s*=\s*("([^"]*)"|'([^']*)')/gi;
const INLINE_BLOCK_RE = /<(script|style)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;

function decodeAttrEntities(value: string): string {
  return value.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/g, "'");
}

function looksRewritable(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  if (v.startsWith('#')) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return false; // http:, https:, data:, mailto:, javascript:, ...
  if (v.startsWith('//')) return false;
  return true;
}

export interface RewritePluginUiHtmlOptions {
  /**
   * Absolute URL directory prefix that relative references resolve against,
   * e.g. `/plugin-ui/<id>/` or `/plugin-ui/<id>/sub/` for a nested page.
   * Anything outside the plugin mount falls back to `/plugin-ui/<id>/`.
   */
  baseDir?: string;
}

export function rewritePluginUiHtmlWithTicket(
  html: string,
  pluginId: string,
  ticket: string,
  opts: RewritePluginUiHtmlOptions = {},
): string {
  if (!html || !ticket) return html;
  const mountBase = `/plugin-ui/${encodeURIComponent(pluginId)}/`;
  const baseDir =
    opts.baseDir && opts.baseDir.startsWith(mountBase)
      ? opts.baseDir.endsWith('/')
        ? opts.baseDir
        : `${opts.baseDir}/`
      : mountBase;

  const rewriteAttrs = (segment: string): string =>
    segment.replace(ATTR_RE, (match, attr: string, quoted: string, dq: string | undefined, sq: string | undefined) => {
      const quote = quoted.startsWith('"') ? '"' : "'";
      const rawValue = dq !== undefined ? dq : (sq ?? '');
      const value = decodeAttrEntities(rawValue);
      if (!looksRewritable(value)) return match;
      if (/[?&]ticket=/.test(value)) return match;
      let resolved: URL;
      try {
        resolved = new URL(value, `https://rokbot.invalid${baseDir}`);
      } catch {
        return match;
      }
      // Never append the ticket outside this plugin's own UI mount.
      if (resolved.origin !== 'https://rokbot.invalid') return match;
      if (!resolved.pathname.startsWith(mountBase)) return match;
      resolved.searchParams.set('ticket', ticket);
      const search = resolved.searchParams.toString();
      const next = `${resolved.pathname}${search ? `?${search}` : ''}${resolved.hash}`;
      const encoded = next.replace(/&/g, '&amp;');
      return `${attr}=${quote}${encoded}${quote}`;
    });

  let out = '';
  let last = 0;
  INLINE_BLOCK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_BLOCK_RE.exec(html))) {
    out += rewriteAttrs(html.slice(last, m.index));
    const blockBody = m[3] ?? '';
    const openTag = `<${m[1]}${m[2]}>`;
    const closeTail = m[0].slice(openTag.length + blockBody.length);
    out += rewriteAttrs(openTag) + blockBody + closeTail;
    last = INLINE_BLOCK_RE.lastIndex;
  }
  const tail = html.slice(last);
  // An unterminated <script>/<style> block: leave everything from its opening tag untouched.
  const unterminated = /<(script|style)\b[^>]*>/i.exec(tail);
  if (unterminated) {
    out += rewriteAttrs(tail.slice(0, unterminated.index)) + tail.slice(unterminated.index);
  } else {
    out += rewriteAttrs(tail);
  }
  return out;
}
