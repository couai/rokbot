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

/**
 * Parses a `rokbot-local://connect?...` deep link into connection parameters.
 * Returns `null` for unrecognized schemes, non-connect routes, or missing/invalid `url`.
 */
export function parseRokBotConnectUri(rawUri: string): RokBotConnectUriParams | null {
  if (typeof rawUri !== 'string') return null;
  const trimmed = rawUri.trim();
  if (!trimmed) return null;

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

  const rawTargetUrl = parsed.searchParams.get('url')?.trim();
  if (!rawTargetUrl) {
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
  if (username) result.username = username;

  const password = parsed.searchParams.get('password')?.trim();
  if (password) result.password = password;

  const token = parsed.searchParams.get('token')?.trim();
  if (token) result.token = token;

  if (parsed.searchParams.has('auto')) {
    const auto = parseOptionalBoolean(parsed.searchParams.get('auto'));
    if (auto !== undefined) result.auto = auto;
  }

  const tab = parsed.searchParams.get('tab')?.trim();
  if (tab) result.tab = tab;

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

function safeDecodeUriComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/**
 * Parses `rokbot://` / `rokbot-local://` / `sand://` deep links for in-app routing.
 */
export function parseRokBotInAppUri(rawUri: string): RokBotInAppDeepLink | null {
  if (typeof rawUri !== 'string') return null;
  const trimmed = rawUri.trim();
  if (!trimmed) return null;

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
    const rawId = rest[0] || parsed.searchParams.get('agentId') || parsed.searchParams.get('id');
    if (!rawId) return null;
    const agentId = safeDecodeUriComponent(rawId);
    if (!agentId) return null;
    const rawEntryId =
      rest[1] ||
      parsed.searchParams.get('entryId') ||
      parsed.searchParams.get('entry') ||
      (parsed.hash ? parsed.hash.replace(/^#/, '') : undefined) ||
      undefined;
    const entryId = rawEntryId ? safeDecodeUriComponent(rawEntryId) : undefined;
    if (rawEntryId && entryId === null) return null;
    const rawPanel = parsed.searchParams.get('panel')?.trim() || undefined;
    const panel = rawPanel ? safeDecodeUriComponent(rawPanel) : undefined;
    if (rawPanel && panel === null) return null;
    return {
      kind: 'agent',
      agentId,
      ...(entryId ? { entryId } : {}),
      ...(panel ? { panel } : {}),
    };
  }

  if (route === 'message' && rest.length >= 2) {
    const agentId = safeDecodeUriComponent(rest[0]!);
    const entryId = safeDecodeUriComponent(rest[1]!);
    if (!agentId || !entryId) return null;
    return {
      kind: 'agent',
      agentId,
      entryId,
    };
  }

  if (route === 'settings') {
    const rawAnchor =
      rest[0] ||
      parsed.searchParams.get('id') ||
      parsed.searchParams.get('tab') ||
      parsed.searchParams.get('section') ||
      undefined;
    let decoded: string | undefined;
    if (rawAnchor) {
      const d = safeDecodeUriComponent(rawAnchor);
      if (d === null) return null;
      decoded = d;
    }
    const lower = decoded?.trim().toLowerCase();
    const anchor =
      lower === 'cua' || lower === 'cua-driver' || lower === 'desktop-control'
        ? 'computers'
        : decoded;
    return { kind: 'settings', ...(anchor ? { anchor } : {}) };
  }

  if (route === 'panel' || route === 'drawer') {
    const rawTab =
      rest[0] ||
      parsed.searchParams.get('tab') ||
      parsed.searchParams.get('id') ||
      'detail';
    const tab = safeDecodeUriComponent(rawTab);
    if (!tab) return null;
    const rawAgentId = parsed.searchParams.get('agentId')?.trim() || undefined;
    const agentId = rawAgentId ? safeDecodeUriComponent(rawAgentId) : undefined;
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
    const pluginId = safeDecodeUriComponent(rest[0]);
    if (!pluginId) return null;
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((v, k) => {
      query[k] = v;
    });
    const tabId = query.tab?.trim() || undefined;
    const conversationId = (query.c || query.conversationId)?.trim() || undefined;
    const machineId = query.machine?.trim() || undefined;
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
    const rawTab = rest[0] || parsed.searchParams.get('tab') || undefined;
    let tab: string | undefined;
    if (rawTab) {
      const d = safeDecodeUriComponent(rawTab);
      if (d === null) return null;
      tab = d;
    }
    return { kind: 'connectors', ...(tab ? { tab } : {}) };
  }

  if (route === 'admin') {
    const rawPage = rest[0] || parsed.searchParams.get('page') || undefined;
    const rawTab = rest[1] || parsed.searchParams.get('tab') || undefined;
    const page = rawPage ? safeDecodeUriComponent(rawPage) : undefined;
    if (rawPage && page === null) return null;
    const tab = rawTab ? safeDecodeUriComponent(rawTab) : undefined;
    if (rawTab && tab === null) return null;
    return {
      kind: 'admin',
      ...(page ? { page } : {}),
      ...(tab ? { tab } : {}),
    };
  }

  if (route === 'search') {
    const q = parsed.searchParams.get('q') || parsed.searchParams.get('query') || undefined;
    return { kind: 'search', ...(q ? { query: q } : {}) };
  }

  if (route === 'computer' || route === 'box') {
    const rawAgentId = rest[0] || parsed.searchParams.get('agentId');
    if (!rawAgentId) return null;
    const agentId = safeDecodeUriComponent(rawAgentId);
    if (!agentId) return null;
    return { kind: 'computer', agentId };
  }

  if (route === 'voice' || route === 'call') {
    const rawAgentId = rest[0] || parsed.searchParams.get('agentId');
    if (!rawAgentId) return null;
    const agentId = safeDecodeUriComponent(rawAgentId);
    if (!agentId) return null;
    return { kind: 'voice', agentId };
  }

  return null;
}
