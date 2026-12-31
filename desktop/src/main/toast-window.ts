import { app, BrowserWindow, ipcMain, nativeTheme, screen } from 'electron';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { getDesktopBcp47, isDesktopRtl, normalizeDesktopLang, tMain, type DesktopLang } from './i18n.js';
import path from 'node:path';

export interface ToastNotificationPayload {
  id?: string;
  title: string;
  body: string;
  agentId?: string;
  avatarDataUrl?: string | null;
  appIconPath?: string;
  onClick?: () => void;
}

interface InternalToastItem {
  id: string;
  title: string;
  body: string;
  agentId?: string;
  avatarDataUrl?: string | null;
  timestamp: number;
  onClick?: () => void;
  timer: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAtMs: number;
  paused: boolean;
}

const MAX_TOASTS = 3;
const AUTO_DISMISS_MS = 5500;
const TOAST_WIN_WIDTH = 368;
const TOAST_WIN_HEIGHT = 400;
const MARGIN_RIGHT = 16;
const MARGIN_BOTTOM = 16;
const STACK_PAD_TOP = 12;
const STACK_PAD_RIGHT = 12;
const STACK_PAD_BOTTOM = 6;
const STACK_PAD_LEFT = 12;
const STACK_GAP = 10;
const CLOSE_HIT_SIZE = 34;

export interface ToastWindowOptionsInput {
  preloadPath?: string;
  platform?: NodeJS.Platform;
}

export function buildToastBrowserWindowOptions(
  opts: ToastWindowOptionsInput = {},
): Electron.BrowserWindowConstructorOptions {
  return {
    width: TOAST_WIN_WIDTH,
    height: TOAST_WIN_HEIGHT,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    // Keep focusable: true so Windows grants click routing & OS foreground activation
    // rights (SetForegroundWindow) to RokBot; use showInactive() so new toasts do not steal focus.
    focusable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    acceptFirstMouse: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      ...(opts.preloadPath ? { preload: opts.preloadPath } : {}),
    },
  };
}

export function pickToastIdFromScreenPoint(
  items: readonly { id: string }[],
  bounds: { x: number; y: number; width: number; height: number },
  point: { x: number; y: number },
): string | null {
  const count = items.length;
  if (count === 0) return null;
  if (
    point.x < bounds.x ||
    point.x > bounds.x + bounds.width ||
    point.y < bounds.y ||
    point.y > bounds.y + bounds.height
  ) {
    return null;
  }
  const relX = point.x - bounds.x;
  const relY = point.y - bounds.y;
  const innerLeft = STACK_PAD_LEFT;
  const innerRight = bounds.width - STACK_PAD_RIGHT;
  if (relX < innerLeft || relX > innerRight) return null;

  const usableH = bounds.height - STACK_PAD_TOP - STACK_PAD_BOTTOM;
  const totalGap = Math.max(0, count - 1) * STACK_GAP;
  const cardH = Math.max(1, (usableH - totalGap) / count);
  if (relY < STACK_PAD_TOP || relY > bounds.height - STACK_PAD_BOTTOM) return null;

  const offsetY = relY - STACK_PAD_TOP;
  const stride = cardH + STACK_GAP;
  const idx = Math.floor(offsetY / stride);
  if (idx < 0 || idx >= count) return null;

  const localY = offsetY - idx * stride;
  if (localY > cardH) return null; // inside vertical gap between cards

  // Exclude top-right close button hit area
  if (relX >= innerRight - CLOSE_HIT_SIZE && localY <= CLOSE_HIT_SIZE) {
    return null;
  }
  return items[idx]!.id;
}

const SAFE_AVATAR_DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

export function sanitizeToastAvatarDataUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return SAFE_AVATAR_DATA_URL_RE.test(trimmed) ? trimmed : null;
}

