import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeCodexCli } from '../src/main/codex-bridge.js';
import {
  BUILTIN_SOUND_NAMES,
  readSoundBase64,
  resolveSoundAssetPath,
  VALID_SOUND_NAMES,
} from '../src/main/sound-assets.js';
import { TailcatManager } from '../src/main/tailcat.js';

const tempDirs: string[] = [];
async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('TailcatManager & Codex probe & sound assets', () => {
  it('reports unavailable cleanly when explicit Tailcat binary is absent and standby when default-enabled', async () => {
    const dir = await makeTmp('rokbot-tailcat-');
    const tcMissing = new TailcatManager({ binaryPath: path.join(dir, 'missing-tailcat'), stateDir: dir });
    expect(await tcMissing.start()).toBe('unavailable');
    expect(tcMissing.getStatus().enabled).toBe(true);
    expect(tcMissing.getStatus().available).toBe(false);
    await tcMissing.stop();

    // Fake binary speaking the real rokbot-tailcat stdin/stdout JSON forward protocol
    const fakeBin = path.join(dir, 'fake-tailcat');
    await fs.writeFile(
      fakeBin,
      `#!/bin/sh\nread line\nprintf '{"ready":true,"identity":{"k":"v"},"status":{"state":"running","path":"direct","localURL":"http://127.0.0.1:45678"}}\\n'\nsleep 2\n`,
      { mode: 0o755 },
    );
    const tc = new TailcatManager({ binaryPath: fakeBin, stateDir: dir });
    expect(await tc.start()).toBe('standby');
    await tc.syncAccount({
      tailcatLink: 'tailcat://connect/tcABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789?port=18990',
      preferTailcat: true,
    });
    const deadline = Date.now() + 2000;
    while (tc.getStatus().state !== 'running' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(tc.getStatus().state).toBe('running');
    expect(tc.getLocalBaseUrl()).toBe('http://127.0.0.1:45678');
    await tc.stop();
  });

  it('probes Codex CLI gracefully when absent and detects an executable override', async () => {
    const missing = await probeCodexCli({ env: { PATH: '/nonexistent-dir' } });
    expect(missing.available).toBe(false);

    const dir = await makeTmp('rokbot-codex-');
    const fakeBin = path.join(dir, 'codex');
    await fs.writeFile(fakeBin, `#!/bin/sh\necho "codex 1.2.3"\n`, { mode: 0o755 });
    const found = await probeCodexCli({ env: { ROKBOT_CODEX_PATH: fakeBin } });
    expect(found).toEqual({ available: true, path: fakeBin, version: 'codex 1.2.3' });
  });

  it('probes nvm-style #!/usr/bin/env node wrappers under minimal GUI PATH and supports customPath/extraPaths', async () => {
    const dir = await makeTmp('rokbot-codex-node-');
    const fakeNode = path.join(dir, 'node');
    await fs.writeFile(fakeNode, `#!/bin/sh\necho "codex-cli 0.99.0"\n`, { mode: 0o755 });
    const fakeCodex = path.join(dir, 'codex');
    await fs.writeFile(fakeCodex, `#!/usr/bin/env node\nconsole.log('ignored');\n`, { mode: 0o755 });

    const viaExtra = await probeCodexCli({ env: { PATH: '/usr/bin:/bin' }, extraPaths: [fakeCodex] });
    expect(viaExtra).toEqual({ available: true, path: fakeCodex, version: 'codex-cli 0.99.0' });

    const viaCustom = await probeCodexCli({ env: { PATH: '/usr/bin:/bin' }, customPath: fakeCodex });
    expect(viaCustom).toEqual({ available: true, path: fakeCodex, version: 'codex-cli 0.99.0' });
  });

  it('resolves and reads all 5 design-tokens notification WAVs and allows custom sound', async () => {
    const soundsDir = path.resolve(import.meta.dirname, '../../packages/design-tokens/assets/sounds');
    expect(BUILTIN_SOUND_NAMES.size).toBe(5);
    expect(VALID_SOUND_NAMES.has('custom')).toBe(true);
    for (const name of BUILTIN_SOUND_NAMES) {
      const p = resolveSoundAssetPath(soundsDir, name);
      expect(p.endsWith(`${name}.wav`)).toBe(true);
      const b64 = await readSoundBase64(soundsDir, name);
      expect(Buffer.from(b64, 'base64').subarray(0, 4).toString('ascii')).toBe('RIFF');
    }
  });
});
