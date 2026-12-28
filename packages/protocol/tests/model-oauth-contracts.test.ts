import { describe, expect, it } from 'vitest';
import {
  EffortLevelSchema,
  HostSseEnvelopeSchema,
  ModelProviderSchema,
  ModelSummaryProfileSchema,
  ModelSummaryResponseSchema,
  OAuthAccountSummarySchema,
  OAuthProviderCatalogItemSchema,
  SetBotModelRouteResponseSchema,
  SetBotModelRouteSchema,
  SetDefaultModelRouteResponseSchema,
  SetDefaultModelRouteSchema,
  SseChannelSchema,
  SseEventTypeSchema,
} from '../src/index.js';

describe('M0 model summary, per-bot route, OAuth & SSE contracts', () => {
  it('preserves backward compatibility on ModelProviderSchema when OAuth fields are omitted', () => {
    const legacy = ModelProviderSchema.parse({
      id: 'prov-openai',
      name: 'OpenAI',
      apiFormat: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      hasApiKey: true,
    });
    expect(legacy.authType).toBeUndefined();
    expect(legacy.oauthProviderId).toBeUndefined();
    expect(legacy.oauthAccountId).toBeUndefined();
    expect(legacy.accountLabel).toBeUndefined();
    expect(legacy.oauthStatus).toBeUndefined();
    expect(legacy.oauthExpiresAtMs).toBeUndefined();

    const oauthProvider = ModelProviderSchema.parse({
      id: 'prov-claude-oauth',
      name: 'Anthropic Claude OAuth',
      apiFormat: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      authType: 'oauth',
      oauthProviderId: 'anthropic-claude',
      oauthAccountId: 'moauth_123',
      accountLabel: 'alice@example.com',
      oauthStatus: 'connected',
      oauthExpiresAtMs: 1_900_000_000_000,
    });
    expect(oauthProvider.authType).toBe('oauth');
    expect(oauthProvider.oauthProviderId).toBe('anthropic-claude');
    expect(oauthProvider.oauthStatus).toBe('connected');

    expect(() =>
      ModelProviderSchema.parse({
        id: 'prov-bad',
        name: 'Bad',
        apiFormat: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        authType: 'magic-token',
      }),
    ).toThrow();

    expect(() =>
      ModelProviderSchema.parse({
        id: 'prov-bad-status',
        name: 'Bad Status',
        apiFormat: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        oauthStatus: 'revoked',
      }),
    ).toThrow();
  });

  it('validates ModelSummaryProfileSchema and ModelSummaryResponseSchema', () => {
    const profile = ModelSummaryProfileSchema.parse({
      id: 'prof-gpt5',
      name: 'GPT-5.4',
      providerId: 'prov-openai',
      providerName: 'OpenAI (OAuth)',
      model: 'gpt-5.4',
      authType: 'oauth',
      efforts: ['default', 'low', 'medium', 'high'],
      contextWindowTokens: 200_000,
    });
    expect(profile.authType).toBe('oauth');

    const defaultAuthProfile = ModelSummaryProfileSchema.parse({
      id: 'prof-local',
      name: 'Local',
      providerId: 'prov-local',
      providerName: 'Local',
      model: 'qwen-max',
    });
    expect(defaultAuthProfile.authType).toBe('api-key');
    expect(defaultAuthProfile.accountLabel).toBeUndefined();
    expect(defaultAuthProfile.oauthStatus).toBeUndefined();
    expect(defaultAuthProfile.oauthExpiresAtMs).toBeUndefined();

    const oauthProfileWithStatus = ModelSummaryProfileSchema.parse({
      id: 'prof-claude-oauth',
      name: 'Claude Sonnet 4.6',
      providerId: 'prov-anthropic-oauth',
      providerName: 'Anthropic (OAuth)',
      model: 'claude-sonnet-4-6',
      authType: 'oauth',
      accountLabel: 'alice@example.com',
      oauthStatus: 'expired',
      oauthExpiresAtMs: 1_800_000_000_000,
    });
    expect(oauthProfileWithStatus.accountLabel).toBe('alice@example.com');
    expect(oauthProfileWithStatus.oauthStatus).toBe('expired');
    expect(oauthProfileWithStatus.oauthExpiresAtMs).toBe(1_800_000_000_000);

    expect(() =>
      ModelSummaryProfileSchema.parse({
        id: 'prof-bad-oauth',
        name: 'Bad OAuth',
        providerId: 'prov-oauth',
        providerName: 'OAuth',
        model: 'gpt-5.4',
        authType: 'oauth',
        oauthStatus: 'revoked',
      }),
    ).toThrow();

    const summary = ModelSummaryResponseSchema.parse({
      ok: true,
      revision: '12',
      defaultRoute: {
        profileId: 'prof-gpt5',
        effort: 'medium',
        fallbacks: [],
      },
      botRoutes: {
        main: {
          profileId: 'prof-local',
          effort: 'low',
          fallbacks: [],
        },
      },
      profiles: [profile, defaultAuthProfile],
      canEditDefaultRoute: false,
    });
    expect(summary.revision).toBe('12');
    expect(summary.botRoutes.main?.profileId).toBe('prof-local');
    expect(summary.canEditDefaultRoute).toBe(false);
  });

  it('validates SetBotModelRouteSchema, SetBotModelRouteResponseSchema, and SetDefaultModelRouteSchema', () => {
    for (const effort of EffortLevelSchema.options) {
      expect(
        SetBotModelRouteSchema.parse({ profileId: 'prof-1', effort }).effort,
      ).toBe(effort);
    }

    const cleared = SetBotModelRouteSchema.parse({ profileId: null });
    expect(cleared.profileId).toBeNull();

    const withFallbacks = SetBotModelRouteSchema.parse({
      profileId: 'prof-1',
      effort: 'high',
      fallbacks: [{ profileId: 'prof-2', effort: 'medium', order: 0 }],
    });
    expect(withFallbacks.fallbacks).toHaveLength(1);

    expect(SetBotModelRouteSchema.parse({ profileId: 'prof-1', effort: 'none' }).effort).toBe('none');
    expect(SetBotModelRouteSchema.parse({ profileId: 'prof-1', effort: 'ultra' }).effort).toBe('ultra');
    expect(SetBotModelRouteSchema.parse({ profileId: 'prof-1', effort: 'persistent' }).effort).toBe('persistent');

    expect(() => SetBotModelRouteSchema.parse({ profileId: '' })).toThrow();
    expect(() =>
      SetBotModelRouteSchema.parse({ profileId: 'prof-1', effort: 'bogus-effort' }),
    ).toThrow();

    const immediateResp = SetBotModelRouteResponseSchema.parse({
      ok: true,
      agentId: 'bot-b',
      applied: 'immediate',
      wasBusy: false,
      route: { profileId: 'prof-1', effort: 'high', fallbacks: [] },
      revision: '13',
    });
    expect(immediateResp.applied).toBe('immediate');
    expect(immediateResp.wasBusy).toBe(false);

    const nextTurnResp = SetBotModelRouteResponseSchema.parse({
      ok: true,
      agentId: 'bot-a',
      applied: 'next_turn',
      wasBusy: true,
      route: null,
      revision: '14',
    });
    expect(nextTurnResp.applied).toBe('next_turn');
    expect(nextTurnResp.route).toBeNull();

    const defReq = SetDefaultModelRouteSchema.parse({
      profileId: null,
      effort: 'default',
    });
    expect(defReq.profileId).toBeNull();

    const defResp = SetDefaultModelRouteResponseSchema.parse({
      ok: true,
      defaultRoute: null,
      revision: '15',
    });
    expect(defResp.defaultRoute).toBeNull();
  });

  it('validates OAuthProviderCatalogItemSchema and strictly redacts secrets on OAuthAccountSummarySchema', () => {
    const catalogItem = OAuthProviderCatalogItemSchema.parse({
      oauthProviderId: 'openai-codex',
      displayName: 'OpenAI / ChatGPT (OAuth)',
      flowType: 'pkce',
      apiFormat: 'openai-responses',
      defaultBaseUrl: 'https://api.openai.com/v1',
      suggestedModels: ['gpt-5.4', 'gpt-5.2-codex', 'gpt-5-mini'],
    });
    expect(catalogItem.oauthProviderId).toBe('openai-codex');
    expect(catalogItem.supportsManualPaste).toBe(true);

    const account = OAuthAccountSummarySchema.parse({
      id: 'moauth_abc',
      providerId: 'prov-openai-oauth',
      oauthProviderId: 'openai-codex',
      accountLabel: 'dev@example.com',
      authMode: 'pkce',
      scopes: ['openid', 'offline_access'],
      status: 'connected',
      expiresAtMs: 1_900_000_000_000,
      lastError: null,
      createdAtMs: 1_800_000_000_000,
      updatedAtMs: 1_800_000_000_000,
    });
    expect(account.status).toBe('connected');

    for (const secretField of [
      'accessToken',
      'refreshToken',
      'clientSecret',
      'codeVerifier',
      'exchangeToken',
      'access_token_enc',
      'refresh_token_enc',
      'client_secret_enc',
    ]) {
      expect(() =>
        OAuthAccountSummarySchema.parse({
          ...account,
          [secretField]: 'super-secret-value',
        }),
      ).toThrow();
    }
  });

  it('includes model-config and host-settings in SseChannelSchema / SseEventTypeSchema and HostSseEnvelopeSchema', () => {
    expect(SseChannelSchema.options).toContain('model-config');
    expect(SseChannelSchema.options).toContain('host-settings');
    expect(SseEventTypeSchema.parse('model-config')).toBe('model-config');
    expect(SseEventTypeSchema.parse('host-settings')).toBe('host-settings');

    const modelConfigEvent = HostSseEnvelopeSchema.parse({
      channel: 'model-config',
      payload: {
        revision: '42',
        updatedAt: '2026-12-17T16:00:00.000Z',
        changedAgentId: 'bot-b',
      },
    });
    expect(modelConfigEvent.channel).toBe('model-config');

    const hostSettingsFieldsEvent = HostSseEnvelopeSchema.parse({
      channel: 'host-settings',
      payload: {
        fields: ['modelRouting', 'voiceConfig'],
      },
    });
    expect(hostSettingsFieldsEvent.channel).toBe('host-settings');

    expect(SseChannelSchema.options).toContain('activity-inbox');
    expect(SseEventTypeSchema.parse('activity-inbox')).toBe('activity-inbox');

    const activityCreated = HostSseEnvelopeSchema.parse({
      channel: 'activity-inbox',
      payload: {
        action: 'created',
        itemId: 'act-1',
        agentId: 'bot-a',
      },
    });
    expect(activityCreated.channel).toBe('activity-inbox');

    const activityReadAll = HostSseEnvelopeSchema.parse({
      channel: 'activity-inbox',
      payload: {
        action: 'read-all',
        agentId: null,
      },
    });
    expect(activityReadAll.channel).toBe('activity-inbox');

    expect(() =>
      HostSseEnvelopeSchema.parse({
        channel: 'activity-inbox',
        payload: {
          action: 'deleted',
        },
      }),
    ).toThrow();
  });
});
