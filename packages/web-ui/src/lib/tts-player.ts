import { create } from 'zustand';
import { api, TransportError } from '@/transport';

export type TtsPlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused';

interface TtsState {
  status: TtsPlaybackStatus;
  agentId: string | null;
  entryId: string | null;
  preview: string;
  error: string | null;
  startReadAloud: (agentId: string, entryId: string, text: string) => Promise<void>;
  togglePause: () => void;
  stop: () => void;
}

let activeAudio: HTMLAudioElement | null = null;
let activeRequestId = 0;

function cleanupAudio(): void {
  if (activeAudio) {
    try {
      activeAudio.onended = null;
      activeAudio.onerror = null;
      activeAudio.onpause = null;
      activeAudio.onplay = null;
      activeAudio.onplaying = null;
      activeAudio.pause();
    } catch {
      // ignore
    }
    activeAudio = null;
  }
}

function isLegacyRouteError(err: unknown): boolean {
  const status =
    err instanceof TransportError
      ? err.status
      : typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : undefined;
  return status === 404 || status === 405 || status === 501;
}

export const useTtsStore = create<TtsState>((set, get) => ({
  status: 'idle',
  agentId: null,
  entryId: null,
  preview: '',
  error: null,

  startReadAloud: async (agentId, entryId, text) => {
    const cleaned = text.trim();
    if (!cleaned) return;
    const reqId = ++activeRequestId;
    cleanupAudio();
    const preview = cleaned.replace(/\s+/g, ' ').slice(0, 72);
    set({
      status: 'loading',
      agentId,
      entryId,
      preview,
      error: null,
    });

    try {
      let audioSrc = '';
      try {
        const streamRes = await api.createSpeechStream(cleaned, agentId);
        if (reqId !== activeRequestId) return;
        if (streamRes?.streamUrl) {
          audioSrc = api.transport.assetUrl(streamRes.streamUrl);
        }
      } catch (streamErr) {
        if (reqId !== activeRequestId) return;
        if (!isLegacyRouteError(streamErr)) {
          throw streamErr;
        }
      }

      if (!audioSrc) {
        const res = await api.synthesizeSpeech(cleaned, agentId);
        if (reqId !== activeRequestId) return;
        audioSrc = `data:${res.mimeType || 'audio/mpeg'};base64,${res.audio}`;
      }

      const audio = new Audio(audioSrc);
      activeAudio = audio;
      audio.onplaying = () => {
        if (reqId !== activeRequestId) return;
        set({ status: 'playing' });
      };
      audio.onended = () => {
        if (reqId !== activeRequestId) return;
        cleanupAudio();
        set({ status: 'idle', agentId: null, entryId: null, preview: '', error: null });
      };
      audio.onerror = () => {
        if (reqId !== activeRequestId) return;
        cleanupAudio();
        set({ status: 'idle', agentId: null, entryId: null, preview: '', error: 'Playback failed' });
      };
      await audio.play();
      if (reqId !== activeRequestId) return;
      if (get().status === 'loading') {
        set({ status: 'playing' });
      }
    } catch (err) {
      if (reqId !== activeRequestId) return;
      cleanupAudio();
      set({
        status: 'idle',
        agentId: null,
        entryId: null,
        preview: '',
        error: err instanceof Error ? err.message : 'TTS unavailable',
      });
      throw err;
    }
  },

  togglePause: () => {
    const cur = get().status;
    if (!activeAudio) return;
    if (cur === 'playing') {
      activeAudio.pause();
      set({ status: 'paused' });
    } else if (cur === 'paused') {
      void activeAudio.play().catch(() => undefined);
      set({ status: 'playing' });
    }
  },

  stop: () => {
    activeRequestId += 1;
    cleanupAudio();
    set({ status: 'idle', agentId: null, entryId: null, preview: '', error: null });
  },
}));
