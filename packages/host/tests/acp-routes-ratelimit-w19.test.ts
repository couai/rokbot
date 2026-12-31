import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { MAX_BUCKETS, RateLimiter } from '../src/util/rate-limit.js';

const servers: HostServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startTestHost() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w19-host-'));
  tempDirs.push(dataDir);
  const server = createHostServer({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: true,
  });
  server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'AdminPassword!1',
  });
  await server.start(false);
  servers.push(server);

  const session = server.auth.login(
    {
      username: 'admin',
      password: 'AdminPassword!1',
      deviceName: 'W19Test',
      platform: 'desktop',
    },
    server.url,
  );
  return {
    server,
    bearerHeaders: {
      Authorization: `Bearer ${session.token}`,
    },
  };
}

describe('Host route decodeURIComponent guards & RateLimiter bounds (W19)', () => {
  it('returns 400 Bad Request instead of 500 URIError on malformed %ZZ route params', async () => {
    const { server, bearerHeaders } = await startTestHost();

    const notifRes = await fetch(`${server.url}/notifications/%ZZ/read`, {
      method: 'POST',
      headers: bearerHeaders,
    });
    expect(notifRes.status).toBe(400);

    const templateRes = await fetch(`${server.url}/templates/%ZZ`, {
      method: 'GET',
    });
    expect(templateRes.status).toBe(400);

    const canvasRes = await fetch(`${server.url}/canvas/app/%ZZ`, {
      method: 'GET',
      headers: bearerHeaders,
    });
    expect(canvasRes.status).toBe(400);

    const canvasFrameRes = await fetch(`${server.url}/canvas/app/%ZZ/frame`, {
      method: 'GET',
      headers: bearerHeaders,
    });
    expect(canvasFrameRes.status).toBe(400);
  });

  it('caps RateLimiter.record() bucket cardinality via prune() and LRU eviction', () => {
    expect(MAX_BUCKETS).toBe(10_000);

    const limiter = new RateLimiter();
    const baseMs = 1_700_000_000_000;
    const windowMs = 60_000;

    // Insert more than MAX_BUCKETS distinct keys within the active window
    for (let i = 0; i < MAX_BUCKETS + 250; i += 1) {
      limiter.record(`key-${i}`, windowMs, baseMs + i);
    }

    expect(limiter.bucketCount).toBeLessThanOrEqual(MAX_BUCKETS);
    // Oldest keys were evicted, newest keys remain tracked
    expect(limiter.peek('key-0', 1, windowMs, baseMs + MAX_BUCKETS + 250).ok).toBe(true);
    expect(limiter.peek(`key-${MAX_BUCKETS + 249}`, 1, windowMs, baseMs + MAX_BUCKETS + 250).ok).toBe(false);

    // Advance past the prune horizon (> 5 min) and record one new key: expired keys are pruned
    const laterMs = baseMs + 10 * 60_000;
    limiter.record('fresh-key', windowMs, laterMs);
    expect(limiter.bucketCount).toBe(1);
  });
});
