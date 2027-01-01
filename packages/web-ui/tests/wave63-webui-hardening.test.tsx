import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillReviewItem, SkillSummary } from '@rokbot/protocol';
import { applyDesktopDeepLink } from '@/App';
import {
  MarkdownContent,
  clearHoverLinkPreviewCache,
  clearHoverLinkPreviewCacheForTesting,
  getHoverLinkPreviewCacheStatsForTesting,
} from '@/components/chat/MarkdownContent';
import { SkillsPanel } from '@/components/detail/SkillsPanel';
import { NotificationsDrawer } from '@/components/workspace/NotificationsDrawer';
import { TemplatesModal } from '@/components/workspace/TemplatesModal';
import { clearLinkFaviconCacheForTesting } from '@/lib/link-favicon';
import { HostLocalCache } from '@/storage/local-cache';
import { useRosterStore } from '@/stores/roster-store';
import { resetWorkspaceForAccountSwitch, useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, TransportError } from '@/transport';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAccount(id: string, gatewayUrl: string) {
  return {
    id,
    label: id,
    gatewayUrl,
    token: `tok-${id}`,
    deviceId: `dev-${id}`,
    pairedAt: 1,
  };
}

function makeDraftSkill(id: string, agentId: string, name = id): SkillSummary {
  return {
    id,
    agentId,
    name,
    description: `${name} desc`,
    content: '# Draft',
    published: false,
    status: 'draft',
    eval: {
      status: 'completed',
      ran: 1,
      baselineToolCalls: 1,
      candidateToolCalls: 1,
      toolCallsDelta: 0,
      newTools: [],
      removedTools: [],
      flagged: [],
      updatedAtMs: 1,
    },
    version: 1,
    authorType: 'teach',
    pendingReviewCount: 0,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function makeReview(id: string, agentId: string, skillId = 'sk-1', skillName = 'code-review'): SkillReviewItem {
  return {
    id,
    skillId,
    agentId,
    skillName,
    description: 'Review change',
    previousContent: 'old',
    proposedContent: 'new',
    reason: 'Improve prompt',
    authorType: 'agent',
    status: 'pending',
    createdAtMs: 1,
  };
}

describe('Wave 63 Web UI hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearHoverLinkPreviewCacheForTesting();
    clearLinkFaviconCacheForTesting();

    const cache = new HostLocalCache('wave63-acct-a');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: true,
      lang: 'en',
      cache,
      hostId: cache.hostId,
      activeAccount: makeAccount('acct-a', 'https://host-a.example'),
      hostSettings: { notifications: { isEnabled: true } },
      notifications: [],
      unreadNotificationIds: [],
      unreadNotificationCount: 0,
      activityInbox: [],
      activityInboxUnreadCount: 0,
    } as never);
    useRosterStore.setState({
      agents: [{ id: 'bot-1', name: 'Alpha', isGroup: false } as never],
      selectedAgentId: 'bot-1',
      loadAgents: vi.fn().mockResolvedValue(undefined),
      selectAgent: vi.fn(),
    } as never);
    useUiStore.setState({
      route: 'workspace',
      templatesOpen: false,
      pendingTemplateImport: null,
      notificationsOpen: false,
      skillsReviewRevision: 0,
      toasts: [],
    } as never);
  });

  afterEach(() => {
    cleanup();
    clearHoverLinkPreviewCacheForTesting();
    clearLinkFaviconCacheForTesting();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
    vi.restoreAllMocks();
  });

  describe('1. P1 #6: Drain hoverFetchQueue & re-check epoch on dequeue in MarkdownContent', () => {
    it('drains queued hover fetches on clearHoverLinkPreviewCache and never dispatches stale requests to the next Host', async () => {
      const pendingByUrl = new Map<string, ReturnType<typeof deferred<unknown>>>();
      const previewSpy = vi.spyOn(api, 'getLinkPreview').mockImplementation((url: string) => {
        const d = deferred<unknown>();
        pendingByUrl.set(url, d);
        return d.promise as never;
      });

      // 6 distinct origins -> MAX_HOVER_CONCURRENCY = 4 active, 2 queued in hoverFetchQueue.
      const urls = [
        'https://q1.example/doc',
        'https://q2.example/doc',
        'https://q3.example/doc',
        'https://q4.example/doc',
        'https://q5.example/doc',
        'https://q6.example/doc',
      ];
      const md = render(<MarkdownContent content={urls.map((u, i) => `[L${i + 1}](${u})`).join(' ')} />);

      await waitFor(() => {
        expect(previewSpy).toHaveBeenCalledTimes(4);
      });

      // Switch account / clear hover cache while 4 are active and 2 are queued.
      md.unmount();
      const nextCache = new HostLocalCache('wave63-acct-b');
      useSessionStore.setState({
        cache: nextCache,
        hostId: nextCache.hostId,
        activeAccount: makeAccount('acct-b', 'https://host-b.example'),
      });
      resetWorkspaceForAccountSwitch({ restartSse: false, loadFresh: false });

      // Finish the 4 active epoch-0 requests; queued q5 and q6 must NOT fire.
      await act(async () => {
        for (const u of urls.slice(0, 4)) {
          pendingByUrl.get(u)?.resolve({
            ok: true,
            preview: { url: u, title: `Stale ${u}` },
          });
        }
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(previewSpy).toHaveBeenCalledTimes(4);
      expect(pendingByUrl.has('https://q5.example/doc')).toBe(false);
      expect(pendingByUrl.has('https://q6.example/doc')).toBe(false);
      expect(getHoverLinkPreviewCacheStatsForTesting().size).toBe(0);

      // Direct clearHoverLinkPreviewCache drain also allows fresh epoch fetches afterwards.
      const freshUrl = 'https://fresh-epoch.example/doc';
      const freshMd = render(<MarkdownContent content={`[Fresh](${freshUrl})`} />);
      await waitFor(() => {
        expect(previewSpy).toHaveBeenCalledTimes(5);
        expect(previewSpy).toHaveBeenLastCalledWith(freshUrl);
      });

      await act(async () => {
        pendingByUrl.get(freshUrl)?.resolve({
          ok: true,
          preview: { url: freshUrl, title: 'Fresh Title' },
        });
        await Promise.resolve();
      });
      expect(getHoverLinkPreviewCacheStatsForTesting().keys).toEqual([freshUrl]);
      clearHoverLinkPreviewCache();
      expect(getHoverLinkPreviewCacheStatsForTesting().size).toBe(0);
      freshMd.unmount();
    });
  });

  describe('2. P1 #7: TemplatesModal requires explicit confirmation for ?url=... deep links', () => {
    it('populates import URL banner without auto-fetching on open, and fetches only when user clicks Fetch & Preview', async () => {
      vi.spyOn(api, 'listTemplates').mockResolvedValue({ ok: true, templates: [] });
      const fetchedTemplate = {
        id: 'tpl-remote',
        name: 'Remote Template',
        instructions: 'Imported after confirmation',
      };
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify(fetchedTemplate), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

      applyDesktopDeepLink(
        { kind: 'template-import', url: 'https://templates.example/bot.json' },
        {
          setAppearance: vi.fn(),
          setPendingConnectLink: vi.fn(),
          setRoute: vi.fn(),
          openConnectors: vi.fn(),
          openSettings: vi.fn(),
        },
      );

      render(<TemplatesModal />);

      const urlInput = (await screen.findByTestId('template-import-url-input')) as HTMLInputElement;
      expect(urlInput.value).toBe('https://templates.example/bot.json');
      expect(useUiStore.getState().pendingTemplateImport).toBeNull();
      // Critical: no automatic HTTP fetch on modal open!
      expect(fetchSpy).not.toHaveBeenCalled();

      // Explicit user confirmation triggers fetch and populates JSON textarea.
      fireEvent.click(screen.getByTestId('template-import-url-fetch-btn'));
      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy).toHaveBeenCalledWith('https://templates.example/bot.json');
      });
      await waitFor(() => {
        const jsonArea = screen.getByTestId('template-import-json-input') as HTMLTextAreaElement;
        expect(JSON.parse(jsonArea.value)).toEqual(fetchedTemplate);
      });
      expect(screen.queryByTestId('template-import-url-banner')).toBeNull();
    });

    it('rejects non-http(s) template URLs and supports dismissing pending URL without fetching', async () => {
      vi.spyOn(api, 'listTemplates').mockResolvedValue({ ok: true, templates: [] });
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      useUiStore.setState({
        templatesOpen: true,
        pendingTemplateImport: { url: 'javascript:alert(1)' },
      });
      const { rerender } = render(<TemplatesModal />);

      await waitFor(() => {
        expect(useUiStore.getState().pendingTemplateImport).toBeNull();
      });
      expect(screen.queryByTestId('template-import-url-banner')).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(useUiStore.getState().toasts.some((t) => t.tone === 'danger')).toBe(true);

      // Valid URL can be dismissed cleanly without any fetch.
      act(() => {
        useUiStore.setState({
          pendingTemplateImport: { url: 'https://templates.example/dismiss-me.json' },
        });
      });
      rerender(<TemplatesModal />);
      await screen.findByTestId('template-import-url-banner');
      fireEvent.click(screen.getByTestId('template-import-url-dismiss-btn'));
      expect(screen.queryByTestId('template-import-url-banner')).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('3. P2 #6: NotificationsDrawer preferences fetch cancel & account guards', () => {
    it('ignores desktop notify.getPreferences result after drawer unmount or account switch', async () => {
      vi.spyOn(useSessionStore.getState(), 'loadActivityInbox').mockResolvedValue([]);
      const d1 = deferred<{ enabled: boolean }>();
      const d2 = deferred<{ enabled: boolean }>();
      const d3 = deferred<{ enabled: boolean }>();
      const getPreferences = vi
        .fn()
        .mockReturnValueOnce(d1.promise)
        .mockReturnValueOnce(d2.promise)
        .mockReturnValueOnce(d3.promise);

      (window as unknown as { rokbotDesktop: unknown }).rokbotDesktop = {
        version: DESKTOP_BRIDGE_VERSION,
        notify: { getPreferences },
      };

      // Case A: unmount before preferences resolve
      useUiStore.setState({ notificationsOpen: true });
      const firstRender = render(<NotificationsDrawer />);
      await waitFor(() => expect(getPreferences).toHaveBeenCalledTimes(1));

      firstRender.unmount();
      await act(async () => {
        d1.resolve({ enabled: false });
        await Promise.resolve();
      });
      expect(useSessionStore.getState().hostSettings.notifications?.isEnabled).toBe(true);

      // Case B: account switch before preferences resolve
      const secondRender = render(<NotificationsDrawer />);
      await waitFor(() => expect(getPreferences).toHaveBeenCalledTimes(2));

      act(() => {
        useSessionStore.setState({
          activeAccount: makeAccount('acct-b', 'https://host-b.example'),
          hostSettings: { notifications: { isEnabled: true } },
        });
      });

      await act(async () => {
        d2.resolve({ enabled: false });
        await Promise.resolve();
      });
      // Stale acct-a preferences must NOT overwrite acct-b's hostSettings.
      expect(useSessionStore.getState().hostSettings.notifications?.isEnabled).toBe(true);
      await act(async () => {
        d3.resolve({ enabled: true });
        await Promise.resolve();
      });
      expect(useSessionStore.getState().hostSettings.notifications?.isEnabled).toBe(true);
      secondRender.unmount();
    });
  });

  describe('4. P2 #7: SkillsPanel mutation guards on unmount and agentId switch', () => {
    it('skips post-await loadAll, conflictBanner, and toast when SkillsPanel unmounts mid-mutation', async () => {
      const listSkillsSpy = vi.spyOn(api, 'listAgentSkills').mockResolvedValue({
        ok: true,
        skills: [makeDraftSkill('sk-d1', 'bot-a', 'Draft Alpha')],
      });
      vi.spyOn(api, 'listSkillReviews').mockResolvedValue({
        ok: true,
        reviews: [makeReview('rev-1', 'bot-a', 'sk-a', 'Skill Alpha')],
      });

      const dApprove = deferred<unknown>();
      const dPublish = deferred<unknown>();
      vi.spyOn(api, 'approveSkillReview').mockReturnValue(dApprove.promise as never);
      vi.spyOn(api, 'publishSkill').mockReturnValue(dPublish.promise as never);

      const { unmount } = render(<SkillsPanel agentId="bot-a" />);
      await waitFor(() => {
        expect(screen.getByTestId('skill-review-approve-rev-1')).toBeInTheDocument();
        expect(screen.getByTestId('draft-skill-publish-sk-d1')).toBeInTheDocument();
      });
      const initialListCalls = listSkillsSpy.mock.calls.length;

      fireEvent.click(screen.getByTestId('skill-review-approve-rev-1'));
      fireEvent.click(screen.getByTestId('draft-skill-publish-sk-d1'));
      unmount();

      await act(async () => {
        dApprove.reject(new TransportError('Conflict', 409));
        dPublish.resolve({ ok: true });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(listSkillsSpy).toHaveBeenCalledTimes(initialListCalls);
      expect(useUiStore.getState().toasts).toHaveLength(0);
    });

    it('drops stale loadAll, state, and toast updates across all 5 mutations when agentId switches mid-flight', async () => {
      const botAReviews = [
        makeReview('rev-a1', 'bot-a', 'sk-a1', 'Alpha Skill 1'),
        makeReview('rev-a2', 'bot-a', 'sk-a2', 'Alpha Skill 2'),
      ];
      const botADrafts = [
        makeDraftSkill('draft-a1', 'bot-a', 'Alpha Draft 1'),
        makeDraftSkill('draft-a2', 'bot-a', 'Alpha Draft 2'),
        makeDraftSkill('draft-a3', 'bot-a', 'Alpha Draft 3'),
      ];

      const listSkillsSpy = vi.spyOn(api, 'listAgentSkills').mockImplementation(async (id) => ({
        ok: true,
        skills: id === 'bot-a' ? botADrafts : [makeDraftSkill('draft-b', 'bot-b', 'Beta Draft')],
      }));
      vi.spyOn(api, 'listSkillReviews').mockImplementation(async (params) => ({
        ok: true,
        reviews: params?.agentId === 'bot-a' ? botAReviews : [],
      }));

      const dApprove = deferred<unknown>();
      const dReject = deferred<unknown>();
      const dEval = deferred<unknown>();
      const dPublish = deferred<unknown>();
      const dDiscard = deferred<unknown>();

      const approveSpy = vi.spyOn(api, 'approveSkillReview').mockReturnValue(dApprove.promise as never);
      const rejectSpy = vi.spyOn(api, 'rejectSkillReview').mockReturnValue(dReject.promise as never);
      const evalSpy = vi.spyOn(api, 'runSkillEval').mockReturnValue(dEval.promise as never);
      const publishSpy = vi.spyOn(api, 'publishSkill').mockReturnValue(dPublish.promise as never);
      const deleteSpy = vi.spyOn(api, 'deleteSkill').mockReturnValue(dDiscard.promise as never);

      const view = render(<SkillsPanel agentId="bot-a" />);
      await waitFor(() => {
        expect(screen.getByTestId('skill-review-approve-rev-a1')).toBeInTheDocument();
        expect(screen.getByTestId('skill-review-reject-rev-a2')).toBeInTheDocument();
        expect(screen.getByTestId('draft-skill-eval-draft-a1')).toBeInTheDocument();
        expect(screen.getByTestId('draft-skill-publish-draft-a2')).toBeInTheDocument();
        expect(screen.getByTestId('draft-skill-discard-draft-a3')).toBeInTheDocument();
      });

      // Trigger all 5 distinct mutations on bot-a while responses are pending.
      fireEvent.click(screen.getByTestId('skill-review-approve-rev-a1'));
      fireEvent.click(screen.getByTestId('skill-review-reject-rev-a2'));
      fireEvent.click(screen.getByTestId('draft-skill-eval-draft-a1'));
      fireEvent.click(screen.getByTestId('draft-skill-publish-draft-a2'));
      fireEvent.click(screen.getByTestId('draft-skill-discard-draft-a3'));

      expect(approveSpy).toHaveBeenCalledWith('rev-a1');
      expect(rejectSpy).toHaveBeenCalledWith('rev-a2');
      expect(evalSpy).toHaveBeenCalledWith('draft-a1');
      expect(publishSpy).toHaveBeenCalledWith('draft-a2');
      expect(deleteSpy).toHaveBeenCalledWith('draft-a3');

      // Switch to bot-b before any of the 5 mutations settle.
      view.rerender(<SkillsPanel agentId="bot-b" />);
      await waitFor(() => {
        expect(screen.getByText('Beta Draft')).toBeInTheDocument();
      });
      const callsAfterSwitch = listSkillsSpy.mock.calls.length;

      // Resolve/reject all 5 stale bot-a mutations.
      await act(async () => {
        dApprove.reject(new TransportError('Conflict', 409));
        dReject.resolve({ ok: true });
        dEval.resolve({ ok: true });
        dPublish.resolve({ ok: true });
        dDiscard.reject(new Error('Should not toast'));
        await Promise.resolve();
        await Promise.resolve();
      });

      // None of the stale bot-a mutations triggered reload, conflict banner, or toast on bot-b.
      expect(listSkillsSpy).toHaveBeenCalledTimes(callsAfterSwitch);
      expect(screen.queryByTestId('skills-conflict-banner')).toBeNull();
      expect(useUiStore.getState().toasts).toHaveLength(0);
      expect(screen.getByText('Beta Draft')).toBeInTheDocument();
    });
  });
});
