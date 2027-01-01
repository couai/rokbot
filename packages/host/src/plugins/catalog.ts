import type { PluginManifest } from './types.js';

export const BUILTIN_PLUGIN_CATALOG: PluginManifest[] = [
  {
    id: 'coding-workbench',
    apiVersion: 2,
    name: { zh: '编码工作台', en: 'Coding Workbench' },
    description: {
      zh: '深入融合到对话与全端工作台：并行驱动本机 Codex / Claude Code 会话，支持 Git Worktree 隔离、交互审批与问答、行级 Diff 批注、每轮检查点回滚、内置 PTY 终端与本地历史会话导入，并在任务完成或待审批时提醒指定 Bot。',
      en: 'Full-featured T3 Code-style coding workbench across Desktop, Web, iOS, and Android: parallel Codex / Claude Code sessions, Git worktrees, approvals & user-input prompts, inline diff review comments, turn checkpoints/revert, interactive PTY terminal, local session import, and Bot reminders.',
    },
    version: '2.0.0',
    author: 'RokBot Official',
    category: 'development',
    icon: 'terminal',
    permissions: ['ui:slots', 'tools:register', 'commands:slash', 'network:proxy', 'bot:wake', 'notifications'],
    events: ['task_done', 'waiting_for_user'],
    promptInstructions: {
      zh: '当用户询问本机 Codex / Claude Code 编码工作台状态、项目或线程进展时，优先调用 `plugin_coding_workbench_status` / `plugin_coding_workbench_projects` / `plugin_coding_workbench_threads`。需要把聊天或工作区图片交给 Codex/Claude 处理时，可在 `plugin_coding_workbench_start_task` 或 `plugin_coding_workbench_send_message` 中传入 `images: string[]`。发起或跟进任务并需要完成后提醒某个 Bot 时，传入 `notifyOnDone: true` 或调用 `plugin_coding_workbench_watch`。回复中尽量附上工具返回的可点击 `/plugins/coding-workbench/c/<threadId>` 链接。',
      en: 'When asked about local Codex / Claude Code Coding Workbench tasks or threads, prefer `plugin_coding_workbench_status` / `plugin_coding_workbench_projects` / `plugin_coding_workbench_threads`. Pass `images: string[]` to attach chat or workspace images to `plugin_coding_workbench_start_task` or `plugin_coding_workbench_send_message`. Pass `notifyOnDone: true` or call `plugin_coding_workbench_watch` to wake a Bot when a turn completes or awaits approval. Include clickable `/plugins/coding-workbench/c/<threadId>` links.',
    },
    configSchema: [
      {
        key: 'upstreamUrl',
        label: { zh: '工作台直连地址 (auto 自动经桌面隧道)', en: 'Upstream URL (auto via Desktop tunnel)' },
        type: 'url',
        placeholder: 'auto',
        defaultValue: 'auto',
      },
      {
        key: 'defaultEngine',
        label: { zh: '默认编码引擎', en: 'Default Engine' },
        type: 'select',
        options: ['codex', 'claude'],
        defaultValue: 'codex',
      },
      {
        key: 'defaultPermissionMode',
        label: { zh: '默认权限模式', en: 'Default Permission Mode' },
        type: 'select',
        options: ['default', 'acceptEdits', 'plan', 'fullAccess'],
        defaultValue: 'acceptEdits',
      },
      {
        key: 'defaultLang',
        label: { zh: '默认界面语言', en: 'Default Language' },
        type: 'select',
        options: ['zh', 'en'],
        defaultValue: 'zh',
      },
      {
        key: 'forwardNotificationsToRokBot',
        label: { zh: '将完成与审批提醒转发至 RokBot', en: 'Forward Notifications to RokBot' },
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
    ],
    slashCommands: [
      {
        command: '/workbench',
        title: { zh: '编码工作台', en: 'Coding Workbench' },
        description: { zh: '打开常驻编码工作台 (Codex / Claude)', en: 'Open persistent Coding Workbench' },
        actionId: 'open-workbench',
      },
      {
        command: '/codex',
        title: { zh: 'Codex 工作台', en: 'Codex Workbench' },
        description: { zh: '直接打开远程 Codex / Claude 编码工作台', en: 'Open remote Codex / Claude Coding Workbench' },
        actionId: 'open-workbench',
      },
    ],
    tools: [
      {
        name: 'plugin_coding_workbench_status',
        readOnlyHint: true,
        description: 'Inspect connected Coding Workbench desktop status, Codex/Claude availability, runningCount, and waitingCount.',
        parameters: {
          type: 'object',
          properties: {
            machineId: { type: 'string' },
          },
        },
      },
      {
        name: 'plugin_coding_workbench_list_machines',
        readOnlyHint: true,
        description: 'List all connected Coding Workbench desktop machines reachable over reverse tunnel.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'plugin_coding_workbench_projects',
        readOnlyHint: true,
        description: 'List all Coding Workbench projects with IDs, names, paths, and branches.',
        parameters: {
          type: 'object',
          properties: {
            machineId: { type: 'string' },
          },
        },
      },
      {
        name: 'plugin_coding_workbench_threads',
        readOnlyHint: true,
        description: 'List Coding Workbench threads filtered by projectId or status (all/running/waiting/completed/failed/idle).',
        parameters: {
          type: 'object',
          properties: {
            machineId: { type: 'string' },
            projectId: { type: 'string' },
            status: { type: 'string', enum: ['all', 'running', 'waiting', 'completed', 'failed', 'idle'] },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
      },
      {
        name: 'plugin_coding_workbench_read_thread',
        readOnlyHint: true,
        description: 'Read a Coding Workbench thread detail including recent items, pending approvals/questions, and clickable URL.',
        parameters: {
          type: 'object',
          required: ['threadId'],
          properties: {
            threadId: { type: 'string' },
            machineId: { type: 'string' },
            maxItems: { type: 'integer', minimum: 1, maximum: 80 },
          },
        },
      },
      {
        name: 'plugin_coding_workbench_start_task',
        readOnlyHint: false,
        description: 'Create a new Coding Workbench thread and immediately send the initial coding prompt (supports optional images and notifyOnDone=true).',
        parameters: {
          type: 'object',
          required: ['projectId'],
          properties: {
            projectId: { type: 'string' },
            prompt: { type: 'string' },
            images: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional image paths to attach (/workspace/attachments/... or ListAttachments paths).',
            },
            title: { type: 'string' },
            engine: { type: 'string', enum: ['codex', 'claude', 'agy', 'acp'] },
            model: { type: 'string' },
            effort: { type: 'string', enum: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
            permissionMode: { type: 'string', enum: ['default', 'acceptEdits', 'plan', 'fullAccess'] },
            useWorktree: { type: 'boolean' },
            baseBranch: { type: 'string' },
            branch: { type: 'string' },
            machineId: { type: 'string' },
            notifyOnDone: { type: 'boolean' },
            notifyAgentId: { type: 'string' },
            notifyAgentName: { type: 'string' },
            notifyPrompt: { type: 'string' },
            notifyEvents: { type: 'array', items: { type: 'string', enum: ['task_done', 'waiting_for_user'] } },
          },
        },
      },
      {
        name: 'plugin_coding_workbench_send_message',
        readOnlyHint: false,
        description: 'Send a follow-up prompt and/or images to an existing Coding Workbench thread. Supports notifyOnDone=true.',
        parameters: {
          type: 'object',
          required: ['threadId'],
          properties: {
            threadId: { type: 'string' },
            prompt: { type: 'string' },
            images: { type: 'array', items: { type: 'string' } },
            engine: { type: 'string', enum: ['codex', 'claude', 'agy', 'acp'] },
            model: { type: 'string' },
            effort: { type: 'string', enum: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
            permissionMode: { type: 'string', enum: ['default', 'acceptEdits', 'plan', 'fullAccess'] },
            machineId: { type: 'string' },
            notifyOnDone: { type: 'boolean' },
            notifyAgentId: { type: 'string' },
            notifyAgentName: { type: 'string' },
            notifyPrompt: { type: 'string' },
            notifyEvents: { type: 'array', items: { type: 'string', enum: ['task_done', 'waiting_for_user'] } },
          },
        },
      },
      {
        name: 'plugin_coding_workbench_cancel_task',
        readOnlyHint: false,
        description: 'Interrupt a running Coding Workbench thread turn.',
        parameters: {
          type: 'object',
          required: ['threadId'],
          properties: {
            threadId: { type: 'string' },
            machineId: { type: 'string' },
          },
        },
      },
      {
        name: 'plugin_coding_workbench_respond_approval',
        readOnlyHint: false,
        description: 'Approve/decline a pending command/file/permissions approval or answer a user_input question in Coding Workbench.',
        parameters: {
          type: 'object',
          required: ['approvalId', 'decision'],
          properties: {
            approvalId: { type: 'string' },
            decision: { type: 'string', enum: ['accept', 'acceptForSession', 'decline'] },
            answers: { type: 'object' },
            machineId: { type: 'string' },
          },
        },
      },
      {
        name: 'plugin_coding_workbench_get_diff',
        readOnlyHint: true,
        description: 'Inspect uncommitted Git diff summary (staged, unstaged, untracked) for a Coding Workbench thread.',
        parameters: {
          type: 'object',
          required: ['threadId'],
          properties: {
            threadId: { type: 'string' },
            machineId: { type: 'string' },
          },
        },
      },
      {
        name: 'plugin_coding_workbench_watch',
        readOnlyHint: false,
        description: 'Register a watch/trigger rule that wakes a Bot or notifies when Coding Workbench threads finish (task_done) or wait for approval (waiting_for_user).',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            threadId: { type: 'string' },
            projectId: { type: 'string' },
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
        name: 'plugin_coding_workbench_triggers',
        readOnlyHint: false,
        description: 'Manage Coding Workbench Bot reminder triggers: list, delete, toggle, test, history, or list_bots.',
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
    ],
    deepLinks: [
      {
        pathPrefix: '/plugins/coding-workbench',
        openMode: 'workbench',
        workbenchTabId: 'coding-workbench',
        title: { zh: '编码工作台', en: 'Coding Workbench' },
        icon: 'terminal',
      },
    ],
    ui: {
      workbenchTabs: [
        {
          id: 'coding-workbench',
          title: { zh: 'Codex / Claude 工作台', en: 'Coding Workbench' },
          icon: 'terminal',
          renderMode: 'iframe',
          entryUrl: '/plugins/coding-workbench/',
          keepAlive: true,
          order: 20,
        },
      ],
      slots: [
        {
          id: 'coding-workbench-msg-handoff',
          slot: 'chat.message.actions',
          title: { zh: '交给编码工作台处理', en: 'Send to Coding Workbench' },
          kind: 'button',
          icon: 'terminal',
          actionId: 'handoff-message',
        },
        {
          id: 'coding-workbench-computer-card',
          slot: 'computer.node.card',
          title: { zh: '编码工作台', en: 'Coding Workbench' },
          kind: 'badge',
          icon: 'terminal',
          actionId: 'open-workbench',
        },
        {
          id: 'coding-workbench-control-card',
          slot: 'settings.panel',
          title: { zh: '编码工作台控制台', en: 'Coding Workbench Control' },
          kind: 'widget',
          widget: {
            type: 'button_row',
            title: { zh: '经由 RokBot 安全隧道远程使用本机 Codex / Claude Code', en: 'Access local Codex / Claude Code remotely via RokBot tunnel' },
            buttons: [
              { id: 'open-workbench', label: { zh: '打开编码工作台', en: 'Open Workbench' }, actionId: 'open-workbench', style: 'primary' },
              { id: 'inspect-status', label: { zh: '查看状态', en: 'Inspect Status' }, actionId: 'inspect-status', style: 'secondary' },
              { id: 'test-push', label: { zh: '测试通知', en: 'Test Push' }, actionId: 'test-push', style: 'secondary' },
            ],
          },
        },
      ],
      panelHtml: `<section style="padding:20px;font-family:system-ui,sans-serif"><h2>Coding Workbench</h2><p>Loading remote Coding Workbench via <code>/plugins/coding-workbench/</code>...</p></section>`,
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
      zh: '当用户询问本机 Antigravity / 反重力任务状态、在跑什么任务或项目进展时，优先调用 `plugin_agy_remote_status` / `plugin_agy_remote_conversations` / `plugin_agy_remote_projects`，不要仅靠端口猜测。需要把聊天里的图片或本机/工作区图片交给反重力看时，可在 `plugin_agy_remote_start_task` 或 `plugin_agy_remote_send_message` 中传入 `images: string[]`（支持 `/workspace/attachments/...` 或 `ListAttachments` 返回的附件路径，单图 ≤10 MiB、单次最多 8 张/总计 ≤20 MiB，支持 PNG/JPEG/WebP/GIF/SVG）。通过 `plugin_agy_remote_start_task` 或 `plugin_agy_remote_send_message` 发起或跟进任务时，默认会在运行期间将当前 Bot 标为运行中并在完成（`task_done`）时自动唤醒提醒（如需关闭请传 `notifyOnDone: false`，或调用 `plugin_agy_remote_watch` 自定义触发规则）。回复中尽量附上工具返回的可点击 `/plugins/agy-remote/...` 链接。',
      en: 'When asked about live Antigravity tasks or project progress, prefer `plugin_agy_remote_status` / `plugin_agy_remote_conversations` / `plugin_agy_remote_projects` rather than guessing from ports. To send chat or local/workspace images to Antigravity, pass `images: string[]` (e.g. `/workspace/attachments/...` or attachment paths from `ListAttachments`; max 8 images, 10 MiB each, 20 MiB total; PNG/JPEG/WebP/GIF/SVG) to `plugin_agy_remote_start_task` or `plugin_agy_remote_send_message`. Tasks started or followed up via `plugin_agy_remote_start_task` or `plugin_agy_remote_send_message` automatically mark the Bot as running and wake it on `task_done` by default (pass `notifyOnDone: false` to disable wake, or use `plugin_agy_remote_watch` for custom rules). Include clickable `/plugins/agy-remote/...` links.',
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
        readOnlyHint: true,
        description: 'Inspect local Antigravity Remote (agy-remote) hub status, runningTasks, waitingTasks, recentTasks, Mac anti-sleep state, and discovered local LAN ports.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'plugin_agy_remote_projects',
        readOnlyHint: true,
        description: 'List all Antigravity projects with IDs, names, workspace folders, default branches, and clickable /plugins/agy-remote/?project=<id> URLs.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'plugin_agy_remote_conversations',
        readOnlyHint: true,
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
        readOnlyHint: true,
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
        readOnlyHint: false,
        description: 'Create and start a new Antigravity task/conversation inside a project. Supports optional images (local/attachment/workspace image file paths). By default (notifyOnDone=true), marks the Bot as running and registers/reuses a one-shot wake trigger on task_done (pass notifyOnDone=false to disable wake).',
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
        readOnlyHint: false,
        description: 'Send a follow-up prompt and/or images to an existing Antigravity conversation. Supports optional images (local/attachment/workspace image file paths). By default (notifyOnDone=true), marks the Bot as running and registers/reuses a one-shot wake trigger on task_done (pass notifyOnDone=false to disable wake).',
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
        readOnlyHint: false,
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
        readOnlyHint: false,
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
        readOnlyHint: false,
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
        readOnlyHint: false,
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
        readOnlyHint: false,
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
        readOnlyHint: false,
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
        readOnlyHint: false,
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
        readOnlyHint: true,
        description: 'List all discovered Antigravity Remote machines across Tailcat P2P, reverse tunnels, and local hub.',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'plugin_agy_remote_list_ports',
        readOnlyHint: true,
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
        readOnlyHint: false,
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
  {
    id: 'agent-notes',
    apiVersion: 3,
    name: { zh: 'Bot 便签', en: 'Agent Notes' },
    description: {
      zh: '零服务端代码的声明式插件示例：基于 plugin_state 持久化每个 Bot 的私有便签。',
      en: 'Zero-code declarative plugin example storing per-Bot notes in isolated plugin_state.',
    },
    version: '1.1.0',
    author: 'RokBot',
    category: 'productivity',
    icon: 'sticky-note',
    permissions: ['state:read', 'state:write'],
    ui: {
      entry: 'ui/index.html',
      title: { zh: 'Bot 便签', en: 'Agent Notes' },
      slots: [
        {
          id: 'agent-notes-btn',
          slot: 'chat.composer.actions',
          kind: 'button',
          title: { zh: '便签', en: 'Notes' },
          actionId: 'open-notes',
          icon: 'sparkles',
        },
      ],
    },
    actions: [
      {
        id: 'open-notes',
        title: { zh: '打开 Bot 便签', en: 'Open Agent Notes' },
        openPanel: true,
      },
    ],
    tools: [
      {
        name: 'agent_notes_list',
        description: 'List saved notes for the current Bot.',
        readOnlyHint: true,
        parameters: { type: 'object', properties: {} },
        handler: { op: 'state.get', key: 'notes', scope: 'agent' },
      },
      {
        name: 'agent_notes_add',
        description: "Append a note to the current Bot's persistent notes list.",
        readOnlyHint: false,
        parameters: {
          type: 'object',
          required: ['text'],
          properties: {
            text: { type: 'string', description: 'Note content' },
            tag: { type: 'string', description: 'Optional short tag' },
          },
        },
        handler: { op: 'state.append', key: 'notes', scope: 'agent', maxItems: 200 },
      },
      {
        name: 'agent_notes_remove',
        description: "Remove a note by id or index from the current Bot's notes list.",
        readOnlyHint: false,
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Note id' },
            index: { type: 'number', description: 'Zero-based index' },
          },
        },
        handler: { op: 'state.remove_item', key: 'notes', scope: 'agent' },
      },
    ],
  },
  {
    id: 'rokbot-schedule',
    apiVersion: 3,
    name: { zh: '日程提醒', en: 'RokBot Schedule' },
    description: {
      zh: '零代码声明式日程与提醒插件（支持一次性与 Cron 周期提醒，到点自动唤醒 Bot 或发通知）',
      en: 'Zero-code declarative schedule and reminder plugin supporting one-shot and cron reminders with automatic Bot wake/notifications',
    },
    version: '1.0.0',
    author: 'RokBot Examples',
    category: 'productivity',
    icon: 'calendar',
    permissions: ['state:read', 'state:write', 'schedules:read', 'schedules:write', 'bot:wake', 'notifications'],
    events: ['plugin.schedule'],
    tools: [
      {
        name: 'schedule_create',
        description: 'Create a one-shot reminder (dueAt ISO string or runAtMs) or recurring cron schedule (cron expression) that triggers the Bot when due.',
        readOnlyHint: false,
        parameters: {
          type: 'object',
          required: ['title'],
          properties: {
            title: { type: 'string', description: 'Reminder or event title.' },
            dueAt: { type: 'string', description: 'Optional ISO-8601 timestamp for a one-shot reminder.' },
            runAtMs: { type: 'number', description: 'Optional epoch ms timestamp for a one-shot reminder.' },
            cron: { type: 'string', description: 'Optional 5-field cron expression for a recurring reminder.' },
            timeZone: { type: 'string', description: 'Optional IANA timezone (e.g. Asia/Shanghai).' },
            notes: { type: 'string', description: 'Optional extra details delivered when the schedule fires.' },
          },
        },
        handler: {
          op: 'schedule.create',
          nameField: 'title',
          cronField: 'cron',
          runAtField: 'runAtMs',
          dueAtField: 'dueAt',
          timeZoneField: 'timeZone',
          payloadFields: ['title', 'notes', 'dueAt', 'cron'],
          autoRegisterTrigger: true,
        },
      },
      {
        name: 'schedule_list',
        description: 'List active and past reminders created by rokbot-schedule for the current user.',
        readOnlyHint: true,
        parameters: {
          type: 'object',
          properties: {
            agentId: { type: 'string', description: 'Optional Bot ID filter.' },
          },
        },
        handler: { op: 'schedule.list' },
      },
      {
        name: 'schedule_cancel',
        description: 'Cancel and remove a reminder created by rokbot-schedule by its ID.',
        readOnlyHint: false,
        parameters: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', description: 'Schedule ID returned by schedule_create or schedule_list.' },
          },
        },
        handler: { op: 'schedule.cancel', idField: 'id' },
      },
    ],
  },
];

export const BUILTIN_PLUGIN_STATIC_ASSETS: Record<
  string,
  Record<string, { contentType: string; content: string }>
> = {
  'agent-notes': {
    'index.html': {
      contentType: 'text/html; charset=utf-8',
      content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Agent Notes</title>
    <link rel="stylesheet" href="./app.css" />
  </head>
  <body>
    <main class="notes-shell">
      <header class="notes-header">
        <h1>Agent Notes</h1>
        <span id="scope-label" class="notes-scope"></span>
      </header>
      <form id="note-form" class="note-form">
        <input id="note-input" type="text" placeholder="Add a note for this bot..." autocomplete="off" />
        <button type="submit">Add</button>
      </form>
      <div id="status" class="notes-status"></div>
      <ul id="notes-list" class="notes-list"></ul>
    </main>
    <script src="./app.js"></script>
  </body>
</html>
`,
    },
    'app.css': {
      contentType: 'text/css; charset=utf-8',
      content: `body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: #ffffff;
  color: #111827;
}
.notes-shell {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.notes-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.notes-header h1 {
  font-size: 16px;
  margin: 0;
}
.notes-scope {
  font-size: 11px;
  font-family: monospace;
  color: #6b7280;
}
.note-form {
  display: flex;
  gap: 8px;
}
.note-form input {
  flex: 1;
  padding: 8px 10px;
  border: 1px solid #d1d5db;
  border-radius: 8px;
  font-size: 13px;
}
.note-form button {
  padding: 8px 14px;
  border: 0;
  border-radius: 8px;
  background: #111827;
  color: #ffffff;
  font-size: 13px;
  cursor: pointer;
}
.notes-status {
  font-size: 12px;
  color: #dc2626;
}
.notes-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.note-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: #f3f4f6;
  font-size: 13px;
}
.note-row button {
  border: 0;
  background: transparent;
  color: #6b7280;
  font-size: 12px;
  cursor: pointer;
}
.notes-empty {
  color: #6b7280;
  font-size: 13px;
}
`,
    },
    'app.js': {
      contentType: 'application/javascript; charset=utf-8',
      content: `(() => {
  let reqSeq = 0;
  const pending = new Map();
  let currentAgentId = null;

  function callHost(method, params) {
    return new Promise((resolve, reject) => {
      const id = \`an-\${++reqSeq}\`;
      pending.set(id, { resolve, reject });
      window.parent.postMessage({ type: 'rokbot:plugin:request', id, method, params }, '*');
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('Bridge request timed out'));
        }
      }, 10000);
    });
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'rokbot:plugin:response' || !pending.has(data.id)) return;
    const entry = pending.get(data.id);
    pending.delete(data.id);
    if (data.ok) entry.resolve(data.result);
    else entry.reject(new Error(data.error || 'Unknown error'));
  });

  const listEl = document.getElementById('notes-list');
  const statusEl = document.getElementById('status');
  const scopeEl = document.getElementById('scope-label');
  const formEl = document.getElementById('note-form');
  const inputEl = document.getElementById('note-input');

  function stateOpts() {
    return currentAgentId ? { scope: 'agent', agentId: currentAgentId } : { scope: 'user' };
  }

  function render(items) {
    listEl.innerHTML = '';
    if (!Array.isArray(items) || items.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'notes-empty';
      empty.textContent = 'No notes yet.';
      listEl.appendChild(empty);
      return;
    }
    items.forEach((item, idx) => {
      const li = document.createElement('li');
      li.className = 'note-row';
      const span = document.createElement('span');
      span.textContent = typeof item === 'object' && item && item.text ? item.text : String(item);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Delete';
      btn.onclick = async () => {
        const next = items.filter((_, i) => i !== idx);
        await callHost('state.set', { key: 'notes', value: next, ...stateOpts() });
        render(next);
      };
      li.appendChild(span);
      li.appendChild(btn);
      listEl.appendChild(li);
    });
  }

  async function loadNotes() {
    statusEl.textContent = '';
    try {
      const ctx = await callHost('context.get', {});
      currentAgentId = ctx.agentId || null;
      scopeEl.textContent = currentAgentId ? \`bot:\${currentAgentId}\` : 'user';
      const res = await callHost('state.get', { key: 'notes', ...stateOpts() });
      render(Array.isArray(res.value) ? res.value : []);
    } catch (err) {
      statusEl.textContent = err.message;
    }
  }

  formEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = '';
    try {
      const cur = await callHost('state.get', { key: 'notes', ...stateOpts() });
      const items = Array.isArray(cur.value) ? cur.value.slice() : [];
      items.push({ id: String(Date.now()), text, createdAtMs: Date.now() });
      await callHost('state.set', { key: 'notes', value: items.slice(-200), ...stateOpts() });
      render(items.slice(-200));
    } catch (err) {
      statusEl.textContent = err.message;
    }
  });

  loadNotes();
})();
`,
    },
  },
};

export const BUILTIN_PLUGIN_MAP = new Map<string, PluginManifest>(
  BUILTIN_PLUGIN_CATALOG.map((m) => [m.id, m]),
);
