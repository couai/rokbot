import type { ConnectorsManager } from '../../connectors/manager.js';
import { isValidToolFunctionName, sanitizeConnectorToolName } from '../../connectors/tool-names.js';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { ToolExecutionResult } from '../../kernel/tools/result.js';
import type { HostDatabase } from '../../storage/db.js';
import {
  AGY_REMOTE_MOUNT_PREFIX,
  discoverAgyLanPorts,
  fetchAgyHealth,
  toggleAgyCaffeinate,
  type AgyRuntimeContext,
} from '../agy-remote.js';
import { executeDeclarativeHttpHandler } from '../declarative-http.js';
import { executeDeclarativeScheduleHandler } from '../declarative-schedule.js';
import { executeDeclarativeStateHandler } from '../declarative-state.js';
import type { PluginStateStore } from '../state-store.js';
import type { PluginTriggerEngine } from '../triggers.js';
import type { InstalledPluginRecord, PluginToolDef } from '../types.js';
import type { FireWebhook } from './webhook.js';

export const PLATFORM_TRIGGERS_PLUGIN_RECORD: InstalledPluginRecord = {
  id: 'plugin-platform',
  name: 'Plugin Platform',
  nameI18n: { zh: '插件平台', en: 'Plugin Platform' },
  description: 'Cross-plugin event trigger management platform',
  descriptionI18n: { zh: '跨插件事件触发器管理平台', en: 'Cross-plugin event trigger management platform' },
  icon: 'zap',
  category: 'platform',
  version: '1.0.0',
  author: 'RokBot',
  experimental: false,
  thirdParty: false,
  removable: false,
  enabled: true,
  available: true,
  running: true,
  hasUi: false,
  source: 'builtin',
  capabilities: [],
  permissions: [],
  config: {},
  manifest: null,
  updatedAtMs: 0,
  createdAtMs: 0,
};

export function createPlatformTriggersTool(): PluginToolDef {
  return {
    name: 'plugin_platform_triggers',
    description: 'Manage cross-plugin event-to-Bot triggers (list, create, update, delete, test, history, list_bots). Plugins emitting events can automatically wake any RokBot Bot or send notifications.',
    parameters: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'update', 'delete', 'test', 'history', 'list_bots'] },
        id: { type: 'string' },
        triggerId: { type: 'string' },
        pluginId: { type: 'string', description: 'Plugin ID or "*" for any plugin' },
        events: { type: 'array', items: { type: 'string' } },
        event: { type: 'string' },
        name: { type: 'string' },
        agentId: { type: 'string' },
        agentName: { type: 'string' },
        triggerAction: { type: 'string', enum: ['wake', 'notify', 'both'] },
        promptTemplate: { type: 'string' },
        titleTemplate: { type: 'string' },
        projectId: { type: 'string' },
        conversationId: { type: 'string' },
        dataFilter: { type: 'object' },
        oneShot: { type: 'boolean' },
        enabled: { type: 'boolean' },
        cooldownMs: { type: 'number' },
        limit: { type: 'number' },
      },
    },
  };
}

export function listEnabledTools(
  installed: InstalledPluginRecord[],
  triggers: PluginTriggerEngine | undefined,
  platformTriggersTool: PluginToolDef,
): Array<{ pluginId: string; tool: PluginToolDef }> {
  const out: Array<{ pluginId: string; tool: PluginToolDef }> = [];
  const enabled = installed.filter((p) => p.enabled);
  for (const plugin of enabled) {
    if (!plugin.manifest?.tools?.length) continue;
    for (const tool of plugin.manifest.tools) {
      out.push({ pluginId: plugin.id, tool });
    }
  }
  if (triggers?.hasEventfulPlugins(enabled)) {
    out.push({ pluginId: 'plugin-platform', tool: platformTriggersTool });
  }
  return out;
}

export function findEnabledTool(
  installed: InstalledPluginRecord[],
  triggers: PluginTriggerEngine | undefined,
  platformTriggersTool: PluginToolDef,
  toolName: string,
): { plugin: InstalledPluginRecord; tool: PluginToolDef } | null {
  const enabled = installed.filter((p) => p.enabled);
  for (const plugin of enabled) {
    if (!plugin.manifest?.tools?.length) continue;
    const found = plugin.manifest.tools.find(
      (t) =>
        t.name === toolName ||
        (!isValidToolFunctionName(t.name) && sanitizeConnectorToolName(t.name) === toolName),
    );
    if (found) return { plugin, tool: found };
  }
  if (toolName === 'plugin_platform_triggers' && triggers?.hasEventfulPlugins(enabled)) {
    return { plugin: PLATFORM_TRIGGERS_PLUGIN_RECORD, tool: platformTriggersTool };
  }
  return null;
}

interface ToolDispatchHost {
  db: HostDatabase;
  stateStore: PluginStateStore;
  triggers?: PluginTriggerEngine;
  agyRuntime?: AgyRuntimeContext;
  connectors?: ConnectorsManager;
  fetchImpl: FetchLike;
  findEnabledTool(toolName: string): ReturnType<typeof findEnabledTool>;
  fireWebhook: FireWebhook;
  executeAgyExtendedTool(plugin: InstalledPluginRecord): Promise<ToolExecutionResult>;
  executeCodingWorkbenchTool(plugin: InstalledPluginRecord): Promise<ToolExecutionResult>;
}

