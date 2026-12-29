import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorkerToolStep } from '../src/kernel/worker/execution.js';
import { WorkerDelegation } from '../src/kernel/worker-delegation.js';
import { createHostServer } from '../src/server/app.js';
import { upsertVaultSecret } from '../src/storage/vault.js';

function createGroupFixture(opts?: {
  boxMode?: 'host' | 'none' | 'remote';
  remoteExecUrl?: string;
}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-group-box-id-'));
  const workspace = path.join(dataDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const server = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm: true,
    boxMode: opts?.boxMode ?? 'host',
    ...(opts?.boxMode === 'host' || !opts?.boxMode
      ? { hostBoxGuiEnabled: false, hostBoxWorkspaceDir: workspace, hostBoxWorkspaceIsolation: 'shared' as const, hostBoxFullFs: false }
      : {}),
    ...(opts?.remoteExecUrl ? { boxExecUrl: opts.remoteExecUrl } : {}),
  });
  onTestFinished(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const { id: userId } = server.auth.setupFirstRun({ password: 'test-password' });
  const { db, kernel, boxManager, connectors } = server;
  const main = db.getAgentRecord('main')!;
  for (const name of ['Author', 'Reviewer']) {
    db.insertAgent({ ...main, id: name, name, isActive: false });
  }
  db.insertAgent({ ...main, id: 'room', name: 'Room', isActive: false, isGroup: true }, ['main', 'Author', 'Reviewer']);
  return { server, db, kernel, boxManager, connectors, userId, workspace, dataDir };
}

it('checks machine-specific permission denial against speaker resolved box rather than global boxMode', () => {
  const { db, kernel, boxManager, userId } = createGroupFixture({ boxMode: 'host' });

  // Register a remote box bound only to Author while global mode is host.
  const box = boxManager.addRegisteredBox({
    id: 'box-strict',
    name: 'Strict Remote Box',
    kind: 'remote',
    endpoint: { execUrl: 'http://127.0.0.1:19999' },
    enabled: true,
    isDefault: false,
  });
  boxManager.setBotBinding('Author', box.id);

  // Global host-local is allowed, boxd-primary is denied.
  db.setHostSettings(userId, 'admin', {
    localToolPermissionByMachineId: {
      'host-local': 'always',
      'boxd-primary': 'never',
    },
  });

  const authorCheck = kernel.tools.checkAutoReview(
    'Author', userId, 'box_exec', { command: 'echo hi' }, undefined, 'room',
  );
  expect(authorCheck.blocked).toBe(true);

  const reviewerCheck = kernel.tools.checkAutoReview(
    'Reviewer', userId, 'box_exec', { command: 'echo hi' }, undefined, 'room',
  );
  expect(reviewerCheck.blocked).not.toBe(true);
  expect(reviewerCheck.required).toBe(false);

  // Explicit per-boxId denial overrides allowed boxd-primary.
  db.setHostSettings(userId, 'admin', {
    localToolPermissionByMachineId: {
      'host-local': 'always',
      'boxd-primary': 'always',
      'box-strict': 'never',
    },
  });
  const strictBoxCheck = kernel.tools.checkAutoReview(
    'Author', userId, 'box_exec', { command: 'echo hi' }, undefined, 'room',
  );
  expect(strictBoxCheck.blocked).toBe(true);

  // Reverse direction: global mode is remote (allowed), Author bound to host (denied).
  boxManager.updateConfig({ mode: 'remote', remoteExecUrl: 'http://127.0.0.1:19998' });
  boxManager.setBotBinding('Author', 'host');
  db.setHostSettings(userId, 'admin', {
    localToolPermissionByMachineId: {
      'host-local': 'never',
      'boxd-primary': 'always',
    },
  });
  const hostBoundCheck = kernel.tools.checkAutoReview(
    'Author', userId, 'box_exec', { command: 'echo hi' }, undefined, 'room',
  );
  expect(hostBoundCheck.blocked).toBe(true);
});

