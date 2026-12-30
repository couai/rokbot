import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHostServer } from '../src/server/app.js';
import { recentHarmonyRuns } from '../src/storage/harmony-runs.js';

describe('HarmonyOS NEXT on the TypeScript Host', () => {
  it('requires a password, preserves native identity, and serves authenticated, signed update ranges', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-harmony-'));
    const delivered: Array<Record<string, unknown>> = [];
    const host = createHostServer({
      dataDir: dir, port: 0, forceDemoLlm: true,
      fetchImpl: async (input, options) => {
        if (!input.startsWith('https://push-api.cloud.huawei.com/')) throw new Error('unexpected remote request');
        delivered.push(JSON.parse(String(options.body)) as Record<string, unknown>);
        return Response.json({ code: '80000000' });
      },
    });
    try {
      const user = host.auth.setupFirstRun({ username: 'admin', password: 'harmony-test-password' });
      await host.start(false);
      const call = (endpoint: string, init?: RequestInit) => fetch(host.url + endpoint, init);
      const csrf = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' };
      const session = await call('/admin/api/login', { method: 'POST', headers: csrf,
        body: JSON.stringify({ username: 'admin', password: 'harmony-test-password' }) });
      expect(session.status).toBe(200);
      const admin = { ...csrf, Cookie: session.headers.get('set-cookie')!.split(';')[0]! };
      expect((await call('/admin/api/harmony/pairing', { method: 'POST', headers: admin })).status).toBe(404);
      const install = { platform: 'desktop', clientKind: 'harmonyos', deviceName: 'Harmony', clientDeviceId: 'harmony-test' };
      const login = (credentials: Record<string, string>) => call('/connect/pair', {
        method: 'POST', headers: csrf,
        body: JSON.stringify({ ...install, ...credentials }),
      });
      expect((await login({ pairingKey: '123456' })).status).toBe(410);
      expect((await login({ password: 'invalid-password' })).status).toBe(401);

      const [bot] = host.db.listOwnedAgentRecords(user.id);
      const id = bot!.id;
      host.db.updateAgentFields(id, { isRunning: true });
      host.db.updateAgentFields(id, { isRunning: false });
      expect(recentHarmonyRuns(host.db, id)).toEqual([]);

      const credentials = { username: 'admin', password: 'harmony-test-password' };
      const first = await login(credentials);
      expect(first.status).toBe(201);
      const legacy = await first.json() as { token: string; deviceId: string };
      host.db.db.prepare("UPDATE devices SET platform = 'desktop', admin_trusted = 0 WHERE id = ?").run(legacy.deviceId);
      expect((await call('/connect/status', { headers: { Authorization: 'Bearer ' + legacy.token } })).status).toBe(401);

      const paired = await login(credentials);
      expect(paired.status).toBe(201);
      const { token, deviceId } = await paired.json() as { token: string; deviceId: string };
      expect(deviceId).toBe(legacy.deviceId);
      expect(host.db.getDeviceById(deviceId)).toMatchObject({ adminTrusted: true, platform: 'harmonyos' });
      const device = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
      expect(await (await call('/connect/status', { headers: device })).json()).toMatchObject({ platform: 'harmonyos', connected: true });
      expect(host.boxManager.isHarmonyVncDevice(deviceId, user.id)).toBe(true);
      expect((await call('/local/exec/nodes', { headers: device })).status).toBe(403);

      const agents = await call('/api/listAgents', { method: 'POST', headers: device, body: '{}' });
      expect(agents.status).toBe(200);
      expect((await call('/local/boxes', { headers: device })).status).toBe(200);
      expect((await call('/local/bots/' + id + '/box', { headers: device })).status).toBe(200);
      host.db.updateAgentFields(id, { isRunning: true });
      host.db.mutateAgentTask(id, { op: 'create', title: 'Harmony progress test' });
      host.db.updateAgentFields(id, { isRunning: false });
      expect(await (await call('/local/tasks/' + id + '?history=1', { headers: device })).json()).toMatchObject({
        snapshot: { recentRuns: [{ state: 'ended', plan: { steps: [{ title: 'Harmony progress test' }] } }] },
      });
      const prompt = 'Hello from HarmonyOS';
      expect(await (await call('/api/sendPrompt', { method: 'POST', headers: device,
        body: JSON.stringify({ agentId: id, clientNonce: 'harmony-test-prompt-1', prompt }) })).json()).toMatchObject({ accepted: true });
      await host.kernel.drainAgent(id);
      expect(host.db.getTranscriptTail(id).entries.some((entry) => entry.kind === 'send-message')).toBe(true);
      const secret = { name: 'HARMONY_TEST', value: 'test-only-value' };
      expect((await call('/local/secrets', { method: 'POST', headers: device, body: JSON.stringify({ ...secret, scope: 'global' }) })).status).toBe(201);
      const list = await (await call('/local/secrets?scope=global', { headers: device })).text();
      expect(list).toContain(secret.name);
      expect(list).not.toContain(secret.value);

      const permissions = '/local/agents/' + id + '/tool-permissions';
      const rules = { tools: { conn_example__lookup: 'ask' } };
      expect(await (await call(permissions, { method: 'PUT', headers: device, body: JSON.stringify(rules) })).json())
        .toMatchObject(rules);
      expect((await call('/local/harmony/connector-permissions', { method: 'PUT', headers: device, body: '{}' })).status)
        .toBe(404);
      const externalPath = path.join(dir, 'private.txt');
      fs.writeFileSync(externalPath, 'outside agent attachments');
      expect((await call('/api/readAttachmentChunk', { method: 'POST', headers: device,
        body: JSON.stringify({ agentId: id, path: externalPath, sourcePath: externalPath }) })).status).toBe(403);

      const accountKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
      const push = await call('/admin/api/harmony/push', { method: 'PUT', headers: admin, body: JSON.stringify({
        serviceAccount: { projectId: 'test-project', keyId: 'test-key', subAccount: 'test-account', privateKey: accountKey },
      }) });
      expect(push.status).toBe(200);
      expect((await call('/local/device', { method: 'PUT', headers: device, body: JSON.stringify({
        kind: 'desktop', pushCapable: true, push: { provider: 'huawei', huaweiToken: 'test-device-token' },
      }) })).status).toBe(200);
      const message = { notificationId: 'same-event', title: 'RokBot', body: 'Test' };
      await host.push.dispatchToUserDevices(user.id, message);
      await host.push.dispatchToUserDevices(user.id, message);
      expect(delivered).toHaveLength(1);

      const upload = await call('/admin/api/harmony/releases?filename=test.hap&versionName=2.0.0&versionCode=200',
        { method: 'POST', headers: { ...admin, 'Content-Type': 'application/octet-stream' }, body: 'abcdef' });
      expect(upload.status).toBe(200);
      const feed = '/local/updates/harmony.json';
      expect((await call(feed)).status).toBe(401);
      const manifest = await (await call(feed, { headers: device })).json() as {
        schema: string; latest: { downloadUrl: string }; publicKeyPem: string; signature: string;
      };
      expect(manifest.schema).toBe('rokbot-harmony-update/v1');
      const fields = ['schema', 'track', 'available', 'versionName', 'versionCode', 'bundleName', 'sizeBytes',
        'sha256', 'releaseNotes', 'downloadUrl', 'appGalleryUrl', 'enterpriseInstallUrl', 'publishedAt',
        'version', 'build', 'bundleId', 'size', 'latest'];
      expect(verify('sha256', Buffer.from(JSON.stringify(manifest, fields)), createPublicKey(manifest.publicKeyPem),
        Buffer.from(manifest.signature, 'base64'))).toBe(true);
      const file = await fetch(manifest.latest.downloadUrl, { headers: { ...device, Range: 'bytes=1-3' } });
      expect(file.status).toBe(206);
      expect(await file.text()).toBe('bcd');
      expect(host.db.deleteAgents([id])).toEqual([id]);
      expect(recentHarmonyRuns(host.db, id)).toEqual([]);
    } finally {
      await host.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
