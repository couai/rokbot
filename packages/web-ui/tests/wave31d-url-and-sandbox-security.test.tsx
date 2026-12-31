import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearHoverLinkPreviewCacheForTesting,
  WebLinkWithHoverCard,
} from '@/components/chat/MarkdownContent';
import { LinkPreviewCard } from '@/components/chat/TranscriptEntryCard';
import { McpAppCard } from '@/components/chat/cards/McpAppCard';
import { LibrarySubTab } from '@/components/detail/BotDetailSubTabs';
import { StageViewerPane } from '@/components/stage/StageViewers';
import { clearBotDetailCache } from '@/lib/bot-detail-cache';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import {
  BrowserTransport,
  resolveCanonicalBrowserGatewayUrl,
} from '@/transport/browser-transport';

describe('Wave 31D URL and sandbox security hardening', () => {
  beforeEach(() => {
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      lang: 'en',
      appearance: 'light',
      activeAccount: {
        id: 'acc-1',
        label: 'Host',
        gatewayUrl: 'https://host.rokbot.example',
        deviceId: 'dev-1',
        pairedAt: 1,
      },
    });
  });

  afterEach(() => {
    cleanup();
    clearBotDetailCache();
    clearHoverLinkPreviewCacheForTesting();
    vi.restoreAllMocks();
  });

  it('McpAppCard wraps data.html with buildSandboxedHtmlSrcDoc (CSP + WebRTC wipe)', () => {
    render(
      <McpAppCard
        data={{
          appName: 'Widget App',
          html: '<div id="app">Hello MCP</div><script>fetch("https://evil.example")</script>',
        }}
      />,
    );

    const iframe = screen.getByTitle('Widget App') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    const srcDoc = iframe.getAttribute('srcdoc') ?? '';
    expect(srcDoc).toContain("connect-src 'none'");
    expect(srcDoc).toContain("frame-src 'none'");
    expect(srcDoc).toContain("form-action 'none'");
    expect(srcDoc).toContain('RTCPeerConnection');
    expect(srcDoc).toContain('webkitRTCPeerConnection');
    expect(srcDoc).toContain('mozRTCPeerConnection');
    expect(srcDoc).toContain('<div id="app">Hello MCP</div>');
  });

  it('StageViewerPane blocks javascript:/vbscript:/data: on <a href> and iframe src while allowing rokbot-canvas:/rokbot-host: on iframe src', () => {
    for (const badUrl of [
      'javascript:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
    ]) {
      const { container, unmount } = render(
        <StageViewerPane
          item={{
            id: 'stage-bad-link',
            kind: 'link',
            title: 'Unsafe Link',
            url: badUrl,
          }}
        />,
      );
      expect(container.querySelector('a')).toBeNull();
      expect(screen.getByTestId('stage-unsafe-url-fallback')).toHaveTextContent(badUrl);
      unmount();

      const canvasRender = render(
        <StageViewerPane
          item={{
            id: 'stage-bad-canvas',
            kind: 'canvas',
            title: 'Unsafe Canvas',
            url: badUrl,
          }}
        />,
      );
      expect(canvasRender.container.querySelector('a')).toBeNull();
      const canvasIframe = screen.getByTestId('stage-canvas-iframe') as HTMLIFrameElement;
      expect(canvasIframe.getAttribute('src')).toBeNull();
      canvasRender.unmount();
    }

    // Allows rokbot-canvas: / rokbot-host: on iframe src, while still omitting <a href>
    const internalCanvas = render(
      <StageViewerPane
        item={{
          id: 'stage-internal-canvas',
          kind: 'canvas',
          title: 'Internal Canvas',
          url: 'rokbot-canvas://bot-1/canvas-1',
        }}
      />,
    );
    expect(internalCanvas.container.querySelector('a')).toBeNull();
    const internalIframe = screen.getByTestId('stage-canvas-iframe') as HTMLIFrameElement;
    expect(internalIframe.getAttribute('src')).toBe('rokbot-canvas://bot-1/canvas-1?theme=light');
    internalCanvas.unmount();

    // Allows https: on <a href>
    const safeLink = render(
      <StageViewerPane
        item={{
          id: 'stage-safe-link',
          kind: 'link',
          title: 'Safe Link',
          url: 'https://rokbot.ai/docs',
        }}
      />,
    );
    const anchors = safeLink.container.querySelectorAll('a');
    expect(anchors.length).toBe(2);
    anchors.forEach((a) => {
      expect(a).toHaveAttribute('href', 'https://rokbot.ai/docs');
    });
  });

  it('BotDetailSubTabs LibrarySubTab filters unifiedItems url with getSafeLibraryHttpUrl', async () => {
    const openStageSpy = vi.fn();
    useUiStore.setState({ openStageItem: openStageSpy });

    vi.spyOn(api, 'listLibraryFiles').mockResolvedValue({ files: [], totalBytes: 0, canEdit: true });
    vi.spyOn(api, 'listLibraryLinks').mockResolvedValue({ ok: true, links: [] });
    vi.spyOn(api, 'listLibraryPages').mockResolvedValue({ ok: true, pages: [] });
    vi.spyOn(api, 'listUnifiedLibrary').mockResolvedValue({
      ok: true,
      items: [
        {
          id: 'u-xss',
          kind: 'canvas',
          title: 'Evil Unified Canvas',
          url: 'javascript:alert(1)',
        },
        {
          id: 'u-ok',
          kind: 'canvas',
          title: 'Safe Unified Canvas',
          url: 'https://rokbot.ai/canvas/1',
        },
      ] as never,
    });

    render(<LibrarySubTab agentId="bot-sec-lib" />);

    fireEvent.click(screen.getByTestId('library-kind-tab-canvas'));

    const badRow = await screen.findByTestId('library-unified-row-u-xss');
    const goodRow = await screen.findByTestId('library-unified-row-u-ok');

    fireEvent.click(badRow);
    expect(openStageSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'u-xss', url: undefined }),
    );

    fireEvent.click(goodRow);
    expect(openStageSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'u-ok', url: 'https://rokbot.ai/canvas/1' }),
    );
  });

  it('LinkPreviewCard blocks unsafe url prop and blocks javascript: canonicalUrl', async () => {
    const getPreviewSpy = vi.spyOn(api, 'getLinkPreview');

    // 1) Unsafe url prop -> renders nothing and does not fetch
    const unsafeRender = render(<LinkPreviewCard url="javascript:alert(1)" fallbackToCompactUrl />);
    expect(unsafeRender.container.querySelector('a')).toBeNull();
    expect(getPreviewSpy).not.toHaveBeenCalled();
    unsafeRender.unmount();

    // 2) Safe url prop with malicious canonicalUrl (standard card)
    getPreviewSpy.mockResolvedValueOnce({
      ok: true,
      cached: false,
      preview: {
        url: 'https://example.com/article',
        canonicalUrl: 'javascript:alert(1)',
        title: 'Article Title',
        description: 'Article Desc',
        siteName: 'Example',
        hostname: 'example.com',
        imageDataUrl: null,
        faviconDataUrl: null,
        fetchedAt: Date.now(),
      },
    });

    render(<LinkPreviewCard url="https://example.com/article" />);
    const card = await screen.findByTestId('link-preview-card');
    expect(card).toHaveAttribute('href', 'https://example.com/article');
    expect(card.getAttribute('href')).not.toMatch(/^javascript:/i);
    cleanup();

    // 3) Safe url prop with malicious canonicalUrl + rich hero image
    getPreviewSpy.mockResolvedValueOnce({
      ok: true,
      cached: false,
      preview: {
        url: 'https://example.com/hero-article',
        canonicalUrl: 'javascript:alert(2)',
        title: 'Hero Article',
        description: 'Hero Desc',
        siteName: 'Example',
        hostname: 'example.com',
        imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        faviconDataUrl: null,
        fetchedAt: Date.now(),
      },
    });

    render(<LinkPreviewCard url="https://example.com/hero-article" />);
    const heroCard = await screen.findByTestId('link-preview-card');
    expect(heroCard).toHaveAttribute('href', 'https://example.com/hero-article');
    expect(heroCard.getAttribute('href')).not.toMatch(/^javascript:/i);
  });

  it('WebLinkWithHoverCard blocks unsafe href and blocks javascript: canonicalUrl in hover portal', async () => {
    const getPreviewSpy = vi.spyOn(api, 'getLinkPreview').mockResolvedValue({
      ok: true,
      cached: false,
      preview: {
        url: 'https://example.com/hover-page',
        canonicalUrl: 'javascript:alert(1)',
        title: 'Hover Title',
        description: 'Hover Desc',
        siteName: 'Example',
        hostname: 'example.com',
        imageDataUrl: null,
        faviconDataUrl: null,
        fetchedAt: Date.now(),
      },
    });

    const unsafeHover = render(
      <WebLinkWithHoverCard
        href="javascript:alert(1)"
        rawLabel="Click me"
        isHttpUrl={false}
        menuHandlers={{}}
      >
        Click me
      </WebLinkWithHoverCard>,
    );
    expect(unsafeHover.container.querySelector('a')).toBeNull();
    expect(screen.getByTestId('markdown-unsafe-link')).toHaveTextContent('Click me');
    unsafeHover.unmount();

    render(
      <WebLinkWithHoverCard
        href="https://example.com/hover-page"
        rawLabel="Hover Link"
        isHttpUrl={true}
        menuHandlers={{}}
      >
        Hover Link
      </WebLinkWithHoverCard>,
    );

    await waitFor(() => {
      expect(getPreviewSpy).toHaveBeenCalledWith('https://example.com/hover-page');
    });

    const link = screen.getByRole('link', { name: 'Hover Link' });
    fireEvent.mouseEnter(link);

    const hoverCard = await screen.findByTestId('link-hover-preview-card');
    expect(hoverCard).toHaveAttribute('href', 'https://example.com/hover-page');
    expect(hoverCard.getAttribute('href')).not.toMatch(/^javascript:/i);
  });

  it('BrowserTransport.pair() rejects non-HTTP(S) gatewayUrl inputs and server responses', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          deviceId: 'dev-1',
          token: 'T'.repeat(43),
          gatewayUrl: 'javascript:alert(1)',
          notificationUrl: 'https://host.example.com/notifications/events',
          user: { id: 'u1', username: 'alice', displayName: 'Alice', role: 'admin' },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    });

    const transport = new BrowserTransport(fetchMock as unknown as typeof fetch, {
      getPageOrigin: () => 'https://host.example.com',
    });

    for (const badInput of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,evil']) {
      await expect(
        transport.pair({
          gatewayUrl: badInput,
          username: 'alice',
          password: 'secret',
        }),
      ).rejects.toThrow(/http/i);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Server returning non-HTTP(S) paired.gatewayUrl must also reject
    await expect(
      transport.pair({
        gatewayUrl: 'https://host.example.com',
        username: 'alice',
        password: 'secret',
      }),
    ).rejects.toThrow();

    // Defense-in-depth in resolveCanonicalBrowserGatewayUrl
    expect(
      resolveCanonicalBrowserGatewayUrl('https://host.example.com', 'javascript:alert(1)', ''),
    ).toBe('https://host.example.com');
    expect(
      resolveCanonicalBrowserGatewayUrl('https://host.example.com', 'file:///etc/passwd', ''),
    ).toBe('https://host.example.com');
  });
});
