// Official-roster OAuth application directory for "Connected Apps".
// The list mirrors the first-party directory in the official Grok Bot client:
//   - builtin entries are maintained by the product itself (no user-supplied
//     OAuth client); like other built-in applications they need a product-side
//     authorization relay before they can complete a consent round-trip;
//   - catalog entries are pre-configured OAuth apps that talk to a vendor's
//     remote MCP server. The user registers their own OAuth client with that
//     vendor, so this repository never stores a client id or secret.
// Nothing here holds a credential: only public endpoints, scopes and tool
// classifications live in this file.
import { check } from './security.mjs';

export const OAUTH_APP_CATEGORIES = [
  { id: 'office', name: { en: 'Office & productivity', 'zh-CN': '办公生产力' } },
  { id: 'comm', name: { en: 'Communication', 'zh-CN': '通讯协作' } },
  { id: 'dev', name: { en: 'Code & engineering', 'zh-CN': '代码工程' } },
  { id: 'data', name: { en: 'Data & analytics', 'zh-CN': '数据分析' } },
  { id: 'sales', name: { en: 'Sales & growth', 'zh-CN': '销售获客' } },
  { id: 'finance', name: { en: 'Finance & trading', 'zh-CN': '财务交易' } },
  { id: 'design', name: { en: 'Design & media', 'zh-CN': '设计媒体' } },
];

// Tool permission tiers. `read` tools are listed before `write` tools so the
// read-only default keeps every tool of the first group enabled.
export const appId = (value) => {
  check(typeof value === 'string' && /^oauth-[a-z0-9][a-z0-9-]{1,63}$/.test(value), 400, '应用 ID 格式无效');
  return value;
};

// Public OAuth endpoints only. Client ids and secrets are entered by the user
// and stored sealed; they never live in this file.
export const OAUTH_PROVIDERS = {
  google: {
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    registration: 'https://console.cloud.google.com/apis/credentials',
    authorizationParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
  },
  microsoft: {
    authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    registration: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
  },
  github: {
    authorizationUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    registration: 'https://github.com/settings/developers',
  },
};

/**
 * Default tool policy per entry. `read` tools stay enabled unless the user
 * turns them off; `write` tools start disabled and stay disabled until the
 * user opts in from the tool list (first-party default: read-only first).
 */
const google = { provider: 'google' };
const microsoft = { provider: 'microsoft' };
const github = { provider: 'github', authorizationParams: { allow_signup: 'false' } };

