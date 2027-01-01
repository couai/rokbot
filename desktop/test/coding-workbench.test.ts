import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CodexAppServerClient,
  discoverLocalCodexSessions,
  mapCodexPermissionConfig,
  normalizeEffort,
} from '../src/main/coding-workbench/codex-app-server.js';
import { CodingWorkbenchService, type WorkbenchEvent } from '../src/main/coding-workbench/index.js';
import { EmbeddedWorkbenchHttpServer } from '../src/main/coding-workbench/remote-server.js';
import {
  createGitCheckpoint,
  createGitWorktree,
  getGitDiff,
  removeGitWorktree,
  revertToGitCheckpoint,
} from '../src/main/coding-workbench/workspace.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';
import { connectRawWebSocket } from '../src/main/raw-ws.js';

const execFileAsync = promisify(execFile);

const FAKE_SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let activeTurn = null;
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'fake-codex/0.175.0' } });
    return;
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    if (msg.params.approvalPolicy === 'on-failure') {
      send({ id: msg.id, error: { code: -32600, message: 'unknown variant on-failure' } });
      return;
    }
    send({ id: msg.id, result: { thread: { id: (msg.params && msg.params.threadId) || 'thr-fake-1' } } });
    return;
  }
  if (msg.method === 'turn/start') {
    if (msg.params.approvalPolicy === 'on-failure') {
      send({ id: msg.id, error: { code: -32600, message: 'unknown variant on-failure' } });
      return;
    }
    activeTurn = 'turn-fake-1';
    send({ id: msg.id, result: { turn: { id: activeTurn } } });
    send({ method: 'turn/started', params: { threadId: msg.params.threadId, turn: { id: activeTurn } } });
    const prompt = (msg.params.input && msg.params.input[0] && msg.params.input[0].text) || '';
    const hasLocalImage = Array.isArray(msg.params.input) && msg.params.input.some((it) => it && it.type === 'localImage');
    if (prompt.includes('IMAGE_TEST')) {
      send({ method: 'item/completed', params: { item: { id: 'msg-img', type: 'agentMessage', text: 'hasImage=' + hasLocalImage } } });
      send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: activeTurn, status: 'completed' } } });
      return;
    }
    if (prompt.includes('PERM_TEST')) {
      send({
        id: 'srv-perm-1',
        method: 'item/permissions/requestApproval',
        params: { permissions: { network: { enabled: true } }, reason: 'Allow network' },
      });
      return;
    }
    if (prompt.includes('INPUT_TEST')) {
      send({
        id: 'srv-ui-1',
        method: 'item/tool/requestUserInput',
        params: {
          threadId: msg.params.threadId,
          turnId: activeTurn,
          itemId: 'q-item-1',
          isBlocking: true,
          questions: [{ id: 'framework', header: 'Choice', question: 'Which framework?', isOther: true, isSecret: false, options: [{ label: 'React', description: 'UI lib' }] }],
        },
      });
      return;
    }
    if (prompt.includes('APPROVE_TEST')) {
      send({
        id: 'srv-req-1',
        method: 'item/commandExecution/requestApproval',
        params: { command: ['echo', 'hello'], cwd: msg.params.cwd, reason: 'Run echo test' },
      });
      return;
    }
    if (prompt.includes('INTERRUPT_TEST')) {
      send({ method: 'item/agentMessage/delta', params: { itemId: 'msg-int', delta: 'working...' } });
      return;
    }
    send({ method: 'item/agentMessage/delta', params: { itemId: 'msg-1', delta: 'Hello ' } });
    send({ method: 'item/agentMessage/delta', params: { itemId: 'msg-1', delta: 'world!' } });
    send({ method: 'item/completed', params: { item: { id: 'msg-1', type: 'agentMessage', text: 'Hello world!' } } });
    send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: activeTurn, status: 'completed' } } });
    return;
  }
  if (msg.method === 'turn/interrupt') {
    send({ id: msg.id, result: {} });
    send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: 'interrupted' } } });
    return;
  }
  if (msg.id === 'srv-req-1') {
    const decision = msg.result && msg.result.decision;
    send({ method: 'item/completed', params: { item: { id: 'msg-app', type: 'agentMessage', text: 'decision=' + decision } } });
    send({ method: 'turn/completed', params: { threadId: 'thr-fake-1', turn: { id: activeTurn, status: 'completed' } } });
    return;
  }
  if (msg.id === 'srv-perm-1') {
    const scope = msg.result && msg.result.scope;
    send({ method: 'item/completed', params: { item: { id: 'msg-perm', type: 'agentMessage', text: 'permScope=' + scope } } });
    send({ method: 'turn/completed', params: { threadId: 'thr-fake-1', turn: { id: activeTurn, status: 'completed' } } });
    return;
  }
  if (msg.id === 'srv-ui-1') {
    const ans = (msg.result && msg.result.answers && msg.result.answers.framework && msg.result.answers.framework.answers && msg.result.answers.framework.answers[0]) || '';
    send({ method: 'item/completed', params: { item: { id: 'msg-ui', type: 'agentMessage', text: 'answer=' + ans } } });
    send({ method: 'turn/completed', params: { threadId: 'thr-fake-1', turn: { id: activeTurn, status: 'completed' } } });
  }
});
`;

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

describe('Coding Workbench', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
    }
  });

  it('never produces on-failure across all permission modes and validates efforts', () => {
    const modes = ['default', 'acceptEdits', 'plan', 'fullAccess', 'unknown'] as const;
    for (const mode of modes) {
      const cfg = mapCodexPermissionConfig(mode, '/tmp/proj');
      expect(cfg.approvalPolicy).not.toBe('on-failure');
      expect(['untrusted', 'on-request', 'never']).toContain(cfg.approvalPolicy);
    }
    expect(mapCodexPermissionConfig('default', '/tmp/p')).toMatchObject({
      approvalPolicy: 'untrusted',
      sandbox: 'workspace-write',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/tmp/p'], networkAccess: false },
    });
    expect(mapCodexPermissionConfig('acceptEdits', '/tmp/p')).toMatchObject({
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: ['/tmp/p'], networkAccess: true },
    });
    expect(mapCodexPermissionConfig('plan', '/tmp/p')).toMatchObject({
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      sandboxPolicy: { type: 'readOnly' },
    });
    expect(mapCodexPermissionConfig('fullAccess', '/tmp/p')).toMatchObject({
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });

    expect(normalizeEffort('high')).toBe('high');
    expect(normalizeEffort('XHIGH')).toBe('xhigh');
    expect(normalizeEffort('ultra')).toBeUndefined();
    expect(normalizeEffort(undefined)).toBeUndefined();
  });

  it('streams deltas, handles approval round-trip, and interrupts turns against fake JSON-RPC server', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-wb-data-'));
    const projDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-wb-proj-'));
    tempDirs.push(dataDir, projDir);

    const scriptPath = path.join(dataDir, 'fake-codex.cjs');
    await fs.writeFile(scriptPath, FAKE_SERVER_SCRIPT, 'utf8');

    const events: WorkbenchEvent[] = [];
    const service = new CodingWorkbenchService(dataDir, (ev) => events.push(ev), {
      codexExecutable: process.execPath,
      codexArgs: [scriptPath],
    });

    try {
      const proj = await service.addProject(projDir);
      const thread = await service.createThread({
        projectId: proj.id,
        engine: 'codex',
        permissionMode: 'acceptEdits',
      });

      // 1. Streaming completion
      await service.sendTurn({ threadId: thread.id, prompt: 'Say hi' });
      await waitFor(() =>
        events.find((e) => e.type === 'turn_completed' && e.threadId === thread.id && e.status === 'completed'),
      );
      expect(events.some((e) => e.type === 'item_delta' && e.delta === 'Hello ')).toBe(true);
      let snap = await service.getSnapshot();
      expect(snap.threads[0]?.items.some((i) => i.kind === 'assistant' && i.text === 'Hello world!')).toBe(true);

      // 2. Approval round-trip
      events.length = 0;
      await service.sendTurn({ threadId: thread.id, prompt: 'APPROVE_TEST' });
      const approvalEv = await waitFor(() =>
        events.find((e) => e.type === 'approval_requested' && e.threadId === thread.id),
      );
      expect(approvalEv.approval?.id).toBe(`${thread.id}:srv-req-1`);
      expect(service.resolveApproval(`${thread.id}:srv-req-1`, 'accept')).toBe(true);
      await waitFor(() =>
        events.find((e) => e.type === 'turn_completed' && e.threadId === thread.id && e.status === 'completed'),
      );
      snap = await service.getSnapshot();
      expect(snap.threads[0]?.items.some((i) => i.kind === 'assistant' && i.text === 'decision=accept')).toBe(true);

      // 3. Interrupt
      events.length = 0;
      await service.sendTurn({ threadId: thread.id, prompt: 'INTERRUPT_TEST' });
      await waitFor(() => events.find((e) => e.type === 'item_delta' && e.delta === 'working...'));
      await service.interruptThread(thread.id);
      snap = await service.getSnapshot();
      expect(snap.threads[0]?.status).toBe('interrupted');

      // 4. localImage delivery
      events.length = 0;
      await service.sendTurn({
        threadId: thread.id,
        prompt: 'IMAGE_TEST',
        images: [{ name: 'dot.png', mimeType: 'image/png', dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }],
      });
      await waitFor(() => events.find((e) => e.type === 'turn_completed' && e.threadId === thread.id && e.status === 'completed'));
      snap = await service.getSnapshot();
      expect(snap.threads[0]?.items.some((i) => i.kind === 'assistant' && i.text === 'hasImage=true')).toBe(true);

      // 5. permissions approval round-trip
      events.length = 0;
      await service.sendTurn({ threadId: thread.id, prompt: 'PERM_TEST' });
      await waitFor(() =>
        events.find((e) => e.type === 'approval_requested' && e.approval?.id === `${thread.id}:srv-perm-1`),
      );
      expect(service.resolveApproval(`${thread.id}:srv-perm-1`, 'acceptForSession')).toBe(true);
      await waitFor(() => events.find((e) => e.type === 'turn_completed' && e.threadId === thread.id && e.status === 'completed'));
      snap = await service.getSnapshot();
      expect(snap.threads[0]?.items.some((i) => i.kind === 'assistant' && i.text === 'permScope=session')).toBe(true);

      // 6. requestUserInput round-trip
      events.length = 0;
      await service.sendTurn({ threadId: thread.id, prompt: 'INPUT_TEST' });
      await waitFor(() =>
        events.find((e) => e.type === 'approval_requested' && e.approval?.id === `${thread.id}:srv-ui-1`),
      );
      expect(service.resolveApproval(`${thread.id}:srv-ui-1`, 'accept', { framework: 'React' })).toBe(true);
      await waitFor(() => events.find((e) => e.type === 'turn_completed' && e.threadId === thread.id && e.status === 'completed'));
      snap = await service.getSnapshot();
      expect(snap.threads[0]?.items.some((i) => i.kind === 'assistant' && i.text === 'answer=React')).toBe(true);
    } finally {
      service.dispose();
    }
  });

  it('captures staged+unstaged+untracked diffs, creates .gitignore-safe checkpoints/reverts, and manages external worktrees', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-wb-git-'));
    const wtBase = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-wb-wt-'));
    tempDirs.push(repo, wtBase);

    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
    await fs.writeFile(path.join(repo, '.gitignore'), 'ignored.txt\n', 'utf8');
    await fs.writeFile(path.join(repo, 'app.txt'), 'v1\n', 'utf8');
    await fs.writeFile(path.join(repo, 'ignored.txt'), 'keep-me\n', 'utf8');
    await execFileAsync('git', ['add', '-A'], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });

    // Create checkpoint before changes
    const cp = await createGitCheckpoint(repo, 'thr1', 'cp1');
    expect(cp?.treeHash).toMatch(/^[0-9a-f]{40}$/);

    // Make staged change + untracked change
    await fs.writeFile(path.join(repo, 'app.txt'), 'v2-staged\n', 'utf8');
    await execFileAsync('git', ['add', 'app.txt'], { cwd: repo });
    await fs.writeFile(path.join(repo, 'extra.txt'), 'new-file\n', 'utf8');

    const diffs = await getGitDiff(repo);
    expect(diffs.some((d) => d.path === 'app.txt' && d.patch.includes('+v2-staged'))).toBe(true);
    expect(diffs.some((d) => d.path === 'extra.txt' && d.status === '?')).toBe(true);

    // Revert to checkpoint: app.txt reverts, extra.txt is removed, ignored.txt is preserved!
    await revertToGitCheckpoint(repo, cp!.treeHash);
    expect(await fs.readFile(path.join(repo, 'app.txt'), 'utf8')).toBe('v1\n');
    await expect(fs.access(path.join(repo, 'extra.txt'))).rejects.toThrow();
    expect(await fs.readFile(path.join(repo, 'ignored.txt'), 'utf8')).toBe('keep-me\n');

    // External worktree lifecycle
    const wt = await createGitWorktree(repo, 'task1', 'rokbot/task1', { worktreesBaseDir: wtBase });
    expect(wt.worktreePath.startsWith(wtBase)).toBe(true);
    expect(wt.worktreePath.startsWith(repo)).toBe(false);
    await removeGitWorktree(repo, wt.worktreePath, { branch: wt.branch, deleteBranch: true });
    await expect(fs.access(wt.worktreePath)).rejects.toThrow();
  });

  it('discovers local Codex sessions and serves embedded HTTP/SSE/WS terminal server', async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-codex-home-'));
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-wb-srv-'));
    const projDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-wb-p-'));
    tempDirs.push(fakeHome, dataDir, projDir);

    const sessionsDir = path.join(fakeHome, '.codex', 'sessions', '2026', '12', '27');
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.codex', 'session_index.jsonl'),
      `${JSON.stringify({ id: 'sess-123', thread_name: 'Refactor Router', updated_at: '2026-12-27T10:00:00Z' })}\n`,
    );
    await fs.writeFile(
      path.join(sessionsDir, 'rollout-2026-12-27-sess-123.jsonl'),
      `${JSON.stringify({ type: 'session_meta', timestamp: '2026-12-27T10:00:00Z', payload: { id: 'sess-123', cwd: projDir, git: { branch: 'main' } } })}\n` +
        `${JSON.stringify({ type: 'response_item', timestamp: '2026-12-27T10:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } })}\n`,
    );

    const found = await discoverLocalCodexSessions({ home: fakeHome, env: {} });
    expect(found).toHaveLength(1);
    expect(found[0]?.title).toBe('Refactor Router');

    const permStore = new LocalPermissionStore({
      baseDir: path.join(dataDir, 'local-exec'),
      defaultPermission: 'always',
    });
    const service = new CodingWorkbenchService(dataDir, () => {}, { permissionStore: permStore });
    const srv = new EmbeddedWorkbenchHttpServer({ service, port: 0 });
    try {
      const url = await srv.start();
      const authHeaders = { 'x-rokbot-local-token': srv.authToken };
      const uiRes = await fetch(`${url}/`, { headers: authHeaders });
      expect(uiRes.status).toBe(200);
      expect(await uiRes.text()).toContain('RokBot Coding Workbench');

      const healthRes = await fetch(`${url}/api/health`, { headers: authHeaders });
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean };
      expect(health.ok).toBe(true);

      const proj = await service.addProject(projDir);
      const thread = await service.createThread({ projectId: proj.id, title: 'Term Test' });

      // Connect WebSocket PTY terminal and run echo
      let out = '';
      let gotMarker!: () => void;
      const markerPromise = new Promise<void>((resolve) => {
        gotMarker = resolve;
      });
      const wsConn = connectRawWebSocket({
        url: `${url.replace('http://', 'ws://')}/api/terminal?threadId=${encodeURIComponent(thread.id)}&cols=80&rows=24`,
        headers: authHeaders,
        onOpen: (client) => {
          setTimeout(() => {
            client.sendText(JSON.stringify({ type: 'input', data: 'echo ROKBOT_PTY_OK\r' }));
          }, 150);
        },
        onMessage: (buf) => {
          try {
            const msg = JSON.parse(buf.toString('utf8')) as { type?: string; data?: string };
            if (msg.type === 'data' && msg.data) {
              out += msg.data;
              if (out.includes('ROKBOT_PTY_OK')) gotMarker();
            }
          } catch {
            // ignore
          }
        },
      });
      await Promise.race([
        markerPromise,
        new Promise<void>((_r, reject) => setTimeout(() => reject(new Error(`PTY timeout, output=${out}`)), 6000)),
      ]);
      wsConn.abort();
      expect(out).toContain('ROKBOT_PTY_OK');
    } finally {
      await srv.stop();
      service.dispose();
    }
  });

  const smokeEnabled = process.env.ROKBOT_CODEX_SMOKE === '1';
  (smokeEnabled ? it : it.skip)('smoke tests real codex app-server initialize + thread/start (no turn)', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-wb-smoke-'));
    tempDirs.push(cwd);
    const codexBin = process.env.ROKBOT_CODEX_PATH || path.join(os.homedir(), '.nvm/versions/node/v24.22.1/bin/codex');
    const client = new CodexAppServerClient({
      executable: codexBin,
      cwd,
      callbacks: {
        onNotification: () => {},
        onApprovalRequest: async () => 'decline',
        onExit: () => {},
      },
    });
    try {
      await client.start();
      const threadId = await client.startThread({ cwd, permissionMode: 'acceptEdits' });
      expect(threadId.length).toBeGreaterThan(0);
    } finally {
      client.close();
    }
  });
});
