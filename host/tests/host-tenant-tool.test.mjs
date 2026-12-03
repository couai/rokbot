// host/tools/host-tenant.mjs: multi-tenant migration status and rollback, exercised against real
// temporary data dirs. The critical guarantee is that a rolled_back state is never silently
// re-migrated by subsequent status reads: the tool must not go through TenantStore.load().
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { TenantStore } from '../server/tenants.mjs';

const exec = promisify(execFile);
const tool = fileURLToPath(new URL('../tools/host-tenant.mjs', import.meta.url));

async function run(dataDir, ...args) {
  const env = { ...process.env };
  delete env.ROKBOT_HOST_DATA_DIR;
  delete env.GROKBOT_HOST_DATA_DIR;
  delete env.ROKBOT_STATE_DIR;
  delete env.GROKBOT_STATE_DIR;
  const { stdout } = await exec(process.execPath, [tool, ...args, '--data-dir', dataDir], { timeout: 15_000, env });
  return JSON.parse(stdout);
}

async function runWithEnv(dataDir, envOverrides, ...args) {
  const env = { ...process.env, ...envOverrides };
  const { stdout } = await exec(process.execPath, [tool, ...args, '--data-dir', dataDir], { timeout: 15_000, env });
  return JSON.parse(stdout);
}

async function tmp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rokbot-tenant-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}));
  return dir;
}

// Runs the real first-start migration (through TenantStore.load) so the fixture matches a Host that
// has already upgraded and moved the legacy data under tenants/default/.
async function seedMigrated(dataDir, { memory } = {}) {
  await mkdir(path.join(dataDir, 'host-data', 'agents', 'bot-a1'), { recursive: true });
  await writeFile(path.join(dataDir, 'host-data', 'agents', 'bot-a1', 'meta.json'), '{}');
  if (memory) {
    await mkdir(path.join(dataDir, 'host-data', 'user-memory'), { recursive: true });
    await writeFile(path.join(dataDir, 'host-data', 'user-memory', 'note.txt'), memory);
  }
  await new TenantStore(dataDir).load();
}

test('status reports the migrated state without mutating it', async (t) => {
  const dir = await tmp(t);
  await seedMigrated(dir);
  const status = await run(dir, 'status');
  assert.equal(status.status, 'completed');
  assert.ok(status.migratedAt, 'migratedAt must be populated after migration');
  assert.equal(status.completedAt, status.migratedAt);
  assert.equal(status.primaryUserId, 'default');
  assert.equal(status.ownedBots, 1);
  // The on-disk store is untouched: still completed, ownership record still present.
  const store = new TenantStore(dir);
  await store.store.load();
  assert.equal(store.store.value.migration?.status, 'completed');
  assert.equal(store.store.value.botOwners['bot-a1']?.ownerId, 'default');
});

test('rollback merges data written after the migration back into the legacy run, then reports it', async (t) => {
  const dir = await tmp(t);
  await seedMigrated(dir, { memory: 'legacy note\n' });
  // Written while the multi-tenant build was running, only under tenants/default/.
  await writeFile(path.join(dir, 'host-data', 'tenants', 'default', 'user-memory', 'later.txt'), 'written while new build ran\n');

  const result = await run(dir, 'rollback');
  assert.equal(result.status, 'rolled_back');
  assert.equal(result.alreadyRolledBack, false);
  assert.ok(result.rolledBackAt);
  assert.equal(result.mergedMemoryFiles, 1);
  const merged = await readFile(path.join(dir, 'host-data', 'user-memory', 'later.txt'), 'utf8');
  assert.equal(merged, 'written while new build ran\n');
  // The original legacy file is still there.
  assert.equal(await readFile(path.join(dir, 'host-data', 'user-memory', 'note.txt'), 'utf8'), 'legacy note\n');
});

test('status after rollback never silently re-migrates', async (t) => {
  const dir = await tmp(t);
  await seedMigrated(dir);
  await run(dir, 'rollback');
  const status = await run(dir, 'status');
  assert.equal(status.status, 'rolled_back');
  assert.ok(status.rolledBackAt);
  // If the tool had called load(), migrateLegacyData() would have flipped this back to completed.
  const store = new TenantStore(dir);
  await store.store.load();
  assert.equal(store.store.value.migration?.status, 'rolled_back');
});