export const OAUTH_APPS = [
  {
    id: 'gmail',
    entries: [{ id: 'oauth-gmail', name: { en: 'Gmail', 'zh-CN': 'Gmail 邮件' }, category: 'comm', ...google,
      reauthDescription: { en: 'Connect a Google account to let the Bot read mail, search threads and prepare drafts.',
        'zh-CN': '连接 Google 账号后，Bot 可以读取邮件、搜索会话并准备草稿。' },
      tools: [
        { name: 'gmail_search_threads', tier: 'read', description: { en: 'Search email threads', 'zh-CN': '搜索邮件会话' } },
        { name: 'gmail_get_thread', tier: 'read', description: { en: 'Read a thread', 'zh-CN': '读取邮件会话' } },
        { name: 'gmail_create_draft', tier: 'write', description: { en: 'Create a draft (never sends by itself)', 'zh-CN': '创建草稿（不会自行发送）' } },
        { name: 'gmail_label_message', tier: 'write', description: { en: 'Add or remove labels', 'zh-CN': '添加或移除标签' } },
      ],
      readScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      writeScopes: ['https://www.googleapis.com/auth/gmail.compose', 'https://www.googleapis.com/auth/gmail.labels'],
      notice: { en: 'Read-only by default (gmail.readonly). Sending mail needs the user to turn on a tool that requests gmail.compose.',
        'zh-CN': '默认只读（gmail.readonly）。发信需要用户打开申请 gmail.compose 的工具。' } }],
  },
  {
    id: 'google-calendar',
    entries: [{ id: 'oauth-google-calendar', name: { en: 'Google Calendar', 'zh-CN': 'Google 日历' }, category: 'office', ...google,
      reauthDescription: { en: 'Connect Google Calendar separately from Gmail.', 'zh-CN': '日历与邮箱分开授权，需要单独连接。' },
      tools: [
        { name: 'calendar_list_events', tier: 'read', description: { en: 'List events', 'zh-CN': '列出日程' } },
        { name: 'calendar_find_free_time', tier: 'read', description: { en: 'Find free slots', 'zh-CN': '查找空闲时间' } },
        { name: 'calendar_create_event', tier: 'write', description: { en: 'Create an event', 'zh-CN': '创建日程' } },
        { name: 'calendar_update_event', tier: 'write', description: { en: 'Update or cancel an event', 'zh-CN': '修改或取消日程' } },
      ],
      readScopes: ['https://www.googleapis.com/auth/calendar.events.readonly'],
      writeScopes: ['https://www.googleapis.com/auth/calendar.events'],
      notice: { en: 'Read-only by default. Separate authorization from Gmail.', 'zh-CN': '默认只读；与 Gmail 分开授权。' } }],
  },
  {
    id: 'google-drive',
    entries: [
      { id: 'oauth-google-drive', name: { en: 'Google Drive', 'zh-CN': 'Google Drive' }, category: 'office', ...google,
        reauthDescription: { en: 'Search, read and export files in Drive, Docs, Sheets and Slides.',
          'zh-CN': '在 Drive、文档、表格和幻灯片中搜索、读取与导出文件。' },
        tools: [
          { name: 'drive_search_files', tier: 'read', description: { en: 'Search files', 'zh-CN': '搜索文件' } },
          { name: 'drive_read_file_content', tier: 'read', description: { en: 'Read a file', 'zh-CN': '读取文件' } },
          { name: 'docs_read_doc', tier: 'read', description: { en: 'Read a Google Doc', 'zh-CN': '读取 Google 文档' } },
          { name: 'sheets_get_values', tier: 'read', description: { en: 'Read spreadsheet cells', 'zh-CN': '读取表格单元格' } },
          { name: 'slides_read_presentation', tier: 'read', description: { en: 'Read presentation layout', 'zh-CN': '读取演示文稿结构' } },
          { name: 'drive_upload_file', tier: 'write', description: { en: 'Upload a file', 'zh-CN': '上传文件' } },
          { name: 'docs_write_doc', tier: 'write', description: { en: 'Edit a document', 'zh-CN': '编辑文档' } },
        ],
        readScopes: ['https://www.googleapis.com/auth/drive.readonly'],
        writeScopes: ['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/documents'],
        notice: { en: 'Drive, Docs, Sheets and Slides share one connection. Read-only by default.',
          'zh-CN': 'Drive、文档、表格、幻灯片共用一个连接，默认只读。' } },
      { id: 'oauth-google-docs', name: { en: 'Google Docs', 'zh-CN': 'Google 文档' }, category: 'office', ...google,
        reauthDescription: { en: 'Read and edit Google Docs on their own.', 'zh-CN': '单独读取与编辑 Google 文档。' },
        tools: [
          { name: 'docs_read_doc', tier: 'read', description: { en: 'Read a document', 'zh-CN': '读取文档' } },
          { name: 'docs_write_doc', tier: 'write', description: { en: 'Edit a document', 'zh-CN': '编辑文档' } },
        ],
        readScopes: ['https://www.googleapis.com/auth/documents.readonly'],
        writeScopes: ['https://www.googleapis.com/auth/documents'],
        notice: { en: 'Read-only by default.', 'zh-CN': '默认只读。' } },
      { id: 'oauth-google-sheets', name: { en: 'Google Sheets', 'zh-CN': 'Google 表格' }, category: 'office', ...google,
        reauthDescription: { en: 'Read and edit Google Sheets on their own.', 'zh-CN': '单独读取与编辑 Google 表格。' },
        tools: [
          { name: 'sheets_get_values', tier: 'read', description: { en: 'Read cells', 'zh-CN': '读取单元格' } },
          { name: 'sheets_update_values', tier: 'write', description: { en: 'Write cells', 'zh-CN': '写入单元格' } },
        ],
        readScopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
        writeScopes: ['https://www.googleapis.com/auth/spreadsheets'],
        notice: { en: 'Read-only by default.', 'zh-CN': '默认只读。' } },
    ],
  },
  {
    id: 'outlook-mail',
    entries: [{ id: 'oauth-outlook-mail', name: { en: 'Outlook Mail', 'zh-CN': 'Outlook 邮件' }, category: 'comm', ...microsoft,
      reauthDescription: { en: 'Connect a Microsoft work account for Outlook mail.', 'zh-CN': '连接 Microsoft 工作账号以使用 Outlook 邮件。' },
      tools: [
        { name: 'mail_search_messages', tier: 'read', description: { en: 'Search messages', 'zh-CN': '搜索邮件' } },
        { name: 'mail_get_message', tier: 'read', description: { en: 'Read a message', 'zh-CN': '读取邮件' } },
        { name: 'mail_send_message', tier: 'write', description: { en: 'Send mail', 'zh-CN': '发送邮件' } },
        { name: 'mail_update_message', tier: 'write', description: { en: 'Move, flag or mark read', 'zh-CN': '移动、标记或设为已读' } },
      ],
      // Outlook asks for read and write permission in one consent, unlike Gmail.
      readScopes: ['https://graph.microsoft.com/Mail.Read', 'offline_access'],
      writeScopes: ['https://graph.microsoft.com/Mail.ReadWrite', 'https://graph.microsoft.com/Mail.Send'],
      notice: { en: 'Microsoft grants mail read and write in a single consent: this connection requests Mail.ReadWrite and Mail.Send together. Write tools stay off until enabled.',
        'zh-CN': 'Microsoft 的邮件读权限与写权限一次性授权：本连接会同时申请 Mail.ReadWrite 与 Mail.Send。写工具默认关闭，需要手动开启。' } }],
  },
  {
    id: 'outlook-calendar',
    entries: [{ id: 'oauth-outlook-calendar', name: { en: 'Outlook Calendar', 'zh-CN': 'Outlook 日历' }, category: 'office', ...microsoft,
      reauthDescription: { en: 'Connect Outlook Calendar separately from Outlook mail.', 'zh-CN': '日历与邮件分开授权，需要单独连接。' },
      tools: [
        { name: 'calendar_list_events', tier: 'read', description: { en: 'List events', 'zh-CN': '列出日程' } },
        { name: 'calendar_find_meeting_times', tier: 'read', description: { en: 'Find meeting times', 'zh-CN': '查找会议时间' } },
        { name: 'calendar_create_event', tier: 'write', description: { en: 'Create an event', 'zh-CN': '创建日程' } },
        { name: 'calendar_cancel_event', tier: 'write', description: { en: 'Cancel an event and notify attendees', 'zh-CN': '取消日程并通知参会人' } },
      ],
      readScopes: ['https://graph.microsoft.com/Calendars.Read', 'offline_access'],
      writeScopes: ['https://graph.microsoft.com/Calendars.ReadWrite'],
      notice: { en: 'Calendar requests Calendars.ReadWrite in one consent; write tools stay off until enabled.',
        'zh-CN': '日历授权一次性包含 Calendars.ReadWrite；写工具默认关闭。' } }],
  },
  {
    id: 'notion',
    entries: [{ id: 'oauth-notion', name: { en: 'Notion', 'zh-CN': 'Notion' }, category: 'office',
      reauthDescription: { en: 'Search and update pages in a Notion workspace.', 'zh-CN': '在 Notion 工作区中搜索与更新页面。' },
      tools: [
        { name: 'notion_search', tier: 'read', description: { en: 'Search pages', 'zh-CN': '搜索页面' } },
        { name: 'notion_fetch', tier: 'read', description: { en: 'Read a page', 'zh-CN': '读取页面' } },
        { name: 'notion_create_page', tier: 'write', description: { en: 'Create or append to a page', 'zh-CN': '新建页面或追加内容' } },
      ],
      // Notion's remote MCP server is an OAuth 2.1 resource server: it
      // publishes its authorization and token endpoints through protected
      // resource metadata instead of a fixed authorization URL.
      server: 'https://mcp.notion.com/mcp', provider: 'notion',
      discovery: true, readScopes: [], writeScopes: [],
      notice: { en: 'Notion authorizes through its own MCP server (dynamic client registration).', 'zh-CN': 'Notion 通过它自己的 MCP 服务授权（动态客户端注册）。' } }],
  },
  {
    id: 'github',
    entries: [{ id: 'oauth-github', name: { en: 'GitHub', 'zh-CN': 'GitHub' }, category: 'dev', ...github,
      reauthDescription: { en: 'Read repositories, issues and pull requests. Connect your own GitHub OAuth App.',
        'zh-CN': '读取仓库、议题与拉取请求。需要自建 GitHub OAuth App。' },
      tools: [
        { name: 'github_search_repositories', tier: 'read', description: { en: 'Search repositories', 'zh-CN': '搜索仓库' } },
        { name: 'github_get_file_contents', tier: 'read', description: { en: 'Read files', 'zh-CN': '读取文件' } },
        { name: 'github_list_issues', tier: 'read', description: { en: 'List issues and pull requests', 'zh-CN': '列出议题与 PR' } },
        { name: 'github_create_issue', tier: 'write', description: { en: 'Create an issue', 'zh-CN': '创建议题' } },
        { name: 'github_create_pull_request', tier: 'write', description: { en: 'Open a pull request', 'zh-CN': '创建 PR' } },
      ],
      server: 'https://api.githubcopilot.com/mcp/',
      readScopes: [], writeScopes: [],
      notice: { en: 'GitHub\'s hosted MCP server authorizes GitHub Copilot clients only; a plain OAuth App issues a token without scopes, so per-tool switches are the access control here.',
        'zh-CN': 'GitHub 托管的 MCP 服务只对 Copilot 客户端走 OAuth；自建 OAuth App 拿到的令牌不带 scope，权限由工具开关控制。' } }],
  },
  {
    id: 'linear',
    entries: [{ id: 'oauth-linear', name: { en: 'Linear', 'zh-CN': 'Linear' }, category: 'dev',
      reauthDescription: { en: 'Read and update Linear issues and projects.', 'zh-CN': '读取与更新 Linear 议题和项目。' },
      tools: [
        { name: 'linear_search_issues', tier: 'read', description: { en: 'Search issues', 'zh-CN': '搜索议题' } },
        { name: 'linear_get_issue', tier: 'read', description: { en: 'Read an issue', 'zh-CN': '读取议题' } },
        { name: 'linear_create_issue', tier: 'write', description: { en: 'Create an issue', 'zh-CN': '创建议题' } },
        { name: 'linear_update_issue', tier: 'write', description: { en: 'Update an issue', 'zh-CN': '更新议题' } },
      ],
      // Linear runs a read-only endpoint; the default connection uses it so a
      // first connect cannot change anything.
      server: 'https://mcp.linear.app/mcp/readonly', provider: 'linear',
      discovery: true, readScopes: [], writeScopes: [],
      notice: { en: 'Connects to Linear\'s read-only MCP endpoint by default.', 'zh-CN': '默认连接 Linear 的只读 MCP 端点。' } }],
  },
];

