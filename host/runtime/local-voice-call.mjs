import { AsyncLocalStorage } from 'node:async_hooks';
import { undeliveredFinalText, withBackgroundSessionLease } from './local-harness-bridge.mjs';
import { VOICE_CALL_REQUEST_SOURCE } from './turn-continuity.mjs';

const MAX_CONTEXT_SPOKEN_TURNS = 12;
export const VOICE_CALL_STREAM_CHANNEL = 'voice-call-stream';

const activeVoiceStream = new AsyncLocalStorage();
const streamListeners = new Set();

/** Subscribe to internal streaming voice-call text deltas (`{ channel, payload }`). */
export function subscribeVoiceCallStream(listener) {
  if (typeof listener !== 'function') return () => {};
  streamListeners.add(listener);
  return () => streamListeners.delete(listener);
}

function emitVoiceStreamFrame(payload) {
  const frame = { channel: VOICE_CALL_STREAM_CHANNEL, payload };
  for (const listener of [...streamListeners]) {
    try { listener(frame); } catch {}
  }
}

/** Emit one text-delta from the active voice-call model turn, if any. */
export function emitActiveVoiceCallDelta(delta) {
  if (typeof delta !== 'string' || !delta) return false;
  const ctx = activeVoiceStream.getStore();
  if (!ctx || ctx.closed) return false;
  ctx.seq += 1;
  emitVoiceStreamFrame({
    agentId: ctx.agentId,
    callId: ctx.callId,
    turnSeq: ctx.turnSeq,
    seq: ctx.seq,
    type: 'text-delta',
    delta,
  });
  return true;
}

/**
 * Build the hidden turn prompt delivered to a local Bot during a live voice call.
 * Uses the exact framing referenced by VOICE_CALL_DIRECTIVE in prompt-runtime.mjs
 * so models rank plain-text spoken output above the SendToUser-only rule.
 */
export function buildVoiceCallTurnPrompt({ callId, request, spokenTurns = [] } = {}) {
  const current = typeof request === 'string' ? request.trim() : '';
  const history = Array.isArray(spokenTurns)
    ? spokenTurns.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : [];
  const prior = history.at(-1) === current ? history.slice(0, -1) : history;
  const recent = prior.slice(-MAX_CONTEXT_SPOKEN_TURNS);

  const lines = [
    `[Voice call${typeof callId === 'string' && callId.trim() ? ` ${callId.trim()}` : ''}]`,
    "This is the user's active voice call request while the caller is on the line.",
    'Answer directly in plain assistant text so the Host can read your reply aloud.',
    'Do not call SendToUser for your spoken answer; only use SendToUser if you must show something on screen such as a link, code block, or file.',
  ];
  if (recent.length > 0) {
    lines.push('', 'Earlier spoken requests on this call:');
    for (const item of recent) lines.push(`- ${item}`);
  }
  lines.push('', `Caller just said: ${current}`);
  return lines.join('\n');
}

/**
 * Extract the plain-text spoken reply from a completed runner.run() result.
 */
export function extractVoiceCallAnswer(result) {
  if (!result || typeof result !== 'object' || result.aborted || result.pausedForUpgrade === true) {
    return '';
  }
  const finalText = undeliveredFinalText(result);
  if (finalText) return finalText;
  return (result.sentMessageCount ?? 0) === 0 && typeof result.text === 'string'
    ? result.text.trim()
    : '';
}

function refused(refusal) {
  return { answer: null, refusal, isStillWorking: false };
}

function isAgentUnavailable(tm, runtimeCtx, agentId) {
  if (!agentId || !tm || tm.disposed) return true;
  if (runtimeCtx?.extensions?.('turn-execution')?.isLocalWorkAllowed === false) return true;
  if ((tm.getPauseState?.()?.owner ?? null) !== null) return true;
  if (tm.sessions?.deletedAgentIds?.has?.(agentId)) return true;
  if (tm.sessions?.isAgentGone?.(agentId) === true) return true;
  const rosterEntry = tm.roster?.listAgentsSync?.()?.find?.((entry) => entry?.id === agentId);
  if (rosterEntry?.isGroup === true) return true;
  return false;
}

