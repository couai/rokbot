import { badRequest, optNum, optStr, str, type Args } from '../../util/http.js';
import type { VoiceGateway } from '../voice.js';
import type { RpcCall } from './context.js';

type VoiceCall = RpcCall<{ voice: VoiceGateway }>;

export function getVoiceCall({ deps, method, args, auth }: VoiceCall): unknown {
  const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  return deps.voice.getCallForAgent(id);
}

export function recordVoiceCall({ deps, method, args, auth }: VoiceCall): unknown {
  const recordObj = args.record && typeof args.record === 'object' ? (args.record as Args) : args;
  const nestedCall = recordObj.call && typeof recordObj.call === 'object' ? (recordObj.call as Args) : undefined;
  const agentId = optStr(recordObj, 'agentId', method) ?? optStr(recordObj, 'id', method) ?? optStr(args, 'id', method);
  if (!agentId) throw badRequest(`${method}: args.agentId: must be string`);
  deps.auth.assertAgentAccess(auth, agentId);
  const callId =
    optStr(recordObj, 'callId', method) ??
    (nestedCall ? optStr(nestedCall, 'callId', method) : undefined) ??
    optStr(args, 'callId', method) ??
    optStr(recordObj, 'sessionId', method);
  const startedAtMs =
    optNum(recordObj, 'startedAtMs', method) ??
    (nestedCall ? optNum(nestedCall, 'startedAtMs', method) : undefined);
  const endedAtMs =
    optNum(recordObj, 'endedAtMs', method) ??
    (nestedCall ? optNum(nestedCall, 'endedAtMs', method) : undefined);
  const durationMs =
    optNum(recordObj, 'durationMs', method) ??
    (nestedCall ? optNum(nestedCall, 'durationMs', method) : undefined);
  const rawTurns = Array.isArray(recordObj.turns)
    ? recordObj.turns
    : Array.isArray(nestedCall?.turns)
      ? nestedCall.turns
      : [];
  const turns = rawTurns
    .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
    .map((t) => ({
      speaker: (t.speaker === 'user' || t.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
      text: String(t.text ?? t.content ?? ''),
      timestampMs:
        typeof t.timestampMs === 'number'
          ? t.timestampMs
          : typeof t.atMs === 'number'
            ? t.atMs
            : Date.now(),
      hasCachedAudio: Boolean(t.hasCachedAudio),
    }));
  const summary =
    optStr(recordObj, 'summary', method) ??
    optStr(recordObj, 'description', method) ??
    (nestedCall ? optStr(nestedCall, 'summary', method) ?? optStr(nestedCall, 'description', method) : undefined);
  const ending =
    optStr(recordObj, 'ending', method) ??
    (nestedCall ? optStr(nestedCall, 'ending', method) : undefined);
  return deps.voice.recordVoiceCall({
    agentId,
    userId: auth.user.id,
    callId,
    startedAtMs,
    endedAtMs,
    durationMs,
    turns,
    summary,
    ending,
    audioBase64: optStr(recordObj, 'audioBase64', method),
    dedupeWindowMs: 10_000,
  });
}

export function setVoiceCallPresence({ deps, method, args, auth }: VoiceCall): unknown {
  const id = optStr(args, 'id', method) ?? (args.record && typeof args.record === 'object' ? optStr(args.record as Args, 'agentId', method) : undefined);
  if (id) deps.auth.assertAgentAccess(auth, id);
  return null;
}
