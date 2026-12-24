import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { AutomationScheduler } from '../src/kernel/scheduler.js';
import { executeMigrationImport, parseMigrationPayload } from '../src/server/migrate.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<{ db: HostDatabase; dir: string }> = [];

afterEach(() => {
  while (cleanups.length) {
    const c = cleanups.pop()!;
    try {
      c.db.close();
    } catch {
      // already closed
    }
    fs.rmSync(c.dir, { recursive: true, force: true });
  }
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mig-auto-'));
  const db = new HostDatabase(dir);
  cleanups.push({ db, dir });
  const user = new AuthService(db).createUser({
    username: 'owner',
    displayName: 'Owner',
    password: 'migration-test-password',
    role: 'admin',
  });
  const bus = { publish: () => undefined } as never;
  const scheduler = new AutomationScheduler(db, bus);
  return { db, user, scheduler };
}

describe('migration import automations', () => {
  it('creates imported routines disabled, routed by ownerBotKey, and reports skips', () => {
    const { db, user, scheduler } = setup();
    const payload = {
      bots: [
        { key: 'main-bot', name: 'Main', instructions: 'lead' },
        { key: 'ops-bot', name: 'Ops', instructions: 'watch' },
      ],
      automations: [
        {
          title: 'Long task watch',
          prompt: 'Check long tasks and report stalls.',
          cron: '*/30 * * * *',
          ownerBotKey: 'ops-bot',
          timeZone: 'Asia/Shanghai',
        },
        {
          name: 'Morning summary',
          prompt: 'Summarize overnight status.',
          schedule: { kind: 'cron', cron: '0 9 * * *', timeZone: 'Asia/Shanghai' },
        },
        { title: 'Broken cron', prompt: 'Never runs.', cron: 'not a cron', ownerBotKey: 'ops-bot' },
        { title: 'Orphan routine', prompt: 'Owner was not imported.', cron: '0 8 * * *', ownerBotKey: 'ghost-bot' },
      ],
    };
    const pkg = parseMigrationPayload(
      Buffer.from(JSON.stringify(payload), 'utf8'),
      'application/json',
      'tok-test',
      'all',
      'test',
    );
    expect(pkg.automations).toHaveLength(4);
    expect(pkg.automations[0]).toMatchObject({ botKey: 'ops-bot', timeZone: 'Asia/Shanghai', triggerType: 'cron' });
    expect(pkg.automations[1]).toMatchObject({ title: 'Morning summary', cron: '0 9 * * *' });

    const result = executeMigrationImport(db, user.id, pkg, { scheduler });
    expect(result.bots).toHaveLength(2);
    expect(result.automationsImported).toBe(2);
    expect(result.automationsSkipped).toEqual([
      { title: 'Broken cron', reason: 'invalid-cron' },
      { title: 'Orphan routine', reason: 'owner-bot-not-imported' },
    ]);

    const rows = db.db
      .prepare('SELECT agent_id, name, trigger_type, cron, time_zone, enabled, next_run_at_ms FROM automations ORDER BY name')
      .all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    const byName = new Map(rows.map((r) => [String(r.name), r]));
    const opsAgentId = result.bots.find((b) => b.name === 'Ops')!.id;
    const mainAgentId = result.bots.find((b) => b.name === 'Main')!.id;
    expect(byName.get('Long task watch')).toMatchObject({
      agent_id: opsAgentId,
      cron: '*/30 * * * *',
      time_zone: 'Asia/Shanghai',
      enabled: 0,
      next_run_at_ms: null,
    });
    // No ownerBotKey: attaches to the first imported bot, still disabled.
    expect(byName.get('Morning summary')).toMatchObject({ agent_id: mainAgentId, enabled: 0 });
    expect(result.automations.every((a) => a.enabled === false)).toBe(true);
  });

  it('falls back to a direct disabled insert when no scheduler is provided', () => {
    const { db, user } = setup();
    const pkg = parseMigrationPayload(
      Buffer.from(
        JSON.stringify({
          bots: [{ key: 'solo', name: 'Solo' }],
          automations: [{ title: 'Manual check', prompt: 'Run on demand.', triggerType: 'manual' }],
        }),
        'utf8',
      ),
      'application/json',
      'tok-test',
      'all',
      'test',
    );
    const result = executeMigrationImport(db, user.id, pkg);
    expect(result.automationsImported).toBe(1);
    const row = db.db.prepare('SELECT trigger_type, cron, enabled FROM automations').get() as Record<string, unknown>;
    expect(row).toMatchObject({ trigger_type: 'manual', cron: '', enabled: 0 });
  });
});
