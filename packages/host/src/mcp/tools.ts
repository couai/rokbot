import fs from 'node:fs';
import path from 'node:path';
import type { EventBus } from '../events/bus.js';
import type { AgentKernel } from '../kernel/kernel.js';
import { stripThinkTagBlocks } from '../kernel/providers/think-tag-filter.js';
import type { PushDispatcher } from '../notifications/push.js';
import type { AttachmentService } from '../server/attachments.js';
import type { HostDatabase } from '../storage/db.js';
import { extractDocumentText, isRichDocumentExtension } from '../util/doc-extract.js';
import { HttpError } from '../util/http.js';
import { sha256Hex, uuid } from '../util/ids.js';
import type { McpStore } from './store.js';
import {
  assertMcpAgentAccess,
  assertScope,
  errorTextResult,
  jsonTextResult,
  listAccessibleMcpAgents,
  type McpAuthContext,
  type McpModule,
  type McpToolContentBlock,
} from './types.js';

export interface BuiltinMcpToolDeps {
  db: HostDatabase;
  bus: EventBus;
  kernel: AgentKernel;
  attachments: AttachmentService;
  store: McpStore;
  push?: PushDispatcher;
  hostVersion: string;
  getModulesSummary: () => Array<{ id: string; version: string; toolCount: number }>;
  getConnectedMachines?: () => Array<{
    kind: 'agy-remote' | 'coding-workbench';
    machineId: string;
    label: string;
    hubOnline: boolean;
    platform?: string;
  }>;
}

const IMAGE_INLINE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_READ_BYTES = 64 * 1024;

