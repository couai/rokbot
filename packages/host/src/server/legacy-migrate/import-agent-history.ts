import fs from 'node:fs';
import path from 'node:path';
import { normalizeTaskStatus } from '../../storage/db.js';
import { sha256Hex, uuid } from '../../util/ids.js';
import { mimeForFilename, validateFilename } from '../attachments.js';
import { isPlainObject, type LegacyAgentEntry, type LegacyTranscriptEntry } from './bundle.js';
import type { LegacyImportContext } from './import-context.js';

function normalizeLegacyTranscriptEntry(raw: LegacyTranscriptEntry, fallbackTs: number): Record<string, unknown> | null {
  const inner = isPlainObject(raw.entry) ? raw.entry : raw;
  const id = String(raw.id ?? inner.id ?? uuid());
  const kind = typeof inner.kind === 'string' && inner.kind ? inner.kind : 'message';
  const timestampMs =
    typeof inner.timestampMs === 'number' && Number.isFinite(inner.timestampMs)
      ? inner.timestampMs
      : typeof inner.createdAtMs === 'number'
        ? inner.createdAtMs
        : fallbackTs;

  if (kind === 'send-message') {
    const msgObj = isPlainObject(inner.message) ? inner.message : {};
    const msgType = typeof msgObj.type === 'string' ? msgObj.type.trim().toLowerCase() : '';
    if (!msgType || msgType === 'text') {
      const content = typeof msgObj.content === 'string' ? msgObj.content : String(inner.content ?? '');
      return {
        ...inner,
        id,
        kind: 'message',
        role: 'assistant',
        content,
        timestampMs,
      };
    }
    return {
      ...inner,
      id,
      kind: 'send-message',
      timestampMs,
    };
  }
  return {
    ...inner,
    id,
    kind,
    timestampMs,
  };
}

function rewriteLegacyAttachmentPaths(
  entry: Record<string, unknown>,
  pathMap: Map<string, string>,
  assetPathMap: Map<string, string> = new Map(),
): Record<string, unknown> {
  if (pathMap.size === 0 && assetPathMap.size === 0) return entry;
  let serialized = JSON.stringify(entry);
  for (const [legacyFileName, newAbsPath] of pathMap.entries()) {
    const escaped = legacyFileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:/data/runtime/host-data)?/agents/[^/"'\\\\]+/attachments/${escaped}`, 'g');
    serialized = serialized.replace(re, newAbsPath.replace(/\\/g, '\\\\'));
  }
  for (const [legacyFileName, newAbsPath] of assetPathMap.entries()) {
    const escaped = legacyFileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:/data/runtime/host-data)?/agents/[^/"'\\\\]+/assets/${escaped}`, 'g');
    serialized = serialized.replace(re, newAbsPath.replace(/\\/g, '\\\\'));
  }
  try {
    return JSON.parse(serialized) as Record<string, unknown>;
  } catch {
    return entry;
  }
}

interface AgentHistoryTarget {
  ag: LegacyAgentEntry;
  agentId: string;
  ownerUserId: string;
  agentCreatedAtMs: number;
}

