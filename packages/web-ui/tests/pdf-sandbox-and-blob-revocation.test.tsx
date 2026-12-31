import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentPreviewModal } from '@/components/chat/AttachmentPreview';
import { LightboxModal } from '@/components/chat/LightboxModal';
import { StageViewerPane } from '@/components/stage/StageViewers';
import {
  clearMediaCacheForScope,
  clearMemoryMediaCacheForTest,
  getMemoryMediaUrl,
  setActiveMediaCacheScope,
  setMemoryMediaUrl,
} from '@/lib/media-cache';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

describe('Web UI PDF sandboxing and blob URL revocation', () => {
  let origCreateObjectURL: typeof URL.createObjectURL;
  let origRevokeObjectURL: typeof URL.revokeObjectURL;
  let origFetch: typeof globalThis.fetch;
  let createdBlobs: Array<{ blob: Blob; url: string }>;
  let revokedUrls: string[];
  let blobSeq: number;

  beforeEach(() => {
    clearMemoryMediaCacheForTest();
    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    origFetch = globalThis.fetch;
    createdBlobs = [];
    revokedUrls = [];
    blobSeq = 0;

    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      blobSeq += 1;
      const url = `blob:test-origin/${blobSeq}`;
      if (blob instanceof Blob) {
        createdBlobs.push({ blob, url });
      }
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      lang: 'en',
      appearance: 'light',
      activeAccount: null,
    });
    useRosterStore.setState({ agents: [], selectedAgentId: 'bot-1' });
    useUiStore.setState({ lightbox: null, toasts: [] });
  });

  afterEach(() => {
    cleanup();
    clearMemoryMediaCacheForTest();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('StageViewers fetches PDF URLs with credentials into typed application/pdf Blob and revokes on change/unmount', async () => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/octet-stream' }),
      arrayBuffer: async () => pdfBytes.buffer.slice(0),
    }));
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    const { rerender, unmount } = render(
      <StageViewerPane
        item={{
          id: 'stage-pdf-1',
          kind: 'pdf',
          title: 'report.pdf',
          url: 'https://files.example.com/report.pdf',
        }}
      />,
    );

    const frame = (await screen.findByTestId('stage-pdf-iframe')) as HTMLIFrameElement;
    expect(frame.src).toBe('blob:test-origin/1');
    expect(frame.src).not.toContain('files.example.com');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://files.example.com/report.pdf',
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(createdBlobs[0]?.blob.type).toBe('application/pdf');

    // Changing URL creates a new blob URL and revokes the previous one
    rerender(
      <StageViewerPane
        item={{
          id: 'stage-pdf-2',
          kind: 'pdf',
          title: 'report2.pdf',
          url: 'https://files.example.com/report2.pdf',
        }}
      />,
    );
    await waitFor(() => {
      expect((screen.getByTestId('stage-pdf-iframe') as HTMLIFrameElement).src).toBe('blob:test-origin/2');
    });
    expect(revokedUrls).toContain('blob:test-origin/1');

    // Unmounting revokes the active blob URL
    unmount();
    expect(revokedUrls).toContain('blob:test-origin/2');
  });

  it('StageViewers refuses HTML or spoofed %PDF- text/html payloads instead of rendering raw URL', async () => {
    const htmlWithPdfPrefix = new TextEncoder().encode('%PDF-1.7<html><script>alert(1)</script></html>');
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      arrayBuffer: async () => htmlWithPdfPrefix.buffer.slice(0),
    })) as unknown as typeof globalThis.fetch;

    render(
      <StageViewerPane
        item={{
          id: 'stage-pdf-xss',
          kind: 'pdf',
          title: 'evil.pdf',
          url: 'https://evil.example.com/evil.pdf',
        }}
      />,
    );

    await screen.findByTestId('stage-pdf-error');
    expect(screen.queryByTestId('stage-pdf-iframe')).toBeNull();
    expect(createdBlobs).toHaveLength(0);
  });

  it('DocumentPreviewModal refuses raw streamUrl fallback when PDF fetch returns HTML or fails, and revokes Blob on unmount', async () => {
    // 1. Refuses text/html without falling back to raw streamUrl
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/html' }),
      arrayBuffer: async () => new TextEncoder().encode('<html><body>XSS</body></html>').buffer,
    })) as unknown as typeof globalThis.fetch;

    const { rerender, unmount } = render(
      <DocumentPreviewModal
        open
        onClose={vi.fn()}
        agentId="bot-1"
        name="evil.pdf"
        mimeType="application/pdf"
        streamUrl="https://evil.example.com/evil.pdf"
        lang="en"
      />,
    );

    await screen.findByTestId('doc-preview-pdf-error');
    expect(screen.queryByTestId('doc-preview-pdf')).toBeNull();

    // 2. Valid PDF creates typed Blob URL and revokes it on unmount
    const validPdf = new TextEncoder().encode('%PDF-1.4\n%%EOF\n');
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/pdf' }),
      arrayBuffer: async () => validPdf.buffer.slice(0),
    })) as unknown as typeof globalThis.fetch;

    rerender(
      <DocumentPreviewModal
        open
        onClose={vi.fn()}
        agentId="bot-1"
        name="good.pdf"
        mimeType="application/pdf"
        streamUrl="https://files.example.com/good.pdf"
        lang="en"
      />,
    );

    const iframe = (await screen.findByTestId('doc-preview-pdf')) as HTMLIFrameElement;
    expect(iframe.src).toBe('blob:test-origin/1');
    expect(createdBlobs[0]?.blob.type).toBe('application/pdf');

    unmount();
    expect(revokedUrls).toContain('blob:test-origin/1');
  });

  it('media-cache revokes blob URLs on LRU eviction, scope switch, and clearMediaCache while guarding shared references', async () => {
    // Shared blob URL referenced by two keys should NOT be revoked when only one key is evicted/overwritten
    setMemoryMediaUrl('shared-a', 'blob:test/shared');
    setMemoryMediaUrl('shared-b', 'blob:test/shared');
    setMemoryMediaUrl('shared-a', 'blob:test/replaced');
    expect(revokedUrls).not.toContain('blob:test/shared');

    // Updating same key with the same blob URL must NOT revoke it
    setMemoryMediaUrl('shared-b', 'blob:test/shared');
    expect(revokedUrls).not.toContain('blob:test/shared');

    // Fill cache past MAX_MEMORY_ENTRIES (320) to trigger LRU eviction
    setMemoryMediaUrl('evict-me', 'blob:test/evict-1');
    // Touch 'shared-b' so it stays hot
    expect(getMemoryMediaUrl('shared-b')).toBe('blob:test/shared');
    for (let i = 0; i < 325; i += 1) {
      setMemoryMediaUrl(`filler-${i}`, `blob:test/filler-${i}`);
    }
    expect(revokedUrls).toContain('blob:test/evict-1');
    expect(revokedUrls).toContain('blob:test/shared');

    // Scope switch revokes previous scope blob URLs
    setActiveMediaCacheScope('scope-1');
    setMemoryMediaUrl('k1', 'blob:test/scope1-a');
    setActiveMediaCacheScope('scope-2');
    expect(revokedUrls).toContain('blob:test/scope1-a');

    // clearMediaCacheForScope revokes active scope blob URLs
    setMemoryMediaUrl('k2', 'blob:test/scope2-a');
    await clearMediaCacheForScope('scope-2');
    expect(revokedUrls).toContain('blob:test/scope2-a');
  });

  it('LightboxModal revokes its created video fallback blob URL on close/unmount without revoking parent-owned blob URLs', async () => {
    const chunkBytes = btoa('fake-mp4-data');
    const chunkSpy = vi.spyOn(api, 'readAttachmentChunk').mockResolvedValue({
      bytesBase64: chunkBytes,
      totalSize: 12,
      mime: 'video/mp4',
    });

    useUiStore.getState().openLightbox(
      [
        {
          id: 'vid-1',
          kind: 'video',
          name: 'clip.mp4',
          path: '/tmp/clip-revoke-test.mp4',
          agentId: 'bot-1',
          src: 'https://host.example.com/missing.mp4',
        },
        {
          id: 'img-parent',
          kind: 'image',
          name: 'parent.png',
          src: 'blob:parent-owned/123',
        },
      ],
      0,
    );

    const { unmount } = render(<LightboxModal />);
    const videoEl = screen.getByTestId('lightbox-video-player') as HTMLVideoElement;
    await act(async () => {
      fireEvent.error(videoEl);
    });

    await waitFor(() => {
      expect(chunkSpy).toHaveBeenCalled();
      expect((screen.getByTestId('lightbox-video-player') as HTMLVideoElement).src).toBe('blob:test-origin/1');
    });

    // Closing lightbox revokes the Lightbox-tracked blob URL, never the parent-owned blob URL
    act(() => {
      useUiStore.getState().closeLightbox();
    });
    expect(revokedUrls).toContain('blob:test-origin/1');
    expect(revokedUrls).not.toContain('blob:parent-owned/123');

    unmount();
  });
});
