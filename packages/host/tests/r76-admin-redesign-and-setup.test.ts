import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService, SETUP_TOKEN_FILE } from '../src/auth/service.js';
import { HostDatabase } from '../src/storage/db.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { ADMIN_SCRIPTS } from '../src/server/admin-ui-scripts.js';
import { createHostServer } from '../src/server/app.js';

const CLI_PATH = path.resolve(import.meta.dirname, '..', 'dist', 'cli.js');

const cleanupDirs: string[] = [];

function makeTmpDir(prefix = 'rokbot-r76-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function extractInlineScripts(html: string): string[] {
  const out: string[] = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    out.push(m[1] ?? '');
  }
  return out;
}

function runCli(args: string[], opts: { env?: Record<string, string | undefined>; input?: string } = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };
  delete env.NODE_OPTIONS;
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    env,
    input: opts.input,
    encoding: 'utf8',
    timeout: 20_000,
  });
}

async function setupAndLogin(baseUrl: string, password = 'StrongPassword!123'): Promise<string> {
  const setupRes = await fetch(`${baseUrl}/admin/api/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', displayName: 'Root Admin', password }),
  });
  expect(setupRes.status).toBe(201);
  const setCookie = setupRes.headers.get('set-cookie') ?? '';
  const cookiePair = setCookie.split(';')[0] ?? '';
  expect(cookiePair).toContain('rokbot_admin=');
  return cookiePair;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe('r76 Admin UI 5-group redesign & integration', () => {
  it('compiles all inline scripts cleanly with zero external CDNs', () => {
    const scripts = extractInlineScripts(ADMIN_HTML);
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const [idx, code] of scripts.entries()) {
      expect(() => new vm.Script(code, { filename: `r76-inline-${idx}.js` })).not.toThrow();
    }
    expect(ADMIN_HTML).not.toMatch(/https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|fonts\.googleapis\.com)/i);
  });

  it('defines exact 5 nav groups and 15 unique page items with privacy toggle & mobile backdrop', () => {
    const navGroupsMatch = ADMIN_SCRIPTS.match(/function navGroups\(\) \{[\s\S]*?\n  \}/);
    expect(navGroupsMatch).toBeTruthy();
    const fnBody = navGroupsMatch![0]!;
    const groups = vm.runInNewContext(`(${fnBody.replace('function navGroups()', 'function()')})()`, {
      t: (zh: string) => zh,
    }) as Array<{ label: string; items: Array<{ id: string; label: string; icon: string }> }>;

    expect(groups.length).toBe(5);
    expect(groups.map((g) => g.label)).toEqual([
      '工作台',
      '模型与能力',
      'Bot 与自动化',
      '执行与接入',
      '安全与系统',
    ]);
    const allIds = groups.flatMap((g) => g.items.map((it) => it.id));
    expect(allIds).toEqual([
      'overview', 'usage', 'tasks',
      'models', 'media', 'memory', 'connectors',
      'bots', 'webhooks',
      'execution', 'devices', 'updates',
      'users', 'audit', 'diagnostics',
    ]);
    expect(new Set(allIds).size).toBe(15);

    for (const id of allIds) {
      expect(ADMIN_HTML).toContain(`data-page="${id}"`);
    }
    expect(ADMIN_SCRIPTS).toContain('id="sbPrivacyBtn"');
    expect(ADMIN_SCRIPTS).toContain('togglePrivacy');
    expect(ADMIN_SCRIPTS).toContain('data-private="1"');
    expect(ADMIN_HTML).toContain('[data-privacy="1"] [data-private]');
    expect(ADMIN_SCRIPTS).toContain('mobile-backdrop');
    expect(ADMIN_SCRIPTS).toContain('id="mobileBackdrop"');
  });

  it('supports hash router aliases, extSubTab sync, zh-CN/zh-TW fmtTokens, and dual-mode confirmModal', () => {
    const state = {
      lang: 'zh-CN',
      subTab: {} as Record<string, string>,
      connSubTab: 'connectors',
      extSubTab: 'connectors',
      diagSubTab: 'system',
      auditSubTab: 'rules',
      tasksSubTab: 'board',
      modelsSubTab: 'providers',
    };
    const VALID_PAGES = [
      'overview', 'usage', 'tasks', 'bots', 'models', 'media', 'memory',
      'connectors', 'webhooks', 'execution', 'devices', 'updates',
      'users', 'audit', 'diagnostics',
    ];
    const fmtTokensFn = ADMIN_SCRIPTS.match(/function fmtTokens\(n\) \{[\s\S]*?\n  \}/)?.[0];
    const syncTabFn = ADMIN_SCRIPTS.match(/function _syncPageSubTab\(page, tab\) \{[\s\S]*?\n  \}/)?.[0];
    const parseHashFn = ADMIN_SCRIPTS.match(/function parseHashRoute\(rawHash\) \{[\s\S]*?\n  \}/)?.[0];
    const confirmFn = ADMIN_SCRIPTS.match(/function confirmModal\([\s\S]*?\n  \}/)?.[0];
    expect(fmtTokensFn && syncTabFn && parseHashFn && confirmFn).toBeTruthy();

    let capturedModalTitle = '';
    let capturedModalBody = '';
    const sandbox = {
      state,
      VALID_PAGES,
      window: { location: { hash: '' } },
      t: (zh: string) => zh,
      esc: (s: unknown) =>
        String(s ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;'),
      openModal: (title: string, bodyHtml: string) => {
        capturedModalTitle = title;
        capturedModalBody = bodyHtml;
      },
      document: { getElementById: () => null },
      toast: () => {},
    };
    vm.runInNewContext(`${fmtTokensFn}\n${syncTabFn}\n${parseHashFn}\n${confirmFn}`, sandbox);

    const parseHashRoute = (sandbox as Record<string, unknown>).parseHashRoute as (
      h: string,
    ) => { page: string; tab: string; token: string };
    const _syncPageSubTab = (sandbox as Record<string, unknown>)._syncPageSubTab as (p: string, t: string) => void;
    const fmtTokens = (sandbox as Record<string, unknown>).fmtTokens as (n: number) => string;
    const confirmModal = (sandbox as Record<string, unknown>).confirmModal as (...args: unknown[]) => void;

    expect(parseHashRoute('#/network')).toMatchObject({ page: 'devices', tab: '' });
    expect(parseHashRoute('#/plugins')).toMatchObject({ page: 'connectors', tab: 'plugins' });
    expect(parseHashRoute('#/skills')).toMatchObject({ page: 'connectors', tab: 'skills' });
    expect(parseHashRoute('#/setup?token=RBK-ABCD-1234-EFGH')).toMatchObject({
      page: 'setup',
      token: 'RBK-ABCD-1234-EFGH',
    });

    _syncPageSubTab('connectors', 'skills');
    expect(state.subTab.connectors).toBe('skills');
    expect(state.connSubTab).toBe('skills');
    expect(state.extSubTab).toBe('skills');

    state.lang = 'zh-CN';
    expect(fmtTokens(12_345)).toBe('1.2 万');
    expect(fmtTokens(150_000_000)).toBe('1.50 亿');
    state.lang = 'zh-TW';
    expect(fmtTokens(25_000)).toBe('2.5 万');
    expect(fmtTokens(200_000_000)).toBe('2.00 亿');
    state.lang = 'en';
    expect(fmtTokens(12_345)).toBe('12.3K');
    expect(fmtTokens(2_500_000)).toBe('2.50M');

    // Object form escapes message
    confirmModal({ title: 'Obj Title', message: '<b>raw</b>', danger: true });
    expect(capturedModalTitle).toBe('Obj Title');
    expect(capturedModalBody).toContain('&lt;b&gt;raw&lt;/b&gt;');
    expect(capturedModalBody).toContain('btn-danger-solid');

    // Positional form preserves HTML body used by ops modals
    confirmModal('Pos Title', '<strong>safe</strong>', () => {}, { danger: true, confirmLabel: 'Go' });
    expect(capturedModalTitle).toBe('Pos Title');
    expect(capturedModalBody).toContain('<strong>safe</strong>');
    expect(capturedModalBody).toContain('Go');
  });
});

describe('r76 Setup Token lifecycle & Admin API contracts', () => {
  it('manages 0600 setup-token file lifecycle in AuthService', () => {
    const dir = makeTmpDir();
    const db = new HostDatabase(dir);
    try {
      const auth = new AuthService(db);
      const token = auth.getOrCreateSetupToken();
      expect(token).toMatch(/^RBK-[A-Z0-9-]+$/);

      const tokPath = path.join(dir, SETUP_TOKEN_FILE);
      expect(fs.existsSync(tokPath)).toBe(true);
      const stat = fs.statSync(tokPath);
      expect(stat.mode & 0o777).toBe(0o600);

      // Idempotent read
      expect(auth.getOrCreateSetupToken()).toBe(token);
      // Case/hyphen normalization
      expect(auth.verifySetupToken(token.toLowerCase().replace(/-/g, ''))).toBe(true);
      expect(auth.verifySetupToken('RBK-WRONG-TOKEN-0000')).toBe(false);

      // setupFirstRun clears setup-token file
      auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'StrongPassword!123' });
      expect(fs.existsSync(tokPath)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('enforces setup token for remote requests, allows loopback, and blocks replay', async () => {
    const dir = makeTmpDir();
    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    await server.start(false);
    try {
      const auth = server.auth;
      const validToken = auth.getOrCreateSetupToken();

      // Local status & session before setup
      const localSess = await (await fetch(`${server.url}/admin/api/session`)).json() as Record<string, unknown>;
      expect(localSess.initialized).toBe(false);
      expect(localSess.isLocalRequest).toBe(true);
      expect(localSess.setupTokenRequired).toBe(false);

      const localStatus = await (await fetch(`${server.url}/admin/api/status`)).json() as Record<string, unknown>;
      expect(localStatus.isLocalRequest).toBe(true);
      expect(localStatus.setupTokenRequired).toBe(false);

      // Remote status & session via x-forwarded-for
      const remoteHdrs = { 'x-forwarded-for': '203.0.113.10' };
      const remoteSess = await (
        await fetch(`${server.url}/admin/api/session`, { headers: remoteHdrs })
      ).json() as Record<string, unknown>;
      expect(remoteSess.isLocalRequest).toBe(false);
      expect(remoteSess.setupTokenRequired).toBe(true);

      const remoteStatus = await (
        await fetch(`${server.url}/admin/api/status`, { headers: remoteHdrs })
      ).json() as Record<string, unknown>;
      expect(remoteStatus.isLocalRequest).toBe(false);
      expect(remoteStatus.setupTokenRequired).toBe(true);

      // Remote POST /setup without token -> 403
      const noTokRes = await fetch(`${server.url}/admin/api/setup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-rokbot-csrf': '1',
          'x-forwarded-for': '203.0.113.10',
        },
        body: JSON.stringify({ username: 'admin', password: 'StrongPassword!123' }),
      });
      expect(noTokRes.status).toBe(403);

      // Remote POST /setup with wrong token -> 403
      const badTokRes = await fetch(`${server.url}/admin/api/setup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-rokbot-csrf': '1',
          'x-forwarded-for': '203.0.113.10',
        },
        body: JSON.stringify({
          username: 'admin',
          password: 'StrongPassword!123',
          setupToken: 'RBK-XXXX-YYYY-ZZZZ',
        }),
      });
      expect(badTokRes.status).toBe(403);

      // Remote POST /setup with valid token (lowercase, stripped hyphens) -> 201
      const okRes = await fetch(`${server.url}/admin/api/setup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-rokbot-csrf': '1',
          'x-forwarded-for': '203.0.113.10',
        },
        body: JSON.stringify({
          username: 'admin',
          password: 'StrongPassword!123',
          setupToken: validToken.toLowerCase().replace(/-/g, ''),
        }),
      });
      expect(okRes.status).toBe(201);

      // Replay -> 409 (wait: remote without token returns 403 first unless token omitted on loopback)
      const replayLocal = await fetch(`${server.url}/admin/api/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
        body: JSON.stringify({ username: 'admin2', password: 'StrongPassword!123' }),
      });
      expect(replayLocal.status).toBe(409);
    } finally {
      await server.stop();
    }
  });

  it('serves overview moduleSummaries, usage report, tasks, proactive, skills, automations, media-config, notifications, and profile APIs', async () => {
    const dir = makeTmpDir();
    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    await server.start(false);
    try {
      const cookie = await setupAndLogin(server.url);
      const authHeaders = {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'x-rokbot-csrf': '1',
      };

      // Overview returns moduleSummaries
      const ov = await (await fetch(`${server.url}/admin/api/overview`, { headers: authHeaders })).json() as Record<string, unknown>;
      expect(ov.moduleSummaries).toBeDefined();
      expect(typeof ov.moduleSummaries).toBe('object');

      // Usage report returns report + filterOptions
      const usage = await (await fetch(`${server.url}/admin/api/usage/report?range=7d`, { headers: authHeaders })).json() as Record<string, unknown>;
      expect(usage.ok).toBe(true);
      expect(usage.filterOptions).toBeDefined();

      // Tasks overview & proactive settings/history
      const tasks = await (await fetch(`${server.url}/admin/api/tasks/overview`, { headers: authHeaders })).json() as Record<string, unknown>;
      expect(tasks.ok).toBe(true);
      expect(Array.isArray(tasks.bots)).toBe(true);
      expect(tasks.proactive).toBeDefined();

      const proGet = await (await fetch(`${server.url}/admin/api/proactive/settings`, { headers: authHeaders })).json() as Record<string, unknown>;
      expect(proGet.ok).toBe(true);

      const proPut = await fetch(`${server.url}/admin/api/proactive/settings`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ enabled: true, maxDailyPerBot: 5 }),
      });
      expect(proPut.status).toBe(200);
      const proPutJson = await proPut.json() as { ok: boolean; settings: { maxDailyPerBot: number } };
      expect(proPutJson.ok).toBe(true);
      expect(proPutJson.settings.maxDailyPerBot).toBe(5);

      const proHist = await (await fetch(`${server.url}/admin/api/proactive/history`, { headers: authHeaders })).json() as Record<string, unknown>;
      expect(proHist.ok).toBe(true);
      expect(Array.isArray(proHist.history)).toBe(true);

      // Skills CRUD
      const skCreate = await fetch(`${server.url}/admin/api/skills`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'Test Skill', description: 'desc', content: '# Hello', published: true }),
      });
      expect(skCreate.status).toBe(201);
      const skJson = await skCreate.json() as { ok: boolean; skill: { id: string; name: string } };
      expect(skJson.skill.name).toBe('Test Skill');

      const skList = await (await fetch(`${server.url}/admin/api/skills`, { headers: authHeaders })).json() as { skills: Array<{ id: string }> };
      expect(skList.skills.some((s) => s.id === skJson.skill.id)).toBe(true);

      const skPatch = await fetch(`${server.url}/admin/api/skills/${encodeURIComponent(skJson.skill.id)}`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ name: 'Updated Skill' }),
      });
      expect(skPatch.status).toBe(200);
      expect(((await skPatch.json()) as { skill: { name: string } }).skill.name).toBe('Updated Skill');

      const skDel = await fetch(`${server.url}/admin/api/skills/${encodeURIComponent(skJson.skill.id)}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      expect(skDel.status).toBe(200);

      // Automations CRUD + run
      const autoCreate = await fetch(`${server.url}/admin/api/automations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          agentId: 'main',
          name: 'Daily Digest',
          triggerType: 'manual',
          prompt: 'Summarize today',
          enabled: true,
        }),
      });
      expect(autoCreate.status).toBe(201);
      const autoJson = await autoCreate.json() as { ok: boolean; automation: { id: string; name: string } };
      expect(autoJson.automation.name).toBe('Daily Digest');

      const autoList = await (await fetch(`${server.url}/admin/api/automations`, { headers: authHeaders })).json() as { automations: Array<{ id: string }> };
      expect(autoList.automations.some((a) => a.id === autoJson.automation.id)).toBe(true);

      const autoPatch = await fetch(`${server.url}/admin/api/automations/${encodeURIComponent(autoJson.automation.id)}`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ name: 'Daily Digest v2' }),
      });
      expect(autoPatch.status).toBe(200);

      const autoRun = await fetch(`${server.url}/admin/api/automations/${encodeURIComponent(autoJson.automation.id)}/run`, {
        method: 'POST',
        headers: authHeaders,
      });
      expect(autoRun.status).toBe(200);

      const autoDel = await fetch(`${server.url}/admin/api/automations/${encodeURIComponent(autoJson.automation.id)}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      expect(autoDel.status).toBe(200);

      // Media config keeps stt & tts strictly independent, redacts apiKey, preserves on blank PUT
      const mcPut1 = await fetch(`${server.url}/admin/api/media-config`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          stt: { enabled: true, provider: 'demo', model: 'whisper-1', apiKey: 'sk-stt-secret' },
          tts: { enabled: false, provider: 'demo', model: 'tts-1', voice: 'nova', apiKey: 'sk-tts-secret' },
        }),
      });
      expect(mcPut1.status).toBe(200);
      const mcGet1 = await (await fetch(`${server.url}/admin/api/media-config`, { headers: authHeaders })).json() as {
        config: { stt: Record<string, unknown>; tts: Record<string, unknown> };
      };
      expect(mcGet1.config.stt.apiKey).toBeUndefined();
      expect(mcGet1.config.tts.apiKey).toBeUndefined();
      expect(mcGet1.config.stt.hasApiKey).toBe(true);
      expect(mcGet1.config.tts.hasApiKey).toBe(true);
      expect(mcGet1.config.stt.enabled).toBe(true);
      expect(mcGet1.config.tts.enabled).toBe(false);

      // Update only tts.voice & send blank stt.apiKey -> must preserve existing stt key and keep stt enabled
      const mcPut2 = await fetch(`${server.url}/admin/api/media-config`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          stt: { apiKey: '' },
          tts: { voice: 'echo' },
        }),
      });
      expect(mcPut2.status).toBe(200);
      const mcGet2 = await (await fetch(`${server.url}/admin/api/media-config`, { headers: authHeaders })).json() as {
        config: { stt: Record<string, unknown>; tts: Record<string, unknown> };
      };
      expect(mcGet2.config.stt.hasApiKey).toBe(true);
      expect(mcGet2.config.stt.enabled).toBe(true);
      expect(mcGet2.config.tts.hasApiKey).toBe(true);
      expect(mcGet2.config.tts.voice).toBe('echo');

      // POST /media-config/test
      const mcTest = await (
        await fetch(`${server.url}/admin/api/media-config/test`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ kind: 'stt', config: { enabled: true, provider: 'demo' } }),
        })
      ).json() as { ok: boolean; kind: string; latencyMs: number; message: string };
      expect(mcTest.ok).toBe(true);
      expect(mcTest.kind).toBe('stt');
      expect(typeof mcTest.latencyMs).toBe('number');
      expect(typeof mcTest.message).toBe('string');

      // POST /notifications/test
      const notifTest = await (
        await fetch(`${server.url}/admin/api/notifications/test`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ title: 'Ping', body: 'Hello' }),
        })
      ).json() as { ok: boolean; deliveredClients: number };
      expect(notifTest.ok).toBe(true);
      expect(typeof notifTest.deliveredClients).toBe('number');

      // PATCH /profile updates displayName & password with currentPassword check
      const profName = await fetch(`${server.url}/admin/api/profile`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ displayName: 'Renamed Admin' }),
      });
      expect(profName.status).toBe(200);
      expect(((await profName.json()) as { user: { displayName: string } }).user.displayName).toBe('Renamed Admin');

      const badPw = await fetch(`${server.url}/admin/api/profile`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ currentPassword: 'wrong', newPassword: 'NewPassword!456' }),
      });
      expect(badPw.status).toBeGreaterThanOrEqual(400);

      const okPw = await fetch(`${server.url}/admin/api/profile`, {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ currentPassword: 'StrongPassword!123', newPassword: 'NewPassword!456' }),
      });
      expect(okPw.status).toBe(200);
    } finally {
      await server.stop();
    }
  });
});

