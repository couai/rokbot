import type { ConnectorCatalogItem, ConnectorToolDef } from '@rokbot/protocol';

export interface CatalogEntry extends ConnectorCatalogItem {
  kind: 'mcp-stdio' | 'mcp-http' | 'oauth' | 'app' | 'builtin';
  defaultTools: ConnectorToolDef[];
}

const RAW_CUA_DRIVER_TOOLS: ConnectorToolDef[] = [
  {
    name: 'cua_displays',
    title: 'List Displays',
    description: 'List connected desktop displays and DPI scale factors.',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_active_window',
    title: 'Active Window',
    description: 'Get the currently focused desktop window on the registered desktop computer.',
    inputSchema: {
      type: 'object',
      properties: {
        computerId: { type: 'string', description: 'Registered desktop computer id; defaults to the connected local desktop.' },
      },
    },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_list_windows',
    title: 'List Windows',
    description: 'List visible desktop application windows.',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_screenshot',
    title: 'Capture Screenshot',
    description: 'Capture a DPI-aware PNG screenshot of the desktop display or active window.',
    inputSchema: {
      type: 'object',
      properties: {
        displayId: { type: 'string' },
        windowId: { type: 'string' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
      },
    },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_ui_tree',
    title: 'Inspect UI Tree',
    description: 'Inspect the accessibility element tree of the frontmost window.',
    inputSchema: {
      type: 'object',
      properties: {
        windowId: { type: 'string' },
        maxDepth: { type: 'number' },
      },
    },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_click',
    title: 'Mouse Click',
    description: 'Click at desktop coordinates (x, y).',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        clickCount: { type: 'number' },
      },
      required: ['x', 'y'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'cua_type_text',
    title: 'Type Text',
    description: 'Type text into the currently focused desktop field.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        delayMs: { type: 'number' },
      },
      required: ['text'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'cua_hotkey',
    title: 'Press Hotkey',
    description: 'Press a keyboard shortcut combination (e.g. ["cmd", "c"]).',
    inputSchema: {
      type: 'object',
      properties: {
        keys: { type: 'array', items: { type: 'string' } },
      },
      required: ['keys'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'cua_scroll',
    title: 'Scroll',
    description: 'Scroll at coordinates (x, y) by deltaX/deltaY.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        deltaX: { type: 'number' },
        deltaY: { type: 'number' },
      },
      required: ['x', 'y'],
    },
    enabled: true,
  },
  {
    name: 'cua_drag',
    title: 'Drag Pointer',
    description: 'Drag mouse pointer from (fromX, fromY) to (toX, toY).',
    inputSchema: {
      type: 'object',
      properties: {
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right'] },
      },
      required: ['fromX', 'fromY', 'toX', 'toY'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'cua_clipboard_read',
    title: 'Read Clipboard',
    description: 'Read current text content from the desktop clipboard.',
    inputSchema: { type: 'object', properties: {} },
    readOnlyHint: true,
    enabled: true,
  },
  {
    name: 'cua_clipboard_write',
    title: 'Write Clipboard',
    description: 'Write text content to the desktop clipboard.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
      },
      required: ['text'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'cua_focus_window',
    title: 'Focus Window',
    description: 'Bring a desktop window to the foreground.',
    inputSchema: {
      type: 'object',
      properties: {
        windowId: { type: 'string' },
        appName: { type: 'string' },
      },
    },
    enabled: true,
  },
  {
    name: 'cua_launch_app',
    title: 'Launch Application',
    description: 'Launch or activate an application on the desktop.',
    inputSchema: {
      type: 'object',
      properties: {
        appName: { type: 'string' },
        bundleId: { type: 'string' },
      },
      required: ['appName'],
    },
    destructiveHint: true,
    enabled: true,
  },
  {
    name: 'local_exec',
    title: 'Desktop Local Command',
    description:
      'Run a shell command on the registered desktop computer (the user\'s paired desktop), NOT on the Host machine. Use box_exec for the Host itself. Subject to the desktop local-tool permission policy and sensitive-path guard; returns exitCode/stdout/stderr under data.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command line to run on the desktop computer.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional argv; when given, command is spawned without a shell.' },
        cwd: { type: 'string', description: 'Working directory on the desktop computer; defaults to the desktop user home.' },
        timeoutMs: { type: 'number', description: 'Command timeout in milliseconds.' },
        computerId: { type: 'string', description: 'Registered desktop computer id; defaults to the connected local desktop.' },
      },
      required: ['command'],
    },
    destructiveHint: true,
    enabled: true,
  },
];

