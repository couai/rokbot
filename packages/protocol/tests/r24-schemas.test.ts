import { describe, expect, it } from 'vitest';
import {
  AgentSummarySchema,
  BotTemplateSchema,
  CreateSecretRequestSchema,
  LibraryLinkSchema,
  LibraryUnifiedResponseSchema,
  RenderCardPayloadSchema,
  RenderCardTranscriptEntrySchema,
  SecretMetadataSchema,
  SkillDiffResponseSchema,
  SkillReviewItemSchema,
  TolerantTranscriptEntrySchema,
  TrayItemSchema,
  VoiceSessionResponseSchema,
  VoiceTransferResponseSchema,
  normaliseTranscriptEntry,
} from '../src/index.js';

describe('Round 24 protocol parity schemas', () => {
  it('preserves callId, voice, and transferTargets in VoiceSessionResponseSchema', () => {
    const parsed = VoiceSessionResponseSchema.parse({
      clientSecret: 'secret-token',
      websocketUrl: 'wss://example.com/v1/realtime',
      model: 'gpt-4o-realtime',
      expiresAtUnixSeconds: 1800000000,
      callId: 'call-123',
      voice: 'sage',
      transferTargets: [{ agentId: 'agent-2', name: 'Researcher' }],
      handoffGreeting: 'Passing you to Researcher now.',
    });
    expect(parsed.callId).toBe('call-123');
    expect(parsed.voice).toBe('sage');
    expect(parsed.transferTargets).toHaveLength(1);
  });

  it('parses render-card entries and normalises send-message cards', () => {
    const direct = RenderCardTranscriptEntrySchema.parse({
      id: 'rc-1',
      kind: 'render-card',
      timestampMs: 1700000000000,
      cardType: 'weather',
      title: 'San Francisco',
      data: { location: 'San Francisco', condition: 'Clear', temp: 21, unit: 'C' },
    });
    expect(direct.kind).toBe('render-card');
    expect(TolerantTranscriptEntrySchema.parse(direct).kind).toBe('render-card');

    const normalised = normaliseTranscriptEntry({
      kind: 'send-message',
      id: 'rc-2',
      timestampMs: 1700000001000,
      message: {
        type: 'render-card',
        cardType: 'finance-quote',
        title: 'NVDA',
        card: {
          cardType: 'finance-quote',
          title: 'NVDA',
          data: { symbol: 'NVDA', price: 142.5, currency: 'USD' },
        },
      },
    });
    expect(normalised.kind).toBe('render-card');
    expect((normalised as { cardType?: string }).cardType).toBe('finance-quote');
  });

  it('validates vault, template, tray, skill review, library, main-agent and voice transfer contracts', () => {
    expect(CreateSecretRequestSchema.parse({ name: 'API_KEY', value: 'sk-123', scope: 'global', envVarName: 'API_KEY' }).envVarName).toBe('API_KEY');
    expect(SecretMetadataSchema.parse({ id: 'sec-1', name: 'API_KEY', scope: 'global', createdAtMs: 1, updatedAtMs: 1 }).hasValue).toBe(true);
    expect(BotTemplateSchema.parse({ id: 'tpl-1', name: 'Analyst', createdAtMs: 1, updatedAtMs: 1 }).skills).toEqual([]);
    expect(AgentSummarySchema.parse({ id: 'a1', name: 'Main', createdAtMs: 1, updatedAtMs: 1, isMain: true }).isMain).toBe(true);
    expect(TrayItemSchema.parse({ id: 'tr-1', category: 'automation_failure', title: 'Job failed', createdAtMs: 1 }).severity).toBe('warning');
    expect(SkillDiffResponseSchema.parse({ skillId: 'sk-1', fromVersion: 1, toVersion: 2, fromContent: 'a', toContent: 'b' }).toVersion).toBe(2);
    expect(SkillReviewItemSchema.parse({ id: 'rev-1', agentId: 'a1', skillName: 'deploy', proposedContent: 'run', createdAtMs: 1 }).status).toBe('pending');
    expect(LibraryLinkSchema.parse({ id: 'ln-1', agentId: 'a1', url: 'https://example.com', createdAtMs: 1 }).hostname).toBe('');
    expect(LibraryUnifiedResponseSchema.parse({ items: [{ id: '1', kind: 'link', agentId: 'a1', title: 'Doc', createdAtMs: 1, updatedAtMs: 1 }] }).items).toHaveLength(1);
    expect(RenderCardPayloadSchema.parse({ cardType: 'calendar-event', data: { title: 'Sync', startIso: '2026-12-15T10:00:00Z' } }).cardType).toBe('calendar-event');
    expect(VoiceTransferResponseSchema.parse({ ok: true, callId: 'c1', fromAgentId: 'a1', toAgentId: 'a2' }).toAgentId).toBe('a2');
  });
});
