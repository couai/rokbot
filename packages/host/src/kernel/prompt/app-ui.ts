import type { BoxMode } from '@rokbot/protocol';
import type { PromptLocale } from './types.js';

export const ROKBOT_APP_UI_DIRECTIVE_MARKER = '## RokBot app UI & settings links';

export const ROKBOT_APP_UI_SKILL_ID = 'rokbot-app-ui';

export const ROKBOT_APP_UI_SKILL_ALIASES: ReadonlySet<string> = new Set([
  'rokbot-app-ui',
  'rokbot_app_ui',
  'app-ui',
  'app_ui',
  'app-ui-links',
  'ui-links',
  'rokbot-ui-links',
  'rokbot app ui & settings links',
]);

export function isBuiltinRokBotAppUiSkillRef(ref: string): boolean {
  return ROKBOT_APP_UI_SKILL_ALIASES.has(String(ref ?? '').trim().toLowerCase());
}

export function buildRokBotAppUiStub(opts?: { locale?: PromptLocale }): string {
  const locale: PromptLocale = opts?.locale === 'zh' ? 'zh' : 'en';
  if (locale === 'zh') {
    return [
      ROKBOT_APP_UI_DIRECTIVE_MARKER,
      `- 回答 RokBot 设置、侧栏、连接器或管理后台入口/链接问题前，先调用 \`load_skill({ skillId: "${ROKBOT_APP_UI_SKILL_ID}" })\` 获取最新已验证链接表（含当前 Host 地址与执行模式）。`,
      '- 严禁凭记忆编造 `rokbot://` 链接、使用 `?id=` 参数或引用 `/home/box/reference/app-ui.md`；授权第三方应用（Gmail/日历/Notion/Slack/飞书/GitHub 等）请调用 `request_connector_auth`。',
    ].join('\n');
  }
  return [
    ROKBOT_APP_UI_DIRECTIVE_MARKER,
    `- Before giving RokBot settings, UI directions or \`rokbot://\`, \`sand-skill:\`, \`/admin/#/\` links, verify via \`load_skill({ skillId: "${ROKBOT_APP_UI_SKILL_ID}" })\`.`,
    '- Never invent links, use `settings?id=...` or cite `/home/box/reference/app-ui.md`. Use `request_connector_auth` for third-party OAuth.',
  ].join('\n');
}

