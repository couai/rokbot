import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import {
  Activity,
  BarChart3,
  Download,
  ExternalLink,
  Languages,
  Loader2,
  Monitor,
  Palette,
  RefreshCw,
  Sparkles,
  Wand2,
  Webhook,
  X,
} from 'lucide-react';
import { bi, type Lang } from '@/lib/i18n';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { selectEffectiveTheme, useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { isTrustedPluginBridgeUrl, usePluginIframeBridge } from './usePluginIframeBridge';
import {
  api,
  type I18nText,
  type PluginActionResult,
  type PluginRuntimePayload,
  type PluginRuntimeSlotItem,
  type PluginSlotName,
  type PluginWidgetPayload,
  type PluginWorkbenchTabItem,
} from '@/transport';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { hasOpenModal } from '@/components/common/Modal';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';
import { getDesktopBridge } from '@/transport/desktop-bridge';

export interface ResolvePluginPanelUrlOptions {
  hostGatewayUrl?: string | null;
  allowOpaqueExternal?: boolean;
}

export interface ResolvedPluginPanelTarget {
  url: string;
  resolvedByPluginUiUrl: boolean;
}

function isAbsoluteHttpUrl(rawUrl: string): boolean {
  try {
    const proto = new URL(rawUrl).protocol.toLowerCase();
    return proto === 'http:' || proto === 'https:';
  } catch {
    return false;
  }
}

export function isLoopbackHttpUrl(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Resolves a plugin UI URL via Desktop `resolvePluginUiUrl` when available, failing closed
 * for untrusted absolute `http(s)://` URLs instead of falling back to `assetUrl`.
 */
export async function resolvePluginPanelTarget(
  rawUrl: string,
  opts?: ResolvePluginPanelUrlOptions,
): Promise<ResolvedPluginPanelTarget> {
  if (typeof rawUrl !== 'string') return { url: '', resolvedByPluginUiUrl: false };
  const trimmed = rawUrl.trim();
  if (!trimmed) return { url: '', resolvedByPluginUiUrl: false };
  const isAbsHttp = isAbsoluteHttpUrl(trimmed);
  const hostGatewayUrl =
    opts?.hostGatewayUrl !== undefined
      ? opts.hostGatewayUrl
      : (useSessionStore.getState().activeAccount?.gatewayUrl ?? null);

  if (typeof api.transport.resolvePluginUiUrl === 'function') {
    try {
      const resolved = await api.transport.resolvePluginUiUrl(trimmed);
      if (resolved) {
        if (
          isAbsHttp &&
          !isTrustedPluginBridgeUrl(resolved, hostGatewayUrl) &&
          !isLoopbackHttpUrl(resolved)
        ) {
          return { url: '', resolvedByPluginUiUrl: false };
        }
        return { url: resolved, resolvedByPluginUiUrl: true };
      }
    } catch {
      if (isAbsHttp) {
        return { url: '', resolvedByPluginUiUrl: false };
      }
    }
    if (isAbsHttp) {
      return { url: '', resolvedByPluginUiUrl: false };
    }
  } else if (
    isAbsHttp &&
    !opts?.allowOpaqueExternal &&
    !isTrustedPluginBridgeUrl(trimmed, hostGatewayUrl)
  ) {
    return { url: '', resolvedByPluginUiUrl: false };
  }

  return {
    url: api.transport.assetUrl(trimmed),
    resolvedByPluginUiUrl: false,
  };
}

export async function resolvePluginPanelUrl(
  rawUrl: string,
  opts?: ResolvePluginPanelUrlOptions,
): Promise<string> {
  const target = await resolvePluginPanelTarget(rawUrl, opts);
  return target.url;
}

export async function openResolvedPluginUrlExternally(
  buildRawUrl: () => Promise<string>,
  opts?: ResolvePluginPanelUrlOptions,
): Promise<void> {
  const bridgeOpenExternal = getDesktopBridge()?.app?.openExternal;
  if (bridgeOpenExternal) {
    try {
      const rawUrl = await buildRawUrl();
      if (!parseSafePluginDrawerUrl(rawUrl)) return;
      const url = await resolvePluginPanelUrl(rawUrl, opts);
      const safe = parseSafePluginDrawerUrl(url);
      if (safe) {
        await bridgeOpenExternal(safe.safeUrl);
      }
    } catch {
      // Ignore failed ticket/URL resolution when opening via Desktop external browser
    }
    return;
  }

  // Open blank tab synchronously within user gesture, without 'noopener' (which forces window.open to return null)
  const win = window.open('about:blank', '_blank');
  if (win) {
    try {
      win.opener = null;
    } catch {
      // Ignore read-only opener in mocked window objects
    }
  }
  try {
    const rawUrl = await buildRawUrl();
    if (!parseSafePluginDrawerUrl(rawUrl)) {
      win?.close();
      return;
    }
    const url = await resolvePluginPanelUrl(rawUrl, opts);
    const safe = parseSafePluginDrawerUrl(url);
    if (safe) {
      if (win) {
        if (typeof win.location?.replace === 'function') {
          win.location.replace(safe.safeUrl);
        } else {
          win.location.href = safe.safeUrl;
        }
      }
    } else {
      win?.close();
    }
  } catch {
    win?.close();
  }
}

function tI18n(text: I18nText | string | undefined, lang: Lang): string {
  if (!text) return '';
  if (typeof text === 'string') return text;
  return bi(text.zh || text.en, text.en || text.zh, lang);
}

// Track CSS custom properties modified by plugin themeTokens so disabling/uninstalling restores cleanly
const appliedThemeTokenKeys = new Set<string>();
const originalRootStyleValues = new Map<string, string>();
const SAFE_THEME_TOKEN_KEY_RE = /^--[A-Za-z0-9_-]+$/;
const UNSAFE_THEME_TOKEN_VALUE_RE = /[;{}]|url\s*\(/i;

function isValidThemeTokenValue(val: string): boolean {
  return Boolean(val) && !UNSAFE_THEME_TOKEN_VALUE_RE.test(val);
}

export function applyPluginThemeTokens(themeTokens: Record<string, string> | undefined | null): void {
  if (typeof document === 'undefined') return;
  const rootStyle = document.documentElement.style;
  const nextTokens: Record<string, string> = {};

  if (themeTokens && typeof themeTokens === 'object') {
    for (const [rawKey, rawVal] of Object.entries(themeTokens)) {
      if (typeof rawVal !== 'string') continue;
      const trimmedVal = rawVal.trim();
      if (!isValidThemeTokenValue(trimmedVal)) continue;
      if (SAFE_THEME_TOKEN_KEY_RE.test(rawKey)) {
        nextTokens[rawKey] = trimmedVal;
      } else if (rawKey === 'accentHex' && !themeTokens['--rok-blue-accent']) {
        nextTokens['--rok-blue-accent'] = trimmedVal;
      }
    }
  }

  // Restore any previously applied token no longer present
  for (const prevKey of Array.from(appliedThemeTokenKeys)) {
    if (!(prevKey in nextTokens)) {
      const orig = originalRootStyleValues.get(prevKey);
      if (orig) {
        rootStyle.setProperty(prevKey, orig);
      } else {
        rootStyle.removeProperty(prevKey);
      }
      appliedThemeTokenKeys.delete(prevKey);
      originalRootStyleValues.delete(prevKey);
    }
  }

  // Apply active theme tokens
  for (const [key, val] of Object.entries(nextTokens)) {
    if (!appliedThemeTokenKeys.has(key)) {
      originalRootStyleValues.set(key, rootStyle.getPropertyValue(key));
      appliedThemeTokenKeys.add(key);
    }
    rootStyle.setProperty(key, val);
  }
}

export function resetAppliedPluginThemeTokensForTesting(): void {
  applyPluginThemeTokens({});
}

function renderSlotIcon(icon?: string): React.ReactNode {
  switch (icon) {
    case 'sparkles':
      return <Sparkles className="w-3.5 h-3.5" />;
    case 'palette':
      return <Palette className="w-3.5 h-3.5" />;
    case 'wand':
      return <Wand2 className="w-3.5 h-3.5" />;
    case 'chart':
      return <BarChart3 className="w-3.5 h-3.5" />;
    case 'languages':
      return <Languages className="w-3.5 h-3.5" />;
    case 'download':
      return <Download className="w-3.5 h-3.5" />;
    case 'webhook':
      return <Webhook className="w-3.5 h-3.5" />;
    case 'monitor':
    case 'desktop':
      return <Monitor className="w-3.5 h-3.5" />;
    default:
      return <Activity className="w-3.5 h-3.5" />;
  }
}

function dispatchInsertText(text: string, agentId?: string, onInsertText?: (t: string) => void): void {
  if (onInsertText) {
    onInsertText(text);
    return;
  }
  if (agentId) {
    const chat = useChatStore.getState();
    const prev = chat.draftByAgent[agentId]?.text ?? '';
    const next = prev ? `${prev}\n${text}` : text;
    chat.setDraftText(agentId, next);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('rokbot:plugin-insert-text', { detail: { agentId, text } }),
    );
  }
}

// Shared module-level cache for /local/plugins/runtime partitioned by accountId and keyed by
// (api.getPluginRuntime fn, agentId, auth, revision) so mounted consumers share at most one fetch.
interface AccountRuntimeCaches {
  cacheByFn: WeakMap<object, Map<string, { revision: number; data: PluginRuntimePayload | null }>>;
  inFlightByFn: WeakMap<
    object,
    Map<string, { revision: number; promise: Promise<PluginRuntimePayload | null> }>
  >;
  listenersByFn: WeakMap<object, Map<string, Set<() => void>>>;
}

let runtimeByAccount = new Map<string, AccountRuntimeCaches>();
let pluginRuntimeSessionGen = 0;
let lastObservedAccountId = useSessionStore.getState().activeAccount?.id ?? 'anon';
let lastObservedSessionGen = useSessionStore.getState().sessionGeneration ?? 0;
let lastObservedAuthenticated = useSessionStore.getState().authenticated;

function syncPluginRuntimeAccountScope(): void {
  const cur = useSessionStore.getState();
  const nextAccountId = cur.activeAccount?.id ?? 'anon';
  const nextSessionGen = cur.sessionGeneration ?? 0;
  const nextAuthenticated = cur.authenticated;
  if (
    nextAccountId !== lastObservedAccountId ||
    nextSessionGen !== lastObservedSessionGen ||
    (lastObservedAuthenticated && !nextAuthenticated)
  ) {
    if (nextAccountId !== lastObservedAccountId) {
      runtimeByAccount.delete(lastObservedAccountId);
    }
    if (nextSessionGen !== lastObservedSessionGen || !nextAuthenticated) {
      runtimeByAccount.clear();
    }
    pluginRuntimeSessionGen += 1;
    applyPluginThemeTokens({});
    lastObservedAccountId = nextAccountId;
    lastObservedSessionGen = nextSessionGen;
    lastObservedAuthenticated = nextAuthenticated;
  } else {
    lastObservedAuthenticated = nextAuthenticated;
  }
}

useSessionStore.subscribe(() => {
  syncPluginRuntimeAccountScope();
});

function getAccountRuntimeBucket(accountId: string): AccountRuntimeCaches {
  let bucket = runtimeByAccount.get(accountId);
  if (!bucket) {
    bucket = {
      cacheByFn: new WeakMap(),
      inFlightByFn: new WeakMap(),
      listenersByFn: new WeakMap(),
    };
    runtimeByAccount.set(accountId, bucket);
  }
  return bucket;
}

function getFnCacheMap<V>(weak: WeakMap<object, Map<string, V>>, fn: object): Map<string, V> {
  let map = weak.get(fn);
  if (!map) {
    map = new Map<string, V>();
    weak.set(fn, map);
  }
  return map;
}

function notifyRuntimeListeners(accountId: string, fn: object, cacheKey: string): void {
  const listeners = runtimeByAccount.get(accountId)?.listenersByFn.get(fn)?.get(cacheKey);
  if (!listeners) return;
  for (const cb of Array.from(listeners)) {
    cb();
  }
}

function startPluginRuntimeFetch(
  fn: (agentId?: string) => Promise<PluginRuntimePayload>,
  agentId: string | undefined,
  accountId: string,
  cacheKey: string,
  revision: number,
  force: boolean,
): Promise<PluginRuntimePayload | null> {
  syncPluginRuntimeAccountScope();
  const bucket = getAccountRuntimeBucket(accountId);
  const cacheMap = getFnCacheMap(bucket.cacheByFn, fn);
  const inflightMap = getFnCacheMap(bucket.inFlightByFn, fn);
  if (!force) {
    const existing = inflightMap.get(cacheKey);
    if (existing && existing.revision === revision) {
      return existing.promise;
    }
  }
  const captured = {
    accountId,
    agentId,
    sessionGen: pluginRuntimeSessionGen,
    storeSessionGen: useSessionStore.getState().sessionGeneration ?? 0,
    selectedAgentId: useRosterStore.getState().selectedAgentId,
  };
  const promise = fn
    .call(api, agentId)
    .then((res) => {
      syncPluginRuntimeAccountScope();
      const curSession = useSessionStore.getState();
      const curAccountId = curSession.activeAccount?.id ?? 'anon';
      const curStoreSessionGen = curSession.sessionGeneration ?? 0;
      const curSelectedAgentId = useRosterStore.getState().selectedAgentId;
      if (
        !curSession.authenticated ||
        curAccountId !== captured.accountId ||
        pluginRuntimeSessionGen !== captured.sessionGen ||
        curStoreSessionGen !== captured.storeSessionGen ||
        (captured.agentId !== undefined && curSelectedAgentId !== captured.selectedAgentId)
      ) {
        return null;
      }
      const normalized = normalizePluginRuntimePayload(res);
      cacheMap.set(cacheKey, { revision, data: normalized });
      if (
        captured.agentId === undefined ||
        curSelectedAgentId === null ||
        curSelectedAgentId === captured.agentId
      ) {
        applyPluginThemeTokens(normalized?.themeTokens ?? {});
      }
      return normalized;
    })
    .catch(() => {
      return null;
    })
    .finally(() => {
      const cur = inflightMap.get(cacheKey);
      if (cur && cur.promise === promise) inflightMap.delete(cacheKey);
      notifyRuntimeListeners(accountId, fn, cacheKey);
    });
  inflightMap.set(cacheKey, { revision, promise });
  notifyRuntimeListeners(accountId, fn, cacheKey);
  return promise;
}

export function clearPluginRuntimeCacheForTesting(): void {
  runtimeByAccount = new Map();
  pluginRuntimeSessionGen += 1;
  const cur = useSessionStore.getState();
  lastObservedAccountId = cur.activeAccount?.id ?? 'anon';
  lastObservedSessionGen = cur.sessionGeneration ?? 0;
  lastObservedAuthenticated = cur.authenticated;
  resetAppliedPluginThemeTokensForTesting();
}

function canonicalPluginId(pluginId: string): string {
  return pluginId === 'coding-agents' ? 'coding-workbench' : pluginId;
}

export function isPluginEnabledInRuntime(
  runtime: PluginRuntimePayload | null | undefined,
  pluginId: string,
): boolean {
  if (!runtime) return false;
  const target = canonicalPluginId(pluginId);
  if (Array.isArray(runtime.plugins)) {
    const match = runtime.plugins.find((p) => canonicalPluginId(p.id) === target);
    if (match) return match.enabled === true;
  }
  if (Array.isArray(runtime.workbenchTabs)) {
    return runtime.workbenchTabs.some((t) => canonicalPluginId(t.pluginId) === target);
  }
  return false;
}

export function normalizePluginRuntimePayload(raw: unknown): PluginRuntimePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<PluginRuntimePayload> & {
    plugins?: Array<{ id: string; enabled?: boolean; name?: string; nameI18n?: I18nText }>;
  };
  const plugins = Array.isArray(obj.plugins) ? obj.plugins : [];
  const disabledSet = new Set<string>();
  const enabledSet = new Set<string>();
  for (const p of plugins) {
    if (!p || typeof p.id !== 'string') continue;
    const cid = canonicalPluginId(p.id);
    if (p.enabled === false) {
      disabledSet.add(p.id);
      disabledSet.add(cid);
    } else if (p.enabled === true) {
      enabledSet.add(p.id);
      enabledSet.add(cid);
    }
  }

  let workbenchTabs: PluginWorkbenchTabItem[];
  if (Array.isArray(obj.workbenchTabs)) {
    workbenchTabs = obj.workbenchTabs
      .filter((t) => {
        if (!t || typeof t.id !== 'string' || typeof t.pluginId !== 'string') return false;
        const cid = canonicalPluginId(t.pluginId);
        return !disabledSet.has(t.pluginId) && !disabledSet.has(cid);
      })
      .map((t) => {
        const path = t.uiPath || t.entryUrl;
        return {
          ...t,
          ...(path ? { uiPath: path, entryUrl: t.entryUrl ?? path } : {}),
        };
      });
  } else {
    // Legacy host returning { ok: true, plugins: [...] } without workbenchTabs:
    // synthesize tabs ONLY for explicitly enabled plugins.
    workbenchTabs = [];
    if (enabledSet.has('agy-remote')) {
      workbenchTabs.push(
        {
          id: 'agy-remote',
          pluginId: 'agy-remote',
          title: { zh: 'Antigravity 远程', en: 'Antigravity Remote' },
          icon: 'monitor',
          renderMode: 'iframe',
          uiPath: '/plugins/agy-remote/',
          entryUrl: '/plugins/agy-remote/',
          keepAlive: true,
          order: 10,
        },
        {
          id: 'agy-lan-ports',
          pluginId: 'agy-remote',
          title: { zh: '本地端口预览', en: 'Local Port Preview' },
          icon: 'globe',
          renderMode: 'ports-grid',
          keepAlive: true,
          order: 30,
        },
      );
    }
    if (enabledSet.has('coding-workbench')) {
      workbenchTabs.push({
        id: 'coding-workbench',
        pluginId: 'coding-workbench',
        title: { zh: 'Codex / Claude 工作台', en: 'Coding Workbench' },
        icon: 'terminal',
        renderMode: 'iframe',
        uiPath: '/plugins/coding-workbench/',
        entryUrl: '/plugins/coding-workbench/',
        keepAlive: true,
        order: 20,
      });
    }
  }

  const slots = obj.slots ?? ({
    'home.banner': [],
    'chat.banner': [],
    'chat.header.actions': [],
    'chat.composer.actions': [],
    'chat.message.actions': [],
    'botDetail.sections': [],
    'settings.panel': [],
    'message.card': [],
    'workspace.workbench': [],
    'computer.node.card': [],
  } as PluginRuntimePayload['slots']);

  const deepLinks = Array.isArray(obj.deepLinks)
    ? obj.deepLinks.filter((d) => {
        if (!d || typeof d.pluginId !== 'string' || typeof d.pathPrefix !== 'string') return false;
        const cid = canonicalPluginId(d.pluginId);
        return !disabledSet.has(d.pluginId) && !disabledSet.has(cid);
      })
    : undefined;

  return {
    ok: true,
    themeTokens: obj.themeTokens && typeof obj.themeTokens === 'object' ? obj.themeTokens : {},
    slots,
    workbenchTabs,
    ...(deepLinks ? { deepLinks } : {}),
    slashCommands: Array.isArray(obj.slashCommands) ? obj.slashCommands : [],
    tools: Array.isArray(obj.tools) ? obj.tools : [],
    plugins: obj.plugins ?? [],
  };
}

export function usePluginRuntime(
  agentId?: string,
  opts?: { enabled?: boolean; trackLoading?: boolean },
): {
  runtime: PluginRuntimePayload | null;
  loading: boolean;
  refresh: () => void;
} {
  const enabled = opts?.enabled !== false;
  const trackLoading = opts?.trackLoading !== false;
  const authenticated = useSessionStore((s) => s.authenticated);
  const activeAccountId = useSessionStore((s) => s.activeAccount?.id ?? 'anon');
  const pluginRuntimeRevision = useUiStore((s) => s.pluginRuntimeRevision);
  const cacheKey = `${activeAccountId}:${agentId ?? '__global__'}:${authenticated ? '1' : '0'}`;
  const getRuntimeFn = api.getPluginRuntime;

  const subscribe = useCallback(
    (cb: () => void) => {
      if (!enabled || typeof getRuntimeFn !== 'function') return () => {};
      const map = getFnCacheMap(getAccountRuntimeBucket(activeAccountId).listenersByFn, getRuntimeFn);
      let set = map.get(cacheKey);
      if (!set) {
        set = new Set<() => void>();
        map.set(cacheKey, set);
      }
      set.add(cb);
      return () => {
        set.delete(cb);
        if (set.size === 0) map.delete(cacheKey);
      };
    },
    [activeAccountId, cacheKey, enabled, getRuntimeFn],
  );

  const getRuntimeSnapshot = useCallback((): PluginRuntimePayload | null => {
    if (!enabled || typeof getRuntimeFn !== 'function') return null;
    return runtimeByAccount.get(activeAccountId)?.cacheByFn.get(getRuntimeFn)?.get(cacheKey)?.data ?? null;
  }, [activeAccountId, cacheKey, enabled, getRuntimeFn]);

  const getLoadingSnapshot = useCallback((): boolean => {
    if (!trackLoading || !enabled || typeof getRuntimeFn !== 'function') return false;
    const inflight = runtimeByAccount
      .get(activeAccountId)
      ?.inFlightByFn.get(getRuntimeFn)
      ?.get(cacheKey);
    return Boolean(inflight && inflight.revision === pluginRuntimeRevision);
  }, [activeAccountId, cacheKey, enabled, getRuntimeFn, pluginRuntimeRevision, trackLoading]);

  const runtime = useSyncExternalStore(subscribe, getRuntimeSnapshot, () => null);
  const loading = useSyncExternalStore(subscribe, getLoadingSnapshot, () => false);

  useEffect(() => {
    if (!enabled || !authenticated || typeof getRuntimeFn !== 'function') return;
    syncPluginRuntimeAccountScope();
    const hit = runtimeByAccount.get(activeAccountId)?.cacheByFn.get(getRuntimeFn)?.get(cacheKey);
    if (hit && hit.revision === pluginRuntimeRevision) return;
    void startPluginRuntimeFetch(
      getRuntimeFn,
      agentId,
      activeAccountId,
      cacheKey,
      pluginRuntimeRevision,
      false,
    );
  }, [activeAccountId, agentId, authenticated, cacheKey, enabled, getRuntimeFn, pluginRuntimeRevision]);

  const refresh = useCallback(() => {
    if (!enabled || !authenticated || typeof getRuntimeFn !== 'function') return;
    syncPluginRuntimeAccountScope();
    void startPluginRuntimeFetch(
      getRuntimeFn,
      agentId,
      activeAccountId,
      cacheKey,
      pluginRuntimeRevision,
      true,
    );
  }, [activeAccountId, agentId, authenticated, cacheKey, enabled, getRuntimeFn, pluginRuntimeRevision]);

  return { runtime, loading, refresh };
}

interface WidgetRendererProps {
  widget: PluginWidgetPayload;
  pluginId: string;
  slotDefId: string;
  agentId?: string;
  lang: Lang;
  onAction: (
    pluginId: string,
    slotDefId: string,
    actionId?: string,
    payload?: Record<string, unknown>,
    insertText?: string,
  ) => void;
}

const PluginWidgetRenderer: React.FC<WidgetRendererProps> = ({
  widget,
  pluginId,
  slotDefId,
  lang,
  onAction,
}) => {
  const [activeTab, setActiveTab] = useState(() =>
    widget.type === 'tabs' ? widget.activeTabId || widget.tabs[0]?.id || '' : '',
  );
  const [formState, setFormState] = useState<Record<string, unknown>>(() => {
    if (widget.type !== 'form') return {};
    const init: Record<string, unknown> = {};
    for (const f of widget.fields ?? []) {
      init[f.key] = f.defaultValue ?? (f.type === 'boolean' ? false : f.type === 'select' ? f.options?.[0] ?? '' : '');
    }
    return init;
  });

  if (widget.type === 'stat_grid') {
    const items = widget.items ?? [];
    return (
      <div className="space-y-2" data-testid={`plugin-widget-stat_grid-${slotDefId}`}>
        {widget.title && (
          <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
            {tI18n(widget.title, lang)}
          </div>
        )}
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {items.map((item, idx) => (
            <div
              key={idx}
              className="p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 border border-[var(--rok-border-subtle)]"
            >
              <div className="text-[11px] text-[var(--rok-text-muted)] truncate">
                {tI18n(item.label, lang)}
              </div>
              <div
                className={`text-[15px] font-bold font-mono mt-0.5 ${
                  item.tone === 'accent'
                    ? 'text-[var(--rok-blue-accent)]'
                    : item.tone === 'success'
                      ? 'text-[var(--rok-success)]'
                      : item.tone === 'warn'
                        ? 'text-[var(--rok-warning)]'
                        : 'text-[var(--rok-text-primary)]'
                }`}
              >
                {String(item.value)}
              </div>
              {item.delta && (
                <div className="text-[10.5px] text-[var(--rok-text-muted)] mt-0.5 truncate">
                  {item.delta}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (widget.type === 'kv_list') {
    return (
      <div className="space-y-1.5" data-testid={`plugin-widget-kv_list-${slotDefId}`}>
        {widget.title && (
          <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
            {tI18n(widget.title, lang)}
          </div>
        )}
        <div className="divide-y divide-[var(--rok-border-subtle)]">
          {(widget.items ?? []).map((item, idx) => (
            <div key={idx} className="py-1.5 flex items-center justify-between gap-2 text-xs">
              <span className="text-[var(--rok-text-secondary)]">{tI18n(item.key, lang)}</span>
              <span className="font-mono font-medium text-[var(--rok-text-primary)] truncate max-w-[60%]">
                {item.value}
              </span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (widget.type === 'progress') {
    const max = Math.max(1, widget.max ?? 100);
    const pct = Math.min(100, Math.max(0, Math.round((widget.value / max) * 100)));
    const unitSuffix = widget.unit ? ` ${widget.unit}` : '';
    return (
      <div className="space-y-1.5" data-testid={`plugin-widget-progress-${slotDefId}`}>
        <div
          data-testid={`plugin-widget-progress-header-${slotDefId}`}
          className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs"
        >
          <span className="font-medium text-[var(--rok-text-secondary)] whitespace-nowrap">
            {tI18n(widget.label, lang)}
          </span>
          <span className="font-mono text-[11px] tabular-nums text-[var(--rok-text-muted)] whitespace-nowrap">
            {widget.value} / {max}
            {unitSuffix} ({pct}%)
          </span>
        </div>
        <div className="h-2 rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden">
          <div
            className="h-full rounded-full bg-[var(--rok-blue-accent)] transition-all"
            style={{ width: `${pct}%` }}
          />
        </div>
        {widget.hint && (
          <div className="text-[11px] text-[var(--rok-text-muted)]">{tI18n(widget.hint, lang)}</div>
        )}
      </div>
    );
  }

  if (widget.type === 'tabs') {
    const tabs = widget.tabs ?? [];
    const current = tabs.find((t) => t.id === activeTab) ?? tabs[0];
    return (
      <div className="space-y-2.5" data-testid={`plugin-widget-tabs-${slotDefId}`}>
        <div className="flex items-center gap-1.5 overflow-x-auto rok-no-scrollbar">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={`h-7 px-3 rounded-full text-xs font-semibold shrink-0 cursor-pointer transition ${
                current?.id === t.id
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
              }`}
            >
              {tI18n(t.label, lang)}
            </button>
          ))}
        </div>
        {current && (
          <PluginWidgetRenderer
            widget={current.body}
            pluginId={pluginId}
            slotDefId={`${slotDefId}-${current.id}`}
            lang={lang}
            onAction={onAction}
          />
        )}
      </div>
    );
  }

  if (widget.type === 'markdown') {
    return (
      <div className="space-y-1.5" data-testid={`plugin-widget-markdown-${slotDefId}`}>
        {widget.title && (
          <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
            {tI18n(widget.title, lang)}
          </div>
        )}
        <div className="text-xs leading-relaxed">
          <MarkdownContent content={widget.content} />
        </div>
      </div>
    );
  }

  if (widget.type === 'button_row') {
    return (
      <div className="space-y-2" data-testid={`plugin-widget-button_row-${slotDefId}`}>
        {widget.title && (
          <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
            {tI18n(widget.title, lang)}
          </div>
        )}
        <div className="flex flex-wrap gap-1.5">
          {(widget.buttons ?? []).map((btn) => (
            <button
              key={btn.id}
              type="button"
              data-testid={`plugin-widget-btn-${pluginId}-${btn.id}`}
              onClick={() => onAction(pluginId, slotDefId, btn.actionId, btn.payload, btn.insertText)}
              className={`h-7 px-3 rounded-full text-xs font-semibold cursor-pointer transition ${
                btn.style === 'primary'
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : btn.style === 'danger'
                    ? 'bg-[var(--rok-danger)]/15 text-[var(--rok-danger)]'
                    : 'bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[var(--rok-text-primary)]'
              }`}
            >
              {tI18n(btn.label, lang)}
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (widget.type === 'form') {
    return (
      <form
        data-testid={`plugin-widget-form-${slotDefId}`}
        onSubmit={(e) => {
          e.preventDefault();
          onAction(pluginId, slotDefId, widget.actionId, formState);
        }}
        className="space-y-2.5"
      >
        {widget.title && (
          <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
            {tI18n(widget.title, lang)}
          </div>
        )}
        {(widget.fields ?? []).map((field) => (
          <div key={field.key} className="space-y-1">
            {field.type === 'boolean' ? (
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium">{tI18n(field.label, lang)}</span>
                <RokBotSwitch
                  size="sm"
                  checked={Boolean(formState[field.key])}
                  onChange={(checked) => setFormState((prev) => ({ ...prev, [field.key]: checked }))}
                />
              </div>
            ) : (
              <>
                <label className="block text-[11.5px] font-medium text-[var(--rok-text-secondary)]">
                  {tI18n(field.label, lang)}
                </label>
                {field.type === 'select' ? (
                  <RokBotSelect
                    size="sm"
                    value={String(formState[field.key] ?? '')}
                    options={(field.options ?? []).map((opt) => ({ value: opt, label: opt }))}
                    onChange={(val) => setFormState((prev) => ({ ...prev, [field.key]: val }))}
                    className="w-full"
                  />
                ) : (
                  <input
                    type={field.type === 'number' ? 'number' : 'text'}
                    required={field.required}
                    value={String(formState[field.key] ?? '')}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        [field.key]: field.type === 'number' ? Number(e.target.value) : e.target.value,
                      }))
                    }
                    placeholder={field.placeholder}
                    className="w-full h-8 px-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
                  />
                )}
              </>
            )}
          </div>
        ))}
        <div className="flex justify-end">
          <button
            type="submit"
            className="h-7 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
          >
            {widget.submitLabel ? tI18n(widget.submitLabel, lang) : bi('提交', 'Submit', lang)}
          </button>
        </div>
      </form>
    );
  }

  return null;
};

interface PluginSlotRendererProps {
  slot: PluginSlotName;
  agentId?: string;
  onInsertText?: (text: string) => void;
  className?: string;
  compact?: boolean;
}

export const PluginSlotRenderer: React.FC<PluginSlotRendererProps> = ({
  slot,
  agentId,
  onInsertText,
  className = '',
  compact = false,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const pushToast = useUiStore((s) => s.pushToast);
  const bumpPluginRuntimeRevision = useUiStore((s) => s.bumpPluginRuntimeRevision);
  const setPluginDrawer = useUiStore((s) => s.setPluginDrawer);
  const openWorkbenchTab = useUiStore((s) => s.openWorkbenchTab);
  const { runtime } = usePluginRuntime(agentId, { trackLoading: false });

  const [overrideWidgets, setOverrideWidgets] = useState<Record<string, PluginWidgetPayload>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const inFlightRef = useRef<Set<string>>(new Set());
  const lastToastRef = useRef<{ message: string; at: number } | null>(null);

  const pushDedupedToast = useCallback(
    (message: string, tone: 'info' | 'success' | 'warning' | 'danger' = 'info') => {
      const now = Date.now();
      const existing = useUiStore.getState().toasts;
      if (
        existing.some((t) => t.message === message) ||
        (lastToastRef.current &&
          lastToastRef.current.message === message &&
          now - lastToastRef.current.at < 2000)
      ) {
        return;
      }
      lastToastRef.current = { message, at: now };
      pushToast(message, tone);
    },
    [pushToast],
  );

  const items: PluginRuntimeSlotItem[] = runtime?.slots?.[slot] ?? [];

  const handleActionResult = useCallback(
    async (
      pluginId: string,
      slotDefId: string,
      pluginTitle: string,
      result: PluginActionResult,
    ) => {
      if (result.toast) {
        pushDedupedToast(tI18n(result.toast, lang), result.ok ? 'success' : 'warning');
      }
      if (result.insertText) {
        dispatchInsertText(result.insertText, agentId, onInsertText);
      }
      if (result.widget) {
        setOverrideWidgets((prev) => ({ ...prev, [`${pluginId}:${slotDefId}`]: result.widget! }));
      }
      if (result.openWorkbenchTab) {
        openWorkbenchTab(result.openWorkbenchTab.tabId, {
          ...(result.openWorkbenchTab.machineId ? { machineId: result.openWorkbenchTab.machineId } : {}),
          ...(result.openWorkbenchTab.conversationId
            ? { conversationId: result.openWorkbenchTab.conversationId }
            : {}),
          ...(result.openWorkbenchTab.prompt ? { prompt: result.openWorkbenchTab.prompt } : {}),
        });
      } else if (result.openPanelUrl) {
        let resolvedUrl = result.openPanelUrl;
        if (
          (resolvedUrl.startsWith('/plugin-ui/') || resolvedUrl.startsWith('/plugins/')) &&
          !resolvedUrl.includes('ticket=')
        ) {
          try {
            const ticketRes = await api.issuePluginUiTicket(pluginId);
            if (ticketRes.uiUrl) {
              resolvedUrl = ticketRes.uiUrl;
            } else if (ticketRes.ticket) {
              const sep = resolvedUrl.includes('?') ? '&' : '?';
              resolvedUrl = `${resolvedUrl}${sep}ticket=${encodeURIComponent(ticketRes.ticket)}`;
            }
          } catch {
            // fallback to local authenticated route if ticket endpoint unavailable
          }
        }
        setPluginDrawer({
          pluginId,
          title: pluginTitle || pluginId,
          url: await resolvePluginPanelUrl(resolvedUrl),
        });
      }
      bumpPluginRuntimeRevision();
    },
    [agentId, bumpPluginRuntimeRevision, lang, onInsertText, openWorkbenchTab, pushDedupedToast, setPluginDrawer],
  );

  const triggerAction = useCallback(
    async (
      pluginId: string,
      slotDefId: string,
      actionId?: string,
      payload?: Record<string, unknown>,
      directInsertText?: string,
    ) => {
      if (directInsertText) {
        dispatchInsertText(directInsertText, agentId, onInsertText);
      }
      if (!actionId) return;
      const key = `${pluginId}:${slotDefId}:${actionId}`;
      if (inFlightRef.current.has(key)) return;
      inFlightRef.current.add(key);
      setBusyKey(key);
      try {
        const res = await api.executePluginAction(pluginId, {
          actionId,
          slotId: slotDefId,
          ...(agentId ? { agentId } : {}),
          ...(payload ? { payload } : {}),
        });
        const item = items.find((i) => i.pluginId === pluginId && i.slotDefId === slotDefId);
        await handleActionResult(pluginId, slotDefId, tI18n(item?.pluginName, lang) || pluginId, res);
      } catch (err) {
        pushDedupedToast(err instanceof Error ? err.message : bi('插件操作失败', 'Plugin action failed', lang), 'danger');
      } finally {
        inFlightRef.current.delete(key);
        setBusyKey(null);
      }
    },
    [agentId, handleActionResult, items, lang, onInsertText, pushDedupedToast],
  );

  if (items.length === 0) return null;

  const isInlineSlot =
    slot === 'chat.header.actions' || slot === 'chat.composer.actions' || slot === 'chat.banner';

  return (
    <div
      data-testid={`plugin-slot-${slot}`}
      className={`${
        isInlineSlot ? 'flex flex-wrap items-center gap-1.5' : 'space-y-2.5'
      } ${slot === 'chat.header.actions' ? 'rok-titlebar-no-drag' : ''} ${className}`}
    >
      {items.map((item) => {
        const key = `${item.pluginId}:${item.slotDefId}`;
        const activeWidget = overrideWidgets[key] ?? item.widget;
        const isBusy = busyKey?.startsWith(key);

        if (item.kind === 'badge') {
          return (
            <div key={key} className="space-y-2">
              <button
                type="button"
                data-testid={`plugin-slot-item-${item.pluginId}-${item.slotDefId}`}
                disabled={Boolean(isBusy)}
                onClick={() => void triggerAction(item.pluginId, item.slotDefId, item.actionId)}
                className="h-7 px-2.5 rounded-full border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]/90 hover:bg-[var(--rok-bg-surface-2)] text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition shadow-2xs"
                title={tI18n(item.title, lang)}
              >
                <span className="text-[var(--rok-blue-accent)]">{renderSlotIcon(item.icon)}</span>
                <span>{tI18n(item.badgeText ?? item.title, lang)}</span>
              </button>
              {activeWidget && (
                <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)]">
                  <PluginWidgetRenderer
                    widget={activeWidget}
                    pluginId={item.pluginId}
                    slotDefId={item.slotDefId}
                    agentId={agentId}
                    lang={lang}
                    onAction={(pId, sId, aId, pl, ins) => void triggerAction(pId, sId, aId, pl, ins)}
                  />
                </div>
              )}
            </div>
          );
        }

        if (item.kind === 'button') {
          return (
            <div key={key} className={activeWidget ? 'w-full space-y-2' : ''}>
              <button
                type="button"
                data-testid={`plugin-slot-item-${item.pluginId}-${item.slotDefId}`}
                disabled={Boolean(isBusy)}
                onClick={() => void triggerAction(item.pluginId, item.slotDefId, item.actionId)}
                title={tI18n(item.title, lang)}
                className={`${
                  compact
                    ? 'h-7 px-2.5 text-[11.5px]'
                    : 'h-8 px-3 text-[12px]'
                } rounded-full border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]/90 hover:bg-[var(--rok-bg-surface-2)] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition shrink-0`}
              >
                <span className="text-[var(--rok-blue-accent)]">{renderSlotIcon(item.icon)}</span>
                <span>{tI18n(item.title, lang)}</span>
              </button>
              {activeWidget && (
                <div className="p-3 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] relative">
                  <button
                    type="button"
                    aria-label={bi('收起', 'Close', lang)}
                    onClick={() =>
                      setOverrideWidgets((prev) => {
                        const next = { ...prev };
                        delete next[key];
                        return next;
                      })
                    }
                    className="absolute top-2 right-2 w-6 h-6 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-muted)] cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                  <PluginWidgetRenderer
                    widget={activeWidget}
                    pluginId={item.pluginId}
                    slotDefId={item.slotDefId}
                    agentId={agentId}
                    lang={lang}
                    onAction={(pId, sId, aId, pl, ins) => void triggerAction(pId, sId, aId, pl, ins)}
                  />
                </div>
              )}
            </div>
          );
        }

        return (
          <div
            key={key}
            data-testid={`plugin-slot-item-${item.pluginId}-${item.slotDefId}`}
            className="p-3.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--rok-text-secondary)] min-w-0">
                <span className="text-[var(--rok-blue-accent)] shrink-0">{renderSlotIcon(item.icon)}</span>
                <span className="truncate">{tI18n(item.title, lang)}</span>
              </div>
              <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] whitespace-nowrap shrink-0">
                {tI18n(item.pluginName, lang)}
              </span>
            </div>
            {activeWidget && (
              <PluginWidgetRenderer
                widget={activeWidget}
                pluginId={item.pluginId}
                slotDefId={item.slotDefId}
                agentId={agentId}
                lang={lang}
                onAction={(pId, sId, aId, pl, ins) => void triggerAction(pId, sId, aId, pl, ins)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
};

export function parseSafePluginDrawerUrl(
  rawUrl: string | undefined | null,
): { safeUrl: string; pathname: string } | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001F\u007F\\]/.test(trimmed)) return null;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return null;
    try {
      const parsed = new URL(trimmed, 'https://rokbot.local');
      if (
        !parsed.pathname.startsWith('/plugin-ui/') &&
        !parsed.pathname.startsWith('/plugins/')
      ) {
        return null;
      }
      return { safeUrl: trimmed, pathname: parsed.pathname };
    } catch {
      return null;
    }
  }

  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return null;
    return { safeUrl: parsed.toString(), pathname: parsed.pathname };
  } catch {
    return null;
  }
}

export const PluginSandboxedDrawer: React.FC = () => {
  const drawer = useUiStore((s) => s.pluginDrawer);
  const setDrawer = useUiStore((s) => s.setPluginDrawer);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const lang = useSessionStore((s) => s.lang);
  const effectiveTheme = useSessionStore(selectEffectiveTheme);
  const activeGatewayUrl = useSessionStore((s) => s.activeAccount?.gatewayUrl ?? null);
  const [reloadKey, setReloadKey] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const sandboxedIframeRef = useRef<HTMLIFrameElement>(null);

  const parsedDrawerUrl = drawer ? parseSafePluginDrawerUrl(drawer.url) : null;
  const isInteractiveApp = Boolean(
    drawer &&
      parsedDrawerUrl &&
      drawer.pluginId === 'agy-remote' &&
      parsedDrawerUrl.pathname.startsWith('/plugins/agy-remote/') &&
      isTrustedPluginBridgeUrl(parsedDrawerUrl.safeUrl, activeGatewayUrl),
  );
  const isTrustedBridgeTarget = Boolean(
    drawer &&
      parsedDrawerUrl &&
      !isInteractiveApp &&
      isTrustedPluginBridgeUrl(parsedDrawerUrl.safeUrl, activeGatewayUrl),
  );

  usePluginIframeBridge({
    iframeRef: sandboxedIframeRef,
    pluginId: drawer?.pluginId ?? '',
    agentId: selectedAgentId,
    theme: effectiveTheme === 'dark' ? 'dark' : 'light',
    lang,
    enabled: isTrustedBridgeTarget,
    iframeUrl: parsedDrawerUrl?.safeUrl ?? null,
    hostGatewayUrl: activeGatewayUrl,
  });

  useEffect(() => {
    setLoaded(false);
  }, [drawer?.url, reloadKey]);

  useEffect(() => {
    if (!drawer) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasOpenModal() || useUiStore.getState().lightbox) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      setDrawer(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawer, setDrawer]);

  if (!drawer) return null;

  return (
    <div
      data-testid="plugin-sandboxed-drawer"
      className={`rok-titlebar-no-drag fixed inset-0 z-50 bg-black/45 flex ${
        isInteractiveApp ? 'items-center justify-center p-2 sm:p-4' : 'justify-end'
      }`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setDrawer(null);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className={
          isInteractiveApp
            ? 'w-[96vw] h-[94vh] max-w-[1440px] rounded-2xl overflow-hidden bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-2xl flex flex-col'
            : 'w-full max-w-[480px] h-full bg-[var(--rok-bg-card)] border-l border-[var(--rok-border)] shadow-2xl flex flex-col'
        }
      >
        <div className="h-12 px-4 border-b border-[var(--rok-border-subtle)] flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <div className="text-sm font-bold truncate">{drawer.title}</div>
            <div className="text-[11px] font-mono text-[var(--rok-text-muted)] truncate">
              {isInteractiveApp ? `${drawer.pluginId} · RokBot Tunnel` : `${drawer.pluginId} · sandboxed`}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="plugin-drawer-reload-btn"
              onClick={() => setReloadKey((k) => k + 1)}
              className="w-8 h-8 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer"
              title={bi('重新加载', 'Reload', lang)}
              aria-label={bi('重新加载', 'Reload', lang)}
            >
              <RefreshCw className="w-4 h-4" />
            </button>
            {parsedDrawerUrl && (
              <a
                href={parsedDrawerUrl.safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="plugin-drawer-external-link"
                onClick={(e) => {
                  e.preventDefault();
                  const isFirstPartyPlugin =
                    drawer.pluginId === 'agy-remote' || drawer.pluginId === 'coding-workbench';
                  void openResolvedPluginUrlExternally(
                    async () => parsedDrawerUrl.safeUrl,
                    {
                      hostGatewayUrl: activeGatewayUrl,
                      allowOpaqueExternal: !isFirstPartyPlugin,
                    },
                  );
                }}
                className="w-8 h-8 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)]"
                title={bi('在新窗口打开', 'Open in new window', lang)}
              >
                <ExternalLink className="w-4 h-4" />
              </a>
            )}
            <button
              type="button"
              data-testid="plugin-drawer-close-btn"
              onClick={() => setDrawer(null)}
              className="w-8 h-8 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
              aria-label={bi('关闭', 'Close', lang)}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        <div className="relative flex-1 w-full min-h-0 bg-[var(--rok-bg-card)]">
          {!parsedDrawerUrl ? (
            <div
              data-testid="plugin-drawer-invalid-url"
              className="h-full w-full flex items-center justify-center p-6 text-center text-xs text-[var(--rok-text-muted)]"
            >
              {bi('无效或不安全的插件地址', 'Invalid or unsafe plugin URL', lang)}
            </div>
          ) : (
            <>
              {isInteractiveApp && !loaded && (
                <div
                  data-testid="plugin-drawer-loading"
                  className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] pointer-events-none"
                >
                  <Loader2 className="w-5 h-5 animate-spin text-[var(--rok-blue-accent)]" />
                  <span className="text-[13px] font-medium">
                    {bi('正在连接反重力远程…', 'Connecting to Antigravity Remote…', lang)}
                  </span>
                </div>
              )}
              {isInteractiveApp ? (
                <iframe
                  key={`${parsedDrawerUrl.safeUrl}#${reloadKey}`}
                  data-testid="plugin-interactive-iframe"
                  title={drawer.title}
                  allow="clipboard-read; clipboard-write; microphone; camera; fullscreen"
                  src={parsedDrawerUrl.safeUrl}
                  onLoad={() => setLoaded(true)}
                  className="w-full h-full border-0 bg-[var(--rok-bg-paper)]"
                />
              ) : (
                <iframe
                  ref={sandboxedIframeRef}
                  key={`${parsedDrawerUrl.safeUrl}#${reloadKey}`}
                  data-testid="plugin-sandboxed-iframe"
                  title={drawer.title}
                  sandbox="allow-scripts allow-forms"
                  src={parsedDrawerUrl.safeUrl}
                  onLoad={() => setLoaded(true)}
                  className="w-full h-full border-0 bg-[var(--rok-bg-paper)]"
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
