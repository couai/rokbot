import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ToolCallTranscriptEntry, ToolResultTranscriptEntry } from '@rokbot/protocol';
import { TaskCapsule } from '@/components/chat/TaskCapsule';
import { ToolDetailDrawer } from '@/components/chat/ToolDetailDrawer';

describe('Kernel ACP Phase 2B UI (Issue #634)', () => {
  it('renders live ACP progress section in TaskCapsule with badge, mode, plan checklist, and recent tools', () => {
    const containerRef = { current: null } as React.RefObject<HTMLDivElement | null>;
    const setCapsuleOpen = vi.fn();
    render(
      <TaskCapsule
        agent={{
          id: 'main',
          isRunning: false,
          activeProgress: {
            kind: 'workers',
            lane: 'worker',
            runningWorkers: 1,
            currentStep: 'Applying patch',
            workersPreview: [
              {
                id: 'acp-run-1',
                title: 'ACP: codex',
                kind: 'acp',
                acpProfileId: 'codex',
                acpMode: 'plan',
                steps: 3,
                startedAtMs: Date.now() - 12_000,
                acpPlan: [
                  { content: 'Inspect repo', status: 'completed', priority: 'high' },
                  { content: 'Write fix', status: 'in_progress' },
                  { content: 'Run tests', status: 'pending' },
                ],
                acpRecentTools: [
                  { title: 'Read runner.ts', kind: 'read', status: 'completed' },
                  { title: 'Edit TaskCapsule.tsx', kind: 'edit', status: 'in_progress' },
                ],
              },
            ],
          },
        }}
        lang="en"
        capsuleOpen={true}
        setCapsuleOpen={setCapsuleOpen}
        containerRef={containerRef}
      />,
    );

    const section = screen.getByTestId('capsule-acp-section');
    expect(section).toBeTruthy();
    expect(section.textContent).toContain('ACP');
    expect(section.textContent).toContain('codex');
    expect(section.textContent).toContain('plan');
    expect(section.textContent).toContain('Inspect repo');
    expect(section.textContent).toContain('Write fix');
    expect(section.textContent).toContain('Run tests');
    expect(section.textContent).toContain('Read runner.ts');
    expect(section.textContent).toContain('Edit TaskCapsule.tsx');
  });

  it('renders structured ACP Run Summary above raw JSON in ToolDetailDrawer for acp_run results', () => {
    const toolCall = {
      kind: 'tool-call',
      id: 'tc-acp-1',
      toolCallId: 'call-acp-1',
      name: 'acp_run',
      status: 'completed',
      input: { profileId: 'codex', prompt: 'Fix flaky test' },
      timestampMs: Date.now(),
    } as unknown as ToolCallTranscriptEntry;

    const toolResult = {
      kind: 'tool-result',
      id: 'tr-acp-1',
      toolCallId: 'call-acp-1',
      isError: false,
      durationMs: 1450,
      output: {
        ok: true,
        run: {
          id: 'acp-run-9',
          profileId: 'codex',
          status: 'completed',
          mode: 'code',
          stopReason: 'end_turn',
          model: 'gpt-5-codex',
          plan: [
            { content: 'Reproduce failure', status: 'completed' },
            { content: 'Verify green', status: 'completed' },
          ],
          toolCalls: [
            {
              toolCallId: 't1',
              title: 'Read test file',
              kind: 'read',
              status: 'completed',
              locations: [{ path: 'tests/app.test.ts', line: 42 }],
            },
          ],
          usage: {
            inputTokens: 1200,
            outputTokens: 340,
            cachedTokens: 600,
            costUsd: 0.0156,
            currency: 'USD',
          },
        },
      },
      timestampMs: Date.now(),
    } as unknown as ToolResultTranscriptEntry;

    render(<ToolDetailDrawer toolCall={toolCall} toolResult={toolResult} onClose={vi.fn()} />);

    const summary = screen.getByTestId('tool-drawer-acp-summary');
    expect(summary).toBeTruthy();
    expect(summary.textContent).toContain('ACP');
    expect(summary.textContent).toContain('codex');
    expect(summary.textContent).toContain('completed');
    expect(summary.textContent).toContain('code');
    expect(summary.textContent).toContain('end_turn');
    expect(summary.textContent).toContain('gpt-5-codex');
    expect(summary.textContent).toContain('Reproduce failure');
    expect(summary.textContent).toContain('Read test file');
    expect(summary.textContent).toContain('tests/app.test.ts:42');
    expect(summary.textContent).toContain('in 1200');
    expect(summary.textContent).toContain('out 340');
    expect(summary.textContent).toContain('cached 600');
    expect(summary.textContent).toContain('$0.0156');

    // Raw JSON remains visible for debugging
    expect(screen.getByTestId('tool-detail-drawer').textContent).toContain('"acp-run-9"');
  });
});
