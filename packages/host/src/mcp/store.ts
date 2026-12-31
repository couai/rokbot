import crypto from 'node:crypto';
import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import { stripThinkTagBlocks } from '../kernel/providers/think-tag-filter.js';
import type { HostDatabase } from '../storage/db.js';
import { HttpError } from '../util/http.js';
import { sha256Hex, uuid } from '../util/ids.js';
import {
  ALL_MCP_SCOPES,
  DEFAULT_MCP_SCOPES,
  normalizeScopes,
  type McpAuthContext,
  type McpHandoffAttachment,
  type McpHandoffContext,
  type McpHandoffMessage,
  type McpHandoffRecord,
  type McpScope,
  type McpTokenRecord,
  type McpUserQuestionRecord,
} from './types.js';

const HANDOFF_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MCP_TOKEN_PREFIX = 'rbk_mcp_';
const MCP_TOKEN_TOUCH_THROTTLE_MS = 60_000;
const MAX_TOKEN_TOUCH_CACHE = 1024;
const OFF_CHAT_PREFIXES = ['voice:', 'meeting:', 'meeting-request:'];

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function clip(text: string, maxChars: number): string {
  const s = text.trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

function singleLine(text: string, maxChars: number): string {
  return clip(text.replace(/\s+/g, ' '), maxChars);
}

function extractEntryText(entry: TolerantTranscriptEntry): { role: 'user' | 'assistant'; text: string } | null {
  if (!entry || typeof entry !== 'object') return null;
  if ((entry as { branched?: boolean }).branched === true) return null;
  if (entry.kind === 'message') {
    const rec = entry as { role?: string; content?: unknown; channel?: string; toAgent?: unknown; fromAgent?: unknown };
    if (typeof rec.channel === 'string' && OFF_CHAT_PREFIXES.some((p) => rec.channel!.startsWith(p))) return null;
    if (rec.toAgent != null || rec.fromAgent != null) return null;
    if (rec.role !== 'user' && rec.role !== 'assistant') return null;
    const text = stripThinkTagBlocks(String(rec.content ?? '')).trim();
    if (!text) return null;
    return { role: rec.role, text };
  }
  if (entry.kind === 'send-message') {
    const sm = entry as { channel?: string; message?: Record<string, unknown> };
    const msg = sm.message ?? {};
    const msgType = String(msg.type ?? '');
    if (['approval', 'approval-request', 'auto-review-approval', 'local-tool-permission', 'connector-grant', 'device-action-approval'].includes(msgType)) {
      return null;
    }
    const ch = (typeof msg.channel === 'string' ? msg.channel : undefined) ?? sm.channel;
    if (typeof ch === 'string' && OFF_CHAT_PREFIXES.some((p) => ch.startsWith(p))) return null;
    if (msgType === 'user-form') {
      const form = (msg.form ?? msg) as { title?: unknown; description?: unknown };
      const t = [String(form.title ?? ''), String(form.description ?? '')].filter(Boolean).join(': ').trim();
      return t ? { role: 'assistant', text: `[Form] ${t}` } : null;
    }
    const text = stripThinkTagBlocks(String(msg.content ?? msg.text ?? msg.summary ?? msg.title ?? '')).trim();
    if (!text) return null;
    return { role: 'assistant', text };
  }
  if (entry.kind === 'user-attachment') {
    const att = entry as { file_name?: string; file_path?: string; caption?: string };
    const label = att.caption?.trim() || att.file_name?.trim() || path.basename(String(att.file_path ?? 'attachment'));
    return { role: 'user', text: `[Attachment: ${label}]` };
  }
  return null;
}

export class McpStore {
  private readonly questionWaiters = new Map<string, Set<(rec: McpUserQuestionRecord) => void>>();
  private readonly lastTokenTouchAtMs = new Map<string, number>();

  constructor(private readonly db: HostDatabase, private readonly bus?: EventBus) {
    this.expireOrphanedQuestions();
  }

  /* -------------------------------- Tokens -------------------------------- */

  private mapTokenRow(row: Record<string, unknown>): McpTokenRecord {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      name: String(row.name),
      clientKind: String(row.client_kind ?? 'generic'),
      tokenPrefix: String(row.token_prefix ?? ''),
      scopes: normalizeScopes(safeJsonParse<unknown>(row.scopes_json, [...DEFAULT_MCP_SCOPES])),
      allowedAgentIds:
        row.allowed_agent_ids_json == null
          ? null
          : safeJsonParse<string[]>(row.allowed_agent_ids_json, []).filter((x) => typeof x === 'string' && x.trim()),
      lastUsedAtMs: row.last_used_at_ms == null ? null : Number(row.last_used_at_ms),
      expiresAtMs: row.expires_at_ms == null ? null : Number(row.expires_at_ms),
      revokedAtMs: row.revoked_at_ms == null ? null : Number(row.revoked_at_ms),
      createdAtMs: Number(row.created_at_ms ?? 0),
    };
  }

  createToken(
    userId: string,
    opts: {
      name?: string;
      clientKind?: string;
      scopes?: McpScope[];
      allowedAgentIds?: string[] | null;
      expiresInDays?: number | null;
    } = {},
  ): { record: McpTokenRecord; token: string } {
    const raw = `${MCP_TOKEN_PREFIX}${crypto.randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(raw);
    const tokenPrefix = raw.slice(0, 14);
    const id = `mcpt-${uuid().slice(0, 10)}`;
    const now = Date.now();
    const clientKind = String(opts.clientKind ?? 'generic').trim().slice(0, 48) || 'generic';
    const name = String(opts.name ?? `${clientKind} token`).trim().slice(0, 100) || 'MCP Token';
    const scopes = normalizeScopes(opts.scopes ?? [...DEFAULT_MCP_SCOPES]);
    const allowedAgentIds =
      Array.isArray(opts.allowedAgentIds) && opts.allowedAgentIds.length > 0
        ? [...new Set(opts.allowedAgentIds.map((x) => String(x).trim()).filter(Boolean))]
        : null;
    const expiresAtMs =
      typeof opts.expiresInDays === 'number' && Number.isFinite(opts.expiresInDays) && opts.expiresInDays > 0
        ? now + Math.round(opts.expiresInDays * 24 * 60 * 60 * 1000)
        : null;

    this.db.db
      .prepare(
        `INSERT INTO mcp_tokens (
           id, user_id, name, client_kind, token_prefix, token_hash,
           scopes_json, allowed_agent_ids_json, last_used_at_ms, expires_at_ms, revoked_at_ms, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
      )
      .run(
        id,
        userId,
        name,
        clientKind,
        tokenPrefix,
        tokenHash,
        JSON.stringify(scopes),
        allowedAgentIds ? JSON.stringify(allowedAgentIds) : null,
        expiresAtMs,
        now,
      );

    const row = this.db.db.prepare('SELECT * FROM mcp_tokens WHERE id = ?').get(id) as Record<string, unknown>;
    return { record: this.mapTokenRow(row), token: raw };
  }

  listTokens(userId: string): McpTokenRecord[] {
    const rows = this.db.db
      .prepare('SELECT * FROM mcp_tokens WHERE user_id = ? ORDER BY created_at_ms DESC')
      .all(userId) as Record<string, unknown>[];
    return rows.map((r) => this.mapTokenRow(r));
  }

  revokeToken(userId: string, tokenId: string): boolean {
    this.lastTokenTouchAtMs.delete(tokenId);
    const res = this.db.db
      .prepare('UPDATE mcp_tokens SET revoked_at_ms = ? WHERE id = ? AND user_id = ? AND revoked_at_ms IS NULL')
      .run(Date.now(), tokenId, userId);
    return res.changes > 0;
  }

  revokeAllTokensForUser(userId: string): string[] {
    const rows = this.db.db
      .prepare('SELECT id FROM mcp_tokens WHERE user_id = ? AND revoked_at_ms IS NULL')
      .all(userId) as Array<{ id: string }>;
    if (rows.length === 0) return [];
    const ids = rows.map((r) => String(r.id));
    for (const id of ids) this.lastTokenTouchAtMs.delete(id);
    this.db.db
      .prepare('UPDATE mcp_tokens SET revoked_at_ms = ? WHERE user_id = ? AND revoked_at_ms IS NULL')
      .run(Date.now(), userId);
    return ids;
  }

  authenticateBearer(rawToken: string): McpAuthContext | null {
    const trimmed = String(rawToken || '').trim();
    if (!trimmed) return null;
    const hash = sha256Hex(trimmed);
    const now = Date.now();

    const row = this.db.db
      .prepare('SELECT * FROM mcp_tokens WHERE token_hash = ?')
      .get(hash) as Record<string, unknown> | undefined;
    if (row) {
      if (row.revoked_at_ms != null) return null;
      if (row.expires_at_ms != null && Number(row.expires_at_ms) <= now) return null;
      const user = this.db.getUserById(String(row.user_id));
      if (!user) return null;
      const tokenId = String(row.id);
      const prevTouch =
        this.lastTokenTouchAtMs.get(tokenId) ??
        (row.last_used_at_ms == null ? 0 : Number(row.last_used_at_ms));
      if (!Number.isFinite(prevTouch) || now - prevTouch >= MCP_TOKEN_TOUCH_THROTTLE_MS) {
        try {
          this.db.db.prepare('UPDATE mcp_tokens SET last_used_at_ms = ? WHERE id = ?').run(now, tokenId);
          if (this.lastTokenTouchAtMs.size >= MAX_TOKEN_TOUCH_CACHE && !this.lastTokenTouchAtMs.has(tokenId)) {
            const oldest = this.lastTokenTouchAtMs.keys().next().value;
            if (oldest !== undefined) this.lastTokenTouchAtMs.delete(oldest);
          }
          this.lastTokenTouchAtMs.delete(tokenId);
          this.lastTokenTouchAtMs.set(tokenId, now);
        } catch {
          // non-fatal
        }
      }
      const tokenRec = this.mapTokenRow(row);
      return {
        user,
        tokenId: tokenRec.id,
        tokenName: tokenRec.name,
        clientKind: tokenRec.clientKind,
        scopes: new Set(tokenRec.scopes),
        allowedAgentIds: tokenRec.allowedAgentIds ? new Set(tokenRec.allowedAgentIds) : null,
        via: 'mcp-token',
      };
    }

    // Fallback: normal RokBot device Bearer tokens also work out of the box
    const device = this.db.getDeviceByTokenHash(hash);
    if (!device) return null;
    const user = this.db.getUserById(device.userId);
    if (!user) return null;
    if (
      user.role === 'admin' &&
      !device.adminTrusted &&
      (device.platform === 'harmonyos' || device.clientKind === 'harmonyos')
    ) {
      return null;
    }
    this.db.touchDevice(device.id);
    const scopes = new Set<McpScope>(
      user.role === 'admin'
        ? [...ALL_MCP_SCOPES]
        : ALL_MCP_SCOPES.filter((s) => s !== 'admin'),
    );
    return {
      user,
      tokenId: null,
      tokenName: `device:${device.deviceName}`,
      clientKind: device.clientKind || device.platform,
      scopes,
      allowedAgentIds: null,
      via: 'device-token',
    };
  }

  /* ------------------------------- Handoffs ------------------------------- */

  private mapHandoffRow(row: Record<string, unknown>): McpHandoffRecord {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      agentId: String(row.agent_id),
      agentName: String(row.agent_name ?? ''),
      entryId: row.entry_id == null ? null : String(row.entry_id),
      targetTool: String(row.target_tool ?? 'any'),
      title: String(row.title ?? ''),
      summary: String(row.summary ?? ''),
      prompt: String(row.prompt ?? ''),
      context: safeJsonParse<McpHandoffContext>(row.context_json, { recentMessages: [], attachments: [] }),
      status: String(row.status ?? 'pending') as McpHandoffRecord['status'],
      claimedBy: row.claimed_by == null ? null : String(row.claimed_by),
      externalSessionId: row.external_session_id == null ? null : String(row.external_session_id),
      resultSummary: row.result_summary == null ? null : String(row.result_summary),
      result: row.result_json == null ? null : safeJsonParse<Record<string, unknown> | null>(row.result_json, null),
      createdAtMs: Number(row.created_at_ms ?? 0),
      updatedAtMs: Number(row.updated_at_ms ?? 0),
      expiresAtMs: row.expires_at_ms == null ? null : Number(row.expires_at_ms),
    };
  }

  buildHandoffFromAgent(params: {
    userId: string;
    userRole: 'admin' | 'member';
    agentId: string;
    entryId?: string | null;
    text?: string | null;
    targetTool?: string | null;
    title?: string | null;
    recentLimit?: number;
    extra?: Record<string, unknown>;
  }): McpHandoffRecord & { mcpPrompt: string; plainPrompt: string } {
    const agent = this.db.canUserAccessAgent(params.userId, params.userRole, params.agentId);
    if (!agent) {
      throw new HttpError(404, `Agent not found: ${params.agentId}`);
    }

    const recentLimit = Math.max(2, Math.min(30, Number(params.recentLimit ?? 14)));
    const tail = this.db.getTranscriptTail(agent.id, undefined, 80).entries;
    const extracted: McpHandoffMessage[] = [];
    const seenAttPaths = new Set<string>();
    const attachments: McpHandoffAttachment[] = [];

    for (const entry of tail) {
      if (entry.kind === 'user-attachment') {
        const a = entry as { id?: string; file_path?: string; file_name?: string; mime_type?: string; contentType?: string };
        const p = String(a.file_path ?? '').trim();
        if (p && !seenAttPaths.has(p)) {
          seenAttPaths.add(p);
          attachments.push({
            id: a.id,
            fileName: String(a.file_name ?? path.basename(p)),
            path: p,
            mimeType: a.mime_type || a.contentType,
          });
        }
      } else if (entry.kind === 'send-message') {
        const atts = Array.isArray((entry as { message?: { attachments?: unknown[] } }).message?.attachments)
          ? ((entry as { message?: { attachments?: Array<Record<string, unknown>> } }).message!.attachments!)
          : [];
        for (const a of atts) {
          const p = String(a?.path ?? a?.file_path ?? '').trim();
          if (p && !seenAttPaths.has(p)) {
            seenAttPaths.add(p);
            attachments.push({
              id: typeof a.id === 'string' ? a.id : undefined,
              fileName: String(a.fileName ?? a.name ?? path.basename(p)),
              path: p,
              mimeType: typeof a.mimeType === 'string' ? a.mimeType : undefined,
              sizeBytes: typeof a.size === 'number' ? a.size : undefined,
            });
          }
        }
      }
      const parsed = extractEntryText(entry);
      if (parsed) {
        extracted.push({
          id: entry.id,
          role: parsed.role,
          content: clip(parsed.text, 1200),
          timestampMs: Number((entry as { timestampMs?: number }).timestampMs ?? 0) || undefined,
        });
      }
    }

    // Also include recent uploaded files from attachments table
    try {
      const attRows = this.db.db
        .prepare('SELECT id, file_name, file_path, mime_type, size_bytes FROM attachments WHERE agent_id = ? ORDER BY created_at_ms DESC LIMIT 10')
        .all(agent.id) as Array<{ id: string; file_name: string; file_path: string; mime_type: string; size_bytes: number }>;
      for (const r of attRows) {
        const key = r.file_path || r.file_name;
        if (key && !seenAttPaths.has(key)) {
          seenAttPaths.add(key);
          attachments.push({
            id: r.id,
            fileName: r.file_name,
            path: r.file_path,
            mimeType: r.mime_type,
            sizeBytes: Number(r.size_bytes ?? 0),
          });
        }
      }
    } catch {
      // tolerate older DB schema
    }

    // Trim recent messages to stay within ~8000 chars total
    const recentMessages: McpHandoffMessage[] = [];
    let totalChars = 0;
    for (let i = extracted.length - 1; i >= 0 && recentMessages.length < recentLimit; i--) {
      const msg = extracted[i]!;
      if (totalChars + msg.content.length > 8000 && recentMessages.length >= 2) break;
      recentMessages.unshift(msg);
      totalChars += msg.content.length;
    }

    let clickedText = String(params.text ?? '').trim();
    if (!clickedText && params.entryId) {
      const entry = this.db.getTranscriptEntry(agent.id, params.entryId);
      const parsed = entry ? extractEntryText(entry) : null;
      if (parsed) clickedText = parsed.text;
    }
    if (!clickedText && recentMessages.length > 0) {
      clickedText = recentMessages[recentMessages.length - 1]!.content;
    }

    const id = `ho_${crypto.randomBytes(6).toString('hex')}`;
    const targetTool = String(params.targetTool ?? 'any').trim().slice(0, 48) || 'any';
    const title = singleLine(
      String(params.title ?? '').trim() || clickedText || `${agent.name} 交接任务`,
      96,
    );
    const summary = singleLine(clickedText || title, 280);

    const previewLines = recentMessages
      .slice(-3)
      .map((m) => `- ${m.role === 'user' ? 'User' : agent.name}: ${singleLine(m.content, 160)}`);
    const attNote =
      attachments.length > 0
        ? `\n附件 (${attachments.length}): ${attachments.slice(0, 5).map((a) => a.fileName).join(', ')}`
        : '';

    const mcpPrompt = [
      `[RokBot Handoff: ${id} | Bot: ${agent.name} (${agent.id})]`,
      `请先调用 MCP 工具 rokbot_handoff_get(handoffId: "${id}") 获取完整对话上下文与附件；完成后调用 rokbot_handoff_complete(handoffId: "${id}", summary: "...") 将结果回传给 RokBot。`,
      '',
      clickedText ? `核心任务:\n${clip(clickedText, 900)}` : `核心任务: ${title}`,
      ...(previewLines.length > 0 ? ['', '最近上下文摘要:', ...previewLines] : []),
      ...(attNote ? [attNote] : []),
    ].join('\n');

    const plainPrompt = [
      `[RokBot 上下文交接 · ${agent.name}]`,
      clickedText ? `\n任务内容:\n${clip(clickedText, 2400)}` : '',
      recentMessages.length > 0
        ? `\n最近对话记录:\n${recentMessages.map((m) => `${m.role === 'user' ? 'User' : agent.name}: ${clip(m.content, 600)}`).join('\n\n')}`
        : '',
      attNote ? `\n${attNote.trim()}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const context: McpHandoffContext = {
      agentTitle: agent.title || undefined,
      agentDescription: agent.description ? clip(agent.description, 400) : undefined,
      clickedEntryId: params.entryId ?? null,
      clickedText: clickedText ? clip(clickedText, 4000) : undefined,
      recentMessages,
      attachments: attachments.slice(0, 20),
      ...(params.extra ? { extra: params.extra } : {}),
    };

    const now = Date.now();
    const expiresAtMs = now + HANDOFF_TTL_MS;
    this.db.db
      .prepare(
        `INSERT INTO mcp_handoffs (
           id, user_id, agent_id, agent_name, entry_id, target_tool, title, summary, prompt,
           context_json, status, claimed_by, external_session_id, result_summary, result_json,
           created_at_ms, updated_at_ms, expires_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        params.userId,
        agent.id,
        agent.name,
        params.entryId ?? null,
        targetTool,
        title,
        summary,
        mcpPrompt,
        JSON.stringify(context),
        now,
        now,
        expiresAtMs,
      );

    const row = this.db.db.prepare('SELECT * FROM mcp_handoffs WHERE id = ?').get(id) as Record<string, unknown>;
    return {
      ...this.mapHandoffRow(row),
      mcpPrompt,
      plainPrompt,
    };
  }

  getHandoff(userId: string, handoffIdOrLatest: string): McpHandoffRecord | null {
    const clean = String(handoffIdOrLatest || 'latest').trim();
    const now = Date.now();
    const row =
      !clean || clean === 'latest'
        ? (this.db.db
            .prepare(
              `SELECT * FROM mcp_handoffs
               WHERE user_id = ? AND status IN ('pending','claimed')
                 AND (expires_at_ms IS NULL OR expires_at_ms > ?)
               ORDER BY created_at_ms DESC LIMIT 1`,
            )
            .get(userId, now) as Record<string, unknown> | undefined)
        : (this.db.db
            .prepare('SELECT * FROM mcp_handoffs WHERE id = ? AND user_id = ?')
            .get(clean, userId) as Record<string, unknown> | undefined);
    return row ? this.mapHandoffRow(row) : null;
  }

  listHandoffs(
    userId: string,
    opts: { status?: string; agentId?: string; targetTool?: string; limit?: number } = {},
  ): McpHandoffRecord[] {
    const clauses = ['user_id = ?'];
    const params: unknown[] = [userId];
    if (opts.status && ['pending', 'claimed', 'completed', 'cancelled'].includes(opts.status)) {
      clauses.push('status = ?');
      params.push(opts.status);
    }
    if (opts.agentId?.trim()) {
      clauses.push('agent_id = ?');
      params.push(opts.agentId.trim());
    }
    if (opts.targetTool?.trim() && opts.targetTool !== 'all') {
      clauses.push('target_tool = ?');
      params.push(opts.targetTool.trim());
    }
    const limit = Math.max(1, Math.min(100, Math.floor(Number(opts.limit ?? 20))));
    params.push(limit);
    const rows = this.db.db
      .prepare(`SELECT * FROM mcp_handoffs WHERE ${clauses.join(' AND ')} ORDER BY created_at_ms DESC LIMIT ?`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapHandoffRow(r));
  }

  claimHandoff(
    userId: string,
    handoffId: string,
    claimedBy: string,
    externalSessionId?: string | null,
  ): McpHandoffRecord | null {
    return this.db.db.transaction(() => {
      const existing = this.getHandoff(userId, handoffId);
      if (!existing) return null;
      const now = Date.now();
      const res = this.db.db
        .prepare(
          `UPDATE mcp_handoffs
           SET status = 'claimed', claimed_by = ?, external_session_id = COALESCE(?, external_session_id), updated_at_ms = ?
           WHERE id = ? AND user_id = ? AND status IN ('pending')`,
        )
        .run(claimedBy.slice(0, 120), externalSessionId ?? null, now, existing.id, userId);
      if (res.changes <= 0) return null;
      return this.getHandoff(userId, existing.id);
    })();
  }

  completeHandoff(
    userId: string,
    handoffId: string,
    params: { summary: string; result?: Record<string, unknown> },
  ): McpHandoffRecord | null {
    return this.db.db.transaction(() => {
      const existing = this.getHandoff(userId, handoffId);
      if (!existing) return null;
      const now = Date.now();
      const res = this.db.db
        .prepare(
          `UPDATE mcp_handoffs
           SET status = 'completed', result_summary = ?, result_json = ?, updated_at_ms = ?
           WHERE id = ? AND user_id = ? AND status IN ('pending', 'claimed')`,
        )
        .run(
          params.summary.slice(0, 4000),
          params.result ? JSON.stringify(params.result) : null,
          now,
          existing.id,
          userId,
        );
      if (res.changes <= 0) return null;
      return this.getHandoff(userId, existing.id);
    })();
  }

  deleteHandoff(userId: string, handoffId: string): boolean {
    const res = this.db.db
      .prepare('DELETE FROM mcp_handoffs WHERE id = ? AND user_id = ?')
      .run(handoffId, userId);
    return res.changes > 0;
  }

  /* -------------------------- Ask-User Questions -------------------------- */

  private mapQuestionRow(row: Record<string, unknown>): McpUserQuestionRecord {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      agentId: String(row.agent_id),
      entryId: String(row.entry_id),
      handoffId: row.handoff_id == null ? null : String(row.handoff_id),
      clientName: String(row.client_name ?? ''),
      question: String(row.question ?? ''),
      options: safeJsonParse<Array<{ id: string; label: string; description?: string }>>(row.options_json, []),
      status: String(row.status ?? 'pending') as McpUserQuestionRecord['status'],
      answer: row.answer_json == null ? null : safeJsonParse<Record<string, unknown> | null>(row.answer_json, null),
      createdAtMs: Number(row.created_at_ms ?? 0),
      answeredAtMs: row.answered_at_ms == null ? null : Number(row.answered_at_ms),
    };
  }

  createQuestion(params: {
    id?: string;
    userId: string;
    agentId: string;
    entryId: string;
    handoffId?: string | null;
    clientName?: string;
    question: string;
    options: Array<{ id: string; label: string; description?: string }>;
  }): McpUserQuestionRecord {
    const id = params.id || `ask_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    this.db.db
      .prepare(
        `INSERT INTO mcp_user_questions (
           id, user_id, agent_id, entry_id, handoff_id, client_name,
           question, options_json, status, answer_json, created_at_ms, answered_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
      )
      .run(
        id,
        params.userId,
        params.agentId,
        params.entryId,
        params.handoffId ?? null,
        String(params.clientName ?? '').slice(0, 80),
        params.question.slice(0, 4000),
        JSON.stringify(params.options),
        now,
      );
    const row = this.db.db.prepare('SELECT * FROM mcp_user_questions WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapQuestionRow(row);
  }

  getQuestion(userId: string, askId: string): McpUserQuestionRecord | null {
    const row = this.db.db
      .prepare('SELECT * FROM mcp_user_questions WHERE id = ? AND user_id = ?')
      .get(askId, userId) as Record<string, unknown> | undefined;
    return row ? this.mapQuestionRow(row) : null;
  }

  private clearAwaitingForQuestion(agentId: string, entryId: string, now = Date.now()): void {
    try {
      const entry = this.db.getTranscriptEntry(agentId, entryId);
      if (entry && entry.kind === 'send-message') {
        const prevRes = (entry as { formResolution?: { status?: string } | null }).formResolution;
        if (!prevRes) {
          const updatedEntry = this.db.updateTranscriptEntry(agentId, {
            ...entry,
            formResolution: { status: 'expired', expiredAtMs: now },
          });
          const agForEvt = this.db.getAgentRecord(agentId);
          this.bus?.publish(
            'transcript',
            { type: 'updated', agentId, entry: updatedEntry },
            { ownerUserId: agForEvt?.ownerUserId, agentId },
          );
        }
      }
    } catch {
      // non-fatal
    }
    try {
      const agent = this.db.getAgentRecord(agentId);
      const awaiting = (agent?.awaitingUserResponse ?? null) as { entryId?: unknown } | null;
      if (agent && awaiting && awaiting.entryId === entryId) {
        const updatedAgent = this.db.updateAgentFields(agentId, { awaitingUserResponse: null });
        if (updatedAgent) {
          this.bus?.publish(
            'agent-upserted',
            { activeAgentId: agentId, agent: this.db.toAgentSummary(updatedAgent, false) },
            { ownerUserId: updatedAgent.ownerUserId, agentId },
          );
        }
      }
    } catch {
      // non-fatal
    }
  }

  expireOrphanedQuestions(): number {
    let rows: Array<{ id: string; agent_id: string; entry_id: string }> = [];
    try {
      rows = this.db.db
        .prepare("SELECT id, agent_id, entry_id FROM mcp_user_questions WHERE status = 'pending'")
        .all() as Array<{ id: string; agent_id: string; entry_id: string }>;
    } catch {
      return 0;
    }
    if (rows.length === 0) return 0;
    const now = Date.now();
    const res = this.db.db
      .prepare("UPDATE mcp_user_questions SET status = 'expired', answered_at_ms = ? WHERE status = 'pending'")
      .run(now);
    for (const r of rows) {
      this.clearAwaitingForQuestion(String(r.agent_id), String(r.entry_id), now);
    }
    return res.changes;
  }

  resolveQuestion(
    askId: string,
    resolution: { status: 'answered' | 'dismissed' | 'expired'; values?: Record<string, unknown> },
  ): McpUserQuestionRecord | null {
    const existing = this.db.db
      .prepare('SELECT * FROM mcp_user_questions WHERE id = ?')
      .get(askId) as Record<string, unknown> | undefined;
    if (!existing) return null;
    if (String(existing.status ?? '') !== 'pending') {
      return this.mapQuestionRow(existing);
    }
    const now = Date.now();
    const res = this.db.db
      .prepare(
        `UPDATE mcp_user_questions
         SET status = ?, answer_json = ?, answered_at_ms = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(
        resolution.status,
        resolution.values ? JSON.stringify(resolution.values) : null,
        now,
        askId,
      );
    const updatedRow = this.db.db
      .prepare('SELECT * FROM mcp_user_questions WHERE id = ?')
      .get(askId) as Record<string, unknown>;
    const updated = this.mapQuestionRow(updatedRow);
    if (res.changes > 0 && resolution.status === 'expired') {
      this.clearAwaitingForQuestion(updated.agentId, updated.entryId, now);
    }
    if (res.changes > 0) {
      const waiters = this.questionWaiters.get(askId);
      if (waiters) {
        this.questionWaiters.delete(askId);
        for (const fn of waiters) {
          try {
            fn(updated);
          } catch {
            // ignore waiter error
          }
        }
      }
    }
    return updated;
  }

  waitForQuestion(
    userId: string,
    askId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<McpUserQuestionRecord | null> {
    const current = this.getQuestion(userId, askId);
    if (!current || current.status !== 'pending') {
      return Promise.resolve(current);
    }
    if (signal?.aborted) {
      return Promise.resolve(this.resolveQuestion(askId, { status: 'expired' }) ?? this.getQuestion(userId, askId));
    }
    if (timeoutMs <= 0) {
      return Promise.resolve(current);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (rec: McpUserQuestionRecord | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        const set = this.questionWaiters.get(askId);
        if (set) {
          set.delete(onResolve);
          if (set.size === 0) this.questionWaiters.delete(askId);
        }
        resolve(rec);
      };
      const onResolve = (rec: McpUserQuestionRecord) => done(rec);
      const expireAndResolve = () => {
        const expired = this.resolveQuestion(askId, { status: 'expired' });
        done(expired ?? this.getQuestion(userId, askId));
      };
      const timer = setTimeout(expireAndResolve, timeoutMs);
      timer.unref?.();
      let set = this.questionWaiters.get(askId);
      if (!set) {
        set = new Set();
        this.questionWaiters.set(askId, set);
      }
      set.add(onResolve);
      const onAbort = () => expireAndResolve();
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
}
