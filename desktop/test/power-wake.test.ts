import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPowerWakeHandler,
  DEFAULT_POWER_WAKE_DEBOUNCE_MS,
  reconnectActiveRemoteServices,
  type ReconnectableService,
} from '../src/main/power-wake.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('createPowerWakeHandler', () => {
  it('reconnects all 3 remote services when an active account exists', async () => {
    const onBroadcastPowerResume = vi.fn();
    const restartHostStreams = vi.fn();
    const restoreDockVisibility = vi.fn();
    const ensureTailcatHealthyOnWake = vi.fn(async () => true);
    const refreshTailcatLinkOnUnhealthy = vi.fn();
    const getActiveAccount = vi.fn(async () => ({ id: 'acc-1' }));

    const cuaRelay: ReconnectableService = { reconnect: vi.fn() };
    const agyRemoteService: ReconnectableService = { reconnect: vi.fn() };
    const workbenchRemoteService: ReconnectableService = { reconnect: vi.fn() };

    const handlePowerWake = createPowerWakeHandler({
      onBroadcastPowerResume,
      restartHostStreams,
      restoreDockVisibility,
      ensureTailcatHealthyOnWake,
      refreshTailcatLinkOnUnhealthy,
      getActiveAccount,
      getReconnectServices: () => [cuaRelay, agyRemoteService, workbenchRemoteService],
    });

    await expect(handlePowerWake()).resolves.toBe(true);

    expect(onBroadcastPowerResume).toHaveBeenCalledTimes(1);
    expect(restartHostStreams).toHaveBeenCalledTimes(1);
    expect(restoreDockVisibility).toHaveBeenCalledTimes(1);
    expect(ensureTailcatHealthyOnWake).toHaveBeenCalledTimes(1);
    expect(refreshTailcatLinkOnUnhealthy).not.toHaveBeenCalled();
    expect(getActiveAccount).toHaveBeenCalledTimes(1);
    expect(cuaRelay.reconnect).toHaveBeenCalledTimes(1);
    expect(agyRemoteService.reconnect).toHaveBeenCalledTimes(1);
    expect(workbenchRemoteService.reconnect).toHaveBeenCalledTimes(1);
  });

  it('coalesces rapid back-to-back resume + unlock-screen events within debounce window and allows wake after cooldown', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const onBroadcastPowerResume = vi.fn();
    const restartHostStreams = vi.fn();
    const restoreDockVisibility = vi.fn();
    const ensureTailcatHealthyOnWake = vi.fn(async () => false);
    const refreshTailcatLinkOnUnhealthy = vi.fn();
    const getActiveAccount = vi.fn(async () => ({ id: 'acc-1' }));

    const cuaRelay: ReconnectableService = { reconnect: vi.fn() };
    const agyRemoteService: ReconnectableService = { reconnect: vi.fn() };
    const workbenchRemoteService: ReconnectableService = { reconnect: vi.fn() };

    const handlePowerWake = createPowerWakeHandler({
      onBroadcastPowerResume,
      restartHostStreams,
      restoreDockVisibility,
      ensureTailcatHealthyOnWake,
      refreshTailcatLinkOnUnhealthy,
      getActiveAccount,
      getReconnectServices: () => [cuaRelay, agyRemoteService, workbenchRemoteService],
    });

    // Simulate `resume` followed immediately by `unlock-screen`
    await expect(handlePowerWake()).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    await expect(handlePowerWake()).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(DEFAULT_POWER_WAKE_DEBOUNCE_MS - 201);
    await expect(handlePowerWake()).resolves.toBe(false);

    expect(onBroadcastPowerResume).toHaveBeenCalledTimes(1);
    expect(restartHostStreams).toHaveBeenCalledTimes(1);
    expect(restoreDockVisibility).toHaveBeenCalledTimes(1);
    expect(ensureTailcatHealthyOnWake).toHaveBeenCalledTimes(1);
    expect(refreshTailcatLinkOnUnhealthy).toHaveBeenCalledTimes(1);
    expect(getActiveAccount).toHaveBeenCalledTimes(1);
    expect(cuaRelay.reconnect).toHaveBeenCalledTimes(1);
    expect(agyRemoteService.reconnect).toHaveBeenCalledTimes(1);
    expect(workbenchRemoteService.reconnect).toHaveBeenCalledTimes(1);

    // Advance past the 1500ms debounce window; next wake executes again
    await vi.advanceTimersByTimeAsync(1);
    await expect(handlePowerWake()).resolves.toBe(true);

    expect(onBroadcastPowerResume).toHaveBeenCalledTimes(2);
    expect(restartHostStreams).toHaveBeenCalledTimes(2);
    expect(cuaRelay.reconnect).toHaveBeenCalledTimes(2);
    expect(agyRemoteService.reconnect).toHaveBeenCalledTimes(2);
    expect(workbenchRemoteService.reconnect).toHaveBeenCalledTimes(2);
  });

  it('skips remote service reconnects when no active account exists', async () => {
    const cuaRelay: ReconnectableService = { reconnect: vi.fn() };
    const agyRemoteService: ReconnectableService = { reconnect: vi.fn() };
    const workbenchRemoteService: ReconnectableService = { reconnect: vi.fn() };

    const handlePowerWake = createPowerWakeHandler({
      onBroadcastPowerResume: vi.fn(),
      restartHostStreams: vi.fn(),
      restoreDockVisibility: vi.fn(),
      ensureTailcatHealthyOnWake: vi.fn(async () => true),
      refreshTailcatLinkOnUnhealthy: vi.fn(),
      getActiveAccount: vi.fn(async () => null),
      getReconnectServices: () => [cuaRelay, agyRemoteService, workbenchRemoteService],
    });

    await expect(handlePowerWake()).resolves.toBe(true);

    expect(cuaRelay.reconnect).not.toHaveBeenCalled();
    expect(agyRemoteService.reconnect).not.toHaveBeenCalled();
    expect(workbenchRemoteService.reconnect).not.toHaveBeenCalled();
  });

  it('handles null optional services, service reconnect errors, and rejected promises without blocking', async () => {
    const cuaRelay: ReconnectableService = {
      reconnect: vi.fn(() => {
        throw new Error('cua reconnect failed');
      }),
    };
    const agyRemoteService: ReconnectableService = { reconnect: vi.fn() };

    reconnectActiveRemoteServices([cuaRelay, agyRemoteService, null, undefined]);
    expect(cuaRelay.reconnect).toHaveBeenCalledTimes(1);
    expect(agyRemoteService.reconnect).toHaveBeenCalledTimes(1);

    let unhandled = 0;
    const onUnhandled = () => {
      unhandled += 1;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const handlePowerWake = createPowerWakeHandler({
        onBroadcastPowerResume: vi.fn(),
        restartHostStreams: vi.fn(),
        restoreDockVisibility: vi.fn(),
        ensureTailcatHealthyOnWake: vi.fn(async () => {
          throw new Error('tailcat probe failed');
        }),
        refreshTailcatLinkOnUnhealthy: vi.fn(),
        getActiveAccount: vi.fn(async () => {
          throw new Error('store locked');
        }),
        getReconnectServices: () => [cuaRelay, agyRemoteService, null],
      });

      await expect(handlePowerWake()).resolves.toBe(true);
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
