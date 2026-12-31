import type { ConnectorsManager } from '../../connectors/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { McpStore } from '../../mcp/store.js';
import type { HostDatabase } from '../../storage/db.js';
import { badRequest, forbidden, notFound } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import {
  AGY_REMOTE_MOUNT_PREFIX,
  AGY_REMOTE_PLUGIN_ID,
  discoverAgyLanPorts,
  fetchAgyHealth,
  testAgyPush,
  toggleAgyCaffeinate,
  type AgyRuntimeContext,
} from '../agy-remote.js';
import {
  CODING_WORKBENCH_PLUGIN_ID,
  fetchWorkbenchHealth,
  type CodingWorkbenchRuntimeContext,
} from '../coding-workbench-remote.js';
import { executeDeclarativeHttpHandler } from '../declarative-http.js';
import { executeDeclarativeScheduleHandler } from '../declarative-schedule.js';
import { executeDeclarativeStateHandler } from '../declarative-state.js';
import type { PluginStateStore } from '../state-store.js';
import type { PluginTriggerEngine } from '../triggers.js';
import type { InstalledPluginRecord, PluginActionResult } from '../types.js';
import { safeJsonParse } from './records.js';
import type { FireWebhook } from './webhook.js';

interface ActionHost {
  db: HostDatabase;
  stateStore: PluginStateStore;
  triggers?: PluginTriggerEngine;
  bus?: EventBus;
  mcpStore?: McpStore;
  connectors?: ConnectorsManager;
  fetchImpl: FetchLike;
  agyRuntime?: AgyRuntimeContext;
  workbenchRuntime?: CodingWorkbenchRuntimeContext;
  issueUiTicket(pluginId: string, userId: string): { ticket: string; url: string };
  fireWebhook: FireWebhook;
}

