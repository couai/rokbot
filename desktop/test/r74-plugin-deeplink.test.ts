import { describe, expect, it } from 'vitest';
import { parseDeepLink } from '../src/main/deep-link.js';

describe('plugin deep-link parser (r74)', () => {
  it('parses rokbot://plugins/<id> with conversation and machine query params as kind=plugin', () => {
    expect(parseDeepLink('rokbot://plugins/agy-remote?c=abc-123&machine=mbp-1')).toEqual({
      kind: 'plugin',
      pluginId: 'agy-remote',
      conversationId: 'abc-123',
      machineId: 'mbp-1',
      query: { c: 'abc-123', machine: 'mbp-1' },
    });

    expect(parseDeepLink('rokbot-local://plugins/coding-workbench?tab=coding-workbench')).toEqual({
      kind: 'plugin',
      pluginId: 'coding-workbench',
      tabId: 'coding-workbench',
      query: { tab: 'coding-workbench' },
    });
  });

  it('keeps bare rokbot://plugins routed to settings anchor plugins', () => {
    expect(parseDeepLink('rokbot://plugins')).toEqual({
      kind: 'settings',
      anchor: 'plugins',
      query: {},
    });
  });

  it('rejects path traversal inside plugin deep links', () => {
    expect(parseDeepLink('rokbot://plugins/../secret')).toBeNull();
  });
});
