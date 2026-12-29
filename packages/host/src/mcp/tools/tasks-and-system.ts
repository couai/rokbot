import { uuid } from '../../util/ids.js';
import { assertMcpAgentAccess, errorTextResult, jsonTextResult, type McpModule } from '../types.js';
import type { BuiltinMcpToolDeps } from './deps.js';

export function createTasksAndSystemModule(deps: BuiltinMcpToolDeps): McpModule {
  return {
    id: 'tasks',
    version: '1.0.0',
    description: 'Inspect and update Bot tasks/goals and RokBot server/machine status.',
    tools: [
      {
        name: 'rokbot_tasks_list',
        title: 'List Bot Tasks',
        description: 'List tasks and the active goal for a RokBot Bot.',
        requiredScope: 'tasks',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          required: ['agentId'],
          properties: {
            agentId: { type: 'string' },
            includeDone: { type: 'boolean', default: true },
          },
        },
        handler: async (args, auth) => {
          const agent = assertMcpAgentAccess(auth, deps.db, String(args.agentId ?? ''));
          const includeDone = args.includeDone !== false;
          const tasks = deps.db.listAgentTasks(agent.id).filter((t) => includeDone || !t.done);
          let goal: Record<string, unknown> | null = null;
          try {
            goal = (deps.db.getAgentGoal(agent.id) as unknown as Record<string, unknown> | null) ?? null;
          } catch {
            goal = null;
          }
          return jsonTextResult({ ok: true, agentId: agent.id, tasks, goal });
        },
      },
      {
        name: 'rokbot_tasks_upsert',
        title: 'Create or Update Task',
        description: 'Create a new task or update an existing task on a RokBot Bot.',
        requiredScope: 'tasks',
        inputSchema: {
          type: 'object',
          required: ['agentId', 'title'],
          properties: {
            agentId: { type: 'string' },
            taskId: { type: 'string' },
            title: { type: 'string' },
            status: { type: 'string', enum: ['queued', 'in_progress', 'for_review', 'done'] },
            notes: { type: 'string' },
          },
        },
        handler: async (args, auth) => {
          const agent = assertMcpAgentAccess(auth, deps.db, String(args.agentId ?? ''));
          const title = String(args.title ?? '').trim().slice(0, 200);
          if (!title) return errorTextResult('title is required');
          const status = ['queued', 'in_progress', 'for_review', 'done'].includes(String(args.status ?? ''))
            ? String(args.status)
            : 'queued';
          const done = status === 'done' ? 1 : 0;
          const notes = typeof args.notes === 'string' ? args.notes.slice(0, 4000) : '';
          const now = Date.now();
          const taskId = typeof args.taskId === 'string' && args.taskId.trim() ? args.taskId.trim() : `task-${uuid().slice(0, 10)}`;
          const existing = deps.db.db
            .prepare('SELECT id FROM agent_tasks WHERE id = ? AND agent_id = ?')
            .get(taskId, agent.id) as { id?: string } | undefined;
          if (existing) {
            deps.db.db
              .prepare(
                'UPDATE agent_tasks SET title = ?, status = ?, notes = ?, done = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?',
              )
              .run(title, status, notes, done, now, taskId, agent.id);
          } else {
            deps.db.db
              .prepare(
                `INSERT INTO agent_tasks (id, agent_id, task_key, title, status, notes, done, read, pinned, kind, created_at_ms, updated_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 'task', ?, ?)`,
              )
              .run(taskId, agent.id, taskId, title, status, notes, done, now, now);
          }
          deps.db.recomputeActiveProgress(agent.id);
          deps.bus.publish(
            'task-progress',
            { agentId: agent.id, snapshot: deps.db.getAgentProgressSnapshot(agent.id) },
            { ownerUserId: agent.ownerUserId, agentId: agent.id },
          );
          return jsonTextResult({ ok: true, id: taskId, agentId: agent.id, title, status, done: Boolean(done), notes });
        },
      },
      {
        name: 'rokbot_server_info',
        title: 'RokBot Server Info',
        description: 'Inspect RokBot Host version, caller scopes, loaded MCP modules, and connected coding machines.',
        requiredScope: 'read',
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {} },
        handler: async (_args, auth) => {
          return jsonTextResult({
            ok: true,
            hostVersion: deps.hostVersion,
            user: { id: auth.user.id, username: auth.user.username, role: auth.user.role },
            token: {
              id: auth.tokenId,
              name: auth.tokenName,
              clientKind: auth.clientKind,
              scopes: [...auth.scopes],
              allowedAgentIds: auth.allowedAgentIds ? [...auth.allowedAgentIds] : null,
            },
            modules: deps.getModulesSummary(),
            machines: deps.getConnectedMachines?.() ?? [],
          });
        },
      },
    ],
  };
}
