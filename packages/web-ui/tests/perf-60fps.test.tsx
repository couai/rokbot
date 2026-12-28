import React from 'react';
import { render, cleanup } from '@testing-library/react';
import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest';
import { useRosterStore } from '@/stores/roster-store';
import { useChatStore, syncRosterFromTranscriptEntry } from '@/stores/chat-store';
import { syncUnreadBadge, resetUnreadBadgeMemoForTests } from '@/stores/sse-coordinator';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { formatChatDividerTime, formatExactClock } from '@/lib/i18n';
import { installAutoHideScrollbars } from '@/lib/auto-hide-scrollbars';
import type { AgentSummary } from '@rokbot/protocol';

const makeAgent = (id: string, overrides: Partial<AgentSummary> = {}): AgentSummary => ({
  id,
  name: `Bot ${id}`,
  isGroup: false,
  isRunning: false,
  hasUnread: false,
  unreadCount: 0,
  lastViewedAt: 1000,
  lastMessageAt: 1000,
  lastMessageId: 'm0',
  lastMessagePreview: 'hello',
  ...overrides,
} as AgentSummary);

describe('Web UI 60fps perf guards', () => {
  beforeEach(() => {
    resetUnreadBadgeMemoForTests();
    useRosterStore.setState({ agents: [], selectedAgentId: null, draftPreviews: {}, manualUnreadAgentIds: {} });
    useChatStore.setState({ entriesByAgent: {}, optimisticByAgent: {}, draftByAgent: {} });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as { rokbot?: unknown }).rokbot;
  });

  it('dedupes syncUnreadBadge IPC calls when unread count is unchanged', () => {
    const setBadge = vi.fn().mockResolvedValue(undefined);
    (window as { rokbot?: unknown }).rokbot = { version: 1, notify: { setBadge } };

    syncUnreadBadge(0);
    syncUnreadBadge(0);
    syncUnreadBadge(0);
    expect(setBadge).toHaveBeenCalledTimes(1);
    expect(setBadge).toHaveBeenCalledWith(0);

    syncUnreadBadge(2);
    syncUnreadBadge(2);
    expect(setBadge).toHaveBeenCalledTimes(2);
    expect(setBadge).toHaveBeenLastCalledWith(2);
  });

  it('does not reallocate roster agents array when upsertAgent or syncRosterFromTranscriptEntry receives identical data', () => {
    const a1 = makeAgent('a1');
    useRosterStore.setState({ agents: [a1], selectedAgentId: 'a1' });
    // First sync populates derived preview metadata; subsequent identical updates must preserve array reference.
    syncRosterFromTranscriptEntry(
      'a1',
      { id: 'm0', kind: 'message', role: 'assistant', content: 'hello', timestampMs: 1000 } as never,
      { isViewed: true, eventType: 'updated' },
    );
    const refAfterFirst = useRosterStore.getState().agents;
    const normalizedA1 = refAfterFirst[0]!;

    useRosterStore.getState().upsertAgent({ ...normalizedA1 });
    expect(useRosterStore.getState().agents).toBe(refAfterFirst);

    syncRosterFromTranscriptEntry(
      'a1',
      { id: 'm0', kind: 'message', role: 'assistant', content: 'hello', timestampMs: 1000 } as never,
      { isViewed: true, eventType: 'updated' },
    );
    expect(useRosterStore.getState().agents).toBe(refAfterFirst);
  });

  it('does not reallocate roster agents array when selectAgent picks an already-read agent', () => {
    const a1 = makeAgent('a1', { hasUnread: false, unreadCount: 0, lastViewedAt: 2000, lastMessageAt: 1000 });
    useRosterStore.setState({ agents: [a1], selectedAgentId: null });
    const refBefore = useRosterStore.getState().agents;

    useRosterStore.getState().selectAgent('a1');
    expect(useRosterStore.getState().selectedAgentId).toBe('a1');
    expect(useRosterStore.getState().agents).toBe(refBefore);
  });

  it('patches draftPreviews incrementally via setDraftPreview without reallocating on no-op', () => {
    useRosterStore.getState().setDraftPreview('a1', 'hello draft');
    const ref1 = useRosterStore.getState().draftPreviews;
    expect(ref1.a1).toBe('hello draft');

    useRosterStore.getState().setDraftPreview('a1', 'hello draft');
    expect(useRosterStore.getState().draftPreviews).toBe(ref1);

    useRosterStore.getState().setDraftPreview('a1', null);
    expect(useRosterStore.getState().draftPreviews.a1).toBeUndefined();
  });

  it('renders idle list RokBotLivingAvatar without continuous SVG idle animation classes when idleAnimated=false', () => {
    const { container } = render(
      <RokBotLivingAvatar
        id="idle-bot"
        name="Idle"
        size={40}
        livingState="idle"
        avatarStyle="orb"
        idleAnimated={false}
      />,
    );
    expect(container.querySelector('.rok-living-breathe-idle')).toBeNull();
    expect(container.querySelector('.rok-orb-core-drift')).toBeNull();
    expect(container.querySelector('.rok-orb-satellite-active')).toBeNull();
    expect(container.querySelector('.rok-orb-satellite')).not.toBeNull();
    expect(container.querySelector('.rok-orb-satellite-static')).not.toBeNull();

    const active = render(
      <RokBotLivingAvatar id="work-bot" name="Work" size={40} livingState="working" avatarStyle="orb" />,
    );
    expect(active.container.querySelector('.rok-avatar-wiggle')).not.toBeNull();
    expect(active.container.querySelector('.rok-living-breathe')).not.toBeNull();
  });

  it('caches Intl.DateTimeFormat output and skips auto-hide scrollbars on coarse touch devices', () => {
    const ts = Date.UTC(2026, 5, 15, 9, 30);
    expect(formatExactClock(ts, 'UTC')).toBe('09:30');
    expect(formatExactClock(ts, 'UTC')).toBe('09:30');
    expect(formatChatDividerTime(ts, 'en', 'UTC')).toContain('09:30');

    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('pointer: coarse'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      const cleanup = installAutoHideScrollbars(100);
      const el = document.createElement('div');
      document.body.appendChild(el);
      el.dispatchEvent(new Event('scroll', { bubbles: false }));
      expect(el.classList.contains('rok-scrolling')).toBe(false);
      cleanup();
      el.remove();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
