import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  PICKER_REACTIONS,
  QUICK_REACTIONS,
  applyReactionToggle,
  computePopoverPosition,
  getReactionPills,
  pointAnchor,
} from '@/lib/reactions';
import { MessagePopover } from '@/components/chat/MessagePopover';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { NewBotDialog } from '@/components/workspace/NewBotDialog';
import { NotificationsDrawer } from '@/components/workspace/NotificationsDrawer';
import { carryReactions, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('reaction helpers', () => {
  it('exposes 6 quick emojis and a 28-emoji picker', () => {
    expect([...QUICK_REACTIONS]).toEqual(['👍', '👎', '❤️', '😂', '🎉', '😮']);
    expect(PICKER_REACTIONS).toHaveLength(28);
    expect(new Set(PICKER_REACTIONS).size).toBe(28);
  });

  it('toggles a reaction on and off with counts', () => {
    const base = { id: 'e1', kind: 'send-message' } as Record<string, unknown>;
    const on = applyReactionToggle(base, '👍');
    expect(getReactionPills(on)).toEqual([{ emoji: '👍', count: 1, mine: true }]);
    const off = applyReactionToggle(on, '👍');
    expect(getReactionPills(off)).toEqual([]);
  });

  it('keeps other users’ counts when toggling mine', () => {
    const e = { reactions: { '❤️': 2 }, myReactions: [] as string[] };
    const on = applyReactionToggle(e, '❤️');
    expect(getReactionPills(on)).toEqual([{ emoji: '❤️', count: 3, mine: true }]);
    expect(getReactionPills(applyReactionToggle(on, '❤️'))).toEqual([
      { emoji: '❤️', count: 2, mine: false },
    ]);
  });

  it('natively handles host Record<emoji, userId[]> with the signed-in user id', () => {
    const e = { id: 'm', reactions: { '👍': ['u2'], '❤️': ['u1', 'u2'] } };
    expect(getReactionPills(e, 'u1')).toEqual([
      { emoji: '👍', count: 1, mine: false },
      { emoji: '❤️', count: 2, mine: true },
    ]);
    const on = applyReactionToggle(e, '👍', 'u1') as typeof e;
    expect(on.reactions['👍']).toEqual(['u2', 'u1']);
    const off = applyReactionToggle(on, '❤️', 'u1') as typeof e;
    expect(off.reactions['❤️']).toEqual(['u2']);
    const first = applyReactionToggle({ id: 'x' }, '🔥', 'u1') as unknown as { reactions: Record<string, string[]> };
    expect(first.reactions).toEqual({ '🔥': ['u1'] });
  });

  it('tolerates array and string[] wire shapes', () => {
    expect(getReactionPills({ reactions: [{ emoji: '🔥', count: 3, mine: true }] })).toEqual([
      { emoji: '🔥', count: 3, mine: true },
    ]);
    expect(getReactionPills({ reactions: { '😂': ['a', 'b'] } })[0]).toMatchObject({ emoji: '😂', count: 2 });
  });
});

describe('popover anchoring', () => {
  const vp = { width: 1000, height: 700 };
  const size = { width: 252, height: 300 };

  it('places below the anchor when there is room', () => {
    const p = computePopoverPosition({ left: 100, right: 124, top: 100, bottom: 124 }, size, vp);
    expect(p.placement).toBe('below');
    expect(p.left).toBe(100);
    expect(p.top).toBeGreaterThan(124);
  });

  it('clamps horizontally inside the viewport', () => {
    const p = computePopoverPosition({ left: 980, right: 1000, top: 50, bottom: 70 }, size, vp);
    expect(p.left + size.width).toBeLessThanOrEqual(vp.width - 8);
    const q = computePopoverPosition({ left: -40, right: -10, top: 50, bottom: 70 }, size, vp);
    expect(q.left).toBeGreaterThanOrEqual(8);
  });

  it('flips above near the bottom edge and stays inside vertically', () => {
    const p = computePopoverPosition({ left: 100, right: 124, top: 660, bottom: 684 }, size, vp);
    expect(p.placement).toBe('above');
    expect(p.top).toBeGreaterThanOrEqual(8);
    expect(p.top + size.height).toBeLessThanOrEqual(660);
  });

  it('aligns to the end edge for right-side anchors', () => {
    const p = computePopoverPosition({ left: 700, right: 724, top: 50, bottom: 74 }, size, vp, { align: 'end' });
    expect(p.left).toBe(724 - size.width);
  });

  it('handles a point anchor (context click) at the corner', () => {
    const p = computePopoverPosition(pointAnchor(995, 695), size, vp);
    expect(p.left + size.width).toBeLessThanOrEqual(vp.width);
    expect(p.top + size.height).toBeLessThanOrEqual(vp.height);
  });

  it('MessagePopover renders bar, 6 quick emojis, picker and menu', () => {
    const onReact = vi.fn();
    const onClose = vi.fn();
    render(
      <MessagePopover
        anchor={pointAnchor(10, 10)}
        activeEmojis={['👍']}
        onReact={onReact}
        onClose={onClose}
        actions={[{ id: 'copy', label: '复制', icon: null, onSelect: vi.fn() }]}
      />,
    );
    const bar = screen.getByTestId('reaction-bar');
    expect(bar.querySelectorAll('[data-testid^="reaction-option-"]')).toHaveLength(6);
    expect(screen.getByTestId('reaction-option-👍')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('reaction-picker')).toBeNull();
    fireEvent.click(screen.getByTestId('reaction-more-btn'));
    expect(screen.getByTestId('reaction-picker').querySelectorAll('button')).toHaveLength(28);
    fireEvent.click(screen.getByTestId('picker-option-😮'));
    expect(onReact).toHaveBeenCalledWith('😮');
    expect(onClose).toHaveBeenCalled();
  });
});

describe('chat-store toggleReaction', () => {
  beforeEach(() => {
    useChatStore.setState({
      entriesByAgent: {
        a1: [{ id: 'm1', kind: 'send-message', timestampMs: 1 } as never],
      },
    });
  });

  it('optimistically toggles and calls reactToMessage', async () => {
    const spy = vi.spyOn(api, 'reactToMessage').mockResolvedValue(null);
    const p = useChatStore.getState().toggleReaction('a1', 'm1', '👍');
    expect(getReactionPills(useChatStore.getState().entriesByAgent.a1![0])).toEqual([
      { emoji: '👍', count: 1, mine: true },
    ]);
    await p;
    expect(spy).toHaveBeenCalledWith('a1', 'm1', '👍');
  });

  it('reconciles with authoritative host reactions', async () => {
    vi.spyOn(api, 'reactToMessage').mockResolvedValue({ ok: true, reactions: { '👍': ['x', 'y'] } });
    await useChatStore.getState().toggleReaction('a1', 'm1', '👍');
    expect(getReactionPills(useChatStore.getState().entriesByAgent.a1![0])[0]).toMatchObject({ count: 2 });
  });

  it('reverts when the host call fails', async () => {
    vi.spyOn(api, 'reactToMessage').mockRejectedValue(new Error('boom'));
    await useChatStore.getState().toggleReaction('a1', 'm1', '❤️');
    expect(getReactionPills(useChatStore.getState().entriesByAgent.a1![0])).toEqual([]);
  });

  it('SSE updated frames without reactions keep local pills', () => {
    const prev = applyReactionToggle({ id: 'm1', kind: 'send-message' }, '🔥') as never;
    const merged = carryReactions(prev, { id: 'm1', kind: 'send-message', streaming: false } as never);
    expect(getReactionPills(merged)).toEqual([{ emoji: '🔥', count: 1, mine: true }]);
    const server = carryReactions(prev, { id: 'm1', kind: 'send-message', reactions: { '🔥': 4 } } as never);
    expect(getReactionPills(server)[0]!.count).toBe(4);
  });
});

describe('TranscriptEntryCard reactions & anchored popover', () => {
  const entry = {
    id: 'u1',
    kind: 'message',
    role: 'user',
    content: 'hello world',
    timestampMs: Date.now(),
    reactions: { '👍': 1 },
    myReactions: [] as string[],
  };

  function renderCard(e: Record<string, unknown> = entry) {
    return render(
      <TranscriptEntryCard
        agentId="a1"
        allEntries={[e as never]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={() => undefined}
        item={{ kind: 'entry', entry: e as never }}
      />,
    );
  }

  beforeEach(() => {
    useChatStore.setState({
      entriesByAgent: { a1: [entry as never] },
      multiSelectMode: false,
      selectedEntryIds: [],
    });
  });

  it('renders persisted reaction pills under the bubble and toggles on click', async () => {
    const spy = vi.spyOn(api, 'reactToMessage').mockResolvedValue(null);
    renderCard();
    const pill = screen.getByTestId('reaction-pill-👍');
    expect(pill).toHaveTextContent('👍');
    expect(pill).not.toHaveTextContent('1');
    fireEvent.click(pill);
    await waitFor(() => expect(spy).toHaveBeenCalledWith('a1', 'u1', '👍'));
    expect(getReactionPills(useChatStore.getState().entriesByAgent.a1![0])[0]).toMatchObject({
      count: 2,
      mine: true,
    });
  });

  it('anchors the User message "More" popover to the button rect, not (200,200)', () => {
    renderCard();
    const more = screen.getAllByLabelText('More')[0]!;
    vi.spyOn(more, 'getBoundingClientRect').mockReturnValue({
      left: 30, right: 54, top: 40, bottom: 64, width: 24, height: 24, x: 30, y: 40, toJSON: () => ({}),
    } as DOMRect);
    fireEvent.click(more);
    const pop = screen.getByTestId('message-popover');
    const left = parseFloat(pop.style.left);
    const top = parseFloat(pop.style.top);
    expect(top).toBeGreaterThanOrEqual(64);
    expect(top).toBeLessThan(200);
    expect(left).toBeGreaterThanOrEqual(8);
    expect(left).toBeLessThan(200);
    expect(screen.getByTestId('message-action-copy')).toBeInTheDocument();
    expect(screen.getByTestId('message-action-delete')).toBeInTheDocument();
  });
});

describe('NewBotDialog flagship', () => {
  it('omits per-Bot style selector, pins bottom footer, and omits avatarStyle override on createAgent', async () => {
    useUiStore.setState({ newBotOpen: true });
    useSessionStore.setState({ lang: 'zh' });
    const spy = vi.spyOn(api, 'createAgent').mockResolvedValue({
      agent: { id: 'n1', name: 'X' } as never,
      transcript: [],
    });
    useRosterStore.setState({ agents: [] });
    render(<NewBotDialog />);
    expect(screen.getByTestId('new-bot-avatar-preview')).toBeInTheDocument();
    expect(screen.getByTestId('new-bot-shapes').querySelectorAll('button')).toHaveLength(20);
    expect(screen.getByTestId('new-bot-colors').querySelectorAll('button')).toHaveLength(12);
    expect(screen.queryByTestId('new-bot-styles')).not.toBeInTheDocument();
    expect(screen.queryByTestId('new-bot-templates')).not.toBeInTheDocument();
    // Pinned footer sits outside the scrolling body container
    const scrollBody = screen.getByTestId('new-bot-scroll-body');
    const footer = screen.getByTestId('new-bot-footer');
    expect(scrollBody.contains(footer)).toBe(false);
    expect(footer.contains(screen.getByTestId('new-bot-submit-btn'))).toBe(true);

    fireEvent.change(screen.getByTestId('new-bot-name-input'), {
      target: { value: '代码审查' },
    });
    expect(screen.getByTestId('new-bot-name-input')).toHaveValue('代码审查');
    fireEvent.click(screen.getByTestId('new-bot-shape-heart'));
    fireEvent.click(screen.getByTestId('new-bot-color-DB2777'));
    fireEvent.click(screen.getByTestId('new-bot-submit-btn'));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy.mock.calls[0]![0]).toMatchObject({
      name: '代码审查',
      avatarShape: 'heart',
      avatarColor: '#DB2777',
    });
    expect(spy.mock.calls[0]![0]).not.toHaveProperty('avatarStyle');
  });
});

describe('NotificationsDrawer', () => {
  it('shows master switch, mark-all-read, clear and test actions', async () => {
    useUiStore.setState({ notificationsOpen: true });
    useSessionStore.setState({
      lang: 'zh',
      notifications: [
        { id: 'n1', type: 'reply', agentId: 'a1', title: 'T', body: 'B', createdAt: new Date().toISOString() },
      ],
      unreadNotificationIds: ['n1'],
      unreadNotificationCount: 1,
    });
    const clearSpy = vi.spyOn(api, 'clearNotifications').mockResolvedValue();
    const testSpy = vi.spyOn(api, 'sendTestNotification').mockResolvedValue();
    render(<NotificationsDrawer />);
    expect(screen.getByTestId('notifications-master-switch')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('notifications-send-test'));
    await waitFor(() => expect(testSpy).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('notifications-mark-all-read'));
    expect(useSessionStore.getState().unreadNotificationCount).toBe(0);
    fireEvent.click(screen.getByTestId('notifications-clear'));
    await waitFor(() => expect(clearSpy).toHaveBeenCalled());
    expect(useSessionStore.getState().notifications).toEqual([]);
  });
});
