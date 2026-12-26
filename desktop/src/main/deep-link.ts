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

function parseQuery(url: URL): Record<string, string> {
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

  const rawTargetUrl = parsed.searchParams.get('url')?.trim();
  if (!rawTargetUrl) return null;

  let validated: URL;
  try {
    validated = new URL(rawTargetUrl);
  } catch {
    return null;
  }
  if (validated.protocol !== 'http:' && validated.protocol !== 'https:') {
    return null;
  }

  const out: Extract<DesktopDeepLink, { kind: 'connect' }> = {
    kind: 'connect',
    url: rawTargetUrl,
  };
  const username = parsed.searchParams.get('username')?.trim();
  if (username) out.username = username;
  const password = parsed.searchParams.get('password');
  if (password) out.password = password;
  if (parsed.searchParams.has('auto')) {
    const auto = parseOptionalBool(parsed.searchParams.get('auto'));
    if (auto !== undefined) out.auto = auto;
  }
  const tab = parsed.searchParams.get('tab')?.trim();
  if (tab) out.tab = tab;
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
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (/(?:^|[\\/])\.\.(?:[\\/?#]|$)/.test(trimmed) || trimmed.includes('\\')) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const scheme = parsed.protocol.toLowerCase();
  if (scheme === 'rokbot-local:' || scheme === 'rokbot:') {
    const connect = parseConnectUrl(parsed);
    if (connect) return connect;
  }

  const host = parsed.hostname.toLowerCase();
  let segments: string[];
  try {
    segments = parsed.pathname
      .split('/')
      .map((s) => decodeURIComponent(s))
      .filter(Boolean);
  } catch {
    return null;
  }

  if (scheme === 'rokbot-local:' || scheme === 'rokbot:') {
    if ((host === 'agent' || host === 'chat' || host === 'bot') && segments.length >= 1) {
      const agentId = segments[0] ?? '';
      if (!VALID_AGENT_ID.test(agentId)) return null;
      return { kind: 'agent', agentId };
    }
    if (host === 'settings') {
      const rawAnchor = (segments[0] ?? 'general').toLowerCase();
      const anchor = LEGACY_ANCHOR_ALIASES[rawAnchor] ?? rawAnchor;
      const query = parseQuery(parsed);
      return { kind: 'settings', anchor, query };
    }
    if (host === 'updates') {
      return { kind: 'settings', anchor: 'updates', query: parseQuery(parsed) };
    }
    if (host === 'plugins') {
      const query = parseQuery(parsed);
      const pluginId = segments[0]?.trim();
      if (pluginId && VALID_AGENT_ID.test(pluginId)) {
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
    if ((host === 'template' && (segments[0] ?? '').toLowerCase() === 'import') || host === 'template-import') {
      const id = parsed.searchParams.get('id')?.trim() || segments[1]?.trim() || undefined;
      const token = parsed.searchParams.get('token')?.trim() || undefined;
      const rawUrl = parsed.searchParams.get('url')?.trim() || undefined;
      let validUrl: string | undefined;
      if (rawUrl) {
        try {
          const parsedTemplateUrl = new URL(rawUrl);
          if (parsedTemplateUrl.protocol === 'http:' || parsedTemplateUrl.protocol === 'https:') {
            validUrl = rawUrl;
          } else {
            return null;
          }
        } catch {
          return null;
        }
      }
      if (!id && !token && !validUrl) return null;
      return {
        kind: 'template-import',
        ...(id ? { id } : {}),
        ...(validUrl ? { url: validUrl } : {}),
        ...(token ? { token } : {}),
      };
    }
  }

  if (scheme === 'rokbot:' || scheme === 'sand:') {
    if (host === 'app' && segments[0] === 'v1' && segments[1] === 'settings') {
      const query = parseQuery(parsed);
      const rawAnchor = (query.id ?? 'general').toLowerCase();
      const anchor = LEGACY_ANCHOR_ALIASES[rawAnchor] ?? rawAnchor;
      delete query.id;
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
