import { forbidden, notFound, optStr, str } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import type { RpcCall } from './context.js';

export function getAgentWorkflows({ deps, method, args, auth }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const rows =
    auth.user.role === 'admin'
      ? (deps.db.db
          .prepare('SELECT id, name, published_by_user_id FROM skills WHERE agent_id = ? OR agent_id IS NULL')
          .all(id) as Record<string, unknown>[])
      : (deps.db.db
          .prepare(
            'SELECT id, name, published_by_user_id FROM skills WHERE agent_id = ? OR (agent_id IS NULL AND (published = 1 OR published_by_user_id = ?))',
          )
          .all(id, auth.user.id) as Record<string, unknown>[]);
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    publishedByCurrentUser: r.published_by_user_id === auth.user.id,
  }));
}

export function createAgentWorkflow({ deps, method, args, auth }: RpcCall): unknown {
  const id = str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const name = optStr(args, 'name', method, { min: 1, max: 120 }) ?? 'Workflow';
  const description = optStr(args, 'description', method, { max: 1000 }) ?? '';
  const content = optStr(args, 'content', method, { max: 32000 }) ?? '';
  const wfId = uuid();
  const now = Date.now();
  deps.db.db
    .prepare(
      'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
    )
    .run(wfId, id, name, description, content, auth.user.id, now, now);
  deps.bus.publish('workflows', { agentId: id }, { ownerUserId: auth.user.id, agentId: id });
  return { id: wfId, name, publishedByCurrentUser: true };
}

export function updateAgentWorkflow({ deps, method, args, auth }: RpcCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const wfId = optStr(args, 'workflowId', method) ?? str(args, 'wfId', method, { min: 1 });
  const cur = deps.db.db.prepare('SELECT id, agent_id, name, description, content FROM skills WHERE id = ?').get(wfId) as
    | Record<string, unknown>
    | undefined;
  if (!cur) throw notFound(`workflow not found: ${wfId}`);
  if (cur.agent_id) {
    if (String(cur.agent_id) !== id) {
      deps.auth.assertAgentAccess(auth, String(cur.agent_id));
    }
  } else if (auth.user.role !== 'admin') {
    throw forbidden('admin role required to update global workflow');
  }
  const name = optStr(args, 'name', method, { min: 1, max: 120 }) ?? String(cur.name);
  const content = optStr(args, 'content', method, { max: 32000 }) ?? String(cur.content ?? '');
  const description = optStr(args, 'description', method, { max: 1000 }) ?? String(cur.description ?? '');
  deps.db.db
    .prepare('UPDATE skills SET name = ?, description = ?, content = ?, updated_at_ms = ? WHERE id = ?')
    .run(name, description, content, Date.now(), wfId);
  deps.bus.publish('workflows', { agentId: id }, { ownerUserId: auth.user.id, agentId: id });
  return { ok: true, id: wfId, name, description };
}

export function deleteAgentWorkflow({ deps, method, args, auth }: RpcCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const wfId = optStr(args, 'workflowId', method) ?? str(args, 'wfId', method, { min: 1 });
  const cur = deps.db.db.prepare('SELECT id, agent_id FROM skills WHERE id = ?').get(wfId) as
    | { id: string; agent_id: string | null }
    | undefined;
  if (!cur) throw notFound(`workflow not found: ${wfId}`);
  if (cur.agent_id) {
    if (cur.agent_id !== id) {
      deps.auth.assertAgentAccess(auth, cur.agent_id);
    }
  } else if (auth.user.role !== 'admin') {
    throw forbidden('admin role required to delete global workflow');
  }
  deps.db.db.prepare('DELETE FROM skills WHERE id = ?').run(wfId);
  deps.bus.publish('workflows', { agentId: id }, { ownerUserId: auth.user.id, agentId: id });
  return { ok: true, id: wfId };
}

export function runAgentWorkflow({ deps, method, args, auth }: RpcCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  const wfId = optStr(args, 'workflowId', method) ?? str(args, 'wfId', method, { min: 1 });
  const wf = deps.db.db.prepare('SELECT id, agent_id, name, content, published FROM skills WHERE id = ?').get(wfId) as
    | { id: string; agent_id: string | null; name: string; content: string; published: number }
    | undefined;
  if (!wf) throw notFound(`workflow not found: ${wfId}`);
  if (wf.agent_id) {
    if (wf.agent_id !== id) {
      deps.auth.assertAgentAccess(auth, wf.agent_id);
    }
  } else if (!wf.published && auth.user.role !== 'admin') {
    throw forbidden('access denied to unpublished global workflow');
  }
  const inputText = optStr(args, 'input', method, { max: 32000 }) ?? '';
  const prompt = `Execute workflow "${wf.name}":\n\n${wf.content}${inputText ? `\n\nInput:\n${inputText}` : ''}`;
  return deps.kernel.sendPrompt({
    agentId: id,
    userId: auth.user.id,
    clientNonce: uuid(),
    prompt,
    recordHabit: false,
  });
}

export function setSkillPublished({ deps, method, args, auth }: RpcCall): unknown {
  const wfId = str(args, 'workflowId', method, { min: 1 });
  const cur = deps.db.db.prepare('SELECT id, agent_id FROM skills WHERE id = ?').get(wfId) as
    | { id: string; agent_id: string | null }
    | undefined;
  if (!cur) throw notFound(`skill not found: ${wfId}`);
  if (cur.agent_id) {
    deps.auth.assertAgentAccess(auth, cur.agent_id);
  } else if (auth.user.role !== 'admin') {
    throw forbidden('admin role required to publish/unpublish global skill');
  }
  const pub = method === 'unpublishSkill' ? 0 : 1;
  deps.db.db.prepare('UPDATE skills SET published = ?, updated_at_ms = ? WHERE id = ?').run(pub, Date.now(), wfId);
  return { ok: true };
}

export function skillsCatalog({ deps, auth }: RpcCall): unknown {
  const rows =
    auth.user.role === 'admin'
      ? deps.db.db.prepare('SELECT id, name, description, published FROM skills').all()
      : deps.db.db
          .prepare(
            `SELECT s.id, s.name, s.description, s.published
                     FROM skills s
                     LEFT JOIN agents a ON a.id = s.agent_id
                     WHERE (s.agent_id IS NULL AND s.published = 1) OR a.owner_user_id = ? OR (s.agent_id IS NULL AND s.published_by_user_id = ?)`,
          )
          .all(auth.user.id, auth.user.id);
  return { items: rows };
}
