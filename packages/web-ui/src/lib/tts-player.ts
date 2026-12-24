import { create } from 'zustand';
import { api } from '@/transport';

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
      activeAudio.pause();
    } catch {
      // ignore
    }
    activeAudio = null;
  }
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
      const res = await api.synthesizeSpeech(cleaned, agentId);
      if (reqId !== activeRequestId) return;
      const audio = new Audio(`data:${res.mimeType || 'audio/mpeg'};base64,${res.audio}`);
      activeAudio = audio;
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
      set({ status: 'playing' });
      await audio.play();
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
