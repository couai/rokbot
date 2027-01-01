import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { tailcatPaths, updateExternalTailcatConfig } from '../src/tailcat/manager.mjs';

test('updateExternalTailcatConfig validates target host:port and port 1..65535 before persisting tailcat.json', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w62-tc-cfg-'));
  try {
    const tcDir = path.join(tmpRoot, 'tc');
    const paths = tailcatPaths(tcDir);

    // Valid IPv4, hostname, IPv6 targets and valid ports succeed
    const ok1 = await updateExternalTailcatConfig({
      dir: tcDir,
      target: '127.0.0.1:18990',
      port: 8443,
    });
    assert.equal(ok1.target, '127.0.0.1:18990');
    assert.equal(ok1.port, 8443);

    const ok2 = await updateExternalTailcatConfig({
      dir: tcDir,
      target: 'host.internal:8080',
      port: '9000',
    });
    assert.equal(ok2.target, 'host.internal:8080');
    assert.equal(ok2.port, 9000);

    const ok3 = await updateExternalTailcatConfig({
      dir: tcDir,
      target: '[::1]:18990',
      port: 65535,
    });
    assert.equal(ok3.target, '[::1]:18990');
    assert.equal(ok3.port, 65535);

    const persistedBefore = fs.readFileSync(paths.configFile, 'utf8');

    // Invalid targets must throw and leave tailcat.json untouched
    const badTargets = [
      '',
      '127.0.0.1',
      '127.0.0.1:0',
      '127.0.0.1:65536',
      '127.0.0.1:abc',
      '127.0.0.1:18990\nExecStartPre=/bin/sh',
      '127.0.0.1:18990\r',
      '127.0.0.1:18990\0',
      '127.0.0.1:18990"evil',
      "127.0.0.1:18990'evil",
      '127.0.0.1:18990%n',
      '127.0.0.1:18990 extra',
      '-badhost:18990',
      'bad..host:18990',
      'http://127.0.0.1:18990',
    ];
    for (const badTarget of badTargets) {
      await assert.rejects(
        () => updateExternalTailcatConfig({ dir: tcDir, target: badTarget }),
        /target/,
        `expected target ${JSON.stringify(badTarget)} to be rejected`,
      );
    }

    // Invalid ports must throw and leave tailcat.json untouched
    const badPorts = [0, -1, 65536, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0', '65536', '8000abc', '8000%n', ''];
    for (const badPort of badPorts) {
      await assert.rejects(
        () => updateExternalTailcatConfig({ dir: tcDir, port: badPort }),
        /端口/,
        `expected port ${JSON.stringify(badPort)} to be rejected`,
      );
    }

    assert.equal(fs.readFileSync(paths.configFile, 'utf8'), persistedBefore);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
