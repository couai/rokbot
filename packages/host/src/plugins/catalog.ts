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
    name: { zh: '反重力远程 (Antigravity Remote)', en: 'Antigravity Remote' },
    description: {
      zh: '自动发现被控电脑上的 Antigravity 端口并自动托管代理，优先经由 Tailcat P2P 或现有 RokBot 连接安全转发，无需手动运行 proxy.mjs 或配置独立域名。',
      en: 'Automatically discovers Antigravity Desktop on controlled machines, hosts an embedded proxy, and forwards HTTP/WebSocket traffic via Tailcat P2P or the existing RokBot Host connection.',
    },
    version: '1.1.0',
    author: 'RokBot Official',
    category: 'development',
    icon: 'monitor',
    permissions: ['ui:slots', 'tools:register', 'commands:slash', 'network:proxy'],
    configSchema: [
      {
        key: 'upstreamUrl',
        label: { zh: 'agy-remote 上游地址 (auto 自动探测)', en: 'Upstream URL (auto)' },
        type: 'string',
        defaultValue: 'auto',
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
        description: 'Inspect local Antigravity Remote (agy-remote) hub status, running tasks, Mac anti-sleep state, and discovered local LAN ports.',
        parameters: { type: 'object', properties: {} },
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
