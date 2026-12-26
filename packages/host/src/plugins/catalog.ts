import type { PluginManifest } from './types.js';

export const BUILTIN_PLUGIN_CATALOG: PluginManifest[] = [
  {
    id: 'coding-workbench',
    name: { zh: '编码工作台', en: 'Coding Workbench' },
    description: {
      zh: '在本机并行驱动 Codex、Claude Code 编码会话：Git Worktree 隔离、实时流式输出、命令/文件改动审批、Diff 审查与提交。需在桌面端使用。',
      en: 'Run local Codex and Claude Code sessions in parallel with Git Worktree isolation, live streaming, command/file approvals, diff review, and commit. Requires the desktop app.',
    },
    version: '1.0.0',
    author: 'RokBot Official',
    category: 'development',
    icon: 'terminal',
    permissions: ['ui:slots', 'commands:slash'],
    configSchema: [],
    slashCommands: [
      {
        command: '/workbench',
        title: { zh: '编码工作台', en: 'Coding Workbench' },
        description: { zh: '打开常驻编码工作台 (Codex / Claude)', en: 'Open persistent Coding Workbench' },
        actionId: 'open-workbench',
      },
    ],
    ui: {
      workbenchTabs: [
        {
          id: 'coding-workbench',
          title: { zh: 'Codex / Claude 工作台', en: 'Coding Workbench' },
          icon: 'terminal',
          renderMode: 'native-component',
          componentId: 'coding-workbench',
          keepAlive: true,
          order: 20,
        },
      ],
      slots: [
        {
          id: 'coding-workbench-msg-handoff',
          slot: 'chat.message.actions',
          title: { zh: '在编码工作台继续', en: 'Continue in Workbench' },
          kind: 'button',
          icon: 'terminal',
          actionId: 'handoff-message',
        },
      ],
      panelHtml: `<section style="padding:20px;font-family:system-ui,sans-serif"><h2>Coding Workbench</h2><p>Open <strong>编码工作台</strong> in the RokBot Desktop App to run local Codex and Claude Code sessions with live streaming, approvals, and Git diff review.</p></section>`,
    },
  },
  {
    id: 'markdown-exporter',
    name: { zh: 'Markdown 会话导出', en: 'Markdown Exporter' },
    description: {
      zh: '在聊天顶部操作栏添加导出按钮，将当前 Bot 的完整对话记录生成整洁的 Markdown 文档。',
      en: 'Adds a chat header action button that generates a clean Markdown transcript export for the active bot.',
    },
    version: '1.0.0',
    author: 'RokBot Official',
    category: 'productivity',
    icon: 'download',
    permissions: ['ui:slots', 'db:read'],
    configSchema: [
      {
        key: 'includeTimestamps',
        label: { zh: '包含时间戳', en: 'Include Timestamps' },
        type: 'boolean',
        defaultValue: true,
      },
      {
        key: 'includeToolCalls',
        label: { zh: '包含工具调用摘要', en: 'Include Tool Calls' },
        type: 'boolean',
        defaultValue: true,
      },
    ],
    ui: {
      slots: [
        {
          id: 'markdown-exporter-header-btn',
          slot: 'chat.header.actions',
          title: { zh: '导出 Markdown', en: 'Export MD' },
          kind: 'button',
          icon: 'download',
          actionId: 'export-transcript',
        },
      ],
    },
  },
  {
    id: 'webhook-automator',
    name: { zh: 'Webhook 自动触发器', en: 'Webhook Automator' },
    description: {
      zh: '提供输入框快捷触发按钮与 Bot LLM 工具 plugin_fire_webhook，支持 SQLite Webhook 与 SSRF 安全校验。',
      en: 'Adds composer trigger action & plugin_fire_webhook LLM tool dispatching SQLite webhooks with SSRF protection.',
    },
    version: '1.0.0',
    author: 'RokBot Official',
    category: 'automation',
    icon: 'webhook',
    permissions: ['ui:slots', 'tools:register', 'network:outbound', 'db:read'],
    configSchema: [
      {
        key: 'webhookUrl',
        label: { zh: '默认 Webhook URL', en: 'Default Webhook URL' },
        type: 'string',
        defaultValue: '',
      },
      {
        key: 'secretToken',
        label: { zh: 'HMAC 签名密钥', en: 'HMAC Signing Secret' },
        type: 'string',
        defaultValue: '',
      },
      {
        key: 'allowLocalhost',
        label: { zh: '允许本机地址 (调试)', en: 'Allow Localhost (Debug)' },
        type: 'boolean',
        defaultValue: false,
      },
    ],
    tools: [
      {
        name: 'plugin_fire_webhook',
        description:
          'Dispatch an outbound JSON webhook to a SQLite-configured webhook or public HTTP(S) URL with SSRF protection.',
        parameters: {
          type: 'object',
          properties: {
            webhookId: { type: 'string', description: 'Optional webhook ID from SQLite webhooks table' },
            url: { type: 'string', description: 'Optional target URL (overrides plugin config webhookUrl)' },
            event: { type: 'string', description: 'Event type label' },
            payload: { type: 'object', description: 'JSON payload to send' },
          },
        },
      },
    ],
    ui: {
      slots: [
        {
          id: 'webhook-automator-composer-btn',
          slot: 'chat.composer.actions',
          title: { zh: '触发 Webhook', en: 'Webhook' },
          kind: 'button',
          icon: 'webhook',
          actionId: 'open-webhook-form',
        },
      ],
    },
  },
  {
    id: 'agy-remote',
    apiVersion: 2,
    name: { zh: '反重力远程 (Antigravity Remote)', en: 'Antigravity Remote' },
    description: {
      zh: '深入融合到对话中：自动发现 Antigravity 桌面端并托管代理，实时查询项目与任务、发起/跟进/取消任务、审批交互，并在任务完成或等待操作时触发指定 Bot 提醒。',
      en: 'Deep Antigravity chat integration: auto-discovers Antigravity Desktop, inspects projects/tasks, launches/cancels tasks, responds to approvals, and triggers Bot reminders when tasks complete or wait.',
    },
    version: '1.2.0',
    author: 'RokBot Official',
    category: 'development',
    icon: 'monitor',
    permissions: ['ui:slots', 'tools:register', 'commands:slash', 'network:proxy', 'bot:wake', 'notifications'],
    events: ['task_done', 'waiting_for_user'],
    promptInstructions: {
      zh: '当用户询问本机 Antigravity / 反重力任务状态、在跑什么任务或项目进展时，优先调用 `plugin_agy_remote_status` / `plugin_agy_remote_conversations` / `plugin_agy_remote_projects`，不要仅靠端口猜测。需要把聊天里的图片或本机/工作区图片交给反重力看时，可在 `plugin_agy_remote_start_task` 或 `plugin_agy_remote_send_message` 中传入 `images: string[]`（支持 `/workspace/attachments/...` 或 `ListAttachments` 返回的附件路径，单图 ≤10 MiB、单次最多 8 张/总计 ≤20 MiB，支持 PNG/JPEG/WebP/GIF/SVG）。发起或跟进任务并需要完成后提醒某个 Bot 时，传入 `notifyOnDone: true` 或调用 `plugin_agy_remote_watch`。回复中尽量附上工具返回的可点击 `/plugins/agy-remote/...` 链接。',
      en: 'When asked about live Antigravity tasks or project progress, prefer `plugin_agy_remote_status` / `plugin_agy_remote_conversations` / `plugin_agy_remote_projects` rather than guessing from ports. To send chat or local/workspace images to Antigravity, pass `images: string[]` (e.g. `/workspace/attachments/...` or attachment paths from `ListAttachments`; max 8 images, 10 MiB each, 20 MiB total; PNG/JPEG/WebP/GIF/SVG) to `plugin_agy_remote_start_task` or `plugin_agy_remote_send_message`. Pass `notifyOnDone: true` or call `plugin_agy_remote_watch` to wake a Bot when a task completes or waits. Include clickable `/plugins/agy-remote/...` links.',
    },
    configSchema: [
      {
        key: 'upstreamUrl',
        label: { zh: 'agy-remote 上游地址 (auto 自动探测，可带 ?project=<id>)', en: 'Upstream URL (auto or LAN URL)' },
        type: 'url',
        placeholder: 'auto',
        defaultValue: 'auto',
      },
      {
        key: 'defaultProjectId',
        label: { zh: '默认项目 ID', en: 'Default Project ID' },
        type: 'string',
        placeholder: '',
        defaultValue: '',
      },
      {
        key: 'defaultLang',
        label: { zh: '默认界面语言', en: 'Default Language' },
        type: 'select',
        options: ['zh', 'en'],
        defaultValue: 'zh',
      },
      {
        key: 'showHomeShortcut',
        label: { zh: '在首页顶部显示快捷入口', en: 'Show Home Shortcut' },
        type: 'boolean',
        defaultValue: true,
      },
      {
        key: 'forwardNotificationsToRokBot',
        label: { zh: '将任务完成通知转发至 RokBot', en: 'Forward Notifications to RokBot' },
        type: 'boolean',
        defaultValue: true,
      },
      {
        key: 'defaultTriggerAgentId',
        label: { zh: '默认提醒 Bot ID', en: 'Default Trigger Bot ID' },
        type: 'string',
        defaultValue: '',
      },
      {
        key: 'triggerMinElapsedSec',
        label: { zh: '完成提醒最短耗时（秒）', en: 'Min Elapsed Seconds' },
        type: 'number',
        defaultValue: 5,
      },
      {
        key: 'pollWaitingTasks',
        label: { zh: '轮询等待审批的任务', en: 'Poll Waiting Tasks' },
        type: 'boolean',
        defaultValue: true,
      },
    ],
    slashCommands: [
      {
        command: '/agy',
        title: { zh: '反重力远程', en: 'Antigravity Remote' },
        description: { zh: '通过 RokBot 通道打开 Antigravity 桌面端', en: 'Open Antigravity Desktop via RokBot tunnel' },
        actionId: 'open-remote',
      },
    ],
    tools: [
      {
        name: 'plugin_agy_remote_status',
        description: 'Inspect local Antigravity Remote (agy-remote) hub status, runningTasks, waitingTasks, recentTasks, Mac anti-sleep state, and discovered local LAN ports.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'plugin_agy_remote_projects',
        description: 'List all Antigravity projects with IDs, names, workspace folders, default branches, and clickable /plugins/agy-remote/?project=<id> URLs.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'plugin_agy_remote_conversations',
        description: 'List, filter, or search Antigravity conversations/tasks with real titles, run states, waiting flags, project names, and clickable links.',
        parameters: {
          type: 'object',
          properties: {
            projectId: { type: 'string' },
            projectName: { type: 'string' },
            status: { type: 'string', enum: ['all', 'running', 'waiting', 'active', 'idle'] },
            query: { type: 'string' },
            includeArchived: { type: 'boolean' },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
      },
      {
        name: 'plugin_agy_remote_read_conversation',
        description: 'Read an Antigravity conversation detail: metadata, latestReply excerpt, recent messages/tool steps, and pendingInteractions.',
        parameters: {
          type: 'object',
          required: ['conversationId'],
          properties: {
            conversationId: { type: 'string' },
            maxMessages: { type: 'integer', minimum: 1, maximum: 50 },
            includeTools: { type: 'boolean' },
            maxCharsPerMessage: { type: 'integer', minimum: 100, maximum: 8000 },
          },
        },
      },
      {
        name: 'plugin_agy_remote_start_task',
        description: 'Create and start a new Antigravity task/conversation inside a project. Supports optional images (local/attachment/workspace image file paths) and notifyOnDone=true to register a one-shot Bot reminder when it completes or waits.',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string' },
            images: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional image file paths to attach (e.g. /workspace/attachments/xxx.jpg or agent attachment paths from ListAttachments). Max 8 images, 10 MiB each, 20 MiB total. Supported: PNG, JPEG, WebP, GIF, SVG.',
            },
            projectId: { type: 'string' },
            projectName: { type: 'string' },
            title: { type: 'string' },
            model: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            notifyOnDone: { type: 'boolean' },
            notifyAgentId: { type: 'string' },
            notifyAgentName: { type: 'string' },
            notifyPrompt: { type: 'string' },
            notifyEvents: { type: 'array', items: { type: 'string', enum: ['task_done', 'waiting_for_user'] } },
          },
        },
      },
      {
        name: 'plugin_agy_remote_send_message',
        description: 'Send a follow-up prompt and/or images to an existing Antigravity conversation. Supports optional images (local/attachment/workspace image file paths) and notifyOnDone=true to wake a RokBot Bot when finished.',
        parameters: {
          type: 'object',
          required: ['conversationId'],
          properties: {
            conversationId: { type: 'string' },
            prompt: { type: 'string' },
            images: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional image file paths to attach (e.g. /workspace/attachments/xxx.jpg or agent attachment paths from ListAttachments). Max 8 images, 10 MiB each, 20 MiB total. Supported: PNG, JPEG, WebP, GIF, SVG.',
            },
            notifyOnDone: { type: 'boolean' },
            notifyAgentId: { type: 'string' },
            notifyAgentName: { type: 'string' },
            notifyPrompt: { type: 'string' },
            notifyEvents: { type: 'array', items: { type: 'string', enum: ['task_done', 'waiting_for_user'] } },
          },
        },
      },
      {
        name: 'plugin_agy_remote_cancel_task',
        description: 'Cancel or force-stop a running Antigravity conversation.',
        parameters: {
          type: 'object',
          required: ['conversationId'],
          properties: {
            conversationId: { type: 'string' },
            killBackgroundTasks: { type: 'boolean' },
            force: { type: 'boolean' },
          },
        },
      },
      {
        name: 'plugin_agy_remote_respond_interaction',
        description: 'Approve/deny a pending permission request or answer a waiting ask_question prompt in an Antigravity conversation.',
        parameters: {
          type: 'object',
          required: ['conversationId'],
          properties: {
            conversationId: { type: 'string' },
            trajectoryId: { type: 'string' },
            stepIndex: { type: 'integer' },
            kind: { type: 'string', enum: ['permission', 'ask_question'] },
            allow: { type: 'boolean' },
            scope: { type: 'string' },
            denyReason: { type: 'string' },
            responses: { type: 'array', items: { type: 'object' } },
            cancelled: { type: 'boolean' },
          },
        },
      },
      {
        name: 'plugin_agy_remote_update_conversation',
        description: 'Rename, pin, star, archive/unarchive, or update tags on an Antigravity conversation.',
        parameters: {
          type: 'object',
          required: ['conversationId'],
          properties: {
            conversationId: { type: 'string' },
            title: { type: 'string' },
            pinned: { type: 'boolean' },
            starred: { type: 'boolean' },
            archived: { type: 'boolean' },
            tags: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      {
        name: 'plugin_agy_remote_watch',
        description: 'Register a watch/trigger rule that wakes a RokBot Bot (defaults to calling Bot) or notifies when Antigravity tasks complete (task_done) or wait for user input (waiting_for_user).',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            conversationId: { type: 'string' },
            projectId: { type: 'string' },
            projectName: { type: 'string' },
            titleContains: { type: 'string' },
            agentId: { type: 'string' },
            agentName: { type: 'string' },
            events: { type: 'array', items: { type: 'string', enum: ['task_done', 'waiting_for_user'] } },
            oneShot: { type: 'boolean' },
            mode: { type: 'string', enum: ['wake', 'notify', 'both'] },
            minElapsedSec: { type: 'integer', minimum: 0, maximum: 3600 },
            promptTemplate: { type: 'string' },
          },
        },
      },
      {
        name: 'plugin_agy_remote_triggers',
        description: 'Manage AGY Remote Bot reminder triggers: list, delete, toggle, test, history, or list_bots.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['list', 'delete', 'toggle', 'test', 'history', 'list_bots'] },
            triggerId: { type: 'string' },
            enabled: { type: 'boolean' },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
      },
      {
        name: 'plugin_agy_remote_plugin_control',
        description: 'Control the AGY Remote plugin directly from chat: caffeinate, get_config, update_config, or test_push.',
        parameters: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['caffeinate', 'get_config', 'update_config', 'test_push'] },
            enabled: { type: 'boolean' },
            upstreamUrl: { type: 'string' },
            defaultProjectId: { type: 'string' },
            defaultLang: { type: 'string', enum: ['zh', 'en'] },
            forwardNotificationsToRokBot: { type: 'boolean' },
            defaultTriggerAgentId: { type: 'string' },
            triggerMinElapsedSec: { type: 'integer', minimum: 0, maximum: 3600 },
            pollWaitingTasks: { type: 'boolean' },
          },
        },
      },
      {
        name: 'plugin_agy_remote_caffeinate',
        description: 'Toggle or set Mac anti-sleep (caffeinate) via the local agy-remote proxy.',
        parameters: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', description: 'Optional desired enabled state; omit to toggle.' },
          },
        },
      },
      {
        name: 'plugin_agy_remote_list_machines',
        description: 'List all discovered Antigravity Remote machines across Tailcat P2P, reverse tunnels, and local hub.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'plugin_agy_remote_list_ports',
        description: 'List auto-discovered local development server ports reachable via Antigravity Remote proxy.',
        parameters: {
          type: 'object',
          properties: {
            machineId: { type: 'string', description: 'Optional machine ID to inspect.' },
          },
        },
      },
      {
        name: 'plugin_agy_remote_handoff',
        description: 'Generate a deep link and handoff payload to send a task prompt to Antigravity Remote.',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Task instructions to hand off.' },
            machineId: { type: 'string', description: 'Optional target machine ID.' },
            conversationId: { type: 'string', description: 'Optional target AGY conversation ID.' },
          },
        },
      },
    ],
    deepLinks: [
      {
        pathPrefix: '/plugins/agy-remote',
        openMode: 'workbench',
        workbenchTabId: 'agy-remote',
        title: { zh: 'Antigravity 远程', en: 'Antigravity Remote' },
        icon: 'monitor',
      },
    ],
    ui: {
      workbenchTabs: [
        {
          id: 'agy-remote',
          title: { zh: 'Antigravity 远程', en: 'Antigravity Remote' },
          icon: 'monitor',
          renderMode: 'iframe',
          entryUrl: '/plugins/agy-remote/',
          keepAlive: true,
          order: 10,
        },
        {
          id: 'agy-lan-ports',
          title: { zh: '本地端口预览', en: 'Local Ports' },
          icon: 'globe',
          renderMode: 'ports-grid',
          keepAlive: true,
          order: 30,
        },
      ],
      slots: [
        {
          id: 'agy-remote-home-btn',
          slot: 'home.banner',
          title: { zh: '反重力远程', en: 'Antigravity Remote' },
          kind: 'button',
          icon: 'monitor',
          actionId: 'open-remote',
        },
        {
          id: 'agy-remote-msg-handoff',
          slot: 'chat.message.actions',
          title: { zh: '交给 Antigravity 处理', en: 'Send to Antigravity' },
          kind: 'button',
          icon: 'monitor',
          actionId: 'handoff-message',
        },
        {
          id: 'agy-remote-computer-card',
          slot: 'computer.node.card',
          title: { zh: 'Antigravity 托管', en: 'Antigravity Host' },
          kind: 'badge',
          icon: 'monitor',
          actionId: 'open-remote',
        },
        {
          id: 'agy-remote-control-card',
          slot: 'settings.panel',
          title: { zh: '反重力远程控制台', en: 'Antigravity Remote Control' },
          kind: 'widget',
          widget: {
            type: 'button_row',
            title: { zh: '直接经由 RokBot 通道转发本机 Antigravity', en: 'Forward local Antigravity via RokBot Host' },
            buttons: [
              { id: 'open-remote', label: { zh: '打开反重力远程', en: 'Open Remote' }, actionId: 'open-remote', style: 'primary' },
              { id: 'inspect-status', label: { zh: '查看状态与端口', en: 'Status & Ports' }, actionId: 'inspect-status', style: 'secondary' },
              { id: 'toggle-caffeinate', label: { zh: '切换 Mac 防休眠', en: 'Toggle Caffeinate' }, actionId: 'toggle-caffeinate', style: 'secondary' },
              { id: 'test-push', label: { zh: '测试通知', en: 'Test Push' }, actionId: 'test-push', style: 'secondary' },
            ],
          },
        },
      ],
      panelHtml: `<section style="padding:20px;font-family:system-ui,sans-serif"><h2>Antigravity Remote</h2><p>Loading proxied Antigravity interface via <code>/plugins/agy-remote/</code>...</p></section>`,
    },
  },
];

export const BUILTIN_PLUGIN_MAP = new Map<string, PluginManifest>(
  BUILTIN_PLUGIN_CATALOG.map((m) => [m.id, m]),
);
