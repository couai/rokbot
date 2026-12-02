// Host shows a Tailcat node that runs outside the process (the macOS launchd node) without spawning its own helper.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TailcatNetwork } from '../server/tailcat.mjs';

const LINK = `tailcat://connect/tc${'a'.repeat(40)}?port=8000`;
async function setup(status, { link = LINK } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tailcat-ext-')), data = join(root, 'data'), ext = join(root, 'ext');
  const { mkdir } = await import('node:fs/promises'); await mkdir(data); await mkdir(ext);
  if (status) await writeFile(join(ext, 'status.json'), JSON.stringify(status));
  if (link) await writeFile(join(ext, 'link'), link + '\n');
  const network = await new TailcatNetwork(data, { externalDir: ext, external: { intervalMs: 20 } }).load();
  network.target = '127.0.0.1:1';
  return { root, ext, network };
}
const fresh = (extra = {}) => ({ updatedAt: new Date().toISOString(), state: 'ready', listening: true, publicKey: 'nodekey:x', error: '', ...extra });

test('external node: enabling shows its real state and link, and never spawns a helper', async () => {
  const { root, network } = await setup(fresh());
  try {
    assert.equal(network.config().state, 'disabled'); assert.equal(network.config().external, true);
    const config = await network.save({ enabled: true });
    assert.equal(config.state, 'ready'); assert.equal(config.external, true); assert.equal(config.publicKey, 'nodekey:x');
    assert.equal(network.link().link, LINK);
    assert.equal(network.listener.child, undefined, 'no tailcat helper process');
  } finally { await network.listener?.close(); await rm(root, { recursive: true }); }
});

test('external node: stale or missing status is reported as reconnecting, not ready', async () => {
  const stale = await setup(fresh({ updatedAt: new Date(Date.now() - 10 * 60000).toISOString() }));
  const missing = await setup(null, { link: '' });
  try {
    assert.equal((await stale.network.save({ enabled: true })).state, 'reconnecting');
    assert.throws(() => stale.network.link(), /not ready/);
    assert.equal((await missing.network.save({ enabled: true })).state, 'reconnecting');
  } finally { for (const s of [stale, missing]) { await s.network.listener?.close(); await rm(s.root, { recursive: true }); } }
});

test('external node: the link and relay are managed on the host machine', async () => {
  const { root, network } = await setup(fresh());
  try {
    await network.save({ enabled: true });
    await assert.rejects(network.save({ enabled: true, rotate: true }), /managed by the native node/);
    await assert.rejects(network.save({ enabled: true, relay: 'derp.example.com' }), /managed by the native node/);
    assert.equal(network.config().state, 'ready');
  } finally { await network.listener?.close(); await rm(root, { recursive: true }); }
});
