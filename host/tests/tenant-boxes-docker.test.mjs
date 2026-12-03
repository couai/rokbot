// Real Docker smoke test for TenantBoxManager (stage E, per-user boxes).
//
// Unlike tenant-boxes.test.mjs (a fake docker runner), this drives the real Docker daemon: it
// launches two users' boxes through TenantBoxManager, then inspects the running containers to
// confirm each is limited to its own bridge network and its own memory cap. Skipped when Docker is
// not reachable or the box image is not present locally, so it never pulls images in CI.
//
// The image defaults to ROKBOT_TEST_BOX_IMAGE, then rokbot-box-input:7891cb0 (this repo's local box
// input image), then node:22-alpine. Only a locally present image is used; nothing is pulled.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { TenantBoxManager } from '../deploy/tenant-box-manager.mjs';

function dockerOk() {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

function pickImage() {
  const candidates = [process.env.ROKBOT_TEST_BOX_IMAGE, 'rokbot-box-input:7891cb0', 'node:22-alpine'].filter(Boolean);
  for (const image of candidates) {
    try {
      execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 8000 });
      return image;
    } catch { /* not present locally */ }
  }
  return null;
}

const DOCKER = dockerOk();
const IMAGE = DOCKER ? pickImage() : null;
const skip = !DOCKER ? 'Docker is not available' : !IMAGE ? 'no local box image to launch' : false;

test('two users get running boxes on separate networks with their own memory caps', { skip }, async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'rokbot-box-docker-'));
  const suffix = `${process.pid}-${Date.now()}`;
  const containerPrefix = `rbprobe-box-${suffix}`;
  const networkPrefix = `rbprobe-net-${suffix}`;
  const manager = new TenantBoxManager({
    tenants: null,
    boxImage: IMAGE,
    containerPrefix,
    networkPrefix,
    // Small caps so this is cheap; memoryMb is what the inspect assertion checks.
    // The manager reads quotas from the tenant store, which is absent here, so it falls back to
    // the 2c4g default; we assert against that default.
  });
  t.after(async () => {
    await manager.stopBox('alice', { removeNetwork: true }).catch(() => {});
    await manager.stopBox('bob', { removeNetwork: true }).catch(() => {});
    await rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  const alice = await manager.ensureBox('alice');
  const bob = await manager.ensureBox('bob');
  assert.equal(alice.state, 'running');
  assert.equal(bob.state, 'running');

  const inspect = (name) =>
    JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8', timeout: 8000 }))[0];

  const a = inspect(`${containerPrefix}-alice`);
  const b = inspect(`${containerPrefix}-bob`);
  // Each is running.
  assert.equal(a.State.Running, true);
  assert.equal(b.State.Running, true);
  // Each joins only its own bridge network, and the two differ.
  const aNets = Object.keys(a.NetworkSettings.Networks);
  const bNets = Object.keys(b.NetworkSettings.Networks);
  assert.deepEqual(aNets, [`${networkPrefix}-alice`]);
  assert.deepEqual(bNets, [`${networkPrefix}-bob`]);
  assert.notEqual(aNets[0], bNets[0]);
  // The default 2c4g quota is applied: 4096 MiB = 4294967296 bytes.
  assert.equal(a.HostConfig.Memory, 4 * 1024 * 1024 * 1024);
  assert.equal(b.HostConfig.Memory, 4 * 1024 * 1024 * 1024);
  assert.equal(a.HostConfig.NanoCpus, 2 * 1e9);
  // The labels carry the user, for cleanup and quota bookkeeping.
  assert.equal(a.Config.Labels['rokbot.user'], 'alice');
  assert.equal(b.Config.Labels['rokbot.user'], 'bob');

  // Stop removes the containers and their networks.
  await manager.stopBox('alice', { removeNetwork: true });
  await manager.stopBox('bob', { removeNetwork: true });
  for (const name of [`${containerPrefix}-alice`, `${containerPrefix}-bob`]) {
    assert.throws(() => execFileSync('docker', ['inspect', name], { stdio: 'ignore', timeout: 8000 }));
  }
});

