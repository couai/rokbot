import type { VoiceCallTurnRecord } from '../voice-call-types.js';

// Persist only the display transcript and any assistant playback correction.
// Caller envelopes can contain private runtime instructions and live screen data.
export function receiptTurn(turn: VoiceCallTurnRecord): VoiceCallTurnRecord {
  const { speaker, text, timestampMs, hasCachedAudio } = turn;
  return {
    speaker, text, timestampMs, hasCachedAudio,
    ...(speaker === 'assistant' && turn.modelFacingText !== undefined
      ? { modelFacingText: turn.modelFacingText } : {}),
  };
}

export function normalizeCacheText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function mergeVoiceCallTurns(
  existing: VoiceCallTurnRecord[],
  incoming: VoiceCallTurnRecord[],
): VoiceCallTurnRecord[] {
  if (incoming.length === 0) return existing.map((t) => ({ ...t }));
  if (existing.length === 0) return incoming.map((t) => ({ ...t }));
  const merged = existing.map((t) => ({ ...t }));
  // Mobile receipts may arrive on either side of WS close without the Host's marker.
  const matchText = (turn: VoiceCallTurnRecord) => normalizeCacheText(
    turn.speaker === 'assistant' ? turn.text.replace(/\s+\[interrupted\]$/, '') : turn.text,
  );
  const matchedIdx = new Set<number>();
  for (const inc of incoming) {
    const incNorm = matchText(inc);
    if (!incNorm) continue;
    let match = -1;
    for (let i = 0; i < merged.length; i++) {
      if (matchedIdx.has(i)) continue;
      const ex = merged[i]!;
      if (ex.speaker === inc.speaker && matchText(ex) === incNorm) {
        match = i;
        break;
      }
    }
    if (match >= 0) {
      matchedIdx.add(match);
      const ex = merged[match]!;
      ex.hasCachedAudio = Boolean(ex.hasCachedAudio || inc.hasCachedAudio);
      if (inc.modelFacingText !== undefined) ex.modelFacingText = inc.modelFacingText;
    } else {
      merged.push({ ...inc });
    }
  }
  return merged;
}
