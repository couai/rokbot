import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_TRIGGERS,
  MAX_TRIGGERS_PER_USER,
  PluginTriggerEngine,
} from '../src/plugins/triggers.js';
import { HostDatabase } from '../src/storage/db.js';

describe('PluginTriggerEngine active quota and cleanup', () => {
  let db: HostDatabase;
  let nowMs: number;
  let engine: PluginTriggerEngine;

  beforeEach(() => {
    db = new HostDatabase(fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-trigger-quota-')));
    nowMs = 1_750_000_000_000;
    engine = new PluginTriggerEngine(db, {
      now: () => nowMs,
      wakeBot: async () => ({ ok: true }),
    });
    engine.registerPluginMeta('agy-remote', {
      builtin: true,
      events: ['task_done', 'waiting_for_user'],
      permissions: { botWake: true, notifications: true },
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(db.dataDir, { recursive: true, force: true });
  });

  function seedAgent(userId: string, agentId: string): void {
    if (!db.getUserById(userId)) {
      db.insertUser({
        id: userId,
        username: userId,
        displayName: userId,
        role: 'member',
        passwordHash: 'test-hash',
        avatarDataUrl: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });
    }
    db.insertAgent({
      id: agentId,
      ownerUserId: userId,
      name: `Bot ${agentId}`,
      title: `Bot ${agentId}`,
      description: '',
      instructions: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'blue',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: nowMs,
      lastActivityAtMs: nowMs,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
  }

  it('counts active triggers and enforces MAX_TRIGGERS_PER_USER while allowing in-place updates', () => {
    const userId = 'user-active';
    seedAgent(userId, 'bot-1');

    let firstId = '';
    for (let i = 0; i < MAX_TRIGGERS_PER_USER; i++) {
      const created = engine.createTrigger(
        {
          name: `Active ${i}`,
          pluginId: 'agy-remote',
          events: ['task_done'],
          action: 'wake',
          agentId: 'bot-1',
          conversationId: `conv-${i}`,
          oneShot: i % 2 === 0,
          ttlMs: i % 3 === 0 ? 60_000 : undefined,
        },
        { userId, role: 'member' },
      );
      if (i === 0) firstId = created.id;
    }

    expect(() =>
      engine.createTrigger(
        {
          name: 'Overflow 51',
          pluginId: 'agy-remote',
          events: ['task_done'],
          action: 'wake',
          agentId: 'bot-1',
          conversationId: 'conv-overflow',
          oneShot: true,
        },
        { userId, role: 'member' },
      ),
    ).toThrow(`Maximum trigger count per user (${MAX_TRIGGERS_PER_USER}) reached`);

    // Updating an existing active trigger at quota still succeeds
    const updated = engine.createTrigger(
      {
        id: firstId,
        name: 'Updated Active 0',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: 'bot-1',
        conversationId: 'conv-0',
      },
      { userId, role: 'member' },
    );
    expect(updated.name).toBe('Updated Active 0');
    expect(engine.listTriggers({ userId })).toHaveLength(MAX_TRIGGERS_PER_USER);
  });

  it('excludes and cleans up expired triggers on createTrigger without firing them or losing history', async () => {
    const userId = 'user-expired';
    seedAgent(userId, 'bot-exp');
    const woken: string[] = [];
    engine.setWakeBot(async (_agentId, _uid, prompt) => {
      woken.push(prompt);
      return { ok: true };
    });

    // Seed one fired trigger so history is populated
    const firedFirst = engine.createTrigger(
      {
        name: 'Seed history',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: 'bot-exp',
        conversationId: 'conv-hist',
        oneShot: true,
        cooldownMs: 0,
      },
      { userId, role: 'member' },
    );
    await engine.handleEvent({
      pluginId: 'agy-remote',
      event: 'task_done',
      ownerUserId: userId,
      data: { conversationId: 'conv-hist', summary: 'historical run' },
    });
    expect(woken).toHaveLength(1);
    expect(engine.getHistory({ userId }).some((h) => h.triggerId === firedFirst.id)).toBe(true);

    // Fill quota with 50 triggers that expire in 10s
    for (let i = 0; i < MAX_TRIGGERS_PER_USER; i++) {
      engine.createTrigger(
        {
          name: `Expiring ${i}`,
          pluginId: 'agy-remote',
          events: ['task_done'],
          action: 'wake',
          agentId: 'bot-exp',
          conversationId: `conv-exp-${i}`,
          ttlMs: 10_000,
        },
        { userId, role: 'member' },
      );
    }
    expect(engine.listEnabledTriggers('agy-remote')).toHaveLength(MAX_TRIGGERS_PER_USER);

    // Advance past expiration
    nowMs += 10_000;
    expect(engine.listEnabledTriggers('agy-remote')).toHaveLength(0);

    // Expired triggers must NOT fire
    const evtRes = await engine.handleEvent({
      pluginId: 'agy-remote',
      event: 'task_done',
      ownerUserId: userId,
      data: { conversationId: 'conv-exp-0', summary: 'too late' },
    });
    expect(evtRes.fired).toEqual([]);
    expect(woken).toHaveLength(1);

    // Creating a new trigger succeeds, cleans up expired ones, and keeps history
    const fresh = engine.createTrigger(
      {
        name: 'Fresh after expiry',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: 'bot-exp',
        conversationId: 'conv-fresh',
        oneShot: true,
      },
      { userId, role: 'member' },
    );
    expect(fresh.name).toBe('Fresh after expiry');
    expect(engine.listTriggers({ userId }).map((t) => t.id)).toEqual([fresh.id]);
    expect(engine.getHistory({ userId }).some((h) => h.triggerId === firedFirst.id)).toBe(true);
  });

  it('excludes and cleans up fired oneShot triggers while keeping failed oneShot triggers counted', async () => {
    const userId = 'user-oneshot';
    seedAgent(userId, 'bot-os');

    // Create 50 oneShot notifyOnDone-style triggers first, then fire all 50
    for (let i = 0; i < MAX_TRIGGERS_PER_USER; i++) {
      engine.createTrigger(
        {
          name: `完成提醒 · Task ${i}`,
          pluginId: 'agy-remote',
          events: ['task_done'],
          action: 'wake',
          agentId: 'bot-os',
          conversationId: `conv-os-${i}`,
          oneShot: true,
          cooldownMs: 0,
        },
        { userId, role: 'member' },
      );
    }
    for (let i = 0; i < MAX_TRIGGERS_PER_USER; i++) {
      const res = await engine.handleEvent({
        pluginId: 'agy-remote',
        event: 'task_done',
        ownerUserId: userId,
        data: { conversationId: `conv-os-${i}`, summary: `Done ${i}` },
      });
      expect(res.fired).toHaveLength(1);
      expect(res.fired?.[0]?.ok).toBe(true);
    }

    // All 50 are disabled after firing, and history has all 50 entries
    expect(engine.listTriggers({ userId })).toHaveLength(MAX_TRIGGERS_PER_USER);
    expect(engine.listTriggers({ userId }).every((t) => !t.enabled && t.firedCount === 1)).toBe(true);
    expect(engine.getHistory({ userId, limit: 100 })).toHaveLength(MAX_TRIGGERS_PER_USER);

    // 51st notifyOnDone trigger must succeed and prune completed oneShot triggers without losing history
    const nextTrigger = engine.createTrigger(
      {
        name: '完成提醒 · Task 50',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: 'bot-os',
        conversationId: 'conv-os-50',
        oneShot: true,
      },
      { userId, role: 'member' },
    );
    expect(engine.listTriggers({ userId }).map((t) => t.id)).toEqual([nextTrigger.id]);
    expect(engine.getHistory({ userId, limit: 100 })).toHaveLength(MAX_TRIGGERS_PER_USER);

    // A oneShot trigger whose wake failed (ok=false) remains enabled and still counts as active
    engine.setWakeBot(async () => ({ ok: false, reason: 'temporary_busy' }));
    await engine.handleEvent({
      pluginId: 'agy-remote',
      event: 'task_done',
      ownerUserId: userId,
      data: { conversationId: 'conv-os-50', summary: 'Done 50' },
    });
    const afterFailed = engine.listTriggers({ userId });
    expect(afterFailed).toHaveLength(1);
    expect(afterFailed[0]?.enabled).toBe(true);
    expect(afterFailed[0]?.firedCount).toBe(1);

    // Creating another trigger does NOT prune the failed-retry oneShot trigger
    engine.createTrigger(
      {
        name: '完成提醒 · Task 51',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'wake',
        agentId: 'bot-os',
        conversationId: 'conv-os-51',
        oneShot: true,
      },
      { userId, role: 'member' },
    );
    expect(engine.listTriggers({ userId })).toHaveLength(2);
  });

  it('filters expired and completed triggers for global MAX_TRIGGERS (500) and still blocks 501 active triggers', async () => {
    const usersCount = MAX_TRIGGERS / MAX_TRIGGERS_PER_USER; // 10 users * 50 = 500
    for (let u = 0; u < usersCount; u++) {
      const uid = `u-${u}`;
      for (let i = 0; i < MAX_TRIGGERS_PER_USER; i++) {
        engine.createTrigger(
          {
            name: `Trigger ${u}-${i}`,
            pluginId: 'agy-remote',
            events: ['task_done'],
            action: 'notify',
            conversationId: `conv-${u}-${i}`,
            oneShot: true,
            // First user's triggers expire in 5s; all others remain active
            expiresAt: u === 0 ? nowMs + 5_000 : undefined,
          },
          { userId: uid, role: 'member' },
        );
      }
    }

    // With 500 active triggers, user-10 cannot create a 501st trigger
    expect(() =>
      engine.createTrigger(
        {
          name: 'Global overflow',
          pluginId: 'agy-remote',
          events: ['task_done'],
          action: 'notify',
        },
        { userId: 'u-10', role: 'member' },
      ),
    ).toThrow(`Maximum trigger count (${MAX_TRIGGERS}) reached`);

    // Once user-0's 50 triggers expire, user-10 can create new triggers
    nowMs += 5_000;
    const created = engine.createTrigger(
      {
        name: 'Allowed after global expiry cleanup',
        pluginId: 'agy-remote',
        events: ['task_done'],
        action: 'notify',
      },
      { userId: 'u-10', role: 'member' },
    );
    expect(created.name).toBe('Allowed after global expiry cleanup');
    expect(engine.listTriggers({ userId: 'u-0' })).toHaveLength(0);
    expect(engine.listTriggers()).toHaveLength(MAX_TRIGGERS - MAX_TRIGGERS_PER_USER + 1);
  });
});
