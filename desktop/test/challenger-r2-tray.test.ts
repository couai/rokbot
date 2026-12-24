import { describe, expect, it } from 'vitest';
import {
  buildTrayMenuTemplate,
  deriveTrayAttentionBots,
  TrayBadgeCoordinator,
} from '../src/main/tray-menu.js';

describe('Challenger R2 Desktop Tray Probes: Edge Cases & Badge Merge', () => {
  it('deriveTrayAttentionBots handles empty, all-clean, ties, invalid timestamps, and >3 cap', () => {
    expect(deriveTrayAttentionBots([])).toEqual([]);
    expect(
      deriveTrayAttentionBots([
        { id: 'a', name: 'A', hasUnread: false, unreadCount: 0, pendingApproval: false },
        { id: 'b', name: 'B', hasUnread: true, isHiddenFromSidebar: true },
      ]),
    ).toEqual([]);

    // Tie-breaking by updatedAt descending (mixing number, ISO string, invalid string)
    const tied = deriveTrayAttentionBots([
      { id: 'b1', name: 'Old', hasUnread: true, unreadCount: 2, updatedAt: 'invalid-date' },
      { id: 'b2', name: 'Mid', hasUnread: true, unreadCount: 2, updatedAt: 500 },
      { id: 'b3', name: 'New', hasUnread: true, unreadCount: 2, updatedAt: '2026-12-17T00:00:00Z' },
      { id: 'b4', name: 'TieOlder', hasUnread: true, unreadCount: 2, updatedAt: 100 },
    ]);
    expect(tied.map((b) => b.id)).toEqual(['b3', 'b2', 'b4']);

    // Zero or negative max returns empty array
    expect(deriveTrayAttentionBots([{ id: 'b1', name: 'One', hasUnread: true }], 0)).toEqual([]);
    expect(deriveTrayAttentionBots([{ id: 'b1', name: 'One', hasUnread: true }], -2)).toEqual([]);

    // Menu template caps attentionBots at 3 even if snapshot passes >3
    const tpl = buildTrayMenuTemplate(
      {
        status: 'attention',
        attentionBots: [
          { id: '1', name: 'One', label: 'Approval' },
          { id: '2', name: 'Two', label: 'Unread' },
          { id: '3', name: 'Three', label: 'Unread' },
          { id: '4', name: 'Four', label: 'Unread' },
        ],
      },
      {
        onShowWindow: () => undefined,
        onMenuCommand: () => undefined,
        onQuit: () => undefined,
      },
    );
    const labels = tpl.map((i) => i.label).filter(Boolean);
    expect(labels).toContain('Three — Unread');
    expect(labels).not.toContain('Four — Unread');
  });

  it('TrayBadgeCoordinator handles NaN/negative values and renderer vs SSE merge', () => {
    const coord = new TrayBadgeCoordinator();
    expect(coord.setFromRenderer(Number.NaN)).toBe(0);
    expect(coord.setFromRenderer(-5)).toBe(0);
    expect(coord.setFromSseAgents(2.9)).toBe(2);

    // Renderer explicitly sets 1 after SSE activity had 4, then unrelated SSE agents=0 arrives
    expect(coord.setFromSseActivity(4)).toBe(4);
    expect(coord.setFromRenderer(1)).toBe(1);
    expect(coord.setFromSseAgents(0)).toBe(1);
  });
});
