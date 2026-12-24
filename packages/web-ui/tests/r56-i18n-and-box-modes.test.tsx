import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPPORTED_LOCALES } from '@rokbot/protocol';
import { bi, loadLocalePack } from '@/lib/i18n';
import { applyDocumentLocale } from '@/lib/theme';
import { BotScreenPreviewCard } from '@/components/computer/BotScreenPreviewCard';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport';

describe('Web UI 38-locale packs, RTL & Box mode cards', () => {
  beforeEach(() => {
    useSessionStore.setState({ lang: 'zh-CN', localeMode: 'zh-CN' });
    document.documentElement.lang = 'zh-CN';
    document.documentElement.dir = 'ltr';
  });

  it('supports all 38 locales, legacy zh alias, RTL dir, and real translated strings', async () => {
    expect(SUPPORTED_LOCALES).toHaveLength(38);

    expect(bi('设置', 'Settings', 'zh')).toBe('设置');
    expect(bi('设置', 'Settings', 'zh-CN')).toBe('设置');
    expect(bi('设置', 'Settings', 'en')).toBe('Settings');

    for (const code of ['ja', 'zh-TW', 'ar'] as const) {
      const ok = await loadLocalePack(code);
      expect(ok).toBe(true);
      const translated = bi('设置', 'Settings', code);
      expect(translated.length).toBeGreaterThan(0);
      expect(translated).not.toBe('Settings');
    }

    applyDocumentLocale('ar');
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.documentElement.lang).toBe('ar');

    applyDocumentLocale('ja');
    expect(document.documentElement.dir).toBe('ltr');
    expect(document.documentElement.lang).toBe('ja-JP');
  });

  it('renders clean No-Box mode card when mode=none', async () => {
    const spy = vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValueOnce({
      agentId: 'main',
      state: 'disabled',
      mode: 'none',
      vncUrl: '',
      windows: [],
      vncAvailable: false,
    });
    try {
      render(<BotScreenPreviewCard agentId="main" agentName="Alpha" />);
      await waitFor(() => {
        expect(screen.getByTestId('computer-preview-disabled')).toBeTruthy();
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('renders clean Host Mode card when mode=host without VNC', async () => {
    const spy = vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValueOnce({
      agentId: 'main',
      state: 'running',
      mode: 'host',
      hostname: 'dev-mac.local',
      workspaceRoot: '/tmp/rokbot-ws',
      vncUrl: '',
      windows: [],
      vncAvailable: false,
    });
    try {
      render(<BotScreenPreviewCard agentId="main" agentName="Alpha" />);
      await waitFor(() => {
        expect(screen.getByTestId('computer-preview-host-mode')).toBeTruthy();
      });
      expect(screen.getByText('dev-mac.local')).toBeTruthy();
      expect(screen.getByText('/tmp/rokbot-ws')).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });
});
