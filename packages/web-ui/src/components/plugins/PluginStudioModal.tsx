import React, { useEffect, useMemo, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { Code2, Plus, Sparkles, Trash2 } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, type PluginSlotName } from '@/transport';
import { Modal } from '@/components/common/Modal';

const AGENT_NOTES_TEMPLATE_JSON = JSON.stringify(
  {
    id: 'agent-notes',
    apiVersion: 3,
    name: { zh: 'Bot 便签', en: 'Agent Notes' },
    description: {
      zh: '零服务端代码的声明式插件示例：基于 plugin_state 持久化每个 Bot 的私有便签。',
      en: 'Zero-code declarative plugin example storing per-Bot notes in isolated plugin_state.',
    },
    version: '1.0.0',
    author: 'RokBot',
    category: 'productivity',
    icon: 'sticky-note',
    permissions: ['state:read', 'state:write'],
    ui: {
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
      { id: 'open-notes', title: { zh: '打开 Bot 便签', en: 'Open Agent Notes' }, openPanel: true },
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
          properties: { text: { type: 'string' }, tag: { type: 'string' } },
        },
        handler: { op: 'state.append', key: 'notes', scope: 'agent', maxItems: 200 },
      },
    ],
  },
  null,
  2,
);

const SCHEDULE_TEMPLATE_JSON = JSON.stringify(
  {
    id: 'rokbot-schedule',
    apiVersion: 3,
    name: { zh: '日程提醒', en: 'RokBot Schedule' },
    description: {
      zh: '零代码声明式日程与提醒插件（支持一次性与 Cron 周期提醒）',
      en: 'Zero-code declarative schedule and reminder plugin.',
    },
    version: '1.0.0',
    author: 'RokBot',
    category: 'productivity',
    icon: 'calendar',
    permissions: ['state:read', 'state:write', 'schedules:read', 'schedules:write', 'bot:wake', 'notifications'],
    events: ['plugin.schedule'],
    tools: [
      {
        name: 'schedule_create',
        description: 'Create a one-shot or cron reminder.',
        readOnlyHint: false,
        parameters: {
          type: 'object',
          required: ['title'],
          properties: {
            title: { type: 'string' },
            cron: { type: 'string' },
            dueAt: { type: 'string' },
          },
        },
        handler: {
          op: 'schedule.create',
          nameField: 'title',
          cronField: 'cron',
          dueAtField: 'dueAt',
          autoRegisterTrigger: true,
        },
      },
      {
        name: 'schedule_list',
        description: 'List active reminders.',
        readOnlyHint: true,
        parameters: { type: 'object', properties: {} },
        handler: { op: 'schedule.list' },
      },
    ],
  },
  null,
  2,
);

const UI_BANNER_TEMPLATE_JSON = JSON.stringify(
  {
    id: 'custom-team-banner',
    apiVersion: 3,
    name: { zh: '团队公告插件', en: 'Team Notice Plugin' },
    description: { zh: '在聊天顶部展示自定义 Markdown 公告并自定义主题色。', en: 'Displays a custom notice banner and accent token.' },
    version: '1.0.0',
    author: 'Workspace Owner',
    category: 'ui',
    icon: 'sparkles',
    permissions: ['ui:slots', 'ui:theme'],
    ui: {
      themeTokens: { '--rok-blue-accent': '#10B981' },
      slots: [
        {
          id: 'team-notice-slot',
          slot: 'chat.banner',
          title: { zh: '团队公告', en: 'Team Notice' },
          kind: 'widget',
          widget: { type: 'markdown', content: 'Sprint goal: **Ship cleanly**.' },
        },
      ],
    },
  },
  null,
  2,
);

const DECLARATIVE_OPS = [
  'state.get',
  'state.set',
  'state.delete',
  'state.list',
  'state.append',
  'state.remove_item',
  'schedule.create',
  'schedule.list',
  'schedule.update',
  'schedule.cancel',
  'http.request',
] as const;

type DeclarativeOp = (typeof DECLARATIVE_OPS)[number];
type HttpMethodOption = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const READ_OPS = new Set<string>(['state.get', 'state.list', 'schedule.list']);

interface StudioToolDraft {
  id: string;
  name: string;
  description: string;
  op: DeclarativeOp;
  readOnlyHint: boolean;
  key: string;
  scope: 'agent' | 'user';
  maxItems: string;
  autoRegisterTrigger: boolean;
  parametersJson: string;
  connector: string;
  useCustomConnector: boolean;
  httpMethod: HttpMethodOption;
  urlTemplate: string;
  bodyTemplateJson: string;
}

interface StudioConnectorOption {
  id: string;
  name: string;
}

interface StudioActionDraft {
  id: string;
  actionId: string;
  titleZh: string;
  titleEn: string;
  openPanel: boolean;
}

