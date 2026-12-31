import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPluginEngine } from '../src/plugins/engine.js';
import { SCHEDULE_WRITE_OPS } from '../src/plugins/declarative-schedule.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function setupServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-plugin-p2-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
  servers.push(server);
  await server.start(false);
  server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const adminToken = server.auth.login(
    { deviceName: 'Admin', platform: 'desktop', clientDeviceId: 'adm-p2', username: 'admin', password: 'password123' },
    server.url,
  ).token;
  const member = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'password123',
    role: 'member',
  });
  const memberToken = server.auth.login(
    { deviceName: 'Alice', platform: 'desktop', clientDeviceId: 'ali-p2', username: 'alice', password: 'password123' },
    server.url,
  ).token;
  const adminSessionRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'password123' }),
  });
  const adminCookie = (adminSessionRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  const adminUser = server.db.getUserByUsername('admin')!;
  const mainBot = server.db.getAgentRecord('main')!;
  server.db.insertAgent({
    ...mainBot,
    id: 'alice-bot',
    ownerUserId: member.id,
    name: 'AliceBot',
    title: 'Alice Bot',
    description: '',
    isActive: true,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  });
  return {
    server,
    adminUser,
    member,
    adminHeaders: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    memberHeaders: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
    adminCookieHeaders: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
  };
}

