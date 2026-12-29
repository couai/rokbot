import type { ToolExecutionResult } from '../../kernel/tools/result.js';
import type { HostDatabase } from '../../storage/db.js';
import {
  AGY_REMOTE_MOUNT_PREFIX,
  AGY_REMOTE_PLUGIN_ID,
  resolveAgyTarget,
  testAgyPush,
  toggleAgyCaffeinate,
  type AgyRuntimeContext,
} from '../agy-remote.js';
import {
  cancelAgyTask,
  createAgyTask,
  getAgyConversationDetail,
  listAgyConversations,
  listAgyProjects,
  respondAgyInteraction,
  sendAgyMessage,
  updateAgyConversation,
  type AgyImageMediaInput,
} from '../agy-remote-client.js';
import type { PluginTriggerEngine } from '../triggers.js';
import type { InstalledPluginRecord } from '../types.js';

export interface AgyTaskEvent {
  kind: 'started' | 'watched' | 'cancelled';
  conversationId: string;
  agentId?: string;
  ownerUserId: string;
  title?: string;
}

interface AgyToolHost {
  db: HostDatabase;
  getTriggers(): PluginTriggerEngine | undefined;
  loadImages(images: unknown): Promise<AgyImageMediaInput[]>;
  getRuntime(): AgyRuntimeContext | undefined;
  updateConfig(pluginId: string, patch: Record<string, unknown>): InstalledPluginRecord;
  redactPluginConfig(config: Record<string, unknown>): Record<string, unknown>;
  onAgyTaskEvent?: (ev: AgyTaskEvent) => void;
}

