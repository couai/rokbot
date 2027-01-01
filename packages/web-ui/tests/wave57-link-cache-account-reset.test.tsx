import React from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  MarkdownContent,
  clearHoverLinkPreviewCache,
  clearHoverLinkPreviewCacheForTesting,
  getHoverLinkPreviewCacheStatsForTesting,
} from '@/components/chat/MarkdownContent';
import {
  TranscriptEntryCard,
  clearLinkPreviewCache,
  clearLinkPreviewCacheForTesting,
  getLinkPreviewCacheStatsForTesting,
} from '@/components/chat/TranscriptEntryCard';
import {
  clearLinkFaviconCache,
  clearLinkFaviconCacheForTesting,
  getLinkFaviconCacheStatsForTesting,
  getResolvedOriginFavicon,
  isFaviconFailed,
  isFaviconReady,
  markFaviconFailed,
  probeFaviconUrl,
  seedOriginFavicon,
} from '@/lib/link-favicon';
import { HostLocalCache } from '@/storage/local-cache';
import { resetWorkspaceForAccountSwitch, useSessionStore } from '@/stores/session-store';
import { api } from '@/transport';
import type { TransportAccount } from '@/transport/transport';

interface StubImageInstance {
  src: string;
  decoding: string;
  complete: boolean;
  naturalWidth: number;
  naturalHeight: number;
  onload: (() => void) | null;
  onerror: (() => void) | null;
}

function installStubImage() {
  const originalImage = globalThis.Image;
  const instances: StubImageInstance[] = [];

  class FakeImage {
    src = '';
    decoding = '';
    complete = true;
    naturalWidth = 0;
    naturalHeight = 0;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor() {
      instances.push(this);
    }
  }

  globalThis.Image = FakeImage as unknown as typeof Image;

  return {
    instances,
    restore() {
      globalThis.Image = originalImage;
    },
  };
}

function makeAccount(id: string, gatewayUrl = 'https://host-a.example'): TransportAccount {
  return {
    id,
    label: `Account ${id}`,
    gatewayUrl,
    token: `tok-${id}`,
    deviceId: `dev-${id}`,
    user: { id: `u-${id}`, username: id, displayName: id, role: 'admin' },
    pairedAt: 1,
  };
}

function makeTextEntry(id: string, content: string): TolerantTranscriptEntry {
  return {
    id,
    kind: 'message',
    role: 'assistant',
    content,
    timestampMs: 1_700_000_000_000,
  } as unknown as TolerantTranscriptEntry;
}