it('records, lists, and rolls back turn file snapshots against speaker boxAgentId in group rooms', async () => {
  const { db, kernel, userId, workspace } = createGroupFixture({ boxMode: 'host' });

  // Seed an unrelated room-scoped snapshot and file that must never be touched by speaker rollback.
  const roomFile = path.join(workspace, 'room-unrelated.txt');
  fs.writeFileSync(roomFile, 'keep-me');
  db.recordTurnFileSnapshot({
    id: 'fsnap-room-1',
    agentId: 'room',
    requestId: 'req-room',
    filePath: roomFile,
    existed: false,
    beforeContentB64: null,
    beforeSha256: null,
    afterSha256: 'abc',
    createdAtMs: Date.now(),
  });

  const authorFile = path.join(workspace, 'author-created.txt');
  const writeRes = await kernel.tools.execute(
    'Author',
    userId,
    'box_write_file',
    { path: authorFile, content: 'author-content' },
    { conversationAgentId: 'room', requestId: 'req-author' },
  );
  expect(writeRes.isError).not.toBe(true);
  expect(fs.existsSync(authorFile)).toBe(true);

  expect(db.listTurnFileSnapshots('Author').map((s) => s.requestId)).toEqual(['req-author']);
  expect(db.listTurnFileSnapshots('room').map((s) => s.requestId)).toEqual(['req-room']);

  const authorList = await kernel.tools.execute(
    'Author', userId, 'ListTurnFileChanges', {}, { conversationAgentId: 'room' },
  );
  expect((authorList.output as { snapshots: Array<{ requestId: string }> }).snapshots.map((s) => s.requestId)).toEqual(['req-author']);

  const reviewerList = await kernel.tools.execute(
    'Reviewer', userId, 'ListTurnFileChanges', {}, { conversationAgentId: 'room' },
  );
  expect((reviewerList.output as { snapshots: unknown[] }).snapshots).toEqual([]);

  // Reviewer attempting to roll back room or Author request must not delete either file.
  await kernel.tools.execute(
    'Reviewer', userId, 'RollbackTurnFiles', { requestIds: ['req-room', 'req-author'] }, { conversationAgentId: 'room' },
  );
  expect(fs.existsSync(roomFile)).toBe(true);
  expect(fs.existsSync(authorFile)).toBe(true);

  // Author rolling back its own request removes only Author's file, leaving room file intact.
  const rollbackRes = await kernel.tools.execute(
    'Author', userId, 'RollbackTurnFiles', { requestIds: ['req-author'] }, { conversationAgentId: 'room' },
  );
  expect(rollbackRes.isError).not.toBe(true);
  expect(fs.existsSync(authorFile)).toBe(false);
  expect(fs.existsSync(roomFile)).toBe(true);
});

