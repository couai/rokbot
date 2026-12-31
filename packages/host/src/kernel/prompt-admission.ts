import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { sanitizeTranscriptEntryForRead } from '../storage/db-helpers.js';
import { conflict, HttpError } from '../util/http.js';
import { sha256Hex, uuid } from '../util/ids.js';
import type { AutomationRunContext } from './scheduler/types.js';
import type { PendingWorkLedger } from './turn-continuity.js';

export interface SendPromptInput {
  agentId: string;
  userId: string;
  clientNonce: string;
  prompt: string;
  attachmentPaths?: string[];
  attachmentNames?: string[];
  replyTo?: string;
  directAddressedAcceptance?: boolean;
  recordHabit?: boolean;
  role?: 'parent' | 'automation' | 'generalPurpose' | 'computerUse' | 'browserUse';
  automationRun?: AutomationRunContext;
  /** Clear the sending client's draft on first admission only. */
  clearDraft?: boolean;
}

type Attachment = { file_path: string; file_name: string };
type Acceptance = { accepted: true; entries?: TolerantTranscriptEntry[] };

function loadAdmittedEntries(db: HostDatabase, agentId: string, clientNonce: string): TolerantTranscriptEntry[] {
  const rows = db.db.prepare(
    "SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND client_nonce = ? AND kind IN ('message', 'user-attachment') AND branched = 0 ORDER BY seq ASC",
  ).all(agentId, clientNonce) as Array<{ payload_json: string }>;
  const entries: TolerantTranscriptEntry[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.payload_json) as TolerantTranscriptEntry;
      entries.push(sanitizeTranscriptEntryForRead(parsed));
    } catch {
      // Skip malformed rows instead of failing the whole acknowledgement.
    }
  }
  return entries;
}

// Fixed field order and effective filenames make explicitly supplied defaults
// equivalent to omitted fields. Agent and owner are part of the database key.
function fingerprint(prompt: string, attachments: Attachment[], replyTo?: string, direct = false): string {
  return sha256Hex(JSON.stringify([prompt, attachments, replyTo || null, direct]));
}

function parseStoredAcceptance(responseJson: string): Acceptance {
  try {
    const parsed = JSON.parse(responseJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...(parsed as Record<string, unknown>), accepted: true } as Acceptance;
    }
  } catch {
    // Fall back to canonical acceptance envelope when persisted JSON is malformed.
  }
  return { accepted: true };
}

