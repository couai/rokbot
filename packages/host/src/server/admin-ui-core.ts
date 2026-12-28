export const ADMIN_UI_CORE_JS = `
  var THEME_KEY = 'rokbot_admin_theme';
  var LANG_KEY = 'rokbot_admin_lang';
  var NAV_KEY = 'rokbot_admin_page';
  var PRIVACY_KEY = 'rokbot_admin_privacy';

  var BUILTIN_CONNECTOR_CATALOG = [
    { id: 'mcp-filesystem', name: 'Filesystem MCP', nameZh: '本地文件系统 MCP', category: 'local', transport: 'stdio', authType: 'none', description: 'Read, write, list and search files inside jailed workspace root.', descriptionZh: '在安全沙箱工作区内读写、列出和检索本地文件。', tools: ['fs_list_dir', 'fs_read_file', 'fs_write_file', 'fs_search'], configHint: 'rootDir' },
    { id: 'mcp-git', name: 'Git MCP', nameZh: 'Git 仓库 MCP', category: 'local', transport: 'stdio', authType: 'none', description: 'Inspect git status, commit history and diffs safely.', descriptionZh: '安全查看 Git 状态、提交日志与代码差异。', tools: ['git_status', 'git_log', 'git_diff'], configHint: 'repoDir' },
    { id: 'mcp-sqlite', name: 'SQLite MCP', nameZh: 'SQLite 数据库 MCP', category: 'local', transport: 'stdio', authType: 'none', description: 'List tables and run read-only SQLite queries.', descriptionZh: '列出数据表并执行只读 SQLite 查询。', tools: ['sqlite_list_tables', 'sqlite_query'], configHint: 'dbPath' },
    { id: 'mcp-fetch', name: 'Web Fetch MCP', nameZh: '网页抓取 MCP', category: 'local', transport: 'stdio', authType: 'none', description: 'Fetch HTTP web pages with built-in SSRF protection.', descriptionZh: '抓取网页内容并内置 SSRF 内网防护。', tools: ['http_fetch'], configHint: 'allowLocalhost' },
    { id: 'gmail', name: 'Gmail', nameZh: 'Gmail 邮件', category: 'office', transport: 'oauth', authType: 'oauth', description: 'Search, read, draft and send emails.', descriptionZh: '检索、阅读、起草与发送邮件。', tools: ['gmail_search', 'gmail_read', 'gmail_send'] },
    { id: 'google-calendar', name: 'Google Calendar', nameZh: 'Google 日历', category: 'office', transport: 'oauth', authType: 'oauth', description: 'List events, check availability and schedule meetings.', descriptionZh: '查看日程、空闲时段与创建会议。', tools: ['gcal_list_events', 'gcal_create_event'] },
    { id: 'google-drive', name: 'Google Drive', nameZh: 'Google 云端硬盘', category: 'office', transport: 'oauth', authType: 'oauth', description: 'Search and read files in Google Drive.', descriptionZh: '检索并读取 Google Drive 文档与文件。', tools: ['gdrive_search', 'gdrive_read'] },
    { id: 'google-docs', name: 'Google Docs', nameZh: 'Google 文档', category: 'office', transport: 'oauth', authType: 'oauth', description: 'Read and append collaborative Google Docs.', descriptionZh: '读取并协作编辑 Google 文档。', tools: ['gdocs_get', 'gdocs_append'] },
    { id: 'google-sheets', name: 'Google Sheets', nameZh: 'Google 表格', category: 'office', transport: 'oauth', authType: 'oauth', description: 'Query ranges and update spreadsheet cells.', descriptionZh: '读取与更新电子表格数据。', tools: ['gsheets_read', 'gsheets_write'] },
    { id: 'outlook-mail', name: 'Outlook Mail', nameZh: 'Outlook 邮箱', category: 'office', transport: 'oauth', authType: 'oauth', description: 'Microsoft 365 inbox read and compose.', descriptionZh: '读取并回复 Microsoft 365 邮件。', tools: ['outlook_list', 'outlook_send'] },
    { id: 'outlook-calendar', name: 'Outlook Calendar', nameZh: 'Outlook 日历', category: 'office', transport: 'oauth', authType: 'oauth', description: 'Manage Microsoft 365 calendar events.', descriptionZh: '管理 Microsoft 365 会议与日程。', tools: ['outlook_events', 'outlook_create_event'] },
    { id: 'notion', name: 'Notion', nameZh: 'Notion 知识库', category: 'office', transport: 'oauth', authType: 'oauth', description: 'Query Notion databases and update workspace pages.', descriptionZh: '检索 Notion 数据库并更新页面。', tools: ['notion_search', 'notion_page_read', 'notion_page_create'] },
    { id: 'slack', name: 'Slack', nameZh: 'Slack 协作', category: 'comm', transport: 'oauth', authType: 'oauth', description: 'Read channels, threads and post team updates.', descriptionZh: '读取频道消息并发送团队通知。', tools: ['slack_channels', 'slack_post_message'] },
    { id: 'discord', name: 'Discord', nameZh: 'Discord 社区', category: 'comm', transport: 'oauth', authType: 'oauth', description: 'Send and read Discord guild messages.', descriptionZh: '收发 Discord 服务器频道消息。', tools: ['discord_channels', 'discord_send'] },
    { id: 'telegram', name: 'Telegram', nameZh: 'Telegram 机器人', category: 'comm', transport: 'oauth', authType: 'api-key', description: 'Relay messages via Telegram Bot API.', descriptionZh: '通过 Telegram Bot API 收发消息。', tools: ['telegram_send', 'telegram_updates'] },
    { id: 'feishu', name: 'Feishu / Lark', nameZh: '飞书 / Lark', category: 'comm', transport: 'oauth', authType: 'oauth', description: 'Read Feishu docs, messages and approval cards.', descriptionZh: '接入飞书消息、文档与审批卡片。', tools: ['feishu_send', 'feishu_docs_read'] },
    { id: 'github', name: 'GitHub', nameZh: 'GitHub 代码平台', category: 'dev', transport: 'oauth', authType: 'oauth', description: 'Inspect repos, issues, pull requests and CI checks.', descriptionZh: '管理仓库、Issue、PR 与 CI 状态。', tools: ['github_repos', 'github_issues', 'github_prs'] },
    { id: 'linear', name: 'Linear', nameZh: 'Linear 项目追踪', category: 'dev', transport: 'oauth', authType: 'oauth', description: 'Create and triage Linear issues and cycles.', descriptionZh: '创建与追踪 Linear 任务与迭代。', tools: ['linear_issues', 'linear_create_issue'] },
    { id: 'jira', name: 'Jira', nameZh: 'Atlassian Jira', category: 'dev', transport: 'oauth', authType: 'oauth', description: 'Query sprints, tickets and workflow transitions.', descriptionZh: '查询 Jira 工单、Sprint 与流转状态。', tools: ['jira_search', 'jira_update'] },
    { id: 'sentry', name: 'Sentry', nameZh: 'Sentry 错误监控', category: 'dev', transport: 'oauth', authType: 'api-key', description: 'Inspect production error traces and release health.', descriptionZh: '排查线上异常堆栈与版本健康度。', tools: ['sentry_issues', 'sentry_events'] },
    { id: 'postgresql', name: 'PostgreSQL', nameZh: 'PostgreSQL 数据库', category: 'data', transport: 'stdio', authType: 'api-key', description: 'Inspect schemas and execute read-only SQL.', descriptionZh: '查看表结构并执行只读 SQL 分析。', tools: ['pg_tables', 'pg_query'] },
    { id: 'duckdb', name: 'DuckDB', nameZh: 'DuckDB 分析引擎', category: 'data', transport: 'stdio', authType: 'none', description: 'Analyze Parquet/CSV datasets locally.', descriptionZh: '本地高性能分析 Parquet / CSV 数据集。', tools: ['duckdb_query'] },
    { id: 'hubspot', name: 'HubSpot', nameZh: 'HubSpot CRM', category: 'sales', transport: 'oauth', authType: 'oauth', description: 'Sync contacts, deals and pipeline stages.', descriptionZh: '同步联系人、商机与销售管道。', tools: ['hubspot_contacts', 'hubspot_deals'] },
    { id: 'salesforce', name: 'Salesforce', nameZh: 'Salesforce CRM', category: 'sales', transport: 'oauth', authType: 'oauth', description: 'Query SOQL records and customer accounts.', descriptionZh: '查询客户档案与 SOQL 商机记录。', tools: ['sf_query', 'sf_accounts'] },
    { id: 'stripe', name: 'Stripe', nameZh: 'Stripe 支付财务', category: 'finance', transport: 'oauth', authType: 'api-key', description: 'Inspect invoices, payouts and subscriptions.', descriptionZh: '查询账单、结算与订阅状态。', tools: ['stripe_invoices', 'stripe_customers'] },
    { id: 'figma', name: 'Figma', nameZh: 'Figma 设计协作', category: 'design', transport: 'oauth', authType: 'oauth', description: 'Read Figma frames, tokens and comments.', descriptionZh: '读取 Figma 设计稿节点、变量与评论。', tools: ['figma_file', 'figma_comments'] }
  ];

  var PROVIDER_PRESETS = [
    { id: 'openai', label: 'OpenAI', apiFormat: 'openai', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o' },
    { id: 'anthropic', label: 'Anthropic', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com', defaultModel: 'claude-sonnet-4-20250514' },
    { id: 'deepseek', label: 'DeepSeek', apiFormat: 'openai', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat' },
    { id: 'gemini', label: 'Gemini', apiFormat: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', defaultModel: 'gemini-2.5-flash' },
    { id: 'groq', label: 'Groq', apiFormat: 'openai', baseUrl: 'https://api.groq.com/openai/v1', defaultModel: 'llama-3.3-70b-versatile' },
    { id: 'openrouter', label: 'OpenRouter', apiFormat: 'openai', baseUrl: 'https://openrouter.ai/api/v1', defaultModel: 'anthropic/claude-3.5-sonnet' },
    { id: 'ollama', label: 'Ollama', apiFormat: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'qwen2.5:14b' },
    { id: 'custom', label: 'Custom', apiFormat: 'openai', baseUrl: '', defaultModel: 'gpt-4o-mini' }
  ];

  var SCENARIOS = [
    { key: 'suggestions', zh: '输入框建议', en: 'Input suggestions' },
    { key: 'compaction', zh: '上下文压缩', en: 'Context compaction' },
    { key: 'memory', zh: '记忆提取', en: 'Memory extraction' },
    { key: 'autoReview', zh: '自动审核', en: 'Auto review' },
    { key: 'decisionGate', zh: '快速决策门控', en: 'Decision gate' },
    { key: 'subagent', zh: '子 Agent 执行', en: 'Subagent execution' },
    { key: 'automation', zh: '定时任务', en: 'Automations' },
    { key: 'voiceCall', zh: '语音通话', en: 'Voice call' },
    { key: 'computerUse', zh: '桌面操控 (CUA)', en: 'Computer use (CUA)' }
  ];

  var BOT_STYLES = [
    { id: 'orb', zh: '流体光球 (官方默认)', en: 'Fluid Orb (Official Default)', accent: '#06B6D4' },
    { id: 'chassis', zh: '机甲灵偶', en: 'Mecha Chassis', accent: '#2563EB' },
    { id: 'antenna', zh: '双天线波波', en: 'Twin Antenna', accent: '#7C3AED' },
    { id: 'visor', zh: '赛博护目镜', en: 'Cyber Visor', accent: '#F97316' },
    { id: 'pixel', zh: '像素精灵', en: 'Pixel Sprite', accent: '#10B981' },
    { id: 'official', zh: 'Grok Bot 样式', en: 'Grok Bot Style', accent: '#1084FE' }
  ];

  var CATEGORY_LABELS = [
    { id: 'all', zh: '全部', en: 'All' },
    { id: 'office', zh: '办公效率', en: 'Office' },
    { id: 'comm', zh: '即时通讯', en: 'Comm' },
    { id: 'dev', zh: '研发工具', en: 'Dev' },
    { id: 'data', zh: '数据分析', en: 'Data' },
    { id: 'sales', zh: '销售 CRM', en: 'Sales' },
    { id: 'finance', zh: '财务支付', en: 'Finance' },
    { id: 'design', zh: '设计协作', en: 'Design' },
    { id: 'local', zh: '本地 MCP', en: 'Local MCP' },
    { id: 'custom', zh: '自定义', en: 'Custom' }
  ];

  var PLUGIN_CATEGORIES = [
    { id: 'all', zh: '全部', en: 'All' },
    { id: 'ui', zh: 'UI 槽位与主题', en: 'UI & Themes' },
    { id: 'productivity', zh: '效率工具', en: 'Productivity' },
    { id: 'development', zh: '研发扩展', en: 'Development' },
    { id: 'automation', zh: '自动化', en: 'Automation' },
    { id: 'ai', zh: 'AI 能力', en: 'AI' }
  ];

  var SUPPORTED_LOCALES = [
    ['zh-CN', '简体中文'], ['zh-TW', '繁體中文'], ['en', 'English'],
    ['af', 'Afrikaans'], ['ar', 'العربية'], ['bn', 'বাংলা'],
    ['cs', 'Čeština'], ['da', 'Dansk'], ['de', 'Deutsch'],
    ['el', 'Ελληνικά'], ['es', 'Español'], ['fi', 'Suomi'],
    ['fr', 'Français'], ['ha', 'Hausa'], ['he', 'עברית'],
    ['hi', 'हिन्दी'], ['hu', 'Magyar'], ['id', 'Bahasa Indonesia'],
    ['it', 'Italiano'], ['ja', '日本語'], ['ko', '한국어'],
    ['mr', 'मराठी'], ['nb', 'Norsk bokmål'], ['nl', 'Nederlands'],
    ['pl', 'Polski'], ['pt', 'Português (Brasil)'], ['pt-PT', 'Português (Portugal)'],
    ['ru', 'Русский'], ['sl', 'Slovenščina'], ['sv', 'Svenska'],
    ['sw', 'Kiswahili'], ['ta', 'தமிழ்'], ['te', 'తెలుగు'],
    ['th', 'ไทย'], ['tr', 'Türkçe'], ['uk', 'Українська'],
    ['ur', 'اردو'], ['vi', 'Tiếng Việt']
  ];
  var LOCALE_OPTIONS = SUPPORTED_LOCALES;
  var RTL_LOCALES = { ar: true, he: true, ur: true };
  var localePacks = {};

  function normalizeLang(raw) {
    if (!raw || raw === 'zh') return 'zh-CN';
    var s = String(raw).trim().replace(/_/g, '-');
    var low = s.toLowerCase();
    if (low === 'zh-cn' || low === 'zh-sg' || low.indexOf('zh-hans') === 0) return 'zh-CN';
    if (low === 'zh-tw' || low === 'zh-hk' || low === 'zh-mo' || low.indexOf('zh-hant') === 0) return 'zh-TW';
    if (low === 'pt-pt') return 'pt-PT';
    if (low === 'pt' || low === 'pt-br') return 'pt';
    if (low === 'no' || low === 'nb' || low === 'nn') return 'nb';
    if (low === 'iw') return 'he';
    if (low === 'in') return 'id';
    for (var i = 0; i < SUPPORTED_LOCALES.length; i++) {
      if (SUPPORTED_LOCALES[i][0].toLowerCase() === low) return SUPPORTED_LOCALES[i][0];
    }
    var pri = low.split('-')[0];
    for (var j = 0; j < SUPPORTED_LOCALES.length; j++) {
      if (SUPPORTED_LOCALES[j][0].toLowerCase() === pri) return SUPPORTED_LOCALES[j][0];
    }
    return 'en';
  }

  function applyDocLocale(code) {
    document.documentElement.lang = code;
    document.documentElement.dir = RTL_LOCALES[code] ? 'rtl' : 'ltr';
  }

  async function loadAdminLocalePack(code) {
    var norm = normalizeLang(code);
    if (norm === 'zh-CN' || norm === 'en' || localePacks[norm]) return;
    try {
      var res = await fetch('/admin/api/locales/' + encodeURIComponent(norm));
      if (res.ok) {
        var j = await res.json();
        if (j && j.messages && typeof j.messages === 'object') {
          localePacks[norm] = j.messages;
        }
      }
    } catch (e) {}
  }

  function langSelectHtml(id) {
    var cur = normalizeLang(state.lang);
    var opts = SUPPORTED_LOCALES.map(function (entry) {
      return '<option value="' + esc(entry[0]) + '"' + (cur === entry[0] ? ' selected' : '') + '>' + esc(entry[1]) + '</option>';
    }).join('');
    return '<select id="' + esc(id) + '" class="select" data-select-pill="1">' + opts + '</select>';
  }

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

  function toast(msg, kind) {
    var host = document.getElementById('toastHost');
    if (!host) return;
    var el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 3200);
  }

  function switchHtml(id, checked, dataAttr) {
    return (
      '<label class="rok-switch">' +
      '<input type="checkbox" ' + (id ? 'id="' + esc(id) + '" ' : '') + (dataAttr || '') + (checked ? ' checked' : '') + ' />' +
      '<span class="rok-switch-track"><span class="rok-switch-thumb"></span></span>' +
      '</label>'
    );
  }

  function fmtTokens(n) {
    n = Number(n || 0);
    if (String(state.lang || '').toLowerCase().indexOf('zh') === 0) {
      if (n >= 100000000) return (n / 100000000).toFixed(2) + ' 亿';
      if (n >= 10000) return (n / 10000).toFixed(1) + ' 万';
      return n.toLocaleString();
    }
    if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
    return n.toLocaleString();
  }

  function fmtUptime(sec) {
    sec = Math.max(0, Number(sec || 0));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = Math.floor(sec % 60);
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm ' + s + 's';
    return s + 's';
  }

  function fmtTime(ms) {
    if (!ms) return '-';
    try { return new Date(ms).toLocaleString(); } catch (e) { return String(ms); }
  }

  async function reqJson(fullPath, opts) {
    opts = opts || {};
    var res = await fetch(fullPath, {
      credentials: 'same-origin',
      headers: Object.assign(
        { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
        opts.headers || {}
      ),
      method: opts.method || 'GET',
      body: opts.body,
      signal: opts.signal
    });
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      var err = new Error(data.error || data.message || ('HTTP ' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function api(sub, opts) {
    return reqJson('/admin/api' + sub, opts);
  }

  function localApi(sub, opts) {
    return reqJson('/local' + sub, opts);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        var ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      toast(t('已复制到剪贴板', 'Copied to clipboard'), 'success');
    } catch (e) {
      toast(t('复制失败', 'Copy failed'), 'danger');
    }
  }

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

  /* ==================== CUSTOM CONTROLS ==================== */
  var CHECK_SVG = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="2.2 6.2 4.8 8.8 9.8 3.2"/></svg>';
  var CHEV_SVG = '<svg class="rok-select-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>';
  var activeCustomSelectCleanup = null;

  function closeAllCustomSelects() {
    if (activeCustomSelectCleanup) {
      var fn = activeCustomSelectCleanup;
      activeCustomSelectCleanup = null;
      fn();
    }
  }

  function syncCustomSelect(sel) {
    if (!sel) return;
    if (typeof sel._rokSyncLabel === 'function') {
      sel._rokSyncLabel();
      return;
    }
    var wrap = sel.parentNode;
    if (!wrap) return;
    var labelSpan = wrap.querySelector ? wrap.querySelector('.rok-select-label') : null;
    if (labelSpan && sel.options) {
      var opt = sel.options[sel.selectedIndex];
      labelSpan.textContent = opt ? opt.textContent : '';
    }
    var btn = wrap.querySelector ? wrap.querySelector('.rok-select-btn') : null;
    if (btn) btn.disabled = Boolean(sel.disabled);
  }
  window.__rokSyncSelect = syncCustomSelect;

  function enhanceCustomSelects(container) {
    var scope = container || document;
    var selects = scope.querySelectorAll('select.select:not([data-rok-enhanced])');
    for (var i = 0; i < selects.length; i++) {
      (function (sel) {
        sel.setAttribute('data-rok-enhanced', '1');
        var isPill = sel.getAttribute('data-select-pill') === '1' || (sel.style.borderRadius && sel.style.borderRadius.indexOf('999') !== -1);
        var isCompact = sel.getAttribute('data-select-compact') === '1';
        var wrap = document.createElement('div');
        wrap.className = 'rok-select' + (isPill ? ' rok-select-pill' : '') + (isCompact ? ' rok-select-compact' : '');
        if (sel.getAttribute('data-select-muted') === '1') {
          wrap.classList.add('is-inherit-muted');
        }
        var layoutProps = ['flex', 'width', 'minWidth', 'maxWidth'];
        for (var p = 0; p < layoutProps.length; p++) {
          var prop = layoutProps[p];
          if (sel.style[prop]) {
            wrap.style[prop] = sel.style[prop];
            sel.style[prop] = '';
          }
        }
        if (sel.parentNode) {
          sel.parentNode.insertBefore(wrap, sel);
        }
        wrap.appendChild(sel);
        sel.classList.add('rok-select-native');
        sel.setAttribute('tabindex', '-1');
        sel.setAttribute('aria-hidden', 'true');

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'rok-select-btn';
        btn.setAttribute('aria-haspopup', 'listbox');
        btn.setAttribute('aria-expanded', 'false');
        if (sel.disabled) btn.disabled = true;

        var labelSpan = document.createElement('span');
        labelSpan.className = 'rok-select-label';
        btn.appendChild(labelSpan);
        btn.insertAdjacentHTML('beforeend', CHEV_SVG);
        wrap.appendChild(btn);

        var syncLabel = function () {
          var opt = sel.options[sel.selectedIndex];
          labelSpan.textContent = opt ? opt.textContent : '';
          btn.disabled = Boolean(sel.disabled);
        };
        sel._rokSyncLabel = syncLabel;
        syncLabel();
        sel.addEventListener('change', syncLabel);

        var openMenu = function () {
          if (sel.disabled) return;
          var alreadyOpen = btn.getAttribute('aria-expanded') === 'true';
          closeAllCustomSelects();
          if (alreadyOpen) return;

          var isMobile = (typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024) <= 640;
          var rect = btn.getBoundingClientRect();
          var menu = document.createElement('div');
          menu.className = 'rok-select-menu' + (isMobile ? ' is-mobile-sheet' : '');
          menu.setAttribute('role', 'listbox');
          var minW = Math.max(150, Math.round(rect.width));
          if (!isMobile) {
            menu.style.minWidth = minW + 'px';
            menu.style.maxWidth = Math.min(340, window.innerWidth - 16) + 'px';
          } else {
            var sheetHandle = document.createElement('div');
            sheetHandle.className = 'mp-sheet-handle';
            menu.appendChild(sheetHandle);
          }

          var totalOpts = sel.options.length;
          var searchInput = null;
          if (totalOpts >= 10) {
            searchInput = document.createElement('input');
            searchInput.type = 'text';
            searchInput.className = 'rok-select-search';
            searchInput.placeholder = t('搜索选项...', 'Search...');
            menu.appendChild(searchInput);
          }

          var listEl = document.createElement('div');
          listEl.className = 'rok-select-list';
          menu.appendChild(listEl);

          var activeIdx = -1;
          var visibleBtns = [];

          var renderOpts = function (filter) {
            var q = String(filter || '').trim().toLowerCase();
            listEl.innerHTML = '';
            visibleBtns = [];
            activeIdx = -1;
            var curVal = sel.value;
            for (var k = 0; k < sel.options.length; k++) {
              (function (opt) {
                var txt = String(opt.textContent || '');
                if (q && txt.toLowerCase().indexOf(q) === -1 && String(opt.value || '').toLowerCase().indexOf(q) === -1) {
                  return;
                }
                var isSel = opt.value === curVal;
                var optBtn = document.createElement('button');
                optBtn.type = 'button';
                optBtn.className = 'rok-select-option' + (isSel ? ' is-selected' : '');
                optBtn.setAttribute('role', 'option');
                optBtn.setAttribute('aria-selected', isSel ? 'true' : 'false');
                if (opt.disabled) optBtn.disabled = true;

                var lbl = document.createElement('span');
                lbl.className = 'rok-select-option-label';
                lbl.textContent = txt;
                optBtn.appendChild(lbl);
                if (isSel) {
                  var chk = document.createElement('span');
                  chk.className = 'rok-select-check';
                  chk.innerHTML = CHECK_SVG;
                  optBtn.appendChild(chk);
                }
                optBtn.onclick = function (ev) {
                  ev.stopPropagation();
                  var changed = sel.value !== opt.value;
                  sel.value = opt.value;
                  syncLabel();
                  closeAllCustomSelects();
                  if (changed) {
                    sel.dispatchEvent(new Event('change', { bubbles: true }));
                  }
                  btn.focus();
                };
                listEl.appendChild(optBtn);
                if (isSel) activeIdx = visibleBtns.length;
                visibleBtns.push(optBtn);
              })(sel.options[k]);
            }
            if (visibleBtns.length === 0) {
              var empty = document.createElement('div');
              empty.className = 'rok-select-empty';
              empty.textContent = t('无匹配项', 'No matches');
              listEl.appendChild(empty);
            }
          };

          renderOpts('');
          var selectBackdrop = null;
          if (isMobile) {
            selectBackdrop = document.createElement('div');
            selectBackdrop.className = 'rok-select-backdrop';
            selectBackdrop.appendChild(menu);
            document.body.appendChild(selectBackdrop);
            acquireBodyScrollLock();
            var downOnSelBd = false;
            selectBackdrop.onmousedown = function (ev) {
              downOnSelBd = Boolean(ev && ev.target === selectBackdrop);
            };
            selectBackdrop.ontouchstart = function (ev) {
              downOnSelBd = Boolean(ev && ev.target === selectBackdrop);
            };
            selectBackdrop.onclick = function (ev) {
              if (ev && ev.target === selectBackdrop && (downOnSelBd || ev.detail === 0)) {
                closeAllCustomSelects();
              }
              downOnSelBd = false;
            };
          } else {
            document.body.appendChild(menu);
          }
          btn.setAttribute('aria-expanded', 'true');

          var positionMenu = function () {
            if (isMobile) return;
            var r = btn.getBoundingClientRect();
            var spaceBelow = window.innerHeight - r.bottom - 10;
            var spaceAbove = r.top - 10;
            var menuH = Math.min(310, menu.offsetHeight || 240);
            var menuW = Math.max(minW, menu.offsetWidth || minW);
            var left = r.left;
            if (left + menuW > window.innerWidth - 8) {
              left = Math.max(8, r.right - menuW);
            }
            menu.style.left = Math.round(left) + 'px';
            if (spaceBelow < Math.min(240, menuH) && spaceAbove > spaceBelow) {
              menu.style.top = 'auto';
              menu.style.bottom = Math.round(window.innerHeight - r.top + 6) + 'px';
              listEl.style.maxHeight = Math.max(120, Math.min(260, spaceAbove - 52)) + 'px';
            } else {
              menu.style.bottom = 'auto';
              menu.style.top = Math.round(r.bottom + 6) + 'px';
              listEl.style.maxHeight = Math.max(120, Math.min(260, spaceBelow - 52)) + 'px';
            }
          };
          positionMenu();

          var selectedEl = listEl.querySelector('.is-selected');
          if (selectedEl && typeof selectedEl.scrollIntoView === 'function') {
            selectedEl.scrollIntoView({ block: 'nearest' });
          }
          if (searchInput) {
            if (!isMobile) searchInput.focus();
            searchInput.oninput = function () {
              renderOpts(searchInput.value);
              positionMenu();
            };
          }

          var setActive = function (idx) {
            if (visibleBtns.length === 0) return;
            if (activeIdx >= 0 && visibleBtns[activeIdx]) visibleBtns[activeIdx].classList.remove('is-active');
            activeIdx = (idx + visibleBtns.length) % visibleBtns.length;
            var target = visibleBtns[activeIdx];
            target.classList.add('is-active');
            if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' });
          };

          var onDocClick = function (ev) {
            if (!menu.contains(ev.target) && !wrap.contains(ev.target)) {
              closeAllCustomSelects();
            }
          };
          var onKey = function (ev) {
            if (ev.key === 'Escape') {
              ev.preventDefault();
              closeAllCustomSelects();
              btn.focus();
            } else if (ev.key === 'ArrowDown') {
              ev.preventDefault();
              setActive(activeIdx + 1);
            } else if (ev.key === 'ArrowUp') {
              ev.preventDefault();
              setActive(activeIdx - 1);
            } else if (ev.key === 'Enter' && activeIdx >= 0 && visibleBtns[activeIdx] && document.activeElement !== btn) {
              ev.preventDefault();
              visibleBtns[activeIdx].click();
            }
          };
          var onResize = function () {
            if (!isMobile) closeAllCustomSelects();
          };
          var onScroll = function (ev) {
            if (isMobile) return;
            if (ev && menu.contains(ev.target)) return;
            positionMenu();
          };

          setTimeout(function () {
            document.addEventListener('mousedown', onDocClick, true);
            document.addEventListener('touchstart', onDocClick, true);
          }, 0);
          document.addEventListener('keydown', onKey, true);
          window.addEventListener('resize', onResize);
          window.addEventListener('scroll', onScroll, true);

          activeCustomSelectCleanup = function () {
            btn.setAttribute('aria-expanded', 'false');
            document.removeEventListener('mousedown', onDocClick, true);
            document.removeEventListener('touchstart', onDocClick, true);
            document.removeEventListener('keydown', onKey, true);
            window.removeEventListener('resize', onResize);
            window.removeEventListener('scroll', onScroll, true);
            if (selectBackdrop) {
              releaseBodyScrollLock();
              if (selectBackdrop.parentNode) selectBackdrop.parentNode.removeChild(selectBackdrop);
            } else if (menu.parentNode) {
              menu.parentNode.removeChild(menu);
            }
          };
        };

        btn.onclick = function (ev) {
          ev.stopPropagation();
          openMenu();
        };
      })(selects[i]);
    }
  }

  function enhanceCustomFileInputs(container) {
    var scope = container || document;
    var inputs = scope.querySelectorAll('input[type="file"]:not([data-rok-enhanced]):not([data-no-enhance]):not(.hidden)');
    for (var i = 0; i < inputs.length; i++) {
      (function (inp) {
        inp.setAttribute('data-rok-enhanced', '1');
        var wrap = document.createElement('div');
        wrap.className = 'rok-file-picker';
        if (inp.style.flex) { wrap.style.flex = inp.style.flex; inp.style.flex = ''; }
        if (inp.style.marginBottom) { wrap.style.marginBottom = inp.style.marginBottom; inp.style.marginBottom = ''; }
        if (inp.style.width === '100%') { wrap.style.width = '100%'; inp.style.width = ''; }
        if (inp.parentNode) inp.parentNode.insertBefore(wrap, inp);
        inp.classList.add('rok-file-native');
        inp.setAttribute('tabindex', '-1');
        wrap.appendChild(inp);

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'rok-file-btn';
        btn.textContent = t('选择文件', 'Choose file');
        btn.onclick = function () { inp.click(); };
        var nameEl = document.createElement('span');
        nameEl.className = 'rok-file-name';
        nameEl.textContent = t('未选择文件', 'No file selected');
        wrap.appendChild(btn);
        wrap.appendChild(nameEl);

        inp.addEventListener('change', function () {
          var files = inp.files;
          if (files && files.length > 0) {
            nameEl.textContent = files.length === 1 ? files[0].name : files.length + t(' 个文件', ' files');
          } else {
            nameEl.textContent = t('未选择文件', 'No file selected');
          }
        });
      })(inputs[i]);
    }
  }

  function checkboxHtml(id, checked, label, dataAttr) {
    return (
      '<label class="rok-check">' +
      '<input type="checkbox" ' + (id ? 'id="' + esc(id) + '" ' : '') + (dataAttr || '') + (checked ? ' checked' : '') + ' />' +
      '<span class="rok-check-box">' + CHECK_SVG + '</span>' +
      '<span>' + label + '</span>' +
      '</label>'
    );
  }

  /* ==================== PARTIAL RENDER & MODALS ==================== */
  function renderPartial(targetId, html, bindFn) {
    if (!targetId) {
      if (typeof render === 'function') render();
      return true;
    }
    var node = document.getElementById(targetId);
    if (!node) return false;
    closeAllCustomSelects();
    node.innerHTML = html;
    enhanceCustomSelects(node);
    enhanceCustomFileInputs(node);
    if (typeof bindFn === 'function') bindFn(node);
    return true;
  }

  var _bodyScrollLockCount = 0;
  var _prevBodyOverflow = '';
  function acquireBodyScrollLock() {
    if (typeof document === 'undefined' || !document.body || !document.body.style) return;
    if (_bodyScrollLockCount === 0) {
      _prevBodyOverflow = document.body.style.overflow || '';
      document.body.style.overflow = 'hidden';
    }
    _bodyScrollLockCount += 1;
  }
  function releaseBodyScrollLock() {
    if (typeof document === 'undefined' || !document.body || !document.body.style) return;
    if (_bodyScrollLockCount <= 0) return;
    _bodyScrollLockCount -= 1;
    if (_bodyScrollLockCount === 0) {
      document.body.style.overflow = _prevBodyOverflow;
      _prevBodyOverflow = '';
    }
  }

  function bindModalBackdropClose(backdrop, onClose) {
    if (!backdrop || typeof onClose !== 'function') return;
    var downOnBackdrop = false;
    backdrop.onmousedown = function (e) {
      downOnBackdrop = Boolean(e && e.target && e.target.id === 'modalBackdrop');
    };
    backdrop.ontouchstart = function (e) {
      downOnBackdrop = Boolean(e && e.target && e.target.id === 'modalBackdrop');
    };
    backdrop.onclick = function (e) {
      var shouldClose = downOnBackdrop && Boolean(e && e.target && e.target.id === 'modalBackdrop');
      downOnBackdrop = false;
      if (shouldClose) onClose();
    };
  }

  function openModal(title, bodyHtml, onMount, opts) {
    closeAllCustomSelects();
    if (typeof closeModelPickerPopover === 'function') closeModelPickerPopover();
    if (state.modalEscHandler) {
      document.removeEventListener('keydown', state.modalEscHandler);
      state.modalEscHandler = null;
    }
    var root = document.getElementById('modalRoot');
    if (!root) return;
    var modalOpts = opts || {};
    var wideCls = modalOpts.wide ? ' modal-card-wide' : '';
    var headerContent = modalOpts.titleHtml
      ? modalOpts.titleHtml
      : ('<strong style="font-size:16px">' + esc(title) + '</strong>');
    root.innerHTML =
      '<div class="modal-backdrop" id="modalBackdrop">' +
      '<div class="modal-card' + wideCls + '" role="dialog" aria-modal="true">' +
      '<div class="row modal-header-row" style="margin-bottom:14px;gap:10px;align-items:center;flex-wrap:nowrap">' +
      headerContent +
      (modalOpts.titleHtml ? '' : '<span class="spacer"></span>') +
      '<button type="button" class="btn btn-ghost btn-sm" id="modalCloseBtn" aria-label="Close" style="flex-shrink:0">&times;</button>' +
      '</div>' +
      '<div id="modalBody">' + bodyHtml + '</div>' +
      '</div>' +
      '</div>';
    root.classList.remove('hidden');
    acquireBodyScrollLock();
    enhanceCustomSelects(root);
    enhanceCustomFileInputs(root);

    var modalClosed = false;
    var close = function () {
      if (modalClosed) return;
      modalClosed = true;
      if (typeof closeModelPickerPopover === 'function') closeModelPickerPopover();
      if (state.modalEscHandler) {
        document.removeEventListener('keydown', state.modalEscHandler);
        state.modalEscHandler = null;
      }
      closeAllCustomSelects();
      releaseBodyScrollLock();
      if (typeof modalOpts.onClose === 'function') {
        try { modalOpts.onClose(); } catch (e) {}
      }
      root.classList.add('hidden');
      root.innerHTML = '';
    };

    var escHandler = function (ev) {
      if (ev.key === 'Escape') {
        if (activeCustomSelectCleanup || activeModelPickerCleanup) return;
        close();
      }
    };
    state.modalEscHandler = escHandler;
    document.addEventListener('keydown', escHandler);

    var closeBtn = document.getElementById('modalCloseBtn');
    if (closeBtn) closeBtn.onclick = close;
    var backdrop = document.getElementById('modalBackdrop');
    bindModalBackdropClose(backdrop, close);
    if (onMount) onMount(close);
  }

  function confirmModal(optsOrTitle, posBodyHtml, posOnConfirm, posOpts) {
    var title, contentHtml, confirmLabel, cancelLabel, danger, onConfirm;
    if (typeof optsOrTitle === 'string') {
      var extra = posOpts || {};
      title = optsOrTitle || t('请确认操作', 'Confirm Action');
      contentHtml = String(posBodyHtml == null ? '' : posBodyHtml);
      confirmLabel = extra.confirmLabel || t('确认', 'Confirm');
      cancelLabel = extra.cancelLabel || t('取消', 'Cancel');
      danger = Boolean(extra.danger);
      onConfirm = posOnConfirm;
    } else {
      var opts = optsOrTitle || {};
      title = opts.title || t('请确认操作', 'Confirm Action');
      contentHtml = opts.bodyHtml != null ? String(opts.bodyHtml) : esc(opts.message || '');
      confirmLabel = opts.confirmLabel || t('确认', 'Confirm');
      cancelLabel = opts.cancelLabel || t('取消', 'Cancel');
      danger = Boolean(opts.danger);
      onConfirm = opts.onConfirm;
    }
    var bodyHtml =
      '<div class="confirm-modal-body">' + contentHtml + '</div>' +
      '<div class="confirm-modal-actions">' +
      '<button type="button" class="btn btn-secondary btn-pill" id="confirmCancelBtn">' + esc(cancelLabel) + '</button>' +
      '<button type="button" class="btn btn-pill ' + (danger ? 'btn-danger-solid' : '') + '" id="confirmOkBtn">' + esc(confirmLabel) + '</button>' +
      '</div>';
    openModal(title, bodyHtml, function (close) {
      var cancelBtn = document.getElementById('confirmCancelBtn');
      var okBtn = document.getElementById('confirmOkBtn');
      if (cancelBtn) cancelBtn.onclick = close;
      if (okBtn) okBtn.onclick = async function () {
        okBtn.disabled = true;
        try {
          if (typeof onConfirm === 'function') {
            await onConfirm();
          }
          close();
        } catch (err) {
          okBtn.disabled = false;
          toast((err && err.message) || t('操作失败', 'Action failed'), 'danger');
        }
      };
    });
  }

  /* ==================== SHARED DATA & CHART HELPERS ==================== */
  function isMcpConnectorDuplicate(id) {
    if (!id || id === 'cua-driver') return false;
    if (id.indexOf('mcp-') === 0) return true;
    return BUILTIN_CONNECTOR_CATALOG.some(function (c) { return c.id === id; });
  }

  function normKpi(raw) {
    raw = raw || {};
    return {
      totalTokens: Number(raw.totalTokens != null ? raw.totalTokens : (raw.total || 0)),
      inputTokens: Number(raw.inputTokens != null ? raw.inputTokens : (raw.input || 0)),
      outputTokens: Number(raw.outputTokens != null ? raw.outputTokens : (raw.output || 0)),
      cachedTokens: Number(raw.cachedTokens != null ? raw.cachedTokens : (raw.cached || 0)),
      requests: Number(raw.requests || 0),
      cacheHitRate: raw.cacheHitRate
    };
  }

  function renderStackedBarChart(ov) {
    var palette = ['#2563EB', '#EA580C', '#06B6D4', '#7C3AED', '#10B981'];
    var tu = ov.tokenUsage || {};
    var buckets = state.chartGranularity === 'day'
      ? (tu.dailyBuckets || ov.daily || ov.dailyBuckets || [])
      : (tu.hourlyBuckets || ov.hourly || ov.hourlyBuckets || ov.buckets || []);
    var hasAny = buckets && buckets.some(function (b) { return Number(b.total || b.totalTokens || 0) > 0; });
    if (!buckets || buckets.length === 0 || !hasAny) {
      return '<div style="padding:30px 12px;text-align:center;color:var(--text-muted);font-size:13px">' + t('暂无用量桶数据，发送对话后将自动汇总展示', 'No token usage buckets yet. Start a chat to populate analytics.') + '</div>';
    }
    var maxTotal = 10;
    buckets.forEach(function (b) {
      var tot = Number(b.total || b.totalTokens || 0);
      if (tot > maxTotal) maxTotal = tot;
    });
    var w = 780, h = 210, padL = 48, padR = 16, padT = 14, padB = 28;
    var plotW = w - padL - padR;
    var plotH = h - padT - padB;
    var step = plotW / Math.max(1, buckets.length);
    var barW = Math.min(22, Math.max(6, step * 0.62));

    var gridSvg = '';
    for (var g = 0; g <= 3; g++) {
      var gy = padT + (plotH * g) / 3;
      var val = Math.round((maxTotal * (3 - g)) / 3);
      gridSvg += '<line x1="' + padL + '" y1="' + gy + '" x2="' + (w - padR) + '" y2="' + gy + '" stroke="var(--border-subtle)" stroke-width="1"/>';
      gridSvg += '<text x="' + (padL - 8) + '" y="' + (gy + 4) + '" text-anchor="end" font-size="10.5" fill="var(--text-muted)">' + esc(fmtTokens(val)) + '</text>';
    }

    var modelIndex = {};
    var modelCounter = 0;
    var barsSvg = '';
    buckets.forEach(function (b, idx) {
      var cx = padL + idx * step + (step - barW) / 2;
      var models = b.models || [];
      if (models.length === 0 && (b.total || b.totalTokens || 0) > 0) {
        models = [{ model: 'default', total: b.total || b.totalTokens || 0 }];
      }
      var curY = padT + plotH;
      models.forEach(function (m) {
        var key = m.model || 'default';
        if (modelIndex[key] == null) modelIndex[key] = modelCounter++;
        var color = palette[modelIndex[key] % palette.length];
        var mVal = Number(m.total || m.totalTokens || 0);
        var bh = maxTotal > 0 ? Math.max(2, (mVal / maxTotal) * plotH) : 0;
        curY -= bh;
        barsSvg += '<rect x="' + cx.toFixed(1) + '" y="' + curY.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="3" fill="' + color + '"><title>' + esc(b.label || b.start || '') + ' · ' + esc(key) + ': ' + fmtTokens(mVal) + '</title></rect>';
      });

      var showLabel = buckets.length <= 12 || idx % Math.ceil(buckets.length / 10) === 0;
      if (showLabel) {
        var startStr = String(b.start || '');
        var lbl = b.label || (startStr.length === 7 ? startStr : (startStr.slice(11, 16) || startStr.slice(5, 10))) || String(idx);
        barsSvg += '<text x="' + (cx + barW / 2).toFixed(1) + '" y="' + (h - 8) + '" text-anchor="middle" font-size="10.5" fill="var(--text-muted)">' + esc(lbl) + '</text>';
      }
    });

    return (
      '<div class="chart-wrap">' +
      '<svg viewBox="0 0 ' + w + ' ' + h + '" width="100%" style="min-width:480px;display:block">' +
      gridSvg + barsSvg +
      '</svg>' +
      '</div>'
    );
  }

  function renderModelShareBars(items) {
    if (!items || items.length === 0) {
      return '<div style="color:var(--text-muted);font-size:13px">' + t('暂无模型分布统计', 'No model distribution data yet.') + '</div>';
    }
    var palette = ['#2563EB', '#EA580C', '#06B6D4', '#7C3AED', '#10B981'];
    var totalAll = items.reduce(function (acc, it) { return acc + Number(it.totalTokens || it.total || 0); }, 0) || 1;
    return items.map(function (it, idx) {
      var color = palette[idx % palette.length];
      var tok = Number(it.totalTokens || it.total || 0);
      var pct = it.share != null ? Math.round(Number(it.share) * 100) : Math.round((tok / totalAll) * 100);
      return (
        '<div class="share-row">' +
        '<div class="row" style="gap:8px;flex-wrap:nowrap;overflow:hidden">' +
        '<span style="width:9px;height:9px;border-radius:3px;background:' + color + ';flex-shrink:0"></span>' +
        '<span class="mono" style="font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(it.model || it.key || 'unknown') + '</span>' +
        '</div>' +
        '<div class="share-track"><div class="share-fill" style="width:' + Math.max(2, pct) + '%;background:' + color + '"></div></div>' +
        '<div style="text-align:right;font-size:12.5px;color:var(--text-secondary)"><strong>' + pct + '%</strong> · ' + fmtTokens(tok) +
        (it.cost != null && Number.isFinite(Number(it.cost)) ? (' · <span class="mono" style="color:var(--text-primary)">$' + (Number(it.cost) < 0.01 && Number(it.cost) > 0 ? Number(it.cost).toFixed(4) : Number(it.cost).toFixed(2)) + '</span>') : '') +
        '</div>' +
        '</div>'
      );
    }).join('');
  }

  /* ==================== BRAND LOGO TILES & AUTHENTIC ICONS ==================== */
  function resolveModelBrandKey(name, baseUrl, extra) {
    var nameExtra = ((name || '') + ' ' + (extra || '')).toLowerCase();
    var url = (baseUrl || '').toLowerCase();
    var hay = nameExtra + ' ' + url;
    if (hay.indexOf('copilot') !== -1 || hay.indexOf('githubcopilot') !== -1) return 'githubcopilot';
    if (hay.indexOf('github') !== -1) return 'github';
    if (hay.indexOf('geminicli') !== -1 || hay.indexOf('gemini cli') !== -1) return 'geminicli';
    if (hay.indexOf('gemini') !== -1 || hay.indexOf('aistudio') !== -1 || hay.indexOf('antigravity') !== -1) return 'gemini';
    if (hay.indexOf('vertex') !== -1) return 'vertexai';
    if (hay.indexOf('google') !== -1) return 'google';
    if (hay.indexOf('opencode') !== -1) return 'opencode';
    if (hay.indexOf('fishaudio') !== -1 || hay.indexOf('fish.audio') !== -1 || hay.indexOf('fish audio') !== -1 || hay.indexOf('fish-audio') !== -1) return 'fishaudio';
    if (hay.indexOf('elevenlabs') !== -1) return 'elevenlabs';
    if (hay.indexOf('deepgram') !== -1) return 'deepgram';
    if (hay.indexOf('fal.run') !== -1 || hay.indexOf('fal.ai') !== -1 || hay.indexOf('fal-ai') !== -1) return 'fal';
    if (hay.indexOf('zcode') !== -1) return 'zcode';
    if (hay.indexOf('qoder') !== -1 || hay.indexOf('qwenwork') !== -1) return 'qoder';
    if (hay.indexOf('devin') !== -1) return 'devin';
    if (hay.indexOf('commandcode') !== -1 || hay.indexOf('command code') !== -1) return 'commandcode';
    if (hay.indexOf('factory') !== -1) return 'factory';
    if (hay.indexOf('mimo') !== -1) return 'mimo';
    if (/(?:^|[^a-z0-9])zed(?:$|[^a-z0-9])/.test(nameExtra)) return 'zed';
    if (hay.indexOf('claude') !== -1 || hay.indexOf('sonnet') !== -1 || hay.indexOf('opus') !== -1 || hay.indexOf('haiku') !== -1) return 'claude';
    if (hay.indexOf('anthropic') !== -1) return 'anthropic';
    if (hay.indexOf('deepseek') !== -1 || /(?:^|[^a-z0-9])ds(?:$|[^a-z0-9])/.test(nameExtra)) return 'deepseek';
    if (hay.indexOf('bailian') !== -1 || hay.indexOf('dashscope') !== -1 || hay.indexOf('百炼') !== -1) return 'bailian';
    if (hay.indexOf('qwen') !== -1 || hay.indexOf('qwq') !== -1 || hay.indexOf('tongyi') !== -1 || hay.indexOf('通义') !== -1) return 'qwen';
    if (hay.indexOf('volcengine') !== -1 || hay.indexOf('ark.cn-') !== -1 || hay.indexOf('火山') !== -1) return 'volcengine';
    if (hay.indexOf('doubao') !== -1 || hay.indexOf('豆包') !== -1) return 'doubao';
    if (hay.indexOf('silicon') !== -1 || hay.indexOf('硅基') !== -1) return 'siliconflow';
    if (hay.indexOf('zhipu') !== -1 || hay.indexOf('bigmodel') !== -1 || hay.indexOf('glm') !== -1 || hay.indexOf('智谱') !== -1) return 'zhipu';
    if (hay.indexOf('kimi') !== -1) return 'kimi';
    if (hay.indexOf('moonshot') !== -1 || hay.indexOf('月之暗面') !== -1) return 'moonshot';
    if (hay.indexOf('minimax') !== -1) return 'minimax';
    if (hay.indexOf('stepfun') !== -1 || hay.indexOf('阶跃') !== -1) return 'stepfun';
    if (hay.indexOf('hunyuan') !== -1 || hay.indexOf('混元') !== -1 || hay.indexOf('tencent') !== -1) return 'hunyuan';
    if (hay.indexOf('wenxin') !== -1 || hay.indexOf('ernie') !== -1 || hay.indexOf('文心') !== -1) return 'wenxin';
    if (hay.indexOf('qianfan') !== -1 || hay.indexOf('baidu') !== -1 || hay.indexOf('百度') !== -1) return 'baiducloud';
    if (hay.indexOf('lingyi') !== -1 || hay.indexOf('01.ai') !== -1 || hay.indexOf('零一') !== -1 || nameExtra === 'yi') return 'yi';
    if (hay.indexOf('modelscope') !== -1 || hay.indexOf('魔搭') !== -1) return 'modelscope';
    if (hay.indexOf('grok') !== -1) return 'grok';
    if (hay.indexOf('xai') !== -1 || hay.indexOf('api.x.ai') !== -1) return 'xai';
    if (hay.indexOf('groq') !== -1) return 'groq';
    if (hay.indexOf('openrouter') !== -1) return 'openrouter';
    if (hay.indexOf('mistral') !== -1 || hay.indexOf('codestral') !== -1) return 'mistral';
    if (hay.indexOf('together') !== -1) return 'together';
    if (hay.indexOf('fireworks') !== -1) return 'fireworks';
    if (hay.indexOf('perplexity') !== -1) return 'perplexity';
    if (hay.indexOf('nvidia') !== -1) return 'nvidia';
    if (hay.indexOf('cerebras') !== -1) return 'cerebras';
    if (hay.indexOf('azure') !== -1) return 'azure';
    if (hay.indexOf('bedrock') !== -1) return 'bedrock';
    if (hay.indexOf('huggingface') !== -1 || hay.indexOf('hugging face') !== -1) return 'huggingface';
    if (hay.indexOf('302.ai') !== -1 || hay.indexOf('ai302') !== -1) return 'ai302';
    if (hay.indexOf('aihubmix') !== -1) return 'aihubmix';
    if (hay.indexOf('newapi') !== -1 || hay.indexOf('oneapi') !== -1) return 'newapi';
    if (hay.indexOf('ollama') !== -1 || hay.indexOf('11434') !== -1) return 'ollama';
    if (hay.indexOf('lmstudio') !== -1 || hay.indexOf('lm studio') !== -1 || hay.indexOf('1234') !== -1) return 'lmstudio';
    if (hay.indexOf('vllm') !== -1) return 'vllm';
    if (hay.indexOf('llamacpp') !== -1 || hay.indexOf('llama.cpp') !== -1) return 'llamacpp';
    if (hay.indexOf('cloudflare') !== -1) return 'cloudflare';
    if (hay.indexOf('cohere') !== -1) return 'cohere';
    if (hay.indexOf('replicate') !== -1) return 'replicate';
    if (hay.indexOf('cursor') !== -1) return 'cursor';
    if (hay.indexOf('workbuddy') !== -1) return 'workbuddy';
    if (hay.indexOf('trae') !== -1) return 'trae';
    if (hay.indexOf('kiro') !== -1) return 'kiro';
    if (hay.indexOf('poe') !== -1) return 'poe';
    if (hay.indexOf('novita') !== -1) return 'novita';
    if (hay.indexOf('chutes') !== -1) return 'chutes';
    if (hay.indexOf('gitee') !== -1) return 'giteeai';
    if (hay.indexOf('infinigence') !== -1 || hay.indexOf('infini-ai') !== -1) return 'infinigence';
    if (hay.indexOf('packyapi') !== -1) return 'packyapi';
    if (nameExtra.indexOf('openai') !== -1 || url.indexOf('api.openai.com') !== -1 || hay.indexOf('chatgpt') !== -1 || hay.indexOf('codex') !== -1 || hay.indexOf('gpt-') !== -1 || hay.indexOf('gpt') !== -1 || /(?:^|[^a-z0-9])o[134]-/.test(nameExtra)) return 'openai';
    if (hay.indexOf('demo') !== -1) return 'demo';
    return 'custom-oauth';
  }

  function resolveProfileBrandKey(prof, prov) {
    var k = resolveModelBrandKey(prov ? prov.name : '', prov ? prov.baseUrl : '', (prov && prov.oauthProviderId) || '');
    if (k === 'custom-oauth' && prof) {
      var mk = resolveModelBrandKey(prof.model || '', '', prof.name || '');
      if (mk !== 'custom-oauth') return mk;
    }
    return k;
  }

  var MP_CHEV_SVG = '<svg class="mp-trigger-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.2 6.2 8 10l3.8-3.8"/></svg>';

  function renderProviderIcon(key, sizePx, customSvg) {
    var px = Number(sizePx || 18);
    var map = (typeof window !== 'undefined' && window.ROKBOT_PROVIDER_ICONS) || {};
    var k = String(key || '').toLowerCase();
    var svgStr = customSvg || map[k] || '';
    if (!svgStr) {
      if (k === 'github-copilot') svgStr = map.githubcopilot || '';
      else if (k === 'google-gemini') svgStr = map.geminicli || map.gemini || '';
      else if (k === 'qwen-portal') svgStr = map.qwen || '';
      else if (k === 'anthropic-claude') svgStr = map.claude || map.anthropic || '';
      else if (k === 'openai-codex') svgStr = map.openai || '';
    }
    if (svgStr) {
      if (String(svgStr).indexOf('data:image/') === 0) {
        return '<img class="mq-brand-svg" src="' + esc(svgStr) + '" width="' + px + '" height="' + px + '" alt="" style="width:' + px + 'px;height:' + px + 'px;border-radius:5px;object-fit:contain;flex-shrink:0" />';
      }
      return '<span class="mq-brand-svg" style="width:' + px + 'px;height:' + px + 'px;font-size:' + px + 'px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;color:var(--text-primary)">' + svgStr + '</span>';
    }
    return '<span class="mq-brand-svg" style="width:' + px + 'px;height:' + px + 'px;border-radius:5px;background:var(--bg-surface-2);color:var(--text-secondary);font-size:' + Math.max(9, Math.round(px * 0.5)) + 'px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0">' + esc((k || 'AI').slice(0, 1).toUpperCase()) + '</span>';
  }

  function renderBrandLogoTile(key, label, sizeCls) {
    var k = String(key || '').toLowerCase();
    var map = (typeof window !== 'undefined' && window.ROKBOT_PROVIDER_ICONS) || {};
    var alias = k === 'github-copilot' ? 'githubcopilot' : (k === 'google-gemini' ? 'geminicli' : (k === 'qwen-portal' ? 'qwen' : (k === 'anthropic-claude' ? 'claude' : (k === 'openai-codex' ? 'openai' : k))));
    if (map[alias]) {
      var pxA = sizeCls === 'xs' ? 18 : (sizeCls === 'sm' ? 30 : (sizeCls === 'lg' ? 40 : 34));
      var iconPx = sizeCls === 'xs' ? 16 : (sizeCls === 'sm' ? 20 : (sizeCls === 'lg' ? 24 : 22));
      if (sizeCls === 'xs') {
        return renderProviderIcon(alias, iconPx);
      }
      var brA = sizeCls === 'sm' ? 8 : 10;
      return '<div class="model-brand-tile' + (sizeCls ? ' ' + sizeCls : '') + '" style="width:' + pxA + 'px;height:' + pxA + 'px;border-radius:' + brA + 'px;background:var(--bg-surface-2);border:1px solid var(--border-subtle);color:var(--text-primary)">' + renderProviderIcon(alias, iconPx) + '</div>';
    }
    var px = sizeCls === 'xs' ? 20 : (sizeCls === 'sm' ? 34 : (sizeCls === 'lg' ? 44 : 40));
    var br = sizeCls === 'xs' ? 6 : (sizeCls === 'sm' ? 10 : 12);
    var bg = '#F4F4F5';
    var border = '1px solid rgba(15,23,42,0.08)';
    var svg = '';

    if (k === 'openai') {
      bg = '#10A37F'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.2c2.1 0 3.9 1.2 4.7 3 1.9.3 3.5 1.8 3.9 3.7.4 1.9-.4 3.9-2 5 .3 1.9-.7 3.8-2.4 4.7-1.7.9-3.8.6-5.2-.7-1.4 1.3-3.5 1.6-5.2.7-1.7-.9-2.7-2.8-2.4-4.7-1.6-1.1-2.4-3.1-2-5 .4-1.9 2-3.4 3.9-3.7.8-1.8 2.6-3 4.7-3z"/><circle cx="12" cy="12" r="2.6"/></svg>';
    } else if (k === 'anthropic' || k === 'claude') {
      bg = '#D97757'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none"><path d="M14.2 5.2h2.4L21 18.8h-2.5l-1.1-3.3h-4.1l-1.1 3.3H9.7l4.5-13.6zm-.1 8.1h2.5l-1.2-3.9-1.3 3.9zM7.6 5.2H10L5.5 18.8H3L7.6 5.2z" fill="#fff"/></svg>';
    } else if (k === 'google' || k === 'gemini' || k === 'gemini-cli') {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><defs><linearGradient id="rbGem" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#4285F4"/><stop offset="50%" stop-color="#8B5CF6"/><stop offset="100%" stop-color="#EC4899"/></linearGradient></defs><path d="M12 2.5C12.8 7.5 16.5 11.2 21.5 12C16.5 12.8 12.8 16.5 12 21.5C11.2 16.5 7.5 12.8 2.5 12C7.5 11.2 11.2 7.5 12 2.5Z" fill="url(#rbGem)"/></svg>';
    } else if (k === 'github' || k === 'github-copilot') {
      bg = '#18181B'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="#fff"><path d="M12 2C6.48 2 2 6.58 2 12.22c0 4.52 2.86 8.35 6.84 9.7.5.1.68-.22.68-.48v-1.7c-2.78.62-3.37-1.2-3.37-1.2-.45-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.62.07-.62 1 .07 1.53 1.06 1.53 1.06.9 1.57 2.35 1.12 2.92.85.09-.66.35-1.12.64-1.38-2.22-.26-4.55-1.14-4.55-5.06 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.27 2.75 1.05A9.4 9.4 0 0112 6.84c.85 0 1.71.12 2.51.34 1.91-1.32 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.93-2.34 4.8-4.57 5.05.36.32.68.94.68 1.9v2.82c0 .27.18.59.69.48A10.22 10.22 0 0022 12.22C22 6.58 17.52 2 12 2z"/></svg>';
    } else if (k === 'qwen' || k === 'qwen-portal') {
      bg = '#615CED'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round"><polygon points="12,3 20,7.5 20,16.5 12,21 4,16.5 4,7.5"/><path d="M12 8.2L15.4 10.2V14L12 16L8.6 14V10.2Z"/></svg>';
    } else if (k === 'deepseek') {
      bg = '#4D6BFE'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="62%" height="62%" fill="#fff"><path d="M19.2 10.4c-.7-3.1-3.4-5.2-6.7-5.2-3.8 0-6.9 3-6.9 6.8 0 3.8 3.1 6.8 7 6.8 2.8 0 5.1-1.5 6.2-3.9.2-.4-.1-.8-.5-.7-1.1.3-2.2.1-3.1-.6 1.5-.2 2.9-1.2 4-3.2zM10.5 11a1.1 1.1 0 110 2.2 1.1 1.1 0 010-2.2z"/></svg>';
    } else if (k === 'xai' || k === 'grok') {
      bg = '#09090B'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round"><path d="M6.5 17.5L17.5 6.5"/><path d="M7 7.5l9.5 9.5"/><circle cx="12" cy="12" r="7.5" stroke-opacity="0.4"/></svg>';
    } else if (k === 'openrouter') {
      bg = '#6366F1'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.2"/><circle cx="18" cy="7" r="2.2"/><circle cx="18" cy="17" r="2.2"/><path d="M8.2 11.4l7.6-3.6M8.2 12.6l7.6 3.6"/></svg>';
    } else if (k === 'groq') {
      bg = '#F55036'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M16.5 8.5A6 6 0 1018 12h-5.5v3.5"/></svg>';
    } else if (k === 'ollama') {
      bg = '#18181B'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="#fff"><path d="M8.5 4.5c1 0 1.8 1.1 2.1 2.6.9-.2 1.9-.2 2.8 0 .3-1.5 1.1-2.6 2.1-2.6 1.1 0 1.8 1.3 1.7 3 1.2 1.1 1.8 2.7 1.8 4.6 0 3.7-3 6.4-7 6.4s-7-2.7-7-6.4c0-1.9.6-3.5 1.8-4.6-.1-1.7.6-3 1.7-3z"/><circle cx="9.6" cy="11.6" r="1" fill="#18181B"/><circle cx="14.4" cy="11.6" r="1" fill="#18181B"/></svg>';
    } else if (k === 'moonshot' || k === 'kimi') {
      bg = '#0F172A'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="#fff"><path d="M14.8 4.4A7.6 7.6 0 1019.6 16a6.4 6.4 0 01-4.8-11.6z"/></svg>';
    } else if (k === 'zhipu') {
      bg = '#2563EB'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 7h12L6 17h12"/></svg>';
    } else if (k === 'minimax') {
      bg = '#E11D48'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 16V8l4.5 5L12 8l3.5 5L20 8v8"/></svg>';
    } else if (k === 'gmail') {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><path d="M3 7.5v9A1.5 1.5 0 004.5 18H7v-6.5l5 3.8 5-3.8V18h2.5a1.5 1.5 0 001.5-1.5v-9L12 13.8 3 7.5z" fill="#EA4335"/><path d="M3 7.5L7 10.5V18H4.5A1.5 1.5 0 013 16.5v-9z" fill="#4285F4"/><path d="M21 7.5L17 10.5V18h2.5a1.5 1.5 0 001.5-1.5v-9z" fill="#34A853"/></svg>';
    } else if (k.indexOf('google-calendar') !== -1) {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><rect x="4" y="4" width="16" height="16" rx="3" fill="#fff" stroke="#4285F4" stroke-width="2"/><path d="M4 9h16" stroke="#4285F4" stroke-width="2"/><text x="12" y="16.5" text-anchor="middle" font-size="7.5" font-weight="800" fill="#1A73E8">31</text></svg>';
    } else if (k.indexOf('google-drive') !== -1) {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><polygon points="12,4 5.5,15.5 9,15.5 15.5,4" fill="#0F9D58"/><polygon points="12,4 18.5,15.5 15,15.5 8.5,4" fill="#F4B400"/><polygon points="5.5,15.5 18.5,15.5 16.5,19 7.5,19" fill="#4285F4"/></svg>';
    } else if (k.indexOf('google-docs') !== -1) {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><rect x="5" y="3" width="14" height="18" rx="2" fill="#4285F4"/><path d="M8.5 9h7M8.5 12.5h7M8.5 16h4.5" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/></svg>';
    } else if (k.indexOf('google-sheets') !== -1) {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><rect x="5" y="3" width="14" height="18" rx="2" fill="#0F9D58"/><path d="M8.5 9h7M8.5 13h7M12 9v8" stroke="#fff" stroke-width="1.6"/></svg>';
    } else if (k.indexOf('outlook') !== -1) {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><rect x="4" y="5" width="16" height="14" rx="2.5" fill="#0078D4"/><circle cx="12" cy="12" r="3.4" fill="none" stroke="#fff" stroke-width="1.9"/></svg>';
    } else if (k === 'notion') {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%"><rect x="4" y="4" width="16" height="16" rx="2.5" fill="#18181B"/><path d="M8.5 16.5v-9h2l3.8 5.8V7.5h1.7v9h-2l-3.8-5.8v5.8H8.5z" fill="#fff"/></svg>';
    } else if (k === 'slack') {
      bg = '#FFFFFF';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%"><rect x="9.5" y="3" width="2.4" height="7" rx="1.2" fill="#E01E5A"/><rect x="12.5" y="14" width="2.4" height="7" rx="1.2" fill="#2EB67D"/><rect x="3" y="12.5" width="7" height="2.4" rx="1.2" fill="#36C5F0"/><rect x="14" y="9.5" width="7" height="2.4" rx="1.2" fill="#ECB22E"/></svg>';
    } else if (k === 'discord') {
      bg = '#5865F2'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="#fff"><path d="M19.5 6.4A14 14 0 0016 5.2l-.4.8a12.5 12.5 0 00-7.2 0L8 5.2a14 14 0 00-3.5 1.2C2.3 9.7 1.8 13 2 16.2a14.5 14.5 0 004.3 2.2l.9-1.5c-.6-.2-1.1-.5-1.6-.8l.4-.3c3 1.4 6.5 1.4 9.5 0l.4.3c-.5.3-1 .6-1.6.8l.9 1.5a14.5 14.5 0 004.3-2.2c.3-3.6-.5-6.9-2-9.8zM9.2 14.1c-.9 0-1.6-.8-1.6-1.7s.7-1.7 1.6-1.7c.9 0 1.6.8 1.6 1.7s-.7 1.7-1.6 1.7zm5.6 0c-.9 0-1.6-.8-1.6-1.7s.7-1.7 1.6-1.7c.9 0 1.6.8 1.6 1.7s-.7 1.7-1.6 1.7z"/></svg>';
    } else if (k === 'telegram') {
      bg = '#229ED9'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="#fff"><path d="M20.4 5.2L3.8 11.6c-1.1.4-1.1 1.1-.2 1.4l4.3 1.3 1.6 5c.2.5.4.7.8.7.4 0 .6-.2.9-.5l2.1-2 4.3 3.2c.8.4 1.4.2 1.6-.7L21.9 6.6c.3-1.2-.5-1.7-1.5-1.4z"/></svg>';
    } else if (k === 'feishu') {
      bg = '#00D6B9'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="#fff"><path d="M4.5 17.5L13 4.5l6.5 5.2-6 5.8-9 2z"/><path d="M13.5 15.5l5.5 3-7.5 1z" fill="#2563EB"/></svg>';
    } else if (k === 'linear') {
      bg = '#5E6AD2'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="7.5"/><path d="M7.5 16.5l9-9"/></svg>';
    } else if (k === 'jira') {
      bg = '#0052CC'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="#fff"><path d="M12.3 3.5l6 6a1.5 1.5 0 010 2.1l-4.2 4.2-4-4 2.2-2.2-2.2-2.2 2.2-3.9zM7.5 8.5l4.2 4.2-2.2 2.2 2.2 2.2-2.2 3.4-6-6a1.5 1.5 0 010-2.1l4-3.9z"/></svg>';
    } else if (k === 'sentry') {
      bg = '#362D59'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4.5l7.5 13H15M9.5 9l4 7M6.5 14l2.5 3.5H4.5z"/></svg>';
    } else if (k === 'figma') {
      bg = '#1E1E1E'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="56%" height="56%"><rect x="7" y="4" width="5" height="5" rx="2.5" fill="#F24E1E"/><rect x="12" y="4" width="5" height="5" rx="2.5" fill="#FF7262"/><rect x="7" y="9" width="5" height="5" rx="2.5" fill="#A259FF"/><circle cx="14.5" cy="11.5" r="2.5" fill="#1ABCFE"/><path d="M7 14h5v2.5a2.5 2.5 0 11-5 0V14z" fill="#0ACF83"/></svg>';
    } else if (k === 'stripe') {
      bg = '#635BFF'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="56%" height="56%" fill="#fff"><path d="M11.6 9.3c0-.8.7-1.1 1.7-1.1 1.5 0 3.3.5 4.7 1.2V5.3c-1.6-.6-3.1-.9-4.7-.9-3.8 0-6.4 2-6.4 5.3 0 5.1 7 4.3 7 6.5 0 .9-.8 1.2-1.9 1.2-1.6 0-3.7-.7-5.3-1.6v4.2c1.8.8 3.6 1.1 5.3 1.1 3.9 0 6.6-1.9 6.6-5.3 0-5.5-7-4.5-7-6.5z"/></svg>';
    } else if (k === 'postgresql' || k === 'duckdb' || k === 'mcp-sqlite') {
      bg = k === 'duckdb' ? '#FFF000' : (k === 'mcp-sqlite' ? '#0F766E' : '#336791'); border = 'none';
      var dbStroke = k === 'duckdb' ? '#18181B' : '#fff';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="' + dbStroke + '" stroke-width="2"><ellipse cx="12" cy="7" rx="6.5" ry="2.6"/><path d="M5.5 7v10c0 1.4 2.9 2.6 6.5 2.6s6.5-1.2 6.5-2.6V7M5.5 12c0 1.4 2.9 2.6 6.5 2.6s6.5-1.2 6.5-2.6"/></svg>';
    } else if (k === 'hubspot') {
      bg = '#FF7A59'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2"><circle cx="13" cy="11" r="3"/><circle cx="6.5" cy="14" r="1.5" fill="#fff"/><circle cx="18.5" cy="6.5" r="1.5" fill="#fff"/><path d="M10.5 12.2l-2.8 1.3M15.2 9l2.4-1.8"/></svg>';
    } else if (k === 'salesforce') {
      bg = '#00A1E0'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="#fff"><path d="M9.5 7.5A4.2 4.2 0 0117 9.2a3.3 3.3 0 01.7 6.5H7.2A3.6 3.6 0 017 8.7c.7-.8 1.6-1.2 2.5-1.2z"/></svg>';
    } else if (k === 'cua-driver') {
      bg = '#2563EB'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="12" rx="2.5"/><path d="M8.5 20h7M12 16.5V20"/></svg>';
    } else if (k === 'mcp-filesystem') {
      bg = '#0284C7'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5a2 2 0 012-2H10l2 2h6.5a2 2 0 012 2V17a2 2 0 01-2 2h-13a2 2 0 01-2-2V7.5z"/></svg>';
    } else if (k === 'mcp-git') {
      bg = '#F05032'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><circle cx="7.5" cy="7" r="2"/><circle cx="7.5" cy="17" r="2"/><circle cx="16.5" cy="10" r="2"/><path d="M7.5 9v6M16.5 12c0 2-3.5 2.5-9 3"/></svg>';
    } else if (k === 'mcp-fetch') {
      bg = '#0EA5E9'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2"><circle cx="12" cy="12" r="7.5"/><path d="M4.5 12h15M12 4.5a11 11 0 010 15M12 4.5a11 11 0 000 15"/></svg>';
    } else if (k === 'aurora-theme' || k.indexOf('theme') !== -1) {
      bg = 'linear-gradient(135deg,#06B6D4,#6366F1)'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2"><path d="M12 4.2l1.8 4.2 4.4 1.8-4.4 1.8L12 16.2l-1.8-4.2-4.4-1.8 4.4-1.8z"/></svg>';
    } else if (k === 'prompt-templates' || k.indexOf('prompt') !== -1) {
      bg = '#F59E0B'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><rect x="6" y="4.5" width="12" height="15" rx="2"/><path d="M9.5 9.5h5M9.5 13h5M9.5 16.5h3"/></svg>';
    } else if (k === 'custom-oauth' || k === 'demo') {
      bg = '#18181B'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round"><circle cx="8" cy="14" r="3.5"/><path d="M10.8 11.5L18.5 5M16 7.2l2 2"/></svg>';
    } else if (k === 'coding-agents' || k.indexOf('cod') !== -1 || k.indexOf('dev') !== -1) {
      bg = '#10B981'; border = 'none';
      svg = '<svg viewBox="0 0 24 24" width="58%" height="58%" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 8.5L4.5 12l4 3.5M15.5 8.5l4 3.5-4 3.5M13.5 6.5l-3 11"/></svg>';
    } else {
      var cols = ['#2563EB', '#06B6D4', '#7C3AED', '#EA580C', '#059669'];
      var codeSum = 0;
      for (var ci = 0; ci < k.length; ci++) codeSum += k.charCodeAt(ci);
      bg = cols[codeSum % cols.length]; border = 'none';
      var glyphs = (label || key || 'AI').slice(0, 2).toUpperCase();
      svg = '<span style="color:#fff;font-weight:700;font-size:' + (px <= 34 ? '12' : '14') + 'px">' + esc(glyphs) + '</span>';
    }
    return '<div class="model-brand-tile' + (sizeCls ? ' ' + sizeCls : '') + '" style="width:' + px + 'px;height:' + px + 'px;border-radius:' + br + 'px;background:' + bg + ';border:' + border + '">' + svg + '</div>';
  }

  function renderProviderBrandTile(name, baseUrl, sizeCls) {
    return renderBrandLogoTile(resolveModelBrandKey(name, baseUrl, ''), name, sizeCls);
  }

  /* ==================== MAGPIE-STYLE SEARCHABLE MODEL PICKER ==================== */
  var FAV_MODELS_KEY = 'rokbot_fav_models_v1';
  var activeModelPickerCleanup = null;

  function loadFavoriteModels() {
    try {
      var raw = localStorage.getItem(FAV_MODELS_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function saveFavoriteModels(list) {
    try {
      localStorage.setItem(FAV_MODELS_KEY, JSON.stringify(list || []));
    } catch (e) {}
  }

  function toggleFavoriteModel(favKey) {
    var list = loadFavoriteModels();
    var idx = list.indexOf(favKey);
    if (idx === -1) list.push(favKey);
    else list.splice(idx, 1);
    saveFavoriteModels(list);
    return idx === -1;
  }

  function mpShortCtx(tokens) {
    var n = Number(tokens || 0);
    if (!n) return '';
    if (n >= 1000000) return (n % 1000000 === 0 ? (n / 1000000) : (n / 1000000).toFixed(1)) + 'M';
    return Math.round(n / 1000) + 'K';
  }

  function mpDisplayModelName(prof, prov) {
    if (!prof) return '';
    var nm = String(prof.name || prof.model || '');
    if (prov && prov.name && nm.indexOf(prov.name + ' · ') === 0) {
      return nm.slice((prov.name + ' · ').length);
    }
    return nm || String(prof.model || '');
  }

  function closeModelPickerPopover() {
    if (typeof activeModelPickerCleanup === 'function') {
      var fn = activeModelPickerCleanup;
      activeModelPickerCleanup = null;
      fn();
    }
  }

  function renderModelPickerTriggerHtml(opts) {
    var cfg = (state.modelResp && state.modelResp.config) || {};
    var providers = cfg.providers || [];
    var profiles = cfg.profiles || [];
    var selId = opts.selectedProfileId || '';
    var selProf = selId ? profiles.find(function (pr) { return pr.id === selId; }) : null;
    var selProv = selProf ? providers.find(function (p) { return p.id === selProf.providerId; }) : null;

    var hiddenAttrs = '';
    if (opts.inputId) hiddenAttrs += ' id="' + esc(opts.inputId) + '"';
    if (opts.dataAttr) hiddenAttrs += ' ' + opts.dataAttr + '="' + esc(opts.dataVal || '') + '"';

    var innerHtml = '';
    if (selProf) {
      var bKey = resolveProfileBrandKey(selProf, selProv);
      var disp = mpDisplayModelName(selProf, selProv);
      innerHtml =
        renderProviderIcon(bKey, 16) +
        '<span class="mp-trigger-name">' + esc(disp) + '</span>' +
        (selProf.model && selProf.model !== disp ? '<span class="mp-trigger-id">' + esc(selProf.model) + '</span>' : '') +
        MP_CHEV_SVG;
    } else {
      var emptyLabel = opts.emptyLabel || (opts.allowInherit ? t('沿用默认路由', 'Follow Default Route') : t('选择模型...', 'Select model...'));
      innerHtml =
        '<span class="mp-trigger-name" style="color:var(--text-muted);font-weight:400">' + esc(emptyLabel) + '</span>' +
        MP_CHEV_SVG;
    }

    var trigAttrs = ' data-mp-trigger="1"';
    if (opts.triggerId) trigAttrs += ' id="' + esc(opts.triggerId) + '"';
    if (opts.triggerDataAttr) trigAttrs += ' ' + opts.triggerDataAttr + '="' + esc(opts.triggerDataVal || '') + '"';
    if (opts.allowInherit) trigAttrs += ' data-mp-inherit="1"';
    if (opts.emptyLabel) trigAttrs += ' data-mp-empty="' + esc(opts.emptyLabel) + '"';
    if (selId) trigAttrs += ' data-mp-selected="' + esc(selId) + '"';

    return (
      '<div class="mp-trigger-wrap"' + (opts.wrapStyle ? (' style="' + esc(opts.wrapStyle) + '"') : '') + '>' +
      '<input type="hidden" value="' + esc(selId) + '"' + hiddenAttrs + ' />' +
      '<button type="button" class="mp-trigger"' + trigAttrs + '>' + innerHtml + '</button>' +
      '</div>'
    );
  }

  function updateModelPickerTriggerVisual(triggerEl, prof, opts) {
    if (!triggerEl) return;
    var wrap = triggerEl.closest ? triggerEl.closest('.mp-trigger-wrap') : triggerEl.parentElement;
    var hidden = wrap ? wrap.querySelector('input[type="hidden"]') : null;
    var cfg = (state.modelResp && state.modelResp.config) || {};
    var providers = cfg.providers || [];
    if (hidden) hidden.value = prof ? prof.id : '';
    triggerEl.setAttribute('data-mp-selected', prof ? prof.id : '');
    if (prof) {
      var prov = providers.find(function (p) { return p.id === prof.providerId; });
      var bKey = resolveProfileBrandKey(prof, prov);
      var disp = mpDisplayModelName(prof, prov);
      triggerEl.innerHTML =
        renderProviderIcon(bKey, 16) +
        '<span class="mp-trigger-name">' + esc(disp) + '</span>' +
        (prof.model && prof.model !== disp ? '<span class="mp-trigger-id">' + esc(prof.model) + '</span>' : '') +
        MP_CHEV_SVG;
    } else {
      var emptyLabel = (opts && opts.emptyLabel) || triggerEl.getAttribute('data-mp-empty') || ((opts && opts.allowInherit) || triggerEl.getAttribute('data-mp-inherit') === '1' ? t('沿用默认路由', 'Follow Default Route') : t('选择模型...', 'Select model...'));
      triggerEl.innerHTML =
        '<span class="mp-trigger-name" style="color:var(--text-muted);font-weight:400">' + esc(emptyLabel) + '</span>' +
        MP_CHEV_SVG;
    }
  }

  function mountModelPickerOverlay(triggerEl, providers, opts) {
    closeAllCustomSelects();
    closeModelPickerPopover();

    var isMobile = (typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024) <= 640;
    var activeScope = 'all';
    var searchVal = '';
    var onUpdate = (opts && opts.onUpdate) || function () {};
    var sheetTitle = (opts && opts.title) || t('选择模型', 'Select model');

    var pop = document.createElement('div');
    pop.className = 'mp-popover' + (isMobile ? ' is-mobile-sheet' : '');
    if (isMobile) {
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-modal', 'true');
      pop.setAttribute('aria-label', sheetTitle);
    }
    pop.innerHTML =
      (isMobile
        ? '<div class="mp-sheet-handle"></div>' +
          '<div class="mp-sheet-header">' +
          '<strong class="mp-sheet-title">' + esc(sheetTitle) + '</strong>' +
          '<button type="button" class="mp-sheet-close" id="mpSheetCloseBtn" aria-label="' + esc(t('关闭', 'Close')) + '">&times;</button>' +
          '</div>'
        : '') +
      '<div class="mp-search-wrap">' +
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>' +
      '<input type="text" id="mpSearchInput" placeholder="' + esc(t('筛选，或输入任意模型 ID...', 'Filter, or enter any model ID...')) + '" autocomplete="off" />' +
      '</div>' +
      '<div class="mp-body">' +
      '<div class="mp-rail" id="mpRail"></div>' +
      '<div class="mp-list" id="mpList"></div>' +
      '</div>';

    var backdrop = null;
    if (isMobile) {
      backdrop = document.createElement('div');
      backdrop.className = 'mp-sheet-backdrop';
      backdrop.appendChild(pop);
      document.body.appendChild(backdrop);
      acquireBodyScrollLock();
      var downOnBackdrop = false;
      backdrop.onmousedown = function (ev) {
        downOnBackdrop = Boolean(ev && ev.target === backdrop);
      };
      backdrop.ontouchstart = function (ev) {
        downOnBackdrop = Boolean(ev && ev.target === backdrop);
      };
      backdrop.onclick = function (ev) {
        if (ev && ev.target === backdrop && (downOnBackdrop || ev.detail === 0)) {
          closeModelPickerPopover();
        }
        downOnBackdrop = false;
      };
      var closeBtn = pop.querySelector('#mpSheetCloseBtn');
      if (closeBtn) closeBtn.onclick = function () { closeModelPickerPopover(); };
    } else {
      document.body.appendChild(pop);
    }

    var positionPop = function () {
      if (isMobile) return;
      var rect = triggerEl.getBoundingClientRect();
      var vw = window.innerWidth;
      var vh = window.innerHeight;
      var popW = Math.min(510, vw - 16);
      var popH = Math.min(430, vh - 24);
      var left = Math.max(8, Math.min(rect.left, vw - popW - 8));
      var top = rect.bottom + 6;
      if (top + popH > vh - 8 && rect.top - popH - 6 >= 8) {
        top = rect.top - popH - 6;
      } else if (top + popH > vh - 8) {
        top = Math.max(8, vh - popH - 8);
      }
      pop.style.left = Math.round(left) + 'px';
      pop.style.top = Math.round(top) + 'px';
      pop.style.width = Math.round(popW) + 'px';
      pop.style.maxHeight = Math.round(popH) + 'px';
    };
    positionPop();

    var onDocDown = function (ev) {
      if (isMobile) return;
      if (pop.contains(ev.target) || triggerEl.contains(ev.target)) return;
      closeModelPickerPopover();
    };
    var onKeyDown = function (ev) {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        closeModelPickerPopover();
      }
    };
    var onScroll = function (ev) {
      if (isMobile) return;
      if (ev && pop.contains(ev.target)) return;
      positionPop();
    };
    var cleanup = function () {
      document.removeEventListener('mousedown', onDocDown, true);
      document.removeEventListener('touchstart', onDocDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', positionPop);
      window.removeEventListener('scroll', onScroll, true);
      if (backdrop) {
        releaseBodyScrollLock();
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      } else if (pop.parentNode) {
        pop.parentNode.removeChild(pop);
      }
    };
    if (!isMobile) {
      document.addEventListener('mousedown', onDocDown, true);
      document.addEventListener('touchstart', onDocDown, true);
      window.addEventListener('resize', positionPop);
      window.addEventListener('scroll', onScroll, true);
    }
    document.addEventListener('keydown', onKeyDown, true);
    activeModelPickerCleanup = cleanup;

    var gridSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/></svg>';
    var starSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="m12 3.5 2.6 5.3 5.9.8-4.2 4.1 1 5.8-5.3-2.8-5.3 2.8 1-5.8-4.2-4.1 5.9-.8z"/></svg>';

    var renderRail = function () {
      var railEl = pop.querySelector('#mpRail');
      if (!railEl) return;
      var html =
        '<button type="button" class="mp-rail-btn' + (activeScope === 'all' ? ' active' : '') + '" data-mp-scope="all" title="' + esc(t('全部服务商', 'All providers')) + '">' + gridSvg + '</button>' +
        '<button type="button" class="mp-rail-btn' + (activeScope === 'fav' ? ' active' : '') + '" data-mp-scope="fav" title="' + esc(t('收藏', 'Favorites')) + '">' + starSvg + '</button>' +
        (providers.length > 0 ? '<div class="mp-rail-sep"></div>' : '');
      html += providers.map(function (p) {
        var bKey = resolveModelBrandKey(p.name, p.baseUrl, p.oauthProviderId || '');
        return '<button type="button" class="mp-rail-btn' + (activeScope === p.id ? ' active' : '') + '" data-mp-scope="' + esc(p.id) + '" title="' + esc(p.name) + '">' + renderProviderIcon(bKey, 17) + '</button>';
      }).join('');
      railEl.innerHTML = html;
      var rBtns = railEl.querySelectorAll('[data-mp-scope]');
      for (var i = 0; i < rBtns.length; i++) {
        rBtns[i].onclick = function () {
          activeScope = this.getAttribute('data-mp-scope') || 'all';
          renderRail();
          onUpdate(activeScope, searchVal);
        };
      }
    };

    var sInput = pop.querySelector('#mpSearchInput');
    if (sInput) {
      var composing = false;
      sInput.addEventListener('compositionstart', function () { composing = true; });
      sInput.addEventListener('compositionend', function () {
        composing = false;
        searchVal = sInput.value;
        onUpdate(activeScope, searchVal);
      });
      sInput.oninput = function () {
        if (composing) return;
        searchVal = sInput.value;
        onUpdate(activeScope, searchVal);
      };
      if (!isMobile) {
        setTimeout(function () { sInput.focus(); }, 10);
      }
    }

    return {
      pop: pop,
      renderRail: renderRail,
      getState: function () { return { activeScope: activeScope, searchVal: searchVal }; }
    };
  }

  function openModelPickerPopover(triggerEl, opts) {
    if (!triggerEl) return;
    opts = opts || {};

    var cfg = (state.modelResp && state.modelResp.config) || {};
    var providers = cfg.providers || [];
    var profiles = cfg.profiles || [];
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var defProfId = (cfg.defaultRoute && cfg.defaultRoute.profileId) || '';
    var allowInherit = Boolean(opts.allowInherit || triggerEl.getAttribute('data-mp-inherit') === '1');
    var selectedId = opts.selectedProfileId != null ? opts.selectedProfileId : (triggerEl.getAttribute('data-mp-selected') || '');

    var shell = mountModelPickerOverlay(triggerEl, providers, {
      title: opts.title || t('选择模型', 'Select model'),
      onUpdate: function (nextScope, nextSearch) { renderList(nextScope, nextSearch); }
    });
    var pop = shell.pop;

    var enableAndSelect = async function (providerId, modelId, displayName, ctxTokens) {
      try {
        var res = await api('/model/providers/' + encodeURIComponent(providerId) + '/custom-model', {
          method: 'POST',
          body: JSON.stringify({
            model: modelId,
            modality: 'chat',
            displayName: displayName || modelId,
            contextWindowTokens: Number(ctxTokens || 128000),
            enableProfile: true
          })
        });
        if (res.config) {
          state.modelResp = state.modelResp || { ok: true };
          state.modelResp.config = res.config;
        }
        if (res.syncedCatalog) {
          state.syncedCatalogs = state.syncedCatalogs || {};
          state.syncedCatalogs[providerId] = res.syncedCatalog;
        }
        var latestProfiles = (state.modelResp && state.modelResp.config && state.modelResp.config.profiles) || [];
        var createdProf = res.profileCreated || latestProfiles.find(function (pr) { return pr.providerId === providerId && pr.model === modelId; });
        if (createdProf) {
          updateModelPickerTriggerVisual(triggerEl, createdProf, opts);
          closeModelPickerPopover();
          if (typeof opts.onSelect === 'function') opts.onSelect(createdProf.id, createdProf);
        }
      } catch (err) {
        toast((err && err.message) || t('启用模型失败', 'Failed to enable model'), 'danger');
      }
    };

    var renderList = function (activeScope, searchVal) {
      if (activeScope == null) {
        var st = shell.getState();
        activeScope = st.activeScope;
        searchVal = st.searchVal;
      }
      var listEl = pop.querySelector('#mpList');
      if (!listEl) return;
      var favs = loadFavoriteModels();
      var q = String(searchVal || '').trim().toLowerCase();
      var html = '';

      if (allowInherit && !q && activeScope === 'all') {
        html +=
          '<div class="mp-item' + (!selectedId ? ' selected' : '') + '" data-mp-pick-id="">' +
          '<span class="mp-item-name" style="color:var(--text-secondary)">' + esc(t('沿用默认路由', 'Follow Default Route')) + '</span>' +
          '<span class="mp-item-id">' + esc(t('自动继承当前主模型', 'Inherit primary model')) + '</span>' +
          '</div>';
      }

      var matchCount = 0;
      var exactMatch = false;
      var visibleProviders = providers.filter(function (p) {
        return activeScope === 'all' || activeScope === 'fav' || activeScope === p.id;
      });

      visibleProviders.forEach(function (p) {
        var bKey = resolveModelBrandKey(p.name, p.baseUrl, p.oauthProviderId || '');
        var provProfiles = profiles.filter(function (pr) { return pr.providerId === p.id; });
        var profByModel = {};
        provProfiles.forEach(function (pr) { profByModel[pr.model] = pr; });

        var catEntry = syncedMap[p.id];
        var syncedChat = (catEntry && Array.isArray(catEntry.models))
          ? catEntry.models.filter(function (m) { return (!m.modality || m.modality === 'chat') && !m.hidden; })
          : [];

        var groupItems = '';
        provProfiles.forEach(function (pr) {
          var favKey = p.id + '::' + pr.model;
          var isFav = favs.indexOf(favKey) !== -1;
          if (activeScope === 'fav' && !isFav) return;
          var disp = mpDisplayModelName(pr, p);
          if (q) {
            var hay = (disp + ' ' + pr.model + ' ' + p.name).toLowerCase();
            if (hay.indexOf(q) === -1) return;
          }
          if (q && pr.model.toLowerCase() === q) exactMatch = true;
          matchCount += 1;
          var isSel = selectedId === pr.id;
          var badgeTxt = pr.id === defProfId ? t('默认', 'Default') : (p.authType === 'oauth' ? 'OAuth' : mpShortCtx(pr.contextWindowTokens));
          var itemBrandKey = resolveProfileBrandKey(pr, p);
          groupItems +=
            '<div class="mp-item' + (isSel ? ' selected' : '') + '" data-mp-pick-id="' + esc(pr.id) + '">' +
            renderProviderIcon(itemBrandKey, 16) +
            '<span class="mp-item-name">' + esc(disp) + '</span>' +
            (badgeTxt ? '<span class="mp-item-badge">' + esc(badgeTxt) + '</span>' : '') +
            '<span class="mp-item-id">' + esc(pr.model) + '</span>' +
            '<button type="button" class="mp-star-btn' + (isFav ? ' starred' : '') + '" data-mp-fav="' + esc(favKey) + '" title="' + esc(t('收藏', 'Favorite')) + '">' + (isFav ? '&#9733;' : '&#9734;') + '</button>' +
            '</div>';
        });

        // Also offer synced upstream chat models not yet enabled as profiles
        var extraShown = 0;
        syncedChat.forEach(function (m) {
          if (profByModel[m.id]) return;
          if (extraShown >= 24 && !q) return;
          var favKey = p.id + '::' + m.id;
          var isFav = favs.indexOf(favKey) !== -1;
          if (activeScope === 'fav' && !isFav) return;
          var disp = m.displayName || m.id;
          if (q) {
            var hay = (disp + ' ' + m.id + ' ' + p.name).toLowerCase();
            if (hay.indexOf(q) === -1) return;
          }
          if (q && m.id.toLowerCase() === q) exactMatch = true;
          matchCount += 1;
          extraShown += 1;
          var syncBrandKey = resolveProfileBrandKey({ model: m.id, name: disp }, p);
          groupItems +=
            '<div class="mp-item" data-mp-enable-prov="' + esc(p.id) + '" data-mp-enable-model="' + esc(m.id) + '" data-mp-enable-name="' + esc(disp) + '" data-mp-enable-ctx="' + esc(String(m.contextWindowTokens || 128000)) + '">' +
            renderProviderIcon(syncBrandKey, 16) +
            '<span class="mp-item-name">' + esc(disp) + '</span>' +
            '<span class="mp-item-badge">+ ' + esc(t('启用', 'Add')) + '</span>' +
            '<span class="mp-item-id">' + esc(m.id) + '</span>' +
            '<button type="button" class="mp-star-btn' + (isFav ? ' starred' : '') + '" data-mp-fav="' + esc(favKey) + '" title="' + esc(t('收藏', 'Favorite')) + '">' + (isFav ? '&#9733;' : '&#9734;') + '</button>' +
            '</div>';
        });

        if (groupItems) {
          html += '<div class="mp-group-title">' + renderProviderIcon(bKey, 13) + '<span>' + esc(p.name) + '</span></div>' + groupItems;
        }
      });

      if (q && !exactMatch && providers.length > 0) {
        var targetProv = (activeScope !== 'all' && activeScope !== 'fav')
          ? providers.find(function (p) { return p.id === activeScope; })
          : (providers.find(function (p) { return p.baseUrl !== 'demo://local'; }) || providers[0]);
        if (targetProv) {
          html +=
            '<div class="mp-group-title">' + esc(t('自定义模型 ID', 'Custom model ID')) + '</div>' +
            '<div class="mp-item" data-mp-enable-prov="' + esc(targetProv.id) + '" data-mp-enable-model="' + esc(String(searchVal || '').trim()) + '" data-mp-enable-name="' + esc(String(searchVal || '').trim()) + '" data-mp-enable-ctx="128000">' +
            '<span class="mp-item-badge">+ ' + esc(t('添加', 'Use')) + '</span>' +
            '<span class="mp-item-name">' + esc(t('使用自定义模型 ID: ', 'Use custom model ID: ') + '"' + String(searchVal || '').trim() + '"') + '</span>' +
            '<span class="mp-item-id">' + esc(targetProv.name) + '</span>' +
            '</div>';
        }
      }

      if (!html && matchCount === 0) {
        html = '<div style="padding:20px;text-align:center;font-size:12.5px;color:var(--text-muted)">' + esc(activeScope === 'fav' ? t('暂无收藏模型，点击右侧星标收藏', 'No favorite models yet') : t('无匹配模型', 'No matching models')) + '</div>';
      }

      listEl.innerHTML = html;

      var favBtns = listEl.querySelectorAll('[data-mp-fav]');
      for (var fb = 0; fb < favBtns.length; fb++) {
        favBtns[fb].onclick = function (ev) {
          ev.stopPropagation();
          var fk = this.getAttribute('data-mp-fav');
          toggleFavoriteModel(fk);
          renderList(activeScope, searchVal);
        };
      }

      var pickRows = listEl.querySelectorAll('[data-mp-pick-id]');
      for (var pr = 0; pr < pickRows.length; pr++) {
        pickRows[pr].onclick = function () {
          var pid = this.getAttribute('data-mp-pick-id') || '';
          var prof = pid ? profiles.find(function (x) { return x.id === pid; }) : null;
          updateModelPickerTriggerVisual(triggerEl, prof, opts);
          closeModelPickerPopover();
          if (typeof opts.onSelect === 'function') opts.onSelect(pid, prof);
        };
      }

      var enRows = listEl.querySelectorAll('[data-mp-enable-prov]');
      for (var er = 0; er < enRows.length; er++) {
        enRows[er].onclick = function () {
          var pvId = this.getAttribute('data-mp-enable-prov');
          var mdId = this.getAttribute('data-mp-enable-model');
          var mdNm = this.getAttribute('data-mp-enable-name');
          var mdCtx = this.getAttribute('data-mp-enable-ctx');
          enableAndSelect(pvId, mdId, mdNm, mdCtx);
        };
      }
    };

    shell.renderRail();
    renderList('all', '');
  }

  /* ==================== MAGPIE-STYLE SEARCHABLE MEDIA MODEL PICKER ==================== */
  function collectMediaModelsForProvider(prov, modality) {
    if (!prov) return [];
    var syncedMap = state.syncedCatalogs || (state.modelResp && state.modelResp.syncedCatalogs) || {};
    var catalogList = state.providerCatalog || [];
    var out = [];
    var seen = {};
    var pushUnique = function (m) {
      if (!m || !m.id) return;
      var k = String(m.id).toLowerCase();
      if (seen[k]) return;
      seen[k] = true;
      out.push({
        id: String(m.id),
        displayName: String(m.displayName || m.id),
        modality: m.modality || modality,
        isFree: Boolean(m.isFree || String(m.id).toLowerCase().indexOf('-free') !== -1 || String(m.id).toLowerCase().indexOf(':free') !== -1),
        source: m.source || 'builtin'
      });
    };

    var provBaseLow = String(prov.baseUrl || '').replace(/\\/+$/, '').toLowerCase();
    var provHost = '';
    try { provHost = new URL(prov.baseUrl || '').hostname.toLowerCase(); } catch (e) {}
    var matchedPreset = catalogList.find(function (item) {
      if (!item) return false;
      if (prov.id === ('prov-' + item.id) || prov.id === item.id) return true;
      if (item.baseUrl && provBaseLow && item.baseUrl.replace(/\\/+$/, '').toLowerCase() === provBaseLow) return true;
      if (provHost && item.baseUrl) {
        try {
          var ih = new URL(item.baseUrl).hostname.toLowerCase();
          if (ih && ih !== 'your-relay.example.com' && ih !== 'your_resource.openai.azure.com' && ih === provHost) return true;
        } catch (e2) {}
      }
      return false;
    });
    if (matchedPreset && Array.isArray(matchedPreset.mediaModels)) {
      matchedPreset.mediaModels.forEach(function (mm) {
        if (mm && mm.modality === modality) pushUnique(mm);
      });
    }

    var syncedEntry = syncedMap[prov.id];
    if (syncedEntry && Array.isArray(syncedEntry.models)) {
      syncedEntry.models.forEach(function (sm) {
        if (sm && sm.modality === modality && !sm.hidden) pushUnique(sm);
      });
    }
    if (prov.enabledMediaModels && Array.isArray(prov.enabledMediaModels[modality])) {
      var allowedSet = {};
      prov.enabledMediaModels[modality].forEach(function (aid) { allowedSet[String(aid)] = true; });
      out = out.filter(function (item) { return Boolean(allowedSet[item.id]); });
    }
    return out;
  }

  function renderMediaModelPickerInnerHtml(opts) {
    var cfg = (state.modelResp && state.modelResp.config) || {};
    var providers = cfg.providers || [];
    var provId = opts.providerId || '';
    var modelId = opts.model || '';
    var prov = provId ? providers.find(function (p) { return p.id === provId; }) : null;
    if (prov) {
      var list = collectMediaModelsForProvider(prov, opts.modality);
      var hit = modelId ? list.find(function (m) { return m.id === modelId; }) : null;
      var disp = hit ? hit.displayName : (modelId || prov.name);
      var bKey = resolveModelBrandKey(prov.name, prov.baseUrl, prov.oauthProviderId || '');
      var isFree = Boolean((hit && hit.isFree) || String(modelId || '').toLowerCase().indexOf('-free') !== -1 || String(modelId || '').toLowerCase().indexOf(':free') !== -1);
      return (
        renderProviderIcon(bKey, 16) +
        '<span class="mp-trigger-name">' + esc(disp) + '</span>' +
        (isFree ? '<span class="mq-free-tag">' + esc(t('免费', 'Free')) + '</span>' : '') +
        (modelId && modelId !== disp ? '<span class="mp-trigger-id">' + esc(modelId) + '</span>' : '') +
        MP_CHEV_SVG
      );
    }
    var emptyLabel = opts.builtinLabel || t('内置默认', 'Built-in Default');
    return (
      '<span class="mp-trigger-name" style="color:var(--text-muted);font-weight:500">' + esc(emptyLabel) + '</span>' +
      (modelId ? '<span class="mp-trigger-id">' + esc(modelId) + '</span>' : '') +
      MP_CHEV_SVG
    );
  }

  function renderMediaModelPickerTriggerHtml(opts) {
    var provId = opts.providerId || '';
    var modelId = opts.model || '';
    var trigAttrs = ' data-media-model-picker="' + esc(opts.modality || 'tts') + '"';
    if (opts.triggerId) trigAttrs += ' id="' + esc(opts.triggerId) + '"';
    if (opts.triggerDataAttr) trigAttrs += ' ' + opts.triggerDataAttr + '="' + esc(opts.triggerDataVal || '') + '"';
    if (provId) trigAttrs += ' data-mmp-prov="' + esc(provId) + '"';
    if (modelId) trigAttrs += ' data-mmp-model="' + esc(modelId) + '"';
    if (opts.builtinLabel) trigAttrs += ' data-mmp-builtin="' + esc(opts.builtinLabel) + '"';
    return (
      '<div class="mp-trigger-wrap"' + (opts.wrapStyle ? (' style="' + esc(opts.wrapStyle) + '"') : '') + '>' +
      '<input type="hidden" id="' + esc(opts.providerInputId) + '" value="' + esc(provId) + '" />' +
      '<input type="hidden" id="' + esc(opts.modelInputId) + '" value="' + esc(modelId) + '" />' +
      '<button type="button" class="mp-trigger"' + trigAttrs + '>' +
      renderMediaModelPickerInnerHtml(opts) +
      '</button>' +
      '</div>'
    );
  }

  function openMediaModelPickerPopover(triggerEl, opts) {
    if (!triggerEl) return;
    opts = opts || {};

    var modality = opts.modality || triggerEl.getAttribute('data-media-model-picker') || 'tts';
    var cfg = (state.modelResp && state.modelResp.config) || {};
    var providers = (cfg.providers || []).filter(function (p) { return p && p.baseUrl !== 'demo://local'; });
    var selectedProvId = opts.providerId != null ? opts.providerId : (triggerEl.getAttribute('data-mmp-prov') || '');
    var selectedModelId = opts.model != null ? opts.model : (triggerEl.getAttribute('data-mmp-model') || '');
    var builtinLabel = opts.builtinLabel || triggerEl.getAttribute('data-mmp-builtin') || t('内置默认', 'Built-in Default');

    // Sort providers: matching modality first, active provider first, dedicated media providers before aggregators
    var isAggregatorProv = function (p) {
      var hay = ((p.id || '') + ' ' + (p.baseUrl || '') + ' ' + (p.name || '')).toLowerCase();
      return hay.indexOf('openrouter') !== -1 || hay.indexOf('ai302') !== -1 || hay.indexOf('aihubmix') !== -1;
    };
    providers.sort(function (a, b) {
      var ca = collectMediaModelsForProvider(a, modality).length;
      var cb = collectMediaModelsForProvider(b, modality).length;
      var aHas = ca > 0 ? 1 : 0;
      var bHas = cb > 0 ? 1 : 0;
      if (bHas !== aHas) return bHas - aHas;
      var aSel = selectedProvId && a.id === selectedProvId ? 1 : 0;
      var bSel = selectedProvId && b.id === selectedProvId ? 1 : 0;
      if (bSel !== aSel) return bSel - aSel;
      if (aHas && bHas) {
        var aAgg = isAggregatorProv(a) ? 1 : 0;
        var bAgg = isAggregatorProv(b) ? 1 : 0;
        if (aAgg !== bAgg) return aAgg - bAgg;
      }
      if (cb !== ca) return cb - ca;
      return String(a.name || a.id).localeCompare(String(b.name || b.id));
    });

    var shell = mountModelPickerOverlay(triggerEl, providers, {
      title: opts.title || t('选择媒体模型', 'Select media model'),
      onUpdate: function (nextScope, nextSearch) { renderList(nextScope, nextSearch); }
    });
    var pop = shell.pop;

    var commitPick = function (nextProvId, nextModelId, isCustom) {
      closeModelPickerPopover();
      if (typeof opts.onSelect === 'function') {
        opts.onSelect(nextProvId, nextModelId, Boolean(isCustom));
      }
    };

    var renderList = function (activeScope, searchVal) {
      if (activeScope == null) {
        var st = shell.getState();
        activeScope = st.activeScope;
        searchVal = st.searchVal;
      }
      var listEl = pop.querySelector('#mpList');
      if (!listEl) return;
      var favs = loadFavoriteModels();
      var q = String(searchVal || '').trim().toLowerCase();
      var html = '';

      if (activeScope === 'all' && !q) {
        html +=
          '<div class="mp-item' + (!selectedProvId ? ' selected' : '') + '" data-mmp-pick-prov="" data-mmp-pick-model="">' +
          '<span class="mp-item-name" style="color:var(--text-secondary)">' + esc(builtinLabel) + '</span>' +
          '<span class="mp-item-id">' + esc(t('使用内置默认通道', 'Use built-in default')) + '</span>' +
          '</div>' +
          '<div class="mp-item" data-mmp-pick-prov="__custom__" data-mmp-pick-model="' + esc(selectedModelId) + '">' +
          '<span class="mp-item-badge">' + esc(t('高级', 'Adv')) + '</span>' +
          '<span class="mp-item-name" style="color:var(--text-secondary)">' + esc(t('自定义独立接口...', 'Custom standalone endpoint...')) + '</span>' +
          '</div>';
      }

      var matchCount = 0;
      var exactMatch = false;
      var visibleProviders = providers.filter(function (p) {
        return activeScope === 'all' || activeScope === 'fav' || activeScope === p.id;
      });

      visibleProviders.forEach(function (p) {
        var bKey = resolveModelBrandKey(p.name, p.baseUrl, p.oauthProviderId || '');
        var items = collectMediaModelsForProvider(p, modality);
        var groupItems = '';

        items.forEach(function (m) {
          var favKey = 'media:' + modality + '::' + p.id + '::' + m.id;
          var isFav = favs.indexOf(favKey) !== -1;
          if (activeScope === 'fav' && !isFav) return;
          if (q) {
            var hay = (m.displayName + ' ' + m.id + ' ' + p.name).toLowerCase();
            if (hay.indexOf(q) === -1) return;
          }
          if (q && m.id.toLowerCase() === q) exactMatch = true;
          matchCount += 1;
          var isSel = selectedProvId === p.id && selectedModelId === m.id;
          var isFree = Boolean(m.isFree || m.id.toLowerCase().indexOf('-free') !== -1 || m.id.toLowerCase().indexOf(':free') !== -1);
          var badgeHtml = isFree
            ? '<span class="mq-free-tag">' + esc(t('免费', 'Free')) + '</span>'
            : (p.authType === 'oauth' ? '<span class="mp-item-badge">OAuth</span>' : '');
          groupItems +=
            '<div class="mp-item' + (isSel ? ' selected' : '') + '" data-mmp-pick-prov="' + esc(p.id) + '" data-mmp-pick-model="' + esc(m.id) + '">' +
            renderProviderIcon(bKey, 16) +
            '<span class="mp-item-name">' + esc(m.displayName) + '</span>' +
            badgeHtml +
            '<span class="mp-item-id">' + esc(m.id) + '</span>' +
            '<button type="button" class="mp-star-btn' + (isFav ? ' starred' : '') + '" data-mp-fav="' + esc(favKey) + '" title="' + esc(t('收藏', 'Favorite')) + '">' + (isFav ? '&#9733;' : '&#9734;') + '</button>' +
            '</div>';
        });

        if (groupItems) {
          html += '<div class="mp-group-title">' + renderProviderIcon(bKey, 13) + '<span>' + esc(p.name) + '</span></div>' + groupItems;
        } else if (activeScope === p.id && !q) {
          html += '<div style="padding:14px;font-size:12px;color:var(--text-muted)">' + esc(t('该服务商暂无预置 ' + modality.toUpperCase() + ' 模型，可在顶部搜索框输入自定义模型 ID 使用。', 'No preset ' + modality.toUpperCase() + ' models for this provider. Type a custom model ID above.')) + '</div>';
        }
      });

      if (q && !exactMatch && providers.length > 0) {
        var targetProv = (activeScope !== 'all' && activeScope !== 'fav')
          ? providers.find(function (p) { return p.id === activeScope; })
          : (selectedProvId ? providers.find(function (p) { return p.id === selectedProvId; }) : providers[0]);
        if (targetProv) {
          html +=
            '<div class="mp-group-title">' + esc(t('自定义模型 ID', 'Custom model ID')) + '</div>' +
            '<div class="mp-item" data-mmp-pick-prov="' + esc(targetProv.id) + '" data-mmp-pick-model="' + esc(String(searchVal || '').trim()) + '">' +
            '<span class="mp-item-badge">+ ' + esc(t('使用', 'Use')) + '</span>' +
            '<span class="mp-item-name">' + esc(t('使用自定义模型 ID: ', 'Use custom model ID: ') + '"' + String(searchVal || '').trim() + '"') + '</span>' +
            '<span class="mp-item-id">' + esc(targetProv.name) + '</span>' +
            '</div>';
        }
      }

      if (!html && matchCount === 0) {
        html = '<div style="padding:20px;text-align:center;font-size:12.5px;color:var(--text-muted)">' + esc(activeScope === 'fav' ? t('暂无收藏模型，点击右侧星标收藏', 'No favorite models yet') : t('无匹配模型', 'No matching models')) + '</div>';
      }

      listEl.innerHTML = html;

      var favBtns = listEl.querySelectorAll('[data-mp-fav]');
      for (var fb = 0; fb < favBtns.length; fb++) {
        favBtns[fb].onclick = function (ev) {
          ev.stopPropagation();
          var fk = this.getAttribute('data-mp-fav');
          toggleFavoriteModel(fk);
          renderList(activeScope, searchVal);
        };
      }

      var pickRows = listEl.querySelectorAll('[data-mmp-pick-prov]');
      for (var pr = 0; pr < pickRows.length; pr++) {
        pickRows[pr].onclick = function () {
          var np = this.getAttribute('data-mmp-pick-prov') || '';
          var nm = this.getAttribute('data-mmp-pick-model') || '';
          if (np === '__custom__') commitPick('', nm, true);
          else commitPick(np, nm, false);
        };
      }
    };

    shell.renderRail();
    renderList('all', '');
  }

  function _updShortDigest(d) {
    if (!d) return '-';
    var s = String(d);
    if (s.indexOf('sha256:') === 0) return s.slice(0, 19) + '…';
    return s.length > 18 ? s.slice(0, 18) + '…' : s;
  }

  function _updFmtBytes(b) {
    var n = Number(b || 0);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }

  function pickLocalizedNotes(obj) {
    if (!obj || typeof obj !== 'object') return '';
    var code = normalizeLang(state.lang || 'en').toLowerCase();
    var primary = code.split('-')[0] || '';
    var byLocale = obj.releaseNotesByLocale;
    if (byLocale && typeof byLocale === 'object' && !Array.isArray(byLocale)) {
      var keys = Object.keys(byLocale);
      for (var i = 0; i < keys.length; i++) {
        var norm = String(keys[i]).trim().replace(/_/g, '-').toLowerCase();
        if (norm === code && typeof byLocale[keys[i]] === 'string' && byLocale[keys[i]].trim()) {
          return byLocale[keys[i]].trim();
        }
      }
      for (var j = 0; j < keys.length; j++) {
        var normP = String(keys[j]).trim().replace(/_/g, '-').toLowerCase();
        if ((normP === primary || (primary === 'zh' && normP === 'zh-cn')) && typeof byLocale[keys[j]] === 'string' && byLocale[keys[j]].trim()) {
          return byLocale[keys[j]].trim();
        }
      }
    }
    var zh = typeof obj.releaseNotesZh === 'string' ? obj.releaseNotesZh.trim() : '';
    var en = typeof obj.releaseNotesEn === 'string' ? obj.releaseNotesEn.trim() : '';
    var base = typeof obj.releaseNotes === 'string' ? obj.releaseNotes.trim() : '';
    if (primary === 'zh') return zh || base || en || '';
    return en || base || zh || '';
  }

  function formatChangelogHtml(notes) {
    var raw = String(notes || '').trim();
    if (!raw) {
      return '<div style="color:var(--text-muted)">' + esc(t('暂未提供详细更新日志。', 'No detailed release notes provided.')) + '</div>';
    }
    var lines = raw.split(/\\r?\\n/);
    var out = [];
    var inList = false;
    var inlineFmt = function (s) {
      return esc(s).replace(/\\\`([^\\\`]+)\\\`/g, '<code>$1</code>').replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
    };
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) {
        if (inList) { out.push('</ul>'); inList = false; }
        continue;
      }
      if (/^#{1,4}\\s+/.test(line)) {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push('<h4>' + inlineFmt(line.replace(/^#{1,4}\\s+/, '')) + '</h4>');
      } else if (/^[-*•]\\s+/.test(line)) {
        if (!inList) { out.push('<ul>'); inList = true; }
        out.push('<li>' + inlineFmt(line.replace(/^[-*•]\\s+/, '')) + '</li>');
      } else {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push('<p style="margin:4px 0">' + inlineFmt(line) + '</p>');
      }
    }
    if (inList) out.push('</ul>');
    return out.join('');
  }

  function getUpdateBadgeInfo() {
    var ov = state.updatesOverview;
    if (!ov) return null;
    var hUp = Boolean(ov.host && ov.host.updateAvailable);
    var bUp = Boolean(ov.box && ov.box.updateAvailable);
    var wUp = Boolean(ov.web && ov.web.updateAvailable);
    if (!hUp && !bUp && !wUp) return null;
    var label = '';
    if (hUp && bUp) label = t('Host 与 Box 有新版本', 'Host & Box updates');
    else if (hUp) label = t('可升级 v' + (ov.host.latestVersion || ''), 'Update v' + (ov.host.latestVersion || ''));
    else if (bUp) label = t('Box 镜像可更新', 'Box image update');
    else label = t('Web 可升级 v' + (ov.web.latestVersion || ''), 'Web v' + (ov.web.latestVersion || ''));
    return { label: label, host: hUp, box: bUp, web: wUp };
  }

  function syncTopLeftUpdateBadgeDom() {
    var info = getUpdateBadgeInfo();
    var sbWrap = document.getElementById('topLeftUpdateWrap');
    if (sbWrap) {
      sbWrap.innerHTML = info
        ? '<button type="button" class="sb-update-pill" id="topLeftUpdateBtn"><span class="sb-update-dot"></span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(info.label) + '</span></button>'
        : '';
      var sbBtn = document.getElementById('topLeftUpdateBtn');
      if (sbBtn) sbBtn.onclick = function () { openSystemUpdateModal(); };
    }
    var mWrap = document.getElementById('mobileTopUpdateWrap');
    if (mWrap) {
      mWrap.innerHTML = info
        ? '<button type="button" class="mobile-update-btn" id="mobileTopUpdateBtn"><span class="sb-update-dot"></span><span>' + esc(t('更新', 'Update')) + '</span></button>'
        : '';
      var mBtn = document.getElementById('mobileTopUpdateBtn');
      if (mBtn) mBtn.onclick = function () { openSystemUpdateModal(); };
    }
  }

  async function loadSystemUpdatesOverview(refresh) {
    if (!state.authenticated) return null;
    try {
      var res = await api('/updates/overview' + (refresh ? '?refresh=1' : ''));
      state.updatesOverview = res;
      if (res && res.bootId && state.status) {
        state.status.bootId = res.bootId;
      }
      syncTopLeftUpdateBadgeDom();
      return res;
    } catch (e) {
      return state.updatesOverview;
    }
  }

  function _renderUpdSteps(activeIdx, failedMsg) {
    var labels = [
      t('下载云端安装包并校验 SHA-256', 'Download package & verify SHA-256'),
      t('原子替换运行文件（数据卷零影响）', 'Atomically replace runtime files (data intact)'),
      t('无感重启 Host 服务进程…', 'Restarting Host service seamlessly…'),
      t('等待新版本就绪并自动恢复控制台', 'Waiting for new version & reconnecting console')
    ];
    return '<div class="upd-steps-list">' + labels.map(function (lb, idx) {
      var cls = 'upd-step-row';
      if (idx < activeIdx) cls += ' is-done';
      else if (idx === activeIdx && !failedMsg) cls += ' is-active';
      return '<div class="' + cls + '"><span class="upd-step-dot"></span><span>' + esc(lb) + '</span></div>';
    }).join('') + '</div>' +
      (failedMsg ? '<div style="margin-top:10px;padding:10px 12px;border-radius:10px;background:var(--danger-bg);color:var(--danger);font-size:12.5px">' + esc(failedMsg) + '</div>' : '');
  }

  async function runHostSeamlessUpdate(targetVersion) {
    var oldBootId = (state.status && state.status.bootId) || (state.updatesOverview && state.updatesOverview.bootId) || '';
    var renderProgress = function (stepIdx, msg, doneVer) {
      var bodyHtml =
        '<div style="font-size:13px;color:var(--text-secondary)">' +
        esc(doneVer ? t('Host 已无感升级至 v' + doneVer + '，即将自动刷新页面…', 'Host updated to v' + doneVer + ', reloading…') : t('升级过程中您的数据、会话与配置均完整保留，完成后将自动恢复连接。', 'Your data, chats & config stay intact. The console reconnects automatically.')) +
        '</div>' + _renderUpdSteps(stepIdx, msg);
      openModal(t('正在升级 RokBot Host v' + (targetVersion || ''), 'Updating RokBot Host v' + (targetVersion || '')), bodyHtml, null, { wide: false });
    };
    renderProgress(0, '', '');
    var applyRes = null;
    try {
      applyRes = await api('/updates/apply-host', {
        method: 'POST',
        body: JSON.stringify({ refresh: true })
      });
    } catch (e) {
      var em = (e && e.message) || String(e);
      if (/failed to fetch|network|reset|eof/i.test(em)) {
        applyRes = { ok: true, restarting: true, version: targetVersion };
      } else {
        renderProgress(0, em, '');
        return;
      }
    }
    var resolvedVer = (applyRes && applyRes.version) || targetVersion || '';
    renderProgress(2, '', '');
    await new Promise(function (r) { setTimeout(r, 600); });
    renderProgress(3, '', '');
    var startedAt = Date.now();
    var sawDrop = false;
    var deadline = startedAt + 90000;
    while (Date.now() < deadline) {
      await new Promise(function (r) { setTimeout(r, 1000); });
      try {
        var hr = await fetch('/health', { cache: 'no-store' });
        if (!hr.ok) { sawDrop = true; continue; }
        var hj = await hr.json().catch(function () { return {}; });
        var newBootId = hj && hj.bootId ? String(hj.bootId) : '';
        var bootChanged = Boolean(oldBootId && newBootId && newBootId !== oldBootId);
        var verMatched = Boolean(resolvedVer && hj && hj.version === resolvedVer && (sawDrop || Date.now() - startedAt > 3500));
        if (bootChanged || verMatched || (applyRes && applyRes.restarting === false)) {
          renderProgress(4, '', resolvedVer || (hj && hj.version) || '');
          toast(t('Host 已无感升级至 v' + (resolvedVer || (hj && hj.version) || ''), 'Host updated to v' + (resolvedVer || (hj && hj.version) || '')), 'success');
          setTimeout(function () { window.location.reload(); }, 900);
          return;
        }
      } catch (pollErr) {
        sawDrop = true;
      }
    }
    renderProgress(3, t('等待重启超时，请手动刷新页面检查服务状态。', 'Timed out waiting for restart. Please refresh the page.'), '');
  }

  async function runBoxImageUpdate(imageOverride) {
    var renderBoxResult = function (ok, titleText, detailText, resObj) {
      var toneBg = ok ? 'var(--success-bg)' : 'var(--danger-bg)';
      var toneColor = ok ? 'var(--success)' : 'var(--danger)';
      var metaParts = [];
      if (resObj && resObj.containerName) metaParts.push(t('容器：', 'Container: ') + resObj.containerName);
      if (resObj && resObj.targetImage) metaParts.push(t('镜像：', 'Image: ') + resObj.targetImage);
      if (resObj && resObj.newDigest) metaParts.push('Digest: ' + _updShortDigest(resObj.newDigest));
      var metaHtml = metaParts.length
        ? '<div class="mono" style="margin-top:8px;font-size:11.5px;color:var(--text-secondary);line-height:1.6">' +
          metaParts.map(function (line) { return '<div>' + esc(line) + '</div>'; }).join('') +
          '</div>'
        : '';
      var bodyHtml =
        '<div style="padding:11px 13px;border-radius:11px;background:' + toneBg + ';color:' + toneColor + ';font-size:13px;font-weight:500;line-height:1.5">' +
        esc(detailText) +
        '</div>' +
        metaHtml +
        '<div class="row" style="justify-content:flex-end;margin-top:14px;gap:8px">' +
        '<button type="button" class="btn btn-secondary btn-sm" id="boxUpdResultBackBtn">' + esc(t('返回更新面板', 'Back to Updates')) + '</button>' +
        '<button type="button" class="btn btn-sm" id="boxUpdResultDoneBtn">' + esc(ok ? t('完成', 'Done') : t('关闭', 'Close')) + '</button>' +
        '</div>';
      openModal(titleText, bodyHtml, function (closeModal) {
        var backBtn = document.getElementById('boxUpdResultBackBtn');
        if (backBtn) backBtn.onclick = function () { void openSystemUpdateModal(false); };
        var doneBtn = document.getElementById('boxUpdResultDoneBtn');
        if (doneBtn) doneBtn.onclick = closeModal;
      }, { wide: false });
    };

    openModal(
      t('正在更新 Box 云电脑镜像', 'Updating Box Image'),
      '<div style="font-size:13px;color:var(--text-secondary)">' + esc(t('正在拉取最新镜像并保留全部工作区卷（/workspace、/home/box、/data）进行无感重建；若健康检查失败将自动回滚至旧版容器。', 'Pulling latest image and recreating Box with all volumes preserved and automatic rollback on failure.')) + '</div>' +
      '<div class="upd-steps-list"><div class="upd-step-row is-active"><span class="upd-step-dot"></span><span>' + esc(t('拉取镜像并重建容器中，请勿关闭窗口…', 'Pulling image & recreating container…')) + '</span></div></div>',
      null,
      { wide: false }
    );
    try {
      var res = await api('/updates/apply-box', {
        method: 'POST',
        body: JSON.stringify({ image: imageOverride || undefined })
      });
      await loadSystemUpdatesOverview(true);
      var sameImage = Boolean(res && res.previousImageId && res.newImageId && res.previousImageId === res.newImageId);
      var successMsg = sameImage
        ? t('Box 容器已重建完成，本地已是上游最新镜像（未发现新的镜像层）。', 'Box container recreated; image already matches the latest upstream build.')
        : t('Box 云电脑镜像更新成功，新容器已通过健康检查。', 'Box image updated successfully and passed health checks.');
      renderBoxResult(true, t('Box 更新完成', 'Box Update Complete'), successMsg, res);
      toast(t('Box 镜像更新完成', 'Box image updated') + (res && res.newDigest ? (' · ' + _updShortDigest(res.newDigest)) : ''), 'success');
    } catch (e) {
      var errMsg = (e && e.message) || t('Box 更新失败', 'Box update failed');
      await loadSystemUpdatesOverview(false);
      renderBoxResult(false, t('Box 更新失败', 'Box Update Failed'), errMsg, null);
      toast(errMsg, 'danger');
    }
  }

  async function openSystemUpdateModal(forceRefresh) {
    if (!state.updatesOverview || forceRefresh) {
      await loadSystemUpdatesOverview(Boolean(forceRefresh));
    }
    var ov = state.updatesOverview || {};
    var host = ov.host || {};
    var box = ov.box || null;
    var web = ov.web || {};
    var hUp = Boolean(host.updateAvailable);
    var bUp = Boolean(box && box.updateAvailable);
    var wUp = Boolean(web.updateAvailable);

    var hostCard =
      '<div class="upd-section-card">' +
      '<div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
      '<div>' +
      '<div class="row" style="gap:8px;align-items:center">' +
      '<strong style="font-size:14.5px">' + esc(t('Host 服务端', 'Host Server')) + '</strong>' +
      (hUp ? '<span class="badge badge-info">' + esc(t('发现新版本', 'Update available')) + '</span>' : '<span class="badge badge-success">' + esc(t('已是最新', 'Up to date')) + '</span>') +
      '</div>' +
      '<div style="font-size:12px;color:var(--text-secondary);margin-top:3px" class="mono">v' + esc(host.currentVersion || '-') +
      (host.latestVersion ? (' → v' + esc(host.latestVersion)) : '') +
      (host.size ? (' · ' + esc(_updFmtBytes(host.size))) : '') +
      (host.publishedAt ? (' · ' + esc(String(host.publishedAt).slice(0, 10))) : '') +
      '</div>' +
      '</div>' +
      '<div class="row" style="gap:6px">' +
      (hUp ? '<button type="button" class="btn btn-sm" id="updModalApplyHostBtn">' + esc(t('立即更新并无感重启', 'Update & Restart')) + '</button>' : '') +
      '</div>' +
      '</div>' +
      '<div class="upd-changelog-box">' + formatChangelogHtml(pickLocalizedNotes(host)) + '</div>' +
      (host.sha256 ? '<div class="mono" style="margin-top:6px;font-size:11px;color:var(--text-muted)">SHA-256: ' + esc(String(host.sha256).slice(0, 24)) + '…</div>' : '') +
      '</div>';

    var boxReasonText = '';
    if (box && box.updateReason === 'upstream_image_digest_changed') boxReasonText = t('上游镜像 Digest 已变更', 'Upstream image digest changed');
    else if (box && box.updateReason === 'local_image_rebuilt') boxReasonText = t('检测到本地镜像已重建', 'Local image tag rebuilt');
    else if (box && box.updateReason === 'cloud_manifest_update') boxReasonText = t('云端发布新版 Box 镜像', 'Cloud Box manifest updated');

    var boxBadgeHtml = bUp
      ? '<span class="badge badge-info">' + esc(boxReasonText || t('可更新', 'Update available')) + '</span>'
      : (box && box.digestCheckUnavailable
        ? '<span class="badge">' + esc(t('本地 Digest 未校验', 'Local digest unverified')) + '</span>'
        : '<span class="badge badge-success">' + esc(t('已是最新', 'Up to date')) + '</span>');

    var boxContainerLabel = box
      ? (box.containerName ||
          (box.dockerSocketAvailable
            ? t('未找到容器', 'No container')
            : (box.boxReachable ? t('Box 在线', 'Box online') : t('未挂载 Docker Socket', 'No Docker socket'))))
      : '';

    var curBoxVer = box && box.currentImageVersion
      ? String(box.currentImageVersion).replace(/^v/i, '').trim()
      : '';
    var latestBoxVer = box && box.latestVersion
      ? String(box.latestVersion).replace(/^v/i, '').trim()
      : '';
    var boxVersionSuffix = curBoxVer
      ? (' · v' + esc(curBoxVer) + (bUp && latestBoxVer && latestBoxVer !== curBoxVer ? (' → v' + esc(latestBoxVer)) : ''))
      : (bUp && latestBoxVer ? (' · → v' + esc(latestBoxVer)) : '');

    var boxDigestLine = '';
    if (box) {
      if (box.currentDigest && box.remoteDigest) {
        if (box.currentDigest === box.remoteDigest) {
          boxDigestLine = t('镜像 Digest 一致：', 'Image digest matches upstream: ') + _updShortDigest(box.currentDigest);
        } else {
          boxDigestLine =
            t('本地 ', 'Local ') + _updShortDigest(box.currentDigest) +
            ' → ' +
            t('上游 ', 'Upstream ') + _updShortDigest(box.remoteDigest);
        }
      } else if (box.remoteDigest) {
        boxDigestLine = t('上游 ', 'Upstream ') + _updShortDigest(box.remoteDigest);
      } else if (box.currentDigest) {
        boxDigestLine = t('本地 ', 'Local ') + _updShortDigest(box.currentDigest);
      }
    }

    var boxCard = box
      ? '<div class="upd-section-card">' +
        '<div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
        '<div>' +
        '<div class="row" style="gap:8px;align-items:center">' +
        '<strong style="font-size:14.5px">' + esc(t('Box 云电脑镜像', 'Box Runtime Image')) + '</strong>' +
        boxBadgeHtml +
        '</div>' +
        '<div class="mono" style="font-size:11.5px;color:var(--text-secondary);margin-top:3px">' +
        esc(boxContainerLabel) +
        boxVersionSuffix +
        ' · ' + esc(box.currentImage || box.configuredImage || '-') +
        '</div>' +
        (boxDigestLine
          ? '<div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:2px">' + esc(boxDigestLine) + '</div>'
          : '') +
        '</div>' +
        '<div class="row" style="gap:6px">' +
        '<button type="button" class="btn btn-secondary btn-xs" id="updModalCheckBoxBtn">' + esc(t('检查镜像', 'Check Image')) + '</button>' +
        (box.canAutoApply && bUp ? '<button type="button" class="btn btn-sm" id="updModalApplyBoxBtn">' + esc(t('一键更新 Box', 'Update Box')) + '</button>' : '') +
        '</div>' +
        '</div>' +
        '<div class="row" style="gap:6px;margin-top:9px;flex-wrap:nowrap">' +
        '<input class="input mono" id="updModalBoxImageInput" style="font-size:11.5px;padding:6px 10px;flex:1" value="' + esc(box.configuredImage || '') + '" placeholder="ghcr.io/owner/rokbot-box:latest" />' +
        '<button type="button" class="btn btn-secondary btn-xs" id="updModalSaveBoxImgBtn">' + esc(t('保存镜像源', 'Save Ref')) + '</button>' +
        '</div>' +
        (pickLocalizedNotes(box) ? '<div class="upd-changelog-box">' + formatChangelogHtml(pickLocalizedNotes(box)) + '</div>' : '') +
        (!box.canAutoApply && box.unavailableReason
          ? '<div style="margin-top:8px;padding:9px 11px;border-radius:10px;background:var(--warning-bg);color:var(--warning);font-size:12px">' +
            esc(box.unavailableReason) +
            '<div class="mono" style="margin-top:5px;padding:6px 8px;border-radius:7px;background:var(--bg-card);color:var(--text-primary);font-size:11px;word-break:break-all">' + esc(box.manualCommand || '') + '</div>' +
            '</div>'
          : '') +
        '</div>'
      : '';

    var webCard = wUp
      ? '<div class="upd-section-card">' +
        '<div class="row" style="justify-content:space-between;align-items:center;gap:8px">' +
        '<div><strong>' + esc(t('Web 工作区 (/web/)', 'Web Workspace (/web/)')) + '</strong><div class="mono" style="font-size:12px;color:var(--text-secondary)">v' + esc(web.currentVersion || '-') + ' → v' + esc(web.latestVersion || '-') + '</div></div>' +
        '<button type="button" class="btn btn-secondary btn-sm" id="updModalApplyWebBtn">' + esc(t('更新 Web', 'Update Web')) + '</button>' +
        '</div>' +
        (pickLocalizedNotes(web) ? '<div class="upd-changelog-box">' + formatChangelogHtml(pickLocalizedNotes(web)) + '</div>' : '') +
        '</div>'
      : '';

    var footerHtml =
      '<div class="row" style="justify-content:space-between;margin-top:14px;gap:8px">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="updModalRefreshAllBtn">' + esc(t('重新检查全部更新', 'Re-check All')) + '</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" id="updModalCloseBtn">' + esc(t('关闭', 'Close')) + '</button>' +
      '</div>';

    openModal(t('系统更新与更新日志', 'System Updates & Changelog'), hostCard + boxCard + webCard + footerHtml, function (closeModal) {
      var closeBtn = document.getElementById('updModalCloseBtn');
      if (closeBtn) closeBtn.onclick = closeModal;
      var refAllBtn = document.getElementById('updModalRefreshAllBtn');
      if (refAllBtn) refAllBtn.onclick = async function () {
        refAllBtn.disabled = true;
        await loadSystemUpdatesOverview(true);
        openSystemUpdateModal(false);
      };
      var applyHostBtn = document.getElementById('updModalApplyHostBtn');
      if (applyHostBtn) applyHostBtn.onclick = function () {
        void runHostSeamlessUpdate(host.latestVersion || '');
      };
      var applyWebBtn = document.getElementById('updModalApplyWebBtn');
      if (applyWebBtn) applyWebBtn.onclick = async function () {
        applyWebBtn.disabled = true;
        try {
          await api('/updates/apply-web', { method: 'POST', body: JSON.stringify({ refresh: true }) });
          toast(t('Web 工作区已更新', 'Web workspace updated'), 'success');
          await loadSystemUpdatesOverview(false);
          openSystemUpdateModal(false);
        } catch (e) { toast(e.message, 'danger'); applyWebBtn.disabled = false; }
      };
      var saveBoxImgBtn = document.getElementById('updModalSaveBoxImgBtn');
      if (saveBoxImgBtn) saveBoxImgBtn.onclick = async function () {
        var inp = document.getElementById('updModalBoxImageInput');
        saveBoxImgBtn.disabled = true;
        try {
          await api('/updates/box/config', { method: 'PUT', body: JSON.stringify({ upstreamImage: inp ? inp.value.trim() : '' }) });
          toast(t('Box 镜像源已保存并完成检查', 'Box image source saved & checked'), 'success');
          await loadSystemUpdatesOverview(false);
          openSystemUpdateModal(false);
        } catch (e) { toast(e.message, 'danger'); saveBoxImgBtn.disabled = false; }
      };
      var chkBoxBtn = document.getElementById('updModalCheckBoxBtn');
      if (chkBoxBtn) chkBoxBtn.onclick = async function () {
        var inp = document.getElementById('updModalBoxImageInput');
        chkBoxBtn.disabled = true;
        try {
          await api('/updates/box/check', { method: 'POST', body: JSON.stringify({ image: inp ? inp.value.trim() : undefined }) });
          await loadSystemUpdatesOverview(false);
          openSystemUpdateModal(false);
        } catch (e) { toast(e.message, 'danger'); chkBoxBtn.disabled = false; }
      };
      var applyBoxBtn = document.getElementById('updModalApplyBoxBtn');
      if (applyBoxBtn) applyBoxBtn.onclick = function () {
        var inp = document.getElementById('updModalBoxImageInput');
        void runBoxImageUpdate(inp ? inp.value.trim() : '');
      };
    }, { wide: true });
  }
`;
