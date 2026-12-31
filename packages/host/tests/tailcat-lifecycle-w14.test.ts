import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TailcatNetworkService } from '../src/server/tailcat.js';

const MOCK_LINK = `tailcat://connect/tc${'d'.repeat(42)}?port=8000`;
const cleanupDirs: string[] = [];
const cleanupServices: TailcatNetworkService[] = [];
const origEnvDebug = process.env.ROKBOT_TAILCAT_DEBUG;
const origEnvLink = process.env.ROKBOT_TAILCAT_LINK;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

async function waitForFileContent(filePath: string, timeoutMs = 4_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8').trim();
      if (content) return content;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file ${filePath}`);
}

afterEach(async () => {
  if (origEnvDebug === undefined) {
    delete process.env.ROKBOT_TAILCAT_DEBUG;
  } else {
    process.env.ROKBOT_TAILCAT_DEBUG = origEnvDebug;
  }
  if (origEnvLink === undefined) {
    delete process.env.ROKBOT_TAILCAT_LINK;
  } else {
    process.env.ROKBOT_TAILCAT_LINK = origEnvLink;
  }
  while (cleanupServices.length > 0) {
    await cleanupServices.pop()?.close().catch(() => {});
  }
  while (cleanupDirs.length > 0) {
    fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe('tailcat lifecycle & probe cleanup', () => {
  it('cleans up probe child on SIGTERM after successful testConnection()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-probe-ok-'));
    cleanupDirs.push(tmpDir);
    const pidFile = path.join(tmpDir, 'probe.pid');
    const mockBin = path.join(tmpDir, 'rokbot-tailcat');
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  res.writeHead(404);
  res.end();
});
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 50).unref();
});
process.stdin.once('data', () => {
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    process.stdout.write(JSON.stringify({
      ready: true,
      status: { localURL: 'http://127.0.0.1:' + addr.port, path: 'direct' },
    }) + '\\n');
  });
});
`,
      { mode: 0o755 },
    );
    fs.chmodSync(mockBin, 0o755);

    process.env.ROKBOT_TAILCAT_LINK = MOCK_LINK;
    const svc = new TailcatNetworkService(tmpDir, { binaryPath: mockBin });
    cleanupServices.push(svc);

    const res = await svc.testConnection();
    expect(res.ok).toBe(true);
    expect(res.path).toBe('direct');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    expect(isPidAlive(pid)).toBe(false);
  });

  it('escalates SIGTERM to SIGKILL in testConnection() when probe ignores SIGTERM', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-probe-kill-'));
    cleanupDirs.push(tmpDir);
    const pidFile = path.join(tmpDir, 'probe.pid');
    const sigtermMarker = path.join(tmpDir, 'got-sigterm');
    const mockBin = path.join(tmpDir, 'rokbot-tailcat');
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on('SIGTERM', () => {
  fs.writeFileSync(${JSON.stringify(sigtermMarker)}, '1');
});
const server = http.createServer((req, res) => {
  res.writeHead(500);
  res.end('fail');
});
process.stdin.once('data', () => {
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    process.stdout.write(JSON.stringify({
      ready: true,
      status: { localURL: 'http://127.0.0.1:' + addr.port, path: 'relay' },
    }) + '\\n');
  });
});
`,
      { mode: 0o755 },
    );
    fs.chmodSync(mockBin, 0o755);

    process.env.ROKBOT_TAILCAT_LINK = MOCK_LINK;
    const svc = new TailcatNetworkService(tmpDir, { binaryPath: mockBin });
    cleanupServices.push(svc);

    await expect(svc.testConnection()).rejects.toThrow('Health check returned HTTP 500');
    expect(fs.existsSync(sigtermMarker)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    expect(isPidAlive(pid)).toBe(false);
  });

  it('does not force ROKBOT_TAILCAT_DEBUG=1 unless configured via env or options', async () => {
    const createDebugRecorder = (dir: string, outFile: string): string => {
      const bin = path.join(dir, 'rokbot-tailcat');
      fs.writeFileSync(
        bin,
        `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  debug: process.env.ROKBOT_TAILCAT_DEBUG ?? null,
}));
process.stdin.resume();
`,
        { mode: 0o755 },
      );
      fs.chmodSync(bin, 0o755);
      return bin;
    };

    // 1. Default: ROKBOT_TAILCAT_DEBUG must NOT be forced to '1'
    delete process.env.ROKBOT_TAILCAT_DEBUG;
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-dbg1-'));
    cleanupDirs.push(dir1);
    const out1 = path.join(dir1, 'env.json');
    const bin1 = createDebugRecorder(dir1, out1);
    const svc1 = new TailcatNetworkService(dir1, { binaryPath: bin1 });
    cleanupServices.push(svc1);
    await svc1.saveConfig({ enabled: true });
    expect(JSON.parse(await waitForFileContent(out1))).toEqual({ debug: null });
    await svc1.close();

    // 2. Inherited from process.env
    process.env.ROKBOT_TAILCAT_DEBUG = '1';
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-dbg2-'));
    cleanupDirs.push(dir2);
    const out2 = path.join(dir2, 'env.json');
    const bin2 = createDebugRecorder(dir2, out2);
    const svc2 = new TailcatNetworkService(dir2, { binaryPath: bin2 });
    cleanupServices.push(svc2);
    await svc2.saveConfig({ enabled: true });
    expect(JSON.parse(await waitForFileContent(out2))).toEqual({ debug: '1' });
    await svc2.close();

    // 3. Explicitly enabled via option when env unset
    delete process.env.ROKBOT_TAILCAT_DEBUG;
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-dbg3-'));
    cleanupDirs.push(dir3);
    const out3 = path.join(dir3, 'env.json');
    const bin3 = createDebugRecorder(dir3, out3);
    const svc3 = new TailcatNetworkService(dir3, { binaryPath: bin3, debug: true });
    cleanupServices.push(svc3);
    await svc3.saveConfig({ enabled: true });
    expect(JSON.parse(await waitForFileContent(out3))).toEqual({ debug: '1' });
    await svc3.close();

    // 4. Explicitly disabled via option overrides env
    process.env.ROKBOT_TAILCAT_DEBUG = '1';
    const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tc-dbg4-'));
    cleanupDirs.push(dir4);
    const out4 = path.join(dir4, 'env.json');
    const bin4 = createDebugRecorder(dir4, out4);
    const svc4 = new TailcatNetworkService(dir4, { binaryPath: bin4, debug: false });
    cleanupServices.push(svc4);
    await svc4.saveConfig({ enabled: true });
    expect(JSON.parse(await waitForFileContent(out4))).toEqual({ debug: null });
    await svc4.close();
  });
});
