import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeNextCronRunMs } from '../src/kernel/scheduler.js';
import { PushDispatcher } from '../src/notifications/push.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setupHost() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tz-push-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
  servers.push(server);
  const user = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'test-password-123',
  });
  return { server, user };
}

describe('cron routine timezone defaults & push provider URL keys', () => {
  it('defaults CreateRoutine and createAutomation timeZone to userTimeZone instead of UTC', async () => {
    const { server, user } = setupHost();
    server.db.setHostSettings(user.id, 'admin', { userTimeZone: 'Asia/Shanghai' });

    const beforeMs = Date.now();
    const createRes = await server.kernel.tools.execute('main', user.id, 'CreateRoutine', {
      name: 'Wash reminder',
      triggerType: 'cron',
      cron: '30 9 * * *',
      prompt: 'Time to wash up',
    });
    expect(createRes.isError).toBeFalsy();
    const routine = (createRes.output as { routine: { id: string; timeZone?: string; nextRunAtMs: number | null } }).routine;
    expect(routine.timeZone).toBe('Asia/Shanghai');

    const expectedShanghai = computeNextCronRunMs('30 9 * * *', beforeMs, 'Asia/Shanghai');
    const expectedUtc = computeNextCronRunMs('30 9 * * *', beforeMs, 'UTC');
    expect(routine.nextRunAtMs).toBe(expectedShanghai);
    expect(routine.nextRunAtMs).not.toBe(expectedUtc);

    // Explicit timeZone override on CreateRoutine and UpdateRoutine is preserved
    const explicitRes = await server.kernel.tools.execute('main', user.id, 'CreateRoutine', {
      name: 'Tokyo digest',
      triggerType: 'cron',
      cron: '0 8 * * *',
      timeZone: 'Asia/Tokyo',
      prompt: 'Morning digest',
    });
    expect(explicitRes.isError).toBeFalsy();
    const tokyoRoutine = (explicitRes.output as { routine: { id: string; timeZone?: string } }).routine;
    expect(tokyoRoutine.timeZone).toBe('Asia/Tokyo');

    const updateRes = await server.kernel.tools.execute('main', user.id, 'UpdateRoutine', {
      id: tokyoRoutine.id,
      timeZone: 'UTC',
    });
    expect(updateRes.isError).toBeFalsy();
    const updated = (updateRes.output as { routine: { timeZone?: string } }).routine;
    expect(updated.timeZone).toBe('UTC');

    // Direct scheduler.createAutomation without timeZone also inherits owner userTimeZone
    const direct = server.scheduler.createAutomation('main', {
      name: 'Direct cron',
      triggerType: 'cron',
      cron: '15 10 * * *',
      prompt: 'Direct check',
    });
    expect(direct.timeZone).toBe('Asia/Shanghai');

    // Converting an existing webhook routine (timeZone=null) to cron without specifying timeZone also defaults to owner userTimeZone
    const webhookRoutine = server.scheduler.createAutomation('main', {
      name: 'Webhook to cron',
      triggerType: 'webhook',
      prompt: 'Handle event',
    });
    expect(webhookRoutine.timeZone).toBeUndefined();
    const converted = server.scheduler.updateAutomation('main', webhookRoutine.id, {
      triggerType: 'cron',
      cron: '30 9 * * *',
    });
    expect(converted?.timeZone).toBe('Asia/Shanghai');
    expect(converted?.nextRunAtMs).toBe(computeNextCronRunMs('30 9 * * *', beforeMs, 'Asia/Shanghai'));
  });

  it('dispatches bark, ntfy, and webhook using schema-specific URL keys (barkUrl, ntfyUrl, webhookUrl)', async () => {
    const { server } = setupHost();
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const dispatcher = new PushDispatcher(
      server.db,
      async (input, init) => {
        calls.push({
          url: String(input),
          headers: (init?.headers as Record<string, string>) ?? {},
          body: String(init?.body ?? ''),
        });
        return new Response('{"code":200}', { status: 200 });
      },
      async () => [{ address: '93.184.216.34' }],
    );

    const barkRes = await dispatcher.dispatchToDeviceConfig(
      { provider: 'bark', barkUrl: 'https://api.day.app/test-device-key/' },
      { title: 'RokBot', body: 'Reminder ready', agentId: 'main', deepLink: 'rokbot-local://agent/main' },
    );
    expect(barkRes.delivered).toBe(true);
    expect(barkRes.configured).toBe(true);
    expect(calls[0]?.url).toBe('https://api.day.app/test-device-key/');
    expect(JSON.parse(calls[0]!.body)).toMatchObject({
      title: 'RokBot',
      body: 'Reminder ready',
      group: 'RokBot',
      agentId: 'main',
    });

    const ntfyRes = await dispatcher.dispatchToDeviceConfig(
      { provider: 'ntfy', ntfyUrl: 'https://ntfy.sh/rokbot-test-topic' },
      { title: 'RokBot', body: 'Hello ntfy' },
    );
    expect(ntfyRes.delivered).toBe(true);
    expect(calls[1]?.url).toBe('https://ntfy.sh/rokbot-test-topic');
    expect(calls[1]?.headers.Title).toBe('RokBot');
    expect(calls[1]?.body).toBe('Hello ntfy');

    const hookRes = await dispatcher.dispatchToDeviceConfig(
      { provider: 'webhook', webhookUrl: 'https://hooks.example.com/rokbot' },
      { title: 'RokBot', body: 'Hello webhook' },
    );
    expect(hookRes.delivered).toBe(true);
    expect(calls[2]?.url).toBe('https://hooks.example.com/rokbot');

    // Empty string url should fall through to provider-specific URL key instead of short-circuiting on ""
    const emptyUrlFallback = await dispatcher.dispatchToDeviceConfig(
      { provider: 'bark', url: '   ', barkUrl: 'https://api.day.app/fallback-key/' },
      { title: 'RokBot', body: 'Fallback bark' },
    );
    expect(emptyUrlFallback.delivered).toBe(true);
    expect(calls[3]?.url).toBe('https://api.day.app/fallback-key/');
  });
});
