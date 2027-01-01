import type { DesktopDeepLink } from '../shared/desktop-bridge.js';

const LEGACY_ANCHOR_ALIASES: Record<string, string> = {
  'usage-and-billing': 'usage',
  'usage-breakdown': 'usage',
  'personal-usage': 'usage',
  plan: 'usage',
  billing: 'usage',
  'update-status': 'updates',
  'update-channel': 'updates',
  'automatic-updates': 'updates',
  computer: 'computers',
  'remote-desktop': 'computers',
  'bot-computer': 'computers',
  'local-execution': 'computers',
  egress: 'computers',
  'coding-agents': 'plugins',
  'cua-driver': 'computers',
  cua: 'computers',
  'desktop-control': 'computers',
};

const VALID_AGENT_ID = /^[A-Za-z0-9._-]{1,256}$/;
const MAX_DEEP_LINK_LEN = 2048;
const MAX_TEMPLATE_IMPORT_DEEP_LINK_LEN = 16_384;
const MAX_TEMPLATE_DATA_LEN = 12_288;
const MAX_DEEP_LINK_QUERY_KEY_LENGTH = 128;
const MAX_DEEP_LINK_CREDENTIAL_LENGTH = 256;
const MAX_DEEP_LINK_SEGMENT_LEN = 256;
const MAX_DEEP_LINK_TOKEN_LEN = 512;
const MAX_QUERY_ENTRIES = 64;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MALFORMED_PERCENT_RE = /%(?![0-9A-Fa-f]{2})/;
const FORBIDDEN_QUERY_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasUnsafePathOrTraversal(trimmedUri: string): boolean {
  if (CONTROL_CHAR_RE.test(trimmedUri)) return true;
  const pathAndAuthority = trimmedUri.split(/[?#]/, 1)[0] ?? '';
  return (
    pathAndAuthority.includes('\\') ||
    /%5c/i.test(pathAndAuthority) ||
    /(?:^|[\\/])(?:\.|%2e){1,2}(?:[\\/]|$)/i.test(pathAndAuthority)
  );
}

function hasUnsafeSegmentChars(value: string): boolean {
  return (
    value === '.' ||
    value.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    CONTROL_CHAR_RE.test(value)
  );
}

function validateSegment(value: string, maxLen = MAX_DEEP_LINK_SEGMENT_LEN): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  if (hasUnsafeSegmentChars(value)) return null;
  return trimmed;
}

function hasMalformedRawSearch(rawSearch: string): boolean {
  if (!rawSearch) return false;
  const query = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  let count = 0;
  for (const part of query.split('&')) {
    if (!part) continue;
    count += 1;
    if (count > MAX_QUERY_ENTRIES) return true;
    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx);
    const rawVal = eqIdx === -1 ? '' : part.slice(eqIdx + 1);
    if (MALFORMED_PERCENT_RE.test(rawKey) || MALFORMED_PERCENT_RE.test(rawVal)) {
      return true;
    }
    try {
      decodeURIComponent(rawKey.replace(/\+/g, ' '));
      decodeURIComponent(rawVal.replace(/\+/g, ' '));
    } catch {
      return true;
    }
  }
  return false;
}

function hasValidSearchParams(parsed: URL, isTemplateImport = false): boolean {
  if (hasMalformedRawSearch(parsed.search)) return false;
  let count = 0;
  for (const [k, v] of parsed.searchParams.entries()) {
    count += 1;
    if (count > MAX_QUERY_ENTRIES) return false;
    if (FORBIDDEN_QUERY_KEYS.has(k)) return false;
    if (CONTROL_CHAR_RE.test(k) || CONTROL_CHAR_RE.test(v)) return false;
    if (k.length > MAX_DEEP_LINK_QUERY_KEY_LENGTH) return false;
    const maxValLen = isTemplateImport && k === 'data' ? MAX_TEMPLATE_DATA_LEN : MAX_DEEP_LINK_LEN;
    if (v.length > maxValLen) return false;
  }
  return true;
}

function parseQuery(url: URL, isTemplateImport = false): Record<string, string> | null {
  if (!hasValidSearchParams(url, isTemplateImport)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams.entries()) {
    out[k] = v;
  }
  return out;
}

function parseOptionalBool(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === '' || v === '1' || v === 'true' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'no') return false;
  return undefined;
}

