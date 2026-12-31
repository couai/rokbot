import type { HostDatabase } from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import {
  assertMcpAgentAccess,
  errorTextResult,
  jsonTextResult,
  listAccessibleMcpAgents,
  type McpAuthContext,
  type McpModule,
} from '../types.js';
import type { BuiltinMcpToolDeps } from './deps.js';
import { clip, publishNotificationRow } from './shared.js';

const MAX_PENDING_QUESTIONS_PER_USER = 20;
const MAX_PENDING_QUESTIONS_PER_AGENT = 10;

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

export function createHitlModule(deps: BuiltinMcpToolDeps): McpModule {
  return {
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
          const pendingForUser = (
            deps.db.db
              .prepare("SELECT COUNT(*) as cnt FROM mcp_user_questions WHERE user_id = ? AND status = 'pending'")
              .get(auth.user.id) as { cnt: number }
          ).cnt;
          if (pendingForUser >= MAX_PENDING_QUESTIONS_PER_USER) {
            return errorTextResult(
              `Too many pending ask-user questions for user (limit ${MAX_PENDING_QUESTIONS_PER_USER})`,
            );
          }
          const pendingForAgent = (
            deps.db.db
              .prepare("SELECT COUNT(*) as cnt FROM mcp_user_questions WHERE agent_id = ? AND status = 'pending'")
              .get(agentId) as { cnt: number }
          ).cnt;
          if (pendingForAgent >= MAX_PENDING_QUESTIONS_PER_AGENT) {
            return errorTextResult(
              `Too many pending ask-user questions for bot ${agentId} (limit ${MAX_PENDING_QUESTIONS_PER_AGENT})`,
            );
          }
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
            status: resolved?.status ?? 'expired',
            answer: resolved?.answer ?? null,
            timedOut: resolved?.status === 'expired',
          });
        },
      },
    ],
  };
}