describe('Wave 57-WC P2: Web UI link-preview & favicon caches cleared on account switch', () => {
  let restoreImage: (() => void) | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    clearHoverLinkPreviewCacheForTesting();
    clearLinkPreviewCacheForTesting();
    clearLinkFaviconCacheForTesting();

    const cache = new HostLocalCache('wave57-acct-a');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: true,
      cache,
      hostId: cache.hostId,
      activeAccount: makeAccount('acc-a', 'https://host-a.example'),
      sessionGeneration: 1,
    });
  });

  afterEach(() => {
    cleanup();
    restoreImage?.();
    restoreImage = null;
    clearHoverLinkPreviewCacheForTesting();
    clearLinkPreviewCacheForTesting();
    clearLinkFaviconCacheForTesting();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('resetWorkspaceForAccountSwitch clears hoverLinkPreviewCache, originAutoPreviewAttempted, linkPreviewCache, and link-favicon caches', async () => {
    const stub = installStubImage();
    restoreImage = stub.restore;

    const hoverUrl = 'https://secret-hover-a.example/doc';
    const cardUrl = 'https://secret-card-a.example/post';
    const hoverFavicon = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
    const cardFavicon = 'data:image/png;base64,R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=';

    const previewSpy = vi.spyOn(api, 'getLinkPreview').mockImplementation(async (url: string) => ({
      ok: true,
      cached: false,
      preview: {
        url,
        canonicalUrl: url,
        title: `Private Title ${url}`,
        description: 'Private account A preview',
        siteName: 'Account A',
        hostname: new URL(url).hostname,
        imageDataUrl: null,
        faviconDataUrl: url === hoverUrl ? hoverFavicon : cardFavicon,
        fetchedAt: 1,
      },
    }));

    // 1. Populate hoverLinkPreviewCache & originAutoPreviewAttempted
    const mdRender = render(<MarkdownContent content={`[Secret Doc](${hoverUrl})`} />);
    await waitFor(() => {
      expect(getHoverLinkPreviewCacheStatsForTesting().size).toBe(1);
    });
    expect(getHoverLinkPreviewCacheStatsForTesting().keys).toEqual([hoverUrl]);
    expect(getResolvedOriginFavicon('https://secret-hover-a.example')).toBe(hoverFavicon);
    mdRender.unmount();

    // Another path on the same origin is skipped by originAutoPreviewAttempted before account switch
    const callsBeforeSameOrigin = previewSpy.mock.calls.length;
    const sameOriginRender = render(
      <MarkdownContent content="[Other](https://secret-hover-a.example/other)" />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(previewSpy).toHaveBeenCalledTimes(callsBeforeSameOrigin);
    sameOriginRender.unmount();

    // 2. Populate linkPreviewCache
    const cardEntry = makeTextEntry('e-card-a', cardUrl);
    const cardRender = render(
      <TranscriptEntryCard
        agentId="bot-a"
        item={{ kind: 'entry', entry: cardEntry }}
        allEntries={[cardEntry]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(getLinkPreviewCacheStatsForTesting().size).toBe(1);
    });
    expect(getLinkPreviewCacheStatsForTesting().keys).toEqual([cardUrl]);
    expect(getResolvedOriginFavicon('https://secret-card-a.example')).toBe(cardFavicon);
    cardRender.unmount();

    // 3. Populate verified, failed, and inflight favicon caches
    const verifiedFavUrl = 'https://fav-verified-a.example/favicon.ico';
    const verifiedProbe = probeFaviconUrl(verifiedFavUrl, 'https://fav-verified-a.example');
    const verifiedImg = stub.instances.find((i) => i.src === verifiedFavUrl)!;
    expect(verifiedImg).toBeDefined();
    verifiedImg.naturalWidth = 16;
    verifiedImg.naturalHeight = 16;
    verifiedImg.onload?.();
    await expect(verifiedProbe).resolves.toBe(true);
    expect(isFaviconReady(verifiedFavUrl)).toBe(true);

    const failedFavUrl = 'https://fav-failed-a.example/favicon.ico';
    markFaviconFailed(failedFavUrl, 'https://fav-failed-a.example');
    expect(isFaviconFailed(failedFavUrl)).toBe(true);

    const inflightFavUrl = 'https://fav-inflight-a.example/favicon.ico';
    void probeFaviconUrl(inflightFavUrl, 'https://fav-inflight-a.example');
    expect(getLinkFaviconCacheStatsForTesting().inflightCount).toBeGreaterThanOrEqual(1);

    // Switch account via resetWorkspaceForAccountSwitch
    const nextCache = new HostLocalCache('wave57-acct-b');
    useSessionStore.setState({
      cache: nextCache,
      hostId: nextCache.hostId,
      activeAccount: makeAccount('acc-b', 'https://host-b.example'),
    });
    resetWorkspaceForAccountSwitch({ restartSse: false, loadFresh: false });

    // All three cache modules must be empty
    expect(getHoverLinkPreviewCacheStatsForTesting().size).toBe(0);
    expect(getLinkPreviewCacheStatsForTesting().size).toBe(0);
    expect(getLinkFaviconCacheStatsForTesting()).toEqual({
      originCount: 0,
      verifiedCount: 0,
      failedCount: 0,
      inflightCount: 0,
    });
    expect(getResolvedOriginFavicon('https://secret-hover-a.example')).toBe('');
    expect(getResolvedOriginFavicon('https://secret-card-a.example')).toBe('');
    expect(getResolvedOriginFavicon('https://fav-verified-a.example')).toBe('');
    expect(isFaviconReady(verifiedFavUrl)).toBe(false);
    expect(isFaviconFailed(failedFavUrl)).toBe(false);

    // originAutoPreviewAttempted was cleared too: rendering a link on the same origin re-fetches
    const callsAfterReset = previewSpy.mock.calls.length;
    const afterResetRender = render(
      <MarkdownContent content="[Other](https://secret-hover-a.example/other)" />,
    );
    await waitFor(() => {
      expect(previewSpy).toHaveBeenCalledTimes(callsAfterReset + 1);
      expect(previewSpy).toHaveBeenLastCalledWith('https://secret-hover-a.example/other');
    });
    afterResetRender.unmount();
  });

  it('drops stale inflight hover preview, card preview, and favicon probe results after account switch', async () => {
    const stub = installStubImage();
    restoreImage = stub.restore;

    let resolveHover!: (v: unknown) => void;
    let resolveCard!: (v: unknown) => void;
    const hoverUrl = 'https://inflight-hover.example/doc';
    const cardUrl = 'https://inflight-card.example/post';

    vi.spyOn(api, 'getLinkPreview').mockImplementation((url: string) => {
      if (url === hoverUrl) {
        return new Promise((resolve) => {
          resolveHover = resolve;
        }) as never;
      }
      return new Promise((resolve) => {
        resolveCard = resolve;
      }) as never;
    });

    const mdRender = render(<MarkdownContent content={`[Inflight](${hoverUrl})`} />);
    const cardEntry = makeTextEntry('e-inflight-card', cardUrl);
    const cardRender = render(
      <TranscriptEntryCard
        agentId="bot-a"
        item={{ kind: 'entry', entry: cardEntry }}
        allEntries={[cardEntry]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(resolveHover).toBeTypeOf('function');
      expect(resolveCard).toBeTypeOf('function');
    });

    const inflightFavUrl = 'https://inflight-fav.example/favicon.ico';
    const probePromise = probeFaviconUrl(inflightFavUrl, 'https://inflight-fav.example');
    const favImg = stub.instances.find((i) => i.src === inflightFavUrl)!;
    expect(favImg).toBeDefined();

    // Unmount and reset workspace for account switch while all three requests are in flight
    mdRender.unmount();
    cardRender.unmount();
    resetWorkspaceForAccountSwitch({ restartSse: false, loadFresh: false });

    expect(getHoverLinkPreviewCacheStatsForTesting().size).toBe(0);
    expect(getLinkPreviewCacheStatsForTesting().size).toBe(0);
    expect(getLinkFaviconCacheStatsForTesting().inflightCount).toBe(0);

    // Resolve stale in-flight requests from previous account
    await act(async () => {
      resolveHover({
        ok: true,
        cached: false,
        preview: {
          url: hoverUrl,
          title: 'Stale Hover Title',
          faviconDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
        },
      });
      resolveCard({
        ok: true,
        cached: false,
        preview: {
          url: cardUrl,
          title: 'Stale Card Title',
          faviconDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
        },
      });
      await Promise.resolve();
    });

    // Trigger stale favicon probe completion
    if (favImg.onload) {
      favImg.naturalWidth = 16;
      favImg.naturalHeight = 16;
      favImg.onload();
    }
    await expect(probePromise).resolves.toBe(false);

    // None of the caches were polluted by stale in-flight responses
    expect(getHoverLinkPreviewCacheStatsForTesting().size).toBe(0);
    expect(getLinkPreviewCacheStatsForTesting().size).toBe(0);
    expect(getLinkFaviconCacheStatsForTesting()).toEqual({
      originCount: 0,
      verifiedCount: 0,
      failedCount: 0,
      inflightCount: 0,
    });
    expect(isFaviconReady(inflightFavUrl)).toBe(false);
    expect(getResolvedOriginFavicon('https://inflight-fav.example')).toBe('');
  });

  it('direct clearHoverLinkPreviewCache, clearLinkPreviewCache, and clearLinkFaviconCache exports work independently', () => {
    seedOriginFavicon('https://direct-fav.example', 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB');
    expect(getLinkFaviconCacheStatsForTesting().originCount).toBe(1);

    clearLinkFaviconCache();
    expect(getLinkFaviconCacheStatsForTesting().originCount).toBe(0);

    // Calling direct exports must not throw when caches are empty
    clearHoverLinkPreviewCache();
    clearLinkPreviewCache();
    expect(getHoverLinkPreviewCacheStatsForTesting().size).toBe(0);
    expect(getLinkPreviewCacheStatsForTesting().size).toBe(0);
  });
});
