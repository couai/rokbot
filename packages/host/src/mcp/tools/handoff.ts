import { errorTextResult, jsonTextResult, type McpModule } from '../types.js';
import type { BuiltinMcpToolDeps } from './deps.js';
import { appendMcpNoteToChat, clip, publishNotificationRow } from './shared.js';

export function createHandoffModule(deps: BuiltinMcpToolDeps): McpModule {
  return {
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
            handoff =
              deps.store.claimHandoff(auth.user.id, handoff.id, claimedBy, extId) ??
              deps.store.getHandoff(auth.user.id, handoff.id) ??
              handoff;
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
          if (!completed) {
            const latest = deps.store.getHandoff(auth.user.id, existing.id);
            return errorTextResult(
              latest
                ? `Handoff "${existing.id}" cannot be completed (status: ${latest.status})`
                : `Handoff not found: ${existing.id}`,
            );
          }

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
}