const PERMISSION_META: Array<{ id: string; zh: string; en: string }> = [
  { id: 'ui:slots', zh: '挂载 UI 插槽（横幅/按钮/侧栏区块）', en: 'Mount UI slots (banners, buttons, panels)' },
  { id: 'ui:theme', zh: '覆盖界面主题色 Token', en: 'Override UI theme color tokens' },
  { id: 'commands:slash', zh: '注册聊天输入框斜杠命令', en: 'Register composer slash commands' },
  { id: 'tools:register', zh: '向 Bot 注册声明式工具', en: 'Register declarative tools for Bots' },
  { id: 'state:read', zh: '读取插件隔离存储 (plugin_state)', en: 'Read isolated plugin_state storage' },
  { id: 'state:write', zh: '写入插件隔离存储（隐含 state:read）', en: 'Write plugin_state (implies state:read)' },
  { id: 'schedules:read', zh: '读取插件创建的定时任务', en: 'List plugin-owned schedules' },
  { id: 'schedules:write', zh: '创建/取消定时任务（隐含 schedules:read）', en: 'Create/cancel schedules (implies schedules:read)' },
  { id: 'bot:wake', zh: '到点/事件发生时自动唤醒 Bot', en: 'Wake the Bot when events or schedules fire' },
  { id: 'notifications', zh: '发送用户通知提示', en: 'Send user notifications' },
  { id: 'db:read', zh: '只读访问受限会话元数据', en: 'Read-only access to scoped session metadata' },
  { id: 'network:outbound', zh: '允许 SSRF 保护下的外网 HTTP 请求', en: 'Allow SSRF-guarded outbound HTTP requests' },
  { id: 'network:proxy', zh: '允许通过 Host 代理本地插件服务', en: 'Allow Host proxy to local plugin service' },
];

type BuilderTab = 'basic' | 'tools' | 'state-schedules' | 'permissions';

