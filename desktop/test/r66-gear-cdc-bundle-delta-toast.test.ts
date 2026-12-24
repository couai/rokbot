import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyDelta,
  applyDeltaRaw,
  BUNDLE_MAGIC,
  computeBundleFingerprint as publisherBundleFingerprint,
  createRbBundlePatch,
  generateDelta,
  generateDeltaRaw,
} from '../../scripts/publish-cf-release.mjs';
import {
  applyRbBundlePatch,
  applyRbDeltaBuffer,
  applyRbDeltaFile,
  buildMacAppUpdateScript,
  computeBundleFingerprint,
  consumePendingUpdateToast,
  PENDING_UPDATE_TOAST_FILENAME,
  PENDING_UPDATE_TOAST_MAX_AGE_MS,
  stageDesktopUpdatePackage,
  UpdaterController,
  writePendingUpdateToast,
} from '../src/main/updater.js';
import type { HostBridge } from '../src/main/host-bridge.js';

const tempDirs: string[] = [];
async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makePseudoRandom(seed: number, size: number): Buffer {
  const out = Buffer.allocUnsafe(size);
  let x = seed >>> 0;
  for (let i = 0; i < size; i += 1) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('r66 Gear-CDC RBDELTA1, RBBUNDLE1, and pending-update-toast.json', () => {
  it('Gear-CDC RBDELTA1 handles arbitrary non-64-aligned shifts and round-trips through buffer & streaming appliers', async () => {
    const dir = await makeTmp('rokbot-r66-cdc-');
    const sharedBody = makePseudoRandom(0x1337beef, 128 * 1024);
    const base = Buffer.concat([makePseudoRandom(1, 700), sharedBody, makePseudoRandom(2, 256)]);
    // Shift identical 128KB block by -503 bytes (not divisible by 64!) and modify tail
    const target = Buffer.concat([makePseudoRandom(3, 197), sharedBody, makePseudoRandom(4, 300)]);

    const gzDelta = generateDelta(base, target);
    expect(gzDelta.length).toBeLessThan(target.length * 0.05);

    const reconPub = applyDelta(base, gzDelta);
    const reconClient = applyRbDeltaBuffer(base, gzDelta);
    expect(reconPub.equals(target)).toBe(true);
    expect(reconClient.equals(target)).toBe(true);

    // Raw uncompressed RBDELTA1 through streaming 64KB FD applier
    const rawDelta = generateDeltaRaw(base, target);
    expect(applyDeltaRaw(base, rawDelta).equals(target)).toBe(true);

    const basePath = path.join(dir, 'base.bin');
    const deltaPath = path.join(dir, 'patch.raw');
    const outPath = path.join(dir, 'out.bin');
    await fs.writeFile(basePath, base);
    await fs.writeFile(deltaPath, rawDelta);

    const streamRes = await applyRbDeltaFile({
      basePath,
      deltaPath,
      outPath,
      expectedSha256: sha256(target),
    });
    expect(streamRes.bytesWritten).toBe(target.length);
    expect((await fs.readFile(outPath)).equals(target)).toBe(true);
  });

  it('RBBUNDLE1 creates and applies a bundle patch preserving modes, symlinks, deletes, deltas, and replaces', async () => {
    const dir = await makeTmp('rokbot-r66-bundle-');
    const baseApp = path.join(dir, 'base.app');
    const targetApp = path.join(dir, 'target.app');
    const stagedApp = path.join(dir, 'staged.app');

    const bigBase = Buffer.concat([Buffer.from('HDR-V1'), makePseudoRandom(0xabcd, 200 * 1024), Buffer.from('TAIL-1')]);
    const bigTarget = Buffer.concat([Buffer.from('HDR-V2-SHIFT'), makePseudoRandom(0xabcd, 200 * 1024), Buffer.from('TAIL-22')]);

    // Populate base.app
    await fs.mkdir(path.join(baseApp, 'Contents', '_CodeSignature'), { recursive: true });
    await fs.mkdir(path.join(baseApp, 'Contents', 'MacOS'), { recursive: true });
    await fs.mkdir(path.join(baseApp, 'Contents', 'Resources', 'removed-dir'), { recursive: true });
    await fs.mkdir(path.join(baseApp, 'Contents', 'Frameworks', 'F.framework', 'Versions', 'A'), { recursive: true });
    await fs.writeFile(path.join(baseApp, 'Contents', '_CodeSignature', 'CodeResources'), 'SIG-V1');
    await fs.writeFile(path.join(baseApp, 'Contents', 'Info.plist'), 'PLIST-V1');
    await fs.writeFile(path.join(baseApp, 'Contents', 'MacOS', 'RokBot'), bigBase, { mode: 0o755 });
    await fs.writeFile(path.join(baseApp, 'Contents', 'Resources', 'same.txt'), 'UNCHANGED');
    await fs.writeFile(path.join(baseApp, 'Contents', 'Resources', 'removed-dir', 'old.bin'), 'OLD');
    await fs.writeFile(path.join(baseApp, 'Contents', 'Frameworks', 'F.framework', 'Versions', 'A', 'lib'), 'LIB-V1', { mode: 0o755 });
    await fs.symlink('A', path.join(baseApp, 'Contents', 'Frameworks', 'F.framework', 'Versions', 'Current'));

    // Populate target.app
    await fs.mkdir(path.join(targetApp, 'Contents', '_CodeSignature'), { recursive: true });
    await fs.mkdir(path.join(targetApp, 'Contents', 'MacOS'), { recursive: true });
    await fs.mkdir(path.join(targetApp, 'Contents', 'Resources'), { recursive: true });
    await fs.mkdir(path.join(targetApp, 'Contents', 'Frameworks', 'F.framework', 'Versions', 'B'), { recursive: true });
    await fs.writeFile(path.join(targetApp, 'Contents', '_CodeSignature', 'CodeResources'), 'SIG-V2');
    await fs.writeFile(path.join(targetApp, 'Contents', 'Info.plist'), 'PLIST-V2');
    await fs.writeFile(path.join(targetApp, 'Contents', 'MacOS', 'RokBot'), bigTarget, { mode: 0o755 });
    await fs.writeFile(path.join(targetApp, 'Contents', 'Resources', 'same.txt'), 'UNCHANGED');
    await fs.writeFile(path.join(targetApp, 'Contents', 'Resources', 'added.txt'), 'NEW-FILE', { mode: 0o644 });
    await fs.writeFile(path.join(targetApp, 'Contents', 'Frameworks', 'F.framework', 'Versions', 'B', 'lib'), 'LIB-V2', { mode: 0o755 });
    await fs.symlink('B', path.join(targetApp, 'Contents', 'Frameworks', 'F.framework', 'Versions', 'Current'));

    const fpBasePub = publisherBundleFingerprint(baseApp);
    const fpBaseClient = await computeBundleFingerprint(baseApp);
    expect(fpBaseClient).toBe(fpBasePub);

    const patchGzPath = path.join(dir, 'patch.rbbundle.gz');
    const created = createRbBundlePatch({
      baseAppDir: baseApp,
      targetAppDir: targetApp,
      fromVersion: '0.1.15',
      toVersion: '0.1.16',
      outPath: patchGzPath,
    });
    expect(BUNDLE_MAGIC.toString('ascii')).toBe('RBBUNDLE1');
    expect(created.stats.deltas).toBe(1); // bigTarget used RBDELTA1 (< 70%)
    expect(created.stats.symlinks).toBe(1);
    expect(created.stats.deleted).toBeGreaterThanOrEqual(2);
    expect(created.gzSize).toBeLessThan(bigTarget.length * 0.05);

    const applied = await applyRbBundlePatch(baseApp, patchGzPath, stagedApp, {
      verifySignature: false,
    });
    expect(applied.targetFingerprint).toBe(created.manifest.targetFingerprint);
    expect((await fs.readFile(path.join(stagedApp, 'Contents', 'MacOS', 'RokBot'))).equals(bigTarget)).toBe(true);
    expect(((await fs.stat(path.join(stagedApp, 'Contents', 'MacOS', 'RokBot'))).mode & 0o777)).toBe(0o755);
    expect(await fs.readFile(path.join(stagedApp, 'Contents', 'Resources', 'same.txt'), 'utf8')).toBe('UNCHANGED');
    expect(await fs.readFile(path.join(stagedApp, 'Contents', 'Resources', 'added.txt'), 'utf8')).toBe('NEW-FILE');
    expect(await fs.readlink(path.join(stagedApp, 'Contents', 'Frameworks', 'F.framework', 'Versions', 'Current'))).toBe('B');
    await expect(fs.access(path.join(stagedApp, 'Contents', 'Resources', 'removed-dir'))).rejects.toThrow();

    // stageDesktopUpdatePackage prefers bundle-delta when fingerprint matches
    const fallbackZip = Buffer.from('FAKE-ZIP-CONTENT');
    const res = await stageDesktopUpdatePackage({
      platform: 'darwin',
      installedAppPath: baseApp,
      targetAppPath: path.join(dir, 'RokBot.app'),
      outPath: path.join(dir, 'updates', 'staged.zip'),
      verifyBundleSignature: false,
      manifest: {
        version: '0.1.16',
        sha256: sha256(fallbackZip),
        zipUrl: 'https://updates.invalid/full.zip',
        bundleDeltas: [
          {
            format: 'RBBUNDLE1',
            fromVersion: '0.1.15',
            baseFingerprint: created.manifest.baseFingerprint,
            targetFingerprint: created.manifest.targetFingerprint,
            url: 'https://updates.invalid/patch.rbbundle.gz',
            sha256: created.sha256,
            size: created.gzSize,
          },
        ],
      },
      fetchImpl: vi.fn(async (input) => {
        if (String(input).endsWith('.rbbundle.gz')) {
          return new Response(new Uint8Array(created.gzBuf), { status: 200 });
        }
        return new Response(new Uint8Array(fallbackZip), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(res.usedDelta).toBe(true);
    expect(res.updateKind).toBe('bundle-delta');
    expect(await computeBundleFingerprint(res.outPath)).toBe(created.manifest.targetFingerprint);

    // Falls back to zip-full if bundle-delta download fails / corrupts
    const fallbackRes = await stageDesktopUpdatePackage({
      platform: 'darwin',
      installedAppPath: baseApp,
      outPath: path.join(dir, 'updates', 'staged-fallback.zip'),
      verifyBundleSignature: false,
      manifest: {
        version: '0.1.16',
        sha256: sha256(fallbackZip),
        zipUrl: 'https://updates.invalid/full.zip',
        bundleDeltas: [
          {
            format: 'RBBUNDLE1',
            fromVersion: '0.1.15',
            baseFingerprint: created.manifest.baseFingerprint,
            targetFingerprint: created.manifest.targetFingerprint,
            url: 'https://updates.invalid/bad.rbbundle.gz',
            sha256: 'deadbeef',
            size: 100,
          },
        ],
      },
      fetchImpl: vi.fn(async (input) => {
        if (String(input).endsWith('.rbbundle.gz')) {
          return new Response(new Uint8Array(Buffer.from('corrupt')), { status: 200 });
        }
        return new Response(new Uint8Array(fallbackZip), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(fallbackRes.usedDelta).toBe(false);
    expect(fallbackRes.updateKind).toBe('zip-full');
  });

  it('buildMacAppUpdateScript supports bundle-delta direct swap without ditto', () => {
    const script = buildMacAppUpdateScript({
      parentPid: 4242,
      stagedZipPath: '/Applications/.RokBot-update-1.app',
      targetAppPath: '/Applications/RokBot.app',
      extractDir: '/tmp/unused',
      baselineZipPath: '/Users/me/updates/installed-baseline.zip',
      updateKind: 'bundle-delta',
    });
    expect(script).not.toContain('ditto -xk');
    expect(script).not.toContain('|| exit 1');
    expect(script).toContain('mv "$STAGED" "$TARGET"');
    expect(script).toContain('xattr -dr com.apple.quarantine "$TARGET"');
    expect(script).toContain('rm -rf "$PREV" "$BASELINE"');
    expect(script).toContain('open -n "$TARGET"');
  });

  it('writes, validates, and atomically consumes pending-update-toast.json once', async () => {
    const dir = await makeTmp('rokbot-r66-toast-');
    const now = 1_700_000_000_000;

    // Fresh valid toast matching current version
    await writePendingUpdateToast(dir, { fromVersion: '0.1.15', toVersion: '0.1.16', updatedAtMs: now - 5_000 });
    const first = await consumePendingUpdateToast(dir, '0.1.16', now);
    expect(first).toEqual({ fromVersion: '0.1.15', toVersion: '0.1.16' });
    // Second read must return null (unlinked atomically)
    const second = await consumePendingUpdateToast(dir, '0.1.16', now);
    expect(second).toBeNull();
    await expect(fs.access(path.join(dir, PENDING_UPDATE_TOAST_FILENAME))).rejects.toThrow();

    // Expired (> 10 min) must return null and still unlink
    await writePendingUpdateToast(dir, {
      fromVersion: '0.1.15',
      toVersion: '0.1.16',
      updatedAtMs: now - PENDING_UPDATE_TOAST_MAX_AGE_MS - 1,
    });
    expect(await consumePendingUpdateToast(dir, '0.1.16', now)).toBeNull();
    await expect(fs.access(path.join(dir, PENDING_UPDATE_TOAST_FILENAME))).rejects.toThrow();

    // Same version mismatch (toVersion === fromVersion && toVersion !== currentVersion) rejected
    await writePendingUpdateToast(dir, { fromVersion: '0.1.15', toVersion: '0.1.15', updatedAtMs: now - 1_000 });
    expect(await consumePendingUpdateToast(dir, '0.1.16', now)).toBeNull();

    // UpdaterController.quitAndInstall persists pending-update-toast.json before exit
    const ctrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'updater-prefs.json'),
      userDataDir: dir,
      currentVersion: '0.1.15',
      platform: 'darwin',
      hostBridge: { request: vi.fn() } as unknown as HostBridge,
      stagingDir: path.join(dir, 'updates'),
      applyUpdate: vi.fn(async () => {}),
      onExitForUpdate: vi.fn(),
    });
    Object.assign(ctrl, {
      status: 'downloaded',
      lastInfo: {
        available: true,
        currentVersion: '0.1.15',
        latestVersion: '0.1.16',
        track: 'update',
        status: 'downloaded',
        stagedPath: path.join(dir, 'updates', 'staged.app'),
        updateKind: 'bundle-delta',
      },
    });
    await ctrl.quitAndInstall();
    const persisted = await consumePendingUpdateToast(dir, '0.1.16');
    expect(persisted).toEqual({ fromVersion: '0.1.15', toVersion: '0.1.16' });
  });
});
