import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCanvasVariationScript,
  buildTimezoneLocaleCoherence,
  canvasSeedFromDeviceSeed,
  isSessionSyncPaused,
} from '../../../box/docker/stealth/stealth-core.mjs';
import {
  acquireSessionSyncPause,
  buildRollbackPlan,
  hostMatchesAllowed,
  normalizeAllowedHosts,
  releaseSessionSyncPause,
  validateSharedBrowserPayload,
} from '../../../box/docker/stealth/shared-browser-state.mjs';

describe('Batch 2: box stealth upgrades', () => {
  it('derives deterministic non-zero canvas seeds and generates valid variation script', () => {
    const s1 = canvasSeedFromDeviceSeed('0123456789abcdef0123456789abcdef');
    const s2 = canvasSeedFromDeviceSeed('0123456789abcdef0123456789abcdef');
    const s3 = canvasSeedFromDeviceSeed('fedcba9876543210fedcba9876543210');
    expect(s1).toBe(s2);
    expect(s1).toBeGreaterThan(0);
    expect(s1).not.toBe(s3);
    const script = buildCanvasVariationScript('0123456789abcdef0123456789abcdef');
    expect(script).toContain('perturbImageData');
    expect(script).toContain(String(s1));
  });

  it('computes coherent timezone / locale / Accept-Language bundles', () => {
    const cn = buildTimezoneLocaleCoherence({ timezone: 'Asia/Shanghai' });
    expect(cn.timezone).toBe('Asia/Shanghai');
    expect(cn.locale.toLowerCase()).toContain('zh');
    expect(cn.languages[0]).toBe(cn.locale);
    expect(cn.acceptLanguage).toContain(cn.locale);

    const custom = buildTimezoneLocaleCoherence({
      timezone: 'America/New_York',
      preferredLocale: 'en-GB',
    });
    expect(custom.locale).toBe('en-GB');
    expect(custom.acceptLanguage.startsWith('en-GB')).toBe(true);
  });

  it('enforces pause lock TTL and refuses symlinks in isSessionSyncPaused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-pause-'));
    try {
      expect(isSessionSyncPaused(dir)).toBe(false);
      const hold = acquireSessionSyncPause(dir, 'test-holder', 60_000);
      expect(fs.existsSync(hold.filePath)).toBe(true);
      expect(isSessionSyncPaused(dir, Date.now(), 60_000)).toBe(true);
      // Expired TTL returns false
      expect(isSessionSyncPaused(dir, Date.now() + 120_000, 60_000)).toBe(false);
      expect(releaseSessionSyncPause(dir, hold.holderId)).toBe(true);
      expect(isSessionSyncPaused(dir)).toBe(false);

      // Symlink must be ignored
      const target = path.join(os.tmpdir(), `rokbot-sym-target-${Date.now()}`);
      fs.writeFileSync(target, 'x');
      const linkPath = path.join(dir, 'evil.hold');
      fs.symlinkSync(target, linkPath);
      expect(isSessionSyncPaused(dir, Date.now(), 60_000)).toBe(false);
      fs.unlinkSync(linkPath);
      fs.unlinkSync(target);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Batch 2: shared browser state sync', () => {
  it('normalizes allowedHosts and matches www./subdomains while blocking private hosts', () => {
    const hosts = normalizeAllowedHosts(['https://www.GitHub.com:443', 'example.org', '']);
    expect(hosts).toEqual(['www.github.com', 'example.org']);
    expect(hostMatchesAllowed('github.com', hosts)).toBe(true);
    expect(hostMatchesAllowed('api.github.com', hosts)).toBe(true);
    expect(hostMatchesAllowed('sub.example.org', hosts)).toBe(true);
    expect(hostMatchesAllowed('evil.com', hosts)).toBe(false);
    expect(hostMatchesAllowed('127.0.0.1', ['127.0.0.1'])).toBe(false);
    expect(hostMatchesAllowed('192.168.1.5', ['192.168.1.5'])).toBe(false);
    expect(hostMatchesAllowed('localhost', ['localhost'])).toBe(false);
  });

  it('validates cookie/storage bounds and rejects out-of-scope domains', () => {
    const ok = validateSharedBrowserPayload({
      allowedHosts: ['github.com'],
      cookies: [{ name: 'sid', value: 'abc', domain: '.github.com', path: '/', secure: true, httpOnly: true }],
      storage: [{ origin: 'https://github.com', localStorage: { theme: 'dark' } }],
    });
    expect(ok.ok).toBe(true);
    expect(ok.cookies).toHaveLength(1);
    expect(ok.storage).toHaveLength(1);

    const badDomain = validateSharedBrowserPayload({
      allowedHosts: ['github.com'],
      cookies: [{ name: 'sid', value: 'abc', domain: 'evil.com', path: '/' }],
    });
    expect(badDomain.ok).toBe(false);

    const tooMany = validateSharedBrowserPayload({
      allowedHosts: ['github.com'],
      cookies: Array.from({ length: 501 }, (_, i) => ({
        name: `c${i}`,
        value: 'v',
        domain: 'github.com',
        path: '/',
      })),
    });
    expect(tooMany.ok).toBe(false);

    const badStorageScheme = validateSharedBrowserPayload({
      allowedHosts: ['github.com'],
      cookies: [],
      storage: [{ origin: 'javascript:alert(1)', localStorage: { a: '1' } }],
    });
    expect(badStorageScheme.ok).toBe(false);
  });

  it('builds rollback plans distinguishing restored vs newly inserted cookies', () => {
    const plan = buildRollbackPlan(
      [{ name: 'old', value: '1', domain: 'github.com', path: '/' }],
      [
        { name: 'old', value: '2', domain: 'github.com', path: '/' },
        { name: 'fresh', value: '3', domain: 'github.com', path: '/' },
      ],
    );
    expect(plan.restore).toEqual([{ name: 'old', value: '1', domain: 'github.com', path: '/' }]);
    expect(plan.remove).toEqual([{ name: 'fresh', domain: 'github.com', path: '/' }]);
  });
});
