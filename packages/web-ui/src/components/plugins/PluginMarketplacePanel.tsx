import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import {
  Blocks,
  Cpu,
  ExternalLink,
  KeyRound,
  Link2,
  Loader2,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings2,
  Sparkles,
  Trash2,
  Unlink,
} from 'lucide-react';
import type { ConnectorAccount, InstalledConnector } from '@rokbot/protocol';
import { bi, type Lang } from '@/lib/i18n';
import { isAdminAccount } from '@/lib/permissions';
import { launchOAuthPopupFlow } from '@/lib/oauth-flow';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import {
  api,
  type I18nText,
  type InstalledPluginRecord,
  type MarketplacePluginItem,
} from '@/transport';
import { Modal } from '@/components/common/Modal';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';
import { SegmentedTabs } from '@/components/common/SegmentedTabs';
import { ConnectorIconTile } from '@/components/workspace/ConnectorIconTile';
import { PluginSlotRenderer, resolvePluginPanelUrl } from './PluginSlotRenderer';

const PLUGIN_CATEGORIES: Array<{ id: string; zh: string; en: string }> = [
  { id: 'all', zh: '全部', en: 'All' },
  { id: 'ui', zh: '界面美化', en: 'UI & Theme' },
  { id: 'productivity', zh: '效率工具', en: 'Productivity' },
  { id: 'development', zh: '研发指标', en: 'Development' },
  { id: 'automation', zh: '自动化', en: 'Automation' },
  { id: 'ai', zh: 'AI 增强', en: 'AI' },
];

const HIDDEN_PLUGIN_IDS = new Set([
  'hello-world',
  'workspace-notes',
  'quick-translate',
  'ui-aurora-theme',
  'prompt-studio',
  'workspace-metrics',
]);

const WORKBENCH_DISPLAY_OVERRIDE = {
  name: { zh: '编码工作台', en: 'Coding Workbench' },
  description: {
    zh: '在本机并行驱动 Codex、Claude Code、Antigravity 编码会话：Git Worktree 隔离、实时流式输出、命令/文件改动审批、行级 Diff 与内置终端，可在手机端接力。',
    en: 'Run local Codex, Claude Code, and Antigravity coding sessions in parallel with Git Worktree isolation, live streaming, command/file approvals, inline diff review, built-in terminal, and mobile handoff.',
  },
};

function applyPluginDisplayOverride<T extends { id: string; name?: I18nText | string; description?: I18nText | string }>(
  item: T,
): T {
  if (item.id === 'coding-agents') {
    return { ...item, ...WORKBENCH_DISPLAY_OVERRIDE };
  }
  return item;
}

function labelOf(v: I18nText | string | undefined, lang: Lang): string {
  if (!v) return '';
  if (typeof v === 'string') return v;
  return bi(v.zh || v.en, v.en || v.zh, lang);
}

