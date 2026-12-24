import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

describe('Round 8: Deep Parity Host & Box Verification', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  let client: HostHttpClient;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r8-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    token = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'r8-desk', password: 'password123' },
      server.url,
    ).token;
    client = new HostHttpClient({ baseUrl: server.url, token });
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('compiles TSX source in canvas_create/canvas_update and exposes canvas_read/canvas_list', async () => {
    const created = await server.kernel.tools.execute('main', 'admin', 'canvas_create', {
      title: 'Interactive Counter',
      sourceTsx: `
        import { useState, mount } from 'react';
        function Counter() {
          const [n, setN] = useState(1);
          return <button onClick={() => setN(n + 1)}>Count: {n}</button>;
        }
        mount('#root', () => <Counter />);
      `,
      visibility: 'public',
    });
    expect(created.isError).toBeUndefined();
    const out = created.output as { id: string; canvasUrl: string; appUrl: string; visibility: string };
    expect(out.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.visibility).toBe('public');
    expect(out.canvasUrl).toBe(`rokbot://app/v1/canvas/${out.id}`);

    const readRes = await server.kernel.tools.execute('main', 'admin', 'canvas_read', { canvasId: out.id });
    const readOut = readRes.output as { html: string; sourceTsx: string };
    expect(readOut.html).toContain('Count:');
    expect(readOut.sourceTsx).toContain('useState');

    const bad = await server.kernel.tools.execute('main', 'admin', 'canvas_create', {
      title: 'Broken TSX',
      sourceTsx: 'const x = <div ;',
    });
    expect(bad.isError).toBe(true);
    expect(String((bad.output as { error: string }).error)).toContain('TSX compile error');

    const listed = await server.kernel.tools.execute('main', 'admin', 'canvas_list', {});
    const listOut = listed.output as { canvases: Array<{ id: string }> };
    expect(listOut.canvases.some((c) => c.id === out.id)).toBe(true);
  });

  it('supports Admin /model/reload, setAgentUnread(isUnread), per-notification read, and cross-agent send_file guard', async () => {
    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ password: 'password123' }),
    });
    expect(loginRes.status).toBe(200);
    const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    const reloadRes = await fetch(`${server.url}/admin/api/model/reload`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(reloadRes.status).toBe(200);
    const reloadJson = (await reloadRes.json()) as { ok: boolean; configured: boolean };
    expect(reloadJson.ok).toBe(true);

    const ag = (await client.request('POST', '/api/createAgent', { body: { name: 'UnreadBot' } })) as {
      agent: { id: string };
    };
    const rUnread = await client.request('POST', '/api/setAgentUnread', {
      body: { id: ag.agent.id, isUnread: true },
    });
    expect(rUnread).toBeNull();
    expect(server.db.getAgentRecord(ag.agent.id)?.hasUnread).toBe(true);

    const notifId = uuid();
    server.db.db
      .prepare(
        'INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(notifId, server.db.listUsers()[0]!.id, ag.agent.id, 'reply', 'UnreadBot', 'hello', `rokbot-local://agent/${ag.agent.id}`, new Date().toISOString(), Date.now());

    const singleRead = await fetch(`${server.url}/notifications/${notifId}/read`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(singleRead.status).toBe(200);
    const notifList = (await (await fetch(`${server.url}/notifications`, {
      headers: { Authorization: `Bearer ${token}` },
    })).json()) as Array<{ id: string; read: boolean }>;
    expect(notifList.find((n) => n.id === notifId)?.read).toBe(true);

    // Block cross-agent send_file
    const otherAttDir = path.join(server.db.agentsDir, ag.agent.id, 'attachments');
    fs.mkdirSync(otherAttDir, { recursive: true });
    const secretFile = path.join(otherAttDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'top-secret');
    const crossAgent = await server.kernel.tools.execute('main', 'admin', 'send_file', { path: secretFile });
    expect(crossAgent.isError).toBe(true);
    expect(String((crossAgent.output as { error: string }).error)).toMatch(/access denied/i);
  });
});
