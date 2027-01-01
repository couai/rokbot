import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Coffee,
  ExternalLink,
  Globe,
  Loader2,
  Monitor,
  PictureInPicture2,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { bi, type Lang } from '@/lib/i18n';
import { selectEffectiveTheme, useSessionStore } from '@/stores/session-store';
import { useRosterStore } from '@/stores/roster-store';
import { useUiStore } from '@/stores/ui-store';
import { getDesktopBridge, isMacDesktopFrameless, isWindowsDesktopOverlay } from '@/transport/desktop-bridge';
import {
  api,
  type AgyLanPortItem,
  type AgyMachineInfo,
  type I18nText,
  type PluginWorkbenchTabItem,
} from '@/transport';
import {
  isLoopbackHttpUrl,
  openResolvedPluginUrlExternally,
  parseSafePluginDrawerUrl,
  resolvePluginPanelTarget,
  resolvePluginPanelUrl,
  usePluginRuntime,
} from './PluginSlotRenderer';
import { isTrustedPluginBridgeUrl, usePluginIframeBridge } from './usePluginIframeBridge';

function tI18n(text: I18nText | string | undefined, lang: Lang): string {
  if (!text) return '';
  if (typeof text === 'string') return text;
  return bi(text.zh || text.en, text.en || text.zh, lang);
}

function getTabBasePath(tab: PluginWorkbenchTabItem): string {
  return tab.uiPath || tab.entryUrl || `/plugins/${encodeURIComponent(tab.pluginId)}/`;
}

function isUnavailableWorkbenchError(err: unknown): boolean {
  const anyErr = err as { status?: number; statusCode?: number; message?: string } | null;
  const status = anyErr?.status ?? anyErr?.statusCode;
  if (status === 403 || status === 404 || status === 503) return true;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /页面不存在|not found|not enabled|disabled|插件不存在|not installed|\b(403|404|503)\b/i.test(msg);
}

function mergeWorkbenchUiUrl(
  baseUrl: string,
  opts: {
    pluginId: string;
    conversationId?: string;
    projectId?: string;
    subPath?: string;
    query?: Record<string, string>;
    theme: 'light' | 'dark';
    lang: 'en' | 'zh';
    machineId?: string;
    ticket?: string;
    hostGatewayUrl?: string | null;
  },
): string {
  const isFirstPartyPluginId = opts.pluginId === 'agy-remote' || opts.pluginId === 'coding-workbench';
  const safeBase = parseSafePluginDrawerUrl(baseUrl);
  if (!safeBase) return '';
  if (isFirstPartyPluginId && !isTrustedPluginBridgeUrl(safeBase.safeUrl, opts.hostGatewayUrl)) {
    return '';
  }
  const [withoutHash = '', hash = ''] = safeBase.safeUrl.split('#');
  const qIndex = withoutHash.indexOf('?');
  let originPrefix = '';
  let pathname = qIndex >= 0 ? withoutHash.slice(0, qIndex) : withoutHash;
  if (/^https?:\/\//i.test(pathname)) {
    try {
      const parsed = new URL(pathname);
      originPrefix = parsed.origin;
      pathname = parsed.pathname;
    } catch {
      return '';
    }
  }
  const params = new URLSearchParams(qIndex >= 0 ? withoutHash.slice(qIndex + 1) : '');
  if (opts.subPath && opts.subPath.startsWith('/') && !opts.subPath.startsWith('//')) {
    if (opts.subPath.split('/').some((seg) => seg === '..')) return '';
    pathname = opts.subPath;
  } else if (opts.conversationId && !/\/c\//.test(pathname)) {
    pathname = `${pathname.replace(/\/+$/, '')}/c/${encodeURIComponent(opts.conversationId)}`;
  }
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (k === 'theme' || k === 'lang' || k === 'ticket' || k === 'machine') continue;
      params.set(k, v);
    }
  }
  if (opts.projectId) params.set('project', opts.projectId);
  params.set('theme', opts.theme);
  params.set('lang', opts.lang);
  if (opts.machineId) params.set('machine', opts.machineId);
  if (opts.ticket) params.set('ticket', opts.ticket);
  const qs = params.toString();
  const merged = `${originPrefix}${pathname}${qs ? `?${qs}` : ''}${hash ? `#${hash}` : ''}`;
  const safeMerged = parseSafePluginDrawerUrl(merged);
  if (!safeMerged) return '';
  if (isFirstPartyPluginId && !isTrustedPluginBridgeUrl(safeMerged.safeUrl, opts.hostGatewayUrl)) {
    return '';
  }
  return safeMerged.safeUrl;
}

function renderTabIcon(icon?: string): React.ReactNode {
  switch (icon) {
    case 'terminal':
      return <Terminal className="w-3.5 h-3.5" />;
    case 'globe':
      return <Globe className="w-3.5 h-3.5" />;
    default:
      return <Monitor className="w-3.5 h-3.5" />;
  }
}

interface IframeTabPaneProps {
  tab: PluginWorkbenchTabItem;
  active: boolean;
  waitForReady?: boolean;
  machineId?: string;
  conversationId?: string;
  projectId?: string;
  subPath?: string;
  query?: Record<string, string>;
  navNonce?: number;
  prompt?: string;
  handoffId?: string;
  promptNonce?: number;
  effectiveTheme: 'light' | 'dark';
  lang: Lang;
  reloadNonce: number;
}

