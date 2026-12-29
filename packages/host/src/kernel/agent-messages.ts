import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import { groupRelayNotice } from './group-orchestrator.js';
import type { AgentMessageDispatchFn } from './tools/types.js';
import type { TurnLifecycle } from './turn-lifecycle.js';

interface AgentMessagesDeps {
  db: Pick<HostDatabase,
    'getAgentRecord' | 'listAgentRecordsForUser' | 'getTranscriptTail' | 'getGroupMemberIds' |
    'appendTranscriptEntry' | 'updateAgentFields' | 'toAgentSummary'>;
  bus: Pick<EventBus, 'publish' | 'hasForegroundClient'>;
  turns: Pick<TurnLifecycle, 'current'>;
  runHiddenTurn: (agentId: string, userId: string, prompt: string, opts: { groupSpeakerIds: string[]; contextNotice: boolean }) => Promise<void>;
  runFollowUpTurn: (agentId: string, userId: string, prompt: string, opts: { preserveUnread: boolean }) => void;
}

/** Deliver a peer message in a shared group or to both agents’ private transcripts. */
export class AgentMessages {
  constructor(private readonly deps: AgentMessagesDeps) {}

  appendGroupPost(
    group: AgentRecord,
    author: { id: string; name: string },
    content: string,
    replyTo?: string,
  ): TolerantTranscriptEntry {
    const entry = this.deps.db.appendTranscriptEntry(group.id, {
      kind: 'send-message',
      id: `send-${uuid().slice(0, 12)}`,
      streaming: false,
      author: { id: author.id, name: author.name, kind: 'agent' },
      ...(replyTo ? { replyTo } : {}),
      message: { type: 'text', content },
      timestampMs: Date.now(),
    });
    this.deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: group.id, entry },
      { ownerUserId: group.ownerUserId, agentId: group.id },
    );
    return entry;
  }

  sendAgentMessage(params: Parameters<AgentMessageDispatchFn>[0]): ReturnType<AgentMessageDispatchFn> {
    const sender = this.deps.db.getAgentRecord(params.fromAgentId);
    if (!sender) return { ok: false, error: `unknown sender agent: ${params.fromAgentId}` };

    let target: AgentRecord | null = null;
    if (params.toAgentId) {
      target = this.deps.db.getAgentRecord(params.toAgentId);
    } else if (params.toAgentName) {
      const needle = params.toAgentName.trim().toLowerCase();
      const candidates = this.deps.db.listAgentRecordsForUser(sender.ownerUserId, 'member');
      target = candidates.find((a) => a.name.toLowerCase() === needle) ?? null;
    }

    if (!target || (target.ownerUserId !== sender.ownerUserId && target.ownerUserId !== params.userId)) {
      return { ok: false, error: 'Target agent not found' };
    }
    if (target.id === sender.id) {
      return { ok: false, error: 'Cannot send message to self' };
    }

    let text = params.message.trim();
    if (!text) return { ok: false, error: 'message is required' };

    const now = Date.now();
    const recentEntries = this.deps.db.getTranscriptTail(sender.id, undefined, 24).entries;
    let checkedIncoming = false;
    let checkedOutbound = false;
    for (let i = recentEntries.length - 1; i >= 0 && (!checkedIncoming || !checkedOutbound); i--) {
      const entry = recentEntries[i];
      if (!entry || entry.kind !== 'message') continue;
      const entryTs = typeof entry.timestampMs === 'number' ? entry.timestampMs : 0;
      const entryContent =
        typeof (entry as { content?: unknown }).content === 'string'
          ? (entry as { content: string }).content.trim()
          : '';
      const fromId = (entry as { fromAgent?: { id?: string } }).fromAgent?.id;
      const toId = (entry as { toAgent?: { id?: string } }).toAgent?.id;
      if (!checkedIncoming && fromId === target.id) {
        checkedIncoming = true;
        if (entryTs > 0 && now - entryTs < 10 * 60_000 && text === entryContent) {
          const fallback = params.fallbackContent?.trim();
          if (fallback && fallback !== entryContent) {
            text = fallback;
          } else {
            return {
              ok: false,
              error: 'Refused to echo back the exact incoming message verbatim to its sender. Send your actual response or result instead.',
            };
          }
        }
      }
      if (!checkedOutbound && toId === target.id) {
        checkedOutbound = true;
        if (entryTs > 0 && now - entryTs < 10_000 && text === entryContent) {
          return {
            ok: false,
            error: 'Duplicate message to the same agent suppressed within 10s window.',
          };
        }
      }
    }

    // Work between members of a group happens in the group, where the user can follow it: from a group
    // turn, a message to another member is posted there as an @mention instead of to its 1:1 chat.
    const room = params.conversationAgentId ? this.deps.db.getAgentRecord(params.conversationAgentId) : null;
    if (room?.isGroup && params.dispatchTurn !== false) {
      const memberIds = this.deps.db.getGroupMemberIds(room.id);
      if (memberIds.includes(sender.id) && memberIds.includes(target.id)) {
        const entry = this.appendGroupPost(room, sender, `@${target.name} ${text}`);
        // The running group turn hands over to the members its posts mention. Without one, start it.
        if (!this.deps.turns.current(room.id)) {
          void this.deps.runHiddenTurn(room.id, params.userId, groupRelayNotice([sender.name]), {
            contextNotice: true,
            groupSpeakerIds: [target.id],
          });
        }
        return { ok: true, fromAgentId: sender.id, toAgentId: target.id, senderEntryId: entry.id, dispatched: true };
      }
    }

    const fromAgent = { id: sender.id, name: sender.name, kind: 'agent' as const };
    const toAgent = { id: target.id, name: target.name, kind: 'agent' as const };

    const senderEntry = this.deps.db.appendTranscriptEntry(sender.id, {
      kind: 'message',
      id: `msg-${uuid().slice(0, 12)}`,
      role: 'assistant',
      content: text,
      toAgent,
      isStreaming: false,
      timestampMs: now,
    });
    const updatedSender = this.deps.db.updateAgentFields(sender.id, { lastActivityAtMs: now });
    this.deps.bus.publish('transcript', { type: 'appended', agentId: sender.id, entry: senderEntry }, { ownerUserId: sender.ownerUserId, agentId: sender.id });
    if (updatedSender) {
      this.deps.bus.publish('agent-upserted', { activeAgentId: sender.id, agent: this.deps.db.toAgentSummary(updatedSender, false) }, { ownerUserId: updatedSender.ownerUserId, agentId: sender.id });
    }

    const recipientEntry = this.deps.db.appendTranscriptEntry(target.id, {
      kind: 'message',
      id: `msg-${uuid().slice(0, 12)}`,
      role: 'assistant',
      content: text,
      fromAgent,
      isStreaming: false,
      timestampMs: now,
    });
    const shouldDispatch = params.dispatchTurn !== false;
    const activeForegroundView = Boolean(target.isActive && this.deps.bus.hasForegroundClient(target.ownerUserId));
    const markTargetUnreadNow = !shouldDispatch && !activeForegroundView;
    const updatedTarget = this.deps.db.updateAgentFields(target.id, {
      lastActivityAtMs: now,
      ...(markTargetUnreadNow ? { hasUnread: true, unreadCount: target.unreadCount + 1 } : {}),
    });
    this.deps.bus.publish('transcript', { type: 'appended', agentId: target.id, entry: recipientEntry }, { ownerUserId: target.ownerUserId, agentId: target.id });
    if (updatedTarget) {
      this.deps.bus.publish('agent-upserted', { activeAgentId: target.id, agent: this.deps.db.toAgentSummary(updatedTarget, false) }, { ownerUserId: updatedTarget.ownerUserId, agentId: target.id });
    }

    if (shouldDispatch) {
      this.deps.runFollowUpTurn(target.id, target.ownerUserId, text, { preserveUnread: true });
    }

    return {
      ok: true,
      fromAgentId: sender.id,
      toAgentId: target.id,
      senderEntryId: senderEntry.id,
      recipientEntryId: recipientEntry.id,
      dispatched: shouldDispatch,
    };
  }
}
