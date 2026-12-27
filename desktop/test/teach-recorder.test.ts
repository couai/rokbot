import { describe, expect, it } from 'vitest';
import { TeachDesktopCaptureController } from '../src/main/teach-recorder.js';

function makeSolidBase64(val: number, size = 1024): string {
  return Buffer.alloc(size, val).toString('base64');
}

describe('TeachDesktopCaptureController', () => {
  it('captures cursor coordinates (logical + normalized 0-999), AX element, dedups periodic unchanged frames, and forces annotation/manual frames', async () => {
    let clock = 10_000;
    let imgByte = 12;
    let cursorPt = { x: 640, y: 360 };
    let axShouldFail = false;

    const ctrl = new TeachDesktopCaptureController({
      now: () => clock,
      minIntervalMs: 1000,
      captureScreen: async () => ({
        base64: makeSolidBase64(imgByte),
        mimeType: 'image/jpeg',
        width: 1280,
        height: 720,
      }),
      getCursorPoint: () => cursorPt,
      getDisplayForPoint: () => ({ x: 0, y: 0, width: 1280, height: 720 }),
      readActiveWindow: async () => ({ appName: 'Safari', title: 'Settings' }),
      inspectCursorPoint: async () => {
        if (axShouldFail) throw new Error('ax unavailable');
        return {
          appName: 'Safari',
          windowTitle: 'Settings',
          element: { role: 'AXButton', label: 'Save Changes', url: 'https://example.com/settings' },
        };
      },
    });

    // Initial forced start frame
    const r1 = await ctrl.captureStepFrame({ sessionId: 's1', trigger: 'start' });
    expect(r1.ok).toBe(true);
    expect(r1.imageDataUrl).toContain('data:image/jpeg;base64,');
    expect(r1.cursor).toMatchObject({
      x: 640,
      y: 360,
      nx: 500,
      ny: 500,
      appName: 'Safari',
      windowTitle: 'Settings',
      element: { role: 'AXButton', label: 'Save Changes' },
    });
    expect(r1.note).toContain('Save Changes');

    // Rate-limited periodic frame
    clock += 300;
    const r2 = await ctrl.captureStepFrame({ sessionId: 's1', trigger: 'periodic' });
    expect(r2.skippedReason).toBe('rate_limited');

    // Unchanged periodic frame after interval
    clock += 1200;
    const r3 = await ctrl.captureStepFrame({ sessionId: 's1', trigger: 'periodic' });
    expect(r3.skippedReason).toBe('unchanged');

    // Forced annotation frame bypasses unchanged & rate limit, and tolerates AX failure
    clock += 50;
    cursorPt = { x: 1280, y: 0 };
    axShouldFail = true;
    const r4 = await ctrl.captureStepFrame({ sessionId: 's1', trigger: 'annotation' });
    expect(r4.ok).toBe(true);
    expect(r4.imageDataUrl).toBeTruthy();
    expect(r4.cursor?.nx).toBe(999);
    expect(r4.cursor?.ny).toBe(0);
    expect(r4.cursor?.appName).toBe('Safari');
    expect(r4.skippedReason).toBeUndefined();
  });
});
