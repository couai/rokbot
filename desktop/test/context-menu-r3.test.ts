import { describe, expect, it } from 'vitest';
import { buildContextMenuDescriptors } from '../src/main/context-menu.js';

describe('Round 3 B4: Desktop Context Menu Quick Actions', () => {
  it('defaults includeReload, includeSettings, and includeSpotlight to false for backward compatibility', () => {
    const items = buildContextMenuDescriptors({
      isEditable: false,
      selectionText: 'hello',
      includePopout: false,
      includeInspect: true,
    });
    const ids = items.map((i) => i.id).filter(Boolean);
    expect(ids).toEqual(['copy', 'selectAll', 'inspect']);
  });

  it('includes Toggle Spotlight, Settings…, and Reload on non-editable workspace chrome when enabled', () => {
    const items = buildContextMenuDescriptors({
      isEditable: false,
      selectionText: '',
      agentId: 'bot-1',
      includePopout: true,
      includeInspect: true,
      includeSpotlight: true,
      includeSettings: true,
      includeReload: true,
    });
    const ids = items.map((i) => i.id).filter(Boolean);
    expect(ids).toEqual([
      'open-popout',
      'toggle-spotlight',
      'open-settings',
      'reload',
      'inspect',
    ]);
  });

  it('suppresses workspace reload/settings/spotlight chrome items inside editable inputs', () => {
    const items = buildContextMenuDescriptors({
      isEditable: true,
      selectionText: '',
      includeInspect: false,
      includeSpotlight: true,
      includeSettings: true,
      includeReload: true,
    });
    const ids = items.map((i) => i.id).filter(Boolean);
    expect(ids).not.toContain('toggle-spotlight');
    expect(ids).not.toContain('open-settings');
    expect(ids).not.toContain('reload');
  });
});
