import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ApprovalCoordinator } from '../src/kernel/approval-coordinator.js';
import * as autoReview from '../src/kernel/auto-review.js';
import * as worktrees from '../src/kernel/engine/worktree-isolation.js';
import { createHostServer } from '../src/server/app.js';

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-abort-'));
  const server = createHostServer({
    dataDir, port: 0, forceDemoLlm: true, boxMode: 'host', hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: path.join(dataDir, 'workspace'),
  });
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const candidate = server.router.resolveCandidates('main')[0]!;
  const scope = { parentAgentId: 'main', conversationAgentId: 'main', userId, subagentType: 'generalPurpose' } as const;
  return { server, candidate, scope };
}

it('keeps the worker checkpoint aborted when cancellation races the final worktree diff', async () => {
  const { server, candidate, scope } = setup();
  vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* () {
    yield { candidate, event: { type: 'text', delta: 'Finished.' } } as const;
    yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
  });
  let workerId = '';
  vi.spyOn(worktrees, 'createIsolatedWorktree').mockImplementation(async (repoRoot, id) => {
    workerId = id;
    return { repoRoot, worktreePath: path.join(repoRoot, id), branch: id, baseCommit: 'base' };
  });
  const diff = vi.spyOn(worktrees, 'summarizeWorktreeDiff').mockImplementation(async () => {
    server.kernel.subagents.abortSubagent(workerId);
    return { changedFiles: ['late.txt'], diffStat: 'late diff' };
  });

  const result = await server.kernel.runSubagent({ ...scope, prompt: 'Check the workspace', worktree: true });

  expect(diff).toHaveBeenCalledOnce();
  expect(result.ok).toBe(false);
  expect(result.changedFiles).toBeUndefined();
  expect(result.diffStat).toBeUndefined();
  expect(server.kernel.subagents.getSubagent(workerId)?.status).toBe('aborted');
  const checkpoint = server.db.getSubagentSession(workerId);
  expect(checkpoint?.status).toBe('aborted');
  expect(checkpoint?.result).toBeUndefined();
});

it('does not publish an approval or execute a tool after cancellation during review', async () => {
  const { server, candidate, scope } = setup();
  const { kernel } = server;
  vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* () {
    const call = { id: 'write', name: 'box_write_file', arguments: { path: 'late.txt', content: 'late' } };
    yield { candidate, event: { type: 'tool-call', call } } as const;
    yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
  });
  vi.spyOn(kernel.tools, 'checkAutoReview').mockReturnValue({
    required: false, approvalType: 'auto-review-approval', actionSignature: 'write',
  });
  const review = vi.spyOn(autoReview, 'classifyAutoReviewAction').mockImplementation(async () => {
    kernel.subagents.abortAllForParent('main');
    return { decision: 'ask', source: 'llm', reason: 'Late review' };
  });
  const approval = vi.spyOn(ApprovalCoordinator.prototype, 'emitApprovalRequest');
  const execute = vi.spyOn(kernel.tools, 'execute').mockResolvedValue({ output: {} });

  const result = await kernel.runSubagent({ ...scope, prompt: 'Write a file', bubbleApprovals: true });

  expect(review).toHaveBeenCalledOnce();
  expect(approval).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(result.ok).toBe(false);
  expect(server.db.getSubagentSession(result.subagentId)?.status).toBe('aborted');
});

it('persists the aborted checkpoint when an in-flight read rejects on cancellation', async () => {
  const { server, candidate, scope } = setup();
  const { kernel } = server;
  vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* () {
    const call = { id: 'read', name: 'ListNotes', arguments: {} };
    yield { candidate, event: { type: 'tool-call', call } } as const;
    yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
  });
  const read = vi.spyOn(kernel.tools, 'execute').mockImplementation(async (_agent, _user, _name, _args, opts) => {
    // Allow the model stream to finish so the batch is awaiting the prefetched result.
    await new Promise<void>(resolve => setImmediate(resolve));
    kernel.subagents.abortAllForParent('main');
    opts?.signal?.throwIfAborted();
    return { output: {} };
  });

  const result = await kernel.runSubagent({ ...scope, prompt: 'List my notes' });

  expect(read).toHaveBeenCalledOnce();
  expect(result.ok).toBe(false);
  expect(server.db.getSubagentSession(result.subagentId)?.status).toBe('aborted');
});