export async function executeAction(
  host: ActionHost,
  plugin: InstalledPluginRecord,
  pluginId: string,
  input: {
    actionId?: string;
    slotId?: string;
    agentId?: string;
    userId?: string;
    payload?: Record<string, unknown>;
  },
): Promise<PluginActionResult> {
  const agentId = input.agentId?.trim() || '';
  const userId = input.userId?.trim() || undefined;
  const payload = input.payload ?? {};
  const machineId = typeof payload.machineId === 'string' && payload.machineId.trim() ? payload.machineId.trim() : null;
  const actionId = input.actionId?.trim() || '';

  if (pluginId === CODING_WORKBENCH_PLUGIN_ID) {
    const callerRole = userId ? (host.db.getUserById(userId)?.role ?? 'member') : 'member';
    if (actionId === 'inspect-status') {
      const health = await fetchWorkbenchHealth(plugin.config, host.workbenchRuntime, userId, machineId, callerRole);
      return {
        ok: health.online,
        toast: health.online
          ? { zh: `编码工作台在线（运行中 ${health.runningCount} / 待审批 ${health.waitingCount}）`, en: `Workbench online (${health.runningCount} running / ${health.waitingCount} waiting)` }
          : { zh: '未检测到在线的编码工作台桌面端', en: 'Coding Workbench desktop is offline' },
        data: health,
      };
    }
    if (actionId === 'test-push') {
      const now = Date.now();
      const targetUsers = userId
        ? [{ id: userId }]
        : (host.db.db.prepare("SELECT id FROM users WHERE role = 'admin'").all() as Array<{ id: string }>);
      for (const u of targetUsers) {
        host.bus?.publishNotification(u.id, {
          id: `wb-test-${uuid()}`,
          type: 'plugin',
          agentId: CODING_WORKBENCH_PLUGIN_ID,
          title: '编码工作台 · 测试通知',
          body: '通知链路正常，点击可直接打开工作台。',
          deepLink: `rokbot://plugins/${CODING_WORKBENCH_PLUGIN_ID}`,
          createdAt: new Date(now).toISOString(),
          read: false,
        });
      }
      return {
        ok: true,
        toast: { zh: '已发送编码工作台测试通知', en: 'Sent test notification for Coding Workbench' },
      };
    }
    const rawPrompt = typeof payload.text === 'string' ? payload.text : typeof payload.prompt === 'string' ? payload.prompt : undefined;
    const entryId = typeof payload.entryId === 'string' && payload.entryId.trim() ? payload.entryId.trim() : null;
    let prompt = rawPrompt;
    let handoffId: string | undefined;
    if (actionId === 'handoff-message' && host.mcpStore && agentId && userId) {
      try {
        const callerRole = host.db.getUserById(userId)?.role ?? 'member';
        const ho = host.mcpStore.buildHandoffFromAgent({
          userId,
          userRole: callerRole,
          agentId,
          entryId,
          text: rawPrompt ?? null,
          targetTool: CODING_WORKBENCH_PLUGIN_ID,
        });
        handoffId = ho.id;
        prompt = ho.mcpPrompt;
      } catch {
        // fall back to raw prompt text
      }
    }
    const ticketRes = host.issueUiTicket(pluginId, userId ?? 'action');
    const qs = new URLSearchParams();
    if (machineId) qs.set('machine', machineId);
    if (handoffId) qs.set('handoffId', handoffId);
    if (prompt && prompt.length <= 1800) qs.set('prompt', prompt);
    const url = `${ticketRes.url}${qs.toString() ? `&${qs.toString()}` : ''}`;
    return {
      ok: true,
      toast: {
        zh: actionId === 'handoff-message' ? (handoffId ? `已带入编码工作台 (${handoffId})` : '已带入编码工作台') : '已在工作区打开编码工作台',
        en: actionId === 'handoff-message' ? (handoffId ? `Sent to Coding Workbench (${handoffId})` : 'Sent to Coding Workbench') : 'Opened Coding Workbench in workspace',
      },
      openPanelUrl: url,
      openWorkbenchTab: {
        tabId: CODING_WORKBENCH_PLUGIN_ID,
        pluginId: CODING_WORKBENCH_PLUGIN_ID,
        ...(machineId ? { machineId } : {}),
        ...(prompt ? { prompt } : {}),
        ...(handoffId ? { handoffId } : {}),
      },
      data: { url, ticket: ticketRes.ticket, ...(handoffId ? { handoffId } : {}) },
    };
  }

  if (pluginId === AGY_REMOTE_PLUGIN_ID) {
    if (actionId === 'open-remote' || !actionId) {
      const ticketRes = host.issueUiTicket(pluginId, userId ?? 'action');
      const conversationId =
        typeof payload.conversationId === 'string' && payload.conversationId.trim()
          ? payload.conversationId.trim()
          : undefined;
      const url = machineId ? `${ticketRes.url}&machine=${encodeURIComponent(machineId)}` : ticketRes.url;
      return {
        ok: true,
        toast: {
          zh: '正在通过 RokBot 通道打开反重力远程…',
          en: 'Opening Antigravity Remote via RokBot tunnel…',
        },
        openPanelUrl: url,
        openWorkbenchTab: {
          tabId: AGY_REMOTE_PLUGIN_ID,
          pluginId: AGY_REMOTE_PLUGIN_ID,
          ...(machineId ? { machineId } : {}),
          ...(conversationId ? { conversationId } : {}),
        },
        data: { url, ticket: ticketRes.ticket },
      };
    }
    if (actionId === 'handoff-message') {
      const rawPrompt = typeof payload.text === 'string' ? payload.text : typeof payload.prompt === 'string' ? payload.prompt : undefined;
      const entryId = typeof payload.entryId === 'string' && payload.entryId.trim() ? payload.entryId.trim() : null;
      let prompt = rawPrompt;
      let handoffId: string | undefined;
      if (host.mcpStore && agentId && userId) {
        try {
          const callerRole = host.db.getUserById(userId)?.role ?? 'member';
          const ho = host.mcpStore.buildHandoffFromAgent({
            userId,
            userRole: callerRole,
            agentId,
            entryId,
            text: rawPrompt ?? null,
            targetTool: AGY_REMOTE_PLUGIN_ID,
          });
          handoffId = ho.id;
          prompt = ho.mcpPrompt;
        } catch {
          // fall back to raw prompt text
        }
      }
      return {
        ok: true,
        toast: {
          zh: handoffId ? `已携带上下文切换到 Antigravity (${handoffId})` : '已切换到 Antigravity 远程',
          en: handoffId ? `Switched to Antigravity with context (${handoffId})` : 'Switched to Antigravity Remote',
        },
        openWorkbenchTab: {
          tabId: AGY_REMOTE_PLUGIN_ID,
          pluginId: AGY_REMOTE_PLUGIN_ID,
          ...(machineId ? { machineId } : {}),
          ...(prompt ? { prompt } : {}),
          ...(handoffId ? { handoffId } : {}),
        },
        ...(handoffId ? { data: { handoffId } } : {}),
      };
    }
    if (actionId === 'toggle-caffeinate' || actionId === 'caffeinate') {
      const callerRole = userId ? (host.db.getUserById(userId)?.role ?? 'member') : 'member';
      const desired = typeof payload.enabled === 'boolean' ? payload.enabled : undefined;
      const caff = await toggleAgyCaffeinate(plugin.config, desired, host.agyRuntime, userId, machineId, callerRole);
      return {
        ok: caff.ok,
        toast: caff.ok
          ? {
              zh: caff.enabled ? 'Mac 防休眠已开启' : 'Mac 防休眠已关闭',
              en: caff.enabled ? 'Mac caffeinate enabled' : 'Mac caffeinate disabled',
            }
          : {
              zh: `操作失败：${caff.error ?? '未连接'}`,
              en: `Failed: ${caff.error ?? 'offline'}`,
            },
        data: caff,
      };
    }
    if (actionId === 'lan.ports' || actionId === 'lan-ports') {
      const callerRole = userId ? (host.db.getUserById(userId)?.role ?? 'member') : 'member';
      const portsRes = await discoverAgyLanPorts(plugin.config, host.agyRuntime, userId, machineId, callerRole);
      return {
        ok: portsRes.ok,
        data: { ports: portsRes.ports },
      };
    }
    if (actionId === 'test-push') {
      const callerRole = userId ? (host.db.getUserById(userId)?.role ?? 'member') : 'member';
      const pushRes = await testAgyPush(plugin.config, host.agyRuntime, userId, machineId, callerRole);
      return {
        ok: pushRes.ok,
        toast: pushRes.ok
          ? { zh: '已发送 agy-remote 测试通知', en: 'Sent agy-remote test notification' }
          : { zh: `发送失败：${pushRes.error ?? '未连接'}`, en: `Failed: ${pushRes.error ?? 'offline'}` },
        data: pushRes,
      };
    }
    const callerRole = userId ? (host.db.getUserById(userId)?.role ?? 'member') : 'member';
    const [health, portsRes] = await Promise.all([
      fetchAgyHealth(plugin.config, host.agyRuntime, userId, machineId, callerRole),
      discoverAgyLanPorts(plugin.config, host.agyRuntime, userId, machineId, callerRole),
    ]);
    const transportLabel =
      health.transport === 'tailcat'
        ? 'Tailcat P2P 直连'
        : health.transport === 'tunnel'
          ? 'RokBot 反向通道'
          : health.transport === 'local-hub'
            ? 'Host 本机自动发现'
            : health.transport === 'legacy-proxy'
              ? '外部代理'
              : '未连接';
    const portLines = portsRes.ports.slice(0, 12).map((p) => {
      const label = p.label || p.command || `:${p.port}`;
      return `- **${label}** (\`:${p.port}\`) — \`${AGY_REMOTE_MOUNT_PREFIX}${p.url}\``;
    });
    const machineLines = (health.machines ?? []).map((m) =>
      `- **${m.label}** (\`${m.machineId}\`, ${m.transport}) — Hub ${m.hubOnline ? `在线 :${m.hubPort ?? '-'}` : '离线'}${m.tailcatLink ? ' · Tailcat 已就绪' : ''}`,
    );
    return {
      ok: health.online,
      toast: health.online
        ? {
            zh: health.hubOnline ? `反重力远程在线 (${transportLabel})` : '托管端在线，等待 Antigravity 启动',
            en: health.hubOnline ? `Antigravity Remote online (${health.transport})` : 'Host ready, waiting for Antigravity',
          }
        : {
            zh: '未检测到在线的反重力托管端或本机 Hub',
            en: 'No Antigravity Remote host or local hub detected',
          },
      widget: {
        type: 'markdown',
        title: { zh: '反重力远程状态与本地端口', en: 'Antigravity Remote Status & Ports' },
        content: [
          `- **连接状态**: ${health.online ? '在线' : '离线'} · **转发模式**: ${transportLabel}`,
          `- **桌面端 Hub**: ${health.hubOnline ? `在线 (PID ${health.hubPid ?? '-'}, 端口 :${health.hubPort ?? '-'})` : '未运行'}`,
          `- **运行中任务**: ${health.runningCount}`,
          `- **Mac 防休眠**: ${health.caffeinate.enabled ? '已开启' : '未开启'}`,
          ...(health.tailcatLink ? [`- **Tailcat 链接**: \`${health.tailcatLink}\``] : []),
          ...(health.error ? [`- **提示**: ${health.error}`] : []),
          ...(machineLines.length > 0 ? ['', '### 已发现的设备', ...machineLines] : []),
          '',
          '### 可通过 RokBot 转发的本地端口',
          ...(portLines.length > 0 ? portLines : ['- 暂无发现的本地开发服务端口']),
        ].join('\n'),
      },
      data: { health, ports: portsRes.ports },
    };
  }

  if (pluginId === 'markdown-exporter') {
    const exportAgentId = input.agentId?.trim() || '';
    if (!exportAgentId) {
      throw badRequest('agentId is required for markdown-exporter');
    }
    const agent = host.db.getAgentRecord(exportAgentId);
    if (!agent) {
      throw notFound(`agent not found: ${exportAgentId}`);
    }
    if (userId && agent.ownerUserId !== userId) {
      throw forbidden('access denied to target agent');
    }
    const botName = agent.name;
    const includeTimestamps = plugin.config.includeTimestamps !== false;
    const includeToolCalls = plugin.config.includeToolCalls !== false;
    const rows = host.db.db
      .prepare('SELECT kind, timestamp_ms, payload_json FROM transcript_entries WHERE agent_id = ? ORDER BY seq ASC')
      .all(exportAgentId) as { kind: string; timestamp_ms: number; payload_json: string }[];

    const lines: string[] = [
      `# ${botName} Conversation Export`,
      '',
      `- Agent ID: \`${exportAgentId}\``,
      `- Entries: ${rows.length}`,
      `- Exported: ${new Date().toISOString()}`,
      '',
    ];

    let exportedCount = 0;
    for (const r of rows) {
      const entry = safeJsonParse<Record<string, unknown>>(r.payload_json, {});
      const kind = r.kind || String(entry.kind ?? '');
      if (!includeToolCalls && (kind === 'tool-call' || kind === 'tool-use' || kind === 'tool-result')) {
        continue;
      }
      const tsPrefix = includeTimestamps ? `[${new Date(r.timestamp_ms).toISOString()}] ` : '';
      const text =
        typeof entry.text === 'string'
          ? entry.text
          : typeof entry.content === 'string'
            ? entry.content
            : typeof entry.toolName === 'string'
              ? `Tool \`${entry.toolName}\``
              : JSON.stringify(entry);
      const roleLabel =
        kind === 'user-message' || kind === 'user'
          ? 'User'
          : kind === 'assistant-message' || kind === 'assistant'
            ? botName
            : kind || 'Event';
      lines.push(`### ${tsPrefix}${roleLabel}`, '', text, '');
      exportedCount += 1;
    }
    if (exportedCount === 0) {
      lines.push('_No messages recorded yet._');
    }

    const markdown = lines.join('\n');
    const fileName = `${exportAgentId.replace(/[^a-zA-Z0-9_-]/g, '_')}-transcript.md`;
    return {
      ok: true,
      toast: { zh: 'Markdown 对话导出已生成', en: 'Markdown transcript export ready' },
      widget: {
        type: 'markdown',
        title: { zh: `${botName} 导出预览`, en: `${botName} Export` },
        content: markdown,
      },
      data: { agentId: exportAgentId, fileName, messageCount: exportedCount, markdown },
    };
  }

  if (pluginId === 'webhook-automator') {
    if (actionId === 'fire-webhook' || payload.url || payload.webhookId) {
      const result = await host.fireWebhook(plugin, agentId, payload, userId);
      return {
        ok: result.ok,
        toast: result.ok
          ? { zh: 'Webhook 已触发', en: 'Webhook dispatched' }
          : { zh: `Webhook 触发失败: ${result.error ?? 'error'}`, en: `Webhook failed: ${result.error ?? 'error'}` },
        widget: {
          type: 'kv_list',
          title: { zh: 'Webhook 执行结果', en: 'Webhook Dispatch' },
          items: [
            { key: { zh: '状态', en: 'Status' }, value: result.ok ? `OK (${result.statusCode ?? 200})` : `Error: ${result.error}` },
            { key: { zh: '目标地址', en: 'Target' }, value: result.targetUrl ?? '(none)' },
            { key: { zh: '事件', en: 'Event' }, value: result.event },
          ],
        },
        data: result,
      };
    }
    const caller = input.userId ? host.db.getUserById(input.userId) : undefined;
    const isAdmin = caller?.role === 'admin' || !input.userId;
    const hooks = isAdmin
      ? (host.db.db
          .prepare('SELECT id, name, target_url FROM webhooks WHERE enabled = 1 ORDER BY created_at_ms DESC')
          .all() as { id: string; name: string; target_url: string }[])
      : (host.db.db
          .prepare(
            `SELECT w.id, w.name, w.target_url
             FROM webhooks w
             JOIN agents a ON a.id = w.agent_id
             WHERE w.enabled = 1 AND a.owner_user_id = ?
             ORDER BY w.created_at_ms DESC`,
          )
          .all(input.userId!) as { id: string; name: string; target_url: string }[]);
    return {
      ok: true,
      widget: {
        type: 'form',
        title: { zh: '触发 Webhook', en: 'Trigger Webhook' },
        actionId: 'fire-webhook',
        submitLabel: { zh: '发送事件', en: 'Dispatch' },
        fields: [
          ...(hooks.length > 0
            ? [
                {
                  key: 'webhookId',
                  label: { zh: '已保存 Webhook', en: 'Saved Webhook' },
                  type: 'select' as const,
                  options: hooks.map((h) => h.id),
                  defaultValue: hooks[0]!.id,
                },
              ]
            : []),
          {
            key: 'url',
            label: { zh: '目标 URL', en: 'Target URL' },
            type: 'string' as const,
            defaultValue: plugin.config.webhookUrl ?? '',
            placeholder: 'https://example.com/webhook',
          },
          {
            key: 'event',
            label: { zh: '事件名称', en: 'Event Name' },
            type: 'string' as const,
            defaultValue: 'chat.manual_trigger',
          },
        ],
      },
    };
  }

  // Declarative manifest actions (Phase 1C: state.* or openPanel)
  const declaredAction = actionId
    ? (plugin.manifest?.actions ?? []).find((a) => a.id === actionId)
    : undefined;
  if (declaredAction) {
    const hasPanelUrl = Boolean(
      plugin.manifest?.ui?.panelHtml || plugin.manifest?.ui?.entry,
    );
    if (declaredAction.handler) {
      const h = declaredAction.handler;
      if (h.op === 'http.request') {
        const httpRes = await executeDeclarativeHttpHandler({
          db: host.db,
          connectors: host.connectors,
          fetchImpl: host.fetchImpl,
          plugin,
          handler: h,
          args: payload,
          userId,
        });
        return {
          ok: !httpRes.isError,
          ...(declaredAction.openPanel && hasPanelUrl
            ? { openPanelUrl: `/plugin-ui/${encodeURIComponent(pluginId)}/` }
            : {}),
          data: httpRes.output,
        };
      }
      const res =
        h.op.startsWith('schedule.')
          ? executeDeclarativeScheduleHandler({
              db: host.db,
              triggers: host.triggers,
              plugin,
              handler: h as Parameters<typeof executeDeclarativeScheduleHandler>[0]['handler'],
              args: payload,
              userId,
              agentId,
            })
          : executeDeclarativeStateHandler({
              db: host.db,
              stateStore: host.stateStore,
              plugin,
              handler: h as Parameters<typeof executeDeclarativeStateHandler>[0]['handler'],
              args: payload,
              userId,
              agentId,
            });
      return {
        ok: !res.isError,
        ...(res.code ? { code: res.code } : {}),
        ...(declaredAction.openPanel && hasPanelUrl
          ? { openPanelUrl: `/plugin-ui/${encodeURIComponent(pluginId)}/` }
          : {}),
        data: res.output,
      };
    }
    if (declaredAction.openPanel && hasPanelUrl) {
      return {
        ok: true,
        openPanelUrl: `/plugin-ui/${encodeURIComponent(pluginId)}/`,
        data: { pluginId, actionId, agentId },
      };
    }
  }

  // Custom / generic plugin action fallback
  const slotMatch = (plugin.manifest?.ui?.slots ?? []).find(
    (s) => (input.slotId && s.id === input.slotId) || (actionId && s.actionId === actionId),
  );
  const hasPanel = Boolean(plugin.manifest?.ui?.panelHtml || plugin.manifest?.ui?.entry);
  if (!slotMatch?.widget && !hasPanel) {
    return {
      ok: false,
      code: 'PLUGIN_ACTION_UNHANDLED',
      toast: {
        zh: `${plugin.nameI18n.zh} 动作暂无可用处理器`,
        en: `No handler available for ${plugin.nameI18n.en} action`,
      },
      data: {
        pluginId,
        actionId: actionId || slotMatch?.actionId || 'default',
        agentId,
        payload,
      },
    };
  }
  return {
    ok: true,
    toast: {
      zh: `${plugin.nameI18n.zh} 动作已执行`,
      en: `${plugin.nameI18n.en} action executed`,
    },
    ...(slotMatch?.widget ? { widget: slotMatch.widget } : {}),
    ...(hasPanel ? { openPanelUrl: `/plugin-ui/${encodeURIComponent(pluginId)}/` } : {}),
    data: {
      pluginId,
      actionId: actionId || slotMatch?.actionId || 'default',
      agentId,
      payload,
    },
  };
}
