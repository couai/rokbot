import { describe, expect, it, vi } from 'vitest';
import { buildDockMenuTemplate } from '../src/main/tray-menu.js';

describe('Round 5 B2: macOS Dock Menu Builder', () => {
  it('builds Dock menu items with New Bot, New Group, Spotlight, Settings…, Admin Console, and attention bots', () => {
    const onShowWindow = vi.fn();
    const onMenuCommand = vi.fn();
    const onToggleSpotlight = vi.fn();
    const onOpenAgent = vi.fn();
    const onOpenHostAdmin = vi.fn();

    const items = buildDockMenuTemplate({
      onShowWindow,
      onMenuCommand,
      onToggleSpotlight,
      onOpenAgent,
      onOpenHostAdmin,
      isAdmin: true,
      attentionBots: [
        { id: 'bot-1', name: 'Alpha', label: 'Approval' },
        { id: 'bot-2', name: 'Beta', label: '2 unread' },
      ],
    });

    const labels = items.map((i) => i.label).filter(Boolean);
    expect(labels).toContain('Alpha — Approval');
    expect(labels).toContain('Beta — 2 unread');
    expect(labels).toContain('New Bot');
    expect(labels).toContain('New Group');
    expect(labels).toContain('Spotlight');
    expect(labels).toContain('Settings…');
    expect(labels).toContain('Open Host Admin Console');

    items.find((i) => i.label === 'Alpha — Approval')?.click?.({} as never, undefined as never, {} as never);
    expect(onShowWindow).toHaveBeenCalledTimes(1);
    expect(onOpenAgent).toHaveBeenCalledWith('bot-1');

    items.find((i) => i.label === 'New Bot')?.click?.({} as never, undefined as never, {} as never);
    expect(onMenuCommand).toHaveBeenCalledWith('new-bot');

    items.find((i) => i.label === 'Spotlight')?.click?.({} as never, undefined as never, {} as never);
    expect(onToggleSpotlight).toHaveBeenCalledTimes(1);

    items.find((i) => i.label === 'Open Host Admin Console')?.click?.({} as never, undefined as never, {} as never);
    expect(onOpenHostAdmin).toHaveBeenCalledTimes(1);
  });
});
