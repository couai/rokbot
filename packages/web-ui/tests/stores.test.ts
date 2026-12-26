import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import {
  buildOfficialBotSections,
  classifyAgentGroup,
  groupAgentsForSidebar,
  readStoredListArrangement,
  useRosterStore,
} from '@/stores/roster-store';
import { StreamFlushPacer, useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { readNotificationWatermark, useSessionStore } from '@/stores/session-store';
import { api, TransportError } from '@/transport';

function makeAgent(id: string, patch: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name: id,
    title: '',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: null,
    lastMessageId: null,
    lastMessagePreview: null,
    lastMessagePreviewSource: null,
    lastMessageAuthorId: null,
    newestEntryId: null,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 0,
    lastActivityAt: 0,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
    ...patch,
  };
}

describe('stores (roster, chat, outbox)', () => {
  beforeEach(() => {
    localStorage.clear();
    useOutboxStore.setState({ items: [], processing: false });
    useChatStore.setState({
      entriesByAgent: {},
      optimisticByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
  });

  it('classifies and sorts agents into pending/running/unread/read with pins first', () => {
    const aPending = makeAgent('a1', {
      pendingAction: { kind: 'approval', since: 100, entryId: 'e1' },
      isRunning: true,
    });
    const aRunning = makeAgent('a2', { isRunning: true, hasUnread: true });
    const aUnread = makeAgent('a3', { unreadCount: 2, lastMessageAt: 500 });
    const aReadNewer = makeAgent('a4', { lastMessageAt: 800, lastViewedAt: 900 });
    const aReadPinned = makeAgent('a5', { lastMessageAt: 100, lastViewedAt: 200 });
    const aHidden = makeAgent('a6', { isHiddenFromSidebar: true });

    expect(classifyAgentGroup(aPending)).toBe('pending');
    expect(classifyAgentGroup(aRunning)).toBe('running');
    expect(classifyAgentGroup(aUnread)).toBe('unread');
    expect(classifyAgentGroup(aReadNewer)).toBe('read');

    const grouped = groupAgentsForSidebar(
      [aPending, aRunning, aUnread, aReadNewer, aReadPinned, aHidden],
      ['a5'],
    );

    expect(grouped.pending.map((a) => a.id)).toEqual(['a1']);
    expect(grouped.running.map((a) => a.id)).toEqual(['a2']);
    expect(grouped.unread.map((a) => a.id)).toEqual(['a3']);
    expect(grouped.read.map((a) => a.id)).toEqual(['a5', 'a4']);
  });

  it('defaults listArrangement to official BOT grouping and builds pinned + custom + others sections', () => {
    localStorage.clear();
    expect(readStoredListArrangement()).toBe('official');

    const a1 = makeAgent('a1', { name: 'Alpha', lastMessageAt: 500 });
    const a2 = makeAgent('a2', { name: 'Beta', lastMessageAt: 400 });
    const a3 = makeAgent('a3', { name: 'Gamma', lastMessageAt: 300 });
    const a4 = makeAgent('a4', { name: 'Delta', lastMessageAt: 200 });
    const hidden = makeAgent('a5', { name: 'Hidden', isHiddenFromSidebar: true });

    const sections = buildOfficialBotSections(
      [a1, a2, a3, a4, hidden],
      ['a1'],
      [{ id: 'sec-eng', name: '研发组', agentIds: ['a2', 'a3'] }],
    );

    expect(sections.pinned.map((a) => a.id)).toEqual(['a1']);
    expect(sections.custom).toHaveLength(1);
    expect(sections.custom[0]!.items.map((a) => a.id)).toEqual(['a2', 'a3']);
    expect(sections.others.map((a) => a.id)).toEqual(['a4']);
  });

  it('batches 16ms streaming deltas and reconciles optimistic messages by clientNonce', async () => {
    vi.useFakeTimers();
    useChatStore.setState({
      optimisticByAgent: {
        'bot-1': [
          {
            clientNonce: 'nonce-1',
            agentId: 'bot-1',
            prompt: 'hi',
            attachmentNames: [],
            timestampMs: 1000,
            status: 'sending',
          },
        ],
      },
    });

    const chat = useChatStore.getState();
    chat.queueStreamingEntry('bot-1', 'appended', {
      id: 'm1',
      kind: 'message',
      role: 'user',
      content: 'hi',
      clientNonce: 'nonce-1',
      timestampMs: 1001,
    });
    chat.queueReasoningDelta('bot-1', 'r1', 'Step 1 ');
    chat.queueReasoningDelta('bot-1', 'r1', 'Step 2');

    // Not flushed before 50ms min interval
    vi.advanceTimersByTime(40);
    expect(useChatStore.getState().entriesByAgent['bot-1']).toBeUndefined();

    vi.advanceTimersByTime(15);

    const state = useChatStore.getState();
    expect(state.optimisticByAgent['bot-1']).toHaveLength(0);
    // Reasoning deltas must stay suppressed from visible transcript entries.
    expect(state.entriesByAgent['bot-1']).toHaveLength(1);
    expect((state.entriesByAgent['bot-1']![0] as { id: string }).id).toBe('m1');
    vi.useRealTimers();
  });

  it('checks promptAcceptanceStatus before resending in outbox retry queue', async () => {
    const statusSpy = vi
      .spyOn(api, 'promptAcceptanceStatus')
      .mockResolvedValue({ accepted: true });
    const sendSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true });

    const item = useOutboxStore.getState().enqueue({
      agentId: 'bot-1',
      clientNonce: 'nonce-abc',
      prompt: 'retry me',
      attachmentPaths: [],
      attachmentNames: [],
    });

    const ok = await useOutboxStore.getState().retryItem(item.id, true);
    expect(ok).toBe(true);
    expect(statusSpy).toHaveBeenCalledWith('nonce-abc', 'bot-1');
    expect(sendSpy).not.toHaveBeenCalled();
    expect(useOutboxStore.getState().items).toHaveLength(0);

    // Permanent 413 error stops retries immediately
    statusSpy.mockRejectedValueOnce(new TransportError('Unknown nonce', 404));
    sendSpy.mockRejectedValueOnce(new TransportError('Payload too large', 413));
    const item2 = useOutboxStore.getState().enqueue({
      agentId: 'bot-1',
      clientNonce: 'nonce-413',
      prompt: 'huge',
      attachmentPaths: [],
      attachmentNames: [],
    });
    const ok2 = await useOutboxStore.getState().retryItem(item2.id, true);
    expect(ok2).toBe(false);
    expect(useOutboxStore.getState().items[0]?.permanentError).toBe(true);

    statusSpy.mockRestore();
    sendSpy.mockRestore();
  });

  it('StreamFlushPacer adapts interval within 50ms..500ms obeying maxDutyCycle=0.5 and relaxWeight=0.25', () => {
    const pacer = new StreamFlushPacer({ minIntervalMs: 50, maxIntervalMs: 500, maxDutyCycle: 0.5, relaxWeight: 0.25 });
    expect(pacer.currentIntervalMs).toBe(50);

    // Slow flush of 120ms -> target = 120 / 0.5 = 240ms
    expect(pacer.recordFlushDuration(120)).toBe(240);

    // Fast flush of 5ms -> target = 50ms, relaxes by 0.25: 240 + (50 - 240) * 0.25 = 192.5
    expect(pacer.recordFlushDuration(5)).toBe(192.5);

    // Very slow flush clamps at 500ms
    expect(pacer.recordFlushDuration(400)).toBe(500);

    pacer.reset();
    expect(pacer.currentIntervalMs).toBe(50);
  });

  it('persists notification read watermark in localStorage, deduplicates by ID, and auto-clears on chat open', () => {
    localStorage.clear();
    useSessionStore.setState({
      hostId: 'h-test',
      notifications: [],
      unreadNotificationIds: [],
      unreadNotificationCount: 0,
    });

    const n1 = { id: 'notif-1', type: 'reply', agentId: 'bot-1', title: 'T1', body: 'B1', createdAt: new Date(1000).toISOString() };
    const n2 = { id: 'notif-2', type: 'reply', agentId: 'bot-2', title: 'T2', body: 'B2', createdAt: new Date(2000).toISOString() };
    const session = useSessionStore.getState();
    session.pushNotification(n1);
    session.pushNotification(n1); // duplicate ID ignored
    session.pushNotification(n2);

    expect(useSessionStore.getState().notifications).toHaveLength(2);
    expect(useSessionStore.getState().unreadNotificationCount).toBe(2);

    // Opening bot-1 chat clears bot-1's unread notification
    useRosterStore.getState().selectAgent('bot-1');
    expect(useSessionStore.getState().unreadNotificationIds).toEqual(['notif-2']);
    expect(useSessionStore.getState().unreadNotificationCount).toBe(1);

    // Clearing all persists watermark in localStorage
    useSessionStore.getState().clearUnreadNotifications();
    expect(useSessionStore.getState().unreadNotificationCount).toBe(0);
    const wm = readNotificationWatermark('h-test');
    expect(wm.lastNotificationId).toBe('notif-2');
    expect(wm.lastNotificationReadAt).toBeGreaterThan(0);

    // Pushing an older notification covered by watermark does not re-increment unread count
    useSessionStore.getState().pushNotification({
      id: 'notif-old',
      type: 'reply',
      agentId: 'bot-1',
      title: 'Old',
      body: 'Old',
      createdAt: new Date(500).toISOString(),
    });
    expect(useSessionStore.getState().unreadNotificationCount).toBe(0);
  });
});
