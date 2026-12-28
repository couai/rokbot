import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodingWorkbenchView } from '@/components/coding-workbench';
import { useSessionStore } from '@/stores/session-store';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';

describe('CodingWorkbenchView', () => {
  afterEach(() => {
    delete (window as { rokbot?: unknown; rokbotDesktop?: unknown }).rokbot;
    delete (window as { rokbot?: unknown; rokbotDesktop?: unknown }).rokbotDesktop;
  });

  it('shows desktop-only notice in plain browser', () => {
    useSessionStore.setState({ lang: 'zh-CN', localeMode: 'zh-CN' });
    render(<CodingWorkbenchView />);
    expect(screen.getByTestId('coding-workbench-desktop-only')).toBeInTheDocument();
    expect(screen.getByText(/需在桌面端使用/)).toBeInTheDocument();
  });

  it('renders 3-pane workspace and forwards approval actions through desktop bridge', async () => {
    const resolveApproval = vi.fn().mockResolvedValue(true);
    const getDiff = vi.fn().mockResolvedValue([
      { path: 'src/index.ts', status: 'M', additions: 2, deletions: 1, patch: '+const a = 1;\n-const a = 0;' },
    ]);

    (window as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      workbench: {
        getSnapshot: vi.fn().mockResolvedValue({
          engines: [{ id: 'codex', name: 'Codex', available: true, models: [{ id: 'gpt-6.3-astra', name: 'gpt-6.3-astra' }] }],
          projects: [{ id: 'p1', name: 'demo', path: '/tmp/demo', isGitRepo: true, branch: 'main', addedAt: 1 }],
          threads: [
            {
              id: 't1',
              projectId: 'p1',
              title: 'Fix adapter',
              cwd: '/tmp/demo',
              branch: 'rokbot/t1',
              engine: 'codex',
              permissionMode: 'acceptEdits',
              status: 'awaiting_approval',
              items: [
                {
                  id: 'app-1',
                  kind: 'approval',
                  title: '审批命令执行',
                  text: 'echo hi',
                  approvalId: 'srv-1',
                  status: 'pending',
                  createdAt: 1,
                },
              ],
              pendingApprovals: [
                { id: 'srv-1', threadId: 't1', kind: 'command', title: '审批命令执行', detail: 'echo hi', createdAt: 1 },
              ],
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        }),
        detectEngines: vi.fn(),
        pickProject: vi.fn(),
        addProject: vi.fn(),
        removeProject: vi.fn(),
        createThread: vi.fn(),
        deleteThread: vi.fn(),
        sendTurn: vi.fn(),
        interruptThread: vi.fn(),
        resolveApproval,
        getDiff,
        discardFile: vi.fn(),
        commit: vi.fn(),
        runCommand: vi.fn(),
        onEvent: vi.fn(() => () => {}),
      },
    };

    render(<CodingWorkbenchView />);
    await waitFor(() => expect(screen.getByTestId('coding-workbench-root')).toBeInTheDocument());
    expect(screen.getByTestId('workbench-approval-srv-1')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('workbench-approve-once-srv-1'));
    expect(resolveApproval).toHaveBeenCalledWith('srv-1', 'accept');
  });
});
