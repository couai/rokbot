import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Make default approval TTL (60s) larger than test runTimeoutMs (12s) so clamping is exercised end-to-end.
vi.hoisted(() => {
  process.env.ROKBOT_APPROVAL_CARD_TTL_MS = '60000';
});

import { HostHttpClient } from '@rokbot/protocol';
import { computeAutomationApprovalExpiresAtMs, isReadOnlyBoxCommand } from '../src/kernel/tools.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const httpServers: http.Server[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(httpServers.splice(0).map((srv) => new Promise<void>((r) => srv.close(() => r()))));
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface MockMessage {
  role?: string;
  content?: string;
  tool_call_id?: string;
  name?: string;
}

function startMockOpenAi(
  handler: (
    callIndex: number,
    body: { messages?: MockMessage[] },
  ) => {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  let count = 0;
  return new Promise<string>((resolve) => {
    const srv = http.createServer(async (req, res) => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      let parsedBody: { messages?: MockMessage[] } = {};
      try {
        parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsedBody;
      } catch {
        parsedBody = {};
      }
      const reply = handler(++count, parsedBody);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (reply.toolCalls && reply.toolCalls.length > 0) {
        for (const [i, tc] of reply.toolCalls.entries()) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: i,
                        id: tc.id,
                        type: 'function',
                        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
        }
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: reply.text ?? 'done' }, finish_reason: 'stop' }],
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    httpServers.push(srv);
    srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`));
  });
}

function bootServer(mockUrl: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue-628-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false, boxMode: 'host' });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const { token: adminToken } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'AdminTest' });
  server.db.saveModelConfig(
    {
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mockUrl, apiKey: 'sk-mock-1234' }],
      profiles: [
        {
          id: 'prof-mock',
          name: 'MockM',
          providerId: 'p-mock',
          model: 'mock-model',
          contextWindowTokens: 200_000,
          summaryThresholdTokens: 150_000,
        },
      ],
      defaultRoute: { profileId: 'prof-mock', effort: 'default', fallbacks: [] },
      botRoutes: {},
      scenarioRoutes: {},
    },
    'ok',
    null,
  );
  return {
    server,
    adminId: admin.id,
    adminToken,
    start: () => server.start(false),
    adminClient: () => new HostHttpClient({ baseUrl: server.url, token: adminToken }),
  };
}

async function waitFor<T>(read: () => T, done: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting; last value: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('Issue #628: unattended automation approval policies, TTL clamping, and expiry handling', () => {
  it('classifies read-only vs mutating/unsafe shell commands strictly', () => {
    // Allowed read-only commands
    expect(isReadOnlyBoxCommand('tea issues list')).toBe(true);
    expect(isReadOnlyBoxCommand('ls -la ~/rokbot')).toBe(true);
    expect(isReadOnlyBoxCommand('git log -n 5 | head -n 5')).toBe(true);
    expect(isReadOnlyBoxCommand('gh pr list')).toBe(true);
    expect(isReadOnlyBoxCommand('git status')).toBe(true);
    expect(isReadOnlyBoxCommand('git branch -a')).toBe(true);
    expect(isReadOnlyBoxCommand('find . -maxdepth 2 -name "*.ts"')).toBe(true);

    // Rejected mutating, chained, redirected, subshell, or secret-scanning commands
    expect(isReadOnlyBoxCommand('rm -rf /tmp/x')).toBe(false);
    expect(isReadOnlyBoxCommand('ls; rm -rf /')).toBe(false);
    expect(isReadOnlyBoxCommand('ls $(whoami)')).toBe(false);
    expect(isReadOnlyBoxCommand('cat a > b')).toBe(false);
    expect(isReadOnlyBoxCommand('tea issues create --title x')).toBe(false);
    expect(isReadOnlyBoxCommand('git -c core.pager=sh log')).toBe(false);
    expect(isReadOnlyBoxCommand('find . -delete')).toBe(false);
    expect(isReadOnlyBoxCommand('cat ~/.rokbot/vault.key')).toBe(false);
    expect(isReadOnlyBoxCommand('git branch feature-x')).toBe(false);
    expect(isReadOnlyBoxCommand('ls && pwd')).toBe(false);
    expect(isReadOnlyBoxCommand('echo `id`')).toBe(false);
  });

  it('clamps approval TTL strictly below the routine runTimeoutMs', () => {
    const startedAtMs = 1_700_000_000_000;
    const clamped5s = computeAutomationApprovalExpiresAtMs(startedAtMs, {
      startedAtMs,
      runTimeoutMs: 5_000,
    });
    expect(clamped5s).toBeLessThan(startedAtMs + 5_000);
    expect(clamped5s).toBe(startedAtMs + 4_000);

    const clamped30s = computeAutomationApprovalExpiresAtMs(startedAtMs, {
      startedAtMs,
      runTimeoutMs: 30_000,
    });
    expect(clamped30s).toBeLessThan(startedAtMs + 30_000);
    expect(clamped30s).toBe(startedAtMs + 24_000);

    // 15m run timeout never exceeds default APPROVAL_CARD_TTL_MS (60s in this test file).
    const fifteenMin = 15 * 60_000;
    const clamped15m = computeAutomationApprovalExpiresAtMs(startedAtMs, {
      startedAtMs,
      runTimeoutMs: fifteenMin,
    });
    expect(clamped15m).toBe(startedAtMs + 60_000);

    // When no automationRun is provided, uses the default TTL (60s in this test file).
    expect(computeAutomationApprovalExpiresAtMs(startedAtMs)).toBe(startedAtMs + 60_000);
  });

  it('enforces unattendedPolicy defaults and authorization across HTTP, RPC, and Bot tools', async () => {
    const mockUrl = await startMockOpenAi(() => ({ text: 'ok' }));
    const { server, adminToken, start } = bootServer(mockUrl);
    await start();

    // Create a member user (which automatically creates its default agent).
    const member = server.auth.createUser({
      username: 'member1',
      displayName: 'Member One',
      password: 'password123',
      role: 'member',
    });
    const { token: memberToken } = server.auth.login({
      username: 'member1',
      password: 'password123',
      deviceName: 'MemberTest',
    });
    const memberAgent = server.db.listAgentRecordsForUser(member.id, 'member')[0]!;

    // Default policy is 'ask'.
    const defaultAuto = server.scheduler.createAutomation('main', {
      name: 'Default Ask Routine',
      triggerType: 'manual',
      prompt: 'Check status',
    });
    expect(defaultAuto.unattendedPolicy).toBe('ask');

    // Admin can create an 'allow-all' routine via HTTP.
    const adminRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        agentId: 'main',
        name: 'Admin Allow All',
        triggerType: 'manual',
        prompt: 'Run maintenance',
        unattendedPolicy: 'allow-all',
      }),
    });
    expect(adminRes.status).toBe(201);
    const adminJson = (await adminRes.json()) as { automation: { unattendedPolicy: string } };
    expect(adminJson.automation.unattendedPolicy).toBe('allow-all');

    // Member CAN set 'allow-all' on their own Bot's routine via HTTP POST and PUT.
    const memberAllowAllRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${memberToken}`,
      },
      body: JSON.stringify({
        agentId: memberAgent.id,
        name: 'Member Allow All',
        triggerType: 'manual',
        prompt: 'Personal routine',
        unattendedPolicy: 'allow-all',
      }),
    });
    expect(memberAllowAllRes.status).toBe(201);
    const memberAllowAllJson = (await memberAllowAllRes.json()) as { automation: { unattendedPolicy: string } };
    expect(memberAllowAllJson.automation.unattendedPolicy).toBe('allow-all');

    // Member can create a default 'ask' routine, then update it to 'allow-all' via PUT on their own Bot.
    const memberCreateRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${memberToken}`,
      },
      body: JSON.stringify({
        agentId: memberAgent.id,
        name: 'Member Ask Routine',
        triggerType: 'manual',
        prompt: 'Safe check',
      }),
    });
    expect(memberCreateRes.status).toBe(201);
    const memberAutoId = ((await memberCreateRes.json()) as { automation: { id: string } }).automation.id;
    const memberUpdateRes = await fetch(`${server.url}/local/automations/${encodeURIComponent(memberAutoId)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${memberToken}`,
      },
      body: JSON.stringify({
        unattendedPolicy: 'allow-all',
      }),
    });
    expect(memberUpdateRes.status).toBe(200);
    expect(((await memberUpdateRes.json()) as { automation: { unattendedPolicy: string } }).automation.unattendedPolicy).toBe('allow-all');

    // Member still cannot create or update routines on another user's Bot.
    const crossTenantRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${memberToken}`,
      },
      body: JSON.stringify({
        agentId: 'main',
        name: 'Cross Tenant Allow All',
        triggerType: 'manual',
        prompt: 'Try access main',
        unattendedPolicy: 'allow-all',
      }),
    });
    expect(crossTenantRes.status).toBe(404);

    // Invalid policy gets 400.
    const invalidRes = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        agentId: 'main',
        name: 'Invalid Policy',
        triggerType: 'manual',
        prompt: 'Check',
        unattendedPolicy: 'yolo',
      }),
    });
    expect(invalidRes.status).toBe(400);

    // Bot CreateRoutine rejects 'allow-all' and accepts 'allow-read-only' and 'skip'.
    const tools = (server.kernel as unknown as {
      tools: {
        execute: (
          agentId: string,
          userId: string,
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{ output: Record<string, unknown>; isError?: boolean }>;
      };
    }).tools;
    const ownerId = server.db.getAgentRecord('main')!.ownerUserId;
    const rejected = await tools.execute('main', ownerId, 'CreateRoutine', {
      name: 'Bot Allow All',
      prompt: 'Do stuff',
      triggerType: 'cron',
      cron: '0 9 * * *',
      unattendedPolicy: 'allow-all',
    });
    expect(rejected.isError).toBe(true);

    const allowedReadOnly = await tools.execute('main', ownerId, 'CreateRoutine', {
      name: 'Bot Read Only',
      prompt: 'List issues',
      triggerType: 'cron',
      cron: '0 9 * * *',
      unattendedPolicy: 'allow-read-only',
    });
    expect(allowedReadOnly.isError).toBeFalsy();
    const createdId = String((allowedReadOnly.output as { routine?: { id?: string } }).routine?.id ?? '');
    expect(createdId).not.toBe('');
    expect(server.scheduler.getAutomation('main', createdId)?.unattendedPolicy).toBe('allow-read-only');

    const updatedSkip = await tools.execute('main', ownerId, 'UpdateRoutine', {
      id: createdId,
      unattendedPolicy: 'skip',
    });
    expect(updatedSkip.isError).toBeFalsy();
    expect(server.scheduler.getAutomation('main', createdId)?.unattendedPolicy).toBe('skip');

    const updateRejected = await tools.execute('main', ownerId, 'UpdateRoutine', {
      id: createdId,
      unattendedPolicy: 'allow-all',
    });
    expect(updateRejected.isError).toBe(true);
  });

  it('clamps routine approval TTL, labels the card, handles expiry without re-prompt loop, and records approval_timeout', async () => {
    let call2Messages: MockMessage[] = [];
    const mockUrl = await startMockOpenAi((callIdx, body) => {
      if (callIdx === 1) {
        return {
          toolCalls: [{ id: 'tc-auto-exp-1', name: 'box_exec', arguments: { command: 'rm -rf /tmp/issue-628-demo' } }],
        };
      }
      // Capture messages instead of throwing inside the HTTP handler; also re-issue the mutating command to verify approvalExpiredFallback skips without re-prompting.
      if (callIdx === 2) {
        call2Messages = body.messages ?? [];
        return {
          toolCalls: [{ id: 'tc-auto-exp-2', name: 'box_exec', arguments: { command: 'rm -rf /tmp/issue-628-demo' } }],
        };
      }
      return { text: 'Approval expired, stopped safely.' };
    });

    const { server, adminId, start } = bootServer(mockUrl);
    await start();
    server.db.setHostSettings(adminId, 'admin', { localToolPermission: 'ask' });
    server.scheduler.setRunTimeoutMs(5_000);

    const auto = server.scheduler.createAutomation('main', {
      name: 'Nightly Cleanup',
      triggerType: 'manual',
      prompt: 'Clean temp folder',
      unattendedPolicy: 'ask',
    });

    const startedAt = Date.now();
    const runPromise = server.scheduler.triggerNow('main', auto.id, undefined, 'manual');

    const row = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT entry_id, expires_at_ms FROM approvals WHERE agent_id = 'main' ORDER BY created_at_ms DESC LIMIT 1")
          .get() as { entry_id: string; expires_at_ms: number } | undefined,
      (v) => v !== undefined,
    );

    expect(row!.expires_at_ms).toBeLessThan(startedAt + 5_000);
    const cardEntry = server.db.getTranscriptEntry('main', row!.entry_id) as {
      message?: { ask?: { subtitle?: string; title?: string; automationName?: string }; approval?: { subtitle?: string; title?: string; automationName?: string } };
    };
    const cardBox = cardEntry.message?.ask ?? cardEntry.message?.approval;
    expect(cardBox?.subtitle).toContain('[Routine: Nightly Cleanup]');
    expect(cardBox?.automationName).toBe('Nightly Cleanup');

    // Run fails with approval_timeout (not run_timeout) after the clamped approval timer fires.
    await expect(runPromise).rejects.toThrow(/approval_timeout:/);
    const latestRun = server.scheduler.listRuns(auto.id).runs[0]!;
    expect(latestRun.status).toBe('failed');
    expect(latestRun.error).toContain('approval_timeout:');
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toBeNull();

    // The continuation model call saw the expired notice (even on a fresh bot whose leading orphan tool pair is stripped by chat-history), and the transcript recorded the expired tool-result.
    expect(
      call2Messages.some((m) => String(m.content ?? '').includes('timed out without user response')),
    ).toBe(true);
    const expiredResultEntry = server.db
      .getTranscriptTail('main', undefined, 50)
      .entries.find(
        (e) =>
          e.kind === 'tool-result' &&
          Boolean((e as { isError?: boolean }).isError) &&
          ((e as { output?: { expired?: boolean } }).output?.expired === true),
      );
    expect(expiredResultEntry).toBeDefined();

    // Only one approval card was created (no re-prompt loop on fallback turn).
    const cardCount = server.db.db
      .prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = 'main'")
      .get() as { cnt: number };
    expect(cardCount.cnt).toBe(1);

    // The guard is freed and a subsequent run can start immediately.
    const secondRun = await server.scheduler.triggerNow('main', auto.id, undefined, 'manual');
    expect(secondRun).toBe(true);
  }, 25_000);

  it('expires pending approval cards when a routine run times out and prefixes run_timeout:', async () => {
    const mockUrl = await startMockOpenAi(() => ({
      toolCalls: [{ id: 'tc-hang-1', name: 'box_exec', arguments: { command: 'rm -rf /tmp/issue-628-hang' } }],
    }));

    const { server, adminId, start } = bootServer(mockUrl);
    await start();
    server.db.setHostSettings(adminId, 'admin', { localToolPermission: 'ask' });
    server.scheduler.setRunTimeoutMs(60_000);

    const auto = server.scheduler.createAutomation('main', {
      name: 'Hung Approval Routine',
      triggerType: 'manual',
      prompt: 'Hang awaiting approval',
      unattendedPolicy: 'ask',
    });

    const runPromise = server.scheduler.triggerNow('main', auto.id, undefined, 'manual');
    const row = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT entry_id FROM approvals WHERE agent_id = 'main' AND status = 'pending'")
          .get() as { entry_id: string } | undefined,
      (v) => v !== undefined,
    );

    // Advance the sweep clock past runTimeoutMs so tick() sweeps the tracked in-memory run and expires the card.
    const runRow = server.scheduler.listRuns(auto.id).runs[0]!;
    await server.scheduler.tick(Date.now() + 120_000);
    await expect(runPromise).rejects.toThrow(/run_timeout:/);

    const afterCard = server.db.db
      .prepare('SELECT status FROM approvals WHERE entry_id = ?')
      .get(row!.entry_id) as { status: string };
    expect(afterCard.status).toBe('expired');
    expect(server.db.getAgentRecord('main')!.awaitingUserResponse).toBeNull();
    const afterRun = server.scheduler.listRuns(auto.id).runs.find((r) => r.id === runRow.id)!;
    expect(afterRun.status).toBe('failed');
    expect(afterRun.error).toContain('run_timeout:');
  });

  it('supports allow-read-only, skip, and admin allow-all while preserving global block rules', async () => {
    let phase: 'ro-list' | 'ro-mutate' | 'skip-mutate' | 'allow-all-mutate' | 'allow-all-block' = 'ro-list';
    const executedCommands: string[] = [];
    const mockUrl = await startMockOpenAi((_callIdx, body) => {
      const hasPhaseResult = (body.messages ?? []).some(
        (m) =>
          (m.role === 'tool' && m.tool_call_id === `tc-${phase}`) ||
          (m.role === 'user' && String(m.content ?? '').includes('approval denied')),
      );
      if (hasPhaseResult) {
        return { text: `finished-${phase}` };
      }
      if (phase === 'ro-list') {
        return { toolCalls: [{ id: `tc-${phase}`, name: 'box_exec', arguments: { command: 'ls -la' } }] };
      }
      if (phase === 'ro-mutate') {
        return { toolCalls: [{ id: `tc-${phase}`, name: 'box_exec', arguments: { command: 'rm -rf /tmp/ro-test' } }] };
      }
      if (phase === 'skip-mutate') {
        return { toolCalls: [{ id: `tc-${phase}`, name: 'box_exec', arguments: { command: 'rm -rf /tmp/skip-test' } }] };
      }
      if (phase === 'allow-all-mutate') {
        return { toolCalls: [{ id: `tc-${phase}`, name: 'box_exec', arguments: { command: 'touch /tmp/allow-all-test' } }] };
      }
      return { toolCalls: [{ id: `tc-${phase}`, name: 'box_exec', arguments: { command: 'touch /tmp/blocked-test' } }] };
    });

    const { server, adminId, start } = bootServer(mockUrl);
    await start();
    server.db.setHostSettings(adminId, 'admin', { localToolPermission: 'ask' });

    const tools = (server.kernel as unknown as {
      tools: {
        execute: (
          agentId: string,
          userId: string,
          name: string,
          args: Record<string, unknown>,
          opts?: unknown,
        ) => Promise<{ output: Record<string, unknown>; isError?: boolean }>;
      };
    }).tools;
    const origExec = tools.execute.bind(tools);
    vi.spyOn(tools, 'execute').mockImplementation(async (agentId, userId, name, args, opts) => {
      if (name === 'box_exec') {
        const cmd = String(args.command ?? '');
        executedCommands.push(cmd);
        return { output: { stdout: `ran:${cmd}`, exitCode: 0 }, isError: false };
      }
      return origExec(agentId, userId, name, args, opts);
    });

    // 1. allow-read-only: read-only command runs with no approval card.
    const roAuto = server.scheduler.createAutomation('main', {
      name: 'RO Routine',
      triggerType: 'manual',
      prompt: 'Inspect',
      unattendedPolicy: 'allow-read-only',
    });
    phase = 'ro-list';
    const roRes = await server.scheduler.triggerNow('main', roAuto.id, undefined, 'manual');
    expect(roRes).toBe(true);
    expect(server.scheduler.listRuns(roAuto.id).runs[0]?.outputPreview).toContain('finished-ro-list');
    expect(executedCommands).toContain('ls -la');
    expect(
      (server.db.db.prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = 'main'").get() as { cnt: number }).cnt,
    ).toBe(0);

    // 2. allow-read-only: mutating command still emits an approval card.
    phase = 'ro-mutate';
    server.scheduler.setRunTimeoutMs(60_000);
    const roMutatePromise = server.scheduler.triggerNow('main', roAuto.id, undefined, 'manual');
    const roCard = await waitFor(
      () =>
        server.db.db
          .prepare("SELECT entry_id FROM approvals WHERE agent_id = 'main' AND status = 'pending'")
          .get() as { entry_id: string } | undefined,
      (v) => v !== undefined,
    );
    expect(roCard).toBeDefined();
    await server.kernel.resolveApproval({ agentId: 'main', entryId: roCard!.entry_id, decision: 'deny' });
    await roMutatePromise;

    // 3. skip: mutating command emits NO approval card and returns skippedByUnattendedPolicy.
    const skipAuto = server.scheduler.createAutomation('main', {
      name: 'Skip Routine',
      triggerType: 'manual',
      prompt: 'Try mutate',
      unattendedPolicy: 'skip',
    });
    phase = 'skip-mutate';
    const approvalsBeforeSkip = (
      server.db.db.prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = 'main'").get() as { cnt: number }
    ).cnt;
    const skipRes = await server.scheduler.triggerNow('main', skipAuto.id, undefined, 'manual');
    expect(skipRes).toBe(true);
    expect(server.scheduler.listRuns(skipAuto.id).runs[0]?.outputPreview).toContain('finished-skip-mutate');
    expect(executedCommands).not.toContain('rm -rf /tmp/skip-test');
    const approvalsAfterSkip = (
      server.db.db.prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = 'main'").get() as { cnt: number }
    ).cnt;
    expect(approvalsAfterSkip).toBe(approvalsBeforeSkip);
    const skipResultEntry = server.db
      .getTranscriptTail('main', undefined, 50)
      .entries.find(
        (e) =>
          e.kind === 'tool-result' &&
          JSON.stringify((e as { output?: unknown }).output ?? {}).includes('skippedByUnattendedPolicy'),
      );
    expect(skipResultEntry).toBeDefined();

    // 4. allow-all (admin): non-blocked mutating command runs without approval card.
    const allowAllAuto = server.scheduler.createAutomation('main', {
      name: 'AllowAll Routine',
      triggerType: 'manual',
      prompt: 'Run touch',
      unattendedPolicy: 'allow-all',
    });
    phase = 'allow-all-mutate';
    const allowAllRes = await server.scheduler.triggerNow('main', allowAllAuto.id, undefined, 'manual');
    expect(allowAllRes).toBe(true);
    expect(server.scheduler.listRuns(allowAllAuto.id).runs[0]?.outputPreview).toContain('finished-allow-all-mutate');
    expect(executedCommands).toContain('touch /tmp/allow-all-test');
    expect(
      (server.db.db.prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = 'main'").get() as { cnt: number }).cnt,
    ).toBe(approvalsAfterSkip);

    // 5. allow-all still respects global admin block rule.
    server.db.setHostSettings(adminId, 'admin', {
      localToolPermission: 'ask',
      autoReviewInstructions: {
        isEnabled: true,
        allowInstructions: [],
        blockInstructions: ['blocked-test'],
      },
    });
    phase = 'allow-all-block';
    const blockRes = await server.scheduler.triggerNow('main', allowAllAuto.id, undefined, 'manual');
    expect(blockRes).toBe(true);
    expect(server.scheduler.listRuns(allowAllAuto.id).runs[0]?.outputPreview).toContain('finished-allow-all-block');
    expect(executedCommands).not.toContain('touch /tmp/blocked-test');
  }, 20_000);
});
