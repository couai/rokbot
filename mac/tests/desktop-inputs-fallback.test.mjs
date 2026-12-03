import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { macInputs, macReleases } from '../patchers/desktop/inputs.mjs';
import { windowsInputs, windowsReleases } from '../../windows/patchers/desktop/inputs.mjs';

// A fallback release may keep its pins beside its recipes (<version>/supported.json) or in a
// flat <version>.supported.json with a <version>/ directory that holds only recipes. Both must
// resolve to the same directory/recipesDir, which ci/check-inputs.mjs and the patchers rely on.

const release = version => ({ version, architecture: 'arm64', archive: { url: `https://example.invalid/${version}`, sha256: '0'.repeat(64) } });
const desktop = { mac: { input: macInputs, releases: macReleases, label: 'macOS' }, windows: { input: windowsInputs, releases: windowsReleases, label: 'Windows' } };

async function fixture(shape) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rokbot-inputs-'));
  await writeFile(path.join(root, 'supported.json'), JSON.stringify(release('1.3.0')));
  await mkdir(path.join(root, 'recipes'));
  if (shape === 'nested') {
    await mkdir(path.join(root, '1.2.3', 'recipes'), { recursive: true });
    await writeFile(path.join(root, '1.2.3', 'supported.json'), JSON.stringify(release('1.2.3')));
  } else {
    await mkdir(path.join(root, '1.6.0', 'recipes'), { recursive: true });
    await writeFile(path.join(root, '1.6.0.supported.json'), JSON.stringify(release('1.6.0')));
  }
  return root;
}

for (const [platform, impl] of Object.entries(desktop)) {
  test(`${platform}: a nested fallback keeps its own version directory and recipes`, async t => {
    const root = await fixture('nested');
    t.after(() => rm(root, { recursive: true, force: true }));
    const { directory, supported, recipesDir } = await impl.input('1.2.3', root);
    assert.equal(supported.version, '1.2.3');
    assert.equal(directory, path.join(root, '1.2.3'));
    assert.equal(recipesDir, path.join(root, '1.2.3', 'recipes'));
    assert.deepEqual((await impl.releases(root)).map(item => item.supported.version), ['1.3.0', '1.2.3']);
  });

  test(`${platform}: a flat <version>.supported.json points recipes at its own <version>/ and lists once`, async t => {
    const root = await fixture('flat');
    t.after(() => rm(root, { recursive: true, force: true }));
    const { directory, supported, recipesDir } = await impl.input('1.6.0', root);
    assert.equal(supported.version, '1.6.0');
    assert.equal(directory, path.join(root, '1.6.0'));
    // Not the recommended release's recipes/ beside supported.json.
    assert.equal(recipesDir, path.join(root, '1.6.0', 'recipes'));
    assert.deepEqual((await impl.releases(root)).map(item => item.supported.version), ['1.3.0', '1.6.0']);
  });

  test(`${platform}: recipesDir:null opts a release out of recipes entirely`, async t => {
    const root = await fixture('flat');
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(path.join(root, '1.6.0.supported.json'), JSON.stringify({ ...release('1.6.0'), recipesDir: null }));
    assert.equal((await impl.input('1.6.0', root)).recipesDir, null);
  });
}
