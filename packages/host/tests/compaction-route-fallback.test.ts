import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import type { ModelRoutingConfig, ScenarioKey, ScenarioRoute } from '@rokbot/protocol';
import type { ChatHistory } from '../src/kernel/chat-history.js';
import { ModelRouter } from '../src/kernel/router.js';
import { createHostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const dbs: HostDatabase[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const AGENT_ID = 'main';
const MAIN_MODEL = 'main-model';

// Written straight to the DB (not via ModelRouter.updateConfig) because the
// admin-facing parser drops routes that point at a missing profile; the stored
// config can still hold such a stale route when a profile is deleted later.
function buildRouter(scenarioRoutes: Partial<Record<ScenarioKey, ScenarioRoute>>): ModelRouter {
  const db = new HostDatabase(makeTempDir('rokbot-compaction-route-'));
  dbs.push(db);
  const config: ModelRoutingConfig = {
    version: 1,
    providers: [
      { id: 'p-main', name: 'Main', apiFormat: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test-key' },
    ],
    profiles: [
      { id: 'prof-main', name: 'Main', providerId: 'p-main', model: MAIN_MODEL },
      { id: 'prof-flash', name: 'Flash', providerId: 'p-main', model: 'flash-model' },
      { id: 'prof-compact', name: 'Compact', providerId: 'p-main', model: 'compact-model' },
    ],
    defaultRoute: { profileId: 'prof-main', effort: 'default', fallbacks: [] },
    botRoutes: {},
    scenarioRoutes,
  };
  db.saveModelConfig(config, 'ok', null);
  return new ModelRouter(db, { forceDemo: false });
}

function firstProfile(router: ModelRouter, scenario: ScenarioKey): string | undefined {
  return router.resolveCandidates(AGENT_ID, scenario)[0]?.profileId;
}

describe('compaction scenario route falls back to summarization', () => {
  it('routes compaction through the summarization profile when only summarization is configured', () => {
    const router = buildRouter({ summarization: { profileId: 'prof-flash', effort: 'low' } });

    expect(firstProfile(router, 'compaction')).toBe('prof-flash');
    // The summarization effort is inherited and the bot/default route stays as fallback.
    expect(router.snapshotRoute(AGENT_ID, 'compaction').orderedItems).toEqual([
      { profileId: 'prof-flash', effort: 'low' },
      { profileId: 'prof-main', effort: 'default' },
    ]);
  });

  it('keeps the explicit compaction route when both compaction and summarization are configured', () => {
    const router = buildRouter({
      compaction: { profileId: 'prof-compact', effort: 'default' },
      summarization: { profileId: 'prof-flash', effort: 'low' },
    });

    expect(firstProfile(router, 'compaction')).toBe('prof-compact');
    expect(firstProfile(router, 'summarization')).toBe('prof-flash');
  });

  it('does not fall back from summarization to a compaction-only route', () => {
    const router = buildRouter({ compaction: { profileId: 'prof-compact', effort: 'default' } });

    expect(firstProfile(router, 'summarization')).toBe('prof-main');
    expect(firstProfile(router, 'compaction')).toBe('prof-compact');
  });

  it('routes compaction through the default route when neither scenario is configured', () => {
    const router = buildRouter({});

    expect(firstProfile(router, 'compaction')).toBe('prof-main');
    expect(firstProfile(router, 'summarization')).toBe('prof-main');
  });

  it('treats a summarization route pointing at a missing profile as unconfigured', () => {
    const router = buildRouter({ summarization: { profileId: 'prof-deleted', effort: 'low' } });

    expect(firstProfile(router, 'compaction')).toBe('prof-main');
  });
});

// Boots a full host so ChatHistory gets real deps; the warm prefix guard reads
// the router, and only a real ModelRouter shares the summarization fallback.
function bootHost(scenarioRoutes: Partial<Record<ScenarioKey, ScenarioRoute>>) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-warm-prefix-'));
  const server = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm: false,
    fetchImpl: async () => new Response('offline', { status: 500 }),
  });
  onTestFinished(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  server.auth.setupFirstRun({ password: 'test-password' });
  server.router.updateConfig({
    version: 1,
    providers: [
      { id: 'p-main', name: 'Main', apiFormat: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test-key' },
    ],
    profiles: [
      { id: 'prof-main', name: 'Main', providerId: 'p-main', model: MAIN_MODEL },
      { id: 'prof-flash', name: 'Flash', providerId: 'p-main', model: 'flash-model' },
    ],
    defaultRoute: { profileId: 'prof-main', effort: 'default', fallbacks: [] },
    botRoutes: {},
    botVoiceRoutes: {},
    scenarioRoutes,
  });
  const history = (server.kernel as unknown as { history: ChatHistory }).history;
  return { router: server.router, history };
}

describe('warm compaction prefix follows the effective compaction target', () => {
  it('drops the warm prefix when compaction falls back to a different summarization profile', () => {
    const { router, history } = bootHost({ summarization: { profileId: 'prof-flash', effort: 'low' } });
    expect(router.resolveCandidates(AGENT_ID, 'compaction')[0]?.profileId).toBe('prof-flash');

    expect(history.buildWarmCompactionPrefix(AGENT_ID)).toBeUndefined();
  });

  it('keeps the warm prefix when the summarization fallback matches the chat profile', () => {
    const { router, history } = bootHost({ summarization: { profileId: 'prof-main', effort: 'low' } });
    expect(router.resolveCandidates(AGENT_ID, 'compaction')[0]?.profileId).toBe('prof-main');

    const warm = history.buildWarmCompactionPrefix(AGENT_ID);
    expect(warm).toBeDefined();
    expect(warm!.messages.length).toBeGreaterThan(1);
  });

  it('keeps the warm prefix when neither scenario route is configured', () => {
    const { history } = bootHost({});

    const warm = history.buildWarmCompactionPrefix(AGENT_ID);
    expect(warm).toBeDefined();
    expect(warm!.messages.length).toBeGreaterThan(1);
  });
});