function parseConnectUrl(parsed: URL): DesktopDeepLink | null {
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
  const isConnectRoute =
    (host === 'connect' && (path === '' || path === '/')) ||
    (host === '' && path === '/connect');
  if (!isConnectRoute) return null;
  if (!hasValidSearchParams(parsed, false)) return null;

  const rawTargetUrl = parsed.searchParams.get('url')?.trim();
  if (!rawTargetUrl || rawTargetUrl.length > MAX_DEEP_LINK_LEN || CONTROL_CHAR_RE.test(rawTargetUrl)) {
    return null;
  }

  let validated: URL;
  try {
    validated = new URL(rawTargetUrl);
  } catch {
    return null;
  }
  if (validated.protocol !== 'http:' && validated.protocol !== 'https:') {
    return null;
  }
  if (validated.username || validated.password) {
    return null;
  }

  const out: Extract<DesktopDeepLink, { kind: 'connect' }> = {
    kind: 'connect',
    url: rawTargetUrl,
  };
  const username = parsed.searchParams.get('username')?.trim();
  if (username) {
    if (CONTROL_CHAR_RE.test(username) || username.length > MAX_DEEP_LINK_CREDENTIAL_LENGTH) {
      return null;
    }
    out.username = username;
  }
  const rawPassword = parsed.searchParams.get('password');
  if (rawPassword !== null && rawPassword.trim()) {
    if (CONTROL_CHAR_RE.test(rawPassword) || rawPassword.length > MAX_DEEP_LINK_CREDENTIAL_LENGTH) {
      return null;
    }
    out.password = rawPassword;
  }
  if (parsed.searchParams.has('auto')) {
    const auto = parseOptionalBool(parsed.searchParams.get('auto'));
    if (auto !== undefined) out.auto = auto;
  }
  const rawTab = parsed.searchParams.get('tab');
  if (rawTab !== null) {
    if (CONTROL_CHAR_RE.test(rawTab)) return null;
    if (rawTab.trim()) {
      const tab = validateSegment(rawTab);
      if (!tab) return null;
      out.tab = tab;
    }
  }
  const theme = parsed.searchParams.get('theme')?.trim().toLowerCase();
  if (theme === 'light' || theme === 'dark') out.theme = theme;
  return out;
}

/**
 * Parses `rokbot-local://connect?...`, `rokbot-local://agent/<id>`,
 * `rokbot-local://settings/<anchor>?...`, and `rokbot://` / `sand://` URLs.
 */
