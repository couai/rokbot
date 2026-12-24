import { describe, expect, it, vi } from 'vitest';
import {
  buildTrayMenuTemplate,
  deriveTrayAttentionBots,
  toTrackedTrayAgent,
  TrayBadgeCoordinator,
  type TrackedTrayAgent,
  type TrayAndMenuDeps,
} from '../src/main/tray-menu.js';

function baseDeps(overrides: Partial<TrayAndMenuDeps> = {}): TrayAndMenuDeps {
  return {
    iconPath: '/tmp/tray.png',
    onShowWindow: vi.fn(),
    onToggleSpotlight: vi.fn(),
    onCheckForUpdates: vi.fn(),
    onMenuCommand: vi.fn(),
    onOpenAgent: vi.fn(),
    onOpenHostAdmin: vi.fn(),
    onCuaEmergencyStop: vi.fn(),
    onQuit: vi.fn(),
    ...overrides,
  };
}

describe('Round 2 B5: Electron Tray Attention Sync & Quick-Jump Bots', () => {
  it('caps attentionBots at max 3, prioritizes pending approvals & unread counts, and omits hidden bots', () => {
    const derived = deriveTrayAttentionBots([
      { id: 'hidden', name: 'Hidden', hasUnread: true, unreadCount: 99, isHiddenFromSidebar: true },
      { id: 'b1', name: 'Bot 1', hasUnread: true, unreadCount: 1, updatedAt: 100 },
      { id: 'b2', name: 'Bot 2', hasUnread: true, unreadCount: 4, updatedAt: 50 },
      { id: 'b3', name: 'Bot 3', pendingApproval: true, hasUnread: false, updatedAt: 10 },
      { id: 'b4', name: 'Bot 4', hasUnread: true, unreadCount: 2, updatedAt: 200 },
      { id: 'clean', name: 'Clean', hasUnread: false, unreadCount: 0 },
    ]);

    expect(derived).toEqual([
      { id: 'b3', name: 'Bot 3', label: 'Approval' },
      { id: 'b2', name: 'Bot 2', label: '4 unread' },
      { id: 'b4', name: 'Bot 4', label: '2 unread' },
    ]);
  });

  it('builds quick-jump tray menu entries for top-3 attentionBots and invokes onShowWindow + onOpenAgent', () => {
    const onShowWindow = vi.fn();
    const onOpenAgent = vi.fn();
    const items = buildTrayMenuTemplate(
      {
        status: 'attention',
        badgeCount: 3,
        attentionBots: [
          { id: 'bot-a', name: 'Alpha', label: 'Approval' },
          { id: 'bot-b', name: 'Beta', label: '2 unread' },
          { id: 'bot-c', name: 'Gamma', label: 'Unread' },
          { id: 'bot-d', name: 'Delta', label: '1 unread' },
        ],
      },
      baseDeps({ onShowWindow, onOpenAgent }),
    );

    const labels = items.map((i) => i.label).filter(Boolean);
    expect(labels).toContain('Alpha — Approval');
    expect(labels).toContain('Beta — 2 unread');
    expect(labels).toContain('Gamma — Unread');
    expect(labels).not.toContain('Delta — 1 unread');

    const betaItem = items.find((i) => i.label === 'Beta — 2 unread');
    betaItem?.click?.({} as never, undefined as never, {} as never);
    expect(onShowWindow).toHaveBeenCalledTimes(1);
    expect(onOpenAgent).toHaveBeenCalledWith('bot-b');
  });

  it('coordinates main-process SSE and renderer NOTIFY_SET_BADGE counts without clobbering', () => {
    const coord = new TrayBadgeCoordinator();

    // Renderer reports 3 unread push notifications; SSE agent snapshot arrives with 0 attention bots -> keep 3
    expect(coord.setFromRenderer(3)).toBe(3);
    expect(coord.setFromSseAgents(0)).toBe(3);

    // Main SSE activity inbox rises to 5 -> effective rises to 5
    expect(coord.setFromSseActivity(5)).toBe(5);

    // User marks read in renderer (NOTIFY_SET_BADGE(0)) -> immediately clears to 0 without waiting for SSE lag
    expect(coord.setFromRenderer(0)).toBe(0);

    // New incoming SSE notification raises badge again cleanly
    expect(coord.bumpFromSseNotification()).toBe(1);
  });

  it('normalizes real AgentSummarySchema fields (pendingAction, awaitingUserResponse, updatedAtMs) and resets cleanly across account switch', () => {
    const a1 = toTrackedTrayAgent({
      id: 'agent-pending-action',
      name: 'Ops',
      hasUnread: false,
      unreadCount: 0,
      pendingAction: { kind: 'exec', command: 'rm -rf' },
      updatedAtMs: 500,
    });
    const a2 = toTrackedTrayAgent({
      id: 'agent-awaiting',
      name: 'Support',
      hasUnread: false,
      unreadCount: 0,
      awaitingUserResponse: true,
      updatedAtMs: 900,
    });
    const a3 = toTrackedTrayAgent({
      id: 'agent-unread',
      name: 'Reader',
      hasUnread: true,
      unreadCount: 3,
      updatedAtMs: 1200,
    });

    const tracked = new Map<string, TrackedTrayAgent>();
    for (const a of [a1, a2, a3]) {
      if (a) tracked.set(a.id, a);
    }

    const derived = deriveTrayAttentionBots(tracked.values());
    expect(derived).toEqual([
      { id: 'agent-awaiting', name: 'Support', label: 'Approval' },
      { id: 'agent-pending-action', name: 'Ops', label: 'Approval' },
      { id: 'agent-unread', name: 'Reader', label: '3 unread' },
    ]);

    // Simulate account switch/remove reset
    const coord = new TrayBadgeCoordinator();
    expect(coord.setFromSseAgents(3)).toBe(3);
    expect(coord.setFromRenderer(2)).toBe(2);

    coord.reset();
    tracked.clear();

    expect(coord.getEffectiveBadgeCount()).toBe(0);
    expect(deriveTrayAttentionBots(tracked.values())).toEqual([]);
  });
});
