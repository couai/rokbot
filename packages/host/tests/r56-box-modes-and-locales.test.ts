import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Host Box modes (none / host / remote) & public 38-locale API', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function setupHost(opts: Parameters<typeof createHostServer>[0] extends infer T ? Omit<T, 'dataDir' | 'port'> : never = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r56-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      ...opts,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'Test', platform: 'desktop', clientDeviceId: 'r56-desk', password: 'admin-password-123' },
      server.url,
    );
    const adminLogin = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
    });
    const adminCookie = (adminLogin.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return {
      tmpDir,
      server,
      token: paired.token,
      userId: paired.user.id,
      adminCookie,
      rpc: async (method: string, args: Record<string, unknown> = {}) => {
        const res = await fetch(`${server.url}/api/${method}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(args),
        });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      },
    };
  }

  it('supports No-Box mode (mode=none): hides box tools, rejects direct exec, returns disabled status & 503 VNC, updates prompt', async () => {
    const ctx = await setupHost({ boxMode: 'none' });
    const toolNames = ctx.server.kernel.tools.getToolsForAgent('main').map((t) => t.name);

    for (const hidden of [
      'box_exec',
      'await_shell',
      'box_read_file',
      'box_write_file',
      'box_list_files',
      'box_mkdir',
      'box_screenshot',
      'box_gui_action',
      'box_request_takeover',
      'box_send_file',
      'CopyToBox',
      'CopyFromBox',
    ]) {
      expect(toolNames).not.toContain(hidden);
    }
    expect(toolNames).toContain('RecallMemory');
    expect(toolNames).toContain('canvas_create');
    expect(toolNames).toContain('notes_save');

    const direct = await ctx.server.kernel.tools.execute('main', ctx.userId, 'box_exec', { command: 'echo hi' });
    expect(direct.isError).toBe(true);
    expect(String((direct.output as { error?: string }).error)).toContain('boxMode=none');

    const st = await ctx.rpc('getForeverBoxStatus', { id: 'main' });
    expect(st.status).toBe(200);
    expect(st.body.state).toBe('disabled');
    expect(st.body.mode).toBe('none');
    expect(st.body.vncUrl).toBe('');
    expect(st.body.windows).toEqual([]);
    expect(st.body.vncAvailable).toBe(false);

    const ensured = await ctx.rpc('ensureForeverBox', { id: 'main' });
    expect(ensured.body.state).toBe('disabled');
    expect(ensured.body.mode).toBe('none');

    const vncRes = await fetch(`${ctx.server.url}/vnc/desktop/vnc.html`);
    expect(vncRes.status).toBe(503);
    expect(await vncRes.text()).toContain('No-Box Mode');

    const mainAgent = ctx.server.db.getAgentRecord('main')!;
    const assembled = ctx.server.kernel.prompts.assemble({
      role: 'parent',
      speaker: mainAgent,
      conversation: mainAgent,
      userId: ctx.userId,
      boxMode: 'none',
      boxAvailable: false,
    });
    expect(assembled.prompt).toContain('boxMode=none');
    expect(assembled.prompt).toContain('**disabled**');
    const boxSection = assembled.sections.find((s) => s.key === 'remote_box')?.content ?? '';
    expect(boxSection).not.toContain('/home/box');
  });

  it('supports Host-as-Box mode (mode=host): real exec, env scrub, timeout, /workspace files, path guard, send_file/Copy*, doctor', async () => {
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-host-ws-'));
    cleanups.push(async () => {
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    process.env.ROKBOT_ADMIN_PASSWORD = 'super-secret-env-value';
    const ctx = await setupHost({
      boxMode: 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxGuiEnabled: false,
    });

    try {
      const ensured = await ctx.rpc('ensureForeverBox', { id: 'main' });
      expect(ensured.status).toBe(200);
      expect(ensured.body.state).toBe('running');
      expect(ensured.body.mode).toBe('host');
      expect(ensured.body.workspaceRoot).toBe(path.resolve(wsDir));
      expect(ensured.body.guiAvailable).toBe(false);

      // Real command exec + secret scrubbing
      const execRes = await ctx.server.kernel.tools.execute('main', ctx.userId, 'box_exec', {
        command: 'echo hello-host && printf "ENV=%s" "${ROKBOT_ADMIN_PASSWORD:-MISSING}"',
      });
      expect(execRes.isError).toBe(false);
      const out = execRes.output as { stdout: string; exitCode: number };
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toContain('hello-host');
      expect(out.stdout).toContain('ENV=MISSING');
      expect(out.stdout).not.toContain('super-secret-env-value');

      // Timeout enforcement on HostLocalBoxClient
      const hostClient = ctx.server.boxManager.getClientForAgent('main')!;
      const timeoutRes = await hostClient.exec({
        cmd: 'sleep 5',
        timeoutMs: 250,
      });
      expect(timeoutRes.timedOut).toBe(true);

      // File ops via /workspace alias
      await ctx.server.kernel.tools.execute('main', ctx.userId, 'box_mkdir', { path: '/workspace/sub' });
      const writeRes = await ctx.server.kernel.tools.execute('main', ctx.userId, 'box_write_file', {
        path: '/workspace/sub/hello.txt',
        content: 'host-box-content',
      });
      expect(writeRes.isError).toBeFalsy();
      expect(fs.readFileSync(path.join(wsDir, 'sub/hello.txt'), 'utf8')).toBe('host-box-content');

      const readRes = await ctx.server.kernel.tools.execute('main', ctx.userId, 'box_read_file', {
        path: '/workspace/sub/hello.txt',
      });
      expect((readRes.output as { content: string }).content).toBe('host-box-content');

      const listRes = await ctx.server.kernel.tools.execute('main', ctx.userId, 'box_list_files', {
        path: '/workspace/sub',
      });
      const entries = (listRes.output as { entries: Array<{ name: string }> }).entries;
      expect(entries.some((e) => e.name === 'hello.txt')).toBe(true);

      // Path guard blocks /etc/shadow, ../ traversal, and host.sqlite
      await expect(hostClient.readFileChunk('/etc/shadow')).rejects.toMatchObject({ status: 403 });
      await expect(hostClient.readFileChunk('/workspace/../../etc/passwd')).rejects.toMatchObject({ status: 403 });
      await expect(hostClient.readFileChunk(path.join(ctx.tmpDir, 'host.sqlite'))).rejects.toMatchObject({ status: 403 });

      // CopyFromBox + CopyToBox + send_file
      const copyFrom = await ctx.server.kernel.tools.execute('main', ctx.userId, 'CopyFromBox', {
        boxPath: '/workspace/sub/hello.txt',
        fileName: 'copied.txt',
      });
      expect(copyFrom.isError).toBeFalsy();
      const copiedHostPath = (copyFrom.output as { path: string }).path;
      expect(fs.readFileSync(copiedHostPath, 'utf8')).toBe('host-box-content');

      const copyTo = await ctx.server.kernel.tools.execute('main', ctx.userId, 'CopyToBox', {
        hostPath: copiedHostPath,
        boxPath: '/workspace/roundtrip.txt',
      });
      expect(copyTo.isError).toBeFalsy();
      expect(fs.readFileSync(path.join(wsDir, 'roundtrip.txt'), 'utf8')).toBe('host-box-content');

      const sent = await ctx.server.kernel.tools.execute('main', ctx.userId, 'send_file', {
        path: '/workspace/sub/hello.txt',
        caption: 'from host',
      });
      expect(sent.isError).toBeFalsy();
      expect((sent.output as { sentToChat: boolean }).sentToChat).toBe(true);

      // Admin doctor endpoint
      const docRes = await fetch(`${ctx.server.url}/admin/api/box/doctor`, {
        method: 'POST',
        headers: { Cookie: ctx.adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
        body: JSON.stringify({ agentId: 'main' }),
      });
      expect(docRes.status).toBe(200);
      const docJson = (await docRes.json()) as { ok: boolean; mode: string; doctor: { ok: boolean; mode: string; hostname: string } };
      expect(docJson.ok).toBe(true);
      expect(docJson.mode).toBe('host');
      expect(docJson.doctor.ok).toBe(true);
      expect(docJson.doctor.mode).toBe('host');
      expect(docJson.doctor.hostname.length).toBeGreaterThan(0);

      // Headless host VNC card message (admin-bound ticket succeeds; unbound/member ticket fails closed 403)
      const unboundVncRes = await fetch(
        `${ctx.server.url}/vnc/desktop/vnc.html?ticket=${ctx.server.boxManager.issueVncTicket('main', 'desktop')}`,
      );
      expect(unboundVncRes.status).toBe(403);

      const vncRes = await fetch(
        `${ctx.server.url}/vnc/desktop/vnc.html?ticket=${ctx.server.boxManager.issueVncTicket('main', 'desktop', '1', { userId: ctx.userId })}`,
      );
      expect(vncRes.status).toBe(200);
      expect(await vncRes.text()).toContain('Host Box Mode');
    } finally {
      delete process.env.ROKBOT_ADMIN_PASSWORD;
    }
  });

  it('hot-switches box mode via PUT /admin/api/box/config and reflects in diagnostics', async () => {
    const ctx = await setupHost();
    expect(ctx.server.boxManager.getMode()).toBe('remote');

    const switchNone = await fetch(`${ctx.server.url}/admin/api/box/config`, {
      method: 'PUT',
      headers: { Cookie: ctx.adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ mode: 'none' }),
    });
    expect(switchNone.status).toBe(200);
    expect(ctx.server.boxManager.getMode()).toBe('none');

    const diag1 = (await (await fetch(`${ctx.server.url}/admin/api/diagnostics`, { headers: { Cookie: ctx.adminCookie } })).json()) as { boxMode: string };
    expect(diag1.boxMode).toBe('none');

    const switchHost = await fetch(`${ctx.server.url}/admin/api/box/config`, {
      method: 'PUT',
      headers: { Cookie: ctx.adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ mode: 'host', hostGuiEnabled: false }),
    });
    expect(switchHost.status).toBe(200);
    expect(ctx.server.boxManager.getMode()).toBe('host');

    const switchRemote = await fetch(`${ctx.server.url}/admin/api/box/config`, {
      method: 'PUT',
      headers: { Cookie: ctx.adminCookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ mode: 'remote' }),
    });
    expect(switchRemote.status).toBe(200);
    expect(ctx.server.boxManager.getMode()).toBe('remote');
  });

  it('serves public unauthenticated 38-locale endpoints for Admin login screen', async () => {
    const ctx = await setupHost();
    const listRes = await fetch(`${ctx.server.url}/admin/api/locales`);
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { ok: boolean; locales: Array<{ code: string }> };
    expect(listJson.ok).toBe(true);
    expect(listJson.locales).toHaveLength(38);

    for (const code of ['ja', 'ar', 'zh-TW']) {
      const packRes = await fetch(`${ctx.server.url}/admin/api/locales/${code}`);
      expect(packRes.status).toBe(200);
      const packJson = (await packRes.json()) as { ok: boolean; code: string; messages: Record<string, string> };
      expect(packJson.ok).toBe(true);
      expect(packJson.code).toBe(code);
      expect(Object.keys(packJson.messages).length).toBeGreaterThan(0);
    }
  });
});
