import { describe, expect, it, vi } from 'vitest';
import { appendChromiumFeatureSwitch } from '../src/main/desktop-settings.js';

describe('appendChromiumFeatureSwitch', () => {
  function makeCommandLine(initial: Record<string, string> = {}) {
    const store = { ...initial };
    return {
      store,
      getSwitchValue: vi.fn((name: string) => store[name] ?? ''),
      appendSwitch: vi.fn((name: string, value?: string) => {
        store[name] = value ?? '';
      }),
    };
  }

  it('sets a feature on an empty switch', () => {
    const cmd = makeCommandLine();
    appendChromiumFeatureSwitch(cmd, 'disable-features', 'WebRtcAllowInputVolumeAdjustment');
    expect(cmd.appendSwitch).toHaveBeenCalledWith(
      'disable-features',
      'WebRtcAllowInputVolumeAdjustment',
    );
    expect(cmd.store['disable-features']).toBe('WebRtcAllowInputVolumeAdjustment');
  });

  it('merges with existing comma-separated features without dropping them', () => {
    const cmd = makeCommandLine({
      'disable-features': 'CalculateNativeWinOcclusion, MediaRouter',
    });
    appendChromiumFeatureSwitch(cmd, 'disable-features', 'WebRtcAllowInputVolumeAdjustment');
    expect(cmd.store['disable-features']).toBe(
      'CalculateNativeWinOcclusion,MediaRouter,WebRtcAllowInputVolumeAdjustment',
    );
  });

  it('is idempotent when feature is already present', () => {
    const cmd = makeCommandLine({
      'disable-features': 'MediaRouter,WebRtcAllowInputVolumeAdjustment',
    });
    appendChromiumFeatureSwitch(cmd, 'disable-features', 'WebRtcAllowInputVolumeAdjustment');
    expect(cmd.store['disable-features']).toBe('MediaRouter,WebRtcAllowInputVolumeAdjustment');
  });
});