export const ROKBOT_SETTINGS_CATALOG = Object.freeze([
  { id: 'general', group: 'general', zh: '常规', en: 'General', summary: 'general app settings' },
  { id: 'account', group: 'general', zh: '账户', en: 'Account', summary: 'profile name, avatar and Host account card' },
  { id: 'connection', group: 'general', zh: '账户与连接', en: 'Account & connection', summary: 'Host server URL, pairing, password, account switching and diagnostics' },
  { id: 'appearance', group: 'general', zh: '外观', en: 'Appearance', summary: 'theme, accent and appearance preferences' },
  { id: 'theme', group: 'general', zh: '主题', en: 'Theme', summary: 'System, Light or Dark color mode' },
  { id: 'accent', group: 'general', zh: '强调色', en: 'Accent color', summary: 'accent color' },
  { id: 'avatar-style', group: 'general', zh: 'Bot 图标样式', en: 'Bot icon style', summary: 'RokBot dynamic icon styles vs official orb' },
  { id: 'list-arrangement', group: 'general', zh: '会话列表', en: 'Chat list', summary: 'activity grouping vs default bot list order' },
  { id: 'language', group: 'general', zh: '语言', en: 'Language', summary: 'display language' },
  { id: 'timezone', group: 'general', zh: '时区', en: 'Time zone', summary: 'user time zone' },
  { id: 'voice', group: 'general', zh: '语音', en: 'Voice', summary: 'enable or disable realtime voice calls' },
  { id: 'input-suggestions', group: 'general', zh: '输入建议', en: 'Input suggestions', summary: 'AI reply suggestions, inline completion, quick phrases and voice habits' },
  { id: 'spell-check', group: 'general', zh: '拼写检查', en: 'Spell check', summary: 'spell checking' },
  { id: 'microphone', group: 'general', zh: '麦克风', en: 'Microphone', summary: 'microphone input device' },
  { id: 'hardware-acceleration', group: 'general', zh: '硬件加速', en: 'Hardware acceleration', summary: 'GPU hardware acceleration toggle' },
  { id: 'network-debugger', group: 'general', zh: '网络调试器', en: 'Network debugger', summary: 'network diagnostics' },
  { id: 'notifications', group: 'notifications', zh: '通知', en: 'Notifications', summary: 'notification preferences and mobile push transports' },
  { id: 'notification-sound-enabled', group: 'notifications', zh: '通知声音开关', en: 'Notification sound toggle', summary: 'toggle notification sounds' },
  { id: 'notification-sound', group: 'notifications', zh: '通知提示音', en: 'Notification sound', summary: 'choose notification chime' },
  { id: 'proactive-interaction', group: 'notifications', zh: '主动互动', en: 'Proactive interactions', summary: 'autonomous follow-ups, persona outreach and per-Bot proactive settings' },
  { id: 'model', group: 'models', zh: '模型配置', en: 'Models', summary: 'model providers, chat models, default route, fallbacks and per-Bot overrides' },
  { id: 'usage', group: 'models', zh: '用量', en: 'Usage', summary: 'today / 7d / 30d token and request dashboard, per-model breakdown and CSV export' },
  { id: 'computer', group: 'computer', zh: '电脑', en: 'Computer', summary: 'computer and execution settings' },
  { id: 'remote-desktop', group: 'computer', zh: '远程桌面', en: 'Remote desktop', summary: 'Bot runtime environment and Host management' },
  { id: 'computers', group: 'computer', zh: '已注册电脑', en: 'Computers', summary: 'manage paired computers and devices' },
  { id: 'local-execution', group: 'computer', zh: '本地执行', en: 'Local execution', summary: 'local execution workspace access' },
  { id: 'connected-apps', group: 'computer', zh: '已连接应用', en: 'Connected apps', summary: 'Host-provided apps and OAuth integrations' },
  { id: 'migrate', group: 'data', zh: '数据迁移', en: 'Data migration', summary: 'export or import bots, memories, notes and settings' },
  { id: 'data-sharing', group: 'data', zh: '数据共享', en: 'Data sharing', summary: 'data sharing preferences' },
  { id: 'import-memory', group: 'data', zh: '导入记忆', en: 'Import memory', summary: 'import external memory' },
  { id: 'auto-review', group: 'data', zh: '自动审查', en: 'Auto-review', summary: 'review actions before running' },
  { id: 'auto-review-rules', group: 'data', zh: '自动审查规则', en: 'Auto-review rules', summary: 'custom always-ask and allow rules' },
  { id: 'permissions', group: 'data', zh: '权限', en: 'Permissions', summary: 'tool and system permissions' },
  { id: 'updates', group: 'about', zh: '应用更新', en: 'Updates', summary: 'current RokBot version, check for updates and restart to install' },
  { id: 'update-status', group: 'about', zh: '版本更新', en: 'Update status', summary: 'update check status and progress' },
  { id: 'about', group: 'about', zh: '关于', en: 'About', summary: 'app version, build info and project links' },
]);

