import { api, TransportError } from '@/transport';
import type { VoicePreference } from '@rokbot/protocol';

export type VoiceReplayState = 'idle' | 'loading' | 'playing' | 'error';

export interface VoiceReplayStateUpdate {
  state: VoiceReplayState;
  errorCode?: number;
  errorMessage?: string;
}

interface ActivePlayback {
  turnKey: string;
  token: number;
  audio: HTMLAudioElement | null;
  objectUrl: string | null;
  onUpdate: (update: VoiceReplayStateUpdate) => void;
}

let activePlayback: ActivePlayback | null = null;
let sequenceToken = 0;

function base64ToBlobUrl(audioBase64: string, mimeType: string): { url: string; revoke: boolean } {
  const clean = audioBase64.replace(/^data:[^;]+;base64,/i, '');
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
    try {
      const bin = atob(clean);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: mimeType || 'audio/wav' });
      return { url: URL.createObjectURL(blob), revoke: true };
    } catch {
      // fall back to data URL
    }
  }
  return { url: `data:${mimeType || 'audio/wav'};base64,${clean}`, revoke: false };
}

function cleanupPlayback(pb: ActivePlayback | null, notifyIdle: boolean): void {
  if (!pb) return;
  try {
    if (pb.audio) {
      pb.audio.onended = null;
      pb.audio.onerror = null;
      pb.audio.pause();
      pb.audio.src = '';
    }
  } catch {
    // ignore
  }
  if (pb.objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(pb.objectUrl);
    } catch {
      // ignore
    }
  }
  if (notifyIdle) {
    pb.onUpdate({ state: 'idle' });
  }
}

/** Stop any currently active voice turn replay and revoke its Blob URL. */
export function stopActiveVoiceReplay(): void {
  const prev = activePlayback;
  activePlayback = null;
  cleanupPlayback(prev, true);
}

/** Return the currently active turn key (for tests & UI inspection). */
export function getActiveVoiceReplayKey(): string | null {
  return activePlayback?.turnKey ?? null;
}

function isLegacyReplayStreamError(err: unknown): boolean {
  const status =
    err instanceof TransportError
      ? err.status
      : typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : undefined;
  if (status !== 404 && status !== 405 && status !== 501) return false;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const body = (err as { body?: { code?: unknown; error?: unknown } })?.body;
  const bodyCode = typeof body?.code === 'string' ? body.code : '';
  const bodyErr = typeof body?.error === 'string' ? body.error : '';
  if (
    bodyCode === 'cache_expired' ||
    /cache_expired|audio cache expired/i.test(msg) ||
    /cache_expired|audio cache expired/i.test(bodyErr)
  ) {
    return false;
  }
  return true;
}

/**
 * Single-active-player coordinator for VoiceCallReceiptCard turn replay buttons.
 * Starting any turn stops and revokes the previous active turn immediately.
 * Clicking the currently playing turn stops it cleanly.
 */
export async function toggleVoiceTurnReplay(params: {
  turnKey: string;
  agentId: string;
  speaker: 'user' | 'assistant';
  text: string;
  voice?: VoicePreference;
  callId?: string;
  onUpdate: (update: VoiceReplayStateUpdate) => void;
}): Promise<void> {
  const { turnKey, agentId, speaker, text, voice, callId, onUpdate } = params;

  // Toggle off if already playing or loading the same turn
  if (activePlayback && activePlayback.turnKey === turnKey) {
    stopActiveVoiceReplay();
    return;
  }

  // Stop any other active playback immediately
  stopActiveVoiceReplay();

  const token = ++sequenceToken;
  const entry: ActivePlayback = {
    turnKey,
    token,
    audio: null,
    objectUrl: null,
    onUpdate,
  };
  activePlayback = entry;
  onUpdate({ state: 'loading' });

  try {
    let audioUrl = '';
    let shouldRevoke = false;

    try {
      const streamRes = await api.createVoiceReplayStream({
        agentId,
        speaker,
        text,
        ...(voice ? { voice } : {}),
        ...(callId ? { callId } : {}),
      });
      if (!activePlayback || activePlayback.token !== token) return;
      if (streamRes?.streamUrl) {
        audioUrl = api.transport.assetUrl(streamRes.streamUrl);
      }
    } catch (streamErr) {
      if (!activePlayback || activePlayback.token !== token) return;
      if (!isLegacyReplayStreamError(streamErr)) {
        throw streamErr;
      }
    }

    if (!audioUrl) {
      const res = await api.replayVoiceTurn({
        agentId,
        speaker,
        text,
        ...(voice ? { voice } : {}),
        ...(callId ? { callId } : {}),
      });

      // If superseded while loading, ignore
      if (!activePlayback || activePlayback.token !== token) return;

      const b64 = res?.audioBase64 || res?.audio || '';
      if (!b64) {
        throw new TransportError('Empty audio payload', 404);
      }
      const resolved = base64ToBlobUrl(b64, res.mimeType || 'audio/wav');
      audioUrl = resolved.url;
      shouldRevoke = resolved.revoke;
    }

    const audio = new Audio(audioUrl);
    entry.audio = audio;
    entry.objectUrl = shouldRevoke ? audioUrl : null;

    audio.onended = () => {
      if (activePlayback?.token === token) {
        activePlayback = null;
        cleanupPlayback(entry, true);
      }
    };
    audio.onerror = () => {
      if (activePlayback?.token === token) {
        activePlayback = null;
        cleanupPlayback(entry, false);
        onUpdate({ state: 'error', errorMessage: 'Playback failed' });
      }
    };

    await audio.play();
    if (!activePlayback || activePlayback.token !== token) {
      cleanupPlayback(entry, false);
      return;
    }
    onUpdate({ state: 'playing' });
  } catch (err) {
    if (activePlayback?.token === token) {
      activePlayback = null;
      cleanupPlayback(entry, false);
      const status =
        err instanceof TransportError
          ? err.status
          : typeof (err as { status?: unknown })?.status === 'number'
            ? ((err as { status: number }).status)
            : undefined;
      onUpdate({
        state: 'error',
        errorCode: status,
        errorMessage: err instanceof Error ? err.message : 'Playback failed',
      });
    }
  }
}