test('rollback is idempotent', async (t) => {
  const dir = await tmp(t);
  await seedMigrated(dir);
  const first = await run(dir, 'rollback');
  const second = await run(dir, 'rollback');
  assert.equal(first.alreadyRolledBack, false);
  assert.equal(second.alreadyRolledBack, true);
  assert.equal(second.status, 'rolled_back');
});

test('unknown subcommand exits non-zero', async (t) => {
  const dir = await tmp(t);
  await assert.rejects(exec(process.execPath, [tool, 'bogus', '--data-dir', dir], { timeout: 15_000 }), /未知命令/);
});

test('openStore honours ROKBOT_HOST_DATA_DIR, ROKBOT_STATE_DIR, --host-data-dir and runtime auto-detect', async (t) => {
  for (const mode of ['env', 'state', 'flag', 'autodetect']) {
    const dir = await tmp(t);
    const runtimeHostData = path.join(dir, 'runtime', 'host-data');
    await mkdir(path.join(runtimeHostData, 'agents', 'bot-img1'), { recursive: true });
    await writeFile(path.join(runtimeHostData, 'agents', 'bot-img1', 'meta.json'), '{}');
    await mkdir(path.join(runtimeHostData, 'user-memory'), { recursive: true });
    await writeFile(path.join(runtimeHostData, 'user-memory', 'legacy.txt'), 'old\n');
    await new TenantStore(dir, { hostDataDir: runtimeHostData }).load();

    // Seed post-migration files for both default and a member user.
    await writeFile(path.join(runtimeHostData, 'tenants', 'default', 'user-memory', 'new-default.txt'), 'new default\n');
    await mkdir(path.join(runtimeHostData, 'tenants', 'u_member1', 'user-memory'), { recursive: true });
    await writeFile(path.join(runtimeHostData, 'tenants', 'u_member1', 'user-memory', 'member.txt'), 'member data\n');

    let result;
    if (mode === 'env') {
      result = await runWithEnv(dir, { ROKBOT_HOST_DATA_DIR: runtimeHostData }, 'rollback');
    } else if (mode === 'state') {
      result = await runWithEnv(dir, { ROKBOT_STATE_DIR: path.join(dir, 'runtime') }, 'rollback');
    } else if (mode === 'flag') {
      result = await run(dir, 'rollback', '--host-data-dir', runtimeHostData);
    } else {
      result = await run(dir, 'rollback');
    }

    assert.equal(result.hostDataDir, runtimeHostData, mode);
    assert.equal(result.status, 'rolled_back', mode);
    assert.equal(result.mergedMemoryFiles, 2, mode);
    assert.equal(result.users.length, 2, mode);
    assert.equal(await readFile(path.join(runtimeHostData, 'user-memory', 'new-default.txt'), 'utf8'), 'new default\n');
    assert.equal(await readFile(path.join(runtimeHostData, 'user-memory', 'member.txt'), 'utf8'), 'member data\n');
  }
});

test('migrate explicitly re-migrates a rolled_back store and is idempotent when completed', async (t) => {
  const dir = await tmp(t);
  await seedMigrated(dir, { memory: 'initial\n' });
  await run(dir, 'rollback');
  await writeFile(path.join(dir, 'host-data', 'user-memory', 'while-down.txt'), 'written while rolled back\n');

  const migrated = await run(dir, 'migrate');
  assert.equal(migrated.status, 'completed');
  assert.equal(migrated.previousStatus, 'rolled_back');
  assert.equal(migrated.alreadyCompleted, false);
  assert.ok(migrated.migratedAt);
  assert.equal(
    await readFile(path.join(dir, 'host-data', 'tenants', 'default', 'user-memory', 'while-down.txt'), 'utf8'),
    'written while rolled back\n',
  );

  const second = await run(dir, 'migrate');
  assert.equal(second.status, 'completed');
  assert.equal(second.alreadyCompleted, true);
});
