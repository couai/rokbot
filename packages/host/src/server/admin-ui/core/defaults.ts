export const ADMIN_UI_CORE_DEFAULTS_JS = `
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
    { id: 'gitea', name: 'Gitea / Forgejo', nameZh: 'Gitea / Forgejo', category: 'dev', transport: 'http', kind: 'app', authType: 'api-key', description: 'Connect self-hosted Gitea or Forgejo repos, issues, and PRs via REST API v1.', descriptionZh: '通过 REST API v1 连接自托管 Gitea 或 Forgejo 仓库、Issue 与 PR。', tools: ['gitea_list_repos', 'gitea_list_issues', 'gitea_get_issue', 'gitea_create_issue', 'gitea_create_comment', 'gitea_list_prs', 'gitea_merge_pr'] },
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
`;
