import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { useChatStore } from '@/stores/chat-store';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport';

describe('TurnEndedErrorChip', () => {
  beforeEach(() => {
    useSessionStore.setState({ lang: 'zh' });
    useChatStore.setState({
      entriesByAgent: {
        'bot-1': [
          { id: 'u1', kind: 'message', role: 'user', content: '执行任务', timestampMs: 1000 },
          {
            id: 'te-1',
            kind: 'turn-ended',
            status: 'error',
            error: 'Stream error: terminated (read ECONNRESET)',
            timestampMs: 2000,
          },
        ] as TolerantTranscriptEntry[],
      },
      multiSelectMode: false,
      selectedEntryIds: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('humanizes raw Stream error messages and provides one-click Continue and Retry actions on the latest turn error', async () => {
    const sendSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ ok: true } as never);
    const regenSpy = vi.spyOn(api, 'regenerateMessage').mockResolvedValue({
      ok: true,
      accepted: true,
      agentId: 'bot-1',
      branchedIds: ['te-1'],
    });

    const errorEntry = useChatStore.getState().entriesByAgent['bot-1']![1]!;
    render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry: errorEntry }}
        isGroup={false}
        showAuthorHeader={false}
        groupedWithPrev={false}
        groupedWithNext={false}
        isHighlighted={false}
        highlightQuery=""
        onOpenToolDrawer={vi.fn()}
      />,
    );

    const chip = screen.getByTestId('turn-error-chip-te-1');
    expect(chip.textContent).toContain('网络连接中断');
    expect(chip.textContent).not.toContain('read ECONNRESET');

    await userEvent.click(screen.getByTestId('turn-error-continue-btn'));
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'bot-1', prompt: '继续' }),
    );

    await userEvent.click(screen.getByTestId('turn-error-retry-btn'));
    expect(regenSpy).toHaveBeenCalledWith('bot-1', 'te-1');
  });

  it('hides Continue when the error chip is no longer the latest entry while keeping Retry', () => {
    const errorEntry = useChatStore.getState().entriesByAgent['bot-1']![1]!;
    useChatStore.setState({
      entriesByAgent: {
        'bot-1': [
          { id: 'u1', kind: 'message', role: 'user', content: '执行任务', timestampMs: 1000 },
          errorEntry,
          { id: 'u2', kind: 'message', role: 'user', content: '下一轮', timestampMs: 3000 },
        ] as TolerantTranscriptEntry[],
      },
    });

    render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry: errorEntry }}
        isGroup={false}
        showAuthorHeader={false}
        groupedWithPrev={false}
        groupedWithNext={false}
        isHighlighted={false}
        highlightQuery=""
        onOpenToolDrawer={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('turn-error-continue-btn')).toBeNull();
    expect(screen.getByTestId('turn-error-retry-btn')).toBeTruthy();
  });
});
