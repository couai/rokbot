import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  BotActivityRow,
  evaluateBotActivity,
  extractToolActivityDetail,
  formatToolElapsed,
  humanizeLiveStepDetail,
  humanizeProgressText,
} from '@/components/chat/BotActivityRow';
import { api } from '@/transport/api-client';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('BotActivityRow transparent progress detail', () => {
  it('formats per-tool elapsed time and scrubs secrets from detail previews', () => {
    expect(formatToolElapsed(0)).toBe('');
    expect(formatToolElapsed(9)).toBe('');
    expect(formatToolElapsed(10)).toBe('10s');
    expect(formatToolElapsed(59)).toBe('59s');
    expect(formatToolElapsed(75)).toBe('1m 15s');
    expect(formatToolElapsed(120)).toBe('2m');

    const detail = extractToolActivityDetail({
      kind: 'tool-call',
      id: 'tc-1',
      name: 'box_exec',
      input: { command: 'curl -H "Authorization: Bearer sk-1234567890abcdef" https://example.test' },
    } as never);
    expect(detail).toBeTruthy();
    expect(detail).not.toContain('sk-1234567890');
    expect(detail).toContain('***');
  });

  it('exposes activeToolDetail, turnToolCount, and renders step counter between tool steps', () => {
    const now = Date.now();
    const entries = [
      { kind: 'message', id: 'u1', role: 'user', content: 'test tts', timestampMs: now - 30_000 },
      { kind: 'tool-call', id: 'tc1', toolCallId: 'c1', name: 'box_exec', input: { command: 'ls -la' }, status: 'completed', timestampMs: now - 25_000 },
      { kind: 'tool-result', id: 'tr1', toolCallId: 'c1', output: 'ok', timestampMs: now - 24_000 },
      { kind: 'tool-call', id: 'tc2', toolCallId: 'c2', name: 'box_exec', input: { command: 'ssh mbp echo hi' }, status: 'running', timestampMs: now - 15_000 },
    ] as unknown as TolerantTranscriptEntry[];

    const evalRes = evaluateBotActivity({ entries, isRunning: true, nowMs: now });
    expect(evalRes.activeToolName).toBe('box_exec');
    expect(evalRes.activeToolDetail).toBe('ssh mbp echo hi');
    expect(evalRes.turnToolCount).toBe(2);

    render(
      <BotActivityRow
        agentId="b1"
        agentName="Bot"
        entries={entries}
        isRunning
        lang="zh"
        immediate
      />,
    );
    expect(screen.getByTestId('chat-activity-detail').textContent).toContain('ssh mbp echo hi');
    expect(screen.getByTestId('chat-activity-tool-timer').textContent).toMatch(/1[456]s/);

    // Between tool steps with >= 2 tool calls, shows step counter instead of generic phrase
    const betweenEntries = [
      { kind: 'message', id: 'u1', role: 'user', content: 'test tts', timestampMs: now - 30_000 },
      { kind: 'tool-call', id: 'tc1', toolCallId: 'c1', name: 'box_exec', input: { command: 'a' }, status: 'completed', timestampMs: now - 25_000 },
      { kind: 'tool-result', id: 'tr1', toolCallId: 'c1', output: 'ok', timestampMs: now - 24_000 },
      { kind: 'tool-call', id: 'tc2', toolCallId: 'c2', name: 'box_exec', input: { command: 'b' }, status: 'completed', timestampMs: now - 15_000 },
      { kind: 'tool-result', id: 'tr2', toolCallId: 'c2', output: 'ok', timestampMs: now - 14_000 },
    ] as unknown as TolerantTranscriptEntry[];
    render(
      <BotActivityRow
        agentId="b2"
        agentName="Bot2"
        entries={betweenEntries}
        isRunning
        lang="zh"
        immediate
      />,
    );
    const labels = screen.getAllByTestId('chat-activity-label').map((n) => n.textContent);
    expect(labels.some((t) => t?.includes('第 2 步'))).toBe(true);
  });

  it('shows active subagent count and summary without chevron, opens lightweight popover without stop buttons, and dismisses on backdrop/Escape', async () => {
    const getProj = vi.spyOn(api, 'getSessionProjection').mockResolvedValue({
      ok: true,
      projection: {
        version: 1,
        agentId: 'b-dual',
        generatedAtMs: Date.now(),
        status: { isRunning: false, awaitingUserResponse: null },
        plan: null,
        goal: null,
        workingState: { touchedFiles: ['src/index.ts'], verifications: [{ command: 'pnpm test', passed: true }] },
        activeSubagents: [
          {
            id: 'sub-42',
            prompt: '采集小红书通知并对比基线',
            status: 'running',
            model: 'gemini-2.5-pro',
            currentActivity: '在远程电脑操作浏览器采集页面',
            stepsCompleted: 3,
            startedAtMs: Date.now() - 12_000,
          },
        ],
        backgroundJobs: [],
        pendingApprovalsCount: 0,
        fileSnapshotsCount: 1,
      },
    });

    render(
      <BotActivityRow
        agentId="b-dual"
        agentName="小红书监控"
        entries={[]}
        isRunning={false}
        activeProgress={{
          runningWorkers: 2,
          workersPreview: [
            { id: 'sub-42', title: '采集小红书通知', activity: '在远程电脑操作浏览器采集页面', model: 'gemini-2.5-pro', steps: 3 },
          ],
        }}
        lang="zh"
        immediate
      />,
    );

    expect(screen.getByTestId('chat-activity-label').textContent).toBe('在远程电脑操作浏览器采集页面…');
    expect(screen.queryByTestId('chat-activity-workers-badge')).toBeNull();
    expect(screen.getByTestId('chat-activity-expand-toggle').textContent).not.toContain('子代理');
    expect(screen.getByTestId('chat-activity-expand-toggle').textContent).not.toContain('主聊可用');

    // No chevron icon on trigger button
    const toggle = screen.getByTestId('chat-activity-expand-toggle');
    expect(toggle.querySelector('svg.lucide-chevron-down, svg.lucide-chevron-right')).toBeNull();

    // Opens TaskCapsule-styled floating popover
    fireEvent.click(toggle);
    await waitFor(() => expect(getProj).toHaveBeenCalledWith('b-dual'));
    await waitFor(() => expect(screen.getByTestId('chat-activity-detail-panel')).toBeInTheDocument());
    expect(screen.getByTestId('chat-activity-detail-panel').textContent).toContain('后台任务');
    expect(screen.getByTestId('chat-activity-detail-panel').textContent).not.toContain('子代理');
    expect(screen.getByTestId('activity-panel-workers').textContent).toContain('gemini-2.5-pro');
    expect(screen.getByTestId('activity-panel-workers').textContent).toContain('采集小红书通知并对比基线');
    expect(screen.getByTestId('chat-activity-detail-panel').textContent).toContain('1 个改动文件');
    expect(screen.getByTestId('chat-activity-detail-panel').textContent).toContain('验证通过');

    // No stop buttons anywhere inside popover
    expect(screen.queryByTestId('activity-panel-stop-run')).toBeNull();
    expect(screen.queryByTestId('activity-stop-subagent-sub-42')).toBeNull();
    expect(screen.queryByTestId('activity-panel-skip-step')).toBeNull();
    expect(screen.queryByTestId('activity-panel-open-context')).toBeNull();
    expect(screen.getByTestId('chat-activity-detail-panel').textContent).not.toContain('停止');

    // Dismiss on backdrop click
    fireEvent.click(screen.getByTestId('chat-activity-popover-backdrop'));
    await waitFor(() => expect(screen.queryByTestId('chat-activity-detail-panel')).toBeNull());

    // Reopen and dismiss on Escape
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByTestId('chat-activity-detail-panel')).toBeInTheDocument());
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('chat-activity-detail-panel')).toBeNull());
  });

  it('does not render a footer loading spinner while projection fetch is pending', async () => {
    vi.spyOn(api, 'getSessionProjection').mockReturnValue(new Promise(() => {}));

    render(
      <BotActivityRow
        agentId="b-pending"
        agentName="Pending Bot"
        entries={[]}
        isRunning
        lang="zh"
        immediate
      />,
    );

    fireEvent.click(screen.getByTestId('chat-activity-expand-toggle'));
    const panel = await waitFor(() => screen.getByTestId('chat-activity-detail-panel'));
    // Only the top header status spinner should exist; no bottom-right footer spinner
    expect(panel.querySelectorAll('svg.animate-spin').length).toBe(1);
    expect(panel.querySelector('.border-t')).toBeNull();
  });

  it('keeps bottom-left BotActivityRow visible when background workers run even with streamingRepliesEnabled=false and streaming tail', () => {
    render(
      <BotActivityRow
        agentId="b-bg-nonstream"
        agentName="通用 bot"
        entries={[
          {
            kind: 'send-message',
            id: 's-1',
            streaming: true,
            message: { type: 'text', content: '正在帮你处理…' },
            timestampMs: Date.now(),
          } as unknown as TolerantTranscriptEntry,
        ]}
        isRunning={false}
        streamingRepliesEnabled={false}
        activeProgress={{
          runningWorkers: 1,
          workersPreview: [{ id: 'sub-9', title: '处理视频', activity: '连接远程主机' }],
        }}
        lang="zh"
        immediate
      />,
    );
    expect(screen.getByTestId('chat-progress-indicator')).toBeInTheDocument();
  });

  it('filters out done/failed subagents, terminal plans, and stale verifications while preserving ACP workers', async () => {
    const now = Date.now();
    vi.spyOn(api, 'getSessionProjection').mockResolvedValue({
      ok: true,
      projection: {
        version: 1,
        agentId: 'b-stale',
        generatedAtMs: now,
        status: { isRunning: false, awaitingUserResponse: null },
        plan: { status: 'approved', title: '已经结束的历史计划' },
        goal: null,
        workingState: {
          touchedFiles: ['src/a.ts'],
          verifications: [{ command: 'pnpm test', passed: true, atMs: now - 45 * 60_000 }],
        },
        activeSubagents: [
          { id: 'old-done', prompt: '开线程修吧，先按你说的改', status: 'done', model: 'deepseek-v4', startedAtMs: now - 600_000 },
          { id: 'old-failed', prompt: '旧的失败任务', status: 'failed', model: 'deepseek-v4', startedAtMs: now - 300_000 },
          { id: 'live-sub', prompt: '正在检查新 PR', status: 'running', model: 'gemini-2.5-pro', startedAtMs: now - 10_000 },
        ],
        backgroundJobs: [
          { jobId: 'j-done', command: 'echo old', status: 'completed' },
          { jobId: 'j-live', command: 'pnpm build', status: 'running', startedAtMs: now - 8_000 },
        ],
        pendingApprovalsCount: 0,
        fileSnapshotsCount: 0,
      },
    });

    render(
      <BotActivityRow
        agentId="b-stale"
        agentName="通用 bot"
        entries={[]}
        isRunning={false}
        activeProgress={{
          runningWorkers: 2,
          workersPreview: [
            {
              id: 'acp-7',
              title: 'Codex 修复样式',
              activity: '正在修改组件',
              model: 'codex-mini',
              steps: 4,
              startedAtMs: now - 12_000,
              kind: 'acp',
            },
          ],
        }}
        lang="zh"
        immediate
      />,
    );

    fireEvent.click(screen.getByTestId('chat-activity-expand-toggle'));
    const panel = await waitFor(() => screen.getByTestId('chat-activity-detail-panel'));
    await waitFor(() => expect(panel.textContent).toContain('正在检查新 PR'));
    expect(panel.textContent).not.toContain('开线程修吧，先按你说的改');
    expect(panel.textContent).not.toContain('旧的失败任务');
    expect(panel.textContent).not.toContain('echo old');
    expect(panel.textContent).not.toContain('已经结束的历史计划');
    expect(panel.textContent).not.toContain('验证通过');
    expect(panel.textContent).toContain('Codex 修复样式');
    expect(panel.textContent).toContain('ACP');
    expect(panel.textContent).toContain('正在编译检查');
    expect(panel.textContent).toContain('等待编译构建完成');
    expect(panel.textContent).not.toContain('pnpm build');
    expect(panel.textContent).toContain('1 个改动文件');
  });

  it('humanizes raw ssh/shell commands in Task Progress popover and truncates unrecognized long text', async () => {
    const rawSshCmd = "ssh -o ConnectTimeout=8 mbp 'cd ~/workspace/rokbot && git status'";
    const now = Date.now();
    vi.spyOn(api, 'getSessionProjection').mockResolvedValue({
      ok: true,
      projection: {
        version: 1,
        agentId: 'b-ssh',
        generatedAtMs: now,
        status: { isRunning: true, awaitingUserResponse: null },
        plan: null,
        goal: null,
        workingState: { touchedFiles: [], verifications: [] },
        activeSubagents: [],
        backgroundJobs: [
          {
            jobId: 'job-ssh',
            command: "ssh -o ConnectTimeout=8 mbp 'cd ~/workspace/rokbot && ls -la'",
            status: 'running',
            startedAtMs: now - 5_000,
          },
        ],
        pendingApprovalsCount: 0,
        fileSnapshotsCount: 0,
      },
    });

    render(
      <BotActivityRow
        agentId="b-ssh"
        agentName="Bot"
        entries={[]}
        isRunning
        activeProgress={{
          currentStep: rawSshCmd,
          liveStep: {
            stepIndex: 2,
            toolName: 'box_exec',
            detail: rawSshCmd,
            startedAtMs: now - 4_000,
          },
        }}
        lang="zh"
        immediate
      />,
    );

    fireEvent.click(screen.getByTestId('chat-activity-expand-toggle'));
    const panel = await waitFor(() => screen.getByTestId('chat-activity-detail-panel'));
    await waitFor(() => expect(panel.textContent).toContain('正在远程主机执行命令（MBP）'));
    expect(panel.textContent).not.toContain('ssh -o ConnectTimeout=8');
    expect(panel.textContent).not.toContain('~/workspace/rokbot');
    expect(panel.textContent).toContain('等待远程主机 MBP 返回');
    expect(humanizeLiveStepDetail(rawSshCmd, 'box_exec', '在远程主机操作代码库（MBP）', 'zh')).toBe('等待远程主机 MBP 返回');
    expect(humanizeProgressText(rawSshCmd, 'en')).toBe('Running Git on remote host (MBP)');
    expect(humanizeProgressText('这是一段非常非常长的自定义任务步骤描述文本用来验证超过四十个字符之后会被正确截断成省略号', 'zh').length).toBeLessThanOrEqual(41);
  });
});