export function buildRokBotAppUiDirective(
  publicUrl?: string,
  opts?: { boxMode?: BoxMode; locale?: PromptLocale },
): string {
  const baseUrl = (publicUrl ?? '').trim().replace(/\/+$/, '');
  const isNoBox = opts?.boxMode === 'none';
  if (opts?.locale === 'zh') {
    const adminSectionZh = baseUrl
      ? [
          '### 3. Host 管理后台（浏览器链接）',
          `- [模型](${baseUrl}/admin/#/models)、[语音与媒体](${baseUrl}/admin/#/media)、[执行模式](${baseUrl}/admin/#/execution)、[Bot](${baseUrl}/admin/#/bots)、[连接器](${baseUrl}/admin/#/connectors)、[迁移](${baseUrl}/admin/#/diagnostics/migrate)、[设备](${baseUrl}/admin/#/devices)、[任务](${baseUrl}/admin/#/tasks)、[用量](${baseUrl}/admin/#/usage)、[审计](${baseUrl}/admin/#/audit)、[更新](${baseUrl}/admin/#/updates)`,
        ]
      : [
          '### 3. Host 管理后台（无公网地址时仅用纯文本）',
          '- 纯文本引用：`/admin/#/models`、`/admin/#/media`、`/admin/#/execution`、`/admin/#/bots`、`/admin/#/connectors`、`/admin/#/diagnostics/migrate`、`/admin/#/devices`、`/admin/#/tasks`、`/admin/#/usage`、`/admin/#/audit`、`/admin/#/updates`。禁止输出 `rokbot://app/v1/admin/*`。',
        ];
    const actionLineZh = isNoBox
      ? '- `[发起语音通话](rokbot://app/v1/voice/<agentId>)`（用真实 `agentId`；`boxMode=none` 禁用，勿输出 `computer/<agentId>`）'
      : '- `[打开电脑](rokbot://app/v1/computer/<agentId>)`、`[发起语音通话](rokbot://app/v1/voice/<agentId>)`（用真实 `agentId`）';
    return [
      ROKBOT_APP_UI_DIRECTIVE_MARKER,
      '回答 RokBot 设置/入口问题时，**只允许**输出以下已验证链接（兼容桌面与 Web）：',
      '### 1. 应用设置（仅路径格式 `rokbot://app/v1/settings/<section>`）',
      '- `rokbot://app/v1/settings/models`（模型）、`rokbot://app/v1/settings/usage`（用量）',
      '- `rokbot://app/v1/settings/appearance`（外观/主题/语言/时区/语音/通知）',
      '- `rokbot://app/v1/settings/suggestions`（输入建议）、`rokbot://app/v1/settings/proactive`（主动互动）',
      '- `rokbot://app/v1/settings/computers`（电脑/远程桌面）、`rokbot://app/v1/settings/connectors`（已连接应用）',
      '- `rokbot://app/v1/settings/autoreview`（自动审查/权限）、`rokbot://app/v1/settings/diagnostics`（诊断/网络调试）',
      '- `rokbot://app/v1/settings/updates`（更新）、`rokbot://app/v1/settings/about`（关于）、`rokbot://app/v1/settings/account`（账户与连接）',
      '- 仅限上述 12 个 section；禁用 `?id=...` 或编造路径（如 `settings/voice`、`settings?id=model`）。',
      '### 2. 侧栏、连接器与动作',
      '- `[技能](sand-skill:list)`（单个技能：`sand-skill:<skillId>`）',
      '- `[插件与连接器](rokbot://app/v1/connectors?tab=catalog)`、`[桌面控制](rokbot://app/v1/connectors?tab=cua)`、`[账号授权](rokbot://app/v1/connectors?tab=accounts)`、`[工具权限](rokbot://app/v1/connectors?tab=permissions)`',
      '- 授权第三方应用（Gmail/日历/Notion/Slack/飞书/GitHub 等）请直接调用 `request_connector_auth`。',
      actionLineZh,
      '- `[全局搜索](rokbot://app/v1/search)`、`[打开画布](rokbot://app/v1/canvas/<canvasId>)`、`[Bot 名](rokbot://app/v1/agent/<agentId>)`',
      ...adminSectionZh,
      '### 4. 防死链规则',
      '- 禁止输出 `rokbot://app/v1/panel/*`、`rokbot://app/v1/admin/*`、`rokbot://app/v1/tasks`、`rokbot://app/v1/templates`、`rokbot://app/v1/notifications`、`rokbot://app/v1/plugins/*`、`rokbot://app/v1/settings?id=*`。',
      '- **Bot 详情/人设/记忆/文件/例行任务/上下文窗口**仅用纯文本：**点击右上角「Bot 详情」→ 选择对应栏目**；仅 `技能` 有直达链接。',
      '忽略已移除设置（`plan`/`billing`/`vault`/`selfie`/`team-bots` 等）与 `/home/box/reference/app-ui.md`。',
    ].join('\n');
  }
  const adminSection = baseUrl
    ? [
        '### 3. Host Admin Console (browser HTTP links)',
        `- [models](${baseUrl}/admin/#/models), [media](${baseUrl}/admin/#/media) (TTS/STT/image/video), [execution](${baseUrl}/admin/#/execution), [bots](${baseUrl}/admin/#/bots), [connectors](${baseUrl}/admin/#/connectors), [migrate](${baseUrl}/admin/#/diagnostics/migrate), [devices](${baseUrl}/admin/#/devices), [tasks](${baseUrl}/admin/#/tasks), [usage](${baseUrl}/admin/#/usage), [audit](${baseUrl}/admin/#/audit), [updates](${baseUrl}/admin/#/updates)`,
      ]
    : [
        '### 3. Host Admin Console (plain text when no public URL)',
        '- Refer to `/admin/#/models`, `/admin/#/media`, `/admin/#/execution`, `/admin/#/bots`, `/admin/#/connectors`, `/admin/#/diagnostics/migrate`, `/admin/#/devices`, `/admin/#/tasks`, `/admin/#/usage`, `/admin/#/audit`, `/admin/#/updates` in plain text. NEVER emit `rokbot://app/v1/admin/*`.',
      ];

  const actionLine = isNoBox
    ? '- `[发起语音通话](rokbot://app/v1/voice/<agentId>)` (real `agentId`; Box disabled, do NOT emit `computer/<agentId>`)'
    : '- `[打开电脑](rokbot://app/v1/computer/<agentId>)`, `[发起语音通话](rokbot://app/v1/voice/<agentId>)` (real `agentId`)';

  return [
    ROKBOT_APP_UI_DIRECTIVE_MARKER,
    'ONLY emit the verified links below (compatible with Desktop & Web UI):',
    '### 1. Settings (`rokbot://app/v1/settings/<section>` — path format ONLY)',
    '- `rokbot://app/v1/settings/models` (模型/providers/routes)',
    '- `rokbot://app/v1/settings/usage` (用量)',
    '- `rokbot://app/v1/settings/appearance` (外观/主题/语言/时区/语音/通知)',
    '- `rokbot://app/v1/settings/suggestions` (输入建议)',
    '- `rokbot://app/v1/settings/proactive` (主动互动)',
    '- `rokbot://app/v1/settings/computers` (电脑/远程桌面)',
    '- `rokbot://app/v1/settings/connectors` (已连接应用/插件)',
    '- `rokbot://app/v1/settings/autoreview` (自动审查/权限)',
    '- `rokbot://app/v1/settings/diagnostics` (诊断/网络调试)',
    '- `rokbot://app/v1/settings/updates` (应用更新)',
    '- `rokbot://app/v1/settings/about` (关于)',
    '- `rokbot://app/v1/settings/account` (账户与连接)',
    '- ONLY use those exact 12 section names; NEVER use `?id=...` or invent sections (`settings/voice`, `settings/microphone`, `settings/import-memory`, `settings?id=model`).',
    '### 2. Drawer, connectors & actions',
    '- `[技能](sand-skill:list)` (specific: `sand-skill:<skillId>`)',
    '- `[插件与连接器](rokbot://app/v1/connectors?tab=catalog)`, `[桌面控制 (CUA)](rokbot://app/v1/connectors?tab=cua)`, `[账号授权](rokbot://app/v1/connectors?tab=accounts)`, `[工具权限](rokbot://app/v1/connectors?tab=permissions)`',
    '- Call `request_connector_auth` for third-party OAuth connections (Gmail, Calendar, Notion, Slack, Feishu, GitHub, Linear, etc.).',
    actionLine,
    '- `[全局搜索](rokbot://app/v1/search)`, `[打开画布](rokbot://app/v1/canvas/<canvasId>)`, `[Bot 名](rokbot://app/v1/agent/<agentId>)`',
    ...adminSection,
    '### 4. No-dead-link rule',
    '- NEVER emit `rokbot://app/v1/panel/*`, `rokbot://app/v1/admin/*`, `rokbot://app/v1/tasks`, `rokbot://app/v1/templates`, `rokbot://app/v1/notifications`, `rokbot://app/v1/plugins/*`, or `rokbot://app/v1/settings?id=*`.',
    '- For **Bot 详情、人设、记忆、文件、例行任务、上下文窗口**, use plain text: **点击右上角「Bot 详情」→ 选择对应栏目**. Only `技能` has a link (`sand-skill:list`).',
    'Ignore removed cloud settings (`plan`, `billing`, `on-demand`, `cancel-trial`, `update-channel`, `automatic-updates`, `update-computer`, `reset-computer`, `security-keys`, `passkeys`, `vault`, `selfie`, `team-bots`) and `/home/box/reference/app-ui.md`.',
  ].join('\n');
}
