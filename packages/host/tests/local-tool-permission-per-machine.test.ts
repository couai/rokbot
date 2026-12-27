import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function setupServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-perm-machine-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
  servers.push(server);
  server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);

  const admin = server.db.getUserByUsername('admin')!;
  const { token } = server.auth.pair(
    { deviceName: 'Test Desktop', platform: 'desktop', clientDeviceId: 'desk-test', password: 'password123' },
    server.url,
  );
  return { server, admin, token };
}

describe('Per-machine localToolPermission storage and resolution', () => {
  it('stores localToolPermissionMachineId under localToolPermissionByMachineId without mutating global default or leaking scalar key', async () => {
    const { server, admin } = await setupServer();

    // Seed a legacy stray key to ensure cleanup too.
    server.db.setJsonScope('global', {
      localToolPermission: 'ask',
      localToolPermissionMachineId: 'stale-id',
      localToolPermissionByMachineId: {
        'win-legacy-1': 'always',
      },
    });

    const result = server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'always',
      localToolPermissionMachineId: '4cbed630ec079a1b0f6f70e6276eef32',
    });

    expect(result.fields).toContain('localToolPermissionByMachineId');
    expect(result.fields).not.toContain('localToolPermission');
    expect(result.fields).not.toContain('localToolPermissionMachineId');

    const globalRaw = server.db.getJsonScope<Record<string, unknown>>('global', {});
    expect(globalRaw.localToolPermission).toBe('ask');
    expect(globalRaw.localToolPermissionMachineId).toBeUndefined();
    expect(globalRaw.localToolPermissionByMachineId).toEqual({
      'win-legacy-1': 'always',
      '4cbed630ec079a1b0f6f70e6276eef32': 'always',
    });
  });

  it('resolves CUA tool approval and /local/computers per registered machineId with global fallback', async () => {
    const { server, admin, token } = await setupServer();

    for (const comp of [
      { id: 'desk-always', label: 'Win Always', platform: 'win32' },
      { id: 'desk-never', label: 'Mac Never', platform: 'darwin' },
      { id: 'desk-default', label: 'Linux Default', platform: 'linux' },
    ]) {
      const reg = await fetch(`${server.url}/local/computers/register`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...comp, cuaEnabled: true }),
      });
      expect(reg.status).toBe(201);
    }

    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'always',
      localToolPermissionMachineId: 'desk-always',
    });
    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'never',
      localToolPermissionMachineId: 'desk-never',
    });

    const allowCheck = server.kernel.tools.checkAutoReview(
      'main',
      admin.id,
      'plg_cua_driver_local_exec',
      { computerId: 'desk-always', command: 'echo ok' },
    );
    expect(allowCheck.required).toBe(false);
    expect(allowCheck.blocked).not.toBe(true);

    const denyCheck = server.kernel.tools.checkAutoReview(
      'main',
      admin.id,
      'plg_cua_driver_local_exec',
      { computerId: 'desk-never', command: 'echo no' },
    );
    expect(denyCheck.blocked).toBe(true);

    const askCheck = server.kernel.tools.checkAutoReview(
      'main',
      admin.id,
      'plg_cua_driver_local_exec',
      { computerId: 'desk-default', command: 'echo ask' },
    );
    expect(askCheck.required).toBe(true);
    expect(askCheck.blocked).not.toBe(true);

    const listRes = await fetch(`${server.url}/local/computers`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      computers: Array<{ id: string; localToolPermission?: string }>;
    };
    const byId = new Map(listJson.computers.map((c) => [c.id, c.localToolPermission]));
    expect(byId.get('desk-always')).toBe('always');
    expect(byId.get('desk-never')).toBe('never');
    expect(byId.get('desk-default')).toBe('ask');
  });

  it('blocks prototype-chain keys, rejects invalid map values without wiping existing entries, and enforces local-virtual target resolution', async () => {
    const { server, admin, token } = await setupServer();

    const reg = await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-strict', label: 'Strict Win', platform: 'win32', cuaEnabled: true }),
    });
    expect(reg.status).toBe(201);

    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'never' });
    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'always',
      localToolPermissionMachineId: 'desk-strict',
    });

    // Prototype key lookup must not downgrade global 'never' to 'ask'
    const protoCheck = server.kernel.tools.checkAutoReview(
      'main',
      admin.id,
      'plg_cua_driver_local_exec',
      { computerId: 'toString', command: 'echo x' },
    );
    expect(protoCheck.blocked).toBe(true);

    // Forbidden machineId keys and invalid map values throw 400 without wiping existing entries
    expect(() =>
      server.db.setHostSettings(admin.id, 'admin', {
        localToolPermission: 'always',
        localToolPermissionMachineId: '__proto__',
      }),
    ).toThrow();
    expect(() =>
      server.db.setHostSettings(admin.id, 'admin', {
        localToolPermissionByMachineId: { 'desk-strict': 'bogus' },
      }),
    ).toThrow();
    expect(server.db.getHostSettings(admin.id).localToolPermissionByMachineId).toEqual({
      'desk-strict': 'always',
    });

    // local-virtual must resolve against the single target computer instead of bypassing its override
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'always' });
    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'never',
      localToolPermissionMachineId: 'desk-strict',
    });
    const localVirtualCheck = server.kernel.tools.checkAutoReview(
      'main',
      admin.id,
      'plg_cua_driver_local_exec',
      { computerId: 'local-virtual', command: 'echo bypass' },
    );
    expect(localVirtualCheck.blocked).toBe(true);
  });

  it('scopes member per-machine updates and getHostSettings visibility strictly to owned computers', async () => {
    const { server, admin, token: adminToken } = await setupServer();
    const member = server.auth.createUser({
      username: 'alice',
      displayName: 'Alice',
      password: 'password123',
      role: 'member',
    });
    const { token: memberToken } = server.auth.pair(
      {
        deviceName: 'Alice Desktop',
        platform: 'desktop',
        clientDeviceId: 'desk-alice',
        username: 'alice',
        password: 'password123',
      },
      server.url,
    );

    await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-admin', label: 'Admin PC', platform: 'win32', cuaEnabled: true }),
    });
    await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-alice', label: 'Alice PC', platform: 'win32', cuaEnabled: true }),
    });

    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'always',
      localToolPermissionMachineId: 'desk-admin',
    });

    // Member can update their own computer
    const memberUpdate = server.db.setHostSettings(member.id, 'member', {
      localToolPermission: 'never',
      localToolPermissionMachineId: 'desk-alice',
    });
    expect(memberUpdate.fields).toEqual(['localToolPermissionByMachineId']);
    expect(memberUpdate.userScopedOnly).toBe(true);

    // Member cannot update admin's computer
    expect(() =>
      server.db.setHostSettings(member.id, 'member', {
        localToolPermission: 'always',
        localToolPermissionMachineId: 'desk-admin',
      }),
    ).toThrow();

    // Member's getHostSettings only exposes owned machineIds
    const memberSettings = server.db.getHostSettings(member.id);
    expect(memberSettings.localToolPermissionByMachineId).toEqual({ 'desk-alice': 'never' });
  });

  it('reports and enforces per-machine permission for local-virtual box_exec and overrides generic bot defaultLevel while preserving explicit bot tool overrides', async () => {
    const { server, admin, token } = await setupServer();

    const listDefault = (await (
      await fetch(`${server.url}/local/computers`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { computers: Array<{ id: string; localToolPermission?: string }> };
    const virtualEntry = listDefault.computers.find((c) => c.id === 'local-virtual' || c.id === 'host-local');
    expect(virtualEntry).toBeTruthy();
    const boxId = virtualEntry!.id;

    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'always',
      localToolPermissionMachineId: boxId,
    });
    const allowBox = server.kernel.tools.checkAutoReview('main', admin.id, 'box_exec', { command: 'echo ok' });
    expect(allowBox.required).toBe(false);
    expect(allowBox.blocked).not.toBe(true);

    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'never',
      localToolPermissionMachineId: boxId,
    });
    const denyBox = server.kernel.tools.checkAutoReview('main', admin.id, 'box_exec', { command: 'echo no' });
    expect(denyBox.blocked).toBe(true);

    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'ask',
      localToolPermissionMachineId: boxId,
    });
    const askBox = server.kernel.tools.checkAutoReview('main', admin.id, 'box_exec', { command: 'echo ask' });
    expect(askBox.required).toBe(true);
    expect(askBox.blocked).not.toBe(true);

    const listAfter = (await (
      await fetch(`${server.url}/local/computers`, { headers: { Authorization: `Bearer ${token}` } })
    ).json()) as { computers: Array<{ id: string; localToolPermission?: string }> };
    expect(listAfter.computers.find((c) => c.id === boxId)?.localToolPermission).toBe('ask');

    // Registered computers with bot_tool_permissions row defaultLevel:'ask'
    for (const comp of [
      { id: 'desk-always', label: 'Always PC', platform: 'darwin' },
      { id: 'desk-never', label: 'Never PC', platform: 'win32' },
    ]) {
      const reg = await fetch(`${server.url}/local/computers/register`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...comp, cuaEnabled: true }),
      });
      expect(reg.status).toBe(201);
    }

    server.connectors.setBotToolPermissions('main', {
      defaultLevel: 'ask',
      tools: {},
      connectors: {},
    });
    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'always',
      localToolPermissionMachineId: 'desk-always',
    });
    server.db.setHostSettings(admin.id, 'admin', {
      localToolPermission: 'never',
      localToolPermissionMachineId: 'desk-never',
    });

    const overAskAlways = server.kernel.tools.checkAutoReview('main', admin.id, 'plg_cua_driver_local_exec', {
      computerId: 'desk-always',
      command: 'echo hi',
    });
    expect(overAskAlways.required).toBe(false);
    expect(overAskAlways.blocked).not.toBe(true);

    const overAskNever = server.kernel.tools.checkAutoReview('main', admin.id, 'plg_cua_driver_local_exec', {
      computerId: 'desk-never',
      command: 'echo hi',
    });
    expect(overAskNever.blocked).toBe(true);

    // Explicit per-bot tool override still beats per-machine permission
    server.connectors.setBotToolPermissions('main', {
      defaultLevel: 'ask',
      tools: { plg_cua_driver_local_exec: 'deny' },
      connectors: {},
    });
    const botToolDeny = server.kernel.tools.checkAutoReview('main', admin.id, 'plg_cua_driver_local_exec', {
      computerId: 'desk-always',
      command: 'echo blocked',
    });
    expect(botToolDeny.blocked).toBe(true);
  });

  it('unwraps nested body.args when forwarding POST /local/computers/:id/cua', async () => {
    const { server, token } = await setupServer();
    const reg = await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desk-args', label: 'Args PC', platform: 'darwin', cuaEnabled: true }),
    });
    expect(reg.status).toBe(201);

    const pendingPromise = fetch(`${server.url}/local/computers/desk-args/cua/pending?waitMs=2000`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    const dispatchPromise = fetch(`${server.url}/local/computers/desk-args/cua`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'computer_observe',
        args: { format: 'jpeg', quality: 75 },
      }),
    });

    const pendingJson = (await (await pendingPromise).json()) as {
      commands: Array<{ requestId: string; action: string; args: Record<string, unknown> }>;
    };
    expect(pendingJson.commands).toHaveLength(1);
    const cmd = pendingJson.commands[0]!;
    expect(cmd.action).toBe('computer_observe');
    expect(cmd.args.format).toBe('jpeg');
    expect(cmd.args.quality).toBe(75);
    expect(cmd.args.args).toBeUndefined();

    await fetch(`${server.url}/local/computers/desk-args/cua/result`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: cmd.requestId, ok: true, action: 'cua_observe' }),
    });

    const dispatchJson = (await (await dispatchPromise).json()) as { ok: boolean };
    expect(dispatchJson.ok).toBe(true);
  });
});
