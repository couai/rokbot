import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  buildOfficialBotSections,
  classifyAgentGroup,
  groupAgentsForSidebar,
  readStoredListArrangement,
  useRosterStore,
} from '@/stores/roster-store';
import {
  MAX_IN_MEMORY_ENTRY_AGENTS,
  StreamFlushPacer,
  mergeTranscriptEntries,
  resetChatRuntime,
  shouldReconcileOptimisticMessage,
  useChatStore,
} from '@/stores/chat-store';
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

  it('reconciles optimistic messages precisely by kind and clientNonce', async () => {
    const textOpt = {
      clientNonce: 'n1',
      agentId: 'bot-1',
      prompt: 'hello',
      attachmentNames: ['a.png'],
      timestampMs: 1000,
      status: 'sending' as const,
    };
    const attachmentEntry = {
      id: 'att-1', kind: 'user-attachment', file_path: '/tmp/a.png', file_name: 'a.png',
      clientNonce: 'n1', timestampMs: 1001,
    };
    const messageEntry = {
      id: 'u-1', kind: 'message', role: 'user', content: 'hello',
      clientNonce: 'n1', timestampMs: 1002,
    };
    expect(shouldReconcileOptimisticMessage(textOpt, attachmentEntry as never)).toBe(false);
    expect(shouldReconcileOptimisticMessage(textOpt, messageEntry as never)).toBe(true);
    const pureAttachment = { ...textOpt, prompt: '' };
    expect(shouldReconcileOptimisticMessage(pureAttachment, attachmentEntry as never)).toBe(true);
    expect(shouldReconcileOptimisticMessage(textOpt, { ...messageEntry, clientNonce: 'n2' } as never)).toBe(false);

    vi.useFakeTimers();
    useChatStore.setState({ optimisticByAgent: { 'bot-1': [textOpt] } });
    const chat = useChatStore.getState();
    chat.queueStreamingEntry('bot-1', 'appended', attachmentEntry as never);
    vi.advanceTimersByTime(60);
    expect(useChatStore.getState().optimisticByAgent['bot-1']).toHaveLength(1);
    chat.queueStreamingEntry('bot-1', 'appended', messageEntry as never);
    vi.advanceTimersByTime(60);
    expect(useChatStore.getState().optimisticByAgent['bot-1']).toHaveLength(0);
    vi.useRealTimers();
  });

  it('applyTranscriptSnapshot keeps text optimistic bubble until a matching user message arrives', () => {
    const optimistic = {
      clientNonce: 'snap-1',
      agentId: 'bot-1',
      prompt: 'hello',
      attachmentNames: [],
      timestampMs: 1000,
      status: 'sending' as const,
    };
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [] },
      optimisticByAgent: { 'bot-1': [optimistic] },
    });
    const chat = useChatStore.getState();
    chat.applyTranscriptSnapshot('bot-1', [{
      id: 'att-1', kind: 'user-attachment', file_path: '/tmp/a', file_name: 'a',
      clientNonce: 'snap-1', timestampMs: 1001,
    }]);
    expect(useChatStore.getState().optimisticByAgent['bot-1']).toHaveLength(1);

    chat.applyTranscriptSnapshot('bot-1', [
      {
        id: 'att-1', kind: 'user-attachment', file_path: '/tmp/a', file_name: 'a',
        clientNonce: 'snap-1', timestampMs: 1001,
      },
      {
        id: 'u-1', kind: 'message', role: 'user', content: 'hello',
        clientNonce: 'snap-1', timestampMs: 1002,
      },
    ]);
    expect(useChatStore.getState().optimisticByAgent['bot-1']).toHaveLength(0);
  });

  it('applySendPromptEntries normalizes lenient entries, upgrades optimistic bubbles, and refreshes on empty entries', async () => {
    const optimistic = {
      clientNonce: 'admit-1',
      agentId: 'bot-1',
      prompt: 'hello',
      attachmentNames: [],
      timestampMs: 1000,
      status: 'sending' as const,
    };
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [] },
      optimisticByAgent: { 'bot-1': [optimistic] },
    });
    useChatStore.getState().applySendPromptEntries('bot-1', [
      null,
      'bad',
      { id: 'r-1', kind: 'reasoning', content: 'hidden', timestampMs: 999 },
      { id: 'att-1', kind: 'user-attachment', file_path: '/tmp/a', file_name: 'a', clientNonce: 'admit-1', timestampMs: 1001 },
      { id: 'u-1', kind: 'message', role: 'user', content: 'hello', clientNonce: 'admit-1', timestampMs: 1002, seq: 2 },
    ]);
    const state = useChatStore.getState();
    expect(state.entriesByAgent['bot-1']!.map((e) => e.id)).toEqual(['att-1', 'u-1']);
    expect(state.optimisticByAgent['bot-1']).toHaveLength(0);

    const transcriptSpy = vi.spyOn(api, 'getAgentTranscriptWindow').mockResolvedValue({ entries: [], nextBeforeSeq: null });
    useRosterStore.setState({ selectedAgentId: 'bot-refresh', agents: [makeAgent('bot-refresh')] });
    try {
      useChatStore.getState().applySendPromptEntries('bot-refresh', []);
      await Promise.resolve();
      expect(transcriptSpy).toHaveBeenCalledWith({ id: 'bot-refresh', limit: 80 });
    } finally {
      useRosterStore.setState({ selectedAgentId: null, agents: [] });
      transcriptSpy.mockRestore();
    }
  });

  it('outbox status probe, sendPrompt, and timeout status probe consume admitted entries', async () => {
    const makeOptimistic = (nonce: string) => ({
      clientNonce: nonce,
      agentId: 'bot-1',
      prompt: 'hi',
      attachmentNames: [],
      timestampMs: 1000,
      status: 'sending' as const,
    });
    const admitted = (id: string, nonce: string) => ({
      id, kind: 'message', role: 'user', content: 'hi', clientNonce: nonce, timestampMs: 1001, seq: 1,
    });

    // Retry status probe
    useChatStore.setState({ optimisticByAgent: { 'bot-1': [makeOptimistic('probe-1')] }, entriesByAgent: {} });
    const statusSpy = vi.spyOn(api, 'promptAcceptanceStatus').mockResolvedValue({
      accepted: true, entries: [admitted('m-probe', 'probe-1')],
    });
    const sendSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true });
    const item = useOutboxStore.getState().enqueue({
      agentId: 'bot-1', clientNonce: 'probe-1', prompt: 'hi', attachmentPaths: [], attachmentNames: [],
    });
    await expect(useOutboxStore.getState().retryItem(item.id, true)).resolves.toBe(true);
    expect(useChatStore.getState().entriesByAgent['bot-1']!.map((e) => e.id)).toEqual(['m-probe']);
    expect(useChatStore.getState().optimisticByAgent['bot-1']).toHaveLength(0);

    // Fresh sendPrompt response
    useChatStore.setState({ optimisticByAgent: { 'bot-1': [makeOptimistic('send-1')] }, entriesByAgent: {} });
    statusSpy.mockRestore();
    sendSpy.mockResolvedValue({ accepted: true, entries: [admitted('m-send', 'send-1')] });
    await useOutboxStore.getState().submit({
      agentId: 'bot-1', clientNonce: 'send-1', prompt: 'hi', attachmentPaths: [], attachmentNames: [],
    });
    expect(useChatStore.getState().entriesByAgent['bot-1']!.map((e) => e.id)).toEqual(['m-send']);
    expect(useChatStore.getState().optimisticByAgent['bot-1']).toHaveLength(0);

    // Timeout / lost response then status probe
    useChatStore.setState({ optimisticByAgent: { 'bot-1': [makeOptimistic('timeout-1')] }, entriesByAgent: {} });
    sendSpy.mockRejectedValue(new TransportError('timeout', 0));
    const statusSpy2 = vi.spyOn(api, 'promptAcceptanceStatus').mockResolvedValue({
      accepted: true, entries: [admitted('m-timeout', 'timeout-1')],
    });
    await useOutboxStore.getState().submit({
      agentId: 'bot-1', clientNonce: 'timeout-1', prompt: 'hi', attachmentPaths: [], attachmentNames: [],
    });
    expect(useChatStore.getState().entriesByAgent['bot-1']!.map((e) => e.id)).toEqual(['m-timeout']);
    expect(useChatStore.getState().optimisticByAgent['bot-1']).toHaveLength(0);
    statusSpy2.mockRestore();
    sendSpy.mockRestore();
  });

  it('deleteSelected success and failure preserve messages that arrive during the request', async () => {
    const e1 = { id: 'e1', kind: 'message', role: 'user', content: 'one', timestampMs: 1000, seq: 1 };
    const e2 = { id: 'e2', kind: 'message', role: 'assistant', content: 'two', timestampMs: 2000, seq: 2 };
    const e3 = { id: 'e3', kind: 'message', role: 'assistant', content: 'arrived', timestampMs: 3000, seq: 3 };

    let resolveDelete!: (value: { ok: boolean; agentId: string; deletedIds: string[]; remainingCount: number }) => void;
    const deleteSpy = vi.spyOn(api, 'deleteMessages').mockImplementation(
      () => new Promise((resolve) => { resolveDelete = resolve; }),
    );
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [e1, e2] as never },
      selectedEntryIds: ['e1'],
    });
    const pendingSuccess = useChatStore.getState().deleteSelected('bot-1');
    useChatStore.setState((s) => ({
      entriesByAgent: { ...s.entriesByAgent, 'bot-1': [...s.entriesByAgent['bot-1']!, e3 as never] },
    }));
    resolveDelete({ ok: true, agentId: 'bot-1', deletedIds: ['e1'], remainingCount: 2 });
    await pendingSuccess;
    expect(useChatStore.getState().entriesByAgent['bot-1']!.map((e) => e.id)).toEqual(['e2', 'e3']);

    let rejectDelete!: (err: unknown) => void;
    deleteSpy.mockImplementation(() => new Promise((_resolve, reject) => { rejectDelete = reject; }));
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [e1, e2] as never },
      selectedEntryIds: ['e1'],
    });
    const pendingFail = useChatStore.getState().deleteSelected('bot-1');
    useChatStore.setState((s) => ({
      entriesByAgent: { ...s.entriesByAgent, 'bot-1': [...s.entriesByAgent['bot-1']!, e3 as never] },
    }));
    rejectDelete(new Error('delete failed'));
    await pendingFail;
    expect(useChatStore.getState().entriesByAgent['bot-1']!.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
    deleteSpy.mockRestore();
  });

  it('deleteSingleEntry failure restores only the missing entry around newer messages', async () => {
    const e1 = { id: 'e1', kind: 'message', role: 'user', content: 'one', timestampMs: 1000, seq: 1 };
    const e2 = { id: 'e2', kind: 'message', role: 'assistant', content: 'two', timestampMs: 2000, seq: 2 };
    const e3 = { id: 'e3', kind: 'message', role: 'assistant', content: 'arrived', timestampMs: 3000, seq: 3 };
    let rejectDelete!: (err: unknown) => void;
    const deleteSpy = vi.spyOn(api, 'deleteMessages').mockImplementation(
      () => new Promise((_resolve, reject) => { rejectDelete = reject; }),
    );
    useChatStore.setState({ entriesByAgent: { 'bot-1': [e1, e2] as never } });
    const pending = useChatStore.getState().deleteSingleEntry('bot-1', 'e1');
    useChatStore.setState((s) => ({
      entriesByAgent: { ...s.entriesByAgent, 'bot-1': [...s.entriesByAgent['bot-1']!, e3 as never] },
    }));
    rejectDelete(new Error('delete failed'));
    await pending;
    expect(useChatStore.getState().entriesByAgent['bot-1']!.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
    deleteSpy.mockRestore();
  });

  it('evicts inactive off-screen agents from entriesByAgent LRU beyond MAX_IN_MEMORY_ENTRY_AGENTS while protecting active, running/streaming, and dirty-draft bots', () => {
    resetChatRuntime();
    useRosterStore.setState({
      selectedAgentId: 'bot-active',
      agents: [
        makeAgent('bot-active'),
        makeAgent('bot-running', { isRunning: true }),
      ],
    });
    useChatStore.setState({
      draftByAgent: {
        'bot-dirty': { text: 'unsent draft', attachments: [], updatedAt: Date.now() },
      },
    });

    const chat = useChatStore.getState();
    chat.applyTranscriptSnapshot('bot-active', [
      { id: 'e-active', kind: 'message', role: 'assistant', content: 'active', timestampMs: 1 },
    ]);
    chat.applyTranscriptSnapshot('bot-running', [
      { id: 'e-run', kind: 'message', role: 'assistant', content: 'running', timestampMs: 2 },
    ]);
    chat.applyTranscriptSnapshot('bot-dirty', [
      { id: 'e-dirty', kind: 'message', role: 'assistant', content: 'dirty', timestampMs: 3 },
    ]);
    chat.applyTranscriptSnapshot('bot-streaming', [
      {
        id: 'e-stream',
        kind: 'message',
        role: 'assistant',
        content: 'streaming...',
        isStreaming: true,
        timestampMs: 4,
      },
    ]);

    // Visit enough inactive bots to exceed MAX_IN_MEMORY_ENTRY_AGENTS
    const totalInactive = MAX_IN_MEMORY_ENTRY_AGENTS + 5;
    for (let i = 0; i < totalInactive; i += 1) {
      chat.applyTranscriptSnapshot(`bot-idle-${i}`, [
        { id: `e-${i}`, kind: 'message', role: 'assistant', content: `idle-${i}`, timestampMs: 10 + i },
      ]);
    }

    const entries = useChatStore.getState().entriesByAgent;
    // All 4 protected agents must remain intact
    expect(entries['bot-active']).toBeDefined();
    expect(entries['bot-running']).toBeDefined();
    expect(entries['bot-dirty']).toBeDefined();
    expect(entries['bot-streaming']).toBeDefined();

    // Total keys capped at MAX_IN_MEMORY_ENTRY_AGENTS
    expect(Object.keys(entries).length).toBe(MAX_IN_MEMORY_ENTRY_AGENTS);

    // Oldest inactive bots evicted, newest inactive bots retained
    expect(entries['bot-idle-0']).toBeUndefined();
    expect(entries[`bot-idle-${totalInactive - 1}`]).toBeDefined();
  });

  it('mergeTranscriptEntries preserves reactions/myReactions on same-id and attDedupKey replacements', () => {
    const existingMsg = {
      id: 'm-1',
      kind: 'message',
      role: 'assistant',
      content: 'hello',
      seq: 1,
      timestampMs: 1000,
      reactions: { '👍': 2 },
      myReactions: ['👍'],
    } as unknown as TolerantTranscriptEntry;
    const incomingMsgWithoutReactions = {
      id: 'm-1',
      kind: 'message',
      role: 'assistant',
      content: 'hello updated',
      seq: 1,
      timestampMs: 1000,
    } as unknown as TolerantTranscriptEntry;

    const upserted = mergeTranscriptEntries([existingMsg], [incomingMsgWithoutReactions], 'upsert');
    expect(upserted).toHaveLength(1);
    expect((upserted[0] as { content?: string }).content).toBe('hello updated');
    expect((upserted[0] as { reactions?: Record<string, number> }).reactions).toEqual({ '👍': 2 });
    expect((upserted[0] as { myReactions?: string[] }).myReactions).toEqual(['👍']);

    // attDedupKey replacement (no id -> real id) carries reactions/myReactions
    const existingAtt = {
      id: '',
      kind: 'user-attachment',
      clientNonce: 'n-att',
      path: 'file:///tmp/photo.png',
      seq: 2,
      timestampMs: 2000,
      reactions: { '❤️': 1 },
      myReactions: ['❤️'],
    } as unknown as TolerantTranscriptEntry;
    const incomingAtt = {
      id: 'att-real-1',
      kind: 'user-attachment',
      clientNonce: 'n-att',
      path: '/tmp/photo.png',
      seq: 2,
      timestampMs: 2000,
    } as unknown as TolerantTranscriptEntry;

    const attMerged = mergeTranscriptEntries([existingAtt], [incomingAtt], 'upsert');
    expect(attMerged).toHaveLength(1);
    expect(attMerged[0]?.id).toBe('att-real-1');
    expect((attMerged[0] as { reactions?: Record<string, number> }).reactions).toEqual({ '❤️': 1 });
    expect((attMerged[0] as { myReactions?: string[] }).myReactions).toEqual(['❤️']);
  });

  it('mergeTranscriptEntries enforces strictly transitive ordering across mixed seq and seq-less entries', () => {
    const a = { id: 'a', kind: 'message', role: 'user', content: 'A', seq: 1, timestampMs: 3000 } as TolerantTranscriptEntry;
    const b = { id: 'b', kind: 'message', role: 'assistant', content: 'B', seq: 2, timestampMs: 1000 } as TolerantTranscriptEntry;
    const c = { id: 'c', kind: 'message', role: 'user', content: 'C', timestampMs: 2000 } as TolerantTranscriptEntry;
    const d = { id: 'd', kind: 'message', role: 'user', content: 'D', timestampMs: 3500 } as TolerantTranscriptEntry;

    const items = [a, b, c, d];
    // Every permutation must yield the exact same deterministic total order:
    // seq=1 (a) must precede seq=2 (b), c (ts=2000 < 3000) precedes a, d (ts=3500 >= 3000) follows b.
    const permute = <T,>(arr: T[]): T[][] => {
      if (arr.length <= 1) return [arr];
      const out: T[][] = [];
      for (let i = 0; i < arr.length; i += 1) {
        const rest = arr.slice(0, i).concat(arr.slice(i + 1));
        for (const p of permute(rest)) out.push([arr[i]!, ...p]);
      }
      return out;
    };

    const expected = ['c', 'a', 'b', 'd'];
    for (const p of permute(items)) {
      const merged = mergeTranscriptEntries([], p, 'upsert');
      expect(merged.map((e) => e.id)).toEqual(expected);
    }

    // Normal monotonic timestamps place seq-less entry between surrounding seq entries
    const s1 = { id: 's1', kind: 'message', role: 'user', content: '1', seq: 1, timestampMs: 1000 } as TolerantTranscriptEntry;
    const s2 = { id: 's2', kind: 'message', role: 'assistant', content: '2', seq: 2, timestampMs: 2000 } as TolerantTranscriptEntry;
    const mid = { id: 'mid', kind: 'message', role: 'user', content: 'mid', timestampMs: 1500 } as TolerantTranscriptEntry;
    expect(mergeTranscriptEntries([s1, s2], [mid], 'upsert').map((e) => e.id)).toEqual(['s1', 'mid', 's2']);
  });
});
