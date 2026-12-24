import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCodexOAuthHeaders,
  classifyModelModality,
  CODEX_CLIENT_VERSION,
  extractChatGptAccountIdFromToken,
  extractChatGptPlanFromToken,
  parseCodexModelsPayload,
} from '../src/kernel/model-catalog.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { ADMIN_UI_PAGES_CAPABILITIES_JS } from '../src/server/admin-ui-pages-capabilities.js';
import {
  clearExternalServiceConfigCache,
  generateMediaImage,
  transcribeAudio,
} from '../src/server/external-services.js';

function makeFakeJwt(payload: Record<string, unknown>): string {
  const hdr = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${hdr}.${body}.sig`;
}

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r81-magpie-'));
}

describe('r81: OAuth live model sync, Magpie quota cards, multi-modal UI & media defaults', () => {
  const dirs: string[] = [];
  const servers: HostServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
    clearExternalServiceConfigCache();
  });

  async function bootServer(fetchImpl?: FetchLike) {
    const dataDir = makeTempDir();
    dirs.push(dataDir);
    const srv = createHostServer({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      forceDemoLlm: false,
      fetchImpl,
    });
    servers.push(srv);
    await srv.start(false);
    const url = srv.url;

    const setupRes = await fetch(`${url}/admin/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password-1234', displayName: 'Admin' }),
    });
    expect(setupRes.ok).toBe(true);
    const cookieHeader = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    return { srv, dataDir, url, cookieHeader, csrfHeaders: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookieHeader } };
  }

  it('1. classifies chat, image, stt, tts, realtime, embedding, and video models accurately', () => {
    expect(classifyModelModality('gpt-6.3-astra')).toBe('chat');
    expect(classifyModelModality('claude-sonnet-4-6')).toBe('chat');
    expect(classifyModelModality('gpt-image-1')).toBe('image');
    expect(classifyModelModality('dall-e-3')).toBe('image');
    expect(classifyModelModality('imagen-3.0-generate-002')).toBe('image');
    expect(classifyModelModality('black-forest-labs/FLUX.1-schnell')).toBe('image');
    expect(classifyModelModality('qwen-image-plus')).toBe('image');
    expect(classifyModelModality('whisper-1')).toBe('stt');
    expect(classifyModelModality('gpt-4o-transcribe')).toBe('stt');
    expect(classifyModelModality('codex-transcribe')).toBe('stt');
    expect(classifyModelModality('FunAudioLLM/SenseVoiceSmall')).toBe('stt');
    expect(classifyModelModality('gpt-4o-mini-tts')).toBe('tts');
    expect(classifyModelModality('tts-1-hd')).toBe('tts');
    expect(classifyModelModality('FunAudioLLM/CosyVoice2-0.5B')).toBe('tts');
    expect(classifyModelModality('gpt-4o-realtime-preview')).toBe('realtime');
    expect(classifyModelModality('text-embedding-3-large')).toBe('embedding');
    expect(classifyModelModality('BAAI/bge-m3')).toBe('embedding');
    expect(classifyModelModality('sora-2')).toBe('video');
  });

  it('2. extracts ChatGPT JWT account/plan metadata and parses Codex /models payload with built-in media', () => {
    const jwt = makeFakeJwt({
      email: 'alice@example.com',
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct_test_12345',
        chatgpt_plan_type: 'pro_100',
      },
    });
    expect(extractChatGptAccountIdFromToken(jwt)).toBe('acct_test_12345');
    expect(extractChatGptPlanFromToken(jwt)).toBe('Pro 100');

    const headers = buildCodexOAuthHeaders(jwt, null);
    expect(headers.originator).toBe('codex_cli_rs');
    expect(headers.version).toBe(CODEX_CLIENT_VERSION);
    expect(headers['chatgpt-account-id']).toBe('acct_test_12345');
    expect(headers['OpenAI-Beta']).toBeUndefined();

    const parsed = parseCodexModelsPayload({
      models: [
        { slug: 'codex-hidden-review', display_name: 'Hidden', visibility: 'hide', priority: 0 },
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT-6.2 Sol',
          priority: 2,
          context_window: 400_000,
          max_context_window: 1_000_000,
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
        },
        {
          slug: 'gpt-6.3-astra',
          display_name: 'GPT-6.3 Astra',
          priority: 1,
          context_window: 872_000,
        },
      ],
    });
    expect(parsed.some((m) => m.id === 'codex-hidden-review')).toBe(false);
    expect(parsed[0]?.id).toBe('gpt-6.3-astra');
    expect(parsed[1]?.id).toBe('gpt-6.2-sol');
    expect(parsed[1]?.contextWindowTokens).toBe(1_000_000);
    expect(parsed[1]?.efforts).toEqual(['low', 'high']);
    expect(parsed.some((m) => m.id === 'gpt-image-1' && m.modality === 'image')).toBe(true);
    expect(parsed.some((m) => m.id === 'codex-transcribe' && m.modality === 'stt')).toBe(true);
  });

  it('3. auto-syncs live ChatGPT models on OAuth completion, fetches wham/usage quotas, and persists policy', async () => {
    const jwt1 = makeFakeJwt({
      email: 'alice@example.com',
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct_alice',
        chatgpt_plan_type: 'pro_100',
      },
    });
    const capturedUrls: string[] = [];
    const capturedModelsHeaders: Record<string, string>[] = [];
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const mockFetch: FetchLike = async (input, init) => {
      const reqUrl = String(input);
      capturedUrls.push(reqUrl);
      const h = (init?.headers ?? {}) as Record<string, string>;

      if (reqUrl === 'https://auth.openai.com/oauth/token') {
        return new Response(
          JSON.stringify({
            access_token: jwt1,
            refresh_token: 'rt_alice_1',
            id_token: jwt1,
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (reqUrl.startsWith('https://chatgpt.com/backend-api/codex/models')) {
        capturedModelsHeaders.push(h);
        return new Response(
          JSON.stringify({
            models: [
              {
                slug: 'gpt-6.3-astra',
                display_name: 'GPT-6.3 Astra',
                priority: 1,
                context_window: 1_000_000,
                supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
              },
              {
                slug: 'gpt-6.2-sol',
                display_name: 'GPT-6.2 Sol',
                priority: 2,
                context_window: 400_000,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (reqUrl === 'https://chatgpt.com/backend-api/wham/usage') {
        const nowSec = Math.floor(Date.now() / 1000);
        return new Response(
          JSON.stringify({
            plan_type: 'pro_100',
            credits: { has_credits: true, unlimited: false, balance: '42.5' },
            rate_limit: {
              primary_window: {
                used_percent: 39,
                limit_window_seconds: 7 * 24 * 3600,
                reset_at: nowSec + 3 * 24 * 3600,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (reqUrl === 'https://chatgpt.com/backend-api/codex/responses') {
        const sse = [
          `data: ${JSON.stringify({
            type: 'response.output_item.done',
            item: { type: 'image_generation_call', result: fakePng.toString('base64') },
          })}`,
          'data: [DONE]',
        ].join('\n\n');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }

      if (reqUrl === 'https://chatgpt.com/backend-api/transcribe') {
        return new Response(JSON.stringify({ text: 'hello from codex dictation' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response('not found', { status: 404 });
    };

    const { dataDir, url, csrfHeaders, cookieHeader } = await bootServer(mockFetch);

    // 1. Start + Complete ChatGPT OAuth
    const startRes = await fetch(`${url}/admin/api/model/oauth/start`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ oauthProviderId: 'openai-codex', autoCreateProfiles: true }),
    });
    const started = (await startRes.json()) as { sessionId: string; state: string };

    const compRes = await fetch(`${url}/admin/api/model/oauth/complete`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ sessionId: started.sessionId, code: 'ok-code', state: started.state }),
    });
    expect(compRes.ok).toBe(true);
    const comp = (await compRes.json()) as {
      providerId: string;
      account: { id: string; planType?: string; chatgptAccountId?: string; isActive?: boolean };
      syncedModelsCount: number;
    };
    expect(comp.account.planType).toBe('Pro 100');
    expect(comp.account.chatgptAccountId).toBe('acct_alice');
    expect(comp.account.isActive).toBe(true);
    expect(comp.syncedModelsCount).toBeGreaterThanOrEqual(4); // 2 live chat + gpt-image-1 + codex-transcribe

    // Verify Codex /models query param & headers
    expect(capturedUrls.some((u) => u.includes(`client_version=${encodeURIComponent(CODEX_CLIENT_VERSION)}`))).toBe(true);
    expect(capturedModelsHeaders[0]?.['chatgpt-account-id']).toBe('acct_alice');
    expect(capturedModelsHeaders[0]?.originator).toBe('codex_cli_rs');

    // Verify live models replaced stale static fallback profiles
    const modelRes = await fetch(`${url}/admin/api/model`, { headers: { Cookie: cookieHeader } });
    const modelJson = (await modelRes.json()) as {
      config: { profiles: Array<{ providerId: string; model: string }> };
      syncedCatalogs: Record<string, { models: Array<{ id: string; modality: string }> }>;
    };
    const codexProfs = modelJson.config.profiles.filter((p) => p.providerId === comp.providerId).map((p) => p.model);
    expect(codexProfs).toContain('gpt-6.3-astra');
    expect(codexProfs).toContain('gpt-6.2-sol');
    expect(codexProfs).not.toContain('gpt-5.3-codex');
    expect(modelJson.syncedCatalogs[comp.providerId]?.models.some((m) => m.id === 'gpt-image-1' && m.modality === 'image')).toBe(true);

    // 2. Fetch Quota Card & verify pace calculation + policy switch update
    const quotaRes = await fetch(`${url}/admin/api/model/oauth/quotas?refresh=1`, {
      headers: { Cookie: cookieHeader },
    });
    expect(quotaRes.ok).toBe(true);
    const quotaJson = (await quotaRes.json()) as {
      cards: Array<{
        accountId: string;
        planType: string;
        creditsBalance: number;
        windows: Array<{ usedPercent: number; remainingPercent: number; paceDelta: number; forecast: string }>;
        history: Array<{ atMs: number; remainingPercent: number }>;
      }>;
    };
    const card = quotaJson.cards.find((c) => c.accountId === comp.account.id)!;
    expect(card.planType).toBe('Pro 100');
    expect(card.creditsBalance).toBe(42.5);
    expect(card.windows[0]?.usedPercent).toBe(39);
    expect(card.windows[0]?.remainingPercent).toBe(61);
    expect(typeof card.windows[0]?.paceDelta).toBe('number');
    expect(card.history.length).toBeGreaterThanOrEqual(1);

    const polRes = await fetch(`${url}/admin/api/model/oauth/accounts/${comp.account.id}/policy`, {
      method: 'PUT',
      headers: csrfHeaders,
      body: JSON.stringify({ useCredits: false, autoResetOnExhaust: true }),
    });
    expect(polRes.ok).toBe(true);
    const polJson = (await polRes.json()) as { account: { policy: Record<string, unknown> } };
    expect(polJson.account.policy.useCredits).toBe(false);
    expect(polJson.account.policy.autoResetOnExhaust).toBe(true);

    // 3. One-click apply GPT Image & Dictation STT defaults and execute them via OAuth!
    const imgDef = await fetch(`${url}/admin/api/model/providers/${comp.providerId}/apply-default`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ target: 'image', model: 'gpt-image-1', displayName: 'GPT Image' }),
    });
    expect(imgDef.ok).toBe(true);

    const sttDef = await fetch(`${url}/admin/api/model/providers/${comp.providerId}/apply-default`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ target: 'stt', model: 'codex-transcribe', displayName: 'Dictation' }),
    });
    expect(sttDef.ok).toBe(true);

    // Test generateMediaImage + transcribeAudio end-to-end with OAuth resolver
    clearExternalServiceConfigCache();
    const imgOut = await generateMediaImage(dataDir, {
      prompt: 'draw a blue cat',
      fetchImpl: mockFetch,
    });
    expect(imgOut).not.toBeNull();
    expect(imgOut?.mimeType).toBe('image/png');
    expect(imgOut?.buffer.equals(fakePng)).toBe(true);

    const sttOut = await transcribeAudio(dataDir, {
      audio: Buffer.from('fake-wav-bytes'),
      mimeType: 'audio/wav',
      fetchImpl: mockFetch,
    });
    expect(sttOut?.text).toBe('hello from codex dictation');
  });

  it('4. supports multi-account pooling, export, Codex auth.json import, activate & sibling promotion', async () => {
    const jwtBob = makeFakeJwt({
      email: 'bob@example.com',
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct_bob',
        chatgpt_plan_type: 'plus',
      },
    });
    const jwtCarol = makeFakeJwt({
      email: 'carol@example.com',
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct_carol',
        chatgpt_plan_type: 'pro',
      },
    });

    const { url, cookieHeader, csrfHeaders } = await bootServer(async () => new Response('[]', { status: 404 }));

    // Import Bob via Codex auth.json format
    const imp1 = await fetch(`${url}/admin/api/model/oauth/accounts/import`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        tokens: {
          access_token: jwtBob,
          refresh_token: 'rt_bob',
          id_token: jwtBob,
          account_id: 'acct_bob',
        },
      }),
    });
    expect(imp1.ok).toBe(true);
    const bob = (await imp1.json()) as { account: { id: string; accountLabel: string; planType?: string }; providerId: string };
    expect(bob.account.accountLabel).toBe('bob@example.com');
    expect(bob.account.planType).toBe('Plus');

    // Import Carol as second account under same provider
    const imp2 = await fetch(`${url}/admin/api/model/oauth/accounts/import`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        format: 'rokbot-oauth-account-v1',
        oauthProviderId: 'openai-codex',
        providerId: bob.providerId,
        accessToken: jwtCarol,
        refreshToken: 'rt_carol',
        accountLabel: 'carol@example.com',
        planType: 'Pro',
      }),
    });
    expect(imp2.ok).toBe(true);
    const carol = (await imp2.json()) as { account: { id: string } };

    // Export Carol
    const expRes = await fetch(`${url}/admin/api/model/oauth/accounts/${carol.account.id}/export`, {
      headers: { Cookie: cookieHeader },
    });
    expect(expRes.ok).toBe(true);
    const exported = (await expRes.json()) as { format: string; accountLabel: string; accessToken: string };
    expect(exported.format).toBe('rokbot-oauth-account-v1');
    expect(exported.accountLabel).toBe('carol@example.com');
    expect(exported.accessToken).toBe(jwtCarol);

    // Switch active back to Bob
    const actRes = await fetch(`${url}/admin/api/model/oauth/accounts/${bob.account.id}/activate`, {
      method: 'POST',
      headers: csrfHeaders,
    });
    expect(actRes.ok).toBe(true);

    // Delete Bob -> Carol is automatically promoted to active sibling!
    const delRes = await fetch(`${url}/admin/api/model/oauth/accounts/${bob.account.id}`, {
      method: 'DELETE',
      headers: csrfHeaders,
    });
    expect(delRes.ok).toBe(true);

    const accListRes = await fetch(`${url}/admin/api/model/oauth/accounts`, {
      headers: { Cookie: cookieHeader },
    });
    const accList = (await accListRes.json()) as { accounts: Array<{ id: string; isActive?: boolean }> };
    expect(accList.accounts).toHaveLength(1);
    expect(accList.accounts[0]?.id).toBe(carol.account.id);
    expect(accList.accounts[0]?.isActive).toBe(true);
  });

  it('5. ADMIN_UI_PAGES_CAPABILITIES_JS parses with zero syntax errors and renders Magpie quota & multi-modal hooks', async () => {
    // Validate injected client script parses cleanly
    expect(() => new Function(ADMIN_UI_PAGES_CAPABILITIES_JS)).not.toThrow();

    const { url } = await bootServer();
    const html = await (await fetch(`${url}/admin/`)).text();
    expect(html).toContain('magpie-quota-card');
    expect(html).toContain('mq-chart-svg');
    expect(html).toContain('data-apply-default');
    expect(html).toContain('data-oauth-policy');
    expect(html).toContain('data-oauth-activate');
    expect(html).toContain('oauthImportGlobalBtn');
    // Preserved legacy hooks
    expect(html).toContain('oauthOnboardingPanel');
    expect(html).toContain('oauthRefreshAllBtn');
    expect(html).toContain('/model/oauth/refresh-all');
  });
});