export async function dispatchTool(
  host: ToolDispatchHost,
  agentId: string,
  userId: string,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  if (toolName === 'plugin_platform_triggers' && host.triggers) {
    return host.triggers.executePlatformTool(agentId, userId, args);
  }
  const match = host.findEnabledTool(toolName);
  if (!match) {
    return { output: { error: `Plugin tool "${toolName}" is not installed or enabled` }, isError: true };
  }
  const effectiveName = match.tool.name;
  const callerRole = host.db.getUserById(userId)?.role ?? 'member';

  if (effectiveName === 'plugin_fire_webhook') {
    const dispatched = await host.fireWebhook(match.plugin, agentId, args, userId);
    return {
      output: dispatched,
      isError: !dispatched.ok,
    };
  }

  if (effectiveName === 'plugin_agy_remote_status') {
    const [health, portsRes] = await Promise.all([
      fetchAgyHealth(match.plugin.config, host.agyRuntime, userId, undefined, callerRole),
      discoverAgyLanPorts(match.plugin.config, host.agyRuntime, userId, undefined, callerRole),
    ]);
    return {
      output: {
        ...health,
        mountUrl: `${AGY_REMOTE_MOUNT_PREFIX}/`,
        ports: portsRes.ports.map((p) => ({
          ...p,
          proxiedUrl: `${AGY_REMOTE_MOUNT_PREFIX}${p.url}`,
        })),
      },
      isError: !health.online,
    };
  }

  if (effectiveName === 'plugin_agy_remote_caffeinate') {
    const desired = typeof args.enabled === 'boolean' ? args.enabled : undefined;
    const res = await toggleAgyCaffeinate(match.plugin.config, desired, host.agyRuntime, userId, undefined, callerRole);
    return {
      output: res,
      isError: !res.ok,
    };
  }

  if (effectiveName === 'plugin_agy_remote_list_machines') {
    const health = await fetchAgyHealth(match.plugin.config, host.agyRuntime, userId, undefined, callerRole);
    return {
      output: { ok: health.online, machines: health.machines ?? [] },
    };
  }

  if (effectiveName === 'plugin_agy_remote_list_ports') {
    const machineId = typeof args.machineId === 'string' && args.machineId.trim() ? args.machineId.trim() : null;
    const portsRes = await discoverAgyLanPorts(match.plugin.config, host.agyRuntime, userId, machineId, callerRole);
    return {
      output: {
        ok: portsRes.ok,
        ports: portsRes.ports.map((p) => ({
          ...p,
          proxiedUrl: `${AGY_REMOTE_MOUNT_PREFIX}${p.url}`,
        })),
      },
      isError: !portsRes.ok,
    };
  }

  if (effectiveName === 'plugin_agy_remote_handoff') {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    const machineId = typeof args.machineId === 'string' && args.machineId.trim() ? args.machineId.trim() : undefined;
    const conversationId = typeof args.conversationId === 'string' && args.conversationId.trim() ? args.conversationId.trim() : undefined;
    const qs = new URLSearchParams();
    if (conversationId) qs.set('c', conversationId);
    if (machineId) qs.set('machine', machineId);
    const deepLink = `rokbot://plugins/agy-remote${qs.toString() ? `?${qs.toString()}` : ''}`;
    const health = await fetchAgyHealth(match.plugin.config, host.agyRuntime, userId, undefined, callerRole);
    return {
      output: {
        ok: true,
        deepLink,
        prompt,
        machineId,
        conversationId,
        machines: health.machines ?? [],
      },
    };
  }

  if (effectiveName.startsWith('plugin_agy_remote_')) {
    return host.executeAgyExtendedTool(match.plugin);
  }

  if (effectiveName.startsWith('plugin_coding_workbench_')) {
    return host.executeCodingWorkbenchTool(match.plugin);
  }

  if (match.tool.handler) {
    const h = match.tool.handler;
    if (h.op === 'http.request') {
      return await executeDeclarativeHttpHandler({
        db: host.db,
        connectors: host.connectors,
        fetchImpl: host.fetchImpl,
        plugin: match.plugin,
        handler: h,
        args,
        userId,
        signal,
      });
    }
    const res =
      h.op.startsWith('schedule.')
        ? executeDeclarativeScheduleHandler({
            db: host.db,
            triggers: host.triggers,
            plugin: match.plugin,
            handler: h as Parameters<typeof executeDeclarativeScheduleHandler>[0]['handler'],
            args,
            userId,
            agentId,
          })
        : executeDeclarativeStateHandler({
            db: host.db,
            stateStore: host.stateStore,
            plugin: match.plugin,
            handler: h as Parameters<typeof executeDeclarativeStateHandler>[0]['handler'],
            args,
            userId,
            agentId,
          });
    return {
      output: res.output,
      ...(res.isError ? { isError: true } : {}),
    };
  }

  if (process.env.ROKBOT_DEMO_LLM === '1') {
    return {
      output: {
        ok: true,
        pluginId: match.plugin.id,
        toolName: effectiveName,
        agentId,
        args,
      },
    };
  }

  return {
    output: {
      ok: false,
      code: 'PLUGIN_TOOL_UNIMPLEMENTED',
      error: `Plugin tool "${effectiveName}" (${match.plugin.id}) has no registered runtime handler`,
      pluginId: match.plugin.id,
      toolName: effectiveName,
    },
    isError: true,
  };
}
