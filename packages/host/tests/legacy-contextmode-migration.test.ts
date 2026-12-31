import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelRoutingConfig } from '@rokbot/protocol';
import { parseModelConfig } from '../src/kernel/router-config.js';
import { normalizeLegacyProfileContextModes } from '../src/kernel/router-profiles.js';
import { autoCompactionThreshold } from '../src/kernel/compaction.js';
import { ModelRouter } from '../src/kernel/router.js';
import { createHostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const dbs: HostDatabase[] = [];

function makeTmpDir(prefix = 'migrate-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeDb(): HostDatabase {
  const db = new HostDatabase(makeTmpDir());
  dbs.push(db);
  return db;
}

afterEach(() => {
  while (dbs.length > 0) dbs.pop()!.close();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const provider = {
  id: 'prov', name: 'P', apiFormat: 'openai' as const, baseUrl: 'https://llm.example/v1', apiKey: 'sk-test-key',
};

/** A config as stored by a pre- build: no profile carries `contextMode`. */
function legacyConfig(): ModelRoutingConfig {
  return {
    version: 1,
    providers: [provider],
    profiles: [
      { id: 'legacy-a', name: 'A', providerId: 'prov', model: 'm-a', contextWindowTokens: 128_000, summaryThresholdTokens: 96_000 },
      { id: 'legacy-b', name: 'B', providerId: 'prov', model: 'm-b' },
    ],
    defaultRoute: { profileId: 'legacy-a', effort: 'default', fallbacks: [] },
    botRoutes: {
      'legacy-a': { profileId: 'legacy-a', effort: 'default', fallbacks: [] },
      'legacy-b': { profileId: 'legacy-b', effort: 'default', fallbacks: [] },
    },
    botVoiceRoutes: {},
    scenarioRoutes: {},
    compaction: { defaults: { mode: 'auto', thresholdTokens: 120_000 } },
  };
}

/** A pre- build config whose first profile switched automatic compaction off with a stored 0. */
function legacyConfigWithZeroThreshold(): ModelRoutingConfig {
  const config = legacyConfig();
  return { ...config, profiles: [{ ...config.profiles[0]!, summaryThresholdTokens: 0 }, config.profiles[1]!] };
}

describe('normalizeLegacyProfileContextModes', () => {
  it('writes contextMode: inherit only where it was missing and reports the count', () => {
    const config = legacyConfig();
    const { config: next, changed } = normalizeLegacyProfileContextModes(config);
    expect(changed).toBe(2);
    expect(next.profiles.map((p) => p.contextMode)).toEqual(['inherit', 'inherit']);
    // Every other field and section is carried over untouched.
    expect(next.profiles[0]).toEqual({ ...config.profiles[0], contextMode: 'inherit' });
    expect(next.providers).toBe(config.providers);
    expect(next.defaultRoute).toBe(config.defaultRoute);
    expect(next.botRoutes).toBe(config.botRoutes);
    expect(next.compaction).toEqual({ defaults: { mode: 'auto', thresholdTokens: 120_000 } });
    // The input is not mutated.
    expect(config.profiles[0]!.contextMode).toBeUndefined();
  });

  it('leaves explicit auto/manual values alone', () => {
    const config = legacyConfig();
    const explicit: ModelRoutingConfig = {
      ...config,
      profiles: [
        { ...config.profiles[0]!, contextMode: 'auto' },
        { ...config.profiles[1]!, contextMode: 'manual' },
        { id: 'legacy-c', name: 'C', providerId: 'prov', model: 'm-c' },
      ],
    };
    const { config: next, changed } = normalizeLegacyProfileContextModes(explicit);
    expect(changed).toBe(1);
    expect(next.profiles[0]).toBe(explicit.profiles[0]);
    expect(next.profiles[1]).toBe(explicit.profiles[1]);
    expect(next.profiles[2]!.contextMode).toBe('inherit');
  });

  it('is idempotent: a normalized config is returned as-is with changed = 0', () => {
    const once = normalizeLegacyProfileContextModes(legacyConfig());
    const twice = normalizeLegacyProfileContextModes(once.config);
    expect(twice.changed).toBe(0);
    expect(twice.config).toBe(once.config);
    expect(twice.config.profiles.map((p) => p.contextMode)).toEqual(['inherit', 'inherit']);
  });

  it('migrates a mode-less profile with a zero threshold to manual so it keeps skipping automatic compaction', () => {
    const config = legacyConfigWithZeroThreshold();
    const { config: next, changed } = normalizeLegacyProfileContextModes(config);
    expect(changed).toBe(2);
    expect(next.profiles.map((p) => p.contextMode)).toEqual(['manual', 'inherit']);
    // Only the mode is written: the stored 0 stays as it was, every other field is carried over.
    expect(next.profiles[0]).toEqual({ ...config.profiles[0], contextMode: 'manual' });
    expect(next.profiles[1]).toEqual({ ...config.profiles[1], contextMode: 'inherit' });
    expect(next.compaction).toBe(config.compaction);
    expect(config.profiles[0]!.contextMode).toBeUndefined();
  });

  it('is idempotent for a migrated manual profile: a second pass returns the same config', () => {
    const once = normalizeLegacyProfileContextModes(legacyConfigWithZeroThreshold());
    const twice = normalizeLegacyProfileContextModes(once.config);
    expect(twice.changed).toBe(0);
    expect(twice.config).toBe(once.config);
    expect(twice.config.profiles.map((p) => p.contextMode)).toEqual(['manual', 'inherit']);
  });

  it('still migrates a mode-less profile with a non-zero or unset threshold to inherit', () => {
    // legacy-a is 96k, legacy-b is unset, and the legacy 0-window/0-threshold pair meant auto
    // detection rather than "off", so none of them may become manual.
    const config = legacyConfig();
    const withAutoDetect: ModelRoutingConfig = {
      ...config,
      profiles: [
        ...config.profiles,
        { id: 'legacy-c', name: 'C', providerId: 'prov', model: 'm-c', contextWindowTokens: 0, summaryThresholdTokens: 0 },
      ],
    };
    const { config: next, changed } = normalizeLegacyProfileContextModes(withAutoDetect);
    expect(changed).toBe(3);
    expect(next.profiles.map((p) => p.contextMode)).toEqual(['inherit', 'inherit', 'inherit']);
    expect(next.profiles[2]).toEqual({ ...withAutoDetect.profiles[2], contextMode: 'inherit' });
  });

  it('never touches a profile that already carries an explicit mode, zero threshold included', () => {
    const config = legacyConfigWithZeroThreshold();
    const explicit: ModelRoutingConfig = {
      ...config,
      profiles: [{ ...config.profiles[0]!, contextMode: 'auto' }, config.profiles[1]!],
    };
    const { config: next, changed } = normalizeLegacyProfileContextModes(explicit);
    expect(changed).toBe(1);
    expect(next.profiles[0]).toBe(explicit.profiles[0]);
    expect(next.profiles[1]!.contextMode).toBe('inherit');
  });
});

describe('migration hooks', () => {
  it('parseModelConfig writes inherit on the explicit migrateLegacyRouting path only', () => {
    const db = makeDb();
    const incoming = { ...legacyConfig(), compaction: undefined };
    delete (incoming as { compaction?: unknown }).compaction;

    const plain = parseModelConfig(db, incoming, false);
    expect(plain.profiles.map((p) => p.contextMode)).toEqual([undefined, undefined]);

    const migrated = parseModelConfig(db, incoming, true);
    expect(migrated.profiles.map((p) => p.contextMode)).toEqual(['inherit', 'inherit']);

    // A later payload without contextMode keeps the migrated value instead of reverting.
    db.saveModelConfig(migrated, 'ok', null);
    const resaved = parseModelConfig(db, incoming, false);
    expect(resaved.profiles.map((p) => p.contextMode)).toEqual(['inherit', 'inherit']);
  });

  it('ModelRouter.normalizeLegacyContextModes persists once and keeps routing identical', () => {
    const db = makeDb();
    const router = new ModelRouter(db);
    router.updateConfig(legacyConfig());
    const snapshot = () => ['legacy-a', 'legacy-b'].map((id) => {
      const c = router.resolveCandidates(id)[0]!;
      return { contextMode: c.contextMode, summaryThresholdTokens: c.summaryThresholdTokens, contextWindowTokens: c.contextWindowTokens };
    });
    const before = snapshot();
    expect(router.getCompactionDefaults()).toEqual({ mode: 'auto', thresholdTokens: 120_000 });

    expect(router.normalizeLegacyContextModes()).toBe(2);
    expect(db.getModelConfigRow().config.profiles.map((p) => p.contextMode)).toEqual(['inherit', 'inherit']);
    expect(router.getCompactionDefaults()).toEqual({ mode: 'auto', thresholdTokens: 120_000 });
    expect(snapshot()).toEqual(before);

    expect(router.normalizeLegacyContextModes()).toBe(0);
    expect(db.getModelConfigRow().config.profiles.map((p) => p.contextMode)).toEqual(['inherit', 'inherit']);
  });

  it('ModelRouter migrates a legacy zero threshold to manual and resolves no automatic compaction', () => {
    const db = makeDb();
    const router = new ModelRouter(db);
    router.updateConfig(legacyConfigWithZeroThreshold());
    const snapshot = () => {
      const c = router.resolveCandidates('legacy-a')[0]!;
      return { contextMode: c.contextMode, summaryThresholdTokens: c.summaryThresholdTokens, auto: autoCompactionThreshold(c, router.getCompactionDefaults()) };
    };
    // Before migration the mode-less profile inherits the global 120k and would compact again.
    expect(snapshot()).toEqual({ contextMode: 'auto', summaryThresholdTokens: 120_000, auto: 120_000 });

    expect(router.normalizeLegacyContextModes()).toBe(2);
    const stored = db.getModelConfigRow().config.profiles[0]!;
    expect(stored.contextMode).toBe('manual');
    expect(stored.summaryThresholdTokens).toBe(0);
    expect(router.getCompactionDefaults()).toEqual({ mode: 'auto', thresholdTokens: 120_000 });
    expect(snapshot()).toEqual({ contextMode: 'manual', summaryThresholdTokens: 0, auto: 0 });

    // Persisted once: a second pass changes nothing and the resolution stays put.
    expect(router.normalizeLegacyContextModes()).toBe(0);
    expect(snapshot()).toEqual({ contextMode: 'manual', summaryThresholdTokens: 0, auto: 0 });
  });

  it('host startup normalizes a stored legacy config before serving', async () => {
    const dataDir = makeTmpDir('migrate-startup-');
    const seedDb = new HostDatabase(dataDir);
    seedDb.saveModelConfig(legacyConfig(), 'ok', null);
    seedDb.close();

    const prevEnv = process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
    process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = '1';
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'test-password-123' });
    await server.start(false);
    try {
      const stored = server.db.getModelConfigRow().config;
      expect(stored.profiles.map((p) => p.contextMode)).toEqual(['inherit', 'inherit']);
      expect(stored.profiles[0]!.summaryThresholdTokens).toBe(96_000);
      expect(stored.compaction).toEqual({ defaults: { mode: 'auto', thresholdTokens: 120_000 } });
      // OLD GUARD: the migrated profile resolves exactly like a legacy one did.
      const cand = server.router.resolveCandidates('legacy-b')[0]!;
      expect(cand.contextMode).toBe('auto');
      expect(cand.summaryThresholdTokens).toBe(120_000);
    } finally {
      await server.stop();
      if (prevEnv === undefined) delete process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
      else process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = prevEnv;
    }
  });
});
