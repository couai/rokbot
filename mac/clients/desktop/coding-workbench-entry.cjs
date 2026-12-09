// Shared chat deep-link Coding Task Card & In-Page Floating Session Drawer for Desktop and Web.
// Pure browser UMD with no Node globals, no legacy brand strings, and no emoji.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.RokBotCodingEntry = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STYLE_ID = 'rokbot-coding-workbench-entry-style';
  const TRAY_ATTR = 'data-rokbot-coding-cards';
  const CARD_ATTR = 'data-rokbot-coding-card';
  const CARD_KEY_ATTR = 'data-rokbot-coding-card-key';
  const LINK_ATTR = 'data-rokbot-coding-link';
  const DRAWER_ATTR = 'data-rokbot-coding-drawer';
  const THEME_ATTR = 'data-rokbot-coding-theme';
  const MENTION_MENU_ATTR = 'data-rokbot-mention-menu';
  const MENTION_STRIP_ATTR = 'data-rokbot-composer-mentions';
  const DETAIL_CARD_ATTR = 'data-rokbot-plugin-detail-card';
  const PLUGIN_MENTION_LINK_ATTR = 'data-rokbot-plugin-mention';
  const SKIP_CHAT_CONTAINER = '.sand-agents-sidebar, .sand-settings-layout, [role="dialog"], [role="alertdialog"], form, [data-rokbot-coding-cards], [data-rokbot-coding-card], [data-rokbot-coding-drawer], [data-rokbot-mention-menu], [data-rokbot-composer-mentions], [data-rokbot-plugin-detail-card], [data-rokbot-about-settings]';
  const WORKBENCH_PATH_RE = /^\/plugin-ui\/coding-agents(?:\/.*)?$/i;
  const SESSION_CACHE_TTL_MS = 10000;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const ENGINE_LABELS = {
    antigravity: 'Antigravity',
    claude: 'Claude Code',
    codex: 'Codex',
  };

  const HIDDEN_TIMELINE_TYPES = new Set([
    'turn_started',
    'turn_completed',
    'session_status',
    'created',
    'diff_summary',
    'approval_resolved',
    'input_resolved',
  ]);

  const ANSI_FG_DARK = {
    30: '#52525b', 31: '#f87171', 32: '#4ade80', 33: '#facc15',
    34: '#60a5fa', 35: '#c084fc', 36: '#22d3ee', 37: '#e4e4e7',
    90: '#71717a', 91: '#fca5a5', 92: '#86efac', 93: '#fde047',
    94: '#93c5fd', 95: '#d8b4fe', 96: '#67e8f9', 97: '#ffffff',
  };

  const ANSI_FG_LIGHT = {
    30: '#18181b', 31: '#b91c1c', 32: '#15803d', 33: '#a16207',
    34: '#1d4ed8', 35: '#7e22ce', 36: '#0e7490', 37: '#52525b',
    90: '#71717a', 91: '#dc2626', 92: '#16a34a', 93: '#ca8a04',
    94: '#2563eb', 95: '#9333ea', 96: '#0891b2', 97: '#09090b',
  };

  const QUICK_COMMANDS = ['git status', 'git diff --stat', 'git log -5 --oneline', 'npm test'];

  function isZhLocale(lang) {
    const value = lang ?? (globalThis.document?.documentElement?.lang || globalThis.navigator?.language || '');
    return /^zh\b/i.test(String(value));
  }

  function isMacPlatform(win) {
    const nav = win?.navigator || globalThis.navigator;
    return /(Mac|iPhone|iPad)/i.test(String(nav?.platform || nav?.userAgent || ''));
  }

  function basename(pathStr) {
    if (!pathStr || typeof pathStr !== 'string') return '';
    const parts = pathStr.replace(/[/\\]+$/, '').split(/[/\\]/);
    return parts[parts.length - 1] || pathStr;
  }

  function readableWorkspaceLabel(sessionData) {
    if (!sessionData) return '';
    if (sessionData.repoName && !/^[0-9a-f]{8}-[0-9a-f-]{12,}$/i.test(sessionData.repoName)) {
      return sessionData.repoName;
    }
    const candidate = sessionData.repoDir ? basename(sessionData.repoDir) : basename(sessionData.cwd);
    if (/^[0-9a-f]{8}-[0-9a-f-]{12,}$/i.test(candidate)) return 'worktree';
    return candidate || sessionData.cwd || '';
  }

  function parseCodingWorkbenchUrl(href, baseOrigin = 'https://rokbot.local') {
    if (typeof href !== 'string') return null;
    const raw = href.trim();
    if (!raw || raw.length > 2048) return null;
    let parsed;
    try {
      parsed = new URL(raw, baseOrigin);
    } catch {
      return null;
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      return null;
    }
    if (!WORKBENCH_PATH_RE.test(parsed.pathname)) return null;
    return {
      pluginId: 'coding-agents',
      sessionId: parsed.searchParams.get('session') || parsed.searchParams.get('sessionId') || '',
      machineId: parsed.searchParams.get('machine') || parsed.searchParams.get('machineId') || '',
      engine: parsed.searchParams.get('engine') || '',
      href: parsed.href,
    };
  }

  function formatStatus(status, zh) {
    const tr = (cn, en) => (zh ? cn : en);
    switch (status) {
      case 'starting':
      case 'running':
        return { tone: 'busy', label: tr('运行中', 'Running') };
      case 'needs_approval':
        return { tone: 'warn', label: tr('待审批', 'Needs Approval') };
      case 'needs_input':
        return { tone: 'warn', label: tr('待输入', 'Needs Input') };
      case 'completed':
        return { tone: 'ok', label: tr('已完成', 'Completed') };
      case 'failed':
        return { tone: 'err', label: tr('失败', 'Failed') };
      case 'interrupted':
        return { tone: 'idle', label: tr('已中断', 'Interrupted') };
      case 'idle':
        return { tone: 'idle', label: tr('空闲', 'Idle') };
      default:
        return { tone: 'idle', label: tr('编码会话', 'Coding Session') };
    }
  }

  function resolveHostTheme(doc, win) {
    const html = doc?.documentElement;
    const body = doc?.body;
    const attrTheme = String(
      html?.getAttribute?.('data-theme')
      || body?.getAttribute?.('data-theme')
      || '',
    ).toLowerCase();
    if (attrTheme === 'dark' || attrTheme === 'light') return attrTheme;
    if (
      html?.classList?.contains?.('dark')
      || html?.classList?.contains?.('theme-dark')
      || body?.classList?.contains?.('dark')
      || body?.classList?.contains?.('theme-dark')
    ) {
      return 'dark';
    }
    if (typeof win?.getComputedStyle === 'function' && body) {
      try {
        const bg = win.getComputedStyle(body).backgroundColor || '';
        const rgb = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)$/i.exec(bg);
        if (rgb && (rgb[4] === undefined || Number.parseFloat(rgb[4]) > 0.25)) {
          const lum = 0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3]);
          return lum < 128 ? 'dark' : 'light';
        }
      } catch {}
    }
    try {
      if (typeof win?.matchMedia === 'function' && win.matchMedia('(prefers-color-scheme: dark)')?.matches) {
        return 'dark';
      }
    } catch {}
    return 'light';
  }

  function createSvgIcon(doc, name, size = 14, className = '') {
    const mk = (tag, attrs) => {
      const el = typeof doc.createElementNS === 'function'
        ? doc.createElementNS(SVG_NS, tag)
        : doc.createElement(tag);
      for (const [k, v] of Object.entries(attrs || {})) {
        el.setAttribute?.(k, String(v));
      }
      return el;
    };
    const svg = mk('svg', {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      ...(className ? { class: className } : {}),
    });
    const add = (tag, attrs) => {
      svg.appendChild(mk(tag, attrs));
    };
    if (name === 'terminal') {
      add('rect', { x: 1.75, y: 2.5, width: 12.5, height: 11, rx: 2 });
      add('polyline', { points: '4.5 6 7 8 4.5 10' });
      add('line', { x1: 8.5, y1: 10, x2: 11.5, y2: 10 });
    } else if (name === 'git-branch') {
      add('circle', { cx: 4.5, cy: 3.5, r: 1.5 });
      add('circle', { cx: 4.5, cy: 12.5, r: 1.5 });
      add('circle', { cx: 11.5, cy: 5.5, r: 1.5 });
      add('path', { d: 'M4.5 5v6M4.5 9.5c0-1.5 7-1 7-2.5' });
    } else if (name === 'chevron-right') {
      add('polyline', { points: '6 4 10 8 6 12' });
    } else if (name === 'chevron-down') {
      add('polyline', { points: '4 6 8 10 12 6' });
    } else if (name === 'close') {
      add('line', { x1: 3.5, y1: 3.5, x2: 12.5, y2: 12.5 });
      add('line', { x1: 12.5, y1: 3.5, x2: 3.5, y2: 12.5 });
    } else if (name === 'refresh') {
      add('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.35-3.6' });
      add('path', { d: 'M13.5 2.75v2.75h-2.75' });
    } else if (name === 'expand') {
      add('polyline', { points: '9.5 2.5 13.5 2.5 13.5 6.5' });
      add('polyline', { points: '6.5 13.5 2.5 13.5 2.5 9.5' });
      add('line', { x1: 13.5, y1: 2.5, x2: 9, y2: 7 });
      add('line', { x1: 2.5, y1: 13.5, x2: 7, y2: 9 });
    } else if (name === 'external') {
      add('path', { d: 'M9.5 2.5h4v4' });
      add('path', { d: 'M13.5 2.5 7 9' });
      add('path', { d: 'M12.5 9.2v3.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1H6.8' });
    } else if (name === 'paperclip') {
      add('path', { d: 'M13.5 7.5 8 13a3.5 3.5 0 0 1-5-5l6-6a2.3 2.3 0 0 1 3.3 3.3L6.4 11.2a1.1 1.1 0 0 1-1.6-1.6l5-5' });
    } else if (name === 'puzzle') {
      add('path', { d: 'M8 2.2l1.6 3.5 3.9.5-2.8 2.7.7 3.9L8 10.9 4.6 12.8l.7-3.9L2.5 6.2l3.9-.5z' });
    } else if (name === 'file-text') {
      add('path', { d: 'M9.5 2H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5z' });
      add('polyline', { points: '9.5 2 9.5 5.5 13 5.5' });
      add('line', { x1: 5.5, y1: 8.5, x2: 10.5, y2: 8.5 });
      add('line', { x1: 5.5, y1: 11, x2: 8.8, y2: 11 });
    } else if (name === 'pencil') {
      add('path', { d: 'M11.2 2.4a1.4 1.4 0 0 1 2 2L5.5 12.1 2.5 13l.9-3z' });
    } else if (name === 'search') {
      add('circle', { cx: 7, cy: 7, r: 4.2 });
      add('line', { x1: 10.2, y1: 10.2, x2: 13.5, y2: 13.5 });
    } else if (name === 'sparkles') {
      add('path', { d: 'M8 2.2 9.1 5.9 12.8 7 9.1 8.1 8 11.8 6.9 8.1 3.2 7 6.9 5.9z' });
    } else if (name === 'wrench') {
      add('path', { d: 'M10.4 2.6a3.4 3.4 0 0 0-4.2 4.3L2.7 10.4a1.2 1.2 0 1 0 1.7 1.7l3.5-3.5a3.4 3.4 0 0 0 4.3-4.2l-1.9 1.9-1.5-1.5z' });
    } else if (name === 'plus') {
      add('line', { x1: 8, y1: 3.5, x2: 8, y2: 12.5 });
      add('line', { x1: 3.5, y1: 8, x2: 12.5, y2: 8 });
    } else if (name === 'minus') {
      add('line', { x1: 3.5, y1: 8, x2: 12.5, y2: 8 });
    } else if (name === 'rotate-ccw') {
      add('path', { d: 'M3.2 7.5A5 5 0 1 1 5 11.8' });
      add('polyline', { points: '3 4 3 7.5 6.5 7.5' });
    } else if (name === 'alert') {
      add('circle', { cx: 8, cy: 8, r: 5.5 });
      add('line', { x1: 8, y1: 5, x2: 8, y2: 8.5 });
      add('line', { x1: 8, y1: 11, x2: 8.01, y2: 11 });
    } else if (name === 'arrow-down') {
      add('line', { x1: 8, y1: 3, x2: 8, y2: 12.5 });
      add('polyline', { points: '4 9 8 13 12 9' });
    } else if (name === 'users') {
      add('circle', { cx: 6.2, cy: 5.5, r: 2.1 });
      add('path', { d: 'M2.5 13c.2-2.1 1.7-3.3 3.7-3.3s3.5 1.2 3.7 3.3' });
      add('circle', { cx: 11.4, cy: 6.2, r: 1.6 });
      add('path', { d: 'M10.8 10.1c1.5.2 2.6 1.2 2.8 2.9' });
    }
    return svg;
  }

  function ensureStyle(doc) {
    if (!doc?.head || doc.getElementById?.(STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      [${THEME_ATTR}="light"] {
        --rc-bg: #ffffff;
        --rc-chrome: #f5f5f5;
        --rc-surface: #ffffff;
        --rc-elevated: #f4f4f5;
        --rc-hover: rgb(10 10 10 / 0.045);
        --rc-active: rgb(10 10 10 / 0.085);
        --rc-border: #e5e5e5;
        --rc-border-subtle: rgb(10 10 10 / 0.07);
        --rc-border-strong: rgb(10 10 10 / 0.14);
        --rc-text: #0a0a0a;
        --rc-text-body: color-mix(in srgb, #0a0a0a 88%, #ffffff);
        --rc-text-muted: #696969;
        --rc-text-dim: #8a8a8a;
        --rc-primary: #171717;
        --rc-primary-fg: #fafafa;
        --rc-accent: #0969da;
        --rc-accent-soft: color-mix(in srgb, #0969da 11%, transparent);
        --rc-accent-text: #0969da;
        --rc-ok: #147638;
        --rc-ok-bg: color-mix(in srgb, #147638 10%, transparent);
        --rc-warn: #92400e;
        --rc-warn-bg: color-mix(in srgb, #ca8a04 12%, transparent);
        --rc-warn-border: color-mix(in srgb, #ca8a04 28%, transparent);
        --rc-err: #b91c1c;
        --rc-err-bg: color-mix(in srgb, #e40014 10%, transparent);
        --rc-err-border: color-mix(in srgb, #e40014 25%, transparent);
        --rc-git-add: #587c0c;
        --rc-git-mod: #895503;
        --rc-git-del: #ad0707;
        --rc-diff-add-bg: color-mix(in srgb, #587c0c 13%, transparent);
        --rc-diff-add-gutter: color-mix(in srgb, #587c0c 24%, transparent);
        --rc-diff-add-text: #3f6212;
        --rc-diff-del-bg: color-mix(in srgb, #ad0707 11%, transparent);
        --rc-diff-del-gutter: color-mix(in srgb, #ad0707 22%, transparent);
        --rc-diff-del-text: #991b1b;
        --rc-user-bubble: color-mix(in srgb, #0a0a0a 4%, #ffffff);
        --rc-code-bg: color-mix(in srgb, #0a0a0a 3%, #ffffff);
        --rc-inline-code: color-mix(in srgb, #0a0a0a 5%, #ffffff);
        --rc-term-bg: #fafafa;
        --rc-term-surface: #f4f4f5;
        --rc-term-fg: #18181b;
        --rc-term-dim: #71717a;
        --rc-scrim: rgba(0, 0, 0, 0.22);
        --rc-shadow: 0 20px 56px -12px rgb(0 0 0 / 0.18), 0 4px 16px rgb(0 0 0 / 0.08);
        --rc-card-shadow: 0 1px 2px rgb(0 0 0 / 0.05);
        --rc-chevron-svg: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='m4.5 6.5 3.5 3.5 3.5-3.5' fill='none' stroke='%23696969' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
      }

      [${THEME_ATTR}="dark"] {
        color-scheme: dark;
        --rc-bg: #141414;
        --rc-chrome: #1c1c1c;
        --rc-surface: #1b1b1b;
        --rc-elevated: #242424;
        --rc-hover: rgb(255 255 255 / 0.055);
        --rc-active: rgb(255 255 255 / 0.1);
        --rc-border: rgb(255 255 255 / 0.09);
        --rc-border-subtle: rgb(255 255 255 / 0.055);
        --rc-border-strong: rgb(255 255 255 / 0.16);
        --rc-text: #f0f0f0;
        --rc-text-body: color-mix(in srgb, #f0f0f0 90%, #141414);
        --rc-text-muted: #a3a3a3;
        --rc-text-dim: #737373;
        --rc-primary: #ededed;
        --rc-primary-fg: #171717;
        --rc-accent: #4493f8;
        --rc-accent-soft: color-mix(in srgb, #4493f8 16%, transparent);
        --rc-accent-text: #6cb0ff;
        --rc-ok: #86efac;
        --rc-ok-bg: color-mix(in srgb, #86efac 12%, transparent);
        --rc-warn: #facc15;
        --rc-warn-bg: color-mix(in srgb, #eab308 13%, transparent);
        --rc-warn-border: color-mix(in srgb, #eab308 28%, transparent);
        --rc-err: #ff6568;
        --rc-err-bg: color-mix(in srgb, #ff6568 13%, transparent);
        --rc-err-border: color-mix(in srgb, #ff6568 28%, transparent);
        --rc-git-add: #81b88b;
        --rc-git-mod: #e2c08d;
        --rc-git-del: #c74e39;
        --rc-diff-add-bg: color-mix(in srgb, #81b88b 16%, transparent);
        --rc-diff-add-gutter: color-mix(in srgb, #81b88b 28%, transparent);
        --rc-diff-add-text: #96cfa0;
        --rc-diff-del-bg: color-mix(in srgb, #c74e39 18%, transparent);
        --rc-diff-del-gutter: color-mix(in srgb, #c74e39 30%, transparent);
        --rc-diff-del-text: #f08a78;
        --rc-user-bubble: color-mix(in srgb, #f0f0f0 7%, #141414);
        --rc-code-bg: color-mix(in srgb, #f0f0f0 3.5%, #141414);
        --rc-inline-code: color-mix(in srgb, #f0f0f0 6.5%, transparent);
        --rc-term-bg: #101010;
        --rc-term-surface: #161616;
        --rc-term-fg: #e5e5e5;
        --rc-term-dim: #737373;
        --rc-scrim: rgba(0, 0, 0, 0.48);
        --rc-shadow: 0 24px 64px -12px rgb(0 0 0 / 0.72), 0 0 0 1px rgb(255 255 255 / 0.08);
        --rc-card-shadow: 0 1px 2px rgb(0 0 0 / 0.28);
        --rc-chevron-svg: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='m4.5 6.5 3.5 3.5 3.5-3.5' fill='none' stroke='%23a3a3a3' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
      }

      /* ---- Inline Bot Chat Card ---- */
      .rokbot-coding-cards {
        display: flex;
        flex-direction: column;
        gap: 8px;
        margin: 8px 0 4px;
        font-family: "Geist", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", system-ui, sans-serif;
      }
      .rokbot-coding-card {
        margin: 0;
        padding: 11px 13px;
        border-radius: 12px;
        border: 1px solid var(--rc-border);
        background: var(--rc-surface);
        color: var(--rc-text);
        box-shadow: var(--rc-card-shadow);
        cursor: pointer;
        text-align: left;
        transition: border-color 140ms ease, background-color 140ms ease, transform 100ms ease;
      }
      .rokbot-coding-card:hover {
        border-color: var(--rc-accent);
        background: color-mix(in srgb, var(--rc-accent) 3%, var(--rc-surface));
      }
      .rokbot-coding-card:active {
        transform: scale(0.995);
      }
      .rokbot-coding-card__top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .rokbot-coding-card__badges {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
        min-width: 0;
      }
      .rokbot-coding-card__dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--rc-text-dim);
        flex: none;
      }
      .rokbot-coding-card__dot[data-tone="busy"] {
        background: #eab308;
        box-shadow: 0 0 0 2.5px color-mix(in srgb, #eab308 24%, transparent);
        animation: rokbot-rc-pulse 1.3s ease-in-out infinite;
      }
      .rokbot-coding-card__dot[data-tone="warn"] {
        background: #f97316;
        box-shadow: 0 0 0 2.5px color-mix(in srgb, #f97316 25%, transparent);
        animation: rokbot-rc-pulse 1.1s ease-in-out infinite;
      }
      .rokbot-coding-card__dot[data-tone="ok"] { background: #22c55e; }
      .rokbot-coding-card__dot[data-tone="err"] { background: var(--rc-err); }
      @keyframes rokbot-rc-pulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.45; transform: scale(0.84); }
      }
      .rokbot-coding-card__engine {
        display: inline-flex;
        align-items: center;
        height: 20px;
        padding: 0 7px;
        border-radius: 5px;
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
        flex: none;
        background: var(--rc-elevated);
        color: var(--rc-text-body);
      }
      .rokbot-coding-card__engine[data-engine="antigravity"] {
        background: var(--rc-accent-soft);
        color: var(--rc-accent-text);
      }
      .rokbot-coding-card__engine[data-engine="claude"] {
        background: var(--rc-warn-bg);
        color: var(--rc-warn);
      }
      .rokbot-coding-card__engine[data-engine="codex"] {
        background: var(--rc-ok-bg);
        color: var(--rc-ok);
      }
      .rokbot-coding-card__status {
        display: inline-flex;
        align-items: center;
        height: 20px;
        padding: 0 7px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 500;
        white-space: nowrap;
        flex: none;
      }
      .rokbot-coding-card__status[data-tone="busy"] { background: var(--rc-warn-bg); color: var(--rc-warn); }
      .rokbot-coding-card__status[data-tone="warn"] { background: var(--rc-warn-bg); color: var(--rc-warn); }
      .rokbot-coding-card__status[data-tone="ok"] { background: var(--rc-ok-bg); color: var(--rc-ok); }
      .rokbot-coding-card__status[data-tone="err"] { background: var(--rc-err-bg); color: var(--rc-err); }
      .rokbot-coding-card__status[data-tone="idle"] { background: var(--rc-elevated); color: var(--rc-text-muted); }
      .rokbot-coding-card__stat {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px;
        display: inline-flex;
        gap: 4px;
      }
      .rokbot-coding-card__stat .is-add { color: var(--rc-diff-add-text); }
      .rokbot-coding-card__stat .is-del { color: var(--rc-diff-del-text); }
      .rokbot-coding-card__cta {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        border: 1px solid var(--rc-border);
        border-radius: 7px;
        height: 26px;
        padding: 0 9px;
        font-size: 11.5px;
        font-weight: 600;
        cursor: pointer;
        background: var(--rc-primary);
        color: var(--rc-primary-fg);
        border-color: transparent;
        flex: none;
        transition: opacity 120ms ease;
      }
      .rokbot-coding-card__cta:hover { opacity: 0.9; }
      .rokbot-coding-card__cta[data-tone="warn"] {
        background: #d97706;
        color: #ffffff;
      }
      .rokbot-coding-card__title {
        margin-top: 7px;
        font-size: 13px;
        font-weight: 600;
        line-height: 1.42;
        color: var(--rc-text);
        word-break: break-word;
      }
      .rokbot-coding-card__meta {
        margin-top: 6px;
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .rokbot-coding-card__chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        max-width: 100%;
        height: 20px;
        padding: 0 7px;
        border-radius: 5px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px;
        color: var(--rc-text-muted);
        background: var(--rc-elevated);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        flex: none;
      }
      .rokbot-coding-card__chip.is-branch {
        background: var(--rc-accent-soft);
        color: var(--rc-accent-text);
      }
      .rokbot-coding-card__alert {
        margin-top: 8px;
        padding: 7px 10px;
        border-radius: 8px;
        font-size: 12px;
        background: var(--rc-warn-bg);
        border: 1px solid var(--rc-warn-border);
        color: var(--rc-warn);
      }

      /* ---- In-Page Floating Session Drawer / Bottom Sheet ---- */
      .rokbot-cdrawer-backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147482000;
        background: var(--rc-scrim);
        backdrop-filter: blur(2px);
        display: flex;
        justify-content: flex-end;
        align-items: stretch;
        padding: 10px;
        font-family: "Geist", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", system-ui, sans-serif;
        font-size: 13px;
        line-height: 1.5;
        color: var(--rc-text);
        animation: rokbot-drawer-fade 140ms ease;
      }
      .rokbot-cdrawer-backdrop[hidden] { display: none !important; }
      @keyframes rokbot-drawer-fade {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      @keyframes rokbot-drawer-slide-right {
        from { opacity: 0; transform: translateX(22px); }
        to { opacity: 1; transform: translateX(0); }
      }
      @keyframes rokbot-drawer-slide-up {
        from { opacity: 0; transform: translateY(28px); }
        to { opacity: 1; transform: translateY(0); }
      }
      .rokbot-cdrawer {
        width: min(640px, calc(100vw - 260px));
        min-width: min(440px, calc(100vw - 20px));
        max-width: 100%;
        height: 100%;
        border-radius: 14px;
        border: 1px solid var(--rc-border-strong);
        background: var(--rc-bg);
        color: var(--rc-text);
        box-shadow: var(--rc-shadow);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        position: relative;
        animation: rokbot-drawer-slide-right 180ms cubic-bezier(0.2, 0, 0, 1);
        transition: width 160ms cubic-bezier(0.2, 0, 0, 1);
      }
      .rokbot-cdrawer.is-wide {
        width: min(920px, calc(100vw - 48px));
      }
      .rokbot-cdrawer *, .rokbot-cdrawer *::before, .rokbot-cdrawer *::after {
        box-sizing: border-box;
      }
      .rokbot-cdrawer [hidden] { display: none !important; }
      .rokbot-cdrawer .mono {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      }
      .rokbot-cdrawer__handle {
        display: none;
      }
      .rokbot-cdrawer__header {
        padding: 10px 12px 9px;
        background: var(--rc-chrome);
        border-bottom: 1px solid var(--rc-border);
        display: flex;
        flex-direction: column;
        gap: 7px;
        flex: none;
      }
      .rokbot-cdrawer__head-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        min-width: 0;
      }
      .rokbot-cdrawer__title-wrap {
        display: flex;
        align-items: center;
        gap: 7px;
        min-width: 0;
        flex: 1;
      }
      .rokbot-cdrawer__title {
        font-size: 13.5px;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        min-width: 0;
      }
      .rokbot-cdrawer__head-actions {
        display: flex;
        align-items: center;
        gap: 3px;
        flex: none;
      }
      .rokbot-cdrawer__head-meta {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: nowrap;
        overflow-x: auto;
        scrollbar-width: none;
      }
      .rokbot-cdrawer__head-meta::-webkit-scrollbar { display: none; }
      .rokbot-cdrawer__icon-btn {
        appearance: none;
        border: 1px solid transparent;
        background: transparent;
        color: var(--rc-text-muted);
        width: 26px;
        height: 26px;
        border-radius: 6px;
        display: inline-grid;
        place-items: center;
        cursor: pointer;
        flex: none;
      }
      .rokbot-cdrawer__icon-btn:hover {
        background: var(--rc-hover);
        color: var(--rc-text);
      }
      .rokbot-cdrawer__tabs {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 12px;
        background: var(--rc-chrome);
        border-bottom: 1px solid var(--rc-border);
        flex: none;
      }
      .rokbot-cdrawer__tab-list {
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .rokbot-cdrawer__tab {
        appearance: none;
        border: 1px solid transparent;
        background: transparent;
        color: var(--rc-text-muted);
        height: 26px;
        padding: 0 10px;
        border-radius: 6px;
        font-size: 12px;
        font-weight: 500;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        cursor: pointer;
      }
      .rokbot-cdrawer__tab:hover {
        color: var(--rc-text);
        background: var(--rc-hover);
      }
      .rokbot-cdrawer__tab.is-active {
        background: var(--rc-surface);
        color: var(--rc-text);
        border-color: var(--rc-border);
        box-shadow: var(--rc-card-shadow);
      }
      .rokbot-cdrawer__count {
        padding: 1px 6px;
        border-radius: 999px;
        background: var(--rc-elevated);
        font-size: 10.5px;
        font-variant-numeric: tabular-nums;
      }
      .rokbot-cdrawer__body {
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        position: relative;
      }
      .rokbot-cdrawer__panel {
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      .rokbot-cdrawer__timeline {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        padding: 14px 16px 18px;
        display: flex;
        flex-direction: column;
        gap: 9px;
        background: var(--rc-bg);
      }
      .rokbot-cdrawer__timeline > * {
        flex: 0 0 auto;
      }
      .rokbot-cdrawer__msg-user {
        align-self: flex-end;
        max-width: 86%;
        padding: 8px 12px;
        border-radius: 12px;
        background: var(--rc-user-bubble);
        border: 1px solid var(--rc-border-subtle);
        font-size: 13px;
        line-height: 1.5;
        word-break: break-word;
      }
      .rokbot-cdrawer__msg-assistant {
        display: flex;
        flex-direction: column;
        gap: 4px;
        font-size: 13px;
        line-height: 1.55;
        color: var(--rc-text-body);
        word-break: break-word;
      }
      .rokbot-cdrawer__msg-head {
        display: flex;
        align-items: center;
        gap: 7px;
        font-size: 11px;
        color: var(--rc-text-dim);
      }
      .rokbot-cdrawer__prose p { margin: 0 0 7px; }
      .rokbot-cdrawer__prose p:last-child { margin-bottom: 0; }
      .rokbot-cdrawer__prose ul, .rokbot-cdrawer__prose ol { margin: 4px 0 8px 18px; padding: 0; }
      .rokbot-cdrawer__prose h3, .rokbot-cdrawer__prose h4 { margin: 8px 0 4px; font-size: 13.5px; color: var(--rc-text); }
      .rokbot-cdrawer__inline-code {
        padding: 1px 5px;
        border-radius: 4px;
        background: var(--rc-inline-code);
        border: 1px solid var(--rc-border-subtle);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11.5px;
      }
      .rokbot-cdrawer__code-block {
        margin: 6px 0;
        border-radius: 8px;
        border: 1px solid var(--rc-border);
        background: var(--rc-code-bg);
        overflow: hidden;
      }
      .rokbot-cdrawer__code-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 4px 9px;
        background: var(--rc-hover);
        border-bottom: 1px solid var(--rc-border-subtle);
        font-size: 11px;
        color: var(--rc-text-muted);
      }
      .rokbot-cdrawer__code-block pre {
        margin: 0;
        padding: 8px 10px;
        overflow-x: auto;
        font-size: 11.5px;
        line-height: 1.48;
      }

      /* Orca Borderless-at-Rest Tool & Thinking Accordions */
      .rokbot-cdrawer__acc {
        display: block;
        flex: 0 0 auto;
        border: 1px solid transparent;
        border-radius: 7px;
        background: transparent;
      }
      .rokbot-cdrawer__acc + .rokbot-cdrawer__acc {
        margin-top: -4px;
      }
      .rokbot-cdrawer__acc[open] {
        border-color: var(--rc-border);
        background: var(--rc-surface);
        margin-top: 2px;
        margin-bottom: 2px;
      }
      .rokbot-cdrawer__acc summary {
        list-style: none;
        display: flex;
        align-items: center;
        gap: 6px;
        min-height: 27px;
        padding: 3px 7px;
        border-radius: 7px;
        cursor: pointer;
        font-size: 12px;
        color: var(--rc-text-muted);
      }
      .rokbot-cdrawer__acc summary::-webkit-details-marker { display: none; }
      .rokbot-cdrawer__acc summary:hover { background: var(--rc-hover); }
      .rokbot-cdrawer__acc-chev {
        width: 12px;
        height: 12px;
        flex: none;
        color: var(--rc-text-dim);
        transition: transform 130ms ease;
      }
      .rokbot-cdrawer__acc[open] .rokbot-cdrawer__acc-chev {
        transform: rotate(90deg);
      }
      .rokbot-cdrawer__acc-name {
        font-weight: 500;
        color: var(--rc-text-body);
        flex: none;
      }
      .rokbot-cdrawer__acc-prev {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 11.5px;
        color: var(--rc-text-dim);
      }
      .rokbot-cdrawer__acc-st {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11px;
        color: var(--rc-text-dim);
        flex: none;
      }
      .rokbot-cdrawer__acc-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: var(--rc-text-dim);
      }
      .rokbot-cdrawer__acc-st[data-status="completed"] .rokbot-cdrawer__acc-dot { background: #22c55e; }
      .rokbot-cdrawer__acc-st[data-status="running"] .rokbot-cdrawer__acc-dot { background: #eab308; }
      .rokbot-cdrawer__acc-st[data-status="failed"] .rokbot-cdrawer__acc-dot,
      .rokbot-cdrawer__acc-st[data-status="error"] .rokbot-cdrawer__acc-dot { background: var(--rc-err); }
      .rokbot-cdrawer__acc-body {
        padding: 7px 9px 9px 24px;
        border-top: 1px solid var(--rc-border-subtle);
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .rokbot-cdrawer__acc-lbl {
        font-size: 10.5px;
        font-weight: 600;
        text-transform: uppercase;
        color: var(--rc-text-dim);
      }
      .rokbot-cdrawer__acc-pre {
        margin: 0;
        padding: 6px 8px;
        border-radius: 6px;
        background: var(--rc-elevated);
        border: 1px solid var(--rc-border-subtle);
        font-size: 11.5px;
        white-space: pre-wrap;
        word-break: break-word;
        max-height: 200px;
        overflow: auto;
      }

      /* Approval / Question Dock + Composer */
      .rokbot-cdrawer__pending {
        padding: 9px 14px;
        background: var(--rc-warn-bg);
        border-top: 1px solid var(--rc-warn-border);
        display: flex;
        flex-direction: column;
        gap: 7px;
        max-height: 220px;
        overflow-y: auto;
        flex: none;
      }
      .rokbot-cdrawer__pending-card {
        padding: 9px 11px;
        border-radius: 8px;
        background: var(--rc-surface);
        border: 1px solid var(--rc-border);
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .rokbot-cdrawer__pending-title {
        font-size: 12px;
        font-weight: 600;
      }
      .rokbot-cdrawer__pending-pre {
        margin: 0;
        padding: 6px 8px;
        border-radius: 5px;
        background: var(--rc-elevated);
        font-size: 11.5px;
        max-height: 90px;
        overflow: auto;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .rokbot-cdrawer__row {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .rokbot-cdrawer__composer {
        padding: 8px 14px 12px;
        border-top: 1px solid var(--rc-border);
        background: var(--rc-bg);
        display: flex;
        flex-direction: column;
        gap: 6px;
        flex: none;
      }
      .rokbot-cdrawer__review-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 5px 10px;
        border-radius: 7px;
        background: var(--rc-accent-soft);
        color: var(--rc-accent-text);
        font-size: 11.5px;
        font-weight: 500;
      }
      .rokbot-cdrawer__cbox {
        border: 1px solid var(--rc-border);
        border-radius: 11px;
        background: var(--rc-surface);
        padding: 8px 10px;
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .rokbot-cdrawer__cbox:focus-within {
        border-color: var(--rc-accent);
        box-shadow: 0 0 0 3px var(--rc-accent-soft);
      }
      .rokbot-cdrawer__textarea {
        width: 100%;
        border: 0;
        background: transparent;
        color: var(--rc-text);
        font: 13px/1.45 inherit;
        resize: none;
        min-height: 36px;
        max-height: 150px;
        padding: 0;
      }
      .rokbot-cdrawer__textarea:focus { outline: none; }
      .rokbot-cdrawer__cfooter {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .rokbot-cdrawer__pill-btn {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 26px;
        padding: 0 10px;
        border-radius: 999px;
        border: 1px solid var(--rc-border-subtle);
        background-color: var(--rc-elevated);
        color: var(--rc-text);
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
      }
      .rokbot-cdrawer__popover {
        position: absolute;
        left: 0;
        bottom: calc(100% + 6px);
        min-width: 210px;
        max-height: 220px;
        overflow-y: auto;
        padding: 5px;
        border-radius: 12px;
        border: 1px solid var(--rc-border);
        background: var(--rc-surface);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.18);
        z-index: 30;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .rokbot-cdrawer__pop-opt {
        appearance: none;
        border: 0;
        background: transparent;
        color: var(--rc-text);
        text-align: left;
        padding: 6px 9px;
        border-radius: 8px;
        font-size: 12px;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: space-between;
      }
      .rokbot-cdrawer__pop-opt:hover,
      .rokbot-cdrawer__pop-opt.is-active {
        background: var(--rc-elevated);
        font-weight: 600;
      }
      .rokbot-cdrawer__btn {
        appearance: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        height: 26px;
        padding: 0 10px;
        border-radius: 6px;
        border: 1px solid transparent;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
      }
      .rokbot-cdrawer__btn:disabled { opacity: 0.42; cursor: not-allowed; }
      .rokbot-cdrawer__btn.is-primary { background: var(--rc-primary); color: var(--rc-primary-fg); }
      .rokbot-cdrawer__btn.is-accent { background: var(--rc-accent); color: #ffffff; }
      .rokbot-cdrawer__btn.is-secondary {
        background: var(--rc-surface);
        color: var(--rc-text);
        border-color: var(--rc-border);
      }
      .rokbot-cdrawer__btn.is-ghost { background: transparent; color: var(--rc-text-muted); }
      .rokbot-cdrawer__btn.is-ghost:hover:not(:disabled) { background: var(--rc-hover); color: var(--rc-text); }
      .rokbot-cdrawer__btn.is-danger {
        background: var(--rc-err-bg);
        color: var(--rc-err);
        border-color: var(--rc-err-border);
      }
      .rokbot-cdrawer__link-btn {
        appearance: none;
        border: 0;
        background: none;
        padding: 0;
        color: var(--rc-accent-text);
        font-size: 11.5px;
        cursor: pointer;
      }
      .rokbot-cdrawer__input {
        flex: 1;
        min-width: 0;
        height: 28px;
        padding: 4px 9px;
        border-radius: 6px;
        border: 1px solid var(--rc-border);
        background: var(--rc-surface);
        color: var(--rc-text);
        font-size: 12px;
      }

      /* Diff Sub-panel inside Drawer */
      .rokbot-cdrawer__toolbar {
        padding: 7px 12px;
        border-bottom: 1px solid var(--rc-border-subtle);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        flex-wrap: wrap;
        flex: none;
      }
      .rokbot-cdrawer__seg {
        display: inline-flex;
        padding: 2px;
        border-radius: 7px;
        background: var(--rc-hover);
        border: 1px solid var(--rc-border-subtle);
        gap: 1px;
      }
      .rokbot-cdrawer__seg-btn {
        appearance: none;
        border: 0;
        height: 22px;
        padding: 0 8px;
        border-radius: 5px;
        background: transparent;
        color: var(--rc-text-muted);
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
      }
      .rokbot-cdrawer__seg-btn.is-active {
        background: var(--rc-surface);
        color: var(--rc-text);
        box-shadow: var(--rc-card-shadow);
      }
      .rokbot-cdrawer__diff-files {
        max-height: 150px;
        overflow-y: auto;
        padding: 5px 8px;
        border-bottom: 1px solid var(--rc-border-subtle);
        display: flex;
        flex-direction: column;
        gap: 1px;
        flex: none;
      }
      .rokbot-cdrawer__file-row {
        display: flex;
        align-items: center;
        border-radius: 6px;
        padding-right: 4px;
      }
      .rokbot-cdrawer__file-row:hover { background: var(--rc-hover); }
      .rokbot-cdrawer__file-row.is-active { background: var(--rc-active); }
      .rokbot-cdrawer__file-btn {
        appearance: none;
        border: 0;
        background: none;
        color: var(--rc-text);
        flex: 1;
        min-width: 0;
        padding: 4px 6px;
        display: flex;
        align-items: center;
        gap: 6px;
        cursor: pointer;
        text-align: left;
        font-size: 11.5px;
      }
      .rokbot-cdrawer__file-path {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .rokbot-cdrawer__diff-view {
        flex: 1;
        min-width: 0;
        min-height: 0;
        overflow-x: hidden;
        overflow-y: auto;
        padding: 8px 10px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .rokbot-cdrawer__diff-card {
        flex: none;
        min-width: 0;
        width: 100%;
        max-width: 100%;
        border: 1px solid var(--rc-border);
        border-radius: 8px;
        overflow: hidden;
      }
      .rokbot-cdrawer__diff-head {
        padding: 5px 9px;
        background: var(--rc-elevated);
        border-bottom: 1px solid var(--rc-border-subtle);
        display: flex;
        justify-content: space-between;
        font-size: 11.5px;
      }
      .rokbot-cdrawer__diff-scroll {
        overflow-x: auto;
        max-width: 100%;
      }
      .rokbot-cdrawer__diff-table {
        width: 100%;
        border-collapse: collapse;
        font-size: 11.5px;
        line-height: 1.5;
      }
      .rokbot-cdrawer__diff-tr.is-meta td {
        background: var(--rc-surface);
        color: var(--rc-text-dim);
        padding: 2px 8px;
      }
      .rokbot-cdrawer__diff-tr.is-hunk td {
        background: var(--rc-accent-soft);
        color: var(--rc-accent-text);
        padding: 2px 8px;
      }
      .rokbot-cdrawer__diff-tr.is-add td {
        background: var(--rc-diff-add-bg);
        color: var(--rc-diff-add-text);
      }
      .rokbot-cdrawer__diff-tr.is-add td.rokbot-cdrawer__ln {
        background: var(--rc-diff-add-gutter);
      }
      .rokbot-cdrawer__diff-tr.is-del td {
        background: var(--rc-diff-del-bg);
        color: var(--rc-diff-del-text);
      }
      .rokbot-cdrawer__diff-tr.is-del td.rokbot-cdrawer__ln {
        background: var(--rc-diff-del-gutter);
      }
      .rokbot-cdrawer__ln {
        width: 34px;
        min-width: 32px;
        padding: 0 5px;
        text-align: right;
        color: var(--rc-text-dim);
        user-select: none;
        border-right: 1px solid var(--rc-border-subtle);
      }
      .rokbot-cdrawer__code-cell {
        padding: 0 8px;
        white-space: pre;
      }
      .rokbot-cdrawer__act-cell {
        width: 24px;
        padding: 0 2px;
        text-align: center;
      }
      .rokbot-cdrawer__cmt-btn {
        appearance: none;
        border: 0;
        background: var(--rc-accent);
        color: #ffffff;
        width: 16px;
        height: 16px;
        border-radius: 4px;
        font-size: 11px;
        cursor: pointer;
        opacity: 0;
      }
      .rokbot-cdrawer__diff-tr:hover .rokbot-cdrawer__cmt-btn,
      .rokbot-cdrawer__cmt-btn:focus-visible {
        opacity: 1;
      }
      .rokbot-cdrawer__cmt-editor td,
      .rokbot-cdrawer__cmt-row td {
        padding: 7px 10px;
        background: var(--rc-surface);
        border-top: 1px solid var(--rc-border);
        border-bottom: 1px solid var(--rc-border);
      }
      .rokbot-cdrawer__cmt-box {
        position: sticky;
        left: 8px;
        width: min(350px, calc(100vw - 64px));
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .rokbot-cdrawer__cmt-card {
        position: sticky;
        left: 8px;
        width: min(350px, calc(100vw - 64px));
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 8px;
        border-radius: 6px;
        background: var(--rc-elevated);
        border-left: 3px solid var(--rc-accent);
        font-size: 12px;
      }
      .rokbot-cdrawer__footer {
        padding: 8px 12px;
        border-top: 1px solid var(--rc-border);
        background: var(--rc-chrome);
        display: flex;
        flex-direction: column;
        gap: 6px;
        flex: none;
      }

      /* Terminal Sub-panel inside Drawer */
      .rokbot-cdrawer__term-console {
        flex: 1;
        min-height: 0;
        overflow: auto;
        padding: 10px 12px;
        background: var(--rc-term-bg);
        color: var(--rc-term-fg);
        font-size: 12px;
        line-height: 1.5;
        overflow-wrap: anywhere;
      }
      .rokbot-cdrawer__term-cmd {
        display: flex;
        gap: 7px;
        margin-top: 6px;
        color: var(--rc-text);
        font-weight: 600;
      }
      .rokbot-cdrawer__term-prompt {
        color: var(--rc-accent-text);
        font-weight: 600;
        flex: none;
      }
      .rokbot-cdrawer__term-chunk {
        white-space: pre-wrap;
        word-break: break-word;
      }
      .rokbot-cdrawer__term-chunk.is-stderr { color: var(--rc-err); }
      .rokbot-cdrawer__term-input-row {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 7px 12px;
        border-top: 1px solid var(--rc-border);
        background: var(--rc-term-surface);
        flex: none;
      }
      .rokbot-cdrawer__term-input {
        flex: 1;
        min-width: 0;
        border: 0;
        background: transparent;
        color: var(--rc-term-fg);
        font-size: 12.5px;
      }
      .rokbot-cdrawer__term-input:focus { outline: none; }
      .rokbot-cdrawer__empty {
        padding: 28px 16px;
        text-align: center;
        color: var(--rc-text-dim);
        font-size: 12.5px;
      }

      @media (max-width: 860px) {
        .rokbot-cdrawer-backdrop {
          padding: 0;
          align-items: flex-end;
        }
        .rokbot-cdrawer,
        .rokbot-cdrawer.is-wide {
          width: 100%;
          min-width: 0;
          height: 86dvh;
          border-radius: 16px 16px 0 0;
          animation: rokbot-drawer-slide-up 180ms cubic-bezier(0.2, 0, 0, 1);
          padding-bottom: env(safe-area-inset-bottom, 0px);
        }
        .rokbot-cdrawer__handle {
          display: block;
          width: 36px;
          height: 4px;
          border-radius: 999px;
          background: var(--rc-border-strong);
          margin: 7px auto 1px;
          flex: none;
        }
        .rokbot-cdrawer__textarea,
        .rokbot-cdrawer__input,
        .rokbot-cdrawer__term-input {
          font-size: 16px !important;
        }
        .rokbot-cdrawer__cmt-btn {
          opacity: 0.65;
          background: transparent;
          color: var(--rc-text-dim);
          width: 20px;
          height: 20px;
        }
        .rokbot-cdrawer__wide-btn {
          display: none !important;
        }
      }
      .rokbot-cplus-menu {
        --rc-bg: #f6f3ec;
        --rc-surface: #ffffff;
        --rc-elevated: #efece4;
        --rc-text: #1c1917;
        --rc-text-muted: #57534e;
        --rc-text-dim: #78716c;
        --rc-border: rgba(28, 25, 23, 0.14);
        --rc-border-subtle: rgba(28, 25, 23, 0.08);
        position: fixed;
        z-index: 2147483001;
        min-width: 264px;
        max-width: min(328px, calc(100vw - 24px));
        padding: 6px;
        border-radius: 14px;
        border: 1px solid var(--rc-border);
        background: var(--rc-surface);
        color: var(--rc-text);
        box-shadow: 0 14px 34px rgba(0, 0, 0, 0.16);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .rokbot-cplus-menu[data-rokbot-coding-theme="dark"] {
        --rc-bg: #17171a;
        --rc-surface: #1e1e23;
        --rc-elevated: #27272d;
        --rc-text: #ececef;
        --rc-text-muted: #a1a1aa;
        --rc-text-dim: #71717a;
        --rc-border: rgba(255, 255, 255, 0.12);
        --rc-border-subtle: rgba(255, 255, 255, 0.08);
      }
      .rokbot-cplus-menu__sec {
        padding: 6px 10px 4px;
        font-size: 11px;
        font-weight: 600;
        color: var(--rc-text-dim);
        letter-spacing: 0.02em;
      }
      .rokbot-cplus-menu__sep {
        height: 1px;
        margin: 4px 6px;
        background: var(--rc-border-subtle);
      }
      .rokbot-cplus-menu__row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        width: 100%;
        padding: 3px 4px;
        border-radius: 9px;
        box-sizing: border-box;
      }
      .rokbot-cplus-menu__row:hover,
      .rokbot-cplus-menu__row.is-active { background: var(--rc-elevated); }
      .rokbot-cplus-menu__main {
        appearance: none;
        border: 0;
        background: transparent;
        color: var(--rc-text);
        text-align: left;
        cursor: pointer;
        padding: 4px 5px;
        display: flex;
        align-items: center;
        gap: 9px;
        min-width: 0;
        flex: 1 1 auto;
      }
      .rokbot-cplus-menu__icon {
        width: 26px;
        height: 26px;
        border-radius: 7px;
        background: var(--rc-elevated);
        color: var(--rc-text);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: none;
      }
      .rokbot-cplus-menu__dot {
        width: 11px;
        height: 11px;
        border-radius: 999px;
        display: inline-block;
      }
      .rokbot-cplus-menu__meta {
        display: flex;
        flex-direction: column;
        min-width: 0;
        gap: 1px;
      }
      .rokbot-cplus-menu__title {
        font-size: 13px;
        font-weight: 550;
        color: var(--rc-text);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .rokbot-cplus-menu__sub {
        font-size: 11px;
        color: var(--rc-text-dim);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .rokbot-cplus-menu__pill {
        appearance: none;
        flex: none;
        border: 1px solid var(--rc-border);
        background: var(--rc-surface);
        color: var(--rc-text-muted);
        border-radius: 999px;
        padding: 2px 8px;
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
      }
      .rokbot-cplus-menu__pill:hover {
        color: var(--rc-text);
        background: var(--rc-elevated);
      }
      .rokbot-cplus-menu__empty {
        padding: 6px 10px 8px;
        font-size: 12px;
        color: var(--rc-text-dim);
      }
      .rokbot-cmention-strip {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        padding: 4px 2px 6px;
        width: 100%;
      }
      .rokbot-cmention-strip[hidden] {
        display: none;
      }
      .rokbot-cmention-link {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        border: 1px solid rgba(11, 87, 208, 0.22);
        background: rgba(11, 87, 208, 0.08);
        color: #0b57d0;
        border-radius: 999px;
        padding: 3px 10px;
        font-size: 12px;
        font-weight: 500;
        line-height: 1.3;
        text-decoration: none;
        cursor: pointer;
        transition: background 120ms ease, border-color 120ms ease;
      }
      .rokbot-cmention-link:hover {
        background: rgba(11, 87, 208, 0.14);
        border-color: rgba(11, 87, 208, 0.36);
      }
      .rokbot-cmention-strip[data-rokbot-coding-theme="dark"] .rokbot-cmention-link {
        border-color: rgba(122, 180, 255, 0.28);
        background: rgba(122, 180, 255, 0.12);
        color: #7ab4ff;
      }
      .rokbot-cmention-strip[data-rokbot-coding-theme="dark"] .rokbot-cmention-link:hover {
        background: rgba(122, 180, 255, 0.2);
      }
      a[data-rokbot-plugin-mention] {
        color: #0b57d0;
        text-decoration: none;
        font-weight: 500;
        cursor: pointer;
      }
      [data-rokbot-coding-theme="dark"] a[data-rokbot-plugin-mention] {
        color: #7ab4ff;
      }
      .rokbot-pdetail-card {
        position: fixed;
        z-index: 2147483002;
        width: 312px;
        max-width: calc(100vw - 24px);
        background: var(--rc-surface);
        border: 1px solid var(--rc-border);
        border-radius: 14px;
        padding: 12px 14px;
        box-shadow: 0 14px 36px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15, 23, 42, 0.08);
        color: var(--rc-text);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .rokbot-pdetail-card[data-rokbot-coding-theme="dark"] {
        background: #1c1d21;
        border-color: rgba(255, 255, 255, 0.12);
        box-shadow: 0 18px 42px rgba(0, 0, 0, 0.52);
      }
      .rokbot-pdetail-card__head {
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .rokbot-pdetail-card__icon {
        width: 32px;
        height: 32px;
        border-radius: 9px;
        background: var(--rc-elevated);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--rc-accent, #0b57d0);
        flex: none;
      }
      .rokbot-pdetail-card__titlewrap {
        flex: 1;
        min-width: 0;
      }
      .rokbot-pdetail-card__title {
        font-size: 14px;
        font-weight: 600;
        color: var(--rc-text);
        line-height: 1.25;
      }
      .rokbot-pdetail-card__meta {
        font-size: 11px;
        color: var(--rc-text-dim);
        margin-top: 2px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .rokbot-pdetail-card__close {
        appearance: none;
        border: 0;
        background: transparent;
        color: var(--rc-text-dim);
        width: 26px;
        height: 26px;
        border-radius: 999px;
        cursor: pointer;
        font-size: 15px;
        line-height: 1;
      }
      .rokbot-pdetail-card__close:hover {
        background: var(--rc-elevated);
        color: var(--rc-text);
      }
      .rokbot-pdetail-card__desc {
        margin: 10px 0 0;
        font-size: 12.5px;
        line-height: 1.5;
        color: var(--rc-text-muted);
      }
      .rokbot-pdetail-card__actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin-top: 12px;
      }
      .rokbot-pdetail-card__btn {
        appearance: none;
        border: 1px solid var(--rc-border);
        background: var(--rc-surface);
        color: var(--rc-text);
        border-radius: 9px;
        padding: 6px 11px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
      }
      .rokbot-pdetail-card__btn.is-primary {
        background: var(--rc-accent, #0b57d0);
        border-color: var(--rc-accent, #0b57d0);
        color: #ffffff;
      }
      .rokbot-pdetail-card__btn.is-danger {
        color: #dc2626;
        border-color: rgba(220, 38, 38, 0.28);
      }
    `;
    doc.head.appendChild(style);
  }

  function installCodingWorkbenchEntry({
    document: doc = globalThis.document,
    window: win = globalThis.window,
    locale: initialLocale = '',
    openWorkbench,
    openPluginUi = null,
    openPluginsSettings = null,
    getPlugins = null,
    listAgents = null,
    getSession = null,
    sendCommand = null,
    onPluginsChanged = null,
  } = {}) {
    if (!doc || typeof openWorkbench !== 'function') {
      return {
        sync() {},
        setLocale() {},
        openDrawer() {},
        closeDrawer() {},
        destroy() {},
      };
    }

    let locale = typeof initialLocale === 'string' ? initialLocale : '';
    let destroyed = false;
    let observer = null;
    let themeObserver = null;
    let unsubscribe = null;
    let mediaQuery = null;
    let scheduledScan = false;
    let syncing = false;
    let currentTheme = resolveHostTheme(doc, win);
    const isMac = isMacPlatform(win);
    let latestPluginsSnapshot = null;
    let cachedBots = [];
    let cachedGroups = new Map(); // id -> { id, name, memberIds }
    let botsFetchedAt = 0;
    let botsInFlight = false;
    let mentionMenuEl = null;
    let detailCardEl = null;
    const mentionState = {
      open: false,
      input: null,
      trigStart: -1,
      trigEnd: -1,
      query: '',
      items: [],
      activeIdx: 0,
    };
    const mentionedPlugins = new Map(); // id -> item
    const wiredComposers = new WeakSet();

    const sessionCache = new Map(); // cardKey -> { data, fetchedAt }
    const inFlight = new Set();

    // In-page floating drawer state
    const drawerState = {
      open: false,
      wide: false,
      tab: 'activity', // 'activity' | 'diff' | 'terminal'
      sessionId: '',
      machineId: '',
      session: null,
      diffData: null,
      diffFilter: 'all',
      selectedFile: null,
      confirmDiscardFile: null,
      commitBusy: false,
      termState: null,
      termDraft: '',
      termHistory: [],
      promptDraft: '',
      selectedEngine: '',
      selectedModel: '',
      selectedMode: '',
      openMenu: '',
      stageAllOnCommit: true,
      reviewNotes: [],
      expandedDetails: new Set(),
      pollTimer: null,
      backdropEl: null,
      panelEl: null,
      errorMsg: '',
      toastMsg: '',
    };

    const zhNow = () => isZhLocale(locale || doc.documentElement?.lang || win?.navigator?.language || '');
    const tr = (cn, en) => (zhNow() ? cn : en);
    const baseOrigin = () => {
      const origin = win?.location?.origin;
      return origin && origin !== 'null' ? origin : 'https://rokbot.local';
    };

    function applyThemeToElements() {
      currentTheme = resolveHostTheme(doc, win);
      if (typeof doc.querySelectorAll === 'function') {
        for (const el of doc.querySelectorAll(`[${TRAY_ATTR}="1"]`)) {
          el.setAttribute(THEME_ATTR, currentTheme);
        }
        for (const el of doc.querySelectorAll(`[${MENTION_STRIP_ATTR}="1"]`)) {
          el.setAttribute(THEME_ATTR, currentTheme);
        }
      }
      if (drawerState.backdropEl) {
        drawerState.backdropEl.setAttribute(THEME_ATTR, currentTheme);
      }
      if (mentionMenuEl) {
        mentionMenuEl.setAttribute(THEME_ATTR, currentTheme);
      }
      if (detailCardEl) {
        detailCardEl.setAttribute(THEME_ATTR, currentTheme);
      }
    }

    function applySnapshot(next) {
      if (next && typeof next === 'object') latestPluginsSnapshot = next;
      sessionCache.clear();
      sync();
      if (drawerState.open) void refreshDrawerData();
      if (mentionState.open && mentionState.input) updateMentionPicker(mentionState.input);
    }

    async function refreshPluginsStatus() {
      if (typeof getPlugins !== 'function' || destroyed) return;
      try {
        const next = await getPlugins();
        if (!destroyed && next) applySnapshot(next);
      } catch {}
    }

    const BOT_HUE_HEX = {
      black: '#000000',
      brown: '#936439',
      red: '#FF263C',
      orange: '#FF6700',
      yellow: '#FF9800',
      green: '#00C972',
      teal: '#00BCA6',
      cyan: '#00BCA6',
      blue: '#1084FE',
      violet: '#9159FE',
      purple: '#9159FE',
      magenta: '#FF309B',
      pink: '#FF309B',
      gray: '#777777',
      grey: '#777777',
    };
    const BOT_DEALT_HUES = ['brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray'];

    function deriveBotColorHex(id, rawColor) {
      const c = typeof rawColor === 'string' ? rawColor.trim().toLowerCase() : '';
      if (c && BOT_HUE_HEX[c]) return BOT_HUE_HEX[c];
      if (/^#[0-9a-f]{3,8}$/i.test(c)) return c;
      if (!id) return '#1084FE';
      let h = 2166136261;
      for (let i = 0; i < id.length; i++) {
        h ^= id.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      let a = ((h >>> 0) + 1831565813) | 0;
      let e = Math.imul(a ^ (a >>> 15), 1 | a);
      e = (e + Math.imul(e ^ (e >>> 7), 61 | e)) ^ e;
      const idx = Math.floor((((e ^ (e >>> 14)) >>> 0) / 4294967296) * BOT_DEALT_HUES.length);
      return BOT_HUE_HEX[BOT_DEALT_HUES[idx]] || '#1084FE';
    }

    function normalizeAgentRoster(raw) {
      const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.agents) ? raw.agents : []);
      const seen = new Set();
      const out = [];
      const groups = new Map();
      for (const a of list) {
        if (!a || typeof a !== 'object') continue;
        const id = String(a.id || '').trim();
        if (!id) continue;
        if (String(a.kind || '').toLowerCase() === 'group' || a.isGroup) {
          const rawMembers = Array.isArray(a.memberAgentIds)
            ? a.memberAgentIds
            : (Array.isArray(a.memberIds) ? a.memberIds : []);
          const memberIds = rawMembers
            .map(m => (typeof m === 'string' ? m.trim() : String(m?.id || m?.agentId || '').trim()))
            .filter(Boolean);
          groups.set(id, { id, name: String(a.name || id).trim(), memberIds });
          continue;
        }
        const name = String(a.name || id).trim();
        if (!name || seen.has(id)) continue;
        seen.add(id);
        const avatarDataUrl = typeof a.avatarDataUrl === 'string' && a.avatarDataUrl.startsWith('data:image/')
          ? a.avatarDataUrl
          : '';
        const avatarUrl = typeof a.avatarUrl === 'string' && a.avatarUrl.trim() ? a.avatarUrl.trim() : '';
        out.push({
          id,
          name,
          avatarColor: deriveBotColorHex(id, a.avatarColor),
          avatarDataUrl,
          avatarUrl,
        });
      }
      return { bots: out, groups };
    }

    function resolveActiveAgentIdFromEnv() {
      const href = String(win?.location?.pathname || '') + String(win?.location?.hash || '');
      const m = /\/agents\/([A-Za-z0-9_-]{1,128})/.exec(href);
      return m ? m[1] : '';
    }

    async function refreshBotsCache() {
      if (typeof listAgents !== 'function' || destroyed || botsInFlight) return;
      if (Date.now() - botsFetchedAt < 15000 && cachedBots.length > 0) return;
      botsInFlight = true;
      try {
        const res = await listAgents();
        if (!destroyed && res) {
          const parsed = normalizeAgentRoster(res);
          cachedBots = parsed.bots;
          cachedGroups = parsed.groups;
          botsFetchedAt = Date.now();
          if (mentionState.open && mentionState.input) updateMentionPicker(mentionState.input);
        }
      } catch {} finally {
        botsInFlight = false;
      }
    }

    function populateCard(card, parsed, sessionData) {
      const zh = zhNow();
      const engineKey = String(sessionData?.engine || parsed.engine || '').toLowerCase();
      const engineName = ENGINE_LABELS[engineKey] || (engineKey || tr('编码代理', 'Coding Agent'));
      const statusInfo = formatStatus(sessionData?.status || '', zh);
      const titleText = sessionData?.title || parsed.title || (parsed.sessionId
        ? tr(`编码会话 ${parsed.sessionId.slice(0, 8)}`, `Coding Session ${parsed.sessionId.slice(0, 8)}`)
        : tr('展开编码工作台抽屉', 'Open Coding Session'));
      const needsApproval = sessionData?.status === 'needs_approval'
        || sessionData?.status === 'needs_input'
        || Boolean(sessionData?.pendingApproval)
        || Boolean(sessionData?.pendingInput);

      card.replaceChildren();

      const top = doc.createElement('div');
      top.className = 'rokbot-coding-card__top';

      const badges = doc.createElement('div');
      badges.className = 'rokbot-coding-card__badges';

      const dot = doc.createElement('span');
      dot.className = 'rokbot-coding-card__dot';
      dot.setAttribute('data-tone', statusInfo.tone);

      const engineEl = doc.createElement('span');
      engineEl.className = 'rokbot-coding-card__engine';
      if (engineKey) engineEl.setAttribute('data-engine', engineKey);
      engineEl.textContent = engineName;

      const statusEl = doc.createElement('span');
      statusEl.className = 'rokbot-coding-card__status';
      statusEl.setAttribute('data-tone', statusInfo.tone);
      statusEl.textContent = statusInfo.label;

      badges.append(dot, engineEl, statusEl);

      const stats = sessionData?.diffSummary;
      if (stats && (Number(stats.additions) > 0 || Number(stats.deletions) > 0)) {
        const statEl = doc.createElement('span');
        statEl.className = 'rokbot-coding-card__stat';
        if (Number(stats.additions) > 0) {
          const add = doc.createElement('span');
          add.className = 'is-add';
          add.textContent = `+${stats.additions}`;
          statEl.appendChild(add);
        }
        if (Number(stats.deletions) > 0) {
          const del = doc.createElement('span');
          del.className = 'is-del';
          del.textContent = `-${stats.deletions}`;
          statEl.appendChild(del);
        }
        badges.appendChild(statEl);
      }

      const cta = doc.createElement('button');
      cta.type = 'button';
      cta.className = 'rokbot-coding-card__cta';
      if (needsApproval) cta.setAttribute('data-tone', 'warn');
      const ctaTxt = doc.createElement('span');
      ctaTxt.textContent = needsApproval
        ? tr('立即审批', 'Review Approval')
        : tr('展开会话', 'Open Drawer');
      cta.append(ctaTxt, createSvgIcon(doc, 'chevron-right', 12));
      cta.addEventListener('click', ev => {
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        handleCardActivate(parsed);
      });

      top.append(badges, cta);
      card.appendChild(top);

      const titleEl = doc.createElement('div');
      titleEl.className = 'rokbot-coding-card__title';
      titleEl.textContent = titleText;
      card.appendChild(titleEl);

      const wsLabel = readableWorkspaceLabel(sessionData);
      if (wsLabel || sessionData?.worktreeBranch) {
        const meta = doc.createElement('div');
        meta.className = 'rokbot-coding-card__meta';
        if (sessionData?.worktreeBranch) {
          const brChip = doc.createElement('span');
          brChip.className = 'rokbot-coding-card__chip is-branch';
          brChip.append(createSvgIcon(doc, 'git-branch', 11));
          const brTxt = doc.createElement('span');
          brTxt.textContent = sessionData.worktreeBranch;
          brChip.appendChild(brTxt);
          meta.appendChild(brChip);
        }
        if (wsLabel) {
          const cwdChip = doc.createElement('span');
          cwdChip.className = 'rokbot-coding-card__chip';
          cwdChip.textContent = wsLabel;
          cwdChip.title = sessionData?.cwd || wsLabel;
          meta.appendChild(cwdChip);
        }
        card.appendChild(meta);
      }

      if (needsApproval) {
        const alertBox = doc.createElement('div');
        alertBox.className = 'rokbot-coding-card__alert';
        alertBox.textContent = sessionData?.pendingApproval?.title
          || sessionData?.pendingInput?.questions?.[0]?.question
          || tr('该任务正在等待你的审批或回复，点击直接展开处理。', 'Waiting for approval or reply. Click to expand.');
        card.appendChild(alertBox);
      }
    }

    function hydrateSession(cardKey, parsed) {
      if (typeof getSession !== 'function' || !parsed.sessionId || destroyed) return;
      const cached = sessionCache.get(cardKey);
      if (cached && Date.now() - cached.fetchedAt < SESSION_CACHE_TTL_MS) return;
      if (inFlight.has(cardKey)) return;
      inFlight.add(cardKey);
      void Promise.resolve(getSession({ machineId: parsed.machineId, sessionId: parsed.sessionId }))
        .then(res => {
          const session = res?.session || res;
          if (session && typeof session === 'object' && !destroyed) {
            sessionCache.set(cardKey, { data: session, fetchedAt: Date.now() });
            for (const card of doc.querySelectorAll?.(`[${CARD_ATTR}][${CARD_KEY_ATTR}="${cardKey}"]`) || []) {
              populateCard(card, parsed, session);
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          inFlight.delete(cardKey);
        });
    }

    function handleCardActivate(parsed) {
      if (typeof sendCommand === 'function' && parsed?.sessionId) {
        void openDrawer({
          sessionId: parsed.sessionId,
          machineId: parsed.machineId,
          engine: parsed.engine,
        });
        return;
      }
      void openWorkbench({ sessionId: parsed?.sessionId || '', machineId: parsed?.machineId || '' });
    }

    function buildCardElement(cardKey, parsed, cachedData) {
      const card = doc.createElement('div');
      card.className = 'rokbot-coding-card';
      card.setAttribute(CARD_ATTR, '1');
      card.setAttribute(CARD_KEY_ATTR, cardKey);
      card.setAttribute('role', 'button');
      card.setAttribute('tabindex', '0');
      card.addEventListener('click', ev => {
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        handleCardActivate(parsed);
      });
      card.addEventListener('keydown', ev => {
        if (ev?.key === 'Enter' || ev?.key === ' ') {
          ev?.preventDefault?.();
          handleCardActivate(parsed);
        }
      });
      populateCard(card, parsed, cachedData);
      return card;
    }

    // ---- In-Page Drawer Helpers ----
    async function runCmd(command, args = {}) {
      if (typeof sendCommand !== 'function') throw new Error('sendCommand unavailable');
      const res = await sendCommand({
        machineId: drawerState.machineId || null,
        command,
        args,
      });
      return res?.session ? res : (res?.data ?? res);
    }

    function formatNotesPrompt(notes) {
      if (!Array.isArray(notes) || notes.length === 0) return '';
      const head = 'Please review and address the following code review comments:\n';
      const rows = notes.map((n, idx) => {
        const lineNum = n.newLine ?? n.oldLine ?? '?';
        const snippet = n.lineText ? `\n  > \`${String(n.lineText).trim().slice(0, 140)}\`` : '';
        return `${idx + 1}. **${n.path}:${lineNum}**: ${n.text}${snippet}`;
      });
      return `${head}\n${rows.join('\n\n')}`;
    }

    function appendTextNode(parent, value) {
      const s = String(value ?? '');
      if (!s) return;
      if (typeof doc.createTextNode === 'function') {
        parent.appendChild(doc.createTextNode(s));
      } else {
        const sp = doc.createElement('span');
        sp.textContent = s;
        parent.appendChild(sp);
      }
    }

    function appendInlineMd(parent, text) {
      const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s\n]+\))/g;
      let last = 0;
      let m;
      while ((m = tokenRe.exec(text)) !== null) {
        if (m.index > last) appendTextNode(parent, text.slice(last, m.index));
        const tok = m[0];
        if (tok.startsWith('`') && tok.endsWith('`')) {
          const code = doc.createElement('code');
          code.className = 'rokbot-cdrawer__inline-code';
          code.textContent = tok.slice(1, -1);
          parent.appendChild(code);
        } else if (tok.startsWith('**') && tok.endsWith('**')) {
          const strong = doc.createElement('strong');
          strong.textContent = tok.slice(2, -2);
          parent.appendChild(strong);
        } else if (tok.startsWith('[')) {
          const lm = /^\[([^\]\n]+)\]\(([^)\s\n]+)\)$/.exec(tok);
          if (lm && /^https?:\/\//i.test(lm[2])) {
            const a = doc.createElement('a');
            a.href = lm[2];
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.style.color = 'var(--rc-accent-text)';
            a.textContent = lm[1];
            parent.appendChild(a);
          } else {
            appendTextNode(parent, tok);
          }
        }
        last = tokenRe.lastIndex;
      }
      if (last < text.length) appendTextNode(parent, text.slice(last));
    }

    function appendProseMd(parent, text) {
      const lines = String(text).split('\n');
      let listEl = null;
      let listTag = null;
      const flushList = () => {
        if (listEl) {
          parent.appendChild(listEl);
          listEl = null;
          listTag = null;
        }
      };
      for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) { flushList(); continue; }
        const hm = /^(#{1,3})\s+(.+)$/.exec(trimmed);
        if (hm) {
          flushList();
          const h = doc.createElement(hm[1].length === 1 ? 'h3' : 'h4');
          appendInlineMd(h, hm[2]);
          parent.appendChild(h);
          continue;
        }
        const ulm = /^[-*]\s+(.+)$/.exec(trimmed);
        if (ulm) {
          if (listTag !== 'ul') {
            flushList();
            listEl = doc.createElement('ul');
            listTag = 'ul';
          }
          const li = doc.createElement('li');
          appendInlineMd(li, ulm[1]);
          listEl.appendChild(li);
          continue;
        }
        const olm = /^\d+\.\s+(.+)$/.exec(trimmed);
        if (olm) {
          if (listTag !== 'ol') {
            flushList();
            listEl = doc.createElement('ol');
            listTag = 'ol';
          }
          const li = doc.createElement('li');
          appendInlineMd(li, olm[1]);
          listEl.appendChild(li);
          continue;
        }
        flushList();
        const p = doc.createElement('p');
        appendInlineMd(p, rawLine);
        parent.appendChild(p);
      }
      flushList();
    }

    function appendCodeBlock(parent, lang, codeText) {
      const wrap = doc.createElement('div');
      wrap.className = 'rokbot-cdrawer__code-block';
      const head = doc.createElement('div');
      head.className = 'rokbot-cdrawer__code-head';
      const lbl = doc.createElement('span');
      lbl.className = 'mono';
      lbl.textContent = lang || 'text';
      const copyBtn = doc.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'rokbot-cdrawer__link-btn';
      copyBtn.textContent = tr('复制', 'Copy');
      copyBtn.addEventListener('click', async () => {
        try {
          await win?.navigator?.clipboard?.writeText(codeText);
          copyBtn.textContent = tr('已复制', 'Copied');
          setTimeout(() => { copyBtn.textContent = tr('复制', 'Copy'); }, 1200);
        } catch {}
      });
      head.append(lbl, copyBtn);
      const pre = doc.createElement('pre');
      pre.className = 'mono';
      pre.textContent = codeText;
      wrap.append(head, pre);
      parent.appendChild(wrap);
    }

    function renderRichText(container, rawText) {
      const text = String(rawText ?? '');
      const fenceRe = /```([a-zA-Z0-9_.-]*)\n([\s\S]*?)```/g;
      let last = 0;
      let m;
      while ((m = fenceRe.exec(text)) !== null) {
        if (m.index > last) appendProseMd(container, text.slice(last, m.index));
        appendCodeBlock(container, m[1], m[2]);
        last = fenceRe.lastIndex;
      }
      const rest = text.slice(last);
      if (rest) appendProseMd(container, rest);
    }

    function parseDiffRows(diffText) {
      if (!diffText || !String(diffText).trim()) return [];
      const lines = String(diffText).split('\n');
      const rows = [];
      let oldNum = 0;
      let newNum = 0;
      let inHunk = false;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (i === lines.length - 1 && line === '') break;
        if (
          line.startsWith('diff --git ') || line.startsWith('index ')
          || line.startsWith('new file mode') || line.startsWith('deleted file mode')
          || line.startsWith('rename ') || line.startsWith('Binary files ')
          || line.startsWith('--- ') || line.startsWith('+++ ')
        ) {
          inHunk = false;
          rows.push({ kind: 'meta', oldLine: null, newLine: null, sign: '', text: line });
          continue;
        }
        const hm = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (hm) {
          inHunk = true;
          oldNum = Number.parseInt(hm[1], 10);
          newNum = Number.parseInt(hm[2], 10);
          rows.push({ kind: 'hunk', oldLine: null, newLine: null, sign: '@@', text: line });
          continue;
        }
        if (!inHunk) {
          rows.push({ kind: 'meta', oldLine: null, newLine: null, sign: '', text: line });
          continue;
        }
        if (line.startsWith('+')) {
          rows.push({ kind: 'add', oldLine: null, newLine: newNum, sign: '+', text: line.slice(1) });
          newNum += 1;
        } else if (line.startsWith('-')) {
          rows.push({ kind: 'del', oldLine: oldNum, newLine: null, sign: '-', text: line.slice(1) });
          oldNum += 1;
        } else if (line.startsWith('\\')) {
          rows.push({ kind: 'meta', oldLine: null, newLine: null, sign: '', text: line });
        } else {
          rows.push({ kind: 'ctx', oldLine: oldNum, newLine: newNum, sign: ' ', text: line.startsWith(' ') ? line.slice(1) : line });
          oldNum += 1;
          newNum += 1;
        }
      }
      return rows;
    }

    function appendAnsiSpan(parent, rawText) {
      const fgMap = currentTheme === 'dark' ? ANSI_FG_DARK : ANSI_FG_LIGHT;
      const cleaned = String(rawText ?? '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\r\n/g, '\n');
      const sgrRe = /\x1b\[([0-9;]*)m/g;
      let last = 0;
      let m;
      let fg = null;
      let bold = false;
      const pushChunk = chunk => {
        if (!chunk) return;
        if (!fg && !bold) {
          appendTextNode(parent, chunk);
          return;
        }
        const sp = doc.createElement('span');
        if (fg) sp.style.color = fg;
        if (bold) sp.style.fontWeight = '600';
        sp.textContent = chunk;
        parent.appendChild(sp);
      };
      while ((m = sgrRe.exec(cleaned)) !== null) {
        if (m.index > last) pushChunk(cleaned.slice(last, m.index));
        for (const c of (m[1] || '0').split(';').map(n => Number.parseInt(n || '0', 10))) {
          if (c === 0) { fg = null; bold = false; }
          else if (c === 1) bold = true;
          else if (c === 22) bold = false;
          else if (c === 39) fg = null;
          else if (fgMap[c]) fg = fgMap[c];
        }
        last = sgrRe.lastIndex;
      }
      if (last < cleaned.length) pushChunk(cleaned.slice(last));
    }

    function syncCachedCardFromDrawer(sessionObj) {
      if (!sessionObj || !drawerState.sessionId) return;
      const key = `${drawerState.machineId || 'local'}:${drawerState.sessionId}`;
      sessionCache.set(key, { data: sessionObj, fetchedAt: Date.now() });
      if (typeof doc.querySelectorAll === 'function') {
        for (const card of doc.querySelectorAll(`[${CARD_ATTR}][${CARD_KEY_ATTR}="${key}"]`)) {
          populateCard(card, { sessionId: drawerState.sessionId, machineId: drawerState.machineId }, sessionObj);
        }
      }
    }

    function scheduleDrawerPoll() {
      if (drawerState.pollTimer) {
        clearTimeout(drawerState.pollTimer);
        drawerState.pollTimer = null;
      }
      if (!drawerState.open || destroyed) return;
      const status = drawerState.session?.status;
      const active = ['starting', 'running', 'needs_approval', 'needs_input'].includes(status)
        || Boolean(drawerState.termState?.running);
      const delay = active ? 1500 : 5000;
      drawerState.pollTimer = setTimeout(async () => {
        await refreshDrawerData({ quiet: true });
        scheduleDrawerPoll();
      }, delay);
      drawerState.pollTimer?.unref?.();
    }

    async function refreshDrawerData({ quiet = false } = {}) {
      if (!drawerState.open || !drawerState.sessionId || typeof sendCommand !== 'function') return;
      try {
        const res = await runCmd('sessions.get', { sessionId: drawerState.sessionId });
        const sess = res?.session || res;
        if (sess && typeof sess === 'object') {
          drawerState.session = sess;
          if (!drawerState.selectedEngine && sess.engine) drawerState.selectedEngine = String(sess.engine).toLowerCase();
          if (!drawerState.selectedModel && sess.model) drawerState.selectedModel = String(sess.model);
          if (!drawerState.selectedMode && sess.permissionMode) drawerState.selectedMode = String(sess.permissionMode);
          if (res?.diff) drawerState.diffData = res.diff;
          syncCachedCardFromDrawer(sess);
        }
        if (drawerState.tab === 'diff' || !drawerState.diffData) {
          const dRes = await runCmd('sessions.diff', { sessionId: drawerState.sessionId }).catch(() => null);
          if (dRes) drawerState.diffData = dRes;
        }
        if (drawerState.tab === 'terminal') {
          const tRes = await runCmd('terminal.state', { sessionId: drawerState.sessionId }).catch(() => null);
          if (tRes) drawerState.termState = tRes;
        }
        drawerState.errorMsg = '';
      } catch (err) {
        if (!quiet) drawerState.errorMsg = String(err?.message || err || 'Failed to load session');
      }
      renderDrawer();
    }

    async function handleDrawerApprove(approvalId, decision, answers) {
      if (!drawerState.sessionId) return;
      try {
        await runCmd('sessions.approve', {
          sessionId: drawerState.sessionId,
          ...(approvalId ? { requestId: approvalId, approvalId, decision } : {}),
          ...(answers ? { answers } : {}),
        });
        await refreshDrawerData();
        scheduleDrawerPoll();
      } catch (err) {
        drawerState.errorMsg = String(err?.message || err);
        renderDrawer();
      }
    }

    async function handleDrawerSendPrompt(engine, permissionMode, model) {
      const raw = drawerState.promptDraft.trim();
      const notes = drawerState.reviewNotes;
      if (!raw && notes.length === 0) return;
      const finalPrompt = notes.length > 0
        ? `${formatNotesPrompt(notes)}${raw ? `\n\n${raw}` : ''}`
        : raw;
      try {
        drawerState.promptDraft = '';
        drawerState.reviewNotes = [];
        await runCmd('sessions.send', {
          sessionId: drawerState.sessionId,
          prompt: finalPrompt,
          ...(engine ? { engine } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...(model ? { model } : {}),
        });
        await refreshDrawerData();
        scheduleDrawerPoll();
      } catch (err) {
        drawerState.promptDraft = raw;
        drawerState.errorMsg = String(err?.message || err);
        renderDrawer();
      }
    }

    async function handleDrawerGit(command, args = {}) {
      if (!drawerState.sessionId) return;
      if (command === 'git.discard' && drawerState.confirmDiscardFile !== args.filePath) {
        drawerState.confirmDiscardFile = args.filePath || null;
        renderDrawer();
        return;
      }
      drawerState.confirmDiscardFile = null;
      if (command === 'git.commit' || command === 'git.push') {
        drawerState.commitBusy = true;
        renderDrawer();
      }
      try {
        const res = await runCmd(command, { sessionId: drawerState.sessionId, ...args });
        if (res?.diff) drawerState.diffData = res.diff;
        else {
          const refreshed = await runCmd('sessions.diff', { sessionId: drawerState.sessionId }).catch(() => null);
          if (refreshed) drawerState.diffData = refreshed;
        }
        drawerState.errorMsg = '';
      } catch (err) {
        drawerState.errorMsg = String(err?.message || err);
      } finally {
        drawerState.commitBusy = false;
        renderDrawer();
      }
    }

    async function handleDrawerTerminal(commandName, extra = {}) {
      if (!drawerState.sessionId) return;
      try {
        const res = await runCmd(commandName, { sessionId: drawerState.sessionId, ...extra });
        if (res?.state) drawerState.termState = res.state;
        else if (res && Array.isArray(res.entries)) drawerState.termState = res;
        else {
          const st = await runCmd('terminal.state', { sessionId: drawerState.sessionId }).catch(() => null);
          if (st) drawerState.termState = st;
        }
        drawerState.errorMsg = '';
      } catch (err) {
        drawerState.errorMsg = String(err?.message || err);
      }
      renderDrawer();
      scheduleDrawerPoll();
    }

    function renderTimelineNode(ev, idx) {
      const kind = ev.type || ev.kind || 'system';
      if (HIDDEN_TIMELINE_TYPES.has(kind)) return null;
      const itemKey = ev.id || `${kind}-${idx}`;

      if (kind === 'user_message') {
        const bubble = doc.createElement('div');
        bubble.className = 'rokbot-cdrawer__msg-user rokbot-cdrawer__prose';
        renderRichText(bubble, ev.text ?? ev.content ?? ev.prompt ?? '');
        return bubble;
      }
      if (kind === 'assistant_message') {
        const wrap = doc.createElement('div');
        wrap.className = 'rokbot-cdrawer__msg-assistant';
        const eng = String(ev.engine || '').toLowerCase();
        if (eng) {
          const head = doc.createElement('div');
          head.className = 'rokbot-cdrawer__msg-head';
          const tag = doc.createElement('span');
          tag.className = 'rokbot-coding-card__engine';
          tag.setAttribute('data-engine', eng);
          tag.textContent = ENGINE_LABELS[eng] || eng;
          head.appendChild(tag);
          wrap.appendChild(head);
        }
        const prose = doc.createElement('div');
        prose.className = 'rokbot-cdrawer__prose';
        renderRichText(prose, ev.text ?? ev.content ?? '');
        wrap.appendChild(prose);
        return wrap;
      }
      if (kind === 'thought' || kind === 'tool_call') {
        const isThought = kind === 'thought';
        const textVal = String(ev.text ?? ev.content ?? '').trim();
        if (isThought && !textVal) return null;

        const details = doc.createElement('details');
        details.className = 'rokbot-cdrawer__acc';
        if (drawerState.expandedDetails.has(itemKey)) details.open = true;
        details.addEventListener('toggle', () => {
          if (details.open) drawerState.expandedDetails.add(itemKey);
          else drawerState.expandedDetails.delete(itemKey);
        });

        const summary = doc.createElement('summary');
        const toolName = isThought ? tr('思考过程', 'Thinking') : String(ev.toolName || ev.name || 'tool');
        const lower = toolName.toLowerCase();
        const iconName = isThought ? 'sparkles'
          : (/(bash|exec|shell|terminal|run)/.test(lower) ? 'terminal'
            : (/(read|view)/.test(lower) ? 'file-text'
              : (/(edit|write|patch)/.test(lower) ? 'pencil'
                : (/(grep|glob|search|find)/.test(lower) ? 'search' : 'wrench'))));

        const chev = createSvgIcon(doc, 'chevron-right', 12, 'rokbot-cdrawer__acc-chev');
        const icon = createSvgIcon(doc, iconName, 13);
        const nameEl = doc.createElement('span');
        nameEl.className = `rokbot-cdrawer__acc-name${isThought ? '' : ' mono'}`;
        nameEl.textContent = toolName;
        summary.append(chev, icon, nameEl);

        const rawPrev = isThought
          ? textVal.replace(/\s+/g, ' ').slice(0, 72)
          : String(ev.title && ev.title !== ev.name ? ev.title : (ev.input?.command || ev.input?.file_path || ev.input?.path || ev.summary || ''));
        const prevText = (!isThought && rawPrev.includes('/') && !rawPrev.includes(' '))
          ? rawPrev.split('/').slice(-2).join('/')
          : rawPrev;
        if (prevText) {
          const prevEl = doc.createElement('span');
          prevEl.className = `rokbot-cdrawer__acc-prev${isThought ? '' : ' mono'}`;
          prevEl.textContent = prevText;
          summary.appendChild(prevEl);
        }

        if (!isThought) {
          const stVal = ev.status || 'completed';
          const stEl = doc.createElement('span');
          stEl.className = 'rokbot-cdrawer__acc-st';
          stEl.setAttribute('data-status', stVal);
          const sdot = doc.createElement('span');
          sdot.className = 'rokbot-cdrawer__acc-dot';
          const stxt = doc.createElement('span');
          stxt.textContent = stVal === 'completed' ? 'done' : stVal;
          stEl.append(sdot, stxt);
          summary.appendChild(stEl);
        }

        const body = doc.createElement('div');
        body.className = 'rokbot-cdrawer__acc-body';
        const fmt = val => {
          if (val === undefined || val === null) return '';
          if (typeof val === 'string') return val;
          try { return JSON.stringify(val, null, 2); } catch { return String(val); }
        };
        if (isThought) {
          const pre = doc.createElement('pre');
          pre.className = 'rokbot-cdrawer__acc-pre mono';
          pre.textContent = textVal;
          body.appendChild(pre);
        } else {
          if (ev.input !== undefined) {
            const lbl = doc.createElement('div');
            lbl.className = 'rokbot-cdrawer__acc-lbl';
            lbl.textContent = tr('输入参数', 'Input');
            const pre = doc.createElement('pre');
            pre.className = 'rokbot-cdrawer__acc-pre mono';
            pre.textContent = fmt(ev.input);
            body.append(lbl, pre);
          }
          if (ev.output !== undefined) {
            const lbl = doc.createElement('div');
            lbl.className = 'rokbot-cdrawer__acc-lbl';
            lbl.textContent = tr('执行输出', 'Output');
            const pre = doc.createElement('pre');
            pre.className = 'rokbot-cdrawer__acc-pre mono';
            pre.textContent = fmt(ev.output);
            body.append(lbl, pre);
          }
        }
        details.append(summary, body);
        return details;
      }
      if (kind === 'file_change') {
        const row = doc.createElement('div');
        row.className = 'rokbot-cdrawer__row';
        const files = Array.isArray(ev.files) ? ev.files : (ev.path ? [{ path: ev.path }] : []);
        for (const f of files) {
          const fp = typeof f === 'string' ? f : (f.path || f.file || '');
          if (!fp) continue;
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'rokbot-cdrawer__btn is-secondary';
          btn.textContent = basename(fp);
          btn.title = fp;
          btn.addEventListener('click', () => {
            drawerState.selectedFile = fp;
            drawerState.tab = 'diff';
            void refreshDrawerData();
          });
          row.appendChild(btn);
        }
        return row;
      }
      return null;
    }

    function renderDrawerActivityTab(bodyEl) {
      const panel = doc.createElement('div');
      panel.className = 'rokbot-cdrawer__panel';

      const session = drawerState.session;
      const timelineEl = doc.createElement('div');
      timelineEl.className = 'rokbot-cdrawer__timeline';
      timelineEl.setAttribute('data-rokbot-drawer-timeline', '1');

      const events = Array.isArray(session?.timeline) ? session.timeline : [];
      if (events.length === 0) {
        const empty = doc.createElement('div');
        empty.className = 'rokbot-cdrawer__empty';
        empty.textContent = drawerState.errorMsg || tr('暂无对话事件，可在下方直接向工作区代理发送指令。', 'No timeline events yet. Send a message below.');
        timelineEl.appendChild(empty);
      } else {
        events.forEach((ev, idx) => {
          const node = renderTimelineNode(ev, idx);
          if (node) timelineEl.appendChild(node);
        });
      }
      panel.appendChild(timelineEl);

      // Pending approvals / questions dock
      const approvals = Array.isArray(session?.pendingApprovals)
        ? session.pendingApprovals
        : (session?.pendingApproval ? [session.pendingApproval] : []);
      const questions = Array.isArray(session?.pendingQuestions)
        ? session.pendingQuestions
        : (Array.isArray(session?.pendingInput?.questions) ? session.pendingInput.questions : []);

      if (approvals.length > 0 || questions.length > 0) {
        const dock = doc.createElement('div');
        dock.className = 'rokbot-cdrawer__pending';
        for (const appr of approvals) {
          const card = doc.createElement('div');
          card.className = 'rokbot-cdrawer__pending-card';
          const title = doc.createElement('div');
          title.className = 'rokbot-cdrawer__pending-title';
          title.textContent = `${tr('需要审批操作', 'Approval Required')}: ${appr.title || appr.toolName || appr.command || appr.id}`;
          card.appendChild(title);
          if (appr.detail || appr.command) {
            const pre = doc.createElement('pre');
            pre.className = 'rokbot-cdrawer__pending-pre mono';
            pre.textContent = String(appr.detail || appr.command);
            card.appendChild(pre);
          }
          const acts = doc.createElement('div');
          acts.className = 'rokbot-cdrawer__row';
          for (const [label, cls, decision] of [
            [tr('批准一次', 'Allow Once'), 'is-accent', 'allow'],
            [tr('本会话允许', 'Allow Session'), 'is-secondary', 'allow_session'],
            [tr('拒绝', 'Deny'), 'is-danger', 'deny'],
          ]) {
            const b = doc.createElement('button');
            b.type = 'button';
            b.className = `rokbot-cdrawer__btn ${cls}`;
            b.textContent = label;
            b.addEventListener('click', () => handleDrawerApprove(appr.id, decision));
            acts.appendChild(b);
          }
          card.appendChild(acts);
          dock.appendChild(card);
        }
        for (const q of questions) {
          const card = doc.createElement('div');
          card.className = 'rokbot-cdrawer__pending-card';
          const title = doc.createElement('div');
          title.className = 'rokbot-cdrawer__pending-title';
          title.textContent = String(q.question || q.prompt || q.title || '');
          card.appendChild(title);
          if (Array.isArray(q.options) && q.options.length > 0) {
            const opts = doc.createElement('div');
            opts.className = 'rokbot-cdrawer__row';
            for (const o of q.options) {
              const lbl = typeof o === 'string' ? o : (o.label || o.value || '');
              const val = typeof o === 'string' ? o : (o.value ?? o.label ?? '');
              const ob = doc.createElement('button');
              ob.type = 'button';
              ob.className = 'rokbot-cdrawer__btn is-secondary';
              ob.textContent = lbl;
              ob.addEventListener('click', () => handleDrawerApprove(null, null, { [q.id]: [String(val)] }));
              opts.appendChild(ob);
            }
            card.appendChild(opts);
          }
          const row = doc.createElement('div');
          row.className = 'rokbot-cdrawer__row';
          const inp = doc.createElement('input');
          inp.type = 'text';
          inp.className = 'rokbot-cdrawer__input';
          inp.placeholder = tr('输入回答...', 'Type your answer...');
          const sub = doc.createElement('button');
          sub.type = 'button';
          sub.className = 'rokbot-cdrawer__btn is-primary';
          sub.textContent = tr('提交', 'Submit');
          sub.addEventListener('click', () => {
            if (inp.value.trim()) void handleDrawerApprove(null, null, { [q.id]: [inp.value.trim()] });
          });
          row.append(inp, sub);
          card.appendChild(row);
          dock.appendChild(card);
        }
        panel.appendChild(dock);
      }

      // Composer
      const composer = doc.createElement('form');
      composer.className = 'rokbot-cdrawer__composer';
      if (drawerState.reviewNotes.length > 0) {
        const rq = doc.createElement('div');
        rq.className = 'rokbot-cdrawer__review-bar';
        const txt = doc.createElement('span');
        txt.textContent = tr(`将附带 ${drawerState.reviewNotes.length} 条 Diff 批注发送`, `${drawerState.reviewNotes.length} inline diff comment(s) attached`);
        const clr = doc.createElement('button');
        clr.type = 'button';
        clr.className = 'rokbot-cdrawer__link-btn';
        clr.textContent = tr('清空', 'Clear');
        clr.addEventListener('click', () => { drawerState.reviewNotes = []; renderDrawer(); });
        rq.append(txt, clr);
        composer.appendChild(rq);
      }

      const cbox = doc.createElement('div');
      cbox.className = 'rokbot-cdrawer__cbox';
      const ta = doc.createElement('textarea');
      ta.className = 'rokbot-cdrawer__textarea';
      ta.rows = 2;
      ta.placeholder = tr('向当前工作区发送指令（支持随时切换引擎接力）...', 'Instruct this coding session (switch engine anytime)...');
      ta.value = drawerState.promptDraft;
      ta.addEventListener('input', () => {
        drawerState.promptDraft = ta.value;
        ta.style.height = 'auto';
        ta.style.height = `${Math.min(150, Math.max(36, ta.scrollHeight))}px`;
      });

      const cfooter = doc.createElement('div');
      cfooter.className = 'rokbot-cdrawer__cfooter';

      const curEngine = drawerState.selectedEngine || String(session?.engine || 'claude').toLowerCase();
      const curModel = drawerState.selectedModel !== '' ? drawerState.selectedModel : (session?.model || '');
      const curMode = drawerState.selectedMode || session?.permissionMode || 'default';
      const engLabelMap = { antigravity: 'Antigravity', claude: 'Claude Code', codex: 'Codex' };
      const drawerModels = {
        antigravity: [
          { id: '', label: tr('默认模型', 'Default') },
          { id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro' },
          { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
          { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
        ],
        claude: [
          { id: '', label: tr('默认模型', 'Default') },
          { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
          { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
        ],
        codex: [
          { id: '', label: tr('默认模型', 'Default') },
          { id: 'gpt-5.4', label: 'GPT-5.4' },
          { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
        ],
      };

      const selectors = doc.createElement('div');
      selectors.className = 'rokbot-cdrawer__row';

      const engBtn = doc.createElement('button');
      engBtn.type = 'button';
      engBtn.className = 'rokbot-cdrawer__pill-btn';
      engBtn.textContent = `${engLabelMap[curEngine] || curEngine}${curModel ? ` · ${curModel}` : ''} ⌄`;
      engBtn.addEventListener('click', () => {
        drawerState.openMenu = drawerState.openMenu === 'engine' ? '' : 'engine';
        renderDrawer();
      });

      const modeBtn = doc.createElement('button');
      modeBtn.type = 'button';
      modeBtn.className = 'rokbot-cdrawer__pill-btn';
      modeBtn.textContent = `${curMode} ⌄`;
      modeBtn.addEventListener('click', () => {
        drawerState.openMenu = drawerState.openMenu === 'mode' ? '' : 'mode';
        renderDrawer();
      });
      selectors.append(engBtn, modeBtn);

      if (drawerState.openMenu === 'engine') {
        const pop = doc.createElement('div');
        pop.className = 'rokbot-cdrawer__popover';
        for (const [val, label] of [['antigravity', 'Antigravity'], ['claude', 'Claude Code'], ['codex', 'Codex']]) {
          const opt = doc.createElement('button');
          opt.type = 'button';
          opt.className = `rokbot-cdrawer__pop-opt${curEngine === val ? ' is-active' : ''}`;
          opt.textContent = `${tr('引擎', 'Engine')}: ${label}`;
          opt.addEventListener('click', () => {
            drawerState.selectedEngine = val;
            drawerState.selectedModel = '';
            drawerState.openMenu = '';
            renderDrawer();
          });
          pop.appendChild(opt);
        }
        for (const m of drawerModels[curEngine] || drawerModels.antigravity) {
          const opt = doc.createElement('button');
          opt.type = 'button';
          opt.className = `rokbot-cdrawer__pop-opt${curModel === m.id ? ' is-active' : ''}`;
          opt.textContent = `${tr('模型', 'Model')}: ${m.label}`;
          opt.addEventListener('click', () => {
            drawerState.selectedEngine = curEngine;
            drawerState.selectedModel = m.id;
            drawerState.openMenu = '';
            renderDrawer();
          });
          pop.appendChild(opt);
        }
        cfooter.appendChild(pop);
      } else if (drawerState.openMenu === 'mode') {
        const pop = doc.createElement('div');
        pop.className = 'rokbot-cdrawer__popover';
        for (const mode of ['default', 'acceptEdits', 'plan']) {
          const opt = doc.createElement('button');
          opt.type = 'button';
          opt.className = `rokbot-cdrawer__pop-opt${curMode === mode ? ' is-active' : ''}`;
          opt.textContent = mode;
          opt.addEventListener('click', () => {
            drawerState.selectedMode = mode;
            drawerState.openMenu = '';
            renderDrawer();
          });
          pop.appendChild(opt);
        }
        cfooter.appendChild(pop);
      }

      const acts = doc.createElement('div');
      acts.className = 'rokbot-cdrawer__row';
      const active = ['starting', 'running', 'needs_approval', 'needs_input'].includes(session?.status);
      if (active) {
        const btnStop = doc.createElement('button');
        btnStop.type = 'button';
        btnStop.className = 'rokbot-cdrawer__btn is-danger';
        btnStop.textContent = tr('停止', 'Stop');
        btnStop.addEventListener('click', () => void runCmd('sessions.cancel', { sessionId: drawerState.sessionId }).then(() => refreshDrawerData()));
        acts.appendChild(btnStop);
      }
      const btnSend = doc.createElement('button');
      btnSend.type = 'submit';
      btnSend.className = 'rokbot-cdrawer__btn is-primary';
      btnSend.textContent = tr('发送', 'Send');
      acts.appendChild(btnSend);

      ta.addEventListener('keydown', ev => {
        const mod = isMac ? ev.metaKey : ev.ctrlKey;
        if ((mod || ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
          ev.preventDefault();
          void handleDrawerSendPrompt(curEngine, curMode, curModel);
        }
      });
      composer.addEventListener('submit', ev => {
        ev.preventDefault();
        void handleDrawerSendPrompt(curEngine, curMode, curModel);
      });

      cfooter.append(selectors, acts);
      cbox.append(ta, cfooter);
      composer.appendChild(cbox);
      panel.appendChild(composer);
      bodyEl.appendChild(panel);
    }

    function renderDrawerDiffTab(bodyEl) {
      const panel = doc.createElement('div');
      panel.className = 'rokbot-cdrawer__panel';

      const diffData = drawerState.diffData || {};
      const files = Array.isArray(diffData.files) ? diffData.files : [];

      const toolbar = doc.createElement('div');
      toolbar.className = 'rokbot-cdrawer__toolbar';
      const seg = doc.createElement('div');
      seg.className = 'rokbot-cdrawer__seg';
      for (const [val, label] of [
        ['all', `${tr('全部', 'All')} (${files.length})`],
        ['staged', tr('已暂存', 'Staged')],
        ['unstaged', tr('未暂存', 'Unstaged')],
      ]) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.className = `rokbot-cdrawer__seg-btn${drawerState.diffFilter === val ? ' is-active' : ''}`;
        b.textContent = label;
        b.addEventListener('click', () => { drawerState.diffFilter = val; renderDrawer(); });
        seg.appendChild(b);
      }

      const rightActs = doc.createElement('div');
      rightActs.className = 'rokbot-cdrawer__row';
      if (files.length > 0 && diffData.isGit !== false) {
        const stageAll = doc.createElement('button');
        stageAll.type = 'button';
        stageAll.className = 'rokbot-cdrawer__btn is-secondary';
        stageAll.textContent = tr('全部暂存', 'Stage All');
        stageAll.addEventListener('click', () => handleDrawerGit('git.stage', {}));
        rightActs.appendChild(stageAll);
      }
      const refBtn = doc.createElement('button');
      refBtn.type = 'button';
      refBtn.className = 'rokbot-cdrawer__btn is-secondary';
      refBtn.textContent = tr('刷新', 'Refresh');
      refBtn.addEventListener('click', () => void refreshDrawerData());
      rightActs.appendChild(refBtn);
      toolbar.append(seg, rightActs);
      panel.appendChild(toolbar);

      if (drawerState.reviewNotes.length > 0) {
        const banner = doc.createElement('div');
        banner.className = 'rokbot-cdrawer__review-bar';
        banner.style.margin = '6px 10px 0';
        const txt = doc.createElement('span');
        txt.textContent = tr(`已有 ${drawerState.reviewNotes.length} 条行级批注待发送`, `${drawerState.reviewNotes.length} inline review note(s)`);
        const sendBtn = doc.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'rokbot-cdrawer__btn is-accent';
        sendBtn.textContent = tr('发送给代理', 'Send to Agent');
        sendBtn.addEventListener('click', async () => {
          drawerState.tab = 'activity';
          await handleDrawerSendPrompt();
        });
        banner.append(txt, sendBtn);
        panel.appendChild(banner);
      }

      const visibleFiles = files.filter(f => {
        if (drawerState.diffFilter === 'staged') return Boolean(f.staged);
        if (drawerState.diffFilter === 'unstaged') return f.unstaged !== false;
        return true;
      });

      if (visibleFiles.length > 0) {
        const flist = doc.createElement('div');
        flist.className = 'rokbot-cdrawer__diff-files';
        for (const f of visibleFiles) {
          const row = doc.createElement('div');
          row.className = `rokbot-cdrawer__file-row${drawerState.selectedFile === f.path ? ' is-active' : ''}`;
          const fbtn = doc.createElement('button');
          fbtn.type = 'button';
          fbtn.className = 'rokbot-cdrawer__file-btn';
          fbtn.addEventListener('click', () => {
            drawerState.selectedFile = drawerState.selectedFile === f.path ? null : f.path;
            renderDrawer();
          });
          const p = doc.createElement('span');
          p.className = 'rokbot-cdrawer__file-path mono';
          p.textContent = `${f.status || 'M'} ${f.path}`;
          fbtn.appendChild(p);
          row.appendChild(fbtn);

          const acts = doc.createElement('div');
          acts.className = 'rokbot-cdrawer__row';
          if (f.staged) {
            const bu = doc.createElement('button');
            bu.type = 'button';
            bu.className = 'rokbot-cdrawer__icon-btn';
            bu.title = tr('取消暂存', 'Unstage');
            bu.appendChild(createSvgIcon(doc, 'minus', 12));
            bu.addEventListener('click', ev => { ev.stopPropagation(); void handleDrawerGit('git.unstage', { paths: [f.path] }); });
            acts.appendChild(bu);
          }
          if (f.unstaged !== false) {
            const bs = doc.createElement('button');
            bs.type = 'button';
            bs.className = 'rokbot-cdrawer__icon-btn';
            bs.title = tr('暂存', 'Stage');
            bs.appendChild(createSvgIcon(doc, 'plus', 12));
            bs.addEventListener('click', ev => { ev.stopPropagation(); void handleDrawerGit('git.stage', { paths: [f.path] }); });
            acts.appendChild(bs);
          }
          const bd = doc.createElement('button');
          bd.type = 'button';
          bd.className = 'rokbot-cdrawer__icon-btn';
          bd.title = drawerState.confirmDiscardFile === f.path ? tr('再次点击确认还原', 'Click again to discard') : tr('还原修改', 'Discard');
          bd.appendChild(createSvgIcon(doc, drawerState.confirmDiscardFile === f.path ? 'alert' : 'rotate-ccw', 12));
          bd.addEventListener('click', ev => { ev.stopPropagation(); void handleDrawerGit('git.discard', { filePath: f.path }); });
          acts.appendChild(bd);
          row.appendChild(acts);
          flist.appendChild(row);
        }
        panel.appendChild(flist);
      }

      const view = doc.createElement('div');
      view.className = 'rokbot-cdrawer__diff-view';
      const filesToRender = drawerState.selectedFile
        ? visibleFiles.filter(f => f.path === drawerState.selectedFile)
        : visibleFiles;

      if (filesToRender.length === 0) {
        const empty = doc.createElement('div');
        empty.className = 'rokbot-cdrawer__empty';
        empty.textContent = diffData.isGit === false
          ? tr('当前目录不是 Git 仓库。', 'Directory is not a Git repository.')
          : tr('工作区干净，暂无未提交变更。', 'Working tree clean.');
        view.appendChild(empty);
      } else {
        for (const fObj of filesToRender) {
          const card = doc.createElement('div');
          card.className = 'rokbot-cdrawer__diff-card';
          const chead = doc.createElement('div');
          chead.className = 'rokbot-cdrawer__diff-head';
          const name = doc.createElement('span');
          name.className = 'mono';
          name.textContent = fObj.path;
          const st = doc.createElement('span');
          st.className = 'mono';
          st.textContent = `+${fObj.additions ?? 0} -${fObj.deletions ?? 0}`;
          chead.append(name, st);
          card.appendChild(chead);

          const scroller = doc.createElement('div');
          scroller.className = 'rokbot-cdrawer__diff-scroll';
          const table = doc.createElement('table');
          table.className = 'rokbot-cdrawer__diff-table';

          for (const rowData of parseDiffRows(fObj.diff || '')) {
            if (rowData.kind === 'meta' || rowData.kind === 'hunk') {
              const trEl = doc.createElement('tr');
              trEl.className = `rokbot-cdrawer__diff-tr is-${rowData.kind}`;
              const td = doc.createElement('td');
              td.colSpan = 4;
              td.className = 'rokbot-cdrawer__code-cell mono';
              td.textContent = rowData.text;
              trEl.appendChild(td);
              table.appendChild(trEl);
              continue;
            }
            const trEl = doc.createElement('tr');
            trEl.className = `rokbot-cdrawer__diff-tr is-${rowData.kind}`;

            const tdAct = doc.createElement('td');
            tdAct.className = 'rokbot-cdrawer__act-cell';
            const addBtn = doc.createElement('button');
            addBtn.type = 'button';
            addBtn.className = 'rokbot-cdrawer__cmt-btn';
            addBtn.title = tr('添加行级批注', 'Add line comment');
            addBtn.textContent = '+';
            addBtn.addEventListener('click', () => {
              table.querySelector('.rokbot-cdrawer__cmt-editor')?.remove?.();
              const edTr = doc.createElement('tr');
              edTr.className = 'rokbot-cdrawer__cmt-editor';
              const edTd = doc.createElement('td');
              edTd.colSpan = 4;
              const edBox = doc.createElement('div');
              edBox.className = 'rokbot-cdrawer__cmt-box';
              const edTa = doc.createElement('textarea');
              edTa.className = 'rokbot-cdrawer__input';
              edTa.style.height = '54px';
              edTa.placeholder = tr('输入行级评审意见...', 'Add line comment...');
              const edActs = doc.createElement('div');
              edActs.className = 'rokbot-cdrawer__row';
              const bCan = doc.createElement('button');
              bCan.type = 'button';
              bCan.className = 'rokbot-cdrawer__btn is-ghost';
              bCan.textContent = tr('取消', 'Cancel');
              bCan.addEventListener('click', () => edTr.remove());
              const bSav = doc.createElement('button');
              bSav.type = 'button';
              bSav.className = 'rokbot-cdrawer__btn is-primary';
              bSav.textContent = tr('保存批注', 'Save Note');
              bSav.addEventListener('click', () => {
                const txt = edTa.value.trim();
                if (!txt) return;
                drawerState.reviewNotes.push({
                  id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  path: fObj.path,
                  oldLine: rowData.oldLine,
                  newLine: rowData.newLine,
                  lineText: rowData.text,
                  text: txt,
                });
                renderDrawer();
              });
              edActs.append(bCan, bSav);
              edBox.append(edTa, edActs);
              edTd.appendChild(edBox);
              edTr.appendChild(edTd);
              trEl.after(edTr);
              edTa.focus?.();
            });
            tdAct.appendChild(addBtn);

            const tdOld = doc.createElement('td');
            tdOld.className = 'rokbot-cdrawer__ln mono';
            tdOld.textContent = rowData.oldLine ?? '';
            const tdNew = doc.createElement('td');
            tdNew.className = 'rokbot-cdrawer__ln mono';
            tdNew.textContent = rowData.newLine ?? '';
            const tdCode = doc.createElement('td');
            tdCode.className = 'rokbot-cdrawer__code-cell mono';
            tdCode.textContent = `${rowData.sign}${rowData.text}`;
            trEl.append(tdAct, tdOld, tdNew, tdCode);
            table.appendChild(trEl);

            for (const note of drawerState.reviewNotes) {
              if (note.path === fObj.path && note.newLine === rowData.newLine && note.oldLine === rowData.oldLine) {
                const nTr = doc.createElement('tr');
                nTr.className = 'rokbot-cdrawer__cmt-row';
                const nTd = doc.createElement('td');
                nTd.colSpan = 4;
                const cardN = doc.createElement('div');
                cardN.className = 'rokbot-cdrawer__cmt-card';
                const nt = doc.createElement('span');
                nt.textContent = note.text;
                const delN = doc.createElement('button');
                delN.type = 'button';
                delN.className = 'rokbot-cdrawer__link-btn';
                delN.textContent = tr('删除', 'Remove');
                delN.addEventListener('click', () => {
                  drawerState.reviewNotes = drawerState.reviewNotes.filter(x => x.id !== note.id);
                  renderDrawer();
                });
                cardN.append(nt, delN);
                nTd.appendChild(cardN);
                nTr.appendChild(nTd);
                table.appendChild(nTr);
              }
            }
          }
          scroller.appendChild(table);
          card.appendChild(scroller);
          view.appendChild(card);
        }
      }
      panel.appendChild(view);

      if (diffData.isGit !== false) {
        const footer = doc.createElement('div');
        footer.className = 'rokbot-cdrawer__footer';
        const row = doc.createElement('div');
        row.className = 'rokbot-cdrawer__row';
        const cmsg = doc.createElement('input');
        cmsg.type = 'text';
        cmsg.className = 'rokbot-cdrawer__input';
        cmsg.placeholder = tr('Commit 提交说明...', 'Commit message...');
        const bCommit = doc.createElement('button');
        bCommit.type = 'button';
        bCommit.className = 'rokbot-cdrawer__btn is-primary';
        bCommit.textContent = drawerState.commitBusy ? '...' : tr('提交', 'Commit');
        bCommit.disabled = drawerState.commitBusy;
        bCommit.addEventListener('click', () => {
          if (cmsg.value.trim()) void handleDrawerGit('git.commit', { message: cmsg.value.trim(), stageAll: true });
        });
        const bPush = doc.createElement('button');
        bPush.type = 'button';
        bPush.className = 'rokbot-cdrawer__btn is-secondary';
        bPush.textContent = tr('推送', 'Push');
        bPush.disabled = drawerState.commitBusy;
        bPush.addEventListener('click', () => handleDrawerGit('git.push', {}));
        row.append(cmsg, bCommit, bPush);
        footer.appendChild(row);
        panel.appendChild(footer);
      }

      bodyEl.appendChild(panel);
    }

    function renderDrawerTerminalTab(bodyEl) {
      const panel = doc.createElement('div');
      panel.className = 'rokbot-cdrawer__panel';

      const tState = drawerState.termState || { running: false, entries: [], history: [] };
      const running = Boolean(tState.running);

      const toolbar = doc.createElement('div');
      toolbar.className = 'rokbot-cdrawer__toolbar';
      const presets = doc.createElement('div');
      presets.className = 'rokbot-cdrawer__row';
      for (const cmdStr of QUICK_COMMANDS) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'rokbot-cdrawer__btn is-secondary mono';
        btn.textContent = cmdStr;
        btn.disabled = running;
        btn.addEventListener('click', () => handleDrawerTerminal('terminal.exec', { command: cmdStr }));
        presets.appendChild(btn);
      }
      const racts = doc.createElement('div');
      racts.className = 'rokbot-cdrawer__row';
      if (running) {
        const bStop = doc.createElement('button');
        bStop.type = 'button';
        bStop.className = 'rokbot-cdrawer__btn is-danger';
        bStop.textContent = tr('中断', 'Stop');
        bStop.addEventListener('click', () => handleDrawerTerminal('terminal.kill'));
        racts.appendChild(bStop);
      }
      const bClear = doc.createElement('button');
      bClear.type = 'button';
      bClear.className = 'rokbot-cdrawer__btn is-ghost';
      bClear.textContent = tr('清空', 'Clear');
      bClear.addEventListener('click', () => handleDrawerTerminal('terminal.clear'));
      racts.appendChild(bClear);
      toolbar.append(presets, racts);
      panel.appendChild(toolbar);

      const consoleEl = doc.createElement('div');
      consoleEl.className = 'rokbot-cdrawer__term-console mono';
      const entries = Array.isArray(tState.entries) ? tState.entries : [];
      if (entries.length === 0) {
        const hint = doc.createElement('div');
        hint.style.color = 'var(--rc-term-dim)';
        hint.textContent = `${tr('Worktree 终端就绪', 'Worktree Shell ready')}: ${drawerState.session?.cwd || ''}`;
        consoleEl.appendChild(hint);
      } else {
        for (const item of entries) {
          if (item.kind === 'command') {
            const line = doc.createElement('div');
            line.className = 'rokbot-cdrawer__term-cmd';
            const pr = doc.createElement('span');
            pr.className = 'rokbot-cdrawer__term-prompt';
            pr.textContent = '$';
            const tx = doc.createElement('span');
            tx.textContent = item.text || '';
            line.append(pr, tx);
            consoleEl.appendChild(line);
          } else {
            const chunk = doc.createElement('div');
            chunk.className = `rokbot-cdrawer__term-chunk${item.kind === 'stderr' ? ' is-stderr' : ''}`;
            appendAnsiSpan(chunk, item.text || '');
            consoleEl.appendChild(chunk);
          }
        }
      }
      panel.appendChild(consoleEl);

      const form = doc.createElement('form');
      form.className = 'rokbot-cdrawer__term-input-row';
      const sig = doc.createElement('span');
      sig.className = 'rokbot-cdrawer__term-prompt mono';
      sig.textContent = running ? '*' : '$';
      const inp = doc.createElement('input');
      inp.type = 'text';
      inp.className = 'rokbot-cdrawer__term-input mono';
      inp.placeholder = tr('输入命令，Enter 执行...', 'Run command in worktree...');
      inp.value = drawerState.termDraft;
      let histIdx = (tState.history || []).length;
      inp.addEventListener('input', () => { drawerState.termDraft = inp.value; });
      inp.addEventListener('keydown', ev => {
        const hist = tState.history || [];
        if (ev.key === 'ArrowUp' && hist.length > 0) {
          ev.preventDefault();
          histIdx = Math.max(0, histIdx - 1);
          inp.value = hist[histIdx] || '';
          drawerState.termDraft = inp.value;
        } else if (ev.key === 'ArrowDown' && hist.length > 0) {
          ev.preventDefault();
          histIdx = Math.min(hist.length, histIdx + 1);
          inp.value = histIdx >= hist.length ? '' : (hist[histIdx] || '');
          drawerState.termDraft = inp.value;
        }
      });
      const bRun = doc.createElement('button');
      bRun.type = 'submit';
      bRun.className = 'rokbot-cdrawer__btn is-primary';
      bRun.textContent = tr('执行', 'Run');
      bRun.disabled = running;
      form.addEventListener('submit', ev => {
        ev.preventDefault();
        const cmd = inp.value.trim();
        if (!cmd || running) return;
        drawerState.termDraft = '';
        void handleDrawerTerminal('terminal.exec', { command: cmd });
      });
      form.append(sig, inp, bRun);
      panel.appendChild(form);
      bodyEl.appendChild(panel);
    }

    function ensureDrawerRoot() {
      if (drawerState.backdropEl) return drawerState.backdropEl;
      ensureStyle(doc);
      const backdrop = doc.createElement('div');
      backdrop.className = 'rokbot-cdrawer-backdrop';
      backdrop.setAttribute(DRAWER_ATTR, '1');
      backdrop.setAttribute(THEME_ATTR, currentTheme);
      backdrop.addEventListener('click', ev => {
        if (ev?.target === backdrop) closeDrawer();
      });

      const panel = doc.createElement('div');
      panel.className = 'rokbot-cdrawer';
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      panel.setAttribute('tabindex', '-1');
      panel.addEventListener('keydown', ev => {
        if (ev?.key === 'Escape') {
          ev?.preventDefault?.();
          ev?.stopPropagation?.();
          closeDrawer();
        }
      });

      backdrop.appendChild(panel);
      doc.body?.appendChild?.(backdrop);
      drawerState.backdropEl = backdrop;
      drawerState.panelEl = panel;
      return backdrop;
    }

    function renderDrawer() {
      if (!drawerState.open) return;
      ensureDrawerRoot();
      const backdrop = drawerState.backdropEl;
      const panel = drawerState.panelEl;
      if (!backdrop || !panel) return;
      backdrop.hidden = false;
      backdrop.setAttribute(THEME_ATTR, currentTheme);
      panel.className = `rokbot-cdrawer${drawerState.wide ? ' is-wide' : ''}`;
      panel.replaceChildren();

      const handle = doc.createElement('div');
      handle.className = 'rokbot-cdrawer__handle';
      handle.setAttribute('aria-hidden', 'true');
      panel.appendChild(handle);

      const sess = drawerState.session;
      const engKey = String(sess?.engine || '').toLowerCase();
      const stInfo = formatStatus(sess?.status || '', zhNow());
      const diffCount = Array.isArray(drawerState.diffData?.files) ? drawerState.diffData.files.length : 0;

      // Header
      const header = doc.createElement('div');
      header.className = 'rokbot-cdrawer__header';

      const headTop = doc.createElement('div');
      headTop.className = 'rokbot-cdrawer__head-top';

      const titleWrap = doc.createElement('div');
      titleWrap.className = 'rokbot-cdrawer__title-wrap';
      const dot = doc.createElement('span');
      dot.className = 'rokbot-coding-card__dot';
      dot.setAttribute('data-tone', stInfo.tone);
      const titleEl = doc.createElement('span');
      titleEl.className = 'rokbot-cdrawer__title';
      titleEl.textContent = sess?.title || tr(`编码会话 ${drawerState.sessionId.slice(0, 8)}`, `Coding Session ${drawerState.sessionId.slice(0, 8)}`);
      titleWrap.append(dot, titleEl);

      const headActs = doc.createElement('div');
      headActs.className = 'rokbot-cdrawer__head-actions';

      const bRefresh = doc.createElement('button');
      bRefresh.type = 'button';
      bRefresh.className = 'rokbot-cdrawer__icon-btn';
      bRefresh.title = tr('刷新会话', 'Refresh');
      bRefresh.setAttribute('aria-label', tr('刷新会话', 'Refresh'));
      bRefresh.appendChild(createSvgIcon(doc, 'refresh', 14));
      bRefresh.addEventListener('click', () => void refreshDrawerData());

      const bWide = doc.createElement('button');
      bWide.type = 'button';
      bWide.className = 'rokbot-cdrawer__icon-btn rokbot-cdrawer__wide-btn';
      bWide.title = tr('切换宽窄视图', 'Toggle Wide Panel');
      bWide.setAttribute('aria-label', tr('切换宽窄视图', 'Toggle Wide Panel'));
      bWide.appendChild(createSvgIcon(doc, 'expand', 13));
      bWide.addEventListener('click', () => { drawerState.wide = !drawerState.wide; renderDrawer(); });

      const bPopout = doc.createElement('button');
      bPopout.type = 'button';
      bPopout.className = 'rokbot-cdrawer__icon-btn';
      bPopout.title = tr('在独立工作台窗口打开', 'Open Full Workbench');
      bPopout.setAttribute('aria-label', tr('在独立工作台窗口打开', 'Open Full Workbench'));
      bPopout.appendChild(createSvgIcon(doc, 'external', 13));
      bPopout.addEventListener('click', () => {
        void openWorkbench({ sessionId: drawerState.sessionId, machineId: drawerState.machineId });
      });

      const bClose = doc.createElement('button');
      bClose.type = 'button';
      bClose.className = 'rokbot-cdrawer__icon-btn';
      bClose.title = tr('关闭抽屉 (Esc)', 'Close (Esc)');
      bClose.setAttribute('aria-label', tr('关闭', 'Close'));
      bClose.appendChild(createSvgIcon(doc, 'close', 14));
      bClose.addEventListener('click', () => closeDrawer());

      headActs.append(bRefresh, bWide, bPopout, bClose);
      headTop.append(titleWrap, headActs);
      header.appendChild(headTop);

      const headMeta = doc.createElement('div');
      headMeta.className = 'rokbot-cdrawer__head-meta';
      if (sess?.worktreeBranch) {
        const br = doc.createElement('span');
        br.className = 'rokbot-coding-card__chip is-branch';
        br.append(createSvgIcon(doc, 'git-branch', 11));
        const brt = doc.createElement('span');
        brt.textContent = sess.worktreeBranch;
        br.appendChild(brt);
        headMeta.appendChild(br);
      }
      if (engKey) {
        const eng = doc.createElement('span');
        eng.className = 'rokbot-coding-card__engine';
        eng.setAttribute('data-engine', engKey);
        eng.textContent = ENGINE_LABELS[engKey] || engKey;
        headMeta.appendChild(eng);
      }
      const stBadge = doc.createElement('span');
      stBadge.className = 'rokbot-coding-card__status';
      stBadge.setAttribute('data-tone', stInfo.tone);
      stBadge.textContent = stInfo.label;
      headMeta.appendChild(stBadge);

      const ws = readableWorkspaceLabel(sess);
      if (ws) {
        const wsEl = doc.createElement('span');
        wsEl.className = 'rokbot-coding-card__chip';
        wsEl.textContent = ws;
        wsEl.title = sess?.cwd || ws;
        headMeta.appendChild(wsEl);
      }
      header.appendChild(headMeta);
      panel.appendChild(header);

      // Sub-tabs
      const tabsBar = doc.createElement('div');
      tabsBar.className = 'rokbot-cdrawer__tabs';
      const tabList = doc.createElement('div');
      tabList.className = 'rokbot-cdrawer__tab-list';
      for (const [id, label, badge] of [
        ['activity', tr('对话', 'Activity'), null],
        ['diff', tr('变更', 'Changes'), diffCount],
        ['terminal', tr('终端', 'Terminal'), null],
      ]) {
        const tb = doc.createElement('button');
        tb.type = 'button';
        tb.className = `rokbot-cdrawer__tab${drawerState.tab === id ? ' is-active' : ''}`;
        tb.setAttribute('data-drawer-tab', id);
        const lspan = doc.createElement('span');
        lspan.textContent = label;
        tb.appendChild(lspan);
        if (badge !== null) {
          const bspan = doc.createElement('span');
          bspan.className = 'rokbot-cdrawer__count';
          bspan.textContent = String(badge);
          tb.appendChild(bspan);
        }
        tb.addEventListener('click', () => {
          drawerState.tab = id;
          renderDrawer();
          void refreshDrawerData({ quiet: true });
        });
        tabList.appendChild(tb);
      }
      tabsBar.appendChild(tabList);
      panel.appendChild(tabsBar);

      const bodyEl = doc.createElement('div');
      bodyEl.className = 'rokbot-cdrawer__body';
      if (drawerState.tab === 'diff') renderDrawerDiffTab(bodyEl);
      else if (drawerState.tab === 'terminal') renderDrawerTerminalTab(bodyEl);
      else renderDrawerActivityTab(bodyEl);
      panel.appendChild(bodyEl);
    }

    async function openDrawer(opts = {}) {
      if (!opts?.sessionId) {
        return openWorkbench(opts);
      }
      drawerState.open = true;
      drawerState.sessionId = opts.sessionId;
      drawerState.machineId = opts.machineId || '';
      drawerState.tab = opts.tab || 'activity';
      drawerState.errorMsg = '';
      drawerState.confirmDiscardFile = null;
      const cacheKey = `${drawerState.machineId || 'local'}:${drawerState.sessionId}`;
      const cached = sessionCache.get(cacheKey)?.data || null;
      if (cached) drawerState.session = cached;
      renderDrawer();
      await refreshDrawerData();
      scheduleDrawerPoll();
    }

    function closeDrawer() {
      drawerState.open = false;
      if (drawerState.pollTimer) {
        clearTimeout(drawerState.pollTimer);
        drawerState.pollTimer = null;
      }
      if (drawerState.backdropEl) {
        drawerState.backdropEl.hidden = true;
      }
    }

    function directChildTray(row) {
      for (const child of row?.children || []) {
        if (child.getAttribute?.(TRAY_ATTR) === '1') return child;
      }
      return null;
    }

    function syncChatCards() {
      if (destroyed || typeof doc.querySelectorAll !== 'function') return;
      ensureStyle(doc);
      applyThemeToElements();

      const origin = baseOrigin();
      const byRow = new Map();
      const seenKeysPerRow = new Map();

      for (const anchor of doc.querySelectorAll('a[href]')) {
        if (anchor.closest?.(SKIP_CHAT_CONTAINER)) continue;
        const parsed = parseCodingWorkbenchUrl(anchor.getAttribute?.('href') || anchor.href, origin);
        if (!parsed) continue;

        if (anchor.getAttribute?.(LINK_ATTR) !== '1') {
          anchor.setAttribute?.(LINK_ATTR, '1');
          anchor.addEventListener?.('click', ev => {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            handleCardActivate(parsed);
          });
        }

        const row = anchor.closest?.('.sand-transcript-row, [data-message-id], [data-speaker]')
          || anchor.closest?.('p, li')?.parentElement
          || anchor.parentElement;
        if (!row || typeof row.appendChild !== 'function') continue;

        const cardKey = `${parsed.machineId || 'local'}:${parsed.sessionId || parsed.href}`;
        let seen = seenKeysPerRow.get(row);
        if (!seen) {
          seen = new Set();
          seenKeysPerRow.set(row, seen);
          byRow.set(row, []);
        }
        if (seen.has(cardKey)) continue;
        seen.add(cardKey);
        byRow.get(row).push({ cardKey, parsed });
      }

      for (const existingTray of doc.querySelectorAll(`[${TRAY_ATTR}="1"]`)) {
        const parent = existingTray.parentElement || existingTray.parentNode;
        if (!parent || !byRow.has(parent)) {
          existingTray.remove?.();
        }
      }

      for (const [row, entries] of byRow.entries()) {
        let tray = directChildTray(row);
        if (!tray) {
          tray = doc.createElement('div');
          tray.className = 'rokbot-coding-cards';
          tray.setAttribute(TRAY_ATTR, '1');
          tray.setAttribute(THEME_ATTR, currentTheme);
          row.appendChild(tray);
        } else {
          tray.setAttribute(THEME_ATTR, currentTheme);
        }

        const existingCards = new Map();
        for (const child of tray.children || []) {
          const k = child.getAttribute?.(CARD_KEY_ATTR);
          if (k) existingCards.set(k, child);
        }

        const wantKeys = new Set(entries.map(e => e.cardKey));
        for (const [k, cardEl] of existingCards.entries()) {
          if (!wantKeys.has(k)) cardEl.remove?.();
        }

        for (const { cardKey, parsed } of entries) {
          const cachedData = sessionCache.get(cardKey)?.data || null;
          let card = existingCards.get(cardKey);
          if (card) {
            populateCard(card, parsed, cachedData);
          } else {
            card = buildCardElement(cardKey, parsed, cachedData);
          tray.appendChild(card);
          }
          hydrateSession(cardKey, parsed);
        }
      }
      syncAllComposerMentionStrips();
      syncTranscriptPluginLinks();
    }

    function sync() {
      scheduledScan = false;
      if (destroyed || syncing) return;
      syncing = true;
      try {
        syncChatCards();
      } finally {
        observer?.takeRecords?.();
        syncing = false;
      }
    }

    function scheduleSync() {
      if (scheduledScan || destroyed) return;
      scheduledScan = true;
      const raf = win?.requestAnimationFrame || globalThis.requestAnimationFrame;
      if (typeof raf === 'function') raf(sync);
      else setTimeout(sync, 16);
    }

    function normalizePluginItems(snapshot) {
      const seen = new Set();
      const out = [];
      const addList = (list, machineId) => {
        if (!Array.isArray(list)) return;
        for (const p of list) {
          if (!p || typeof p !== 'object' || !p.id || p.enabled === false) continue;
          const id = String(p.id).trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          out.push({
            id,
            name: p.name ?? id,
            description: p.description ?? '',
            version: p.version || '',
            author: p.author || '',
            category: p.category || '',
            icon: p.icon || '',
            hasUi: Boolean(p.ui || p.hasUi || id === 'coding-agents'),
            machineId: machineId || '',
          });
        }
      };
      if (Array.isArray(snapshot?.machines)) {
        for (const m of snapshot.machines) addList(m?.plugins, m?.machineId || '');
      }
      if (Array.isArray(snapshot?.plugins)) {
        addList(snapshot.plugins, snapshot.machineId || '');
      }
      return out.sort((a, b) => {
        if (a.id === 'coding-agents') return -1;
        if (b.id === 'coding-agents') return 1;
        if (a.id === 'cua-driver') return -1;
        if (b.id === 'cua-driver') return 1;
        return a.id.localeCompare(b.id);
      });
    }

    function pluginDisplayTitle(item) {
      const zh = zhNow();
      if (item.id === 'coding-agents') return zh ? '编码工作台' : 'Coding Workbench';
      if (item.id === 'cua-driver') return zh ? '桌面自动化' : 'Computer Use';
      if (item.name && typeof item.name === 'object') {
        return (zh ? (item.name.zh || item.name.en) : (item.name.en || item.name.zh)) || item.id;
      }
      return String(item.name || item.id);
    }

    function pluginDisplaySub(item) {
      const zh = zhNow();
      if (item.id === 'coding-agents') return zh ? '引用并派发本地代码任务' : 'Reference & run local coding tasks';
      if (item.id === 'cua-driver') return zh ? '引用桌面 GUI 操控能力' : 'Reference desktop GUI automation';
      if (item.description && typeof item.description === 'object') {
        return (zh ? (item.description.zh || item.description.en) : (item.description.en || item.description.zh)) || item.id;
      }
      return String(item.description || item.id);
    }

    function isNodeInside(rootNode, targetNode) {
      let cur = targetNode;
      while (cur) {
        if (cur === rootNode) return true;
        cur = cur.parentNode || cur.parentElement || null;
      }
      return false;
    }

    function findComposerInput(anchorBtn) {
      const form = anchorBtn?.closest?.('.sand-prompt-form') ?? doc.querySelector?.('.sand-prompt-form') ?? null;
      if (!form) return null;
      return form.querySelector?.('textarea')
        ?? form.querySelector?.('[contenteditable="true"]')
        ?? form.querySelector?.('[role="textbox"]')
        ?? null;
    }

    function getComposerText(input) {
      if (!input) return '';
      if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
        return String(input.value ?? '');
      }
      return String(input.textContent ?? '');
    }

    function setComposerText(input, next, caretPos = next.length) {
      if (!input) return;
      const safeCaret = Math.max(0, Math.min(next.length, Number.isFinite(caretPos) ? caretPos : next.length));
      if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
        const proto = input.tagName === 'TEXTAREA' ? win?.HTMLTextAreaElement?.prototype : win?.HTMLInputElement?.prototype;
        const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
        if (setter) setter.call(input, next);
        else input.value = next;
        try { input.focus?.(); } catch {}
        try { input.setSelectionRange?.(safeCaret, safeCaret); } catch {}
      } else {
        input.textContent = next;
      }
      const EvCtor = win?.Event || globalThis.Event;
      if (typeof EvCtor === 'function') input.dispatchEvent?.(new EvCtor('input', { bubbles: true }));
      else input.dispatchEvent?.({ type: 'input', bubbles: true });
    }

    function escapeRegExp(s) {
      return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function removePluginMentionFromComposer(item, explicitInput = null) {
      const input = explicitInput || findComposerInput(null);
      mentionedPlugins.delete(item.id);
      if (input) {
        const prev = getComposerText(input);
        const title = pluginDisplayTitle(item);
        const re = new RegExp(`(^|\\s)@${escapeRegExp(title)}(?=\\s|$)`, 'g');
        const cleaned = prev.replace(re, '$1').replace(/  +/g, ' ').replace(/^\s+/, '');
        if (cleaned !== prev) setComposerText(input, cleaned);
        syncComposerMentionStrip(null, input);
      } else {
        syncAllComposerMentionStrips();
      }
    }

    function closePluginDetailCard() {
      if (detailCardEl) {
        detailCardEl.remove?.();
        detailCardEl = null;
      }
    }

    function openPluginDetailCard(item, anchorEl, opts = {}) {
      if (!item || destroyed) return;
      closePluginDetailCard();
      ensureStyle(doc);
      const card = doc.createElement('div');
      card.className = 'rokbot-pdetail-card';
      card.setAttribute(DETAIL_CARD_ATTR, '1');
      card.setAttribute(THEME_ATTR, resolveHostTheme(doc, win));
      card.setAttribute('data-plugin-id', item.id);
      card.setAttribute('role', 'dialog');

      const head = doc.createElement('div');
      head.className = 'rokbot-pdetail-card__head';
      const iconBox = doc.createElement('span');
      iconBox.className = 'rokbot-pdetail-card__icon';
      iconBox.appendChild(createSvgIcon(doc, item.id === 'coding-agents' ? 'terminal' : 'puzzle', 16));
      const titleWrap = doc.createElement('div');
      titleWrap.className = 'rokbot-pdetail-card__titlewrap';
      const titleEl = doc.createElement('div');
      titleEl.className = 'rokbot-pdetail-card__title';
      titleEl.textContent = `@${pluginDisplayTitle(item)}`;
      const metaEl = doc.createElement('div');
      metaEl.className = 'rokbot-pdetail-card__meta';
      const metaParts = [item.id];
      if (item.version) metaParts.push(`v${item.version}`);
      if (item.category) metaParts.push(item.category);
      metaEl.textContent = metaParts.join(' · ');
      titleWrap.append(titleEl, metaEl);
      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'rokbot-pdetail-card__close';
      closeBtn.setAttribute('data-rokbot-pdetail-close', '1');
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', ev => {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        closePluginDetailCard();
      });
      head.append(iconBox, titleWrap, closeBtn);
      card.appendChild(head);

      const descEl = doc.createElement('p');
      descEl.className = 'rokbot-pdetail-card__desc';
      descEl.textContent = pluginDisplaySub(item);
      card.appendChild(descEl);

      const actions = doc.createElement('div');
      actions.className = 'rokbot-pdetail-card__actions';
      if (item.hasUi) {
        const openBtn = doc.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'rokbot-pdetail-card__btn is-primary';
        openBtn.setAttribute('data-rokbot-pdetail-open-ui', '1');
        openBtn.textContent = item.id === 'coding-agents' ? tr('打开工作台', 'Open Workbench') : tr('打开界面', 'Open UI');
        openBtn.addEventListener('click', ev => {
          ev.preventDefault?.();
          ev.stopPropagation?.();
          closePluginDetailCard();
          if (item.id === 'coding-agents') {
            if (typeof openWorkbench === 'function') openWorkbench({ machineId: item.machineId || undefined });
            else openPluginUi?.('coding-agents', { machineId: item.machineId || undefined });
          } else {
            openPluginUi?.(item.id, { machineId: item.machineId || undefined });
          }
        });
        actions.appendChild(openBtn);
      }

      const composerInput = opts.composerInput || findComposerInput(anchorEl);
      const hasMentionInComposer = mentionedPlugins.has(item.id)
        || (composerInput && getComposerText(composerInput).includes(`@${pluginDisplayTitle(item)}`));
      if (hasMentionInComposer) {
        const rmBtn = doc.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'rokbot-pdetail-card__btn is-danger';
        rmBtn.setAttribute('data-rokbot-pdetail-remove', '1');
        rmBtn.textContent = tr('移除引用', 'Remove Mention');
        rmBtn.addEventListener('click', ev => {
          ev.preventDefault?.();
          ev.stopPropagation?.();
          removePluginMentionFromComposer(item, composerInput);
          closePluginDetailCard();
        });
        actions.appendChild(rmBtn);
      }

      const settingsBtn = doc.createElement('button');
      settingsBtn.type = 'button';
      settingsBtn.className = 'rokbot-pdetail-card__btn';
      settingsBtn.setAttribute('data-rokbot-pdetail-settings', '1');
      settingsBtn.textContent = tr('插件设置', 'Plugin Settings');
      settingsBtn.addEventListener('click', ev => {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        closePluginDetailCard();
        if (typeof openPluginsSettings === 'function') openPluginsSettings();
        else doc.querySelector?.('[data-rokbot-plugins-nav="1"]')?.click?.();
      });
      actions.appendChild(settingsBtn);

      card.appendChild(actions);
      (doc.body || doc.documentElement)?.appendChild?.(card);
      positionFloatingAbove(card, anchorEl);
      detailCardEl = card;
    }

    function wireComposerInput(input) {
      if (!input || wiredComposers.has(input)) return;
      wiredComposers.add(input);
      input.addEventListener?.('input', () => {
        const txt = getComposerText(input);
        let changed = false;
        for (const [id, item] of mentionedPlugins.entries()) {
          if (!txt.includes(`@${pluginDisplayTitle(item)}`)) {
            mentionedPlugins.delete(id);
            changed = true;
          }
        }
        syncComposerMentionStrip(null, input);
        if (changed) closePluginDetailCard();
        updateMentionPicker(input);
      });
      input.addEventListener?.('keydown', ev => {
        if (!ev) return;
        const key = ev.key;
        if (mentionState.open && mentionState.input === input && mentionState.items.length > 0) {
          if (key === 'ArrowDown') {
            ev.preventDefault?.();
            mentionState.activeIdx = (mentionState.activeIdx + 1) % mentionState.items.length;
            renderMentionMenu();
            return;
          }
          if (key === 'ArrowUp') {
            ev.preventDefault?.();
            mentionState.activeIdx = (mentionState.activeIdx - 1 + mentionState.items.length) % mentionState.items.length;
            renderMentionMenu();
            return;
          }
          if (key === 'Enter' || key === 'Tab') {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            const chosen = mentionState.items[mentionState.activeIdx] || mentionState.items[0];
            if (chosen) selectMentionOption(chosen);
            return;
          }
          if (key === 'Escape') {
            ev.preventDefault?.();
            closeMentionMenu();
            return;
          }
        }
        if ((key === 'Backspace' || key === 'Delete') && (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT')) {
          const selStart = Number(input.selectionStart);
          const selEnd = Number(input.selectionEnd);
          if (!Number.isFinite(selStart) || selStart !== selEnd) return;
          const txt = getComposerText(input);
          for (const item of activeMentionItemsForText(txt)) {
            const token = `@${pluginDisplayTitle(item)}`;
            let idx = txt.indexOf(token);
            while (idx >= 0) {
              const end = idx + token.length;
              const delEnd = txt[end] === ' ' ? end + 1 : end;
              const hitBackspace = key === 'Backspace' && selStart > idx && selStart <= delEnd;
              const hitDelete = key === 'Delete' && selStart >= idx && selStart < delEnd;
              if (hitBackspace || hitDelete) {
                ev.preventDefault?.();
                const before = txt.slice(0, idx);
                const after = txt.slice(delEnd);
                const joined = `${before}${after}`;
                setComposerText(input, joined, before.length);
                if (!joined.includes(token)) mentionedPlugins.delete(item.id);
                syncComposerMentionStrip(null, input);
                closeMentionMenu();
                return;
              }
              idx = txt.indexOf(token, end);
            }
          }
        }
      });
      input.addEventListener?.('click', () => {
        if (input.tagName !== 'TEXTAREA' && input.tagName !== 'INPUT') return;
        const pos = Number(input.selectionStart);
        if (!Number.isFinite(pos)) return;
        const txt = getComposerText(input);
        for (const item of activeMentionItemsForText(txt)) {
          const token = `@${pluginDisplayTitle(item)}`;
          let idx = txt.indexOf(token);
          while (idx >= 0) {
            if (pos >= idx && pos <= idx + token.length) {
              openPluginDetailCard(item, input, { composerInput: input });
              return;
            }
            idx = txt.indexOf(token, idx + token.length);
          }
        }
      });
    }

    function activeMentionItemsForText(txt) {
      const itemsById = new Map();
      for (const item of normalizePluginItems(latestPluginsSnapshot)) {
        itemsById.set(item.id, item);
      }
      for (const [id, item] of mentionedPlugins.entries()) {
        if (!itemsById.has(id)) itemsById.set(id, item);
      }
      const matched = [];
      for (const item of itemsById.values()) {
        const title = pluginDisplayTitle(item);
        if (mentionedPlugins.has(item.id) || (txt && txt.includes(`@${title}`))) {
          matched.push(item);
        }
      }
      return matched;
    }

    function syncComposerMentionStrip(anchorBtn, explicitInput = null) {
      const input = explicitInput || findComposerInput(anchorBtn);
      const form = input?.closest?.('.sand-prompt-form') ?? anchorBtn?.closest?.('.sand-prompt-form') ?? doc.querySelector?.('.sand-prompt-form') ?? null;
      if (!form) return;
      if (input) wireComposerInput(input);
      const active = activeMentionItemsForText(getComposerText(input));
      let strip = form.querySelector?.(`[${MENTION_STRIP_ATTR}="1"]`) ?? null;
      if (active.length === 0) {
        strip?.remove?.();
        return;
      }
      if (!strip) {
        strip = doc.createElement('div');
        strip.className = 'rokbot-cmention-strip';
        strip.setAttribute(MENTION_STRIP_ATTR, '1');
        if (input && input.parentNode === form) {
          form.insertBefore(strip, input);
        } else {
          form.prepend ? form.prepend(strip) : form.appendChild(strip);
        }
      }
      strip.setAttribute(THEME_ATTR, resolveHostTheme(doc, win));
      strip.replaceChildren();
      for (const item of active) {
        const pill = doc.createElement('button');
        pill.type = 'button';
        pill.className = 'rokbot-cmention-link';
        pill.setAttribute(PLUGIN_MENTION_LINK_ATTR, item.id);
        pill.appendChild(createSvgIcon(doc, item.id === 'coding-agents' ? 'terminal' : 'puzzle', 12));
        const span = doc.createElement('span');
        span.textContent = `@${pluginDisplayTitle(item)}`;
        pill.appendChild(span);
        pill.addEventListener('click', ev => {
          ev.preventDefault?.();
          ev.stopPropagation?.();
          openPluginDetailCard(item, pill, { composerInput: input });
        });
        strip.appendChild(pill);
      }
    }

    function syncAllComposerMentionStrips() {
      if (typeof doc.querySelectorAll !== 'function') return;
      for (const form of doc.querySelectorAll('.sand-prompt-form')) {
        const input = form.querySelector?.('textarea')
          ?? form.querySelector?.('[contenteditable="true"]')
          ?? form.querySelector?.('[role="textbox"]')
          ?? null;
        if (input) syncComposerMentionStrip(null, input);
      }
    }

    function syncTranscriptPluginLinks() {
      if (typeof doc.querySelectorAll !== 'function' || typeof doc.createTreeWalker !== 'function') return;
      const items = normalizePluginItems(latestPluginsSnapshot);
      if (items.length === 0) return;
      const byToken = new Map();
      const tokens = [];
      for (const item of items) {
        for (const label of [pluginDisplayTitle(item), item.id]) {
          if (!label) continue;
          const tok = `@${label}`;
          if (!byToken.has(tok)) {
            byToken.set(tok, item);
            tokens.push(tok);
          }
        }
      }
      if (tokens.length === 0) return;
      tokens.sort((a, b) => b.length - a.length);
      const tokenRe = new RegExp(`(${tokens.map(escapeRegExp).join('|')})(?=$|\\s|[,.!?;:，。！？；：])`, 'g');
      const SHOW_TEXT = win?.NodeFilter?.SHOW_TEXT || globalThis.NodeFilter?.SHOW_TEXT || 4;
      for (const row of doc.querySelectorAll('.sand-transcript-row, [data-message-id], [data-speaker]')) {
        if (row.closest?.(SKIP_CHAT_CONTAINER)) continue;
        const walker = doc.createTreeWalker(row, SHOW_TEXT);
        const textNodes = [];
        let cur;
        while ((cur = walker.nextNode())) {
          const p = cur.parentElement;
          if (!p) continue;
          if (p.closest?.(`a, button, pre, code, [${TRAY_ATTR}], [${PLUGIN_MENTION_LINK_ATTR}]`)) continue;
          if (cur.nodeValue && cur.nodeValue.includes('@')) textNodes.push(cur);
        }
        for (const node of textNodes) {
          const txt = node.nodeValue || '';
          tokenRe.lastIndex = 0;
          let m;
          let last = 0;
          let frag = null;
          while ((m = tokenRe.exec(txt)) !== null) {
            const matched = m[1];
            const item = byToken.get(matched);
            if (!item) continue;
            if (!frag) frag = doc.createDocumentFragment();
            if (m.index > last) frag.appendChild(doc.createTextNode(txt.slice(last, m.index)));
            const a = doc.createElement('a');
            a.href = `#rokbot-plugin-${encodeURIComponent(item.id)}`;
            a.setAttribute(PLUGIN_MENTION_LINK_ATTR, item.id);
            a.textContent = `@${pluginDisplayTitle(item)}`;
            a.addEventListener('click', ev => {
              ev.preventDefault?.();
              ev.stopPropagation?.();
              openPluginDetailCard(item, a);
            });
            frag.appendChild(a);
            last = m.index + matched.length;
          }
          if (frag) {
            if (last < txt.length) frag.appendChild(doc.createTextNode(txt.slice(last)));
            node.parentNode?.replaceChild?.(frag, node);
          }
        }
      }
    }

    function closeMentionMenu() {
      mentionState.open = false;
      mentionState.input = null;
      mentionState.trigStart = -1;
      mentionState.trigEnd = -1;
      mentionState.query = '';
      mentionState.items = [];
      mentionState.activeIdx = 0;
      if (mentionMenuEl) {
        mentionMenuEl.remove?.();
        mentionMenuEl = null;
      }
    }

    function positionFloatingAbove(menu, anchorEl) {
      if (!menu?.style) return;
      const target = anchorEl?.closest?.('.sand-prompt-form') || anchorEl;
      const rect = typeof target?.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
      const vv = win?.visualViewport;
      const vh = Number(vv?.height || win?.innerHeight) || 800;
      const vw = Number(vv?.width || win?.innerWidth) || 1200;
      const offTop = Number(vv?.offsetTop) || 0;
      const offLeft = Number(vv?.offsetLeft) || 0;
      if (rect && (rect.width > 0 || rect.height > 0)) {
        const left = Math.max(12, Math.min(vw - 290, Math.round(rect.left + offLeft)));
        const bottom = Math.max(16, Math.round((offTop + vh) - rect.top + 8));
        menu.style.left = `${left}px`;
        menu.style.bottom = `${bottom}px`;
      } else {
        menu.style.left = '24px';
        menu.style.bottom = '84px';
      }
    }

    function repositionFloatingUi() {
      if (mentionMenuEl && mentionState.input) {
        positionFloatingAbove(mentionMenuEl, mentionState.input);
      }
      if (detailCardEl) {
        positionFloatingAbove(detailCardEl, findComposerInput(null));
      }
    }

    function makeMentionMenuRow({ iconName, dotColor = '', avatarDataUrl = '', dataAttr = null, title, sub = '', active = false, onClick, actionLabel = '', onAction = null }) {
      const row = doc.createElement('div');
      row.className = `rokbot-cplus-menu__row${active ? ' is-active' : ''}`;
      if (dataAttr) row.setAttribute(dataAttr[0], dataAttr[1]);

      const main = doc.createElement('button');
      main.type = 'button';
      main.className = 'rokbot-cplus-menu__main';
      main.setAttribute('role', 'option');
      const iconBox = doc.createElement('span');
      iconBox.className = 'rokbot-cplus-menu__icon';
      if (avatarDataUrl && (avatarDataUrl.startsWith('data:image/') || avatarDataUrl.startsWith('/avatars/'))) {
        const img = doc.createElement('img');
        img.src = avatarDataUrl.startsWith('/avatars/') ? `${baseOrigin()}${avatarDataUrl}` : avatarDataUrl;
        img.alt = title || '';
        img.style.width = '20px';
        img.style.height = '20px';
        img.style.borderRadius = '999px';
        img.style.objectFit = 'cover';
        iconBox.appendChild(img);
      } else if (dotColor) {
        const dot = doc.createElement('span');
        dot.className = 'rokbot-cplus-menu__dot';
        dot.style.backgroundColor = dotColor;
        iconBox.appendChild(dot);
      } else {
        const mappedIcon = iconName === 'terminal' ? 'terminal' : (iconName === 'users' ? 'users' : 'puzzle');
        iconBox.appendChild(createSvgIcon(doc, mappedIcon, 14));
      }
      const meta = doc.createElement('div');
      meta.className = 'rokbot-cplus-menu__meta';
      const tEl = doc.createElement('span');
      tEl.className = 'rokbot-cplus-menu__title';
      tEl.textContent = title;
      meta.appendChild(tEl);
      if (sub) {
        const sEl = doc.createElement('span');
        sEl.className = 'rokbot-cplus-menu__sub';
        sEl.textContent = sub;
        meta.appendChild(sEl);
      }
      main.append(iconBox, meta);
      main.addEventListener('click', ev => {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        onClick();
      });
      row.appendChild(main);

      if (actionLabel && typeof onAction === 'function') {
        const pill = doc.createElement('button');
        pill.type = 'button';
        pill.className = 'rokbot-cplus-menu__pill';
        pill.textContent = actionLabel;
        pill.addEventListener('click', ev => {
          ev.preventDefault?.();
          ev.stopPropagation?.();
          onAction();
        });
        row.appendChild(pill);
      }

      return row;
    }

    function selectMentionOption(entry) {
      const input = mentionState.input;
      if (!input || !entry) return;
      const isBot = entry.kind === 'bot';
      const item = entry.kind === 'plugin' ? entry.plugin : entry;
      const label = isBot ? String(entry.name || entry.id) : pluginDisplayTitle(item);
      const token = `@${label} `;
      if (!isBot && item?.id) {
        mentionedPlugins.set(item.id, item);
      }

      const txt = getComposerText(input);
      const sIdx = Math.max(0, Math.min(mentionState.trigStart, txt.length));
      const eIdx = Math.max(sIdx, Math.min(mentionState.trigEnd, txt.length));
      const before = txt.slice(0, sIdx);
      const after = txt.slice(eIdx).replace(/^ /, '');
      const next = `${before}${token}${after}`;
      closeMentionMenu();
      setComposerText(input, next, before.length + token.length);
      syncComposerMentionStrip(null, input);
    }

    function renderMentionMenu() {
      if (!mentionState.open || !mentionState.input || destroyed) {
        closeMentionMenu();
        return;
      }
      ensureStyle(doc);
      if (!mentionMenuEl) {
        mentionMenuEl = doc.createElement('div');
        mentionMenuEl.className = 'rokbot-cplus-menu';
        mentionMenuEl.setAttribute(MENTION_MENU_ATTR, '1');
        mentionMenuEl.setAttribute('role', 'listbox');
        (doc.body || doc.documentElement)?.appendChild?.(mentionMenuEl);
      }
      mentionMenuEl.setAttribute(THEME_ATTR, resolveHostTheme(doc, win));
      positionFloatingAbove(mentionMenuEl, mentionState.input);
      mentionMenuEl.replaceChildren();

      const botEntries = [];
      const pluginEntries = [];
      mentionState.items.forEach((entry, idx) => {
        if (entry?.kind === 'bot') botEntries.push({ entry, idx });
        else pluginEntries.push({ entry, idx });
      });

      if (botEntries.length > 0) {
        const secBots = doc.createElement('div');
        secBots.className = 'rokbot-cplus-menu__sec';
        secBots.textContent = tr('机器人', 'Bots');
        mentionMenuEl.appendChild(secBots);
        for (const { entry, idx } of botEntries) {
          mentionMenuEl.appendChild(makeMentionMenuRow({
            iconName: entry.isEveryone ? 'users' : '',
            dotColor: entry.isEveryone ? '' : (entry.avatarColor || '#1084FE'),
            avatarDataUrl: entry.avatarDataUrl || entry.avatarUrl || '',
            dataAttr: ['data-rokbot-mention-bot', entry.id],
            title: entry.isEveryone ? 'everyone' : entry.name,
            active: idx === mentionState.activeIdx,
            onClick: () => selectMentionOption(entry),
          }));
        }
      }

      if (pluginEntries.length > 0) {
        const sec = doc.createElement('div');
        sec.className = 'rokbot-cplus-menu__sec';
        sec.textContent = tr('插件', 'Plugins');
        mentionMenuEl.appendChild(sec);
        for (const { entry, idx } of pluginEntries) {
          const item = entry.kind === 'plugin' ? entry.plugin : entry;
          mentionMenuEl.appendChild(makeMentionMenuRow({
            iconName: item.id === 'coding-agents' ? 'terminal' : 'puzzle',
            dataAttr: ['data-rokbot-mention-plugin-opt', item.id],
            title: pluginDisplayTitle(item),
            sub: pluginDisplaySub(item),
            active: idx === mentionState.activeIdx,
            onClick: () => selectMentionOption(entry),
            actionLabel: item.hasUi ? (item.id === 'coding-agents' ? tr('工作台', 'Workbench') : tr('打开', 'Open')) : '',
            onAction: item.hasUi ? () => {
              closeMentionMenu();
              if (item.id === 'coding-agents') {
                if (typeof openWorkbench === 'function') openWorkbench({ machineId: item.machineId || undefined });
                else openPluginUi?.('coding-agents', { machineId: item.machineId || undefined });
              } else {
                openPluginUi?.(item.id, { machineId: item.machineId || undefined });
              }
            } : null,
          }));
        }
      }
    }

    function updateMentionPicker(input) {
      if (!input || destroyed) {
        closeMentionMenu();
        return;
      }
      const txt = getComposerText(input);
      const pos = (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') && Number.isFinite(Number(input.selectionStart))
        ? Number(input.selectionStart)
        : txt.length;
      const before = txt.slice(0, pos);
      const m = /(?:^|\s)[@\uFF20]([^\s@\uFF20]{0,24})$/.exec(before);
      if (!m) {
        closeMentionMenu();
        return;
      }
      const trigStart = before.length - m[1].length - 1;
      const query = m[1].toLowerCase();
      if (latestPluginsSnapshot === null) {
        void refreshPluginsStatus();
      }
      const allPlugins = normalizePluginItems(latestPluginsSnapshot);
      // Zero enabled plugins -> let native chat @bot picker handle "@" untouched.
      if (allPlugins.length === 0) {
        closeMentionMenu();
        return;
      }
      void refreshBotsCache();
      const activeId = resolveActiveAgentIdFromEnv();
      const activeGroup = activeId ? cachedGroups.get(activeId) : null;
      let scopedBots = cachedBots;
      if (activeGroup) {
        const byId = new Map(cachedBots.map(b => [b.id, b]));
        const members = activeGroup.memberIds.map(id => byId.get(id)).filter(Boolean);
        scopedBots = [
          { id: 'everyone', name: 'everyone', isEveryone: true, avatarColor: '' },
          ...(members.length > 0 ? members : cachedBots),
        ];
      }
      const filteredBots = scopedBots
        .filter(bot => {
          if (!query) return true;
          if (bot.isEveryone) return 'everyone'.includes(query) || 'all'.includes(query) || '所有人'.includes(query);
          return bot.name.toLowerCase().includes(query) || bot.id.toLowerCase().includes(query);
        })
        .slice(0, activeGroup ? scopedBots.length : 5)
        .map(bot => ({ kind: 'bot', ...bot }));
      const filteredPlugins = allPlugins
        .filter(item => {
          if (!query) return true;
          const title = pluginDisplayTitle(item).toLowerCase();
          return title.includes(query)
            || item.id.toLowerCase().includes(query)
            || pluginDisplaySub(item).toLowerCase().includes(query);
        })
        .map(plugin => ({ kind: 'plugin', plugin }));
      const combined = [...filteredBots, ...filteredPlugins];
      if (combined.length === 0) {
        closeMentionMenu();
        return;
      }
      mentionState.open = true;
      mentionState.input = input;
      mentionState.trigStart = trigStart;
      mentionState.trigEnd = pos;
      mentionState.query = query;
      mentionState.items = combined;
      mentionState.activeIdx = 0;
      renderMentionMenu();
    }

    const onDocCaptureClick = ev => {
      if (destroyed) return;
      if (mentionMenuEl && !isNodeInside(mentionMenuEl, ev?.target) && ev?.target !== mentionState.input) {
        closeMentionMenu();
      }
      if (detailCardEl && !isNodeInside(detailCardEl, ev?.target) && !ev?.target?.closest?.(`[${PLUGIN_MENTION_LINK_ATTR}]`)) {
        closePluginDetailCard();
      }
    };

    const onDocKeyDown = ev => {
      if (ev?.key === 'Escape') {
        if (mentionMenuEl) closeMentionMenu();
        if (detailCardEl) closePluginDetailCard();
      }
    };

    doc.addEventListener?.('click', onDocCaptureClick, true);
    doc.addEventListener?.('keydown', onDocKeyDown);
    win?.addEventListener?.('resize', repositionFloatingUi);
    win?.visualViewport?.addEventListener?.('resize', repositionFloatingUi);
    win?.visualViewport?.addEventListener?.('scroll', repositionFloatingUi);
    if (typeof getPlugins === 'function') {
      void refreshPluginsStatus();
    }
    if (typeof listAgents === 'function') {
      void refreshBotsCache();
    }

    if (typeof onPluginsChanged === 'function') {
      unsubscribe = onPluginsChanged(snap => applySnapshot(snap));
    }

    const MO = win?.MutationObserver || globalThis.MutationObserver;
    if (typeof MO === 'function' && doc.documentElement) {
      observer = new MO(mutations => {
        if (syncing || destroyed) return;
        if (Array.isArray(mutations) && mutations.length > 0 && mutations.every(m => {
          const target = m?.target;
          return target && typeof target.closest === 'function'
            && (target.closest(`[${TRAY_ATTR}]`) || target.closest(`[${CARD_ATTR}]`) || target.closest(`[${DRAWER_ATTR}]`) || target.closest(`[${MENTION_MENU_ATTR}]`) || target.closest(`[${MENTION_STRIP_ATTR}]`) || target.closest(`[${DETAIL_CARD_ATTR}]`));
        })) return;
        scheduleSync();
      });
      observer.observe(doc.documentElement, { childList: true, subtree: true });

      themeObserver = new MO(() => applyThemeToElements());
      themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
      if (doc.body) {
        themeObserver.observe(doc.body, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
      }
    }

    const onSystemThemeChange = () => applyThemeToElements();
    if (typeof win?.matchMedia === 'function') {
      try {
        mediaQuery = win.matchMedia('(prefers-color-scheme: dark)');
        mediaQuery?.addEventListener?.('change', onSystemThemeChange);
      } catch {}
    }

    sync();

    return {
      sync,
      setLocale(next) {
        locale = typeof next === 'string' ? next : '';
        sync();
        if (drawerState.open) renderDrawer();
      },
      refresh: refreshPluginsStatus,
      openDrawer,
      closeDrawer,
      destroy() {
        destroyed = true;
        closeMentionMenu();
        closePluginDetailCard();
        closeDrawer();
        doc.removeEventListener?.('click', onDocCaptureClick, true);
        doc.removeEventListener?.('keydown', onDocKeyDown);
        win?.removeEventListener?.('resize', repositionFloatingUi);
        win?.visualViewport?.removeEventListener?.('resize', repositionFloatingUi);
        win?.visualViewport?.removeEventListener?.('scroll', repositionFloatingUi);
        drawerState.backdropEl?.remove?.();
        drawerState.backdropEl = null;
        drawerState.panelEl = null;
        observer?.disconnect?.();
        observer = null;
        themeObserver?.disconnect?.();
        themeObserver = null;
        mediaQuery?.removeEventListener?.('change', onSystemThemeChange);
        mediaQuery = null;
        unsubscribe?.();
        unsubscribe = null;
        if (typeof doc.querySelectorAll === 'function') {
          for (const el of doc.querySelectorAll(`[${TRAY_ATTR}], [${CARD_ATTR}], [${DRAWER_ATTR}], [${MENTION_MENU_ATTR}], [${MENTION_STRIP_ATTR}], [${DETAIL_CARD_ATTR}]`)) el.remove?.();
        }
      },
    };
  }

  return {
    parseCodingWorkbenchUrl,
    installCodingWorkbenchEntry,
  };
});
