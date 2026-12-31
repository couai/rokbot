import { describe, expect, it, vi } from 'vitest';
import type { AcpKernelRunner, AcpRunRecord } from '../src/kernel/acp/runner.js';
import {
  execAcpTool,
  MAX_ACP_TIMEOUT_MS,
  MIN_ACP_TIMEOUT_MS,
} from '../src/kernel/tools/exec-acp.js';
import type { ToolRunnerAccess } from '../src/kernel/tools/types.js';

function makeStubRun(id = 'run-1'): AcpRunRecord {
  const now = Date.now();
  return {
    id,
    agentId: 'main',
    conversationAgentId: 'main',
    ownerUserId: 'user-1',
    profileId: 'codex',
    sessionId: 'sess-1',
    cwd: '/tmp',
    prompt: 'hello',
    status: 'completed',
    stopReason: 'end_turn',
    resultText: 'done',
    thoughtText: '',
    plan: null,
    toolCalls: [],
    usage: null,
    error: null,
    startedAtMs: now,
    endedAtMs: now,
    updatedAtMs: now,
  };
}

function createMockRunner() {
  const run = vi.fn(async () => makeStubRun('run-1'));
  const send = vi.fn(async () => makeStubRun('run-1'));
  const acpRunner = { run, send } as unknown as AcpKernelRunner;
  const runner = {
    getHooks: () => ({ acpRunner }),
  } as unknown as ToolRunnerAccess;
  return { runner, run, send };
}

describe('execAcpTool timeoutMs validation & clamping', () => {
  it('exports [5_000, 3_600_000] bounds matching ACP profile timeout constants', () => {
    expect(MIN_ACP_TIMEOUT_MS).toBe(5_000);
    expect(MAX_ACP_TIMEOUT_MS).toBe(3_600_000);
  });

  it('passes timeoutMs: undefined when omitted on acp_run and acp_send', async () => {
    const { runner, run, send } = createMockRunner();

    const runRes = await execAcpTool(runner, 'main', 'user-1', 'main', 'acp_run', {
      profileId: 'codex',
      prompt: 'hi',
    });
    expect(runRes?.isError).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toMatchObject({ timeoutMs: undefined });

    const sendRes = await execAcpTool(runner, 'main', 'user-1', 'main', 'acp_send', {
      runId: 'run-1',
      prompt: 'follow-up',
    });
    expect(sendRes?.isError).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ timeoutMs: undefined });
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['0', 0],
    ['-0', -0],
    ['-1', -1],
    ['-5000', -5_000],
    ['string', '5000'],
    ['null', null],
    ['object', {}],
  ])('rejects invalid timeoutMs (%s) with isError: true on acp_run and acp_send', async (_label, badTimeout) => {
    const { runner, run, send } = createMockRunner();

    const runRes = await execAcpTool(runner, 'main', 'user-1', 'main', 'acp_run', {
      profileId: 'codex',
      prompt: 'hi',
      timeoutMs: badTimeout,
    });
    expect(runRes?.isError).toBe(true);
    expect(runRes?.output).toMatchObject({ ok: false });
    expect(String((runRes?.output as { error?: string }).error)).toContain('timeoutMs');
    expect(run).not.toHaveBeenCalled();

    const sendRes = await execAcpTool(runner, 'main', 'user-1', 'main', 'acp_send', {
      runId: 'run-1',
      prompt: 'follow-up',
      timeoutMs: badTimeout,
    });
    expect(sendRes?.isError).toBe(true);
    expect(sendRes?.output).toMatchObject({ ok: false });
    expect(String((sendRes?.output as { error?: string }).error)).toContain('timeoutMs');
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [0.5, 5_000],
    [1, 5_000],
    [1_000, 5_000],
    [4_999, 5_000],
    [5_000, 5_000],
    [12_345.9, 12_345],
    [60_000, 60_000],
    [3_600_000, 3_600_000],
    [3_600_001, 3_600_000],
    [10_000_000, 3_600_000],
    [1e12, 3_600_000],
  ])('clamps finite positive timeoutMs (%s -> %s) on acp_run and acp_send', async (inputMs, expectedMs) => {
    const { runner, run, send } = createMockRunner();

    const runRes = await execAcpTool(runner, 'main', 'user-1', 'main', 'acp_run', {
      profileId: 'codex',
      prompt: 'hi',
      timeoutMs: inputMs,
    });
    expect(runRes?.isError).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect((run.mock.calls[0]?.[0] as { timeoutMs?: number }).timeoutMs).toBe(expectedMs);

    const sendRes = await execAcpTool(runner, 'main', 'user-1', 'main', 'acp_send', {
      runId: 'run-1',
      prompt: 'follow-up',
      timeoutMs: inputMs,
    });
    expect(sendRes?.isError).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0]?.[0] as { timeoutMs?: number }).timeoutMs).toBe(expectedMs);
  });
});