describe('Plugin Platform v3 Phase 2: events, webhook routing, plugin schedules, and rokbot-schedule', () => {
  it('enforces declared events on POST /local/plugins/:id/events and routes explicit inbound webhooks', async () => {
    const { server, adminUser, adminHeaders, memberHeaders, adminCookieHeaders } = await setupServer();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    engine.createCustomPlugin({
      manifest: {
        id: 'cal-hook',
        apiVersion: 3,
        name: { zh: 'Calendar Hook', en: 'Calendar Hook' },
        description: { zh: 'Calendar Hook', en: 'Calendar Hook' },
        version: '1.0.0',
        author: 'Test',
        category: 'productivity',
        icon: 'calendar',
        permissions: ['bot:wake', 'notifications'],
        events: ['calendar.updated'],
      },
    });

    server.pluginTriggers.createTrigger(
      {
        name: 'Cal notify',
        pluginId: 'cal-hook',
        events: ['calendar.updated'],
        action: 'notify',
        agentId: 'main',
        titleTemplate: 'Updated: {{title}}',
        cooldownMs: 0,
      },
      { userId: adminUser.id, role: 'admin' },
    );

    // Undeclared event rejected (403 fail-closed)
    const undeclared = await fetch(`${server.url}/local/plugins/cal-hook/events`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ event: 'secret.evil', data: {} }),
    });
    expect(undeclared.status).toBe(403);

    // Member cannot target admin's 'main' agent
    const crossAgent = await fetch(`${server.url}/local/plugins/cal-hook/events`, {
      method: 'POST',
      headers: memberHeaders,
      body: JSON.stringify({ event: 'calendar.updated', agentId: 'main', data: {} }),
    });
    expect([403, 404]).toContain(crossAgent.status);

    // Declared event fires trigger
    const okEvt = await fetch(`${server.url}/local/plugins/cal-hook/events`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ event: 'calendar.updated', agentId: 'main', data: { title: 'Standup' } }),
    });
    expect(okEvt.status).toBe(200);
    const okBody = (await okEvt.json()) as { ok: boolean; fired: Array<{ ok: boolean }> };
    expect(okBody.ok).toBe(true);
    expect(okBody.fired).toHaveLength(1);
    expect(okBody.fired[0]?.ok).toBe(true);

    // Explicit inbound webhook bound to pluginId + pluginEvent
    const badWh = await fetch(`${server.url}/admin/api/webhooks`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({ name: 'Bad', direction: 'inbound', pluginId: 'cal-hook', pluginEvent: 'not.declared' }),
    });
    expect(badWh.status).toBe(400);

    const whRes = (await (
      await fetch(`${server.url}/admin/api/webhooks`, {
        method: 'POST',
        headers: adminCookieHeaders,
        body: JSON.stringify({
          name: 'Cal Sync Webhook',
          direction: 'inbound',
          agentId: 'main',
          pluginId: 'cal-hook',
          pluginEvent: 'calendar.updated',
        }),
      })
    ).json()) as { id: string; secret: string };

    const payload = JSON.stringify({ title: 'Design Review' });
    const sig = 'sha256=' + crypto.createHmac('sha256', whRes.secret).update(payload).digest('hex');
    const hookFire = await fetch(`${server.url}/webhooks/trigger/${whRes.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-signature-256': sig },
      body: payload,
    });
    expect(hookFire.status).toBe(200);
    const hookJson = (await hookFire.json()) as { ok: boolean; pluginId: string; event: string; fired: unknown[] };
    expect(hookJson.pluginId).toBe('cal-hook');
    expect(hookJson.event).toBe('calendar.updated');
    expect(hookJson.fired).toHaveLength(1);
  });

  it('runs zero-code plugins/rokbot-schedule/ end-to-end with default routine hiding, includePlugin=1, one-shot tick, quota, and uninstall cleanup', async () => {
    const { server, adminUser, adminHeaders, adminCookieHeaders } = await setupServer();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    const manifestPath = path.resolve(process.cwd(), '../../plugins/rokbot-schedule/rokbot-plugin.json');
    const manifestJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    engine.createCustomPlugin({ manifest: manifestJson, allowBuiltinOverride: true });

    // Approval defaults: schedule_list is readOnlyHint=true, schedule_create/cancel are mutating (ask)
    expect(engine.findEnabledTool('schedule_list')?.tool.readOnlyHint).toBe(true);
    expect(engine.findEnabledTool('schedule_create')?.tool.readOnlyHint).toBe(false);
    expect(engine.findEnabledTool('schedule_cancel')?.tool.readOnlyHint).toBe(false);
    expect(server.kernel.tools.checkAutoReview('main', adminUser.id, 'schedule_create', { title: 'x' }).required).toBe(true);
    expect(server.kernel.tools.checkAutoReview('main', adminUser.id, 'schedule_list', {}).required).toBe(false);

    // Create one-shot reminder via declarative tool
    const soonMs = Date.now() + 5_000;
    const created = await engine.executeTool('main', adminUser.id, 'schedule_create', {
      title: 'Submit report',
      runAtMs: soonMs,
      notes: 'Q4 deck',
    });
    expect(created.isError).toBeFalsy();
    const scheduleId = (created.output as { id: string; isOneShot: boolean }).id;
    expect((created.output as { isOneShot: boolean }).isOneShot).toBe(true);

    // Hidden from default /local/automations & /admin/api/automations
    const defaultLocal = (await (
      await fetch(`${server.url}/local/automations?agentId=main`, { headers: adminHeaders })
    ).json()) as { automations: Array<{ id: string }> };
    expect(defaultLocal.automations.some((a) => a.id === scheduleId)).toBe(false);

    const defaultAdmin = (await (
      await fetch(`${server.url}/admin/api/automations?agentId=main`, { headers: adminCookieHeaders })
    ).json()) as { automations: Array<{ id: string }> };
    expect(defaultAdmin.automations.some((a) => a.id === scheduleId)).toBe(false);

    // Visible when includePlugin=1
    const withPlugin = (await (
      await fetch(`${server.url}/local/automations?agentId=main&includePlugin=1`, { headers: adminHeaders })
    ).json()) as { automations: Array<{ id: string; triggerType: string; pluginId: string }> };
    const found = withPlugin.automations.find((a) => a.id === scheduleId);
    expect(found?.triggerType).toBe('plugin');
    expect(found?.pluginId).toBe('rokbot-schedule');

    // Firing tick executes one-shot plugin schedule, disables it, and fires plugin trigger history
    const ranCount = await server.scheduler.tick(soonMs + 100);
    expect(ranCount).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    const afterRow = server.db.db.prepare('SELECT enabled, next_run_at_ms FROM automations WHERE id = ?').get(scheduleId) as {
      enabled: number;
      next_run_at_ms: number | null;
    };
    expect(afterRow.enabled).toBe(0);
    expect(afterRow.next_run_at_ms).toBeNull();
    const hist = server.pluginTriggers.getHistory({ pluginId: 'rokbot-schedule', userId: adminUser.id, role: 'admin' });
    expect(hist.length).toBeGreaterThanOrEqual(1);
    expect(hist[0]?.event).toBe('plugin.schedule');

    // REST POST /local/plugins/:id/schedules enforces 50-schedule quota
    for (let i = 0; i < 50; i++) {
      const r = await fetch(`${server.url}/local/plugins/rokbot-schedule/schedules`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ agentId: 'main', title: `s-${i}`, cron: '0 9 * * *' }),
      });
      expect(r.status).toBe(201);
    }
    const overQuota = await fetch(`${server.url}/local/plugins/rokbot-schedule/schedules`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ agentId: 'main', title: 'overflow', cron: '0 9 * * *' }),
    });
    expect(overQuota.status).toBe(400);

    // Uninstall removes all plugin schedules
    engine.uninstallPlugin('rokbot-schedule');
    const left = server.db.db
      .prepare("SELECT COUNT(*) AS cnt FROM automations WHERE trigger_type = 'plugin' AND plugin_id = 'rokbot-schedule'")
      .get() as { cnt: number };
    expect(left.cnt).toBe(0);
  });

  it('supports declarative schedule.update op preserving schedule ID, cron, and message (#736)', async () => {
    const { server, adminUser, member } = await setupServer();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    expect(SCHEDULE_WRITE_OPS.has('schedule.update')).toBe(true);

    engine.createCustomPlugin({
      manifest: {
        id: 'schedule-updater',
        apiVersion: 3,
        name: { zh: 'Schedule Updater', en: 'Schedule Updater' },
        description: { zh: 'Schedule Updater', en: 'Schedule Updater' },
        version: '1.0.0',
        author: 'Test',
        category: 'productivity',
        icon: 'calendar',
        permissions: ['schedules:read', 'schedules:write', 'bot:wake', 'notifications'],
        events: ['plugin.schedule'],
        tools: [
          {
            name: 'sch_create',
            description: 'Create schedule',
            parameters: {
              type: 'object',
              required: ['title'],
              properties: {
                title: { type: 'string' },
                cron: { type: 'string' },
                runAtMs: { type: 'number' },
                notes: { type: 'string' },
              },
            },
            handler: {
              op: 'schedule.create',
              nameField: 'title',
              cronField: 'cron',
              runAtField: 'runAtMs',
              payloadFields: ['title', 'notes', 'cron'],
              autoRegisterTrigger: true,
            },
          },
          {
            name: 'sch_update',
            description: 'Update schedule in place',
            parameters: {
              type: 'object',
              required: ['id'],
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                cron: { type: 'string' },
                runAtMs: { type: 'number' },
                notes: { type: 'string' },
              },
            },
            handler: {
              op: 'schedule.update',
              idField: 'id',
              nameField: 'title',
              cronField: 'cron',
              runAtField: 'runAtMs',
              payloadFields: ['title', 'notes', 'cron'],
            },
          },
          {
            name: 'sch_list',
            description: 'List schedules',
            parameters: { type: 'object', properties: {} },
            handler: { op: 'schedule.list' },
          },
        ],
      },
    });

    expect(engine.findEnabledTool('sch_update')?.tool.readOnlyHint).toBe(false);
    expect(server.kernel.tools.checkAutoReview('main', adminUser.id, 'sch_update', { id: 'ps-1' }).required).toBe(true);

    const created = await engine.executeTool('main', adminUser.id, 'sch_create', {
      title: 'Morning standup',
      cron: '0 9 * * *',
      notes: 'Room A',
    });
    expect(created.isError).toBeFalsy();
    const scheduleId = (created.output as { id: string }).id;

    // Update title, cron, and notes in place — ID must stay identical
    const updated = await engine.executeTool('main', adminUser.id, 'sch_update', {
      id: scheduleId,
      title: 'Evening sync',
      cron: '30 18 * * *',
      notes: 'Room B',
    });
    expect(updated.isError).toBeFalsy();
    expect(updated.output).toMatchObject({
      ok: true,
      id: scheduleId,
      scheduleId,
      name: 'Evening sync',
      cron: '30 18 * * *',
      isOneShot: false,
      enabled: true,
    });

    const listed = await engine.executeTool('main', adminUser.id, 'sch_list', {});
    expect(listed.isError).toBeFalsy();
    const schedules = (listed.output as { schedules: Array<{ id: string; name: string; cron: string; pluginPayload?: Record<string, unknown> }> }).schedules;
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({
      id: scheduleId,
      name: 'Evening sync',
      cron: '30 18 * * *',
      pluginPayload: {
        name: 'Evening sync',
        message: 'Evening sync',
        title: 'Evening sync',
        notes: 'Room B',
        cron: '30 18 * * *',
      },
    });

    // Updating only title preserves existing cron
    const renameOnly = await engine.executeTool('main', adminUser.id, 'sch_update', {
      id: scheduleId,
      title: 'Nightly sync',
    });
    expect(renameOnly.isError).toBeFalsy();
    expect(renameOnly.output).toMatchObject({
      id: scheduleId,
      name: 'Nightly sync',
      cron: '30 18 * * *',
    });

    // Switch to one-shot future runAtMs and verify tick fires with updated name
    const futureMs = Date.now() + 5_000;
    const toOneShot = await engine.executeTool('main', adminUser.id, 'sch_update', {
      id: scheduleId,
      runAtMs: futureMs,
    });
    expect(toOneShot.isError).toBeFalsy();
    expect(toOneShot.output).toMatchObject({
      id: scheduleId,
      cron: null,
      isOneShot: true,
      nextRunAtMs: Math.floor(futureMs),
    });

    const ran = await server.scheduler.tick(futureMs + 100);
    expect(ran).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    const hist = server.pluginTriggers.getHistory({ pluginId: 'schedule-updater', userId: adminUser.id, role: 'admin' });
    expect(hist.length).toBeGreaterThanOrEqual(1);
    expect(hist[0]?.title).toBe('Nightly sync');
    expect(hist[0]?.summary).toContain('Nightly sync');

    // Validation & ownership checks
    const crossUser = await engine.executeTool('alice-bot', member.id, 'sch_update', {
      id: scheduleId,
      title: 'Hijack',
    });
    expect(crossUser.isError).toBe(true);
    expect((crossUser.output as { code: string }).code).toBe('NOT_FOUND');

    const missingId = await engine.executeTool('main', adminUser.id, 'sch_update', { title: 'No ID' });
    expect(missingId.isError).toBe(true);
    expect((missingId.output as { code: string }).code).toBe('INVALID_ID');

    const badCron = await engine.executeTool('main', adminUser.id, 'sch_update', {
      id: scheduleId,
      cron: 'not a cron',
    });
    expect(badCron.isError).toBe(true);
    expect((badCron.output as { code: string }).code).toBe('SCHEDULE_ERROR');
  });
});
