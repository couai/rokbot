import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CredentialStore,
  deriveAccountId,
  generateAccountClientDeviceId,
  type SafeCipher,
} from '../src/main/credential-store.js';
import { CuaDriver, createNullSafeAdapter } from '../src/main/cua-driver.js';
import { DesktopRuntimeSettingsStore, readRuntimePreferencesSync } from '../src/main/desktop-settings.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { executeLocalCommand, SensitivePathError } from '../src/main/local-exec.js';
import { LocalPermissionStore, LocalToolDeniedError } from '../src/main/local-permissions.js';
import {
  NotificationDecider,
  NotificationPreferencesStore,
  playSoundNative,
  renderWindowsBadgeOverlayPng,
  type SpawnLike,
} from '../src/main/notifications.js';
import { UpdaterController } from '../src/main/updater.js';

const tempDirs: string[] = [];
async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePlainCipher(): SafeCipher {
  return {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => b.toString('utf8'),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('R7 Desktop Native Parity — Multi-Account Isolation', () => {
  it('generates isolated desktop-acct-<24hex> deviceIds and keys same-Host admin + member accounts without collision', async () => {
    const dir = await makeTmp('rokbot-r7-acct-');
    const store = new CredentialStore({
      filePath: path.join(dir, 'accounts.json'),
      cipher: makePlainCipher(),
      allowUnencryptedFallback: true,
    });

    const generated = generateAccountClientDeviceId();
    expect(generated).toMatch(/^desktop-acct-[0-9a-f]{24}$/);

    const sentClientDeviceIds: string[] = [];
    let devCounter = 0;

    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { username?: string; clientDeviceId?: string };
      sentClientDeviceIds.push(String(body.clientDeviceId ?? ''));
      devCounter += 1;
      const isAdmin = body.username === 'admin';
      return new Response(
        JSON.stringify({
          deviceId: `dev-${devCounter}`,
          token: isAdmin ? 'A'.repeat(43) : 'M'.repeat(43),
          gatewayUrl: 'http://127.0.0.1:18990/',
          user: isAdmin
            ? { id: 'usr-admin', username: 'admin', displayName: 'Admin', role: 'admin' }
            : { id: 'usr-member', username: 'alice', displayName: 'Alice', role: 'member' },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'primary-device-id',
      fetchImpl: mockFetch,
    });

    const adminAcc = await bridge.pair({
      gatewayUrl: 'http://127.0.0.1:18990',
      username: 'admin',
      password: 'secret-password',
    });
    const memberAcc = await bridge.pair({
      gatewayUrl: 'http://127.0.0.1:18990/',
      username: 'alice',
      password: 'member-password',
      keepPrevious: true,
    });

    expect(adminAcc.id).toBe(deriveAccountId('http://127.0.0.1:18990', 'usr-admin'));
    expect(memberAcc.id).toBe(deriveAccountId('http://127.0.0.1:18990', 'usr-member'));
    expect(adminAcc.id).not.toBe(memberAcc.id);
    expect(sentClientDeviceIds[1]).toMatch(/^desktop-acct-[0-9a-f]{24}$/);
    expect(sentClientDeviceIds[0]).not.toBe(sentClientDeviceIds[1]);

    const accounts = await store.listAccounts();
    expect(accounts).toHaveLength(2);
    expect(accounts.find((a) => a.id === adminAcc.id)?.user?.role).toBe('admin');
    expect(accounts.find((a) => a.id === memberAcc.id)?.user?.role).toBe('member');
    expect(accounts.find((a) => a.id === memberAcc.id)?.clientDeviceId).toBe(sentClientDeviceIds[1]);
  });
});

describe('R7 Desktop Native Parity — NotificationDecider, Native Sounds & Windows Badge', () => {
  it('suppresses notifications when viewing active agent in focused window, dedupes, throttles agent-done (5s), and elevates needs-input', () => {
    let now = 10_000;
    const decider = new NotificationDecider({
      prefs: { enabled: true, playSound: true, sound: 'ping-2-tick', frequency: 'every-reply' },
      doneThrottleMs: 5000,
      nowFn: () => now,
    });

    // Focused + viewing bot-1 -> suppressed
    decider.setWindowFocused(true);
    decider.setViewingAgent('bot-1');
    expect(
      decider.decide({ kind: 'notification', agentId: 'bot-1', messageId: 'm1', title: 'Bot 1', body: 'Hi' }),
    ).toBeNull();

    // Viewing another agent -> allowed, silentOsNotification: true, playSound: true
    decider.setViewingAgent('bot-2');
    const d1 = decider.decide({ kind: 'notification', agentId: 'bot-1', messageId: 'm1', title: 'Bot 1', body: 'Hi' });
    expect(d1).toMatchObject({
      agentId: 'bot-1',
      playSound: true,
      sound: 'ping-2-tick',
      silentOsNotification: true,
      urgency: 'normal',
    });

    // Duplicate messageId -> suppressed
    expect(
      decider.decide({ kind: 'notification', agentId: 'bot-1', messageId: 'm1', title: 'Bot 1', body: 'Hi' }),
    ).toBeNull();

    // Unfocused window -> fires even for currently selected viewing agent
    decider.setViewingAgent('bot-1');
    decider.setWindowFocused(false);
    const done1 = decider.decide({ kind: 'agent-done', agentId: 'bot-1', messageId: 'd1', title: 'Bot 1', body: 'Done' });
    expect(done1?.kind).toBe('agent-done');

    // Second agent-done within 5s -> throttled
    now += 2000;
    expect(
      decider.decide({ kind: 'agent-done', agentId: 'bot-1', messageId: 'd2', title: 'Bot 1', body: 'Done 2' }),
    ).toBeNull();

    // needs-input elevates immediately even inside the 5s agent-done throttle window!
    const urgent = decider.decide({
      kind: 'needs-input',
      agentId: 'bot-1',
      messageId: 'need-1',
      title: 'Bot 1 needs your input',
      body: 'Approve shell command',
    });
    expect(urgent).toMatchObject({ kind: 'needs-input', urgency: 'critical', silentOsNotification: true });

    // After 5s passes, agent-done fires again
    now += 3500;
    const done2 = decider.decide({ kind: 'agent-done', agentId: 'bot-1', messageId: 'd3', title: 'Bot 1', body: 'Done 3' });
    expect(done2?.kind).toBe('agent-done');

    // Respects playSound: false toggle
    decider.setPreferences({ playSound: false });
    const silentDecision = decider.decide({
      kind: 'notification',
      agentId: 'bot-1',
      messageId: 'm-silent',
      title: 'Bot 1',
      body: 'Muted ping',
    });
    expect(silentDecision?.playSound).toBe(false);
    expect(silentDecision?.silentOsNotification).toBe(true);
  });

  it('persists notification preferences with 0o600 and dispatches native sound player (afplay on darwin)', async () => {
    const dir = await makeTmp('rokbot-r7-notif-');
    const prefsFile = path.join(dir, 'notifications.json');
    const store = new NotificationPreferencesStore(prefsFile);
    await store.update({ playSound: false, sound: 'ping-4-chime-a', frequency: 'task-complete' });

    const reloaded = new NotificationPreferencesStore(prefsFile);
    expect(await reloaded.load()).toEqual({
      enabled: true,
      playSound: false,
      sound: 'ping-4-chime-a',
      frequency: 'task-complete',
      showBadge: true,
    });

    const soundsDir = path.join(dir, 'sounds');
    await fs.mkdir(soundsDir, { recursive: true });
    await fs.writeFile(path.join(soundsDir, 'ping-4-chime-a.wav'), Buffer.from('RIFF....WAVE'));

    const spawned: Array<{ cmd: string; args: string[] }> = [];
    const fakeSpawn = ((cmd: string, args: string[]) => {
      spawned.push({ cmd, args });
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = () => {};
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }) as unknown as SpawnLike;

    const played = await playSoundNative(soundsDir, 'ping-4-chime-a', 'darwin', fakeSpawn);
    expect(played).toBe(true);
    expect(spawned[0]?.cmd).toBe('afplay');
    expect(spawned[0]?.args[0]).toContain('ping-4-chime-a.wav');
  });

  it('generates crisp 16x16 PNG overlay badge for Windows and returns null at 0', () => {
    expect(renderWindowsBadgeOverlayPng(0)).toBeNull();
    expect(renderWindowsBadgeOverlayPng(-3)).toBeNull();

    for (const count of [1, 9, 42, 128]) {
      const png = renderWindowsBadgeOverlayPng(count);
      expect(png).toBeInstanceOf(Buffer);
      // Verify PNG signature + IHDR width=16, height=16
      expect(png!.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(png!.subarray(12, 16).toString('ascii')).toBe('IHDR');
      expect(png!.readUInt32BE(16)).toBe(16);
      expect(png!.readUInt32BE(20)).toBe(16);
    }
  });
});

describe('R7 Desktop Native Parity — Local Tool & CUA Permission Enforcement', () => {
  it('persists local-exec policy files and enforces never / ask / always across exec.run and CUA while preserving safety rails', async () => {
    const dir = await makeTmp('rokbot-r7-perms-');
    const localExecDir = path.join(dir, 'local-exec');
    const permStore = new LocalPermissionStore({ baseDir: localExecDir, defaultPermission: 'ask' });
    const driver = new CuaDriver({ adapter: createNullSafeAdapter('darwin'), permissionStore: permStore });

    // Default `ask`: read-only CUA queries succeed, mutating CUA + exec.run require approval
    const shot = await driver.executeCommand('cua_screenshot', {});
    expect(shot.ok).toBe(true);

    await expect(driver.executeCommand('cua_click', { x: 100, y: 100 })).rejects.toBeInstanceOf(LocalToolDeniedError);
    await expect(
      executeLocalCommand(
        { command: process.execPath, args: ['-e', 'process.stdout.write("ok")'], cwd: dir },
        { permissionStore: permStore },
      ),
    ).rejects.toBeInstanceOf(LocalToolDeniedError);

    // One-shot approval allows exactly once, then retires into retirements.json
    const apr = await permStore.recordApproval({ id: 'apr-click-1', tool: 'cua_click' });
    expect(apr.id).toBe('apr-click-1');
    const clicked = await driver.executeCommand('cua_click', { x: 100, y: 100, approvalId: 'apr-click-1' });
    expect(clicked.ok).toBe(true);
    await expect(driver.executeCommand('cua_click', { x: 100, y: 100, approvalId: 'apr-click-1' })).rejects.toBeInstanceOf(
      LocalToolDeniedError,
    );

    // Standing grant allows repeated executions until cleared
    const grant = await permStore.recordStandingGrant({ tool: 'exec.run' });
    expect(grant.tool).toBe('exec.run');
    expect(await permStore.listStandingGrants()).toHaveLength(1);

    const execOk = await executeLocalCommand(
      { command: process.execPath, args: ['-e', 'process.stdout.write("granted")'], cwd: dir },
      { permissionStore: permStore },
    );
    expect(execOk.stdout).toBe('granted');

    // Clear approvals revokes standing grants immediately
    const cleared = await permStore.clearApprovals();
    expect(cleared.clearedGrants).toBe(1);
    expect(await permStore.listStandingGrants()).toHaveLength(0);
    await expect(
      executeLocalCommand(
        { command: process.execPath, args: ['-e', 'process.stdout.write("nope")'], cwd: dir },
        { permissionStore: permStore },
      ),
    ).rejects.toBeInstanceOf(LocalToolDeniedError);

    // `never` hard-blocks exec.run AND CUA actions (only read-only meta cua_displays/cua_permissions allowed)
    await permStore.setPermission('never');
    await expect(driver.executeCommand('cua_screenshot', {})).rejects.toThrow(/permission=never/i);
    await expect(driver.executeCommand('cua_click', { x: 50, y: 50 })).rejects.toThrow(/permission=never/i);
    await expect(
      executeLocalCommand(
        { command: process.execPath, args: ['-e', 'process.stdout.write("no")'], cwd: dir },
        { permissionStore: permStore },
      ),
    ).rejects.toThrow(/permission=never/i);
    expect((await driver.executeCommand('cua_displays', {})).ok).toBe(true);

    // `always` allows normal actions while STILL enforcing SensitivePathError & BLOCKED_HOTKEY_COMBOS!
    await permStore.setPermission('always');
    expect((await driver.executeCommand('cua_click', { x: 50, y: 50 })).ok).toBe(true);
    await expect(driver.executeCommand('cua_hotkey', { keys: ['Cmd', 'Q'] })).rejects.toThrow(
      /blocked dangerous hotkey/i,
    );
    await expect(
      executeLocalCommand(
        { command: process.execPath, args: ['-e', 'console.log(1)', `${os.homedir()}/.ssh/id_rsa`], cwd: dir },
        { permissionStore: permStore },
      ),
    ).rejects.toBeInstanceOf(SensitivePathError);

    // Verify all 4 files persisted on disk under <userData>/local-exec/
    for (const file of ['settings.json', 'approvals.json', 'retirements.json', 'standing-grants.json']) {
      const stat = await fs.stat(path.join(localExecDir, file));
      expect(stat.isFile()).toBe(true);
    }
  });
});

describe('R7 Desktop Native Parity — Runtime Prefs, Updater, IPC Abort & 4-Category Diagnostics', () => {
  it('persists spellCheckEnabled & hardwareAccelerationEnabled and flags restartRequired', async () => {
    const dir = await makeTmp('rokbot-r7-prefs-');
    const file = path.join(dir, 'desktop-settings.json');
    const store = new DesktopRuntimeSettingsStore(file);

    expect(store.get()).toEqual({
      spellCheckEnabled: true,
      hardwareAccelerationEnabled: true,
      cuaIndicatorEnabled: true,
      restartRequired: false,
    });

    const p1 = await store.setSpellCheckEnabled(false);
    expect(p1.spellCheckEnabled).toBe(false);
    expect(p1.restartRequired).toBe(false);

    const p2 = await store.setHardwareAccelerationEnabled(false);
    expect(p2.hardwareAccelerationEnabled).toBe(false);
    expect(p2.restartRequired).toBe(true);

    const syncRead = readRuntimePreferencesSync(file);
    expect(syncRead).toEqual({
      spellCheckEnabled: false,
      hardwareAccelerationEnabled: false,
      cuaIndicatorEnabled: true,
    });
  });

  it('supports updater tracks (stable | beta), autoUpdateWhenIdle, and staged lifecycle', async () => {
    const dir = await makeTmp('rokbot-r7-upd-');
    const store = new CredentialStore({
      filePath: path.join(dir, 'accounts.json'),
      cipher: makePlainCipher(),
      allowUnencryptedFallback: true,
    });
    const hostBridge = new HostBridge({ store, platform: 'darwin', clientDeviceId: 'cli-1' });

    const seenUrls: string[] = [];
    let relaunched = 0;
    const updater = new UpdaterController({
      prefsFilePath: path.join(dir, 'updater-prefs.json'),
      currentVersion: '0.1.0',
      platform: 'darwin',
      hostBridge,
      manifestUrl: 'https://updates.rokbot.dev/mac.json',
      fetchImpl: async (input) => {
        seenUrls.push(String(input));
        return new Response(
          JSON.stringify({ version: '0.2.0-beta.1', notes: 'Beta build', downloadUrl: 'https://updates.rokbot.dev/RokBot.dmg' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
      onOpenDownload: async () => {},
      onRelaunch: () => {
        relaunched += 1;
      },
    });

    await updater.setPreferences({ track: 'beta', autoUpdateWhenIdle: true });
    const info = await updater.checkForUpdates();
    expect(info.available).toBe(true);
    expect(info.track).toBe('beta');
    expect(info.status).toBe('available');
    expect(seenUrls[0]).toContain('track=beta');

    await updater.installUpdate();
    expect(updater.getState().status).toBe('downloaded');
    expect(await updater.onAppIdle()).toBe(true);
    expect(relaunched).toBe(1);
  });

  it('aborts in-flight requests by requestId and returns 4-category Network Diagnostics', async () => {
    const dir = await makeTmp('rokbot-r7-net-');
    const store = new CredentialStore({
      filePath: path.join(dir, 'accounts.json'),
      cipher: makePlainCipher(),
      allowUnencryptedFallback: true,
    });
    await store.upsertAccount({
      gatewayUrl: 'http://127.0.0.1:18990',
      deviceId: 'dev-1',
      clientDeviceId: 'cli-1',
      token: 'T'.repeat(43),
      label: 'Local',
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/slow')) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Aborted by client')), { once: true });
        });
      }
      if (url.includes('/local/speedtest/ping')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/events')) {
        return new Response('', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.includes('/local/voice/status')) {
        return new Response(JSON.stringify({ ok: true, available: true, configured: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/local/voice/session')) {
        return new Response(
          JSON.stringify({ websocketUrl: 'ws://127.0.0.1:18990/local/voice/ws', clientSecret: 'S'.repeat(43) }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: mockFetch,
    });

    const reqPromise = bridge.request({ requestId: 'req-abort-1', method: 'GET', path: '/slow', timeoutMs: 10_000 });
    await new Promise((r) => setTimeout(r, 10));
    expect(bridge.abortRequest('req-abort-1')).toBe(true);
    expect(bridge.abortRequest('req-abort-1')).toBe(false);
    await expect(reqPromise).rejects.toThrow(/abort/i);

    const diag = await bridge.runNetworkDiagnostics();
    expect(diag.ok).toBe(true);
    expect(diag.categories.api.ok).toBe(true);
    expect(diag.categories.sse.ok).toBe(true);
    expect(diag.categories.voiceWs.ok).toBe(true);
    expect(diag.categories.latency.ok).toBe(true);
    expect(diag.categories.latency.samplesMs).toHaveLength(3);
  });
});
