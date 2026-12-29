import type { HostDatabase } from '../../storage/db.js';
import { optBool, optStr, str } from '../../util/http.js';
import type { RpcCall } from './context.js';

type PublishTaskUpdate = (
  ownerUserId: string,
  agentId: string,
  snapshot: ReturnType<HostDatabase['getAgentProgressSnapshot']>,
  slim: boolean,
) => void;

export function getAgentTodos({ deps, method, args, auth }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const rows = deps.db.db
    .prepare("SELECT id, title, done FROM agent_tasks WHERE agent_id = ? AND kind = 'todo' ORDER BY created_at_ms ASC")
    .all(id) as Record<string, unknown>[];
  return { items: rows.map((r) => ({ id: String(r.id), text: String(r.title), done: Boolean(r.done) })) };
}

export function getAgentTasks({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, agentId);
  return {
    items: deps.db.listAgentTasks(agentId),
  };
}

export function createAgentTask(
  { deps, method, args, auth, slim }: RpcCall,
  publishTaskUpdate: PublishTaskUpdate,
): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, agentId);
  const snapshot = deps.db.mutateAgentTask(agentId, {
    op: 'create',
    key: optStr(args, 'key', method),
    title: str(args, 'title', method, { min: 1 }),
    status: optStr(args, 'status', method),
    notes: optStr(args, 'notes', method),
    done: optBool(args, 'done', method),
    pinned: optBool(args, 'pinned', method),
  });
  publishTaskUpdate(rec.ownerUserId, agentId, snapshot, slim);
  return { ok: true, snapshot, items: snapshot.tasks };
}

export function updateAgentTask(
  { deps, method, args, auth, slim }: RpcCall,
  publishTaskUpdate: PublishTaskUpdate,
): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, agentId);
  const snapshot = deps.db.mutateAgentTask(agentId, {
    op: 'update',
    id: optStr(args, 'taskId', method) ?? optStr(args, 'id', method),
    key: optStr(args, 'key', method),
    title: optStr(args, 'title', method),
    status: optStr(args, 'status', method),
    notes: optStr(args, 'notes', method),
    done: optBool(args, 'done', method),
    read: optBool(args, 'read', method),
    pinned: optBool(args, 'pinned', method),
  });
  publishTaskUpdate(rec.ownerUserId, agentId, snapshot, slim);
  return { ok: true, snapshot, items: snapshot.tasks };
}

export function deleteAgentTask(
  { deps, method, args, auth, slim }: RpcCall,
  publishTaskUpdate: PublishTaskUpdate,
): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, agentId);
  const snapshot = deps.db.mutateAgentTask(agentId, {
    op: 'delete',
    id: optStr(args, 'taskId', method),
    key: optStr(args, 'key', method),
  });
  publishTaskUpdate(rec.ownerUserId, agentId, snapshot, slim);
  return { ok: true, snapshot, items: snapshot.tasks };
}

export function setTaskFlag(
  { deps, method, args, auth, slim }: RpcCall,
  publishTaskUpdate: PublishTaskUpdate,
): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, agentId);
  const taskId = optStr(args, 'taskId', method);
  const taskKey = optStr(args, 'key', method);
  if (taskId || taskKey) {
    const snapshot =
      method === 'markAgentTaskDone'
        ? deps.db.mutateAgentTask(agentId, {
            op: 'mark_done',
            id: taskId,
            key: taskKey,
            done: optBool(args, 'done', method) ?? true,
          })
        : method === 'markAgentTaskRead'
          ? deps.db.mutateAgentTask(agentId, {
              op: 'mark_read',
              id: taskId,
              key: taskKey,
              read: optBool(args, 'read', method) ?? true,
            })
          : deps.db.mutateAgentTask(agentId, {
              op: 'update',
              id: taskId,
              key: taskKey,
              pinned: optBool(args, 'pinned', method) ?? true,
            });
    publishTaskUpdate(rec.ownerUserId, agentId, snapshot, slim);
  }
  return null;
}
