import type { WebSocket } from 'ws';
import type { VoiceCallTurnInput, VoiceSidecarState } from '../kernel/voice-tools.js';
import type { NormalizedVoicePreference } from './voice-synthesis.js';

export type SendVoiceEvent = (type: string, payload?: Record<string, unknown>) => void;

export interface VoiceHangupOptions {
  reason?: string;
  afterItemId?: string;
  waitForPlayback: boolean;
  estimatedAudioMs?: number;
  spokenText?: string;
}

export interface PregeneratedOpeningAudio {
  text: string;
  voiceId: string;
  speed: number;
  abortController: AbortController;
  audioPromise: Promise<{
    buffer: Buffer;
    contentType: string;
    isFallback: boolean;
  } | null>;
}

export interface VoiceCallTurnRecord extends VoiceCallTurnInput {
  timestampMs: number;
  hasCachedAudio: boolean;
}

export interface PendingVoiceSession {
  secret: string;
  callId: string;
  agentId: string;
  userId: string;
  deviceId: string | null;
  audioProcessing: string;
  voice: NormalizedVoicePreference;
  expiresAtMs: number;
  openingLine?: string;
  callReason?: string;
  pregenOpening?: PregeneratedOpeningAudio;
}

export interface ActiveAgentCall {
  callId: string;
  agentId?: string;
  userId: string;
  startedAt: number;
  ws: WebSocket;
  voice: NormalizedVoicePreference;
  liveTurns?: VoiceCallTurnRecord[];
  sidecar?: VoiceSidecarState;
  onDisplaced?: () => void;
  onTransferred?: (toAgentId: string) => void;
  onEndRequested?: (params: { reason?: string; farewell?: string }) => void;
  onMainThreadNotice?: (notice: {
    kind: 'approval-needed' | 'task-completed' | 'task-failed';
    summary: string;
    subagentId?: string;
    origin?: 'voice' | 'main';
  }) => void;
}