export function buildToastHtml(appIconDataUrl: string): string {
  const safeIcon = JSON.stringify(sanitizeToastAvatarDataUrl(appIconDataUrl) ?? '');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;" />
<style>
  :root {
    color-scheme: light dark;
    --card-bg: rgba(255, 255, 255, 0.94);
    --card-border: rgba(17, 18, 22, 0.09);
    --card-shadow: 0 14px 36px rgba(0, 0, 0, 0.14), 0 2px 8px rgba(0, 0, 0, 0.06);
    --fg: #141416;
    --fg-body: #3c3c43;
    --muted: #8e8e93;
    --close-bg: rgba(0, 0, 0, 0.06);
    --close-hover: rgba(0, 0, 0, 0.12);
    --bar-track: rgba(17, 18, 22, 0.06);
    --bar-fill: #1084fe;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --card-bg: rgba(28, 28, 32, 0.94);
      --card-border: rgba(255, 255, 255, 0.12);
      --card-shadow: 0 18px 42px rgba(0, 0, 0, 0.48), 0 2px 10px rgba(0, 0, 0, 0.25);
      --fg: #f5f5f7;
      --fg-body: #d1d1d6;
      --muted: #8e8e93;
      --close-bg: rgba(255, 255, 255, 0.09);
      --close-hover: rgba(255, 255, 255, 0.18);
      --bar-track: rgba(255, 255, 255, 0.08);
      --bar-fill: #4b9eff;
    }
  }
  html.dark {
    --card-bg: rgba(28, 28, 32, 0.94);
    --card-border: rgba(255, 255, 255, 0.12);
    --card-shadow: 0 18px 42px rgba(0, 0, 0, 0.48), 0 2px 10px rgba(0, 0, 0, 0.25);
    --fg: #f5f5f7;
    --fg-body: #d1d1d6;
    --muted: #8e8e93;
    --close-bg: rgba(255, 255, 255, 0.09);
    --close-hover: rgba(255, 255, 255, 0.18);
    --bar-track: rgba(255, 255, 255, 0.08);
    --bar-fill: #4b9eff;
  }
  html.light {
    --card-bg: rgba(255, 255, 255, 0.94);
    --card-border: rgba(17, 18, 22, 0.09);
    --card-shadow: 0 14px 36px rgba(0, 0, 0, 0.14), 0 2px 8px rgba(0, 0, 0, 0.06);
    --fg: #141416;
    --fg-body: #3c3c43;
    --muted: #8e8e93;
    --close-bg: rgba(0, 0, 0, 0.06);
    --close-hover: rgba(0, 0, 0, 0.12);
    --bar-track: rgba(17, 18, 22, 0.06);
    --bar-fill: #1084fe;
  }
  * { box-sizing: border-box; user-select: none; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  #stack {
    position: fixed;
    inset: 0;
    padding: ${STACK_PAD_TOP}px ${STACK_PAD_RIGHT}px ${STACK_PAD_BOTTOM}px ${STACK_PAD_LEFT}px;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    gap: ${STACK_GAP}px;
    pointer-events: none;
  }
  .card {
    pointer-events: auto;
    position: relative;
    overflow: hidden;
    background: var(--card-bg);
    border: 1px solid var(--card-border);
    border-radius: 18px;
    box-shadow: var(--card-shadow);
    padding: 12px 12px 14px 12px;
    display: flex;
    align-items: flex-start;
    gap: 11px;
    cursor: pointer;
    transform: translateY(14px) scale(0.97);
    opacity: 0;
    animation: toast-in 260ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    transition: transform 160ms ease, opacity 180ms ease;
  }
  .card:hover {
    transform: translateY(-1px) scale(1);
  }
  .card.leaving {
    opacity: 0;
    transform: translateX(28px) scale(0.96);
  }
  @keyframes toast-in {
    to { transform: translateY(0) scale(1); opacity: 1; }
  }
  .avatar-wrap {
    width: 42px;
    height: 42px;
    border-radius: 12px;
    overflow: hidden;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(128, 128, 134, 0.08);
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.08);
  }
  .avatar-wrap img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .content {
    flex: 1;
    min-width: 0;
    padding-right: 18px;
  }
  .meta-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 2px;
  }
  .title {
    font-size: 13.5px;
    font-weight: 650;
    color: var(--fg);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .brand-tag {
    font-size: 10.5px;
    font-weight: 500;
    color: var(--muted);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .body {
    font-size: 12.5px;
    line-height: 1.42;
    color: var(--fg-body);
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
  }
  .close-btn {
    position: absolute;
    top: 9px;
    right: 9px;
    width: 20px;
    height: 20px;
    border-radius: 999px;
    border: none;
    background: var(--close-bg);
    color: var(--muted);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 13px;
    line-height: 1;
    cursor: pointer;
    opacity: 0;
    transition: opacity 150ms ease, background 150ms ease, color 150ms ease;
    padding: 0;
  }
  .card:hover .close-btn { opacity: 1; }
  .close-btn:hover { background: var(--close-hover); color: var(--fg); }
  .progress {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 2px;
    background: var(--bar-track);
  }
  .progress-fill {
    height: 100%;
    width: 100%;
    background: var(--bar-fill);
    opacity: 0.72;
    transform-origin: left center;
    animation: toast-shrink ${AUTO_DISMISS_MS}ms linear forwards;
  }
  .card:hover .progress-fill {
    animation-play-state: paused;
  }
  @keyframes toast-shrink {
    from { transform: scaleX(1); }
    to { transform: scaleX(0); }
  }
</style>
</head>
<body>
<div id="stack"></div>
<script>
  const APP_ICON = ${safeIcon};
  const stack = document.getElementById('stack');
  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  window.__setTheme = (isDark) => {
    document.documentElement.classList.toggle('dark', Boolean(isDark));
    document.documentElement.classList.toggle('light', !isDark);
  };
  let __lang = 'en';
  let __brandTag = 'RokBot · Just now';
  let __dismissLabel = 'Dismiss';
  window.__setLocaleMeta = (meta) => {
    if (!meta || typeof meta !== 'object') return;
    __lang = meta.lang || __lang;
    __brandTag = meta.brandTag || __brandTag;
    __dismissLabel = meta.dismissLabel || __dismissLabel;
    document.documentElement.lang = meta.bcp47 || 'en-US';
    document.documentElement.dir = meta.rtl ? 'rtl' : 'ltr';
    for (const card of Array.from(stack.children)) {
      const tag = card.querySelector('.brand-tag');
      if (tag) tag.textContent = __brandTag;
      const btn = card.querySelector('.close-btn');
      if (btn) btn.setAttribute('aria-label', __dismissLabel);
    }
  };
  window.__setLanguage = (lang) => {
    window.__setLocaleMeta({
      lang,
      bcp47: lang === 'en' ? 'en-US' : 'zh-CN',
      rtl: lang === 'ar' || lang === 'he' || lang === 'ur',
      brandTag: lang === 'en' ? 'RokBot · Just now' : 'RokBot · 刚刚',
      dismissLabel: lang === 'en' ? 'Dismiss' : '关闭',
    });
  };
  const actedAtById = new Map();
  function sendToastAction(type, id) {
    if (!id) return;
    if (window.rokbotToast && typeof window.rokbotToast.action === 'function') {
      try {
        window.rokbotToast.action(type, id);
        return;
      } catch (_err) {
        // fall through to console-message bridge
      }
    }
    console.log('ROKBOT_TOAST_ACTION:' + type + ':' + id);
  }
  function triggerDelegatedAction(e) {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    if ((e.type === 'pointerdown' || e.type === 'mousedown') && e.button !== 0) return;
    const closeBtn = el.closest('.close-btn');
    if (closeBtn) {
      e.stopPropagation();
      const card = closeBtn.closest('.card');
      const id = card ? card.dataset.id : '';
      if (!id) return;
      const now = Date.now();
      const last = actedAtById.get('close:' + id) || 0;
      if (now - last < 500) return;
      actedAtById.set('close:' + id, now);
      sendToastAction('close', id);
      return;
    }
    const card = el.closest('.card');
    if (!card) return;
    const id = card.dataset.id || '';
    if (!id) return;
    const now = Date.now();
    const last = actedAtById.get('click:' + id) || 0;
    if (now - last < 500) return;
    actedAtById.set('click:' + id, now);
    sendToastAction('click', id);
  }
  stack.addEventListener('pointerdown', triggerDelegatedAction);
  stack.addEventListener('mousedown', triggerDelegatedAction);
  stack.addEventListener('click', triggerDelegatedAction);

  window.__renderToasts = (items) => {
    const SAFE_AVATAR_RE = /^data:image\\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
    const sanitizeAvatar = (val) => {
      if (typeof val !== 'string') return '';
      const trimmed = val.trim();
      return SAFE_AVATAR_RE.test(trimmed) ? trimmed : '';
    };
    const list = Array.isArray(items) ? items : [];
    const existing = new Map();
    for (const el of Array.from(stack.children)) {
      existing.set(el.dataset.id, el);
    }
    const nextIds = new Set(list.map((i) => i.id));
    for (const [id, el] of existing) {
      if (!nextIds.has(id)) {
        el.remove();
        actedAtById.delete('click:' + id);
        actedAtById.delete('close:' + id);
      }
    }
    for (const item of list) {
      const src = sanitizeAvatar(item.avatarDataUrl) || sanitizeAvatar(APP_ICON);
      const existingCard = existing.get(item.id);
      if (existingCard) {
        const titleEl = existingCard.querySelector('.title');
        if (titleEl && titleEl.textContent !== String(item.title || '')) {
          titleEl.textContent = String(item.title || '');
        }
        const bodyEl = existingCard.querySelector('.body');
        if (bodyEl && bodyEl.textContent !== String(item.body || '')) {
          bodyEl.textContent = String(item.body || '');
        }
        const avatarWrap = existingCard.querySelector('.avatar-wrap');
        if (avatarWrap) {
          const curImg = avatarWrap.querySelector('img');
          if (src) {
            if (!curImg) {
              const img = document.createElement('img');
              img.alt = '';
              img.src = src;
              avatarWrap.innerHTML = '';
              avatarWrap.appendChild(img);
            } else if (curImg.getAttribute('src') !== src) {
              curImg.setAttribute('src', src);
            }
          }
        }
        continue;
      }
      const card = document.createElement('div');
      card.className = 'card';
      card.dataset.id = item.id;
      const iconHtml = src
        ? '<img src="' + esc(src) + '" alt="" />'
        : '<span style="font-weight:700;font-size:16px;color:var(--fg)">R</span>';
      card.innerHTML =
        '<div class="avatar-wrap">' + iconHtml + '</div>' +
        '<div class="content">' +
          '<div class="meta-row">' +
            '<span class="title">' + esc(item.title) + '</span>' +
            '<span class="brand-tag">' + esc(__brandTag) + '</span>' +
          '</div>' +
          '<div class="body">' + esc(item.body) + '</div>' +
        '</div>' +
        '<button type="button" class="close-btn" aria-label="' + esc(__dismissLabel) + '">×</button>' +
        '<div class="progress"><div class="progress-fill"></div></div>';
      card.addEventListener('mouseenter', () => sendToastAction('pause', item.id));
      card.addEventListener('mouseleave', () => sendToastAction('resume', item.id));
      stack.appendChild(card);
    }
  };
  if (window.rokbotToast && typeof window.rokbotToast.onRender === 'function') {
    window.rokbotToast.onRender((payload) => {
      if (!payload || typeof payload !== 'object') return;
      if (typeof payload.isDark === 'boolean') window.__setTheme(payload.isDark);
      if (payload.localeMeta) window.__setLocaleMeta(payload.localeMeta);
      if (Array.isArray(payload.items)) window.__renderToasts(payload.items);
    });
  }
  if (window.rokbotToast && typeof window.rokbotToast.ready === 'function') {
    try { window.rokbotToast.ready(); } catch (_err) {}
  }
</script>
</body>
</html>`;
}

export class ToastWindowManager {
  private win: BrowserWindow | null = null;
  private ready = false;
  private hasPreload = false;
  private items: InternalToastItem[] = [];
  private seq = 0;
  private appIconDataUrl = '';
  private appIconPath: string;
  private language: DesktopLang = 'en';
  private destroyed = false;
  private lastActionAtMs = 0;
  private focusFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly onIpcReady = (event: Electron.IpcMainEvent) => {
    if (!this.win || this.win.isDestroyed() || event.sender !== this.win.webContents) return;
    this.ready = true;
    this.syncRenderer();
  };
  private readonly onIpcAction = (
    event: Electron.IpcMainEvent,
    payload: { type?: string; id?: string } | undefined,
  ) => {
    if (!this.win || this.win.isDestroyed() || event.sender !== this.win.webContents) return;
    if (!payload || typeof payload.type !== 'string' || typeof payload.id !== 'string') return;
    this.handleAction(payload.type, payload.id);
  };

  constructor(options: { appIconPath: string }) {
    this.appIconPath = options.appIconPath;
    this.loadIconDataUrl();
    ipcMain.on('rokbot:toast-ready', this.onIpcReady);
    ipcMain.on('rokbot:toast-action', this.onIpcAction);
  }

  private clearFocusFallbackTimer(): void {
    if (this.focusFallbackTimer) {
      clearTimeout(this.focusFallbackTimer);
      this.focusFallbackTimer = null;
    }
  }

  private handleAction(action: string, id: string): void {
    const target = this.items.find((i) => i.id === id);
    if (!target) return;
    if (action === 'click') {
      this.clearFocusFallbackTimer();
      this.lastActionAtMs = Date.now();
      // Remove item & clear timer WITHOUT hiding the toast window yet,
      // so mainWindow.show()/focus() runs while the clicked toast still owns foreground rights.
      this.dismiss(id, false);
      try {
        target.onClick?.();
      } finally {
        this.syncRenderer();
      }
    } else if (action === 'close') {
      this.clearFocusFallbackTimer();
      this.lastActionAtMs = Date.now();
      this.dismiss(id);
    } else if (action === 'pause') {
      this.pause(id);
    } else if (action === 'resume') {
      this.resume(id);
    }
  }

  private loadIconDataUrl(): void {
    if (!this.appIconPath) return;
    const iconPath = this.appIconPath;
    void fs
      .readFile(iconPath)
      .then((buf) => {
        this.appIconDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
      })
      .catch(() => {
        this.appIconDataUrl = '';
      });
  }

  private buildLocaleMeta() {
    return {
      lang: this.language,
      bcp47: getDesktopBcp47(this.language),
      rtl: isDesktopRtl(this.language),
      brandTag: tMain('RokBot · 刚刚', 'RokBot · Just now', this.language),
      dismissLabel: tMain('关闭', 'Dismiss', this.language),
    };
  }

  setLanguage(lang: string): void {
    this.language = normalizeDesktopLang(lang);
    if (this.ready && this.win && !this.win.isDestroyed()) {
      void this.win.webContents
        .executeJavaScript(`window.__setLocaleMeta(${JSON.stringify(this.buildLocaleMeta())});`)
        .catch(() => undefined);
    }
  }

  private positionWindow(): void {
    if (!this.win || this.win.isDestroyed()) return;
    const workArea = screen.getPrimaryDisplay().workArea;
    const dynamicH = Math.min(TOAST_WIN_HEIGHT, Math.max(126, this.items.length * 116 + 24));
    const x = Math.round(workArea.x + workArea.width - TOAST_WIN_WIDTH - MARGIN_RIGHT);
    const y = Math.round(workArea.y + workArea.height - dynamicH - MARGIN_BOTTOM);
    const bounds = { x, y, width: TOAST_WIN_WIDTH, height: dynamicH };
    if (process.platform === 'win32') {
      // Avoid Electron Windows HiDPI hit-test drift when resizing a `resizable: false` HWND.
      this.win.setResizable(true);
      this.win.setBounds(bounds);
      this.win.setResizable(false);
    } else {
      this.win.setBounds(bounds);
    }
  }

  private ensureWindow(): BrowserWindow | null {
    if (this.destroyed) return null;
    if (this.win && !this.win.isDestroyed()) return this.win;

    const preloadCandidate = path.join(__dirname, '..', 'preload', 'toast-preload.cjs');
    const hasPreload = fsSync.existsSync(preloadCandidate);
    this.hasPreload = hasPreload;

    const win = new BrowserWindow(
      buildToastBrowserWindowOptions({
        preloadPath: hasPreload ? preloadCandidate : undefined,
        platform: process.platform,
      }),
    );
    win.setAlwaysOnTop(true, process.platform === 'win32' ? 'screen-saver' : 'floating');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    // OS activation fallback: if a platform consumes the first click when activating
    // the frameless toast window without delivering a DOM click, route based on cursor hit-test.
    win.on('focus', () => {
      if (this.items.length === 0) return;
      this.clearFocusFallbackTimer();
      this.focusFallbackTimer = setTimeout(() => {
        this.focusFallbackTimer = null;
        if (this.destroyed || !this.win || this.win.isDestroyed() || this.items.length === 0) return;
        if (Date.now() - this.lastActionAtMs <= 250) return;
        try {
          const pt = screen.getCursorScreenPoint();
          const bounds = this.win.getBounds();
          const matchedId = pickToastIdFromScreenPoint(this.items, bounds, pt);
          if (matchedId) {
            this.handleAction('click', matchedId);
          }
        } catch {
          // ignore if display/cursor API unavailable in headless test env
        }
      }, 120);
      this.focusFallbackTimer.unref?.();
    });

    // Compatibility fallback for both legacy (event, level, message) and Electron 35+/45+ object signature.
    win.webContents.on('console-message', (event, _level, message) => {
      const rawMsg =
        typeof message === 'string'
          ? message
          : typeof (event as unknown as { message?: unknown })?.message === 'string'
            ? (event as unknown as { message: string }).message
            : '';
      if (!rawMsg.startsWith('ROKBOT_TOAST_ACTION:')) return;
      const parts = rawMsg.slice('ROKBOT_TOAST_ACTION:'.length).split(':');
      const action = parts[0] ?? '';
      const id = parts.slice(1).join(':');
      this.handleAction(action, id);
    });

    win.webContents.once('did-finish-load', () => {
      this.ready = true;
      this.syncRenderer();
    });

    win.once('closed', () => {
      if (this.win === win) {
        this.win = null;
        this.ready = false;
      }
    });

    this.win = win;
    this.positionWindow();
    const html = buildToastHtml(this.appIconDataUrl);
    const userDataDir = typeof app?.getPath === 'function' ? app.getPath('userData') : '';
    if (userDataDir) {
      const htmlFilePath = path.join(userDataDir, 'toast-overlay.html');
      void fs
        .mkdir(userDataDir, { recursive: true })
        .then(() => fs.writeFile(htmlFilePath, html, 'utf8'))
        .then(() => {
          if (!win.isDestroyed()) {
            void win.loadFile(htmlFilePath);
          }
        })
        .catch(() => {
          if (!win.isDestroyed()) {
            void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
          }
        });
    } else {
      void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    }
    return win;
  }

  private scheduleTimer(item: InternalToastItem): void {
    if (item.timer) clearTimeout(item.timer);
    item.startedAtMs = Date.now();
    item.paused = false;
    item.timer = setTimeout(() => {
      this.dismiss(item.id);
    }, Math.max(400, item.remainingMs));
  }

  private pause(id: string): void {
    const item = this.items.find((i) => i.id === id);
    if (!item || item.paused) return;
    item.paused = true;
    if (item.timer) {
      clearTimeout(item.timer);
      item.timer = null;
    }
    const elapsed = Math.max(0, Date.now() - item.startedAtMs);
    item.remainingMs = Math.max(600, item.remainingMs - elapsed);
  }

  private resume(id: string): void {
    const item = this.items.find((i) => i.id === id);
    if (!item || !item.paused) return;
    this.scheduleTimer(item);
  }

  private syncRenderer(): void {
    if (!this.win || this.win.isDestroyed()) return;
    if (this.items.length === 0) {
      this.win.hide();
      return;
    }
    this.positionWindow();
    if (!this.ready) return;
    const isDark = nativeTheme.shouldUseDarkColors;
    const localeMeta = this.buildLocaleMeta();
    const publicItems = this.items.map((it) => ({
      id: it.id,
      title: it.title,
      body: it.body,
      avatarDataUrl: sanitizeToastAvatarDataUrl(it.avatarDataUrl),
    }));
    if (this.hasPreload) {
      try {
        this.win.webContents.send('rokbot:toast-render', {
          isDark,
          localeMeta,
          items: publicItems,
        });
      } catch {
        // ignore destroyed webContents
      }
    } else {
      void this.win.webContents
        .executeJavaScript(
          `window.__setTheme(${JSON.stringify(isDark)});window.__setLocaleMeta(${JSON.stringify(localeMeta)});window.__renderToasts(${JSON.stringify(publicItems)});`,
        )
        .catch(() => undefined);
    }
    if (!this.win.isVisible()) {
      this.win.showInactive();
    }
  }

  show(payload: ToastNotificationPayload): string {
    if (payload.appIconPath && payload.appIconPath !== this.appIconPath) {
      this.appIconPath = payload.appIconPath;
      this.loadIconDataUrl();
    }
    const id = payload.id || `toast-${Date.now()}-${++this.seq}`;
    const item: InternalToastItem = {
      id,
      title: payload.title || 'RokBot',
      body: payload.body || '',
      agentId: payload.agentId,
      avatarDataUrl: sanitizeToastAvatarDataUrl(payload.avatarDataUrl),
      timestamp: Date.now(),
      onClick: payload.onClick,
      timer: null,
      remainingMs: AUTO_DISMISS_MS,
      startedAtMs: Date.now(),
      paused: false,
    };

    // Deduplicate same id if present
    this.dismiss(id, false);
    this.items.push(item);
    while (this.items.length > MAX_TOASTS) {
      const removed = this.items.shift();
      if (removed?.timer) clearTimeout(removed.timer);
    }
    this.scheduleTimer(item);
    this.ensureWindow();
    this.syncRenderer();
    return id;
  }

  dismiss(id: string, sync = true): void {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx === -1) return;
    const [removed] = this.items.splice(idx, 1);
    if (removed?.timer) clearTimeout(removed.timer);
    if (sync) this.syncRenderer();
  }

  dismissByAgent(agentId: string): void {
    if (!agentId) return;
    const before = this.items.length;
    this.items = this.items.filter((it) => {
      if (it.agentId === agentId) {
        if (it.timer) clearTimeout(it.timer);
        return false;
      }
      return true;
    });
    if (this.items.length !== before) this.syncRenderer();
  }

  dismissByTitle(title: string): void {
    const norm = title.trim().toLowerCase();
    if (!norm) return;
    const before = this.items.length;
    this.items = this.items.filter((it) => {
      const t = it.title.trim().toLowerCase();
      if (t === norm || t.startsWith(`${norm} `) || t.startsWith(`${norm}·`) || t.startsWith(`${norm}:`) || t.startsWith(`${norm}-`)) {
        if (it.timer) clearTimeout(it.timer);
        return false;
      }
      return true;
    });
    if (this.items.length !== before) this.syncRenderer();
  }

  destroy(): void {
    this.destroyed = true;
    this.clearFocusFallbackTimer();
    ipcMain.removeListener('rokbot:toast-ready', this.onIpcReady);
    ipcMain.removeListener('rokbot:toast-action', this.onIpcAction);
    for (const item of this.items) {
      if (item.timer) clearTimeout(item.timer);
    }
    this.items = [];
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
    this.ready = false;
  }
}

export function getToastWindowMetadata(): {
  width: number;
  height: number;
  maxToasts: number;
  autoDismissMs: number;
  relativePath: string;
} {
  return {
    width: TOAST_WIN_WIDTH,
    height: TOAST_WIN_HEIGHT,
    maxToasts: MAX_TOASTS,
    autoDismissMs: AUTO_DISMISS_MS,
    relativePath: path.join('src', 'main', 'toast-window.ts'),
  };
}
