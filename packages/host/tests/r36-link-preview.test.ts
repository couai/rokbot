import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LinkPreviewService, parseHtmlMetadata } from '../src/server/link-preview.js';

describe('Round 36: LinkPreview fixes', () => {
  it('does not falsely reject pages mentioning cloudflare CDN assets', () => {
    const html = `<!doctype html><html><head>
      <title>Useful Article</title>
      <script src="https://cdnjs.cloudflare.com/ajax/libs/jquery/3.7.1/jquery.min.js"></script>
      <meta property="og:title" content="Useful Article" />
      <meta property="og:description" content="Loaded with Cloudflare CDN script" />
    </head><body><p>Hello</p></body></html>`;
    const meta = parseHtmlMetadata(html, new URL('https://example.com/article'));
    expect(meta.isGated).toBe(false);
    expect(meta.title).toBe('Useful Article');
    expect(meta.description).toBe('Loaded with Cloudflare CDN script');
  });

  it('rejects real anti-bot gate titles and captcha paths', () => {
    const gateZh = parseHtmlMetadata('<html><head><title>安全验证</title></head></html>', new URL('https://mp.weixin.qq.com/s/abc'));
    expect(gateZh.isGated).toBe(true);

    const gateCf = parseHtmlMetadata('<html><head><title>Just a moment...</title></head></html>', new URL('https://example.com/'));
    expect(gateCf.isGated).toBe(true);

    const gatePath = parseHtmlMetadata('<html><head><title>Normal</title></head></html>', new URL('https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha'));
    expect(gatePath.isGated).toBe(true);
  });

  it('prioritizes raster favicon candidates, skips svg, and appends fallbacks', () => {
    const html = `<!doctype html><html><head>
      <title>Icons Test</title>
      <link rel="icon" type="image/svg+xml" href="/logo.svg" />
      <link rel="shortcut icon" href="/legacy.ico" />
      <link href="/logo-32.png" type="image/png" rel="icon" />
      <link rel="apple-touch-icon" href="/apple.png" />
      <link rel="icon" href="/logo-32.png" />
    </head><body></body></html>`;
    const meta = parseHtmlMetadata(html, new URL('https://example.com/posts/1'));
    expect(meta.faviconCandidates).toEqual([
      'https://example.com/logo-32.png',
      'https://example.com/apple.png',
      'https://example.com/legacy.ico',
      'https://example.com/favicon.ico',
      'https://example.com/apple-touch-icon.png',
    ]);
    expect(meta.faviconUrl).toBe('https://example.com/logo-32.png');
  });

  it('blocks literal Fake-IP URLs while allowing hostname DNS Fake-IP answers', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-lp-test-'));
    try {
      const svc = new LinkPreviewService(tmpDir, {
        lookupFn: async () => [{ address: '198.18.0.42', family: 4 }],
      });
      // Literal 198.18.0.1 must stay blocked (private/benchmark literal IP)
      const literalRes = await svc.unfurl({ url: 'http://198.18.0.1/', userId: 'u1', cacheOnly: false });
      expect(literalRes.preview).toBeNull();
      // Hostname resolving to 198.18.x.x is allowed past address check (will fail connect gracefully here)
      const hostRes = await svc.unfurl({ url: 'https://fakeip-test.invalid/', userId: 'u1', cacheOnly: false });
      expect(hostRes.ok).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
