export const ADMIN_UI_CORE_STATE_AND_PREFERENCES_JS = `
  var VALID_PAGES = [
    'overview', 'usage', 'tasks', 'bots', 'models', 'media', 'memory',
    'connectors', 'webhooks', 'execution', 'devices', 'updates',
    'users', 'audit', 'diagnostics'
  ];

  var _savedPrivacy = false;
  try { _savedPrivacy = localStorage.getItem(PRIVACY_KEY) === '1'; } catch (e) {}
  var _savedPage = 'overview';
  try { _savedPage = localStorage.getItem(NAV_KEY) || 'overview'; } catch (e) {}
  if (VALID_PAGES.indexOf(_savedPage) === -1) _savedPage = 'overview';

  var state = {
    updatesOverview: null,
    systemUpdateTimer: null,
    lang: normalizeLang((function () { try { return localStorage.getItem(LANG_KEY); } catch (e) { return null; } })() || 'zh-CN'),
    theme: (function () { try { return localStorage.getItem(THEME_KEY); } catch (e) { return null; } })() || 'auto',
    page: _savedPage,
    subTab: {},
    privacyMode: _savedPrivacy,
    authenticated: false,
    initialized: true,
    setupWizardActive: false,
    setupStep: 1,
    setupToken: '',
    setupBoxMode: 'host',
    legacyMigrateTab: 'remote',
    legacyMigratePreview: null,
    legacyMigrateResult: null,
    legacyMigrateBusy: false,
    legacyMigrateOverrides: {},
    user: null,
    sessionMeta: {
      publicUrl: '',
      webLoginUrl: '/web/login',
      webClientAvailable: true,
      isLocalRequest: true,
      setupTokenRequired: false
    },
    status: { hostVersion: '0.1.10-native', demoLlm: true },
    showLoginPw: false,
    overviewRange: 'today',
    chartGranularity: 'hour',
    overview: null,
    usageReport: null,
    usageFilters: { agentId: '', model: '', providerId: '', kind: '', role: '', status: '' },
    tasksOverview: null,
    proactiveSettings: null,
    proactiveHistory: [],
    bots: [],
    selectedBotId: null,
    botPermissionsById: {},
    modelResp: null,
    modelPresets: [],
    oauthCatalog: [],
    oauthAccounts: [],
    modelsSubTab: 'providers',
    modelsSearch: '',
    routingLog: [],
    routingLogOpen: false,
    profileTestResults: {},
    mediaConfig: null,
    mediaTestResults: {},
    memoryData: null,
    memoryTestResult: null,
    memorySaving: false,
    memoryDreamBusy: false,
    connectors: [],
    connectorCatalog: BUILTIN_CONNECTOR_CATALOG,
    connectorCategory: 'all',
    connectorSearch: '',
    plugins: [],
    pluginCatalog: [],
    pluginCategory: 'all',
    pluginSearch: '',
    skills: [],
    automations: [],
    connSubTab: 'connectors',
    extSubTab: 'connectors',
    diagSubTab: 'system',
    auditSubTab: 'rules',
    tasksSubTab: 'board',
    execBoxDraft: null,
    computers: [],
    devices: [],
    autoApprove: { enabled: false, rules: [], audit: [] },
    securityAudit: [],
    vncViewers: [],
    updatesData: null,
    users: [],
    invites: [],
    diagnostics: null,
    tenantSettings: null,
    boxConfig: null,
    boxDoctor: null,
    boxes: [],
    webhooks: [],
    sidebarOpen: false,
    modalEscHandler: null,
    searchState: {}
  };

  function t(zh, en) {
    var code = normalizeLang(state.lang);
    if (code === 'zh-CN') return zh;
    if (code === 'en') return en;
    var pack = localePacks[code];
    if (pack && typeof pack[en] === 'string' && pack[en]) return pack[en];
    return en;
  }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function effectiveTheme() {
    if (state.theme === 'dark' || state.theme === 'light') return state.theme;
    return (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
  }

  function applyTheme(next) {
    if (next) {
      state.theme = next;
      try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
    }
    var resolved = effectiveTheme();
    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.style.colorScheme = resolved;
    document.documentElement.style.background = resolved === 'dark' ? '#141414' : '#FCFCFC';
  }

  function toggleTheme() {
    var cur = effectiveTheme();
    applyTheme(cur === 'dark' ? 'light' : 'dark');
    if (typeof render === 'function') render();
  }

  function applyPrivacy(next) {
    if (typeof next === 'boolean') {
      state.privacyMode = next;
      try { localStorage.setItem(PRIVACY_KEY, next ? '1' : '0'); } catch (e) {}
    }
    if (state.privacyMode) {
      document.documentElement.setAttribute('data-privacy', '1');
    } else {
      document.documentElement.removeAttribute('data-privacy');
    }
  }

  function togglePrivacy() {
    applyPrivacy(!state.privacyMode);
    if (typeof render === 'function') render();
  }

  async function setLang(nextLang) {
    var code = normalizeLang(nextLang);
    state.lang = code;
    try { localStorage.setItem(LANG_KEY, code); } catch (e) {}
    applyDocLocale(code);
    await loadAdminLocalePack(code);
    if (typeof render === 'function') render();
  }

  function toggleLang() {
    var code = normalizeLang(state.lang);
    void setLang(code === 'zh-CN' ? 'en' : 'zh-CN');
  }
`;
