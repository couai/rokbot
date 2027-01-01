import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
} from 'lucide-react';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { isMemberAccount } from '@/lib/permissions';
import { getSafeHttpUrl } from '@/lib/url-safety';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, getDesktopBridge, openHostAdminUrl, type DesktopMcpClientInfo } from '@/transport';

type McpStatusData = Awaited<ReturnType<typeof api.getMcpStatus>>;
type McpTokenItem = Awaited<ReturnType<typeof api.listMcpTokens>>[number];
type McpHandoffItem = Awaited<ReturnType<typeof api.listMcpHandoffs>>[number];
type AcpAgentItem = Awaited<ReturnType<typeof api.listAcpAgents>>['agents'][number];

const SCOPE_OPTIONS = [
  { id: 'read', zh: '读取对话/附件', en: 'Read Chats/Files' },
  { id: 'handoff', zh: '上下文交接', en: 'Handoffs' },
  { id: 'memory', zh: '记忆读写', en: 'Memory' },
  { id: 'library', zh: '文档/画布', en: 'Library/Canvas' },
  { id: 'notify', zh: '通知与追问', en: 'Notify/Ask User' },
  { id: 'write', zh: '回写对话', en: 'Post Notes' },
  { id: 'tasks', zh: '任务看板', en: 'Tasks' },
  { id: 'invoke', zh: '触发 Bot 运行', en: 'Invoke Bot' },
];

const DEFAULT_SCOPES = ['read', 'handoff', 'memory', 'library', 'notify', 'write', 'tasks'];