// Entries whose authorization is handled by the product itself (first-party
// connectors). Until the product side completes them they stay visible with an
// explicit "managed by the product" state instead of pretending to be connected.
const BUILTIN_FLAG = Object.freeze({ builtinPending: true });
// Entries whose authorization only exists inside the official client. They are
// listed for parity but cannot be connected from this Host; a product-side
// relay is the prerequisite for turning them on.
const PRODUCT_MANAGED = new Set(['oauth-notion']);

const clone = value => structuredClone(value);
const localized = (value, locale) => typeof value === 'string' ? value : (value?.[locale] ?? value?.en ?? '');

function findDefinition(id) {
  for (const app of OAUTH_APPS) {
    const entry = app.entries.find(item => item.id === id || app.id === id && app.entries.length === 1);
    if (entry) return { app, entry };
  }
  return null;
}

function publicEntry(app, entry, state) {
  const accounts = (state?.accounts?.items ?? []).map(({ sealedCredential, ...rest }) => ({ ...rest, hasCredential: Boolean(sealedCredential), connected: Boolean(sealedCredential) }));
  const connected = accounts.filter(account => account.connected).length;
  const disabled = new Set(state?.disabledTools ?? []);
  const readScopes = entry.readScopes ?? [];
  const writeScopes = entry.writeScopes ?? [];
  return {
    id: entry.id,
    directoryId: app.id,
    name: entry.name,
    reauthDescription: entry.reauthDescription,
    category: entry.category,
    server: entry.server ?? null,
    discovery: Boolean(entry.discovery),
    registration: OAUTH_PROVIDERS[entry.provider]?.registration ?? null,
    provider: entry.provider,
    notice: entry.notice,
    tools: clone(entry.tools).map(tool => ({ ...tool, enabled: !disabled.has(tool.name) })),
    disabledTools: [...disabled],
    scopes: { read: [...readScopes], write: [...writeScopes] },
    // Added means the card sits in the user's list; it never implies consent.
    added: Boolean(state),
    clientConfigured: Boolean(state?.clientId),
    requiresClient: !entry.discovery,
    authorizationStatus: connected > 0 ? 'connected' : state ? 'needs_auth' : 'not_added',
    state: state?.builtinPending ? 'product_managed' : connected > 0 ? 'connected' : state ? 'needs_auth' : 'not_added',
    accounts,
    ...(state?.builtinPending ? BUILTIN_FLAG : {}),
  };
}

