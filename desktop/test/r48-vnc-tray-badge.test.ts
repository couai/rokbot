import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CredentialStore } from '../src/main/credential-store.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { NotificationPreferencesStore } from '../src/main/notifications.js';
import { buildTrayMenuTemplate, deriveTrayAttentionBots, formatTrayStatusLabel, formatTrayTooltip } from '../src/main/tray-menu.js';
import { attachWebContentsContextMenu, buildContextMenuDescriptors } from '../src/main/context-menu.js';
import { fetchDesktopLinkPreview } from '../src/main/link-preview.js';
import { getTailcatBinaryName, TailcatManager } from '../src/main/tailcat.js';

describe('Desktop VNC Legacy Host, Tray i18n, and Badge Prefs', () => {
  it('rebases legacy publicServer HTTPS VNC URL onto Tailcat HTTP loopback with encrypt=0 and caches ticket cookie', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-vnc-test-'));
    try {
      const store = new CredentialStore({
        filePath: path.join(dir, 'creds.json'),
        cipher: {
          isEncryptionAvailable: () => false,
          encryptString: (s: string) => Buffer.from(s, 'utf8'),
          decryptString: (b: Buffer) => b.toString('utf8'),
        },
        allowUnencryptedFallback: true,
      });
      await store.upsertAccount({
        gatewayUrl: 'http://192.168.1.10:8000',
        deviceId: 'dev-1',
        clientDeviceId: 'cli-1',
        token: 'tok-secret-123',
        label: 'Legacy',
        publicServer: 'https://rok.example.com',
        tailcatLink: 'tailcat://connect/tc123',
        preferTailcat: true,
        makeActive: true,
      });
      const bridge = new HostBridge({
        store,
        platform: 'win32',
        clientDeviceId: 'cli-1',
        getTailcatBaseUrl: () => 'http://127.0.0.1:41234',
      });

      const resolved = await bridge.resolveVncUrl(
        'https://rok.example.com/vnc/desktop/vnc.html?autoconnect=true&encrypt=1&ticket=tkt-xyz',
      );
      const parsed = new URL(resolved);
      expect(parsed.origin).toBe('http://127.0.0.1:41234');
      expect(parsed.pathname).toBe('/vnc/desktop/vnc.html');
      expect(parsed.searchParams.get('encrypt')).toBe('0');
      expect(parsed.searchParams.get('ticket')).toBe('tkt-xyz');

      const subHeaders = bridge.getVncRequestAuthHeaders('http://127.0.0.1:41234/vnc/desktop/app/ui.js');
      expect(subHeaders?.cookie).toBe('rokbot_vnc_desktop=tkt-xyz');
      expect(subHeaders?.hasTicket).toBe(true);
      expect(subHeaders?.authorization).toBeUndefined();

      // WebSocket upgrades (ws:// and wss://) must normalize to http/https origin and reuse cached ticket
      const wsCached = bridge.getVncRequestAuthHeaders('ws://127.0.0.1:41234/vnc/desktop/websockify');
      expect(wsCached?.cookie).toBe('rokbot_vnc_desktop=tkt-xyz');
      expect(wsCached?.hasTicket).toBe(true);
      expect(wsCached?.authorization).toBeUndefined();

      const wsTicketed = bridge.getVncRequestAuthHeaders('ws://127.0.0.1:41234/vnc/desktop/websockify?ticket=tkt-ws2');
      expect(wsTicketed?.cookie).toBe('rokbot_vnc_desktop=tkt-ws2');
      expect(wsTicketed?.hasTicket).toBe(true);
      expect(wsTicketed?.authorization).toBeUndefined();

      const wssPublic = bridge.getVncRequestAuthHeaders('wss://rok.example.com/vnc/desktop/websockify?ticket=tkt-pub');
      expect(wssPublic?.cookie).toBe('rokbot_vnc_desktop=tkt-pub');
      expect(wssPublic?.hasTicket).toBe(true);
      expect(wssPublic?.authorization).toBeUndefined();

      // Slot with no ticket yet falls back to Bearer token so initial auth succeeds
      const unticketed = bridge.getVncRequestAuthHeaders('http://127.0.0.1:41234/vnc/slot2/vnc.html');
      expect(unticketed?.cookie).toBeUndefined();
      expect(unticketed?.hasTicket).toBe(false);
      expect(unticketed?.authorization).toBe('Bearer tok-secret-123');

      // Non-VNC path or foreign origin must return null
      expect(bridge.getVncRequestAuthHeaders('http://127.0.0.1:41234/local/status')).toBeNull();
      expect(bridge.getVncRequestAuthHeaders('https://evil.example.com/vnc/desktop/app/ui.js')).toBeNull();
      expect(bridge.getVncRequestAuthHeaders('wss://evil.example.com/vnc/desktop/websockify?ticket=x')).toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('localizes tray status, tooltip, attention bots, and menu items for zh', () => {
    const bots = deriveTrayAttentionBots(
      [{ id: 'b1', name: 'Bot A', unreadCount: 3 }],
      3,
      'zh',
    );
    expect(bots[0]?.label).toBe('3 条未读');

    const state = { status: 'attention' as const, detail: '1 个待处理', language: 'zh' as const, attentionBots: bots };
    expect(formatTrayStatusLabel(state)).toBe('状态：有待处理事项 (1 个待处理)');
    expect(formatTrayTooltip(state)).toBe('RokBot — 有待处理事项 (1 个待处理)');

    const items = buildTrayMenuTemplate(state, {
      onShowWindow: () => undefined,
      onMenuCommand: () => undefined,
      onQuit: () => undefined,
    });
    const labels = items.map((i) => i.label).filter(Boolean);
    expect(labels).toContain('显示主窗口');
    expect(labels).toContain('待处理');
    expect(labels).toContain('退出 RokBot');
  });

  it('defaults showBadge to true and persists showBadge: false', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-badge-test-'));
    try {
      const store = new NotificationPreferencesStore(path.join(dir, 'notify-prefs.json'));
      const initial = await store.load();
      expect(initial.showBadge).toBe(true);
      const updated = await store.update({ showBadge: false });
      expect(updated.showBadge).toBe(false);

      const reloaded = new NotificationPreferencesStore(path.join(dir, 'notify-prefs.json'));
      expect((await reloaded.load()).showBadge).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('suppresses native context menu on blank space and localizes labels for zh', () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const fakeContents = {
      on: (event: string, fn: (...args: unknown[]) => void) => listeners.set(event, fn),
      getURL: () => 'rokbot-app://app/',
    } as unknown as Parameters<typeof attachWebContentsContextMenu>[0];
    const popupSpy = vi.fn();
    attachWebContentsContextMenu(fakeContents, {
      suppressOnBlank: true,
      allowInspect: false,
      getLanguage: () => 'zh',
      onOpenSettings: popupSpy,
    });
    const handler = listeners.get('context-menu');
    expect(handler).toBeDefined();
    expect(() =>
      handler?.({}, { isEditable: false, selectionText: '', linkURL: '', frameURL: '', x: 10, y: 10 }),
    ).not.toThrow();
    expect(popupSpy).not.toHaveBeenCalled();

    const zhItems = buildContextMenuDescriptors({
      isEditable: true,
      selectionText: 'hi',
      linkURL: 'https://rokbot.dev',
      language: 'zh',
      includeInspect: false,
    });
    const zhLabels = zhItems.map((i) => i.label).filter(Boolean);
    expect(zhLabels).toContain('撤销');
    expect(zhLabels).toContain('复制');
    expect(zhLabels).toContain('粘贴');
    expect(zhLabels).toContain('复制链接地址');
  });

  it('blocks SSRF targets in fetchDesktopLinkPreview', async () => {
    expect(await fetchDesktopLinkPreview('http://127.0.0.1:8080/secret')).toEqual({ ok: false, preview: null });
    expect(await fetchDesktopLinkPreview('http://192.168.1.1/admin')).toEqual({ ok: false, preview: null });
    expect(await fetchDesktopLinkPreview('http://localhost/test')).toEqual({ ok: false, preview: null });
    expect(await fetchDesktopLinkPreview('file:///etc/passwd')).toEqual({ ok: false, preview: null });
  });

  it('rejects Tailcat binaries inside app.asar and resolves to app.asar.unpacked sibling when present', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-tailcat-asar-'));
    try {
      const binName = getTailcatBinaryName();
      const asarBin = path.join(dir, 'resources', 'app.asar', 'assets', 'bin', binName);
      const unpackedBin = path.join(dir, 'resources', 'app.asar.unpacked', 'assets', 'bin', binName);
      await fs.mkdir(path.dirname(asarBin), { recursive: true });
      await fs.writeFile(asarBin, Buffer.from('#!/bin/sh\necho ok\n'), { mode: 0o755 });

      const missingMgr = new TailcatManager({
        binaryPath: asarBin,
        stateDir: path.join(dir, 'state-1'),
        enabled: true,
      });
      expect(missingMgr.getStatus().available).toBe(false);
      expect(missingMgr.getStatus().binaryPath).toBeUndefined();

      await fs.mkdir(path.dirname(unpackedBin), { recursive: true });
      await fs.writeFile(unpackedBin, Buffer.from('#!/bin/sh\necho ok\n'), { mode: 0o755 });

      const resolvedMgr = new TailcatManager({
        binaryPath: asarBin,
        stateDir: path.join(dir, 'state-2'),
        enabled: true,
      });
      expect(resolvedMgr.getStatus().available).toBe(true);
      expect(resolvedMgr.getStatus().binaryPath).toBe(unpackedBin);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
