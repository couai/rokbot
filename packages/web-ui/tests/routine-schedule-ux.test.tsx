import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { formatNextRunFullTime, formatNextRunTime } from '@rokbot/protocol';
import { RoutinesSubTab } from '@/components/detail/BotDetailSubTabs';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function differentTimeZone(): string {
  let local = '';
  try {
    local = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    local = '';
  }
  return local === 'UTC' ? 'Asia/Tokyo' : 'UTC';
}

function setupLang(lang: 'zh' | 'en' = 'zh') {
  useSessionStore.setState({
    initialized: true,
    authenticated: true,
    hostId: 'host-routine',
    lang,
    appearance: 'light',
    cache: null,
  });
  useRosterStore.setState({ agents: [], selectedAgentId: null });
  useUiStore.setState({ toasts: [], rightPanelTab: 'detail', rightPanelOpen: true });
}

describe('routine schedule UX', () => {
  beforeEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('saves and clears a single custom inbound webhook header', async () => {
    setupLang('en');
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([{
      id: 'codeup-webhook',
      agentId: 'bot-codeup',
      name: 'Codeup',
      cron: '',
      prompt: 'Handle push',
      enabled: true,
      triggerType: 'webhook',
      schedule: { kind: 'webhook' },
    }] as never[]);
    vi.spyOn(api, 'getAutomationRuns').mockResolvedValue([]);
    const credential = {
      automationId: 'codeup-webhook',
      webhookUrl: '/webhooks/trigger/codeup-webhook',
      key: 'test-key',
      inboundTokenHeader: null,
      inboundSignatureHeader: null,
    };
    vi.spyOn(api, 'getAutomationWebhookCredential').mockResolvedValue(credential);
    const saved = vi.spyOn(api, 'updateAutomationWebhook')
      .mockResolvedValueOnce({
        ...credential,
        inboundTokenHeader: 'x-codeup-token',
        header: 'x-codeup-token: test-key',
      })
      .mockResolvedValueOnce(credential);

    render(<RoutinesSubTab agentId="bot-codeup" />);
    await userEvent.click(await screen.findByTestId('routine-item-codeup-webhook'));
    const header = await screen.findByRole('textbox', { name: 'Custom Inbound Header' });
    expect(header).toHaveValue('');
    expect(header).toHaveAttribute('placeholder', 'X-Rokbot-Token');
    await userEvent.type(header, 'X-Codeup-Token');
    await userEvent.click(screen.getByTestId('routine-webhook-save-config'));
    expect(saved).toHaveBeenNthCalledWith(1, 'codeup-webhook', {
      targetUrl: '',
      headers: {},
      inboundTokenHeader: 'X-Codeup-Token',
    });
    await waitFor(() => expect(screen.getByTestId('routine-webhook-header')).toHaveTextContent('x-codeup-token:'));

    await userEvent.clear(header);
    await userEvent.click(screen.getByTestId('routine-webhook-save-config'));
    expect(saved).toHaveBeenNthCalledWith(2, 'codeup-webhook', {
      targetUrl: '',
      headers: {},
      inboundTokenHeader: null,
    });
    await waitFor(() => expect(screen.getByTestId('routine-webhook-header')).toHaveTextContent('Authorization: Bearer'));
  });

  it('preserves signature authentication when saving or editing inbound webhook headers', async () => {
    setupLang('en');
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([{
      id: 'signed-hook',
      agentId: 'bot-signed-hook',
      name: 'Signed webhook',
      cron: '',
      prompt: 'Handle push',
      enabled: true,
      triggerType: 'webhook',
      schedule: { kind: 'webhook' },
    }] as never[]);
    vi.spyOn(api, 'getAutomationRuns').mockResolvedValue([]);
    const credential = {
      automationId: 'signed-hook',
      webhookUrl: '/webhooks/trigger/signed-hook',
      inboundTokenHeader: 'x-codeup-token',
      inboundSignatureHeader: 'x-hub-signature-256',
    };
    const signatureOnly = { ...credential, inboundTokenHeader: null };
    vi.spyOn(api, 'getAutomationWebhookCredential').mockResolvedValue(credential);
    const saved = vi.spyOn(api, 'updateAutomationWebhook')
      .mockResolvedValueOnce(credential)
      .mockResolvedValueOnce(signatureOnly)
      .mockResolvedValueOnce({ ...signatureOnly, inboundSignatureHeader: 'x-new-signature' });

    render(<RoutinesSubTab agentId="bot-signed-hook" />);
    await userEvent.click(await screen.findByTestId('routine-item-signed-hook'));
    const token = await screen.findByRole('textbox', { name: 'Custom Inbound Header' });
    expect(token).toHaveValue('x-codeup-token');
    const save = screen.getByTestId('routine-webhook-save-config');
    await userEvent.click(save);
    expect(saved).toHaveBeenNthCalledWith(1, 'signed-hook', { targetUrl: '', headers: {} });

    await userEvent.clear(token);
    await userEvent.click(save);
    expect(saved).toHaveBeenNthCalledWith(2, 'signed-hook', { targetUrl: '', headers: {}, inboundTokenHeader: null });

    const signature = await screen.findByRole('textbox', { name: 'Custom Inbound Signature Header' });
    expect(signature).toHaveValue('x-hub-signature-256');
    await userEvent.clear(signature);
    await userEvent.type(signature, 'X-New-Signature');
    await userEvent.click(save);
    expect(saved).toHaveBeenNthCalledWith(3, 'signed-hook', { targetUrl: '', headers: {}, inboundSignatureHeader: 'X-New-Signature' });
  });

  it('renders human-readable schedules, next run time, timezone hint, and fixes event/manual display', async () => {
    setupLang('zh');
    const tz = differentTimeZone();
    const nextAt = Date.now() + 3 * 24 * 60 * 60_000;
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([
      {
        id: 'cron-sun',
        agentId: 'bot-1',
        name: 'Weekly digest',
        cron: '0 4 * * 0',
        prompt: 'Summarize',
        enabled: true,
        triggerType: 'cron',
        timeZone: tz,
        nextRunAtMs: nextAt,
        schedule: { kind: 'cron', cron: '0 4 * * 0', timeZone: tz },
      },
      {
        id: 'wh',
        agentId: 'bot-1',
        name: 'Hook',
        cron: '',
        prompt: 'Handle hook',
        enabled: true,
        triggerType: 'webhook',
        nextRunAtMs: nextAt,
        schedule: { kind: 'webhook' },
      },
      {
        id: 'evt',
        agentId: 'bot-1',
        name: 'Event routine',
        cron: '',
        prompt: 'On event',
        enabled: true,
        triggerType: 'event',
        nextRunAtMs: nextAt,
        eventTrigger: { event: 'file.changed' },
        schedule: { kind: 'event' },
      },
      {
        id: 'man',
        agentId: 'bot-1',
        name: 'Manual only',
        cron: '',
        prompt: 'Manual work',
        enabled: false,
        triggerType: 'manual',
        schedule: { kind: 'manual' },
      },
    ] as never[]);

    render(<RoutinesSubTab agentId="bot-1" />);
    await waitFor(() => expect(screen.getByTestId('routine-item-cron-sun')).toBeInTheDocument());

    const cronRow = screen.getByTestId('routine-item-cron-sun');
    expect(cronRow).toHaveTextContent('每周日 04:00');
    const nextEl = cronRow.querySelector('[data-testid="routine-next-run"]');
    expect(nextEl).toBeTruthy();
    expect(nextEl!.textContent).toContain('下次');
    expect(nextEl!.textContent).toContain(formatNextRunTime(nextAt, 'zh', { timeZone: tz }));
    expect(cronRow.querySelector('[data-testid="routine-tz-hint"]')?.textContent).toBe(tz);
    // Raw cron stays available via hover title
    expect(cronRow.querySelector('[title*="0 4 * * 0"]')).toBeTruthy();

    const webhookRow = screen.getByTestId('routine-item-wh');
    expect(webhookRow).toHaveTextContent('当 Webhook 被触发时');
    expect(webhookRow.querySelector('[data-testid="routine-next-run"]')).toBeNull();
    const eventRow = screen.getByTestId('routine-item-evt');
    expect(eventRow).toHaveTextContent('文件变更时');
    expect(eventRow.querySelector('[data-testid="routine-next-run"]')).toBeNull();
    const manualRow = screen.getByTestId('routine-item-man');
    expect(manualRow).toHaveTextContent('仅手动触发');
    expect(manualRow).not.toHaveTextContent('0 9 * * *');
    expect(manualRow.querySelector('[data-testid="routine-next-run"]')).toBeNull();

    // Detail view shows natural language, next run and meta (timezone + raw cron)
    await userEvent.click(cronRow);
    expect(screen.getByTestId('routine-when-primary')).toHaveTextContent('每周日 04:00');
    expect(screen.getByTestId('routine-detail-next-run')).toHaveTextContent('下次运行：');
    expect(screen.getByTestId('routine-detail-next-run')).toHaveTextContent(
      formatNextRunFullTime(nextAt, 'zh', { timeZone: tz }),
    );
    expect(screen.getByTestId('routine-detail-meta')).toHaveTextContent(`时区：${tz}`);
    expect(screen.getByTestId('routine-detail-meta')).toHaveTextContent('Cron: 0 4 * * 0');

    // Event detail does not leak cron meta
    await userEvent.click(screen.getByTestId('routine-detail-back-btn'));
    await userEvent.click(screen.getByTestId('routine-item-evt'));
    expect(screen.getByTestId('routine-when-primary')).toHaveTextContent('文件变更时');
    expect(screen.queryByTestId('routine-detail-meta')).toBeNull();

    // Manual detail shows manual trigger (never 0 9 * * *)
    await userEvent.click(screen.getByTestId('routine-detail-back-btn'));
    await userEvent.click(screen.getByTestId('routine-item-man'));
    expect(screen.getByTestId('routine-when-primary')).toHaveTextContent('仅手动触发');
    expect(screen.queryByText('0 9 * * *')).toBeNull();
  });

  it('supports bidirectional visual builder and blocks invalid cron', async () => {
    setupLang('zh');
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([]);
    const createSpy = vi.spyOn(api, 'createAgentAutomation').mockResolvedValue({
      id: 'created-1',
      agentId: 'bot-1',
      name: 'Visual routine',
      prompt: 'Do work',
      enabled: true,
      triggerType: 'cron',
      cron: '0 4 * * 0',
    } as never);

    render(<RoutinesSubTab agentId="bot-visual" />);
    await waitFor(() => expect(screen.getByTestId('routine-create-btn')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('routine-create-btn'));

    const cronInput = screen.getByTestId('routine-cron-input') as HTMLInputElement;
    expect(cronInput.value).toBe('0 9 * * *');
    expect(screen.getByTestId('routine-cron-preview')).toHaveTextContent('每天 09:00');

    // Switch to weekly, pick Sunday only, set 04:00
    await userEvent.click(screen.getByTestId('routine-visual-freq-weekly'));
    await userEvent.click(screen.getByTestId('routine-visual-weekday-0'));
    await userEvent.click(screen.getByTestId('routine-visual-weekday-1'));
    fireEvent.change(screen.getByTestId('routine-visual-time'), { target: { value: '04:00' } });
    expect(cronInput.value).toBe('0 4 * * 0');
    expect(screen.getByTestId('routine-cron-preview')).toHaveTextContent('每周日 04:00');

    // Monthly on day 15 at 10:30 (also verifies minute resets to 0 when switching to interval)
    await userEvent.click(screen.getByTestId('routine-visual-freq-monthly'));
    fireEvent.change(screen.getByTestId('routine-visual-dom'), { target: { value: '15' } });
    fireEvent.change(screen.getByTestId('routine-visual-time'), { target: { value: '10:30' } });
    expect(cronInput.value).toBe('30 10 15 * *');
    expect(screen.getByTestId('routine-cron-preview')).toHaveTextContent('每月 15 日 10:30');

    // Interval minutes / hours
    await userEvent.click(screen.getByTestId('routine-visual-freq-interval'));
    fireEvent.change(screen.getByTestId('routine-visual-interval-value'), { target: { value: '15' } });
    expect(cronInput.value).toBe('*/15 * * * *');
    expect(screen.getByTestId('routine-cron-preview')).toHaveTextContent('每 15 分钟');
    await userEvent.click(screen.getByTestId('routine-visual-interval-hour'));
    fireEvent.change(screen.getByTestId('routine-visual-interval-value'), { target: { value: '2' } });
    expect(cronInput.value).toBe('0 */2 * * *');
    expect(screen.getByTestId('routine-cron-preview')).toHaveTextContent('每 2 小时');

    // Editing raw cron switches to custom without destroying the expression
    const complex = '*/10 9-22 1 * *';
    fireEvent.change(cronInput, { target: { value: complex } });
    expect(screen.getByTestId('routine-visual-freq-custom')).toHaveAttribute('aria-pressed', 'true');
    expect(cronInput.value).toBe(complex);
    expect(screen.getByTestId('routine-cron-preview')).toHaveTextContent(
      '每月 1 日 09:00–22:59 每 10 分钟',
    );

    // Invalid cron shows error and disables save
    await userEvent.type(screen.getByTestId('routine-name-input'), 'Bad routine');
    await userEvent.type(screen.getByTestId('routine-prompt-input'), 'Prompt');
    expect(screen.getByTestId('routine-submit-btn')).not.toBeDisabled();
    fireEvent.change(cronInput, { target: { value: 'bad cron' } });
    expect(screen.getByTestId('routine-cron-error')).toHaveTextContent('Cron 表达式无效');
    expect(screen.getByTestId('routine-submit-btn')).toBeDisabled();

    // Macro input previews and submits normalized 5-field cron
    fireEvent.change(cronInput, { target: { value: '@daily' } });
    expect(screen.getByTestId('routine-cron-preview')).toHaveTextContent('每天 00:00');
    expect(screen.getByTestId('routine-submit-btn')).not.toBeDisabled();
    await userEvent.click(screen.getByTestId('routine-submit-btn'));
    await waitFor(() => expect(createSpy).toHaveBeenCalled());
    expect(createSpy).toHaveBeenCalledWith(
      'bot-visual',
      expect.objectContaining({
        cron: '0 0 * * *',
        schedule: expect.objectContaining({ kind: 'cron', cron: '0 0 * * *' }),
      }),
    );
  });

  it('backfills visual state when editing existing routines and preserves complex cron on save', async () => {
    setupLang('zh');
    const complex = '0 20 28 12 *';
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([
      {
        id: 'complex-1',
        agentId: 'bot-1',
        name: 'Yearly report',
        cron: complex,
        prompt: 'Generate report',
        enabled: true,
        triggerType: 'cron',
        timeZone: 'UTC',
        schedule: { kind: 'cron', cron: complex, timeZone: 'UTC' },
      },
      {
        id: 'weekly-1',
        agentId: 'bot-1',
        name: 'Sunday job',
        cron: '0 4 * * 0',
        prompt: 'Run Sunday',
        enabled: true,
        triggerType: 'cron',
        schedule: { kind: 'cron', cron: '0 4 * * 0' },
      },
      {
        id: 'manual-1',
        agentId: 'bot-1',
        name: 'Manual job',
        cron: '',
        prompt: 'Do manually',
        enabled: true,
        triggerType: 'manual',
        schedule: { kind: 'manual' },
      },
      {
        id: 'event-1',
        agentId: 'bot-1',
        name: 'Event job',
        cron: '',
        prompt: 'On mention',
        enabled: true,
        triggerType: 'event',
        eventTrigger: { event: 'message.mentioned' },
        triggerDescription: '被 @ 提及时',
        schedule: { kind: 'event' },
      },
    ] as never[]);
    const updateSpy = vi.spyOn(api, 'updateAgentAutomation').mockResolvedValue({
      id: 'complex-1',
      agentId: 'bot-1',
      name: 'Yearly report',
      cron: complex,
      prompt: 'Generate report',
      enabled: true,
      triggerType: 'cron',
      timeZone: 'UTC',
    } as never);

    render(<RoutinesSubTab agentId="bot-edit" />);
    await waitFor(() => expect(screen.getByTestId('routine-item-complex-1')).toBeInTheDocument());

    // Complex cron goes to custom with original preserved
    await userEvent.click(screen.getByTestId('routine-item-complex-1'));
    await userEvent.click(screen.getByTestId('routine-action-edit'));
    const cronInput = screen.getByTestId('routine-cron-input') as HTMLInputElement;
    expect(cronInput.value).toBe(complex);
    expect(screen.getByTestId('routine-visual-freq-custom')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('routine-cron-preview')).toHaveTextContent('每年 12 月 28 日 20:00');
    await userEvent.click(screen.getByTestId('routine-submit-btn'));
    await waitFor(() => expect(updateSpy).toHaveBeenCalled());
    expect(updateSpy).toHaveBeenCalledWith(
      'bot-edit',
      'complex-1',
      expect.objectContaining({ cron: complex }),
    );

    // Weekly routine restores weekly frequency and Sunday selection
    await userEvent.click(screen.getByTestId('routine-detail-back-btn'));
    await waitFor(() => expect(screen.getByTestId('routine-item-weekly-1')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('routine-item-weekly-1'));
    await userEvent.click(screen.getByTestId('routine-action-edit'));
    expect(screen.getByTestId('routine-visual-freq-weekly')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('routine-visual-weekday-0')).toHaveAttribute('aria-pressed', 'true');
    expect((screen.getByTestId('routine-visual-time') as HTMLInputElement).value).toBe('04:00');
    await userEvent.click(screen.getByText('取消'));

    // Manual routine edit renders manual trigger without cron input
    await userEvent.click(screen.getByTestId('routine-detail-back-btn'));
    await userEvent.click(screen.getByTestId('routine-item-manual-1'));
    await userEvent.click(screen.getByTestId('routine-action-edit'));
    expect(screen.queryByTestId('routine-cron-input')).toBeNull();

    // Event routine edit restores eventTrigger.event instead of defaulting to file.changed
    await userEvent.click(screen.getByText('取消'));
    await userEvent.click(screen.getByTestId('routine-detail-back-btn'));
    await userEvent.click(screen.getByTestId('routine-item-event-1'));
    await userEvent.click(screen.getByTestId('routine-action-edit'));
    expect(screen.getByTestId('routine-event-select')).toHaveTextContent('message.mentioned');
  });

  it('renders routine suggestion cards with human-readable schedule and raw cron title', () => {
    setupLang('zh');
    render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{
          kind: 'entry',
          entry: {
            id: 'sug-1',
            kind: 'routine-suggestion',
            name: 'Daily digest',
            cron: '0 4 * * 0',
            prompt: 'Summarize the week',
            timestampMs: 1000,
          } as never,
        }}
        allEntries={[]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );
    const card = screen.getByTestId('routine-suggestion-card');
    expect(card).toHaveTextContent('每周日 04:00');
    expect(card.querySelector('[data-raw-cron="0 4 * * 0"]')).toHaveAttribute('title', '0 4 * * 0');
  });
});
