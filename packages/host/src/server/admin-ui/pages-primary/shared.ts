export const ADMIN_UI_PRIMARY_SHARED_JS = `
  /* ========================== PRIMARY PAGES: OVERVIEW, USAGE, TASKS, BOTS ========================== */

  function navGo(page, tab) {
    if (typeof navigate === 'function') {
      navigate(page, tab);
      return;
    }
    state.page = page;
    state.sidebarOpen = false;
    try { localStorage.setItem('rokbot_admin_page', page); } catch (e) {}
    if (tab && page === 'diagnostics') state.diagSubTab = tab;
    if (tab && page === 'tasks') state.tasksSubTab = tab;
    if (tab && page === 'connectors') { state.extSubTab = tab; state.connSubTab = tab; }
    if (tab && page === 'models') state.modelsSubTab = tab;
    render();
    if (typeof loadPageData === 'function') loadPageData(page);
  }

  function fmtBoxModeLabel(rawMode, defaultBox) {
    var m = String(rawMode || '').toLowerCase().trim();
    if (!m) return t('未配置', 'Not configured');
    if (m === 'local' || m === 'native') return t('本机 Box', 'Local Box');
    if (m === 'host') return t('宿主模式', 'Host Mode');
    if (m === 'none' || m === 'disabled' || m === 'off') return t('无 Box', 'No Box');
    if (m === 'remote' || m === 'ssh' || m === 'docker' || m === 'sandbox' || m === 'box') {
      if (defaultBox && defaultBox.kind === 'local') return t('本机 Box', 'Local Box');
      if (defaultBox && defaultBox.kind === 'instabox') return t('Instabox 云电脑', 'Instabox');
      if (defaultBox && defaultBox.kind === 'remote') return t('远程执行节点', 'Remote Node');
      return t('本机 / 容器 Box', 'Local / Container Box');
    }
    if (m === 'cua') return t('桌面 CUA', 'Desktop CUA');
    return String(rawMode);
  }

  function fmtDurationMs(ms) {
    var n = Number(ms || 0);
    if (!isFinite(n) || n <= 0) return '-';
    if (n < 1000) return Math.round(n) + 'ms';
    return (n / 1000).toFixed(n >= 10000 ? 1 : 2) + 's';
  }
`;
