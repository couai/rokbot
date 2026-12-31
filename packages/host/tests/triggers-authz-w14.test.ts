import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { PluginTriggerEngine } from '../src/plugins/triggers.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => void> = [];

function makeTestEnv(prefix = 'rokbot-w14-trg-authz-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new HostDatabase(dir);
  const bus = new EventBus(db);
  const now = Date.now();

  db.insertUser({
    id: 'u-admin',
    username: 'admin-user',
    displayName: 'Admin User',
    role: 'admin',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  db.insertUser({
    id: 'u-member',
    username: 'member-user',
    displayName: 'Member User',
    role: 'member',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });

  const insertBot = (id: string, ownerUserId: string, name: string) => {
    db.insertAgent({
      id,
      ownerUserId,
      name,
      title: name,
      description: '',
      instructions: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'blue',
      avatarStyle: 'orb',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    });
  };

  insertBot('bot-admin', 'u-admin', 'Admin Bot');
  insertBot('bot-member', 'u-member', 'Member Bot');

  const engine = new PluginTriggerEngine(db, { bus });
  engine.registerPluginMeta('test-plg', {
    id: 'test-plg',
    builtin: true,
    permissions: { botWake: true, notifications: true },
  });

  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { db, bus, engine };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe('PluginTriggerEngine handleEvent authorization (w14)', () => {
  it('blocks non-admin trigger.register and watch_request from targeting another user bot by agentId or agentName', async () => {
    const { engine } = makeTestEnv();

    await expect(
      engine.handleEvent({
        pluginId: 'test-plg',
        event: 'trigger.register',
        ownerUserId: 'u-member',
        data: { agentId: 'bot-admin', event: 'done' },
      }),
    ).rejects.toThrow(/Access denied to target bot: bot-admin/);

    await expect(
      engine.handleEvent({
        pluginId: 'test-plg',
        event: 'watch_request',
        ownerUserId: 'u-member',
        data: { agentId: 'bot-admin', conversationId: 'conv-1' },
      }),
    ).rejects.toThrow(/Access denied to target bot: bot-admin/);

    await expect(
      engine.handleEvent({
        pluginId: 'test-plg',
        event: 'trigger.register',
        ownerUserId: 'u-member',
        data: { agentName: 'Admin Bot', event: 'done' },
      }),
    ).rejects.toThrow(/Bot not found matching "Admin Bot"/);

    await expect(
      engine.handleEvent({
        pluginId: 'test-plg',
        event: 'watch_request',
        ownerUserId: 'u-member',
        data: { agentName: 'Admin Bot', conversationId: 'conv-2' },
      }),
    ).rejects.toThrow(/Bot not found matching "Admin Bot"/);

    expect(engine.listTriggers({ userId: 'u-member', role: 'member' })).toHaveLength(0);
    expect(engine.listTriggers({ userId: 'u-admin', role: 'admin' })).toHaveLength(0);
  });

  it('allows owner (member) and admin to register triggers for their own bots via trigger.register and watch_request', async () => {
    const { engine } = makeTestEnv();

    const memberReg = await engine.handleEvent({
      pluginId: 'test-plg',
      event: 'trigger.register',
      ownerUserId: 'u-member',
      data: { agentId: 'bot-member', event: 'done' },
    });
    expect(memberReg.ok).toBe(true);
    expect(memberReg.registeredTrigger?.ownerUserId).toBe('u-member');
    expect(memberReg.registeredTrigger?.agentId).toBe('bot-member');

    const memberWatch = await engine.handleEvent({
      pluginId: 'test-plg',
      event: 'watch_request',
      ownerUserId: 'u-member',
      data: { agentName: 'Member Bot', conversationId: 'conv-member' },
    });
    expect(memberWatch.ok).toBe(true);
    expect(memberWatch.registeredTrigger?.ownerUserId).toBe('u-member');
    expect(memberWatch.registeredTrigger?.agentId).toBe('bot-member');
    expect(memberWatch.registeredTrigger?.events).toEqual(['task_done', 'waiting_for_user']);

    const adminReg = await engine.handleEvent({
      pluginId: 'test-plg',
      event: 'trigger.register',
      ownerUserId: 'u-admin',
      data: { agentId: 'bot-admin', event: 'done' },
    });
    expect(adminReg.ok).toBe(true);
    expect(adminReg.registeredTrigger?.ownerUserId).toBe('u-admin');
    expect(adminReg.registeredTrigger?.agentId).toBe('bot-admin');
  });

  it('looks up actual ownerUserId role instead of hardcoding admin (even when bot listing grants cross-user access to admin)', async () => {
    const { db, engine } = makeTestEnv();
    const listSpy = vi.spyOn(db, 'listAgentRecordsForUser').mockImplementation((userId, role) => {
      if (role === 'admin') {
        return [...db.listOwnedAgentRecords('u-admin'), ...db.listOwnedAgentRecords('u-member')];
      }
      return db.listOwnedAgentRecords(userId);
    });

    // Member cannot escalate to admin role to bind another user's bot
    await expect(
      engine.handleEvent({
        pluginId: 'test-plg',
        event: 'trigger.register',
        ownerUserId: 'u-member',
        data: { agentId: 'bot-admin' },
      }),
    ).rejects.toThrow(/Access denied to target bot: bot-admin/);
    expect(listSpy).toHaveBeenLastCalledWith('u-member', 'member');

    await expect(
      engine.handleEvent({
        pluginId: 'test-plg',
        event: 'watch_request',
        ownerUserId: 'u-member',
        data: { agentId: 'bot-admin' },
      }),
    ).rejects.toThrow(/Access denied to target bot: bot-admin/);
    expect(listSpy).toHaveBeenLastCalledWith('u-member', 'member');

    // Unknown ownerUserId defaults to 'member' rather than 'admin'
    await expect(
      engine.handleEvent({
        pluginId: 'test-plg',
        event: 'trigger.register',
        ownerUserId: 'u-unknown',
        data: { agentId: 'bot-admin' },
      }),
    ).rejects.toThrow(/Access denied to target bot: bot-admin/);
    expect(listSpy).toHaveBeenLastCalledWith('u-unknown', 'member');

    // Admin retains admin role when registering
    const adminWatch = await engine.handleEvent({
      pluginId: 'test-plg',
      event: 'watch_request',
      ownerUserId: 'u-admin',
      data: { agentId: 'bot-member' },
    });
    expect(adminWatch.ok).toBe(true);
    expect(adminWatch.registeredTrigger?.agentId).toBe('bot-member');
    expect(listSpy).toHaveBeenLastCalledWith('u-admin', 'admin');
  });
});
