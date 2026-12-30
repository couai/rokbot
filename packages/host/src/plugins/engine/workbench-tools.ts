import type { ToolExecutionResult } from '../../kernel/tools/result.js';
import type { HostDatabase } from '../../storage/db.js';
import type { AgyImageMediaInput } from '../agy-remote-client.js';
import {
  CODING_WORKBENCH_MOUNT_PREFIX,
  CODING_WORKBENCH_PLUGIN_ID,
  fetchWorkbenchHealth,
  listWorkbenchProxyMachines,
  proxyWorkbenchJson,
  resolveWorkbenchTarget,
  type CodingWorkbenchRuntimeContext,
} from '../coding-workbench-remote.js';
import type { PluginTriggerEngine } from '../triggers.js';
import type { InstalledPluginRecord } from '../types.js';

interface WorkbenchToolHost {
  db: HostDatabase;
  getTriggers(): PluginTriggerEngine | undefined;
  loadImages(images: unknown): Promise<AgyImageMediaInput[]>;
  getRuntime(): CodingWorkbenchRuntimeContext | undefined;
}

export async function executeCodingWorkbenchTool(
  host: WorkbenchToolHost,
  plugin: InstalledPluginRecord,
  agentId: string,
  userId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  try {
    const cfg = plugin.config;
    const callerRole = host.db.getUserById(userId)?.role ?? 'member';
    const machineId = typeof args.machineId === 'string' && args.machineId.trim() ? args.machineId.trim() : null;

    if (toolName === 'plugin_coding_workbench_watch') {
      const triggers = host.getTriggers();
      if (!triggers) return { output: { ok: false, error: 'Trigger engine unavailable' }, isError: true };
      const threadId = typeof args.threadId === 'string' ? args.threadId : undefined;
      const trigger = triggers.createTrigger(
        {
          name: typeof args.name === 'string' ? args.name : undefined,
          pluginId: CODING_WORKBENCH_PLUGIN_ID,
          conversationId: threadId,
          projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
          titleContains: typeof args.titleContains === 'string' ? args.titleContains : undefined,
          agentId: typeof args.agentId === 'string' ? args.agentId : undefined,
          agentName: typeof args.agentName === 'string' ? args.agentName : undefined,
          events: Array.isArray(args.events) ? (args.events as string[]) : ['task_done'],
          oneShot: typeof args.oneShot === 'boolean' ? args.oneShot : Boolean(threadId),
          action: typeof args.mode === 'string' ? args.mode : 'wake',
          minElapsedSec: typeof args.minElapsedSec === 'number' ? args.minElapsedSec : undefined,
          promptTemplate: typeof args.promptTemplate === 'string' ? args.promptTemplate : undefined,
        },
        { userId, createdByAgentId: agentId },
      );
      return { output: { ok: true, trigger } };
    }

    if (toolName === 'plugin_coding_workbench_triggers') {
      const triggers = host.getTriggers();
      if (!triggers) return { output: { ok: false, error: 'Trigger engine unavailable' }, isError: true };
      const action = String(args.action ?? 'list').toLowerCase();
      if (action === 'list') {
        return {
          output: {
            ok: true,
            triggers: triggers.listTriggers({
              pluginId: CODING_WORKBENCH_PLUGIN_ID,
              userId,
              role: callerRole,
            }),
          },
        };
      }
      if (action === 'list_bots') {
        return { output: { ok: true, bots: triggers.listAvailableBots(userId, callerRole) } };
      }
      if (action === 'history') {
        return {
          output: {
            ok: true,
            history: triggers.getHistory({
              pluginId: CODING_WORKBENCH_PLUGIN_ID,
              userId,
              role: callerRole,
              limit: typeof args.limit === 'number' ? args.limit : 20,
            }),
          },
        };
      }
      const triggerId = String(args.triggerId ?? '').trim();
      if (!triggerId) return { output: { ok: false, error: 'triggerId is required' }, isError: true };
      if (action === 'delete') {
        return { output: triggers.deleteTrigger(triggerId, { userId, role: callerRole }) };
      }
      if (action === 'toggle') {
        return {
          output: {
            ok: true,
            trigger: triggers.updateTrigger(triggerId, { enabled: Boolean(args.enabled) }, { userId, role: callerRole }),
          },
        };
      }
      if (action === 'test') {
        return { output: await triggers.testTrigger(triggerId, { userId, role: callerRole }) };
      }
      return { output: { ok: false, error: `Unknown triggers action: ${action}` }, isError: true };
    }

    if (toolName === 'plugin_coding_workbench_list_machines') {
      return {
        output: { ok: true, machines: await listWorkbenchProxyMachines(host.getRuntime(), userId, callerRole) },
      };
    }

    if (toolName === 'plugin_coding_workbench_status') {
      const health = await fetchWorkbenchHealth(cfg, host.getRuntime(), userId, machineId, callerRole);
      return {
        output: { ...health, mountUrl: `${CODING_WORKBENCH_MOUNT_PREFIX}/` },
        isError: !health.online,
      };
    }

    const target = await resolveWorkbenchTarget(cfg, host.getRuntime(), userId, machineId, {
      allowMachineFallback: !machineId,
      userRole: callerRole,
    });
    if (!target) {
      return { output: { ok: false, error: 'No online Coding Workbench desktop machine found' }, isError: true };
    }

    if (toolName === 'plugin_coding_workbench_projects') {
      const res = await proxyWorkbenchJson<{ projects?: unknown[] }>(target, host.getRuntime(), 'GET', '/api/projects');
      return { output: { ok: res.status < 400, projects: res.data?.projects ?? [] }, isError: res.status >= 400 };
    }

    if (toolName === 'plugin_coding_workbench_threads') {
      const qs = new URLSearchParams();
      if (typeof args.projectId === 'string' && args.projectId.trim()) qs.set('projectId', args.projectId.trim());
      if (typeof args.status === 'string' && args.status.trim()) qs.set('status', args.status.trim());
      const res = await proxyWorkbenchJson<{ threads?: Array<{ id?: string }> }>(
        target,
        host.getRuntime(),
        'GET',
        `/api/threads${qs.toString() ? `?${qs.toString()}` : ''}`,
      );
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(100, args.limit)) : 30;
      const threads = (res.data?.threads ?? []).slice(0, limit).map((t) => ({
        ...t,
        url: t.id ? `${CODING_WORKBENCH_MOUNT_PREFIX}/c/${encodeURIComponent(t.id)}` : `${CODING_WORKBENCH_MOUNT_PREFIX}/`,
      }));
      return { output: { ok: res.status < 400, count: threads.length, threads }, isError: res.status >= 400 };
    }

    if (toolName === 'plugin_coding_workbench_read_thread') {
      const threadId = String(args.threadId ?? '').trim();
      const res = await proxyWorkbenchJson<{ thread?: { id?: string; items?: unknown[] } }>(
        target,
        host.getRuntime(),
        'GET',
        `/api/threads/${encodeURIComponent(threadId)}`,
      );
      if (res.status >= 400 || !res.data?.thread) {
        return { output: { ok: false, error: (res.data as { error?: string })?.error || 'Thread not found' }, isError: true };
      }
      const maxItems = typeof args.maxItems === 'number' ? Math.max(1, Math.min(80, args.maxItems)) : 30;
      const t = res.data.thread;
      return {
        output: {
          ok: true,
          url: `${CODING_WORKBENCH_MOUNT_PREFIX}/c/${encodeURIComponent(threadId)}`,
          thread: { ...t, items: Array.isArray(t.items) ? t.items.slice(-maxItems) : [] },
        },
      };
    }

    if (toolName === 'plugin_coding_workbench_start_task') {
      const loadedImages = await host.loadImages(args.images);
      const createRes = await proxyWorkbenchJson<{ thread?: { id?: string; title?: string; projectId?: string }; error?: string }>(
        target,
        host.getRuntime(),
        'POST',
        '/api/threads',
        {
          projectId: String(args.projectId ?? ''),
          title: typeof args.title === 'string' ? args.title : undefined,
          engine:
            args.engine === 'claude' || args.engine === 'agy' || args.engine === 'acp' || args.engine === 'codex'
              ? args.engine
              : cfg.defaultEngine === 'claude' || cfg.defaultEngine === 'agy' || cfg.defaultEngine === 'acp'
                ? cfg.defaultEngine
                : 'codex',
          model: typeof args.model === 'string' ? args.model : undefined,
          effort: typeof args.effort === 'string' ? args.effort : undefined,
          permissionMode: typeof args.permissionMode === 'string' ? args.permissionMode : (typeof cfg.defaultPermissionMode === 'string' ? cfg.defaultPermissionMode : 'acceptEdits'),
          useWorktree: Boolean(args.useWorktree),
          baseBranch: typeof args.baseBranch === 'string' ? args.baseBranch : undefined,
          branch: typeof args.branch === 'string' ? args.branch : undefined,
        },
      );
      const createdThread = createRes.data?.thread;
      if (createRes.status >= 400 || !createdThread?.id) {
        return { output: { ok: false, error: createRes.data?.error || 'Failed to create thread' }, isError: true };
      }
      const threadId = createdThread.id;
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (prompt || loadedImages.length > 0) {
        const turnRes = await proxyWorkbenchJson<{ ok?: boolean; error?: string }>(
          target,
          host.getRuntime(),
          'POST',
          `/api/threads/${encodeURIComponent(threadId)}/turns`,
          {
            prompt,
            images: loadedImages.map((im) => ({ name: im.fileName, mimeType: im.mimeType, dataBase64: im.dataBase64 })),
          },
        );
        if (turnRes.status >= 400) {
          return { output: { ok: false, threadId, error: turnRes.data?.error || 'Failed to start turn' }, isError: true };
        }
      }
      let trigger = null;
      const triggers = host.getTriggers();
      if (args.notifyOnDone && triggers) {
        trigger = triggers.createTrigger(
          {
            name: `编码完成 · ${(createdThread.title || threadId).slice(0, 40)}`,
            pluginId: CODING_WORKBENCH_PLUGIN_ID,
            conversationId: threadId,
            projectId: createdThread.projectId,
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
      }
      return {
        output: {
          ok: true,
          threadId,
          thread: createdThread,
          url: `${CODING_WORKBENCH_MOUNT_PREFIX}/c/${encodeURIComponent(threadId)}`,
          trigger,
        },
      };
    }

    if (toolName === 'plugin_coding_workbench_send_message') {
      const threadId = String(args.threadId ?? '').trim();
      const loadedImages = await host.loadImages(args.images);
      const turnRes = await proxyWorkbenchJson<{ ok?: boolean; error?: string }>(
        target,
        host.getRuntime(),
        'POST',
        `/api/threads/${encodeURIComponent(threadId)}/turns`,
        {
          prompt: String(args.prompt ?? ''),
          images: loadedImages.map((im) => ({ name: im.fileName, mimeType: im.mimeType, dataBase64: im.dataBase64 })),
          engine: typeof args.engine === 'string' ? args.engine : undefined,
          model: typeof args.model === 'string' ? args.model : undefined,
          effort: typeof args.effort === 'string' ? args.effort : undefined,
          permissionMode: typeof args.permissionMode === 'string' ? args.permissionMode : undefined,
        },
      );
      if (turnRes.status >= 400) {
        return { output: { ok: false, error: turnRes.data?.error || 'Failed to send turn' }, isError: true };
      }
      let trigger = null;
      const triggers = host.getTriggers();
      if (args.notifyOnDone && triggers) {
        trigger = triggers.createTrigger(
          {
            name: `编码跟进 · ${threadId.slice(0, 8)}`,
            pluginId: CODING_WORKBENCH_PLUGIN_ID,
            conversationId: threadId,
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
      }
      return {
        output: {
          ok: true,
          threadId,
          url: `${CODING_WORKBENCH_MOUNT_PREFIX}/c/${encodeURIComponent(threadId)}`,
          trigger,
        },
      };
    }

    if (toolName === 'plugin_coding_workbench_cancel_task') {
      const threadId = String(args.threadId ?? '').trim();
      const res = await proxyWorkbenchJson(target, host.getRuntime(), 'POST', `/api/threads/${encodeURIComponent(threadId)}/interrupt`, {});
      return { output: { ok: res.status < 400, ...res.data }, isError: res.status >= 400 };
    }

    if (toolName === 'plugin_coding_workbench_respond_approval') {
      const approvalId = String(args.approvalId ?? '').trim();
      const res = await proxyWorkbenchJson(target, host.getRuntime(), 'POST', `/api/approvals/${encodeURIComponent(approvalId)}`, {
        decision: String(args.decision ?? 'decline'),
        answers: args.answers && typeof args.answers === 'object' ? args.answers : undefined,
      });
      return { output: { ok: res.status < 400, ...res.data }, isError: res.status >= 400 };
    }

    if (toolName === 'plugin_coding_workbench_get_diff') {
      const threadId = String(args.threadId ?? '').trim();
      const res = await proxyWorkbenchJson(target, host.getRuntime(), 'GET', `/api/threads/${encodeURIComponent(threadId)}/diff`);
      return { output: { ok: res.status < 400, ...res.data }, isError: res.status >= 400 };
    }

    return { output: { ok: false, error: `Unknown coding-workbench tool: ${toolName}` }, isError: true };
  } catch (err) {
    return { output: { ok: false, error: err instanceof Error ? err.message : String(err) }, isError: true };
  }
}
