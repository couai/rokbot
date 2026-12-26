import type {
  ConnectorAuthField,
  ConnectorCatalogItem,
  ConnectorConnectionMode,
  ConnectorOAuthProviderConfig,
  ConnectorToolDef,
} from '@rokbot/protocol';

export interface DeclarativeHttpActionDef {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  urlTemplate: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  bodyTemplate?: unknown;
  authPlacement?: 'bearer' | 'header' | 'query' | 'none';
  authHeaderName?: string;
  authPrefix?: string;
}

export interface CatalogEntry extends ConnectorCatalogItem {
  kind: 'mcp-stdio' | 'mcp-http' | 'oauth' | 'app' | 'builtin';
  defaultTools: ConnectorToolDef[];
  httpActions?: Record<string, DeclarativeHttpActionDef>;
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
  {
    name: 'cua_batch',
    title: 'Batch GUI Actions',
    description:
      'Execute a planned sequence of up to 20 CUA GUI actions in one call and return a single final screenshot. Stops on error, emergency stop, or expectChange with no visible screen change.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              tool: {
                type: 'string',
                enum: [
                  'cua_click',
                  'cua_mouse_move',
                  'cua_drag',
                  'cua_scroll',
                  'cua_type_text',
                  'cua_hotkey',
                  'cua_wait',
                  'cua_focus_window',
                  'cua_launch_app',
                ],
              },
              args: { type: 'object', description: 'Tool arguments for this step.' },
              expectChange: {
                type: 'boolean',
                description: 'Stop the batch early if this step produces no visible screen change.',
              },
              delayMs: {
                type: 'number',
                description: 'Optional settle delay in ms after this step (0..5000).',
              },
            },
            required: ['tool', 'args'],
          },
        },
        displayId: { type: 'string' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
        quality: { type: 'number' },
        stepSummary: { type: 'string', maxLength: 120 },
      },
      required: ['steps'],
    },
    readOnlyHint: false,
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
  opts: {
    featured?: boolean;
    authType?: CatalogEntry['authType'];
    iconName?: string;
    connectionMode?: ConnectorConnectionMode;
    mcpEndpointUrl?: string;
    supportsDcr?: boolean;
    composioToolkit?: string;
    oauthProvider?: ConnectorOAuthProviderConfig;
    authFields?: ConnectorAuthField[];
    tokenGuideUrl?: string;
  } = {},
): CatalogEntry {
  return {
    id,
    slug: id,
    name,
    description,
    category,
    transport: opts.mcpEndpointUrl ? 'streamable-http' : 'oauth',
    kind: 'oauth',
    authType: opts.authType ?? 'oauth',
    connectionMode: opts.connectionMode ?? (opts.mcpEndpointUrl ? 'remote-mcp-oauth' : 'oauth'),
    ...(opts.mcpEndpointUrl ? { mcpEndpointUrl: opts.mcpEndpointUrl, endpointUrl: opts.mcpEndpointUrl } : {}),
    ...(opts.supportsDcr !== undefined ? { supportsDcr: opts.supportsDcr } : {}),
    ...(opts.composioToolkit ? { composioToolkit: opts.composioToolkit } : {}),
    ...(opts.oauthProvider ? { oauthProvider: opts.oauthProvider } : {}),
    ...(opts.authFields ? { authFields: opts.authFields } : {}),
    ...(opts.tokenGuideUrl ? { tokenGuideUrl: opts.tokenGuideUrl } : {}),
    iconName: opts.iconName ?? id,
    scopes,
    featured: opts.featured ?? false,
    official: true,
    tags: [category, opts.mcpEndpointUrl ? 'mcp' : 'oauth', id],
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

  /* ---------------------- Office (11) ---------------------- */
  oauthEntry(
    'gmail',
    'Gmail',
    'office',
    'Search threads, read emails, and draft or send Gmail messages.',
    ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
    [
      { name: 'gmail_search', description: 'Search Gmail messages', readOnly: true },
      { name: 'gmail_send', description: 'Send an email via Gmail', params: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } } },
    ],
    {
      featured: true,
      connectionMode: 'gateway',
      composioToolkit: 'gmail',
      oauthProvider: {
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
        tokenEndpointAuthMethod: 'client_secret_post',
        extraAuthParams: { access_type: 'offline', prompt: 'consent' },
        docsUrl: 'https://console.cloud.google.com/apis/credentials',
      },
    },
  ),
  oauthEntry(
    'google-calendar',
    'Google Calendar',
    'office',
    'List upcoming events and schedule calendar meetings.',
    ['https://www.googleapis.com/auth/calendar.events'],
    [
      { name: 'gcal_list_events', description: 'List upcoming calendar events', readOnly: true },
      { name: 'gcal_create_event', description: 'Create a calendar event' },
    ],
    {
      connectionMode: 'gateway',
      composioToolkit: 'googlecalendar',
      oauthProvider: {
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scopes: ['https://www.googleapis.com/auth/calendar.events'],
        tokenEndpointAuthMethod: 'client_secret_post',
        extraAuthParams: { access_type: 'offline', prompt: 'consent' },
        docsUrl: 'https://console.cloud.google.com/apis/credentials',
      },
    },
  ),
  oauthEntry(
    'google-drive',
    'Google Drive',
    'office',
    'Search files, inspect folders, and read Drive metadata.',
    ['https://www.googleapis.com/auth/drive.readonly'],
    [{ name: 'gdrive_search', description: 'Search Google Drive files', readOnly: true }],
    {
      connectionMode: 'gateway',
      composioToolkit: 'googledrive',
      oauthProvider: {
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        tokenEndpointAuthMethod: 'client_secret_post',
        extraAuthParams: { access_type: 'offline', prompt: 'consent' },
        docsUrl: 'https://console.cloud.google.com/apis/credentials',
      },
    },
  ),
  oauthEntry(
    'google-docs',
    'Google Docs',
    'office',
    'Read and edit Google Docs documents.',
    ['https://www.googleapis.com/auth/documents'],
    [{ name: 'gdocs_read', description: 'Read a Google Doc', readOnly: true }],
    {
      connectionMode: 'gateway',
      composioToolkit: 'googledocs',
      oauthProvider: {
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scopes: ['https://www.googleapis.com/auth/documents'],
        tokenEndpointAuthMethod: 'client_secret_post',
        extraAuthParams: { access_type: 'offline', prompt: 'consent' },
        docsUrl: 'https://console.cloud.google.com/apis/credentials',
      },
    },
  ),
  oauthEntry(
    'google-sheets',
    'Google Sheets',
    'office',
    'Read ranges and append rows in Google Sheets.',
    ['https://www.googleapis.com/auth/spreadsheets'],
    [{ name: 'gsheets_read_range', description: 'Read cells from a Google Sheet', readOnly: true }],
    {
      connectionMode: 'gateway',
      composioToolkit: 'googlesheets',
      oauthProvider: {
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
        tokenEndpointAuthMethod: 'client_secret_post',
        extraAuthParams: { access_type: 'offline', prompt: 'consent' },
        docsUrl: 'https://console.cloud.google.com/apis/credentials',
      },
    },
  ),
  oauthEntry(
    'outlook-mail',
    'Outlook Mail',
    'office',
    'Read and send Microsoft 365 Outlook emails.',
    ['Mail.ReadWrite', 'offline_access'],
    [{ name: 'outlook_list_messages', description: 'List Outlook inbox messages', readOnly: true }],
    {
      connectionMode: 'gateway',
      composioToolkit: 'outlook',
      oauthProvider: {
        authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
        tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        scopes: ['Mail.ReadWrite', 'offline_access'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
      },
    },
  ),
  oauthEntry(
    'outlook-calendar',
    'Outlook Calendar',
    'office',
    'Inspect and schedule Microsoft Outlook calendar events.',
    ['Calendars.ReadWrite', 'offline_access'],
    [{ name: 'outlook_list_events', description: 'List Outlook calendar events', readOnly: true }],
    {
      connectionMode: 'gateway',
      composioToolkit: 'outlook',
      oauthProvider: {
        authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
        tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        scopes: ['Calendars.ReadWrite', 'offline_access'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
      },
    },
  ),
  oauthEntry(
    'notion',
    'Notion',
    'office',
    'Search Notion workspaces, pages, and databases.',
    ['read_content', 'update_content'],
    [
      { name: 'notion_search', description: 'Search Notion pages and databases', readOnly: true, params: { query: { type: 'string' }, page_size: { type: 'number' } } },
      { name: 'notion_create_page', description: 'Create a Notion page', params: { parent_id: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' } } },
    ],
    {
      featured: true,
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.notion.com/mcp',
      supportsDcr: true,
      composioToolkit: 'notion',
      oauthProvider: {
        authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
        tokenUrl: 'https://api.notion.com/v1/oauth/token',
        scopes: [],
        tokenEndpointAuthMethod: 'client_secret_basic',
        extraAuthParams: { owner: 'user' },
        docsUrl: 'https://www.notion.so/my-integrations',
      },
      authFields: [
        { key: 'token', label: 'Internal Integration Token', labelZh: 'Integration Token', type: 'password', placeholder: 'ntn_... / secret_...', required: true },
      ],
      tokenGuideUrl: 'https://www.notion.so/my-integrations',
    },
  ),
  oauthEntry(
    'confluence',
    'Confluence',
    'office',
    'Search Confluence spaces, pages, and collaborate on docs via Atlassian MCP.',
    ['read:confluence-content.summary', 'write:confluence-content', 'offline_access'],
    [
      { name: 'confluence_search', description: 'Search Confluence pages', readOnly: true },
    ],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.atlassian.com/v2/mcp',
      supportsDcr: true,
      composioToolkit: 'confluence',
      oauthProvider: {
        authorizeUrl: 'https://auth.atlassian.com/authorize',
        tokenUrl: 'https://auth.atlassian.com/oauth/token',
        scopes: ['read:confluence-content.summary', 'write:confluence-content', 'offline_access'],
        tokenEndpointAuthMethod: 'client_secret_post',
        extraAuthParams: { audience: 'api.atlassian.com', prompt: 'consent' },
        docsUrl: 'https://developer.atlassian.com/console/myapps/',
      },
    },
  ),
  oauthEntry(
    'asana',
    'Asana',
    'office',
    'Manage Asana tasks, projects, and milestones via official Remote MCP.',
    ['default'],
    [
      { name: 'asana_list_tasks', description: 'List Asana tasks', readOnly: true },
    ],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.asana.com/sse',
      supportsDcr: true,
      composioToolkit: 'asana',
      authFields: [
        { key: 'token', label: 'Personal Access Token', labelZh: '个人访问令牌 (PAT)', type: 'password', placeholder: '2/...', required: true },
      ],
      tokenGuideUrl: 'https://app.asana.com/0/my-apps',
    },
  ),
  oauthEntry(
    'airtable',
    'Airtable',
    'office',
    'Query bases, tables, and records in Airtable.',
    ['data.records:read', 'data.records:write', 'schema.bases:read'],
    [
      { name: 'airtable_list_records', description: 'List records from an Airtable table', readOnly: true },
    ],
    {
      connectionMode: 'gateway',
      composioToolkit: 'airtable',
      oauthProvider: {
        authorizeUrl: 'https://airtable.com/oauth2/v1/authorize',
        tokenUrl: 'https://airtable.com/oauth2/v1/token',
        scopes: ['data.records:read', 'data.records:write', 'schema.bases:read'],
        tokenEndpointAuthMethod: 'client_secret_basic',
        docsUrl: 'https://airtable.com/create/oauth',
      },
      authFields: [
        { key: 'token', label: 'Personal Access Token', labelZh: '个人访问令牌 (PAT)', type: 'password', placeholder: 'pat...', required: true },
      ],
      tokenGuideUrl: 'https://airtable.com/create/tokens',
    },
  ),
  oauthEntry(
    'trello',
    'Trello',
    'office',
    'Inspect Trello boards, lists, and create cards.',
    ['read', 'write'],
    [
      { name: 'trello_list_boards', description: 'List Trello boards', readOnly: true },
    ],
    {
      connectionMode: 'gateway',
      composioToolkit: 'trello',
      authFields: [
        { key: 'apiKey', label: 'API Key', labelZh: 'API Key', type: 'text', placeholder: 'Trello API Key', required: true },
        { key: 'token', label: 'API Token', labelZh: 'API Token', type: 'password', placeholder: 'ATTA...', required: true },
      ],
      tokenGuideUrl: 'https://trello.com/power-ups/admin',
    },
  ),

  /* ---------------------- Comm (6) ---------------------- */
  oauthEntry(
    'slack',
    'Slack',
    'comm',
    'Read channels, search messages, and post updates to Slack.',
    ['channels:read', 'chat:write'],
    [
      { name: 'slack_list_channels', description: 'List Slack channels', readOnly: true, params: { limit: { type: 'number' } } },
      { name: 'slack_post_message', description: 'Post a message to a Slack channel', params: { channel: { type: 'string' }, text: { type: 'string' } } },
    ],
    {
      featured: true,
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.slack.com/mcp',
      supportsDcr: true,
      composioToolkit: 'slack',
      oauthProvider: {
        authorizeUrl: 'https://slack.com/oauth/v2/authorize',
        tokenUrl: 'https://slack.com/api/oauth.v2.access',
        scopes: ['channels:read', 'chat:write'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://api.slack.com/apps',
      },
      authFields: [
        { key: 'token', label: 'Bot User OAuth Token', labelZh: 'Bot Token', type: 'password', placeholder: 'xoxb-...', required: true },
      ],
      tokenGuideUrl: 'https://api.slack.com/apps',
    },
  ),
  oauthEntry(
    'discord',
    'Discord',
    'comm',
    'Read guild channels and send messages via Discord bot/OAuth.',
    ['identify', 'messages.read'],
    [{ name: 'discord_send_message', description: 'Send a Discord message' }],
    {
      connectionMode: 'gateway',
      composioToolkit: 'discord',
      oauthProvider: {
        authorizeUrl: 'https://discord.com/api/oauth2/authorize',
        tokenUrl: 'https://discord.com/api/oauth2/token',
        scopes: ['identify', 'messages.read'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://discord.com/developers/applications',
      },
      authFields: [
        { key: 'token', label: 'Bot Token', labelZh: 'Bot Token', type: 'password', placeholder: 'Discord bot token', required: true },
      ],
      tokenGuideUrl: 'https://discord.com/developers/applications',
    },
  ),
  oauthEntry(
    'telegram',
    'Telegram',
    'comm',
    'Send and receive Telegram bot messages.',
    ['bot'],
    [
      { name: 'telegram_get_me', description: 'Verify Telegram bot identity', readOnly: true, params: {} },
      { name: 'telegram_send_message', description: 'Send a Telegram message', params: { chat_id: { type: 'string' }, text: { type: 'string' } } },
      { name: 'telegram_get_updates', description: 'Fetch recent Telegram bot updates', readOnly: true, params: { limit: { type: 'number' }, offset: { type: 'number' } } },
    ],
    {
      authType: 'bearer',
      connectionMode: 'token',
      composioToolkit: 'telegram',
      authFields: [
        { key: 'token', label: 'Bot Token (@BotFather)', labelZh: 'Bot Token (@BotFather)', type: 'password', placeholder: '123456:ABC-DEF...', required: true },
      ],
      tokenGuideUrl: 'https://t.me/BotFather',
    },
  ),
  oauthEntry(
    'feishu',
    'Feishu / Lark',
    'comm',
    'Connect Feishu/Lark docs, chats, drive, and notifications.',
    ['im:message', 'im:chat:readonly', 'docx:document:readonly', 'drive:drive:readonly'],
    [
      { name: 'feishu_list_chats', description: 'List Feishu/Lark chats the bot has joined', readOnly: true, params: { page_size: { type: 'number' } } },
      { name: 'feishu_send_message', description: 'Send a Feishu/Lark text message', params: { receive_id: { type: 'string' }, receive_id_type: { type: 'string' }, text: { type: 'string' } } },
      { name: 'feishu_list_messages', description: 'List messages in a Feishu/Lark chat', readOnly: true, params: { container_id: { type: 'string' }, page_size: { type: 'number' } } },
      { name: 'feishu_read_doc', description: 'Read raw text content of a Feishu/Lark docx document', readOnly: true, params: { document_id: { type: 'string' } } },
      { name: 'feishu_create_doc', description: 'Create a new Feishu/Lark docx document', params: { title: { type: 'string' }, folder_token: { type: 'string' } } },
      { name: 'feishu_search_drive', description: 'Search files in Feishu/Lark Drive', readOnly: true, params: { query: { type: 'string' }, count: { type: 'number' } } },
    ],
    {
      featured: true,
      connectionMode: 'app-secret',
      composioToolkit: 'lark',
      oauthProvider: {
        authorizeUrl: 'https://open.feishu.cn/open-apis/authen/v1/authorize',
        tokenUrl: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
        scopes: ['im:message', 'im:chat:readonly', 'docx:document:readonly'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://open.feishu.cn/app',
      },
      authFields: [
        {
          key: 'region',
          label: 'Region',
          labelZh: '区域',
          type: 'select',
          defaultValue: 'feishu',
          options: [
            { value: 'feishu', label: '飞书国内 (open.feishu.cn)' },
            { value: 'lark', label: 'Lark 海外 (open.larksuite.com)' },
          ],
        },
        { key: 'appId', label: 'App ID', labelZh: 'App ID', type: 'text', placeholder: 'cli_...', required: true },
        { key: 'appSecret', label: 'App Secret', labelZh: 'App Secret', type: 'password', placeholder: 'App Secret', required: true },
        { key: 'accessToken', label: 'User Access Token (Optional)', labelZh: 'User Access Token（可选）', type: 'password', placeholder: 'u-...' },
      ],
      tokenGuideUrl: 'https://open.feishu.cn/app',
    },
  ),
  oauthEntry(
    'dingtalk',
    'DingTalk',
    'comm',
    'Send DingTalk group notifications and connect internal enterprise apps.',
    ['robot'],
    [
      { name: 'dingtalk_send_message', description: 'Send a DingTalk robot message', params: { text: { type: 'string' }, title: { type: 'string' } } },
    ],
    {
      connectionMode: 'app-secret',
      authFields: [
        { key: 'appKey', label: 'AppKey / Client ID', labelZh: 'AppKey', type: 'text', placeholder: 'ding...' },
        { key: 'appSecret', label: 'AppSecret / Client Secret', labelZh: 'AppSecret', type: 'password', placeholder: 'AppSecret' },
        { key: 'webhookUrl', label: 'Custom Robot Webhook URL', labelZh: '群机器人 Webhook 地址', type: 'url', placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=...' },
      ],
      tokenGuideUrl: 'https://open-dev.dingtalk.com/',
    },
  ),
  oauthEntry(
    'wecom',
    'WeCom',
    'comm',
    'Connect WeCom (企业微信) enterprise apps and group webhooks.',
    ['message'],
    [
      { name: 'wecom_send_message', description: 'Send a WeCom app or webhook message', params: { text: { type: 'string' }, touser: { type: 'string' } } },
    ],
    {
      connectionMode: 'app-secret',
      authFields: [
        { key: 'corpId', label: 'Corp ID', labelZh: '企业 ID (CorpID)', type: 'text', placeholder: 'ww...' },
        { key: 'agentId', label: 'Agent ID', labelZh: '应用 AgentId', type: 'text', placeholder: '1000002' },
        { key: 'corpSecret', label: 'Corp Secret', labelZh: '应用 Secret', type: 'password', placeholder: 'Secret' },
        { key: 'webhookUrl', label: 'Group Bot Webhook URL', labelZh: '群机器人 Webhook 地址', type: 'url', placeholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...' },
      ],
      tokenGuideUrl: 'https://work.weixin.qq.com/wework_admin/frame',
    },
  ),

  /* ---------------------- Dev (6) ---------------------- */
  oauthEntry(
    'github',
    'GitHub',
    'dev',
    'Search repositories, inspect pull requests, issues, and CI runs.',
    ['repo', 'read:user'],
    [
      { name: 'github_list_repos', description: 'List repositories for the connected GitHub account', readOnly: true, params: { per_page: { type: 'number' } } },
      { name: 'github_list_issues', description: 'List issues in a GitHub repository', readOnly: true, params: { repo: { type: 'string' }, state: { type: 'string' } } },
      { name: 'github_create_issue', description: 'Create a GitHub issue', params: { repo: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' } } },
    ],
    {
      featured: true,
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://api.githubcopilot.com/mcp/',
      supportsDcr: true,
      composioToolkit: 'github',
      oauthProvider: {
        authorizeUrl: 'https://github.com/login/oauth/authorize',
        tokenUrl: 'https://github.com/login/oauth/access_token',
        scopes: ['repo', 'read:user'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://github.com/settings/developers',
      },
      authFields: [
        { key: 'token', label: 'Personal Access Token (PAT)', labelZh: '个人访问令牌 (PAT)', type: 'password', placeholder: 'ghp_... / github_pat_...', required: true },
      ],
      tokenGuideUrl: 'https://github.com/settings/tokens',
    },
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
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.linear.app/mcp',
      supportsDcr: true,
      composioToolkit: 'linear',
      oauthProvider: {
        authorizeUrl: 'https://linear.app/oauth/authorize',
        tokenUrl: 'https://api.linear.app/oauth/token',
        scopes: ['read', 'write'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://linear.app/settings/api',
      },
      authFields: [
        { key: 'token', label: 'Linear API Key', labelZh: 'Linear API Key', type: 'password', placeholder: 'lin_api_...', required: true },
      ],
      tokenGuideUrl: 'https://linear.app/settings/api',
    },
  ),
  oauthEntry(
    'jira',
    'Jira',
    'dev',
    'Query Jira projects, sprints, and issues.',
    ['read:jira-work', 'write:jira-work', 'offline_access'],
    [{ name: 'jira_search_issues', description: 'Search Jira issues with JQL', readOnly: true }],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.atlassian.com/v2/mcp',
      supportsDcr: true,
      composioToolkit: 'jira',
      oauthProvider: {
        authorizeUrl: 'https://auth.atlassian.com/authorize',
        tokenUrl: 'https://auth.atlassian.com/oauth/token',
        scopes: ['read:jira-work', 'write:jira-work', 'offline_access'],
        tokenEndpointAuthMethod: 'client_secret_post',
        extraAuthParams: { audience: 'api.atlassian.com', prompt: 'consent' },
        docsUrl: 'https://developer.atlassian.com/console/myapps/',
      },
    },
  ),
  oauthEntry(
    'sentry',
    'Sentry',
    'dev',
    'Inspect Sentry error issues, stack traces, and release health.',
    ['event:read', 'project:read'],
    [{ name: 'sentry_list_issues', description: 'List recent Sentry issues', readOnly: true }],
    {
      authType: 'oauth',
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.sentry.dev/mcp',
      supportsDcr: true,
      composioToolkit: 'sentry',
      authFields: [
        { key: 'token', label: 'Auth Token', labelZh: 'Sentry Auth Token', type: 'password', placeholder: 'sntrys_...', required: true },
      ],
      tokenGuideUrl: 'https://sentry.io/settings/account/api/auth-tokens/',
    },
  ),
  oauthEntry(
    'cloudflare',
    'Cloudflare',
    'dev',
    'Inspect Cloudflare Workers, docs, DNS, and edge deployments via MCP.',
    ['account:read'],
    [{ name: 'cloudflare_docs_search', description: 'Search Cloudflare documentation', readOnly: true }],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://docs.mcp.cloudflare.com/mcp',
      supportsDcr: true,
      composioToolkit: 'cloudflare',
      authFields: [
        { key: 'token', label: 'API Token', labelZh: 'Cloudflare API Token', type: 'password', placeholder: 'cfut_...' },
      ],
      tokenGuideUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    },
  ),
  oauthEntry(
    'vercel',
    'Vercel',
    'dev',
    'Inspect Vercel projects, deployments, logs, and previews via official MCP.',
    ['read'],
    [{ name: 'vercel_list_deployments', description: 'List Vercel deployments', readOnly: true }],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.vercel.com',
      supportsDcr: true,
      composioToolkit: 'vercel',
      authFields: [
        { key: 'token', label: 'Access Token', labelZh: 'Vercel Access Token', type: 'password', placeholder: 'vercel_...' },
      ],
      tokenGuideUrl: 'https://vercel.com/account/tokens',
    },
  ),

  /* ---------------------- Data (3) ---------------------- */
  oauthEntry(
    'supabase',
    'Supabase',
    'data',
    'Manage Supabase databases, schemas, Edge Functions, and logs via MCP.',
    ['database:read'],
    [{ name: 'supabase_list_tables', description: 'List Supabase database tables', readOnly: true }],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.supabase.com/mcp',
      supportsDcr: true,
      composioToolkit: 'supabase',
      authFields: [
        { key: 'token', label: 'Personal Access Token', labelZh: 'Supabase PAT', type: 'password', placeholder: 'sbp_...' },
      ],
      tokenGuideUrl: 'https://supabase.com/dashboard/account/tokens',
    },
  ),
  oauthEntry(
    'postgresql',
    'PostgreSQL',
    'data',
    'Inspect schemas and run read-only analytics queries on PostgreSQL.',
    ['db:read'],
    [{ name: 'pg_query', description: 'Execute a read-only SQL query against PostgreSQL', readOnly: true }],
    {
      authType: 'custom',
      connectionMode: 'token',
      authFields: [
        { key: 'connectionString', label: 'Connection String', labelZh: '数据库连接串', type: 'password', placeholder: 'postgres://user:pass@host:5432/db', required: true },
      ],
    },
  ),
  oauthEntry(
    'duckdb',
    'DuckDB',
    'data',
    'Run analytical SQL queries over local Parquet, CSV, and DuckDB datasets.',
    ['db:read'],
    [{ name: 'duckdb_query', description: 'Execute a read-only analytical query in DuckDB', readOnly: true }],
    { authType: 'none', connectionMode: 'local-mcp' },
  ),

  /* ---------------------- Sales (4) ---------------------- */
  oauthEntry(
    'hubspot',
    'HubSpot',
    'sales',
    'Search CRM contacts, companies, and deals in HubSpot.',
    ['crm.objects.contacts.read'],
    [{ name: 'hubspot_search_contacts', description: 'Search HubSpot CRM contacts', readOnly: true }],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.hubspot.com',
      supportsDcr: true,
      composioToolkit: 'hubspot',
      oauthProvider: {
        authorizeUrl: 'https://app.hubspot.com/oauth/authorize',
        tokenUrl: 'https://api.hubapi.com/oauth/v1/token',
        scopes: ['crm.objects.contacts.read'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://developers.hubspot.com/',
      },
      authFields: [
        { key: 'token', label: 'Private App Token', labelZh: 'Private App Token', type: 'password', placeholder: 'pat-na1-...' },
      ],
    },
  ),
  oauthEntry(
    'salesforce',
    'Salesforce',
    'sales',
    'Query Salesforce accounts, leads, and opportunities via SOQL.',
    ['api', 'refresh_token'],
    [{ name: 'salesforce_query', description: 'Run a Salesforce SOQL query', readOnly: true }],
    {
      connectionMode: 'gateway',
      composioToolkit: 'salesforce',
      oauthProvider: {
        authorizeUrl: 'https://login.salesforce.com/services/oauth2/authorize',
        tokenUrl: 'https://login.salesforce.com/services/oauth2/token',
        scopes: ['api', 'refresh_token'],
        tokenEndpointAuthMethod: 'client_secret_post',
        docsUrl: 'https://help.salesforce.com/s/articleView?id=sf.connected_app_overview.htm',
      },
    },
  ),
  oauthEntry(
    'intercom',
    'Intercom',
    'sales',
    'Search customer conversations, contacts, and help center articles via MCP.',
    ['read'],
    [{ name: 'intercom_search_conversations', description: 'Search Intercom conversations', readOnly: true }],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.intercom.com/mcp',
      supportsDcr: true,
      composioToolkit: 'intercom',
      authFields: [
        { key: 'token', label: 'Access Token', labelZh: 'Intercom Access Token', type: 'password', placeholder: 'dG9r...' },
      ],
    },
  ),
  oauthEntry(
    'zendesk',
    'Zendesk',
    'sales',
    'Query support tickets, users, and help desk queues in Zendesk.',
    ['read'],
    [{ name: 'zendesk_search_tickets', description: 'Search Zendesk tickets', readOnly: true }],
    {
      connectionMode: 'gateway',
      composioToolkit: 'zendesk',
      authFields: [
        { key: 'token', label: 'API Token', labelZh: 'Zendesk API Token', type: 'password', placeholder: 'Zendesk API token' },
      ],
    },
  ),

  /* ---------------------- Finance (1) ---------------------- */
  oauthEntry(
    'stripe',
    'Stripe',
    'finance',
    'Inspect Stripe customers, charges, subscriptions, and invoices.',
    ['read_only'],
    [{ name: 'stripe_list_charges', description: 'List recent Stripe charges', readOnly: true }],
    {
      authType: 'oauth',
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.stripe.com',
      supportsDcr: true,
      composioToolkit: 'stripe',
      authFields: [
        { key: 'apiKey', label: 'Restricted API Key', labelZh: 'Stripe Restricted Key', type: 'password', placeholder: 'rk_live_... / rk_test_...', required: true },
      ],
      tokenGuideUrl: 'https://dashboard.stripe.com/apikeys',
    },
  ),

  /* ---------------------- Design (1) ---------------------- */
  oauthEntry(
    'figma',
    'Figma',
    'design',
    'Inspect Figma files, design tokens, components, and comments.',
    ['file_read'],
    [{ name: 'figma_get_file', description: 'Read Figma file structure and styles', readOnly: true }],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.figma.com/mcp',
      supportsDcr: true,
      composioToolkit: 'figma',
      oauthProvider: {
        authorizeUrl: 'https://www.figma.com/oauth',
        tokenUrl: 'https://api.figma.com/v1/oauth/token',
        scopes: ['file_read'],
        tokenEndpointAuthMethod: 'client_secret_basic',
        docsUrl: 'https://www.figma.com/developers/apps',
      },
      authFields: [
        { key: 'token', label: 'Personal Access Token', labelZh: '个人访问令牌 (PAT)', type: 'password', placeholder: 'figd_...', required: true },
      ],
      tokenGuideUrl: 'https://www.figma.com/developers/api#access-tokens',
    },
  ),
];

export function findCatalogItem(id: string): CatalogEntry | undefined {
  return CONNECTOR_CATALOG.find((c) => c.id === id || c.slug === id);
}