test('shared mode reuses one container across users with kernel-enforced 0711/0700 per-UID directory isolation', { skip }, async (t) => {
  const suffix = `${process.pid}-${Date.now()}-shared`;
  const containerPrefix = `rbprobe-box-${suffix}`;
  const networkPrefix = `rbprobe-net-${suffix}`;
  const manager = new TenantBoxManager({
    tenants: null,
    boxImage: IMAGE,
    containerPrefix,
    networkPrefix,
    tenantBox: {
      mode: 'shared',
      shared: {
        image: IMAGE,
        cpuLimit: 2,
        memoryMb: 2048,
        idleStopMinutes: 30,
      },
    },
  });
  t.after(async () => {
    await manager.stopSharedBox({ removeNetwork: true, removeVolume: true }).catch(() => {});
  });

  const alice = await manager.ensureBox('alice');
  const bob = await manager.ensureBox('bob');
  assert.equal(alice.effectiveMode, 'shared');
  assert.equal(bob.effectiveMode, 'shared');
  assert.equal(alice.state, 'running');
  assert.equal(bob.state, 'running');
  assert.equal(alice.containerName, `${containerPrefix}-shared`);
  assert.equal(bob.containerName, `${containerPrefix}-shared`);
  assert.notEqual(alice.isolation.uid, bob.isolation.uid);

  // Only one shared container exists for this prefix.
  const psLines = execFileSync(
    'docker',
    ['ps', '--filter', `name=^/${containerPrefix}-shared$`, '--format', '{{.Names}}'],
    { encoding: 'utf8', timeout: 8000 },
  )
    .trim()
    .split('\n')
    .filter(Boolean);
  assert.deepEqual(psLines, [`${containerPrefix}-shared`]);

  const info = JSON.parse(
    execFileSync('docker', ['inspect', `${containerPrefix}-shared`], { encoding: 'utf8', timeout: 8000 }),
  )[0];
  assert.equal(info.State.Running, true);
  assert.equal(info.HostConfig.NanoCpus, 2 * 1e9);
  assert.equal(info.HostConfig.Memory, 2048 * 1024 * 1024);
  assert.equal(info.Config.Labels['rokbot.mode'], 'shared');
  assert.ok(info.Mounts.some((m) => m.Destination === '/data/users'));

  // Real POSIX filesystem isolation proof inside the running shared container.
  const aliceCtx = manager.sharedUserContext('alice');
  const bobCtx = manager.sharedUserContext('bob');

  execFileSync(
    'docker',
    [...aliceCtx.execPrefix, 'sh', '-c', 'printf "alice-secret" > secret.txt && cat secret.txt'],
    { encoding: 'utf8', timeout: 8000 },
  );
  const aliceRead = execFileSync(
    'docker',
    [...aliceCtx.execPrefix, 'sh', '-c', 'cat /data/users/alice/secret.txt'],
    { encoding: 'utf8', timeout: 8000 },
  ).trim();
  assert.equal(aliceRead, 'alice-secret');

  // Bob cannot read Alice's file nor list /data/users (0711 root + 0700 per-user dir).
  assert.throws(() =>
    execFileSync('docker', [...bobCtx.execPrefix, 'sh', '-c', 'cat /data/users/alice/secret.txt'], {
      stdio: 'ignore',
      timeout: 8000,
    }),
  );
  assert.throws(() =>
    execFileSync('docker', [...bobCtx.execPrefix, 'sh', '-c', 'ls /data/users'], {
      stdio: 'ignore',
      timeout: 8000,
    }),
  );

  // Bob can write and read inside his own workdir.
  const bobOut = execFileSync(
    'docker',
    [...bobCtx.execPrefix, 'sh', '-c', 'printf "bob-ok" > note.txt && cat note.txt'],
    { encoding: 'utf8', timeout: 8000 },
  ).trim();
  assert.equal(bobOut, 'bob-ok');

  // Mode switch cleans up the shared container and network.
  const tr = await manager.applySettings({ mode: 'per-user' });
  assert.equal(tr.modeChanged, true);
  assert.ok(tr.stoppedContainers.includes(`${containerPrefix}-shared`));
  assert.throws(() =>
    execFileSync('docker', ['inspect', `${containerPrefix}-shared`], { stdio: 'ignore', timeout: 8000 }),
  );
  await manager.stopSharedBox({ removeNetwork: true, removeVolume: true });
});

test('advanced mode enforces local-docker pool maxContainers, perUserOverrides high quota, and FIFO queue promotion', { skip }, async (t) => {
  const suffix = `${process.pid}-${Date.now()}-adv`;
  const containerPrefix = `rbprobe-box-${suffix}`;
  const networkPrefix = `rbprobe-net-${suffix}`;
  const manager = new TenantBoxManager({
    tenants: null,
    boxImage: IMAGE,
    containerPrefix,
    networkPrefix,
    tenantBox: {
      mode: 'advanced',
      advanced: {
        provider: 'local-docker',
        externalUrl: null,
        pool: { maxContainers: 2, defaultPreset: 'standard' },
        perUserOverrides: { bob: 'high' },
      },
    },
  });
  t.after(async () => {
    await manager.stopBox('alice', { removeNetwork: true }).catch(() => {});
    await manager.stopBox('bob', { removeNetwork: true }).catch(() => {});
    await manager.stopBox('carol', { removeNetwork: true }).catch(() => {});
  });

  const alice = await manager.ensureBox('alice');
  const bob = await manager.ensureBox('bob');
  const carol = await manager.ensureBox('carol');
  assert.equal(alice.state, 'running');
  assert.equal(bob.state, 'running');
  assert.equal(carol.state, 'queued');
  assert.equal(carol.queue.position, 1);

  const inspect = (name) =>
    JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8', timeout: 8000 }))[0];

  const aInfo = inspect(`${containerPrefix}-alice`);
  const bInfo = inspect(`${containerPrefix}-bob`);
  assert.equal(aInfo.HostConfig.NanoCpus, 2 * 1e9);
  assert.equal(aInfo.HostConfig.Memory, 4096 * 1024 * 1024);
  assert.equal(bInfo.HostConfig.NanoCpus, 4 * 1e9);
  assert.equal(bInfo.HostConfig.Memory, 8192 * 1024 * 1024);
  assert.throws(() =>
    execFileSync('docker', ['inspect', `${containerPrefix}-carol`], { stdio: 'ignore', timeout: 8000 }),
  );

  // Stopping alice automatically promotes carol from the queue to a running container.
  await manager.stopBox('alice', { removeNetwork: true });
  const carolAfter = manager.statusForUser('carol');
  assert.equal(carolAfter.state, 'running');
  const cInfo = inspect(`${containerPrefix}-carol`);
  assert.equal(cInfo.State.Running, true);
  assert.equal(cInfo.HostConfig.NanoCpus, 2 * 1e9);
  assert.equal(cInfo.HostConfig.Memory, 4096 * 1024 * 1024);

  await manager.stopBox('bob', { removeNetwork: true });
  await manager.stopBox('carol', { removeNetwork: true });
});