function clip(text: string, maxChars: number): string {
  const s = text.trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

function resolveDefaultAgentId(auth: McpAuthContext, db: HostDatabase, preferred?: string): string {
  const clean = typeof preferred === 'string' ? preferred.trim() : '';
  if (clean) return assertMcpAgentAccess(auth, db, clean).id;
  const accessible = listAccessibleMcpAgents(auth, db, true);
  const active = accessible.find((a) => a.isActive) ?? accessible[0];
  if (!active) {
    throw new HttpError(404, 'No accessible RokBot agent found for this token');
  }
  return active.id;
}

function publishNotificationRow(
  deps: BuiltinMcpToolDeps,
  opts: {
    userId: string;
    agentId: string;
    title: string;
    body: string;
    deepLink?: string;
    kind?: string;
    payload?: Record<string, unknown>;
  },
): { id: string; deepLink: string } {
  const now = Date.now();
  const id = `mcp-notif-${uuid().slice(0, 12)}`;
  const createdAt = new Date(now).toISOString();
  const deepLink = opts.deepLink?.trim() || `rokbot-local://agent/${encodeURIComponent(opts.agentId)}`;
  try {
    deps.db.db
      .prepare(
        `INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms)
         VALUES (?, ?, ?, 'mcp', ?, ?, ?, ?, ?)`,
      )
      .run(id, opts.userId, opts.agentId, opts.title, opts.body, deepLink, createdAt, now);
  } catch {
    // ignore schema variation
  }
  try {
    deps.db.db
      .prepare(
        `INSERT INTO activity_inbox (id, user_id, agent_id, kind, title, body, status, payload_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 'unread', ?, ?, ?)`,
      )
      .run(
        `act-${id}`,
        opts.userId,
        opts.agentId,
        opts.kind ?? 'mcp-event',
        opts.title,
        opts.body,
        JSON.stringify(opts.payload ?? { source: 'mcp' }),
        now,
        now,
      );
  } catch {
    // ignore schema variation
  }
  const notif = {
    id,
    type: 'mcp',
    agentId: opts.agentId,
    title: opts.title,
    body: opts.body,
    deepLink,
    createdAt,
    read: false,
  };
  deps.bus.publishNotification(opts.userId, notif);
  if (deps.push) {
    void deps.push.dispatchToUserDevices(opts.userId, notif).catch(() => {});
  }
  return { id, deepLink };
}

function appendMcpNoteToChat(
  deps: BuiltinMcpToolDeps,
  opts: {
    agentId: string;
    ownerUserId: string;
    content: string;
    title?: string;
    handoffId?: string;
    clientName?: string;
    markUnread?: boolean;
  },
): string {
  const entry = deps.db.appendTranscriptEntry(opts.agentId, {
    kind: 'send-message',
    id: `mcp-${uuid().slice(0, 12)}`,
    author: opts.clientName || 'MCP',
    message: {
      type: 'markdown',
      ...(opts.title ? { title: opts.title } : {}),
      content: opts.content,
      source: 'mcp',
      ...(opts.handoffId ? { handoffId: opts.handoffId } : {}),
    },
    timestampMs: Date.now(),
  });
  deps.bus.publish(
    'transcript',
    { type: 'appended', agentId: opts.agentId, entry },
    { ownerUserId: opts.ownerUserId, agentId: opts.agentId },
  );
  const rec = deps.db.getAgentRecord(opts.agentId);
  if (rec) {
    const updated = deps.db.updateAgentFields(opts.agentId, {
      lastActivityAtMs: Date.now(),
      ...(opts.markUnread
        ? { hasUnread: true, unreadCount: (rec.unreadCount ?? 0) + 1 }
        : {}),
    });
    if (updated) {
      deps.bus.publish(
        'agent-upserted',
        { activeAgentId: opts.agentId, agent: deps.db.toAgentSummary(updated, false) },
        { ownerUserId: updated.ownerUserId, agentId: updated.id },
      );
    }
  }
  return String(entry.id);
}

export function createBuiltinMcpModules(deps: BuiltinMcpToolDeps): McpModule[] {
  const handoffModule: McpModule = {
    id: 'handoff',
    version: '1.0.0',
    description: 'Cross-tool task handoff tickets carrying chat context and attachments.',
    tools: [
      {
        name: 'rokbot_handoff_list',
        title: 'List Handoffs',
        description: 'List recent cross-tool handoff tickets sent from RokBot chats.',
        requiredScope: 'handoff',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['pending', 'claimed', 'completed', 'cancelled'] },
            agentId: { type: 'string', description: 'Optional RokBot agent ID filter.' },
            targetTool: { type: 'string', description: 'Optional target tool filter.' },
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          },
        },
        handler: async (args, auth) => {
          const items = deps.store
            .listHandoffs(auth.user.id, {
              status: typeof args.status === 'string' ? args.status : undefined,
              agentId: typeof args.agentId === 'string' ? args.agentId : undefined,
              targetTool: typeof args.targetTool === 'string' ? args.targetTool : undefined,
              limit: typeof args.limit === 'number' ? args.limit : 20,
            })
            .filter((h) => !auth.allowedAgentIds || auth.allowedAgentIds.has(h.agentId))
            .map((h) => ({
              id: h.id,
              agentId: h.agentId,
              agentName: h.agentName,
              targetTool: h.targetTool,
              title: h.title,
              summary: h.summary,
              status: h.status,
              attachmentCount: h.context.attachments.length,
              messageCount: h.context.recentMessages.length,
              createdAtMs: h.createdAtMs,
              updatedAtMs: h.updatedAtMs,
            }));
          return jsonTextResult({ ok: true, handoffs: items, count: items.length });
        },
      },
      {
        name: 'rokbot_handoff_get',
        title: 'Get Handoff Context',
        description:
          'Fetch the full context of a RokBot handoff ticket (recent chat transcript, clicked message, attachment metadata). Pass handoffId="latest" to pick up the newest active handoff.',
        requiredScope: 'handoff',
        inputSchema: {
          type: 'object',
          properties: {
            handoffId: { type: 'string', description: 'Handoff ID (e.g. ho_abc123) or "latest".' },
            claim: { type: 'boolean', default: true, description: 'Mark the handoff as claimed by this client.' },
            clientName: { type: 'string', description: 'Optional name of the calling tool/session.' },
            externalSessionId: { type: 'string', description: 'Optional external conversation/session ID.' },
          },
        },
        handler: async (args, auth) => {
          const targetId = typeof args.handoffId === 'string' && args.handoffId.trim() ? args.handoffId.trim() : 'latest';
          let handoff = deps.store.getHandoff(auth.user.id, targetId);
          if (!handoff) {
            return errorTextResult(`Handoff not found: ${targetId}`);
          }
          if (auth.allowedAgentIds && !auth.allowedAgentIds.has(handoff.agentId)) {
            return errorTextResult(`Token is not authorized for agent "${handoff.agentId}"`);
          }
          const shouldClaim = args.claim !== false;
          if (shouldClaim && handoff.status === 'pending') {
            const claimedBy =
              (typeof args.clientName === 'string' && args.clientName.trim()) ||
              auth.clientKind ||
              auth.tokenName ||
              'mcp-client';
            const extId = typeof args.externalSessionId === 'string' ? args.externalSessionId.trim() : undefined;
            handoff = deps.store.claimHandoff(auth.user.id, handoff.id, claimedBy, extId) ?? handoff;
          }
          return jsonTextResult({ ok: true, handoff });
        },
      },
      {
        name: 'rokbot_handoff_complete',
        title: 'Complete Handoff',
        description:
          'Mark a RokBot handoff completed, post a structured result summary back into the original RokBot chat, and optionally push a notification to the user.',
        requiredScope: 'handoff',
        inputSchema: {
          type: 'object',
          required: ['handoffId', 'summary'],
          properties: {
            handoffId: { type: 'string' },
            summary: { type: 'string', description: 'Concise outcome summary.' },
            details: { type: 'string', description: 'Optional detailed markdown report.' },
            artifacts: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional list of file paths, URLs, PR links, or commit SHAs.',
            },
            postToChat: { type: 'boolean', default: true },
            notifyUser: { type: 'boolean', default: true },
          },
        },
        handler: async (args, auth) => {
          const handoffId = String(args.handoffId ?? '').trim();
          const summary = String(args.summary ?? '').trim();
          if (!handoffId || !summary) return errorTextResult('handoffId and summary are required');
          const existing = deps.store.getHandoff(auth.user.id, handoffId);
          if (!existing) return errorTextResult(`Handoff not found: ${handoffId}`);
          if (auth.allowedAgentIds && !auth.allowedAgentIds.has(existing.agentId)) {
            return errorTextResult(`Token is not authorized for agent "${existing.agentId}"`);
          }
          const details = typeof args.details === 'string' ? args.details.trim() : '';
          const artifacts = Array.isArray(args.artifacts)
            ? args.artifacts.map((a) => String(a ?? '').trim()).filter(Boolean).slice(0, 20)
            : [];
          const completed = deps.store.completeHandoff(auth.user.id, existing.id, {
            summary,
            result: {
              ...(details ? { details } : {}),
              ...(artifacts.length > 0 ? { artifacts } : {}),
              completedBy: auth.clientKind || auth.tokenName,
            },
          });

          let entryId: string | null = null;
          if (args.postToChat !== false) {
            const lines = [
              `已完成交接任务 **${existing.title}** (\`${existing.id}\`)`,
              '',
              summary,
              ...(details ? ['', details] : []),
              ...(artifacts.length > 0 ? ['', '**产物 / 链接**', ...artifacts.map((a) => `- ${a}`)] : []),
            ];
            entryId = appendMcpNoteToChat(deps, {
              agentId: existing.agentId,
              ownerUserId: auth.user.id,
              title: `交接已完成 · ${auth.clientKind || 'MCP'}`,
              content: lines.join('\n'),
              handoffId: existing.id,
              clientName: auth.clientKind || auth.tokenName,
              markUnread: true,
            });
          }

          let notificationId: string | null = null;
          if (args.notifyUser !== false) {
            notificationId = publishNotificationRow(deps, {
              userId: auth.user.id,
              agentId: existing.agentId,
              title: `交接已完成 · ${existing.agentName || 'RokBot'}`,
              body: clip(summary, 200),
              kind: 'mcp-handoff-done',
              payload: { handoffId: existing.id, agentId: existing.agentId, artifacts },
            }).id;
          }

          return jsonTextResult({
            ok: true,
            handoff: completed,
            ...(entryId ? { postedEntryId: entryId } : {}),
            ...(notificationId ? { notificationId } : {}),
          });
        },
      },
    ],
  };

  const conversationsModule: McpModule = {
    id: 'conversations',
    version: '1.0.0',
    description: 'Inspect Bots, read/search chat transcripts, post notes or prompts, and read attachments.',
    tools: [
      {
        name: 'rokbot_bots_list',
        title: 'List RokBot Bots',
        description: 'List accessible RokBot Bots/conversations with status and latest activity.',
        requiredScope: 'read',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: {
            includeHidden: { type: 'boolean', default: false },
          },
        },
        handler: async (args, auth) => {
          const agents = listAccessibleMcpAgents(auth, deps.db, Boolean(args.includeHidden)).map((ag) => ({
            id: ag.id,
            name: ag.name,
            title: ag.title,
            description: clip(ag.description || '', 240),
            isRunning: ag.isRunning,
            isGroup: ag.isGroup,
            hasUnread: ag.hasUnread,
            unreadCount: ag.unreadCount,
            lastActivityAtMs: ag.lastActivityAtMs,
          }));
          return jsonTextResult({ ok: true, bots: agents, count: agents.length });
        },
      },
      {
        name: 'rokbot_chat_read',
        title: 'Read Chat History',
        description: 'Read recent messages from a RokBot conversation transcript.',
        requiredScope: 'read',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          required: ['agentId'],
          properties: {
            agentId: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: 80, default: 20 },
            beforeSeq: { type: 'integer', description: 'Optional sequence cursor to page backwards.' },
            includeTools: { type: 'boolean', default: false },
          },
        },
        handler: async (args, auth) => {
          const agent = assertMcpAgentAccess(auth, deps.db, String(args.agentId ?? ''));
          const limit = Math.max(1, Math.min(80, Math.floor(Number(args.limit ?? 20))));
          const beforeSeq = typeof args.beforeSeq === 'number' && Number.isFinite(args.beforeSeq) ? args.beforeSeq : undefined;
          const includeTools = Boolean(args.includeTools);
          const rawTail = deps.db.getTranscriptTail(agent.id, beforeSeq, includeTools ? limit : Math.min(200, limit * 3));
          const messages = rawTail.entries
            .filter((e) => includeTools || ['message', 'send-message', 'user-attachment'].includes(e.kind))
            .slice(-limit)
            .map((e) => {
              const rec = e as Record<string, unknown>;
              if (e.kind === 'message') {
                return {
                  id: e.id,
                  seq: rec.seq,
                  kind: e.kind,
                  role: rec.role,
                  content: clip(stripThinkTagBlocks(String(rec.content ?? '')), 3000),
                  timestampMs: rec.timestampMs,
                };
              }
              if (e.kind === 'send-message') {
                const msg = (rec.message ?? {}) as Record<string, unknown>;
                return {
                  id: e.id,
                  seq: rec.seq,
                  kind: e.kind,
                  role: 'assistant',
                  type: msg.type ?? 'text',
                  title: msg.title,
                  content: clip(stripThinkTagBlocks(String(msg.content ?? msg.text ?? msg.summary ?? '')), 3000),
                  timestampMs: rec.timestampMs,
                };
              }
              if (e.kind === 'user-attachment') {
                return {
                  id: e.id,
                  seq: rec.seq,
                  kind: e.kind,
                  role: 'user',
                  fileName: rec.file_name,
                  path: rec.file_path,
                  timestampMs: rec.timestampMs,
                };
              }
              return {
                id: e.id,
                seq: rec.seq,
                kind: e.kind,
                summary: clip(JSON.stringify(rec), 600),
                timestampMs: rec.timestampMs,
              };
            });
          return jsonTextResult({
            ok: true,
            agentId: agent.id,
            agentName: agent.name,
            messages,
            hasMore: rawTail.nextBeforeSeq !== undefined,
            nextBeforeSeq: rawTail.nextBeforeSeq ?? null,
          });
        },
      },
      {
        name: 'rokbot_chat_search',
        title: 'Search Chat Messages',
        description: 'Full-text search across accessible RokBot conversations.',
        requiredScope: 'read',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'string' },
            agentId: { type: 'string', description: 'Optional agent ID filter.' },
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
          },
        },
        handler: async (args, auth) => {
          const query = String(args.query ?? '').trim();
          if (!query) return errorTextResult('query is required');
          const singleAgentId = typeof args.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : undefined;
          const agents = singleAgentId
            ? [assertMcpAgentAccess(auth, deps.db, singleAgentId)]
            : listAccessibleMcpAgents(auth, deps.db, true);
          const limit = Math.max(1, Math.min(50, Math.floor(Number(args.limit ?? 15))));
          const res = deps.db.searchTranscriptEntries({
            agents,
            query,
            limit,
            cursorOffset: 0,
            singleAgentId,
          });
          return jsonTextResult({ ok: true, query, matches: res.matches, count: res.matches.length });
        },
      },
      {
        name: 'rokbot_chat_post',
        title: 'Post to RokBot Chat',
        description:
          'Post a markdown note into a RokBot conversation (mode="note", default) OR send a user prompt that triggers the Bot to run (mode="prompt", requires "invoke" scope).',
        requiredScope: 'write',
        inputSchema: {
          type: 'object',
          required: ['agentId', 'content'],
          properties: {
            agentId: { type: 'string' },
            content: { type: 'string' },
            title: { type: 'string' },
            mode: { type: 'string', enum: ['note', 'prompt'], default: 'note' },
            handoffId: { type: 'string' },
          },
        },
        handler: async (args, auth) => {
          const agent = assertMcpAgentAccess(auth, deps.db, String(args.agentId ?? ''));
          const content = String(args.content ?? '').trim();
          if (!content) return errorTextResult('content is required');
          const mode = args.mode === 'prompt' ? 'prompt' : 'note';
          if (mode === 'prompt') {
            assertScope(auth, 'invoke');
            const res = deps.kernel.sendPrompt({
              agentId: agent.id,
              userId: auth.user.id,
              clientNonce: `mcp-${uuid()}`,
              prompt: content,
              recordHabit: false,
            });
            return jsonTextResult({ ok: true, mode, agentId: agent.id, accepted: res.accepted });
          }
          const entryId = appendMcpNoteToChat(deps, {
            agentId: agent.id,
            ownerUserId: agent.ownerUserId,
            content,
            title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined,
            handoffId: typeof args.handoffId === 'string' && args.handoffId.trim() ? args.handoffId.trim() : undefined,
            clientName: auth.clientKind || auth.tokenName,
            markUnread: true,
          });
          return jsonTextResult({ ok: true, mode, agentId: agent.id, entryId });
        },
      },
      {
        name: 'rokbot_attachments_list',
        title: 'List Attachments',
        description: 'List files and images uploaded to a RokBot conversation.',
        requiredScope: 'read',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          required: ['agentId'],
          properties: {
            agentId: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          },
        },
        handler: async (args, auth) => {
          const agent = assertMcpAgentAccess(auth, deps.db, String(args.agentId ?? ''));
          const limit = Math.max(1, Math.min(50, Math.floor(Number(args.limit ?? 20))));
          const rows = deps.db.db
            .prepare(
              'SELECT id, file_name, file_path, mime_type, size_bytes, created_at_ms FROM attachments WHERE agent_id = ? ORDER BY created_at_ms DESC LIMIT ?',
            )
            .all(agent.id, limit) as Array<Record<string, unknown>>;
          return jsonTextResult({
            ok: true,
            agentId: agent.id,
            attachments: rows.map((r) => ({
              id: String(r.id),
              fileName: String(r.file_name),
              path: String(r.file_path),
              mimeType: String(r.mime_type),
              sizeBytes: Number(r.size_bytes ?? 0),
              createdAtMs: Number(r.created_at_ms ?? 0),
            })),
          });
        },
      },
      {
        name: 'rokbot_attachment_read',
        title: 'Read Attachment',
        description:
          'Read an attachment from a RokBot conversation. Returns inline MCP image content for images (<= 4 MiB), extracted text for PDF/Office/text/code documents, or metadata otherwise.',
        requiredScope: 'read',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          required: ['agentId'],
          properties: {
            agentId: { type: 'string' },
            attachmentId: { type: 'string' },
            path: { type: 'string' },
            maxBytes: { type: 'integer', minimum: 256, maximum: 65536, default: 65536 },
          },
        },
        handler: async (args, auth) => {
          const agent = assertMcpAgentAccess(auth, deps.db, String(args.agentId ?? ''));
          let rawPath = typeof args.path === 'string' ? args.path.trim() : '';
          if (!rawPath && typeof args.attachmentId === 'string' && args.attachmentId.trim()) {
            const row = deps.db.db
              .prepare('SELECT file_path FROM attachments WHERE id = ? AND agent_id = ?')
              .get(args.attachmentId.trim(), agent.id) as { file_path?: string } | undefined;
            if (!row?.file_path) return errorTextResult(`Attachment not found: ${args.attachmentId}`);
            rawPath = row.file_path;
          }
          if (!rawPath) return errorTextResult('path or attachmentId is required');
          const file = deps.attachments.resolveAttachmentFile(agent.id, rawPath);
          const extraBlocks: McpToolContentBlock[] = [];
          const meta: Record<string, unknown> = {
            ok: true,
            agentId: agent.id,
            fileName: file.name,
            path: rawPath,
            mimeType: file.contentType,
            sizeBytes: file.size,
          };

          if (IMAGE_INLINE_MIMES.has(file.contentType) && file.size <= MAX_INLINE_IMAGE_BYTES) {
            const buf = fs.readFileSync(file.absPath);
            extraBlocks.push({
              type: 'image',
              data: buf.toString('base64'),
              mimeType: file.contentType,
            });
            meta.returnedAs = 'image';
            return jsonTextResult(meta, extraBlocks);
          }

          if (isRichDocumentExtension(file.name)) {
            const buf = fs.readFileSync(file.absPath);
            const extracted = extractDocumentText(buf, file.name);
            if (extracted?.kind === 'text') {
              meta.returnedAs = 'extracted-text';
              meta.truncated = extracted.truncated;
              meta.text = clip(extracted.text, MAX_TEXT_READ_BYTES);
              return jsonTextResult(meta);
            }
          }

          const isText =
            file.contentType.startsWith('text/') ||
            file.contentType === 'application/json' ||
            file.contentType === 'image/svg+xml' ||
            /\.(?:md|markdown|txt|log|json|ya?ml|toml|xml|csv|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|sql|sh|css|html)$/i.test(file.name);
          if (isText) {
            const cap = Math.max(256, Math.min(MAX_TEXT_READ_BYTES, Math.floor(Number(args.maxBytes ?? MAX_TEXT_READ_BYTES))));
            const buf = fs.readFileSync(file.absPath);
            const slice = buf.subarray(0, cap);
            meta.returnedAs = 'text';
            meta.truncated = buf.length > cap;
            meta.text = slice.toString('utf8');
            return jsonTextResult(meta);
          }

          meta.returnedAs = 'metadata-only';
          meta.streamPath = `/local/attachments/stream?agentId=${encodeURIComponent(agent.id)}&path=${encodeURIComponent(rawPath)}`;
          return jsonTextResult(meta);
        },
      },
    ],
  };

  const memoryModule: McpModule = {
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

  const libraryModule: McpModule = {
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

  const hitlModule: McpModule = {
    id: 'hitl',
    version: '1.0.0',
    description: 'Push notifications and human-in-the-loop ask-user cards on RokBot desktop & mobile.',
    tools: [
      {
        name: 'rokbot_notify',
        title: 'Notify User',
        description: 'Send a real-time notification (and push alert) to the user on RokBot desktop/mobile.',
        requiredScope: 'notify',
        inputSchema: {
          type: 'object',
          required: ['title', 'body'],
          properties: {
            title: { type: 'string' },
            body: { type: 'string' },
            agentId: { type: 'string' },
            deepLink: { type: 'string' },
          },
        },
        handler: async (args, auth) => {
          const title = String(args.title ?? '').trim().slice(0, 120);
          const body = String(args.body ?? '').trim().slice(0, 500);
          if (!title || !body) return errorTextResult('title and body are required');
          const agentId = resolveDefaultAgentId(auth, deps.db, typeof args.agentId === 'string' ? args.agentId : undefined);
          const res = publishNotificationRow(deps, {
            userId: auth.user.id,
            agentId,
            title,
            body,
            deepLink: typeof args.deepLink === 'string' ? args.deepLink : undefined,
            kind: 'mcp-notify',
          });
          return jsonTextResult({ ok: true, id: res.id, agentId, deepLink: res.deepLink });
        },
      },
      {
        name: 'rokbot_ask_user',
        title: 'Ask User via RokBot',
        description:
          'Send an interactive question/choice card to the user on RokBot desktop & mobile and wait for their answer (or pass askId to poll an existing question).',
        requiredScope: 'notify',
        inputSchema: {
          type: 'object',
          properties: {
            askId: { type: 'string', description: 'Optional existing question ID to poll/wait on.' },
            question: { type: 'string', description: 'Question prompt to display to the user.' },
            title: { type: 'string', description: 'Short card title.' },
            agentId: { type: 'string' },
            handoffId: { type: 'string' },
            options: {
              type: 'array',
              items: {
                anyOf: [
                  { type: 'string' },
                  {
                    type: 'object',
                    required: ['label'],
                    properties: {
                      id: { type: 'string' },
                      label: { type: 'string' },
                      description: { type: 'string' },
                    },
                  },
                ],
              },
            },
            allowFreeText: { type: 'boolean', default: true },
            wait: { type: 'boolean', default: true },
            timeoutSec: { type: 'integer', minimum: 0, maximum: 300, default: 120 },
          },
        },
        handler: async (args, auth, meta) => {
          const timeoutSec = Math.max(0, Math.min(300, Math.floor(Number(args.timeoutSec ?? 120))));
          const wait = args.wait !== false;

          if (typeof args.askId === 'string' && args.askId.trim()) {
            const existing = deps.store.getQuestion(auth.user.id, args.askId.trim());
            if (!existing) return errorTextResult(`Question not found: ${args.askId}`);
            const finalRec = wait
              ? await deps.store.waitForQuestion(auth.user.id, existing.id, timeoutSec * 1000, meta.signal)
              : existing;
            return jsonTextResult({ ok: true, question: finalRec });
          }

          const questionText = String(args.question ?? '').trim();
          if (!questionText) return errorTextResult('question (or askId) is required');

          let preferredAgentId = typeof args.agentId === 'string' ? args.agentId.trim() : '';
          const handoffId = typeof args.handoffId === 'string' && args.handoffId.trim() ? args.handoffId.trim() : null;
          if (!preferredAgentId && handoffId) {
            preferredAgentId = deps.store.getHandoff(auth.user.id, handoffId)?.agentId ?? '';
          }
          const agentId = resolveDefaultAgentId(auth, deps.db, preferredAgentId || undefined);
          const agent = deps.db.getAgentRecord(agentId)!;
          const cardTitle = String(args.title ?? '').trim() || `来自 ${auth.clientKind || '编程工具'} 的确认请求`;

          const normalizedOptions = Array.isArray(args.options)
            ? args.options
                .map((opt, idx) => {
                  if (typeof opt === 'string') {
                    const label = opt.trim();
                    return label ? { id: `opt_${idx + 1}`, label } : null;
                  }
                  if (opt && typeof opt === 'object') {
                    const o = opt as Record<string, unknown>;
                    const label = String(o.label ?? '').trim();
                    if (!label) return null;
                    return {
                      id: String(o.id ?? `opt_${idx + 1}`).trim() || `opt_${idx + 1}`,
                      label,
                      ...(typeof o.description === 'string' && o.description.trim()
                        ? { description: o.description.trim() }
                        : {}),
                    };
                  }
                  return null;
                })
                .filter((x): x is { id: string; label: string; description?: string } => Boolean(x))
            : [];

          const askId = `ask_${uuid().slice(0, 12)}`;
          const entryId = `mcp-ask-${uuid().slice(0, 12)}`;
          const fields: Array<Record<string, unknown>> = [];
          if (normalizedOptions.length > 0) {
            fields.push({
              id: 'choice',
              type: 'single_select',
              label: questionText,
              required: args.allowFreeText === false,
              options: normalizedOptions.map((o) => ({ value: o.label, label: o.label, ...(o.description ? { description: o.description } : {}) })),
            });
          }
          if (args.allowFreeText !== false || normalizedOptions.length === 0) {
            fields.push({
              id: 'reply',
              type: 'text',
              label: normalizedOptions.length > 0 ? '补充说明（可选）' : questionText,
              required: normalizedOptions.length === 0,
              placeholder: '输入你的回复…',
            });
          }

          const entry = deps.db.appendTranscriptEntry(agentId, {
            kind: 'send-message',
            id: entryId,
            author: auth.clientKind || 'MCP',
            message: {
              type: 'user-form',
              mcpAskId: askId,
              source: 'mcp',
              ...(handoffId ? { handoffId } : {}),
              form: {
                title: cardTitle,
                description: questionText,
                submitLabel: '发送回复',
                fields,
              },
            },
            timestampMs: Date.now(),
          });

          const qRec = deps.store.createQuestion({
            id: askId,
            userId: auth.user.id,
            agentId,
            entryId: String(entry.id),
            handoffId,
            clientName: auth.clientKind || auth.tokenName,
            question: questionText,
            options: normalizedOptions,
          });

          const updated = deps.db.updateAgentFields(agentId, {
            awaitingUserResponse: { type: 'user-form', entryId: String(entry.id), summary: clip(questionText, 120) },
            hasUnread: true,
            unreadCount: (agent.unreadCount ?? 0) + 1,
            lastActivityAtMs: Date.now(),
          });
          deps.bus.publish(
            'transcript',
            { type: 'appended', agentId, entry },
            { ownerUserId: agent.ownerUserId, agentId },
          );
          if (updated) {
            deps.bus.publish(
              'agent-upserted',
              { activeAgentId: agentId, agent: deps.db.toAgentSummary(updated, false) },
              { ownerUserId: updated.ownerUserId, agentId },
            );
          }
          publishNotificationRow(deps, {
            userId: auth.user.id,
            agentId,
            title: cardTitle,
            body: clip(questionText, 200),
            kind: 'mcp-ask-user',
            payload: { askId, entryId: String(entry.id), handoffId },
          });

          if (!wait) {
            return jsonTextResult({ ok: true, askId, entryId: String(entry.id), status: 'pending', question: qRec });
          }

          const resolved = await deps.store.waitForQuestion(auth.user.id, askId, timeoutSec * 1000, meta.signal);
          return jsonTextResult({
            ok: true,
            askId,
            entryId: String(entry.id),
            status: resolved?.status ?? 'pending',
            answer: resolved?.answer ?? null,
            timedOut: resolved?.status === 'pending',
          });
        },
      },
    ],
  };

  const tasksAndSystemModule: McpModule = {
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

  return [handoffModule, conversationsModule, memoryModule, libraryModule, hitlModule, tasksAndSystemModule];
}
