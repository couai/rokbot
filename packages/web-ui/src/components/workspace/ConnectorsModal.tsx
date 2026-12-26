import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import {
  AlertOctagon,
  Camera,
  Check,
  ChevronDown,
  FileJson,
  History,
  Loader2,
  Monitor,
  Plus,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  Trash2,
  TreePine,
  X,
} from 'lucide-react';
import type {
  BotToolPermissions,
  ConnectorAccount,
  ConnectorCatalogItem,
  ConnectorCategory,
  InstalledConnector,
  ToolPermissionLevel,
} from '@rokbot/protocol';
import { bi, formatListTime } from '@/lib/i18n';
import { isAdminAccount } from '@/lib/permissions';
import { launchOAuthPopupFlow } from '@/lib/oauth-flow';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, type ComputerNodeInfo } from '@/transport';
import { getDesktopBridge, type CuaActionLogEntry } from '@/transport/desktop-bridge';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';
import { ConnectorIconTile } from './ConnectorIconTile';

const CATEGORIES: Array<{ id: 'all' | ConnectorCategory; zh: string; en: string }> = [
  { id: 'all', zh: '全部', en: 'All' },
  { id: 'local', zh: '本地 MCP', en: 'Local MCP' },
  { id: 'office', zh: '办公效率', en: 'Office' },
  { id: 'comm', zh: '即时通讯', en: 'Messaging' },
  { id: 'dev', zh: '研发协作', en: 'Developer' },
  { id: 'data', zh: '数据分析', en: 'Data' },
  { id: 'sales', zh: '销售增长', en: 'Sales' },
  { id: 'finance', zh: '财务支付', en: 'Finance' },
  { id: 'design', zh: '设计创意', en: 'Design' },
];

const FALLBACK_CATALOG: ConnectorCatalogItem[] = [
  { id: 'mcp-filesystem', name: 'Filesystem MCP', description: '安全沙箱文件读写与检索', category: 'local', transport: 'stdio', authType: 'none', official: true },
  { id: 'mcp-git', name: 'Git MCP', description: '仓库状态、差异与提交历史分析', category: 'local', transport: 'stdio', authType: 'none', official: true },
  { id: 'mcp-sqlite', name: 'SQLite MCP', description: '只读 SQLite 表结构与查询', category: 'local', transport: 'stdio', authType: 'none', official: true },
  { id: 'mcp-fetch', name: 'Web Fetch MCP', description: 'SSRF 防护网页抓取与正文提取', category: 'local', transport: 'http', authType: 'none', official: true },
  { id: 'gmail', name: 'Gmail', description: '邮件检索、草稿与收件箱处理', category: 'office', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'google-calendar', name: 'Google Calendar', description: '日程创建、空档查询与会议提醒', category: 'office', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'google-drive', name: 'Google Drive', description: '云端文档浏览与权限检索', category: 'office', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'google-docs', name: 'Google Docs', description: '文档读取与协作批注', category: 'office', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'google-sheets', name: 'Google Sheets', description: '表格读写与统计分析', category: 'office', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'outlook-mail', name: 'Outlook Mail', description: '企业邮箱收发与检索', category: 'office', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'notion', name: 'Notion', description: '知识库页面、数据库与任务同步', category: 'office', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'slack', name: 'Slack', description: '频道消息、线程回复与通知', category: 'comm', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'discord', name: 'Discord', description: '社区服务器消息与 Webhook', category: 'comm', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'telegram', name: 'Telegram', description: 'Bot 频道消息推送与交互', category: 'comm', transport: 'oauth', authType: 'bearer', official: true },
  { id: 'feishu', name: '飞书 / Lark', description: '飞书群消息、文档与审批流', category: 'comm', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'github', name: 'GitHub', description: '仓库 Issues、PR 审查与 Actions', category: 'dev', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'linear', name: 'Linear', description: '研发需求追踪与周期看板', category: 'dev', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'jira', name: 'Jira', description: '敏捷工单状态同步与检索', category: 'dev', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'sentry', name: 'Sentry', description: '线上错误堆栈追踪与告警诊断', category: 'dev', transport: 'oauth', authType: 'bearer', official: true },
  { id: 'postgres', name: 'PostgreSQL', description: '只读 SQL 分析与 Schema 探查', category: 'data', transport: 'http', authType: 'header', official: true },
  { id: 'duckdb', name: 'DuckDB', description: '本地列式分析与 Parquet 查询', category: 'data', transport: 'stdio', authType: 'none', official: true },
  { id: 'hubspot', name: 'HubSpot', description: 'CRM 线索、联系人与商机同步', category: 'sales', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'salesforce', name: 'Salesforce', description: '企业客户记录与报表检索', category: 'sales', transport: 'oauth', authType: 'oauth', official: true },
  { id: 'stripe', name: 'Stripe', description: '账单、订阅与结算流水核查', category: 'finance', transport: 'oauth', authType: 'bearer', official: true },
  { id: 'figma', name: 'Figma', description: '设计稿组件读取与批注导出', category: 'design', transport: 'oauth', authType: 'oauth', official: true },
];

