import fs from 'node:fs';
import path from 'node:path';
import { isTtsConfigured, readVoiceConfig, synthesizeSpeechFromConfigWithResult } from '../../server/external-services.js';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { estimateMp3DurationMs, synthesizeSpeechAudio } from '../../server/voice-synthesis.js';
import { sha256Hex, uuid } from '../../util/ids.js';
import type { FetchLike } from '../providers/types.js';
import type { ToolRunnerAccess } from './types.js';

export async function waitForVoiceSynthesis(runner: ToolRunnerAccess, agentId?: string, entryId?: string): Promise<void> {
  if (agentId && entryId) {
    await runner.pendingVoiceSyntheses.get(`${agentId}:${entryId}`)?.promise;
    return;
  }
  await Promise.allSettled([...runner.pendingVoiceSyntheses.values()].map((v) => v.promise));
}

export function abortAllVoiceSyntheses(runner: ToolRunnerAccess): void {
  for (const item of runner.pendingVoiceSyntheses.values()) {
    item.abort.abort();
  }
  runner.pendingVoiceSyntheses.clear();
}

function patchVoiceEntryAttachment(runner: ToolRunnerAccess, convId: string, entryId: string, ownerUserId: string, updater: (att: Record<string, unknown>) => Record<string, unknown>): TolerantTranscriptEntry | null {
  const existing = runner.db.getTranscriptEntry(convId, entryId);
  if (!existing) return null;
  const rec = existing as Record<string, unknown>;
  const msgObj =
    rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
      ? ({ ...(rec.message as Record<string, unknown>) } as Record<string, unknown>)
      : { type: 'voice', voice_memo: true, content: '' };
  const rawAtts = Array.isArray(msgObj.attachments) ? (msgObj.attachments as Record<string, unknown>[]) : [];
  const targetIdx = Math.max(
    0,
    rawAtts.findIndex((a) => a && typeof a === 'object' && a.kind === 'audio'),
  );
  const nextAtts =
    rawAtts.length > 0
      ? rawAtts.map((a, idx) => (idx === targetIdx ? updater({ ...a }) : a))
      : [updater({ kind: 'audio' })];
  msgObj.attachments = nextAtts;
  const nextEntry = {
    ...existing,
    message: msgObj,
  } as TolerantTranscriptEntry;
  const updated = runner.db.updateTranscriptEntry(convId, nextEntry);
  runner.getHooks().onTranscriptUpdated?.(convId, ownerUserId, updated);
  return updated;
}

export function hasConfiguredTtsEndpoint(runner: ToolRunnerAccess): boolean {
  const cfg = readVoiceConfig(runner.db.dataDir);
  return (
    cfg?.tts?.enabled !== false &&
    Boolean(
      cfg?.tts?.endpoint?.trim() ||
        cfg?.ttsFallbacks?.some((fb) => fb && fb.enabled !== false && fb.endpoint?.trim()),
    )
  );
}

