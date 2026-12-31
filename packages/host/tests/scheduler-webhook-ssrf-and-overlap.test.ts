import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { AutomationScheduler } from '../src/kernel/scheduler.js';
import { prepareOutboundWebhook } from '../src/kernel/scheduler/webhooks.js';
import { HostDatabase } from '../src/storage/db.js';
import { insertPluginSchedule } from '../src/kernel/scheduler/automations.js';

const cleanups: Array<() => Promise<void> | void> = [];
const origFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function setup(opts: { runTimeoutMs?: number; role?: 'admin' | 'member' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-sched-sec-'));
  const db = new HostDatabase(dir);
  const bus = new EventBus(db);
  const now = Date.now();
  db.insertUser({
    id: 'user-1',
    username: 'user1',
    displayName: 'User 1',
    role: opts.role ?? 'member',
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
  db.insertAgent({
    id: 'bot-1',
    ownerUserId: 'user-1',
    name: 'Bot 1',
    title: 'Bot 1',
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
  const scheduler = new AutomationScheduler(db, bus, opts.runTimeoutMs ? { runTimeoutMs: opts.runTimeoutMs } : {});
  cleanups.push(() => {
    scheduler.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, bus, scheduler };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

describe('Scheduler outbound webhook SSRF hardening', () => {
  it('rejects private, loopback, link-local, metadata, and non-HTTP(S) URLs in updateWebhookConfig', () => {
    const { scheduler } = setup({ role: 'member' });
    const auto = scheduler.createAutomation('bot-1', {
      name: 'Hook',
      triggerType: 'webhook',
      cron: '',
      prompt: 'handle',
    });

    const blockedUrls = [
      'http://127.0.0.1:8080/hook',
      'http://localhost:3000/hook',
      'http://sub.localhost/hook',
      'http://[::1]:8080/hook',
      'http://10.0.0.5/hook',
      'http://172.16.10.2/hook',
      'http://192.168.1.50/hook',
      'http://100.64.0.1/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'file:///etc/passwd',
      'ftp://hooks.example.com/hook',
    ];

    for (const badUrl of blockedUrls) {
      expect(() =>
        scheduler.updateWebhookConfig('bot-1', auto.id, { targetUrl: badUrl }),
      ).toThrow();
    }

    const valid = scheduler.updateWebhookConfig('bot-1', auto.id, {
      targetUrl: 'https://hooks.example.com/callback',
    });
    expect(valid?.targetUrl).toBe('https://hooks.example.com/callback');

    const cleared = scheduler.updateWebhookConfig('bot-1', auto.id, { targetUrl: '' });
    expect(cleared?.targetUrl).toBe('');
  });

  it('blocks unsafe stored URLs and DNS rebinding in prepareOutboundWebhook before any fetch', async () => {
    const { db, scheduler } = setup({ role: 'member' });
    const auto = scheduler.createAutomation('bot-1', {
      name: 'Stored SSRF Hook',
      triggerType: 'webhook',
      cron: '',
      prompt: 'handle',
    });
    const cred = scheduler.getWebhookCredential('bot-1', auto.id)!;

    // 1. Direct DB row pointing at cloud metadata / private / loopback URLs must be rejected before fetch
    for (const unsafeUrl of [
      'http://169.254.169.254/latest/meta-data',
      'http://10.1.2.3/internal',
      'http://127.0.0.1:9999/local',
    ]) {
      db.db.prepare('UPDATE webhooks SET target_url = ? WHERE id = ?').run(unsafeUrl, cred.webhookId);
      const fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
      const send = prepareOutboundWebhook(db, cred.webhookId, 'test.event', { x: 1 }, { fetchImpl: fetchSpy });
      expect(send).not.toBeNull();
      await expect(send!()).rejects.toThrow(/SSRF blocked/);
      expect(fetchSpy).not.toHaveBeenCalled();

      const res = await scheduler.deliverOutboundWebhook(cred.webhookId, 'test.event', { x: 1 }, { fetchImpl: fetchSpy });
      expect(res).toEqual({ delivered: false, status: 0 });
      expect(fetchSpy).not.toHaveBeenCalled();
    }

    // 2. Hostname resolving to a private/metadata IP (DNS rebinding) must be rejected before fetch
    db.db.prepare('UPDATE webhooks SET target_url = ? WHERE id = ?').run('https://rebind.example.test/hook', cred.webhookId);
    const fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
    const rebindRes = await scheduler.deliverOutboundWebhook(
      cred.webhookId,
      'test.event',
      { x: 1 },
      {
        fetchImpl: fetchSpy,
        lookupFn: async () => [{ address: '169.254.169.254' }],
      },
    );
    expect(rebindRes).toEqual({ delivered: false, status: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('pins validated DNS IP on real HTTP requests and rejects 3xx redirects without following', async () => {
    const { db, scheduler } = setup({ role: 'member' });
    const received: Array<{ url: string; host: string | undefined; body: string; sig: string | undefined }> = [];
    const secretHits: string[] = [];

    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = Buffer.concat(chunks).toString('utf8');
      const reqUrl = req.url ?? '/';
      if (reqUrl === '/redirect-302') {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` });
        res.end();
        return;
      }
      if (reqUrl === '/secret') {
        secretHits.push(reqUrl);
        res.writeHead(200);
        res.end('leaked');
        return;
      }
      received.push({
        url: reqUrl,
        host: req.headers.host,
        body,
        sig: typeof req.headers['x-rokbot-signature-256'] === 'string' ? req.headers['x-rokbot-signature-256'] : undefined,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));

    const auto = scheduler.createAutomation('bot-1', {
      name: 'Pinned Hook',
      triggerType: 'webhook',
      cron: '',
      prompt: 'handle',
    });
    const cred = scheduler.getWebhookCredential('bot-1', auto.id)!;

    // Hostname resolves once to 127.0.0.1 (allowed only via explicit test allowLocalhost),
    // and any second DNS lookup would return 169.254.169.254; pinning ensures only the first lookup is used.
    db.db.prepare('UPDATE webhooks SET target_url = ? WHERE id = ?').run(`http://pinned.example.test:${port}/hook`, cred.webhookId);
    let lookupCalls = 0;
    const pinnedLookup = async () => {
      lookupCalls += 1;
      return lookupCalls === 1 ? [{ address: '127.0.0.1' }] : [{ address: '169.254.169.254' }];
    };

    const okRes = await scheduler.deliverOutboundWebhook(
      cred.webhookId,
      'deploy.done',
      { sha: 'abc123' },
      { allowLocalhost: true, lookupFn: pinnedLookup },
    );
    expect(okRes).toEqual({ delivered: true, status: 200 });
    expect(lookupCalls).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0]?.host).toBe(`pinned.example.test:${port}`);
    expect(received[0]?.sig).toMatch(/^sha256=[a-f0-9]{64}$/);

    // 302 redirect from pinned HTTP server must be rejected and never reach /secret
    db.db.prepare('UPDATE webhooks SET target_url = ? WHERE id = ?').run(`http://pinned.example.test:${port}/redirect-302`, cred.webhookId);
    const redirRes = await scheduler.deliverOutboundWebhook(
      cred.webhookId,
      'deploy.done',
      { sha: 'abc123' },
      { allowLocalhost: true, lookupFn: async () => [{ address: '127.0.0.1' }] },
    );
    expect(redirRes).toEqual({ delivered: false, status: 0 });
    expect(secretHits).toHaveLength(0);

    // Custom fetch returning 307 must also be rejected
    const mockRedirFetch = vi.fn(
      async () => new Response('', { status: 307, headers: { Location: 'http://169.254.169.254/latest' } }),
    );
    const mockRedirRes = await scheduler.deliverOutboundWebhook(
      cred.webhookId,
      'deploy.done',
      { sha: 'abc123' },
      { allowLocalhost: true, fetchImpl: mockRedirFetch, lookupFn: async () => [{ address: '127.0.0.1' }] },
    );
    expect(mockRedirRes).toEqual({ delivered: false, status: 0 });
    expect(mockRedirFetch).toHaveBeenCalledTimes(1);

    // Custom/mocked fetch returning opaqueredirect (status 0) must be rejected without retry
    const cancelOpaqueBody = vi.fn(async () => {});
    const opaqueFetch = vi.fn(
      async (_input: unknown, init?: RequestInit) => {
        expect(init?.redirect).toBe('error');
        return {
          status: 0,
          ok: false,
          type: 'opaqueredirect' as ResponseType,
          body: { cancel: cancelOpaqueBody },
        } as unknown as Response;
      },
    );
    const opaqueRes = await scheduler.deliverOutboundWebhook(
      cred.webhookId,
      'deploy.done',
      { sha: 'abc123' },
      { allowLocalhost: true, fetchImpl: opaqueFetch, lookupFn: async () => [{ address: '127.0.0.1' }] },
    );
    expect(opaqueRes).toEqual({ delivered: false, status: 0 });
    expect(opaqueFetch).toHaveBeenCalledTimes(1);
    expect(cancelOpaqueBody).toHaveBeenCalledTimes(1);

    // Global mocked fetch returning 302 or opaqueredirect is wrapped with no-redirect guard too
    const globalRedirFetch = vi.fn(async () => new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/' } }));
    globalThis.fetch = globalRedirFetch as unknown as typeof fetch;
    const globalRedirRes = await scheduler.deliverOutboundWebhook(
      cred.webhookId,
      'deploy.done',
      { sha: 'abc123' },
      { allowLocalhost: true, lookupFn: async () => [{ address: '127.0.0.1' }] },
    );
    expect(globalRedirRes).toEqual({ delivered: false, status: 0 });
    expect(globalRedirFetch).toHaveBeenCalledTimes(1);
    globalThis.fetch = origFetch;

    // allowLocalhost with empty resolved addresses (http://localhost:<port>) still uses createPinnedFetch & blocks redirects
    db.db.prepare('UPDATE webhooks SET target_url = ? WHERE id = ?').run(`http://localhost:${port}/redirect-302`, cred.webhookId);
    const localhostRedirRes = await scheduler.deliverOutboundWebhook(
      cred.webhookId,
      'deploy.done',
      { sha: 'abc123' },
      { allowLocalhost: true },
    );
    expect(localhostRedirRes).toEqual({ delivered: false, status: 0 });
    expect(secretHits).toHaveLength(0);
  });

  it('bounds outbound webhook response reading to 8192 bytes and cancels oversized streams', async () => {
    const { db, scheduler } = setup({ role: 'member' });
    let chunksEmitted = 0;
    let streamCancelled = false;

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      const timer = setInterval(() => {
        if (chunksEmitted >= 40 || res.destroyed) {
          clearInterval(timer);
          if (!res.destroyed) res.end();
          return;
        }
        chunksEmitted += 1;
        res.write('A'.repeat(2048));
      }, 2);
      res.on('close', () => {
        streamCancelled = true;
        clearInterval(timer);
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));

    const auto = scheduler.createAutomation('bot-1', {
      name: 'Bounded Body Hook',
      triggerType: 'webhook',
      cron: '',
      prompt: 'handle',
    });
    const cred = scheduler.getWebhookCredential('bot-1', auto.id)!;
    db.db.prepare('UPDATE webhooks SET target_url = ? WHERE id = ?').run(`http://pinned.example.test:${port}/huge`, cred.webhookId);

    const res = await scheduler.deliverOutboundWebhook(
      cred.webhookId,
      'deploy.done',
      { sha: 'abc123' },
      { allowLocalhost: true, lookupFn: async () => [{ address: '127.0.0.1' }] },
    );
    expect(res).toEqual({ delivered: true, status: 200 });
    await new Promise((r) => setTimeout(r, 30));
    expect(streamCancelled || chunksEmitted < 40).toBe(true);
  });
});

describe('Scheduler tick() plugin schedule overlap and stuck running guards', () => {
  it('prevents overlapping plugin runs across ticks and skips replacement on timeout sweep', async () => {
    const { db, scheduler } = setup({ runTimeoutMs: 180_000 });
    const pending: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
    scheduler.setPluginScheduleHandler(
      () => new Promise<void>((resolve, reject) => { pending.push({ resolve, reject }); }),
    );

    const created = insertPluginSchedule(db, {
      pluginId: 'rokbot-schedule',
      agentId: 'bot-1',
      ownerUserId: 'user-1',
      name: 'Recurring plugin job',
      cron: '* * * * *',
      timeZone: 'UTC',
    });

    const t0 = Date.UTC(2026, 11, 28, 8, 0, 0);
    db.db.prepare('UPDATE automations SET next_run_at_ms = ? WHERE id = ?').run(t0, created.id);

    // First due tick starts run #1.
    expect(await scheduler.tick(t0)).toBe(1);
    expect(pending).toHaveLength(1);
    expect(scheduler.getAutomation('bot-1', created.id)?.lastStatus).toBe('running');

    // Next minute tick while run #1 is still in flight (60s < 180s timeout) must NOT start an overlapping run.
    expect(await scheduler.tick(t0 + 60_000)).toBe(0);
    expect(pending).toHaveLength(1);
    const mid = scheduler.getAutomation('bot-1', created.id)!;
    expect(mid.lastStatus).toBe('running');
    expect(mid.nextRunAtMs).toBe(t0 + 120_000);

    // Finish run #1 -> settles cleanly and next scheduled slot runs normally.
    pending[0]!.resolve();
    await flushMicrotasks();
    expect(scheduler.getAutomation('bot-1', created.id)?.lastStatus).toBe('ok');
    expect(scheduler.listRuns(created.id).runs[0]?.status).toBe('succeeded');

    expect(await scheduler.tick(t0 + 120_000)).toBe(1);
    expect(pending).toHaveLength(2);
    expect(scheduler.getAutomation('bot-1', created.id)?.lastStatus).toBe('running');

    // Timeout sweep on run #2 (240s >= 180s timeout) marks it failed and blocks immediate replacement in the same tick.
    const tSweep = t0 + 360_000;
    expect(await scheduler.tick(tSweep)).toBe(0);
    expect(pending).toHaveLength(2);
    expect(scheduler.getAutomation('bot-1', created.id)?.lastStatus).toBe('error');
    expect(scheduler.listRuns(created.id).runs[0]?.status).toBe('failed');

    // Next slot recovers cleanly.
    expect(await scheduler.tick(tSweep + 60_000)).toBe(1);
    expect(pending).toHaveLength(3);
    pending[2]!.resolve();
    await flushMicrotasks();
    expect(scheduler.getAutomation('bot-1', created.id)?.lastStatus).toBe('ok');
  });

  it('never writes running status when pluginId is empty or pluginScheduleHandler is missing', async () => {
    const { db, scheduler } = setup();
    const t0 = Date.UTC(2026, 11, 28, 9, 0, 0);

    // Case 1: handler registered, but row has empty plugin_id
    const handlerSpy = vi.fn(async () => {});
    scheduler.setPluginScheduleHandler(handlerSpy);
    const emptyPluginId = 'ps-empty-plugin';
    db.db
      .prepare(
        `INSERT INTO automations (
           id, agent_id, name, trigger_type, cron, time_zone,
           plugin_id, plugin_payload_json, unattended_policy,
           enabled, prompt, last_run_at_ms, next_run_at_ms, last_status, webhook_id, created_at_ms, updated_at_ms
         ) VALUES (?, 'bot-1', 'Corrupt Plugin Row', 'plugin', '* * * * *', 'UTC', '   ', '{}', 'ask', 1, 'x', NULL, ?, NULL, NULL, ?, ?)`,
      )
      .run(emptyPluginId, t0, t0 - 1000, t0 - 1000);

    expect(await scheduler.tick(t0)).toBe(0);
    expect(handlerSpy).not.toHaveBeenCalled();

    const emptyRow = scheduler.getAutomation('bot-1', emptyPluginId)!;
    expect(emptyRow.lastStatus).toBe('error');
    expect(emptyRow.nextRunAtMs).toBe(t0 + 60_000);
    const emptyRuns = scheduler.listRuns(emptyPluginId).runs;
    expect(emptyRuns).toHaveLength(1);
    expect(emptyRuns[0]?.status).toBe('failed');
    expect(emptyRuns[0]?.finishedAtMs).toBe(t0);

    // Case 2: valid plugin_id, but no pluginScheduleHandler registered
    scheduler.setPluginScheduleHandler(null);
    const validPlugin = insertPluginSchedule(db, {
      pluginId: 'rokbot-schedule',
      agentId: 'bot-1',
      ownerUserId: 'user-1',
      name: 'No Handler Job',
      cron: '* * * * *',
      timeZone: 'UTC',
    });
    db.db.prepare('UPDATE automations SET next_run_at_ms = ? WHERE id = ?').run(t0, validPlugin.id);

    expect(await scheduler.tick(t0)).toBe(0);
    const noHandlerRow = scheduler.getAutomation('bot-1', validPlugin.id)!;
    expect(noHandlerRow.lastStatus).toBe('ok');
    expect(noHandlerRow.nextRunAtMs).toBe(t0 + 60_000);
    const noHandlerRuns = scheduler.listRuns(validPlugin.id).runs;
    expect(noHandlerRuns).toHaveLength(1);
    expect(noHandlerRuns[0]?.status).toBe('succeeded');
    expect(noHandlerRuns[0]?.finishedAtMs).toBe(t0);

    // Ensure no automation or run was ever left in 'running' state
    const strandedRuns = db.db
      .prepare("SELECT COUNT(*) AS c FROM automation_runs WHERE status = 'running'")
      .get() as { c: number };
    expect(strandedRuns.c).toBe(0);
  });
});