/**
 * Execute one voice-call turn directly on the local Bot's runner instead of
 * relying on the 7891cb0 server-agent-proxy / RPCVoiceCallHarness relay.
 */
export async function runLocalVoiceCallNudge(tm, runtimeCtx, args = {}) {
  const request = typeof args?.request === 'string' ? args.request.trim() : '';
  if (!request) return refused('empty-request');

  const agentId = typeof args?.id === 'string' ? args.id.trim() : '';
  if (isAgentUnavailable(tm, runtimeCtx, agentId)) return refused('agent-unavailable');

  const prompt = buildVoiceCallTurnPrompt({
    callId: args?.callId,
    request,
    spokenTurns: args?.spokenTurns,
  });

  const log = tm.hostLog ?? ((msg) => console.warn(msg));
  const callId = typeof args?.callId === 'string' ? args.callId : '';
  const turnSeq = Array.isArray(args?.spokenTurns) ? args.spokenTurns.length : 0;
  try {
    return await withBackgroundSessionLease(tm.sessions, agentId, async (session) => {
      const runner = tm.ensureRunnerRegistry(runtimeCtx).getRunner(session);
      let result;
      let cancelled = false;
      const streamContext = { agentId, callId, turnSeq, seq: 0, closed: false };
      const task = async () => {
        tm.runLifecycle?.beginSessionRun?.(session);
        try {
          result = await activeVoiceStream.run(streamContext, () => runner.run(prompt, {
            hidden: true,
            isSilenceAllowed: true,
            agentId,
            requestSource: VOICE_CALL_REQUEST_SOURCE,
            autoReviewEpoch: 'continue',
          }, { kind: 'all' }));
        } finally {
          streamContext.closed = true;
          emitVoiceStreamFrame({ agentId, callId, turnSeq, seq: streamContext.seq + 1, type: 'done' });
          tm.runLifecycle?.endSessionRun?.(session);
          await tm.roster?.emitAgentUpdate?.(agentId);
        }
      };

      if (typeof tm.runLifecycle?.enqueueExclusiveRun === 'function') {
        await tm.runLifecycle.enqueueExclusiveRun(agentId, task, {
          lane: 'user',
          source: VOICE_CALL_REQUEST_SOURCE,
          onCancelled: () => { cancelled = true; },
        });
      } else {
        await task();
      }

      if (cancelled || result?.aborted || result?.pausedForUpgrade === true) {
        return refused('agent-unavailable');
      }
      const answer = extractVoiceCallAnswer(result);
      return { answer: answer || null, refusal: null, isStillWorking: false };
    });
  } catch (error) {
    log(`[local-voice-call] ${agentId} failed: ${error?.message ?? error}`, 'warn');
    return refused('agent-unavailable');
  }
}

/**
 * Wrap the Host gateway API so self-hosted Bots run voice-call turns locally
 * while server-proxied Bots keep the upstream relay path.
 */
export function withLocalVoiceCall(api, host) {
  if (!api || typeof api.nudgeVoiceCall !== 'function') return api;
  const origNudge = api.nudgeVoiceCall.bind(api);
  return {
    ...api,
    async nudgeVoiceCall(args) {
      const agentId = args?.id;
      const proxy = host?.hostExtensions?.api?.('server-agent-proxy');
      const isServerProxied = Boolean(
        agentId && (proxy?.isProxiedAgent?.(agentId) === true || host?.transcript?.sessions?.isServerHostedAgent?.(agentId) === true),
      );
      if (isServerProxied) return origNudge(args);
      const runtimeCtx = { extensions: (id) => host?.hostExtensions?.api?.(id) };
      return runLocalVoiceCallNudge(host?.transcript, runtimeCtx, args);
    },
  };
}