function formatRelative(ts: number | null, isZh: boolean): string {
  if (!ts) return isZh ? '从未使用' : 'Never used';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return isZh ? '刚刚' : 'Just now';
  if (diffSec < 3600) return isZh ? `${Math.floor(diffSec / 60)} 分钟前` : `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return isZh ? `${Math.floor(diffSec / 3600)} 小时前` : `${Math.floor(diffSec / 3600)}h ago`;
  return isZh ? `${Math.floor(diffSec / 86400)} 天前` : `${Math.floor(diffSec / 86400)}d ago`;
}

export const McpBridgeSettingsPanel: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const pushToast = useUiStore((s) => s.pushToast);
  const isZh = lang !== 'en';
  const isAdmin = !isMemberAccount(activeAccount);
  const desktopMcp = getDesktopBridge()?.mcpBridge;
  const installSource = desktopMcp ? 'desktop' : isAdmin ? 'host' : 'manual';

  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<McpStatusData | null>(null);
  const [clients, setClients] = useState<DesktopMcpClientInfo[]>([]);
  const [tokens, setTokens] = useState<McpTokenItem[]>([]);
  const [handoffs, setHandoffs] = useState<McpHandoffItem[]>([]);
  const [acpAgents, setAcpAgents] = useState<AcpAgentItem[]>([]);
  const [acpCanConfigure, setAcpCanConfigure] = useState(isAdmin);
  const [busyTool, setBusyTool] = useState<string | null>(null);
  const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);
  const tokenSyncSeqRef = useRef(0);
  const [selectedSnippetTool, setSelectedSnippetTool] = useState<string>('antigravity');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [newTokenName, setNewTokenName] = useState('');
  const [newTokenScopes, setNewTokenScopes] = useState<string[]>(DEFAULT_SCOPES);
  const [creatingToken, setCreatingToken] = useState(false);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);

  const copyText = useCallback(
    async (text: string, key: string, label?: string) => {
      try {
        await copyTextToClipboard(text);
        setCopiedKey(key);
        setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
        pushToast(label || bi('已复制到剪贴板', 'Copied to clipboard', lang), 'success');
      } catch {
        pushToast(bi('复制失败，请手动复制', 'Copy failed', lang), 'danger');
      }
    },
    [lang, pushToast],
  );

  const refreshTokens = useCallback(async () => {
    const seq = ++tokenSyncSeqRef.current;
    const latest = await api.listMcpTokens();
    if (seq === tokenSyncSeqRef.current) {
      setTokens(latest);
    }
    return latest;
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    const tokenSeq = ++tokenSyncSeqRef.current;
    try {
      const [st, toks, hos, acpRes] = await Promise.all([
        api.getMcpStatus(),
        api.listMcpTokens(),
        api.listMcpHandoffs({ limit: 12 }),
        typeof api.listAcpAgents === 'function'
          ? api.listAcpAgents().catch(() => ({ ok: true, agents: [], canConfigure: isAdmin }))
          : Promise.resolve({ ok: true, agents: [], canConfigure: isAdmin }),
      ]);
      setStatus(st);
      if (tokenSeq === tokenSyncSeqRef.current) {
        setTokens(toks);
      }
      setHandoffs(hos);
      setAcpAgents(Array.isArray(acpRes?.agents) ? acpRes.agents : []);
      setAcpCanConfigure(Boolean(acpRes?.canConfigure ?? isAdmin));
      if (desktopMcp) {
        setClients(await desktopMcp.detectClients());
      } else if (isAdmin) {
        const res = await api.detectHostMcpClients().catch(() => null);
        if (res?.clients) setClients(res.clients);
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('加载 MCP 状态失败', 'Failed to load MCP status', lang), 'danger');
    } finally {
      setLoading(false);
    }
  }, [desktopMcp, isAdmin, lang, pushToast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleInstallTool = async (toolId: string, options?: { manageBusy?: boolean }) => {
    if (!status) return;
    const manageBusy = options?.manageBusy ?? true;
    if (manageBusy) {
      if (busyTool !== null || revokingTokenId !== null) return;
      setBusyTool(toolId);
    }
    try {
      if (desktopMcp) {
        const created = await api.createMcpToken({
          name: `${toolId} (Desktop)`,
          clientKind: toolId,
          scopes: DEFAULT_SCOPES,
        });
        let res;
        try {
          res = await desktopMcp.installClient({
            toolId,
            mcpUrl: status.endpointUrl,
            token: created.token,
            mode: 'http',
          });
        } catch (installErr) {
          const createdId = created?.record?.id;
          if (createdId) {
            await api.revokeMcpToken(createdId).catch(() => undefined);
            await refreshTokens().catch(() => undefined);
          }
          throw installErr;
        }
        setClients(res.clients);
        await refreshTokens();
      } else if (isAdmin) {
        const res = await api.installHostMcpClient({ toolId, mcpUrl: status.endpointUrl, mode: 'http' });
        setClients(res.clients);
        await refreshTokens();
      }
      pushToast(bi(`已成功接入 ${toolId}`, `Connected ${toolId}`, lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('安装失败', 'Install failed', lang), 'danger');
    } finally {
      if (manageBusy) setBusyTool(null);
    }
  };

  const handleUninstallTool = async (toolId: string) => {
    if (busyTool !== null || revokingTokenId !== null) return;
    setBusyTool(toolId);
    try {
      if (desktopMcp) {
        const res = await desktopMcp.uninstallClient(toolId);
        setClients(res.clients);
      } else if (isAdmin) {
        const res = await api.uninstallHostMcpClient(toolId);
        setClients(res.clients);
      }
      pushToast(bi(`已移除 ${toolId} 的 MCP 配置`, `Removed MCP config from ${toolId}`, lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('卸载失败', 'Uninstall failed', lang), 'danger');
    } finally {
      setBusyTool(null);
    }
  };

  const handleInstallAllDetected = async () => {
    if (busyTool !== null || revokingTokenId !== null) return;
    const targets = clients.filter((c) => c.detected && !c.installed);
    if (targets.length === 0) {
      pushToast(bi('所有已检测工具都已接入', 'All detected tools are already connected', lang), 'success');
      return;
    }
    setBusyTool('__all__');
    try {
      for (const t of targets) {
        await handleInstallTool(t.id, { manageBusy: false });
      }
    } finally {
      setBusyTool(null);
    }
  };

  const handleCreateToken = async () => {
    if (creatingToken) return;
    setCreatingToken(true);
    try {
      const res = await api.createMcpToken({
        name: newTokenName.trim() || 'Custom MCP Token',
        clientKind: 'custom',
        scopes: newTokenScopes.length > 0 ? newTokenScopes : DEFAULT_SCOPES,
      });
      setRevealedToken(res.token);
      setNewTokenName('');
      await refreshTokens();
      pushToast(bi('已生成新的 MCP 访问令牌（仅显示一次）', 'MCP token created (shown once)', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('创建令牌失败', 'Failed to create token', lang), 'danger');
    } finally {
      setCreatingToken(false);
    }
  };

  const handleRevokeToken = async (id: string) => {
    if (revokingTokenId !== null || busyTool !== null) return;
    setRevokingTokenId(id);
    try {
      await api.revokeMcpToken(id);
      tokenSyncSeqRef.current += 1;
      setTokens((prev) => prev.filter((t) => t.id !== id));
      await refreshTokens().catch(() => undefined);
      pushToast(bi('令牌已吊销', 'Token revoked', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('吊销失败', 'Revoke failed', lang), 'danger');
    } finally {
      setRevokingTokenId(null);
    }
  };

  const handleDeleteHandoff = async (id: string) => {
    try {
      await api.deleteMcpHandoff(id);
      setHandoffs((prev) => prev.filter((h) => h.id !== id));
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('删除失败', 'Delete failed', lang), 'danger');
    }
  };

  const snippet = status?.snippets?.[selectedSnippetTool];
  const activeTokens = tokens.filter((t) => !t.revokedAtMs);

  return (
    <div data-testid="settings-panel-mcp-bridge" className="space-y-6">
      {/* Header Overview */}
      <section className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <Terminal className="w-4 h-4 text-[var(--rok-blue-accent)]" />
            <span className="text-[14px] font-bold text-[var(--rok-text-primary)]">
              {bi('统一 RokBot MCP 桥接中心', 'Unified RokBot MCP Bridge', lang)}
            </span>
            {status && (
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--rok-success)]/12 text-[var(--rok-success)] font-semibold">
                {bi(
                  `${status.capabilities.toolCount} 工具 · ${status.capabilities.resourceCount + status.capabilities.resourceTemplateCount} 资源 · ${status.capabilities.promptCount} 提示`,
                  `${status.capabilities.toolCount} tools · ${status.capabilities.resourceCount + status.capabilities.resourceTemplateCount} resources · ${status.capabilities.promptCount} prompts`,
                  lang,
                )}
              </span>
            )}
          </div>
          <p className="text-[12px] text-[var(--rok-text-muted)] font-mono truncate">
            {status?.endpointUrl || (loading ? bi('正在读取…', 'Loading…', lang) : '—')}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {status?.endpointUrl && (
            <button
              type="button"
              onClick={() => void copyText(status.endpointUrl, 'endpoint', bi('已复制 MCP 端点地址', 'Copied MCP endpoint', lang))}
              className="h-8 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              {copiedKey === 'endpoint' ? <Check className="w-3.5 h-3.5 text-[var(--rok-success)]" /> : <Copy className="w-3.5 h-3.5" />}
              {bi('复制端点', 'Copy URL', lang)}
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="h-8 w-8 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
            aria-label={bi('刷新', 'Refresh', lang)}
          >
            {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
          </button>
        </div>
      </section>

      {/* Section 1: 1-Click Local Tool Installer */}
      {installSource !== 'manual' && (
        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-[var(--rok-text-muted)]">
              {installSource === 'desktop'
                ? bi('一键接入本机编程工具（桌面端本地写入）', '1-Click Connect Local Coding Tools (Desktop)', lang)
                : bi('一键接入 Host 所在机器的编程工具', '1-Click Connect Coding Tools on Host', lang)}
            </span>
            {clients.some((c) => c.detected && !c.installed) && (
              <button
                type="button"
                disabled={busyTool !== null || revokingTokenId !== null}
                onClick={() => void handleInstallAllDetected()}
                className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                {busyTool === '__all__' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                {bi('全部接入已检测工具', 'Connect All Detected', lang)}
              </button>
            )}
          </div>
          <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
            {clients.length === 0 ? (
              <div className="p-4 text-[12.5px] text-[var(--rok-text-muted)]">
                {loading ? bi('正在探测本机编程工具…', 'Detecting coding tools…', lang) : bi('未返回工具列表', 'No tools reported', lang)}
              </div>
            ) : (
              clients.map((c) => (
                <div key={c.id} className="p-3.5 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[13.5px] font-semibold text-[var(--rok-text-primary)]">{c.name}</span>
                      {c.installed ? (
                        <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-success)]/12 text-[var(--rok-success)] font-semibold">
                          {bi('已接入', 'Connected', lang)}
                        </span>
                      ) : c.detected ? (
                        <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] font-semibold">
                          {bi('已检测到', 'Detected', lang)}
                        </span>
                      ) : (
                        <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] font-medium">
                          {bi('未安装', 'Not detected', lang)}
                        </span>
                      )}
                    </div>
                    <div className="text-[11.5px] text-[var(--rok-text-muted)] mt-0.5 truncate">
                      {bi(c.description.zh, c.description.en, lang)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {c.installed && (
                      <button
                        type="button"
                        disabled={busyTool !== null || revokingTokenId !== null}
                        onClick={() => void handleUninstallTool(c.id)}
                        className="h-7 px-2.5 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium cursor-pointer disabled:opacity-50"
                      >
                        {bi('卸载', 'Remove', lang)}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busyTool !== null || revokingTokenId !== null}
                      onClick={() => void handleInstallTool(c.id)}
                      className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      {busyTool === c.id && <Loader2 className="w-3 h-3 animate-spin" />}
                      {c.installed ? bi('更新配置', 'Update', lang) : bi('一键安装', 'Install', lang)}
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      )}

      {/* Section 2: Remote / Manual Snippets */}
      {status && (
        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-[var(--rok-text-muted)]">
              {bi('远程 / 手动接入配置', 'Manual / Remote Config Snippets', lang)}
            </span>
          </div>
          <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] p-4 space-y-3">
            <div className="flex items-center gap-1.5 flex-wrap">
              {status.toolDefinitions.map((def) => (
                <button
                  key={def.id}
                  type="button"
                  onClick={() => setSelectedSnippetTool(def.id)}
                  className={`h-7 px-2.5 rounded-full text-[11.5px] font-medium cursor-pointer transition ${
                    selectedSnippetTool === def.id
                      ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                      : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
                  }`}
                >
                  {def.name}
                </button>
              ))}
            </div>
            {snippet && (
              <>
                {snippet.cliCommand && (
                  <div className="flex items-center justify-between gap-2 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] px-3 py-2">
                    <code className="text-[11.5px] font-mono text-[var(--rok-text-primary)] truncate">
                      {snippet.cliCommand}
                    </code>
                    <button
                      type="button"
                      onClick={() => void copyText(snippet.cliCommand!, 'cli')}
                      className="text-[11px] font-semibold text-[var(--rok-blue-accent)] shrink-0 cursor-pointer"
                    >
                      {bi('复制命令', 'Copy', lang)}
                    </button>
                  </div>
                )}
                <div className="relative rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] p-3">
                  <button
                    type="button"
                    onClick={() => void copyText(snippet.config, 'cfg')}
                    className="absolute top-2.5 right-2.5 h-6 px-2 rounded-md border border-[var(--rok-border)] bg-[var(--rok-bg-paper)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Copy className="w-3 h-3" />
                    {bi('复制', 'Copy', lang)}
                  </button>
                  <pre className="text-[11.5px] font-mono text-[var(--rok-text-primary)] overflow-x-auto pr-16 whitespace-pre">
                    {snippet.config}
                  </pre>
                </div>
              </>
            )}
          </div>
        </section>
      )}

      {/* Section 3: Scoped MCP Tokens */}
      <section className="space-y-2">
        <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--rok-text-muted)]">
          <KeyRound className="w-3.5 h-3.5" />
          <span>{bi(`访问令牌 (${activeTokens.length})`, `Access Tokens (${activeTokens.length})`, lang)}</span>
        </div>
        <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={newTokenName}
              onChange={(e) => setNewTokenName(e.target.value)}
              placeholder={bi('令牌备注，如 MacBook Cursor', 'Token label, e.g. MacBook Cursor', lang)}
              className="flex-1 min-w-[180px] h-8 px-3 rounded-[10px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[12.5px] text-[var(--rok-text-primary)] outline-none"
            />
            <button
              type="button"
              disabled={creatingToken}
              onClick={() => void handleCreateToken()}
              className="h-8 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              {creatingToken ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              {bi('生成令牌', 'New Token', lang)}
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {SCOPE_OPTIONS.map((sc) => {
              const active = newTokenScopes.includes(sc.id);
              return (
                <button
                  key={sc.id}
                  type="button"
                  onClick={() =>
                    setNewTokenScopes((prev) =>
                      prev.includes(sc.id) ? prev.filter((x) => x !== sc.id) : [...prev, sc.id],
                    )
                  }
                  className={`h-6 px-2 rounded-full text-[11px] font-medium cursor-pointer border transition ${
                    active
                      ? 'border-[var(--rok-blue-accent)]/50 bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)]'
                      : 'border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] text-[var(--rok-text-muted)]'
                  }`}
                >
                  {bi(sc.zh, sc.en, lang)}
                </button>
              );
            })}
          </div>
          {revealedToken && (
            <div className="rounded-[10px] border border-amber-500/40 bg-amber-500/10 p-3 flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                  {bi('请立即复制保存，关闭后不再显示明文：', 'Copy now — this plaintext token is shown only once:', lang)}
                </div>
                <code className="text-[11.5px] font-mono text-[var(--rok-text-primary)] break-all">{revealedToken}</code>
              </div>
              <button
                type="button"
                onClick={() => void copyText(revealedToken, 'newtok')}
                className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold cursor-pointer shrink-0"
              >
                {bi('复制', 'Copy', lang)}
              </button>
            </div>
          )}
          {activeTokens.length > 0 && (
            <div className="divide-y divide-[var(--rok-border-subtle)] border-t border-[var(--rok-border-subtle)]">
              {activeTokens.map((t) => (
                <div key={t.id} className="py-2.5 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-semibold text-[var(--rok-text-primary)] truncate">
                      {t.name}{' '}
                      <span className="font-mono text-[11px] font-normal text-[var(--rok-text-muted)]">
                        {t.tokenPrefix}…
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--rok-text-muted)] truncate">
                      {t.scopes.join(', ')} · {formatRelative(t.lastUsedAtMs, isZh)}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={revokingTokenId === t.id || busyTool !== null}
                    onClick={() => void handleRevokeToken(t.id)}
                    className="h-7 px-2.5 rounded-full border border-[var(--rok-border)] hover:bg-red-500/10 hover:text-red-600 text-[11px] font-medium cursor-pointer shrink-0 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-1"
                  >
                    {revokingTokenId === t.id && <Loader2 className="w-3 h-3 animate-spin" />}
                    {bi('吊销', 'Revoke', lang)}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Section 4: Recent Handoffs */}
      <section className="space-y-2">
        <span className="text-[12px] font-semibold text-[var(--rok-text-muted)]">
          {bi(`最近交接单 (${handoffs.length})`, `Recent Handoffs (${handoffs.length})`, lang)}
        </span>
        <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
          {handoffs.length === 0 ? (
            <div className="p-4 text-[12.5px] text-[var(--rok-text-muted)]">
              {bi(
                '暂无交接记录。在对话消息菜单中点击“交给 Antigravity 处理”或“复制跨工具交接 (MCP)”即可生成。',
                'No handoffs yet. Use "Send to Antigravity" or "Copy MCP Handoff" from any chat message.',
                lang,
              )}
            </div>
          ) : (
            handoffs.map((h) => (
              <div key={h.id} className="p-3 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[12.5px] font-semibold text-[var(--rok-text-primary)] truncate">
                      {h.title}
                    </span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] shrink-0">
                      {h.id}
                    </span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] font-semibold shrink-0">
                      {h.status}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--rok-text-muted)] truncate mt-0.5">
                    {h.agentName || h.agentId} · {h.targetTool} · {formatRelative(h.createdAtMs, isZh)}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => void copyText(h.prompt, `ho-${h.id}`, bi('已复制交接指令', 'Copied handoff prompt', lang))}
                    className="h-7 px-2 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[11px] font-medium cursor-pointer"
                  >
                    {bi('复制', 'Copy', lang)}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteHandoff(h.id)}
                    className="h-7 w-7 rounded-full hover:bg-red-500/10 hover:text-red-600 flex items-center justify-center cursor-pointer"
                    aria-label={bi('删除', 'Delete', lang)}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>
      {/* Section 5: ACP Agents (RokBot -> External Coding Agents) */}
      <section data-testid="acp-agents-settings-section" className="space-y-2 pt-2 border-t border-[var(--rok-border-subtle)]">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <span className="text-[12px] font-semibold text-[var(--rok-text-primary)]">
              {bi('让 RokBot 调用外部编程 Agent（ACP Agents）', 'RokBot → External Coding Agents (ACP)', lang)}
            </span>
            <p className="text-[11px] text-[var(--rok-text-muted)] mt-0.5">
              {bi(
                '上述 MCP 桥接让外部工具调用 RokBot；此处展示当前账号可用的外部 ACP Coding Agent（由管理员统一配置）。',
                'MCP above lets external tools call RokBot; below lists external ACP coding agents RokBot can invoke (managed by admins).',
                lang,
              )}
            </p>
          </div>
          {(acpCanConfigure || isAdmin) && (
            <a
              href={
                (activeAccount?.gatewayUrl
                  ? getSafeHttpUrl(`${activeAccount.gatewayUrl.replace(/\/+$/, '')}/admin/#/execution`)
                  : undefined) ?? '/admin/#/execution'
              }
              target="_blank"
              rel="noopener noreferrer"
              data-testid="acp-open-admin-link"
              onClick={(e) => {
                e.preventDefault();
                void openHostAdminUrl(activeAccount?.gatewayUrl, '#/execution');
              }}
              className="h-7 px-3 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[11px] font-medium inline-flex items-center gap-1 text-[var(--rok-text-primary)] no-underline shrink-0"
            >
              {bi('前往 Admin 配置', 'Configure in Admin', lang)}
            </a>
          )}
        </div>
        <div className="rounded-[16px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] divide-y divide-[var(--rok-border-subtle)] overflow-hidden">
          {acpAgents.length === 0 ? (
            <div className="p-4 text-[12.5px] text-[var(--rok-text-muted)]">
              {bi(
                '暂无可用的外部 ACP Agent。管理员可在管理后台「执行环境 → 外部 ACP Agent」中添加并按范围授权。',
                'No external ACP agents available. Admins can add and share agents under Admin → Execution → External ACP Agents.',
                lang,
              )}
            </div>
          ) : (
            acpAgents.map((ag) => (
              <div key={ag.id} className="p-3 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[12.5px] font-semibold text-[var(--rok-text-primary)]">
                      {ag.name}
                    </span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]">
                      {ag.id}
                    </span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] font-medium">
                      {ag.sandbox}
                    </span>
                    {ag.accessScope && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]">
                        {ag.accessScope}
                      </span>
                    )}
                  </div>
                  {(ag.description || ag.defaultModel || ag.defaultMode) && (
                    <div className="text-[11px] text-[var(--rok-text-muted)] truncate mt-0.5">
                      {[ag.description, ag.defaultModel ? `model: ${ag.defaultModel}` : '', ag.defaultMode ? `mode: ${ag.defaultMode}` : '']
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
};
