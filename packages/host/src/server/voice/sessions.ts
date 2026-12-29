import type { AgentKernel } from '../../kernel/kernel.js';
import type { HostDatabase } from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import { newToken, uuid } from '../../util/ids.js';
import { getVoiceOptions, readVoiceConfig } from '../external-services.js';
import type { PendingVoiceSession } from '../voice-call-types.js';
import { normalizeVoicePreference } from '../voice-synthesis.js';
import type { IncomingVoiceCalls } from './incoming-calls.js';

export type CreateVoiceSessionParams = {
  agentId: string;
  userId: string;
  deviceId: string | null;
  audioProcessing?: string;
  voice?: unknown;
  origin: string;
  incomingCallId?: string;
};

export function createVoiceSession(
  params: CreateVoiceSessionParams,
  db: HostDatabase,
  pending: Map<string, PendingVoiceSession>,
  incomingCalls: IncomingVoiceCalls,
  kernel?: AgentKernel,
) {
  const now = Date.now();
  for (const [k, v] of pending) {
    if (v.expiresAtMs <= now) {
      v.pregenOpening?.abortController.abort();
      pending.delete(k);
    }
  }
  if (pending.size >= 128) {
    throw new HttpError(429, 'too many pending voice sessions');
  }
  let userPendingCount = 0;
  for (const v of pending.values()) {
    if (v.userId === params.userId) userPendingCount += 1;
  }
  if (userPendingCount >= 8) {
    throw new HttpError(429, 'too many pending voice sessions for this user');
  }
  const agent = db.getAgentRecord(params.agentId);
  const voiceDefaults = getVoiceOptions(db.dataDir).defaults;
  const persistedVoice = normalizeVoicePreference(agent?.voice, {
    voiceId: voiceDefaults.voiceId,
    speed: voiceDefaults.speed,
  });
  const voice = params.voice ? normalizeVoicePreference(params.voice, persistedVoice) : persistedVoice;
  if (params.voice && agent) {
    db.updateAgentFields(params.agentId, { voice: { ...voice } });
  }

  const matchedIncoming = params.incomingCallId
    ? incomingCalls.acceptForSession(params.incomingCallId, params)
    : null;
  const rawPregen = matchedIncoming ? incomingCalls.takeOpeningPregen(matchedIncoming.callId) : undefined;
  const pregenOpening =
    rawPregen && rawPregen.voiceId === voice.voiceId && Math.abs(rawPregen.speed - voice.speed) <= 0.01
      ? rawPregen
      : (() => {
          rawPregen?.abortController.abort();
          return undefined;
        })();
  const callId = matchedIncoming?.callId ?? `vcall-${uuid().slice(0, 12)}`;
  const clientSecret = newToken(); // 43-char base64url
  const expiresAtMs = now + 60_000;
  pending.set(clientSecret, {
    secret: clientSecret,
    callId,
    agentId: params.agentId,
    userId: params.userId,
    deviceId: params.deviceId,
    audioProcessing: params.audioProcessing ?? 'native-aec-v1',
    voice,
    expiresAtMs,
    ...(matchedIncoming?.openingLine ? { openingLine: matchedIncoming.openingLine } : {}),
    ...(matchedIncoming?.reason ? { callReason: matchedIncoming.reason } : {}),
    ...(pregenOpening ? { pregenOpening } : {}),
  });
  const wsOrigin = params.origin.replace(/^http/i, 'ws');
  const transferTargets = db
    .listAgentRecordsForUser(params.userId, 'member')
    .filter((a) => !a.isGroup && a.id !== params.agentId)
    .map((a) => ({ agentId: a.id, name: a.name, role: a.role || 'assistant' }));
  const voiceFileCfg = readVoiceConfig(db.dataDir);
  const modelName =
    voiceFileCfg?.tts?.model?.trim() ||
    (kernel?.isDemoLlmMode() ? 'rokbot-voice-demo-1' : 'gpt-4o-realtime-preview');
  return {
    callId,
    clientSecret,
    websocketUrl: `${wsOrigin}/local/voice/realtime`,
    model: modelName,
    voice,
    transferTargets,
    handoffGreeting: `Hello, this is ${agent?.name ?? 'your assistant'} ready to continue our call.`,
    expiresAtUnixSeconds: Math.floor(expiresAtMs / 1000),
  };
}
