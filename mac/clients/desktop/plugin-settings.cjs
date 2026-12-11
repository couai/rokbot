// Loaded in the desktop renderer (macOS, Windows, Linux) via plugin-settings-loader.cjs.
// Injects a standalone "Plugins" settings nav entry and dedicated virtual settings page
// (Coding Agents Workbench launcher, engine detection badges, CUA Driver / Native / Codex toggles & actions).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.RokBotPluginSettings = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STYLE_ID = 'rokbot-plugin-settings-style';
  const NAV_ATTR = 'data-rokbot-plugins-nav';
  const PAGE_ATTR = 'data-rokbot-plugins-page';
  const PAGE_CLASS = 'rokbot-plugins-page';
  const PAGE_OPEN_CLASS = 'rokbot-plugins-page-open';
  const SECTION_ATTR = 'data-rokbot-plugin-settings';
  const SECTION_LOCALE_ATTR = 'data-rokbot-plugin-locale';

  const NAV_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/>'
    + '<rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M14 17.5h7M17.5 14v7"/></svg>';

  const PLUGIN_ICON_SVGS = {
    terminal: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7.5 9.5L10.5 12l-3 2.5"/><path d="M12.5 14.5h4"/></svg>',
    desktop: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M8 20h8M12 17v3"/><path d="M10.5 8.5l5 2.5-2.1.8-.9 2.2z"/></svg>',
    monitor: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M8 20h8M12 17v3"/><path d="M7 12l3-3 2.5 2.5L16.5 7.5"/></svg>',
    code: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8.5 8.5L4 12l4.5 3.5"/><path d="M15.5 8.5L20 12l-4.5 3.5"/><path d="M13.5 6.5l-3 11"/></svg>',
    spark: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l2.1 5.9L20 11l-5.9 2.1L12 19l-2.1-5.9L4 11l5.9-2.1z"/></svg>',
    puzzle: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><path d="M13.5 17h7M17 13.5v7"/></svg>',
  };

  function resolvePluginIconMeta(plugin) {
    const rawKey = typeof plugin?.icon === 'string' ? plugin.icon.trim() : '';
    const lowKey = rawKey.toLowerCase();
    const id = String(plugin?.id || '').toLowerCase();
    let preset = 'puzzle';
    if (PLUGIN_ICON_SVGS[lowKey]) preset = lowKey;
    else if (id === 'coding-agents') preset = 'terminal';
    else if (id === 'cua-driver' || id === 'cua') preset = 'desktop';
    else if (id === 'native-computer') preset = 'monitor';
    else if (id === 'codex-legacy') preset = 'code';

    let tone = 'neutral';
    if (preset === 'terminal') tone = 'indigo';
    else if (preset === 'desktop' || preset === 'monitor') tone = 'emerald';
    else if (preset === 'code') tone = 'violet';

    const dataUrl = typeof plugin?.iconDataUrl === 'string' && /^data:image\/(?:png|jpe?g|webp);base64,/i.test(plugin.iconDataUrl.trim())
      ? plugin.iconDataUrl.trim()
      : null;
    const httpsUrl = !dataUrl && /^https:\/\/[^\s]+$/i.test(rawKey) ? rawKey : null;
    return { preset, tone, imageSrc: dataUrl || httpsUrl };
  }

  function buildPluginIconEl(doc, plugin, { marketplaceHero = false } = {}) {
    const meta = marketplaceHero ? { preset: 'puzzle', tone: 'hero', imageSrc: null } : resolvePluginIconMeta(plugin);
    const wrap = doc.createElement('div');
    wrap.className = marketplaceHero
      ? 'rokbot-plugin-settings__hero-icon'
      : 'rokbot-plugin-settings__icon';
    wrap.setAttribute('data-icon-tone', meta.tone);
    wrap.setAttribute('data-icon-preset', meta.preset);
    if (meta.imageSrc) {
      const img = doc.createElement('img');
      img.className = 'rokbot-plugin-settings__icon-img';
      img.setAttribute('alt', '');
      img.src = meta.imageSrc;
      img.addEventListener?.('error', () => {
        wrap.innerHTML = PLUGIN_ICON_SVGS[meta.preset] || PLUGIN_ICON_SVGS.puzzle;
      });
      wrap.appendChild(img);
    } else {
      wrap.innerHTML = PLUGIN_ICON_SVGS[meta.preset] || PLUGIN_ICON_SVGS.puzzle;
    }
    return wrap;
  }

  function isZhLocale(locale, doc) {
    const raw = locale || doc?.documentElement?.lang || '';
    return /^zh\b/i.test(String(raw));
  }

  function hasClass(el, cls) {
    if (!el) return false;
    if (typeof el.classList?.contains === 'function') return el.classList.contains(cls);
    return String(el.className || '').split(/\s+/).includes(cls);
  }

  function addClass(el, cls) {
    if (!el || !cls) return;
    if (typeof el.classList?.add === 'function') {
      el.classList.add(cls);
      return;
    }
    const tokens = String(el.className || '').split(/\s+/).filter(Boolean);
    if (!tokens.includes(cls)) {
      tokens.push(cls);
      el.className = tokens.join(' ');
    }
  }

  function removeClass(el, cls) {
    if (!el || !cls) return;
    if (typeof el.classList?.remove === 'function') {
      el.classList.remove(cls);
      return;
    }
    const tokens = String(el.className || '').split(/\s+/).filter(t => t && t !== cls);
    el.className = tokens.join(' ');
  }

  function isActiveNavItem(el) {
    return el?.getAttribute?.('aria-current') === 'page'
      || el?.getAttribute?.('data-active') === 'true'
      || el?.getAttribute?.('aria-selected') === 'true';
  }

  function directNavItems(nav, excludeBtn) {
    return [...(nav?.children || [])].filter(el =>
      hasClass(el, 'sand-settings-nav__item')
      && el !== excludeBtn
      && el.getAttribute?.(NAV_ATTR) !== '1',
    );
  }

  function isInjectedPage(el, ownPage) {
    return Boolean(
      el === ownPage
      || hasClass(el, PAGE_CLASS)
      || hasClass(el, 'rokbot-about-page')
      || hasClass(el, 'rokbot-sug-page')
      || hasClass(el, 'rokbot-proactive-page'),
    );
  }

  function findOfficialParts(panel, ownPage) {
    const children = [...(panel?.children || [])].filter(el => !isInjectedPage(el, ownPage));
    const officialHeader = children.find(el =>
      hasClass(el, 'sand-settings-pane-header')
      || String(el.tagName || '').toUpperCase() === 'HEADER'
      || (String(el.tagName || '').toUpperCase() === 'DIV'
        && [...(el.children || [])].some(c => String(c.tagName || '').toUpperCase() === 'H2')),
    ) || null;
    const officialBody = children.find(el => hasClass(el, 'sand-settings-panel__body')) || null;
    const officialPane = officialBody?.querySelector?.('.sand-settings-pane') || null;
    return { officialHeader, officialBody, officialPane };
  }

  function extractLook(officialPane) {
    if (!officialPane) return {};
    const sections = [...(officialPane.querySelectorAll?.('section') || [])];
    const officialSection = sections.find(
      sec => !sec.hasAttribute?.(SECTION_ATTR)
        && !sec.closest?.(`[${SECTION_ATTR}]`)
        && !sec.hasAttribute?.('data-rokbot-cua-settings'),
    ) || null;
    return {
      pane: officialPane.getAttribute?.('class') ?? '',
      section: officialSection?.getAttribute?.('class') ?? '',
      title: officialSection?.children?.length >= 2 ? officialSection.children[0] : null,
      card: officialSection?.children?.length >= 2 ? officialSection.children[1].getAttribute?.('class') : '',
    };
  }

  function pluginCopy(plugin, zh) {
    const tr = (cn, en) => (zh ? cn : en);
    const id = plugin?.id || '';
    if (id === 'coding-agents') {
      return {
        name: tr('本地编码工作台（Antigravity / Claude Code / Codex）', 'Local Coding Agents (Antigravity / Claude Code / Codex)'),
        desc: tr(
          '让 Bot 或你自己在 T3 Code 风格图形工作台中调度本机 CLI，支持 Git Worktree 隔离、实时流式输出与交互式审批。',
          'Orchestrate local CLIs in a T3 Code-style workbench with Git Worktree isolation, streaming timeline, and interactive approvals.',
        ),
      };
    }
    if (id === 'cua-driver') {
      return {
        name: tr('Cua Driver 图形自动化', 'Cua Driver GUI Automation'),
        desc: tr('跨平台桌面视觉与控件自动化驱动。', 'Cross-platform desktop GUI automation driver.'),
      };
    }
    if (id === 'native-computer') {
      return {
        name: tr('macOS 原生辅助控制', 'macOS Native Computer Helper'),
        desc: tr('内置 macOS 原生屏幕与键鼠操作回退实现。', 'Bundled macOS native screen & input fallback helper.'),
      };
    }
    if (id === 'codex-legacy') {
      return {
        name: tr('Codex 旧版桥接工具', 'Legacy Codex Bridge'),
        desc: tr('保留原有 codex_* 工具名向后兼容。', 'Preserves legacy codex_* tools for backward compatibility.'),
      };
    }
    return {
      name: plugin?.name || id,
      desc: plugin?.description || '',
    };
  }

  function formatBadge(plugin, zh) {
    const tr = (cn, en) => (zh ? cn : en);
    if (!plugin?.enabled) return { tone: 'idle', label: tr('已禁用', 'Disabled') };
    if (plugin?.status?.installing) {
      const stage = plugin.status.stage === 'downloading'
        ? tr('下载中', 'Downloading')
        : plugin.status.stage === 'reloading'
          ? tr('重载中', 'Reloading')
          : tr('安装中', 'Installing');
      return { tone: 'busy', label: stage };
    }
    if (plugin?.status?.needsPermission) return { tone: 'warn', label: tr('需要系统权限', 'Needs Permission') };
    if (plugin?.id === 'cua-driver' && plugin?.status && plugin.status.installed === false) {
      return { tone: 'idle', label: tr('未安装', 'Not installed') };
    }
    if (plugin?.available) {
      const count = Number(plugin?.status?.toolCount);
      if (plugin.id === 'cua-driver' && Number.isFinite(count) && count > 0) {
        return { tone: 'ok', label: tr(`已启用 · ${count} 个工具`, `Active · ${count} tools`) };
      }
      return { tone: 'ok', label: tr('已就绪', 'Ready') };
    }
    if (plugin?.id === 'cua-driver' && plugin?.status?.installed) {
      return { tone: 'warn', label: tr('已安装未就绪', 'Installed (Inactive)') };
    }
    return { tone: 'idle', label: tr('待配置', 'Standby') };
  }

  function ensureStyle(doc) {
    if (!doc?.head || doc.getElementById?.(STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .sand-settings-panel.rokbot-plugins-page-open {
        display: flex !important;
        flex-direction: column !important;
        min-height: 0 !important;
        height: 100% !important;
        overflow: hidden !important;
      }
      .sand-settings-panel.rokbot-plugins-page-open > :not(.rokbot-plugins-page):not(:first-child) {
        display: none !important;
      }
      .rokbot-plugins-page {
        display: flex !important;
        flex-direction: column !important;
        flex: 1 1 auto !important;
        min-height: 0 !important;
        height: 100% !important;
        overflow: hidden !important;
      }
      .rokbot-plugins-page__header {
        flex: none !important;
      }
      .rokbot-plugins-page__body {
        display: block !important;
        flex: 1 1 auto !important;
        min-height: 0 !important;
        overflow-x: hidden !important;
        overflow-y: auto !important;
        overscroll-behavior: contain;
        -webkit-overflow-scrolling: touch;
      }
      .rokbot-plugins-page__body:focus-visible {
        outline: none;
      }
      .rokbot-plugins-page .rokbot-plugin-settings__section { margin-top: 0; }
      .rokbot-plugin-settings__section { margin-top: 20px; }
      .rokbot-plugin-settings__hero {
        display: flex;
        align-items: center;
        gap: 14px;
        border: 1px solid var(--border-color, rgba(128, 128, 128, 0.22));
        border-radius: 16px;
        padding: 16px 18px;
        margin-bottom: 14px;
        background: linear-gradient(135deg, rgba(99, 102, 241, 0.08), rgba(16, 185, 129, 0.05));
      }
      .rokbot-plugin-settings__hero-icon,
      .rokbot-plugin-settings__icon {
        flex: none;
        width: 44px;
        height: 44px;
        border-radius: 12px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
        border: 1px solid rgba(128, 128, 128, 0.22);
        background: rgba(148, 163, 184, 0.14);
        color: var(--color-text-primary, inherit);
      }
      .rokbot-plugin-settings__hero-icon {
        width: 46px;
        height: 46px;
        border-radius: 13px;
        background: rgba(99, 102, 241, 0.14);
        border-color: rgba(99, 102, 241, 0.28);
        color: #6366f1;
      }
      .rokbot-plugin-settings__icon[data-icon-tone="indigo"] {
        background: rgba(99, 102, 241, 0.13);
        border-color: rgba(99, 102, 241, 0.26);
        color: #6366f1;
      }
      .rokbot-plugin-settings__icon[data-icon-tone="emerald"] {
        background: rgba(16, 185, 129, 0.13);
        border-color: rgba(16, 185, 129, 0.26);
        color: #10b981;
      }
      .rokbot-plugin-settings__icon[data-icon-tone="violet"] {
        background: rgba(139, 92, 246, 0.13);
        border-color: rgba(139, 92, 246, 0.26);
        color: #8b5cf6;
      }
      .rokbot-plugin-settings__icon-img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }
      .rokbot-plugin-settings__hero-copy { flex: 1 1 auto; min-width: 0; }
      .rokbot-plugin-settings__hero-stats {
        flex: none;
        font-size: 12px;
        font-weight: 600;
        padding: 4px 10px;
        border-radius: 999px;
        border: 1px solid var(--border-color, rgba(128, 128, 128, 0.24));
        color: var(--color-text-secondary, #64748b);
      }
      .rokbot-plugin-settings__list { display: flex; flex-direction: column; gap: 12px; }
      .rokbot-plugin-settings__card {
        border: 1px solid var(--border-color, rgba(128, 128, 128, 0.22));
        border-radius: 16px;
        padding: 16px 18px;
        background: var(--surface-secondary, rgba(128, 128, 128, 0.05));
        transition: border-color 150ms ease, background-color 150ms ease;
      }
      .rokbot-plugin-settings__card:hover {
        border-color: rgba(128, 128, 128, 0.42);
      }
      .rokbot-plugin-settings__top {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 14px;
      }
      .rokbot-plugin-settings__lead {
        display: flex;
        align-items: flex-start;
        gap: 12px;
        flex: 1 1 auto;
        min-width: 0;
      }
      .rokbot-plugin-settings__copy { flex: 1 1 auto; min-width: 0; }
      .rokbot-plugin-settings__title-line {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        margin-bottom: 4px;
      }
      .rokbot-plugin-settings__name {
        font-size: 14.5px;
        font-weight: 600;
        color: var(--color-text-primary, inherit);
      }
      .rokbot-plugin-settings__badge {
        display: inline-flex;
        align-items: center;
        padding: 2px 9px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
        line-height: 1.4;
      }
      .rokbot-plugin-settings__badge[data-tone="ok"] { background: rgba(34, 197, 94, 0.16); color: #16a34a; }
      .rokbot-plugin-settings__badge[data-tone="warn"] { background: rgba(245, 158, 11, 0.18); color: #d97706; }
      .rokbot-plugin-settings__badge[data-tone="busy"] { background: rgba(59, 130, 246, 0.16); color: #2563eb; }
      .rokbot-plugin-settings__badge[data-tone="idle"] { background: rgba(148, 163, 184, 0.18); color: var(--color-text-secondary, #64748b); }
      .rokbot-plugin-settings__desc {
        font-size: 12.5px;
        line-height: 1.55;
        color: var(--color-text-secondary, #888);
      }
      .rokbot-plugin-settings__engines {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 10px;
      }
      .rokbot-plugin-settings__engine-chip {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 3px 9px;
        border-radius: 999px;
        font-size: 11px;
        background: rgba(148, 163, 184, 0.08);
        border: 1px solid var(--border-color, rgba(128, 128, 128, 0.24));
      }
      .rokbot-plugin-settings__dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: #94a3b8;
      }
      .rokbot-plugin-settings__dot.is-online { background: #16a34a; }
      .rokbot-plugin-settings__actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin-top: 12px;
        padding-left: 56px;
      }
      .rokbot-plugin-settings__btn {
        appearance: none;
        border: 1px solid var(--border-color, rgba(128, 128, 128, 0.28));
        border-radius: 9px;
        padding: 6px 13px;
        font-size: 12.5px;
        font-weight: 500;
        cursor: pointer;
        background: transparent;
        color: inherit;
      }
      .rokbot-plugin-settings__btn--primary {
        background: var(--accent-color, #2563eb);
        border-color: transparent;
        color: #ffffff;
      }
      .rokbot-plugin-settings__btn:disabled { opacity: 0.55; cursor: default; }
      .rokbot-plugin-settings__path {
        margin-top: 6px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px;
        color: var(--color-text-secondary, #888);
        word-break: break-all;
      }
      .rokbot-plugin-settings__config-row {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-top: 8px;
        font-size: 12px;
      }
      .rokbot-plugin-settings__select {
        border: 1px solid var(--border-color, rgba(128, 128, 128, 0.28));
        border-radius: 8px;
        padding: 4px 8px;
        font-size: 12px;
        background: transparent;
        color: inherit;
      }
      .rokbot-plugin-settings__toggle {
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 12px;
        cursor: pointer;
      }
      .rokbot-plugin-settings__error {
        margin-top: 8px;
        padding: 8px 10px;
        border-radius: 8px;
        font-size: 12px;
        background: rgba(239, 68, 68, 0.12);
        color: #dc2626;
      }
      .rokbot-plugin-settings__tabs {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 4px;
        border-radius: 11px;
        border: 1px solid var(--border-color, rgba(128, 128, 128, 0.22));
        background: var(--surface-secondary, rgba(128, 128, 128, 0.06));
        margin-bottom: 12px;
      }
      .rokbot-plugin-settings__tab {
        appearance: none;
        border: 0;
        background: transparent;
        color: var(--color-text-secondary, #64748b);
        border-radius: 8px;
        padding: 6px 14px;
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
      }
      .rokbot-plugin-settings__tab.is-active {
        background: var(--color-bg-elevated, #ffffff);
        color: var(--color-text-primary, inherit);
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
      }
      .rokbot-plugin-settings__mkt-bar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        margin-bottom: 12px;
      }
      .rokbot-plugin-settings__search {
        flex: 1 1 220px;
        min-width: 180px;
        border: 1px solid var(--border-color, rgba(128, 128, 128, 0.28));
        border-radius: 10px;
        padding: 7px 12px;
        font-size: 13px;
        background: transparent;
        color: inherit;
      }
      .rokbot-plugin-settings__chips {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-bottom: 12px;
      }
      .rokbot-plugin-settings__chip-btn {
        appearance: none;
        border: 1px solid var(--border-color, rgba(128, 128, 128, 0.24));
        border-radius: 999px;
        padding: 4px 12px;
        font-size: 12px;
        background: transparent;
        color: inherit;
        cursor: pointer;
      }
      .rokbot-plugin-settings__chip-btn.is-active {
        background: var(--accent-color, #2563eb);
        border-color: transparent;
        color: #ffffff;
      }
      .rokbot-plugin-settings__registries {
        margin-top: 14px;
        padding: 12px 14px;
        border: 1px dashed var(--border-color, rgba(128, 128, 128, 0.28));
        border-radius: 14px;
      }
      .rokbot-plugin-settings__reg-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 0;
        font-size: 12px;
      }
    `;
    doc.head.appendChild(style);
  }

  function installPluginSettings({ document: doc = globalThis.document, window: win = globalThis.window, locale: initialLocale = '', api: explicitApi = null } = {}) {
    if (!doc || !win) return { sync() {}, openPage() {}, closePage() {}, setLocale() {}, refresh() {}, destroy() {} };
    let locale = typeof initialLocale === 'string' ? initialLocale : '';
    let snapshot = null;
    let activeTab = 'installed';
    let marketData = null;
    let marketQuery = '';
    let marketCategory = 'all';
    let marketLoading = false;
    let registriesOpen = false;
    let registryUrlDraft = '';
    let actionError = null;
    let busyKey = null;
    let destroyed = false;
    let navButton = null;
    let page = null;
    let open = false;
    let swapped = null;
    let look = {};
    let observer = null;
    let unsubscribe = null;
    let syncing = false;

    const isZh = () => isZhLocale(locale || doc.documentElement?.lang || win?.navigator?.language || '', doc);
    const tr = (cn, en) => (isZh() ? cn : en);
    const api = () => explicitApi || win.localBot;

    async function refreshMarketplace() {
      const localBot = api();
      if (typeof localBot?.getMarketplace !== 'function') return null;
      marketLoading = true;
      if (open && activeTab === 'marketplace') renderPageContent();
      try {
        const res = await localBot.getMarketplace({ q: marketQuery, category: marketCategory });
        if (!destroyed && res) {
          marketData = res;
          actionError = null;
        }
        return res;
      } catch (err) {
        if (!destroyed) actionError = err?.message || String(err);
        return null;
      } finally {
        marketLoading = false;
        if (!destroyed && open && activeTab === 'marketplace') renderPageContent();
      }
    }

    async function refresh() {
      const localBot = api();
      if (typeof localBot?.getPlugins !== 'function') return null;
      try {
        const next = await localBot.getPlugins();
        if (!destroyed && next) {
          snapshot = next;
          actionError = null;
          if (open) renderPageContent();
        }
        return next;
      } catch (err) {
        if (!destroyed) {
          actionError = err?.message || String(err);
          if (open) renderPageContent();
        }
        return null;
      }
    }

    async function withBusy(key, fn) {
      if (busyKey) return;
      busyKey = key;
      actionError = null;
      if (open) renderPageContent();
      try {
        await fn();
        await refresh();
        if (activeTab === 'marketplace') await refreshMarketplace();
      } catch (err) {
        actionError = err?.message || String(err);
      } finally {
        busyKey = null;
        if (open) renderPageContent();
      }
    }

    function populateSection(section, currentLook) {
      const zh = isZh();
      ensureStyle(doc);
      section.setAttribute(SECTION_LOCALE_ATTR, zh ? 'zh' : 'en');
      section.replaceChildren();

      let heading;
      if (currentLook?.title && typeof currentLook.title.cloneNode === 'function') {
        heading = currentLook.title.cloneNode(false);
      } else {
        heading = doc.createElement('h3');
        heading.className = 'rokbot-sug-settings__heading';
      }
      heading.textContent = tr('扩展插件与本地编码代理', 'Plugins & Local Coding Agents');
      section.appendChild(heading);

      const plugins = Array.isArray(snapshot?.plugins) ? snapshot.plugins : [];

      const hero = doc.createElement('div');
      hero.className = 'rokbot-plugin-settings__hero';
      hero.setAttribute('data-rokbot-plugin-hero', '1');
      const heroIcon = buildPluginIconEl(doc, null, { marketplaceHero: true });
      const heroCopy = doc.createElement('div');
      heroCopy.className = 'rokbot-plugin-settings__hero-copy';
      const heroTitleRow = doc.createElement('div');
      heroTitleRow.className = 'rokbot-plugin-settings__title-line';
      const heroTitle = doc.createElement('span');
      heroTitle.className = 'rokbot-plugin-settings__name';
      heroTitle.textContent = tr('插件市场', 'Plugin Marketplace');
      const heroExpBadge = doc.createElement('span');
      heroExpBadge.className = 'rokbot-plugin-settings__badge';
      heroExpBadge.setAttribute('data-tone', 'warn');
      heroExpBadge.textContent = tr('实验性质', 'Experimental');
      heroTitleRow.append(heroTitle, heroExpBadge);
      const heroDesc = doc.createElement('div');
      heroDesc.className = 'rokbot-plugin-settings__desc';
      heroDesc.textContent = tr(
        '在本机管理桌面插件、图标与编码工作台能力，接口仍在快速迭代。',
        'Manage local desktop extensions, icons, and coding workbench capabilities.',
      );
      heroCopy.append(heroTitleRow, heroDesc);
      const enabledCount = plugins.filter(p => p?.enabled).length;
      const heroStats = doc.createElement('span');
      heroStats.className = 'rokbot-plugin-settings__hero-stats';
      heroStats.textContent = tr(`已启用 ${enabledCount} / ${plugins.length}`, `${enabledCount} / ${plugins.length} active`);
      hero.append(heroIcon, heroCopy, heroStats);
      section.appendChild(hero);

      const localBot = api();
      if (typeof localBot?.getMarketplace === 'function') {
        const tabs = doc.createElement('div');
        tabs.className = 'rokbot-plugin-settings__tabs';
        tabs.setAttribute('data-rokbot-plugin-tabs', '1');
        for (const [key, label] of [
          ['installed', tr('已安装', 'Installed')],
          ['marketplace', tr('插件市场', 'Marketplace')],
        ]) {
          const tb = doc.createElement('button');
          tb.type = 'button';
          tb.className = `rokbot-plugin-settings__tab${activeTab === key ? ' is-active' : ''}`;
          tb.setAttribute('data-plugin-tab', key);
          tb.textContent = label;
          tb.addEventListener('click', () => {
            if (activeTab === key) return;
            activeTab = key;
            renderPageContent();
            if (key === 'marketplace') void refreshMarketplace();
          });
          tabs.appendChild(tb);
        }
        section.appendChild(tabs);
      }

      if (activeTab === 'marketplace') {
        const mktBar = doc.createElement('div');
        mktBar.className = 'rokbot-plugin-settings__mkt-bar';
        const searchInput = doc.createElement('input');
        searchInput.type = 'search';
        searchInput.className = 'rokbot-plugin-settings__search';
        searchInput.setAttribute('data-marketplace-search', '1');
        searchInput.placeholder = tr('搜索插件名称、作者、标签或能力...', 'Search plugins by name, author, tag...');
        searchInput.value = marketQuery;
        searchInput.addEventListener('input', () => {
          marketQuery = searchInput.value;
          void refreshMarketplace();
        });
        const regToggleBtn = doc.createElement('button');
        regToggleBtn.type = 'button';
        regToggleBtn.className = 'rokbot-plugin-settings__btn';
        regToggleBtn.setAttribute('data-marketplace-registries-btn', '1');
        regToggleBtn.textContent = tr('第三方插件源', 'Registries');
        regToggleBtn.addEventListener('click', () => {
          registriesOpen = !registriesOpen;
          renderPageContent();
        });
        mktBar.append(searchInput, regToggleBtn);
        section.appendChild(mktBar);

        const chips = doc.createElement('div');
        chips.className = 'rokbot-plugin-settings__chips';
        for (const [ckey, clabel] of [
          ['all', tr('全部', 'All')],
          ['development', tr('开发', 'Development')],
          ['automation', tr('自动化', 'Automation')],
          ['productivity', tr('效率', 'Productivity')],
          ['utilities', tr('工具', 'Utilities')],
        ]) {
          const cbtn = doc.createElement('button');
          cbtn.type = 'button';
          cbtn.className = `rokbot-plugin-settings__chip-btn${marketCategory === ckey ? ' is-active' : ''}`;
          cbtn.textContent = clabel;
          cbtn.addEventListener('click', () => {
            marketCategory = ckey;
            void refreshMarketplace();
          });
          chips.appendChild(cbtn);
        }
        section.appendChild(chips);

        const list = doc.createElement('div');
        list.className = 'rokbot-plugin-settings__list';
        const items = Array.isArray(marketData?.items) ? marketData.items : [];
        if (marketLoading && items.length === 0) {
          const empty = doc.createElement('div');
          empty.className = 'rokbot-plugin-settings__card';
          empty.textContent = tr('正在加载插件市场目录…', 'Loading marketplace catalog…');
          list.appendChild(empty);
        } else if (items.length === 0) {
          const empty = doc.createElement('div');
          empty.className = 'rokbot-plugin-settings__card';
          empty.textContent = tr('未找到匹配的插件。', 'No matching plugins found.');
          list.appendChild(empty);
        } else {
          for (const item of items) {
            const card = doc.createElement('div');
            card.className = `${currentLook?.card || ''} rokbot-plugin-settings__card`.trim();
            card.setAttribute('data-marketplace-plugin-id', item.id);
            const top = doc.createElement('div');
            top.className = 'rokbot-plugin-settings__top';
            const lead = doc.createElement('div');
            lead.className = 'rokbot-plugin-settings__lead';
            const iconEl = buildPluginIconEl(doc, item);
            const copyWrap = doc.createElement('div');
            copyWrap.className = 'rokbot-plugin-settings__copy';
            const titleLine = doc.createElement('div');
            titleLine.className = 'rokbot-plugin-settings__title-line';
            const nameEl = doc.createElement('span');
            nameEl.className = 'rokbot-plugin-settings__name';
            const itemName = typeof item.name === 'object' ? (zh ? (item.name.zh || item.name.en) : (item.name.en || item.name.zh)) : item.name;
            nameEl.textContent = itemName || item.id;
            const verEl = doc.createElement('span');
            verEl.className = 'rokbot-plugin-settings__badge';
            verEl.setAttribute('data-tone', item.builtin ? 'ok' : 'idle');
            verEl.textContent = `v${item.version || '1.0.0'} · ${item.builtin ? tr('内置', 'Built-in') : (item.author || 'Community')}`;
            titleLine.append(nameEl, verEl);
            if (item.experimental) {
              const expTag = doc.createElement('span');
              expTag.className = 'rokbot-plugin-settings__badge';
              expTag.setAttribute('data-tone', 'warn');
              expTag.textContent = tr('实验性质', 'Experimental');
              titleLine.appendChild(expTag);
            }
            const descEl = doc.createElement('div');
            descEl.className = 'rokbot-plugin-settings__desc';
            descEl.textContent = typeof item.description === 'object'
              ? (zh ? (item.description.zh || item.description.en) : (item.description.en || item.description.zh))
              : (item.description || '');
            copyWrap.append(titleLine, descEl);
            lead.append(iconEl, copyWrap);
            top.appendChild(lead);

            const actBtn = doc.createElement('button');
            actBtn.type = 'button';
            if (item.builtin) {
              actBtn.className = 'rokbot-plugin-settings__btn';
              actBtn.disabled = true;
              actBtn.textContent = tr('已内置', 'Preinstalled');
            } else if (item.installed) {
              actBtn.className = 'rokbot-plugin-settings__btn';
              actBtn.disabled = Boolean(busyKey) || typeof localBot?.uninstallPlugin !== 'function';
              actBtn.textContent = busyKey === `uninstall:${item.id}` ? tr('卸载中…', 'Removing…') : tr('卸载', 'Uninstall');
              actBtn.addEventListener('click', () => {
                void withBusy(`uninstall:${item.id}`, () => localBot.uninstallPlugin({ pluginId: item.id }));
              });
            } else {
              actBtn.className = 'rokbot-plugin-settings__btn rokbot-plugin-settings__btn--primary';
              actBtn.disabled = Boolean(busyKey) || typeof localBot?.installPlugin !== 'function';
              actBtn.textContent = busyKey === `install:${item.id}` ? tr('安装中…', 'Installing…') : tr('安装', 'Install');
              actBtn.addEventListener('click', () => {
                void withBusy(`install:${item.id}`, () => localBot.installPlugin({ pluginId: item.id, registryUrl: item.registryUrl }));
              });
            }
            top.appendChild(actBtn);
            card.appendChild(top);
            list.appendChild(card);
          }
        }

        if (registriesOpen && typeof localBot?.pluginRegistries === 'function') {
          const regBox = doc.createElement('div');
          regBox.className = 'rokbot-plugin-settings__registries';
          const regTitle = doc.createElement('div');
          regTitle.className = 'rokbot-plugin-settings__name';
          regTitle.textContent = tr('第三方开放插件市场源 (HTTPS JSON)', 'Third-Party Marketplace Registries');
          regBox.appendChild(regTitle);
          for (const reg of marketData?.registries || []) {
            const row = doc.createElement('div');
            row.className = 'rokbot-plugin-settings__reg-row';
            const lbl = doc.createElement('span');
            lbl.textContent = `${reg.name} (${reg.url})`;
            row.appendChild(lbl);
            if (!reg.builtin) {
              const rmBtn = doc.createElement('button');
              rmBtn.type = 'button';
              rmBtn.className = 'rokbot-plugin-settings__btn';
              rmBtn.textContent = tr('移除', 'Remove');
              rmBtn.addEventListener('click', () => {
                void withBusy(`reg-rm:${reg.url}`, () => localBot.pluginRegistries({ action: 'remove', url: reg.url }));
              });
              row.appendChild(rmBtn);
            }
            regBox.appendChild(row);
          }
          const addRow = doc.createElement('div');
          addRow.className = 'rokbot-plugin-settings__mkt-bar';
          const urlIn = doc.createElement('input');
          urlIn.type = 'url';
          urlIn.className = 'rokbot-plugin-settings__search';
          urlIn.placeholder = 'https://example.com/rokbot-plugins.json';
          urlIn.value = registryUrlDraft;
          urlIn.addEventListener('input', () => { registryUrlDraft = urlIn.value; });
          const addBtn = doc.createElement('button');
          addBtn.type = 'button';
          addBtn.className = 'rokbot-plugin-settings__btn rokbot-plugin-settings__btn--primary';
          addBtn.textContent = tr('添加源', 'Add Registry');
          addBtn.addEventListener('click', () => {
            const u = registryUrlDraft.trim();
            if (!u) return;
            registryUrlDraft = '';
            void withBusy('reg-add', () => localBot.pluginRegistries({ action: 'add', url: u }));
          });
          addRow.append(urlIn, addBtn);
          regBox.appendChild(addRow);
          list.appendChild(regBox);
        }

        if (actionError) {
          const errBox = doc.createElement('div');
          errBox.className = 'rokbot-plugin-settings__error';
          errBox.textContent = String(actionError);
          list.appendChild(errBox);
        }
        section.appendChild(list);
        return;
      }

      const list = doc.createElement('div');
      list.className = 'rokbot-plugin-settings__list';

      if (plugins.length === 0) {
        const card = doc.createElement('div');
        card.className = `${currentLook?.card || ''} rokbot-plugin-settings__card`.trim();
        const desc = doc.createElement('div');
        desc.className = 'rokbot-plugin-settings__desc';
        desc.textContent = snapshot
          ? tr('当前平台暂无可用的本机插件。', 'No desktop plugins available on this platform.')
          : tr('正在加载本机插件状态…', 'Loading desktop plugin host status…');
        card.appendChild(desc);
        if (actionError) {
          const errBox = doc.createElement('div');
          errBox.className = 'rokbot-plugin-settings__error';
          errBox.textContent = String(actionError);
          card.appendChild(errBox);
        }
        list.appendChild(card);
        section.appendChild(list);
        return;
      }

      const localBotInstalled = api();
      for (const plugin of plugins) {
        const card = doc.createElement('div');
        card.className = `${currentLook?.card || ''} rokbot-plugin-settings__card`.trim();
        card.setAttribute('data-rokbot-plugin-id', plugin.id);

        const copy = pluginCopy(plugin, zh);
        const badgeInfo = formatBadge(plugin, zh);

        const top = doc.createElement('div');
        top.className = 'rokbot-plugin-settings__top';

        const lead = doc.createElement('div');
        lead.className = 'rokbot-plugin-settings__lead';
        const iconEl = buildPluginIconEl(doc, plugin);

        const copyWrap = doc.createElement('div');
        copyWrap.className = 'rokbot-plugin-settings__copy';

        const titleLine = doc.createElement('div');
        titleLine.className = 'rokbot-plugin-settings__title-line';

        const nameEl = doc.createElement('span');
        nameEl.className = 'rokbot-plugin-settings__name';
        nameEl.textContent = copy.name;

        const badge = doc.createElement('span');
        badge.className = 'rokbot-plugin-settings__badge';
        badge.setAttribute('data-tone', badgeInfo.tone);
        badge.textContent = badgeInfo.label;

        titleLine.append(nameEl, badge);
        if (plugin?.experimental) {
          const expTag = doc.createElement('span');
          expTag.className = 'rokbot-plugin-settings__badge';
          expTag.setAttribute('data-tone', 'warn');
          expTag.textContent = tr('实验性质', 'Experimental');
          titleLine.append(expTag);
        }

        const descEl = doc.createElement('div');
        descEl.className = 'rokbot-plugin-settings__desc';
        descEl.textContent = copy.desc;

        copyWrap.append(titleLine, descEl);
        lead.append(iconEl, copyWrap);

        if (plugin.id === 'coding-agents' && plugin.status?.engines) {
          const enginesRow = doc.createElement('div');
          enginesRow.className = 'rokbot-plugin-settings__engines';
          for (const key of ['antigravity', 'claude', 'codex']) {
            const info = plugin.status.engines[key];
            const chip = doc.createElement('span');
            chip.className = 'rokbot-plugin-settings__engine-chip';
            const dot = doc.createElement('span');
            dot.className = `rokbot-plugin-settings__dot${info?.available ? ' is-online' : ''}`;
            const label = doc.createElement('span');
            const displayName = key === 'antigravity' ? 'Antigravity' : key === 'claude' ? 'Claude Code' : 'Codex';
            label.textContent = `${displayName}: ${info?.available ? tr('已检测', 'Ready') : tr('未安装', 'Missing')}`;
            chip.append(dot, label);
            enginesRow.appendChild(chip);
          }
          copyWrap.appendChild(enginesRow);
        }

        if (plugin.id === 'cua-driver') {
          if (plugin.status?.executable) {
            const pathEl = doc.createElement('div');
            pathEl.className = 'rokbot-plugin-settings__path';
            pathEl.textContent = String(plugin.status.executable);
            copyWrap.appendChild(pathEl);
          }
          if (typeof localBot?.updatePluginConfig === 'function') {
            const cfgRow = doc.createElement('div');
            cfgRow.className = 'rokbot-plugin-settings__config-row';
            const cfgLbl = doc.createElement('span');
            cfgLbl.textContent = tr('图形控制模式：', 'GUI backend:');
            const sel = doc.createElement('select');
            sel.className = 'rokbot-plugin-settings__select';
            sel.setAttribute('data-cua-backend-select', '1');
            sel.disabled = Boolean(busyKey);
            const currentMode = plugin.config?.computerBackendMode || snapshot?.computerBackendMode || 'auto';
            const modeLabels = [
              ['auto', tr('自动（优先 Cua Driver）', 'Auto (Prefer Cua)')],
              ['cua', tr('仅 Cua Driver', 'Cua Driver only')],
              ['native', tr('仅系统原生辅助', 'Native helper only')],
              ['both', tr('同时启用', 'Both')],
            ];
            for (const [val, text] of modeLabels) {
              const opt = doc.createElement('option');
              opt.value = val;
              opt.textContent = text;
              if (val === currentMode) opt.selected = true;
              sel.appendChild(opt);
            }
            sel.addEventListener('change', () => {
              void withBusy(`cfg:${plugin.id}`, () => localBot.updatePluginConfig(plugin.id, { computerBackendMode: sel.value }));
            });
            cfgRow.append(cfgLbl, sel);
            copyWrap.appendChild(cfgRow);
          }
        }

        const toggleWrap = doc.createElement('label');
        toggleWrap.className = 'rokbot-plugin-settings__toggle';
        const toggleInput = doc.createElement('input');
        toggleInput.type = 'checkbox';
        toggleInput.checked = Boolean(plugin.enabled);
        toggleInput.disabled = Boolean(busyKey) || typeof localBot?.togglePlugin !== 'function';
        toggleInput.addEventListener('change', () => {
          void withBusy(`toggle:${plugin.id}`, () => localBot.togglePlugin(plugin.id, toggleInput.checked));
        });
        const toggleText = doc.createElement('span');
        toggleText.textContent = plugin.enabled ? tr('已启用', 'On') : tr('已停用', 'Off');
        toggleWrap.append(toggleInput, toggleText);

        top.append(lead, toggleWrap);
        card.appendChild(top);

        const actionsRow = doc.createElement('div');
        actionsRow.className = 'rokbot-plugin-settings__actions';

        if (plugin.ui?.path && typeof localBotInstalled?.openPluginUi === 'function') {
          const openBtn = doc.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'rokbot-plugin-settings__btn rokbot-plugin-settings__btn--primary';
          openBtn.textContent = plugin.id === 'coding-agents'
            ? tr('打开编码工作台', 'Open Coding Workbench')
            : tr('打开插件界面', 'Open Plugin UI');
          openBtn.disabled = !plugin.enabled || Boolean(busyKey);
          openBtn.addEventListener('click', () => {
            void withBusy(`open:${plugin.id}`, () => localBotInstalled.openPluginUi(plugin.id));
          });
          actionsRow.appendChild(openBtn);
        }
        if (plugin.removable && typeof localBotInstalled?.uninstallPlugin === 'function') {
          const rmBtn = doc.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'rokbot-plugin-settings__btn';
          rmBtn.textContent = tr('卸载插件', 'Uninstall');
          rmBtn.disabled = Boolean(busyKey);
          rmBtn.addEventListener('click', () => {
            void withBusy(`uninstall:${plugin.id}`, () => localBotInstalled.uninstallPlugin({ pluginId: plugin.id }));
          });
          actionsRow.appendChild(rmBtn);
        }

        if (Array.isArray(plugin.actions)) {
          for (const action of plugin.actions) {
            if (!action?.id || typeof localBot?.runPluginAction !== 'function') continue;
            if (Array.isArray(action.platforms) && snapshot?.platform && !action.platforms.includes(snapshot.platform)) continue;
            if (plugin.id === 'cua-driver' && action.id === 'open-permissions') {
              if (!plugin.status?.installed) continue;
              const mkPermBtn = (target, dataAttr, label) => {
                const pBtn = doc.createElement('button');
                pBtn.type = 'button';
                pBtn.className = 'rokbot-plugin-settings__btn';
                pBtn.setAttribute('data-cua-action', dataAttr);
                pBtn.textContent = label;
                pBtn.disabled = !plugin.enabled || Boolean(busyKey);
                pBtn.addEventListener('click', () => {
                  void withBusy(`action:${plugin.id}:${action.id}:${target}`, () => localBot.runPluginAction(plugin.id, action.id, { target }));
                });
                actionsRow.appendChild(pBtn);
              };
              mkPermBtn('accessibility', 'perm-ax', tr('辅助功能权限', 'Accessibility Settings'));
              mkPermBtn('screen-recording', 'perm-sr', tr('屏幕录制权限', 'Screen Recording Settings'));
              continue;
            }
            if (plugin.id === 'cua-driver' && action.id === 'install' && plugin.status?.installed) continue;
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = `rokbot-plugin-settings__btn${plugin.id === 'cua-driver' && action.id === 'install' ? ' rokbot-plugin-settings__btn--primary' : ''}`;
            if (plugin.id === 'cua-driver') btn.setAttribute('data-cua-action', action.id);
            btn.textContent = action.id === 'refresh-engines'
              ? tr('重新检测 CLI', 'Detect CLIs')
              : action.id === 'install'
                ? (plugin.status?.installing ? tr('正在安装…', 'Installing…') : tr('一键安装 Cua Driver', 'Install Cua Driver'))
                : action.id === 'reload'
                  ? tr('刷新', 'Refresh')
                  : (action.label || action.id);
            btn.disabled = !plugin.enabled || Boolean(busyKey) || Boolean(plugin.id === 'cua-driver' && action.id === 'install' && plugin.status?.installing);
            btn.addEventListener('click', () => {
              void withBusy(`action:${plugin.id}:${action.id}`, () => localBot.runPluginAction(plugin.id, action.id, {}));
            });
            actionsRow.appendChild(btn);
          }
        }

        if (actionsRow.children.length > 0) {
          card.appendChild(actionsRow);
        }
        if (plugin.status?.error) {
          const pluginErr = doc.createElement('div');
          pluginErr.className = 'rokbot-plugin-settings__error';
          pluginErr.textContent = String(plugin.status.error);
          card.appendChild(pluginErr);
        }
        list.appendChild(card);
      }

      if (actionError) {
        const errBox = doc.createElement('div');
        errBox.className = 'rokbot-plugin-settings__error';
        errBox.textContent = String(actionError);
        list.appendChild(errBox);
      }

      section.appendChild(list);
    }

    function buildNavButton(nav) {
      const items = directNavItems(nav, navButton);
      const template = items.find(el => !isActiveNavItem(el)) || items[0];
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = template?.className || 'sand-settings-nav__item';
      btn.setAttribute(NAV_ATTR, '1');
      const iconWrap = doc.createElement('span');
      iconWrap.className = 'rokbot-sug-nav__icon';
      iconWrap.innerHTML = NAV_ICON_SVG;
      const svgEl = iconWrap.firstChild;
      const templateIcon = template?.querySelector?.('svg');
      if (svgEl && templateIcon?.getAttribute?.('class')) {
        svgEl.setAttribute('class', templateIcon.getAttribute('class'));
      }
      const label = doc.createElement('span');
      label.textContent = tr('插件管理', 'Manage plugins');
      btn.append(svgEl || iconWrap, label);
      btn.addEventListener('click', () => openPage());
      return btn;
    }

    function renderPageContent() {
      if (!page) return;
      const titleText = tr('插件', 'Plugins');
      const titleEl = page.querySelector?.('[data-rokbot-plugins-title="1"]');
      if (titleEl) titleEl.textContent = titleText;
      page.setAttribute('aria-label', titleText);
      const pane = page.querySelector?.('[data-rokbot-plugins-body="1"]');
      if (!pane) return;
      let section = pane.querySelector?.(`[${SECTION_ATTR}]`);
      if (!section) {
        section = doc.createElement('section');
        section.id = 'sand-setting-plugins';
        section.className = `${look.section || ''} rokbot-plugin-settings__section`.trim();
        section.setAttribute('data-setting-anchor', 'plugins');
        section.setAttribute(SECTION_ATTR, '1');
        pane.appendChild(section);
      }
      populateSection(section, look);
    }

    function mountPage(panel) {
      if (!panel) return;
      ensureStyle(doc);
      addClass(panel, PAGE_OPEN_CLASS);
      if (page && page.isConnected && page.parentElement === panel) {
        renderPageContent();
        return;
      }
      page?.remove?.();
      page = doc.createElement('div');
      page.className = PAGE_CLASS;
      page.setAttribute(PAGE_ATTR, '1');
      page.setAttribute('role', 'region');

      const { officialHeader, officialBody, officialPane } = findOfficialParts(panel, page);
      look = extractLook(officialPane);

      let header;
      if (officialHeader && typeof officialHeader.cloneNode === 'function') {
        header = officialHeader.cloneNode(true);
        header.querySelectorAll?.('button, input, select, a').forEach(el => el.remove?.());
        header.removeAttribute?.('id');
        const h2 = header.querySelector?.('h2') || header;
        h2.removeAttribute?.('id');
        h2.setAttribute('data-rokbot-plugins-title', '1');
        h2.textContent = '';
      } else {
        header = doc.createElement('div');
        header.className = 'rokbot-plugins-page__header';
        const h2 = doc.createElement('h2');
        h2.setAttribute('data-rokbot-plugins-title', '1');
        header.appendChild(h2);
      }
      addClass(header, 'rokbot-plugins-page__header');

      const body = doc.createElement('div');
      body.className = officialBody?.className || 'sand-settings-panel__body';
      addClass(body, 'rokbot-plugins-page__body');

      const pane = doc.createElement('div');
      pane.className = `${look.pane || 'sand-settings-pane'} rokbot-sug-settings`.trim();
      pane.setAttribute('data-rokbot-plugins-body', '1');
      body.appendChild(pane);

      page.append(header, body);
      const first = panel.firstElementChild || panel.children?.[0];
      if (first && String(first.tagName || '').toUpperCase() === 'BUTTON' && typeof first.after === 'function') {
        first.after(page);
      } else if (typeof panel.prepend === 'function') {
        panel.prepend(page);
      } else {
        panel.appendChild(page);
      }
      renderPageContent();
    }

    function openPage() {
      const layout = navButton?.closest?.('.sand-settings-layout') || doc.querySelector?.('.sand-settings-layout');
      const panel = layout?.querySelector?.('.sand-settings-panel');
      if (!layout || !panel) return;
      open = true;
      const nav = navButton?.parentElement || navButton?.parentNode;
      const items = nav ? directNavItems(nav, navButton) : [];
      const official = items.find(isActiveNavItem) || null;
      if (official && !swapped) {
        swapped = {
          el: official,
          className: official.className,
          ariaCurrent: official.getAttribute?.('aria-current') ?? null,
          dataActive: official.getAttribute?.('data-active') ?? null,
          activeIcon: official.querySelector?.('svg')?.getAttribute?.('class') ?? null,
        };
        const inactive = items.find(el => el !== official && !isActiveNavItem(el));
        if (navButton) navButton.className = official.className;
        if (inactive) official.className = inactive.className;
        official.removeAttribute?.('aria-current');
        official.removeAttribute?.('data-active');
        const ownIcon = navButton?.querySelector?.('svg');
        const inactiveIcon = inactive?.querySelector?.('svg')?.getAttribute?.('class');
        if (ownIcon && swapped.activeIcon) ownIcon.setAttribute('class', swapped.activeIcon);
        if (inactiveIcon) official.querySelector?.('svg')?.setAttribute?.('class', inactiveIcon);
      }
      navButton?.setAttribute?.('aria-current', 'page');
      navButton?.setAttribute?.('data-active', 'true');
      mountPage(panel);
      void refresh();
    }

    function closePage() {
      if (!open && !page) return;
      open = false;
      if (swapped?.el?.isConnected) {
        const nav = navButton?.parentElement || navButton?.parentNode;
        const items = nav ? directNavItems(nav, navButton) : [];
        const inactive = items.find(el => el !== swapped.el && !isActiveNavItem(el));
        swapped.el.className = swapped.className;
        if (swapped.ariaCurrent !== null) swapped.el.setAttribute('aria-current', swapped.ariaCurrent);
        if (swapped.dataActive !== null) swapped.el.setAttribute('data-active', swapped.dataActive);
        if (swapped.activeIcon) swapped.el.querySelector?.('svg')?.setAttribute?.('class', swapped.activeIcon);
        if (navButton && inactive) {
          navButton.className = inactive.className;
          const inactiveIcon = inactive.querySelector?.('svg')?.getAttribute?.('class');
          if (inactiveIcon) navButton.querySelector?.('svg')?.setAttribute?.('class', inactiveIcon);
        }
      }
      swapped = null;
      navButton?.removeAttribute?.('aria-current');
      navButton?.removeAttribute?.('data-active');
      const panel = page?.closest?.('.sand-settings-panel') || doc.querySelector?.('.sand-settings-panel');
      if (panel) removeClass(panel, PAGE_OPEN_CLASS);
      page?.remove?.();
      page = null;
    }

    function sync() {
      if (destroyed || syncing) return;
      syncing = true;
      try {
        const layout = doc.querySelector?.('.sand-settings-layout');
        const nav = layout?.querySelector?.('.sand-settings-nav');
        const panel = layout?.querySelector?.('.sand-settings-panel');
        if (!layout || !nav || !panel) {
          open = false;
          swapped = null;
          if (panel) removeClass(panel, PAGE_OPEN_CLASS);
          page?.remove?.();
          page = null;
          navButton?.remove?.();
          navButton = null;
          return;
        }

        if (!navButton || !navButton.isConnected || (navButton.parentElement || navButton.parentNode) !== nav) {
          navButton?.remove?.();
          navButton = buildNavButton(nav);
          nav.appendChild(navButton);
        } else {
          const span = navButton.children?.[navButton.children.length - 1];
          const nextLabel = tr('插件管理', 'Manage plugins');
          if (span && span.textContent !== nextLabel) span.textContent = nextLabel;
        }

        if (open) {
          const otherActive = directNavItems(nav, navButton).some(
            el => el !== swapped?.el && isActiveNavItem(el),
          );
          if (otherActive) {
            closePage();
            return;
          }
          if (!page || !page.isConnected) mountPage(panel);
          if (swapped?.el?.isConnected && isActiveNavItem(swapped.el)) {
            swapped.el.removeAttribute?.('aria-current');
            swapped.el.removeAttribute?.('data-active');
          }
        }
      } finally {
        observer?.takeRecords?.();
        syncing = false;
      }
    }

    const onNavClick = ev => {
      const target = ev?.target;
      if (!target || typeof target.closest !== 'function') return;
      const item = target.closest('.sand-settings-nav__item');
      if (item) {
        if (item === navButton || item.closest?.(`[${NAV_ATTR}]`)) return;
        closePage();
        Promise.resolve().then(sync);
        return;
      }
      const row = target.closest('.rokbot-settings-nav-list__row');
      if (row) {
        if (row.getAttribute?.('data-rokbot-settings-row') === 'plugins') return;
        closePage();
        Promise.resolve().then(sync);
        return;
      }
      const groupBtn = target.closest('.rokbot-settings-nav-list__group');
      if (groupBtn) {
        const section = groupBtn.closest('.rokbot-settings-nav-list__section');
        const ownRow = section?.querySelector?.('[data-rokbot-settings-row="plugins"]');
        const firstRow = section?.querySelector?.('.rokbot-settings-nav-list__row');
        if (!ownRow || (firstRow && firstRow !== ownRow)) {
          closePage();
          Promise.resolve().then(sync);
        }
      }
    };
    doc.addEventListener?.('click', onNavClick, true);

    const localBot = api();
    if (typeof localBot?.onPluginsChanged === 'function') {
      unsubscribe = localBot.onPluginsChanged(next => {
        if (destroyed || !next) return;
        snapshot = next;
        if (open) renderPageContent();
      });
    }

    const isOwnMutation = m => {
      const target = m?.target;
      if (!target || typeof target.closest !== 'function') return false;
      return Boolean(
        target.closest(`[${SECTION_ATTR}]`)
        || target.closest(`[${PAGE_ATTR}]`)
        || target.closest(`[${NAV_ATTR}]`)
        || target.closest('.rokbot-settings-nav-host')
        || target.closest('[data-rokbot-about-settings]')
        || target.closest('[data-rokbot-about-page]')
        || target.closest('[data-rokbot-about-nav]')
        || target.closest('[data-rokbot-proactive-page]')
        || target.closest('[data-rokbot-proactive-nav]')
        || target.closest('[data-rokbot-settings-pane]')
        || target.closest('[data-rokbot-suggestions-page]')
        || target.closest('[data-rokbot-suggestions-nav]')
        || target.closest('[data-rokbot-migrate-settings]')
      );
    };

    let syncRaf = 0;
    const scheduleSync = () => {
      if (destroyed) return;
      const raf = win?.requestAnimationFrame || globalThis.requestAnimationFrame;
      if (typeof raf !== 'function') {
        sync();
        return;
      }
      if (syncRaf) return;
      syncRaf = raf(() => {
        syncRaf = 0;
        if (!destroyed) sync();
      });
    };

    const MO = win?.MutationObserver || globalThis.MutationObserver;
    if (typeof MO === 'function' && doc.documentElement) {
      observer = new MO(mutations => {
        if (mutations.every(isOwnMutation)) return;
        scheduleSync();
      });
      observer.observe(doc.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-selected', 'aria-current', 'data-active', 'class'],
      });
    }

    sync();
    void refresh();

    return {
      sync,
      openPage,
      closePage,
      setLocale(next) {
        const nextLocale = typeof next === 'string' ? next : '';
        if (nextLocale === locale) return;
        locale = nextLocale;
        if (open && page) renderPageContent();
        sync();
      },
      refresh,
      destroy() {
        destroyed = true;
        if (syncRaf) {
          (win?.cancelAnimationFrame || globalThis.cancelAnimationFrame)?.(syncRaf);
          syncRaf = 0;
        }
        observer?.disconnect?.();
        doc.removeEventListener?.('click', onNavClick, true);
        unsubscribe?.();
        closePage();
        navButton?.remove?.();
        navButton = null;
      },
    };
  }

  return {
    installPluginSettings,
  };
});
