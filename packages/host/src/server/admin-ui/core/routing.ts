export const ADMIN_UI_CORE_ROUTING_JS = `
  /* ==================== HASH ROUTER ==================== */
  function _syncPageSubTab(page, tab) {
    if (!tab) return;
    state.subTab[page] = tab;
    if (page === 'connectors') { state.connSubTab = tab; state.extSubTab = tab; }
    else if (page === 'diagnostics') state.diagSubTab = tab;
    else if (page === 'audit') state.auditSubTab = tab;
    else if (page === 'tasks') state.tasksSubTab = tab;
    else if (page === 'models') state.modelsSubTab = tab;
  }

  function parseHashRoute(rawHash) {
    var h = String(rawHash != null ? rawHash : (window.location.hash || '')).replace(/^#\\/?/, '');
    var qIdx = h.indexOf('?');
    var pathPart = qIdx >= 0 ? h.slice(0, qIdx) : h;
    var queryPart = qIdx >= 0 ? h.slice(qIdx + 1) : '';
    var segs = pathPart.split('/').map(function (s) {
      try { return decodeURIComponent(s).trim(); } catch (e) { return s.trim(); }
    }).filter(Boolean);
    var page = (segs[0] || '').toLowerCase();
    var tab = (segs[1] || '').toLowerCase();
    var query = {};
    if (queryPart) {
      queryPart.split('&').forEach(function (pair) {
        if (!pair) return;
        var eq = pair.indexOf('=');
        var k = eq >= 0 ? pair.slice(0, eq) : pair;
        var v = eq >= 0 ? pair.slice(eq + 1) : '';
        try { k = decodeURIComponent(k); v = decodeURIComponent(v.replace(/\\+/g, ' ')); } catch (e) {}
        if (k) query[k] = v;
      });
    }

    if (page === 'setup') {
      return { page: 'setup', tab: tab || 'admin', token: query.token || '', query: query };
    }
    if (page === 'network') {
      return { page: 'devices', tab: tab || '', token: '', query: query };
    }
    if (page === 'plugins') {
      return { page: 'connectors', tab: tab || 'plugins', token: '', query: query };
    }
    if (page === 'skills') {
      return { page: 'connectors', tab: tab || 'skills', token: '', query: query };
    }
    if (page === 'automations') {
      return { page: 'tasks', tab: tab || 'automations', token: '', query: query };
    }
    if (page === 'box' || page === 'sandbox') {
      return { page: 'execution', tab: tab || 'mode', token: '', query: query };
    }
    if (page === 'migrate' || page === 'migration') {
      return { page: 'diagnostics', tab: tab || 'migrate', token: '', query: query };
    }
    if (page === 'settings') {
      return { page: 'diagnostics', tab: tab || 'settings', token: '', query: query };
    }
    if (page === 'invites') {
      return { page: 'users', tab: tab || 'invites', token: '', query: query };
    }
    if (!page || VALID_PAGES.indexOf(page) === -1) {
      return { page: '', tab: '', token: query.token || '', query: query };
    }
    return { page: page, tab: tab, token: query.token || '', query: query };
  }

  var NAV_ALIASES = {
    network: ['devices', ''],
    plugins: ['connectors', 'plugins'],
    skills: ['connectors', 'skills'],
    automations: ['tasks', 'automations'],
    box: ['execution', 'mode'],
    sandbox: ['execution', 'mode'],
    migrate: ['diagnostics', 'migrate'],
    migration: ['diagnostics', 'migrate'],
    settings: ['diagnostics', 'settings'],
    invites: ['users', 'invites']
  };

  function navigate(page, tab, opts) {
    opts = opts || {};
    var resolvedAlias = NAV_ALIASES[page];
    if (resolvedAlias) {
      page = resolvedAlias[0];
      if (!tab && resolvedAlias[1]) tab = resolvedAlias[1];
    }
    var targetPage = page === 'setup' ? 'setup' : (VALID_PAGES.indexOf(page) !== -1 ? page : 'overview');
    if (targetPage === 'setup') {
      state.setupWizardActive = true;
      var stepMap = { admin: 1, model: 2, execution: 3, done: 4 };
      if (tab && stepMap[tab]) state.setupStep = stepMap[tab];
      state.sidebarOpen = false;
      var setupHash = '#/' + targetPage + (tab ? '/' + encodeURIComponent(tab) : '');
      if (window.location.hash !== setupHash) {
        if (opts.replace && window.history && window.history.replaceState) {
          window.history.replaceState(null, '', setupHash);
        } else {
          window.location.hash = setupHash;
        }
      }
      if (typeof render === 'function') render();
      return;
    }

    state.page = targetPage;
    try { localStorage.setItem(NAV_KEY, targetPage); } catch (e) {}
    if (tab) _syncPageSubTab(targetPage, tab);
    state.sidebarOpen = false;

    var hashStr = '#/' + targetPage + (tab ? '/' + encodeURIComponent(tab) : '');
    if (opts.query && typeof opts.query === 'object') {
      var pairs = [];
      Object.keys(opts.query).forEach(function (k) {
        if (opts.query[k] != null && opts.query[k] !== '') {
          pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(opts.query[k])));
        }
      });
      if (pairs.length > 0) hashStr += '?' + pairs.join('&');
    }
    if (window.location.hash !== hashStr) {
      if (opts.replace && window.history && window.history.replaceState) {
        window.history.replaceState(null, '', hashStr);
      } else {
        window.location.hash = hashStr;
      }
    }
    if (typeof render === 'function') render();
    if (!opts.skipLoad && state.authenticated && typeof loadPageData === 'function') {
      void loadPageData(targetPage);
    }
  }

  function syncRouteFromHash() {
    var route = parseHashRoute(window.location.hash);
    if (route.token) {
      state.setupToken = route.token;
    }
    if (route.page === 'setup') {
      if (!state.initialized) {
        state.setupWizardActive = true;
      }
      if (typeof render === 'function') render();
      return;
    }
    if (!route.page) return;
    var pageChanged = state.page !== route.page;
    state.page = route.page;
    try { localStorage.setItem(NAV_KEY, route.page); } catch (e) {}
    if (route.tab) _syncPageSubTab(route.page, route.tab);
    state.sidebarOpen = false;
    if (typeof render === 'function') render();
    if (pageChanged && state.authenticated && typeof loadPageData === 'function') {
      void loadPageData(route.page);
    }
  }
`;
