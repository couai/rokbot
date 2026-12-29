import { uuid } from '../../util/ids.js';
import {
  assertMcpAgentAccess,
  errorTextResult,
  jsonTextResult,
  listAccessibleMcpAgents,
  type McpModule,
} from '../types.js';
import type { BuiltinMcpToolDeps } from './deps.js';

export function createLibraryModule(deps: BuiltinMcpToolDeps): McpModule {
  return {
    id: 'library',
    version: '1.0.0',
    description: 'Read and publish RokBot library pages and interactive HTML canvases.',
    tools: [
      {
        name: 'rokbot_library_list',
        title: 'List Library & Canvases',
        description: 'List library pages and canvases owned by accessible RokBot Bots.',
        requiredScope: 'library',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: {
            agentId: { type: 'string' },
            kind: { type: 'string', enum: ['all', 'pages', 'canvases'], default: 'all' },
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          },
        },
        handler: async (args, auth) => {
          const kind = args.kind === 'pages' || args.kind === 'canvases' ? args.kind : 'all';
          const limit = Math.max(1, Math.min(50, Math.floor(Number(args.limit ?? 20))));
          const agents =
            typeof args.agentId === 'string' && args.agentId.trim()
              ? [assertMcpAgentAccess(auth, deps.db, args.agentId)]
              : listAccessibleMcpAgents(auth, deps.db, true);
          const ids = agents.map((a) => a.id);
          if (ids.length === 0) return jsonTextResult({ ok: true, pages: [], canvases: [] });
          const ph = ids.map(() => '?').join(', ');
          const pages =
            kind === 'canvases'
              ? []
              : (deps.db.db
                  .prepare(`SELECT id, agent_id, slug, title, updated_at_ms FROM library_pages WHERE agent_id IN (${ph}) ORDER BY updated_at_ms DESC LIMIT ?`)
                  .all(...ids, limit) as Array<Record<string, unknown>>).map((r) => ({
                  id: String(r.id),
                  agentId: String(r.agent_id),
                  slug: String(r.slug),
                  title: String(r.title),
                  updatedAtMs: Number(r.updated_at_ms ?? 0),
                  url: `/canvas/app/${encodeURIComponent(String(r.id))}`,
                }));
          const canvases =
            kind === 'pages'
              ? []
              : (deps.db.db
                  .prepare(`SELECT id, agent_id, title, visibility, updated_at_ms FROM canvases WHERE agent_id IN (${ph}) ORDER BY updated_at_ms DESC LIMIT ?`)
                  .all(...ids, limit) as Array<Record<string, unknown>>).map((r) => ({
                  id: String(r.id),
                  agentId: String(r.agent_id),
                  title: String(r.title),
                  visibility: String(r.visibility ?? 'private'),
                  updatedAtMs: Number(r.updated_at_ms ?? 0),
                  url: `/canvas/app/${encodeURIComponent(String(r.id))}`,
                }));
          return jsonTextResult({ ok: true, pages, canvases });
        },
      },
      {
        name: 'rokbot_library_read',
        title: 'Read Library Item',
        description: 'Read a RokBot library page or canvas by ID.',
        requiredScope: 'library',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
            kind: { type: 'string', enum: ['page', 'canvas'] },
          },
        },
        handler: async (args, auth) => {
          const id = String(args.id ?? '').trim();
          if (!id) return errorTextResult('id is required');
          if (args.kind !== 'canvas') {
            const page = deps.db.db.prepare('SELECT * FROM library_pages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
            if (page) {
              assertMcpAgentAccess(auth, deps.db, String(page.agent_id));
              return jsonTextResult({
                ok: true,
                kind: 'page',
                id: String(page.id),
                agentId: String(page.agent_id),
                title: String(page.title),
                slug: String(page.slug),
                content: String(page.content ?? ''),
                updatedAtMs: Number(page.updated_at_ms ?? 0),
              });
            }
          }
          if (args.kind !== 'page') {
            const canvas = deps.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(id) as Record<string, unknown> | undefined;
            if (canvas) {
              assertMcpAgentAccess(auth, deps.db, String(canvas.agent_id));
              return jsonTextResult({
                ok: true,
                kind: 'canvas',
                id: String(canvas.id),
                agentId: String(canvas.agent_id),
                title: String(canvas.title),
                html: String(canvas.html ?? ''),
                visibility: String(canvas.visibility ?? 'private'),
                updatedAtMs: Number(canvas.updated_at_ms ?? 0),
              });
            }
          }
          return errorTextResult(`Library item not found: ${id}`);
        },
      },
      {
        name: 'rokbot_canvas_publish',
        title: 'Publish Canvas or Page',
        description: 'Publish an HTML canvas or markdown library page into RokBot so users can view it on desktop & mobile.',
        requiredScope: 'library',
        inputSchema: {
          type: 'object',
          required: ['agentId', 'title', 'content'],
          properties: {
            agentId: { type: 'string' },
            title: { type: 'string' },
            content: { type: 'string', description: 'HTML for kind="canvas", or Markdown/text for kind="page".' },
            kind: { type: 'string', enum: ['canvas', 'page'], default: 'canvas' },
          },
        },
        handler: async (args, auth) => {
          const agent = assertMcpAgentAccess(auth, deps.db, String(args.agentId ?? ''));
          const title = String(args.title ?? '').trim().slice(0, 140);
          const content = String(args.content ?? '');
          if (!title || !content.trim()) return errorTextResult('title and content are required');
          const kind = args.kind === 'page' ? 'page' : 'canvas';
          const now = Date.now();
          const id = `${kind === 'canvas' ? 'cv' : 'pg'}-${uuid().slice(0, 10)}`;
          if (kind === 'canvas') {
            deps.db.db
              .prepare(
                `INSERT INTO canvases (id, agent_id, user_id, title, html, visibility, created_at_ms, updated_at_ms)
                 VALUES (?, ?, ?, ?, ?, 'private', ?, ?)`,
              )
              .run(id, agent.id, auth.user.id, title, content, now, now);
          } else {
            const slug = title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '') || id;
            deps.db.db
              .prepare(
                `INSERT INTO library_pages (id, agent_id, user_id, slug, title, content, is_public, created_at_ms, updated_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
              )
              .run(id, agent.id, auth.user.id, slug, title, content, now, now);
          }
          deps.bus.publish(
            'task-progress',
            {
              agentId: agent.id,
              snapshot: deps.db.getAgentProgressSnapshot(agent.id),
              ...(kind === 'canvas' ? { canvasUpdated: { id, title, version: 1, visibility: 'private', updatedAtMs: now } } : {}),
            },
            { ownerUserId: agent.ownerUserId, agentId: agent.id },
          );
          return jsonTextResult({
            ok: true,
            id,
            kind,
            agentId: agent.id,
            title,
            url: `/canvas/app/${encodeURIComponent(id)}`,
          });
        },
      },
    ],
  };
}
