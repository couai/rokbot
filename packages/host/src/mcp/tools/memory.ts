import { sha256Hex } from '../../util/ids.js';
import {
  assertMcpAgentAccess,
  errorTextResult,
  jsonTextResult,
  listAccessibleMcpAgents,
  type McpModule,
} from '../types.js';
import type { BuiltinMcpToolDeps } from './deps.js';
import { clip } from './shared.js';

export function createMemoryModule(deps: BuiltinMcpToolDeps): McpModule {
  return {
    id: 'memory',
    version: '1.0.0',
    description: 'Search and save persistent RokBot user & Bot memories.',
    tools: [
      {
        name: 'rokbot_memory_search',
        title: 'Search Memory',
        description: 'Search persistent RokBot memories across user scope and accessible Bots.',
        requiredScope: 'memory',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'string' },
            agentId: { type: 'string' },
            scope: { type: 'string', enum: ['all', 'user', 'agent'], default: 'all' },
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
          },
        },
        handler: async (args, auth) => {
          const query = String(args.query ?? '').trim();
          const scope = args.scope === 'user' || args.scope === 'agent' ? args.scope : 'all';
          const limit = Math.max(1, Math.min(50, Math.floor(Number(args.limit ?? 15))));
          const owners: Array<{ scope: 'agent' | 'user'; ownerId: string }> = [];
          if (scope !== 'agent') owners.push({ scope: 'user', ownerId: auth.user.id });
          if (scope !== 'user') {
            if (typeof args.agentId === 'string' && args.agentId.trim()) {
              owners.push({ scope: 'agent', ownerId: assertMcpAgentAccess(auth, deps.db, args.agentId).id });
            } else {
              for (const ag of listAccessibleMcpAgents(auth, deps.db, true)) {
                owners.push({ scope: 'agent', ownerId: ag.id });
              }
            }
          }
          const ftsScores = query ? deps.db.searchMemoryItemsFts(owners, query, limit * 2) : new Map<string, number>();
          const all = deps.db.listMemoryItemsForOwners(owners, 250);
          const qLower = query.toLowerCase();
          const ranked = all
            .map((it) => {
              const fts = ftsScores.get(it.id) ?? 0;
              const hay = `${it.title}\n${it.content}\n${it.tags.join(' ')}`.toLowerCase();
              const sub = qLower && hay.includes(qLower) ? 0.5 : 0;
              const score = query ? fts + sub : it.pinned ? 2 : 1;
              return { item: it, score };
            })
            .filter((x) => !query || x.score > 0)
            .sort((a, b) => b.score - a.score || b.item.updatedAtMs - a.item.updatedAtMs)
            .slice(0, limit)
            .map((x) => x.item);
          return jsonTextResult({ ok: true, query, memories: ranked, count: ranked.length });
        },
      },
      {
        name: 'rokbot_memory_save',
        title: 'Save Memory',
        description: 'Save a persistent memory fact/preference/decision to RokBot.',
        requiredScope: 'memory',
        inputSchema: {
          type: 'object',
          required: ['content'],
          properties: {
            content: { type: 'string' },
            title: { type: 'string' },
            scope: { type: 'string', enum: ['user', 'agent'], default: 'user' },
            agentId: { type: 'string', description: 'Required when scope="agent".' },
            tags: { type: 'array', items: { type: 'string' } },
            pinned: { type: 'boolean', default: false },
            importance: { type: 'number', minimum: 0, maximum: 5, default: 1.5 },
          },
        },
        handler: async (args, auth) => {
          const content = String(args.content ?? '').trim();
          if (!content) return errorTextResult('content is required');
          const scope = args.scope === 'agent' ? 'agent' : 'user';
          const ownerId =
            scope === 'agent' ? assertMcpAgentAccess(auth, deps.db, String(args.agentId ?? '')).id : auth.user.id;
          const tags = Array.isArray(args.tags)
            ? args.tags.map((t) => String(t ?? '').trim()).filter(Boolean).slice(0, 12)
            : [];
          const item = deps.db.upsertMemoryItem({
            scope,
            ownerId,
            title: typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 120) : clip(content, 48),
            content: content.slice(0, 8000),
            tags,
            importance: typeof args.importance === 'number' && Number.isFinite(args.importance) ? Math.max(0, Math.min(5, args.importance)) : 1.5,
            pinned: Boolean(args.pinned),
            source: 'mcp',
            contentHash: sha256Hex(`${scope}:${ownerId}:${content.toLowerCase().replace(/\s+/g, ' ').trim()}`),
          });
          return jsonTextResult({ ok: true, memory: item });
        },
      },
    ],
  };
}
