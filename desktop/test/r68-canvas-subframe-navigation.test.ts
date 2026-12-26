import { describe, expect, it } from 'vitest';
import { isAllowedSenderFrame, isAllowedSubframeNavigation } from '../src/main/ipc-security.js';

describe('isAllowedSubframeNavigation', () => {
  it('allows about:srcdoc, about:blank, custom app schemes, and local blob URLs', () => {
    expect(isAllowedSubframeNavigation('about:srcdoc')).toBe(true);
    expect(isAllowedSubframeNavigation('about:blank')).toBe(true);
    expect(isAllowedSubframeNavigation('rokbot-canvas://bot-1/cnv-1/index.html')).toBe(true);
    expect(isAllowedSubframeNavigation('rokbot-app://app/index.html')).toBe(true);
    expect(isAllowedSubframeNavigation('rokbot-host://file/1')).toBe(true);
    expect(isAllowedSubframeNavigation('blob:rokbot-app://app/pdf-1')).toBe(true);
    expect(isAllowedSubframeNavigation('blob:http://127.0.0.1:5173/abc')).toBe(true);
    expect(isAllowedSubframeNavigation('blob:http://localhost:3000/xyz')).toBe(true);
    expect(isAllowedSubframeNavigation('blob:https://host.example.com/abc')).toBe(true);
    expect(isAllowedSubframeNavigation('blob:http://192.168.1.5:18990/abc')).toBe(true);
    expect(isAllowedSubframeNavigation('https://example.com/embed')).toBe(true);
  });

  it('blocks unsafe subframe schemes', () => {
    expect(isAllowedSubframeNavigation('javascript:alert(1)')).toBe(false);
    expect(isAllowedSubframeNavigation('file:///etc/passwd')).toBe(false);
    expect(isAllowedSubframeNavigation('blob:file:///etc/passwd')).toBe(false);
    expect(isAllowedSubframeNavigation('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isAllowedSubframeNavigation('')).toBe(false);
  });

  it('keeps IPC sender frame validation strictly closed for about:srcdoc and subframes', () => {
    expect(isAllowedSenderFrame({ url: 'about:srcdoc' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'about:blank' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'rokbot-canvas://bot-1/cnv-1/index.html' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'blob:rokbot-app://app/pdf-1' })).toBe(false);
  });
});
