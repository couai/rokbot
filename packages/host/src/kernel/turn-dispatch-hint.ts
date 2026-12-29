import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import type { TurnDispatchLane } from './engine/index.js';
import type { ChatMessage } from './providers/types.js';

/** Persist the same worker hint we insert before the user message so replay keeps its exact prefix. */
export function applyDispatchHint(
  db: HostDatabase, convId: string, messages: ChatMessage[],
  lane: TurnDispatchLane, sticky: { subagentId: string } | null | undefined,
): void {
  const laneHint =
    lane === 'CONTINUE_WORKER' && sticky
      ? `Suggested lane: CONTINUE_WORKER (resume sticky worker \`${sticky.subagentId}\` via MessageWorker).`
      : lane === 'WORKER_EXEC'
        ? 'Suggested lane: WORKER_EXEC (emit a brief 1-sentence reply AND call DispatchWorkerTask with background=true in this single step — skip preliminary RecallMemory/UpdateTrackedTasks; parallel DispatchWorkerTask calls are allowed).'
        : '';
  if (!laneHint) return;
  const laneReminder = `<system-reminder>${laneHint}</system-reminder>`;
  const recentEntries = db.getActiveTranscriptAfterSeq(convId, 0, 12, { excludeTurnMarkers: true });
  let anchorEntryId: string | undefined;
  let existingLaneEntry: TolerantTranscriptEntry | undefined;
  for (let k = recentEntries.length - 1; k >= 0; k--) {
    const cand = recentEntries[k]!;
    if (cand.kind === 'message' && (cand as { role?: string }).role === 'user' && cand.id) {
      anchorEntryId = cand.id;
      break;
    }
    if (cand.kind === 'send-message' || cand.kind === 'tool-result') break;
  }
  if (anchorEntryId) {
    for (let k = recentEntries.length - 1; k >= 0; k--) {
      const cand = recentEntries[k]!;
      if (cand.kind === 'send-message' || cand.kind === 'tool-result') break;
      if (
        cand.kind === 'runtime-context' &&
        (cand as { anchorEntryId?: string }).anchorEntryId === anchorEntryId &&
        typeof cand.id === 'string' &&
        cand.id.startsWith('lane-')
      ) {
        existingLaneEntry = cand;
        break;
      }
    }
    if (existingLaneEntry) {
      db.updateTranscriptEntry(convId, {
        ...existingLaneEntry,
        digest: 'lane-hint',
        content: laneReminder,
        timestampMs: Date.now(),
      } as unknown as TolerantTranscriptEntry);
    } else {
      db.appendTranscriptEntry(convId, {
        kind: 'runtime-context',
        id: `lane-${uuid().slice(0, 10)}`,
        digest: 'lane-hint',
        content: laneReminder,
        anchorEntryId,
        timestampMs: Date.now(),
      } as unknown as TolerantTranscriptEntry);
    }
  }
  let insertIdx = -1;
  for (let mi = messages.length - 1; mi >= 0; mi--) {
    if (messages[mi]?.role === 'user') {
      insertIdx = mi;
      break;
    }
  }
  const reminderMsg: ChatMessage = { role: 'user', content: laneReminder };
  if (insertIdx >= 0) {
    // Avoid duplicating if the anchored runtime-context entry was already replayed into messages.
    const prevMsg = messages[insertIdx - 1];
    if (!(prevMsg?.role === 'user' && prevMsg.content === laneReminder)) {
      messages.splice(insertIdx, 0, reminderMsg);
    }
  } else {
    messages.push(reminderMsg);
  }
}
