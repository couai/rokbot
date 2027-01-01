import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  BotActivityRow,
  resolveCommandAwareToolLabel,
  resolveToolActivityLabel,
} from '@/components/chat/BotActivityRow';
import { buildRunningSuggestionChips } from '@/components/chat/Composer';

describe('Running activity anti-anxiety polish and contextual chips', () => {
  it('maps new harness/worker tools and command-aware box_exec labels cleanly', () => {
    expect(resolveToolActivityLabel('SendVoiceNote', 'zh')).toBe('正在合成语音…');
    expect(resolveToolActivityLabel('ReadSpilledOutput', 'zh')).toBe('正在查阅完整输出…');
    expect(resolveToolActivityLabel('ToolSearch', 'zh')).toBe('正在按需加载工具…');
    expect(resolveToolActivityLabel('DispatchWorkerTask', 'zh')).toBe('正在处理…');
    expect(resolveToolActivityLabel('CheckWorkerStatus', 'zh')).toBe('正在查看进度…');

    expect(resolveCommandAwareToolLabel('box_exec', 'ssh mbp echo hi', 'zh')).toBe('正在远程主机执行命令（MBP）…');
    expect(resolveCommandAwareToolLabel('box_exec', 'grep -rn foo src/', 'zh')).toBe('正在检索日志与文件…');
    expect(resolveCommandAwareToolLabel('box_exec', 'pnpm vitest run', 'zh')).toBe('正在运行测试…');
    expect(resolveCommandAwareToolLabel('box_exec', 'pnpm build && tsc', 'zh')).toBe('正在编译检查…');
    expect(resolveCommandAwareToolLabel('box_exec', 'git status', 'zh')).toBe('正在执行 Git 操作…');
    expect(resolveCommandAwareToolLabel('box_exec', 'curl https://example.com', 'zh')).toBe('正在请求接口…');
  });

  it('shows inline skip/pivot quick actions only after 15s and preserves redacted preview detail', () => {
    const now = Date.now();
    const onQuickAction = vi.fn();
    const shortEntries = [
      { kind: 'message', id: 'u1', role: 'user', content: 'run', timestampMs: now - 10_000 },
      { kind: 'tool-call', id: 'tc1', toolCallId: 'c1', name: 'box_exec', input: { command: 'ssh mbp echo hi' }, status: 'running', timestampMs: now - 8_000 },
    ] as unknown as TolerantTranscriptEntry[];

    const { rerender } = render(
      <BotActivityRow
        agentId="b1"
        agentName="Bot"
        entries={shortEntries}
        isRunning
        lang="zh"
        immediate
        onQuickAction={onQuickAction}
      />,
    );
    expect(screen.queryByTestId('chat-activity-action-skip')).toBeNull();
    expect(screen.getByTestId('chat-activity-detail').textContent).toContain('ssh mbp echo hi');

    const longEntries = [
      { kind: 'message', id: 'u1', role: 'user', content: 'run', timestampMs: now - 25_000 },
      { kind: 'tool-call', id: 'tc2', toolCallId: 'c2', name: 'box_exec', input: { command: 'ssh mbp grep -rn foo' }, status: 'running', timestampMs: now - 20_000 },
    ] as unknown as TolerantTranscriptEntry[];

    rerender(
      <BotActivityRow
        agentId="b1"
        agentName="Bot"
        entries={longEntries}
        isRunning
        lang="zh"
        immediate
        onQuickAction={onQuickAction}
      />,
    );
    const skipBtn = screen.getByTestId('chat-activity-action-skip');
    const pivotBtn = screen.getByTestId('chat-activity-action-pivot');
    fireEvent.click(skipBtn);
    fireEvent.click(pivotBtn);
    expect(onQuickAction).toHaveBeenNthCalledWith(1, '跳过这步');
    expect(onQuickAction).toHaveBeenNthCalledWith(2, '换个方式');
  });

  it('builds contextual one-tap running suggestion chips for ZH and EN', () => {
    expect(buildRunningSuggestionChips('zh').map((c) => c.text)).toEqual([
      '进展如何',
      '换个快办法',
      '先给目前结论',
      '停一下',
    ]);
    expect(buildRunningSuggestionChips('en').map((c) => c.text)).toEqual([
      'Progress update',
      'Try a faster way',
      'Share current findings',
      'Stop',
    ]);
  });
});
