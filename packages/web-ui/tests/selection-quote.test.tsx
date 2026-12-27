import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { Composer } from '@/components/chat/Composer';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { formatSelectionQuoteExcerpt, MAX_SELECTION_QUOTE_CHARS } from '@/lib/selection-quote';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

function makeAgent(id: string, name: string): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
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
    lastActivityAt: 1000,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
  };
}

function selectSubstring(root: HTMLElement, substring: string): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const content = node.textContent ?? '';
    const idx = content.indexOf(substring);
    if (idx !== -1) {
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + substring.length);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      return;
    }
    node = walker.nextNode();
  }
  throw new Error(`Could not find text node containing "${substring}"`);
}

describe('Partial text selection quote and copy in chat bubbles', () => {
  const writeTextMock = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    localStorage.clear();
    writeTextMock.mockClear();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-sel',
      lang: 'en',
      appearance: 'light',
      connectionState: 'open',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-1', 'Alpha')],
      selectedAgentId: 'bot-1',
    });
    useUiStore.setState({
      toasts: [],
      activeContextEntryId: null,
      pendingJumpEntryId: null,
      composerSuggestionsVisible: false,
    });
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: {},
      loadingOlderByAgent: {},
      unreadDividerEntryIdByAgent: {},
      optimisticByAgent: {},
      userSentSeqByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    cleanup();
  });

  it('shows floating selection toolbar on mouseUp and quotes only the selected substring', () => {
    const entry: TolerantTranscriptEntry = {
      id: 'msg-assistant-1',
      seq: 1,
      kind: 'message',
      role: 'assistant',
      content: 'Prefix paragraph that should not be quoted. Target middle sentence to quote here. Trailing text.',
      timestampMs: 1_700_000_001_000,
    };

    const { container } = render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry }}
        isGroup={false}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    const target = 'Target middle sentence to quote here.';
    selectSubstring(container, target);

    const bubble = container.querySelector('.rok-go-bubble') as HTMLElement;
    expect(bubble).toBeTruthy();
    fireEvent.mouseUp(bubble);

    const toolbar = screen.getByTestId('selection-quote-toolbar');
    expect(toolbar).toBeTruthy();

    fireEvent.click(screen.getByTestId('selection-quote-btn'));

    const draft = useChatStore.getState().draftByAgent['bot-1'];
    expect(draft?.quote).toEqual({
      entryId: 'msg-assistant-1',
      excerpt: target,
      authorName: undefined,
    });
    expect(screen.queryByTestId('selection-quote-toolbar')).toBeNull();

    // Floating toolbar Copy copies only the selected text and Escape dismisses it
    selectSubstring(container, target);
    fireEvent.mouseUp(bubble);
    expect(screen.getByTestId('selection-quote-toolbar')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('selection-quote-toolbar')).toBeNull();

    selectSubstring(container, target);
    fireEvent.mouseUp(bubble);
    fireEvent.click(screen.getByTestId('selection-copy-btn'));
    expect(writeTextMock).toHaveBeenCalledWith(target);
    expect(screen.queryByTestId('selection-quote-toolbar')).toBeNull();
  });

  it('captures selected text on context menu so right-click Quote and Copy operate on the selection even if selection collapses on click', async () => {
    const entry: TolerantTranscriptEntry = {
      id: 'msg-user-1',
      seq: 2,
      kind: 'message',
      role: 'user',
      content: 'Start of user message. Important highlighted clause. End of user message.',
      timestampMs: 1_700_000_002_000,
    };

    const { container } = render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry }}
        isGroup={false}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    const target = 'Important highlighted clause.';
    selectSubstring(container, target);

    const bubble = container.querySelector('.rok-go-bubble') as HTMLElement;
    fireEvent.contextMenu(bubble, { clientX: 120, clientY: 160 });

    const quoteAction = screen.getByTestId('message-action-quote');
    const copyAction = screen.getByTestId('message-action-copy');
    expect(quoteAction.textContent).toContain('Quote selection');
    expect(copyAction.textContent).toContain('Copy selection');

    // Simulate Chromium clearing window.getSelection() during menu button click
    window.getSelection()?.removeAllRanges();
    fireEvent.click(quoteAction);

    expect(useChatStore.getState().draftByAgent['bot-1']?.quote?.excerpt).toBe(target);

    // Re-select and test right-click Copy selection
    selectSubstring(container, target);
    fireEvent.contextMenu(bubble, { clientX: 120, clientY: 160 });
    window.getSelection()?.removeAllRanges();
    fireEvent.click(screen.getByTestId('message-action-copy'));

    expect(writeTextMock).toHaveBeenCalledWith(target);
  });

  it('quotes selected substring from hover toolbar Quote button and preserves selection on mouseDown', () => {
    const entry: TolerantTranscriptEntry = {
      id: 'msg-assistant-2',
      seq: 3,
      kind: 'message',
      role: 'assistant',
      content: 'Intro line. Only quote this part from hover button. Outro line.',
      timestampMs: 1_700_000_003_000,
    };

    const { container } = render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry }}
        isGroup={false}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    const target = 'Only quote this part from hover button.';
    selectSubstring(container, target);

    const hoverQuoteBtn = screen.getByLabelText('Quote');
    const mouseDownEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    hoverQuoteBtn.dispatchEvent(mouseDownEvent);
    expect(mouseDownEvent.defaultPrevented).toBe(true);

    fireEvent.click(hoverQuoteBtn);

    expect(useChatStore.getState().draftByAgent['bot-1']?.quote).toEqual({
      entryId: 'msg-assistant-2',
      excerpt: target,
      authorName: undefined,
    });
  });

  it('falls back to whole-message quote/copy when no text is selected or selection is in a different message', () => {
    const entryA: TolerantTranscriptEntry = {
      id: 'msg-a',
      seq: 4,
      kind: 'message',
      role: 'assistant',
      content: 'Message A body with selectable text inside A.',
      timestampMs: 1_700_000_004_000,
    };
    const entryB: TolerantTranscriptEntry = {
      id: 'msg-b',
      seq: 5,
      kind: 'message',
      role: 'assistant',
      content: 'Message B full content here.',
      timestampMs: 1_700_000_005_000,
    };

    const { container } = render(
      <div>
        <TranscriptEntryCard
          agentId="bot-1"
          item={{ kind: 'entry', entry: entryA }}
          isGroup={false}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />
        <TranscriptEntryCard
          agentId="bot-1"
          item={{ kind: 'entry', entry: entryB }}
          isGroup={false}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />
      </div>,
    );

    // Select text inside A, then right-click B -> B must NOT inherit A's selection
    selectSubstring(container, 'selectable text inside A');
    const bubbles = container.querySelectorAll('.rok-go-bubble');
    fireEvent.contextMenu(bubbles[1] as HTMLElement, { clientX: 80, clientY: 100 });

    const quoteAction = screen.getByTestId('message-action-quote');
    const copyAction = screen.getByTestId('message-action-copy');
    expect(quoteAction.textContent).toBe('Quote');
    expect(copyAction.textContent).toBe('Copy');

    fireEvent.click(quoteAction);
    expect(useChatStore.getState().draftByAgent['bot-1']?.quote).toEqual({
      entryId: 'msg-b',
      excerpt: 'Message B full content here.',
      authorName: undefined,
    });
  });

  it('normalizes CRLF and caps long selections at MAX_SELECTION_QUOTE_CHARS, and refocuses Composer on excerpt update within same entry', () => {
    const longInput = `  line1\r\nline2\r\n${'x'.repeat(MAX_SELECTION_QUOTE_CHARS + 50)}  `;
    const formatted = formatSelectionQuoteExcerpt(longInput);
    expect(formatted.startsWith('line1\nline2\n')).toBe(true);
    expect(formatted.length).toBe(MAX_SELECTION_QUOTE_CHARS);

    const agent = makeAgent('bot-1', 'Alpha');
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    render(<Composer agent={agent} />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    const focusSpy = vi.spyOn(textarea, 'focus');

    act(() => {
      useChatStore.getState().setQuote('bot-1', { entryId: 'msg-1', excerpt: 'First excerpt' });
    });
    expect(focusSpy).toHaveBeenCalledTimes(1);

    act(() => {
      useChatStore.getState().setQuote('bot-1', { entryId: 'msg-1', excerpt: 'Second excerpt' });
    });
    expect(focusSpy).toHaveBeenCalledTimes(2);

    rafSpy.mockRestore();
  });

  it('preserves DOM node identity and active text selection when floating selection toolbar opens and dismisses', () => {
    const entry: TolerantTranscriptEntry = {
      id: 'msg-assistant-sel-persist',
      seq: 10,
      kind: 'message',
      role: 'assistant',
      content: 'First sentence kept intact. Highlighted text must stay selected. Ending sentence.',
      timestampMs: 1_700_000_010_000,
    };

    const { container } = render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry }}
        isGroup={false}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    const target = 'Highlighted text must stay selected.';
    selectSubstring(container, target);

    const pBefore = container.querySelector('.rok-go-bubble p');
    expect(pBefore).toBeTruthy();

    const bubble = container.querySelector('.rok-go-bubble') as HTMLElement;
    fireEvent.mouseUp(bubble);

    expect(screen.getByTestId('selection-quote-toolbar')).toBeTruthy();
    expect(container.querySelector('.rok-go-bubble p')).toBe(pBefore);
    expect(window.getSelection()?.toString()).toBe(target);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('selection-quote-toolbar')).toBeNull();
    expect(container.querySelector('.rok-go-bubble p')).toBe(pBefore);
    expect(window.getSelection()?.toString()).toBe(target);
  });

  it('preserves DOM node identity and active text selection when opening context menu on an assistant Markdown bubble', () => {
    const entry: TolerantTranscriptEntry = {
      id: 'msg-assistant-ctx-persist',
      seq: 11,
      kind: 'message',
      role: 'assistant',
      content: 'Prefix text. Selected clause for context menu. Suffix text.',
      timestampMs: 1_700_000_011_000,
    };

    const { container } = render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry }}
        isGroup={false}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    const target = 'Selected clause for context menu.';
    selectSubstring(container, target);

    const pBefore = container.querySelector('.rok-go-bubble p');
    expect(pBefore).toBeTruthy();

    const bubble = container.querySelector('.rok-go-bubble') as HTMLElement;
    fireEvent.contextMenu(bubble, { clientX: 120, clientY: 160 });

    expect(screen.getByTestId('message-action-quote')).toBeTruthy();
    expect(container.querySelector('.rok-go-bubble p')).toBe(pBefore);
    expect(window.getSelection()?.toString()).toBe(target);
  });

  it('preserves DOM node identity and active text selection when MarkdownContent re-renders with new onReplyCode or agents', () => {
    const content = 'Hello @Alpha, please keep this selected span mounted across updates.';
    const target = 'selected span mounted';

    const { container, rerender } = render(
      <MarkdownContent content={content} onReplyCode={() => undefined} />,
    );

    selectSubstring(container, target);
    const pBefore = container.querySelector('p');
    expect(pBefore).toBeTruthy();
    expect(window.getSelection()?.toString()).toBe(target);

    // Re-render with a fresh onReplyCode function identity
    rerender(<MarkdownContent content={content} onReplyCode={() => undefined} />);
    expect(container.querySelector('p')).toBe(pBefore);
    expect(window.getSelection()?.toString()).toBe(target);

    // Update roster agents while content mentions @Alpha
    act(() => {
      useRosterStore.setState({
        agents: [makeAgent('bot-1', 'Alpha'), makeAgent('bot-2', 'Beta')],
      });
    });
    expect(container.querySelector('p')).toBe(pBefore);
    expect(window.getSelection()?.toString()).toBe(target);
  });
});
