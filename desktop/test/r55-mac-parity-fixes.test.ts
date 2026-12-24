import { describe, expect, it, vi } from 'vitest';
import {
  buildMacAppUpdateScript,
  checkUpdateManifest,
  stageDesktopUpdatePackage,
  UpdaterController,
} from '../src/main/updater.js';
import { NotificationDecider } from '../src/main/notifications.js';
import { buildDockMenuTemplate } from '../src/main/tray-menu.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import type { HostBridge } from '../src/main/host-bridge.js';

describe('r55 macOS desktop parity fixes', () => {
  it('buildMacAppUpdateScript clears quarantine, avoids exit-1 before relaunch, and moves baseline', () => {
    const script = buildMacAppUpdateScript({
      parentPid: 12345,
      stagedZipPath: '/tmp/staged 0.1.7.zip',
      targetAppPath: '/Applications/RokBot.app',
      extractDir: '/tmp/rokbot extract',
      baselineZipPath: '/tmp/installed-baseline.zip',
    });
    expect(script).not.toContain('|| exit 1');
    expect(script).toContain('xattr -dr com.apple.quarantine "$TARGET"');
    expect(script).toContain('open -n "$TARGET"');
    expect(script).toContain("STAGED='/tmp/staged 0.1.7.zip'");
  });

  it('stageDesktopUpdatePackage refuses feeding a DMG to ditto on macOS when zipUrl is absent', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-r55-mac-'));
    try {
      await expect(
        stageDesktopUpdatePackage({
          platform: 'darwin',
          manifest: {
            version: '0.1.7',
            dmgUrl: 'https://updates.rokbot.cosfoc.com/releases/mac/v0.1.7/RokBot.dmg',
          },
          outPath: path.join(tmpDir, 'staged.zip'),
          fetchImpl: vi.fn(),
        }),
      ).rejects.toThrow(/ZIP bundle/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('checkUpdateManifest rejects cross-architecture macOS updates (arm64 vs x64)', async () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    try {
      const wrongArch = process.arch === 'arm64' ? 'x64' : 'arm64';
      const info = await checkUpdateManifest({
        currentVersion: '0.1.6',
        platform: 'darwin',
        hostBridge: { request: vi.fn() } as unknown as HostBridge,
        manifestUrl: 'https://updates.rokbot.cosfoc.com/mac.json',
        fetchImpl: vi.fn(async () => ({
          ok: true,
          json: async () => ({ version: '0.1.7', arch: wrongArch, zipUrl: 'https://example.com/app.zip' }),
        })) as unknown as typeof fetch,
      });
      expect(info.available).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    }
  });

  it('UpdaterController.onAppIdle calls applyUpdate instead of plain relaunch when staged', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-r55-idle-'));
    try {
      const applyUpdate = vi.fn(async () => {});
      const onExitForUpdate = vi.fn();
      const onRelaunch = vi.fn();
      const controller = new UpdaterController({
        prefsFilePath: path.join(tmpDir, 'prefs.json'),
        currentVersion: '0.1.6',
        platform: 'darwin',
        hostBridge: { request: vi.fn() } as unknown as HostBridge,
        stagingDir: path.join(tmpDir, 'staging'),
        applyUpdate,
        onExitForUpdate,
        onRelaunch,
      });
      await controller.setPreferences({ autoUpdateWhenIdle: true });
      // Seed downloaded staged state via internals for unit check
      Object.assign(controller, {
        status: 'downloaded',
        lastInfo: {
          available: true,
          currentVersion: '0.1.6',
          latestVersion: '0.1.7',
          track: 'update',
          status: 'downloaded',
          stagedPath: path.join(tmpDir, 'staged.zip'),
          updateKind: 'zip-full',
        },
      });
      const acted = await controller.onAppIdle();
      expect(acted).toBe(true);
      expect(applyUpdate).toHaveBeenCalledTimes(1);
      expect(onExitForUpdate).toHaveBeenCalledTimes(1);
      expect(onRelaunch).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('NotificationDecider uses live isWindowFocusedFn inside decide()', () => {
    let focused = true;
    const decider = new NotificationDecider({
      prefs: {
        enabled: true,
        frequency: 'every-reply',
        playSound: true,
        sound: 'ping-1-open-blip',
        showBadge: true,
      },
      isWindowFocusedFn: () => focused,
    });
    expect(
      decider.decide({
        kind: 'reply',
        agentId: 'a1',
        messageId: 'm1',
        title: 'Bot',
        readAtLatestActivity: true,
      }),
    ).toBeNull();
    focused = false;
    expect(
      decider.decide({
        kind: 'reply',
        agentId: 'a1',
        messageId: 'm2',
        title: 'Bot',
        readAtLatestActivity: true,
      }),
    ).not.toBeNull();
  });

  it('buildDockMenuTemplate localizes labels for zh and en', () => {
    const zh = buildDockMenuTemplate({
      language: 'zh',
      onShowWindow: vi.fn(),
      onMenuCommand: vi.fn(),
      attentionBots: [{ id: 'a1', name: 'Helper', label: '1 条未读' }],
    });
    expect(zh.map((i) => i.label)).toContain('待关注');
    expect(zh.map((i) => i.label)).toContain('新建 Bot');

    const en = buildDockMenuTemplate({
      language: 'en',
      onShowWindow: vi.fn(),
      onMenuCommand: vi.fn(),
      attentionBots: [{ id: 'a1', name: 'Helper', label: '1 unread' }],
    });
    expect(en.map((i) => i.label)).toContain('Needs Attention');
    expect(en.map((i) => i.label)).toContain('New Bot');
  });
});
