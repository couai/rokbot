import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ModelProvider, ModelSummaryProfile } from '@rokbot/protocol';
import { HostModelPicker, HostModelPickerPanel } from '@/components/common/HostModelPicker';
import {
  FAV_MODELS_KEY,
  formatShortContext,
  displayModelName,
  resolveProfileBrandKey,
  resolveModelBrandKey,
} from '@/components/common/model-brand-icons';

const PROVIDERS: ModelProvider[] = [
  {
    id: 'prov-default',
    name: '默认服务',
    apiFormat: 'openai',
    baseUrl: 'https://relay.example.com/v1',
    hasApiKey: true,
    authType: 'api-key',
  } as ModelProvider,
  {
    id: 'prov-qwen',
    name: 'Qwen Portal',
    apiFormat: 'openai',
    baseUrl: 'https://portal.qwen.ai/v1',
    hasApiKey: true,
    authType: 'oauth',
  } as ModelProvider,
];

const PROFILES: ModelSummaryProfile[] = [
  {
    id: 'p-ds',
    name: 'ds',
    providerId: 'prov-default',
    providerName: '默认服务',
    model: 'auto/deepseek-v4.1-flash',
    authType: 'api-key',
    contextWindowTokens: 128000,
  },
  {
    id: 'p-grok',
    name: 'grok4.7',
    providerId: 'prov-default',
    providerName: '默认服务',
    model: 'auto/grok-4.7',
    authType: 'api-key',
    contextWindowTokens: 500000,
  },
  {
    id: 'p-muse',
    name: 'muse',
    providerId: 'prov-default',
    providerName: '默认服务',
    model: 'openrouter/meta/muse-ember-1.1:free',
    authType: 'api-key',
    contextWindowTokens: 1000000,
  },
  {
    id: 'p-qwen',
    name: 'Qwen Portal · qwen3-coder',
    providerId: 'prov-qwen',
    providerName: 'Qwen Portal',
    model: 'qwen3-coder-plus',
    authType: 'oauth',
    contextWindowTokens: 1048576,
  },
];

