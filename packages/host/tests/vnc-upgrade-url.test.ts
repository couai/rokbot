import { describe, expect, it } from 'vitest';
import { normalizeVncUpgradeUrl } from '../src/server/vnc.js';

describe('normalizeVncUpgradeUrl', () => {
  it.each([
    '//vnc/desktop/websockify?ticket=t',
    '//vnc/fork/websockify?ticket=t&token=1',
    '//vnc/desktop/websockify',
  ])('folds the noVNC double slash on %s back to a single one', (raw) => {
    const normalized = normalizeVncUpgradeUrl(raw);
    expect(normalized.startsWith('/vnc/')).toBe(true);
    const url = new URL(normalized, 'http://127.0.0.1:18990');
    expect(url.hostname).toBe('127.0.0.1');
    expect(url.pathname).toMatch(/^\/vnc\/(desktop|fork)\/websockify$/);
  });

  it('leaves single-slash and unrelated URLs untouched', () => {
    expect(normalizeVncUpgradeUrl('/vnc/desktop/websockify?ticket=t')).toBe('/vnc/desktop/websockify?ticket=t');
    expect(normalizeVncUpgradeUrl('/local/voice/realtime')).toBe('/local/voice/realtime');
    expect(normalizeVncUpgradeUrl('//evil.example/x')).toBe('//evil.example/x');
    expect(normalizeVncUpgradeUrl('//vnc/desktop/other')).toBe('//vnc/desktop/other');
    expect(normalizeVncUpgradeUrl(undefined)).toBe('/');
    expect(normalizeVncUpgradeUrl(null)).toBe('/');
    expect(normalizeVncUpgradeUrl('')).toBe('/');
  });
});
