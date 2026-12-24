import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CodexAppServerClient,
  mapCodexPermissionConfig,
  normalizeEffort,
} from '../src/main/coding-workbench/codex-app-server.js';
import { CodingWorkbenchService, type WorkbenchEvent } from '../src/main/coding-workbench/index.js';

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
      expect(approvalEv.approval?.id).toBe('srv-req-1');
      expect(service.resolveApproval('srv-req-1', 'accept')).toBe(true);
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
    } finally {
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
