import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { api } from '@/transport';
import { Composer } from '@/components/chat/Composer';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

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

  it('renders Plan A whisper quote without border-l-2, strips markdown, and shows author prefix', async () => {
    const onJump = vi.fn();
    useSessionStore.setState({ hostId: 'h-quote', cache: null, lang: 'zh-CN' });
    const userMsg = {
      id: 'u-md-1',
      kind: 'message',
      role: 'user',
      content: '**v0.3.10** 的 `manifest.json` 同步到 R2 了吗？',
      timestampMs: 1000,
    } as unknown as TolerantTranscriptEntry;
    const botMsg = {
      id: 'a-md-1',
      kind: 'message',
      role: 'assistant',
      content: '已核对，还未同步。',
      replyTo: 'u-md-1',
      timestampMs: 2000,
    } as unknown as TolerantTranscriptEntry;

    render(
      <TranscriptEntryCard
        agentId="bot-quote"
        item={{ kind: 'entry', entry: botMsg }}
        allEntries={[userMsg, botMsg]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
        onJumpToEntry={onJump}
      />,
    );

    const quoteBtn = screen.getByTestId('reply-quote-a-md-1');
    expect(quoteBtn.className).not.toContain('border-l-2');
    expect(quoteBtn.textContent).toContain('你');
    expect(quoteBtn.textContent).toContain('v0.3.10 的 manifest.json 同步到 R2 了吗？');
    expect(quoteBtn.textContent).not.toContain('**');
    expect(quoteBtn.textContent).not.toContain('`');

    await userEvent.click(quoteBtn);
    expect(onJump).toHaveBeenCalledWith('u-md-1');
  });

  it('renders filename and micro-thumbnail instead of [Message] when quoting image-only message', () => {
    const dataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const userImgMsg = {
      id: 'u-img-1',
      kind: 'message',
      role: 'user',
      content: '',
      timestampMs: 1000,
      attachments: [{ kind: 'image', url: dataUrl, fileName: 'home-layout.png' }],
    } as unknown as TolerantTranscriptEntry;
    const botMsg = {
      id: 'a-img-1',
      kind: 'message',
      role: 'assistant',
      content: '间距建议收紧到 12px。',
      replyTo: 'u-img-1',
      timestampMs: 2000,
    } as unknown as TolerantTranscriptEntry;

    render(
      <TranscriptEntryCard
        agentId="bot-quote"
        item={{ kind: 'entry', entry: botMsg }}
        allEntries={[userImgMsg, botMsg]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    const quoteBtn = screen.getByTestId('reply-quote-a-img-1');
    expect(quoteBtn.textContent).toContain('home-layout.png');
    expect(quoteBtn.textContent).not.toContain('[Message]');
    const thumb = quoteBtn.querySelector('img');
    expect(thumb).toBeTruthy();
    expect(thumb?.getAttribute('src')).toBe(dataUrl);
  });

  it('renders graceful fallback cue when replyTo target is outside current window', async () => {
    const onJump = vi.fn();
    useSessionStore.setState({ hostId: 'h-quote', cache: null, lang: 'zh-CN' });
    const botMsg = {
      id: 'a-miss-1',
      kind: 'message',
      role: 'assistant',
      content: '收到，已经处理完了。',
      replyTo: 'older-entry-999',
      timestampMs: 3000,
    } as unknown as TolerantTranscriptEntry;

    render(
      <TranscriptEntryCard
        agentId="bot-quote"
        item={{ kind: 'entry', entry: botMsg }}
        allEntries={[botMsg]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
        onJumpToEntry={onJump}
      />,
    );

    const quoteBtn = screen.getByTestId('reply-quote-a-miss-1');
    expect(quoteBtn.textContent).toContain('引用了更早的消息');
    await userEvent.click(quoteBtn);
    expect(onJump).toHaveBeenCalledWith('older-entry-999');
  });

  it('renders borderless Composer quote strip with cleaned markdown and author prefix', async () => {
    useUiStore.setState({ pendingJumpEntryId: null });
    useChatStore.setState({
      draftByAgent: {
        'bot-quote': {
          text: '',
          quote: {
            entryId: 'entry-1',
            excerpt: '**需要** 我重跑 `R2` 吗？',
            authorName: 'RokBot',
          },
          attachments: [],
          updatedAt: Date.now(),
        },
      },
    });

    render(<Composer agent={{ id: 'bot-quote', name: 'QuoteBot', isGroup: false } as never} />);

    const strip = screen.getByTestId('composer-quote-strip');
    const jumpBtn = screen.getByTestId('composer-quote-jump-btn');
    expect(jumpBtn.className).not.toContain('border-l-2');
    expect(strip.textContent).toContain('RokBot:');
    expect(strip.textContent).toContain('需要 我重跑 R2 吗？');
    expect(strip.textContent).not.toContain('**');
    expect(strip.textContent).not.toContain('`');

    await userEvent.click(jumpBtn);
    expect(useUiStore.getState().pendingJumpEntryId).toBe('entry-1');
  });
});