const DEFAULT_CUA_COMPUTER_ID_SCHEMA = {
  type: 'string',
  description:
    'Optional registered desktop computer ID. Required when multiple CUA-enabled computers are online; defaults to the sole online computer when only one is connected.',
};

export const CUA_DRIVER_TOOLS: ConnectorToolDef[] = RAW_CUA_DRIVER_TOOLS.map((tool) => {
  const baseSchema = (tool.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>;
  const baseProps =
    baseSchema.properties && typeof baseSchema.properties === 'object' && !Array.isArray(baseSchema.properties)
      ? (baseSchema.properties as Record<string, unknown>)
      : {};
  return {
    ...tool,
    inputSchema: {
      ...baseSchema,
      type: 'object',
      properties: {
        ...baseProps,
        computerId: baseProps.computerId ?? DEFAULT_CUA_COMPUTER_ID_SCHEMA,
      },
    },
  };
});

export const CUA_DRIVER_CATALOG_ITEM: CatalogEntry = {
  id: 'cua-driver',
  slug: 'cua-driver',
  name: 'CUA 图形驱动 / CUA GUI Driver',
  description:
    'Built-in cleanroom Desktop CUA GUI automation, screen capture, pointer/keyboard input, and accessibility tree driver.',
  category: 'local',
  transport: 'builtin',
  kind: 'builtin',
  authType: 'none',
  iconName: 'monitor',
  featured: true,
  official: true,
  tags: ['cua', 'screen', 'input', 'accessibility', 'desktop'],
  defaultTools: CUA_DRIVER_TOOLS,
};

function oauthEntry(
  id: string,
  name: string,
  category: CatalogEntry['category'],
  description: string,
  scopes: string[],
  tools: { name: string; description: string; readOnly?: boolean; params?: Record<string, unknown> }[],
  opts: { featured?: boolean; authType?: CatalogEntry['authType']; iconName?: string } = {},
): CatalogEntry {
  return {
    id,
    slug: id,
    name,
    description,
    category,
    transport: 'oauth',
    kind: 'oauth',
    authType: opts.authType ?? 'oauth',
    iconName: opts.iconName ?? id,
    scopes,
    featured: opts.featured ?? false,
    official: true,
    tags: [category, 'oauth', id],
    defaultTools: tools.map((t) => ({
      name: t.name,
      connectorId: id,
      description: t.description,
      readOnlyHint: t.readOnly ?? false,
      enabled: true,
      inputSchema: {
        type: 'object',
        properties: t.params ?? { query: { type: 'string' } },
      },
    })),
  };
}

export const CONNECTOR_CATALOG: CatalogEntry[] = [
  /* ---------------------- 4 Local Executable MCP Presets ---------------------- */
  {
    id: 'mcp-filesystem',
    slug: 'mcp-filesystem',
    name: 'Filesystem (Local MCP)',
    description: 'Sandboxed local file listing, reading, writing, and content search jailed inside workspace rootDir.',
    category: 'local',
    transport: 'stdio',
    kind: 'mcp-stdio',
    authType: 'none',
    iconName: 'folder',
    command: 'builtin:mcp-filesystem',
    args: [],
    featured: true,
    official: true,
    tags: ['local', 'mcp', 'files'],
    defaultTools: [
      {
        name: 'fs_list_dir',
        connectorId: 'mcp-filesystem',
        description: 'List files and directories inside the jailed workspace.',
        readOnlyHint: true,
        enabled: true,
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      },
      {
        name: 'fs_read_file',
        connectorId: 'mcp-filesystem',
        description: 'Read UTF-8 file contents inside the jailed workspace.',
        readOnlyHint: true,
        enabled: true,
        inputSchema: { type: 'object', properties: { path: { type: 'string' }, maxBytes: { type: 'number' } }, required: ['path'] },
      },
      {
        name: 'fs_write_file',
        connectorId: 'mcp-filesystem',
        description: 'Write or append UTF-8 content to a file inside the jailed workspace.',
        destructiveHint: true,
        enabled: true,
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' }, append: { type: 'boolean' } },
          required: ['path', 'content'],
        },
      },
      {
        name: 'fs_search',
        connectorId: 'mcp-filesystem',
        description: 'Search files by name or text content inside the jailed workspace.',
        readOnlyHint: true,
        enabled: true,
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' }, path: { type: 'string' }, maxResults: { type: 'number' } },
          required: ['query'],
        },
      },
    ],
  },
  {
    id: 'mcp-git',
    slug: 'mcp-git',
    name: 'Git (Local MCP)',
    description: 'Inspect Git status, commit log, and working tree diffs using non-shell execFile.',
    category: 'local',
    transport: 'stdio',
    kind: 'mcp-stdio',
    authType: 'none',
    iconName: 'git-branch',
    command: 'builtin:mcp-git',
    args: [],
    featured: true,
    official: true,
    tags: ['local', 'mcp', 'git'],
    defaultTools: [
      {
        name: 'git_status',
        connectorId: 'mcp-git',
        description: 'Show git working tree status (--short --branch).',
        readOnlyHint: true,
        enabled: true,
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'git_log',
        connectorId: 'mcp-git',
        description: 'Show recent git commits.',
        readOnlyHint: true,
        enabled: true,
        inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
      },
      {
        name: 'git_diff',
        connectorId: 'mcp-git',
        description: 'Show git diff for working tree or staged changes.',
        readOnlyHint: true,
        enabled: true,
        inputSchema: { type: 'object', properties: { staged: { type: 'boolean' }, path: { type: 'string' } } },
      },
    ],
  },
  {
    id: 'mcp-sqlite',
    slug: 'mcp-sqlite',
    name: 'SQLite (Local MCP)',
    description: 'List tables and run read-only SELECT queries against a configured SQLite database.',
    category: 'local',
    transport: 'stdio',
    kind: 'mcp-stdio',
    authType: 'none',
    iconName: 'database',
    command: 'builtin:mcp-sqlite',
    args: [],
    official: true,
    tags: ['local', 'mcp', 'sqlite', 'sql'],
    defaultTools: [
      {
        name: 'sqlite_list_tables',
        connectorId: 'mcp-sqlite',
        description: 'List tables and views in the SQLite database.',
        readOnlyHint: true,
        enabled: true,
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'sqlite_query',
        connectorId: 'mcp-sqlite',
        description: 'Run a read-only SELECT query on the SQLite database.',
        readOnlyHint: true,
        enabled: true,
        inputSchema: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] },
      },
    ],
  },
  {
    id: 'mcp-fetch',
    slug: 'mcp-fetch',
    name: 'Fetch (Local MCP)',
    description: 'HTTP fetch tool with built-in SSRF protection blocking private, link-local, and metadata IPs.',
    category: 'local',
    transport: 'stdio',
    kind: 'mcp-stdio',
    authType: 'none',
    iconName: 'globe',
    command: 'builtin:mcp-fetch',
    args: [],
    official: true,
    tags: ['local', 'mcp', 'http', 'fetch'],
    defaultTools: [
      {
        name: 'http_fetch',
        connectorId: 'mcp-fetch',
        description: 'Fetch a public HTTP/HTTPS URL with SSRF protection.',
        readOnlyHint: true,
        enabled: true,
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string' },
            method: { type: 'string', enum: ['GET', 'POST', 'HEAD'] },
            body: { type: 'string' },
          },
          required: ['url'],
        },
      },
    ],
  },

  /* ---------------------- Built-in Desktop CUA Metadata ---------------------- */
  CUA_DRIVER_CATALOG_ITEM,

  /* ---------------------- Office (8) ---------------------- */
  oauthEntry(
    'gmail',
    'Gmail',
    'office',
    'Search threads, read emails, and draft or send Gmail messages.',
    ['gmail.readonly', 'gmail.send'],
    [
      { name: 'gmail_search', description: 'Search Gmail messages', readOnly: true },
      { name: 'gmail_send', description: 'Send an email via Gmail', params: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } } },
    ],
    { featured: true },
  ),
  oauthEntry(
    'google-calendar',
    'Google Calendar',
    'office',
    'List upcoming events and schedule calendar meetings.',
    ['calendar.events'],
    [
      { name: 'gcal_list_events', description: 'List upcoming calendar events', readOnly: true },
      { name: 'gcal_create_event', description: 'Create a calendar event' },
    ],
  ),
  oauthEntry(
    'google-drive',
    'Google Drive',
    'office',
    'Search files, inspect folders, and read Drive metadata.',
    ['drive.readonly'],
    [{ name: 'gdrive_search', description: 'Search Google Drive files', readOnly: true }],
  ),
  oauthEntry(
    'google-docs',
    'Google Docs',
    'office',
    'Read and edit Google Docs documents.',
    ['documents'],
    [{ name: 'gdocs_read', description: 'Read a Google Doc', readOnly: true }],
  ),
  oauthEntry(
    'google-sheets',
    'Google Sheets',
    'office',
    'Read ranges and append rows in Google Sheets.',
    ['spreadsheets'],
    [{ name: 'gsheets_read_range', description: 'Read cells from a Google Sheet', readOnly: true }],
  ),
  oauthEntry(
    'outlook-mail',
    'Outlook Mail',
    'office',
    'Read and send Microsoft 365 Outlook emails.',
    ['Mail.ReadWrite'],
    [{ name: 'outlook_list_messages', description: 'List Outlook inbox messages', readOnly: true }],
  ),
  oauthEntry(
    'outlook-calendar',
    'Outlook Calendar',
    'office',
    'Inspect and schedule Microsoft Outlook calendar events.',
    ['Calendars.ReadWrite'],
    [{ name: 'outlook_list_events', description: 'List Outlook calendar events', readOnly: true }],
  ),
  oauthEntry(
    'notion',
    'Notion',
    'office',
    'Search Notion workspaces, pages, and databases.',
    ['read_content', 'update_content'],
    [
      { name: 'notion_search', description: 'Search Notion pages and databases', readOnly: true },
      { name: 'notion_create_page', description: 'Create a Notion page' },
    ],
    { featured: true },
  ),

  /* ---------------------- Comm (4) ---------------------- */
  oauthEntry(
    'slack',
    'Slack',
    'comm',
    'Read channels, search messages, and post updates to Slack.',
    ['channels:read', 'chat:write'],
    [
      { name: 'slack_list_channels', description: 'List Slack channels', readOnly: true },
      { name: 'slack_post_message', description: 'Post a message to a Slack channel' },
    ],
    { featured: true },
  ),
  oauthEntry(
    'discord',
    'Discord',
    'comm',
    'Read guild channels and send messages via Discord bot/OAuth.',
    ['identify', 'messages.read'],
    [{ name: 'discord_send_message', description: 'Send a Discord message' }],
  ),
  oauthEntry(
    'telegram',
    'Telegram',
    'comm',
    'Send and receive Telegram bot messages.',
    ['bot'],
    [{ name: 'telegram_send_message', description: 'Send a Telegram message' }],
    { authType: 'bearer' },
  ),
  oauthEntry(
    'feishu',
    'Feishu / Lark',
    'comm',
    'Connect Feishu/Lark docs, chats, and notifications.',
    ['im:message', 'docx:document:readonly'],
    [{ name: 'feishu_send_message', description: 'Send a Feishu message' }],
  ),

  /* ---------------------- Dev (4) ---------------------- */
  oauthEntry(
    'github',
    'GitHub',
    'dev',
    'Search repositories, inspect pull requests, issues, and CI runs.',
    ['repo', 'read:user'],
    [
      { name: 'github_list_repos', description: 'List repositories for the connected GitHub account', readOnly: true },
      { name: 'github_list_issues', description: 'List issues in a GitHub repository', readOnly: true, params: { repo: { type: 'string' } } },
      { name: 'github_create_issue', description: 'Create a GitHub issue', params: { repo: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' } } },
    ],
    { featured: true },
  ),
  oauthEntry(
    'linear',
    'Linear',
    'dev',
    'Browse Linear teams, issues, and update issue status.',
    ['read', 'write'],
    [
      { name: 'linear_search_issues', description: 'Search Linear issues', readOnly: true },
      { name: 'linear_create_issue', description: 'Create a Linear issue' },
    ],
  ),
  oauthEntry(
    'jira',
    'Jira',
    'dev',
    'Query Jira projects, sprints, and issues.',
    ['read:jira-work', 'write:jira-work'],
    [{ name: 'jira_search_issues', description: 'Search Jira issues with JQL', readOnly: true }],
  ),
  oauthEntry(
    'sentry',
    'Sentry',
    'dev',
    'Inspect Sentry error issues, stack traces, and release health.',
    ['event:read', 'project:read'],
    [{ name: 'sentry_list_issues', description: 'List recent Sentry issues', readOnly: true }],
    { authType: 'bearer' },
  ),

  /* ---------------------- Data (2) ---------------------- */
  oauthEntry(
    'postgresql',
    'PostgreSQL',
    'data',
    'Inspect schemas and run read-only analytics queries on PostgreSQL.',
    ['db:read'],
    [{ name: 'pg_query', description: 'Execute a read-only SQL query against PostgreSQL', readOnly: true }],
    { authType: 'custom' },
  ),
  oauthEntry(
    'duckdb',
    'DuckDB',
    'data',
    'Run analytical SQL queries over local Parquet, CSV, and DuckDB datasets.',
    ['db:read'],
    [{ name: 'duckdb_query', description: 'Execute a read-only analytical query in DuckDB', readOnly: true }],
    { authType: 'none' },
  ),

  /* ---------------------- Sales (2) ---------------------- */
  oauthEntry(
    'hubspot',
    'HubSpot',
    'sales',
    'Search CRM contacts, companies, and deals in HubSpot.',
    ['crm.objects.contacts.read'],
    [{ name: 'hubspot_search_contacts', description: 'Search HubSpot CRM contacts', readOnly: true }],
  ),
  oauthEntry(
    'salesforce',
    'Salesforce',
    'sales',
    'Query Salesforce accounts, leads, and opportunities via SOQL.',
    ['api', 'refresh_token'],
    [{ name: 'salesforce_query', description: 'Run a Salesforce SOQL query', readOnly: true }],
  ),

  /* ---------------------- Finance (1) ---------------------- */
  oauthEntry(
    'stripe',
    'Stripe',
    'finance',
    'Inspect Stripe customers, charges, subscriptions, and invoices.',
    ['read_only'],
    [{ name: 'stripe_list_charges', description: 'List recent Stripe charges', readOnly: true }],
    { authType: 'api-key' },
  ),

  /* ---------------------- Design (1) ---------------------- */
  oauthEntry(
    'figma',
    'Figma',
    'design',
    'Inspect Figma files, design tokens, components, and comments.',
    ['file_read'],
    [{ name: 'figma_get_file', description: 'Read Figma file structure and styles', readOnly: true }],
  ),
];

export function findCatalogItem(id: string): CatalogEntry | undefined {
  return CONNECTOR_CATALOG.find((c) => c.id === id || c.slug === id);
}