const WorkbenchIframePane: React.FC<IframeTabPaneProps> = ({
  tab,
  active,
  waitForReady = false,
  machineId,
  conversationId,
  projectId,
  subPath,
  query,
  navNonce,
  prompt,
  handoffId,
  promptNonce,
  effectiveTheme,
  lang,
  reloadNonce,
}) => {
  const openSettings = useUiStore((s) => s.openSettings);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const activeGatewayUrl = useSessionStore((s) => s.activeAccount?.gatewayUrl ?? null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const lastLoadedTargetRef = useRef<string>('');
  const loadGenRef = useRef(0);
  const [resolvedTarget, setResolvedTarget] = useState<{
    url: string;
    resolvedByPluginUiUrl: boolean;
  }>({ url: '', resolvedByPluginUiUrl: false });
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const themeRef = useRef<'light' | 'dark'>(effectiveTheme);
  const langRef = useRef(lang);
  themeRef.current = effectiveTheme;
  langRef.current = lang;

  const pluginId = tab.pluginId;
  const parsedResolvedUrl = useMemo(
    () => (resolvedTarget.url ? parseSafePluginDrawerUrl(resolvedTarget.url) : null),
    [resolvedTarget.url],
  );
  const hasTrustedInteractiveOrigin = Boolean(
    parsedResolvedUrl &&
      (isTrustedPluginBridgeUrl(parsedResolvedUrl.safeUrl, activeGatewayUrl) ||
        (resolvedTarget.resolvedByPluginUiUrl && isLoopbackHttpUrl(parsedResolvedUrl.safeUrl))),
  );
  const isFirstPartyInteractiveApp = Boolean(
    parsedResolvedUrl &&
      hasTrustedInteractiveOrigin &&
      ((pluginId === 'agy-remote' && parsedResolvedUrl.pathname.startsWith('/plugins/agy-remote/')) ||
        (pluginId === 'coding-workbench' && parsedResolvedUrl.pathname.startsWith('/plugins/coding-workbench/'))),
  );
  const iframeSandbox = isFirstPartyInteractiveApp
    ? 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-storage-access-by-user-activation'
    : 'allow-scripts allow-forms';
  const allowsSameOriginSandbox = iframeSandbox.split(/\s+/).includes('allow-same-origin');
  const isTrustedBridgeTarget = Boolean(
    pluginId &&
      parsedResolvedUrl &&
      !isFirstPartyInteractiveApp &&
      isTrustedPluginBridgeUrl(parsedResolvedUrl.safeUrl, activeGatewayUrl),
  );
  usePluginIframeBridge({
    iframeRef,
    pluginId,
    agentId: selectedAgentId,
    theme: effectiveTheme,
    lang,
    enabled: isTrustedBridgeTarget,
    iframeUrl: parsedResolvedUrl?.safeUrl ?? null,
    hostGatewayUrl: activeGatewayUrl,
  });
  const basePath = getTabBasePath(tab);
  const queryKey = useMemo(() => JSON.stringify(query ?? null), [query]);
  const targetKey = `${pluginId}|${basePath}|${activeGatewayUrl ?? ''}|${machineId ?? ''}|${conversationId ?? ''}|${projectId ?? ''}|${subPath ?? ''}|${queryKey}|${navNonce ?? 0}|${reloadNonce}`;
  const promptRef = useRef<{ prompt?: string; handoffId?: string; nonce?: number }>({});
  promptRef.current = { prompt, handoffId, nonce: promptNonce };

  const resolvePostMessageOrigin = useCallback((): string => {
    if (!allowsSameOriginSandbox) return '*';
    try {
      const target = parsedResolvedUrl?.safeUrl || window.location.href;
      const origin = new URL(target, window.location.href).origin;
      return origin && origin !== 'null' ? origin : '*';
    } catch {
      return window.location.origin && window.location.origin !== 'null'
        ? window.location.origin
        : '*';
    }
  }, [allowsSameOriginSandbox, parsedResolvedUrl]);

  const postPrefillPrompt = useCallback(() => {
    if (!hasTrustedInteractiveOrigin) return;
    const p = promptRef.current;
    if (!p.prompt && !p.handoffId) return;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        {
          type: 'rokbot:prefill-prompt',
          prompt: p.prompt ?? '',
          handoffId: p.handoffId ?? '',
          nonce: p.nonce ?? Date.now(),
        },
        resolvePostMessageOrigin(),
      );
    } catch {
      // ignore cross-origin postMessage restrictions
    }
  }, [hasTrustedInteractiveOrigin, resolvePostMessageOrigin]);

  const loadUrl = useCallback(
    async (force = false) => {
      if (waitForReady) return;
      if (!force && lastLoadedTargetRef.current === targetKey) return;
      lastLoadedTargetRef.current = targetKey;
      const myGen = ++loadGenRef.current;
      setLoading(true);
      setErrorMsg(null);
      const parsedQuery = queryKey !== 'null' ? (JSON.parse(queryKey) as Record<string, string>) : undefined;
      const initialQuery: Record<string, string> = { ...(parsedQuery ?? {}) };
      if (promptRef.current.handoffId) initialQuery.handoffId = promptRef.current.handoffId;
      if (promptRef.current.prompt && promptRef.current.prompt.length <= 1800) {
        initialQuery.prompt = promptRef.current.prompt;
      }
      const hasInitialQuery = Object.keys(initialQuery).length > 0 ? initialQuery : undefined;
      const failClosed = () => {
        setResolvedTarget({ url: '', resolvedByPluginUiUrl: false });
        setLoading(false);
        setErrorMsg(
          bi('无效或不安全的插件地址', 'Invalid or unsafe plugin URL', langRef.current),
        );
      };
      const isFirstPartyPlugin = pluginId === 'agy-remote' || pluginId === 'coding-workbench';
      const applyResolvedTarget = async (rawCandidate: string) => {
        if (loadGenRef.current !== myGen) return;
        const parsedCandidate = parseSafePluginDrawerUrl(rawCandidate);
        if (!parsedCandidate) {
          failClosed();
          return;
        }
        if (isFirstPartyPlugin && !isTrustedPluginBridgeUrl(parsedCandidate.safeUrl, activeGatewayUrl)) {
          failClosed();
          return;
        }
        const target = await resolvePluginPanelTarget(parsedCandidate.safeUrl, {
          hostGatewayUrl: activeGatewayUrl,
          allowOpaqueExternal: !isFirstPartyPlugin,
        });
        if (loadGenRef.current !== myGen) return;
        const parsedResolved = parseSafePluginDrawerUrl(target.url);
        if (!parsedResolved) {
          failClosed();
          return;
        }
        if (
          isFirstPartyPlugin &&
          !target.resolvedByPluginUiUrl &&
          !isTrustedPluginBridgeUrl(parsedResolved.safeUrl, activeGatewayUrl)
        ) {
          failClosed();
          return;
        }
        setResolvedTarget({
          url: parsedResolved.safeUrl,
          resolvedByPluginUiUrl: target.resolvedByPluginUiUrl,
        });
      };
      try {
        const ticketRes = await api.issuePluginUiTicket(pluginId);
        const rawTarget = mergeWorkbenchUiUrl(ticketRes.uiUrl || basePath, {
          pluginId,
          conversationId,
          projectId,
          subPath,
          query: hasInitialQuery,
          theme: themeRef.current,
          lang: langRef.current === 'en' ? 'en' : 'zh',
          machineId,
          ticket: ticketRes.ticket || undefined,
          hostGatewayUrl: activeGatewayUrl,
        });
        await applyResolvedTarget(rawTarget);
      } catch (err) {
        if (loadGenRef.current !== myGen) return;
        if (isUnavailableWorkbenchError(err)) {
          setResolvedTarget({ url: '', resolvedByPluginUiUrl: false });
          setLoading(false);
          setErrorMsg(
            bi(
              '当前 Host 未安装或未启用该插件工作台，无法加载远程页面。',
              'This workbench plugin is not installed or enabled on the current Host.',
              langRef.current,
            ),
          );
          return;
        }
        const rawUrl = mergeWorkbenchUiUrl(basePath, {
          pluginId,
          conversationId,
          projectId,
          subPath,
          query: hasInitialQuery,
          theme: themeRef.current,
          lang: langRef.current === 'en' ? 'en' : 'zh',
          machineId,
          hostGatewayUrl: activeGatewayUrl,
        });
        await applyResolvedTarget(rawUrl);
      }
    },
    [activeGatewayUrl, basePath, conversationId, machineId, pluginId, projectId, queryKey, subPath, targetKey, waitForReady],
  );

  useEffect(() => {
    void loadUrl(false);
  }, [loadUrl]);

  // Live theme + language sync without reloading the iframe
  useEffect(() => {
    try {
      iframeRef.current?.contentWindow?.postMessage(
        {
          type: 'rokbot:theme',
          theme: effectiveTheme,
          lang: lang === 'en' ? 'en' : 'zh',
        },
        resolvePostMessageOrigin(),
      );
    } catch {
      // ignore cross-origin postMessage restrictions
    }
  }, [effectiveTheme, lang, resolvePostMessageOrigin]);

  // Live handoff prompt prefill without reloading a keep-alive iframe
  useEffect(() => {
    if (!prompt && !handoffId) return;
    postPrefillPrompt();
  }, [prompt, handoffId, promptNonce, postPrefillPrompt]);

  return (
    <div
      data-testid={`workbench-pane-${tab.id}`}
      className={`relative w-full h-full ${active ? 'block' : 'hidden'}`}
    >
      {errorMsg ? (
        <div
          data-testid={`workbench-error-${tab.id}`}
          className="absolute inset-0 flex items-center justify-center p-6 bg-[var(--rok-bg-paper)]"
        >
          <div className="max-w-md w-full rounded-[18px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] p-6 text-center space-y-3 shadow-xs">
            <h3 className="text-[15px] font-bold text-[var(--rok-text-primary)]">
              {bi('工作台暂不可用', 'Workbench Unavailable', lang)}
            </h3>
            <p className="text-[12.5px] text-[var(--rok-text-muted)] leading-relaxed">{errorMsg}</p>
            <div className="flex items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => openSettings('plugins')}
                className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold cursor-pointer transition hover:opacity-90"
              >
                {bi('前往插件管理', 'Open Plugins', lang)}
              </button>
              <button
                type="button"
                onClick={() => void loadUrl(true)}
                className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-paper)] text-[var(--rok-text-secondary)] text-[12px] font-medium cursor-pointer transition hover:bg-[var(--rok-bg-surface-2)]"
              >
                {bi('重试', 'Retry', lang)}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <>
          {loading && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-[var(--rok-bg-paper)]/85 pointer-events-none">
              <div className="flex items-center gap-2 text-[13px] text-[var(--rok-text-muted)]">
                <Loader2 className="w-4 h-4 animate-spin text-[var(--rok-blue-accent)]" />
                <span>{bi('正在加载工作台…', 'Loading workbench…', lang)}</span>
              </div>
            </div>
          )}
          {parsedResolvedUrl && (
            <iframe
              ref={iframeRef}
              src={parsedResolvedUrl.safeUrl}
              title={tI18n(tab.title, lang)}
              sandbox={iframeSandbox}
              {...(isFirstPartyInteractiveApp
                ? {
                    allow: 'clipboard-read; clipboard-write; microphone; camera; fullscreen',
                  }
                : {})}
              onLoad={() => {
                setLoading(false);
                try {
                  iframeRef.current?.contentWindow?.postMessage(
                    {
                      type: 'rokbot:theme',
                      theme: effectiveTheme,
                      lang: lang === 'en' ? 'en' : 'zh',
                    },
                    resolvePostMessageOrigin(),
                  );
                  postPrefillPrompt();
                } catch {
                  // ignore
                }
              }}
              className="w-full h-full border-0 bg-[var(--rok-bg-paper)]"
            />
          )}
        </>
      )}
    </div>
  );
};

