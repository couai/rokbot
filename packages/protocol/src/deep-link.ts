export interface RokBotConnectUriParams {
  url: string;
  username?: string;
  password?: string;
  token?: string;
  auto?: boolean;
  tab?: string;
  theme?: 'light' | 'dark';
}

function parseOptionalBoolean(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '' || normalized === '1' || normalized === 'true' || normalized === 'yes') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'no') {
    return false;
  }
  return undefined;
}

const MAX_DEEP_LINK_URI_LENGTH = 2048;
const MAX_DEEP_LINK_QUERY_KEY_LENGTH = 128;
const MAX_DEEP_LINK_CREDENTIAL_LENGTH = 256;
const MAX_DEEP_LINK_TOKEN_LENGTH = 1024;
const MAX_PLUGIN_QUERY_ENTRIES = 64;
const VALID_SINGLE_SEGMENT_ID_RE = /^[A-Za-z0-9._-]{1,256}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MALFORMED_PERCENT_RE = /%(?![0-9A-Fa-f]{2})/;

function hasValidSearchParams(searchParams: URLSearchParams): boolean {
  for (const [k, v] of searchParams) {
    if (CONTROL_CHAR_RE.test(k) || CONTROL_CHAR_RE.test(v)) return false;
    if (k.length > MAX_DEEP_LINK_QUERY_KEY_LENGTH || v.length > MAX_DEEP_LINK_URI_LENGTH) {
      return false;
    }
  }
  return true;
}

function hasMalformedPercentInQueryParam(rawSearch: string, paramName: string): boolean {
  if (!rawSearch || !rawSearch.includes('%')) return false;
  const query = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  for (const part of query.split('&')) {
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx);
    const rawVal = eqIdx === -1 ? '' : part.slice(eqIdx + 1);
    let key: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {
      continue;
    }
    if (key === paramName && MALFORMED_PERCENT_RE.test(rawVal)) {
      return true;
    }
  }
  return false;
}

function firstNonEmptyQueryParam(
  parsed: URL,
  names: readonly string[],
): { name: string; value: string } | undefined {
  for (const name of names) {
    const value = parsed.searchParams.get(name);
    if (value) {
      return { name, value };
    }
  }
  return undefined;
}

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

function safeDecodeUriComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function validateSegment(value: string): string | null {
  if (value.length > MAX_DEEP_LINK_URI_LENGTH) return null;
  if (!value.trim() || hasUnsafeSegmentChars(value)) return null;
  return value;
}

function validateStrictId(value: string): string | null {
  const valid = validateSegment(value);
  if (valid === null) return null;
  if (!VALID_SINGLE_SEGMENT_ID_RE.test(valid)) return null;
  return valid;
}

function validateSearchSegment(parsed: URL, paramName: string, value: string): string | null {
  if (hasMalformedPercentInQueryParam(parsed.search, paramName)) return null;
  return validateSegment(value);
}

function decodeAndValidateSegment(raw: string): string | null {
  if (hasUnsafeSegmentChars(raw)) return null;
  const decoded = safeDecodeUriComponent(raw);
  if (decoded === null) return null;
  return validateSegment(decoded);
}

function decodeAndValidateStrictId(raw: string): string | null {
  const decoded = decodeAndValidateSegment(raw);
  if (decoded === null) return null;
  if (!VALID_SINGLE_SEGMENT_ID_RE.test(decoded)) return null;
  return decoded;
}

/**
 * Parses a `rokbot-local://connect?...` deep link into connection parameters.
 * Returns `null` for unrecognized schemes, non-connect routes, or missing/invalid `url`.
 */
