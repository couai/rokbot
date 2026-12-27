import React, { useRef, useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeActiveBackgroundTaskCount } from '@/components/chat/ChatPane';
import { humanizeProgressText, resolveCommandAwareToolLabel } from '@/components/chat/BotActivityRow';
import { TaskCapsule, type TaskCapsuleAgentLike } from '@/components/chat/TaskCapsule';
import { formatRunningSidebarProgress } from '@/components/workspace/Sidebar';
import { api } from '@/transport/api-client';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Harness({ agent }: { agent: TaskCapsuleAgentLike }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  return (
    <TaskCapsule
      agent={agent}
      lang="zh"
      capsuleOpen={open}
      setCapsuleOpen={setOpen}
      containerRef={ref}
    />
  );
}

describe('TaskCapsule & computeActiveBackgroundTaskCount', () => {
  it('preserves ordinary running and idle checklist gating while recognizing rich signals', () => {
    expect(
      computeActiveBackgroundTaskCount({
        isRunning: true,
        activeProgress: {
          phase: 'working',
          summary: 'Working',
          done: 0,
          total: 0,
          open: 0,
          blocked: 0,
          runningWorkers: 0,
        },
      }),
    ).toBe(0);

    expect(
      computeActiveBackgroundTaskCount({
        isRunning: false,
        activeProgress: {
          phase: 'waiting',
          summary: '34/37 tasks done',
          done: 34,
          total: 37,
          open: 3,
          blocked: 0,
          runningWorkers: 0,
        },
      }),
    ).toBe(0);

    expect(
      computeActiveBackgroundTaskCount({
        isRunning: false,
        activeProgress: { runningJobs: 2 },
      }),
    ).toBe(2);

    expect(
      computeActiveBackgroundTaskCount({
        isRunning: false,
        activeProgress: { pendingApprovals: 1 },
      }),
    ).toBe(1);

    expect(
      computeActiveBackgroundTaskCount({
        isRunning: false,
        activeProgress: { planStatus: 'awaiting_approval' },
      }),
    ).toBe(1);

    expect(
      computeActiveBackgroundTaskCount({
        isRunning: false,
        activeProgress: { goalStatus: 'active', goalRound: 2, goalMaxRounds: 10 },
      }),
    ).toBe(1);

    expect(
      computeActiveBackgroundTaskCount({
        isRunning: true,
        activeProgress: {
          liveStep: { stepIndex: 3, toolName: 'box_exec', startedAtMs: Date.now() - 2000 },
        },
      }),
    ).toBe(1);
  });

  it('renders semantic labels and wires Skip Step, Plan Approve/Reject, Goal Pause, and Stop Job RPCs', async () => {
    const getProj = vi.spyOn(api, 'getSessionProjection').mockResolvedValue({
      ok: true,
      projection: {
        version: 1,
        agentId: 'bot-1',
        generatedAtMs: Date.now(),
        status: { isRunning: true, awaitingUserResponse: null },
        plan: { status: 'awaiting_approval', title: '重构认证模块' },
        goal: { objective: '达成零告警', status: 'active', roundsCompleted: 3, maxRounds: 12 },
        workingState: {
          touchedFiles: ['src/auth.ts', 'src/rpc.ts'],
          verifications: [{ command: 'pnpm test', passed: true }],
        },
        activeSubagents: [{ id: 'sub-1', prompt: '检索调用方', status: 'running', stepsCompleted: 2 }],
        backgroundJobs: [{ jobId: 'job-9', command: 'pnpm build --watch', status: 'running' }],
        pendingApprovalsCount: 0,
        fileSnapshotsCount: 2,
      },
    });
    const cancelTool = vi.spyOn(api, 'cancelActiveTool').mockResolvedValue({ ok: true, cancelled: true });
    const resolvePlan = vi.spyOn(api, 'resolvePlanMode').mockResolvedValue({ ok: true, plan: { status: 'approved' } });
    const controlGoal = vi.spyOn(api, 'controlAgentGoal').mockResolvedValue({ ok: true, goal: { status: 'paused' } });
    const stopJob = vi.spyOn(api, 'stopBackgroundJob').mockResolvedValue({ ok: true });

    const { rerender } = render(
      <Harness
        agent={{
          id: 'bot-1',
          isRunning: false,
          activeProgress: {
            kind: 'workers',
            lane: 'worker',
            workerModel: 'gemini-2.5-pro',
            runningWorkers: 1,
            currentStep: '索引代码库',
          },
        }}
      />,
    );
    expect(screen.getByTestId('chat-task-capsule').textContent).toContain('后台子线程 · 主聊可用');

    rerender(
      <Harness
        agent={{
          id: 'bot-1',
          isRunning: true,
          activeProgress: {
            kind: 'live_step',
            lane: 'main',
            workerModel: 'gemini-2.5-pro',
            currentStep: '执行命令 · pnpm test',
            liveStep: { stepIndex: 4, toolName: 'box_exec', detail: 'pnpm test', startedAtMs: Date.now() - 5000 },
          },
        }}
      />,
    );
    expect(screen.getByTestId('chat-task-capsule').textContent).toContain('第 4 步');

    fireEvent.click(screen.getByTestId('chat-task-capsule'));
    await waitFor(() => expect(getProj).toHaveBeenCalledWith('bot-1'));
    await waitFor(() => expect(screen.getByTestId('capsule-plan-section')).toBeInTheDocument());
    expect(screen.getByTestId('chat-task-capsule-popover').textContent).toContain('gemini-2.5-pro');
    expect(screen.getByTestId('chat-task-capsule-popover').textContent).toContain('2 个改动文件');
    expect(screen.getByTestId('chat-task-capsule-popover').textContent).toContain('验证通过');

    fireEvent.click(screen.getByTestId('capsule-skip-step-btn'));
    await waitFor(() => expect(cancelTool).toHaveBeenCalledWith('bot-1'));

    fireEvent.click(screen.getByTestId('capsule-plan-approve-btn'));
    await waitFor(() => expect(resolvePlan).toHaveBeenCalledWith('bot-1', 'approve'));

    fireEvent.click(screen.getByTestId('capsule-goal-pause-btn'));
    await waitFor(() => expect(controlGoal).toHaveBeenCalledWith('bot-1', 'pause'));

    fireEvent.click(screen.getByTestId('capsule-stop-job-job-9'));
    await waitFor(() => expect(stopJob).toHaveBeenCalledWith('bot-1', 'job-9'));
  });

  it('displays plan review label on capsule pill when planStatus is awaiting_approval', () => {
    render(
      <Harness
        agent={{
          id: 'bot-plan',
          isRunning: false,
          activeProgress: {
            kind: 'needs_you',
            phase: 'blocked',
            planStatus: 'awaiting_approval',
            planTitle: '上线清单',
          },
        }}
      />,
    );
    expect(screen.getByTestId('chat-task-capsule').textContent).toContain('待你确认 · 计划评审');
  });

  it('sanitizes legacy raw tool labels and formats subagent summary in Sidebar', () => {
    expect(humanizeProgressText('第 3 步 · computer_window · bash', 'zh')).toBe('正在远程电脑执行命令');
    expect(humanizeProgressText('Step 2 · box_exec · bash', 'en')).toBe('Running command');
    expect(humanizeProgressText('整理发布日志', 'zh')).toBe('整理发布日志');

    expect(
      resolveCommandAwareToolLabel('computer_window', null, 'zh', {
        operation: 'local_exec',
        command: 'bash',
        args: ['-lc', 'ego-browser snapshot'],
      }),
    ).toBe('正在远程电脑操作浏览器…');

    expect(
      formatRunningSidebarProgress(
        {
          isComposingMessage: false,
          lastMessagePreview: null,
          activeProgress: {
            title: '第 3 步 · computer_window · bash',
            summary: '第 3 步 · computer_window · bash',
            phase: 'working',
            done: 0,
            total: 0,
            open: 0,
            blocked: 0,
            runningWorkers: 0,
          },
        },
        'zh',
      ),
    ).toBe('正在远程电脑执行命令');

    expect(
      formatRunningSidebarProgress(
        {
          isComposingMessage: false,
          lastMessagePreview: null,
          activeProgress: {
            summary: 'indexing',
            phase: 'working',
            done: 0,
            total: 0,
            open: 0,
            blocked: 0,
            runningWorkers: 2,
            workersPreview: [{ id: 's1', title: '分析日志', activity: '检索代码与日志' }],
          },
        },
        'zh',
      ),
    ).toBe('2 个子代理 · 检索代码与日志');
  });
});