it('loads vault env secrets from speaker boxAgentId instead of group room during box_exec', async () => {
  const { db, kernel, userId } = createGroupFixture({ boxMode: 'host' });

  upsertVaultSecret(db, {
    userId,
    name: 'ROOM_ONLY_SECRET',
    value: 'room-secret-value',
    scope: 'agent',
    agentId: 'room',
    envVarName: 'ROOM_ONLY_SECRET',
  });
  upsertVaultSecret(db, {
    userId,
    name: 'AUTHOR_SECRET',
    value: 'author-secret-value',
    scope: 'agent',
    agentId: 'Author',
    envVarName: 'AUTHOR_SECRET',
  });

  const capturedEnv: Array<Record<string, string> | undefined> = [];
  const origRetry = kernel.tools.withBoxClientRetry.bind(kernel.tools);
  const spy = vi.spyOn(kernel.tools, 'withBoxClientRetry').mockImplementation(async (targetAgentId, _uid, fn) => {
    expect(targetAgentId).toBe('Author');
    const mockClient = {
      exec: async (req: { env?: Record<string, string> }) => {
        capturedEnv.push(req.env);
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    };
    return { missing: false as const, value: await fn(mockClient as never) };
  });
  onTestFinished(() => {
    spy.mockRestore();
    void origRetry;
  });

  const res = await kernel.tools.execute(
    'Author', userId, 'box_exec', { command: 'echo ok', waitForCompletion: true }, { conversationAgentId: 'room' },
  );
  expect(res.isError).toBe(false);
  expect(capturedEnv).toHaveLength(1);
  expect(capturedEnv[0]?.AUTHOR_SECRET).toBe('author-secret-value');
  expect(capturedEnv[0]?.ROOM_ONLY_SECRET).toBeUndefined();
});

it('checks screen seat against speaker boxAgentId for box_gui_action in group rooms', async () => {
  const { kernel, boxManager, userId } = createGroupFixture({ boxMode: 'host' });
  boxManager.setScreenSeat('Author', 'user');

  const execGuiSpy = vi.spyOn(kernel.tools, 'executeBoxGuiAction').mockResolvedValue({
    output: { ok: true },
    isError: false,
  });
  onTestFinished(() => execGuiSpy.mockRestore());

  const authorRes = await kernel.tools.execute(
    'Author', userId, 'box_gui_action', { action: 'click', x: 10, y: 10 }, { conversationAgentId: 'room' },
  );
  expect(authorRes.isError).toBe(true);
  expect(String((authorRes.output as { error?: string }).error ?? '')).toContain('screenSeat=user');
  expect(execGuiSpy).not.toHaveBeenCalled();

  const reviewerRes = await kernel.tools.execute(
    'Reviewer', userId, 'box_gui_action', { action: 'click', x: 10, y: 10 }, { conversationAgentId: 'room' },
  );
  expect(reviewerRes.isError).toBe(false);
  expect(execGuiSpy).toHaveBeenCalledTimes(1);
});

it('scopes group worker working-state writes and Ralph prompt reads per speaker', async () => {
  const { db, kernel, userId } = createGroupFixture({ boxMode: 'host' });

  // Seed legacy room-level state and Author's speaker state.
  kernel.workingState.recordTouchedFile('room', 'legacy-room-file.ts');
  kernel.workingState.recordTouchedFile('room', 'author-only-file.ts', 'Author');

  // Verify createWorkerToolStep writes tool outcomes under bySpeaker[speaker.id].
  const reviewer = db.getAgentRecord('Reviewer')!;
  const roomRec = db.getAgentRecord('room')!;
  const step = createWorkerToolStep(
    {
      deps: {
        tools: {
          isReadOnlyTool: () => false,
          checkAutoReview: () => ({ required: false, approvalType: 'auto-review-approval', actionSignature: 'x' }),
          execute: async () => ({ output: { ok: true }, isError: false }),
        },
        workerActivity: { subagentLiveActivity: new Map() },
        syncActiveProgress: () => {},
        toolJournal: { run: async ({ execute }: { execute: () => Promise<unknown> }) => ({ status: 'executed', value: await execute() }) },
        pendingWorkLedger: { updateSubagentProgress: () => {} },
        workingState: kernel.workingState,
        results: { publishToolArtifacts: async () => {} },
        db,
        turnAttachments: { collectVisionFrames: () => [], buildVisionObservationMessage: () => null },
        toolSpills: kernel.toolSpills,
      },
      params: { userId, background: false, origin: 'chat' },
      speaker: reviewer,
      conv: roomRec,
      toolCallCount: 0,
    } as never,
    { subagentId: 'sub-rev-1', signal: new AbortController().signal } as never,
    {
      excludedTools: new Set<string>(),
      messages: [],
      modelSupportsVision: false,
      refreshTools: () => [],
      discover: () => {},
    } as never,
    0,
  );
  await step.execute(
    [{ id: 'tc-1', name: 'box_write_file', arguments: { path: 'reviewer-only-file.ts', content: 'x' } }],
    [],
  );
  expect(kernel.workingState.get('room', 'Reviewer').touchedFiles).toEqual(['reviewer-only-file.ts']);
  expect(kernel.workingState.get('room', 'Author').touchedFiles).toEqual(['author-only-file.ts']);

  // Verify WorkerDelegation.runRalphLoop reads speaker-scoped working state only.
  const prompts: string[] = [];
  const delegation = new WorkerDelegation({
    db,
    workerActivity: {} as never,
    pendingWorkLedger: { shuttingDown: false } as never,
    subagents: {} as never,
    workerResourceLock: {} as never,
    workingState: kernel.workingState,
    isDualBrainFrontdeskEnabled: () => false,
    resolveAgentExecutionMode: () => 'single',
    syncActiveProgress: () => {},
    turnAttachments: {} as never,
    executeSubagentLoop: (p) => {
      prompts.push(p.prompt);
      return {
        record: { id: 'sub-ralph', status: 'done' } as never,
        promise: Promise.resolve({ ok: true, result: 'DONE\n[GOAL_STATUS: COMPLETED]', tokensUsed: 1 } as never),
      };
    },
  });

  await delegation.runRalphLoop({
    agentId: 'Reviewer',
    conversationAgentId: 'room',
    userId,
    objective: 'Verify isolation',
    maxRounds: 1,
  });
  expect(prompts[0]).toContain('reviewer-only-file.ts');
  expect(prompts[0]).not.toContain('author-only-file.ts');
  expect(prompts[0]).not.toContain('legacy-room-file.ts');
});

it('resolves tool listing capabilities and CopyToBox/CopyFromBox box identity via speaker boxAgentId', async () => {
  const { db, kernel, boxManager, userId } = createGroupFixture({ boxMode: 'none' });
  boxManager.setBotBinding('Author', 'host');

  const authorTools = kernel.tools.getToolsForAgent('Author', { conversationAgentId: 'room', userId }).map((t) => t.name);
  const reviewerTools = kernel.tools.getToolsForAgent('Reviewer', { conversationAgentId: 'room', userId }).map((t) => t.name);

  expect(authorTools).toContain('box_exec');
  expect(authorTools).toContain('box_read_files');
  expect(authorTools).toContain('box_apply_edits');
  expect(reviewerTools).not.toContain('box_exec');
  expect(reviewerTools).not.toContain('box_read_files');
  expect(reviewerTools).not.toContain('box_apply_edits');

  // Machine-specific denial for speaker's resolved host box hides box tools in listing.
  db.setHostSettings(userId, 'admin', {
    localToolPermissionByMachineId: {
      'host-local': 'never',
      'boxd-primary': 'always',
    },
  });
  const deniedAuthorTools = kernel.tools.getToolsForAgent('Author', { conversationAgentId: 'room', userId }).map((t) => t.name);
  expect(deniedAuthorTools).not.toContain('box_exec');

  // Restore permission and verify CopyToBox & CopyFromBox target Author, not room.
  db.setHostSettings(userId, 'admin', { localToolPermissionByMachineId: {} });
  const roomAttDir = path.join(db.agentsDir, 'room', 'attachments');
  fs.mkdirSync(roomAttDir, { recursive: true });
  const sampleFile = path.join(roomAttDir, 'sample.txt');
  fs.writeFileSync(sampleFile, 'hello');

  const retryTargets: string[] = [];
  const spy = vi.spyOn(kernel.tools, 'withBoxClientRetry').mockImplementation(async (targetAgentId, _uid, fn) => {
    retryTargets.push(targetAgentId);
    const mockClient = {
      writeFileChunk: async () => ({ ok: true }),
      readFileChunk: async () => ({ path: '/workspace/sample.txt', data: Buffer.from('hello').toString('base64'), eof: true, size: 5 }),
    };
    return { missing: false as const, value: await fn(mockClient as never) };
  });
  onTestFinished(() => spy.mockRestore());

  const copyTo = await kernel.tools.execute(
    'Author', userId, 'CopyToBox', { hostPath: sampleFile }, { conversationAgentId: 'room' },
  );
  const copyFrom = await kernel.tools.execute(
    'Author', userId, 'CopyFromBox', { boxPath: '/workspace/sample.txt' }, { conversationAgentId: 'room' },
  );
  expect(copyTo.isError).not.toBe(true);
  expect(copyFrom.isError).not.toBe(true);
  expect(retryTargets).toEqual(['Author', 'Author']);
});
