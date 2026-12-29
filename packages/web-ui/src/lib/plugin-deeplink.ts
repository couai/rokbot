import { selectEffectiveTheme, useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, type I18nText, type PluginRuntimePayload } from '@/transport';

export interface ParsedPluginDeepLink {
  pluginId: string;
  tabId?: string;
  conversationId?: string;
  projectId?: string;
  machineId?: string;
  subPath?: string;
  prompt?: string;
  query: Record<string, string>;
}

export interface ActivePluginDeepLinkRule {
  pluginId: string;
  pathPrefix: string;
  openMode: 'workbench' | 'panel';
  workbenchTabId?: string;
  title?: I18nText;
  icon?: string;
}

const VALID_ID_RE = /^[A-Za-z0-9._-]{1,256}$/;

function decodeSegmentSafe(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function normalizeScopedPrefix(rawPrefix: string | undefined, pluginId: string): string | null {
  if (!rawPrefix || !pluginId) return null;
  const trimmed = rawPrefix.trim();
  const cleanId = pluginId.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  if (trimmed.includes('\\') || trimmed.includes('?') || trimmed.includes('#') || /[\s\u0000-\u001f]/.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/\/+$/, '');
  const segs = normalized.split('/').filter(Boolean);
  if (segs.some((s) => {
    const dec = decodeSegmentSafe(s);
    return dec === '..' || dec === '.' || dec.includes('\\') || dec.includes('/');
  })) {
    return null;
  }
  const allowed = [
    `/plugins/${cleanId}`,
    `/plugin-ui/${cleanId}`,
    `/local/plugins/${cleanId}/ui`,
  ];
  return allowed.some((ns) => normalized === ns || normalized.startsWith(`${ns}/`)) ? normalized : null;
}

/**
 * Builds the active, hot-pluggable plugin deep-link rule table purely from Host `/local/plugins/runtime`.
 * - Primary source: `runtime.deepLinks` (manifest-declared or Host-derived for enabled plugins only).
 * - Backwards-compatible fallback for older Hosts: derives prefixes from enabled `workbenchTabs`
 *   (`uiPath` / `entryUrl`) and `plugins` (`enabled && hasUi` -> `/plugin-ui/<id>`).
 * - Zero hardcoded plugin IDs: disabling/uninstalling a plugin removes its rules immediately.
 */
export function buildActivePluginDeepLinkRules(
  runtime: PluginRuntimePayload | null | undefined,
): ActivePluginDeepLinkRule[] {
  if (!runtime) return [];
  const out: ActivePluginDeepLinkRule[] = [];
  const seen = new Set<string>();

  const pushRule = (rule: ActivePluginDeepLinkRule) => {
    const norm = normalizeScopedPrefix(rule.pathPrefix, rule.pluginId);
    if (!norm) return;
    const key = `${rule.pluginId}::${norm}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...rule, pathPrefix: norm });
  };

  if (Array.isArray(runtime.deepLinks) && runtime.deepLinks.length > 0) {
    for (const dl of runtime.deepLinks) {
      if (!dl || typeof dl.pluginId !== 'string' || typeof dl.pathPrefix !== 'string') continue;
      pushRule({
        pluginId: dl.pluginId,
        pathPrefix: dl.pathPrefix,
        openMode: dl.openMode === 'workbench' ? 'workbench' : 'panel',
        ...(dl.workbenchTabId ? { workbenchTabId: dl.workbenchTabId } : {}),
        ...(dl.title || dl.pluginName ? { title: dl.title ?? dl.pluginName } : {}),
        ...(dl.icon ? { icon: dl.icon } : {}),
      });
    }
  } else {
    for (const tab of runtime.workbenchTabs ?? []) {
      const path = tab.uiPath || tab.entryUrl;
      if (!path || !tab.pluginId) continue;
      pushRule({
        pluginId: tab.pluginId,
        pathPrefix: path,
        openMode: 'workbench',
        workbenchTabId: tab.id,
        title: tab.title ?? tab.pluginName,
        icon: tab.icon,
      });
    }
    for (const plugin of runtime.plugins ?? []) {
      if (!plugin.enabled || !plugin.id) continue;
      const manifest = plugin.manifest as
        | { proxy?: { mount?: string }; deepLinks?: Array<{ pathPrefix?: string; openMode?: 'workbench' | 'panel'; workbenchTabId?: string; title?: I18nText; icon?: string }> }
        | null
        | undefined;
      if (Array.isArray(manifest?.deepLinks)) {
        for (const dl of manifest.deepLinks) {
          if (dl?.pathPrefix) {
            pushRule({
              pluginId: plugin.id,
              pathPrefix: dl.pathPrefix,
              openMode: dl.openMode === 'workbench' ? 'workbench' : 'panel',
              ...(dl.workbenchTabId ? { workbenchTabId: dl.workbenchTabId } : {}),
              title: dl.title ?? plugin.nameI18n ?? { zh: plugin.name, en: plugin.name },
              icon: dl.icon ?? plugin.icon,
            });
          }
        }
      }
      if (manifest?.proxy?.mount) {
        pushRule({
          pluginId: plugin.id,
          pathPrefix: manifest.proxy.mount,
          openMode: 'panel',
          title: plugin.nameI18n ?? { zh: plugin.name, en: plugin.name },
          icon: plugin.icon,
        });
      }
      if (plugin.hasUi) {
        pushRule({
          pluginId: plugin.id,
          pathPrefix: `/plugin-ui/${plugin.id}`,
          openMode: 'panel',
          title: plugin.nameI18n ?? { zh: plugin.name, en: plugin.name },
          icon: plugin.icon,
        });
      }
    }
  }

  // Longest prefix first so more specific sub-prefixes win over broad prefixes
  out.sort((a, b) => b.pathPrefix.length - a.pathPrefix.length);
  return out;
}

/** Returns true if the URL belongs to any plugin-scoped path or custom plugin deep-link scheme. */
export function isPluginScopedLink(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/')) {
    return (
      /^\/plugins\/[^/\s?#]+(?:\/|$|[?#])/i.test(trimmed) ||
      /^\/plugin-ui\/[^/\s?#]+(?:\/|$|[?#])/i.test(trimmed) ||
      /^\/local\/plugins\/[^/\s?#]+\/ui(?:\/|$|[?#])/i.test(trimmed)
    );
  }
  return /^(?:rokbot|rokbot-local|grokbot|sand):\/\/plugins(?:\/|$|[?#])/i.test(trimmed);
}

/**
 * Parses Host-relative plugin paths emitted in Markdown by any plugin:
 * - `/plugins/<pluginId>[/<subpath>][?<query>]`
 * - `/plugin-ui/<pluginId>[/<subpath>][?<query>]`
 * - `/local/plugins/<pluginId>/ui[/<subpath>][?<query>]`
 */
export function parseHostRelativePluginLink(raw: string | null | undefined): ParsedPluginDeepLink | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  if (trimmed.includes('\\') || /[\s\u0000-\u001f]/.test(trimmed)) return null;
  const rawPathOnly = trimmed.split('#', 1)[0]!.split('?', 1)[0]!;
  const rawPreNormalizedSegments = rawPathOnly.split('/').filter(Boolean);
  if (rawPreNormalizedSegments.some((seg) => {
    const dec = decodeSegmentSafe(seg);
    return dec === '..' || dec.includes('\\') || dec.includes('/');
  })) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, 'http://rokbot.local');
  } catch {
    return null;
  }
  if (parsed.origin !== 'http://rokbot.local') return null;

  const rawSegments = parsed.pathname.split('/').filter(Boolean);
  const decodedSegments = rawSegments.map(decodeSegmentSafe);
  if (decodedSegments.some((s) => s === '..' || s.includes('\\') || s.includes('/'))) {
    return null;
  }

  let pluginId = '';
  let restSegments: string[] = [];
  let normalizedPath = parsed.pathname;

  if (decodedSegments[0] === 'plugins' && decodedSegments[1]) {
    pluginId = decodedSegments[1].trim();
    restSegments = decodedSegments.slice(2);
    if (decodedSegments.length === 2 && !normalizedPath.endsWith('/')) {
      normalizedPath = `${normalizedPath}/`;
    }
  } else if (decodedSegments[0] === 'plugin-ui' && decodedSegments[1]) {
    pluginId = decodedSegments[1].trim();
    restSegments = decodedSegments.slice(2);
    if (decodedSegments.length === 2 && !normalizedPath.endsWith('/')) {
      normalizedPath = `${normalizedPath}/`;
    }
  } else if (
    decodedSegments[0] === 'local' &&
    decodedSegments[1] === 'plugins' &&
    decodedSegments[2] &&
    decodedSegments[3] === 'ui'
  ) {
    pluginId = decodedSegments[2].trim();
    restSegments = decodedSegments.slice(4);
  } else {
    return null;
  }

  if (!pluginId || !VALID_ID_RE.test(pluginId)) return null;

  const query: Record<string, string> = {};
  for (const [k, v] of parsed.searchParams.entries()) {
    query[k] = v;
  }

  const pathConversationId =
    restSegments[0] === 'c' && restSegments[1] ? restSegments[1].trim() : undefined;
  const tabId = query.tab?.trim() || undefined;
  const conversationId = pathConversationId || (query.c || query.conversationId)?.trim() || undefined;
  const projectId = query.project?.trim() || undefined;
  const machineId = query.machine?.trim() || undefined;
  const prompt = query.prompt?.trim() || undefined;

  return {
    pluginId,
    ...(tabId ? { tabId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(machineId ? { machineId } : {}),
    subPath: normalizedPath,
    ...(prompt ? { prompt } : {}),
    query,
  };
}

/**
 * Parses `rokbot://plugins/<id>?c=...&project=...&machine=...&tab=...`,
 * `rokbot-local://plugins/<id>...`, or Host-relative `/plugins/<id>/...`.
 */
export function parsePluginDeepLink(raw: string | null | undefined): ParsedPluginDeepLink | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) {
    return parseHostRelativePluginLink(trimmed);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== 'rokbot:' && scheme !== 'rokbot-local:' && scheme !== 'grokbot:' && scheme !== 'sand:') {
    return null;
  }
  if (parsed.hostname.toLowerCase() !== 'plugins') return null;
  const segments = parsed.pathname
    .split('/')
    .map(decodeSegmentSafe)
    .filter(Boolean);
  if (segments.some((s) => s === '..' || s.includes('\\'))) return null;
  const pluginId = segments[0]?.trim();
  if (!pluginId || !VALID_ID_RE.test(pluginId)) return null;
  const restSegments = segments.slice(1);
  const query: Record<string, string> = {};
  for (const [k, v] of parsed.searchParams.entries()) {
    query[k] = v;
  }
  const pathConversationId =
    restSegments[0] === 'c' && restSegments[1] ? restSegments[1].trim() : undefined;
  const tabId = query.tab?.trim() || undefined;
  const conversationId = pathConversationId || (query.c || query.conversationId)?.trim() || undefined;
  const projectId = query.project?.trim() || undefined;
  const machineId = query.machine?.trim() || undefined;
  const prompt = query.prompt?.trim() || undefined;
  const subPath =
    restSegments.length > 0
      ? `/plugins/${encodeURIComponent(pluginId)}/${restSegments.map((s) => encodeURIComponent(s)).join('/')}`
      : undefined;
  return {
    pluginId,
    ...(tabId ? { tabId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(machineId ? { machineId } : {}),
    ...(subPath ? { subPath } : {}),
    ...(prompt ? { prompt } : {}),
    query,
  };
}

/**
 * Matches a candidate link strictly against currently enabled plugins' declared/derived rules.
 * Returns `null` if the plugin is disabled, uninstalled, or does not claim this path prefix.
 */
export function matchActivePluginDeepLink(
  raw: string | null | undefined,
  rules: ActivePluginDeepLinkRule[],
): { parsed: ParsedPluginDeepLink; rule: ActivePluginDeepLinkRule } | null {
  if (!raw || rules.length === 0) return null;
  const parsed = parsePluginDeepLink(raw);
  if (!parsed) return null;

  const trimmed = raw.trim();
  if (trimmed.startsWith('/')) {
    const cleanPath = (parsed.subPath ?? '').replace(/\/+$/, '');
    const rule = rules.find(
      (r) =>
        r.pluginId === parsed.pluginId &&
        (cleanPath === r.pathPrefix || cleanPath.startsWith(`${r.pathPrefix}/`)),
    );
    return rule ? { parsed, rule } : null;
  }

  // Custom scheme (`rokbot://plugins/<id>...`): match any active rule owned by that pluginId
  const rule = rules.find((r) => r.pluginId === parsed.pluginId);
  if (!rule) return null;
  if (!parsed.subPath && parsed.conversationId) {
    return {
      parsed: {
        ...parsed,
        subPath: `${rule.pathPrefix}/c/${encodeURIComponent(parsed.conversationId)}`,
      },
      rule,
    };
  }
  return { parsed, rule };
}

/**
 * Opens a parsed plugin deep link in-app using the plugin's declared `openMode`:
 * - `'workbench'`: activates the plugin's Workbench Hub tab with full subpath & query params.
 * - `'panel'`: issues a scoped `ui-ticket` and opens `PluginSandboxedDrawer` with the exact URL.
 */
export function openPluginDeepLink(
  link: ParsedPluginDeepLink,
  rule?: ActivePluginDeepLinkRule,
): void {
  const ui = useUiStore.getState();
  const mode = rule?.openMode ?? (link.tabId || rule?.workbenchTabId ? 'workbench' : 'workbench');

  if (mode === 'panel') {
    const session = useSessionStore.getState();
    const lang = session.lang === 'en' ? 'en' : 'zh';
    const theme = selectEffectiveTheme(session);
    const title =
      (lang === 'zh' ? rule?.title?.zh || rule?.title?.en : rule?.title?.en || rule?.title?.zh) ||
      link.pluginId;
    const targetPath = link.subPath || `${rule?.pathPrefix ?? `/plugin-ui/${encodeURIComponent(link.pluginId)}`}/`;
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(link.query ?? {})) {
      if (k === 'ticket') continue;
      params.set(k, v);
    }
    if (!params.has('theme')) params.set('theme', theme);
    if (!params.has('lang')) params.set('lang', lang);

    void (async () => {
      try {
        const ticketRes = await api.issuePluginUiTicket(link.pluginId);
        if (ticketRes?.ticket && !params.has('ticket')) {
          params.set('ticket', ticketRes.ticket);
        }
      } catch {
        // Fallback if ticket endpoint is unavailable
      }
      const qs = params.toString();
      const rawRelative = `${targetPath}${qs ? `?${qs}` : ''}`;
      let resolved = rawRelative;
      try {
        if (typeof api.transport.resolvePluginUiUrl === 'function') {
          resolved = await api.transport.resolvePluginUiUrl(rawRelative);
        } else {
          resolved = api.transport.assetUrl(rawRelative);
        }
      } catch {
        resolved = api.transport.assetUrl(rawRelative);
      }
      ui.setPluginDrawer({ pluginId: link.pluginId, title, url: resolved });
    })();
    return;
  }

  const targetTab = link.tabId || rule?.workbenchTabId || link.pluginId;
  const extraQuery: Record<string, string> = {};
  for (const [k, v] of Object.entries(link.query ?? {})) {
    if (k === 'theme' || k === 'lang' || k === 'ticket' || k === 'tab' || k === 'c' || k === 'conversationId') {
      continue;
    }
    extraQuery[k] = v;
  }
  ui.openWorkbenchTab(targetTab, {
    ...(link.machineId ? { machineId: link.machineId } : {}),
    conversationId: link.conversationId ?? '',
    projectId: link.projectId ?? '',
    subPath: link.subPath ?? '',
    query: extraQuery,
    ...(link.prompt ? { prompt: link.prompt } : {}),
  });
}
