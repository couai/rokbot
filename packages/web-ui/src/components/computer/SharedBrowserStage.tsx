import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Loader2,
  Lock,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { bi, type Lang } from '@/lib/i18n';
import { api } from '@/transport';
import { getDesktopBridge } from '@/transport/desktop-bridge';

export interface SharedBrowserStageProps {
  agentId: string;
  lang: Lang;
  initialUrl?: string;
  onSynced?: (count: number) => void;
  onToast?: (msg: string, tone: 'info' | 'success' | 'danger') => void;
}

interface ElectronWebviewElement extends HTMLElement {
  loadURL?: (url: string) => Promise<void>;
  goBack?: () => void;
  goForward?: () => void;
  reload?: () => void;
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  getURL?: () => string;
}

function normalizeHttpUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'https://';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

const TWO_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'com.hk',
  'com.tw',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.au',
  'com.sg',
  'co.kr',
  'com.br',
]);

function isPrivateOrLocalHostname(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  return false;
}

export function deriveDomainsFromHosts(hosts: readonly string[]): string[] {
  const out = new Set<string>();
  for (const h of hosts) {
    const clean = h.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '').replace(/:\d+$/, '');
    if (!clean || !clean.includes('.') || clean.includes('*') || !/^[a-z0-9.-]+$/.test(clean)) continue;
    if (isPrivateOrLocalHostname(clean)) continue;
    out.add(clean);
    const parts = clean.split('.');
    if (parts.length > 2) {
      const lastTwo = parts.slice(-2).join('.');
      if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
        if (parts.length > 3) {
          out.add(parts.slice(-3).join('.'));
        }
      } else {
        out.add(lastTwo);
      }
    }
  }
  return [...out];
}

/**
 * Inline Electron `<webview partition="persist:rokbot-shared-browser">` stage
 * embedded directly inside the Cloud Computer modal (official `chunk-use-computer-shared-browser` parity).
 */
