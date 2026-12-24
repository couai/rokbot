import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Round 4: reactions, feedback, organic defaults, notifications', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;

  const call = async (method: string, body: unknown = {}, tk = token) => {
    const r = await fetch(`${server.url}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tk}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };
  const http = async (m: string, p: string, body?: unknown, tk = token) => {
    const r = await fetch(`${server.url}${p}`, {
      method: m,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tk}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r4-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    token = server.auth.pair(
      { deviceName: 'T', platform: 'desktop', clientDeviceId: 'r4-admin', password: 'password123' },
      server.url,
    ).token;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function seedEntry() {
    const created = await call('createAgent', { name: 'Reactor' });
    const agentId = created.body.agent.id as string;
    const entry = server.db.appendTranscriptEntry(agentId, {
      kind: 'send-message',
      id: 'e1',
      timestampMs: Date.now(),
      message: { type: 'text', content: 'hello' },
    } as never);
    return { agentId, entryId: String(entry.id) };
  }

  it('reactToMessage toggles, dedupes, persists and broadcasts SSE transcript updates', async () => {
    const { agentId, entryId } = await seedEntry();
    const spy = vi.spyOn(server.bus, 'publish');

    const r1 = await call('reactToMessage', { agentId, entryId, emoji: '👍' });
    expect(r1.status).toBe(200);
    expect(r1.body.ok).toBe(true);
    expect(r1.body.reacted).toBe(true);
    expect(Object.keys(r1.body.reactions)).toEqual(['👍']);
    expect(r1.body.reactions['👍']).toHaveLength(1);
    const persisted = server.db.getTranscriptEntry(agentId, entryId) as { reactions?: Record<string, string[]> };
    expect(persisted.reactions?.['👍']).toHaveLength(1);

    const ev = spy.mock.calls.find((c) => c[0] === 'transcript');
    expect(ev).toBeTruthy();
    expect((ev![1] as any).type).toBe('updated');
    expect((ev![1] as any).activeAgentId).toBe(agentId);
    expect((ev![1] as any).entry.reactions['👍']).toHaveLength(1);
    expect((ev![2] as any).agentId).toBe(agentId);

    // add is idempotent
    const add = await call('reactToMessage', { id: agentId, messageId: entryId, emoji: '👍', action: 'add' });
    expect(add.body.reacted).toBe(true);
    expect(add.body.reactions['👍']).toHaveLength(1);

    // toggle removes + deletes empty key
    const r2 = await call('reactToMessage', { agentId, entryId, emoji: '👍' });
    expect(r2.body.reacted).toBe(false);
    expect(r2.body.reactions).toEqual({});

    // remove on absent is a no-op
    const rm = await call('reactToMessage', { agentId, entryId, emoji: '❤️', action: 'remove' });
    expect(rm.body.reacted).toBe(false);

    const missing = await call('reactToMessage', { agentId, entryId: 'nope', emoji: '👍' });
    expect(missing.status).toBe(404);
  });

  it('voteFeedback persists, toggles same vote to null and broadcasts', async () => {
    const { agentId, entryId } = await seedEntry();
    const spy = vi.spyOn(server.bus, 'publish');
    const up = await call('voteFeedback', { agentId, entryId, vote: 'up' });
    expect(up.body).toEqual({ ok: true, agentId, entryId, vote: 'up' });
    expect((server.db.getTranscriptEntry(agentId, entryId) as any).feedback).toBe('up');
    expect(spy.mock.calls.some((c) => c[0] === 'transcript' && (c[1] as any).type === 'updated')).toBe(true);
    const again = await call('voteFeedback', { agentId, entryId, vote: 'up' });
    expect(again.body.vote).toBeNull();
    const down = await call('voteFeedback', { id: agentId, messageId: entryId, vote: 'down' });
    expect(down.body.vote).toBe('down');
    const bad = await call('voteFeedback', { agentId, entryId, vote: 'sideways' });
    expect(bad.status).toBe(400);
  });

  it('createAgent / createGroup use deterministic organic defaults and honor explicit values', async () => {
    const shapes = ['blob', 'cloud', 'hex', 'heart', 'star', 'tile'];
    const colors = ['#3B82F6', '#8B5CF6', '#EC4899', '#F59E0B', '#10B981', '#06B6D4', '#EF4444'];
    const a = await call('createAgent', { name: 'Atlas' });
    const a2 = await call('createAgent', { name: 'Atlas' });
    expect(shapes).toContain(a.body.agent.avatarShape);
    expect(colors).toContain(a.body.agent.avatarColor);
    expect(a.body.agent.avatarStyle).toBe('orb');
    expect(a2.body.agent.avatarShape).toBe(a.body.agent.avatarShape);
    expect(a2.body.agent.avatarColor).toBe(a.body.agent.avatarColor);

    const seen = new Set<string>();
    for (const n of ['A', 'Bb', 'Ccc', 'Dddd', 'Eeeee', 'Ffffff', 'Gg', 'Hh']) {
      seen.add((await call('createAgent', { name: n })).body.agent.avatarShape);
    }
    expect(seen.size).toBeGreaterThan(1);

    const ex = await call('createAgent', { name: 'Explicit', avatarShape: 'circle', avatarColor: 'red', avatarStyle: 'pixel' });
    expect(ex.body.agent.avatarShape).toBe('circle');
    expect(ex.body.agent.avatarColor).toBe('red');

    const b = await call('createAgent', { name: 'Beta' });
    const g = await call('createGroup', { name: 'Squad', memberAgentIds: [a.body.agent.id, b.body.agent.id] });
    expect(shapes).toContain(g.body.agent.avatarShape);
    expect(colors).toContain(g.body.agent.avatarColor);
    expect(g.body.agent.avatarStyle).toBe('orb');
  });

  it('DELETE /notifications clears only the caller rows; read-all acknowledges', async () => {
    const member = server.auth.createUser({ username: 'alice', password: 'alice-password', role: 'member' });
    const mk = (id: string, userId: string) =>
      server.db.db
        .prepare(
          'INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(id, userId, 'main', 'agent-update', 't', 'b', 'rokbot://x', new Date().toISOString(), Date.now() - 10);
    const adminUserId = (server.db.db.prepare('SELECT id FROM users WHERE username = ?').get('admin') as { id: string }).id;
    mk('n1', adminUserId);
    mk('n2', adminUserId);
    mk('n3', member.id);

    const list = await http('GET', '/notifications');
    expect(list.body).toHaveLength(2);
    expect(list.body[0].read).toBe(false);
    const ra = await http('POST', '/notifications/read-all', {});
    expect(ra.body.ok).toBe(true);
    expect(typeof ra.body.readAtMs).toBe('number');
    expect((await http('GET', '/notifications')).body.every((n: any) => n.read)).toBe(true);

    const del = await http('DELETE', '/notifications');
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true, cleared: 2 });
    expect((await http('GET', '/notifications')).body).toEqual([]);
    expect(server.db.db.prepare('SELECT COUNT(*) AS c FROM notifications').get()).toEqual({ c: 1 });
  });

  it('POST /notifications/test inserts a test notification and returns delivery info', async () => {
    const r = await http('POST', '/notifications/test', {});
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(typeof r.body.notificationId).toBe('string');
    const list = await http('GET', '/notifications');
    expect(list.body.some((n: any) => n.id === r.body.notificationId && n.type === 'test')).toBe(true);
  });

  it('non-admin members can toggle global notifications via setHostSettings', async () => {
    server.auth.createUser({ username: 'bob', password: 'bob-password-1', role: 'member' });
    const mtoken = server.auth.pair(
      { deviceName: 'M', platform: 'desktop', clientDeviceId: 'r4-bob', username: 'bob', password: 'bob-password-1' },
      server.url,
    ).token;
    expect((await call('getHostSettings', {}, mtoken)).body.notifications).toEqual({ isEnabled: true });
    const off = await call('setHostSettings', { notifications: { isEnabled: false } }, mtoken);
    expect(off.status).toBe(200);
    expect(off.body.notifications).toEqual({ isEnabled: false });
    expect((await call('getHostSettings', {}, mtoken)).body.notifications.isEnabled).toBe(false);
    // does not leak to admin
    expect((await call('getHostSettings')).body.notifications.isEnabled).toBe(true);
    const on = await call('setHostSettings', { notifications: { isEnabled: true } }, mtoken);
    expect(on.body.notifications.isEnabled).toBe(true);
  });

  it('local routes: avatar generate, connector accounts, skills CRUD, context compact respond cleanly', async () => {
    const av = await http('POST', '/local/avatar/generate', { prompt: 'a friendly fox' });
    expect(av.status).toBe(200);
    expect(av.body.ok).toBe(true);
    expect(av.body.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    const png = Buffer.from(av.body.imageBase64, 'base64');
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

    const sk = await http('POST', '/local/skills', { name: 'S1', content: 'do it' });
    expect(sk.status).toBe(201);
    const list = await http('GET', '/local/skills');
    expect(list.body.skills.some((s: any) => s.id === sk.body.skill.id)).toBe(true);
    const upd = await http('PUT', `/local/skills/${sk.body.skill.id}`, { name: 'S2', content: 'x' });
    expect(upd.status).toBe(200);
    const del = await http('DELETE', `/local/skills/${sk.body.skill.id}`);
    expect(del.status).toBe(200);

    const cmp = await http('POST', '/local/context/main/compact', {});
    expect(cmp.status).toBe(200);

    const conns = await http('GET', '/local/connectors');
    expect(conns.status).toBe(200);
  });
});
