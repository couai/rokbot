import type { EventBus } from '../../events/bus.js';
import type { HostDatabase } from '../../storage/db.js';
import { uuid } from '../../util/ids.js';
import type { ActiveAgentCall, VoiceCallTurnRecord } from '../voice-call-types.js';
import { isValidWavBuffer } from '../voice-synthesis.js';
import type { VoiceTurnServices } from '../voice-turn.js';
import { mergeVoiceCallTurns, receiptTurn } from './playback-turns.js';

const VOICE_CALL_DEDUPE_WINDOW_MS = 10_000;

export interface VoiceCallRecord {
  id: string;
  agentId: string;
  userId: string;
  startedAtMs: number;
  endedAtMs: number | null;
  durationMs: number;
  status: 'active' | 'completed' | 'failed';
  turns: VoiceCallTurnRecord[];
  summary: string;
  receiptEntryId: string | null;
  createdAtMs: number;
}

export type RecordVoiceCallParams = {
  agentId: string;
  userId: string;
  callId?: string;
  startedAtMs?: number;
  endedAtMs?: number;
  durationMs?: number;
  turns?: VoiceCallTurnRecord[];
  summary?: string;
  ending?: string;
  audioBase64?: string;
  dedupeWindowMs?: number;
  /** When true, only match an existing row by exact `callId`; never coalesce with another active or recent call. */
  authoritativeCallId?: boolean;
};

function isAutoVoiceSummary(summary: string): boolean {
  return /^Voice call \(\d+(?: turns?|s)\)$/.test(summary.trim());
}

export class VoiceCallReceipts {
  constructor(
    private readonly db: HostDatabase,
    private readonly activeCallsByAgent: ReadonlyMap<string, ActiveAgentCall>,
    private readonly cacheTurnWav: VoiceTurnServices['cacheTurnWav'],
    private readonly bus?: EventBus,
  ) {}

  getLatestCallRecord(agentId: string): VoiceCallRecord | null {
    const r = this.db.db
      .prepare('SELECT * FROM voice_calls WHERE agent_id = ? ORDER BY started_at_ms DESC LIMIT 1')
      .get(agentId) as Record<string, unknown> | undefined;
    if (!r) return null;
    let turns: VoiceCallTurnRecord[] = [];
    try {
      const parsed = JSON.parse(String(r.turns_json ?? '[]'));
      if (Array.isArray(parsed)) turns = parsed as VoiceCallTurnRecord[];
    } catch {
      turns = [];
    }
    return {
      id: String(r.id),
      agentId: String(r.agent_id),
      userId: String(r.user_id),
      startedAtMs: Number(r.started_at_ms),
      endedAtMs: r.ended_at_ms !== null && r.ended_at_ms !== undefined ? Number(r.ended_at_ms) : null,
      durationMs: Number(r.duration_ms ?? 0),
      status: (r.status as VoiceCallRecord['status']) ?? 'completed',
      turns,
      summary: String(r.summary ?? ''),
      receiptEntryId: typeof r.receipt_entry_id === 'string' ? r.receipt_entry_id : null,
      createdAtMs: Number(r.created_at_ms),
    };
  }