export const ConnectorsModal: React.FC = () => {
  const open = useUiStore((s) => s.connectorsOpen);
  const tab = useUiStore((s) => s.connectorsTab);
  const openConnectors = useUiStore((s) => s.openConnectors);
  const closeConnectors = useUiStore((s) => s.closeConnectors);
  const cuaStatus = useUiStore((s) => s.cuaStatus);
  const setCuaStatus = useUiStore((s) => s.setCuaStatus);
  const openLightbox = useUiStore((s) => s.openLightbox);
  const openSettings = useUiStore((s) => s.openSettings);
  const pushToast = useUiStore((s) => s.pushToast);

  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const isAdmin = isAdminAccount(activeAccount);
  const agents = useRosterStore((s) => s.agents);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);

  const [category, setCategory] = useState<'all' | ConnectorCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [catalog, setCatalog] = useState<ConnectorCatalogItem[]>(FALLBACK_CATALOG);
  const [installed, setInstalled] = useState<InstalledConnector[]>([]);
  const [accounts, setAccounts] = useState<ConnectorAccount[]>([]);
  const [computers, setComputers] = useState<ComputerNodeInfo[]>([]);

  const [customOpen, setCustomOpen] = useState(false);
  const [customEditorMode, setCustomEditorMode] = useState<'form' | 'json'>('form');
  const [customName, setCustomName] = useState('');
  const [customKind, setCustomKind] = useState<'mcp-http' | 'mcp-stdio'>('mcp-http');
  const [customUrl, setCustomUrl] = useState('');
  const [customCmd, setCustomCmd] = useState('');
  const [customArgs, setCustomArgs] = useState('');
  const [customEnvJson, setCustomEnvJson] = useState('{}');
  const [customJsonText, setCustomJsonText] = useState(
    '{\n  "name": "",\n  "kind": "mcp-http",\n  "url": "https://mcp.example.com/sse"\n}',
  );

  const [importOpen, setImportOpen] = useState(false);
  const [importJson, setImportJson] = useState('');

  const [cuaShotDataUrl, setCuaShotDataUrl] = useState<string | null>(null);
  const [cuaUiTreePreview, setCuaUiTreePreview] = useState<string | null>(null);
  const [cuaBusy, setCuaBusy] = useState(false);
  const [selectedDisplayId, setSelectedDisplayId] = useState<string>('');
  const [cuaActionLog, setCuaActionLog] = useState<CuaActionLogEntry[]>([]);
  const [actionLogOpen, setActionLogOpen] = useState(false);
  const [actionLogLoading, setActionLogLoading] = useState(false);

  const [permAgentId, setPermAgentId] = useState<string>(selectedAgentId ?? '');
  const [botPerms, setBotPerms] = useState<BotToolPermissions | null>(null);
  const [busyConnId, setBusyConnId] = useState<string | null>(null);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [manualOAuth, setManualOAuth] = useState<{ connectorId: string; name: string; reason: string } | null>(null);
  const [manualToken, setManualToken] = useState('');

  const bridge = getDesktopBridge();

  const loadCuaActionLog = useCallback(async () => {
    if (!bridge?.cua?.actionLog) return;
    setActionLogLoading(true);
    try {
      const entries = await bridge.cua.actionLog();
      setCuaActionLog(Array.isArray(entries) ? entries : []);
    } catch {
      setCuaActionLog([]);
    } finally {
      setActionLogLoading(false);
    }
  }, [bridge]);

  const loadAll = useCallback(async () => {
    const [catRes, instRes, accRes, compRes] = await Promise.allSettled([
      api.getConnectorsCatalog(),
      api.listConnectors(),
      api.listConnectorAccounts(),
      api.getComputers(),
    ]);
    if (catRes.status === 'fulfilled' && catRes.value.length > 0) {
      setCatalog(catRes.value);
    }
    if (instRes.status === 'fulfilled') setInstalled(instRes.value);
    if (accRes.status === 'fulfilled') setAccounts(accRes.value);
    if (compRes.status === 'fulfilled') setComputers(compRes.value.computers ?? []);
    if (bridge?.cua) {
      void bridge.cua.status().then(setCuaStatus).catch(() => undefined);
      void loadCuaActionLog();
    }
  }, [bridge, loadCuaActionLog, setCuaStatus]);

  useEffect(() => {
    if (!open) return;
    void loadAll();
  }, [open, loadAll]);

  useEffect(() => {
    if (!permAgentId && agents.length > 0) {
      setPermAgentId(selectedAgentId || agents[0]!.id);
    }
  }, [agents, permAgentId, selectedAgentId]);

  useEffect(() => {
    if (!open || !permAgentId) return;
    void api
      .getBotToolPermissions(permAgentId)
      .then(setBotPerms)
      .catch(() =>
        setBotPerms({
          agentId: permAgentId,
          defaultLevel: 'ask',
          tools: {},
          connectors: {},
        }),
      );
  }, [open, permAgentId]);

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return catalog.filter((item) => {
      if (!isAdmin && (item.category === 'local' || item.transport === 'stdio' || item.id === 'mcp-fetch')) {
        return false;
      }
      if (category !== 'all' && item.category !== category) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q)
      );
    });
  }, [catalog, category, searchQuery, isAdmin]);

  if (!open) return null;

  const cuaEnabled = cuaStatus ? cuaStatus.enabled : true;
  const cuaComputer = computers.find((c) => c.connected);

  const handleToggleCua = async (next: boolean) => {
    try {
      if (bridge?.cua) {
        const snap = await bridge.cua.setEnabled(next);
        setCuaStatus(snap);
      } else if (cuaComputer) {
        await api.togglePlugin('cua-driver', next, cuaComputer.id);
      }
      pushToast(
        next ? bi('CUA 图形驱动已开启', 'CUA driver enabled', lang) : bi('CUA 图形驱动已关闭', 'CUA driver disabled', lang),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Toggle failed', 'danger');
    }
  };

  const handleTestScreenshot = async () => {
    setCuaBusy(true);
    try {
      let res: Record<string, unknown>;
      const displayArg = selectedDisplayId ? { displayId: selectedDisplayId } : undefined;
      if (bridge?.cua) {
        res = await bridge.cua.screenshot(displayArg);
      } else if (cuaComputer) {
        res = await api.sendComputerCuaCommand(cuaComputer.id, 'cua_screenshot', displayArg ?? {});
      } else {
        throw new Error(bi('当前未连接桌面端 CUA 节点', 'No desktop CUA node connected', lang));
      }
      const url =
        (typeof res.dataUrl === 'string' && res.dataUrl) ||
        (typeof res.screenshotBase64 === 'string'
          ? `data:${String(res.mimeType ?? 'image/png')};base64,${res.screenshotBase64}`
          : '');
      if (url) {
        setCuaShotDataUrl(url);
        pushToast(bi('截屏成功', 'Screenshot captured', lang), 'success');
      }
      if (bridge?.cua) void loadCuaActionLog();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Screenshot failed', 'danger');
    } finally {
      setCuaBusy(false);
    }
  };

  const handleInspectUiTree = async () => {
    setCuaBusy(true);
    try {
      let res: Record<string, unknown>;
      if (bridge?.cua) {
        res = await bridge.cua.uiTree({ maxDepth: 3, maxNodes: 40 });
      } else if (cuaComputer) {
        res = await api.sendComputerCuaCommand(cuaComputer.id, 'cua_ui_tree', { maxDepth: 3 });
      } else {
        throw new Error(bi('当前未连接桌面端 CUA 节点', 'No desktop CUA node connected', lang));
      }
      setCuaUiTreePreview(JSON.stringify(res, null, 2));
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'UI tree failed', 'danger');
    } finally {
      setCuaBusy(false);
    }
  };

  const handleInstallCatalog = async (item: ConnectorCatalogItem) => {
    setBusyConnId(item.id);
    try {
      await api.installConnector({
        catalogId: item.id,
        name: item.name,
        kind: item.transport === 'stdio' ? 'mcp-stdio' : item.authType === 'oauth' ? 'oauth' : 'mcp-http',
        category: item.category,
        url: item.endpointUrl,
        command: item.command,
        args: item.args,
        enabled: true,
      });
      pushToast(bi(`已安装 ${item.name}`, `Installed ${item.name}`, lang), 'success');
      await loadAll();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Install failed', 'danger');
    } finally {
      setBusyConnId(null);
    }
  };

  const handleConnectOAuthAccount = async (connectorId: string, name: string) => {
    setBusyConnId(connectorId);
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
          pushToast(bi(`已授权连接 ${name}`, `Connected ${name}`, lang), 'success');
          await loadAll();
          return;
        }
      } catch {
        // fallback below when host does not expose /authorize
      }

      if (authUrl) {
        const res = await launchOAuthPopupFlow(authUrl, state);
        if (res.status === 'completed') {
          await api.connectConnectorAccount(connectorId, {
            label: `${name} Account`,
            ...(res.payload?.code ? { code: res.payload.code } : {}),
            ...(res.payload?.state ? { state: res.payload.state } : {}),
            ...(res.payload?.rawUrl ? { callbackUrl: res.payload.rawUrl } : {}),
          });
          pushToast(bi(`已授权连接 ${name}`, `Connected ${name}`, lang), 'success');
          await loadAll();
          return;
        }
        if (res.status === 'blocked') {
          setManualOAuth({
            connectorId,
            name,
            reason: bi('弹窗被拦截，请手动输入授权码或令牌完成连接。', 'Popup blocked. Enter an authorization code or token manually.', lang),
          });
          return;
        }
        if (res.status === 'error') {
          pushToast(res.error || bi('授权失败', 'Authorization failed', lang), 'danger');
          return;
        }
        return;
      }

      setManualOAuth({
        connectorId,
        name,
        reason: bi('Host 未返回 OAuth 授权地址，请填写令牌或手动完成连接。', 'Host did not return an OAuth URL. Enter a token to connect manually.', lang),
      });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Connect failed', 'danger');
    } finally {
      setBusyConnId(null);
    }
  };

  const handleDisconnectAccount = async (connectorId: string, accountId: string) => {
    setBusyAccountId(accountId);
    try {
      await api.deleteConnectorAccount(connectorId, accountId);
      await loadAll();
      pushToast(bi('已断开授权账号', 'Account disconnected', lang), 'info');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Disconnect failed', 'danger');
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleManualOAuthConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualOAuth) return;
    setBusyConnId(manualOAuth.connectorId);
    try {
      await api.connectConnectorAccount(manualOAuth.connectorId, {
        label: `${manualOAuth.name} Account`,
        ...(manualToken.trim() ? { token: manualToken.trim() } : { mode: 'manual' }),
      });
      pushToast(bi(`已授权连接 ${manualOAuth.name}`, `Connected ${manualOAuth.name}`, lang), 'success');
      setManualOAuth(null);
      setManualToken('');
      await loadAll();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Connect failed', 'danger');
    } finally {
      setBusyConnId(null);
    }
  };

  const switchCustomEditorMode = (nextMode: 'form' | 'json') => {
    if (nextMode === 'json' && customEditorMode === 'form') {
      let envObj: Record<string, string> | undefined;
      try {
        const parsed = JSON.parse(customEnvJson || '{}');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) envObj = parsed;
      } catch {
        // ignore invalid env
      }
      const doc = {
        name: customName.trim(),
        kind: customKind,
        category: 'custom',
        ...(customKind === 'mcp-http'
          ? { url: customUrl.trim() }
          : {
              command: customCmd.trim(),
              ...(customArgs.trim() ? { args: customArgs.trim().split(/\s+/) } : {}),
            }),
        ...(envObj && Object.keys(envObj).length > 0 ? { env: envObj } : {}),
        enabled: true,
      };
      setCustomJsonText(JSON.stringify(doc, null, 2));
    } else if (nextMode === 'form' && customEditorMode === 'json') {
      try {
        const parsed = JSON.parse(customJsonText) as Record<string, unknown>;
        if (typeof parsed.name === 'string') setCustomName(parsed.name);
        if (parsed.kind === 'mcp-stdio' || parsed.kind === 'mcp-http') setCustomKind(parsed.kind);
        if (typeof parsed.url === 'string') setCustomUrl(parsed.url);
        if (typeof parsed.command === 'string') setCustomCmd(parsed.command);
        if (Array.isArray(parsed.args)) setCustomArgs(parsed.args.map(String).join(' '));
        if (parsed.env && typeof parsed.env === 'object') setCustomEnvJson(JSON.stringify(parsed.env, null, 2));
      } catch {
        pushToast(bi('JSON 格式无效，已保留表单内容', 'Invalid JSON; keeping form fields', lang), 'warning');
      }
    }
    setCustomEditorMode(nextMode);
  };

  const handleCreateCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (customEditorMode === 'json') {
        const parsed = JSON.parse(customJsonText) as Record<string, unknown>;
        if (!parsed.name || typeof parsed.name !== 'string') {
          pushToast(bi('JSON 必须包含 name 字段', 'JSON must include name', lang), 'warning');
          return;
        }
        await api.installConnector({
          name: parsed.name,
          kind: (parsed.kind as 'mcp-http' | 'mcp-stdio') || 'mcp-http',
          category: 'custom',
          ...(typeof parsed.url === 'string' ? { url: parsed.url } : {}),
          ...(typeof parsed.command === 'string' ? { command: parsed.command } : {}),
          ...(parsed.env ? { config: { env: parsed.env, args: parsed.args } } : {}),
          enabled: true,
        });
      } else {
        if (!customName.trim()) return;
        await api.installConnector({
          name: customName.trim(),
          kind: customKind,
          category: 'custom',
          ...(customKind === 'mcp-http'
            ? { url: customUrl.trim() }
            : {
                command: customCmd.trim(),
                ...(customArgs.trim() ? { config: { args: customArgs.trim().split(/\s+/) } } : {}),
              }),
          enabled: true,
        });
      }
      setCustomName('');
      setCustomUrl('');
      setCustomCmd('');
      setCustomArgs('');
      setCustomOpen(false);
      await loadAll();
      pushToast(bi('已添加自定义 MCP', 'Custom MCP added', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Create failed', 'danger');
    }
  };

  const handleImportPackage = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const parsed = JSON.parse(importJson) as Record<string, unknown>;
      await api.importRokBotApp(parsed);
      setImportOpen(false);
      setImportJson('');
      await loadAll();
      pushToast(bi('已导入 rokbot-app', 'rokbot-app imported', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Import failed', 'danger');
    }
  };

  const handleUpdatePermission = async (
    targetKind: 'connector' | 'tool',
    key: string,
    level: ToolPermissionLevel,
  ) => {
    if (!permAgentId || !botPerms) return;
    const next: BotToolPermissions = {
      ...botPerms,
      connectors:
        targetKind === 'connector' ? { ...botPerms.connectors, [key]: level } : botPerms.connectors,
      tools: targetKind === 'tool' ? { ...botPerms.tools, [key]: level } : botPerms.tools,
    };
    setBotPerms(next);
    try {
      await api.updateBotToolPermissions(permAgentId, {
        defaultLevel: next.defaultLevel,
        connectors: next.connectors,
        tools: next.tools,
      });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    }
  };

  return (
    <div
      data-testid="connectors-modal"
      className="rok-modal-backdrop rok-titlebar-no-drag fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-end sm:items-center justify-center sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeConnectors();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="rok-modal-pop w-full max-w-[840px] h-[92vh] sm:h-[672px] bg-[var(--rok-bg-paper)] border border-black/[0.08] dark:border-white/[0.10] rounded-t-[28px] sm:rounded-[22px] shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Clean single-line Header */}
        <div className="h-14 px-4 sm:px-5 border-b border-[var(--rok-border-subtle)] bg-[var(--rok-bg-paper)] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <h2 className="text-[16px] font-semibold tracking-[-0.01em] truncate">
              {bi('连接应用', 'Connect Apps', lang)}
            </h2>
            {installed.length > 0 && (
              <span className="px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium text-[var(--rok-text-secondary)] tabular-nums">
                {installed.length}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                closeConnectors();
                openSettings('connectors');
              }}
              className="h-8 px-3 rounded-full text-[12px] font-medium text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)] hover:text-[var(--rok-text-primary)] hidden md:inline-flex items-center cursor-pointer transition"
            >
              <span>{bi('插件市场', 'Plugins', lang)}</span>
            </button>
            <button
              type="button"
              onClick={() => setImportOpen((o) => !o)}
              title={bi('导入 rokbot-app', 'Import rokbot-app', lang)}
              className={`h-8 px-2.5 rounded-full text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition ${
                importOpen
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
              }`}
            >
              <FileJson className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{bi('导入', 'Import', lang)}</span>
            </button>
            <button
              type="button"
              onClick={() => setCustomOpen((o) => !o)}
              className={`h-7 px-2.5 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer transition ${
                customOpen
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-border)]'
              }`}
            >
              <Plus className="w-3 h-3" />
              <span>MCP</span>
            </button>
            <button
              type="button"
              data-testid="connectors-close-btn"
              onClick={closeConnectors}
              className="rok-circle-btn !w-8 !h-8"
              aria-label={bi('关闭', 'Close', lang)}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Segmented Tabs + Search Bar */}
        <div className="px-4 sm:px-5 pt-2.5 pb-2 border-b border-[var(--rok-border-subtle)] flex items-center justify-between gap-2 overflow-x-auto rok-no-scrollbar shrink-0">
          <div className="inline-flex items-center gap-1 p-1 rounded-full bg-[var(--rok-bg-surface-2)]">
            {(
              [
                { id: 'catalog', zh: '全部应用', en: 'Apps' },
                ...(isAdmin ? [{ id: 'cua', zh: '桌面操控', en: 'Desktop CUA' }] : []),
                { id: 'accounts', zh: '已授权', en: 'Accounts' },
                { id: 'permissions', zh: 'Bot 权限', en: 'Permissions' },
              ] as Array<{ id: 'catalog' | 'cua' | 'accounts' | 'permissions'; zh: string; en: string }>
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                data-testid={`connectors-tab-${t.id}`}
                onClick={() => openConnectors(t.id)}
                className={`h-7 px-3 rounded-full text-[12px] font-medium shrink-0 cursor-pointer transition ${
                  tab === t.id
                    ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-[0_1px_3px_rgba(0,0,0,0.08)]'
                    : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
                }`}
              >
                {bi(t.zh, t.en, lang)}
              </button>
            ))}
          </div>

          {tab === 'catalog' && (
            <div className="hidden sm:flex items-center gap-2 h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] w-[220px] shrink-0 focus-within:ring-1 focus-within:ring-black/15 dark:focus-within:ring-white/20 transition">
              <Search className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={bi('搜索应用或 MCP…', 'Search apps & MCP…', lang)}
                className="w-full bg-transparent text-[12.5px] outline-none placeholder:text-[var(--rok-text-muted)]"
              />
            </div>
          )}
        </div>

        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
          {/* Import rokbot-app drawer */}
          {importOpen && (
            <form
              onSubmit={handleImportPackage}
              className="rok-enter-inline-card p-4 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5"
            >
              <div className="text-xs font-bold uppercase text-[var(--rok-text-secondary)]">
                {bi('导入 rokbot-app 清单 JSON', 'Import rokbot-app JSON', lang)}
              </div>
              <textarea
                rows={4}
                value={importJson}
                onChange={(e) => setImportJson(e.target.value)}
                placeholder='{"id":"my-app","name":"My App","version":"1.0.0","connectors":["github"]}'
                className="w-full p-2.5 rounded-xl bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
              />
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setImportOpen(false)} className="h-8 px-3 rounded-full text-xs">
                  {bi('取消', 'Cancel', lang)}
                </button>
                <button
                  type="submit"
                  className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
                >
                  {bi('导入', 'Import', lang)}
                </button>
              </div>
            </form>
          )}

          {/* Custom MCP drawer (Form | JSON editor) */}
          {customOpen && (
            <form
              data-testid="custom-mcp-editor"
              onSubmit={handleCreateCustom}
              className="rok-enter-inline-card p-4 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-bold uppercase text-[var(--rok-text-secondary)]">
                  {bi('添加自定义 MCP 服务', 'Add Custom MCP Server', lang)}
                </div>
                <div className="flex items-center gap-1 p-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px]">
                  <button
                    type="button"
                    data-testid="custom-mcp-mode-form"
                    onClick={() => switchCustomEditorMode('form')}
                    className={`h-6 px-2.5 rounded-full font-medium cursor-pointer ${
                      customEditorMode === 'form' ? 'bg-[var(--rok-bg-card)] shadow-xs' : 'text-[var(--rok-text-muted)]'
                    }`}
                  >
                    Form
                  </button>
                  <button
                    type="button"
                    data-testid="custom-mcp-mode-json"
                    onClick={() => switchCustomEditorMode('json')}
                    className={`h-6 px-2.5 rounded-full font-medium cursor-pointer ${
                      customEditorMode === 'json' ? 'bg-[var(--rok-bg-card)] shadow-xs' : 'text-[var(--rok-text-muted)]'
                    }`}
                  >
                    JSON
                  </button>
                </div>
              </div>

              {customEditorMode === 'json' ? (
                <textarea
                  rows={6}
                  data-testid="custom-mcp-json-input"
                  value={customJsonText}
                  onChange={(e) => setCustomJsonText(e.target.value)}
                  className="w-full p-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                />
              ) : (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <input
                      type="text"
                      required
                      data-testid="custom-mcp-name-input"
                      value={customName}
                      onChange={(e) => setCustomName(e.target.value)}
                      placeholder={bi('名称，如 Internal Docs', 'Name', lang)}
                      className="h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
                    />
                    <RokBotSelect
                      size="sm"
                      testId="custom-mcp-kind-select"
                      value={customKind}
                      options={
                        isAdmin
                          ? [
                              { value: 'mcp-http', label: 'HTTP / SSE MCP' },
                              { value: 'mcp-stdio', label: 'Local Stdio MCP' },
                            ]
                          : [{ value: 'mcp-http', label: 'HTTP / SSE MCP' }]
                      }
                      onChange={(val) => setCustomKind(val as 'mcp-http' | 'mcp-stdio')}
                      className="h-9"
                    />
                  </div>
                  {customKind === 'mcp-http' ? (
                    <input
                      type="url"
                      required
                      data-testid="custom-mcp-url-input"
                      value={customUrl}
                      onChange={(e) => setCustomUrl(e.target.value)}
                      placeholder="https://mcp.example.com/sse"
                      className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
                    />
                  ) : (
                    <div className="space-y-2">
                      <input
                        type="text"
                        required
                        data-testid="custom-mcp-cmd-input"
                        value={customCmd}
                        onChange={(e) => setCustomCmd(e.target.value)}
                        placeholder="npx -y @modelcontextprotocol/server-everything"
                        className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm font-mono outline-none"
                      />
                      <input
                        type="text"
                        data-testid="custom-mcp-args-input"
                        value={customArgs}
                        onChange={(e) => setCustomArgs(e.target.value)}
                        placeholder={bi('命令行参数（空格分隔，可选）', 'Args (space-separated, optional)', lang)}
                        className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                      />
                    </div>
                  )}
                </>
              )}
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setCustomOpen(false)} className="h-8 px-3 rounded-full text-xs">
                  {bi('取消', 'Cancel', lang)}
                </button>
                <button
                  type="submit"
                  data-testid="custom-mcp-submit-btn"
                  className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
                >
                  {bi('保存连接器', 'Save Connector', lang)}
                </button>
              </div>
            </form>
          )}

          {/* Featured CUA Driver Card (compact on catalog tab, rich inspector on cua tab) */}
          {(tab === 'catalog' || (tab === 'cua' && isAdmin)) && (
            <div
              data-testid="connectors-cua-card"
              className="p-3.5 rounded-[18px] bg-[var(--rok-bg-card)] border border-black/[0.06] dark:border-white/[0.08] shadow-[0_1px_3px_rgba(0,0,0,0.03)] space-y-3"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <ConnectorIconTile id="cua-driver" name="Desktop CUA" size="md" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[14.5px] font-semibold">
                        {bi('桌面操控 CUA', 'Desktop CUA', lang)}
                      </span>
                      {bridge?.cua ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--rok-success)]/12 text-[var(--rok-success)]">
                          <span className="w-1.5 h-1.5 rounded-full bg-current" />
                          {cuaComputer?.label || cuaComputer?.hostname || bi('本机已就绪', 'Ready', lang)}
                        </span>
                      ) : (
                        <span
                          data-testid="cua-browser-runtime-badge"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]"
                        >
                          <Monitor className="w-3 h-3" />
                          <span>{bi('Relay 调度', 'Relay ready', lang)}</span>
                        </span>
                      )}
                      {cuaStatus?.emergencyStopped && (
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[var(--rok-danger)]/15 text-[var(--rok-danger)]">
                          {bi('紧急停止中', 'Emergency Stopped', lang)}
                        </span>
                      )}
                    </div>
                    <p className="text-[12px] text-[var(--rok-text-secondary)] truncate mt-0.5">
                      {bi(
                        '屏幕采集、UI 树与键鼠操控（CmdOrCtrl+Shift+. 一键急停）',
                        'Screen capture, UI tree & input control (CmdOrCtrl+Shift+. to stop)',
                        lang,
                      )}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {tab === 'catalog' && (
                    <>
                      <button
                        type="button"
                        data-testid="cua-test-screenshot-btn"
                        disabled={cuaBusy}
                        onClick={() => void handleTestScreenshot()}
                        title={bi('测试截屏', 'Test Screenshot', lang)}
                        className="h-8 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[12px] font-medium hidden sm:inline-flex items-center gap-1.5 cursor-pointer transition"
                      >
                        <Camera className="w-3.5 h-3.5" />
                        <span>{bi('截屏', 'Shot', lang)}</span>
                      </button>
                      <button
                        type="button"
                        data-testid="cua-ui-tree-btn"
                        disabled={cuaBusy}
                        onClick={() => void handleInspectUiTree()}
                        title={bi('UI 树', 'UI Tree', lang)}
                        className="h-8 w-8 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] hidden sm:inline-flex items-center justify-center cursor-pointer transition"
                      >
                        <TreePine className="w-3.5 h-3.5" />
                      </button>
                    </>
                  )}
                  <RokBotSwitch
                    checked={cuaEnabled}
                    onChange={(next) => void handleToggleCua(next)}
                    ariaLabel="Toggle CUA Driver"
                    testId="cua-driver-switch"
                  />
                </div>
              </div>

              {/* Extended CUA Controls shown in Desktop CUA tab (or when previews/permissions active) */}
              {tab === 'cua' && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--rok-border-subtle)]">
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                    {bridge?.cua ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void bridge.cua!.openPermissionSettings('screenRecording')}
                          className={`px-2.5 py-1 rounded-full border flex items-center gap-1 cursor-pointer ${
                            cuaStatus?.permissions.screenRecording === 'granted'
                              ? 'border-[var(--rok-success)]/30 bg-[var(--rok-success)]/10 text-[var(--rok-success)]'
                              : 'border-[var(--rok-warning)]/30 bg-[var(--rok-warning)]/10 text-[var(--rok-warning)]'
                          }`}
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          <span>
                            {bi('屏幕录制', 'Screen Recording', lang)}:{' '}
                            {cuaStatus?.permissions.screenRecording ?? 'not-determined'}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void bridge.cua!.openPermissionSettings('accessibility')}
                          className={`px-2.5 py-1 rounded-full border flex items-center gap-1 cursor-pointer ${
                            cuaStatus?.permissions.accessibility === 'granted'
                              ? 'border-[var(--rok-success)]/30 bg-[var(--rok-success)]/10 text-[var(--rok-success)]'
                              : 'border-[var(--rok-warning)]/30 bg-[var(--rok-warning)]/10 text-[var(--rok-warning)]'
                          }`}
                        >
                          <Shield className="w-3.5 h-3.5" />
                          <span>
                            {bi('辅助功能', 'Accessibility', lang)}:{' '}
                            {cuaStatus?.permissions.accessibility ?? 'not-determined'}
                          </span>
                        </button>
                      </>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-testid="cua-test-screenshot-btn"
                      disabled={cuaBusy}
                      onClick={() => void handleTestScreenshot()}
                      className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold flex items-center gap-1.5 hover:opacity-85 cursor-pointer"
                    >
                      <Camera className="w-3.5 h-3.5" />
                      <span>{bi('测试截屏', 'Test Screenshot', lang)}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="cua-ui-tree-btn"
                      disabled={cuaBusy}
                      onClick={() => void handleInspectUiTree()}
                      className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold flex items-center gap-1.5 hover:opacity-85 cursor-pointer"
                    >
                      <TreePine className="w-3.5 h-3.5" />
                      <span>{bi('UI 树', 'UI Tree', lang)}</span>
                    </button>
                    {bridge?.cua && (
                      cuaStatus?.emergencyStopped ? (
                        <button
                          type="button"
                          onClick={() => void bridge.cua!.resetEmergencyStop().then(setCuaStatus)}
                          className="h-8 px-3 rounded-full bg-[var(--rok-success)] text-white text-xs font-semibold cursor-pointer"
                        >
                          {bi('恢复运行', 'Resume CUA', lang)}
                        </button>
                      ) : (
                        <button
                          type="button"
                          data-testid="cua-emergency-stop-btn"
                          onClick={() => void bridge.cua!.emergencyStop('ui').then(setCuaStatus)}
                          className="h-8 px-3 rounded-full bg-[var(--rok-danger)]/15 text-[var(--rok-danger)] text-xs font-semibold flex items-center gap-1 cursor-pointer"
                        >
                          <AlertOctagon className="w-3.5 h-3.5" />
                          <span>{bi('紧急停止', 'Emergency Stop', lang)}</span>
                        </button>
                      )
                    )}
                  </div>
                </div>
              )}

              {/* CUA Multi-Monitor Display Selector */}
              {(tab === 'cua' && (cuaStatus?.displays?.length ?? 0) > 0) && (
                <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--rok-border-subtle)] text-xs">
                  <label
                    htmlFor="cua-display-select"
                    className="font-semibold text-[var(--rok-text-secondary)] shrink-0"
                  >
                    {bi('目标显示器', 'Target Display', lang)} ({cuaStatus!.displays.length})
                  </label>
                  <RokBotSelect
                    id="cua-display-select"
                    size="sm"
                    testId="cua-display-select"
                    value={selectedDisplayId}
                    options={[
                      { value: '', label: bi('默认主显示器', 'Primary display (auto)', lang) },
                      ...cuaStatus!.displays.map((d, idx) => ({
                        value: d.id,
                        label: `${d.name || `${bi('显示器', 'Display', lang)} ${idx + 1}`} · ${d.width}×${d.height}${d.isPrimary ? ` (${bi('主屏', 'Primary', lang)})` : ''}`,
                      })),
                    ]}
                    onChange={(val) => setSelectedDisplayId(val)}
                    className="max-w-[260px]"
                  />
                </div>
              )}

              {cuaShotDataUrl && (
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => openLightbox([{ id: 'cua-shot', src: cuaShotDataUrl, name: 'cua-screenshot.png' }], 0)}
                    className="block rounded-[12px] overflow-hidden border border-[var(--rok-border)] cursor-zoom-in"
                  >
                    <img src={cuaShotDataUrl} alt="CUA test screenshot" className="max-h-48 object-contain" />
                  </button>
                </div>
              )}
              {cuaUiTreePreview && (
                <pre className="p-2.5 rounded-[12px] bg-[var(--rok-bg-code-block)] text-[11.5px] font-mono max-h-40 overflow-auto m-0">
                  {cuaUiTreePreview}
                </pre>
              )}

              {/* Collapsible Recent CUA Action Log */}
              {(tab === 'cua' && (bridge?.cua || cuaActionLog.length > 0 || tab === 'cua')) && (
                <div
                  data-testid="cua-action-log"
                  className="pt-2 border-t border-[var(--rok-border-subtle)] space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      data-testid="cua-action-log-toggle"
                      onClick={() => {
                        const next = !actionLogOpen;
                        setActionLogOpen(next);
                        if (next) void loadCuaActionLog();
                      }}
                      className="flex items-center gap-1.5 text-xs font-semibold text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer"
                    >
                      <History className="w-3.5 h-3.5" />
                      <span>
                        {bi('最近 CUA 操作日志', 'Recent CUA Action Log', lang)} (
                        {cuaActionLog.length || cuaStatus?.actionLogCount || 0})
                      </span>
                      <ChevronDown
                        className={`w-3.5 h-3.5 transition-transform duration-200 ${
                          actionLogOpen ? '' : '-rotate-90'
                        }`}
                      />
                    </button>
                    {actionLogOpen && bridge?.cua && (
                      <button
                        type="button"
                        data-testid="cua-action-log-refresh"
                        disabled={actionLogLoading}
                        onClick={() => void loadCuaActionLog()}
                        className="h-6 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3 h-3 ${actionLogLoading ? 'animate-spin' : ''}`} />
                        <span>{bi('刷新', 'Refresh', lang)}</span>
                      </button>
                    )}
                  </div>

                  {actionLogOpen && (
                    <div className="rok-enter-inline-card rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/50 max-h-44 overflow-y-auto divide-y divide-[var(--rok-border-subtle)] text-[11.5px]">
                      {cuaActionLog.length === 0 ? (
                        <div className="py-4 text-center text-[var(--rok-text-muted)]">
                          {bi('暂无 CUA 操作记录', 'No CUA actions recorded yet', lang)}
                        </div>
                      ) : (
                        cuaActionLog.map((entry) => (
                          <div
                            key={entry.id}
                            className="px-2.5 py-1.5 flex items-center justify-between gap-2"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`px-1.5 py-0 rounded text-[10px] font-bold uppercase ${
                                    entry.ok
                                      ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)]'
                                      : 'bg-[var(--rok-danger)]/15 text-[var(--rok-danger)]'
                                  }`}
                                >
                                  {entry.ok ? 'OK' : 'ERR'}
                                </span>
                                <span className="font-mono font-semibold truncate">
                                  {entry.action}
                                </span>
                                <span className="text-[10.5px] font-mono text-[var(--rok-text-muted)] shrink-0">
                                  {entry.durationMs}ms
                                </span>
                              </div>
                              {(entry.summary || entry.error) && (
                                <div className="text-[11px] text-[var(--rok-text-secondary)] truncate mt-0.5">
                                  {entry.error || entry.summary}
                                </div>
                              )}
                            </div>
                            <span className="text-[10.5px] text-[var(--rok-text-muted)] shrink-0">
                              {formatListTime(entry.timestampMs, lang)}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Catalog Tab */}
          {tab === 'catalog' && (
            <>
              {/* Installed Connectors */}
              {installed.length > 0 && (
                <div className="p-3.5 rounded-[18px] bg-[var(--rok-bg-card)] border border-black/[0.06] dark:border-white/[0.08] space-y-2">
                  <div className="text-[11.5px] font-semibold text-[var(--rok-text-muted)] px-0.5">
                    {bi('已添加应用与 MCP', 'Installed Apps & MCP', lang)} ({installed.length})
                  </div>
                  <div className="divide-y divide-[var(--rok-border-subtle)]">
                    {installed.map((conn) => (
                      <div key={conn.id} className="py-2.5 flex items-center justify-between gap-2.5">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <ConnectorIconTile id={conn.catalogId || conn.id} name={conn.name} size="sm" />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-[13.5px] font-semibold truncate">{conn.name}</span>
                              <span
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                  conn.status === 'connected'
                                    ? 'bg-[var(--rok-success)]'
                                    : conn.status === 'error'
                                      ? 'bg-[var(--rok-danger)]'
                                      : 'bg-[var(--rok-text-muted)]/50'
                                }`}
                              />
                              <span className="text-[11px] text-[var(--rok-text-muted)] truncate">
                                {conn.kind}
                              </span>
                            </div>
                            {conn.url && (
                              <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">{conn.url}</div>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              void api
                                .testConnector(conn.id)
                                .then((r) =>
                                  pushToast(
                                    r.ok
                                      ? bi(`${conn.name} 连接正常 (${r.toolCount ?? 0} 工具)`, `${conn.name} healthy`, lang)
                                      : r.error || 'Failed',
                                    r.ok ? 'success' : 'danger',
                                  ),
                                )
                                .catch((err) =>
                                  pushToast(err instanceof Error ? err.message : 'Test failed', 'danger'),
                                )
                            }
                            className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-xs font-medium cursor-pointer transition"
                          >
                            {bi('测试', 'Test', lang)}
                          </button>
                          <RokBotSwitch
                            size="sm"
                            checked={conn.enabled}
                            onChange={(checked) =>
                              void api.updateConnector(conn.id, { enabled: checked }).then(() => loadAll())
                            }
                          />
                          <button
                            type="button"
                            onClick={() => void api.deleteConnector(conn.id).then(() => loadAll())}
                            className="p-1.5 rounded-full text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] hover:bg-[var(--rok-danger)]/10 cursor-pointer transition"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Mobile search + Category pills */}
              <div className="space-y-2">
                <div className="sm:hidden flex items-center gap-2 h-9 px-3.5 rounded-full bg-[var(--rok-bg-surface-2)]">
                  <Search className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={bi('搜索 25+ 官方应用与本地 MCP…', 'Search 25+ apps & local MCP…', lang)}
                    className="w-full bg-transparent text-sm outline-none placeholder:text-[var(--rok-text-muted)]"
                  />
                </div>
                <div className="flex items-center gap-1.5 overflow-x-auto rok-no-scrollbar pb-0.5">
                  {CATEGORIES.filter((c) => isAdmin || c.id !== 'local').map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      data-testid={`connector-cat-${c.id}`}
                      onClick={() => setCategory(c.id)}
                      className={`h-7 px-3 rounded-full text-[12px] font-medium shrink-0 cursor-pointer transition ${
                        category === c.id
                          ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] shadow-xs'
                          : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
                      }`}
                    >
                      {bi(c.zh, c.en, lang)}
                    </button>
                  ))}
                </div>
              </div>

              {/* Icon-first App Catalog Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {filteredCatalog.map((item) => {
                  const isInstalled = installed.some(
                    (c) => c.catalogId === item.id || c.id === item.id,
                  );
                  return (
                    <div
                      key={item.id}
                      data-testid={`connector-card-${item.id}`}
                      className="group p-3 rounded-[16px] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)]/65 border border-black/[0.06] dark:border-white/[0.08] flex items-center gap-3 transition"
                    >
                      <ConnectorIconTile id={item.id} name={item.name} category={item.category} size="md" />
                      <div className="flex-1 min-w-0">
                        <div className="text-[13.5px] font-semibold truncate text-[var(--rok-text-primary)]">
                          {item.name}
                        </div>
                        <p className="text-[11.5px] text-[var(--rok-text-secondary)] truncate mt-0.5">
                          {item.description}
                        </p>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {item.authType === 'oauth' && (
                          <button
                            type="button"
                            data-testid={`connector-connect-${item.id}`}
                            disabled={busyConnId === item.id}
                            onClick={() => void handleConnectOAuthAccount(item.id, item.name)}
                            className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[var(--rok-text-primary)] text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 transition"
                          >
                            {busyConnId === item.id && <Loader2 className="w-3 h-3 animate-spin" />}
                            <span>{bi('授权', 'Connect', lang)}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid={`connector-install-${item.id}`}
                          disabled={isInstalled || busyConnId === item.id}
                          onClick={() => void handleInstallCatalog(item)}
                          title={isInstalled ? bi('已添加', 'Added', lang) : bi('添加', 'Add', lang)}
                          className={`h-7 px-2.5 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:cursor-default transition ${
                            isInstalled
                              ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                              : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-accent)] hover:text-[var(--rok-accent-text)]'
                          }`}
                        >
                          {isInstalled ? (
                            <Check className="w-3 h-3" />
                          ) : busyConnId === item.id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : null}
                          <span>{isInstalled ? bi('已添加', 'Added', lang) : bi('添加', 'Add', lang)}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {/* Accounts Tab */}
          {tab === 'accounts' && (
            <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-black/[0.06] dark:border-white/[0.08] space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[var(--rok-text-secondary)]">
                  {bi('OAuth 账号管理', 'OAuth Accounts', lang)} ({accounts.length})
                </span>
                <button
                  type="button"
                  onClick={() => void loadAll()}
                  className="text-xs text-[var(--rok-text-primary)] flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{bi('刷新', 'Refresh', lang)}</span>
                </button>
              </div>
              {accounts.length === 0 ? (
                <p className="text-xs text-[var(--rok-text-muted)]">
                  {bi('尚未授权任何外部账号，可在目录中点击“授权”。', 'No OAuth accounts connected yet.', lang)}
                </p>
              ) : (
                <div className="divide-y divide-[var(--rok-border-subtle)]">
                  {accounts.map((acc) => (
                    <div key={acc.id} className="py-2.5 flex items-center justify-between gap-2.5">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <ConnectorIconTile id={acc.connectorId} size="sm" />
                        <div className="min-w-0">
                          <div className="text-sm font-medium truncate">
                            {acc.label || acc.email || acc.connectorId}
                          </div>
                          <div className="text-xs text-[var(--rok-text-muted)]">
                            {acc.connectorId} · {acc.status}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        data-testid={`connector-disconnect-${acc.id}`}
                        disabled={busyAccountId === acc.id}
                        onClick={() => void handleDisconnectAccount(acc.connectorId, acc.id)}
                        className="text-[var(--rok-danger)] text-xs font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        {busyAccountId === acc.id && <Loader2 className="w-3 h-3 animate-spin" />}
                        <span>{bi('断开', 'Disconnect', lang)}</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Per-bot Allow/Ask/Deny Permissions Matrix Tab */}
          {tab === 'permissions' && (
            <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-4">
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-semibold">
                  {bi('选择 Bot 配置工具权限策略', 'Select Bot tool permissions', lang)}
                </span>
                <RokBotSelect
                  size="sm"
                  value={permAgentId}
                  options={agents.map((a) => ({ value: a.id, label: a.name }))}
                  onChange={(val) => setPermAgentId(val)}
                  className="h-9"
                />
              </div>

              {botPerms && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between py-2 border-b border-[var(--rok-border-subtle)]">
                    <span className="text-sm font-medium">{bi('默认策略', 'Default policy', lang)}</span>
                    <RokBotSelect
                      size="sm"
                      value={botPerms.defaultLevel}
                      options={[
                        { value: 'allow', label: bi('自动允许', 'Allow', lang) },
                        { value: 'ask', label: bi('每次询问', 'Ask', lang) },
                        { value: 'deny', label: bi('禁止调用', 'Deny', lang) },
                      ]}
                      onChange={(val) => {
                        const lvl = val as ToolPermissionLevel;
                        setBotPerms({ ...botPerms, defaultLevel: lvl });
                        void api.updateBotToolPermissions(permAgentId, { defaultLevel: lvl });
                      }}
                    />
                  </div>

                  {['cua-driver', ...installed.map((c) => c.id)].map((cid) => {
                    const current = botPerms.connectors[cid] ?? botPerms.defaultLevel;
                    return (
                      <div key={cid} className="flex items-center justify-between py-1.5 text-sm">
                        <span className="font-mono text-xs">{cid}</span>
                        <div className="flex items-center gap-1 bg-[var(--rok-bg-surface-2)] p-0.5 rounded-full">
                          {(['allow', 'ask', 'deny'] as ToolPermissionLevel[]).map((lvl) => (
                            <button
                              key={lvl}
                              type="button"
                              onClick={() => void handleUpdatePermission('connector', cid, lvl)}
                              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold cursor-pointer ${
                                current === lvl
                                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                                  : 'text-[var(--rok-text-secondary)]'
                              }`}
                            >
                              {lvl === 'allow'
                                ? bi('允许', 'Allow', lang)
                                : lvl === 'ask'
                                  ? bi('询问', 'Ask', lang)
                                  : bi('拒绝', 'Deny', lang)}
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {/* Manual OAuth fallback drawer */}
          {manualOAuth && (
            <form
              data-testid="connector-manual-oauth-form"
              onSubmit={handleManualOAuthConnect}
              className="rok-enter-inline-card p-4 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5"
            >
              <div className="text-xs font-bold text-[var(--rok-text-secondary)]">
                {bi(`手动完成 ${manualOAuth.name} 授权`, `Complete ${manualOAuth.name} authorization`, lang)}
              </div>
              <p className="text-xs text-[var(--rok-text-muted)] m-0">{manualOAuth.reason}</p>
              <input
                type="text"
                value={manualToken}
                onChange={(e) => setManualToken(e.target.value)}
                placeholder={bi('输入令牌 / 授权码（可选）', 'Token or auth code (optional)', lang)}
                className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setManualOAuth(null);
                    setManualToken('');
                  }}
                  className="h-8 px-3 rounded-full text-xs cursor-pointer"
                >
                  {bi('取消', 'Cancel', lang)}
                </button>
                <button
                  type="submit"
                  className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
                >
                  {bi('连接', 'Connect', lang)}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