export function parseRokBotConnectUri(rawUri: string): RokBotConnectUriParams | null {
  if (typeof rawUri !== 'string') return null;
  if (rawUri.length > MAX_DEEP_LINK_URI_LENGTH * 4) return null;
  if (CONTROL_CHAR_RE.test(rawUri)) return null;
  const trimmed = rawUri.trim();
  if (!trimmed || trimmed.length > MAX_DEEP_LINK_URI_LENGTH) return null;
  if (hasUnsafePathOrTraversal(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol.toLowerCase() !== 'rokbot-local:') {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
  const isConnectRoute =
    host === 'connect' && (path === '' || path === '/')
      ? true
      : host === '' && path === '/connect';
  if (!isConnectRoute) {
    return null;
  }
  if (!hasValidSearchParams(parsed.searchParams)) {
    return null;
  }

  const rawTargetUrl = parsed.searchParams.get('url')?.trim();
  if (!rawTargetUrl || rawTargetUrl.length > MAX_DEEP_LINK_URI_LENGTH || CONTROL_CHAR_RE.test(rawTargetUrl)) {
    return null;
  }

  let validatedTarget: URL;
  try {
    validatedTarget = new URL(rawTargetUrl);
  } catch {
    return null;
  }
  if (validatedTarget.protocol !== 'http:' && validatedTarget.protocol !== 'https:') {
    return null;
  }

  const result: RokBotConnectUriParams = {
    url: rawTargetUrl,
  };

  const username = parsed.searchParams.get('username')?.trim();
  if (username) {
    if (CONTROL_CHAR_RE.test(username) || username.length > MAX_DEEP_LINK_CREDENTIAL_LENGTH) return null;
    result.username = username;
  }

  const password = parsed.searchParams.get('password')?.trim();
  if (password) {
    if (CONTROL_CHAR_RE.test(password) || password.length > MAX_DEEP_LINK_CREDENTIAL_LENGTH) return null;
    result.password = password;
  }

  const token = parsed.searchParams.get('token')?.trim();
  if (token) {
    if (CONTROL_CHAR_RE.test(token) || token.length > MAX_DEEP_LINK_TOKEN_LENGTH) return null;
    result.token = token;
  }

  if (parsed.searchParams.has('auto')) {
    const auto = parseOptionalBoolean(parsed.searchParams.get('auto'));
    if (auto !== undefined) result.auto = auto;
  }

  const rawTab = parsed.searchParams.get('tab');
  if (rawTab !== null) {
    if (CONTROL_CHAR_RE.test(rawTab)) return null;
    const trimmedTab = rawTab.trim();
    if (trimmedTab) {
      const tab = validateSearchSegment(parsed, 'tab', trimmedTab);
      if (tab === null) return null;
      result.tab = tab;
    }
  }

  const theme = parsed.searchParams.get('theme')?.trim().toLowerCase();
  if (theme === 'light' || theme === 'dark') {
    result.theme = theme;
  }

  return result;
}

export type RokBotInAppDeepLink =
  | { kind: 'agent'; agentId: string; entryId?: string; panel?: string }
  | { kind: 'settings'; anchor?: string }
  | { kind: 'panel'; tab: string; agentId?: string }
  | {
      kind: 'modal';
      modal:
        | 'tasks'
        | 'templates'
        | 'notifications'
        | 'new-bot'
        | 'new-group'
        | 'trays'
        | 'shortcuts'
        | 'plugin-studio'
        | 'changelog';
    }
  | { kind: 'connectors'; tab?: string }
  | {
      kind: 'plugin';
      pluginId: string;
      tabId?: string;
      conversationId?: string;
      machineId?: string;
      query?: Record<string, string>;
    }
  | { kind: 'admin'; page?: string; tab?: string }
  | { kind: 'search'; query?: string }
  | { kind: 'computer'; agentId: string }
  | { kind: 'voice'; agentId: string }
  | {
      kind: 'template-import';
      id?: string;
      url?: string;
      token?: string;
      data?: string;
    }
  | { kind: 'connect'; params: RokBotConnectUriParams };

const IN_APP_SCHEMES = new Set(['rokbot:', 'rokbot-local:', 'grokbot:', 'sand:']);

const MODAL_ROUTES = new Set([
  'tasks',
  'templates',
  'notifications',
  'new-bot',
  'new-group',
  'trays',
  'shortcuts',
  'plugin-studio',
  'changelog',
]);

const CONNECTOR_TABS = new Set(['catalog', 'cua', 'accounts', 'permissions']);

/**
 * Parses `rokbot://` / `rokbot-local://` / `sand://` deep links for in-app routing.
 */
export function parseRokBotInAppUri(rawUri: string): RokBotInAppDeepLink | null {
  if (typeof rawUri !== 'string') return null;
  if (rawUri.length > MAX_DEEP_LINK_URI_LENGTH * 4) return null;
  if (CONTROL_CHAR_RE.test(rawUri)) return null;
  const trimmed = rawUri.trim();
  if (!trimmed || trimmed.length > MAX_DEEP_LINK_URI_LENGTH) return null;
  if (hasUnsafePathOrTraversal(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const scheme = parsed.protocol.toLowerCase();
  if (!IN_APP_SCHEMES.has(scheme)) {
    return null;
  }
  if (!hasValidSearchParams(parsed.searchParams)) {
    return null;
  }

  if (scheme === 'rokbot-local:') {
    const connect = parseRokBotConnectUri(trimmed);
    if (connect) return { kind: 'connect', params: connect };
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

  let route = host || (segments[0]?.toLowerCase() ?? '');
  let rest = host ? segments : segments.slice(1);

  if (route === 'app' && rest.length >= 2 && /^v\d+$/i.test(rest[0]!)) {
    route = rest[1]!.toLowerCase();
    rest = rest.slice(2);
  }

  if (route === 'agent' || route === 'chat' || route === 'bot') {
    let agentId: string | null = null;
    if (rest[0]) {
      agentId = decodeAndValidateStrictId(rest[0]);
    } else {
      const idParam = firstNonEmptyQueryParam(parsed, ['agentId', 'id']);
      if (idParam) {
        agentId = validateStrictId(idParam.value);
      }
    }
    if (!agentId) return null;

    let entryId: string | undefined;
    if (rest[1]) {
      const decoded = decodeAndValidateSegment(rest[1]);
      if (decoded === null) return null;
      entryId = decoded;
    } else {
      const entryParam = firstNonEmptyQueryParam(parsed, ['entryId', 'entry']);
      if (entryParam) {
        const validated = validateSearchSegment(parsed, entryParam.name, entryParam.value);
        if (validated === null) return null;
        entryId = validated;
      } else if (parsed.hash) {
        const rawHash = parsed.hash.replace(/^#/, '');
        if (rawHash) {
          const decoded = decodeAndValidateSegment(rawHash);
          if (decoded === null) return null;
          entryId = decoded;
        }
      }
    }

    const rawPanelParam = parsed.searchParams.get('panel');
    if (rawPanelParam !== null && CONTROL_CHAR_RE.test(rawPanelParam)) return null;
    const rawPanel = rawPanelParam?.trim() || undefined;
    const panel = rawPanel ? validateSearchSegment(parsed, 'panel', rawPanel) : undefined;
    if (rawPanel && panel === null) return null;
    return {
      kind: 'agent',
      agentId,
      ...(entryId ? { entryId } : {}),
      ...(panel ? { panel } : {}),
    };
  }

  if (route === 'message' && rest.length >= 2) {
    const agentId = decodeAndValidateStrictId(rest[0]!);
    const entryId = decodeAndValidateSegment(rest[1]!);
    if (!agentId || !entryId) return null;
    return {
      kind: 'agent',
      agentId,
      entryId,
    };
  }

  if (route === 'settings') {
    let decoded: string | undefined;
    if (rest[0]) {
      const d = decodeAndValidateSegment(rest[0]);
      if (d === null) return null;
      decoded = d;
    } else {
      const anchorParam = firstNonEmptyQueryParam(parsed, ['id', 'tab', 'section']);
      if (anchorParam) {
        const v = validateSearchSegment(parsed, anchorParam.name, anchorParam.value);
        if (v === null) return null;
        decoded = v;
      }
    }
    const lower = decoded?.trim().toLowerCase();
    const anchor =
      lower === 'cua' || lower === 'cua-driver' || lower === 'desktop-control'
        ? 'computers'
        : decoded;
    return { kind: 'settings', ...(anchor ? { anchor } : {}) };
  }

  if (route === 'panel' || route === 'drawer') {
    let tab: string | null;
    if (rest[0]) {
      tab = decodeAndValidateSegment(rest[0]);
    } else {
      const tabParam = firstNonEmptyQueryParam(parsed, ['tab', 'id']);
      tab = tabParam ? validateSearchSegment(parsed, tabParam.name, tabParam.value) : 'detail';
    }
    if (!tab) return null;
    const rawAgentIdParam = parsed.searchParams.get('agentId');
    if (rawAgentIdParam !== null && CONTROL_CHAR_RE.test(rawAgentIdParam)) return null;
    const rawAgentId = rawAgentIdParam?.trim() || undefined;
    const agentId = rawAgentId ? validateStrictId(rawAgentId) : undefined;
    if (rawAgentId && agentId === null) return null;
    return {
      kind: 'panel',
      tab,
      ...(agentId ? { agentId } : {}),
    };
  }

  if (MODAL_ROUTES.has(route)) {
    return {
      kind: 'modal',
      modal: route as Extract<RokBotInAppDeepLink, { kind: 'modal' }>['modal'],
    };
  }

  if (route === 'plugins' && rest[0] && !CONNECTOR_TABS.has(rest[0].toLowerCase())) {
    const pluginId = decodeAndValidateStrictId(rest[0]);
    if (!pluginId) return null;
    const query: Record<string, string> = {};
    let queryCount = 0;
    for (const [k, v] of parsed.searchParams) {
      if (CONTROL_CHAR_RE.test(k) || CONTROL_CHAR_RE.test(v)) return null;
      if (k.length > MAX_DEEP_LINK_QUERY_KEY_LENGTH || v.length > MAX_DEEP_LINK_URI_LENGTH) return null;
      queryCount += 1;
      if (queryCount > MAX_PLUGIN_QUERY_ENTRIES) return null;
      query[k] = v;
    }
    if (query.tab !== undefined && CONTROL_CHAR_RE.test(query.tab)) return null;
    const rawTabId = query.tab?.trim() || undefined;
    const tabId = rawTabId ? validateSearchSegment(parsed, 'tab', rawTabId) : undefined;
    if (rawTabId && tabId === null) return null;
    const conversationId = (query.c || query.conversationId)?.trim() || undefined;
    if (conversationId && (hasUnsafeSegmentChars(conversationId) || conversationId.length > 256)) return null;
    const machineId = query.machine?.trim() || undefined;
    if (machineId && (hasUnsafeSegmentChars(machineId) || machineId.length > 256)) return null;
    return {
      kind: 'plugin',
      pluginId,
      ...(tabId ? { tabId } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(machineId ? { machineId } : {}),
      query,
    };
  }

  if (route === 'connectors' || route === 'plugins') {
    let tab: string | undefined;
    if (rest[0]) {
      const d = decodeAndValidateSegment(rest[0]);
      if (d === null) return null;
      tab = d;
    } else {
      const rawTab = parsed.searchParams.get('tab') || undefined;
      if (rawTab) {
        const v = validateSearchSegment(parsed, 'tab', rawTab);
        if (v === null) return null;
        tab = v;
      }
    }
    return { kind: 'connectors', ...(tab ? { tab } : {}) };
  }

  if (route === 'admin') {
    let page: string | undefined;
    if (rest[0]) {
      const d = decodeAndValidateSegment(rest[0]);
      if (d === null) return null;
      page = d;
    } else {
      const rawPage = parsed.searchParams.get('page') || undefined;
      if (rawPage) {
        const v = validateSearchSegment(parsed, 'page', rawPage);
        if (v === null) return null;
        page = v;
      }
    }
    let tab: string | undefined;
    if (rest[1]) {
      const d = decodeAndValidateSegment(rest[1]);
      if (d === null) return null;
      tab = d;
    } else {
      const rawTab = parsed.searchParams.get('tab') || undefined;
      if (rawTab) {
        const v = validateSearchSegment(parsed, 'tab', rawTab);
        if (v === null) return null;
        tab = v;
      }
    }
    return {
      kind: 'admin',
      ...(page ? { page } : {}),
      ...(tab ? { tab } : {}),
    };
  }

  if (route === 'search') {
    const q = parsed.searchParams.get('q') || parsed.searchParams.get('query') || undefined;
    if (q && (CONTROL_CHAR_RE.test(q) || q.length > MAX_DEEP_LINK_URI_LENGTH)) return null;
    return { kind: 'search', ...(q ? { query: q } : {}) };
  }

  if (route === 'computer' || route === 'box') {
    let agentId: string | null = null;
    if (rest[0]) {
      agentId = decodeAndValidateStrictId(rest[0]);
    } else {
      const rawAgentId = parsed.searchParams.get('agentId');
      if (rawAgentId) agentId = validateStrictId(rawAgentId);
    }
    if (!agentId) return null;
    return { kind: 'computer', agentId };
  }

  if (route === 'voice' || route === 'call') {
    let agentId: string | null = null;
    if (rest[0]) {
      agentId = decodeAndValidateStrictId(rest[0]);
    } else {
      const rawAgentId = parsed.searchParams.get('agentId');
      if (rawAgentId) agentId = validateStrictId(rawAgentId);
    }
    if (!agentId) return null;
    return { kind: 'voice', agentId };
  }

  if ((route === 'template' && (rest[0] ?? '').toLowerCase() === 'import') || route === 'template-import') {
    const rawIdParam = parsed.searchParams.get('id');
    if (rawIdParam !== null && CONTROL_CHAR_RE.test(rawIdParam)) return null;
    const trimmedIdParam = rawIdParam?.trim() || undefined;
    const rawPathId = route === 'template-import' ? rest[0] : rest[1];
    let id: string | undefined;
    if (trimmedIdParam) {
      const validated = validateStrictId(trimmedIdParam);
      if (validated === null) return null;
      id = validated;
    } else if (rawPathId) {
      const decoded = decodeAndValidateStrictId(rawPathId);
      if (decoded === null) return null;
      id = decoded;
    }

    const rawTokenParam = parsed.searchParams.get('token');
    if (rawTokenParam !== null && CONTROL_CHAR_RE.test(rawTokenParam)) return null;
    const token = rawTokenParam?.trim() || undefined;
    if (token && token.length > MAX_DEEP_LINK_TOKEN_LENGTH) return null;

    const rawUrlParam = parsed.searchParams.get('url');
    if (rawUrlParam !== null && CONTROL_CHAR_RE.test(rawUrlParam)) return null;
    const rawUrl = rawUrlParam?.trim() || undefined;
    if (rawUrl && rawUrl.length > MAX_DEEP_LINK_URI_LENGTH) return null;
    let validUrl: string | undefined;
    if (rawUrl) {
      let parsedTemplateUrl: URL;
      try {
        parsedTemplateUrl = new URL(rawUrl);
      } catch {
        return null;
      }
      if (parsedTemplateUrl.protocol !== 'http:' && parsedTemplateUrl.protocol !== 'https:') {
        return null;
      }
      validUrl = rawUrl;
    }

    const rawDataParam = parsed.searchParams.get('data');
    if (rawDataParam !== null && CONTROL_CHAR_RE.test(rawDataParam)) return null;
    const data = rawDataParam?.trim() || undefined;
    if (data && data.length > MAX_DEEP_LINK_URI_LENGTH) return null;

    if (!id && !token && !validUrl && !data) return null;
    return {
      kind: 'template-import',
      ...(id ? { id } : {}),
      ...(validUrl ? { url: validUrl } : {}),
      ...(token ? { token } : {}),
      ...(data ? { data } : {}),
    };
  }

  return null;
}
