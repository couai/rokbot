import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/transport';
import { useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';

describe('Reply-to quote draft hydration & sending', () => {
  beforeEach(() => {
    useRosterStore.setState({
      agents: [{ id: 'bot-quote', name: 'QuoteBot', isGroup: false } as never],
      selectedAgentId: 'bot-quote',
    });
    useChatStore.setState({
      entriesByAgent: {
        'bot-quote': [
          {
            id: 'entry-1',
            kind: 'message',
            role: 'user',
            content: '检查一下 Mac Mini 上的 host 更新了吗',
            timestampMs: 1000,
          },
        ],
      },
      draftByAgent: {},
      optimisticByAgent: {},
    });
    useOutboxStore.setState({ items: [], pendingKeys: new Set() });
    useSessionStore.setState({ hostId: 'h-quote', cache: null });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('hydrates remote draft replyTo without prepending empty blockquote lines on send', async () => {
    vi.useFakeTimers();
    const draftSpy = vi.spyOn(api, 'getAgentDraft').mockResolvedValue({
      text: '',
      replyTo: 'entry-missing-from-window',
      updatedAtMs: 2000,
    });
    const windowSpy = vi.spyOn(api, 'openAgentWindowed').mockResolvedValue({
      entries: [],
      nextBeforeSeq: null,
      hasMoreBefore: false,
      windowReachesBoundary: true,
    });
    const sendSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true });

    await useChatStore.getState().openChat('bot-quote');
    await vi.advanceTimersByTimeAsync(200);

    expect(draftSpy).toHaveBeenCalledWith('bot-quote');
    expect(windowSpy).toHaveBeenCalled();
    expect(useChatStore.getState().draftByAgent['bot-quote']?.quote).toEqual({
      entryId: 'entry-missing-from-window',
      excerpt: '',
    });

    useChatStore.getState().setDraftText('bot-quote', '这个呢');
    vi.useRealTimers();
    const ok = await useChatStore.getState().sendMessage('bot-quote');
    expect(ok).toBe(true);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'bot-quote',
        prompt: '这个呢',
        replyTo: 'entry-missing-from-window',
      }),
    );
  });

  it('keeps delivered send-message entries intact after subsequent SendToUser(NO_REPLY) / suppressedSilent turns and refreshTail', async () => {
    const deliveredEntry = {
      id: 'reply-5023586f-e62',
      seq: 9004,
      kind: 'send-message',
      streaming: false,
      requestId: 'req-75c6b26a-358',
      message: { type: 'text', content: '两个修复线程仍在运行，有结果后再汇报。' },
      timestampMs: 1_798_670_871_706,
    } as const;

    const silentToolCall = {
      id: 'tc-f449b595-569',
      seq: 9007,
      kind: 'tool-call',
      toolCallId: 'call_no_reply',
      name: 'SendToUser',
      input: { content: 'NO_REPLY', end_turn: true },
      status: 'done',
      requestId: 'req-f203358f-c91',
      timestampMs: 1_798_670_875_902,
    } as const;

    const silentToolResult = {
      id: 'tr-7b1c9e78-594',
      seq: 9008,
      kind: 'tool-result',
      toolCallId: 'call_no_reply',
      output: { ok: true, suppressedSilent: true, endTurn: true },
      isError: false,
      requestId: 'req-f203358f-c91',
      timestampMs: 1_798_670_875_907,
    } as const;

    const silentEnded = {
      id: 'te-turn-ed58251e-ab0',
      seq: 9009,
      kind: 'turn-ended',
      turnId: 'turn-ed58251e-ab0',
      requestId: 'req-f203358f-c91',
      status: 'completed',
      contextExcluded: true,
      timestampMs: 1_798_670_875_944,
    } as const;

    vi.useFakeTimers();
    useChatStore.getState().queueStreamingEntry('bot-quote', 'appended', deliveredEntry as never);
    useChatStore.getState().queueStreamingEntry('bot-quote', 'appended', silentToolCall as never);
    useChatStore.getState().queueStreamingEntry('bot-quote', 'appended', silentToolResult as never);
    useChatStore.getState().queueStreamingEntry('bot-quote', 'appended', silentEnded as never);
    await vi.advanceTimersByTimeAsync(100);
    vi.useRealTimers();

    const entriesNow = useChatStore.getState().entriesByAgent['bot-quote'] ?? [];
    expect(entriesNow.some((e) => e.id === 'reply-5023586f-e62')).toBe(true);

    vi.spyOn(api, 'getAgentTranscriptWindow').mockResolvedValue({
      entries: [deliveredEntry as never, silentEnded as never],
      nextBeforeSeq: null,
      hasMoreBefore: false,
      windowReachesBoundary: true,
    });
    await useChatStore.getState().refreshTail('bot-quote');

    const afterRefresh = useChatStore.getState().entriesByAgent['bot-quote'] ?? [];
    expect(afterRefresh.some((e) => e.id === 'reply-5023586f-e62')).toBe(true);
  });
});