export const PluginMarketplacePanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const isAdmin = isAdminAccount(activeAccount);
  const appearance = useSessionStore((s) => s.appearance);
  const pushToast = useUiStore((s) => s.pushToast);
  const setPluginStudioOpen = useUiStore((s) => s.setPluginStudioOpen);
  const bumpPluginRuntimeRevision = useUiStore((s) => s.bumpPluginRuntimeRevision);
  const pluginRuntimeRevision = useUiStore((s) => s.pluginRuntimeRevision);
  const setPluginDrawer = useUiStore((s) => s.setPluginDrawer);
  const openSettings = useUiStore((s) => s.openSettings);
  const cuaStatus = useUiStore((s) => s.cuaStatus);

  const [viewMode, setViewMode] = useState<'discover' | 'yours'>('discover');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [marketItems, setMarketItems] = useState<MarketplacePluginItem[]>([]);
  const [installedRecords, setInstalledRecords] = useState<InstalledPluginRecord[]>([]);
  const [connectors, setConnectors] = useState<InstalledConnector[]>([]);
  const [oauthAccounts, setOauthAccounts] = useState<ConnectorAccount[]>([]);
  const [configOpenId, setConfigOpenId] = useState<string | null>(null);
  const [configDraft, setConfigDraft] = useState<Record<string, unknown>>({});
  const [configErrors, setConfigErrors] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'install' | 'connect' | 'disconnect' | 'uninstall' | 'toggle' | 'config' | 'reload' | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<{ id: string; title: string } | null>(null);
  const [manualOAuthTarget, setManualOAuthTarget] = useState<{
    connectorId: string;
    name: string;
    reason: string;
  } | null>(null);
  const [manualOAuthToken, setManualOAuthToken] = useState('');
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

  const load = useCallback(() => {
    void Promise.all([
      api.getPluginMarketplace(query, category).catch(() => ({ items: [] as MarketplacePluginItem[] })),
      api.listPlugins().catch(() => ({ machines: [] })),
    ]).then(([mktRes, listRes]) => {
      const mergedById = new Map<string, InstalledPluginRecord & { machineId?: string }>();
      for (const machine of listRes.machines ?? []) {
        const machineId = typeof machine.machineId === 'string' && machine.machineId ? machine.machineId : undefined;
        for (const rawPlugin of machine.plugins ?? []) {
          const p = rawPlugin as unknown as InstalledPluginRecord;
          if (!p?.id || String(p.id).startsWith('mcp-') || p.id === 'cua-driver' || HIDDEN_PLUGIN_IDS.has(p.id)) {
            continue;
          }
          const existing = mergedById.get(p.id);
          // Prefer an enabled instance across multiple connected machines.
          if (!existing || (!existing.enabled && p.enabled)) {
            mergedById.set(p.id, applyPluginDisplayOverride({ ...p, ...(machineId ? { machineId } : {}) }));
          }
        }
      }
      const recs = Array.from(mergedById.values());
      setInstalledRecords(recs);

      const items: MarketplacePluginItem[] = (mktRes.items ?? [])
        .filter((it) => !String(it.id).startsWith('mcp-') && !HIDDEN_PLUGIN_IDS.has(it.id))
        .map((it) => {
          const rec = mergedById.get(it.id);
          const overridden = applyPluginDisplayOverride(it);
          const installed = Boolean(overridden.installed || rec);
          const enabled = rec
            ? Boolean(rec.enabled)
            : typeof overridden.enabled === 'boolean'
              ? overridden.enabled
              : installed;
          return { ...overridden, installed, enabled };
        });

      const seenIds = new Set(items.map((it) => it.id));
      for (const rec of recs) {
        if (seenIds.has(rec.id)) continue;
        const rawRec = rec as unknown as Record<string, unknown>;
        const rawName = rawRec.nameI18n ?? rec.name ?? rec.id;
        const nameI18n: I18nText =
          typeof rawName === 'string' ? { zh: rawName, en: rawName } : (rawName as I18nText);
        const rawDesc = rawRec.description ?? '';
        const descI18n: I18nText =
          typeof rawDesc === 'string' ? { zh: rawDesc, en: rawDesc } : (rawDesc as I18nText);
        items.push(
          applyPluginDisplayOverride({
            id: rec.id,
            name: nameI18n,
            description: descI18n,
            version: typeof rec.version === 'string' && rec.version ? rec.version : '1.0.0',
            author: typeof rawRec.author === 'string' ? rawRec.author : 'Community',
            icon: typeof rawRec.icon === 'string' ? rawRec.icon : 'puzzle',
            category: typeof rec.category === 'string' && rec.category ? rec.category : 'development',
            builtin: false,
            installed: true,
            enabled: Boolean(rec.enabled),
            hasUi: Boolean(rec.hasUi || rawRec.ui),
            permissions: [],
            config: rec.config ?? {},
            configSchema: [],
            tools: [],
            slashCommands: [],
            slots: [],
          } as MarketplacePluginItem),
        );
      }
      setMarketItems(items);
    });

    void api
      .listConnectors()
      .then((list) => setConnectors(Array.isArray(list) ? list : []))
      .catch(() => setConnectors([]));

    void api
      .listConnectorAccounts()
      .then((accts) => setOauthAccounts(Array.isArray(accts) ? accts : []))
      .catch(() => setOauthAccounts([]));
  }, [category, query]);

  useEffect(() => {
    load();
  }, [load, pluginRuntimeRevision]);

  const installedById = new Map(installedRecords.map((r) => [r.id, r]));

  const handleInstall = async (pluginId: string) => {
    if (inFlightRef.current.has(pluginId)) return;
    inFlightRef.current.add(pluginId);
    setBusyId(pluginId);
    setBusyAction('install');
    try {
      await api.installPlugin(pluginId);
      bumpPluginRuntimeRevision();
      load();
      pushDedupedToast(bi('插件已安装并启用', 'Plugin installed & enabled', lang), 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/Plugin SDK loader is unavailable|Unsupported __host__ plugin command/i.test(msg)) {
        if (pluginId === 'agy-remote') {
          try {
            await api.togglePlugin('agy-remote', true);
            bumpPluginRuntimeRevision();
            load();
            pushDedupedToast(bi('已启用反重力远程插件', 'Antigravity Remote plugin enabled', lang), 'success');
            return;
          } catch {
            // fall through to clear compatibility toast
          }
        }
        pushDedupedToast(
          bi(
            '当前连接的旧版 Host 或远程桌面未内置 Plugin SDK 加载器，请升级桌面端或切换到新版 Host 后再安装插件。',
            'The connected legacy Host or remote desktop does not include the Plugin SDK loader. Please upgrade the desktop app or switch to the new Host to install plugins.',
            lang,
          ),
          'danger',
        );
        return;
      }
      pushDedupedToast(msg || bi('安装失败', 'Install failed', lang), 'danger');
    } finally {
      inFlightRef.current.delete(pluginId);
      setBusyId(null);
      setBusyAction(null);
    }
  };

  const handleToggle = async (pluginId: string, enabled: boolean) => {
    if (inFlightRef.current.has(pluginId)) return;
    inFlightRef.current.add(pluginId);
    setBusyId(pluginId);
    setBusyAction('toggle');
    try {
      const rec = installedById.get(pluginId) as (InstalledPluginRecord & { machineId?: string }) | undefined;
      await api.togglePlugin(pluginId, enabled, rec?.machineId);
      bumpPluginRuntimeRevision();
      load();
      pushDedupedToast(
        enabled ? bi('插件已启用', 'Plugin enabled', lang) : bi('插件已停用', 'Plugin disabled', lang),
        'info',
      );
    } catch (err) {
      pushDedupedToast(err instanceof Error ? err.message : bi('切换失败', 'Toggle failed', lang), 'danger');
    } finally {
      inFlightRef.current.delete(pluginId);
      setBusyId(null);
      setBusyAction(null);
    }
  };

  const handleUninstall = async (pluginId: string) => {
    if (inFlightRef.current.has(pluginId)) return;
    inFlightRef.current.add(pluginId);
    setBusyId(pluginId);
    setBusyAction('uninstall');
    try {
      await api.uninstallPlugin(pluginId);
      bumpPluginRuntimeRevision();
      if (configOpenId === pluginId) setConfigOpenId(null);
      setUninstallTarget(null);
      load();
      pushDedupedToast(bi('插件已卸载', 'Plugin uninstalled', lang), 'info');
    } catch (err) {
      pushDedupedToast(err instanceof Error ? err.message : bi('卸载失败', 'Uninstall failed', lang), 'danger');
    } finally {
      inFlightRef.current.delete(pluginId);
      setBusyId(null);
      setBusyAction(null);
    }
  };

  const handleConnectOAuth = async (connectorId: string, name: string) => {
    if (inFlightRef.current.has(connectorId)) return;
    inFlightRef.current.add(connectorId);
    setBusyId(connectorId);
    setBusyAction('connect');
    try {
      let authUrl: string | undefined;
      let state: string | undefined;
      try {
        const beginRes = await api.beginConnectorOAuth(connectorId, {
          label: `${name} Account`,
          returnTo: 'client',
        });
        authUrl = beginRes?.authorizeUrl || beginRes?.authUrl || beginRes?.url;
        state = beginRes?.state;
        if (!authUrl && beginRes?.account) {
          load();
          pushDedupedToast(bi(`已授权连接 ${name}`, `Connected ${name}`, lang), 'success');
          return;
        }
      } catch {
        // Host does not expose /authorize; fall back to manual token dialog
      }

      if (authUrl) {
        const popupRes = await launchOAuthPopupFlow(authUrl, state);
        if (popupRes.status === 'completed') {
          if (!popupRes.payload?.accountId && popupRes.payload?.code) {
            await api.connectConnectorAccount(connectorId, {
              label: `${name} Account`,
              code: popupRes.payload.code,
              ...(popupRes.payload?.state ? { state: popupRes.payload.state } : {}),
              ...(popupRes.payload?.rawUrl ? { callbackUrl: popupRes.payload.rawUrl } : {}),
            });
          }
          load();
          pushDedupedToast(bi(`已授权连接 ${name}`, `Connected ${name}`, lang), 'success');
          return;
        }
        if (popupRes.status === 'blocked') {
          setManualOAuthTarget({
            connectorId,
            name,
            reason: bi('弹窗被拦截，请手动输入授权码或令牌完成连接。', 'Popup blocked. Enter an authorization code or token to connect manually.', lang),
          });
          return;
        }
        if (popupRes.status === 'error') {
          pushDedupedToast(popupRes.error || bi('授权失败', 'Authorization failed', lang), 'danger');
          return;
        }
        return;
      }

      setManualOAuthTarget({
        connectorId,
        name,
        reason: bi('该 Host 未提供 OAuth 跳转地址，可手动填写令牌完成连接。', 'Host did not provide an OAuth URL. Enter a token manually to connect.', lang),
      });
    } finally {
      inFlightRef.current.delete(connectorId);
      setBusyId(null);
      setBusyAction(null);
    }
  };

  const handleDisconnectOAuth = async (connectorId: string, accountId: string) => {
    const key = `${connectorId}:${accountId}`;
    if (inFlightRef.current.has(key)) return;
    inFlightRef.current.add(key);
    setBusyId(accountId);
    setBusyAction('disconnect');
    try {
      await api.deleteConnectorAccount(connectorId, accountId);
      load();
      pushDedupedToast(bi('已断开授权账号', 'Account disconnected', lang), 'info');
    } catch (err) {
      pushDedupedToast(err instanceof Error ? err.message : bi('断开失败', 'Disconnect failed', lang), 'danger');
    } finally {
      inFlightRef.current.delete(key);
      setBusyId(null);
      setBusyAction(null);
    }
  };

  const handleManualOAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualOAuthTarget) return;
    const { connectorId, name } = manualOAuthTarget;
    setBusyId(connectorId);
    setBusyAction('connect');
    try {
      await api.connectConnectorAccount(connectorId, {
        label: `${name} Account`,
        ...(manualOAuthToken.trim()
          ? { token: manualOAuthToken.trim(), accessToken: manualOAuthToken.trim() }
          : { mode: 'manual' }),
      });
      setManualOAuthTarget(null);
      setManualOAuthToken('');
      load();
      pushDedupedToast(bi(`已授权连接 ${name}`, `Connected ${name}`, lang), 'success');
    } catch (err) {
      pushDedupedToast(err instanceof Error ? err.message : bi('连接失败', 'Connect failed', lang), 'danger');
    } finally {
      setBusyId(null);
      setBusyAction(null);
    }
  };

  const validatePluginConfig = (
    schema: NonNullable<MarketplacePluginItem['configSchema']>,
    draft: Record<string, unknown>,
  ): Record<string, string> => {
    const errors: Record<string, string> = {};
    for (const field of schema) {
      const fExt = field as typeof field & { required?: boolean };
      const rawVal = draft[field.key] ?? field.defaultValue ?? '';
      const strVal = typeof rawVal === 'string' ? rawVal.trim() : String(rawVal ?? '').trim();
      if (fExt.required && !strVal) {
        errors[field.key] = bi('此项为必填', 'This field is required', lang);
        continue;
      }
      const keyLower = field.key.toLowerCase();
      if (
        field.type === 'string' &&
        strVal &&
        (keyLower.includes('url') || keyLower.includes('endpoint'))
      ) {
        try {
          const parsed = new URL(strVal);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            errors[field.key] = bi('请输入有效的 HTTP/HTTPS 地址', 'Enter a valid http:// or https:// URL', lang);
          }
        } catch {
          errors[field.key] = bi('请输入有效的 HTTP/HTTPS 地址', 'Enter a valid http:// or https:// URL', lang);
        }
      }
    }
    return errors;
  };

  const handleReload = async (pluginId: string) => {
    if (inFlightRef.current.has(pluginId)) return;
    inFlightRef.current.add(pluginId);
    setBusyId(pluginId);
    try {
      await api.reloadPlugin(pluginId);
      bumpPluginRuntimeRevision();
      load();
      pushDedupedToast(bi('插件已热重载', 'Plugin reloaded', lang), 'success');
    } catch (err) {
      pushDedupedToast(err instanceof Error ? err.message : bi('重载失败', 'Reload failed', lang), 'danger');
    } finally {
      inFlightRef.current.delete(pluginId);
      setBusyId(null);
    }
  };

  const handleUpgrade = async (pluginId: string, registryUrl?: string) => {
    if (inFlightRef.current.has(pluginId)) return;
    inFlightRef.current.add(pluginId);
    setBusyId(pluginId);
    setBusyAction('install');
    try {
      await api.upgradePlugin({ pluginId, ...(registryUrl ? { registryUrl } : {}) });
      bumpPluginRuntimeRevision();
      load();
      pushDedupedToast(bi('插件已热升级', 'Plugin updated', lang), 'success');
    } catch (err) {
      pushDedupedToast(err instanceof Error ? err.message : bi('升级失败', 'Update failed', lang), 'danger');
    } finally {
      inFlightRef.current.delete(pluginId);
      setBusyId(null);
      setBusyAction(null);
    }
  };

  const handleSaveConfig = async (pluginId: string) => {
    const targetPlugin = marketItems.find((m) => m.id === pluginId);
    const schema = targetPlugin?.configSchema ?? [];
    const errors = validatePluginConfig(schema, configDraft);
    if (Object.keys(errors).length > 0) {
      setConfigErrors(errors);
      pushDedupedToast(bi('请先修正配置项错误', 'Please fix validation errors', lang), 'warning');
      return;
    }
    setConfigErrors({});
    if (inFlightRef.current.has(pluginId)) return;
    inFlightRef.current.add(pluginId);
    setBusyId(pluginId);
    setBusyAction('config');
    try {
      const normalizedDraft: Record<string, unknown> = { ...configDraft };
      for (const field of schema) {
        if (field.type === 'number' && normalizedDraft[field.key] !== undefined && normalizedDraft[field.key] !== '') {
          const n = Number(normalizedDraft[field.key]);
          if (Number.isFinite(n)) normalizedDraft[field.key] = n;
        }
      }
      await api.updatePluginConfig(pluginId, normalizedDraft);
      bumpPluginRuntimeRevision();
      load();
      setConfigOpenId(null);
      pushDedupedToast(bi('插件配置已应用', 'Plugin configuration applied', lang), 'success');
    } catch (err) {
      pushDedupedToast(err instanceof Error ? err.message : bi('保存失败', 'Save failed', lang), 'danger');
    } finally {
      inFlightRef.current.delete(pluginId);
      setBusyId(null);
      setBusyAction(null);
    }
  };

  const handleOpenUiPanel = async (pluginId: string, title: string) => {
    if (pluginId === 'agy-remote' || pluginId === 'coding-workbench' || pluginId === 'coding-agents') {
      const ui = useUiStore.getState();
      ui.closeConnectors();
      ui.closeSettings();
      ui.openWorkbenchTab(pluginId === 'coding-agents' ? 'coding-workbench' : pluginId);
      return;
    }
    const themeParam = appearance === 'dark' ? 'dark' : 'light';
    try {
      const ticketRes = await api.issuePluginUiTicket(pluginId);
      const rawUrl =
        ticketRes.uiUrl ||
        (pluginId === 'agy-remote'
          ? `/plugins/agy-remote/?ticket=${encodeURIComponent(ticketRes.ticket)}&theme=${themeParam}`
          : `/plugin-ui/${encodeURIComponent(pluginId)}/?ticket=${encodeURIComponent(ticketRes.ticket)}&theme=${themeParam}`);
      setPluginDrawer({
        pluginId,
        title,
        url: await resolvePluginPanelUrl(rawUrl),
      });
    } catch {
      const rawFallback =
        pluginId === 'agy-remote'
          ? '/plugins/agy-remote/'
          : `/local/plugins/${encodeURIComponent(pluginId)}/ui`;
      setPluginDrawer({ pluginId, title, url: await resolvePluginPanelUrl(rawFallback) });
    }
  };

  // Custom plugins installed that aren't in marketItems
  const customOnly = installedRecords.filter((rec) => !marketItems.some((m) => m.id === rec.id));
  const installedCatalogPlugins = installedRecords.filter((rec) =>
    marketItems.some((m) => m.id === rec.id),
  );
  const oauthConnectors = connectors.filter((c) => c.kind === 'oauth' || c.kind === 'app');
  const mcpConnectors = connectors.filter(
    (c) => c.kind !== 'oauth' && c.kind !== 'app' && c.id !== 'cua-driver',
  );

  return (
    <div data-testid="plugin-marketplace-panel" className="space-y-4">
      {/* Header & Studio CTA */}
      <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[14px] font-semibold flex items-center gap-2">
              <Blocks className="w-4 h-4 text-[var(--rok-text-primary)]" />
              <span>{bi('插件扩展与 UI 引擎', 'Unified Plugin Platform', lang)}</span>
            </div>
            <p className="text-[12px] text-[var(--rok-text-muted)] mt-0.5">
              {bi(
                '支持实时主题变量、声明式 UI 插槽、斜杠命令与自定义插件清单。MCP 与 OAuth 请在左侧「连接应用」中管理。',
                'Live CSS theme tokens, declarative UI slots, slash commands & custom manifests. Manage MCP/OAuth in Connected Apps.',
                lang,
              )}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <SegmentedTabs
              testId="plugins-view-tabs"
              size="sm"
              value={viewMode}
              onChange={setViewMode}
              ariaLabel={bi('插件视图切换', 'Plugins View', lang)}
              items={[
                { id: 'discover', label: bi('发现', 'Discover', lang), testId: 'plugins-tab-discover' },
                { id: 'yours', label: bi('我的', 'Yours', lang), testId: 'plugins-tab-yours' },
              ]}
            />
            <button
              type="button"
              data-testid="open-plugin-studio-btn"
              onClick={() => setPluginStudioOpen(true)}
              className="h-7 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer shrink-0 transition"
            >
              <Plus className="w-3 h-3" />
              <span>{bi('新建', 'New', lang)}</span>
            </button>
          </div>
        </div>

        {viewMode === 'discover' && (
          <div className="space-y-2">
            <div className="relative w-full">
              <Search className="w-3.5 h-3.5 text-[var(--rok-text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                data-testid="plugin-marketplace-search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={bi('搜索官方与自定义插件…', 'Search plugins…', lang)}
                className="w-full h-9 pl-8 pr-3 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-primary)] placeholder:text-[var(--rok-text-muted)] text-xs outline-none"
              />
            </div>
            <div className="flex items-center gap-1 overflow-x-auto rok-no-scrollbar">
              {PLUGIN_CATEGORIES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  data-testid={`plugin-cat-${c.id}`}
                  onClick={() => setCategory(c.id)}
                  className={`h-8 px-3 rounded-full text-[11.5px] font-semibold shrink-0 cursor-pointer transition ${
                    category === c.id
                      ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                      : 'bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-secondary)]'
                  }`}
                >
                  {bi(c.zh, c.en, lang)}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Active Settings Panel Plugin Slots */}
      <PluginSlotRenderer slot="settings.panel" />

      {/* Unified 5-Section "Yours" View */}
      {viewMode === 'yours' && (
        <div data-testid="plugins-yours-view" className="space-y-3">
          {/* Section 1: Connected OAuth Apps */}
          <section
            data-testid="yours-section-oauth"
            className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-2.5"
          >
            <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)] flex items-center gap-1.5">
              <KeyRound className="w-3.5 h-3.5 text-[var(--rok-text-primary)]" />
              <span>{bi('1. 已授权 OAuth 应用', '1. Connected OAuth Apps', lang)} ({oauthAccounts.length})</span>
            </div>
            {oauthAccounts.length === 0 && oauthConnectors.length === 0 ? (
              <div className="text-xs text-[var(--rok-text-muted)]">
                {bi('暂无已授权的 OAuth 应用', 'No connected OAuth apps yet', lang)}
              </div>
            ) : (
              <div className="divide-y divide-[var(--rok-border-subtle)]">
                {oauthAccounts.map((acc) => (
                  <div key={acc.id} className="py-2 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <ConnectorIconTile id={acc.connectorId} name={acc.label || acc.connectorId} size="sm" />
                      <div className="min-w-0">
                        <div className="text-[13px] font-semibold truncate">
                          {acc.label || acc.email || acc.connectorId}
                        </div>
                        <div className="text-[11px] text-[var(--rok-text-muted)]">
                          {acc.connectorId} · {acc.status}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid={`plugin-disconnect-${acc.id}`}
                      disabled={busyId === acc.id && busyAction === 'disconnect'}
                      onClick={() => void handleDisconnectOAuth(acc.connectorId, acc.id)}
                      className="h-7 px-3 rounded-full bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      {busyId === acc.id && busyAction === 'disconnect' ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Unlink className="w-3 h-3" />
                      )}
                      <span>{bi('断开', 'Disconnect', lang)}</span>
                    </button>
                  </div>
                ))}
                {oauthConnectors.map((conn) => (
                  <div key={conn.id} className="py-2 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <ConnectorIconTile id={conn.id} name={conn.name} size="sm" />
                      <div className="min-w-0">
                        <div className="text-[13px] font-semibold truncate">{conn.name}</div>
                        <div className="text-[11px] text-[var(--rok-text-muted)]">{conn.status}</div>
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid={`plugin-connect-${conn.id}`}
                      disabled={busyId === conn.id && busyAction === 'connect'}
                      onClick={() => void handleConnectOAuth(conn.id, conn.name)}
                      className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      {busyId === conn.id && busyAction === 'connect' ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Link2 className="w-3 h-3" />
                      )}
                      <span>{bi('授权', 'Connect', lang)}</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Section 2: Installed Marketplace Plugins */}
          <section
            data-testid="yours-section-installed"
            className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-2.5"
          >
            <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)] flex items-center gap-1.5">
              <Blocks className="w-3.5 h-3.5 text-[var(--rok-text-primary)]" />
              <span>{bi('2. 已安装官方插件', '2. Installed Plugins', lang)} ({installedCatalogPlugins.length})</span>
            </div>
            {installedCatalogPlugins.length === 0 ? (
              <div className="text-xs text-[var(--rok-text-muted)]">
                {bi('尚未安装市场插件', 'No marketplace plugins installed', lang)}
              </div>
            ) : (
              <div className="divide-y divide-[var(--rok-border-subtle)]">
                {installedCatalogPlugins.map((rec) => (
                  <div key={rec.id} className="py-2 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <ConnectorIconTile id={rec.id} name={labelOf(rec.nameI18n ?? rec.name, lang)} category={rec.category} icon={rec.icon} size="sm" />
                      <div className="min-w-0">
                        <div className="text-[13px] font-semibold truncate">
                          {labelOf(rec.nameI18n ?? rec.name, lang)}
                        </div>
                        <div className="text-[11px] text-[var(--rok-text-muted)] truncate">
                          v{rec.version} · {rec.category}
                        </div>
                      </div>
                    </div>
                    {isAdmin && (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <RokBotSwitch
                          size="sm"
                          checked={rec.enabled}
                          disabled={busyId === rec.id}
                          onChange={(checked) => void handleToggle(rec.id, checked)}
                        />
                        <button
                          type="button"
                          data-testid={`yours-uninstall-${rec.id}`}
                          disabled={busyId === rec.id}
                          onClick={() =>
                            setUninstallTarget({
                              id: rec.id,
                              title: labelOf(rec.nameI18n ?? rec.name, lang),
                            })
                          }
                          className="w-7 h-7 rounded-full hover:bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] flex items-center justify-center cursor-pointer disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Section 3: Custom Plugins */}
          <section
            data-testid="yours-section-custom"
            className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-2.5"
          >
            <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)] flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-[var(--rok-text-primary)]" />
              <span>{bi('3. 自定义插件', '3. Custom Plugins', lang)} ({customOnly.length})</span>
            </div>
            {customOnly.length === 0 ? (
              <div className="text-xs text-[var(--rok-text-muted)]">
                {bi('暂无自定义插件，可通过右上角 Plugin Studio 创建', 'No custom plugins yet. Create one in Plugin Studio.', lang)}
              </div>
            ) : (
              <div className="divide-y divide-[var(--rok-border-subtle)]">
                {customOnly.map((rec) => (
                  <div key={rec.id} className="py-2 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <ConnectorIconTile id={rec.id} name={labelOf(rec.nameI18n ?? rec.name, lang)} category={rec.category} icon={rec.icon} size="sm" />
                      <div className="min-w-0">
                        <div className="text-[13px] font-semibold truncate">
                          {labelOf(rec.nameI18n ?? rec.name, lang)}
                        </div>
                        <div className="text-[11px] text-[var(--rok-text-muted)] truncate">
                          {labelOf(rec.descriptionI18n ?? rec.description, lang)}
                        </div>
                      </div>
                    </div>
                    {isAdmin && (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <RokBotSwitch
                          size="sm"
                          checked={rec.enabled}
                          disabled={busyId === rec.id}
                          onChange={(checked) => void handleToggle(rec.id, checked)}
                        />
                        <button
                          type="button"
                          disabled={busyId === rec.id}
                          onClick={() =>
                            setUninstallTarget({
                              id: rec.id,
                              title: labelOf(rec.nameI18n ?? rec.name, lang),
                            })
                          }
                          className="w-7 h-7 rounded-full hover:bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] flex items-center justify-center cursor-pointer disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Section 4: MCP Servers */}
          <section
            data-testid="yours-section-mcp"
            className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-2.5"
          >
            <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)] flex items-center gap-1.5">
              <Server className="w-3.5 h-3.5 text-[var(--rok-text-primary)]" />
              <span>{bi('4. MCP 服务连接器', '4. MCP Servers', lang)} ({mcpConnectors.length})</span>
            </div>
            {mcpConnectors.length === 0 ? (
              <div className="text-xs text-[var(--rok-text-muted)]">
                {bi('暂无已配置 MCP 服务', 'No MCP servers configured', lang)}
              </div>
            ) : (
              <div className="divide-y divide-[var(--rok-border-subtle)]">
                {mcpConnectors.map((conn) => (
                  <div key={conn.id} className="py-2 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <ConnectorIconTile id={conn.catalogId || conn.id} name={conn.name} size="sm" />
                      <div className="min-w-0">
                        <div className="text-[13px] font-semibold truncate">{conn.name}</div>
                        <div className="text-[11px] text-[var(--rok-text-muted)]">
                          {conn.kind} · {conn.status}
                        </div>
                      </div>
                    </div>
                    <span
                      className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${
                        conn.enabled
                          ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                          : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
                      }`}
                    >
                      {conn.enabled ? bi('已启用', 'Enabled', lang) : bi('已停用', 'Disabled', lang)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Section 5: Native Computer Control & Runtime Capabilities */}
          <section
            data-testid="yours-section-runtime"
            className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] flex items-center justify-between gap-3"
          >
            <div className="min-w-0">
              <div className="text-[12px] font-semibold text-[var(--rok-text-secondary)] flex items-center gap-1.5">
                <Cpu className="w-3.5 h-3.5 text-[var(--rok-text-primary)]" />
                <span>{bi('5. 原生电脑控制与扩展运行时', '5. Native Computer Control & Runtime', lang)}</span>
              </div>
              <div className="text-xs text-[var(--rok-text-muted)] mt-0.5">
                {cuaStatus?.emergencyStopped
                  ? bi('本机电脑控制已急停', 'Local computer control emergency stopped', lang)
                  : bi('原生电脑控制与插件沙箱运行中（默认开启）', 'Native computer control & plugin sandbox active (on by default)', lang)}
              </div>
            </div>
            <button
              type="button"
              onClick={() => openSettings('computer-control')}
              className="h-8 px-3 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <Plug className="w-3.5 h-3.5" />
              <span>{bi('管理', 'Manage', lang)}</span>
            </button>
          </section>
        </div>
      )}

      {/* Custom installed plugins (Discover mode) */}
      {viewMode === 'discover' && customOnly.length > 0 && (
        <div className="p-4 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] space-y-2.5">
          <div className="text-[12px] font-medium text-[var(--rok-text-muted)] flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-[var(--rok-text-primary)]" />
            <span>{bi('自定义插件', 'Custom Plugins', lang)} ({customOnly.length})</span>
          </div>
          <div className="divide-y divide-[var(--rok-border-subtle)]">
            {customOnly.map((rec) => (
              <div
                key={rec.id}
                data-testid={`plugin-card-${rec.id}`}
                className="py-2.5 flex items-center justify-between gap-3"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <ConnectorIconTile id={rec.id} name={labelOf(rec.nameI18n ?? rec.name, lang)} category={rec.category} icon={rec.icon} size="sm" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[13.5px] font-semibold truncate">
                        {labelOf(rec.nameI18n ?? rec.name, lang)}
                      </span>
                      <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] font-semibold">
                        {bi('自定义', 'Custom', lang)}
                      </span>
                    </div>
                    <div className="text-[12px] text-[var(--rok-text-muted)] truncate mt-0.5">
                      {labelOf(rec.descriptionI18n ?? rec.description, lang)}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {rec.hasUi && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleOpenUiPanel(rec.id, labelOf(rec.nameI18n ?? rec.name, lang))
                      }
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[11px] font-semibold cursor-pointer inline-flex items-center gap-1"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>{bi('面板', 'UI', lang)}</span>
                    </button>
                  )}
                  {isAdmin && (
                    <>
                      <RokBotSwitch
                        size="sm"
                        testId={`plugin-toggle-${rec.id}`}
                        disabled={busyId === rec.id}
                        checked={rec.enabled}
                        onChange={(checked) => void handleToggle(rec.id, checked)}
                      />
                      <button
                        type="button"
                        data-testid={`plugin-uninstall-${rec.id}`}
                        disabled={busyId === rec.id}
                        onClick={() =>
                          setUninstallTarget({
                            id: rec.id,
                            title: labelOf(rec.nameI18n ?? rec.name, lang),
                          })
                        }
                        className="w-7 h-7 rounded-full hover:bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] flex items-center justify-center cursor-pointer disabled:opacity-50"
                      >
                        {busyId === rec.id && busyAction === 'uninstall' ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Marketplace Catalog Cards (clean 2-column grid with dedicated action bar) */}
      {viewMode === 'discover' && <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {marketItems.length === 0 ? (
          <div className="sm:col-span-2 p-6 rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] text-center text-xs text-[var(--rok-text-muted)]">
            {bi('暂无匹配的插件', 'No matching plugins found', lang)}
          </div>
        ) : (
          marketItems.map((item) => {
            const installedRec = installedById.get(item.id);
            const isInstalled = Boolean(item.installed || installedRec);
            const isEnabled = Boolean(
              installedRec
                ? installedRec.enabled
                : typeof item.enabled === 'boolean'
                  ? item.enabled
                  : isInstalled,
            );
            const title = labelOf(item.name, lang);
            const desc = labelOf(item.description, lang);
            const schema = item.configSchema ?? [];
            const currentConfig = installedRec?.config ?? item.config ?? {};
            const isConfigOpen = configOpenId === item.id;
            const itemExt = item as MarketplacePluginItem & { authType?: string };
            const supportsOAuth =
              itemExt.authType === 'oauth' ||
              Boolean(item.permissions?.some((p) => p.toLowerCase().includes('oauth')));
            const connectedAcct = oauthAccounts.find((a) => a.connectorId === item.id);
            const toolCount = item.tools?.length ?? 0;
            const slotCount = item.slots?.length ?? 0;
            const slashCount = item.slashCommands?.length ?? 0;
            const themeTokenCount = Object.keys(item.themeTokens ?? {}).length;
            const showActionBar = isInstalled || supportsOAuth;

            return (
              <div
                key={item.id}
                data-testid={`plugin-card-${item.id}`}
                className={`p-3.5 rounded-[16px] bg-[var(--rok-bg-card)]/90 border border-[var(--rok-border-subtle)] flex flex-col justify-between gap-2.5 transition hover:border-[var(--rok-border)] hover:shadow-[0_4px_14px_rgba(0,0,0,0.05)] ${
                  isConfigOpen ? 'sm:col-span-2' : ''
                }`}
              >
                <div className="space-y-2 min-w-0">
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex items-center gap-2.5 flex-1 min-w-0">
                      <ConnectorIconTile
                        id={item.id}
                        name={title}
                        category={item.category}
                        icon={item.icon}
                        size="md"
                        className="!w-10 !h-10 !rounded-[11px]"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            title={title}
                            className="text-[13.5px] font-semibold text-[var(--rok-text-primary)] truncate leading-snug"
                          >
                            {title}
                          </span>
                          {(item.overridingBuiltin || installedRec?.overridingBuiltin) && (
                            <span
                              data-testid={`plugin-hot-override-${item.id}`}
                              className="text-[10px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] font-medium shrink-0"
                            >
                              {bi('已热覆盖', 'Hot Override', lang)}
                            </span>
                          )}
                          {item.experimental && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[var(--rok-warning)]/14 text-[var(--rok-warning)] font-semibold shrink-0">
                              Beta
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-[11px] text-[var(--rok-text-muted)] mt-0.5 min-w-0">
                          <span className="font-mono text-[10px] px-1.5 py-px rounded bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-secondary)] shrink-0">
                            v{item.version}
                          </span>
                          <span className="truncate">{item.category}</span>
                          {item.author && (
                            <>
                              <span className="opacity-50 shrink-0">·</span>
                              <span className="truncate">{item.author}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center shrink-0 pt-0.5">
                      {!isInstalled ? (
                        isAdmin ? (
                          <button
                            type="button"
                            data-testid={`plugin-install-${item.id}`}
                            disabled={busyId === item.id}
                            onClick={() => void handleInstall(item.id)}
                            className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 transition hover:opacity-90"
                          >
                            {busyId === item.id && busyAction === 'install' && (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            )}
                            <span>{bi('安装', 'Install', lang)}</span>
                          </button>
                        ) : (
                          <span className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] text-[10.5px] font-medium inline-flex items-center">
                            {bi('仅管理员可安装', 'Admin only', lang)}
                          </span>
                        )
                      ) : isAdmin ? (
                        <RokBotSwitch
                          size="sm"
                          testId={`plugin-toggle-${item.id}`}
                          disabled={busyId === item.id}
                          checked={isEnabled}
                          onChange={(checked) => void handleToggle(item.id, checked)}
                        />
                      ) : (
                        <span
                          className={`text-[10.5px] px-2 py-0.5 rounded-full font-medium ${
                            isEnabled
                              ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                              : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
                          }`}
                        >
                          {isEnabled ? bi('已启用', 'Enabled', lang) : bi('已停用', 'Disabled', lang)}
                        </span>
                      )}
                    </div>
                  </div>

                  <p className="text-[12px] text-[var(--rok-text-secondary)] leading-[1.48] line-clamp-2">
                    {desc}
                  </p>
                </div>

                {/* Clean capability metadata chips */}
                {(themeTokenCount > 0 || slotCount > 0 || toolCount > 0 || slashCount > 0 || item.hasUi) && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {themeTokenCount > 0 && (
                      <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)]/80 text-[var(--rok-text-secondary)] font-medium">
                        {bi(`${themeTokenCount} 主题变量`, `${themeTokenCount} tokens`, lang)}
                      </span>
                    )}
                    {slotCount > 0 && (
                      <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)]/80 text-[var(--rok-text-secondary)]">
                        {bi(`${slotCount} 插槽`, `${slotCount} slots`, lang)}
                      </span>
                    )}
                    {toolCount > 0 && (
                      <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)]/80 text-[var(--rok-text-secondary)]">
                        {bi(`${toolCount} 工具`, `${toolCount} tools`, lang)}
                      </span>
                    )}
                    {slashCount > 0 && (
                      <span className="text-[10.5px] font-mono px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)]/80 text-[var(--rok-text-secondary)] truncate max-w-[160px]">
                        {item.slashCommands!.map((s) => s.command).join(' ')}
                      </span>
                    )}
                    {item.hasUi && (
                      <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-muted)]">
                        {bi('内置面板', 'Web UI', lang)}
                      </span>
                    )}
                  </div>
                )}

                {showActionBar && (
                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--rok-border-subtle)]/70">
                    <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                      {supportsOAuth && (
                        connectedAcct ? (
                          <button
                            type="button"
                            data-testid={`plugin-disconnect-${item.id}`}
                            disabled={busyId === connectedAcct.id && busyAction === 'disconnect'}
                            onClick={() => void handleDisconnectOAuth(item.id, connectedAcct.id)}
                            className="h-7 px-2.5 rounded-full bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                          >
                            {busyId === connectedAcct.id && busyAction === 'disconnect' ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Unlink className="w-3 h-3" />
                            )}
                            <span>{bi('断开', 'Unlink', lang)}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            data-testid={`plugin-connect-${item.id}`}
                            disabled={busyId === item.id && busyAction === 'connect'}
                            onClick={() => void handleConnectOAuth(item.id, title)}
                            className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                          >
                            {busyId === item.id && busyAction === 'connect' ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Link2 className="w-3 h-3" />
                            )}
                            <span>{bi('授权', 'Auth', lang)}</span>
                          </button>
                        )
                      )}
                      {isInstalled && item.hasUi && isEnabled && (
                        <button
                          type="button"
                          data-testid={`plugin-open-ui-${item.id}`}
                          onClick={() => void handleOpenUiPanel(item.id, title)}
                          className="h-7 px-2.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-semibold cursor-pointer inline-flex items-center gap-1 transition hover:opacity-90"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>{bi('打开面板', 'Open', lang)}</span>
                        </button>
                      )}
                      {isInstalled && isAdmin && item.updateAvailable && (
                        <button
                          type="button"
                          data-testid={`plugin-upgrade-${item.id}`}
                          disabled={busyId === item.id}
                          onClick={() => void handleUpgrade(item.id, item.registryUrl)}
                          className="h-7 px-2.5 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] border border-[var(--rok-blue-accent)]/30 text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                        >
                          <span>{bi(`升级 v${item.version}`, `Update v${item.version}`, lang)}</span>
                        </button>
                      )}
                      {isInstalled && isAdmin && (
                        <button
                          type="button"
                          data-testid={`plugin-reload-${item.id}`}
                          disabled={busyId === item.id}
                          onClick={() => void handleReload(item.id)}
                          className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-paper)] border border-[var(--rok-border)] hover:bg-[var(--rok-bg-surface-2)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 transition"
                          title={bi('热重载', 'Reload', lang)}
                        >
                          <RefreshCw className={`w-3 h-3 ${busyId === item.id && busyAction === 'reload' ? 'animate-spin' : ''}`} />
                          <span>{bi('重载', 'Reload', lang)}</span>
                        </button>
                      )}
                      {isInstalled && isAdmin && schema.length > 0 && (
                        <button
                          type="button"
                          data-testid={`plugin-config-btn-${item.id}`}
                          onClick={() => {
                            if (isConfigOpen) {
                              setConfigOpenId(null);
                              setConfigErrors({});
                            } else {
                              setConfigDraft({ ...currentConfig });
                              setConfigErrors({});
                              setConfigOpenId(item.id);
                            }
                          }}
                          className={`h-7 px-2.5 rounded-full border text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer transition ${
                            isConfigOpen
                              ? 'bg-[var(--rok-bg-surface-2)] border-[var(--rok-border-strong)] text-[var(--rok-text-primary)]'
                              : 'bg-[var(--rok-bg-paper)] border-[var(--rok-border)] hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
                          }`}
                          title={bi('配置', 'Configure', lang)}
                        >
                          <Settings2 className="w-3 h-3" />
                          <span>{bi('配置', 'Config', lang)}</span>
                        </button>
                      )}
                    </div>
                    {isInstalled && isAdmin && (
                      <button
                        type="button"
                        data-testid={`plugin-uninstall-${item.id}`}
                        disabled={busyId === item.id}
                        onClick={() => setUninstallTarget({ id: item.id, title })}
                        className="w-7 h-7 rounded-full hover:bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] flex items-center justify-center cursor-pointer disabled:opacity-50 shrink-0 transition"
                        title={
                          item.overridingBuiltin || installedRec?.overridingBuiltin
                            ? bi('恢复内置', 'Revert Built-in', lang)
                            : bi('卸载', 'Uninstall', lang)
                        }
                      >
                        {busyId === item.id && busyAction === 'uninstall' ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                )}

                {isInstalled && isConfigOpen && schema.length > 0 && (
                  <div
                    data-testid={`plugin-config-panel-${item.id}`}
                    className="pt-2.5 border-t border-[var(--rok-border-subtle)] space-y-2.5"
                  >
                    {schema.map((field) => {
                      const errMsg = configErrors[field.key];
                      return (
                      <div key={field.key} className="space-y-1">
                      <div className="flex items-center justify-between gap-3 text-xs">
                        <span className="font-medium text-[var(--rok-text-secondary)]">
                          {labelOf(field.label, lang)}
                        </span>
                        {field.type === 'boolean' ? (
                          <RokBotSwitch
                            size="sm"
                            checked={Boolean(configDraft[field.key] ?? field.defaultValue)}
                            onChange={(checked) =>
                              setConfigDraft((prev) => ({ ...prev, [field.key]: checked }))
                            }
                          />
                        ) : field.type === 'select' ? (
                          <RokBotSelect
                            size="sm"
                            value={String(configDraft[field.key] ?? field.defaultValue ?? '')}
                            options={(field.options ?? []).map((opt) => ({ value: opt, label: opt }))}
                            onChange={(val) => {
                              setConfigDraft((prev) => ({ ...prev, [field.key]: val }));
                              setConfigErrors((prev) => {
                                const next = { ...prev };
                                delete next[field.key];
                                return next;
                              });
                            }}
                            className="bg-[var(--rok-bg-card)]"
                          />
                        ) : (
                          <input
                            type={field.type === 'url' ? 'url' : field.type === 'number' ? 'number' : 'text'}
                            data-testid={`plugin-config-input-${item.id}-${field.key}`}
                            placeholder={field.placeholder ?? ''}
                            value={String(configDraft[field.key] ?? field.defaultValue ?? '')}
                            onChange={(e) => {
                              const val = e.target.value;
                              setConfigDraft((prev) => ({ ...prev, [field.key]: val }));
                              setConfigErrors((prev) => {
                                const next = { ...prev };
                                delete next[field.key];
                                return next;
                              });
                            }}
                            className={`w-44 h-8 px-2.5 rounded-lg bg-[var(--rok-bg-card)] border text-xs outline-none ${
                              errMsg
                                ? 'border-[var(--rok-danger)]'
                                : 'border-[var(--rok-border-subtle)]'
                            }`}
                          />
                        )}
                      </div>
                      {errMsg && (
                        <div
                          data-testid={`plugin-config-error-${item.id}-${field.key}`}
                          className="text-[11px] text-[var(--rok-danger)] text-right"
                        >
                          {errMsg}
                        </div>
                      )}
                      </div>
                      );
                    })}
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        data-testid={`plugin-config-reset-${item.id}`}
                        onClick={() => {
                          const defaults: Record<string, unknown> = {};
                          for (const field of schema) {
                            defaults[field.key] =
                              field.defaultValue !== undefined
                                ? field.defaultValue
                                : field.type === 'boolean'
                                  ? false
                                  : '';
                          }
                          setConfigDraft(defaults);
                          setConfigErrors({});
                        }}
                        className="h-7 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] text-xs cursor-pointer hover:text-[var(--rok-text-primary)]"
                      >
                        {bi('恢复默认', 'Reset defaults', lang)}
                      </button>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setConfigOpenId(null);
                            setConfigErrors({});
                          }}
                          className="h-7 px-3 rounded-full bg-[var(--rok-bg-card)] text-xs cursor-pointer"
                        >
                          {bi('取消', 'Cancel', lang)}
                        </button>
                        <button
                          type="button"
                          data-testid={`plugin-config-save-${item.id}`}
                          disabled={busyId === item.id}
                          onClick={() => void handleSaveConfig(item.id)}
                          className="h-7 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
                        >
                          {bi('保存并生效', 'Apply', lang)}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>}

      {/* Uninstall Plugin Confirmation Modal */}
      <Modal
        open={Boolean(uninstallTarget)}
        onClose={() => {
          if (busyAction !== 'uninstall') setUninstallTarget(null);
        }}
        closeDisabled={busyAction === 'uninstall'}
        title={bi('卸载插件', 'Uninstall Plugin', lang)}
        maxWidthClass="max-w-sm"
        testId="plugin-uninstall-confirm-modal"
      >
        <div className="p-4 space-y-4">
          <p className="text-sm text-[var(--rok-text-secondary)] m-0">
            {bi(
              `确定要卸载插件“${uninstallTarget?.title ?? ''}”吗？已保存的配置将会移除。`,
              `Uninstall "${uninstallTarget?.title ?? ''}"? Saved plugin settings will be removed.`,
              lang,
            )}
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              data-testid="plugin-uninstall-cancel-btn"
              disabled={busyAction === 'uninstall'}
              onClick={() => setUninstallTarget(null)}
              className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="button"
              data-testid="plugin-uninstall-confirm-btn"
              disabled={busyAction === 'uninstall'}
              onClick={() => uninstallTarget && void handleUninstall(uninstallTarget.id)}
              className="h-9 px-4 rounded-full bg-[var(--rok-danger)] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'uninstall' && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{bi('确认卸载', 'Uninstall', lang)}</span>
            </button>
          </div>
        </div>
      </Modal>

      {/* Manual OAuth Fallback Modal */}
      <Modal
        open={Boolean(manualOAuthTarget)}
        onClose={() => {
          setManualOAuthTarget(null);
          setManualOAuthToken('');
        }}
        title={bi(`授权 ${manualOAuthTarget?.name ?? ''}`, `Connect ${manualOAuthTarget?.name ?? ''}`, lang)}
        maxWidthClass="max-w-sm"
        testId="oauth-manual-fallback-modal"
      >
        <form onSubmit={handleManualOAuthSubmit} className="p-4 space-y-3">
          <p className="text-xs text-[var(--rok-text-secondary)] m-0">
            {manualOAuthTarget?.reason}
          </p>
          <input
            type="text"
            data-testid="oauth-manual-token-input"
            value={manualOAuthToken}
            onChange={(e) => setManualOAuthToken(e.target.value)}
            placeholder={bi('授权令牌 / OAuth Token（可选）', 'Access token / code (optional)', lang)}
            className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setManualOAuthTarget(null);
                setManualOAuthToken('');
              }}
              className="h-8 px-3.5 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
            >
              {bi('取消', 'Cancel', lang)}
            </button>
            <button
              type="submit"
              data-testid="oauth-manual-submit-btn"
              className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
            >
              {bi('完成连接', 'Connect', lang)}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