  recordVoiceCall(params: RecordVoiceCallParams): { ok: true; callId: string; entryId: string; deduplicated: boolean } {
    const now = Date.now();
    const dedupeWindowMs =
      params.dedupeWindowMs !== undefined && Number.isFinite(params.dedupeWindowMs)
        ? Math.max(0, params.dedupeWindowMs)
        : VOICE_CALL_DEDUPE_WINDOW_MS;
    const requestedCallId = params.callId?.trim() || undefined;
    const incomingStartedAtMs =
      params.startedAtMs !== undefined && Number.isFinite(params.startedAtMs) ? params.startedAtMs : undefined;
    const incomingEndedAtMs =
      params.endedAtMs !== undefined && Number.isFinite(params.endedAtMs) ? params.endedAtMs : now;
    const incomingDurationMs =
      params.durationMs !== undefined && Number.isFinite(params.durationMs)
        ? Math.max(0, Math.round(params.durationMs))
        : undefined;
    const incomingTurns: VoiceCallTurnRecord[] = Array.isArray(params.turns)
      ? params.turns.map(receiptTurn)
      : [];
    const incomingSummary = params.summary?.trim() || undefined;
    const incomingEnding = params.ending?.trim() || undefined;

    const tx = this.db.db.transaction(() => {
      type ExistingVoiceCallRow = {
        id: string;
        agent_id: string;
        user_id: string;
        started_at_ms: number;
        ended_at_ms: number | null;
        duration_ms: number;
        status: string;
        turns_json: string;
        summary: string;
        receipt_entry_id: string | null;
        created_at_ms: number;
      };

      let existing: ExistingVoiceCallRow | undefined;

      // 1. Exact callId match for this agent
      if (requestedCallId) {
        const byId = this.db.db
          .prepare('SELECT * FROM voice_calls WHERE id = ? AND agent_id = ?')
          .get(requestedCallId, params.agentId) as ExistingVoiceCallRow | undefined;
        if (byId) existing = byId;
      }

      // 2. Active WS call match for same (agentId, userId) when client recordVoiceCall races ahead of WS close
      let activeBoundCallId: string | undefined;
      let activeBoundStartedAt: number | undefined;
      const liveActiveCall = this.activeCallsByAgent.get(params.agentId);
      if (!existing && !params.authoritativeCallId) {
        const activeCall = liveActiveCall;
        const matchesActiveTiming = (() => {
          if (!activeCall || activeCall.userId !== params.userId) return false;
          if (requestedCallId && requestedCallId === activeCall.callId) return true;
          if (Math.abs(incomingEndedAtMs - now) > dedupeWindowMs) return false;
          // Explicit endedAtMs strictly before activeCall started cannot belong to the active call.
          if (params.endedAtMs !== undefined && incomingEndedAtMs < activeCall.startedAt) return false;
          // If an ended recent call precedes activeCall and matches supplied start/duration/end bounds, prefer ended call dedupe over contaminating activeCall.
          if (dedupeWindowMs > 0) {
            const priorRecent = this.db.db
              .prepare(
                `SELECT started_at_ms, ended_at_ms FROM voice_calls
                 WHERE agent_id = ?
                   AND user_id = ?
                   AND id != ?
                   AND ended_at_ms IS NOT NULL
                   AND ended_at_ms <= ?
                   AND ABS(ended_at_ms - ?) <= ?
                 ORDER BY ended_at_ms DESC, created_at_ms DESC
                 LIMIT 1`,
              )
              .get(params.agentId, params.userId, activeCall.callId, activeCall.startedAt, incomingEndedAtMs, dedupeWindowMs) as
              | { started_at_ms: number; ended_at_ms: number }
              | undefined;
            if (priorRecent) {
              // When explicit startedAtMs is strictly after the ended call, this receipt belongs to the newer active call even if setup took > 1s.
              const overlapsPrior =
                incomingStartedAtMs !== undefined
                  ? incomingStartedAtMs <= priorRecent.ended_at_ms
                  : (incomingDurationMs !== undefined && incomingDurationMs > Math.max(0, now - activeCall.startedAt) + 1_000) ||
                    (params.endedAtMs === undefined && now - activeCall.startedAt < 1_000);
              if (overlapsPrior) return false;
            }
          }
          return true;
        })();
        if (activeCall && matchesActiveTiming) {
          activeBoundCallId = activeCall.callId;
          activeBoundStartedAt = activeCall.startedAt;
          const byActiveId = this.db.db
            .prepare('SELECT * FROM voice_calls WHERE id = ? AND agent_id = ?')
            .get(activeCall.callId, params.agentId) as ExistingVoiceCallRow | undefined;
          if (byActiveId) existing = byActiveId;
        }
      }

      // 3. Same (agentId, userId) ended within dedupeWindowMs (default 10s) for client-submitted receipts; exclude live active call and enforce two-sided temporal overlap
      if (!existing && !params.authoritativeCallId && !activeBoundCallId && dedupeWindowMs > 0) {
        const excludeActiveId = liveActiveCall?.callId ?? '';
        const minEndedAtMs = incomingStartedAtMs !== undefined ? incomingStartedAtMs : 0;
        const maxStartedAtMs = params.endedAtMs !== undefined ? incomingEndedAtMs : Number.MAX_SAFE_INTEGER;
        const recent = this.db.db
          .prepare(
            `SELECT * FROM voice_calls
             WHERE agent_id = ?
               AND user_id = ?
               AND id != ?
               AND ended_at_ms IS NOT NULL
               AND ended_at_ms >= ?
               AND started_at_ms <= ?
               AND ABS(ended_at_ms - ?) <= ?
             ORDER BY ABS(ended_at_ms - ?) ASC, ended_at_ms DESC, created_at_ms DESC
             LIMIT 1`,
          )
          .get(
            params.agentId,
            params.userId,
            excludeActiveId,
            minEndedAtMs,
            maxStartedAtMs,
            incomingEndedAtMs,
            dedupeWindowMs,
            incomingEndedAtMs,
          ) as ExistingVoiceCallRow | undefined;
        if (recent) existing = recent;
      }

      // Resolve canonical callId (guard against cross-agent primary key collisions)
      let callId = existing?.id ?? activeBoundCallId ?? requestedCallId ?? `vcall-${uuid().slice(0, 12)}`;
      if (!existing) {
        const collision = this.db.db
          .prepare('SELECT agent_id FROM voice_calls WHERE id = ?')
          .get(callId) as { agent_id: string } | undefined;
        if (collision && collision.agent_id !== params.agentId) {
          callId = `vcall-${uuid().slice(0, 12)}`;
        }
      }

      let existingTurns: VoiceCallTurnRecord[] = [];
      if (existing) {
        try {
          const parsed = JSON.parse(String(existing.turns_json ?? '[]'));
          if (Array.isArray(parsed)) existingTurns = parsed as VoiceCallTurnRecord[];
        } catch {
          existingTurns = [];
        }
      }

      const turns = existing ? mergeVoiceCallTurns(existingTurns, incomingTurns) : incomingTurns;

      // Optionally cache audioBase64 if provided for the last turn
      if (typeof params.audioBase64 === 'string' && params.audioBase64.trim() && turns.length > 0) {
        try {
          const buf = Buffer.from(params.audioBase64.trim(), 'base64');
          const lastTurn = turns[turns.length - 1]!;
          if (isValidWavBuffer(buf) && lastTurn.text) {
            this.cacheTurnWav(params.agentId, lastTurn.speaker, lastTurn.text, buf);
            lastTurn.hasCachedAudio = true;
          }
        } catch {
          // ignore invalid base64
        }
      }

      const startedAtMs = existing
        ? incomingStartedAtMs !== undefined
          ? Math.min(existing.started_at_ms, incomingStartedAtMs)
          : existing.started_at_ms
        : (incomingStartedAtMs ?? activeBoundStartedAt ?? now);

      const endedAtMs = existing
        ? existing.ended_at_ms !== null
          ? params.endedAtMs !== undefined && Number.isFinite(params.endedAtMs)
            ? Math.max(existing.ended_at_ms, params.endedAtMs)
            : existing.ended_at_ms
          : incomingEndedAtMs
        : incomingEndedAtMs;

      const computedDuration =
        incomingDurationMs !== undefined
          ? incomingDurationMs
          : Math.max(0, endedAtMs - startedAtMs);
      const durationMs = existing
        ? Math.max(existing.duration_ms ?? 0, computedDuration)
        : computedDuration;

      const autoSummary =
        turns.length > 0
          ? `Voice call (${turns.length} turn${turns.length === 1 ? '' : 's'})`
          : `Voice call (${Math.max(1, Math.round(durationMs / 1000))}s)`;
      const existingSummary = existing?.summary?.trim() || undefined;
      const summary =
        incomingSummary ??
        (existingSummary && !isAutoVoiceSummary(existingSummary) ? existingSummary : autoSummary);

      const existingTranscript = existing?.receipt_entry_id
        ? this.db.getTranscriptEntry(params.agentId, existing.receipt_entry_id)
        : null;
      const existingEndingRaw =
        existingTranscript && typeof (existingTranscript as Record<string, unknown>).ending === 'string'
          ? ((existingTranscript as Record<string, unknown>).ending as string)
          : undefined;
      const ending = incomingEnding ?? existingEndingRaw;

      const entryId = existingTranscript?.id ?? existing?.receipt_entry_id ?? `vcall-rcpt-${uuid().slice(0, 12)}`;
      const callPayload: Record<string, unknown> = {
        callId,
        startedAtMs,
        endedAtMs,
        durationMs,
        turns,
        summary,
        ...(ending ? { ending } : {}),
      };
      const baseReceipt = {
        kind: 'voice-call' as const,
        id: entryId,
        callId,
        startedAtMs,
        endedAtMs,
        durationMs,
        turns,
        summary,
        ...(ending ? { ending } : {}),
        call: callPayload,
        message: {
          type: 'voice-call-receipt' as const,
          ...callPayload,
        },
        timestampMs: existingTranscript?.timestampMs ?? endedAtMs,
      };

      const receiptEntry = existingTranscript
        ? this.db.updateTranscriptEntry(params.agentId, {
            ...existingTranscript,
            ...baseReceipt,
            seq: existingTranscript.seq,
          })
        : this.db.appendTranscriptEntry(params.agentId, baseReceipt);
      const eventType: 'appended' | 'updated' = existingTranscript ? 'updated' : 'appended';

      this.db.db
        .prepare(
          `INSERT INTO voice_calls (id, agent_id, user_id, started_at_ms, ended_at_ms, duration_ms, status, turns_json, summary, receipt_entry_id, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             started_at_ms = excluded.started_at_ms,
             ended_at_ms = excluded.ended_at_ms,
             duration_ms = excluded.duration_ms,
             status = 'completed',
             turns_json = excluded.turns_json,
             summary = excluded.summary,
             receipt_entry_id = excluded.receipt_entry_id`,
        )
        .run(
          callId,
          params.agentId,
          existing?.user_id ?? params.userId,
          startedAtMs,
          endedAtMs,
          durationMs,
          JSON.stringify(turns),
          summary,
          entryId,
          existing?.created_at_ms ?? now,
        );

      const updated = this.db.updateAgentFields(params.agentId, { lastActivityAtMs: endedAtMs });
      return {
        callId,
        entryId,
        deduplicated: Boolean(existing),
        receiptEntry,
        eventType,
        updated,
      };
    });

    const result = tx();
    const agent = this.db.getAgentRecord(params.agentId);
    const ownerUserId = agent?.ownerUserId ?? params.userId;

    this.bus?.publish(
      'transcript',
      { type: result.eventType, agentId: params.agentId, entry: result.receiptEntry },
      { ownerUserId, agentId: params.agentId },
    );
    if (result.updated) {
      this.bus?.publish(
        'agent-upserted',
        { activeAgentId: params.agentId, agent: this.db.toAgentSummary(result.updated, false) },
        { ownerUserId: result.updated.ownerUserId, agentId: params.agentId },
      );
    }

    return { ok: true, callId: result.callId, entryId: result.entryId, deduplicated: result.deduplicated };
  }
}
