import { describe, expect, it } from 'vitest';
import { findDeepLinkInArgv, parseDeepLink } from '../src/main/deep-link.js';
import { sanitizeWindowBounds } from '../src/main/window-state.js';

describe('deep-link parser', () => {
  it('parses rokbot-local://agent/<id> and settings anchors', () => {
    expect(parseDeepLink('rokbot-local://agent/bot_42')).toEqual({
      kind: 'agent',
      agentId: 'bot_42',
    });

    expect(parseDeepLink('rokbot://agent/bot_99')).toEqual({
      kind: 'agent',
      agentId: 'bot_99',
    });

    expect(parseDeepLink('rokbot://chat/bot_77')).toEqual({
      kind: 'agent',
      agentId: 'bot_77',
    });

    expect(parseDeepLink('rokbot://settings/models?tab=oauth')).toEqual({
      kind: 'settings',
      anchor: 'models',
      query: { tab: 'oauth' },
    });

    expect(parseDeepLink('rokbot-local://settings/usage-and-billing?period=7d')).toEqual({
      kind: 'settings',
      anchor: 'usage',
      query: { period: '7d' },
    });

    expect(parseDeepLink('rokbot://app/v1/settings?id=bot-computer&agentId=main')).toEqual({
      kind: 'settings',
      anchor: 'computers',
      query: { agentId: 'main' },
    });

    expect(
      parseDeepLink(
        'rokbot-local://connect?url=http%3A%2F%2F127.0.0.1%3A18990&username=alice&password=secret123&auto=1&tab=connectors&theme=dark',
      ),
    ).toEqual({
      kind: 'connect',
      url: 'http://127.0.0.1:18990',
      username: 'alice',
      password: 'secret123',
      auto: true,
      tab: 'connectors',
      theme: 'dark',
    });
  });

  it('parses rokbot://oauth/callback including accountId', () => {
    expect(
      parseDeepLink('rokbot://oauth/callback?connectorId=notion&accountId=acct-99&state=st-1&status=success'),
    ).toEqual({
      kind: 'oauth-callback',
      connectorId: 'notion',
      accountId: 'acct-99',
      state: 'st-1',
      status: 'success',
    });
  });

  it('rejects malformed or unsupported deep links', () => {
    expect(parseDeepLink('https://example.com')).toBeNull();
    expect(parseDeepLink('rokbot-local://agent/bad/../../path')).toBeNull();
    expect(parseDeepLink('rokbot-local://agent/bad$id')).toBeNull();
  });

  it('extracts deep link from CLI argv', () => {
    expect(findDeepLinkInArgv(['RokBot.exe', '--flag', 'rokbot-local://agent/main'])).toBe(
      'rokbot-local://agent/main',
    );
    expect(findDeepLinkInArgv(['RokBot', 'rokbot://agent/alpha'])).toBe('rokbot://agent/alpha');
    expect(findDeepLinkInArgv(['RokBot.exe', '--headless-smoke'])).toBeNull();
  });
});

describe('sanitizeWindowBounds', () => {
  const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }];

  it('keeps valid visible bounds and clamps minimum dimensions', () => {
    expect(sanitizeWindowBounds({ x: 100, y: 80, width: 300, height: 200 }, displays)).toEqual({
      x: 100,
      y: 80,
      width: 520,
      height: 480,
      isMaximized: false,
    });
  });

  it('drops off-screen coordinates back to centered defaults', () => {
    expect(sanitizeWindowBounds({ x: 5000, y: 5000, width: 1000, height: 700 }, displays)).toEqual({
      width: 1000,
      height: 700,
      isMaximized: false,
    });
  });
});
