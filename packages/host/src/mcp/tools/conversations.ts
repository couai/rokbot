import fs from 'node:fs';
import { stripThinkTagBlocks } from '../../kernel/providers/think-tag-filter.js';
import { extractDocumentTextAsync, isRichDocumentExtension, MAX_DOC_EXTRACT_BYTES } from '../../util/doc-extract.js';
import { uuid } from '../../util/ids.js';
import {
  assertMcpAgentAccess,
  assertScope,
  errorTextResult,
  jsonTextResult,
  listAccessibleMcpAgents,
  type McpModule,
  type McpToolContentBlock,
} from '../types.js';
import type { BuiltinMcpToolDeps } from './deps.js';
import { appendMcpNoteToChat, clip } from './shared.js';

const IMAGE_INLINE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_READ_BYTES = 64 * 1024;

async function readBoundedAsync(absPath: string, maxBytes: number): Promise<Buffer> {
  const handle = await fs.promises.open(absPath, 'r');
  try {
    const chunkSize = Math.min(256 * 1024, maxBytes);
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < maxBytes) {
      const toRead = Math.min(chunkSize, maxBytes - total);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, total);
      if (bytesRead <= 0) break;
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function createConversationsModule(deps: BuiltinMcpToolDeps): McpModule {
  return {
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
        handler: async (args, auth, ctx) => {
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
        handler: async (args, auth, ctx) => {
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
            includeArchived: { type: 'boolean', default: false },
          },
        },
        handler: async (args, auth, ctx) => {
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
            includeArchived: Boolean(args.includeArchived),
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
        handler: async (args, auth, ctx) => {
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
        handler: async (args, auth, ctx) => {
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
        handler: async (args, auth, ctx) => {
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
          const file = await deps.attachments.resolveAttachmentFileAsync(agent.id, rawPath);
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
            const buf = await readBoundedAsync(file.absPath, MAX_INLINE_IMAGE_BYTES + 1);
            if (buf.length <= MAX_INLINE_IMAGE_BYTES) {
              extraBlocks.push({
                type: 'image',
                data: buf.toString('base64'),
                mimeType: file.contentType,
              });
              meta.returnedAs = 'image';
              return jsonTextResult(meta, extraBlocks);
            }
          }

          if (isRichDocumentExtension(file.name)) {
            if (file.size <= MAX_DOC_EXTRACT_BYTES) {
              const buf = await readBoundedAsync(file.absPath, MAX_DOC_EXTRACT_BYTES + 1);
              if (buf.length <= MAX_DOC_EXTRACT_BYTES) {
                const extracted = await extractDocumentTextAsync(buf, file.name, { signal: ctx?.signal });
                if (extracted?.kind === 'text') {
                  meta.returnedAs = 'extracted-text';
                  meta.truncated = extracted.truncated;
                  meta.text = clip(extracted.text, MAX_TEXT_READ_BYTES);
                  return jsonTextResult(meta);
                }
              }
            }
          }

          const isText =
            file.contentType.startsWith('text/') ||
            file.contentType === 'application/json' ||
            file.contentType === 'image/svg+xml' ||
            /\.(?:md|markdown|txt|log|json|ya?ml|toml|xml|csv|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|sql|sh|css|html)$/i.test(file.name);
          if (isText) {
            const cap = Math.max(256, Math.min(MAX_TEXT_READ_BYTES, Math.floor(Number(args.maxBytes ?? MAX_TEXT_READ_BYTES))));
            const buf = await readBoundedAsync(file.absPath, cap + 1);
            const slice = buf.subarray(0, cap);
            meta.returnedAs = 'text';
            meta.truncated = file.size > cap || buf.length > cap;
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
}