function legacyFingerprint(db: HostDatabase, agentId: string, nonce: string): string | null {
  const rows = db.db.prepare(
    "SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND client_nonce = ? AND kind IN ('message', 'user-attachment') ORDER BY seq",
  ).all(agentId, nonce) as Array<{ payload_json: string }>;
  const attachments: Attachment[] = [];
  let prompt: string | undefined;
  let replyTo: string | undefined;
  for (const row of rows) {
    let entry: {
      kind?: unknown;
      file_path?: string;
      file_name?: string;
      replyTo?: string;
      role?: unknown;
      content?: string;
    };
    try {
      entry = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    if (entry.kind === 'user-attachment') {
      attachments.push({ file_path: entry.file_path ?? '', file_name: entry.file_name ?? '' });
      if (replyTo === undefined && typeof entry.replyTo === 'string' && entry.replyTo.trim()) {
        replyTo = entry.replyTo.trim();
      }
    } else if (entry.role === 'user') {
      prompt = entry.content;
      replyTo = entry.replyTo;
    }
  }
  // An old nonce can outlive its transcript. Never guess that it is safe to replay.
  if (prompt === undefined && !attachments.length) return null;
  return fingerprint(prompt ?? '', attachments, replyTo);
}

/** The only work allowed inside this transaction is synchronous SQLite access
 * and preparing rows. Dispatch, mirrors, publication and hooks happen after commit. */
export function admitPrompt(db: HostDatabase, ledger: PendingWorkLedger, input: SendPromptInput) {
  const { agentId, userId, clientNonce } = input;
  const promptText = input.prompt ?? '';
  const attachments = (input.attachmentPaths ?? []).map((file_path, i) => ({
    file_path,
    file_name: input.attachmentNames?.[i] || path.basename(file_path) || 'attachment.bin',
  }));
  const digest = fingerprint(promptText, attachments, input.replyTo, input.directAddressedAcceptance);
  if (db.db.inTransaction) throw new Error('Prompt admission must own the outer transaction');
  const admitted = db.db.transaction(() => {
    const agent = db.getAgentRecord(agentId);
    if (!agent) throw new HttpError(404, 'agent not found');
    if (agent.ownerUserId !== userId) throw new HttpError(403, 'cannot send prompt to another user bot');
    const existing = db.db.prepare(
      'SELECT response_json, payload_fingerprint FROM send_nonces WHERE user_id = ? AND client_nonce = ? AND agent_id = ?',
    ).get(userId, clientNonce, agentId) as { response_json: string; payload_fingerprint: string | null } | undefined;
    if (existing) {
      const expected = existing.payload_fingerprint ?? legacyFingerprint(db, agentId, clientNonce);
      if (expected !== digest) throw conflict('clientNonce already belongs to a different or unverifiable prompt payload');
      if (!existing.payload_fingerprint) {
        db.db.prepare('UPDATE send_nonces SET payload_fingerprint = ? WHERE user_id = ? AND client_nonce = ? AND agent_id = ?')
          .run(digest, userId, clientNonce, agentId);
      }
      const stored = parseStoredAcceptance(existing.response_json);
      const replayedEntries = loadAdmittedEntries(db, agentId, clientNonce);
      return {
        response: replayedEntries.length ? { ...stored, entries: replayedEntries } : stored,
        dispatch: null,
      };
    }

    const now = Date.now();
    const response: Acceptance = { accepted: true };
    const nonce = db.db.prepare(
      'INSERT INTO send_nonces (client_nonce, agent_id, user_id, payload_fingerprint, response_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(clientNonce, agentId, userId, digest, JSON.stringify(response), now);
    if (nonce.changes !== 1) throw new Error('Prompt nonce was not written');
    // Preserve the no-op acknowledgement for empty requests.
    if (!promptText.trim() && !attachments.length) return { response, dispatch: null };

    const batchId = uuid();
    const appended: TolerantTranscriptEntry[] = attachments.map((attachment, i) => db.appendTranscriptEntry(agentId, {
      kind: 'user-attachment', id: `att-${uuid().slice(0, 12)}`, ...attachment,
      batchId, clientNonce,
      ...(promptText.length === 0 && i === 0 && input.replyTo ? { replyTo: input.replyTo } : {}),
      timestampMs: now + i,
    }));
    const lastActivityAtMs = now + attachments.length;
    const createdUserEntry = promptText.length ? db.appendTranscriptEntry(agentId, {
      kind: 'message', id: `user-${uuid().slice(0, 12)}`, role: 'user',
      content: promptText, isStreaming: false, batchId, clientNonce,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      timestampMs: lastActivityAtMs,
    }) : null;
    if (createdUserEntry) appended.push(createdUserEntry);
    const updated = db.updateAgentFields(agentId, {
      isRunning: true, hasUnread: false, unreadCount: 0,
      lastViewedAtMs: Math.max(agent.lastViewedAtMs ?? 0, lastActivityAtMs), lastActivityAtMs,
    });
    if (input.clearDraft) {
      db.setJsonScope(`draft:${userId}:${agentId}`, { agentId, text: '', replyTo: null, updatedAtMs: now }, { requireWrite: true });
    }
    const pending = ledger.stageAdmittedTurn(agentId, userId, promptText, now);
    const admittedResponse: Acceptance = appended.length
      ? { ...response, entries: appended.map(sanitizeTranscriptEntryForRead) }
      : response;
    return { response: admittedResponse, dispatch: { agent, promptText, appended, createdUserEntry, updated, now, pending } };
  }).immediate();
  admitted.dispatch?.pending.commit();
  return admitted;
}

export function promptAcceptanceStatus(db: HostDatabase, clientNonce: string, userId: string, agentId?: string): Acceptance | null {
  const rows = db.db.prepare(`
    SELECT n.agent_id, n.response_json FROM send_nonces n JOIN agents a ON a.id = n.agent_id AND a.owner_user_id = n.user_id
    WHERE n.user_id = ? AND n.client_nonce = ? ${agentId ? 'AND n.agent_id = ?' : ''} LIMIT 2
  `).all(userId, clientNonce, ...(agentId ? [agentId] : [])) as Array<{ agent_id: string; response_json: string }>;
  if (rows.length > 1) throw conflict('clientNonce matches multiple agents. Specify agentId.');
  if (!rows[0]) return null;
  const stored = parseStoredAcceptance(rows[0].response_json);
  const entries = loadAdmittedEntries(db, rows[0].agent_id, clientNonce);
  return entries.length ? { ...stored, entries } : stored;
}
