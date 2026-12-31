import fs from 'node:fs';
import path from 'node:path';
import { isTtsConfigured, readVoiceConfig, synthesizeSpeechRawStreamFromConfig } from '../../server/external-services.js';
import { validateTtsAudioPayload } from '../../server/external-services/tts-audio.js';
import { LiveAudioBuffer } from '../../server/voice/live-audio-stream.js';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { estimateMp3DurationMs, synthesizeSpeechRawStreamAudio } from '../../server/voice-synthesis.js';
import { sha256Hex, uuid } from '../../util/ids.js';
import type { FetchLike } from '../providers/types.js';
import type { ToolRunnerAccess } from './types.js';

const LIVE_MEMO_CLEANUP_READY_MS = 60_000;
const LIVE_MEMO_CLEANUP_ERROR_MS = 10_000;

function scheduleLiveMemoCleanup(runner: ToolRunnerAccess, key: string, buffer: LiveAudioBuffer, delayMs: number): void {
  const entry = runner.liveVoiceMemoStreams.get(key);
  if (!entry || entry.buffer !== buffer) return;
  if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
  const timer = setTimeout(() => {
    const cur = runner.liveVoiceMemoStreams.get(key);
    if (cur && cur.buffer === buffer) {
      runner.liveVoiceMemoStreams.delete(key);
    }
  }, delayMs);
  timer.unref?.();
  entry.cleanupTimer = timer;
}

export function getLiveVoiceMemoStream(runner: ToolRunnerAccess, agentId: string, entryId: string): LiveAudioBuffer | null {
  return runner.liveVoiceMemoStreams.get(`${agentId}:${entryId}`)?.buffer ?? null;
}

export async function waitForVoiceSynthesis(runner: ToolRunnerAccess, agentId?: string, entryId?: string): Promise<void> {
  if (agentId && entryId) {
    await runner.pendingVoiceSyntheses.get(`${agentId}:${entryId}`)?.promise;
    return;
  }
  await Promise.allSettled([...runner.pendingVoiceSyntheses.values()].map((v) => v.promise));
}

