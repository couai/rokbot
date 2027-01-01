import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { BotTemplate } from '@rokbot/protocol';
import { applyDesktopDeepLink } from '@/App';
import { TeachRecorderPanel } from '@/components/chat/TeachRecorderPanel';
import { TemplatesModal, buildTemplateShareUri } from '@/components/workspace/TemplatesModal';
import * as clipboardLib from '@/lib/clipboard';
import * as micCaptureLib from '@/lib/mic-capture';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { DESKTOP_BRIDGE_VERSION, type TeachBarAction } from '@/transport/desktop-bridge';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeStream() {
  const stop = vi.fn();
  const track = { stop, readyState: 'live', kind: 'video' } as unknown as MediaStreamTrack;
  const stream = {
    getTracks: () => [track],
    getVideoTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track, stop };
}

describe('Wave 59-W: rokbot://template/import deep link & TeachRecorderPanel media leak guards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({ lang: 'en', authenticated: true } as never);
    useRosterStore.setState({
      agents: [{ id: 'bot-1', name: 'Alpha', isGroup: false } as never],
      selectedAgentId: 'bot-1',
      loadAgents: vi.fn().mockResolvedValue(undefined),
    } as never);
    useUiStore.setState({
      route: 'login',
      settingsOpen: false,
      templatesOpen: false,
      pendingTemplateImport: null,
      pushToast: vi.fn(),
    } as never);
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
    document.querySelectorAll('video').forEach((v) => v.remove());
    vi.restoreAllMocks();
  });

  it('applyDesktopDeepLink(template-import with data) dismisses overlays, switches to workspace, opens TemplatesModal, and populates import JSON', async () => {
    useUiStore.setState({
      route: 'login',
      settingsOpen: true,
      searchOpen: true,
      templatesOpen: false,
      pendingTemplateImport: null,
    });

    vi.spyOn(api, 'listTemplates').mockResolvedValue({ ok: true, templates: [] });
    const importSpy = vi.spyOn(api, 'importTemplate').mockResolvedValue({
      ok: true,
      agent: { id: 'bot-new' },
    });

    const eventSpy = vi.fn();
    window.addEventListener('rokbot:template-import', eventSpy);

    const payload = JSON.stringify({
      id: 'tpl-shared',
      name: 'Code Reviewer',
      instructions: 'Review PRs carefully',
    });

    try {
      applyDesktopDeepLink(
        { kind: 'template-import', id: 'tpl-shared', data: payload },
        {
          setAppearance: vi.fn(),
          setPendingConnectLink: vi.fn(),
          setRoute: vi.fn(),
          openConnectors: vi.fn(),
          openSettings: vi.fn(),
        },
      );

      const ui = useUiStore.getState();
      expect(ui.route).toBe('workspace');
      expect(ui.settingsOpen).toBe(false);
      expect(ui.searchOpen).toBe(false);
      expect(ui.templatesOpen).toBe(true);
      expect(ui.pendingTemplateImport).toEqual({ id: 'tpl-shared', data: payload });
      expect(eventSpy).toHaveBeenCalledTimes(1);

      render(<TemplatesModal />);

      const textarea = (await screen.findByTestId('template-import-json-input')) as HTMLTextAreaElement;
      await waitFor(() => {
        expect(textarea.value).toBe(payload);
        expect(useUiStore.getState().pendingTemplateImport).toBeNull();
      });

      fireEvent.click(screen.getByTestId('template-import-json-btn'));
      await waitFor(() => {
        expect(importSpy).toHaveBeenCalledWith({
          template: {
            id: 'tpl-shared',
            name: 'Code Reviewer',
            instructions: 'Review PRs carefully',
          },
        });
      });
    } finally {
      window.removeEventListener('rokbot:template-import', eventSpy);
    }
  });

  it('applyDesktopDeepLink(template-import with id) populates matched template JSON or templateId fallback', async () => {
    const matchedTemplate: BotTemplate = {
      id: 'tpl-1',
      name: 'Daily Digest',
      title: 'Digest',
      description: 'Summarizes news',
      instructions: 'Summarize daily updates',
      skills: [],
      connectors: [],
      automations: [],
      public: false,
      createdAtMs: 1,
      updatedAtMs: 1,
    };

    const listSpy = vi
      .spyOn(api, 'listTemplates')
      .mockResolvedValueOnce({ ok: true, templates: [matchedTemplate] })
      .mockResolvedValueOnce({ ok: true, templates: [] });
    const importSpy = vi.spyOn(api, 'importTemplate').mockResolvedValue({
      ok: true,
      agent: { id: 'bot-imported' },
    });

    // 1. Matched in listTemplates
    applyDesktopDeepLink(
      { kind: 'template-import', id: 'tpl-1' },
      {
        setAppearance: vi.fn(),
        setPendingConnectLink: vi.fn(),
        setRoute: vi.fn(),
        openConnectors: vi.fn(),
        openSettings: vi.fn(),
      },
    );

    const { unmount } = render(<TemplatesModal />);
    await waitFor(() => {
      const val = (screen.getByTestId('template-import-json-input') as HTMLTextAreaElement).value;
      expect(val).toContain('"Daily Digest"');
      expect(useUiStore.getState().pendingTemplateImport).toBeNull();
    });
    expect(listSpy).toHaveBeenCalledTimes(1);
    unmount();

    // 2. Not present in listTemplates -> falls back to templateId banner & JSON
    applyDesktopDeepLink(
      { kind: 'template-import', id: 'tpl-remote-99' },
      {
        setAppearance: vi.fn(),
        setPendingConnectLink: vi.fn(),
        setRoute: vi.fn(),
        openConnectors: vi.fn(),
        openSettings: vi.fn(),
      },
    );

    render(<TemplatesModal />);
    await waitFor(() => {
      expect(screen.getByTestId('template-import-deeplink-banner')).toHaveTextContent('tpl-remote-99');
      const val = (screen.getByTestId('template-import-json-input') as HTMLTextAreaElement).value;
      expect(JSON.parse(val)).toEqual({ templateId: 'tpl-remote-99' });
      expect(useUiStore.getState().pendingTemplateImport).toBeNull();
    });

    fireEvent.click(screen.getByTestId('template-import-json-btn'));
    await waitFor(() => {
      expect(importSpy).toHaveBeenCalledWith({ templateId: 'tpl-remote-99' });
    });
  });

  it('copyShareLink bounds rokbot://template/import URIs to 2048 chars and prefers id= for oversized payloads', async () => {
    const smallTemplate: BotTemplate = {
      id: 'tpl-small',
      name: 'Small Bot',
      title: 'Small',
      description: 'Compact',
      skills: [],
      connectors: [],
      automations: [],
      public: false,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const hugeTemplate: BotTemplate = {
      ...smallTemplate,
      id: 'tpl-huge',
      name: 'Huge Bot',
      instructions: 'x'.repeat(5000),
    };

    const smallUri = buildTemplateShareUri(smallTemplate);
    expect(smallUri.startsWith('rokbot://template/import?id=tpl-small&data=')).toBe(true);
    expect(smallUri.length).toBeLessThanOrEqual(2048);

    const hugeUri = buildTemplateShareUri(hugeTemplate);
    expect(hugeUri).toBe('rokbot://template/import?id=tpl-huge');
    expect(hugeUri.length).toBeLessThanOrEqual(2048);

    vi.spyOn(api, 'listTemplates').mockResolvedValue({ ok: true, templates: [hugeTemplate] });
    const copySpy = vi.spyOn(clipboardLib, 'copyTextToClipboard').mockResolvedValue(undefined);

    useUiStore.setState({ templatesOpen: true, pendingTemplateImport: null });
    render(<TemplatesModal />);

    const copyBtn = await screen.findByTestId('template-copy-link-tpl-huge');
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copySpy).toHaveBeenCalledWith('rokbot://template/import?id=tpl-huge');
    });

    // dismissOverlaysForNavigation clears pendingTemplateImport
    useUiStore.getState().setPendingTemplateImport({ id: 'tpl-leftover' });
    useUiStore.getState().dismissOverlaysForNavigation();
    expect(useUiStore.getState().pendingTemplateImport).toBeNull();
  });

  it('TeachRecorderPanel stops getDisplayMedia stream tracks and avoids recording/video leaks if unmounted while getDisplayMedia or video.play or startTeachRecording is pending', async () => {
    const startSpy = vi.spyOn(api, 'startTeachRecording').mockResolvedValue({ id: 'teach-x' });

    // Case 1: unmount while getDisplayMedia is pending
    const dDisplay1 = deferred<MediaStream>();
    const fake1 = makeFakeStream();
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getDisplayMedia: vi.fn().mockReturnValue(dDisplay1.promise) },
      configurable: true,
    });

    const { unmount: unmount1 } = render(
      <TeachRecorderPanel agent={{ id: 'bot-1', name: 'Alpha', isGroup: false } as never} onClose={vi.fn()} />,
    );
    fireEvent.click(screen.getByTestId('teach-start-btn'));
    unmount1();

    await act(async () => {
      dDisplay1.resolve(fake1.stream);
      await Promise.resolve();
    });

    expect(fake1.stop).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('video')).toHaveLength(0);
    expect(startSpy).not.toHaveBeenCalled();

    // Case 2: unmount while video.play() is pending
    const dPlay2 = deferred<void>();
    const fake2 = makeFakeStream();
    const origCreateElement = document.createElement.bind(document);
    const createdVideos2: HTMLVideoElement[] = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === 'video') {
        const v = el as HTMLVideoElement;
        createdVideos2.push(v);
        vi.spyOn(v, 'play').mockReturnValue(dPlay2.promise);
      }
      return el;
    }) as typeof document.createElement);

    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getDisplayMedia: vi.fn().mockResolvedValue(fake2.stream) },
      configurable: true,
    });

    const { unmount: unmount2 } = render(
      <TeachRecorderPanel agent={{ id: 'bot-1', name: 'Alpha', isGroup: false } as never} onClose={vi.fn()} />,
    );
    fireEvent.click(screen.getByTestId('teach-start-btn'));
    await waitFor(() => {
      expect(document.querySelectorAll('video')).toHaveLength(1);
    });
    unmount2();

    await act(async () => {
      dPlay2.resolve();
      await Promise.resolve();
    });

    expect(fake2.stop).toHaveBeenCalledTimes(1);
    expect(createdVideos2[0]?.srcObject).toBeNull();
    expect(document.querySelectorAll('video')).toHaveLength(0);
    expect(startSpy).not.toHaveBeenCalled();

    // Case 3: unmount while api.startTeachRecording is pending
    vi.restoreAllMocks();
    const dStart3 = deferred<{ id: string }>();
    const fake3 = makeFakeStream();
    const startSpy3 = vi.spyOn(api, 'startTeachRecording').mockReturnValue(dStart3.promise);
    const origCreateElement3 = document.createElement.bind(document);
    const createdVideos3: HTMLVideoElement[] = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const el = origCreateElement3(tagName);
      if (tagName.toLowerCase() === 'video') {
        const v = el as HTMLVideoElement;
        createdVideos3.push(v);
        vi.spyOn(v, 'play').mockResolvedValue(undefined);
      }
      return el;
    }) as typeof document.createElement);

    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getDisplayMedia: vi.fn().mockResolvedValue(fake3.stream) },
      configurable: true,
    });
    const acquireMicSpy = vi.spyOn(micCaptureLib, 'acquireMicStream');

    const { unmount: unmount3 } = render(
      <TeachRecorderPanel agent={{ id: 'bot-1', name: 'Alpha', isGroup: false } as never} onClose={vi.fn()} />,
    );
    fireEvent.click(screen.getByTestId('teach-start-btn'));
    await waitFor(() => {
      expect(startSpy3).toHaveBeenCalledTimes(1);
    });
    unmount3();

    await act(async () => {
      dStart3.resolve({ id: 'teach-3' });
      await Promise.resolve();
    });

    expect(fake3.stop).toHaveBeenCalled();
    expect(createdVideos3[0]?.srcObject).toBeNull();
    expect(document.querySelectorAll('video')).toHaveLength(0);
    expect(acquireMicSpy).not.toHaveBeenCalled();
  });

  it('TeachRecorderPanel stops acquireMicStream tracks and skips MediaRecorder.start when unmounted or mic toggled off/cancelled mid-acquire', async () => {
    const mediaRecorderStartSpy = vi.fn();
    const mediaRecorderCtorSpy = vi.fn();
    class FakeMediaRecorder {
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      constructor(stream: MediaStream) {
        mediaRecorderCtorSpy(stream);
      }
      start = mediaRecorderStartSpy;
      stop = vi.fn();
      addEventListener = vi.fn();
    }
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);

    let barActionCb: ((a: TeachBarAction) => void) | null = null;
    const showBar = vi.fn().mockResolvedValue({ visible: true });
    const hideBar = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      teach: {
        captureStepFrame: vi.fn().mockResolvedValue({ ok: false, frameCount: 0, capturedAtMs: 1 }),
        resetSession: vi.fn().mockResolvedValue(undefined),
        getBarState: vi.fn().mockResolvedValue({ visible: false }),
        showBar,
        updateBar: vi.fn().mockResolvedValue({ visible: true }),
        hideBar,
        setBarInteractive: vi.fn().mockResolvedValue(undefined),
        dragBarStart: vi.fn().mockResolvedValue(undefined),
        dragBarMove: vi.fn(),
        dragBarEnd: vi.fn().mockResolvedValue(undefined),
        sendBarAction: vi.fn().mockResolvedValue(undefined),
        onBarStateChanged: () => () => undefined,
        onBarAction: (cb: (a: TeachBarAction) => void) => {
          barActionCb = cb;
          return () => {
            barActionCb = null;
          };
        },
        getAnnotateState: vi.fn().mockResolvedValue({ visible: false }),
        openAnnotate: vi.fn().mockResolvedValue({ visible: true }),
        closeAnnotate: vi.fn().mockResolvedValue(undefined),
        submitAnnotation: vi.fn().mockResolvedValue(undefined),
        onAnnotateStateChanged: () => () => undefined,
        onAnnotationSubmitted: () => () => undefined,
      },
    };

    vi.spyOn(api, 'startTeachRecording').mockResolvedValue({ id: 'teach-mic' });
    vi.spyOn(api, 'cancelTeachRecording').mockResolvedValue({ ok: true } as never);

    // 1. Toggle mic off while acquireMicStream is pending
    const dMic1 = deferred<MediaStream>();
    const micFake1 = makeFakeStream();
    const acquireSpy = vi.spyOn(micCaptureLib, 'acquireMicStream').mockReturnValueOnce(dMic1.promise);

    const { unmount } = render(
      <TeachRecorderPanel agent={{ id: 'bot-1', name: 'Alpha', isGroup: false } as never} onClose={vi.fn()} />,
    );
    fireEvent.click(screen.getByTestId('teach-start-btn'));

    await waitFor(() => {
      expect(acquireSpy).toHaveBeenCalledTimes(1);
      expect(barActionCb).not.toBeNull();
    });

    // Toggle mic off while acquireMicStream is still pending
    await act(async () => {
      barActionCb?.('toggle-mic');
    });

    await act(async () => {
      dMic1.resolve(micFake1.stream);
      await Promise.resolve();
    });

    expect(micFake1.stop).toHaveBeenCalledTimes(1);
    expect(mediaRecorderStartSpy).not.toHaveBeenCalled();

    // 2. Toggle mic back on and unmount while acquireMicStream is pending
    const dMic2 = deferred<MediaStream>();
    const micFake2 = makeFakeStream();
    acquireSpy.mockReturnValueOnce(dMic2.promise);

    await act(async () => {
      barActionCb?.('toggle-mic');
    });
    await waitFor(() => {
      expect(acquireSpy).toHaveBeenCalledTimes(2);
    });

    unmount();

    await act(async () => {
      dMic2.resolve(micFake2.stream);
      await Promise.resolve();
    });

    expect(micFake2.stop).toHaveBeenCalledTimes(1);
    expect(mediaRecorderStartSpy).not.toHaveBeenCalled();
    expect(mediaRecorderCtorSpy).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });
});
