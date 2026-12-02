// The official snapshot records what upstream published, not what these patches accept. These
// checks stop the two from silently drifting apart again (the 1.28.0-vs-1.27.0 and 97658ad-vs-7891cb0
// mismatch that motivated this file).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const json = async file => JSON.parse(await readFile(new URL(file, root), 'utf8'));
const hex40 = /^[a-f0-9]{40}$/;
const version = /^\d+\.\d+\.\d+$/;
const sha256 = /^[a-f0-9]{64}$/;

test('snapshot observations are shaped and self-consistent', async () => {
  const snap = await json('ci/official-snapshot.json');
  assert.match(snap.checkedOn, /^\d{4}-\d{2}-\d{2}$/);
  for (const channel of ['windows', 'mac', 'linuxX64', 'linuxArm64']) {
    const c = snap[channel];
    assert.match(c.version, version, `${channel}: observed version`);
    assert.match(c.supported, version, `${channel}: supported version`);
    assert.match(c.build, hex40, `${channel}: observed build`);
    assert.ok(Number.isInteger(c.archiveBytes) && c.archiveBytes > 0, `${channel}: archiveBytes`);
    assert.match(c.observedArchiveSha256, sha256, `${channel}: archive digest`);
    assert.match(c.observedAsarSha256, sha256, `${channel}: asar digest`);
    assert.ok(['supported', 'not-supported'].includes(c.patchStatus), `${channel}: patchStatus`);
  }
  assert.equal(snap.windows.observedArchiveSha256.length, 64);
  assert.match(snap.ios.version, version); assert.match(snap.ios.supported, version);
  assert.equal(snap.ios.trackId, 6794501026); assert.equal(snap.ios.store, 'us');
  if (!snap.ios.buildKnown) assert.equal(snap.ios.build, '0', 'unknown observed build must be the 0 sentinel');
  assert.match(snap.android.version, version); assert.match(snap.android.build, /^\d+$/);
  assert.match(snap.host.version, /^[a-f0-9]{7,40}$/);
  assert.match(snap.host.archiveSha256, sha256);
});

test('snapshot supported versions match the build pins', async () => {
  const snap = await json('ci/official-snapshot.json');
  const pins = {
    windows: await json('windows/patchers/desktop/supported.json'),
    mac: await json('mac/patchers/desktop/supported.json'),
    linuxX64: await json('linux/patchers/desktop/x64/supported.json'),
    linuxArm64: await json('linux/patchers/desktop/arm64/supported.json'),
    ios: await json('ios/recipes/ios/manifest.json'),
    android: await json('android/recipes/manifest.json'),
    host: await json('host/recipes/host/manifest.json'),
  };
  for (const channel of ['windows', 'mac', 'linuxX64', 'linuxArm64', 'ios', 'android']) {
    assert.equal(snap[channel].supported, pins[channel].version,
      `${channel}: snapshot "supported" is stale against its pin (update the pin or the snapshot together)`);
  }
  assert.equal(snap.ios.supportedBuild, pins.ios.build, 'ios: supported build');
  assert.equal(snap.android.supportedBuild, pins.android.build, 'android: supported build');
  assert.equal(snap.host.supported, pins.host.archive.version, 'host: supported version');
  assert.equal(snap.host.archiveUrl, pins.host.archive.url, 'host: archive url');
  assert.equal(snap.host.archiveSha256, pins.host.archive.sha256, 'host: archive digest');
  assert.equal(snap.host.boxConfigDigest, pins.host.box.configDigest, 'host: box config digest');
  assert.equal(snap.host.boxManifestDigest, pins.host.box.manifestDigest, 'host: box manifest digest');
});