export async function executeAgyExtendedTool(
  host: AgyToolHost,
  plugin: InstalledPluginRecord,
  agentId: string,
  userId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  try {
    const cfg = plugin.config;
    const defaultProjectId = typeof cfg.defaultProjectId === 'string' && cfg.defaultProjectId.trim()
      ? cfg.defaultProjectId.trim()
      : undefined;

    if (toolName === 'plugin_agy_remote_watch') {
      const triggers = host.getTriggers();
      if (!triggers) return { output: { ok: false, error: 'Trigger engine unavailable' }, isError: true };
      const trigger = triggers.createTrigger(
        {
          name: typeof args.name === 'string' ? args.name : undefined,
          pluginId: AGY_REMOTE_PLUGIN_ID,
          conversationId: typeof args.conversationId === 'string' ? args.conversationId : undefined,
          projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
          projectName: typeof args.projectName === 'string' ? args.projectName : undefined,
          titleContains: typeof args.titleContains === 'string' ? args.titleContains : undefined,
          agentId: typeof args.agentId === 'string' ? args.agentId : undefined,
          agentName: typeof args.agentName === 'string' ? args.agentName : undefined,
          events: Array.isArray(args.events) ? (args.events as string[]) : ['task_done'],
          oneShot: typeof args.oneShot === 'boolean' ? args.oneShot : Boolean(args.conversationId),
          action: typeof args.mode === 'string' ? args.mode : 'wake',
          minElapsedSec: typeof args.minElapsedSec === 'number' ? args.minElapsedSec : undefined,
          promptTemplate: typeof args.promptTemplate === 'string' ? args.promptTemplate : undefined,
        },
        { userId, createdByAgentId: agentId },
      );
      if (trigger.conversationId) {
        host.onAgyTaskEvent?.({
          kind: 'watched',
          conversationId: trigger.conversationId,
          agentId: trigger.agentId,
          ownerUserId: userId,
          title: trigger.name,
        });
      }
      return { output: { ok: true, trigger } };
    }

    if (toolName === 'plugin_agy_remote_triggers') {
      const triggers = host.getTriggers();
      if (!triggers) return { output: { ok: false, error: 'Trigger engine unavailable' }, isError: true };
      const act = String(args.action ?? '').trim();
      if (act === 'list') return { output: { ok: true, triggers: triggers.listTriggers({ pluginId: AGY_REMOTE_PLUGIN_ID, userId }) } };
      if (act === 'delete') return { output: triggers.deleteTrigger(String(args.triggerId ?? ''), { userId }) };
      if (act === 'toggle') {
        const trigger = triggers.updateTrigger(String(args.triggerId ?? ''), { enabled: args.enabled === true }, { userId });
        return { output: { ok: true, trigger } };
      }
      if (act === 'test') return { output: await triggers.testTrigger(String(args.triggerId ?? ''), { userId }) };
      if (act === 'history') return { output: { ok: true, history: triggers.getHistory({ pluginId: AGY_REMOTE_PLUGIN_ID, userId, limit: Number(args.limit ?? 20) }) } };
      if (act === 'list_bots') return { output: { ok: true, bots: triggers.listAvailableBots(userId) } };
      return { output: { ok: false, error: `Unknown triggers action: ${act}` }, isError: true };
    }

    if (toolName === 'plugin_agy_remote_plugin_control') {
      const callerUser = host.db.getUserById(userId);
      const isAdmin = callerUser?.role === 'admin';
      const act = String(args.action ?? '').trim();
      if (act === 'caffeinate') {
        if (!isAdmin) {
          return { output: { ok: false, error: 'admin permission required for host caffeinate control' }, isError: true };
        }
        const desired = typeof args.enabled === 'boolean' ? args.enabled : undefined;
        const res = await toggleAgyCaffeinate(cfg, desired, host.getRuntime(), userId, undefined, isAdmin ? 'admin' : 'member');
        return { output: res, isError: !res.ok };
      }
      if (act === 'get_config') {
        return { output: { ok: true, enabled: plugin.enabled, config: isAdmin ? cfg : host.redactPluginConfig(cfg) } };
      }
      if (act === 'update_config') {
        if (!isAdmin) {
          return { output: { ok: false, error: 'admin permission required to update global agy-remote config' }, isError: true };
        }
        const patch: Record<string, unknown> = {};
        for (const k of ['upstreamUrl', 'defaultProjectId', 'defaultLang', 'forwardNotificationsToRokBot', 'defaultTriggerAgentId', 'triggerMinElapsedSec', 'pollWaitingTasks']) {
          if (args[k] !== undefined) patch[k] = args[k];
        }
        const updated = host.updateConfig(AGY_REMOTE_PLUGIN_ID, patch);
        return { output: { ok: true, config: updated.config } };
      }
      if (act === 'test_push') {
        const res = await testAgyPush(cfg, host.getRuntime(), userId, undefined, isAdmin ? 'admin' : 'member');
        return { output: res, isError: !res.ok };
      }
      return { output: { ok: false, error: `Unknown plugin control action: ${act}` }, isError: true };
    }

    const callerRole = host.db.getUserById(userId)?.role ?? 'member';
    const target = await resolveAgyTarget(cfg, host.getRuntime(), userId, undefined, {
      preferDirectHttp: true,
      userRole: callerRole,
    });
    if (!target || target.kind !== 'http') {
      return { output: { ok: false, error: 'agy-remote HTTP upstream unreachable' }, isError: true };
    }
    const baseUrl = target.url;

    if (toolName === 'plugin_agy_remote_projects') {
      const projects = await listAgyProjects(baseUrl, { mountPrefix: AGY_REMOTE_MOUNT_PREFIX });
      return { output: { ok: true, defaultProjectId: defaultProjectId ?? null, projects } };
    }
    if (toolName === 'plugin_agy_remote_conversations') {
      const conversations = await listAgyConversations(baseUrl, {
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
        projectName: typeof args.projectName === 'string' ? args.projectName : undefined,
        status: typeof args.status === 'string' ? args.status : 'all',
        query: typeof args.query === 'string' ? args.query : '',
        includeArchived: Boolean(args.includeArchived),
        limit: typeof args.limit === 'number' ? args.limit : 20,
        mountPrefix: AGY_REMOTE_MOUNT_PREFIX,
      });
      return { output: { ok: true, count: conversations.length, conversations } };
    }
    if (toolName === 'plugin_agy_remote_read_conversation') {
      const conversation = await getAgyConversationDetail(baseUrl, String(args.conversationId ?? ''), {
        maxMessages: typeof args.maxMessages === 'number' ? args.maxMessages : undefined,
        includeTools: typeof args.includeTools === 'boolean' ? args.includeTools : true,
        maxCharsPerMessage: typeof args.maxCharsPerMessage === 'number' ? args.maxCharsPerMessage : undefined,
        mountPrefix: AGY_REMOTE_MOUNT_PREFIX,
      });
      return { output: { ok: true, conversation } };
    }
    if (toolName === 'plugin_agy_remote_start_task') {
      const loadedImages = await host.loadImages(args.images);
      const created = await createAgyTask(baseUrl, {
        prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
        images: loadedImages.length > 0 ? loadedImages : undefined,
        projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
        projectName: typeof args.projectName === 'string' ? args.projectName : undefined,
        defaultProjectId,
        title: typeof args.title === 'string' ? args.title : undefined,
        model: typeof args.model === 'string' ? args.model : undefined,
        tags: Array.isArray(args.tags) ? (args.tags as string[]) : undefined,
        mountPrefix: AGY_REMOTE_MOUNT_PREFIX,
      });
      let trigger = null;
      const triggers = host.getTriggers();
      if (args.notifyOnDone && triggers) {
        trigger = triggers.createTrigger(
          {
            name: `完成提醒 · ${created.title.slice(0, 40)}`,
            pluginId: AGY_REMOTE_PLUGIN_ID,
            conversationId: created.id,
            projectId: created.projectId || undefined,
            projectName: created.projectName || undefined,
            agentId: typeof args.notifyAgentId === 'string' ? args.notifyAgentId : undefined,
            agentName: typeof args.notifyAgentName === 'string' ? args.notifyAgentName : undefined,
            events: Array.isArray(args.notifyEvents) ? (args.notifyEvents as string[]) : ['task_done'],
            oneShot: true,
            action: 'wake',
            minElapsedSec: 0,
            promptTemplate: typeof args.notifyPrompt === 'string' ? args.notifyPrompt : undefined,
          },
          { userId, createdByAgentId: agentId },
        );
        host.onAgyTaskEvent?.({
          kind: 'started',
          conversationId: created.id,
          agentId: trigger.agentId,
          ownerUserId: userId,
          title: created.title,
        });
      }
      return { output: { ...created, trigger } };
    }
    if (toolName === 'plugin_agy_remote_send_message') {
      const loadedImages = await host.loadImages(args.images);
      const sent = await sendAgyMessage(baseUrl, {
        conversationId: String(args.conversationId ?? ''),
        prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
        images: loadedImages.length > 0 ? loadedImages : undefined,
        mountPrefix: AGY_REMOTE_MOUNT_PREFIX,
      });
      let trigger = null;
      const triggers = host.getTriggers();
      if (args.notifyOnDone && triggers) {
        trigger = triggers.createTrigger(
          {
            name: `跟进提醒 · ${sent.conversationId.slice(0, 8)}`,
            pluginId: AGY_REMOTE_PLUGIN_ID,
            conversationId: sent.conversationId,
            agentId: typeof args.notifyAgentId === 'string' ? args.notifyAgentId : undefined,
            agentName: typeof args.notifyAgentName === 'string' ? args.notifyAgentName : undefined,
            events: Array.isArray(args.notifyEvents) ? (args.notifyEvents as string[]) : ['task_done'],
            oneShot: true,
            action: 'wake',
            minElapsedSec: 0,
            promptTemplate: typeof args.notifyPrompt === 'string' ? args.notifyPrompt : undefined,
          },
          { userId, createdByAgentId: agentId },
        );
        host.onAgyTaskEvent?.({
          kind: 'started',
          conversationId: sent.conversationId,
          agentId: trigger.agentId,
          ownerUserId: userId,
        });
      }
      return { output: { ...sent, trigger } };
    }
    if (toolName === 'plugin_agy_remote_cancel_task') {
      const convId = String(args.conversationId ?? '');
      const result = await cancelAgyTask(baseUrl, {
        conversationId: convId,
        killBackgroundTasks: typeof args.killBackgroundTasks === 'boolean' ? args.killBackgroundTasks : true,
        force: Boolean(args.force),
      });
      host.onAgyTaskEvent?.({
        kind: 'cancelled',
        conversationId: convId,
        ownerUserId: userId,
      });
      return { output: result };
    }
    if (toolName === 'plugin_agy_remote_respond_interaction') {
      return {
        output: await respondAgyInteraction(baseUrl, {
          conversationId: String(args.conversationId ?? ''),
          trajectoryId: typeof args.trajectoryId === 'string' ? args.trajectoryId : undefined,
          stepIndex: typeof args.stepIndex === 'number' ? args.stepIndex : undefined,
          kind: args.kind === 'ask_question' ? 'ask_question' : 'permission',
          allow: typeof args.allow === 'boolean' ? args.allow : true,
          scope: typeof args.scope === 'string' ? args.scope : undefined,
          denyReason: typeof args.denyReason === 'string' ? args.denyReason : undefined,
          responses: Array.isArray(args.responses) ? args.responses : undefined,
          cancelled: Boolean(args.cancelled),
        }),
      };
    }
    if (toolName === 'plugin_agy_remote_update_conversation') {
      return {
        output: await updateAgyConversation(baseUrl, {
          conversationId: String(args.conversationId ?? ''),
          title: typeof args.title === 'string' ? args.title : undefined,
          pinned: typeof args.pinned === 'boolean' ? args.pinned : undefined,
          starred: typeof args.starred === 'boolean' ? args.starred : undefined,
          archived: typeof args.archived === 'boolean' ? args.archived : undefined,
          tags: Array.isArray(args.tags) ? (args.tags as string[]) : undefined,
        }),
      };
    }
    return { output: { ok: false, error: `Unknown agy-remote tool: ${toolName}` }, isError: true };
  } catch (err) {
    return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
  }
}
