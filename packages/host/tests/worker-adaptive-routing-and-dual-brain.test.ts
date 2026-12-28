import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FRONTDESK_SLIM_TOOLS, WorkerResourceLock } from '../src/kernel/engine/index.js';
import { ModelRouter } from '../src/kernel/router.js';
import { ADMIN_UI_PAGES_CAPABILITIES_JS } from '../src/server/admin-ui-pages-capabilities.js';
import { HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import type { FetchLike } from '../src/kernel/providers/types.js';

const cleanupPaths: string[] = [];
const dbs: HostDatabase[] = [];
const servers: HostServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.stop().catch(() => undefined);
  }
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const p of cleanupPaths.splice(0)) {
    fs.rmSync(p, { recursive: true, force: true });
  }
  delete process.env.ROKBOT_DUAL_BRAIN_FRONTDESK;
});

describe('Worker adaptive routing, resource locks, and dual-brain frontdesk', () => {
  it('routes workers via resolveWorkerAdaptiveRouteSnapshot while keeping main route pinned and protecting computerUse', async () => {
    const db = new HostDatabase(makeTempDir('rokbot-worker-ar-'));
    dbs.push(db);
    db.saveModelConfig({
      version: 1,
      providers: [
        {
          id: 'p-main',
          name: 'Main',
          apiFormat: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'k',
        },
      ],
      profiles: [
        { id: 'prof-simple', name: 'Simple', providerId: 'p-main', model: 'm-simple' },
        { id: 'prof-medium', name: 'Medium', providerId: 'p-main', model: 'm-medium' },
        { id: 'prof-complex', name: 'Complex', providerId: 'p-main', model: 'm-complex' },
        { id: 'prof-cua', name: 'CUA', providerId: 'p-main', model: 'm-cua' },
      ],
      defaultRoute: { profileId: 'prof-medium', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {
        computerUse: { profileId: 'prof-cua', effort: 'low', fallbacks: [] },
      },
      adaptiveRouting: {
        enabled: true,
        classifierProviderId: 'p-main',
        classifierModel: 'gemini-decision-1',
        tiers: {
          simple: { profileId: 'prof-simple', effort: 'low' },
          medium: { profileId: 'prof-medium', effort: 'default' },
          complex: { profileId: 'prof-complex', effort: 'high' },
        },
      },
    });

    let mode = 'complex';
    let decisionCalls = 0;
    const mockFetch: FetchLike = async () => {
      decisionCalls += 1;
      if (mode === 'error') return new Response('boom', { status: 500 });
      return new Response(JSON.stringify({ decision: mode }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const router = new ModelRouter(db, { forceDemo: false, fetchImpl: mockFetch });

    // Main thread snapshot stays pinned to defaultRoute with zero decision calls
    const mainSnap = router.snapshotRoute('main');
    expect(mainSnap.orderedItems[0]?.profileId).toBe('prof-medium');
    expect(decisionCalls).toBe(0);

    // Worker adaptive routing picks complex tier
    const workerComplex = await router.resolveWorkerAdaptiveRouteSnapshot('main', 'deep multi-file refactor', {
      baseScenario: 'subagent',
    });
    expect(workerComplex.adaptiveTier).toBe('complex');
    expect(workerComplex.orderedItems[0]).toEqual({ profileId: 'prof-complex', effort: 'high' });

    // Worker adaptive routing picks simple tier
    mode = 'simple';
    const workerSimple = await router.resolveWorkerAdaptiveRouteSnapshot('main', 'read one file', {
      baseScenario: 'subagent',
    });
    expect(workerSimple.adaptiveTier).toBe('simple');
    expect(workerSimple.orderedItems[0]).toEqual({ profileId: 'prof-simple', effort: 'low' });

    // Explicit computerUse route is never overridden by adaptive tier
    const cuaSnap = await router.resolveWorkerAdaptiveRouteSnapshot('main', 'click button on desktop', {
      baseScenario: 'computerUse',
    });
    expect(cuaSnap.adaptiveTier).toBeUndefined();
    expect(cuaSnap.orderedItems[0]?.profileId).toBe('prof-cua');

    // Error fails safely back to base route
    mode = 'error';
    const fallbackSnap = await router.resolveWorkerAdaptiveRouteSnapshot('main', 'fail gracefully', {
      baseScenario: 'subagent',
    });
    expect(fallbackSnap.adaptiveTier).toBeUndefined();
    expect(fallbackSnap.orderedItems[0]?.profileId).toBe('prof-medium');

    // Logged under workerAdaptiveRouting scenario
    const logs = router.getRoutingLog();
    expect(logs.some((l) => l.scenario === 'workerAdaptiveRouting')).toBe(true);
  });

  it('enforces exclusive WorkerResourceLock and releases cleanly by owner', () => {
    const lock = new WorkerResourceLock();
    expect(lock.acquire('desktop-gui', 'w1')).toEqual({ acquired: true });
    expect(lock.getHolder('desktop-gui')).toBe('w1');
    expect(lock.acquire('desktop-gui', 'w2')).toEqual({ acquired: false, holderId: 'w1' });
    // Re-entrant for same owner
    expect(lock.acquire('desktop-gui', 'w1')).toEqual({ acquired: true });
    lock.release('w1');
    expect(lock.getHolder('desktop-gui')).toBeUndefined();
    expect(lock.acquire('desktop-gui', 'w2')).toEqual({ acquired: true });
  });

  it('retires global dualBrainFrontdesk mode and normalizes legacy flags/env to adaptive or single', () => {
    const server = new HostServer({ dataDir: makeTempDir('rokbot-db-mode-'), forceDemo: true });
    servers.push(server);
    expect(server.kernel.isDualBrainFrontdeskEnabled('owner')).toBe(false);
    expect(server.kernel.resolveAgentExecutionMode('owner')).toBe('adaptive');
    process.env.ROKBOT_DUAL_BRAIN_FRONTDESK = '1';
    expect(server.kernel.isDualBrainFrontdeskEnabled('owner')).toBe(false);
    expect(server.kernel.resolveAgentExecutionMode('owner')).toBe('adaptive');
    process.env.ROKBOT_DUAL_BRAIN_FRONTDESK = '0';
    expect(server.kernel.isDualBrainFrontdeskEnabled('owner')).toBe(false);
    expect(server.kernel.resolveAgentExecutionMode('owner')).toBe('single');
    delete process.env.ROKBOT_DUAL_BRAIN_FRONTDESK;
    server.db.setHostSettings('owner', 'admin', { dualBrainFrontdesk: true });
    expect(server.kernel.isDualBrainFrontdeskEnabled('owner')).toBe(false);
    expect(server.kernel.resolveAgentExecutionMode('owner')).toBe('adaptive');
    server.db.setHostSettings('owner', 'admin', { executionMode: 'single' });
    expect(server.kernel.resolveAgentExecutionMode('owner')).toBe('single');
    server.db.setHostSettings('owner', 'admin', { dualBrainFrontdesk: false });
    expect(server.kernel.isDualBrainFrontdeskEnabled('owner')).toBe(false);
    expect(FRONTDESK_SLIM_TOOLS.has('DispatchWorkerTask')).toBe(true);
    expect(FRONTDESK_SLIM_TOOLS.has('CheckWorkerStatus')).toBe(true);
    expect(FRONTDESK_SLIM_TOOLS.has('MessageWorker')).toBe(true);
    expect(FRONTDESK_SLIM_TOOLS.has('CancelWorker')).toBe(true);
    expect(FRONTDESK_SLIM_TOOLS.has('message_agent')).toBe(true);
    expect(FRONTDESK_SLIM_TOOLS.has('box_exec')).toBe(false);
  });

  it('updates Admin UI adaptiveRoutingCard copy while preserving card and control IDs', () => {
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('adaptiveRoutingCard');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('adaptiveRoutingEnabled');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('adaptiveClassifierModel');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('saveAdaptiveRoutingBtn');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('Worker Sub-Thread Adaptive Routing');
    expect(ADMIN_UI_PAGES_CAPABILITIES_JS).toContain('工作子线程智能选模');
  });

  it('coalesces rapid runtime-context deltas for the same anchorEntryId instead of stacking duplicates', () => {
    const server = new HostServer({ dataDir: makeTempDir('rokbot-rctx-coalesce-'), forceDemo: true });
    servers.push(server);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const bot =
      server.db.listAllAgentRecords()[0] ??
      server.db.createAgent({ ownerUserId: admin.id, name: 'Test Bot' });
    const userEntry = server.db.appendTranscriptEntry(bot.id, {
      kind: 'message',
      id: 'u-anchor-1',
      role: 'user',
      content: 'hello',
      isStreaming: false,
      timestampMs: Date.now(),
    });
    const first = server.db.appendTranscriptEntry(bot.id, {
      kind: 'runtime-context',
      id: 'rctx-1',
      digest: 'd1',
      content: '<system-reminder>first</system-reminder>',
      anchorEntryId: userEntry.id,
      timestampMs: Date.now(),
    } as never);
    // Simulate in-place coalescing matching buildChatHistory
    server.db.updateTranscriptEntry(bot.id, {
      ...first,
      digest: 'd2',
      content: '<system-reminder>second</system-reminder>',
      timestampMs: Date.now(),
    } as never);
    const tail = server.db.getActiveTranscriptAfterSeq(bot.id, 0, 200);
    const rctxEntries = tail.filter((e) => e.kind === 'runtime-context');
    expect(rctxEntries).toHaveLength(1);
    expect((rctxEntries[0] as { content?: string }).content).toContain('second');
  });
});
