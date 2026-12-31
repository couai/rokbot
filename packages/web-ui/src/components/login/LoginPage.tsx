import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RokBotCheckbox } from '@/components/common/RokBotCheckbox';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ClipboardPaste,
  Eye,
  EyeOff,
  Globe,
  Laptop,
  Lock,
  Moon,
  ShieldCheck,
  Sun,
  Trash2,
  User,
} from 'lucide-react';
import type { LogoAnimationState } from '@rokbot/design-tokens';
import { bi } from '@/lib/i18n';
import { LanguageSelect } from '@/components/common/LanguageSelect';
import type { AppearanceMode } from '@/lib/theme';
import { useRosterStore } from '@/stores/roster-store';
import { dedupeAccountsByHostAndUser, useSessionStore } from '@/stores/session-store';
import { navigateUrlForRoute, useUiStore } from '@/stores/ui-store';
import { getDesktopBridge, isMacDesktopFrameless } from '@/transport/desktop-bridge';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { RokBotLivingLogo } from '@/components/common/LivingLogo';

export function looksLikeTailcatAddress(value: string): boolean {
  const input = (value || '').trim();
  return /^tailcat:\/\/connect\//i.test(input) || /^tc[A-Za-z0-9_-]{30,16384}$/.test(input);
}

export interface ConnectLinkParams {
  url: string;
  username?: string;
  password?: string;
  tailcat?: string;
  auto?: boolean;
  tab?: string;
  theme?: 'light' | 'dark';
}

export function isValidConnectUrl(targetUrl: string): boolean {
  const trimmed = (targetUrl || '').trim();
  if (!trimmed) return false;
  if (looksLikeTailcatAddress(trimmed)) return true;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function parseConnectDeepLink(rawUri: string): ConnectLinkParams | null {
  if (typeof rawUri !== 'string') return null;
  const trimmed = rawUri.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'rokbot-local:' && proto !== 'rokbot:') return null;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
  if (!((host === 'connect' && (path === '' || path === '/')) || (host === '' && path === '/connect'))) {
    return null;
  }
  const targetUrl = parsed.searchParams.get('url')?.trim() || parsed.searchParams.get('tailcat')?.trim();
  if (!targetUrl || !isValidConnectUrl(targetUrl)) return null;
  const themeRaw = parsed.searchParams.get('theme')?.trim().toLowerCase();
  const autoRaw = parsed.searchParams.get('auto')?.trim().toLowerCase();
  const tailcatParam = parsed.searchParams.get('tailcat')?.trim();
  return {
    url: targetUrl,
    ...(tailcatParam ? { tailcat: tailcatParam } : {}),
    ...(parsed.searchParams.get('username')?.trim()
      ? { username: parsed.searchParams.get('username')!.trim() }
      : {}),
    ...(parsed.searchParams.get('password') ? { password: parsed.searchParams.get('password')! } : {}),
    ...(autoRaw === '1' || autoRaw === 'true' ? { auto: true } : {}),
    ...(parsed.searchParams.get('tab')?.trim() ? { tab: parsed.searchParams.get('tab')!.trim() } : {}),
    ...(themeRaw === 'light' || themeRaw === 'dark' ? { theme: themeRaw } : {}),
  };
}

export function parseConnectFromSearch(search: string): ConnectLinkParams | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  const connectParam = params.get('connect');
  if (connectParam) {
    return parseConnectDeepLink(connectParam);
  }
  const rawUrl = params.get('url')?.trim() || params.get('tailcat')?.trim();
  if (!rawUrl || !isValidConnectUrl(rawUrl)) return null;
  const autoRaw = params.get('auto')?.trim().toLowerCase();
  const themeRaw = params.get('theme')?.trim().toLowerCase();
  const username = params.get('username')?.trim();
  const password = params.get('password');
  const tailcatParam = params.get('tailcat')?.trim();
  const tab = params.get('tab')?.trim();
  return {
    url: rawUrl,
    ...(tailcatParam ? { tailcat: tailcatParam } : looksLikeTailcatAddress(rawUrl) ? { tailcat: rawUrl } : {}),
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(autoRaw === '1' || autoRaw === 'true' ? { auto: true } : {}),
    ...(tab ? { tab } : {}),
    ...(themeRaw === 'light' || themeRaw === 'dark' ? { theme: themeRaw } : {}),
  };
}

function defaultHostUrl(): string {
  if (typeof window !== 'undefined' && window.location.protocol.startsWith('http')) {
    return window.location.origin;
  }
  return '';
}