/**
 * The official OAuth application directory. It owns no credential; browser
 * consent, token exchange and refresh stay in ConnectorOAuth/ConnectorStore.
 */
export class OAuthAppDirectory {
  constructor(connectors) { this.connectors = connectors; }

  static normalizeDeployOrigin(value) {
    if (value === null || value === undefined || value === '') return null;
    let url;
    try { url = new URL(String(value)); } catch { return null; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url.origin;
  }

  /** Where the browser must come back to. Never silently falls back to localhost. */
  static redirectUri(origin, deployOrigin) {
    let base = OAuthAppDirectory.normalizeDeployOrigin(deployOrigin);
    if (!base) {
      const candidate = OAuthAppDirectory.normalizeDeployOrigin(origin);
      check(candidate && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(candidate), 400, '请先配置部署域名（ROKBOT_PUBLIC_URL）后再连接应用');
      base = candidate;
    }
    check(base, 400, '请先配置部署域名（ROKBOT_PUBLIC_URL）后再连接应用');
    return `${base}/connectors/oauth/callback`;
  }

  deployStatus({ origin, deployOrigin }) {
    const configured = OAuthAppDirectory.normalizeDeployOrigin(deployOrigin);
    const effective = configured ?? OAuthAppDirectory.normalizeDeployOrigin(origin);
    const loopback = Boolean(effective) && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(effective);
    return {
      deployOrigin: configured,
      effectiveOrigin: effective,
      loopback,
      // Providers reject http loopback callbacks for web clients; say so instead of failing late.
      ready: Boolean(effective) && (!loopback || String(process.env.ROKBOT_ALLOW_LOOPBACK_OAUTH ?? '') === '1'),
      hint: !effective ? 'deploy-domain-missing' : loopback ? 'deploy-domain-is-loopback' : null,
    };
  }

  ids() {
    return new Set((this.connectors.store.data.oauthApps ?? []).map(row => row.id));
  }

  list({ origin, deployOrigin, locale = 'zh-CN' } = {}) {
    const states = new Map((this.connectors.store.data.oauthApps ?? []).map(row => [row.id, row]));
    const deploy = this.deployStatus({ origin, deployOrigin });
    return {
      directory: OAUTH_APPS.map(app => ({
        id: app.id,
        name: app.entries.length === 1 ? app.entries[0].name : { en: 'Google Workspace', 'zh-CN': 'Google 全家桶' },
        category: app.entries[0].category,
        entries: app.entries.map(entry => publicEntry(app, entry, states.get(entry.id))),
      })),
      categories: clone(OAUTH_APP_CATEGORIES),
      redirectUri: deploy.effectiveOrigin ? `${deploy.effectiveOrigin}/connectors/oauth/callback` : null,
      deploy,
      locale,
    };
  }

  row(id) {
    appId(id);
    const state = (this.connectors.store.data.oauthApps ?? []).find(row => row.id === id);
    check(state, 404, '应用尚未添加');
    return state;
  }

  async add(id) {
    appId(id);
    const found = findDefinition(id);
    check(found, 404, '应用目录中没有这个条目');
    const { entry } = found;
    let created = false;
    await this.connectors.store.mutate(data => {
      if (data.oauthApps.some(row => row.id === id)) return;
      check(data.oauthApps.length < 200, 400, '已添加的应用过多');
      data.oauthApps.push({
        id,
        addedAt: Date.now(),
        // Newly added entries carry no credential: added is not connected.
        accounts: { next: 1, items: [] },
        disabledTools: entry.tools.filter(tool => tool.tier !== 'read').map(tool => tool.name),
        defaultPolicy: 'read-only',
        ...(PRODUCT_MANAGED.has(id) ? { builtinPending: true } : {}),
      });
      created = true;
    }, { configuration: false });
    return { created, app: this.view(id) };
  }

  view(id, options = {}) {
    const found = findDefinition(id);
    check(found, 404, '应用目录中没有这个条目');
    const state = (this.connectors.store.data.oauthApps ?? []).find(row => row.id === id);
    return publicEntry(found.app, found.entry, state);
  }

  async remove(id) {
    const row = this.row(id);
    for (const account of row.accounts?.items ?? []) {
      await this.connectors.store.updateAccount(row.id, account.key, { credential: undefined, connectedAt: undefined, sealedCredential: undefined });
    }
    await this.connectors.store.mutate(data => {
      data.oauthApps = data.oauthApps.filter(row => row.id !== id);
    }, { configuration: false });
    return { removed: true };
  }

  async setTool(id, name, enabled) {
    const row = this.row(id);
    check(typeof name === 'string' && name.length <= 200, 400, '工具名称无效');
    check(typeof enabled === 'boolean', 400, '工具开关无效');
    const found = findDefinition(id);
    check(found.entry.tools.some(tool => tool.name === name), 404, '工具不存在');

    let changed = false;
    await this.connectors.store.patchOAuthApp(row.id, current => {
      const disabled = new Set(current.disabledTools ?? []);
      if (enabled) { changed = disabled.delete(name); } else { changed = !disabled.has(name); disabled.add(name); }
      return { ...current, disabledTools: [...disabled] };
    });
    return { changed, app: this.view(id) };
  }

  /** Human label for an account: "Work Notion", "个人 Notion". */
  static accountLabel(value) {
    if (value === undefined || value === null) return '';
    const label = String(value).trim();
    check(label.length <= 40 && !/[\0\r\n]/.test(label), 400, '账号标签无效');
    return label;
  }

  /** Mark an account as connected after ConnectorOAuth stored its token. */
  async connected(id, key) {
    const row = this.row(id);
    const account = (row.accounts ?? []).find(item => item.key === key);
    check(account, 404, '账号不存在');
    await this.connectors.store.updateAccount(row.id, key, { connectedAt: Date.now(), accountPending: undefined });
  }

  async pendingAccount(id, key, { pending, error } = {}) {
    const row = this.row(id);
    await this.connectors.store.updateAccount(row.id, key, { accountPending: pending ?? requestPending,
      lastError: error === undefined ? row.lastError : error });
    return this.view(id);
  }
}

const requestPending = Object.freeze({ kind: 'awaiting-consent' });

export function findOAuthApp(id) { return findDefinition(id); }
export function localizedName(value, locale = 'zh-CN') { return localized(value, locale); }
export const oauthAppDefinitions = OAUTH_APPS;
