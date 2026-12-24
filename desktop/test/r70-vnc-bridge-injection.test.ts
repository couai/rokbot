import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildVncFallbackStyleInjectionCode,
  buildVncSubframeInjectionCode,
  FALLBACK_VNC_HIDE_CHROME_CSS,
  isVncViewerFrameUrl,
  loadVncEmbedBridgeAssets,
  parseVncEmbedBridgeHtml,
} from '../src/main/vnc-bridge.js';

describe('Round 70: Electron VNC subframe bridge injection', () => {
  it('matches only trusted http/https noVNC viewer HTML frame URLs', () => {
    expect(isVncViewerFrameUrl('http://127.0.0.1:8000/vnc/desktop/vnc.html?ticket=abc')).toBe(true);
    expect(isVncViewerFrameUrl('https://prokbot.cosfoc.com/vnc/fork/vnc_lite.html?token=2')).toBe(true);
    expect(isVncViewerFrameUrl('https://prokbot.cosfoc.com/vnc/desktop/vnc_auto.html')).toBe(true);

    // Reject non-viewer assets, websockify, traversal, and non-http schemes
    expect(isVncViewerFrameUrl('http://127.0.0.1:8000/vnc/desktop/websockify')).toBe(false);
    expect(isVncViewerFrameUrl('http://127.0.0.1:8000/vnc/desktop/app/ui.js')).toBe(false);
    expect(isVncViewerFrameUrl('http://127.0.0.1:8000/api/status')).toBe(false);
    expect(isVncViewerFrameUrl('file:///usr/share/novnc/vnc.html')).toBe(false);
    expect(isVncViewerFrameUrl('javascript:alert(1)')).toBe(false);
    expect(isVncViewerFrameUrl('')).toBe(false);
  });

  it('loads and parses the real Android vnc_embed_bridge.html asset cleanly', () => {
    const devBaseDir = path.resolve(__dirname, '../src/main');
    const assets = loadVncEmbedBridgeAssets(devBaseDir);
    expect(assets).not.toBeNull();
    expect(assets!.css).toContain('#noVNC_control_bar_anchor');
    expect(assets!.script).toContain('window.__rokbotVncExec');
    expect(assets!.script).toContain('setViewOnly');
    expect(assets!.script).toContain('__rokbotVncBridgeInstalled');
  });

  it('returns null when style or script markers are missing', () => {
    expect(parseVncEmbedBridgeHtml('')).toBeNull();
    expect(parseVncEmbedBridgeHtml('<style>body{}</style>')).toBeNull();
    expect(parseVncEmbedBridgeHtml('<style id="rokbot-vnc-embed-style">body{}</style>')).toBeNull();
  });

  it('builds syntactically valid idempotent subframe injection code with immediate state postMessage', () => {
    const devBaseDir = path.resolve(__dirname, '../src/main');
    const assets = loadVncEmbedBridgeAssets(devBaseDir);
    expect(assets).not.toBeNull();

    const code = buildVncSubframeInjectionCode(assets!);
    expect(() => new Function(code)).not.toThrow();
    expect(code).toContain('rokbot-vnc-embed-style');
    expect(code).toContain('rokbot-vnc-noscroll');
    expect(code).toContain('__rokbotVncBridgeInstalled');
    expect(code).toContain('window.parent.postMessage(window.__rokbotVnc.getState()');
    expect(code).not.toContain('<script');

    const fallbackCode = buildVncFallbackStyleInjectionCode();
    expect(() => new Function(fallbackCode)).not.toThrow();
    expect(FALLBACK_VNC_HIDE_CHROME_CSS).toContain('#noVNC_control_bar_anchor');
    expect(fallbackCode).toContain('rokbot-vnc-embed-style');
  });
});
