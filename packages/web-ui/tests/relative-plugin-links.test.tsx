import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';
import { clearPluginRuntimeCacheForTesting } from '@/components/plugins/PluginSlotRenderer';
import {
  buildActivePluginDeepLinkRules,
  matchActivePluginDeepLink,
  parseHostRelativePluginLink,
  parsePluginDeepLink,
} from '@/lib/plugin-deeplink';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

afterEach(() => {
  cleanup();
  clearPluginRuntimeCacheForTesting();
  useUiStore.setState({
    workspaceMode: 'chat',
    activeWorkbenchTabId: null,
    mountedWorkbenchTabs: [],
    workbenchParams: {},
    pluginDrawer: null,
    pluginRuntimeRevision: 0,
  });
  vi.restoreAllMocks();
});

describe('Hot-pluggable plugin deep links (Web & Desktop)', () => {
  it('parses host-relative and scheme plugin paths generically and rejects traversal/external targets', () => {
    const conv = parseHostRelativePluginLink('/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b');
    expect(conv).toMatchObject({
      pluginId: 'agy-remote',
      conversationId: 'b27dbb93-320b-45a6-82b9-7accc3ca212b',
      subPath: '/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b',
    });

    const proj = parseHostRelativePluginLink('/plugins/agy-remote/?project=proj-rokbot&machine=mbp-1');
    expect(proj).toMatchObject({
      pluginId: 'agy-remote',
      projectId: 'proj-rokbot',
      machineId: 'mbp-1',
      subPath: '/plugins/agy-remote/',
      query: { project: 'proj-rokbot', machine: 'mbp-1' },
    });

    const thirdParty = parseHostRelativePluginLink('/plugins/ci-tracker/runs/409?env=prod');
    expect(thirdParty).toMatchObject({
      pluginId: 'ci-tracker',
      subPath: '/plugins/ci-tracker/runs/409',
      query: { env: 'prod' },
    });

    expect(parsePluginDeepLink('rokbot://plugins/ci-tracker?project=proj-3&c=conv-9')).toMatchObject({
      pluginId: 'ci-tracker',
      projectId: 'proj-3',
      conversationId: 'conv-9',
    });

    expect(parseHostRelativePluginLink('//evil.com/plugins/agy-remote')).toBeNull();
    expect(parseHostRelativePluginLink('/plugins/../secret')).toBeNull();
    expect(parseHostRelativePluginLink('/plugins/agy-remote/c/../../etc')).toBeNull();
    expect(parseHostRelativePluginLink('/plugins/agy-remote\\foo')).toBeNull();
    expect(parseHostRelativePluginLink('https://example.com/plugins/agy-remote')).toBeNull();
  });

  it('hot-activates links for any enabled plugin and degrades gracefully to non-clickable text when disabled', async () => {
    useSessionStore.setState({ authenticated: true });
    let agyEnabled = true;
    let ciEnabled = false;
    vi.spyOn(api, 'getPluginRuntime').mockImplementation(async () => ({
      ok: true,
      themeTokens: {},
      slots: {},
      workbenchTabs: agyEnabled
        ? [
            {
              id: 'agy-remote',
              pluginId: 'agy-remote',
              title: { zh: 'Antigravity', en: 'Antigravity' },
              renderMode: 'iframe',
              uiPath: '/plugins/agy-remote/',
            },
          ]
        : [],
      deepLinks: [
        ...(agyEnabled
          ? [
              {
                pluginId: 'agy-remote',
                pluginName: { zh: '反重力远程', en: 'AGY Remote' },
                pathPrefix: '/plugins/agy-remote',
                openMode: 'workbench' as const,
                workbenchTabId: 'agy-remote',
              },
            ]
          : []),
        ...(ciEnabled
          ? [
              {
                pluginId: 'ci-tracker',
                pluginName: { zh: '构建追踪器', en: 'CI Tracker' },
                pathPrefix: '/plugins/ci-tracker',
                openMode: 'panel' as const,
                title: { zh: '构建详情', en: 'CI Build Viewer' },
              },
            ]
          : []),
      ],
      slashCommands: [],
      tools: [],
      plugins: [],
    }) as never);

    vi.spyOn(api, 'issuePluginUiTicket').mockResolvedValue({
      ok: true,
      ticket: 'tk-ci',
      uiUrl: '/plugins/ci-tracker/?ticket=tk-ci',
    } as never);
    const origResolve = api.transport.resolvePluginUiUrl;
    api.transport.resolvePluginUiUrl = vi.fn(async (p: string) => `https://host.example${p}`);

    try {
      const md = [
        '会话：[对话页新消息提示与自动跟随](/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b)',
        '项目：[RokBot 项目](/plugins/agy-remote/?project=proj-rokbot)',
        '流水线：[Build #409](/plugins/ci-tracker/runs/409?env=prod)',
      ].join('\n\n');

      render(<MarkdownContent content={md} />);

      // Initially: agy-remote is enabled -> clickable; ci-tracker is disabled -> non-clickable plain text
      await waitFor(() => {
        expect(screen.getByText('对话页新消息提示与自动跟随').closest('a')).toBeTruthy();
      });
      const convLink = screen.getByText('对话页新消息提示与自动跟随').closest('a') as HTMLAnchorElement;
      const projLink = screen.getByText('RokBot 项目').closest('a') as HTMLAnchorElement;
      expect(convLink.getAttribute('data-testid')).toBe('inapp-deep-link');
      expect(projLink.getAttribute('data-testid')).toBe('inapp-deep-link');
      expect(screen.getByText('Build #409').closest('a')).toBeNull();
      expect(screen.getByText('Build #409').closest('[data-testid="plugin-link-inactive"]')).toBeTruthy();

      // Clicking conversation link opens workbench with conversationId; clicking project clears stale conversationId
      fireEvent.click(convLink);
      expect(useUiStore.getState().workbenchParams['agy-remote']).toMatchObject({
        conversationId: 'b27dbb93-320b-45a6-82b9-7accc3ca212b',
        subPath: '/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b',
      });

      fireEvent.click(projLink);
      expect(useUiStore.getState().workbenchParams['agy-remote']).toMatchObject({
        projectId: 'proj-rokbot',
        subPath: '/plugins/agy-remote/',
        query: { project: 'proj-rokbot' },
      });
      expect(useUiStore.getState().workbenchParams['agy-remote']?.conversationId).toBeUndefined();

      // Hot-plug toggle: disable agy-remote AND enable custom ci-tracker!
      agyEnabled = false;
      ciEnabled = true;
      await act(async () => {
        useUiStore.getState().bumpPluginRuntimeRevision();
      });

      await waitFor(() => {
        expect(screen.getByText('对话页新消息提示与自动跟随').closest('a')).toBeNull();
        expect(screen.getByText('Build #409').closest('a')).toBeTruthy();
      });

      // Clicking custom third-party plugin link opens PluginSandboxedDrawer with ticket & query preserved
      fireEvent.click(screen.getByText('Build #409').closest('a')!);
      await waitFor(() => {
        const drawer = useUiStore.getState().pluginDrawer;
        expect(drawer?.pluginId).toBe('ci-tracker');
        expect(drawer?.url).toContain('https://host.example/plugins/ci-tracker/runs/409?');
        expect(drawer?.url).toContain('env=prod');
        expect(drawer?.url).toContain('ticket=tk-ci');
      });
    } finally {
      api.transport.resolvePluginUiUrl = origResolve;
    }
  });

  it('PluginWorkbenchHub builds iframe URL preserving both /c/<id> and ?project=<id>', async () => {
    useSessionStore.setState({ authenticated: true });
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      agentId: 'main',
      slots: {},
      workbenchTabs: [
        {
          id: 'agy-remote',
          pluginId: 'agy-remote',
          title: { zh: 'Antigravity', en: 'Antigravity' },
          renderMode: 'iframe',
          uiPath: '/plugins/agy-remote/',
          order: 1,
        },
      ],
    } as never);
    vi.spyOn(api, 'listAgyMachines').mockResolvedValue([]);
    vi.spyOn(api, 'issuePluginUiTicket').mockResolvedValue({
      ok: true,
      ticket: 'tk-123',
      uiUrl: '/plugins/agy-remote/?ticket=tk-123',
    } as never);
    const origResolve = api.transport.resolvePluginUiUrl;
    api.transport.resolvePluginUiUrl = vi.fn(async (p: string) => `https://host.example${p}`);

    try {
      useUiStore.getState().openWorkbenchTab('agy-remote', {
        projectId: 'proj-rokbot',
        subPath: '/plugins/agy-remote/',
        query: { project: 'proj-rokbot' },
      });

      render(<PluginWorkbenchHub />);

      await waitFor(() => {
        const iframe = document.querySelector('iframe');
        expect(iframe?.getAttribute('src')).toContain('https://host.example/plugins/agy-remote/?');
        expect(iframe?.getAttribute('src')).toContain('project=proj-rokbot');
        expect(iframe?.getAttribute('src')).toContain('ticket=tk-123');
      });

      await act(async () => {
        useUiStore.getState().openWorkbenchTab('agy-remote', {
          conversationId: 'b27dbb93-320b-45a6-82b9-7accc3ca212b',
          projectId: '',
          subPath: '/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b',
          query: {},
        });
      });

      await waitFor(() => {
        const iframe = document.querySelector('iframe');
        expect(iframe?.getAttribute('src')).toContain(
          'https://host.example/plugins/agy-remote/c/b27dbb93-320b-45a6-82b9-7accc3ca212b?',
        );
        expect(iframe?.getAttribute('src')).not.toContain('project=proj-rokbot');
        expect(iframe?.getAttribute('src')).toContain('ticket=tk-123');
      });
    } finally {
      api.transport.resolvePluginUiUrl = origResolve;
    }
  });

  it('buildActivePluginDeepLinkRules falls back cleanly on legacy Host payloads without deepLinks', () => {
    const rules = buildActivePluginDeepLinkRules({
      ok: true,
      themeTokens: {},
      slots: {},
      workbenchTabs: [
        {
          id: 'custom-wb',
          pluginId: 'custom-wb',
          title: { zh: '工作台', en: 'Workbench' },
          renderMode: 'iframe',
          uiPath: '/plugins/custom-wb/',
        },
      ],
      slashCommands: [],
      tools: [],
      plugins: [
        { id: 'notes-ui', name: 'Notes', enabled: true, hasUi: true } as never,
        { id: 'off-ui', name: 'Off', enabled: false, hasUi: true } as never,
      ],
    });

    expect(matchActivePluginDeepLink('/plugins/custom-wb/c/123', rules)?.rule.pluginId).toBe('custom-wb');
    expect(matchActivePluginDeepLink('/plugin-ui/notes-ui/doc/1', rules)?.rule.pluginId).toBe('notes-ui');
    expect(matchActivePluginDeepLink('/plugin-ui/off-ui/', rules)).toBeNull();
  });

  it('MarkdownContent resolves non-plugin host-relative links against activeAccount gatewayUrl', () => {
    const prevAccount = useSessionStore.getState().activeAccount;
    useSessionStore.setState({
      activeAccount: {
        id: 'acc-1',
        gatewayUrl: 'https://my-host.rokbot.example',
        label: 'Test',
      } as never,
    });
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    try {
      render(<MarkdownContent content="[邀请链接](/invite/tok-99)" />);
      const link = screen.getByText('邀请链接').closest('a') as HTMLAnchorElement;
      fireEvent.click(link);
      expect(openSpy).toHaveBeenCalledWith(
        'https://my-host.rokbot.example/invite/tok-99',
        '_blank',
        'noopener,noreferrer',
      );
    } finally {
      useSessionStore.setState({ activeAccount: prevAccount });
    }
  });
});
