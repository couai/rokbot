import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  extractAgentIdFromNotificationPayload,
  NotificationDecider,
  NotificationPreferencesStore,
  playSoundNative,
  type SpawnLike,
} from '../src/main/notifications.js';
import { IPC_ARG_SCHEMAS } from '../src/main/ipc-security.js';
import { IPC } from '../src/shared/ipc-channels.js';
import { buildWindowsAutoStartRegArgs, WINDOWS_RUN_KEY, WINDOWS_RUN_VALUE } from '../src/main/desktop-settings.js';

describe('R49 Notification Click Routing & Custom Sound', () => {
  it('extracts agentId from deepLink, nested payloads, and agentSnapshots title match', () => {
    expect(
      extractAgentIdFromNotificationPayload({ deepLink: 'rokbot://agent/bot-42?tab=chat' }),
    ).toBe('bot-42');
    expect(
      extractAgentIdFromNotificationPayload({ notification: { bot_id: 'bot-nested' } }),
    ).toBe('bot-nested');

    const decider = new NotificationDecider({ prefs: { enabled: true, playSound: true } });
    decider.setWindowFocused(false);
    // Prime agentSnapshots via events stream
    decider.evaluateHostEvent('events', {
      channel: 'agents',
      payload: {
        agents: [{ id: 'agent-ikun', name: 'ikun 总管', isRunning: false }],
      },
    });

    const decisions = decider.evaluateHostEvent('notifications', {
      event: 'notification',
      payload: {
        id: 'n-1',
        title: 'ikun 总管',
        body: '已完成整理',
      },
    });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.agentId).toBe('agent-ikun');

    const deepLinkDecisions = decider.evaluateHostEvent('notifications', {
      event: 'notification',
      payload: {
        id: 'n-2',
        deepLink: '/agent/bot-99',
        title: 'Other',
        body: 'hi',
      },
    });
    expect(deepLinkDecisions).toHaveLength(1);
    expect(deepLinkDecisions[0]?.agentId).toBe('bot-99');
  });

  it('persists and cleanly clears custom notification sound preferences', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-r49-prefs-'));
    try {
      const store = new NotificationPreferencesStore(path.join(dir, 'notify.json'));
      const saved = await store.update({
        sound: 'custom',
        customSoundPath: path.join(dir, 'custom-alert.mp3'),
        customSoundName: 'ding.mp3',
      });
      expect(saved.sound).toBe('custom');
      expect(saved.customSoundName).toBe('ding.mp3');

      const reloaded = new NotificationPreferencesStore(path.join(dir, 'notify.json'));
      const loaded = await reloaded.load();
      expect(loaded.sound).toBe('custom');
      expect(loaded.customSoundName).toBe('ding.mp3');

      const cleared = await reloaded.update({
        sound: 'ping-1-open-blip',
        customSoundPath: null,
        customSoundName: null,
      });
      expect(cleared.sound).toBe('ping-1-open-blip');
      expect('customSoundPath' in cleared).toBe(false);
      expect('customSoundName' in cleared).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('dispatches custom audio natively on darwin and defers non-WAV custom audio to renderer on win32', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-r49-sound-'));
    try {
      const mp3File = path.join(dir, 'custom-alert.mp3');
      const wavFile = path.join(dir, 'custom-alert.wav');
      await fs.writeFile(mp3File, Buffer.from('ID3....'));
      await fs.writeFile(wavFile, Buffer.from('RIFF....WAVE'));

      const spawned: Array<{ cmd: string; args: string[] }> = [];
      const fakeSpawn = ((cmd: string, args: string[]) => {
        spawned.push({ cmd, args });
        const child = new EventEmitter() as EventEmitter & { unref: () => void };
        child.unref = () => {};
        queueMicrotask(() => child.emit('spawn'));
        return child;
      }) as unknown as SpawnLike;

      const macOk = await playSoundNative(dir, 'custom', 'darwin', fakeSpawn, mp3File);
      expect(macOk).toBe(true);
      expect(spawned[0]?.cmd).toBe('afplay');
      expect(spawned[0]?.args[0]).toBe(mp3File);

      // Windows PowerShell SoundPlayer only supports WAV -> returns false for MP3 so renderer <audio> plays it.
      const winMp3 = await playSoundNative(dir, 'custom', 'win32', fakeSpawn, mp3File);
      expect(winMp3).toBe(false);

      const winWav = await playSoundNative(dir, 'custom', 'win32', fakeSpawn, wavFile);
      expect(winWav).toBe(true);
      expect(spawned[1]?.cmd).toBe('powershell');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('suppresses historical replayed notifications, read notifications, and initial bulk needs-input snapshots', () => {
    const now = 1_700_000_100_000;
    const decider = new NotificationDecider({
      prefs: { enabled: true, playSound: true },
      nowFn: () => now,
    });
    decider.setWindowFocused(false);
    decider.markStreamConnected();

    // Initial bulk roster snapshot must NOT fire needs-input alerts for pre-existing agents
    const initialSnap = decider.evaluateHostEvent('events', {
      channel: 'agents',
      payload: {
        agents: [
          { id: 'bot-a', name: 'Bot A', isRunning: false, awaitingUserResponse: true },
        ],
      },
    });
    expect(initialSnap).toHaveLength(0);

    // Subsequent transition into awaitingUserResponse SHOULD notify
    const subsequentSnap = decider.evaluateHostEvent('events', {
      channel: 'agents',
      payload: {
        agents: [
          { id: 'bot-a', name: 'Bot A', isRunning: false, awaitingUserResponse: true },
          { id: 'bot-b', name: 'Bot B', isRunning: false, awaitingUserResponse: true },
        ],
      },
    });
    expect(subsequentSnap).toHaveLength(1);
    expect(subsequentSnap[0]?.agentId).toBe('bot-b');
    expect(subsequentSnap[0]?.kind).toBe('needs-input');

    // Historical notification (older than bootedAtMs - 15s) must be suppressed
    expect(
      decider.evaluateHostEvent('notifications', {
        event: 'notification',
        payload: { id: 'old-1', title: 'Old', body: 'Stale', createdAtMs: now - 60_000 },
      }),
    ).toHaveLength(0);

    // Already-read notification must be suppressed
    expect(
      decider.evaluateHostEvent('notifications', {
        event: 'notification',
        payload: { id: 'read-1', title: 'Read', body: 'Done', read: true, createdAtMs: now },
      }),
    ).toHaveLength(0);

    // Fresh unread notification MUST fire
    const fresh = decider.evaluateHostEvent('notifications', {
      event: 'notification',
      payload: { id: 'fresh-1', title: 'Bot A', body: 'New reply', createdAtMs: now },
    });
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.title).toBe('Bot A');
  });

  it('accepts force: true in IPC_ARG_SCHEMAS[IPC.NOTIFY_SHOW]', () => {
    const parsed = IPC_ARG_SCHEMAS[IPC.NOTIFY_SHOW].safeParse({
      title: 'RokBot Test',
      body: 'Hello',
      sound: 'ping-1-open-blip',
      force: true,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.force).toBe(true);
    }
  });

  it('suppresses active-chat alerts by viewingAgentName and honors live isWindowFocusedFn', () => {
    let winFocused = true;
    const decider = new NotificationDecider({
      prefs: { enabled: true, playSound: true },
      isWindowFocusedFn: () => winFocused,
    });
    decider.registerAgentNames([{ id: 'bot-gen', name: '通用 bot' }]);
    decider.setViewingAgent('bot-gen');

    // Payload omits agentId but title matches viewingAgentName -> MUST be suppressed while focused
    expect(
      decider.evaluateHostEvent('notifications', {
        event: 'notification',
        payload: { id: 'n-sup-1', title: '通用 bot', body: '搞定' },
      }),
    ).toHaveLength(0);

    // Same prefix with separator -> still suppressed
    expect(
      decider.evaluateHostEvent('notifications', {
        event: 'notification',
        payload: { id: 'n-sup-2', title: '通用 bot · 回复', body: '完成' },
      }),
    ).toHaveLength(0);

    // When window loses focus, alert SHOULD fire
    winFocused = false;
    const unfocused = decider.evaluateHostEvent('notifications', {
      event: 'notification',
      payload: { id: 'n-fire-1', title: '通用 bot', body: '新消息' },
    });
    expect(unfocused).toHaveLength(1);
    expect(unfocused[0]?.agentId).toBe('bot-gen');
  });

  it('builds consistent Windows Run registry args for enable and disable', () => {
    const add = buildWindowsAutoStartRegArgs(true, 'D:\\software\\rokbot\\RokBot.exe');
    expect(add.action).toBe('add');
    expect(add.args).toEqual([
      'add',
      WINDOWS_RUN_KEY,
      '/v',
      WINDOWS_RUN_VALUE,
      '/t',
      'REG_SZ',
      '/d',
      '"D:\\software\\rokbot\\RokBot.exe"',
      '/f',
    ]);

    const del = buildWindowsAutoStartRegArgs(false, 'D:\\software\\rokbot\\RokBot.exe');
    expect(del.action).toBe('delete');
    expect(del.args).toEqual(['delete', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE, '/f']);
  });

  it('suppresses unfocused agent-done alert when a run finishes with unchanged lastMessageId/lastMessageAt', () => {
    const decider = new NotificationDecider({
      prefs: { enabled: true, playSound: true, sound: 'ping-1-open-blip', frequency: 'every-reply' },
    });
    decider.setWindowFocused(false);

    // Initial running snapshot carries previous historical reply metadata.
    const whileRunning = decider.evaluateHostEvent('events', {
      channel: 'agent-upserted',
      payload: {
        agent: {
          id: 'bot-xhs',
          name: '小红书监控',
          isRunning: true,
          hasUnread: false,
          lastMessageId: 'msg-old',
          lastMessageAt: 1000,
          lastMessagePreview: '已记下，保持静默。',
          lastMessagePreviewSource: 'assistant',
        },
      },
    });
    expect(whileRunning).toEqual([]);

    // Silent run finishes: same lastMessageId/lastMessageAt, still read -> MUST NOT alert.
    const afterSilent = decider.evaluateHostEvent('events', {
      channel: 'agent-upserted',
      payload: {
        agent: {
          id: 'bot-xhs',
          name: '小红书监控',
          isRunning: false,
          hasUnread: false,
          lastMessageId: 'msg-old',
          lastMessageAt: 1000,
          lastMessagePreview: '已记下，保持静默。',
          lastMessagePreviewSource: 'assistant',
          lastActivityAt: 2000,
          lastViewedAt: 2000,
        },
      },
    });
    expect(afterSilent).toEqual([]);

    // Real run starts and emits a brand-new message -> MUST alert.
    expect(
      decider.evaluateHostEvent('events', {
        channel: 'agent-upserted',
        payload: {
          agent: {
            id: 'bot-xhs',
            name: '小红书监控',
            isRunning: true,
            hasUnread: false,
            lastMessageId: 'msg-old',
            lastMessageAt: 1000,
            lastMessagePreview: '已记下，保持静默。',
            lastMessagePreviewSource: 'assistant',
          },
        },
      }),
    ).toEqual([]);

    const afterNewMsg = decider.evaluateHostEvent('events', {
      channel: 'agent-upserted',
      payload: {
        agent: {
          id: 'bot-xhs',
          name: '小红书监控',
          isRunning: false,
          hasUnread: true,
          lastMessageId: 'msg-new',
          lastMessageAt: 5000,
          lastMessagePreview: '发现新动态',
          lastMessagePreviewSource: 'assistant',
          lastActivityAt: 5000,
          lastViewedAt: 2000,
        },
      },
    });
    expect(afterNewMsg).toHaveLength(1);
    expect(afterNewMsg[0]?.kind).toBe('agent-done');
    expect(afterNewMsg[0]?.body).toBe('发现新动态');
  });
});
