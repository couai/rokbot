import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  AgentSummary,
  BotToolPermissions,
  ConnectorAccount,
  ConnectorCatalogItem,
  ConnectorCategory,
  InstalledConnector,
  ToolPermissionLevel,
} from '@rokbot/protocol';
import { bi, formatListTime } from '@/lib/i18n';
import { isAdminAccount } from '@/lib/permissions';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import {
  api,
  type ComposioGatewayStatus,
  type ComposioToolkitItem,
  type ComputerNodeInfo,
  type LoadedConnectorPackInfo,
} from '@/transport';
import { getDesktopBridge, type CuaActionLogEntry } from '@/transport/desktop-bridge';
import { formatShortcutDisplay } from '@/components/settings/ShortcutRecorder';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';
import type { ConnectorsTab } from '@/stores/ui-store';
import { ConnectorAuthModal, type ConnectorAuthModalTarget } from './ConnectorAuthModal';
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
  { id: 'gitea', name: 'Gitea / Forgejo', description: '自托管 Gitea / Forgejo 仓库、Issues 与 PR', category: 'dev', transport: 'http', authType: 'api-key', connectionMode: 'token', official: true },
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

export interface ConnectorsCenterContentProps {
  embedded?: boolean;
  initialTab?: Exclude<ConnectorsTab, 'cua'>;
  onClose?: () => void;
}

function customMcpCredentials(doc: Record<string, unknown>) {
  const auth = doc.auth;
  const headers = doc.headers ?? (doc.config as Record<string, unknown> | undefined)?.headers;
  if (auth !== undefined && (!auth || typeof auth !== 'object' || Array.isArray(auth))) {
    throw new Error('MCP auth must be a JSON object');
  }
  if (headers !== undefined && (!headers || typeof headers !== 'object' || Array.isArray(headers) ||
      Object.values(headers).some((v) => typeof v !== 'string'))) {
    throw new Error('MCP headers must be a JSON object with string values');
  }
  return {
    ...(auth ? { auth: auth as Record<string, unknown> } : {}),
    ...(headers ? { headers: headers as Record<string, string> } : {}),
  };
}

const EMPTY_CONNECTOR_AGENTS: AgentSummary[] = [];