function hasConnectParamsInUrl(): boolean {
  if (typeof window === 'undefined') return false;
  return parseConnectFromSearch(window.location.search) !== null;
}

export const LoginPage: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const appearance = useSessionStore((s) => s.appearance);
  const setAppearance = useSessionStore((s) => s.setAppearance);
  const localeMode = useSessionStore((s) => s.localeMode);
  const setLocaleMode = useSessionStore((s) => s.setLocaleMode);
  const rawAccounts = useSessionStore((s) => s.accounts);
  const savedAccounts = useSessionStore((s) => s.savedAccounts);
  const authenticated = useSessionStore((s) => s.authenticated);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const accounts = useMemo(() => {
    const savedById = new Map(savedAccounts.map((s) => [s.id, s]));
    return dedupeAccountsByHostAndUser(
      rawAccounts.map((acc) => {
        const saved = savedById.get(acc.id);
        return saved ? { ...saved, ...acc } : acc;
      }),
      activeAccount?.id ?? null,
    );
  }, [rawAccounts, savedAccounts, activeAccount?.id]);
  const pair = useSessionStore((s) => s.pair);
  const switchAccount = useSessionStore((s) => s.switchAccount);
  const removeAccount = useSessionStore((s) => s.removeAccount);
  const refreshHostContext = useSessionStore((s) => s.refreshHostContext);
  const setRoute = useUiStore((s) => s.setRoute);
  const pendingConnectLink = useUiStore((s) => s.pendingConnectLink);
  const setPendingConnectLink = useUiStore((s) => s.setPendingConnectLink);
  const pushToast = useUiStore((s) => s.pushToast);

  const [stage, setStage] = useState<'welcome' | 'login'>(() =>
    authenticated || pendingConnectLink || hasConnectParamsInUrl() ? 'login' : 'welcome',
  );
  const [hostUrl, setHostUrl] = useState(defaultHostUrl);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const isDesktop = Boolean(getDesktopBridge());
  const [preferTailcat, setPreferTailcat] = useState(isDesktop);
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [succeeded, setSucceeded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedOpen, setSavedOpen] = useState(true);
  const [pendingConnectRequest, setPendingConnectRequest] = useState<ConnectLinkParams | null>(() =>
    typeof window !== 'undefined' ? parseConnectFromSearch(window.location.search) : null,
  );

  const runPasswordLogin = useCallback(
    async (
      targetUrl: string,
      user: string,
      pass: string,
      useTailcat?: boolean,
      postLoginTab?: string,
    ) => {
      if (!pass) {
        setError(bi('请输入密码', 'Please enter password', lang));
        return;
      }
      const isTailcatUrl = looksLikeTailcatAddress(targetUrl);
      const effectiveTailcat = isTailcatUrl ? true : (useTailcat ?? preferTailcat);
      setSubmitting(true);
      setError(null);
      try {
        await pair({
          gatewayUrl: targetUrl,
          password: pass,
          preferTailcat: effectiveTailcat,
          ...(isTailcatUrl ? { tailcatLink: targetUrl } : {}),
          ...(user.trim() ? { username: user.trim() } : {}),
        });
        setSucceeded(true);
        setPendingConnectRequest(null);
        await Promise.all([refreshHostContext(), useRosterStore.getState().loadAgents()]);
        if (postLoginTab === 'connectors') {
          useUiStore.getState().openConnectors('catalog');
        } else if (postLoginTab === 'settings') {
          useUiStore.getState().openSettings('account');
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : bi('登录失败', 'Sign in failed', lang));
      } finally {
        setSubmitting(false);
      }
    },
    [lang, pair, preferTailcat, refreshHostContext],
  );

  const applyExternalConnectPrefill = useCallback(
    (connect: ConnectLinkParams) => {
      if (!isValidConnectUrl(connect.url)) return;
      setStage('login');
      if (connect.theme) setAppearance(connect.theme);
      setHostUrl(connect.url);
      if (connect.tailcat || looksLikeTailcatAddress(connect.url)) {
        setPreferTailcat(true);
      }
      setUsername(connect.username ?? '');
      setPassword(connect.password ?? '');
      setError(null);
      setPendingConnectRequest(connect);
    },
    [setAppearance],
  );

  // Apply pending desktop deep-link stored by App.tsx (prefill + explicit confirmation, never auto-pair)
  useEffect(() => {
    if (!pendingConnectLink) return;
    applyExternalConnectPrefill(pendingConnectLink);
    setPendingConnectLink(null);
  }, [pendingConnectLink, applyExternalConnectPrefill, setPendingConnectLink]);

  // Parse `?connect=` or `?url=...&username=...` on mount + scrub credentials from URL + handle desktop deep-link (prefill only)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const parsedConnect = parseConnectFromSearch(window.location.search);
    if (parsedConnect) {
      applyExternalConnectPrefill(parsedConnect);
    }
    if (window.location.search) {
      const params = new URLSearchParams(window.location.search);
      if (params.has('password') || params.has('token') || params.has('connect')) {
        params.delete('password');
        params.delete('token');
        params.delete('connect');
        const nextQuery = params.toString();
        const cleanUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`;
        window.history.replaceState(null, '', cleanUrl);
      }
    }

    const bridge = getDesktopBridge();
    if (!bridge) return;
    return bridge.navigation.onDeepLink((link) => {
      if (link.kind === 'connect') {
        applyExternalConnectPrefill(link);
      }
    });
  }, [applyExternalConnectPrefill]);

  const cycleAppearance = () => {
    const order: AppearanceMode[] = ['auto', 'light', 'dark'];
    const idx = order.indexOf(appearance);
    setAppearance(order[(idx + 1) % order.length]!);
  };

  const handlePasteHostOrUri = async () => {
    try {
      const text = await navigator.clipboard?.readText();
      if (!text?.trim()) return;
      const trimmed = text.trim();
      const parsed = parseConnectDeepLink(trimmed);
      if (parsed) {
        setHostUrl(parsed.url);
        if (parsed.tailcat || looksLikeTailcatAddress(parsed.url)) {
          setPreferTailcat(true);
        }
        if (parsed.username) setUsername(parsed.username);
        if (parsed.password) setPassword(parsed.password);
        if (parsed.theme) setAppearance(parsed.theme);
        pushToast(bi('已识别连接链接', 'Connection link applied', lang), 'success');
      } else {
        setHostUrl(trimmed);
        if (looksLikeTailcatAddress(trimmed)) {
          setPreferTailcat(true);
        }
      }
    } catch {
      pushToast(bi('无法读取剪贴板', 'Clipboard unavailable', lang), 'warning');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmedHost = hostUrl.trim();
    if (!trimmedHost) {
      setError(bi('请输入 Host 地址或 Tailcat 链接', 'Please enter Host address or Tailcat link', lang));
      return;
    }
    const isTailcatUrl = looksLikeTailcatAddress(trimmedHost);
    await runPasswordLogin(
      trimmedHost,
      username,
      password,
      isTailcatUrl ? true : preferTailcat,
      pendingConnectRequest?.tab,
    );
  };

  const handleConfirmConnect = async () => {
    setError(null);
    const trimmedHost = hostUrl.trim();
    if (!trimmedHost) {
      setError(bi('请输入 Host 地址或 Tailcat 链接', 'Please enter Host address or Tailcat link', lang));
      return;
    }
    const isTailcatUrl = looksLikeTailcatAddress(trimmedHost);
    const effectiveUsername = username.trim()
      ? username.trim()
      : pendingConnectRequest?.auto
        ? 'admin'
        : '';
    await runPasswordLogin(
      trimmedHost,
      effectiveUsername,
      password,
      isTailcatUrl ? true : preferTailcat,
      pendingConnectRequest?.tab,
    );
  };

  const handleDismissConnectRequest = () => {
    setPendingConnectRequest(null);
    setHostUrl(defaultHostUrl());
    setUsername('');
    setPassword('');
    setError(null);
  };

  const handleSwitchSaved = async (accountId: string) => {
    setError(null);
    setSubmitting(true);
    try {
      await switchAccount(accountId);
      setSucceeded(true);
      await Promise.all([refreshHostContext(), useRosterStore.getState().loadAgents()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : bi('切换失败', 'Switch failed', lang));
    } finally {
      setSubmitting(false);
    }
  };

  const logoState: LogoAnimationState = submitting
    ? 'connecting'
    : error
      ? 'error'
      : succeeded
        ? 'success'
        : 'idle';

  const themeIcon =
    appearance === 'light' ? (
      <Sun className="w-4 h-4" />
    ) : appearance === 'dark' ? (
      <Moon className="w-4 h-4" />
    ) : (
      <Laptop className="w-4 h-4" />
    );

  const themeLabel =
    appearance === 'light'
      ? bi('浅色', 'Light', lang)
      : appearance === 'dark'
        ? bi('深色', 'Dark', lang)
        : bi('系统', 'System', lang);

  // Concept A — Soft Atmospheric Light Orbital (7 diverse 3D organic mascots with depth of field)
  const FLOATING_MASCOTS = [
    { id: 'm-hex', shape: 'hex', color: '#94A3B8', x: '43%', y: '18%', size: 74, rot: -8, dx: 4, dy: 6, dur: '6.4s', anim: 'rok-welcome-float-a', blur: 1.5, opacity: 0.88, hero: false },
    { id: 'm-star', shape: 'star', color: '#F59E0B', x: '20%', y: '27%', size: 112, rot: -10, dx: 6, dy: -5, dur: '5.8s', anim: 'rok-welcome-float-b', blur: 0, opacity: 0.98, hero: false },
    { id: 'm-cloud', shape: 'cloud', color: '#F97316', x: '75%', y: '25%', size: 124, rot: 4, dx: -6, dy: 7, dur: '6.6s', anim: 'rok-welcome-float-a', blur: 0, opacity: 1, hero: false },
    { id: 'm-square', shape: 'square', color: '#8B5CF6', x: '11%', y: '50%', size: 88, rot: -14, dx: 5, dy: 6, dur: '5.4s', anim: 'rok-welcome-float-b', blur: 0.5, opacity: 0.96, hero: false },
    { id: 'm-heart', shape: 'heart', color: '#F43F5E', x: '88%', y: '45%', size: 90, rot: 10, dx: -5, dy: 5, dur: '6.1s', anim: 'rok-welcome-float-a', blur: 0, opacity: 0.98, hero: false },
    { id: 'm-teardrop', shape: 'teardrop', color: '#14B8A6', x: '25%', y: '68%', size: 116, rot: -6, dx: 6, dy: -6, dur: '6.8s', anim: 'rok-welcome-float-b', blur: 0, opacity: 1, hero: false },
    { id: 'm-hero', shape: 'blob', color: '#1D7AFC', x: '74%', y: '67%', size: 136, rot: 6, dx: -7, dy: -5, dur: '7.4s', anim: 'rok-welcome-float-a', blur: 0, opacity: 1, hero: true },
  ] as const;

  const framelessMac = isMacDesktopFrameless();
  const [isFullscreen, setIsFullscreen] = useState<boolean>(() =>
    Boolean(getDesktopBridge()?.bootSnapshot?.windowState?.isFullscreen),
  );

  useEffect(() => {
    const b = getDesktopBridge();
    if (!b?.window) return;
    let active = true;
    void b.window.getState?.().then((st) => {
      if (active) setIsFullscreen(Boolean(st.isFullscreen));
    }).catch(() => {});
    const unsub = b.window.onWindowStateChanged?.((st) => {
      setIsFullscreen(Boolean(st.isFullscreen));
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, []);

  return (
    <div
      data-testid="login-page"
      className={
        stage === 'welcome'
          ? `min-h-full w-full bg-[var(--rok-bg-paper)] text-[var(--rok-text-primary)] flex flex-col items-center justify-between px-6 pb-6 relative overflow-hidden ${framelessMac ? 'pt-11' : 'pt-6'}`
          : `min-h-full rok-login-backdrop text-[var(--rok-text-primary)] flex flex-col items-center justify-center px-4 pb-8 relative ${framelessMac ? 'pt-12' : 'pt-8'}`
      }
    >
      {framelessMac && (
        <div
          aria-hidden="true"
          className="fixed top-0 inset-x-0 h-11 rok-titlebar-drag z-10 pointer-events-auto"
        />
      )}
      {stage === 'welcome' && (
        <>
          <style>{`
            @keyframes rok-welcome-float-a {
              0%, 100% { transform: translate3d(0, 0, 0) rotate(var(--rok-rot, 0deg)); }
              50% { transform: translate3d(var(--rok-dx, 6px), var(--rok-dy, 8px), 0) rotate(calc(var(--rok-rot, 0deg) + 2deg)); }
            }
            @keyframes rok-welcome-float-b {
              0%, 100% { transform: translate3d(0, 0, 0) rotate(var(--rok-rot, 0deg)); }
              50% { transform: translate3d(var(--rok-dx, -6px), var(--rok-dy, -8px), 0) rotate(calc(var(--rok-rot, 0deg) - 2deg)); }
            }
            .rok-welcome-tile {
              animation-timing-function: ease-in-out;
              animation-iteration-count: infinite;
              will-change: transform;
            }
            @media (prefers-reduced-motion: reduce) {
              .rok-welcome-tile { animation: none !important; }
            }
          `}</style>

          {/* Centered atmospheric dual-tone mist strictly behind floating mascots (z-0 vs z-10) */}
          <div
            data-testid="welcome-ambient-glow"
            aria-hidden="true"
            className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[580px] h-[580px] z-0 rok-living-breathe-idle"
            style={{
              background:
                'radial-gradient(circle, rgba(56,189,248,0.16) 0%, rgba(167,139,250,0.09) 42%, rgba(56,189,248,0) 70%)',
            }}
          />

          {/* Floating multi-scale 3D glossy organic RokBot mascots framing center orbital (z-10) */}
          <div
            data-testid="welcome-mascots-layer"
            className="absolute inset-0 z-10 pointer-events-none overflow-hidden flex items-center justify-center"
            aria-hidden="true"
          >
            <div className="relative w-full h-full max-w-[740px]">
              {FLOATING_MASCOTS.map((m) => (
                <div
                  key={m.id}
                  className="absolute -translate-x-1/2 -translate-y-1/2 z-10"
                  style={{ left: m.x, top: m.y, opacity: m.opacity }}
                >
                  <div
                    className="rok-welcome-tile"
                    style={
                      {
                        animationName: m.anim,
                        animationDuration: m.dur,
                        '--rok-rot': `${m.rot}deg`,
                        '--rok-dx': `${m.dx}px`,
                        '--rok-dy': `${m.dy}px`,
                        transform: `rotate(${m.rot}deg)`,
                        filter: `${m.blur > 0 ? `blur(${m.blur}px) ` : ''}drop-shadow(0 12px 24px ${m.color}38)`,
                      } as React.CSSProperties
                    }
                  >
                    <RokBotLivingAvatar
                      id={m.id}
                      name={m.shape}
                      avatarStyle="orb"
                      avatarShape={m.shape}
                      avatarColor={m.color}
                      size={m.size}
                      thinking={m.hero}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      {/* Top utility bar */}
      <div
        className={`${framelessMac ? 'rok-titlebar-drag ' : ''}${
          framelessMac && !isFullscreen ? 'pl-[78px] ' : ''
        }${
          stage === 'welcome'
            ? 'relative z-20 w-full max-w-[960px] flex items-center justify-between gap-2'
            : 'relative z-20 w-full max-w-[480px] flex items-center justify-between gap-2 mb-5'
        }`}
      >
        <div className="flex items-center gap-2 rok-titlebar-no-drag">
          {authenticated && activeAccount ? (
            <button
              type="button"
              data-testid="login-back-workspace-btn"
              onClick={() => {
                setRoute('workspace');
                navigateUrlForRoute('workspace');
              }}
              className="h-9 px-3 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-xs font-semibold flex items-center gap-1.5 hover:bg-[var(--rok-bg-surface-2)] transition cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>{bi('返回工作区', 'Back to Workspace', lang)}</span>
            </button>
          ) : stage === 'login' ? (
            <button
              type="button"
              data-testid="login-back-welcome-btn"
              onClick={() => setStage('welcome')}
              className="h-9 px-3 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-xs font-semibold flex items-center gap-1.5 hover:bg-[var(--rok-bg-surface-2)] transition cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>{bi('返回', 'Back', lang)}</span>
            </button>
          ) : null}
          {stage === 'login' && (
            <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-[var(--rok-bg-card)]/80 border border-[var(--rok-border-subtle)] text-[13px] font-bold tracking-tight">
              <span className="w-2 h-2 rounded-full bg-[#38BDF8]" />
              RokBot
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 rok-titlebar-no-drag">
          <LanguageSelect
            value={localeMode}
            lang={lang}
            onChange={(next) => setLocaleMode(next)}
            compact
            testIdPrefix="login-lang"
          />
          <button
            type="button"
            data-testid="login-theme-btn"
            onClick={cycleAppearance}
            aria-label={bi('切换主题', 'Switch theme', lang)}
            className="h-9 px-3 rounded-full bg-[var(--rok-bg-card)]/90 border border-[var(--rok-border)] text-xs font-semibold flex items-center gap-1.5 hover:bg-[var(--rok-bg-surface-2)] transition cursor-pointer"
          >
            {themeIcon}
            <span>{themeLabel}</span>
          </button>
        </div>
      </div>

      {/* Floating-Mascots Editorial Welcome Stage */}
      <div
        data-testid="welcome-stage"
        className={
          stage === 'welcome'
            ? 'relative z-20 flex-1 w-full max-w-[440px] flex flex-col items-center justify-between text-center pt-10 pb-2 rok-chip-in'
            : 'hidden'
        }
      >
        <div />

        <div className="px-4 py-6 rounded-3xl">
          <h1 className="text-[36px] sm:text-[42px] font-bold tracking-tight text-[var(--rok-text-primary)]">
            RokBot
          </h1>
          <p className="text-[15.5px] sm:text-[16px] text-[var(--rok-text-secondary)] mt-3 leading-relaxed whitespace-pre-line">
            {bi(
              '你的全天候私有 AI 团队\n真正替你把事情做完',
              'Your team of always-on Bots\nthat finish the work',
              lang,
            )}
          </p>
        </div>

        <div className="w-full space-y-2.5 pt-6">
          <button
            type="button"
            data-testid="welcome-get-started-btn"
            onClick={() => setStage('login')}
            className="w-full h-12 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[15.5px] font-semibold flex items-center justify-center gap-2 hover:opacity-90 active:scale-[0.99] transition cursor-pointer shadow-sm"
          >
            <span>{bi('开始使用', 'Connect to Host', lang)}</span>
            <ArrowRight className="w-4 h-4" />
          </button>

          {accounts.length > 0 && (
            <button
              type="button"
              data-testid="welcome-saved-accounts-btn"
              onClick={() => setStage('login')}
              className="w-full h-10 rounded-full bg-[var(--rok-bg-card)]/90 border border-[var(--rok-border)] text-[13px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] transition cursor-pointer"
            >
              {bi(
                `或快速进入已保存账号 (${accounts.length})`,
                `Or switch to a saved account (${accounts.length})`,
                lang,
              )}
            </button>
          )}

          <p className="text-[12px] text-[var(--rok-text-muted)] pt-1">
            {bi(
              '私有部署 · 数据与记忆完全掌握在自己手中',
              'Self-hosted · Your data & memory stay in your control',
              lang,
            )}
          </p>
        </div>
      </div>

      {/* Main elevated glass login card */}
      <div
        className={
          stage === 'login'
            ? 'relative z-20 w-full max-w-[460px] rok-glass border border-[var(--rok-border-subtle)] rounded-[24px] p-6 sm:p-7 space-y-5 rok-chip-in'
            : 'hidden'
        }
        style={{ boxShadow: '0 16px 48px var(--rok-shadow-ambient)' }}
      >
        {/* Hero */}
        <div className="flex flex-col items-center text-center">
          <RokBotLivingLogo state={logoState} size={80} className="mb-3" />
          <p className="text-[12.5px] font-medium text-[var(--rok-text-muted)]">
            RokBot · {bi('多端工作区', 'Connected Workspace', lang)}
          </p>
          <h1 className="text-[26px] font-bold tracking-tight mt-1">
            {bi('登录你的 RokBot', 'Sign in to RokBot', lang)}
          </h1>
          <p className="text-[13.5px] text-[var(--rok-text-secondary)] mt-1 leading-relaxed max-w-[340px]">
            {bi(
              '输入 Host 地址与管理员或成员账号密码，进入工作区。',
              'Enter the Host address and your account credentials to sign in.',
              lang,
            )}
          </p>
        </div>

        {/* Collapsible Saved Accounts Dock */}
        {accounts.length > 0 && (
          <div
            data-testid="login-account-list"
            className="bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] rounded-[16px] overflow-hidden"
          >
            <button
              type="button"
              onClick={() => setSavedOpen((o) => !o)}
              className="w-full px-3.5 py-2.5 bg-[var(--rok-bg-surface-2)]/70 flex items-center justify-between text-xs font-bold text-[var(--rok-text-secondary)] uppercase tracking-wide cursor-pointer"
            >
              <span>
                {bi('已保存的 Host 账号', 'Saved Host Accounts', lang)} ({accounts.length})
              </span>
              <ChevronDown
                className={`w-4 h-4 transition-transform ${savedOpen ? 'rotate-180' : ''}`}
              />
            </button>
            {savedOpen && (
              <div className="divide-y divide-[var(--rok-border-subtle)]">
                {accounts.map((acc) => (
                  <div
                    key={acc.id}
                    className="flex items-center justify-between px-3.5 py-2.5 hover:bg-[var(--rok-bg-surface-2)]/40 transition"
                  >
                    <button
                      type="button"
                      data-testid={`login-saved-account-${acc.id}`}
                      onClick={() => void handleSwitchSaved(acc.id)}
                      className="flex-1 text-left min-w-0 pr-2 cursor-pointer"
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[14px] font-semibold truncate">{acc.label}</span>
                        {acc.user?.role && (
                          <span className="text-[10.5px] px-1.5 py-0 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] shrink-0">
                            {acc.user.role === 'admin'
                              ? bi('管理员', 'Admin', lang)
                              : bi('成员', 'Member', lang)}
                          </span>
                        )}
                      </div>
                      <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">
                        {acc.gatewayUrl} {acc.user?.username ? `· @${acc.user.username}` : ''}
                      </div>
                    </button>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleSwitchSaved(acc.id)}
                        className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>{bi('进入', 'Open', lang)}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void removeAccount(acc.id)}
                        aria-label={bi('移除账号', 'Remove account', lang)}
                        className="h-7 w-7 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {pendingConnectRequest && (
            <div
              data-testid="login-connect-confirm-banner"
              role="region"
              aria-label={bi('确认连接到此 Host', 'Confirm Host Connection', lang)}
              className="rounded-[16px] border border-amber-500/35 bg-amber-500/10 p-3.5 space-y-2.5"
            >
              <div className="flex items-start gap-2.5">
                <ShieldCheck className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-[13px] font-semibold text-[var(--rok-text-primary)] m-0">
                    {bi('确认连接到此 Host', 'Confirm Host Connection', lang)}
                  </p>
                  <p className="text-[12px] text-[var(--rok-text-secondary)] leading-relaxed m-0">
                    {pendingConnectRequest.auto
                      ? bi(
                          '外部链接请求自动登录以下 Host。为保障安全，已暂停自动登录，请核对地址与账号无误后确认连接。',
                          'An external link requested automatic sign-in. Auto-connect was paused for your confirmation — verify the Host address and account before connecting.',
                          lang,
                        )
                      : bi(
                          '已从链接预填连接参数，请核对 Host 地址无误后再确认连接。',
                          'Connection parameters were prefilled from an external link. Verify the Host address before connecting.',
                          lang,
                        )}
                  </p>
                  <div className="rounded-[10px] bg-[var(--rok-bg-card)]/80 border border-[var(--rok-border-subtle)] px-2.5 py-1.5 text-[12px] space-y-0.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Globe className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
                      <code
                        data-testid="login-connect-confirm-url"
                        className="font-mono text-[12px] text-[var(--rok-text-primary)] truncate"
                      >
                        {hostUrl.trim() || pendingConnectRequest.url}
                      </code>
                    </div>
                    {(username.trim() || pendingConnectRequest.username) && (
                      <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate pl-5">
                        @{username.trim() || pendingConnectRequest.username}
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="login-connect-cancel-btn"
                  onClick={handleDismissConnectRequest}
                  disabled={submitting}
                  className="h-8 px-3 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-xs font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] transition disabled:opacity-50 cursor-pointer"
                >
                  {bi('取消', 'Cancel', lang)}
                </button>
                <button
                  type="button"
                  data-testid="login-connect-confirm-btn"
                  onClick={() => void handleConfirmConnect()}
                  disabled={submitting}
                  className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold flex items-center gap-1.5 hover:opacity-90 transition disabled:opacity-50 cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>
                    {submitting
                      ? bi('正在连接…', 'Connecting…', lang)
                      : bi('确认并连接', 'Confirm & Connect', lang)}
                  </span>
                </button>
              </div>
            </div>
          )}

          {/* Pure Host URL input (zero /health probe) */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label
                htmlFor="rok-host-input"
                className="text-[12.5px] font-semibold text-[var(--rok-text-secondary)] flex items-center gap-1.5"
              >
                <span>{bi('Host 地址', 'Host address', lang)}</span>
                {looksLikeTailcatAddress(hostUrl) && (
                  <span
                    data-testid="login-tailcat-badge"
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-sky-500/12 text-sky-600 dark:text-sky-400 text-[10.5px] font-semibold"
                  >
                    <ShieldCheck className="w-3 h-3" />
                    Tailcat
                  </span>
                )}
              </label>
            </div>

            <div className="flex gap-2">
              <input
                id="rok-host-input"
                data-testid="login-host-input"
                type="text"
                inputMode="url"
                value={hostUrl}
                onChange={(e) => {
                  const val = e.target.value;
                  setHostUrl(val);
                  if (looksLikeTailcatAddress(val)) {
                    setPreferTailcat(true);
                  }
                }}
                placeholder={bi('https://host.example.com 或 tailcat://connect/...', 'https://host.example.com or tailcat://connect/...', lang)}
                className="flex-1 h-10 px-3.5 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[14px] outline-none focus:ring-2 focus:ring-[var(--rok-accent)]"
              />
              <button
                type="button"
                onClick={() => void handlePasteHostOrUri()}
                title={bi('粘贴地址或 rokbot-local:// 链接', 'Paste URL or connect link', lang)}
                className="h-10 px-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[12.5px] font-medium flex items-center gap-1.5 hover:opacity-80 cursor-pointer"
              >
                <ClipboardPaste className="w-4 h-4" />
                <span className="hidden sm:inline">{bi('粘贴', 'Paste', lang)}</span>
              </button>
            </div>
          </div>

          <div className="space-y-3">
            <div>
              <label
                htmlFor="rok-username-input"
                className="block text-[12.5px] font-semibold text-[var(--rok-text-secondary)] mb-1"
              >
                {bi('账号（用户名）', 'Username', lang)}
              </label>
              <div className="relative flex items-center">
                <User className="w-4 h-4 text-[var(--rok-text-muted)] absolute left-3.5 pointer-events-none" />
                <input
                  id="rok-username-input"
                  data-testid="login-username-input"
                  type="text"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="admin"
                  className="w-full h-11 pl-10 pr-3.5 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[14.5px] outline-none focus:ring-2 focus:ring-[var(--rok-accent)]"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="rok-password-input"
                className="block text-[12.5px] font-semibold text-[var(--rok-text-secondary)] mb-1"
              >
                {bi('密码', 'Password', lang)}
              </label>
              <div className="relative flex items-center">
                <Lock className="w-4 h-4 text-[var(--rok-text-muted)] absolute left-3.5 pointer-events-none" />
                <input
                  id="rok-password-input"
                  data-testid="login-password-input"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full h-11 pl-10 pr-11 rounded-[12px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] text-[14.5px] outline-none focus:ring-2 focus:ring-[var(--rok-accent)]"
                />
                <button
                  type="button"
                  data-testid="login-password-toggle"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? bi('隐藏密码', 'Hide password', lang) : bi('显示密码', 'Show password', lang)}
                  className="absolute right-2.5 w-8 h-8 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {isDesktop && (
              <label
                data-testid="login-tailcat-option"
                className="flex items-start gap-2.5 px-3 py-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 border border-[var(--rok-border-subtle)] cursor-pointer select-none hover:bg-[var(--rok-bg-surface-2)] transition"
              >
                <RokBotCheckbox
                  testId="login-tailcat-checkbox"
                  checked={looksLikeTailcatAddress(hostUrl) || preferTailcat}
                  disabled={looksLikeTailcatAddress(hostUrl)}
                  onChange={(checked) => setPreferTailcat(checked)}
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--rok-text-primary)]">
                    <span>{bi('尝试 Tailcat 连接', 'Try Tailcat connection', lang)}</span>
                    <span className="text-[10.5px] font-medium px-1.5 py-0 rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400">
                      {bi('内置隧道', 'Built-in', lang)}
                    </span>
                  </div>
                  <p className="text-[11.5px] text-[var(--rok-text-muted)] mt-0.5 leading-snug m-0">
                    {bi(
                      '支持 tailcat:// 链接或常规 Host 地址，优先加密直连，不可用时自动回退',
                      'Supports tailcat:// links or standard Host URLs; prefers encrypted direct tunnel with auto-fallback',
                      lang,
                    )}
                  </p>
                </div>
              </label>
            )}
          </div>

          {error && (
            <div
              data-testid="login-error"
              role="alert"
              className="px-3.5 py-2.5 rounded-[12px] bg-[var(--rok-danger)]/10 border border-[var(--rok-danger)]/30 text-[13px] text-[var(--rok-danger)] font-medium"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            data-testid="login-submit-btn"
            disabled={submitting}
            className="w-full h-11 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[15px] font-semibold hover:opacity-90 active:scale-[0.99] transition disabled:opacity-50 cursor-pointer"
          >
            {submitting ? bi('正在登录…', 'Signing in…', lang) : bi('登录', 'Sign In', lang)}
          </button>
        </form>
      </div>
    </div>
  );
};
