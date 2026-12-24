import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownContent, parseSandMessageHref, parseSkillLinkHref } from '@/components/chat/MarkdownContent';
import { MarkdownDocumentEditor } from '@/components/common/MarkdownDocumentEditor';
import { ModelsSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport/api-client';
import { TransportError } from '@/transport/transport';

describe('Round 45 parity', () => {
  beforeEach(() => {
    useSessionStore.setState({ lang: 'zh', activeAccount: { user: { role: 'admin' } } as never });
    useRosterStore.setState({
      agents: [
        {
          id: 'bot-a',
          name: '琉璃剧场',
          title: 'Bot',
          description: '',
          role: 'assistant',
          createdAtMs: 1,
          updatedAtMs: 1,
          isActive: false,
          isRunning: false,
          isComposingMessage: false,
          lastEntry: null,
          lastMessageId: null,
          lastMessagePreview: null,
          lastMessagePreviewSource: null,
          lastMessageAuthorId: null,
          newestEntryId: null,
          hasUnread: false,
          unreadCount: 0,
          lastViewedAt: 0,
          lastActivityAt: 1,
          awaitingUserResponse: null,
          notificationsEnabled: false,
        } as never,
      ],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('parses sand-workflow, sand-skill, and sand-msg hrefs', () => {
    expect(parseSkillLinkHref('sand-workflow:skill-1797430731067')).toEqual({
      skillId: 'skill-1797430731067',
    });
    expect(parseSkillLinkHref('sand-skill:bot-a/skill-2')).toEqual({
      agentId: 'bot-a',
      skillId: 'skill-2',
    });
    expect(parseSkillLinkHref('sand-skill:only-id')).toEqual({ skillId: 'only-id' });
    expect(parseSandMessageHref('sand-msg:entry-42')).toBe('entry-42');
    expect(parseSkillLinkHref('https://example.com')).toBeNull();
  });

  it('renders sand-workflow skill link as chip, dispatches rokbot:open-skill, and opens link context menu on right click', () => {
    const dispatched: Array<CustomEvent> = [];
    const listener = (e: Event) => dispatched.push(e as CustomEvent);
    window.addEventListener('rokbot:open-skill', listener);

    render(
      <MarkdownContent content="我先按[琉璃剧场开发规范](sand-workflow:skill-1797430731067)核对线上收银台。" />,
    );

    const chip = screen.getByTestId('markdown-skill-chip');
    expect(chip.textContent).toContain('琉璃剧场开发规范');
    expect(chip.textContent).not.toContain('sand-workflow:');

    fireEvent.click(chip);
    expect(dispatched.length).toBeGreaterThanOrEqual(1);
    expect(dispatched[0]?.detail.skillId).toBe('skill-1797430731067');

    fireEvent.contextMenu(chip, { clientX: 120, clientY: 160 });
    expect(screen.getByTestId('markdown-link-context-menu')).toBeTruthy();
    expect(screen.getByTestId('markdown-link-menu-open').textContent).toContain('查看技能');
    expect(screen.getByTestId('markdown-link-menu-copy-ref').textContent).toContain('复制技能引用');
    expect(screen.getByTestId('markdown-link-menu-copy-text')).toBeTruthy();

    window.removeEventListener('rokbot:open-skill', listener);
  });

  it('renders MarkdownDocumentEditor with edit/preview toggle and save', async () => {
    const onSave = vi.fn();
    const onChange = vi.fn();
    render(
      <MarkdownDocumentEditor
        value="# 标题"
        onChange={onChange}
        onSave={onSave}
        textareaTestId="r45-md-textarea"
        saveBtnTestId="r45-md-save-btn"
      />,
    );
    expect(screen.getByTestId('r45-md-textarea')).toBeTruthy();
    fireEvent.click(screen.getByTestId('md-editor-mode-preview'));
    await waitFor(() => {
      expect(screen.getByTestId('md-editor-preview')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('r45-md-save-btn'));
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('renders collapsible per-bot model routing in ModelsSettingsPanel', async () => {
    vi.spyOn(api, 'getModelSummary').mockResolvedValue({
      ok: true,
      configured: true,
      needsModel: false,
      activeProfileId: 'p1',
      defaultProfileId: 'p1',
      defaultModelId: 'm1',
      profiles: [
        {
          id: 'p1',
          name: 'Default',
          provider: 'openai',
          model: 'gpt-5',
          models: ['gpt-5'],
          authMode: 'api_key',
          enabled: true,
        },
      ],
      botRoutes: {},
    } as never);
    render(<ModelsSettingsPanel />);
    const toggle = await screen.findByTestId('models-per-bot-toggle');
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(screen.getByTestId('models-bot-route-select-bot-a')).toBeTruthy();
    });
  });

  it('falls back to /local/context when legacy host returns 404 on /local/agents/:id/memory', async () => {
    const spy = vi.spyOn(api.transport, 'request').mockImplementation(async (opts) => {
      if (opts.method === 'GET' && opts.path.includes('/local/agents/bot-a/memory')) {
        throw new TransportError('Not found', 404);
      }
      if (opts.method === 'GET' && opts.path.startsWith('/local/memory')) {
        throw new TransportError('Not found', 404);
      }
      if (opts.method === 'GET' && opts.path.includes('/local/context/bot-a')) {
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          data: {
            items: [
              {
                role: 'system',
                content: 'Intro\n\n## Persistent Memory\n- Prefers concise Chinese answers\n\n## Tools\nnone',
              },
            ],
          },
        } as never;
      }
      return { status: 404, ok: false, headers: new Headers(), data: {} } as never;
    });
    const mem = await api.getAgentMemory('bot-a');
    expect(mem.content).toContain('Prefers concise Chinese answers');
    spy.mockRestore();
  });
});