export const SharedBrowserStage: React.FC<SharedBrowserStageProps> = ({
  agentId,
  lang,
  initialUrl = 'https://www.google.com',
  onSynced,
  onToast,
}) => {
  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const visitedHostsRef = useRef<Set<string>>(new Set());
  const domReadyRef = useRef(false);

  const [urlInput, setUrlInput] = useState(initialUrl);
  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const [webviewSrc, setWebviewSrc] = useState(initialUrl);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [syncPhase, setSyncPhase] = useState<'idle' | 'syncing' | 'synced' | 'error'>('idle');
  const [syncedCount, setSyncedCount] = useState(0);

  const trackUrl = useCallback((raw: string) => {
    if (!raw || raw === 'about:blank') return;
    setCurrentUrl(raw);
    setUrlInput(raw);
    try {
      const host = new URL(raw).hostname;
      if (host) visitedHostsRef.current.add(host);
    } catch {
      // ignore invalid url
    }
  }, []);

  useEffect(() => {
    trackUrl(initialUrl);
  }, [initialUrl, trackUrl]);

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;
    const syncNav = () => {
      try {
        setCanGoBack(Boolean(wv.canGoBack?.()));
        setCanGoForward(Boolean(wv.canGoForward?.()));
        const u = wv.getURL?.();
        if (u) trackUrl(u);
      } catch {
        // ignore before dom-ready
      }
    };
    const onDomReady = () => {
      domReadyRef.current = true;
      syncNav();
    };
    const onStart = () => {
      setLoading(true);
      setLoadError(null);
    };
    const onStop = () => {
      setLoading(false);
      syncNav();
    };
    const onFailLoad = (e: Event) => {
      const ev = e as Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean };
      if (ev.isMainFrame === false || ev.errorCode === -3) return;
      setLoading(false);
      setLoadError(ev.errorDescription || `Error ${ev.errorCode ?? ''}`.trim());
    };
    const onNav = (e: Event) => {
      const ev = e as Event & { url?: string; isMainFrame?: boolean };
      if (ev.isMainFrame === false) return;
      if (ev.url) trackUrl(ev.url);
      syncNav();
    };
    wv.addEventListener('dom-ready', onDomReady);
    wv.addEventListener('did-start-loading', onStart);
    wv.addEventListener('did-stop-loading', onStop);
    wv.addEventListener('did-fail-load', onFailLoad);
    wv.addEventListener('did-navigate', onNav);
    wv.addEventListener('did-navigate-in-page', onNav);
    return () => {
      domReadyRef.current = false;
      wv.removeEventListener('dom-ready', onDomReady);
      wv.removeEventListener('did-start-loading', onStart);
      wv.removeEventListener('did-stop-loading', onStop);
      wv.removeEventListener('did-fail-load', onFailLoad);
      wv.removeEventListener('did-navigate', onNav);
      wv.removeEventListener('did-navigate-in-page', onNav);
    };
  }, [trackUrl]);

  const navigate = (raw: string) => {
    const target = normalizeHttpUrl(raw);
    setUrlInput(target);
    setCurrentUrl(target);
    setLoadError(null);
    const wv = webviewRef.current;
    if (domReadyRef.current && wv?.loadURL) {
      void wv.loadURL(target).catch(() => {
        setWebviewSrc(target);
      });
    } else {
      setWebviewSrc(target);
      if (wv) wv.setAttribute('src', target);
    }
  };

  const handleSyncCookies = async () => {
    const shared = getDesktopBridge()?.sharedBrowser;
    if (!shared || syncPhase === 'syncing') return;
    const hosts = [...visitedHostsRef.current];
    try {
      const cur = new URL(normalizeHttpUrl(currentUrl)).hostname;
      if (cur && !hosts.includes(cur)) hosts.push(cur);
    } catch {
      // ignore
    }
    const domains = deriveDomainsFromHosts(hosts);
    if (domains.length === 0) {
      onToast?.(bi('请先在浏览器中打开需要同步登录态的网站', 'Please open a website first to sync cookies', lang), 'info');
      return;
    }
    setSyncPhase('syncing');
    try {
      const extracted = await shared.extractCookies(domains);
      let cookies = extracted.cookies ?? [];
      if (cookies.length > 500) {
        let curHost = '';
        try {
          curHost = new URL(normalizeHttpUrl(currentUrl)).hostname.toLowerCase();
        } catch {
          curHost = '';
        }
        const curNoWww = curHost.startsWith('www.') ? curHost.slice(4) : curHost;
        const matchesCurrent = (domain: string | undefined): number => {
          if (!curNoWww || !domain) return 0;
          const d = domain.toLowerCase().replace(/^\.+/, '');
          return d === curHost || d === curNoWww || curHost.endsWith(`.${d}`) ? 1 : 0;
        };
        cookies = [...cookies]
          .sort((a, b) => matchesCurrent(b.domain) - matchesCurrent(a.domain))
          .slice(0, 500);
      }
      const res = await api.importSharedBrowserState(agentId, {
        allowedHosts: domains,
        cookies: cookies as unknown as Array<Record<string, unknown>>,
      });
      const count = res.importedCookies ?? cookies.length;
      setSyncedCount(count);
      setSyncPhase('synced');
      onSynced?.(count);
      onToast?.(
        bi(`已同步 ${count} 条 Cookie 到云电脑`, `Synced ${count} cookies to cloud computer`, lang),
        'success',
      );
    } catch (err) {
      setSyncPhase('error');
      onToast?.(
        err instanceof Error ? err.message : bi('同步失败，请重试', 'Sync failed, please retry', lang),
        'danger',
      );
    }
  };

  const handleClear = async () => {
    const shared = getDesktopBridge()?.sharedBrowser;
    if (!shared) return;
    try {
      await shared.clearSession();
      visitedHostsRef.current.clear();
      setSyncedCount(0);
      setSyncPhase('idle');
      webviewRef.current?.reload?.();
      onToast?.(bi('已清空本地共享浏览器会话', 'Cleared shared browser session', lang), 'info');
    } catch {
      // ignore
    }
  };

  return (
    <div data-testid="shared-browser-stage" className="w-full h-full flex flex-col bg-[var(--rok-bg-card)] overflow-hidden">
      {/* Embedded Browser Toolbar + Sync Pill */}
      <div className="h-11 px-2.5 border-b border-[var(--rok-border-subtle)] flex items-center gap-1.5 shrink-0 bg-[var(--rok-bg-surface-2)]/50">
        <button
          type="button"
          disabled={!canGoBack}
          onClick={() => webviewRef.current?.goBack?.()}
          className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] disabled:opacity-30 cursor-pointer shrink-0"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          disabled={!canGoForward}
          onClick={() => webviewRef.current?.goForward?.()}
          className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] disabled:opacity-30 cursor-pointer shrink-0"
        >
          <ArrowRight className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => webviewRef.current?.reload?.()}
          className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigate(urlInput);
          }}
          className="flex-1 min-w-0 h-7 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] flex items-center gap-1.5"
        >
          <Lock className="w-3 h-3 text-emerald-500 shrink-0" />
          <input
            type="text"
            data-testid="shared-browser-url-input"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            className="flex-1 min-w-0 bg-transparent text-[12px] text-[var(--rok-text-primary)] outline-none font-mono"
            placeholder="https://"
          />
        </form>

        <button
          type="button"
          data-testid="shared-browser-sync-pill"
          disabled={syncPhase === 'syncing'}
          onClick={() => void handleSyncCookies()}
          className={`h-7 px-3 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0 transition ${
            syncPhase === 'synced'
              ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30'
              : syncPhase === 'error'
                ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/30'
                : 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
          }`}
        >
          {syncPhase === 'syncing' ? (
            <Loader2 className="w-3 h-3 animate-spin" />
          ) : syncPhase === 'synced' ? (
            <Check className="w-3 h-3" />
          ) : null}
          <span>
            {syncPhase === 'syncing'
              ? bi('同步中…', 'Syncing…', lang)
              : syncPhase === 'synced'
                ? bi(`已同步 ${syncedCount} 条`, `Synced ${syncedCount}`, lang)
                : syncPhase === 'error'
                  ? bi('同步失败，重试', 'Retry sync', lang)
                  : bi('同步登录态到云电脑', 'Sync login to Box', lang)}
          </span>
        </button>

        <button
          type="button"
          title={bi('清空会话', 'Clear session', lang)}
          onClick={() => void handleClear()}
          className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer shrink-0"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Sandboxed Embedded Webview */}
      <div className="flex-1 min-h-0 relative bg-white">
        {React.createElement('webview', {
          ref: webviewRef,
          'data-testid': 'shared-browser-webview',
          partition: 'persist:rokbot-shared-browser',
          src: webviewSrc,
          className: 'w-full h-full flex',
        })}
        {loadError && (
          <div
            data-testid="shared-browser-error-banner"
            className="absolute inset-x-4 top-3 px-3 py-2 rounded-[10px] bg-rose-500/90 text-white text-[12px] shadow-md flex items-center justify-between gap-2"
          >
            <span className="truncate">{bi(`页面加载失败：${loadError}`, `Failed to load: ${loadError}`, lang)}</span>
            <button
              type="button"
              onClick={() => navigate(urlInput)}
              className="px-2 py-0.5 rounded bg-white/20 hover:bg-white/30 text-[11px] font-medium cursor-pointer shrink-0"
            >
              {bi('重试', 'Retry', lang)}
            </button>
          </div>
        )}
        {syncPhase === 'syncing' && (
          <div
            data-testid="shared-browser-sync-overlay"
            role="status"
            className="absolute inset-0 bg-black/35 backdrop-blur-[1px] flex flex-col items-center justify-center gap-2 text-white text-[13px] font-medium"
          >
            <Loader2 className="w-5 h-5 animate-spin" />
            <span>{bi('正在安全同步登录 Cookie 到云电脑…', 'Syncing session cookies to cloud computer…', lang)}</span>
          </div>
        )}
      </div>
    </div>
  );
};