export const ConnectorsCenterContent: React.FC<ConnectorsCenterContentProps> = ({
  embedded = false,
  initialTab = 'catalog',
  onClose,
}) => {
  const storeOpen = useUiStore((s) => s.connectorsOpen);
  const storeTab = useUiStore((s) => s.connectorsTab);
  const openConnectors = useUiStore((s) => s.openConnectors);
  const closeConnectors = useUiStore((s) => s.closeConnectors);
  const [embeddedTab, setEmbeddedTab] = useState<ConnectorsTab>(initialTab);
  const isActive = embedded || storeOpen;
  const tab = embedded ? embeddedTab : storeTab;
  const cuaStatus = useUiStore((s) => s.cuaStatus);
  const setCuaStatus = useUiStore((s) => s.setCuaStatus);
  const cuaEmergencyStopShortcut = useUiStore((s) => s.cuaEmergencyStopShortcut);
  const openLightbox = useUiStore((s) => s.openLightbox);
  const openSettings = useUiStore((s) => s.openSettings);
  const pushToast = useUiStore((s) => s.pushToast);
  const pluginRuntimeRevision = useUiStore((s) => s.pluginRuntimeRevision);

  const handleClose = useCallback(() => {
    if (onClose) onClose();
    else closeConnectors();
  }, [onClose, closeConnectors]);

  const handleSelectTab = useCallback(
    (next: ConnectorsTab) => {
      if (embedded) {
        if (next === 'cua') {
          openSettings('computer-control');
        } else {
          setEmbeddedTab(next);
        }
      } else {
        openConnectors(next);
      }
    },
    [embedded, openConnectors, openSettings],
  );

  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const isAdmin = isAdminAccount(activeAccount);
  const agents = useRosterStore((s) => (isActive ? s.agents : EMPTY_CONNECTOR_AGENTS));
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const loadAllSeqRef = useRef(0);

  const [category, setCategory] = useState<'all' | ConnectorCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [catalog, setCatalog] = useState<ConnectorCatalogItem[]>(FALLBACK_CATALOG);
  const [installed, setInstalled] = useState<InstalledConnector[]>([]);
  const [accounts, setAccounts] = useState<ConnectorAccount[]>([]);
  const [computers, setComputers] = useState<ComputerNodeInfo[]>([]);

  const [customOpen, setCustomOpen] = useState(false);
  const [editingMcpId, setEditingMcpId] = useState<string>();
  const [customAuth, setCustomAuth] = useState<Record<string, unknown>>({});
  const [customHeaders, setCustomHeaders] = useState('');
  const [customEditorMode, setCustomEditorMode] = useState<'form' | 'json'>('form');
  const [customName, setCustomName] = useState('');
  const [customKind, setCustomKind] = useState<'mcp-http' | 'http-api' | 'mcp-stdio'>('mcp-http');
  const [customUrl, setCustomUrl] = useState('');
  const [customHttpActions, setCustomHttpActions] = useState('');
  const [customCmd, setCustomCmd] = useState('');
  const [customArgs, setCustomArgs] = useState('');
  const [customEnvJson, setCustomEnvJson] = useState('{}');
  const [customJsonText, setCustomJsonText] = useState('');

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
  const [authModalTarget, setAuthModalTarget] = useState<ConnectorAuthModalTarget | null>(null);

  // Gateways & hot-reload connector plugins state
  const [composioStatus, setComposioStatus] = useState<ComposioGatewayStatus | null>(null);
  const [composioApiKey, setComposioApiKey] = useState('');
  const [composioBaseUrl, setComposioBaseUrl] = useState('https://backend.composio.dev/api/v3.1');
  const [composioBusy, setComposioBusy] = useState(false);
  const [composioTestMsg, setComposioTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [composioSearch, setComposioSearch] = useState('');
  const [composioToolkits, setComposioToolkits] = useState<ComposioToolkitItem[]>([]);
  const [pluginPacks, setPluginPacks] = useState<LoadedConnectorPackInfo[]>([]);
  const [pluginInstallMode, setPluginInstallMode] = useState<'json' | 'url'>('json');
  const [pluginJsonText, setPluginJsonText] = useState('');
  const [pluginBundleUrl, setPluginBundleUrl] = useState('');
  const [pluginSha256, setPluginSha256] = useState('');
  const [pluginBusy, setPluginBusy] = useState(false);

  const bridge = getDesktopBridge();
  const isMac =
    bridge?.platform === 'darwin' ||
    (typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent || ''));
  const cuaStopDisplay = cuaEmergencyStopShortcut.trim()
    ? formatShortcutDisplay(cuaEmergencyStopShortcut, lang, isMac)
    : '';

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
    const seq = ++loadAllSeqRef.current;
    const [catRes, instRes, accRes, compRes, gwRes, plugRes] = await Promise.allSettled([
      api.getConnectorsCatalog(),
      api.listConnectors(),
      api.listConnectorAccounts(),
      api.getComputers(),
      typeof api.getConnectorGateways === 'function' ? api.getConnectorGateways() : Promise.resolve(null),
      typeof api.listConnectorPlugins === 'function' ? api.listConnectorPlugins() : Promise.resolve(null),
    ]);
    if (seq !== loadAllSeqRef.current) return;
    if (catRes.status === 'fulfilled' && catRes.value.length > 0) {
      setCatalog(catRes.value);
    }
    if (instRes.status === 'fulfilled') setInstalled(instRes.value);
    if (accRes.status === 'fulfilled') setAccounts(accRes.value);
    if (compRes.status === 'fulfilled') setComputers(compRes.value.computers ?? []);
    if (gwRes.status === 'fulfilled' && gwRes.value?.composio) {
      setComposioStatus(gwRes.value.composio);
      if (gwRes.value.composio.baseUrl) setComposioBaseUrl(gwRes.value.composio.baseUrl);
    }
    if (plugRes.status === 'fulfilled' && plugRes.value?.packs) {
      setPluginPacks(plugRes.value.packs);
    }
    if (bridge?.cua) {
      void bridge.cua
        .status()
        .then((st) => {
          if (seq === loadAllSeqRef.current) setCuaStatus(st);
        })
        .catch(() => undefined);
      void loadCuaActionLog();
    }
  }, [bridge, loadCuaActionLog, setCuaStatus]);

  useEffect(() => {
    if (!isActive) {
      loadAllSeqRef.current += 1;
      return;
    }
    void loadAll();
    return () => {
      loadAllSeqRef.current += 1;
    };
  }, [isActive, loadAll, pluginRuntimeRevision]);

  useEffect(() => {
    if (!isActive || typeof window === 'undefined') return;
    const onUpdated = () => {
      void loadAll();
    };
    window.addEventListener('rokbot:connectors-updated', onUpdated);
    return () => window.removeEventListener('rokbot:connectors-updated', onUpdated);
  }, [isActive, loadAll]);

  useEffect(() => {
    if (!permAgentId && agents.length > 0) {
      setPermAgentId(selectedAgentId || agents[0]!.id);
    }
  }, [agents, permAgentId, selectedAgentId]);

  useEffect(() => {
    if (!isActive || !permAgentId) return;
    let cancelled = false;
    void api
      .getBotToolPermissions(permAgentId)
      .then((perms) => {
        if (!cancelled) setBotPerms(perms);
      })
      .catch(() => {
        if (!cancelled) {
          setBotPerms({
            agentId: permAgentId,
            defaultLevel: 'ask',
            tools: {},
            connectors: {},
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isActive, permAgentId]);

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

  if (!embedded && !storeOpen) return null;

  const cuaComputer = computers.find((c) => c.connected);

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
        kind: (item as ConnectorCatalogItem & { kind?: string }).kind || (item.transport === 'stdio' ? 'mcp-stdio' : item.authType === 'oauth' ? 'oauth' : 'mcp-http'),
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

  const handleConnectOAuthAccount = async (item: ConnectorCatalogItem) => {
    setBusyConnId(item.id);
    try {
      // Pure token / app-secret apps open the credential modal straight away
      if (item.connectionMode === 'token' || item.connectionMode === 'app-secret') {
        setAuthModalTarget({
          id: item.id,
          name: item.name,
          catalogItem: item,
        });
        return;
      }

      try {
        const beginRes = await api.beginConnectorOAuth(item.id, {
          label: `${item.name} Account`,
          returnTo: 'client',
        });
        const authUrl = beginRes?.authorizeUrl || beginRes?.authUrl || beginRes?.url;
        if (!authUrl && beginRes?.account) {
          pushToast(bi(`已授权连接 ${item.name}`, `Connected ${item.name}`, lang), 'success');
          await loadAll();
          return;
        }
        if (authUrl) {
          setAuthModalTarget({
            id: item.id,
            name: item.name,
            catalogItem: item,
            setupInfo: beginRes,
            initialAuthUrl: authUrl,
            initialState: beginRes.state,
          });
          return;
        }
        setAuthModalTarget({
          id: item.id,
          name: item.name,
          catalogItem: item,
          setupInfo: beginRes,
        });
      } catch (err) {
        setAuthModalTarget({
          id: item.id,
          name: item.name,
          catalogItem: item,
          setupInfo: {
            reason: err instanceof Error ? err.message : undefined,
            composioConfigured: Boolean(composioStatus?.enabled),
            composioToolkit: item.composioToolkit,
            mcpEndpointUrl: item.mcpEndpointUrl,
            authFields: item.authFields,
            tokenGuideUrl: item.tokenGuideUrl,
            defaults: item.oauthProvider,
          },
        });
      }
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

  const handleSaveComposio = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setComposioBusy(true);
    setComposioTestMsg(null);
    try {
      const res = await api.saveComposioGateway({
        ...(composioApiKey.trim() ? { apiKey: composioApiKey.trim() } : {}),
        baseUrl: composioBaseUrl.trim() || undefined,
        enabled: true,
      });
      setComposioStatus(res.composio);
      setComposioApiKey('');
      pushToast(bi('Composio 网关配置已保存', 'Composio gateway saved', lang), 'success');
      await loadAll();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Save failed', 'danger');
    } finally {
      setComposioBusy(false);
    }
  };

  const handleTestComposio = async () => {
    setComposioBusy(true);
    setComposioTestMsg(null);
    try {
      const res = await api.testComposioGateway();
      setComposioTestMsg({
        ok: res.ok,
        text: res.ok
          ? bi(`连接正常 (${res.latencyMs}ms)`, `Healthy (${res.latencyMs}ms)`, lang)
          : res.error || bi('连接失败', 'Connection failed', lang),
      });
    } catch (err) {
      setComposioTestMsg({ ok: false, text: err instanceof Error ? err.message : 'Test failed' });
    } finally {
      setComposioBusy(false);
    }
  };

  const handleSearchComposioToolkits = async () => {
    setComposioBusy(true);
    try {
      const res = await api.listComposioToolkits(composioSearch);
      setComposioToolkits(res.toolkits ?? []);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Load toolkits failed', 'danger');
    } finally {
      setComposioBusy(false);
    }
  };

  const handleHotReloadPlugins = async () => {
    setPluginBusy(true);
    try {
      const res = await api.reloadConnectorPlugins();
      setPluginPacks(res.packs ?? []);
      await loadAll();
      pushToast(
        bi(
          `已热更新重载（rev ${res.revision}，共 ${res.catalogCount} 个应用）`,
          `Hot reloaded (rev ${res.revision}, ${res.catalogCount} apps)`,
          lang,
        ),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Reload failed', 'danger');
    } finally {
      setPluginBusy(false);
    }
  };

  const handleInstallConnectorPlugin = async (e: React.FormEvent) => {
    e.preventDefault();
    setPluginBusy(true);
    try {
      if (pluginInstallMode === 'json') {
        const parsed = JSON.parse(pluginJsonText) as Record<string, unknown>;
        await api.installConnectorPlugin({ manifest: parsed });
        setPluginJsonText('');
      } else {
        if (!pluginBundleUrl.trim()) {
          setPluginBusy(false);
          return;
        }
        await api.installConnectorPlugin({
          bundleUrl: pluginBundleUrl.trim(),
          ...(pluginSha256.trim() ? { sha256: pluginSha256.trim() } : {}),
        });
        setPluginBundleUrl('');
        setPluginSha256('');
      }
      await loadAll();
      pushToast(bi('连接器插件已安装并热加载', 'Connector plugin installed & hot-loaded', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Install failed', 'danger');
    } finally {
      setPluginBusy(false);
    }
  };

  const handleDeleteConnectorPlugin = async (packId: string) => {
    setPluginBusy(true);
    try {
      await api.deleteConnectorPlugin(packId);
      await loadAll();
      pushToast(bi('连接器插件已卸载', 'Connector plugin removed', lang), 'info');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Remove failed', 'danger');
    } finally {
      setPluginBusy(false);
    }
  };

  const resetCustomEditor = (conn?: InstalledConnector) => {
    setEditingMcpId(conn?.id);
    setCustomName(conn?.name ?? '');
    setCustomUrl(conn?.url ?? '');
    setCustomKind(conn?.kind === 'http-api' ? 'http-api' : 'mcp-http');
    setCustomAuth({});
    setCustomHeaders('');
    const existingActions = (conn?.config as Record<string, unknown> | undefined)?.httpActions;
    setCustomHttpActions(existingActions && typeof existingActions === 'object' ? JSON.stringify(existingActions, null, 2) : '');
    setCustomCmd('');
    setCustomArgs('');
    setCustomEnvJson('{}');
    setCustomJsonText('');
    setCustomEditorMode('form');
    setCustomOpen(Boolean(conn));
  };

  const customFormDocument = (): Record<string, unknown> => ({
    name: customName.trim(),
    kind: customKind,
    ...(!editingMcpId ? { category: 'custom', enabled: true } : {}),
    ...(customKind === 'mcp-http' || customKind === 'http-api'
      ? {
          url: customUrl.trim(),
          ...(Object.keys(customAuth).length ? { auth: customAuth } : {}),
          ...(customHeaders.trim() ? { headers: JSON.parse(customHeaders) } : {}),
          ...(customHttpActions.trim() ? { httpActions: JSON.parse(customHttpActions) } : {}),
        }
      : {
          command: customCmd.trim(),
          ...(customArgs.trim() ? { args: customArgs.trim().split(/\s+/) } : {}),
          ...(customEnvJson !== '{}' ? { env: JSON.parse(customEnvJson) } : {}),
        }),
  });

  const switchCustomEditorMode = (nextMode: 'form' | 'json') => {
    if (nextMode === 'json' && customEditorMode === 'form') {
      try {
        setCustomJsonText(JSON.stringify(customFormDocument(), null, 2));
      } catch {
        pushToast(bi('请求头或 HTTP 动作 JSON 无效', 'Invalid headers or HTTP actions JSON', lang), 'warning');
        return;
      }
    } else if (nextMode === 'form' && customEditorMode === 'json') {
      try {
        const parsed = JSON.parse(customJsonText) as Record<string, unknown>;
        const { auth, headers } = customMcpCredentials(parsed);
        setCustomAuth(auth ?? {});
        setCustomHeaders(headers ? JSON.stringify(headers, null, 2) : '');
        setCustomHttpActions(parsed.httpActions && typeof parsed.httpActions === 'object' ? JSON.stringify(parsed.httpActions, null, 2) : '');
        if (typeof parsed.name === 'string') setCustomName(parsed.name);
        if (!editingMcpId && (parsed.kind === 'mcp-stdio' || parsed.kind === 'mcp-http' || parsed.kind === 'http-api')) setCustomKind(parsed.kind);
        if (typeof parsed.url === 'string') setCustomUrl(parsed.url);
        if (typeof parsed.command === 'string') setCustomCmd(parsed.command);
        if (Array.isArray(parsed.args)) setCustomArgs(parsed.args.map(String).join(' '));
        if (parsed.env && typeof parsed.env === 'object') setCustomEnvJson(JSON.stringify(parsed.env, null, 2));
      } catch {
        pushToast(bi('JSON 格式无效，已保留表单内容', 'Invalid JSON; keeping form fields', lang), 'warning');
        return;
      }
    }
    setCustomEditorMode(nextMode);
  };

  const handleSaveCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const doc = customEditorMode === 'json' ? JSON.parse(customJsonText) as Record<string, unknown> : customFormDocument();
      if (typeof doc?.name !== 'string' || !doc.name.trim()) {
        pushToast(bi('请填写名称', 'Name is required', lang), 'warning');
        return;
      }
      const kind = editingMcpId ? (customKind === 'http-api' ? 'http-api' : 'mcp-http') : String(doc.kind || 'mcp-http');
      const isHttpKind = kind === 'mcp-http' || kind === 'http-api';
      const fields = {
        name: doc.name.trim(),
        ...(typeof doc.url === 'string' ? { url: doc.url.trim() } : {}),
        ...(isHttpKind
          ? {
              ...customMcpCredentials(doc),
              ...(doc.httpActions && typeof doc.httpActions === 'object' ? { httpActions: doc.httpActions } : {}),
            }
          : {
              ...(typeof doc.command === 'string' ? { command: doc.command } : {}),
              ...(doc.env || doc.args ? { config: { env: doc.env, args: doc.args } } : {}),
            }),
      };
      if (isHttpKind && !fields.url) {
        pushToast(bi('请填写服务地址', 'Endpoint URL is required', lang), 'warning');
        return;
      }
      if (editingMcpId) await api.updateConnector(editingMcpId, fields);
      else await api.installConnector({ ...fields, kind, category: 'custom', enabled: true });
      resetCustomEditor();
      await loadAll();
      pushToast(editingMcpId ? bi('连接器已保存，请测试连接', 'Connector saved. Test the connection.', lang)
        : bi('已添加自定义连接器', 'Custom connector added', lang), 'success');
    } catch (err) {
      pushToast(err instanceof SyntaxError ? bi('MCP 配置 JSON 无效', 'Invalid MCP configuration JSON', lang)
        : err instanceof Error ? err.message : 'Save failed', 'danger');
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
    const nextConnectors: Record<string, ToolPermissionLevel> = { ...botPerms.connectors };
    const nextTools: Record<string, ToolPermissionLevel> = { ...botPerms.tools };
    const connectorsPatch: Record<string, ToolPermissionLevel | 'inherit'> = {};
    const toolsPatch: Record<string, ToolPermissionLevel | 'inherit'> = {};
    if (targetKind === 'connector') {
      nextConnectors[key] = level;
      connectorsPatch[key] = level;
      if (key === 'computer') {
        delete nextConnectors['cua-driver'];
        connectorsPatch['cua-driver'] = 'inherit';
      }
      const isCua = key === 'computer' || key === 'cua-driver';
      const childKeys = isCua
        ? [
            'computer_observe',
            'computer_zoom',
            'computer_act',
            'computer_window',
            'computer_displays',
            'computer_permissions',
            'computer_driver',
          ]
        : Object.keys(botPerms.tools ?? {}).filter((k) => {
            const safeKey = key.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^[_-]+|[_-]+$/g, '') || 'conn';
            return (
              k.startsWith(`${key}:`) ||
              k.startsWith(`${key}__`) ||
              k.startsWith(`conn_${key}__`) ||
              k.startsWith(`conn_${safeKey}__`)
            );
          });
      for (const k of childKeys) {
        if (k in nextTools) {
          delete nextTools[k];
          toolsPatch[k] = 'inherit';
        }
      }
    } else {
      nextTools[key] = level;
      toolsPatch[key] = level;
    }
    const next: BotToolPermissions = {
      ...botPerms,
      connectors: nextConnectors,
      tools: nextTools,
    };
    setBotPerms(next);
    try {
      const saved = await api.updateBotToolPermissions(permAgentId, {
        ...(Object.keys(connectorsPatch).length > 0 ? { connectors: connectorsPatch } : {}),
        ...(Object.keys(toolsPatch).length > 0 ? { tools: toolsPatch } : {}),
      });
      if (saved) setBotPerms(saved);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    }
  };

  const tabItems = (
    [
      { id: 'catalog', zh: '全部应用', en: 'Apps' },
      { id: 'accounts', zh: '已授权', en: 'Accounts' },
      { id: 'permissions', zh: 'Bot 权限', en: 'Permissions' },
      ...(isAdmin ? [{ id: 'gateways', zh: '网关与插件', en: 'Gateways' }] : []),
    ] as Array<{ id: 'catalog' | 'cua' | 'accounts' | 'permissions' | 'gateways'; zh: string; en: string }>
  );

  const actionButtons = (
    <>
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
        onClick={() => customOpen ? resetCustomEditor() : setCustomOpen(true)}
        className={`h-7 px-2.5 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer transition ${
          customOpen
            ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
            : 'border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] hover:bg-[var(--rok-border)]'
        }`}
      >
        <Plus className="w-3 h-3" />
        <span>MCP</span>
      </button>
    </>
  );

  const contentInner = (
    <>
      {embedded ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[var(--rok-border-subtle)]">
          <div className="inline-flex items-center gap-1 p-1 rounded-full bg-[var(--rok-bg-surface-2)] overflow-x-auto rok-no-scrollbar">
            {tabItems.map((t) => (
              <button
                key={t.id}
                type="button"
                data-testid={`connectors-tab-${t.id}`}
                onClick={() => handleSelectTab(t.id)}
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
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {tab === 'catalog' && (
              <div className="flex items-center gap-2 h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] w-[180px] sm:w-[200px] shrink-0 focus-within:ring-1 focus-within:ring-black/15 dark:focus-within:ring-white/20 transition">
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
            {actionButtons}
          </div>
        </div>
      ) : (
        <>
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
                  handleClose();
                  openSettings('plugins');
                }}
                className="h-8 px-3 rounded-full text-[12px] font-medium text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)] hover:text-[var(--rok-text-primary)] hidden md:inline-flex items-center cursor-pointer transition"
              >
                <span>{bi('插件市场', 'Plugins', lang)}</span>
              </button>
              {actionButtons}
              <button
                type="button"
                data-testid="connectors-close-btn"
                onClick={handleClose}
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
              {tabItems.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  data-testid={`connectors-tab-${t.id}`}
                  onClick={() => handleSelectTab(t.id)}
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
        </>
      )}

      <div className={embedded ? 'pt-4 space-y-4' : 'flex-1 overflow-y-auto p-4 sm:p-5 space-y-4'}>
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
              onSubmit={handleSaveCustom}
              className="rok-enter-inline-card p-4 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-bold uppercase text-[var(--rok-text-secondary)]">
                  {editingMcpId ? bi('编辑 MCP 服务', 'Edit MCP Server', lang) : bi('添加自定义 MCP 服务', 'Add Custom MCP Server', lang)}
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
                      disabled={Boolean(editingMcpId)}
                      value={customKind}
                      options={
                        isAdmin
                          ? [
                              { value: 'mcp-http', label: 'HTTP / SSE MCP' },
                              { value: 'http-api', label: bi('声明式 REST (HTTP Actions)', 'Declarative REST (HTTP Actions)', lang) },
                              { value: 'mcp-stdio', label: 'Local Stdio MCP' },
                            ]
                          : [
                              { value: 'mcp-http', label: 'HTTP / SSE MCP' },
                              { value: 'http-api', label: bi('声明式 REST (HTTP Actions)', 'Declarative REST (HTTP Actions)', lang) },
                            ]
                      }
                      onChange={(val) => setCustomKind(val as 'mcp-http' | 'http-api' | 'mcp-stdio')}
                      className="h-9"
                    />
                  </div>
                  {customKind === 'mcp-http' || customKind === 'http-api' ? (
                    <>
                      <input
                        type="url"
                        required
                        data-testid="custom-mcp-url-input"
                        value={customUrl}
                        onChange={(e) => setCustomUrl(e.target.value)}
                        placeholder={customKind === 'http-api' ? 'https://gitea.example.com' : 'https://mcp.example.com/sse'}
                        className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
                      />
                      <input
                        type="password"
                        autoComplete="off"
                        data-testid="custom-mcp-token-input"
                        value={String(customAuth.bearerToken ?? '')}
                        onChange={(e) => setCustomAuth({ ...customAuth, bearerToken: e.target.value.trim() || undefined })}
                        placeholder={bi('Bearer Token / API Key（可选）', 'Bearer token / API key (optional)', lang)}
                        className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-sm outline-none"
                      />
                      <textarea
                        rows={2}
                        data-testid="custom-mcp-headers-input"
                        value={customHeaders}
                        onChange={(e) => setCustomHeaders(e.target.value)}
                        placeholder={bi('请求头（JSON，可选）', 'Headers (JSON, optional)', lang)}
                        className="w-full p-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                      />
                      {customKind === 'http-api' && (
                        <textarea
                          rows={4}
                          data-testid="custom-http-actions-input"
                          value={customHttpActions}
                          onChange={(e) => setCustomHttpActions(e.target.value)}
                          placeholder={'{\n  "list_items": { "method": "GET", "urlTemplate": "{{config.baseUrl}}/api/v1/items", "fields": ["id", "title"] }\n}'}
                          className="w-full p-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                        />
                      )}
                      {editingMcpId && <p className="text-xs text-[var(--rok-text-muted)]">
                        {bi('凭据和请求头留空时保留原值。', 'Leave credentials and headers blank to keep them.', lang)}
                      </p>}
                    </>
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
                <button type="button" onClick={() => resetCustomEditor()} className="h-8 px-3 rounded-full text-xs">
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

          {/* Native Computer Control lives under Settings -> Computers & Desktop Control */}
          {tab === 'cua' && isAdmin && (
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
                      {cuaStopDisplay
                        ? bi(
                            `屏幕采集、UI 树与键鼠操控（${cuaStopDisplay} 一键急停）`,
                            `Screen capture, UI tree & input control (${cuaStopDisplay} to stop)`,
                            lang,
                          )
                        : bi(
                            '屏幕采集、UI 树与键鼠操控（全局急停快捷键暂未配置）',
                            'Screen capture, UI tree & input control (global stop shortcut not set)',
                            lang,
                          )}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 font-semibold">
                    {bi('默认已开启', 'Enabled by default', lang)}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (!embedded) handleClose();
                      openSettings('computer-control');
                    }}
                    className="h-7 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] text-[11.5px] font-semibold cursor-pointer"
                  >
                    {bi('前往配置', 'Configure', lang)}
                  </button>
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
                                {conn.status === 'auth-required' ? bi('需要授权', 'Auth required', lang) : conn.kind}
                              </span>
                            </div>
                            {conn.url && (
                              <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">{conn.url}</div>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {conn.kind === 'mcp-http' && (!conn.catalogId || conn.category === 'custom') && (isAdmin || Boolean(conn.ownerUserId)) && (
                            <button
                              type="button"
                              data-testid={`custom-mcp-edit-${conn.id}`}
                              onClick={() => resetCustomEditor(conn)}
                              className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-medium cursor-pointer"
                            >
                              {bi('编辑', 'Edit', lang)}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              void api
                                .testConnector(conn.id)
                                .then(async (r) => { await loadAll(); return r; })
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
              <div
                data-testid="connectors-catalog-grid"
                className={embedded ? 'grid grid-cols-1 gap-2' : 'grid grid-cols-1 md:grid-cols-2 gap-2.5'}
              >
                {filteredCatalog.map((item) => {
                  const isInstalled = installed.some(
                    (c) => c.catalogId === item.id || c.id === item.id,
                  );
                  const activeAccts = accounts.filter(
                    (a) => a.connectorId === item.id && a.status === 'active',
                  );
                  const canAuthorize =
                    item.authType === 'oauth' ||
                    item.authType === 'bearer' ||
                    item.authType === 'api-key' ||
                    (item.authFields?.length ?? 0) > 0;
                  const capabilityLabel = item.sourcePluginId
                    ? bi('插件', 'Plugin', lang)
                    : item.connectionMode === 'remote-mcp-oauth'
                      ? bi('MCP 一键', 'MCP OAuth', lang)
                      : composioStatus?.enabled && item.composioToolkit
                        ? 'Composio'
                        : item.connectionMode === 'token' || item.connectionMode === 'app-secret'
                          ? bi('凭据直连', 'Credentials', lang)
                          : null;
                  return (
                    <div
                      key={item.id}
                      data-testid={`connector-card-${item.id}`}
                      className="group p-3 rounded-[16px] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)]/65 border border-black/[0.06] dark:border-white/[0.08] flex items-center gap-3 transition"
                    >
                      <ConnectorIconTile id={item.id} name={item.name} category={item.category} size="md" />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            title={item.name}
                            className="text-[13.5px] font-semibold truncate text-[var(--rok-text-primary)]"
                          >
                            {item.name}
                          </span>
                          {activeAccts.length > 0 && (
                            <span className="px-1.5 py-0 rounded-full text-[10px] font-semibold bg-[var(--rok-success)]/12 text-[var(--rok-success)] shrink-0">
                              {activeAccts.length > 1
                                ? bi(`已授权 ${activeAccts.length}`, `${activeAccts.length} active`, lang)
                                : bi('已授权', 'Connected', lang)}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 min-w-0 mt-0.5">
                          {activeAccts.length === 0 && capabilityLabel && (
                            <span className="px-1.5 py-0 rounded-full text-[10px] font-medium bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] shrink-0">
                              {capabilityLabel}
                            </span>
                          )}
                          <p
                            title={item.description}
                            className="text-[11.5px] text-[var(--rok-text-secondary)] truncate"
                          >
                            {item.description}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {canAuthorize && (
                          <button
                            type="button"
                            data-testid={`connector-connect-${item.id}`}
                            disabled={busyConnId === item.id}
                            onClick={() => void handleConnectOAuthAccount(item)}
                            className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[var(--rok-text-primary)] text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 transition"
                          >
                            {busyConnId === item.id && <Loader2 className="w-3 h-3 animate-spin" />}
                            <span>{activeAccts.length > 0 ? bi('管理', 'Auth', lang) : bi('授权', 'Connect', lang)}</span>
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

                  {['computer', ...installed.map((c) => c.id).filter((id) => id !== 'cua-driver' && id !== 'computer')].map((cid) => {
                    const isNativeComputer = cid === 'computer';
                    const current = isNativeComputer
                      ? (botPerms.connectors['computer'] ?? botPerms.connectors['cua-driver'] ?? botPerms.defaultLevel)
                      : (botPerms.connectors[cid] ?? botPerms.defaultLevel);
                    return (
                      <div key={cid} className="flex items-center justify-between py-1.5 text-sm">
                        <span className={isNativeComputer ? 'text-xs font-semibold' : 'font-mono text-xs'}>
                          {isNativeComputer ? bi('内置电脑控制 (Native CUA)', 'Native Computer Control (CUA)', lang) : cid}
                        </span>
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
          {/* Gateways & Hot-Reload Connector Plugins Tab (Admin) */}
          {tab === 'gateways' && isAdmin && (
            <div data-testid="connectors-gateways-tab" className="space-y-4">
              {/* Composio Managed OAuth Gateway Card */}
              <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-black/[0.06] dark:border-white/[0.08] space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <ConnectorIconTile id="composio" name="Composio" size="sm" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[14px] font-semibold">
                          {bi('Composio 托管授权网关', 'Composio Managed Gateway', lang)}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                            composioStatus?.enabled
                              ? 'bg-[var(--rok-success)]/12 text-[var(--rok-success)]'
                              : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]'
                          }`}
                        >
                          {composioStatus?.enabled
                            ? bi('已启用', 'Enabled', lang)
                            : bi('未配置', 'Not configured', lang)}
                        </span>
                      </div>
                      <p className="text-[11.5px] text-[var(--rok-text-secondary)] truncate mt-0.5">
                        {bi(
                          '只需填入 1 个 API Key，即可为 Gmail / Google 全家桶 / Outlook / Salesforce 等 250+ 应用开启一键 OAuth 登录。',
                          'Add one API Key to unlock managed one-click OAuth for Gmail, Google Workspace, Outlook, Salesforce & 250+ apps.',
                          lang,
                        )}
                      </p>
                    </div>
                  </div>
                  {composioStatus?.configured && (
                    <RokBotSwitch
                      checked={Boolean(composioStatus.enabled)}
                      onChange={(next) =>
                        void api
                          .saveComposioGateway({ enabled: next })
                          .then((r) => {
                            setComposioStatus(r.composio);
                            void loadAll();
                          })
                          .catch((err) =>
                            pushToast(err instanceof Error ? err.message : 'Toggle failed', 'danger'),
                          )
                      }
                      ariaLabel="Toggle Composio Gateway"
                    />
                  )}
                </div>

                <form onSubmit={handleSaveComposio} className="space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <input
                      type="password"
                      data-testid="composio-apikey-input"
                      value={composioApiKey}
                      onChange={(e) => setComposioApiKey(e.target.value)}
                      placeholder={
                        composioStatus?.apiKeyMasked
                          ? bi(`当前已保存：${composioStatus.apiKeyMasked}`, `Saved: ${composioStatus.apiKeyMasked}`, lang)
                          : 'ak_... (Composio Project API Key)'
                      }
                      className="h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                    />
                    <input
                      type="url"
                      value={composioBaseUrl}
                      onChange={(e) => setComposioBaseUrl(e.target.value)}
                      placeholder="https://backend.composio.dev/api/v3.1"
                      className="h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-[11.5px]">
                      {composioTestMsg && (
                        <span
                          className={
                            composioTestMsg.ok ? 'text-[var(--rok-success)] font-medium' : 'text-[var(--rok-danger)] font-medium'
                          }
                        >
                          {composioTestMsg.text}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        data-testid="composio-test-btn"
                        disabled={composioBusy || !composioStatus?.configured}
                        onClick={() => void handleTestComposio()}
                        className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-xs font-medium cursor-pointer disabled:opacity-50"
                      >
                        {bi('测试连通性', 'Test', lang)}
                      </button>
                      <button
                        type="submit"
                        data-testid="composio-save-btn"
                        disabled={composioBusy}
                        className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        {composioBusy && <Loader2 className="w-3 h-3 animate-spin" />}
                        <span>{bi('保存', 'Save', lang)}</span>
                      </button>
                    </div>
                  </div>
                </form>

                {composioStatus?.enabled && (
                  <div className="pt-2 border-t border-[var(--rok-border-subtle)] space-y-2">
                    <div className="flex items-center gap-2">
                      <input
                        type="search"
                        value={composioSearch}
                        onChange={(e) => setComposioSearch(e.target.value)}
                        placeholder={bi('搜索 Composio 工具包（如 notion / gmail / linear）…', 'Search Composio toolkits…', lang)}
                        className="flex-1 h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-xs outline-none"
                      />
                      <button
                        type="button"
                        disabled={composioBusy}
                        onClick={() => void handleSearchComposioToolkits()}
                        className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-xs font-medium cursor-pointer"
                      >
                        {bi('检索', 'Browse', lang)}
                      </button>
                    </div>
                    {composioToolkits.length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-40 overflow-y-auto">
                        {composioToolkits.map((tk) => (
                          <div
                            key={tk.slug}
                            className="px-2.5 py-1.5 rounded-[10px] bg-[var(--rok-bg-surface-2)]/60 flex items-center justify-between gap-2 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-semibold truncate">{tk.name}</div>
                              <div className="text-[10.5px] font-mono text-[var(--rok-text-muted)] truncate">{tk.slug}</div>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                const matched = catalog.find((c) => c.composioToolkit === tk.slug);
                                if (matched) {
                                  void handleConnectOAuthAccount(matched);
                                } else {
                                  pushToast(
                                    bi(`请在插件目录添加 ${tk.slug}`, `Install ${tk.slug} connector pack first`, lang),
                                    'info',
                                  );
                                }
                              }}
                              className="h-6 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[11px] font-medium shrink-0 cursor-pointer"
                            >
                              {bi('授权', 'Connect', lang)}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Hot-Plug Connector Plugins Card */}
              <div className="p-4 rounded-[18px] bg-[var(--rok-bg-card)] border border-black/[0.06] dark:border-white/[0.08] space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[14px] font-semibold">
                      {bi('连接器插件化接入与热更新', 'Connector Plugins & Hot Reload', lang)}
                    </div>
                    <p className="text-[11.5px] text-[var(--rok-text-secondary)] mt-0.5">
                      {bi(
                        '通过 JSON 清单或远程 HTTPS URL 接入自定义连接器与声明式 REST 工具，无需重启实时生效。',
                        'Install custom connectors with declarative REST actions from JSON or HTTPS URL with zero-restart hot reload.',
                        lang,
                      )}
                    </p>
                  </div>
                  <button
                    type="button"
                    data-testid="connectors-hot-reload-btn"
                    disabled={pluginBusy}
                    onClick={() => void handleHotReloadPlugins()}
                    className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${pluginBusy ? 'animate-spin' : ''}`} />
                    <span>{bi('热更新重载', 'Hot Reload', lang)}</span>
                  </button>
                </div>

                {/* Loaded Packs List */}
                <div className="divide-y divide-[var(--rok-border-subtle)]">
                  {pluginPacks.length === 0 ? (
                    <div className="py-3 text-xs text-[var(--rok-text-muted)]">
                      {bi('暂无动态连接器插件包，可在下方粘贴 JSON 或输入远程地址安装。', 'No dynamic connector packs loaded yet.', lang)}
                    </div>
                  ) : (
                    pluginPacks.map((pack) => (
                      <div key={`${pack.source}-${pack.id}`} className="py-2 flex items-center justify-between gap-2 text-xs">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold truncate">{pack.name}</span>
                            <span className="px-1.5 py-0 rounded bg-[var(--rok-bg-surface-2)] text-[10px] font-mono text-[var(--rok-text-muted)]">
                              v{pack.version}
                            </span>
                            <span className="px-1.5 py-0 rounded bg-[var(--rok-blue-accent)]/10 text-[10px] text-[var(--rok-blue-accent)]">
                              {pack.source}
                            </span>
                          </div>
                          <div className="text-[11px] text-[var(--rok-text-muted)] truncate mt-0.5">
                            {pack.error
                              ? pack.error
                              : bi(`${pack.connectorCount} 个连接器：${pack.connectorIds.join(', ')}`, `${pack.connectorCount}: ${pack.connectorIds.join(', ')}`, lang)}
                          </div>
                        </div>
                        {pack.source === 'disk' && (
                          <button
                            type="button"
                            disabled={pluginBusy}
                            onClick={() => void handleDeleteConnectorPlugin(pack.id)}
                            className="p-1.5 rounded-full text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] hover:bg-[var(--rok-danger)]/10 cursor-pointer"
                            title={bi('卸载插件包', 'Remove pack', lang)}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>

                {/* Install Pack Form */}
                <form
                  data-testid="connector-plugin-install-form"
                  onSubmit={handleInstallConnectorPlugin}
                  className="pt-2 border-t border-[var(--rok-border-subtle)] space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--rok-text-secondary)]">
                      {bi('安装连接器插件包', 'Install Connector Pack', lang)}
                    </span>
                    <div className="flex items-center gap-1 p-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px]">
                      <button
                        type="button"
                        onClick={() => setPluginInstallMode('json')}
                        className={`h-6 px-2.5 rounded-full font-medium cursor-pointer ${
                          pluginInstallMode === 'json' ? 'bg-[var(--rok-bg-card)] shadow-xs' : 'text-[var(--rok-text-muted)]'
                        }`}
                      >
                        JSON
                      </button>
                      <button
                        type="button"
                        onClick={() => setPluginInstallMode('url')}
                        className={`h-6 px-2.5 rounded-full font-medium cursor-pointer ${
                          pluginInstallMode === 'url' ? 'bg-[var(--rok-bg-card)] shadow-xs' : 'text-[var(--rok-text-muted)]'
                        }`}
                      >
                        HTTPS URL
                      </button>
                    </div>
                  </div>
                  {pluginInstallMode === 'json' ? (
                    <textarea
                      rows={4}
                      value={pluginJsonText}
                      onChange={(e) => setPluginJsonText(e.target.value)}
                      placeholder='{"id":"my-pack","name":"My Pack","version":"1.0.0","connectors":[{"id":"crm-x","name":"CRM X","category":"sales","authType":"bearer","defaultTools":[{"name":"crm_x_list","description":"List records"}],"httpActions":{"crm_x_list":{"method":"GET","urlTemplate":"https://api.example.com/records"}}}]}'
                      className="w-full p-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-[11.5px] font-mono outline-none"
                    />
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <input
                        type="url"
                        value={pluginBundleUrl}
                        onChange={(e) => setPluginBundleUrl(e.target.value)}
                        placeholder="https://plugins.example.com/pack.json"
                        className="sm:col-span-2 h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                      />
                      <input
                        type="text"
                        value={pluginSha256}
                        onChange={(e) => setPluginSha256(e.target.value)}
                        placeholder="SHA-256 (optional)"
                        className="h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                      />
                    </div>
                  )}
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={pluginBusy}
                      className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {pluginBusy && <Loader2 className="w-3 h-3 animate-spin" />}
                      <span>{bi('安装并热加载', 'Install & Hot Reload', lang)}</span>
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}
      </div>

      <ConnectorAuthModal
        open={Boolean(authModalTarget)}
        target={authModalTarget}
        onClose={() => setAuthModalTarget(null)}
        onConnected={() => {
          void loadAll();
        }}
        onOpenGateways={() => handleSelectTab('gateways')}
      />
    </>
  );

  if (embedded) {
    return <div data-testid="connectors-embedded-center">{contentInner}</div>;
  }

  return (
    <div
      data-testid="connectors-modal"
      className="rok-modal-backdrop rok-titlebar-no-drag fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-end sm:items-center justify-center sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="rok-modal-pop w-full max-w-[840px] h-[92vh] sm:h-[672px] bg-[var(--rok-bg-paper)] border border-black/[0.08] dark:border-white/[0.10] rounded-t-[28px] sm:rounded-[22px] shadow-2xl flex flex-col overflow-hidden"
      >
        {contentInner}
      </div>
    </div>
  );
};

export const ConnectorsModal: React.FC = () => {
  const open = useUiStore((s) => s.connectorsOpen);
  const closeConnectors = useUiStore((s) => s.closeConnectors);
  if (!open) return null;
  return <ConnectorsCenterContent embedded={false} onClose={closeConnectors} />;
};