export const PluginStudioModal: React.FC = () => {
  const open = useUiStore((s) => s.pluginStudioOpen);
  const setOpen = useUiStore((s) => s.setPluginStudioOpen);
  const bumpPluginRuntimeRevision = useUiStore((s) => s.bumpPluginRuntimeRevision);
  const pushToast = useUiStore((s) => s.pushToast);
  const lang = useSessionStore((s) => s.lang);

  const [mode, setMode] = useState<'builder' | 'json'>('builder');
  const [builderTab, setBuilderTab] = useState<BuilderTab>('basic');
  const [pluginId, setPluginId] = useState('custom-helper');
  const [nameZh, setNameZh] = useState('我的自定义插件');
  const [nameEn, setNameEn] = useState('My Custom Plugin');
  const [descZh, setDescZh] = useState('扩展工作区 UI 插槽与快捷命令');
  const [category, setCategory] = useState<'ui' | 'productivity' | 'development' | 'automation' | 'ai'>('ui');
  const [slot, setSlot] = useState<PluginSlotName>('botDetail.sections');
  const [markdownContent, setMarkdownContent] = useState('### Custom Slot\nReady to assist.');
  const [accentHex, setAccentHex] = useState('');
  const [slashCmd, setSlashCmd] = useState('');
  const [slashInsert, setSlashInsert] = useState('');
  const [panelHtml, setPanelHtml] = useState('');
  const [tools, setTools] = useState<StudioToolDraft[]>([]);
  const [actions, setActions] = useState<StudioActionDraft[]>([]);
  const [enableStateRead, setEnableStateRead] = useState(false);
  const [enableStateWrite, setEnableStateWrite] = useState(false);
  const [enableSchedulesRead, setEnableSchedulesRead] = useState(false);
  const [enableSchedulesWrite, setEnableSchedulesWrite] = useState(false);
  const [defaultCron, setDefaultCron] = useState('0 9 * * *');
  const [emitScheduleEvent, setEmitScheduleEvent] = useState(false);
  const [manualPerms, setManualPerms] = useState<Record<string, boolean>>({});
  const [connectorOptions, setConnectorOptions] = useState<StudioConnectorOption[]>([]);
  const [jsonText, setJsonText] = useState(AGENT_NOTES_TEMPLATE_JSON);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void Promise.allSettled([api.listConnectors(), api.getConnectorsCatalog()]).then(([instRes, catRes]) => {
      if (cancelled) return;
      const merged = new Map<string, StudioConnectorOption>();
      if (instRes.status === 'fulfilled' && Array.isArray(instRes.value)) {
        for (const c of instRes.value) {
          if (c?.id) merged.set(c.id, { id: c.id, name: c.name || c.id });
        }
      }
      if (catRes.status === 'fulfilled' && Array.isArray(catRes.value)) {
        for (const c of catRes.value) {
          if (c?.id && !merged.has(c.id)) merged.set(c.id, { id: c.id, name: c.name || c.id });
        }
      }
      setConnectorOptions(Array.from(merged.values()));
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const effectivePermissions = useMemo(() => {
    const perms = new Set<string>();
    perms.add('ui:slots');
    if (accentHex.trim()) perms.add('ui:theme');
    if (slashCmd.trim()) perms.add('commands:slash');
    if (tools.length > 0) perms.add('tools:register');
    if (tools.some((tl) => tl.op === 'http.request')) {
      perms.add('network:outbound');
    }
    if (enableStateRead || enableStateWrite || tools.some((tl) => tl.op.startsWith('state.'))) {
      perms.add('state:read');
    }
    if (
      enableStateWrite ||
      tools.some((tl) => tl.op === 'state.set' || tl.op === 'state.delete' || tl.op === 'state.append' || tl.op === 'state.remove_item')
    ) {
      perms.add('state:read');
      perms.add('state:write');
    }
    if (enableSchedulesRead || enableSchedulesWrite || tools.some((tl) => tl.op.startsWith('schedule.'))) {
      perms.add('schedules:read');
    }
    if (
      enableSchedulesWrite ||
      tools.some((tl) => tl.op === 'schedule.create' || tl.op === 'schedule.update' || tl.op === 'schedule.cancel')
    ) {
      perms.add('schedules:read');
      perms.add('schedules:write');
    }
    for (const [perm, checked] of Object.entries(manualPerms)) {
      if (checked) perms.add(perm);
      else if (perm !== 'ui:slots') {
        // Keep required implied scopes if feature toggles are on
        const implied =
          (perm === 'tools:register' && tools.length > 0) ||
          (perm === 'network:outbound' && tools.some((tl) => tl.op === 'http.request')) ||
          (perm === 'state:write' && enableStateWrite) ||
          (perm === 'schedules:write' && enableSchedulesWrite);
        if (!implied) perms.delete(perm);
      }
    }
    return Array.from(perms);
  }, [accentHex, slashCmd, tools, enableStateRead, enableStateWrite, enableSchedulesRead, enableSchedulesWrite, manualPerms]);

  const buildManifestFromState = (): Record<string, unknown> => {
    const cleanId = pluginId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!cleanId) throw new Error(bi('请输入合法插件 ID', 'Valid plugin ID required', lang));

    const compiledTools = tools
      .filter((tl) => tl.name.trim())
      .map((tl) => {
        let parameters: Record<string, unknown> = { type: 'object', properties: {} };
        if (tl.parametersJson.trim()) {
          parameters = JSON.parse(tl.parametersJson) as Record<string, unknown>;
        }
        const handler: Record<string, unknown> = { op: tl.op };
        if (tl.op === 'http.request') {
          if (tl.connector.trim()) {
            handler.connector = tl.connector.trim();
          }
          handler.method = tl.httpMethod;
          handler.urlTemplate = tl.urlTemplate.trim();
          if (tl.bodyTemplateJson.trim()) {
            try {
              handler.bodyTemplate = JSON.parse(tl.bodyTemplateJson);
            } catch {
              throw new Error(bi('Body Template 必须是合法 JSON', 'Body Template must be valid JSON', lang));
            }
          }
        } else if (tl.op.startsWith('state.')) {
          if (tl.key.trim()) handler.key = tl.key.trim();
          handler.scope = tl.scope;
          if (tl.op === 'state.append' && tl.maxItems.trim()) {
            handler.maxItems = Number(tl.maxItems);
          }
        } else if (tl.op === 'schedule.create') {
          handler.nameField = 'title';
          handler.cronField = 'cron';
          handler.dueAtField = 'dueAt';
          handler.autoRegisterTrigger = tl.autoRegisterTrigger;
        } else if (tl.op === 'schedule.update' || tl.op === 'schedule.cancel') {
          handler.idField = 'id';
        }
        const resolvedReadOnly =
          tl.op === 'http.request' ? tl.readOnlyHint : READ_OPS.has(tl.op) ? tl.readOnlyHint : false;
        return {
          name: tl.name.trim(),
          description: tl.description.trim() || tl.name.trim(),
          readOnlyHint: resolvedReadOnly,
          parameters,
          handler,
        };
      });

    const compiledActions = actions
      .filter((ac) => ac.actionId.trim())
      .map((ac) => ({
        id: ac.actionId.trim(),
        title: { zh: ac.titleZh.trim() || ac.actionId.trim(), en: ac.titleEn.trim() || ac.actionId.trim() },
        ...(ac.openPanel ? { openPanel: true } : {}),
      }));

    const events: string[] = [];
    if (emitScheduleEvent || compiledTools.some((tl) => (tl.handler as { op?: string }).op === 'schedule.create')) {
      events.push('plugin.schedule');
    }

    return {
      id: cleanId,
      apiVersion: 3,
      name: { zh: nameZh.trim() || cleanId, en: nameEn.trim() || nameZh.trim() || cleanId },
      description: { zh: descZh.trim() || 'Custom plugin', en: descZh.trim() || 'Custom plugin' },
      version: '1.0.0',
      author: 'Custom Studio',
      category,
      icon: 'sparkles',
      permissions: effectivePermissions,
      ...(events.length > 0 ? { events } : {}),
      ui: {
        ...(accentHex.trim()
          ? { themeTokens: { '--rok-blue-accent': accentHex.trim() } }
          : {}),
        slots: [
          {
            id: `${cleanId}-slot`,
            slot,
            title: { zh: nameZh.trim() || cleanId, en: nameEn.trim() || cleanId },
            kind: 'widget',
            widget: {
              type: 'markdown',
              content: markdownContent.trim() || 'Hello from custom plugin!',
            },
          },
        ],
        ...(panelHtml.trim() ? { panelHtml: panelHtml.trim() } : {}),
      },
      ...(compiledActions.length > 0 ? { actions: compiledActions } : {}),
      ...(compiledTools.length > 0 ? { tools: compiledTools } : {}),
      ...(slashCmd.trim()
        ? {
            slashCommands: [
              {
                command: slashCmd.trim().startsWith('/') ? slashCmd.trim() : `/${slashCmd.trim()}`,
                title: { zh: nameZh.trim() || cleanId, en: nameEn.trim() || cleanId },
                description: { zh: descZh.trim() || 'Custom command', en: descZh.trim() || 'Custom command' },
                insertText: slashInsert || slashCmd.trim(),
              },
            ],
          }
        : {}),
    };
  };

  const handleClose = () => {
    setError(null);
    setOpen(false);
  };

  const handleSyncToJson = () => {
    try {
      const m = buildManifestFromState();
      setJsonText(JSON.stringify(m, null, 2));
      setMode('json');
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddTool = () => {
    setTools((prev) => [
      ...prev,
      {
        id: `t-${Date.now()}-${prev.length}`,
        name: `custom_tool_${prev.length + 1}`,
        description: '',
        op: 'state.get',
        readOnlyHint: true,
        key: 'data',
        scope: 'agent',
        maxItems: '200',
        autoRegisterTrigger: true,
        parametersJson: '{"type":"object","properties":{}}',
        connector: '',
        useCustomConnector: false,
        httpMethod: 'GET',
        urlTemplate: '',
        bodyTemplateJson: '',
      },
    ]);
  };

  const handleAddScheduleHelperTool = () => {
    setEnableSchedulesRead(true);
    setEnableSchedulesWrite(true);
    setEmitScheduleEvent(true);
    setManualPerms((prev) => ({ ...prev, 'bot:wake': true, notifications: true }));
    setTools((prev) => {
      if (prev.some((tl) => tl.op === 'schedule.create')) return prev;
      return [
        ...prev,
        {
          id: `t-sched-${Date.now()}`,
          name: 'schedule_create',
          description: 'Create a recurring or one-shot reminder.',
          op: 'schedule.create',
          readOnlyHint: false,
          key: '',
          scope: 'agent',
          maxItems: '',
          autoRegisterTrigger: true,
          connector: '',
          useCustomConnector: false,
          httpMethod: 'GET',
          urlTemplate: '',
          bodyTemplateJson: '',
          parametersJson: JSON.stringify(
            {
              type: 'object',
              required: ['title'],
              properties: {
                title: { type: 'string' },
                cron: { type: 'string', default: defaultCron },
                dueAt: { type: 'string' },
              },
            },
            null,
            2,
          ),
        },
      ];
    });
  };

  const handleAddAction = () => {
    setActions((prev) => [
      ...prev,
      { id: `a-${Date.now()}-${prev.length}`, actionId: `action_${prev.length + 1}`, titleZh: '打开面板', titleEn: 'Open Panel', openPanel: true },
    ]);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const manifest = mode === 'json' ? (JSON.parse(jsonText) as Record<string, unknown>) : buildManifestFromState();
      await api.createCustomPlugin({ manifest, enabled: true });
      bumpPluginRuntimeRevision();
      pushToast(bi('自定义插件已创建并启用', 'Custom plugin created & enabled', lang), 'success');
      handleClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : bi('创建失败', 'Creation failed', lang));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={bi('Plugin Studio · 创建自定义插件 (v3)', 'Plugin Studio · Custom Plugin (v3)', lang)}
      maxWidthClass="max-w-2xl"
      testId="plugin-studio-modal"
    >
      <form onSubmit={handleSubmit} className="p-4 space-y-3.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="studio-mode-builder"
              onClick={() => setMode('builder')}
              className={`h-8 px-3 rounded-full text-xs font-semibold inline-flex items-center gap-1 cursor-pointer ${
                mode === 'builder'
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{bi('可视化向导', 'Builder', lang)}</span>
            </button>
            <button
              type="button"
              data-testid="studio-mode-json"
              onClick={() => setMode('json')}
              className={`h-8 px-3 rounded-full text-xs font-semibold inline-flex items-center gap-1 cursor-pointer ${
                mode === 'json'
                  ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                  : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
              }`}
            >
              <Code2 className="w-3.5 h-3.5" />
              <span>{bi('JSON 清单', 'Manifest JSON', lang)}</span>
            </button>
          </div>

          {mode === 'builder' ? (
            <button
              type="button"
              data-testid="studio-sync-json-btn"
              onClick={handleSyncToJson}
              className="text-xs text-[var(--rok-text-primary)] hover:underline cursor-pointer"
            >
              {bi('同步到 JSON →', 'Sync to JSON →', lang)}
            </button>
          ) : (
            <div className="flex items-center gap-2 text-xs">
              <button
                type="button"
                data-testid="studio-tpl-agent-notes"
                onClick={() => setJsonText(AGENT_NOTES_TEMPLATE_JSON)}
                className="text-[var(--rok-text-primary)] hover:underline cursor-pointer"
              >
                agent-notes
              </button>
              <button
                type="button"
                data-testid="studio-tpl-schedule"
                onClick={() => setJsonText(SCHEDULE_TEMPLATE_JSON)}
                className="text-[var(--rok-text-primary)] hover:underline cursor-pointer"
              >
                rokbot-schedule
              </button>
              <button
                type="button"
                data-testid="studio-tpl-banner"
                onClick={() => setJsonText(UI_BANNER_TEMPLATE_JSON)}
                className="text-[var(--rok-text-secondary)] hover:underline cursor-pointer"
              >
                ui-banner
              </button>
            </div>
          )}
        </div>

        {mode === 'builder' ? (
          <div className="space-y-3">
            <div className="flex items-center gap-1.5 flex-wrap border-b border-[var(--rok-border-subtle)] pb-2">
              {([
                { id: 'basic', zh: '基础与 UI', en: 'Basic & UI' },
                { id: 'tools', zh: `工具 / 动作 (${tools.length})`, en: `Tools & Actions (${tools.length})` },
                { id: 'state-schedules', zh: '状态与定时', en: 'State & Schedules' },
                { id: 'permissions', zh: `权限 (${effectivePermissions.length})`, en: `Permissions (${effectivePermissions.length})` },
              ] as const).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={`studio-tab-${tab.id}`}
                  onClick={() => setBuilderTab(tab.id)}
                  className={`h-7 px-3 rounded-full text-[11.5px] font-medium cursor-pointer ${
                    builderTab === tab.id
                      ? 'bg-[var(--rok-text-primary)] text-[var(--rok-bg-card)]'
                      : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
                  }`}
                >
                  {bi(tab.zh, tab.en, lang)}
                </button>
              ))}
            </div>

            {builderTab === 'basic' && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                      {bi('插件 ID', 'Plugin ID', lang)}
                    </label>
                    <input
                      type="text"
                      required
                      data-testid="studio-plugin-id-input"
                      value={pluginId}
                      onChange={(e) => setPluginId(e.target.value)}
                      placeholder="my-custom-plugin"
                      className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                      {bi('分类', 'Category', lang)}
                    </label>
                    <RokBotSelect
                      size="sm"
                      value={category}
                      options={[
                        { value: 'ui', label: 'UI & Theme' },
                        { value: 'productivity', label: 'Productivity' },
                        { value: 'development', label: 'Development' },
                        { value: 'automation', label: 'Automation' },
                        { value: 'ai', label: 'AI' },
                      ]}
                      onChange={(val) => setCategory(val as typeof category)}
                      className="w-full h-9"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                      {bi('中文名称', 'Name (ZH)', lang)}
                    </label>
                    <input
                      type="text"
                      data-testid="studio-name-zh-input"
                      value={nameZh}
                      onChange={(e) => setNameZh(e.target.value)}
                      className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                      {bi('英文名称', 'Name (EN)', lang)}
                    </label>
                    <input
                      type="text"
                      value={nameEn}
                      onChange={(e) => setNameEn(e.target.value)}
                      className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                    {bi('描述', 'Description', lang)}
                  </label>
                  <input
                    type="text"
                    value={descZh}
                    onChange={(e) => setDescZh(e.target.value)}
                    className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                      {bi('挂载 UI 插槽', 'Mount UI Slot', lang)}
                    </label>
                    <RokBotSelect
                      size="sm"
                      testId="studio-slot-select"
                      value={slot}
                      options={[
                        { value: 'botDetail.sections', label: 'botDetail.sections' },
                        { value: 'chat.banner', label: 'chat.banner' },
                        { value: 'chat.composer.actions', label: 'chat.composer.actions' },
                        { value: 'home.banner', label: 'home.banner' },
                        { value: 'settings.panel', label: 'settings.panel' },
                      ]}
                      onChange={(val) => setSlot(val as PluginSlotName)}
                      className="w-full h-9"
                    />
                  </div>
                  <div>
                    <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                      {bi('覆盖强调色 (可选)', 'Accent Hex Override', lang)}
                    </label>
                    <input
                      type="text"
                      value={accentHex}
                      onChange={(e) => setAccentHex(e.target.value)}
                      placeholder="#10B981"
                      className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                    {bi('插槽展示内容 (Markdown)', 'Slot Markdown Content', lang)}
                  </label>
                  <textarea
                    rows={3}
                    value={markdownContent}
                    onChange={(e) => setMarkdownContent(e.target.value)}
                    className="w-full p-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                      {bi('斜杠命令 (可选)', 'Slash Command (optional)', lang)}
                    </label>
                    <input
                      type="text"
                      value={slashCmd}
                      onChange={(e) => setSlashCmd(e.target.value)}
                      placeholder="/standup"
                      className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                      {bi('命令插入文本', 'Slash Insert Text', lang)}
                    </label>
                    <input
                      type="text"
                      value={slashInsert}
                      onChange={(e) => setSlashInsert(e.target.value)}
                      placeholder="Yesterday / Today / Blockers"
                      className="w-full h-9 px-3 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11.5px] font-semibold text-[var(--rok-text-secondary)] mb-1">
                    {bi('沙箱 HTML 面板 (可选，自动过滤脚本)', 'Sandboxed HTML Panel (optional)', lang)}
                  </label>
                  <textarea
                    rows={2}
                    value={panelHtml}
                    onChange={(e) => setPanelHtml(e.target.value)}
                    placeholder="<section><h3>Hello</h3></section>"
                    className="w-full p-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                  />
                </div>
              </div>
            )}

            {builderTab === 'tools' && (
              <div className="space-y-3 max-h-[420px] overflow-y-auto pr-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[var(--rok-text-secondary)]">
                    {bi('声明式工具 (tools[])', 'Declarative Tools (tools[])', lang)}
                  </span>
                  <button
                    type="button"
                    data-testid="studio-add-tool-btn"
                    onClick={handleAddTool}
                    className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                    {bi('添加工具', 'Add Tool', lang)}
                  </button>
                </div>

                {tools.length === 0 ? (
                  <p className="text-xs text-[var(--rok-text-muted)] m-0">
                    {bi('暂无声明工具。可点击右上角添加零代码 state.*、schedule.* 或 http.request 工具。', 'No tools yet. Add zero-code state.*, schedule.*, or http.request tools above.', lang)}
                  </p>
                ) : (
                  tools.map((tl, idx) => (
                    <div key={tl.id} className="p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 border border-[var(--rok-border-subtle)] space-y-2">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <input
                          type="text"
                          data-testid={`studio-tool-name-${idx}`}
                          value={tl.name}
                          onChange={(e) => setTools((prev) => prev.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)))}
                          placeholder="notes_list"
                          className="h-8 px-2.5 rounded-lg bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                        />
                        <select
                          data-testid={`studio-tool-op-${idx}`}
                          value={tl.op}
                          onChange={(e) => {
                            const nextOp = e.target.value as DeclarativeOp;
                            setTools((prev) =>
                              prev.map((x, i) =>
                                i === idx
                                  ? {
                                      ...x,
                                      op: nextOp,
                                      readOnlyHint:
                                        nextOp === 'http.request' ? x.httpMethod === 'GET' : READ_OPS.has(nextOp),
                                    }
                                  : x,
                              ),
                            );
                          }}
                          className="h-8 px-2 rounded-lg bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                        >
                          {DECLARATIVE_OPS.map((op) => (
                            <option key={op} value={op}>{op}</option>
                          ))}
                        </select>
                        <div className="flex items-center justify-between gap-2">
                          <label className="inline-flex items-center gap-1.5 text-[11px] cursor-pointer">
                            <input
                              type="checkbox"
                              data-testid={`studio-tool-readonly-${idx}`}
                              checked={tl.op === 'http.request' || READ_OPS.has(tl.op) ? tl.readOnlyHint : false}
                              disabled={tl.op !== 'http.request' && !READ_OPS.has(tl.op)}
                              onChange={(e) =>
                                setTools((prev) => prev.map((x, i) => (i === idx ? { ...x, readOnlyHint: e.target.checked } : x)))
                              }
                            />
                            <span>readOnlyHint</span>
                          </label>
                          <button
                            type="button"
                            onClick={() => setTools((prev) => prev.filter((_, i) => i !== idx))}
                            className="p-1 text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                      <input
                        type="text"
                        data-testid={`studio-tool-desc-${idx}`}
                        value={tl.description}
                        onChange={(e) => setTools((prev) => prev.map((x, i) => (i === idx ? { ...x, description: e.target.value } : x)))}
                        placeholder={bi('工具用途描述', 'Tool description', lang)}
                        className="w-full h-8 px-2.5 rounded-lg bg-[var(--rok-bg-card)] text-xs outline-none"
                      />
                      {tl.op === 'http.request' && (
                        <div className="space-y-2">
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                            <select
                              data-testid={`studio-tool-connector-${idx}`}
                              value={tl.useCustomConnector ? '__custom__' : tl.connector}
                              onChange={(e) => {
                                const val = e.target.value;
                                if (val === '__custom__') {
                                  setTools((prev) =>
                                    prev.map((x, i) =>
                                      i === idx ? { ...x, useCustomConnector: true } : x,
                                    ),
                                  );
                                } else {
                                  setTools((prev) =>
                                    prev.map((x, i) =>
                                      i === idx ? { ...x, useCustomConnector: false, connector: val } : x,
                                    ),
                                  );
                                }
                              }}
                              className="h-8 px-2 rounded-lg bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                            >
                              <option value="">{bi('无连接器 (公网 URL)', 'No connector (public URL)', lang)}</option>
                              {connectorOptions.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.id} ({c.name})
                                </option>
                              ))}
                              <option value="__custom__">{bi('自定义连接器 ID…', 'Custom connector ID…', lang)}</option>
                            </select>
                            <select
                              data-testid={`studio-tool-method-${idx}`}
                              value={tl.httpMethod}
                              onChange={(e) => {
                                const nextMethod = e.target.value as HttpMethodOption;
                                setTools((prev) =>
                                  prev.map((x, i) =>
                                    i === idx
                                      ? { ...x, httpMethod: nextMethod, readOnlyHint: nextMethod === 'GET' }
                                      : x,
                                  ),
                                );
                              }}
                              className="h-8 px-2 rounded-lg bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                            >
                              {(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).map((m) => (
                                <option key={m} value={m}>{m}</option>
                              ))}
                            </select>
                            <input
                              type="text"
                              data-testid={`studio-tool-url-${idx}`}
                              value={tl.urlTemplate}
                              onChange={(e) =>
                                setTools((prev) => prev.map((x, i) => (i === idx ? { ...x, urlTemplate: e.target.value } : x)))
                              }
                              placeholder="{{config.baseUrl}}/api/v1/items/{{args.id}}"
                              className="h-8 px-2.5 rounded-lg bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                            />
                          </div>
                          {tl.useCustomConnector && (
                            <input
                              type="text"
                              data-testid={`studio-tool-connector-custom-${idx}`}
                              value={tl.connector}
                              onChange={(e) =>
                                setTools((prev) => prev.map((x, i) => (i === idx ? { ...x, connector: e.target.value } : x)))
                              }
                              placeholder={bi('输入 connector ID (如 my-gitea)', 'Enter connector ID (e.g. my-gitea)', lang)}
                              className="w-full h-8 px-2.5 rounded-lg bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                            />
                          )}
                          <textarea
                            rows={2}
                            data-testid={`studio-tool-body-${idx}`}
                            value={tl.bodyTemplateJson}
                            onChange={(e) =>
                              setTools((prev) => prev.map((x, i) => (i === idx ? { ...x, bodyTemplateJson: e.target.value } : x)))
                            }
                            placeholder={bi('bodyTemplate JSON（可选，如 {"title":"{{args.title}}"}）', 'bodyTemplate JSON (optional, e.g. {"title":"{{args.title}}"})', lang)}
                            className="w-full p-2 rounded-lg bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                          />
                          <textarea
                            rows={2}
                            data-testid={`studio-tool-params-${idx}`}
                            value={tl.parametersJson}
                            onChange={(e) =>
                              setTools((prev) => prev.map((x, i) => (i === idx ? { ...x, parametersJson: e.target.value } : x)))
                            }
                            placeholder='{"type":"object","properties":{}}'
                            className="w-full p-2 rounded-lg bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                          />
                        </div>
                      )}
                      {tl.op.startsWith('state.') && (
                        <div className="grid grid-cols-3 gap-2">
                          <input
                            type="text"
                            value={tl.key}
                            onChange={(e) => setTools((prev) => prev.map((x, i) => (i === idx ? { ...x, key: e.target.value } : x)))}
                            placeholder="key (e.g. notes)"
                            className="h-8 px-2.5 rounded-lg bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                          />
                          <select
                            value={tl.scope}
                            onChange={(e) =>
                              setTools((prev) => prev.map((x, i) => (i === idx ? { ...x, scope: e.target.value as 'agent' | 'user' } : x)))
                            }
                            className="h-8 px-2 rounded-lg bg-[var(--rok-bg-card)] text-xs outline-none"
                          >
                            <option value="agent">scope: agent</option>
                            <option value="user">scope: user</option>
                          </select>
                          {tl.op === 'state.append' && (
                            <input
                              type="number"
                              min={1}
                              max={500}
                              value={tl.maxItems}
                              onChange={(e) => setTools((prev) => prev.map((x, i) => (i === idx ? { ...x, maxItems: e.target.value } : x)))}
                              placeholder="maxItems"
                              className="h-8 px-2.5 rounded-lg bg-[var(--rok-bg-card)] text-xs font-mono outline-none"
                            />
                          )}
                        </div>
                      )}
                      {tl.op === 'schedule.create' && (
                        <label className="inline-flex items-center gap-1.5 text-[11px] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={tl.autoRegisterTrigger}
                            onChange={(e) =>
                              setTools((prev) => prev.map((x, i) => (i === idx ? { ...x, autoRegisterTrigger: e.target.checked } : x)))
                            }
                          />
                          <span>{bi('自动注册定时触发器 (autoRegisterTrigger)', 'Auto-register trigger', lang)}</span>
                        </label>
                      )}
                    </div>
                  ))
                )}

                <div className="pt-2 border-t border-[var(--rok-border-subtle)] space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[var(--rok-text-secondary)]">
                      {bi('UI 动作 (actions[])', 'UI Actions (actions[])', lang)}
                    </span>
                    <button
                      type="button"
                      onClick={handleAddAction}
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" />
                      {bi('添加动作', 'Add Action', lang)}
                    </button>
                  </div>
                  {actions.map((ac, idx) => (
                    <div key={ac.id} className="grid grid-cols-1 sm:grid-cols-4 gap-2 items-center">
                      <input
                        type="text"
                        value={ac.actionId}
                        onChange={(e) => setActions((prev) => prev.map((x, i) => (i === idx ? { ...x, actionId: e.target.value } : x)))}
                        placeholder="open-notes"
                        className="h-8 px-2 rounded-lg bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
                      />
                      <input
                        type="text"
                        value={ac.titleZh}
                        onChange={(e) => setActions((prev) => prev.map((x, i) => (i === idx ? { ...x, titleZh: e.target.value } : x)))}
                        placeholder="中文标题"
                        className="h-8 px-2 rounded-lg bg-[var(--rok-bg-surface-2)] text-xs outline-none"
                      />
                      <label className="inline-flex items-center gap-1.5 text-[11px] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={ac.openPanel}
                          onChange={(e) => setActions((prev) => prev.map((x, i) => (i === idx ? { ...x, openPanel: e.target.checked } : x)))}
                        />
                        <span>openPanel</span>
                      </label>
                      <button
                        type="button"
                        onClick={() => setActions((prev) => prev.filter((_, i) => i !== idx))}
                        className="justify-self-end p-1 text-[var(--rok-text-muted)] hover:text-[var(--rok-danger)] cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {builderTab === 'state-schedules' && (
              <div className="space-y-3">
                <div className="p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 space-y-2">
                  <div className="text-xs font-semibold">{bi('隔离状态存储 (plugin_state)', 'Isolated Storage (plugin_state)', lang)}</div>
                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input type="checkbox" checked={enableStateRead || enableStateWrite} onChange={(e) => setEnableStateRead(e.target.checked)} />
                    <span><code className="font-mono">state:read</code> — {bi('读取当前用户/Bot 命名空间下的 KV 数据', 'Read KV data in user/agent namespace', lang)}</span>
                  </label>
                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input type="checkbox" checked={enableStateWrite} onChange={(e) => setEnableStateWrite(e.target.checked)} />
                    <span><code className="font-mono">state:write</code> — {bi('写入与追加 KV 数据（含配额保护）', 'Write/append KV data (quota-enforced)', lang)}</span>
                  </label>
                </div>

                <div className="p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 space-y-2">
                  <div className="text-xs font-semibold">{bi('插件定时任务 (trigger_type="plugin")', 'Plugin Schedules', lang)}</div>
                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input type="checkbox" checked={enableSchedulesRead || enableSchedulesWrite} onChange={(e) => setEnableSchedulesRead(e.target.checked)} />
                    <span><code className="font-mono">schedules:read</code> — {bi('查询当前插件注册的提醒与周期任务', 'List schedules owned by this plugin', lang)}</span>
                  </label>
                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input type="checkbox" checked={enableSchedulesWrite} onChange={(e) => setEnableSchedulesWrite(e.target.checked)} />
                    <span><code className="font-mono">schedules:write</code> — {bi('创建与取消一次性/Cron 定时任务', 'Create and cancel one-shot or cron schedules', lang)}</span>
                  </label>
                  <div className="flex items-center gap-2 pt-1 flex-wrap">
                    <input
                      type="text"
                      value={defaultCron}
                      onChange={(e) => setDefaultCron(e.target.value)}
                      placeholder="0 9 * * *"
                      className="h-8 px-2.5 rounded-lg bg-[var(--rok-bg-card)] text-xs font-mono outline-none w-40"
                    />
                    <button
                      type="button"
                      onClick={handleAddScheduleHelperTool}
                      className="h-8 px-3 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-xs font-medium cursor-pointer"
                    >
                      {bi('+ 一键生成 schedule_create 工具', '+ Generate schedule_create tool', lang)}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {builderTab === 'permissions' && (
              <div className="space-y-1.5 max-h-[380px] overflow-y-auto pr-1">
                {PERMISSION_META.map((p) => {
                  const active = effectivePermissions.includes(p.id);
                  return (
                    <label
                      key={p.id}
                      className="flex items-start gap-2 p-2 rounded-[10px] bg-[var(--rok-bg-surface-2)]/60 text-xs cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={active}
                        disabled={p.id === 'ui:slots'}
                        onChange={(e) =>
                          setManualPerms((prev) => ({ ...prev, [p.id]: e.target.checked }))
                        }
                        className="mt-0.5"
                      />
                      <div>
                        <code className="font-mono font-semibold">{p.id}</code>
                        <div className="text-[11px] text-[var(--rok-text-muted)]">
                          {bi(p.zh, p.en, lang)}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div>
            <textarea
              data-testid="studio-json-textarea"
              rows={14}
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
              className="w-full p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] text-xs font-mono outline-none"
            />
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="px-3 py-2 rounded-[10px] bg-[var(--rok-danger)]/10 text-xs text-[var(--rok-danger)] font-medium"
          >
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={handleClose}
            className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-xs font-semibold cursor-pointer"
          >
            {bi('取消', 'Cancel', lang)}
          </button>
          <button
            type="submit"
            data-testid="studio-submit-btn"
            disabled={submitting}
            className="h-9 px-5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold disabled:opacity-50 cursor-pointer"
          >
            {submitting ? bi('创建中…', 'Creating…', lang) : bi('创建并安装', 'Create & Install', lang)}
          </button>
        </div>
      </form>
    </Modal>
  );
};
