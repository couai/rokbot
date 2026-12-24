import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('r63 resolveAutoReviewApproval accepts native and legacy payloads', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r63-apr-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true, keepaliveMs: 1000 });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'TestRunner', platform: 'desktop', clientDeviceId: 'r63-1', password: 'password123' },
      server.url,
    );
    token = paired.token;
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function rpc(method: string, body: Record<string, unknown>) {
    const res = await fetch(`${server.url}/api/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  }

  it('accepts {agentId, entryId, decision} and {agentId, entryId, requestId, resolution}', async () => {
    const spy = vi.spyOn(server.kernel, 'resolveApproval').mockResolvedValue(undefined);

    const r1 = await rpc('resolveAutoReviewApproval', {
      agentId: 'main',
      entryId: 'e1',
      decision: 'allow',
    });
    expect(r1.status).toBe(200);
    expect(spy).toHaveBeenNthCalledWith(1, { agentId: 'main', entryId: 'e1', decision: 'allow' });

    const r2 = await rpc('resolveAutoReviewApproval', {
      agentId: 'main',
      entryId: 'e2',
      requestId: 'req-2',
      resolution: 'approved',
    });
    expect(r2.status).toBe(200);
    expect(spy).toHaveBeenNthCalledWith(2, { agentId: 'main', entryId: 'e2', decision: 'allow' });

    const r3 = await rpc('resolveAutoReviewApproval', {
      agentId: 'main',
      entryId: 'e3',
      requestId: 'req-3',
      resolution: 'always',
    });
    expect(r3.status).toBe(200);
    expect(spy).toHaveBeenNthCalledWith(3, { agentId: 'main', entryId: 'e3', decision: 'always' });

    const r4 = await rpc('resolveConnectorGrant', {
      agentId: 'main',
      entryId: 'e4',
      requestId: 'req-4',
      resolution: 'skipped',
    });
    expect(r4.status).toBe(200);
    expect(spy).toHaveBeenNthCalledWith(4, { agentId: 'main', entryId: 'e4', decision: 'deny' });

    const r5 = await rpc('resolveCredentialRequest', {
      agentId: 'main',
      entryId: 'e5',
      requestId: 'req-5',
      resolution: 'denied',
    });
    expect(r5.status).toBe(200);
    expect(spy).toHaveBeenNthCalledWith(5, { agentId: 'main', entryId: 'e5', decision: 'deny' });
  });
});
