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
});
