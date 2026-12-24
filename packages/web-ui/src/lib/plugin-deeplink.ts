import { useUiStore } from '@/stores/ui-store';

export interface ParsedPluginDeepLink {
  pluginId: string;
  tabId?: string;
  conversationId?: string;
  machineId?: string;
  prompt?: string;
  query: Record<string, string>;
}

const VALID_ID_RE = /^[A-Za-z0-9._-]{1,256}$/;

/**
 * Parses `rokbot://plugins/<id>?c=...&machine=...&tab=...` or `rokbot-local://plugins/<id>...`.
 */
export function parsePluginDeepLink(raw: string | null | undefined): ParsedPluginDeepLink | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== 'rokbot:' && scheme !== 'rokbot-local:') return null;
  if (parsed.hostname.toLowerCase() !== 'plugins') return null;
  const segments = parsed.pathname
    .split('/')
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    })
    .filter(Boolean);
  const pluginId = segments[0]?.trim();
  if (!pluginId || !VALID_ID_RE.test(pluginId)) return null;
  const query: Record<string, string> = {};
  for (const [k, v] of parsed.searchParams.entries()) {
    query[k] = v;
  }
  const tabId = query.tab?.trim() || undefined;
  const conversationId = (query.c || query.conversationId)?.trim() || undefined;
  const machineId = query.machine?.trim() || undefined;
  const prompt = query.prompt?.trim() || undefined;
  return { pluginId, tabId, conversationId, machineId, prompt, query };
}

/**
 * Opens a parsed plugin deep link in the persistent Workspace Workbench Hub.
 */
export function openPluginDeepLink(link: ParsedPluginDeepLink): void {
  const ui = useUiStore.getState();
  const targetTab =
    link.tabId ||
    (link.pluginId === 'agy-remote'
      ? 'agy-remote'
      : link.pluginId === 'coding-workbench'
        ? 'coding-workbench'
        : link.pluginId);
  ui.openWorkbenchTab(targetTab, {
    ...(link.machineId ? { machineId: link.machineId } : {}),
    ...(link.conversationId ? { conversationId: link.conversationId } : {}),
    ...(link.prompt ? { prompt: link.prompt } : {}),
  });
}
