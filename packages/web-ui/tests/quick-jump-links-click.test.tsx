import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useUiStore } from '@/stores/ui-store';
import { MarkdownContent } from '@/components/chat/MarkdownContent';

function resetUi() {
  act(() => {
    useRosterStore.setState({
      agents: [
        {
          id: 'main',
          name: 'RokBot',
          isActive: true,
          isRunning: false,
          hasUnread: false,
          unreadCount: 0,
          isHiddenFromSidebar: false,
        } as never,
      ],
      selectedAgentId: 'main',
    });
    useUiStore.setState({
      settingsOpen: false,
      settingsSection: 'account',
      rightPanelOpen: false,
      rightPanelTab: 'detail',
      connectorsOpen: false,
      connectorsTab: 'catalog',
      computerModal: null,
      voiceCallAgentId: null,
      searchOpen: false,
    });
  });
}

describe('in-chat quick-jump links real DOM clicks', () => {
  beforeEach(() => {
    resetUi();
  });

  const settingsCases: Array<{ label: string; href: string; expectedSection: string }> = [
    { label: '模型配置', href: 'rokbot://app/v1/settings/models', expectedSection: 'models' },
    { label: '用量', href: 'rokbot://app/v1/settings/usage', expectedSection: 'usage' },
    { label: '外观与通知', href: 'rokbot://app/v1/settings/appearance', expectedSection: 'appearance' },
    { label: '通知与音效', href: 'rokbot://app/v1/settings/notifications', expectedSection: 'notifications' },
    { label: '流式回答', href: 'rokbot://app/v1/settings/streaming', expectedSection: 'suggestions' },
    { label: '输入建议', href: 'rokbot://app/v1/settings/suggestions', expectedSection: 'suggestions' },
    { label: '主动互动', href: 'rokbot://app/v1/settings/proactive', expectedSection: 'proactive' },
    { label: '电脑与远程桌面', href: 'rokbot://app/v1/settings/computers', expectedSection: 'computers' },
    { label: '已连接应用', href: 'rokbot://app/v1/settings/connectors', expectedSection: 'connectors' },
    { label: '自动审查', href: 'rokbot://app/v1/settings/autoreview', expectedSection: 'autoreview' },
    { label: '密钥保险库', href: 'rokbot://app/v1/settings/vault', expectedSection: 'vault' },
    { label: '诊断', href: 'rokbot://app/v1/settings/diagnostics', expectedSection: 'diagnostics' },
    { label: '应用更新', href: 'rokbot://app/v1/settings/updates', expectedSection: 'updates' },
    { label: '关于', href: 'rokbot://app/v1/settings/about', expectedSection: 'about' },
    { label: '账户与连接', href: 'rokbot://app/v1/settings/account', expectedSection: 'account' },
    { label: 'GrokBot 模型兼容', href: 'grokbot://app/v1/settings/models', expectedSection: 'models' },
  ];

  it('opens the exact target settings section when clicking every settings link', () => {
    const md = settingsCases.map((c) => `- [${c.label}](${c.href})`).join('\n');
    render(<MarkdownContent content={md} />);

    for (const c of settingsCases) {
      resetUi();
      const link = screen.getByRole('link', { name: c.label });
      expect(link.getAttribute('href')).toBe(c.href);
      fireEvent.click(link);
      const ui = useUiStore.getState();
      expect(ui.settingsOpen, `settingsOpen for ${c.href}`).toBe(true);
      expect(ui.settingsSection, `settingsSection for ${c.href}`).toBe(c.expectedSection);
    }
  });

  it('opens skills drawer, connectors tabs, computer modal, voice call, search, and admin HTTP link on real click', () => {
    const adminMediaUrl = 'http://192.168.31.169:18990/admin/#/media';
    const md = [
      '- [技能](sand-skill:list)',
      '- [插件与连接器](rokbot://app/v1/connectors?tab=catalog)',
      '- [桌面控制 (CUA)](rokbot://app/v1/connectors?tab=cua)',
      '- [打开电脑](rokbot://app/v1/computer/main)',
      '- [发起语音通话](rokbot://app/v1/voice/main)',
      '- [全局搜索](rokbot://app/v1/search)',
      `- [语音与媒体](${adminMediaUrl})`,
      '- [Bot 详情](rokbot://app/v1/panel/detail)',
      '- [记忆](rokbot://app/v1/panel/memory)',
    ].join('\n');

    const { container } = render(<MarkdownContent content={md} />);

    resetUi();
    const skillLink = container.querySelector('a[href="sand-skill:list"]');
    expect(skillLink).not.toBeNull();
    fireEvent.click(skillLink!);
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
    expect(useUiStore.getState().rightPanelTab).toBe('skills');

    resetUi();
    fireEvent.click(screen.getByRole('link', { name: '插件与连接器' }));
    expect(useUiStore.getState().connectorsOpen).toBe(true);
    expect(useUiStore.getState().connectorsTab).toBe('catalog');

    resetUi();
    fireEvent.click(screen.getByRole('link', { name: '桌面控制 (CUA)' }));
    expect(useUiStore.getState().settingsOpen).toBe(true);
    expect(useUiStore.getState().settingsSection).toBe('computer-control');

    resetUi();
    fireEvent.click(screen.getByRole('link', { name: '打开电脑' }));
    expect(useUiStore.getState().computerModal?.agentId).toBe('main');

    resetUi();
    fireEvent.click(screen.getByRole('link', { name: '发起语音通话' }));
    expect(useUiStore.getState().voiceCallAgentId).toBe('main');

    resetUi();
    fireEvent.click(screen.getByRole('link', { name: '全局搜索' }));
    expect(useUiStore.getState().searchOpen).toBe(true);

    const adminLink = screen.getByRole('link', { name: /语音与媒体/ });
    expect(adminLink.getAttribute('href')).toBe(adminMediaUrl);
    expect(adminLink.getAttribute('target')).toBe('_blank');

    // Updated Web UI also supports panel/* deep links natively
    resetUi();
    fireEvent.click(screen.getByRole('link', { name: 'Bot 详情' }));
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
    expect(useUiStore.getState().rightPanelTab).toBe('detail');

    resetUi();
    fireEvent.click(screen.getByRole('link', { name: '记忆' }));
    expect(useUiStore.getState().rightPanelOpen).toBe(true);
    expect(useUiStore.getState().rightPanelTab).toBe('memory');
  });
});