export function startVoiceMemoSynthesis(runner: ToolRunnerAccess, params: {
    convId: string;
    userId: string;
    ownerUserId: string;
    entryId: string;
    spokenText: string;
    requestedVoice?: string;
    speed?: number;
    hasConfiguredTts: boolean;
    fetchImpl?: FetchLike;
  }): Promise<void> {
  const key = `${params.convId}:${params.entryId}`;
  const existing = runner.pendingVoiceSyntheses.get(key);
  if (existing) return existing.promise;

  const fetchImpl = params.fetchImpl ?? runner.getHooks().fetchImpl;
  const abort = new AbortController();

  const task = (async () => {
    try {
      let audioBuf: Buffer | null = null;
      let contentType = 'audio/mpeg';
      let errMsg = '';
      const ttsStartMs = Date.now();
      let synthesisLatencyMs = 0;

      try {
        if (params.hasConfiguredTts) {
          const res = await synthesizeSpeechFromConfigWithResult(runner.db.dataDir, {
            text: params.spokenText,
            voice: params.requestedVoice,
            speed: params.speed,
            signal: abort.signal,
            fetchImpl,
          });
          synthesisLatencyMs = Math.max(1, Date.now() - ttsStartMs);
          if (!res.ok) {
            errMsg = res.error;
          } else {
            audioBuf = res.buffer;
            contentType = res.contentType;
          }
        } else {
          const res = await synthesizeSpeechAudio({
            text: params.spokenText,
            voice: params.requestedVoice,
            speed: params.speed,
            signal: abort.signal,
            fetchImpl,
          });
          synthesisLatencyMs = Math.max(1, Date.now() - ttsStartMs);
          if (res.isFallback || res.buffer.length === 0) {
            errMsg = 'TTS service (ROKBOT_TTS_URL) is unreachable.';
          } else {
            audioBuf = res.buffer;
            contentType = res.contentType;
          }
        }
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }

      if (abort.signal.aborted) return;

      if (!audioBuf || errMsg) {
        const finalErr = errMsg || 'TTS synthesis failed';
        try {
          patchVoiceEntryAttachment(runner, params.convId, params.entryId, params.ownerUserId, (att) => ({
            ...att,
            audioStatus: 'failed',
            audioError: finalErr,
          }));
        } catch {
          // ignore errors if DB closed during shutdown
        }
        return;
      }

      // Re-check that the entry still exists before writing audio file to disk.
      let stillExists = false;
      try {
        stillExists = Boolean(runner.db.getTranscriptEntry(params.convId, params.entryId));
      } catch {
        return;
      }
      if (!stillExists || abort.signal.aborted) return;

      const ctLower = contentType.toLowerCase();
      const ext = ctLower.includes('wav')
        ? 'wav'
        : ctLower.includes('ogg')
          ? 'ogg'
          : ctLower.includes('mp4') || ctLower.includes('m4a')
            ? 'm4a'
            : 'mp3';

      let durationMs = 0;
      if (
        ext === 'wav' &&
        audioBuf.length >= 44 &&
        audioBuf.toString('ascii', 0, 4) === 'RIFF' &&
        audioBuf.toString('ascii', 8, 12) === 'WAVE'
      ) {
        const byteRate = audioBuf.readUInt32LE(28);
        if (byteRate > 0) {
          let offset = 12;
          let dataBytes = 0;
          while (offset + 8 <= audioBuf.length) {
            const chunkId = audioBuf.toString('ascii', offset, offset + 4);
            const chunkSize = audioBuf.readUInt32LE(offset + 4);
            if (chunkId === 'data') {
              dataBytes = Math.min(chunkSize, Math.max(0, audioBuf.length - offset - 8));
              break;
            }
            offset += 8 + chunkSize + (chunkSize % 2);
          }
          if (dataBytes > 0) {
            durationMs = Math.max(250, Math.round((dataBytes / byteRate) * 1000));
          }
        }
      }
      if (durationMs <= 0) {
        durationMs = estimateMp3DurationMs(audioBuf, params.spokenText, params.speed ?? 1.0);
      }

      const attDir = path.join(runner.db.agentsDir, params.convId, 'attachments');
      fs.mkdirSync(attDir, { recursive: true });
      const fileName = `${Date.now()}-${uuid().slice(0, 8)}-voice_note.${ext}`;
      const absPath = path.join(attDir, fileName);
      fs.writeFileSync(absPath, audioBuf);

      runner.db.db
        .prepare(
          `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          uuid(),
          params.convId,
          params.userId,
          fileName,
          absPath,
          contentType,
          audioBuf.length,
          sha256Hex(audioBuf),
          Date.now(),
        );

      patchVoiceEntryAttachment(runner, params.convId, params.entryId, params.ownerUserId, (att) => {
        const next: Record<string, unknown> = {
          ...att,
          kind: 'audio',
          path: absPath,
          fileName,
          mimeType: contentType,
          sizeBytes: audioBuf.length,
          durationMs,
          ...(synthesisLatencyMs > 0 ? { synthesisLatencyMs } : {}),
          transcript: params.spokenText,
          audioStatus: 'ready',
        };
        delete next.audioError;
        return next;
      });
    } catch (err) {
      if (abort.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      try {
        patchVoiceEntryAttachment(runner, params.convId, params.entryId, params.ownerUserId, (att) => ({
          ...att,
          audioStatus: 'failed',
          audioError: msg,
        }));
      } catch {
        // ignore errors if DB closed during shutdown
      }
    } finally {
      const cur = runner.pendingVoiceSyntheses.get(key);
      if (cur && cur.abort === abort) {
        runner.pendingVoiceSyntheses.delete(key);
      }
    }
  })();

  runner.pendingVoiceSyntheses.set(key, { promise: task, abort });
  return task;
}

export function retryVoiceMemoSynthesis(runner: ToolRunnerAccess, convId: string, entryId: string, userId: string): { ok: boolean; status?: 'ready' | 'synthesizing'; entry?: TolerantTranscriptEntry; error?: string; statusCode?: number } {
  const existing = runner.db.getTranscriptEntry(convId, entryId);
  if (!existing) {
    return { ok: false, statusCode: 404, error: 'Voice memo entry not found' };
  }
  const rec = existing as Record<string, unknown>;
  const msgObj =
    rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
      ? (rec.message as Record<string, unknown>)
      : null;
  const isVoiceMemo = Boolean(rec.voice_memo === true || msgObj?.voice_memo === true);
  const rawAtts = Array.isArray(msgObj?.attachments) ? (msgObj.attachments as Record<string, unknown>[]) : [];
  const audioAtt = rawAtts.find((a) => a && typeof a === 'object' && a.kind === 'audio') ?? rawAtts[0];
  const spokenText = typeof audioAtt?.transcript === 'string' ? audioAtt.transcript.trim() : '';
  if (!isVoiceMemo || !audioAtt || !spokenText) {
    return { ok: false, statusCode: 404, error: 'Voice memo entry not found' };
  }

  const agentRec = runner.db.getAgentRecord(convId);
  const ownerUserId = agentRec?.ownerUserId ?? userId;

  const existingPath = typeof audioAtt.path === 'string' ? audioAtt.path.trim() : '';
  if (existingPath) {
    runner.getHooks().onTranscriptUpdated?.(convId, ownerUserId, existing);
    return { ok: true, status: 'ready', entry: existing };
  }

  const key = `${convId}:${entryId}`;
  if (runner.pendingVoiceSyntheses.has(key)) {
    return { ok: true, status: 'synthesizing', entry: existing };
  }

  const hasConfiguredTts = runner.hasConfiguredTtsEndpoint();
  if (!hasConfiguredTts && !isTtsConfigured(runner.db.dataDir)) {
    return {
      ok: false,
      statusCode: 503,
      error: 'No TTS provider is configured in Voice & Media (/admin/#/media).',
    };
  }

  const requestedVoice =
    (typeof agentRec?.voice?.voiceId === 'string' && agentRec.voice.voiceId.trim()) ||
    (typeof agentRec?.voice?.id === 'string' && agentRec.voice.id.trim()) ||
    undefined;
  const speed =
    typeof agentRec?.voice?.speed === 'number' && Number.isFinite(agentRec.voice.speed)
      ? Math.round(Math.max(0.5, Math.min(2.0, agentRec.voice.speed)) * 100) / 100
      : undefined;

  const patched = patchVoiceEntryAttachment(runner, convId, entryId, ownerUserId, (att) => {
    const next: Record<string, unknown> = { ...att, audioStatus: 'synthesizing' };
    delete next.audioError;
    return next;
  });

  void runner.startVoiceMemoSynthesis({
    convId,
    userId,
    ownerUserId,
    entryId,
    spokenText,
    requestedVoice,
    speed,
    hasConfiguredTts,
    fetchImpl: runner.getHooks().fetchImpl,
  });

  return { ok: true, status: 'synthesizing', entry: patched ?? existing };
}
