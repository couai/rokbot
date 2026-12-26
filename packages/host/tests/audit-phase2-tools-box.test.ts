import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { deriveEndpointsFromBox, type RegisteredBoxRecord } from '../src/box/registry.js';
import { BoxUpdaterService } from '../src/box/updater.js';
import { BoxManager } from '../src/box/client.js';
import { HostDatabase } from '../src/storage/db.js';
import { classifyAutoReviewAction } from '../src/kernel/auto-review.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Phase 2 audit regressions: tools, security boundaries, and Box runtime', () => {
  it('blocks await_shell under high-risk shell guardrails and localToolPermission=never', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-audit-p2-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const hiRisk = await classifyAutoReviewAction({
      db: server.db,
      connectors: server.connectors,
      router: server.kernel.router,
      agentId: 'main',
      userId: admin.id,
      toolName: 'await_shell',
      args: { command: 'rm -rf /workspace' },
    });
    expect(hiRisk.decision).toBe('ask');
    expect(hiRisk.source).toBe('heuristic');

    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'never' });
    const review = server.kernel.tools.checkAutoReview('main', admin.id, 'await_shell', { command: 'ls' }, 'req-1');
    expect(review.blocked).toBe(true);
  });

  it('restricts highRiskCommandApprovalEnabled override strictly to admin accounts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-audit-p2-hr-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const member = server.auth.createUser({
      username: 'member1',
      displayName: 'Member 1',
      password: 'password123',
      role: 'member',
    });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 1. Default is true -> admin high-risk command triggers heuristic guardrail
    expect(server.db.getHostSettings(admin.id).highRiskCommandApprovalEnabled).toBe(true);
    const defaultAdminCheck = await classifyAutoReviewAction({
      db: server.db,
      connectors: server.connectors,
      router: server.kernel.router,
      agentId: 'main',
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'rm -rf /workspace/tmp' },
    });
    expect(defaultAdminCheck.decision).toBe('ask');
    expect(defaultAdminCheck.source).toBe('heuristic');

    // 2. Non-admin member cannot disable it
    const memberRes = server.db.setHostSettings(member.id, 'member', { highRiskCommandApprovalEnabled: false });
    expect(memberRes.settings.highRiskCommandApprovalEnabled).toBe(true);
    expect(server.db.getHostSettings(admin.id).highRiskCommandApprovalEnabled).toBe(true);

    // 3. Admin non-boolean value throws badRequest
    expect(() =>
      server.db.setHostSettings(admin.id, 'admin', { highRiskCommandApprovalEnabled: 'no' }),
    ).toThrow(/boolean/i);

    // 4. Admin disables highRiskCommandApprovalEnabled -> bypasses guardrail for admin ONLY, NOT member
    const adminRes = server.db.setHostSettings(admin.id, 'admin', { highRiskCommandApprovalEnabled: false });
    expect(adminRes.settings.highRiskCommandApprovalEnabled).toBe(false);

    const adminRmCheck = await classifyAutoReviewAction({
      db: server.db,
      connectors: server.connectors,
      router: server.kernel.router,
      agentId: 'main',
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'rm -rf /workspace/tmp' },
    });
    expect(adminRmCheck.source).not.toBe('heuristic');

    const adminSudoCheck = await classifyAutoReviewAction({
      db: server.db,
      connectors: server.connectors,
      router: server.kernel.router,
      agentId: 'main',
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'sudo systemctl status rokbot' },
    });
    expect(adminSudoCheck.source).not.toBe('heuristic');

    const memberRmCheck = await classifyAutoReviewAction({
      db: server.db,
      connectors: server.connectors,
      router: server.kernel.router,
      agentId: 'main',
      userId: member.id,
      toolName: 'box_exec',
      args: { command: 'rm -rf /workspace/tmp' },
    });
    expect(memberRmCheck.decision).toBe('ask');
    expect(memberRmCheck.source).toBe('heuristic');
  });

  it('denies reading host.db, host.db-wal, and host.db-shm in HostLocalBoxClient', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-audit-p2-hdb-'));
    const wsDir = path.join(tmpDir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const dbFile = path.join(tmpDir, 'host.db');
    fs.writeFileSync(dbFile, 'secret-sqlite-bytes');
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const client = new HostLocalBoxClient({
      workspaceRoot: wsDir,
      agentHomeDir: path.join(tmpDir, 'home'),
      hostDataDir: tmpDir,
      allowedRoots: [tmpDir],
      fullFs: true,
      guiEnabled: false,
      blockedPaths: [],
    });

    await expect(client.readFileChunk(dbFile, 0, 128)).rejects.toThrow(/protected/i);
    await expect(client.readFileChunk(`${dbFile}-wal`, 0, 128)).rejects.toThrow(/protected/i);
    await expect(client.readFileChunk(`${dbFile}-shm`, 0, 128)).rejects.toThrow(/protected/i);
  });

  it('fixes proactive_schedule_hint SQL column (custom_hint) and canvasId queries in render_pdf/oasis', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-audit-p2-sql-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const proRes = await server.kernel.tools.execute('main', admin.id, 'proactive_schedule_hint', {
      promptHint: 'Remind me about standup',
      enabled: true,
    });
    expect(proRes.isError).toBeFalsy();
    const row = server.db.db
      .prepare('SELECT custom_hint, enabled FROM proactive_configs WHERE agent_id = ?')
      .get('main') as { custom_hint: string; enabled: number };
    expect(row.custom_hint).toBe('Remind me about standup');
    expect(row.enabled).toBe(1);

    const now = Date.now();
    server.db.db
      .prepare(
        'INSERT INTO canvases (id, agent_id, user_id, title, html, source_tsx, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('cv-1', 'main', admin.id, 'Q4 Report', '<h1>Hello Canvas</h1><p>World</p>', '', now, now);

    const pdfRes = await server.kernel.tools.execute('main', admin.id, 'render_pdf', {
      canvasId: 'cv-1',
      fileName: '../../etc/evil-report.pdf',
      sendToChat: false,
    });
    expect(pdfRes.isError).toBeFalsy();
    const pdfPath = String((pdfRes.output as Record<string, unknown>).path ?? '');
    expect(pdfPath.startsWith(path.join(server.db.agentsDir, 'main', 'attachments') + path.sep)).toBe(true);
    expect(fs.existsSync(pdfPath)).toBe(true);
  });

  it('honors custom windowPort, vncPort, and desktopVncPort in deriveEndpointsFromBox', () => {
    const rec: RegisteredBoxRecord = {
      id: 'custom-ports',
      name: 'Custom Ports',
      kind: 'local',
      builtin: false,
      enabled: true,
      isDefault: false,
      hasDesktop: true,
      endpoint: {
        host: '127.0.0.1',
        execPort: 13370,
        windowPort: 13390,
        vncPort: 16081,
        desktopVncPort: 16080,
      },
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const derived = deriveEndpointsFromBox(rec);
    expect(derived?.execBaseUrl).toBe('http://127.0.0.1:13370');
    expect(derived?.windowBaseUrl).toBe('http://127.0.0.1:13390');
    expect(derived?.vncBaseUrl).toBe('http://127.0.0.1:16081');
    expect(derived?.desktopVncBaseUrl).toBe('http://127.0.0.1:16080');
  });

  it('falls back to ROKBOT_BOX_UPSTREAM_IMAGE and ROKBOT_BOX_CONTAINER when box_updater_config stores empty strings', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-audit-p2-upd-'));
    const db = new HostDatabase(tmpDir);
    const boxManager = new BoxManager(db);
    const prevImg = process.env.ROKBOT_BOX_UPSTREAM_IMAGE;
    const prevName = process.env.ROKBOT_BOX_CONTAINER;
    cleanups.push(() => {
      if (prevImg === undefined) delete process.env.ROKBOT_BOX_UPSTREAM_IMAGE;
      else process.env.ROKBOT_BOX_UPSTREAM_IMAGE = prevImg;
      if (prevName === undefined) delete process.env.ROKBOT_BOX_CONTAINER;
      else process.env.ROKBOT_BOX_CONTAINER = prevName;
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    process.env.ROKBOT_BOX_UPSTREAM_IMAGE = 'ghcr.io/example/box:v9';
    process.env.ROKBOT_BOX_CONTAINER = 'custom-box-container';
    db.setJsonScope('box_updater_config', { upstreamImage: '', containerName: '', autoCheck: false });

    const updater = new BoxUpdaterService(db, boxManager);
    const cfg = updater.getConfig();
    expect(cfg.upstreamImage).toBe('ghcr.io/example/box:v9');
    expect(cfg.containerName).toBe('custom-box-container');
    expect(cfg.autoCheck).toBe(false);
  });

  it('enforces user scoping on load_skill and search_transcripts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-audit-p2-sec-'));
    const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const member = server.auth.createUser({ username: 'bob', password: 'password123', role: 'member' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const now = Date.now();
    server.db.db
      .prepare(
        "INSERT INTO agents (id, owner_user_id, name, is_group, created_at_ms, updated_at_ms) VALUES ('bob-bot', ?, 'BobBot', 0, ?, ?)",
      )
      .run(member.id, now, now);
    server.db.db
      .prepare(
        "INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms) VALUES ('sk-admin-priv', 'main', 'SecretAdminSkill', 'priv', 'TOPSECRET', ?, 0, ?, ?)",
      )
      .run(admin.id, now, now);
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'adm-secret',
      role: 'assistant',
      content: 'Admin confidential token XYZ-999',
      timestampMs: now,
    });

    const skillRes = await server.kernel.tools.execute('bob-bot', member.id, 'load_skill', {
      skillId: 'sk-admin-priv',
    });
    expect(skillRes.isError).toBe(true);

    const searchRes = await server.kernel.tools.execute('bob-bot', member.id, 'search_transcripts', {
      query: 'confidential',
      agentId: 'main',
    });
    expect(searchRes.isError).toBe(true);
  });
});
