import type { HostDatabase } from '../storage/db.js';
import { PluginStateStore, type PluginStateScope } from './state-store.js';
import {
  canPluginReadState,
  canPluginWriteState,
  type InstalledPluginRecord,
  type PluginDeclarativeStateHandler,
} from './types.js';

export const STATE_READ_HANDLERS = new Set<string>(['state.get', 'state.list']);
export const STATE_WRITE_HANDLERS = new Set<string>([
  'state.set',
  'state.delete',
  'state.append',
  'state.remove_item',
]);

export function executeDeclarativeStateHandler(params: {
  db: HostDatabase;
  stateStore: PluginStateStore;
  plugin: InstalledPluginRecord;
  handler: PluginDeclarativeStateHandler;
  args: Record<string, unknown>;
  userId?: string;
  agentId?: string;
}): { output: Record<string, unknown>; isError?: boolean; code?: string } {
  const { db, stateStore, plugin, handler, args } = params;
  const userId = params.userId?.trim() || '';
  if (!userId) {
    return {
      output: { ok: false, code: 'AUTH_REQUIRED', error: 'User context is required for plugin state access' },
      isError: true,
      code: 'AUTH_REQUIRED',
    };
  }
  const op = handler.op;
  const isRead = STATE_READ_HANDLERS.has(op);
  if (isRead && !canPluginReadState(plugin.manifest)) {
    return {
      output: {
        ok: false,
        code: 'PLUGIN_PERMISSION_DENIED',
        error: `Plugin "${plugin.id}" lacks state:read permission`,
      },
      isError: true,
      code: 'PLUGIN_PERMISSION_DENIED',
    };
  }
  if (!isRead && !canPluginWriteState(plugin.manifest)) {
    return {
      output: {
        ok: false,
        code: 'PLUGIN_PERMISSION_DENIED',
        error: `Plugin "${plugin.id}" lacks state:write permission`,
      },
      isError: true,
      code: 'PLUGIN_PERMISSION_DENIED',
    };
  }

  const scope: PluginStateScope = handler.scope ?? (args.scope === 'agent' ? 'agent' : args.scope === 'user' ? 'user' : 'user');
  const resolvedAgentId =
    scope === 'agent'
      ? (typeof args.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : (params.agentId?.trim() || ''))
      : '';
  if (scope === 'agent') {
    if (!resolvedAgentId) {
      return {
        output: { ok: false, code: 'INVALID_AGENT', error: 'agentId is required for agent-scoped plugin state' },
        isError: true,
        code: 'INVALID_AGENT',
      };
    }
    const role = db.getUserById(userId)?.role ?? 'member';
    if (!db.canUserAccessAgent(userId, role, resolvedAgentId)) {
      return {
        output: { ok: false, code: 'AGENT_ACCESS_DENIED', error: `Access denied to agent "${resolvedAgentId}"` },
        isError: true,
        code: 'AGENT_ACCESS_DENIED',
      };
    }
  }

  const key = handler.key || (typeof args.key === 'string' ? args.key.trim() : '');
  try {
    if (op === 'state.get') {
      if (!key) {
        return { output: { ok: false, code: 'INVALID_KEY', error: 'key is required' }, isError: true, code: 'INVALID_KEY' };
      }
      const entry = stateStore.get({
        pluginId: plugin.id,
        ownerUserId: userId,
        key,
        scope,
        agentId: resolvedAgentId,
      });
      return {
        output: {
          ok: true,
          found: Boolean(entry),
          key,
          scope,
          agentId: resolvedAgentId || null,
          value: entry ? entry.value : null,
          ...(entry ? { updatedAtMs: entry.updatedAtMs } : {}),
        },
      };
    }

    if (op === 'state.list') {
      const prefix = typeof args.prefix === 'string' ? args.prefix : handler.prefix;
      const limit = typeof args.limit === 'number' ? args.limit : undefined;
      const entries = stateStore.list({
        pluginId: plugin.id,
        ownerUserId: userId,
        scope,
        agentId: resolvedAgentId,
        prefix,
        limit,
      });
      return {
        output: { ok: true, scope, agentId: resolvedAgentId || null, entries },
      };
    }

    if (op === 'state.set') {
      if (!key) {
        return { output: { ok: false, code: 'INVALID_KEY', error: 'key is required' }, isError: true, code: 'INVALID_KEY' };
      }
      const entry = stateStore.set({
        pluginId: plugin.id,
        ownerUserId: userId,
        key,
        value: args.value,
        scope,
        agentId: resolvedAgentId,
      });
      return { output: { ok: true, entry } };
    }

    if (op === 'state.delete') {
      if (!key) {
        return { output: { ok: false, code: 'INVALID_KEY', error: 'key is required' }, isError: true, code: 'INVALID_KEY' };
      }
      const deleted = stateStore.delete({
        pluginId: plugin.id,
        ownerUserId: userId,
        key,
        scope,
        agentId: resolvedAgentId,
      });
      return { output: { ok: true, deleted, key, scope, agentId: resolvedAgentId || null } };
    }

    if (op === 'state.append') {
      if (!key) {
        return { output: { ok: false, code: 'INVALID_KEY', error: 'key is required' }, isError: true, code: 'INVALID_KEY' };
      }
      const itemPayload =
        args.item !== undefined
          ? args.item
          : args.text !== undefined
            ? { text: String(args.text), ...(typeof args.tag === 'string' ? { tag: args.tag } : {}) }
            : args.value !== undefined
              ? args.value
              : args;
      const res = stateStore.append({
        pluginId: plugin.id,
        ownerUserId: userId,
        key,
        item: itemPayload,
        scope,
        agentId: resolvedAgentId,
        maxItems: handler.maxItems,
      });
      return { output: { ok: true, item: res.item, count: res.items.length, entry: res.entry } };
    }

    if (op === 'state.remove_item') {
      if (!key) {
        return { output: { ok: false, code: 'INVALID_KEY', error: 'key is required' }, isError: true, code: 'INVALID_KEY' };
      }
      const res = stateStore.removeItem({
        pluginId: plugin.id,
        ownerUserId: userId,
        key,
        id: typeof args.id === 'string' ? args.id : undefined,
        index: typeof args.index === 'number' ? args.index : undefined,
        scope,
        agentId: resolvedAgentId,
      });
      return { output: { ok: true, removed: res.removed, count: res.items.length, items: res.items } };
    }

    return {
      output: { ok: false, code: 'UNKNOWN_STATE_OP', error: `Unsupported state op: ${String(op)}` },
      isError: true,
      code: 'UNKNOWN_STATE_OP',
    };
  } catch (err) {
    return {
      output: { ok: false, code: 'STATE_ERROR', error: err instanceof Error ? err.message : String(err) },
      isError: true,
      code: 'STATE_ERROR',
    };
  }
}