export function importAgentHistory(ctx: LegacyImportContext, target: AgentHistoryTarget): void {
  const { deps, wants, conflictStrategy, now, restored, warnings, bumpSkip } = ctx;
  const { ag, agentId, ownerUserId, agentCreatedAtMs } = target;

  // Attachments (dedupe by agent_id + file_name + sha256)
  const attachmentPathMap = new Map<string, string>();
  if (wants('attachments') && Array.isArray(ag.attachments)) {
    const attDir = path.join(deps.db.agentsDir, agentId, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    for (const att of ag.attachments) {
      try {
        const safeName = validateFilename(att.name);
        let buf: Buffer | null = null;
        if (att.inlineBase64) {
          buf = Buffer.from(att.inlineBase64, 'base64');
        } else if (att.localPath && fs.existsSync(att.localPath)) {
          const lst = fs.lstatSync(att.localPath);
          if (lst.isFile() && !lst.isSymbolicLink()) {
            buf = fs.readFileSync(att.localPath);
          }
        }
        if (!buf) continue;
        const sha = sha256Hex(buf);
        const dup = deps.db.db
          .prepare('SELECT file_path FROM attachments WHERE agent_id = ? AND file_name = ? AND sha256 = ?')
          .get(agentId, safeName, sha) as { file_path: string } | undefined;
        if (dup) {
          attachmentPathMap.set(att.name, dup.file_path);
          bumpSkip('attachments');
          continue;
        }
        const stored = `${now}-${uuid().slice(0, 8)}-${safeName}`;
        const absPath = path.join(attDir, stored);
        fs.writeFileSync(absPath, buf);
        deps.db.db
          .prepare(
            `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(uuid(), agentId, ownerUserId, safeName, absPath, att.mimeType || mimeForFilename(safeName), buf.length, sha, now);
        attachmentPathMap.set(att.name, absPath);
        restored.attachments += 1;
      } catch (err) {
        warnings.push(`导入附件 ${agentId}/${att.name} 失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Assets (copy directly without symlinks/hardlinks)
  const assetPathMap = new Map<string, string>();
  if (wants('attachments') && Array.isArray(ag.assets) && ag.assets.length > 0) {
    const assetDir = path.join(deps.db.agentsDir, agentId, 'assets');
    fs.mkdirSync(assetDir, { recursive: true });
    for (const asset of ag.assets) {
      try {
        const safeName = validateFilename(asset.name);
        const absPath = path.join(assetDir, safeName);
        if (asset.inlineBase64) {
          fs.writeFileSync(absPath, Buffer.from(asset.inlineBase64, 'base64'));
        } else if (asset.localPath && fs.existsSync(asset.localPath)) {
          const lst = fs.lstatSync(asset.localPath);
          if (!lst.isFile() || lst.isSymbolicLink()) continue;
          if (fs.existsSync(absPath) && conflictStrategy === 'skip') {
            assetPathMap.set(asset.name, absPath);
            bumpSkip('assets');
            continue;
          }
          fs.copyFileSync(asset.localPath, absPath);
        } else {
          continue;
        }
        assetPathMap.set(asset.name, absPath);
        restored.assets += 1;
      } catch (err) {
        warnings.push(`导入资产 ${agentId}/${asset.name} 失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Transcript entries (dedupe by id, batched in transaction)
  if (wants('transcripts') && Array.isArray(ag.transcriptEntries) && ag.transcriptEntries.length > 0) {
    const txTranscripts = deps.db.db.transaction(() => {
      for (const rawEntry of ag.transcriptEntries ?? []) {
        const normalized = normalizeLegacyTranscriptEntry(rawEntry, agentCreatedAtMs);
        if (!normalized) continue;
        const entryId = String(normalized.id);
        if (deps.db.getTranscriptEntry(agentId, entryId)) {
          bumpSkip('transcripts');
          continue;
        }
        const rewritten = rewriteLegacyAttachmentPaths(normalized, attachmentPathMap, assetPathMap);
        deps.db.appendTranscriptEntry(agentId, rewritten as Parameters<typeof deps.db.appendTranscriptEntry>[1]);
        restored.transcripts += 1;
      }
    });
    txTranscripts();
  }

  // Agent tracked tasks
  if (Array.isArray(ag.tasks) && ag.tasks.length > 0) {
    const insertTaskStmt = deps.db.db.prepare(
      `INSERT OR IGNORE INTO agent_tasks (
         id, agent_id, task_key, title, status, notes, done, read, pinned, kind, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const txTasks = deps.db.db.transaction(() => {
      for (const t of ag.tasks ?? []) {
        if (!isPlainObject(t)) continue;
        const titleVal = String(t.title ?? '').trim();
        if (!titleVal) continue;
        const taskKey = typeof t.key === 'string' && t.key.trim() ? t.key.trim() : null;
        const id =
          typeof t.id === 'string' && t.id.trim()
            ? t.id.trim()
            : taskKey
              ? `${agentId}:${taskKey}`
              : uuid();
        const status = normalizeTaskStatus(t.status, Boolean(t.done));
        const done = status === 'done' || Boolean(t.done) ? 1 : 0;
        const createdMs = typeof t.createdAtMs === 'number' ? t.createdAtMs : typeof t.createdAt === 'string' ? Date.parse(t.createdAt) || agentCreatedAtMs : agentCreatedAtMs;
        const updatedMs = typeof t.updatedAtMs === 'number' ? t.updatedAtMs : typeof t.updatedAt === 'string' ? Date.parse(t.updatedAt) || createdMs : createdMs;
        const res = insertTaskStmt.run(
          id,
          agentId,
          taskKey,
          titleVal,
          status,
          typeof t.notes === 'string' ? t.notes : '',
          done,
          t.read === false ? 0 : 1,
          t.pinned ? 1 : 0,
          typeof t.kind === 'string' && t.kind.trim() ? t.kind.trim() : 'task',
          createdMs,
          updatedMs,
        );
        if (res.changes > 0) restored.tasks += 1;
      }
    });
    txTasks();
  }

  // Agent voice calls
  if (Array.isArray(ag.voiceCalls) && ag.voiceCalls.length > 0) {
    const insertCallStmt = deps.db.db.prepare(
      `INSERT OR IGNORE INTO voice_calls (
         id, agent_id, user_id, started_at_ms, ended_at_ms, duration_ms, status, turns_json, summary, receipt_entry_id, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const txCalls = deps.db.db.transaction(() => {
      for (const vc of ag.voiceCalls ?? []) {
        if (!isPlainObject(vc)) continue;
        const id = typeof vc.callId === 'string' && vc.callId.trim() ? vc.callId.trim() : typeof vc.id === 'string' && vc.id.trim() ? vc.id.trim() : uuid();
        const startedAtMs = typeof vc.startedAtMs === 'number' && Number.isFinite(vc.startedAtMs) ? Math.floor(vc.startedAtMs) : agentCreatedAtMs;
        const endedAtMs = typeof vc.endedAtMs === 'number' && Number.isFinite(vc.endedAtMs) ? Math.floor(vc.endedAtMs) : null;
        const durationMs = typeof vc.durationMs === 'number' && Number.isFinite(vc.durationMs) ? Math.floor(vc.durationMs) : 0;
        const ending = typeof vc.ending === 'string' ? vc.ending.toLowerCase() : '';
        const status = ending === 'failed' || ending === 'error' ? 'failed' : 'completed';
        const turnsJson = JSON.stringify(Array.isArray(vc.turns) ? vc.turns : []);
        const res = insertCallStmt.run(
          id,
          agentId,
          ownerUserId,
          startedAtMs,
          endedAtMs,
          durationMs,
          status,
          turnsJson,
          typeof vc.summary === 'string' ? vc.summary : '',
          typeof vc.receiptEntryId === 'string' ? vc.receiptEntryId : null,
          startedAtMs,
        );
        if (res.changes > 0) restored.voiceCalls += 1;
      }
    });
    txCalls();
  }
}
