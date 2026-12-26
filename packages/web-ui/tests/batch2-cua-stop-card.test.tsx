import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CuaLiveStopCard } from '../src/components/chat/CuaLiveStopCard';
import { CuaIndicatorShell } from '../src/components/workspace/CuaIndicatorShell';
import { useUiStore } from '../src/stores/ui-store';
import { DESKTOP_BRIDGE_VERSION } from '../src/transport/desktop-bridge';

afterEach(() => {
  cleanup();
  useUiStore.setState({ cuaStatus: null });
  delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
});

describe('Batch 2: CuaLiveStopCard', () => {
  it('renders nothing when CUA driver is idle', () => {
    useUiStore.setState({ cuaStatus: null });
    const { container } = render(<CuaLiveStopCard />);
    expect(container.firstChild).toBeNull();
  });

  it('shows active task progress and calls emergencyStop on click', async () => {
    const stoppedSnapshot = {
      enabled: true,
      ready: true,
      running: false,
      activeTask: null,
      capabilities: [],
      displays: [],
      permissions: { screenRecording: true, accessibility: true },
    };
    const emergencyStop = vi.fn(async () => stoppedSnapshot);
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      cua: { emergencyStop },
    };

    useUiStore.setState({
      cuaStatus: {
        enabled: true,
        ready: true,
        running: true,
        capabilities: [],
        displays: [],
        permissions: { screenRecording: true, accessibility: true },
        activeTask: {
          summary: 'Clicking submit button',
          stepIndex: 2,
          totalSteps: 4,
          startedAtMs: Date.now(),
        },
      } as never,
    });

    render(<CuaLiveStopCard />);
    expect(screen.getByTestId('cua-live-stop-card')).toBeTruthy();
    expect(screen.getByText('Clicking submit button')).toBeTruthy();
    expect(screen.getByText('2/4')).toBeTruthy();

    fireEvent.click(screen.getByTestId('cua-live-stop-btn'));
    await waitFor(() => {
      expect(emergencyStop).toHaveBeenCalledWith('user-stop-card');
    });
    expect(useUiStore.getState().cuaStatus?.running).toBe(false);
  });
});

describe('Native CUA v2: CuaIndicatorShell', () => {
  it('renders transparent floating indicator when active and calls emergencyStop on click', async () => {
    const activeSnap = {
      pluginId: 'cua-driver',
      enabled: true,
      available: true,
      running: true,
      emergencyStopped: false,
      platform: 'darwin',
      machineId: 'mac-1',
      version: '2.0.0',
      mode: 'native',
      engine: 'screen-capture-kit',
      capabilities: ['cua', 'cua-v2'],
      displays: [],
      permissions: { screenRecording: 'granted', accessibility: 'granted', canPrompt: true },
      actionLogCount: 0,
      updatedAtMs: Date.now(),
      activeTask: {
        action: 'cua_act',
        summary: 'Click Save button',
        stepIndex: 1,
        totalSteps: 3,
        startedAtMs: Date.now(),
      },
    };
    const emergencyStop = vi.fn(async () => ({ ...activeSnap, running: false, activeTask: undefined }));
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      cua: {
        status: vi.fn(async () => activeSnap),
        onStatusChanged: () => () => {},
        emergencyStop,
      },
    };

    render(<CuaIndicatorShell />);
    await waitFor(() => {
      expect(screen.getByTestId('cua-indicator-shell')).toBeTruthy();
    });
    expect(document.documentElement.classList.contains('rok-transparent-shell')).toBe(true);
    expect(screen.getByText('Click Save button')).toBeTruthy();
    expect(screen.getByText('1/3')).toBeTruthy();

    fireEvent.click(screen.getByTestId('cua-indicator-stop-btn'));
    await waitFor(() => {
      expect(emergencyStop).toHaveBeenCalledWith('indicator');
    });
  });
});