interface PortsGridPaneProps {
  active: boolean;
  machineId?: string;
  lang: Lang;
  reloadNonce: number;
  onOpenPort: (port: AgyLanPortItem) => void;
}

const WorkbenchPortsGridPane: React.FC<PortsGridPaneProps> = ({
  active,
  machineId,
  lang,
  reloadNonce,
  onOpenPort,
}) => {
  const [ports, setPorts] = useState<AgyLanPortItem[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setLoading(true);
    void api
      .getAgyLanPorts(machineId)
      .then((list) => {
        if (!cancelled) setPorts(list);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, machineId, reloadNonce]);

  return (
    <div
      data-testid="workbench-pane-agy-lan-ports"
      className={`w-full h-full overflow-y-auto p-6 bg-[var(--rok-bg-paper)] ${active ? 'block' : 'hidden'}`}
    >
      <div className="max-w-4xl mx-auto space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-[16px] font-bold text-[var(--rok-text-primary)]">
              {bi('本地开发端口预览', 'Local Dev Port Preview', lang)}
            </h3>
            <p className="text-[12.5px] text-[var(--rok-text-muted)] mt-0.5">
              {bi(
                '通过 RokBot 安全隧道直接访问目标电脑上的本地 Web 服务',
                'Preview local web services on the target machine over the RokBot tunnel',
                lang,
              )}
            </p>
          </div>
          {loading && <Loader2 className="w-4 h-4 animate-spin text-[var(--rok-text-muted)]" />}
        </div>

        {ports.length === 0 ? (
          <div className="rounded-[18px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] p-10 text-center text-[13px] text-[var(--rok-text-muted)]">
            {loading
              ? bi('正在扫描本地端口…', 'Scanning local ports…', lang)
              : bi('暂未检测到运行中的本地 Web 服务', 'No running local web services detected', lang)}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {ports.map((p) => (
              <button
                key={p.port}
                type="button"
                onClick={() => onOpenPort(p)}
                className="p-4 rounded-[16px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] hover:border-[var(--rok-blue-accent)]/50 text-left transition cursor-pointer flex flex-col gap-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[15px] font-bold font-mono text-[var(--rok-text-primary)]">
                    :{p.port}
                  </span>
                  <ExternalLink className="w-3.5 h-3.5 text-[var(--rok-text-muted)]" />
                </div>
                <div className="text-[13px] font-medium text-[var(--rok-text-secondary)] truncate">
                  {p.title || p.process || bi('本地服务', 'Local Service', lang)}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export interface PluginWorkbenchHubProps {
  standaloneTabId?: string;
  initialMachineId?: string;
}

export const PluginWorkbenchHub: React.FC<PluginWorkbenchHubProps> = ({
  standaloneTabId,
  initialMachineId,
}) => {
  const isStandalone = Boolean(standaloneTabId);
  const lang = useSessionStore((s) => s.lang);
  const effectiveTheme = useSessionStore(selectEffectiveTheme);
  const workspaceMode = useUiStore((s) => s.workspaceMode);
  const activeTabId = useUiStore((s) => s.activeWorkbenchTabId);
  const mountedTabs = useUiStore((s) => s.mountedWorkbenchTabs);
  const workbenchParams = useUiStore((s) => s.workbenchParams);
  const openWorkbenchTab = useUiStore((s) => s.openWorkbenchTab);
  const closeWorkbench = useUiStore((s) => s.closeWorkbench);
  const openSettings = useUiStore((s) => s.openSettings);
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const pushToast = useUiStore((s) => s.pushToast);

  const { runtime, loading: runtimeLoading } = usePluginRuntime();
  const [machines, setMachines] = useState<AgyMachineInfo[]>([]);
  const [machinesLoaded, setMachinesLoaded] = useState(false);
  const [selectedMachineId, setSelectedMachineId] = useState<string>('');
  const [wbMachines, setWbMachines] = useState<
    Array<{ machineId: string; label: string; hubOnline: boolean; engines?: { codex?: boolean; claude?: boolean; agy?: boolean; acp?: boolean } }>
  >([]);
  const [selectedWbMachineId, setSelectedWbMachineId] = useState<string>('');
  const lastParamMachineRef = useRef<string | undefined>(undefined);
  const lastWbParamMachineRef = useRef<string | undefined>(undefined);
  const [reloadCounter, setReloadCounter] = useState<Record<string, number>>({});
  const [caffeinateBusy, setCaffeinateBusy] = useState(false);

  const tabs = useMemo(() => {
    const raw = runtime?.workbenchTabs;
    if (!Array.isArray(raw) || raw.length === 0) return [];
    return [...raw].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }, [runtime?.workbenchTabs]);

  const effectiveActiveTabId = useMemo(() => {
    if (standaloneTabId) return standaloneTabId;
    if (activeTabId && tabs.some((t) => t.id === activeTabId)) return activeTabId;
    return tabs[0]?.id ?? '';
  }, [standaloneTabId, activeTabId, tabs]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === effectiveActiveTabId) ?? tabs[0],
    [effectiveActiveTabId, tabs],
  );

  // Snap activeTabId to first available tab if the current tab was disabled/uninstalled
  useEffect(() => {
    if (isStandalone || workspaceMode !== 'workbench') return;
    if (tabs.length === 0) return;
    if (!activeTabId || !tabs.some((t) => t.id === activeTabId)) {
      openWorkbenchTab(tabs[0]!.id);
    }
  }, [isStandalone, activeTabId, openWorkbenchTab, tabs, workspaceMode]);

  const hasAgyTab = useMemo(
    () => standaloneTabId === 'agy-remote' || tabs.some((t) => t.pluginId === 'agy-remote'),
    [standaloneTabId, tabs],
  );
  const hasWbTab = useMemo(
    () => standaloneTabId === 'coding-workbench' || tabs.some((t) => t.pluginId === 'coding-workbench'),
    [standaloneTabId, tabs],
  );

  useEffect(() => {
    if ((!isStandalone && workspaceMode !== 'workbench') || !hasWbTab) {
      if (!hasWbTab) setWbMachines([]);
      return;
    }
    let cancelled = false;
    if (typeof api.listWorkbenchProxyMachines !== 'function') return;
    void api
      .listWorkbenchProxyMachines()
      .then((list) => {
        if (cancelled) return;
        setWbMachines(list);
        const paramMachine = initialMachineId || workbenchParams['coding-workbench']?.machineId;
        if (paramMachine && paramMachine !== lastWbParamMachineRef.current) {
          lastWbParamMachineRef.current = paramMachine;
          setSelectedWbMachineId(paramMachine);
        } else {
          setSelectedWbMachineId((prev) => {
            if (prev && list.some((m) => m.machineId === prev)) return prev;
            if (paramMachine && (list.length === 0 || list.some((m) => m.machineId === paramMachine))) {
              return paramMachine;
            }
            return list[0]?.machineId || '';
          });
        }
      })
      .catch(() => {
        if (!cancelled) setWbMachines([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isStandalone, initialMachineId, hasWbTab, workbenchParams, workspaceMode]);

  useEffect(() => {
    if ((!isStandalone && workspaceMode !== 'workbench') || !hasAgyTab) {
      if (!hasAgyTab) {
        setMachines([]);
        setMachinesLoaded(false);
      }
      return;
    }
    let cancelled = false;
    void api
      .listAgyMachines()
      .then((list) => {
        if (cancelled) return;
        setMachines(list);
        const paramMachine = initialMachineId || workbenchParams[effectiveActiveTabId]?.machineId;
        if (paramMachine && paramMachine !== lastParamMachineRef.current) {
          lastParamMachineRef.current = paramMachine;
          setSelectedMachineId(paramMachine);
        } else {
          setSelectedMachineId((prev) => prev || paramMachine || list[0]?.machineId || '');
        }
      })
      .finally(() => {
        if (!cancelled) setMachinesLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [isStandalone, initialMachineId, effectiveActiveTabId, hasAgyTab, workbenchParams, workspaceMode]);

  const activeMachine = useMemo(
    () => machines.find((m) => m.machineId === selectedMachineId) ?? machines[0] ?? null,
    [machines, selectedMachineId],
  );

  // Sync deep-link / handoff machineId only when it actually changes
  useEffect(() => {
    const pm = workbenchParams[effectiveActiveTabId]?.machineId;
    if (pm && pm !== lastParamMachineRef.current) {
      lastParamMachineRef.current = pm;
      setSelectedMachineId(pm);
    } else if (!pm) {
      lastParamMachineRef.current = undefined;
    }
  }, [effectiveActiveTabId, workbenchParams]);

  // Sync coding-workbench deep-link / handoff machineId when it changes
  useEffect(() => {
    const pm = initialMachineId || workbenchParams['coding-workbench']?.machineId;
    if (pm && pm !== lastWbParamMachineRef.current) {
      lastWbParamMachineRef.current = pm;
      setSelectedWbMachineId(pm);
    } else if (!pm) {
      lastWbParamMachineRef.current = undefined;
    }
  }, [initialMachineId, workbenchParams]);

  const handleToggleCaffeinate = async () => {
    if (caffeinateBusy) return;
    setCaffeinateBusy(true);
    try {
      const next = !(activeMachine?.caffeinate?.enabled ?? false);
      const res = await api.executePluginAction('agy-remote', {
        actionId: 'caffeinate',
        payload: {
          enabled: next,
          ...(activeMachine?.machineId ? { machineId: activeMachine.machineId } : {}),
        },
      });
      const enabled = Boolean((res.data as { enabled?: boolean } | undefined)?.enabled ?? next);
      setMachines((prev) =>
        prev.map((m) =>
          m.machineId === activeMachine?.machineId
            ? { ...m, caffeinate: { ...(m.caffeinate ?? { pid: null, since: null }), enabled } }
            : m,
        ),
      );
      pushToast(
        enabled
          ? bi('已开启防休眠', 'Keep-awake enabled', lang)
          : bi('已关闭防休眠', 'Keep-awake disabled', lang),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('切换防休眠失败', 'Failed to toggle keep-awake', lang), 'danger');
    } finally {
      setCaffeinateBusy(false);
    }
  };

  const handleReloadActive = () => {
    if (!activeTab) return;
    setReloadCounter((prev) => ({ ...prev, [activeTab.id]: (prev[activeTab.id] ?? 0) + 1 }));
  };

  const handleOpenExternal = async () => {
    if (!activeTab || activeTab.renderMode !== 'iframe') return;
    const basePath = getTabBasePath(activeTab);
    const activeParams = workbenchParams[activeTab.id];
    const effectiveMachineId =
      activeTab.pluginId === 'agy-remote'
        ? selectedMachineId || activeParams?.machineId
        : activeTab.pluginId === 'coding-workbench'
          ? selectedWbMachineId || activeParams?.machineId
          : activeParams?.machineId;
    const activeGatewayUrl = useSessionStore.getState().activeAccount?.gatewayUrl ?? null;
    const mergeOpts = {
      pluginId: activeTab.pluginId,
      conversationId: activeParams?.conversationId,
      projectId: activeParams?.projectId,
      subPath: activeParams?.subPath,
      query: activeParams?.query,
      theme: effectiveTheme,
      lang: (lang === 'en' ? 'en' : 'zh') as 'en' | 'zh',
      machineId: effectiveMachineId,
      hostGatewayUrl: activeGatewayUrl,
    };
    await openResolvedPluginUrlExternally(async () => {
      try {
        const ticketRes = await api.issuePluginUiTicket(activeTab.pluginId);
        return mergeWorkbenchUiUrl(ticketRes.uiUrl || basePath, {
          ...mergeOpts,
          ticket: ticketRes.ticket || undefined,
        });
      } catch {
        return mergeWorkbenchUiUrl(basePath, mergeOpts);
      }
    });
  };

  const isVisible = isStandalone || workspaceMode === 'workbench';
  const hasAnyMounted = isStandalone || (mountedTabs.length > 0 && tabs.length > 0) || isVisible;
  if (!hasAnyMounted) return null;

  const mountedSet = new Set(mountedTabs.filter((id) => tabs.some((t) => t.id === id)));
  if (isVisible && effectiveActiveTabId) mountedSet.add(effectiveActiveTabId);

  const showAgyControls = activeTab?.pluginId === 'agy-remote' || standaloneTabId === 'agy-remote';
  const showWbControls = activeTab?.pluginId === 'coding-workbench' || standaloneTabId === 'coding-workbench';
  const fallbackCodingStandalone =
    standaloneTabId === 'coding-workbench' && !tabs.some((t) => t.id === 'coding-workbench');
  const fallbackAgyStandalone =
    standaloneTabId === 'agy-remote' && !tabs.some((t) => t.id === 'agy-remote');
  const desktopPopoutFn = getDesktopBridge()?.window?.openWorkbenchPopout;
  const headerPaddingClass = `${!isStandalone && sidebarCollapsed && isMacDesktopFrameless() ? 'pl-[78px]' : 'pl-3'} ${
    !isStandalone && isWindowsDesktopOverlay() ? 'pr-[152px]' : 'pr-3'
  }`;

  return (
    <div
      data-testid="plugin-workbench-hub"
      aria-hidden={!isVisible || undefined}
      className={`flex-1 min-w-0 h-full flex flex-col bg-[var(--rok-bg-paper)] ${
        isVisible ? 'flex' : 'hidden'
      }`}
    >
      {/* Persistent workbench header */}
      {!isStandalone && (
      <header
        data-testid="workbench-header"
        className={`rok-titlebar-drag h-12 ${headerPaddingClass} border-b border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]/90 flex items-center justify-between gap-2 shrink-0`}
      >
        <div className="rok-titlebar-no-drag flex items-center gap-1 min-w-0 overflow-x-auto no-scrollbar">
          {tabs.map((tab) => {
            const active = tab.id === effectiveActiveTabId;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`workbench-tab-${tab.id}`}
                onClick={() => openWorkbenchTab(tab.id)}
                className={`h-8 px-3 rounded-full text-[12.5px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition shrink-0 ${
                  active
                    ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] shadow-xs'
                    : 'text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)] hover:text-[var(--rok-text-primary)]'
                }`}
              >
                {renderTabIcon(tab.icon)}
                <span>{tI18n(tab.title, lang)}</span>
              </button>
            );
          })}
        </div>

        <div className="rok-titlebar-no-drag flex items-center gap-1.5 shrink-0">
          {showAgyControls && machines.length > 0 && (
            <RokBotSelect
              size="pill"
              testId="workbench-machine-select"
              value={selectedMachineId || machines[0]?.machineId || ''}
              options={machines.map((m) => ({
                value: m.machineId,
                label: `${m.hubOnline ? '● ' : '○ '}${m.label}`,
              }))}
              onChange={(val) => setSelectedMachineId(val)}
            />
          )}
          {showWbControls && wbMachines.length > 0 && (
            <RokBotSelect
              size="pill"
              testId="workbench-codex-machine-select"
              value={selectedWbMachineId || wbMachines[0]?.machineId || ''}
              options={wbMachines.map((m) => ({
                value: m.machineId,
                label: `${m.hubOnline ? '● ' : '○ '}${m.label}`,
              }))}
              onChange={(val) => setSelectedWbMachineId(val)}
            />
          )}
          {showAgyControls && (
            <button
              type="button"
              data-testid="workbench-caffeinate-btn"
              disabled={caffeinateBusy}
              onClick={() => void handleToggleCaffeinate()}
              title={bi('防休眠', 'Keep awake', lang)}
              className={`h-8 px-2.5 rounded-full border text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer transition ${
                activeMachine?.caffeinate?.enabled
                  ? 'border-amber-500/40 bg-amber-500/12 text-amber-600 dark:text-amber-400'
                  : 'border-[var(--rok-border)] bg-[var(--rok-bg-paper)] text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]'
              }`}
            >
              <Coffee className="w-3.5 h-3.5" />
              <span className="hidden md:inline">{bi('防休眠', 'Awake', lang)}</span>
            </button>
          )}
          {(showAgyControls || showWbControls) && (
            <button
              type="button"
              data-testid="workbench-mcp-bridge-btn"
              onClick={() => openSettings('mcp-bridge')}
              title={bi('配置 MCP 与编程工具联结', 'Configure MCP & Coding Bridge', lang)}
              className="h-8 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-paper)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-medium inline-flex items-center gap-1 text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer transition"
            >
              <Terminal className="w-3.5 h-3.5" />
              <span className="hidden md:inline">MCP</span>
            </button>
          )}
          {activeTab && (
            <button
              type="button"
              data-testid="workbench-reload-btn"
              onClick={handleReloadActive}
              aria-label={bi('刷新', 'Reload', lang)}
              title={bi('刷新', 'Reload', lang)}
              className="w-8 h-8 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-paper)] hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer transition"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          )}
          {activeTab?.renderMode === 'iframe' && (
            <button
              type="button"
              data-testid="workbench-external-btn"
              onClick={() => void handleOpenExternal()}
              aria-label={bi('在浏览器打开', 'Open externally', lang)}
              title={bi('在浏览器打开', 'Open externally', lang)}
              className="w-8 h-8 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-paper)] hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer transition"
            >
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
          )}
          {activeTab && desktopPopoutFn && (
            <button
              type="button"
              data-testid="workbench-popout-btn"
              onClick={() => {
                const activeParams = workbenchParams[activeTab.id];
                const popoutMachineId =
                  activeTab.pluginId === 'agy-remote'
                    ? selectedMachineId || activeParams?.machineId
                    : activeTab.pluginId === 'coding-workbench'
                      ? selectedWbMachineId || activeParams?.machineId
                      : activeParams?.machineId;
                void desktopPopoutFn(activeTab.id, {
                  title: tI18n(activeTab.title, lang),
                  alwaysOnTop: true,
                  machineId: popoutMachineId || undefined,
                }).then((ok) => {
                  if (ok) closeWorkbench();
                });
              }}
              aria-label={bi('弹出为桌面悬浮窗', 'Detach as floating window', lang)}
              title={bi('弹出为桌面悬浮窗（脱离 RokBot 置顶使用）', 'Detach as floating window', lang)}
              className="h-8 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-paper)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-medium inline-flex items-center gap-1 text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer transition"
            >
              <PictureInPicture2 className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{bi('悬浮窗', 'Float', lang)}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="workbench-close-btn"
            onClick={closeWorkbench}
            aria-label={bi('返回聊天', 'Back to chat', lang)}
            title={bi('返回聊天', 'Back to chat', lang)}
            className="h-8 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-paper)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-medium inline-flex items-center gap-1 text-[var(--rok-text-secondary)] cursor-pointer transition"
          >
            <X className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{bi('聊天', 'Chat', lang)}</span>
          </button>
        </div>
      </header>
      )}

      {/* Keep-alive tab content */}
      <div className="flex-1 min-h-0 relative overflow-hidden">
        {fallbackCodingStandalone && (
          <WorkbenchIframePane
            tab={{
              id: 'coding-workbench',
              pluginId: 'coding-workbench',
              title: { zh: 'Codex / Claude 工作台', en: 'Coding Workbench' },
              icon: 'terminal',
              renderMode: 'iframe',
              uiPath: '/plugins/coding-workbench/',
              entryUrl: '/plugins/coding-workbench/',
              order: 20,
            }}
            active={true}
            machineId={selectedWbMachineId || initialMachineId}
            effectiveTheme={effectiveTheme}
            lang={lang}
            reloadNonce={reloadCounter['coding-workbench'] ?? 0}
          />
        )}
        {fallbackAgyStandalone && (
          <WorkbenchIframePane
            tab={{
              id: 'agy-remote',
              pluginId: 'agy-remote',
              title: { zh: 'Antigravity 远程', en: 'Antigravity Remote' },
              icon: 'globe',
              renderMode: 'iframe',
              uiPath: '/plugins/agy-remote/',
              order: 10,
            }}
            active={true}
            machineId={selectedMachineId || initialMachineId}
            effectiveTheme={effectiveTheme}
            lang={lang}
            reloadNonce={reloadCounter['agy-remote'] ?? 0}
          />
        )}
        {tabs.length === 0 && isVisible && !fallbackCodingStandalone && !fallbackAgyStandalone && (
          <div
            data-testid="workbench-empty-state"
            className="w-full h-full flex items-center justify-center p-6 bg-[var(--rok-bg-paper)]"
          >
            {runtimeLoading ? (
              <div className="flex items-center gap-2 text-[13px] text-[var(--rok-text-muted)]">
                <Loader2 className="w-4 h-4 animate-spin text-[var(--rok-blue-accent)]" />
                <span>{bi('正在加载工作台插件…', 'Loading workbench plugins…', lang)}</span>
              </div>
            ) : (
              <div className="max-w-md w-full rounded-[18px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] p-6 text-center space-y-3 shadow-xs">
                <h3 className="text-[15px] font-bold text-[var(--rok-text-primary)]">
                  {bi('尚未安装或启用工作台插件', 'No Workbench Plugins Installed', lang)}
                </h3>
                <p className="text-[12.5px] text-[var(--rok-text-muted)] leading-relaxed">
                  {bi(
                    '前往插件市场安装并启用 Antigravity 远程或编码工作台插件后，入口会自动出现在这里。',
                    'Install and enable Antigravity Remote or Coding Workbench from the plugin marketplace to show tabs here.',
                    lang,
                  )}
                </p>
                <div className="flex items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    data-testid="workbench-empty-open-marketplace-btn"
                    onClick={() => openSettings('plugins')}
                    className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold cursor-pointer transition hover:opacity-90"
                  >
                    {bi('前往插件市场', 'Open Marketplace', lang)}
                  </button>
                  <button
                    type="button"
                    onClick={closeWorkbench}
                    className="h-8 px-3.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-paper)] text-[var(--rok-text-secondary)] text-[12px] font-medium cursor-pointer transition hover:bg-[var(--rok-bg-surface-2)]"
                  >
                    {bi('返回聊天', 'Back to Chat', lang)}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        {tabs.map((tab) => {
          if (!mountedSet.has(tab.id)) return null;
          const active = isVisible && tab.id === effectiveActiveTabId;
          const params = workbenchParams[tab.id];
          const nonce = reloadCounter[tab.id] ?? 0;

          if (tab.renderMode === 'ports-grid') {
            return (
              <WorkbenchPortsGridPane
                key={tab.id}
                active={active}
                machineId={selectedMachineId || params?.machineId}
                lang={lang}
                reloadNonce={nonce}
                onOpenPort={(p) => {
                  const lanPath = p.url?.startsWith('/__lan/') ? p.url : `/__lan/127.0.0.1:${p.port}/`;
                  const targetMachine = selectedMachineId || params?.machineId;
                  void openResolvedPluginUrlExternally(async () => {
                    let ticket: string | undefined;
                    try {
                      const ticketRes = await api.issuePluginUiTicket('agy-remote');
                      ticket = ticketRes.ticket || undefined;
                    } catch {
                      ticket = undefined;
                    }
                    const qs = new URLSearchParams();
                    if (targetMachine) qs.set('machine', targetMachine);
                    if (ticket) qs.set('ticket', ticket);
                    const suffix = qs.toString();
                    return `/plugins/agy-remote${lanPath}${suffix ? `${lanPath.includes('?') ? '&' : '?'}${suffix}` : ''}`;
                  });
                }}
              />
            );
          }

          const isAgyPlugin = tab.pluginId === 'agy-remote';
          const isWbPlugin = tab.pluginId === 'coding-workbench';
          const effectiveMachine = isAgyPlugin
            ? selectedMachineId || params?.machineId
            : isWbPlugin
              ? selectedWbMachineId || params?.machineId
              : params?.machineId;
          return (
            <WorkbenchIframePane
              key={tab.id}
              tab={tab}
              active={active}
              waitForReady={isAgyPlugin && !machinesLoaded && !effectiveMachine}
              machineId={effectiveMachine}
              conversationId={params?.conversationId}
              projectId={params?.projectId}
              subPath={params?.subPath}
              query={params?.query}
              navNonce={params?.navNonce}
              prompt={params?.prompt}
              handoffId={params?.handoffId}
              promptNonce={params?.promptNonce}
              effectiveTheme={effectiveTheme}
              lang={lang}
              reloadNonce={nonce}
            />
          );
        })}
      </div>
    </div>
  );
};
