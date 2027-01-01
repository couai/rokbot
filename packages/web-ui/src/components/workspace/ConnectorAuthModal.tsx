import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { isSimplifiedChinese, type ConnectorCatalogItem } from '@rokbot/protocol';
import { Modal } from '@/components/common/Modal';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { launchConnectorOAuthFlow } from '@/lib/oauth-flow';
import { isAdminAccount } from '@/lib/permissions';
import { getSafeHttpUrl } from '@/lib/url-safety';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import {
  api,
  type BeginOAuthResponse,
  type ConnectorAuthFieldMeta,
} from '@/transport';
import { ConnectorIconTile } from './ConnectorIconTile';

export interface ConnectorAuthModalTarget {
  id: string;
  name: string;
  catalogItem?: ConnectorCatalogItem | null;
  setupInfo?: BeginOAuthResponse | null;
  initialAuthUrl?: string;
  initialState?: string;
}

interface ConnectorAuthModalProps {
  open: boolean;
  target: ConnectorAuthModalTarget | null;
  onClose: () => void;
  onConnected?: (connectorId: string) => void;
  onOpenGateways?: () => void;
}

export const ConnectorAuthModal: React.FC<ConnectorAuthModalProps> = ({
  open,
  target,
  onClose,
  onConnected,
  onOpenGateways,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const isAdmin = isAdminAccount(activeAccount);
  const pushToast = useUiStore((s) => s.pushToast);

  const authFields: ConnectorAuthFieldMeta[] = useMemo(() => {
    const fromSetup = target?.setupInfo?.authFields;
    if (Array.isArray(fromSetup) && fromSetup.length > 0) return fromSetup;
    const fromCat = target?.catalogItem?.authFields;
    if (Array.isArray(fromCat) && fromCat.length > 0) return fromCat as ConnectorAuthFieldMeta[];
    return [];
  }, [target]);

  const defaultTab = useMemo<'oauth' | 'credentials'>(() => {
    const mode = target?.catalogItem?.connectionMode;
    if (mode === 'token' || mode === 'app-secret') return 'credentials';
    const methods = target?.setupInfo?.authMethods ?? [];
    if (methods.includes('token') && !methods.includes('oauth-app') && !methods.includes('mcp-dcr')) {
      return 'credentials';
    }
    if (authFields.length > 0 && !target?.setupInfo?.defaults?.authorizeUrl && !target?.catalogItem?.oauthProvider) {
      return 'credentials';
    }
    return 'oauth';
  }, [target, authFields.length]);

  const [tab, setTab] = useState<'oauth' | 'credentials'>(defaultTab);
  const [waitingAuthUrl, setWaitingAuthUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Pre-registered OAuth App state
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [hasSavedSecret, setHasSavedSecret] = useState(false);
  const [authorizeUrl, setAuthorizeUrl] = useState('');
  const [tokenUrl, setTokenUrl] = useState('');
  const [scopesText, setScopesText] = useState('');
  const [redirectUri, setRedirectUri] = useState('');
  const [tokenEndpointAuthMethod, setTokenEndpointAuthMethod] = useState<
    'client_secret_post' | 'client_secret_basic' | 'none'
  >('client_secret_post');

  // Direct credentials / token / app-secret state
  const [accountLabel, setAccountLabel] = useState('');
  const [credValues, setCredValues] = useState<Record<string, string>>({});

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open || !target) {
      abortRef.current?.abort();
      abortRef.current = null;
      setWaitingAuthUrl(null);
      setErrorMsg(null);
      setBusy(false);
      return;
    }

    setTab(defaultTab);
    setErrorMsg(null);
    setAccountLabel(`${target.name} Account`);
    setWaitingAuthUrl(target.initialAuthUrl ?? null);
    setClientSecret('');

    // Initialize credential field defaults
    const initCreds: Record<string, string> = {};
    for (const f of authFields) {
      if (f.defaultValue) initCreds[f.key] = f.defaultValue;
    }
    setCredValues(initCreds);

    // Initialize OAuth defaults from setupInfo or catalogItem
    const defs = target.setupInfo?.defaults ?? target.catalogItem?.oauthProvider;
    const saved = target.setupInfo?.oauthAppMeta;
    setClientId(saved?.clientId ?? '');
    setHasSavedSecret(Boolean(saved?.hasClientSecret));
    setAuthorizeUrl(saved?.authorizeUrl || defs?.authorizeUrl || '');
    setTokenUrl(saved?.tokenUrl || defs?.tokenUrl || '');
    setScopesText((saved?.scopes ?? defs?.scopes ?? []).join(' '));
    setTokenEndpointAuthMethod(saved?.tokenEndpointAuthMethod || defs?.tokenEndpointAuthMethod || 'client_secret_post');

    const fallbackOrigin =
      (activeAccount?.gatewayUrl || (typeof window !== 'undefined' ? window.location.origin : '')).replace(
        /\/+$/,
        '',
      );
    setRedirectUri(target.setupInfo?.redirectUri || (fallbackOrigin ? `${fallbackOrigin}/oauth/callback` : ''));

    let cancelled = false;

    // Fetch latest saved OAuth App metadata if we don't have setupInfo yet
    if (!target.setupInfo && !target.initialAuthUrl) {
      void api
        .getConnectorOAuthApp(target.id)
        .then((res) => {
          if (cancelled) return;
          if (res.redirectUri) setRedirectUri(res.redirectUri);
          if (res.oauthApp?.clientId) setClientId(res.oauthApp.clientId);
          setHasSavedSecret(Boolean(res.oauthApp?.hasClientSecret));
          if (res.oauthApp?.authorizeUrl || res.defaults?.authorizeUrl) {
            setAuthorizeUrl(res.oauthApp?.authorizeUrl || res.defaults?.authorizeUrl || '');
          }
          if (res.oauthApp?.tokenUrl || res.defaults?.tokenUrl) {
            setTokenUrl(res.oauthApp?.tokenUrl || res.defaults?.tokenUrl || '');
          }
          const sc = res.oauthApp?.scopes ?? res.defaults?.scopes;
          if (sc && sc.length > 0) setScopesText(sc.join(' '));
          if (res.oauthApp?.tokenEndpointAuthMethod || res.defaults?.tokenEndpointAuthMethod) {
            setTokenEndpointAuthMethod(
              res.oauthApp?.tokenEndpointAuthMethod || res.defaults?.tokenEndpointAuthMethod || 'client_secret_post',
            );
          }
        })
        .catch(() => {
          // ignore metadata fetch failure
        });
    }

    // If modal was opened directly in waiting mode with an initialAuthUrl, start listening/polling
    if (target.initialAuthUrl) {
      const ac = new AbortController();
      abortRef.current = ac;
      void runBrowserOAuth(target.initialAuthUrl, target.initialState, ac.signal);
    }

    return () => {
      cancelled = true;
      abortRef.current?.abort();
      abortRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, target?.id, target?.initialAuthUrl, target?.initialState]);

  const copyText = async (key: string, value: string) => {
    try {
      await copyTextToClipboard(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
      pushToast(bi('已复制', 'Copied', lang), 'success');
    } catch {
      pushToast(bi('复制失败，请手动选中复制', 'Copy failed', lang), 'warning');
    }
  };

  const runBrowserOAuth = async (authUrl: string, state: string | undefined, signal?: AbortSignal) => {
    if (!target) return;
    setWaitingAuthUrl(authUrl);
    setErrorMsg(null);
    const res = await launchConnectorOAuthFlow({
      authUrl,
      expectedState: state,
      signal,
      pollStatus: state
        ? async (st) => {
            const out = await api.getConnectorOAuthStatus(st);
            return {
              status: out.status,
              connectorId: out.connectorId,
              accountId: out.accountId,
              error: out.error,
            };
          }
        : undefined,
    });

    if (signal?.aborted) return;

    if (res.status === 'completed') {
      // Only call connectConnectorAccount when callback did NOT already persist the account server-side
      if (!res.payload?.accountId && res.payload?.code) {
        try {
          await api.connectConnectorAccount(target.id, {
            label: `${target.name} Account`,
            code: res.payload.code,
            ...(res.payload.state ? { state: res.payload.state } : {}),
            ...(res.payload.rawUrl ? { callbackUrl: res.payload.rawUrl } : {}),
          });
        } catch (err) {
          setWaitingAuthUrl(null);
          setErrorMsg(err instanceof Error ? err.message : 'Failed to finalize account');
          return;
        }
      }
      setWaitingAuthUrl(null);
      window.dispatchEvent(new CustomEvent('rokbot:connectors-updated', { detail: { connectorId: target.id } }));
      pushToast(bi(`已授权连接 ${target.name}`, `Connected ${target.name}`, lang), 'success');
      onConnected?.(target.id);
      onClose();
      return;
    }

    setWaitingAuthUrl(null);
    if (res.status === 'blocked') {
      setErrorMsg(
        bi(
          '浏览器弹窗被拦截，请点击上方链接手动打开或切换至“Token / 凭据直连”完成连接。',
          'Popup blocked. Open the link manually or use Token / Credentials.',
          lang,
        ),
      );
      return;
    }
    if (res.status === 'error') {
      setErrorMsg(res.error || bi('授权失败', 'Authorization failed', lang));
    }
  };

  const handleStartStrategy = async (strategy: 'auto' | 'mcp-dcr' | 'composio' | 'oauth-app') => {
    if (!target) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const beginRes = await api.beginConnectorOAuth(target.id, {
        label: accountLabel.trim() || `${target.name} Account`,
        returnTo: 'client',
        strategy,
      });
      const authUrl = beginRes?.authorizeUrl || beginRes?.authUrl || beginRes?.url;
      if (!authUrl && beginRes?.account) {
        window.dispatchEvent(new CustomEvent('rokbot:connectors-updated', { detail: { connectorId: target.id } }));
        pushToast(bi(`已授权连接 ${target.name}`, `Connected ${target.name}`, lang), 'success');
        onConnected?.(target.id);
        onClose();
        return;
      }
      if (!authUrl) {
        setErrorMsg(beginRes?.reason || bi('尚需配置授权参数', 'Setup required before OAuth can begin', lang));
        if (beginRes?.redirectUri) setRedirectUri(beginRes.redirectUri);
        if (beginRes?.defaults?.authorizeUrl) setAuthorizeUrl(beginRes.defaults.authorizeUrl);
        if (beginRes?.defaults?.tokenUrl) setTokenUrl(beginRes.defaults.tokenUrl);
        return;
      }
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      void runBrowserOAuth(authUrl, beginRes.state, ac.signal);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : bi('发起授权失败', 'Failed to start OAuth', lang));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveOAuthAppAndLaunch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!target) return;
    if (!clientId.trim()) {
      setErrorMsg(bi('请输入 Client ID', 'Client ID is required', lang));
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const scopes = scopesText
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (isAdmin) {
        await api.saveConnectorOAuthApp(target.id, {
          clientId: clientId.trim(),
          ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
          ...(authorizeUrl.trim() ? { authorizeUrl: authorizeUrl.trim() } : {}),
          ...(tokenUrl.trim() ? { tokenUrl: tokenUrl.trim() } : {}),
          ...(scopes.length > 0 ? { scopes } : {}),
          tokenEndpointAuthMethod,
        });
      }
      const beginRes = await api.beginConnectorOAuth(target.id, {
        label: accountLabel.trim() || `${target.name} Account`,
        returnTo: 'client',
        strategy: 'oauth-app',
        ...(!isAdmin
          ? {
              clientId: clientId.trim(),
              ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
              ...(authorizeUrl.trim() ? { authorizeUrl: authorizeUrl.trim() } : {}),
              ...(tokenUrl.trim() ? { tokenUrl: tokenUrl.trim() } : {}),
              ...(scopes.length > 0 ? { scopes } : {}),
            }
          : {}),
      });
      const authUrl = beginRes?.authorizeUrl || beginRes?.authUrl || beginRes?.url;
      if (!authUrl) {
        setErrorMsg(beginRes?.reason || bi('未能生成授权 URL，请检查 Authorize URL 与 Client ID', 'Could not generate authorize URL', lang));
        return;
      }
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      void runBrowserOAuth(authUrl, beginRes.state, ac.signal);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : bi('保存 OAuth 配置失败', 'Failed to save OAuth app', lang));
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitCredentials = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!target) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const payload: Record<string, unknown> = {
        label: accountLabel.trim() || `${target.name} Account`,
        verify: true,
      };
      if (authFields.length > 0) {
        for (const f of authFields) {
          const val = (credValues[f.key] ?? f.defaultValue ?? '').trim();
          if (val) {
            payload[f.key] = val;
            if (f.key === 'token') payload.accessToken = val;
          }
        }
      } else {
        const rawTok = (credValues.token ?? '').trim();
        if (!rawTok) {
          setErrorMsg(bi('请输入访问令牌 / API Key', 'Please enter a token or API key', lang));
          setBusy(false);
          return;
        }
        payload.token = rawTok;
        payload.accessToken = rawTok;
      }

      const res = await api.connectConnectorAccount(target.id, payload as Parameters<typeof api.connectConnectorAccount>[1]);
      if (res.health && !res.health.ok) {
        pushToast(
          bi(
            `已保存凭据，但连通性校验失败：${res.health.error || res.health.message || ''}`,
            `Saved credentials, but health check failed: ${res.health.error || ''}`,
            lang,
          ),
          'warning',
        );
      } else {
        pushToast(bi(`已授权连接 ${target.name}`, `Connected ${target.name}`, lang), 'success');
      }
      window.dispatchEvent(new CustomEvent('rokbot:connectors-updated', { detail: { connectorId: target.id } }));
      onConnected?.(target.id);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : bi('连接失败', 'Connection failed', lang));
    } finally {
      setBusy(false);
    }
  };

  if (!target) return null;

  const composioToolkit = target.setupInfo?.composioToolkit ?? target.catalogItem?.composioToolkit;
  const composioConfigured = Boolean(target.setupInfo?.composioConfigured);
  const mcpEndpointUrl = target.setupInfo?.mcpEndpointUrl ?? target.catalogItem?.mcpEndpointUrl;
  const docsUrl = getSafeHttpUrl(
    target.setupInfo?.defaults?.docsUrl ?? target.catalogItem?.oauthProvider?.docsUrl,
  );
  const tokenGuideUrl = getSafeHttpUrl(
    target.setupInfo?.tokenGuideUrl ?? target.catalogItem?.tokenGuideUrl,
  );
  const safeWaitingAuthUrl = getSafeHttpUrl(waitingAuthUrl);

  return (
    <Modal
      open={open}
      onClose={() => {
        abortRef.current?.abort();
        onClose();
      }}
      title={bi(`授权连接 ${target.name}`, `Connect ${target.name}`, lang)}
      maxWidthClass="max-w-lg"
      testId="connector-auth-modal"
    >
      <div className="p-4 sm:p-5 space-y-4">
        {/* Header App Summary */}
        <div className="flex items-center gap-3 p-3 rounded-[14px] bg-[var(--rok-bg-surface-2)]/70">
          <ConnectorIconTile
            id={target.id}
            name={target.name}
            category={target.catalogItem?.category}
            size="md"
          />
          <div className="min-w-0 flex-1">
            <div className="text-[14.5px] font-semibold truncate">{target.name}</div>
            <div className="text-[11.5px] text-[var(--rok-text-secondary)] truncate mt-0.5">
              {target.catalogItem?.description || target.setupInfo?.reason || ''}
            </div>
          </div>
          {mcpEndpointUrl && (
            <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] shrink-0">
              MCP OAuth
            </span>
          )}
        </div>

        {/* Error banner */}
        {errorMsg && (
          <div
            data-testid="connector-auth-error"
            className="p-3 rounded-[12px] bg-[var(--rok-danger)]/10 border border-[var(--rok-danger)]/25 text-xs text-[var(--rok-danger)]"
          >
            {errorMsg}
          </div>
        )}

        {/* Waiting for Browser OAuth Completion */}
        {waitingAuthUrl ? (
          <div
            data-testid="connector-auth-waiting"
            className="p-5 rounded-[16px] bg-[var(--rok-bg-surface-2)]/50 border border-[var(--rok-border-subtle)] text-center space-y-3"
          >
            <Loader2 className="w-7 h-7 animate-spin mx-auto text-[var(--rok-blue-accent)]" />
            <div className="space-y-1">
              <div className="text-sm font-semibold">
                {bi('请在浏览器中完成授权…', 'Waiting for authorization in browser…', lang)}
              </div>
              <p className="text-xs text-[var(--rok-text-secondary)] m-0">
                {bi(
                  '登录并同意权限后会自动回到 RokBot 并完成绑定。',
                  'RokBot will automatically detect completion once you approve access.',
                  lang,
                )}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => void copyText('authUrl', waitingAuthUrl)}
                className="h-8 px-3 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                {copiedKey === 'authUrl' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{bi('复制授权链接', 'Copy link', lang)}</span>
              </button>
              {safeWaitingAuthUrl && (
                <a
                  href={safeWaitingAuthUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="h-8 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold inline-flex items-center gap-1.5 no-underline"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>{bi('重新打开浏览器', 'Re-open browser', lang)}</span>
                </a>
              )}
              <button
                type="button"
                onClick={() => {
                  abortRef.current?.abort();
                  setWaitingAuthUrl(null);
                }}
                className="h-8 px-3 rounded-full text-xs text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
              >
                {bi('取消', 'Cancel', lang)}
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Quick One-Click Pathways */}
            {(composioToolkit || mcpEndpointUrl) && (
              <div className="space-y-2">
                {composioToolkit && composioConfigured && (
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="connector-auth-composio-btn"
                    onClick={() => void handleStartStrategy('composio')}
                    className="w-full h-10 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                  >
                    <Sparkles className="w-4 h-4" />
                    <span>{bi('通过 Composio 一键浏览器授权', 'One-click Connect via Composio', lang)}</span>
                  </button>
                )}

                {composioToolkit && !composioConfigured && (
                  <div className="p-3 rounded-[14px] bg-[var(--rok-blue-accent)]/8 border border-[var(--rok-blue-accent)]/20 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[var(--rok-text-primary)]">
                        {bi('想免配置一键授权 Google / 微软 / 250+ 应用？', 'Want zero-setup OAuth for 250+ apps?', lang)}
                      </div>
                      <div className="text-[11px] text-[var(--rok-text-secondary)] mt-0.5">
                        {bi(
                          '在「网关与插件」填入 1 个 Composio API Key 即可开启托管登录。',
                          'Add one Composio API Key in Gateways & Plugins for managed OAuth.',
                          lang,
                        )}
                      </div>
                    </div>
                    {isAdmin && onOpenGateways && (
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          onOpenGateways();
                        }}
                        className="h-7 px-3 rounded-full bg-[var(--rok-blue-accent)] text-white text-[11px] font-semibold shrink-0 cursor-pointer"
                      >
                        {bi('去配置', 'Setup', lang)}
                      </button>
                    )}
                  </div>
                )}

                {mcpEndpointUrl && (
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="connector-auth-mcp-dcr-btn"
                    onClick={() => void handleStartStrategy('mcp-dcr')}
                    className="w-full h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[var(--rok-text-primary)] text-xs font-semibold inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>{bi('尝试官方 Remote MCP 自动注册授权 (DCR)', 'Try Remote MCP OAuth (DCR)', lang)}</span>
                  </button>
                )}
              </div>
            )}

            {/* Mode Switcher Tabs */}
            <div className="inline-flex w-full p-1 rounded-full bg-[var(--rok-bg-surface-2)]">
              <button
                type="button"
                data-testid="connector-auth-tab-oauth"
                onClick={() => setTab('oauth')}
                className={`flex-1 h-8 rounded-full text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition ${
                  tab === 'oauth'
                    ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                    : 'text-[var(--rok-text-secondary)]'
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>{bi('OAuth 应用配置', 'OAuth App', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="connector-auth-tab-credentials"
                onClick={() => setTab('credentials')}
                className={`flex-1 h-8 rounded-full text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition ${
                  tab === 'credentials'
                    ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                    : 'text-[var(--rok-text-secondary)]'
                }`}
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>{bi('Token / 凭据直连', 'Token / Credentials', lang)}</span>
              </button>
            </div>

            {tab === 'oauth' ? (
              <form
                data-testid="connector-oauth-app-form"
                onSubmit={handleSaveOAuthAppAndLaunch}
                className="space-y-3"
              >
                {/* Copyable Redirect URI */}
                {redirectUri && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] font-semibold text-[var(--rok-text-secondary)]">
                      <span>{bi('回调地址（Redirect URI，复制到厂商后台）', 'Redirect URI (copy to provider console)', lang)}</span>
                      {docsUrl && (
                        <a
                          href={docsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[var(--rok-blue-accent)] inline-flex items-center gap-0.5 no-underline hover:underline"
                        >
                          <span>{bi('创建应用', 'Console', lang)}</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        readOnly
                        data-testid="connector-oauth-redirect-uri"
                        value={redirectUri}
                        className="flex-1 h-8 px-2.5 rounded-[9px] bg-[var(--rok-bg-surface-2)] text-[11.5px] font-mono outline-none"
                      />
                      <button
                        type="button"
                        data-testid="connector-oauth-copy-redirect"
                        onClick={() => void copyText('redirect', redirectUri)}
                        className="h-8 px-2.5 rounded-[9px] bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-xs inline-flex items-center gap-1 cursor-pointer shrink-0"
                      >
                        {copiedKey === 'redirect' ? <Check className="w-3.5 h-3.5 text-[var(--rok-success)]" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{bi('复制', 'Copy', lang)}</span>
                      </button>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-[var(--rok-text-secondary)]">Client ID</label>
                    <input
                      type="text"
                      required
                      data-testid="connector-oauth-client-id"
                      value={clientId}
                      onChange={(e) => setClientId(e.target.value)}
                      placeholder="your-client-id"
                      className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-[var(--rok-text-secondary)]">
                      Client Secret {hasSavedSecret ? bi('（已保存）', '(saved)', lang) : bi('（可选）', '(optional)', lang)}
                    </label>
                    <input
                      type="password"
                      data-testid="connector-oauth-client-secret"
                      value={clientSecret}
                      onChange={(e) => setClientSecret(e.target.value)}
                      placeholder={hasSavedSecret ? '••••••••' : 'client-secret'}
                      className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                    />
                  </div>
                </div>

                {/* Collapsible Advanced Endpoints */}
                <div>
                  <button
                    type="button"
                    onClick={() => setAdvancedOpen((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer"
                  >
                    <ChevronDown className={`w-3.5 h-3.5 transition-transform ${advancedOpen ? '' : '-rotate-90'}`} />
                    <span>{bi('高级选项（授权端点 / Scopes）', 'Advanced (Endpoints / Scopes)', lang)}</span>
                  </button>
                  {advancedOpen && (
                    <div className="mt-2 space-y-2 p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)]/50">
                      <input
                        type="url"
                        value={authorizeUrl}
                        onChange={(e) => setAuthorizeUrl(e.target.value)}
                        placeholder="Authorize URL (https://...)"
                        className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                      />
                      <input
                        type="url"
                        value={tokenUrl}
                        onChange={(e) => setTokenUrl(e.target.value)}
                        placeholder="Token URL (https://...)"
                        className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                      />
                      <input
                        type="text"
                        value={scopesText}
                        onChange={(e) => setScopesText(e.target.value)}
                        placeholder="Scopes (space separated)"
                        className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                      />
                    </div>
                  )}
                </div>

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={onClose}
                    className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-medium cursor-pointer"
                  >
                    {bi('取消', 'Cancel', lang)}
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    data-testid="connector-oauth-save-btn"
                    className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    <span>{bi('保存并发起授权', 'Save & Authorize', lang)}</span>
                  </button>
                </div>
              </form>
            ) : (
              <form
                data-testid="connector-manual-oauth-form"
                onSubmit={handleSubmitCredentials}
                className="space-y-3"
              >
                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-[var(--rok-text-secondary)]">
                    {bi('账号名称', 'Account label', lang)}
                  </label>
                  <input
                    type="text"
                    value={accountLabel}
                    onChange={(e) => setAccountLabel(e.target.value)}
                    placeholder={`${target.name} Account`}
                    className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
                  />
                </div>

                {authFields.length > 0 ? (
                  authFields.map((field) => (
                    <div key={field.key} className="space-y-1">
                      <label className="text-[11px] font-semibold text-[var(--rok-text-secondary)]">
                        {isSimplifiedChinese(lang) ? field.labelZh || field.label : field.label}
                        {field.required ? ' *' : ''}
                      </label>
                      {field.type === 'select' && field.options?.length ? (
                        <RokBotSelect
                          size="sm"
                          value={credValues[field.key] ?? field.defaultValue ?? field.options[0]!.value}
                          options={field.options}
                          onChange={(val) => setCredValues((prev) => ({ ...prev, [field.key]: val }))}
                          className="h-9"
                        />
                      ) : (
                        <input
                          type={field.type === 'password' ? 'password' : field.type === 'url' ? 'url' : 'text'}
                          required={field.required}
                          data-testid={`connector-cred-field-${field.key}`}
                          value={credValues[field.key] ?? ''}
                          onChange={(e) => setCredValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                          placeholder={field.placeholder ?? ''}
                          className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                        />
                      )}
                    </div>
                  ))
                ) : (
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-[var(--rok-text-secondary)]">
                      {bi('Access Token / API Key', 'Access Token / API Key', lang)}
                    </label>
                    <input
                      type="password"
                      required
                      data-testid="connector-cred-field-token"
                      value={credValues.token ?? ''}
                      onChange={(e) => setCredValues((prev) => ({ ...prev, token: e.target.value }))}
                      placeholder={bi('粘贴访问令牌或密钥', 'Paste access token or API key', lang)}
                      className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                    />
                  </div>
                )}

                {tokenGuideUrl && (
                  <a
                    href={tokenGuideUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11.5px] text-[var(--rok-blue-accent)] hover:underline no-underline"
                  >
                    <span>{bi('如何获取令牌 / 应用凭据？', 'Get token / app credentials', lang)}</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={onClose}
                    className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-medium cursor-pointer"
                  >
                    {bi('取消', 'Cancel', lang)}
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    data-testid="connector-cred-submit-btn"
                    className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    <span>{bi('连接并测试', 'Connect & Test', lang)}</span>
                  </button>
                </div>
              </form>
            )}
          </>
        )}
      </div>
    </Modal>
  );
};