describe('r76 native CLI commands (admin, config, doctor)', () => {
  it('supports admin status/setup-token/setup/reset and refuses plaintext --password', () => {
    expect(fs.existsSync(CLI_PATH)).toBe(true);
    const dir = makeTmpDir('rokbot-r76-cli-');

    const refused = runCli(['admin', 'setup', '--data', dir, '--password', 'insecure']);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/plaintext --password/i);

    const statusBefore = runCli(['admin', 'status', '--data', dir, '--json']);
    expect(statusBefore.status).toBe(0);
    expect(JSON.parse(statusBefore.stdout).initialized).toBe(false);

    const tokRes = runCli(['admin', 'setup-token', '--data', dir, '--json']);
    expect(tokRes.status).toBe(0);
    const tokJson = JSON.parse(tokRes.stdout);
    expect(tokJson.token).toMatch(/^RBK-/);

    const setupRes = runCli(['admin', 'setup', '--data', dir, '--username', 'admin', '--password-stdin', '--json'], {
      input: 'CliPassword!123\n',
    });
    expect(setupRes.status).toBe(0);
    expect(JSON.parse(setupRes.stdout).ok).toBe(true);

    const statusAfter = runCli(['admin', 'status', '--data', dir, '--json']);
    expect(statusAfter.status).toBe(0);
    expect(JSON.parse(statusAfter.stdout).initialized).toBe(true);

    const resetRes = runCli(['admin', 'reset', '--data', dir, '--username', 'admin', '--password-stdin', '--json'], {
      input: 'CliPassword!456\n',
    });
    expect(resetRes.status).toBe(0);
    expect(JSON.parse(resetRes.stdout).ok).toBe(true);
  });

  it('supports config show/model/box/network, refuses plaintext --api-key, and runs doctor --json', () => {
    const dir = makeTmpDir('rokbot-r76-cfg-');

    const refusedKey = runCli([
      'config', 'model', '--data', dir, '--provider-name', 'Test', '--base-url', 'https://api.example.com/v1', '--model', 'gpt-4o', '--api-key', 'sk-plain',
    ]);
    expect(refusedKey.status).not.toBe(0);
    expect(refusedKey.stderr).toMatch(/plaintext --api-key/i);

    const cfgShow = runCli(['config', 'show', '--data', dir, '--json']);
    expect(cfgShow.status).toBe(0);
    expect(() => JSON.parse(cfgShow.stdout)).not.toThrow();

    const cfgModel = runCli(
      [
        'config', 'model', '--data', dir,
        '--provider-name', 'OpenAI Test',
        '--base-url', 'https://api.openai.com/v1',
        '--model', 'gpt-4o-mini',
        '--api-key-stdin',
        '--set-default',
        '--json',
      ],
      { input: 'sk-stdin-secret\n' },
    );
    expect(cfgModel.status).toBe(0);
    expect(JSON.parse(cfgModel.stdout).ok).toBe(true);

    const cfgBox = runCli(['config', 'box', '--data', dir, '--mode', 'host', '--json']);
    expect(cfgBox.status).toBe(0);
    expect(JSON.parse(cfgBox.stdout).mode).toBe('host');

    const cfgNet = runCli(['config', 'network', '--data', dir, '--time-zone', 'Asia/Shanghai', '--json']);
    expect(cfgNet.status).toBe(0);
    expect(JSON.parse(cfgNet.stdout).ok).toBe(true);

    const docRes = runCli(['doctor', '--data', dir, '--json']);
    expect([0, 1]).toContain(docRes.status);
    const doc = JSON.parse(docRes.stdout);
    expect(doc.checks).toHaveProperty('node');
    expect(doc.checks).toHaveProperty('sqlite');
    expect(doc.checks).toHaveProperty('admin');
    expect(doc.checks).toHaveProperty('model');
    expect(doc.checks).toHaveProperty('box');
  });
});
