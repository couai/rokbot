import { describe, expect, it, vi } from 'vitest';
import { buildDockMenuTemplate, type TrayAttentionBot } from '../src/main/tray-menu.js';

describe('Challenger R5 B2: Dock Menu top-3 attention bots & non-mutation', () => {
  it('caps attentionBots to top 3 without mutating caller array and omits Needs Attention when empty', () => {
    const inputBots: TrayAttentionBot[] = [
      { id: 'b1', name: 'One', label: 'Approval' },
      { id: 'b2', name: 'Two', label: '3 unread' },
      { id: 'b3', name: 'Three', label: 'Unread' },
      { id: 'b4', name: 'Four', label: 'Unread' },
      { id: 'b5', name: 'Five', label: 'Unread' },
    ];
    const snapshot = structuredClone(inputBots);

    const items = buildDockMenuTemplate({
      onShowWindow: vi.fn(),
      onMenuCommand: vi.fn(),
      onToggleSpotlight: vi.fn(),
      onOpenAgent: vi.fn(),
      onOpenHostAdmin: vi.fn(),
      attentionBots: inputBots,
    });

    expect(inputBots).toEqual(snapshot);
    const labels = items.map((i) => i.label).filter(Boolean);
    expect(labels).toContain('One — Approval');
    expect(labels).toContain('Two — 3 unread');
    expect(labels).toContain('Three — Unread');
    expect(labels).not.toContain('Four — Unread');
    expect(labels).not.toContain('Five — Unread');

    const emptyItems = buildDockMenuTemplate({
      onShowWindow: vi.fn(),
      onMenuCommand: vi.fn(),
      attentionBots: [],
    });
    expect(emptyItems.map((i) => i.label)).not.toContain('Needs Attention');
    expect(emptyItems[0]?.type).not.toBe('separator');
  });
});