describe('r71: HostModelPicker & brand icons', () => {
  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1280 });
  });

  it('resolves model brand icons under generic relay providers and formats context windows', () => {
    expect(resolveModelBrandKey('默认服务', 'https://relay.example.com/v1')).toBe('custom-oauth');
    expect(
      resolveProfileBrandKey({ model: 'auto/deepseek-v4.1-flash', name: 'ds' }, { name: '默认服务' }),
    ).toBe('deepseek');
    expect(
      resolveProfileBrandKey({ model: 'auto/grok-4.7', name: 'grok4.7' }, { name: '默认服务' }),
    ).toBe('grok');
    expect(
      resolveProfileBrandKey({ model: 'openrouter/meta/muse-ember-1.1:free', name: 'muse' }, { name: '默认服务' }),
    ).toBe('openrouter');
    expect(
      resolveProfileBrandKey({ model: 'tencent/hy4.1-flash', name: 'Tencent: Hy4.1 flash' }, { name: '默认服务' }),
    ).toBe('hunyuan');
    expect(formatShortContext(500000)).toBe('500K');
    expect(formatShortContext(1000000)).toBe('1M');
    expect(formatShortContext(1048576)).toBe('1.0M');
    expect(displayModelName('Qwen Portal · qwen3-coder', 'qwen3-coder', 'Qwen Portal')).toBe('qwen3-coder');
  });

  it('filters by provider rail, toggles & persists favorites, and shows inherit row', async () => {
    const onSelect = vi.fn();
    render(
      <HostModelPickerPanel
        profiles={PROFILES}
        providers={PROVIDERS}
        selectedProfileId=""
        defaultProfileId="p-ds"
        allowInherit
        lang="zh"
        searchTestId="mp-search"
        inheritOptionTestId="mp-inherit"
        profileTestIdPrefix="mp-prof-"
        onSelectProfile={onSelect}
      />,
    );

    expect(screen.getByTestId('mp-inherit')).toHaveTextContent('沿用默认路由');
    expect(screen.getByTestId('mp-prof-p-ds')).toHaveTextContent('默认');
    expect(screen.getByTestId('mp-prof-p-grok')).toHaveTextContent('500K');
    expect(screen.getByTestId('mp-prof-p-muse')).toHaveTextContent('1M');

    // Star grok model and verify persistence in localStorage
    await userEvent.click(screen.getByTestId('host-model-fav-prov-default::auto/grok-4.7'));
    expect(JSON.parse(localStorage.getItem(FAV_MODELS_KEY) || '[]')).toContain('prov-default::auto/grok-4.7');

    // Filter to Favorites rail
    await userEvent.click(screen.getByTestId('host-model-scope-fav'));
    expect(screen.queryByTestId('mp-inherit')).not.toBeInTheDocument();
    expect(screen.getByTestId('mp-prof-p-grok')).toBeInTheDocument();
    expect(screen.queryByTestId('mp-prof-p-ds')).not.toBeInTheDocument();

    // Filter to Qwen provider rail
    await userEvent.click(screen.getByTestId('host-model-scope-prov-qwen'));
    expect(screen.getByTestId('mp-prof-p-qwen')).toBeInTheDocument();
    expect(screen.queryByTestId('mp-prof-p-grok')).not.toBeInTheDocument();

    // Back to All and select inherit
    await userEvent.click(screen.getByTestId('host-model-scope-all'));
    await userEvent.click(screen.getByTestId('mp-inherit'));
    expect(onSelect).toHaveBeenCalledWith('', null);
  });

  it('supports catalog +启用 and custom model ID +添加 actions', async () => {
    const onEnable = vi.fn().mockResolvedValue(undefined);
    render(
      <HostModelPickerPanel
        profiles={PROFILES}
        providers={PROVIDERS}
        selectedProfileId="p-ds"
        defaultProfileId="p-ds"
        catalogModelsByProvider={{
          'prov-default': [
            { id: 'tencent/hy4.1-flash', displayName: 'Tencent: Hy4.1 flash', contextWindowTokens: 128000 },
          ],
        }}
        lang="zh"
        searchTestId="mp-search"
        onSelectProfile={vi.fn()}
        onEnableModel={onEnable}
      />,
    );

    const catBtn = screen.getByTestId('host-model-enable-tencent/hy4.1-flash');
    expect(catBtn).toHaveTextContent('+ 启用');
    await userEvent.click(catBtn);
    expect(onEnable).toHaveBeenCalledWith('prov-default', 'tencent/hy4.1-flash', 'Tencent: Hy4.1 flash', 128000);

    // Search arbitrary custom model ID
    await userEvent.type(screen.getByTestId('mp-search'), 'my-org/custom-model-v1');
    const customBtn = screen.getByTestId('host-model-custom-add');
    expect(customBtn).toHaveTextContent('my-org/custom-model-v1');
    await userEvent.click(customBtn);
    expect(onEnable).toHaveBeenCalledWith('prov-default', 'my-org/custom-model-v1', 'my-org/custom-model-v1', 128000);
  });

  it('renders mobile bottom sheet dialog on narrow phone viewport (<600px)', async () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 390 });
    const onChange = vi.fn();
    render(
      <HostModelPicker
        profiles={PROFILES}
        providers={PROVIDERS}
        value="p-ds"
        defaultProfileId="p-ds"
        allowInherit
        testId="picker-trigger"
        title="选择模型"
        lang="zh"
        onChange={onChange}
      />,
    );

    await userEvent.click(screen.getByTestId('picker-trigger'));
    const dialog = await screen.findByRole('dialog', { name: '选择模型' });
    expect(dialog).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('option', { name: /grok4\.7/ }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('p-grok', PROFILES[1]));
  });
});