export function parseDeepLink(raw: string): DesktopDeepLink | null {
  if (typeof raw !== 'string') return null;
  if (raw.length > MAX_TEMPLATE_IMPORT_DEEP_LINK_LEN * 2 || CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TEMPLATE_IMPORT_DEEP_LINK_LEN) return null;
  if (hasUnsafePathOrTraversal(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const scheme = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const segments: string[] = [];
  for (const rawSeg of parsed.pathname.split('/')) {
    if (!rawSeg) continue;
    if (hasUnsafeSegmentChars(rawSeg)) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    if (!decoded.trim() || decoded.length > MAX_DEEP_LINK_SEGMENT_LEN || hasUnsafeSegmentChars(decoded)) {
      return null;
    }
    segments.push(decoded);
  }

  const isTemplateImport =
    (scheme === 'rokbot-local:' || scheme === 'rokbot:') &&
    ((host === 'template' && (segments[0] ?? '').toLowerCase() === 'import') ||
      host === 'template-import');
  if (!isTemplateImport && trimmed.length > MAX_DEEP_LINK_LEN) return null;
  if (!hasValidSearchParams(parsed, isTemplateImport)) return null;

  if (scheme === 'rokbot-local:' || scheme === 'rokbot:') {
    const connect = parseConnectUrl(parsed);
    if (connect) return connect;
  }

  if (scheme === 'rokbot-local:' || scheme === 'rokbot:') {
    if ((host === 'agent' || host === 'chat' || host === 'bot') && segments.length >= 1) {
      const agentId = segments[0] ?? '';
      if (!VALID_AGENT_ID.test(agentId)) return null;
      return { kind: 'agent', agentId };
    }
    if (host === 'settings') {
      const rawAnchor = validateSegment((segments[0] ?? 'general').toLowerCase());
      if (!rawAnchor) return null;
      const anchor = LEGACY_ANCHOR_ALIASES[rawAnchor] ?? rawAnchor;
      const query = parseQuery(parsed);
      if (!query) return null;
      if (query.tab !== undefined && query.tab.trim() && !validateSegment(query.tab)) return null;
      return { kind: 'settings', anchor, query };
    }
    if (host === 'updates') {
      const query = parseQuery(parsed);
      if (!query) return null;
      return { kind: 'settings', anchor: 'updates', query };
    }
    if (host === 'plugins') {
      const query = parseQuery(parsed);
      if (!query) return null;
      const pluginId = segments[0]?.trim();
      if (pluginId && VALID_AGENT_ID.test(pluginId)) {
        const rawTab = query.tab?.trim();
        const tabId = rawTab ? validateSegment(rawTab) : undefined;
        if (rawTab && !tabId) return null;
        const rawConv = (query.c || query.conversationId)?.trim();
        const conversationId = rawConv ? validateSegment(rawConv) : undefined;
        if (rawConv && !conversationId) return null;
        const rawMachine = query.machine?.trim();
        const machineId = rawMachine ? validateSegment(rawMachine) : undefined;
        if (rawMachine && !machineId) return null;
        return {
          kind: 'plugin',
          pluginId,
          ...(tabId ? { tabId } : {}),
          ...(conversationId ? { conversationId } : {}),
          ...(machineId ? { machineId } : {}),
          query,
        };
      }
      return { kind: 'settings', anchor: 'plugins', query };
    }
    if ((host === 'oauth' && (segments[0] ?? '').toLowerCase() === 'callback') || host === 'oauth-callback') {
      const state = parsed.searchParams.get('state')?.trim() ?? '';
      const code = parsed.searchParams.get('code')?.trim() || undefined;
      const error =
        parsed.searchParams.get('error_description')?.trim() ||
        parsed.searchParams.get('error')?.trim() ||
        undefined;
      const provider = parsed.searchParams.get('provider')?.trim() || undefined;
      const connectorId =
        parsed.searchParams.get('connectorId')?.trim() ||
        parsed.searchParams.get('connector')?.trim() ||
        undefined;
      const accountId = parsed.searchParams.get('accountId')?.trim() || undefined;
      const status = parsed.searchParams.get('status')?.trim() || undefined;
      if (!state && !code && !error && !status && !accountId) return null;
      return {
        kind: 'oauth-callback',
        state,
        ...(code ? { code } : {}),
        ...(error ? { error } : {}),
        ...(provider ? { provider } : {}),
        ...(connectorId ? { connectorId } : {}),
        ...(accountId ? { accountId } : {}),
        ...(status ? { status } : {}),
      };
    }
    if (isTemplateImport) {
      if (!parsed.searchParams.has('data') && trimmed.length > MAX_DEEP_LINK_LEN) return null;
      const rawIdParam = parsed.searchParams.get('id');
      if (rawIdParam !== null && CONTROL_CHAR_RE.test(rawIdParam)) return null;
      const rawPathId = host === 'template-import' ? segments[0] : segments[1];
      const id = rawIdParam?.trim() || rawPathId?.trim() || undefined;
      if (id && !VALID_AGENT_ID.test(id)) return null;

      const rawTokenParam = parsed.searchParams.get('token');
      if (rawTokenParam !== null && CONTROL_CHAR_RE.test(rawTokenParam)) return null;
      const token = rawTokenParam?.trim() || undefined;
      if (token && token.length > MAX_DEEP_LINK_TOKEN_LEN) return null;

      const rawUrlParam = parsed.searchParams.get('url');
      if (rawUrlParam !== null && CONTROL_CHAR_RE.test(rawUrlParam)) return null;
      const rawUrl = rawUrlParam?.trim() || undefined;
      if (rawUrl && rawUrl.length > MAX_DEEP_LINK_LEN) return null;
      let validUrl: string | undefined;
      if (rawUrl) {
        try {
          const parsedTemplateUrl = new URL(rawUrl);
          if (
            (parsedTemplateUrl.protocol === 'http:' || parsedTemplateUrl.protocol === 'https:') &&
            !parsedTemplateUrl.username &&
            !parsedTemplateUrl.password
          ) {
            validUrl = rawUrl;
          } else {
            return null;
          }
        } catch {
          return null;
        }
      }

      const rawDataParam = parsed.searchParams.get('data');
      if (rawDataParam !== null && CONTROL_CHAR_RE.test(rawDataParam)) return null;
      const data = rawDataParam?.trim() || undefined;
      if (data && data.length > MAX_TEMPLATE_DATA_LEN) return null;

      if (!id && !token && !validUrl && !data) return null;
      return {
        kind: 'template-import',
        ...(id ? { id } : {}),
        ...(validUrl ? { url: validUrl } : {}),
        ...(token ? { token } : {}),
        ...(data ? { data } : {}),
      };
    }
  }

  if (scheme === 'rokbot:' || scheme === 'sand:') {
    if (host === 'app' && segments[0] === 'v1' && segments[1] === 'settings') {
      const query = parseQuery(parsed);
      if (!query) return null;
      const rawAnchor = validateSegment((query.id ?? 'general').toLowerCase());
      if (!rawAnchor) return null;
      const anchor = LEGACY_ANCHOR_ALIASES[rawAnchor] ?? rawAnchor;
      delete query.id;
      if (query.tab !== undefined && query.tab.trim() && !validateSegment(query.tab)) return null;
      return { kind: 'settings', anchor, query };
    }
    return null;
  }

  return null;
}

/**
 * Extracts the first supported deep-link URL from CLI argv (Windows / Linux single-instance handoff).
 */
export function findDeepLinkInArgv(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (typeof arg !== 'string') continue;
    if (/^(rokbot-local|rokbot|sand):\/\//i.test(arg.trim())) {
      return arg.trim();
    }
  }
  return null;
}
