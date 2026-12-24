import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  mergeNewerManifest,
  runWithConcurrency,
  withManifestLock,
} from '../../scripts/publish-cf-release.mjs';

describe('parallel CF R2 publishing helpers', () => {
  it('enforces max concurrency and preserves item ordering', async () => {
    let active = 0;
    let peak = 0;
    const inputs = [1, 2, 3, 4, 5, 6, 7, 8];
    const results = await runWithConcurrency(inputs, 3, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return n * 10;
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(results).toEqual([10, 20, 30, 40, 50, 60, 70, 80]);
  });

  it('propagates worker errors cleanly', async () => {
    await expect(
      runWithConcurrency([1, 2, 3, 4], 2, async (n) => {
        if (n === 2) throw new Error('upload boom');
        return n;
      }),
    ).rejects.toThrow('upload boom');
  });

  it('picks newer publishedAt manifest over stale CDN-cached remote manifest', () => {
    const staleRemote = {
      platform: 'android',
      versionName: '0.1.58',
      publishedAt: '2026-12-24T12:00:00.000Z',
    };
    const newerLocal = {
      platform: 'android',
      versionName: '0.1.59',
      publishedAt: '2026-12-24T14:50:00.000Z',
    };
    expect(mergeNewerManifest(staleRemote, newerLocal)).toBe(newerLocal);
    expect(mergeNewerManifest(newerLocal, staleRemote)).toBe(newerLocal);
    expect(mergeNewerManifest(null, newerLocal)).toBe(newerLocal);
    expect(mergeNewerManifest(staleRemote, null)).toBe(staleRemote);
    expect(mergeNewerManifest(null, null)).toBeNull();
  });

  it('serializes overlapping manifest lock critical sections without data loss', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-lock-test-'));
    const lockDir = path.join(tmp, 'manifest.lock');
    const stateFile = path.join(tmp, 'state.json');
    try {
      const update = (key: string, val: string, delayMs: number) =>
        withManifestLock(
          lockDir,
          async () => {
            const cur = fs.existsSync(stateFile)
              ? JSON.parse(fs.readFileSync(stateFile, 'utf8'))
              : {};
            await new Promise((r) => setTimeout(r, delayMs));
            cur[key] = val;
            fs.writeFileSync(stateFile, JSON.stringify(cur));
          },
          { retryMs: 10 },
        );
      await Promise.all([
        update('android', '0.1.59', 30),
        update('ios', '0.1.47', 25),
        update('linux', '0.1.19', 20),
      ]);
      expect(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).toEqual({
        android: '0.1.59',
        ios: '0.1.47',
        linux: '0.1.19',
      });
      expect(fs.existsSync(lockDir)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
