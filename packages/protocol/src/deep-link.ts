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
    const entryId =
      rest[1] ||
      parsed.searchParams.get('entryId') ||
      parsed.searchParams.get('entry') ||
      (parsed.hash ? parsed.hash.replace(/^#/, '') : undefined) ||
      undefined;
    const panel = parsed.searchParams.get('panel')?.trim() || undefined;
    return {
      kind: 'agent',
      agentId: decodeURIComponent(rawId),
      ...(entryId ? { entryId: decodeURIComponent(entryId) } : {}),
      ...(panel ? { panel: decodeURIComponent(panel) } : {}),
    };
  }

  if (route === 'message' && rest.length >= 2) {
    return {
      kind: 'agent',
      agentId: decodeURIComponent(rest[0]!),
      entryId: decodeURIComponent(rest[1]!),
    };
  }

  if (route === 'settings') {
    const rawAnchor =
      rest[0] ||
      parsed.searchParams.get('id') ||
      parsed.searchParams.get('tab') ||
      parsed.searchParams.get('section') ||
      undefined;
    const decoded = rawAnchor ? decodeURIComponent(rawAnchor) : undefined;
    const lower = decoded?.trim().toLowerCase();
    const anchor =
      lower === 'cua' || lower === 'cua-driver' || lower === 'desktop-control'
        ? 'computers'
        : decoded;
    return { kind: 'settings', ...(anchor ? { anchor } : {}) };
  }

  if (route === 'panel' || route === 'drawer') {
    const tab =
      rest[0] ||
      parsed.searchParams.get('tab') ||
      parsed.searchParams.get('id') ||
      'detail';
    const agentId = parsed.searchParams.get('agentId')?.trim() || undefined;
    return {
      kind: 'panel',
      tab: decodeURIComponent(tab),
      ...(agentId ? { agentId: decodeURIComponent(agentId) } : {}),
    };
  }

  if (MODAL_ROUTES.has(route)) {
    return {
      kind: 'modal',
      modal: route as Extract<RokBotInAppDeepLink, { kind: 'modal' }>['modal'],
    };
  }

  if (route === 'plugins' && rest[0] && !CONNECTOR_TABS.has(rest[0].toLowerCase())) {
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((v, k) => {
      query[k] = v;
    });
    const tabId = query.tab?.trim() || undefined;
    const conversationId = (query.c || query.conversationId)?.trim() || undefined;
    const machineId = query.machine?.trim() || undefined;
    return {
      kind: 'plugin',
      pluginId: decodeURIComponent(rest[0]),
      ...(tabId ? { tabId } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(machineId ? { machineId } : {}),
      query,
    };
  }

  if (route === 'connectors' || route === 'plugins') {
    const tab = rest[0] || parsed.searchParams.get('tab') || undefined;
    return { kind: 'connectors', ...(tab ? { tab: decodeURIComponent(tab) } : {}) };
  }

  if (route === 'admin') {
    const page = rest[0] || parsed.searchParams.get('page') || undefined;
    const tab = rest[1] || parsed.searchParams.get('tab') || undefined;
    return {
      kind: 'admin',
      ...(page ? { page: decodeURIComponent(page) } : {}),
      ...(tab ? { tab: decodeURIComponent(tab) } : {}),
    };
  }

  if (route === 'search') {
    const q = parsed.searchParams.get('q') || parsed.searchParams.get('query') || undefined;
    return { kind: 'search', ...(q ? { query: q } : {}) };
  }

  if (route === 'computer' || route === 'box') {
    const agentId = rest[0] || parsed.searchParams.get('agentId');
    if (!agentId) return null;
    return { kind: 'computer', agentId: decodeURIComponent(agentId) };
  }

  if (route === 'voice' || route === 'call') {
    const agentId = rest[0] || parsed.searchParams.get('agentId');
    if (!agentId) return null;
    return { kind: 'voice', agentId: decodeURIComponent(agentId) };
  }

  return null;
}