export function abortAllVoiceSyntheses(runner: ToolRunnerAccess): void {
  for (const [key, live] of runner.liveVoiceMemoStreams.entries()) {
    if (live.cleanupTimer) clearTimeout(live.cleanupTimer);
    live.buffer.abort();
    runner.liveVoiceMemoStreams.delete(key);
  }
  for (const [key, item] of runner.pendingVoiceSyntheses.entries()) {
    item.abort.abort();
    const sep = key.indexOf(':');
    if (sep > 0) {
      const convId = key.slice(0, sep);
      const entryId = key.slice(sep + 1);
      try {
        if (runner.db.db.open) {
          const ownerUserId = runner.db.getAgentRecord(convId)?.ownerUserId ?? '';
          patchVoiceEntryAttachment(runner, convId, entryId, ownerUserId, (att) => {
            if (att.audioStatus !== 'synthesizing') return att;
            const next: Record<string, unknown> = {
              ...att,
              audioStatus: 'failed',
              audioError: 'Interrupted by Host shutdown',
            };
            delete next.liveStreamUrl;
            return next;
          });
        }
      } catch {
        // ignore errors during shutdown
      }
    }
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
  const liveBuffer = new LiveAudioBuffer();
  const prevLive = runner.liveVoiceMemoStreams.get(key);
  if (prevLive?.cleanupTimer) clearTimeout(prevLive.cleanupTimer);
  runner.liveVoiceMemoStreams.set(key, { buffer: liveBuffer });
  const abort = liveBuffer.abortController;

  const task = (async () => {
    try {
      let audioBuf: Buffer | null = null;
      let contentType = 'audio/mpeg';
      let errMsg = '';
      const ttsStartMs = Date.now();
      let synthesisLatencyMs = 0;

      try {
        if (params.hasConfiguredTts) {
          let firstChunk = true;
          for await (const chunk of synthesizeSpeechRawStreamFromConfig(runner.db.dataDir, {
            text: params.spokenText,
            voice: params.requestedVoice,
            speed: params.speed,
            signal: abort.signal,
            fetchImpl,
            onError: (err) => {
              if (!errMsg) errMsg = err;
            },
          })) {
            if (abort.signal.aborted) break;
            if (firstChunk) {
              firstChunk = false;
              contentType = chunk.contentType || 'audio/mpeg';
              liveBuffer.setContentType(contentType);
            }
            liveBuffer.push(chunk.data);
          }
          synthesisLatencyMs = Math.max(1, Date.now() - ttsStartMs);
        } else {
          let firstChunk = true;
          for await (const chunk of synthesizeSpeechRawStreamAudio({
            text: params.spokenText,
            voice: params.requestedVoice,
            speed: params.speed,
            signal: abort.signal,
            fetchImpl,
            allowDemoFallback: false,
            onError: (err) => {
              if (!errMsg) errMsg = err;
            },
          })) {
            if (abort.signal.aborted) break;
            if (firstChunk) {
              firstChunk = false;
              contentType = chunk.contentType || 'audio/mpeg';
              liveBuffer.setContentType(contentType);
            }
            liveBuffer.push(chunk.data);
          }
          synthesisLatencyMs = Math.max(1, Date.now() - ttsStartMs);
          if (liveBuffer.totalBytes === 0 && !errMsg) {
            errMsg = 'TTS service (ROKBOT_TTS_URL) is unreachable.';
          }
        }
        if (liveBuffer.isOverflowed() && liveBuffer.error) {
          errMsg = liveBuffer.error;
        }
        audioBuf = liveBuffer.concatBuffer();
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }

      if (abort.signal.aborted) {
        liveBuffer.abort();
        scheduleLiveMemoCleanup(runner, key, liveBuffer, LIVE_MEMO_CLEANUP_ERROR_MS);
        return;
      }

      if (audioBuf && !errMsg && audioBuf.length > 0) {
        const payloadErr = validateTtsAudioPayload(audioBuf, contentType);
        if (payloadErr) {
          errMsg = payloadErr;
        }
      }
      if (!audioBuf || audioBuf.length === 0 || errMsg) {
        const finalErr = errMsg || 'TTS synthesis failed';
        liveBuffer.fail(finalErr);
        scheduleLiveMemoCleanup(runner, key, liveBuffer, LIVE_MEMO_CLEANUP_ERROR_MS);
        try {
          patchVoiceEntryAttachment(runner, params.convId, params.entryId, params.ownerUserId, (att) => {
            const next: Record<string, unknown> = {
              ...att,
              audioStatus: 'failed',
              audioError: finalErr,
            };
            delete next.liveStreamUrl;
            return next;
          });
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
        liveBuffer.abort();
        scheduleLiveMemoCleanup(runner, key, liveBuffer, LIVE_MEMO_CLEANUP_ERROR_MS);
        return;
      }
      if (!stillExists || abort.signal.aborted) {
        liveBuffer.abort();
        scheduleLiveMemoCleanup(runner, key, liveBuffer, LIVE_MEMO_CLEANUP_ERROR_MS);
        return;
      }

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
      await fs.promises.mkdir(attDir, { recursive: true });
      const fileName = `${Date.now()}-${uuid().slice(0, 8)}-voice_note.${ext}`;
      const absPath = path.join(attDir, fileName);
      await fs.promises.writeFile(absPath, audioBuf);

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

      liveBuffer.finish({ absPath, fileName });
      scheduleLiveMemoCleanup(runner, key, liveBuffer, LIVE_MEMO_CLEANUP_READY_MS);

      patchVoiceEntryAttachment(runner, params.convId, params.entryId, params.ownerUserId, (att) => {
        const preservedTranscript =
          typeof att.transcript === 'string' && att.transcript.trim() ? att.transcript.trim() : '';
        const next: Record<string, unknown> = {
          ...att,
          kind: 'audio',
          path: absPath,
          fileName,
          mimeType: contentType,
          sizeBytes: audioBuf.length,
          durationMs,
          ...(synthesisLatencyMs > 0 ? { synthesisLatencyMs } : {}),
          transcript: preservedTranscript || params.spokenText,
          audioStatus: 'ready',
        };
        delete next.audioError;
        delete next.liveStreamUrl;
        return next;
      });
    } catch (err) {
      if (abort.signal.aborted) {
        liveBuffer.abort();
        scheduleLiveMemoCleanup(runner, key, liveBuffer, LIVE_MEMO_CLEANUP_ERROR_MS);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      liveBuffer.fail(msg);
      scheduleLiveMemoCleanup(runner, key, liveBuffer, LIVE_MEMO_CLEANUP_ERROR_MS);
      try {
        patchVoiceEntryAttachment(runner, params.convId, params.entryId, params.ownerUserId, (att) => {
          const next: Record<string, unknown> = {
            ...att,
            audioStatus: 'failed',
            audioError: msg,
          };
          delete next.liveStreamUrl;
          return next;
        });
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
  const rawTranscript = typeof audioAtt?.transcript === 'string' ? audioAtt.transcript.trim() : '';
  const spokenText =
    typeof audioAtt?.spokenText === 'string' && audioAtt.spokenText.trim()
      ? audioAtt.spokenText.trim()
      : rawTranscript;
  if (!isVoiceMemo || !audioAtt || !spokenText) {
    return { ok: false, statusCode: 404, error: 'Voice memo entry not found' };
  }

  const agentRec = runner.db.getAgentRecord(convId);
  const ownerUserId = agentRec?.ownerUserId ?? userId;

  const existingPath = typeof audioAtt.path === 'string' ? audioAtt.path.trim() : '';
  if (existingPath && fs.existsSync(existingPath)) {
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
    const next: Record<string, unknown> = {
      ...att,
      audioStatus: 'synthesizing',
      liveStreamUrl: `/local/voice/memo/stream?agentId=${encodeURIComponent(convId)}&entryId=${encodeURIComponent(entryId)}`,
    };
    delete next.audioError;
    delete next.path;
    delete next.sizeBytes;
    delete next.durationMs;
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
