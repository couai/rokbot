import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('BoxManager.getConfig empty string env fallback (#334)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(envOverrides: Record<string, string | undefined>) {
    const prevEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(envOverrides)) {
      prevEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue334-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    return { server };
  }

  it('falls back to ROKBOT_BOX_* env vars when stored box_config contains empty strings', async () => {
    const { server } = await setupHost({
      ROKBOT_BOX_MODE: 'local',
      ROKBOT_BOX_EXEC_URL: 'http://box:1337',
      ROKBOT_BOX_WINDOW_URL: 'http://box:1339',
      ROKBOT_BOX_VNC_URL: 'http://box:6081',
      ROKBOT_BOX_DESKTOP_VNC_URL: 'http://box:6080',
      ROKBOT_BOX_TOKEN: 'env-secret-box-token',
    });

    server.db.setJsonScope('box_config', {
      mode: 'local',
      remoteExecUrl: '',
      remoteWindowUrl: '',
      remoteVncUrl: '',
      remoteDesktopVncUrl: '',
      remoteToken: '',
    });

    const cfg = server.boxManager.getConfig();
    expect(cfg.remoteExecUrl).toBe('http://box:1337');
    expect(cfg.remoteWindowUrl).toBe('http://box:1339');
    expect(cfg.remoteVncUrl).toBe('http://box:6081');
    expect(cfg.remoteDesktopVncUrl).toBe('http://box:6080');
    expect(cfg.remoteToken).toBe('env-secret-box-token');

    const resolved = server.boxManager.resolveBoxForAgent('main');
    expect(resolved.kind).toBe('box');
    if (resolved.kind === 'box') {
      expect(resolved.endpoint.token).toBe('env-secret-box-token');
    }
  });

  it('preserves explicit non-empty box_config values over env defaults', async () => {
    const { server } = await setupHost({
      ROKBOT_BOX_MODE: 'local',
      ROKBOT_BOX_EXEC_URL: 'http://box:1337',
      ROKBOT_BOX_TOKEN: 'env-secret-box-token',
    });

    server.db.setJsonScope('box_config', {
      mode: 'remote',
      remoteExecUrl: 'http://custom-box:1337',
      remoteToken: 'stored-override-token',
    });

    const cfg = server.boxManager.getConfig();
    expect(cfg.mode).toBe('remote');
    expect(cfg.remoteExecUrl).toBe('http://custom-box:1337');
    expect(cfg.remoteToken).toBe('stored-override-token');
  });
});
