import { ADMIN_UI_CORE_JS } from './admin-ui-core.js';
import { ADMIN_UI_PROVIDER_ICONS_JS } from './provider-icons.js';
import { ADMIN_UI_PAGES_CAPABILITIES_JS } from './admin-ui-pages-capabilities.js';
import { ADMIN_UI_PAGES_OPS_JS } from './admin-ui-pages-ops.js';
import { ADMIN_UI_PAGES_PRIMARY_JS } from './admin-ui-pages-primary.js';
import { ADMIN_UI_SETUP_JS } from './admin-ui-setup.js';

export const ADMIN_SCRIPTS = `
(function () {
${ADMIN_UI_PROVIDER_ICONS_JS}
${ADMIN_UI_CORE_JS}
${ADMIN_UI_SETUP_JS}
${ADMIN_UI_PAGES_PRIMARY_JS}
${ADMIN_UI_PAGES_CAPABILITIES_JS}
${ADMIN_UI_PAGES_OPS_JS}

  /* ========================== SHELL, NAVIGATION & BOOT ========================== */

  function navGroups() {
    return [
      {
        label: t('工作台', 'Workspace'),
        items: [
          { id: 'overview', label: t('总览', 'Overview'), icon: 'overview' },
          { id: 'usage', label: t('用量统计', 'Usage'), icon: 'chart' },
          { id: 'tasks', label: t('任务与互动', 'Tasks & Proactive'), icon: 'tasks' }
        ]
      },
      {
        label: t('模型与能力', 'Capabilities'),
        items: [
          { id: 'models', label: t('模型与路由', 'Models & Routing'), icon: 'models' },
          { id: 'media', label: t('语音与媒体', 'Voice & Media'), icon: 'media' },
          { id: 'memory', label: t('长期记忆', 'Memory'), icon: 'memory' },
          { id: 'connectors', label: t('扩展与工具', 'Extensions & Tools'), icon: 'connectors' }
        ]
      },
      {
        label: t('Bot 与自动化', 'Bots & Automation'),
        items: [
          { id: 'bots', label: t('Bot 管理', 'Bots'), icon: 'bots' },
          { id: 'webhooks', label: t('Webhook 与事件', 'Webhooks & Events'), icon: 'webhook' }
        ]
      },
      {
        label: t('执行与接入', 'Execution & Access'),
        items: [
          { id: 'execution', label: t('执行环境', 'Execution'), icon: 'box' },
          { id: 'devices', label: t('设备与网络', 'Devices & Network'), icon: 'devices' },
          { id: 'updates', label: t('客户端更新', 'Client Updates'), icon: 'update' }
        ]
      },
      {
        label: t('安全与系统', 'Security & System'),
        items: [
          { id: 'users', label: t('成员与邀请', 'Users & Invites'), icon: 'invite' },
          { id: 'audit', label: t('安全与审计', 'Security & Audit'), icon: 'shield' },
          { id: 'diagnostics', label: t('系统与迁移', 'System & Migration'), icon: 'diagnostics' }
        ]
      }
    ];
  }

  function renderActivePage() {
    if (state.page === 'overview') return renderOverviewPage();
    if (state.page === 'usage') return renderUsagePage();
    if (state.page === 'tasks') return renderTasksPage();
    if (state.page === 'bots') return renderBotsPage();
    if (state.page === 'models') return renderModelsPage();
    if (state.page === 'media') return renderMediaPage();
    if (state.page === 'memory') return renderMemoryPage();
    if (state.page === 'connectors') return renderConnectorsPage();
    if (state.page === 'plugins') return renderPluginsPage();
    if (state.page === 'webhooks') return renderWebhooksPage();
    if (state.page === 'execution') return renderExecutionPage();
    if (state.page === 'devices') return renderDevicesPage();
    if (state.page === 'updates') return renderUpdatesPage();
    if (state.page === 'users') return renderUsersPage();
    if (state.page === 'audit') return renderAuditPage();
    if (state.page === 'diagnostics') return renderDiagnosticsPage();
    return renderOverviewPage();
  }

  function bindPageEvents() {
    if (state.page === 'overview') bindOverviewEvents();
    else if (state.page === 'usage') bindUsageEvents();
    else if (state.page === 'tasks') bindTasksEvents();
    else if (state.page === 'bots') bindBotsEvents();
    else if (state.page === 'models') bindModelEvents();
    else if (state.page === 'media') bindMediaEvents();
    else if (state.page === 'memory') bindMemoryEvents();
    else if (state.page === 'connectors') bindConnectorEvents();
    else if (state.page === 'plugins') bindPluginsEvents();
    else if (state.page === 'webhooks') bindWebhooksEvents();
    else if (state.page === 'execution') bindExecutionEvents();
    else if (state.page === 'devices') bindDevicesEvents();
    else if (state.page === 'updates') bindUpdatesEvents();
    else if (state.page === 'users') bindUsersEvents();
    else if (state.page === 'audit') bindAuditEvents();
    else if (state.page === 'diagnostics') bindDiagnosticsEvents();
    else bindOverviewEvents();
  }

  async function loadPageData(page) {
    var target = page || state.page || 'overview';
    try {
      if (target === 'overview') await loadOverview();
      else if (target === 'usage') await loadUsage();
      else if (target === 'tasks') await loadTasks();
      else if (target === 'bots') await loadBots();
      else if (target === 'models') await loadModels();
      else if (target === 'media') await loadMedia();
      else if (target === 'memory') await loadMemory();
      else if (target === 'connectors') await loadConnectors();
      else if (target === 'plugins') await loadPlugins();
      else if (target === 'webhooks') await loadWebhooks();
      else if (target === 'execution') await loadExecution();
      else if (target === 'devices') await loadDevices();
      else if (target === 'updates') await loadUpdates();
      else if (target === 'users') await loadUsers();
      else if (target === 'audit') await loadAudit();
      else if (target === 'diagnostics') await loadDiagnostics();
      else await loadOverview();
    } catch (e) {
      toast((e && e.message) || t('加载失败', 'Load failed'), 'danger');
    }
    render();
  }

  function renderShell() {
    var dark = effectiveTheme() === 'dark';
    var privacyOn = Boolean(state.privacyMode);
    var groups = navGroups();
    var navHtml = groups.map(function (g) {
      return (
        '<div class="nav-group">' +
        '<div class="nav-group-label">' + esc(g.label) + '</div>' +
        g.items.map(function (it) {
          var isActive = state.page === it.id || (it.id === 'connectors' && state.page === 'plugins');
          var cls = 'nav-item' + (isActive ? ' active' : '');
          return (
            '<button type="button" class="' + cls + '" data-nav="' + esc(it.id) + '">' +
            RokBotSvg.icon(it.icon, 16) +
            '<span>' + esc(it.label) + '</span>' +
            '</button>'
          );
        }).join('') +
        '</div>'
      );
    }).join('');

    var uname = (state.user && (state.user.displayName || state.user.username)) || 'Admin';
    var uInit = String(uname).slice(0, 1).toUpperCase();
    var demoBadge = (state.status && state.status.demoLlm)
      ? '<span class="badge badge-warning">Demo LLM</span>'
      : '<span class="badge badge-success">Real LLM</span>';
    var hostVer = (state.status && state.status.hostVersion) || '0.1.13-native';
    var updInfo = typeof getUpdateBadgeInfo === 'function' ? getUpdateBadgeInfo() : null;

    return (
      '<div class="app-shell">' +
      (state.sidebarOpen ? '<div class="mobile-backdrop" id="mobileBackdrop"></div>' : '') +
      '<aside class="sidebar' + (state.sidebarOpen ? ' open' : '') + '" id="sidebar">' +
      '<div class="sidebar-top-wrap">' +
      '<div class="sidebar-top">' +
      '<div class="brand-row">' +
      RokBotSvg.livingLogo(32, 'sb-logo', true) +
      '<div class="brand-title"><span>RokBot</span><span class="brand-subtitle">Host</span></div>' +
      '</div>' +
      '<a href="/web/" class="btn btn-ghost btn-sm" title="' + esc(t('打开工作区', 'Open Web UI')) + '">' + RokBotSvg.icon('external', 15) + '</a>' +
      '</div>' +
      '<div id="topLeftUpdateWrap">' +
      (updInfo ? '<button type="button" class="sb-update-pill" id="topLeftUpdateBtn"><span class="sb-update-dot"></span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(updInfo.label) + '</span></button>' : '') +
      '</div>' +
      '</div>' +
      '<nav class="sidebar-nav" aria-label="' + esc(t('主导航', 'Primary navigation')) + '">' + navHtml + '</nav>' +
      '<div class="sidebar-bottom">' +
      '<div class="sidebar-controls">' +
      '<button type="button" class="pill-btn" id="sbThemeBtn" title="' + esc(t('切换主题', 'Toggle theme')) + '">' +
      RokBotSvg.icon(dark ? 'sun' : 'moon', 13) +
      '<span>' + esc(dark ? t('浅色', 'Light') : t('深色', 'Dark')) + '</span>' +
      '</button>' +
      '<button type="button" class="pill-btn' + (privacyOn ? ' active' : '') + '" id="sbPrivacyBtn" title="' + esc(t('隐私遮罩模式', 'Privacy mask mode')) + '" aria-pressed="' + (privacyOn ? 'true' : 'false') + '">' +
      RokBotSvg.icon(privacyOn ? 'eyeOff' : 'eye', 13) +
      '</button>' +
      langSelectHtml('sbLangSelect') +
      '</div>' +
      '<div class="row" style="justify-content:space-between;gap:6px">' +
      '<button type="button" class="badge" id="sbVersionBtn" style="cursor:pointer;border:none" title="' + esc(t('检查更新与更新日志', 'Check updates & changelog')) + '">' + esc(hostVer) + '</button>' +
      demoBadge +
      '</div>' +
      '<div class="user-strip">' +
      '<div class="user-meta">' +
      '<div class="user-avatar-dot">' + esc(uInit) + '</div>' +
      '<div style="min-width:0">' +
      '<div style="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" data-private="1">' + esc(uname) + '</div>' +
      '<div style="font-size:11px;color:var(--text-muted)">' + esc((state.user && state.user.role) || 'admin') + '</div>' +
      '</div>' +
      '</div>' +
      '<button type="button" class="btn btn-ghost btn-sm" id="logoutBtn" title="' + esc(t('退出登录', 'Log out')) + '">' + RokBotSvg.icon('logout', 15) + '</button>' +
      '</div>' +
      '</div>' +
      '</aside>' +
      '<div class="main-area">' +
      '<div class="mobile-header">' +
      '<button type="button" class="btn btn-ghost btn-sm" id="mobileMenuBtn" aria-label="' + esc(t('菜单', 'Menu')) + '">' + RokBotSvg.icon('menu', 18) + '</button>' +
      '<div class="brand-title"><span>RokBot</span><span class="brand-subtitle">Host</span></div>' +
      '<div class="row" style="gap:6px;align-items:center">' +
      '<span id="mobileTopUpdateWrap">' +
      (updInfo ? '<button type="button" class="mobile-update-btn" id="mobileTopUpdateBtn"><span class="sb-update-dot"></span><span>' + esc(t('更新', 'Update')) + '</span></button>' : '') +
      '</span>' +
      '<a href="/web/" class="btn btn-ghost btn-sm" title="' + esc(t('打开工作区', 'Open Web UI')) + '">' + RokBotSvg.icon('external', 16) + '</a>' +
      '</div>' +
      '</div>' +
      '<main class="page-container" id="pageContainer">' + renderActivePage() + '</main>' +
      '</div>' +
      '</div>'
    );
  }

  function bindShellEvents() {
    var navBtns = document.querySelectorAll('[data-nav]');
    for (var i = 0; i < navBtns.length; i++) {
      navBtns[i].onclick = function () {
        var next = this.getAttribute('data-nav');
        if (next) navigate(next);
      };
    }
    var sbTheme = document.getElementById('sbThemeBtn');
    if (sbTheme) sbTheme.onclick = toggleTheme;
    var sbPrivacy = document.getElementById('sbPrivacyBtn');
    if (sbPrivacy) sbPrivacy.onclick = togglePrivacy;
    var sbLang = document.getElementById('sbLangSelect');
    if (sbLang) sbLang.onchange = function () { void setLang(this.value); };
    var mobileBtn = document.getElementById('mobileMenuBtn');
    if (mobileBtn) mobileBtn.onclick = function () {
      state.sidebarOpen = !state.sidebarOpen;
      render();
    };
    var backdrop = document.getElementById('mobileBackdrop');
    if (backdrop) backdrop.onclick = function () {
      state.sidebarOpen = false;
      render();
    };
    var logoutBtn = document.getElementById('logoutBtn');
    if (logoutBtn) logoutBtn.onclick = async function () {
      try {
        await api('/logout', { method: 'POST' });
      } catch (e) {}
      state.authenticated = false;
      state.setupWizardActive = false;
      state.user = null;
      render();
    };
    var topUpdBtn = document.getElementById('topLeftUpdateBtn');
    if (topUpdBtn) topUpdBtn.onclick = function () { void openSystemUpdateModal(false); };
    var mobUpdBtn = document.getElementById('mobileTopUpdateBtn');
    if (mobUpdBtn) mobUpdBtn.onclick = function () { void openSystemUpdateModal(false); };
    var sbVerBtn = document.getElementById('sbVersionBtn');
    if (sbVerBtn) sbVerBtn.onclick = function () { void openSystemUpdateModal(true); };
    var pageContainer = document.getElementById('pageContainer');
    if (pageContainer) {
      pageContainer.addEventListener('click', function (ev) {
        var tEl = ev.target;
        var navEl = tEl && tEl.closest ? tEl.closest('[data-nav-go]') : null;
        if (!navEl) return;
        var targetPage = navEl.getAttribute('data-nav-go');
        var targetTab = navEl.getAttribute('data-nav-tab') || undefined;
        if (targetPage) {
          ev.preventDefault();
          navigate(targetPage, targetTab);
        }
      });
    }
  }

  function render() {
    closeAllCustomSelects();
    var root = document.getElementById('app');
    if (!root) return;
    var samePage = Boolean(
      state.authenticated &&
      !state.setupWizardActive &&
      state._lastRenderedPage === state.page
    );
    var savedWinX = 0;
    var savedWinY = 0;
    var savedSidebarTop = 0;
    var savedKeepScroll = {};
    if (samePage) {
      savedWinX = window.scrollX || document.documentElement.scrollLeft || 0;
      savedWinY = window.scrollY || document.documentElement.scrollTop || 0;
      var sbEl = root.querySelector('.sidebar-nav');
      if (sbEl) savedSidebarTop = sbEl.scrollTop || 0;
      var ksEls = root.querySelectorAll('[data-keep-scroll]');
      for (var ksi = 0; ksi < ksEls.length; ksi++) {
        var ksKey = ksEls[ksi].getAttribute('data-keep-scroll');
        if (ksKey) savedKeepScroll[ksKey] = ksEls[ksi].scrollTop || 0;
      }
    }
    if (!state.authenticated) {
      state._lastRenderedPage = '';
      if (!state.initialized) {
        root.innerHTML = renderSetupWizard();
        bindSetupWizardEvents();
      } else {
        root.innerHTML = renderLoginScreen();
        bindLoginEvents();
      }
    } else if (state.setupWizardActive) {
      state._lastRenderedPage = '';
      root.innerHTML = renderSetupWizard();
      bindSetupWizardEvents();
    } else {
      root.innerHTML = renderShell();
      bindShellEvents();
      bindPageEvents();
    }
    enhanceCustomSelects(root);
    enhanceCustomFileInputs(root);
    if (state.authenticated && !state.setupWizardActive) {
      if (samePage) {
        var sbAfter = root.querySelector('.sidebar-nav');
        if (sbAfter) sbAfter.scrollTop = savedSidebarTop;
        var ksAfter = root.querySelectorAll('[data-keep-scroll]');
        for (var ksa = 0; ksa < ksAfter.length; ksa++) {
          var keyAfter = ksAfter[ksa].getAttribute('data-keep-scroll');
          if (keyAfter && Object.prototype.hasOwnProperty.call(savedKeepScroll, keyAfter)) {
            ksAfter[ksa].scrollTop = savedKeepScroll[keyAfter];
          }
        }
        window.scrollTo(savedWinX, savedWinY);
      } else {
        state._lastRenderedPage = state.page;
        window.scrollTo(0, 0);
      }
    }
  }

  async function boot() {
    applyTheme();
    applyPrivacy();
    applyDocLocale(normalizeLang(state.lang));

    var initialRoute = parseHashRoute(window.location.hash);
    if (initialRoute.token) {
      state.setupToken = initialRoute.token;
    }
    if (initialRoute.page && initialRoute.page !== 'setup') {
      state.page = initialRoute.page;
      try { localStorage.setItem(NAV_KEY, initialRoute.page); } catch (e) {}
      if (initialRoute.tab) _syncPageSubTab(initialRoute.page, initialRoute.tab);
    }

    try {
      await loadAdminLocalePack(state.lang);
      var results = await Promise.all([
        api('/session'),
        api('/status').catch(function () { return { hostVersion: '0.1.10-native', demoLlm: true }; })
      ]);
      var sess = results[0] || {};
      state.initialized = sess.initialized !== false;
      state.authenticated = Boolean(sess.authenticated);
      state.user = sess.user || null;
      state.sessionMeta = {
        publicUrl: sess.publicUrl || window.location.origin,
        webLoginUrl: sess.webLoginUrl || '/web/login',
        webClientAvailable: sess.webClientAvailable !== false,
        isLocalRequest: sess.isLocalRequest !== false,
        setupTokenRequired: Boolean(sess.setupTokenRequired)
      };
      state.status = results[1] || state.status;
      if (!state.initialized) {
        state.setupWizardActive = true;
      }
    } catch (e) {
      state.authenticated = false;
    }

    window.addEventListener('hashchange', syncRouteFromHash);
    render();
    if (state.authenticated && !state.setupWizardActive) {
      await loadPageData(state.page);
      void loadSystemUpdatesOverview(false);
      if (!state.systemUpdateTimer) {
        state.systemUpdateTimer = setInterval(function () {
          void loadSystemUpdatesOverview(false);
        }, 15 * 60 * 1000);
      }
    }
  }

  boot();
})();
`;
