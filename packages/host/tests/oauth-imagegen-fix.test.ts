import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  builtinMediaModelsForProvider,
  classifyModelModality,
  inferModelDisplayName,
  parseCodexModelsPayload,
} from '../src/kernel/model-catalog.js';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  clearExternalServiceConfigCache,
  generateMediaImageDirect,
  generateMediaImageWithResult,
  readMediaConfig,
} from '../src/server/external-services.js';
import { resolveImageProviderEntry } from '../src/server/media-provider-registry.js';

function makeFakeJwt(payload: Record<string, unknown>): string {
  const hdr = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${hdr}.${body}.sig`;
}

describe('OAuth image generation & GPT Image 2 catalog fixes', () => {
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
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-oauth-img-'));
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

    const setupRes = await fetch(`${srv.url}/admin/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password-1234', displayName: 'Admin' }),
    });
    expect(setupRes.ok).toBe(true);
    const cookieHeader = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const csrfHeaders = {
      'Content-Type': 'application/json',
      'x-rokbot-csrf': '1',
      Cookie: cookieHeader,
    };
    return { srv, dataDir, cookieHeader, csrfHeaders };
  }

  it('includes gpt-image-2 alongside gpt-image-1 in ChatGPT OAuth catalog and avoids demo->openai fabrication', () => {
    expect(classifyModelModality('gpt-image-2')).toBe('image');
    expect(classifyModelModality('codex/gpt-image-2')).toBe('image');
    expect(inferModelDisplayName('gpt-image-2')).toBe('GPT Image 2');
    expect(inferModelDisplayName('gpt-image-1')).toBe('GPT Image');

    const builtins = builtinMediaModelsForProvider({ oauthProviderId: 'openai-codex' });
    expect(builtins.some((m) => m.id === 'gpt-image-2' && m.displayName === 'GPT Image 2' && m.modality === 'image')).toBe(true);
    expect(builtins.some((m) => m.id === 'gpt-image-1' && m.modality === 'image')).toBe(true);

    const parsed = parseCodexModelsPayload({
      models: [{ slug: 'gpt-5.4', display_name: 'GPT-5.4', priority: 1 }],
    });
    expect(parsed.filter((m) => m.modality === 'image').map((m) => m.id)).toEqual([
      'gpt-image-2',
      'gpt-image-1',
    ]);

    // Unconfigured demo must NOT resolve to https://api.openai.com/v1 / admin-image-default
    const demoResolved = resolveImageProviderEntry({ provider: 'demo', model: 'gpt-image-1' });
    expect(demoResolved.providerKind).toBe('demo');
    expect(demoResolved.baseUrl).toBe('');
  });

  it('preserves media.json defaults when imageGen is demo, cleans stale admin-image-default, and binds gpt-image-2 via OAuth', async () => {
    const jwt1 = makeFakeJwt({
      email: 'img1@example.com',
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_img_1', chatgpt_plan_type: 'pro' },
    });
    const jwt2 = makeFakeJwt({
      email: 'img2@example.com',
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct_img_2', chatgpt_plan_type: 'plus' },
    });
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
    const capturedRequests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://chatgpt.com/backend-api/codex/models')) {
        return new Response(
          JSON.stringify({
            models: [{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', priority: 1, context_window: 1_000_000 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://chatgpt.com/backend-api/codex/responses') {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedRequests.push({ url, headers, body });

        const sse = [
          `data: ${JSON.stringify({
            type: 'response.output_item.done',
            item: { type: 'image_generation_call', result: fakePng.toString('base64') },
          })}`,
          `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}`,
          'data: [DONE]',
        ].join('\n\n');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response('not found', { status: 404 });
    };

    const { srv, dataDir, csrfHeaders, cookieHeader } = await bootServer(mockFetch);

    // Seed media.json with custom img-codex-gpt-image-2 AND stale keyless admin-image-default
    fs.writeFileSync(
      path.join(dataDir, 'media.json'),
      JSON.stringify({
        version: 1,
        providers: [
          { id: 'admin-image-default', name: 'openai', adapter: 'openai-images', baseUrl: 'https://api.openai.com/v1', enabled: true },
          { id: 'codex-relay', name: 'Codex Relay', adapter: 'openai-images', baseUrl: 'https://relay.example/v1', apiKey: 'sk-relay', enabled: true },
        ],
        models: [
          { id: 'admin-img:admin-image-default:gpt-image-1', providerId: 'admin-image-default', model: 'gpt-image-1', kind: 'image', enabled: true },
          { id: 'img-codex-gpt-image-2', providerId: 'codex-relay', model: 'codex/gpt-image-2', kind: 'image', enabled: true },
        ],
        defaults: { image: 'img-codex-gpt-image-2' },
      }),
      'utf8',
    );

    // Saving another section normalizes media_config.imageGen = { provider: 'demo' } — must NOT overwrite defaults.image!
    const putWs = await fetch(`${srv.url}/admin/api/media-config`, {
      method: 'PUT',
      headers: csrfHeaders,
      body: JSON.stringify({ webSearch: { enabled: true, provider: 'duckduckgo', maxResults: 5 } }),
    });
    expect(putWs.ok).toBe(true);
    clearExternalServiceConfigCache();

    const readAfterDemo = readMediaConfig(dataDir);
    expect(readAfterDemo?.defaults?.image).toBe('img-codex-gpt-image-2');
    expect(readAfterDemo?.providers?.some((p) => p.id === 'admin-image-default')).toBe(false);

    // Import two ChatGPT OAuth accounts
    const imp1 = await fetch(`${srv.url}/admin/api/model/oauth/accounts/import`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        format: 'rokbot-oauth-account-v1',
        oauthProviderId: 'openai-codex',
        accessToken: jwt1,
        refreshToken: 'rt1',
        accountLabel: 'img1@example.com',
      }),
    });
    expect(imp1.ok).toBe(true);
    const acc1 = (await imp1.json()) as { providerId: string; account: { id: string } };

    const imp2 = await fetch(`${srv.url}/admin/api/model/oauth/accounts/import`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({
        format: 'rokbot-oauth-account-v1',
        oauthProviderId: 'openai-codex',
        providerId: acc1.providerId,
        accessToken: jwt2,
        refreshToken: 'rt2',
        accountLabel: 'img2@example.com',
      }),
    });
    expect(imp2.ok).toBe(true);
    const acc2 = (await imp2.json()) as { account: { id: string } };

    // Restrict enabledMediaModels.image to gpt-image-1 first to verify apply-default unlocks gpt-image-2
    const modelRes0 = (await (await fetch(`${srv.url}/admin/api/model`, { headers: { Cookie: cookieHeader } })).json()) as {
      config: { providers: Array<Record<string, unknown>> };
      syncedCatalogs: Record<string, { models: Array<{ id: string; modality: string }> }>;
    };
    expect(modelRes0.syncedCatalogs[acc1.providerId]?.models.some((m) => m.id === 'gpt-image-2' && m.modality === 'image')).toBe(true);

    await fetch(`${srv.url}/admin/api/model`, {
      method: 'PUT',
      headers: csrfHeaders,
      body: JSON.stringify({
        ...modelRes0.config,
        providers: modelRes0.config.providers.map((p) =>
          p.id === acc1.providerId ? { ...p, enabledMediaModels: { image: ['gpt-image-1'] } } : p,
        ),
      }),
    });

    // Apply gpt-image-2 as default image model
    const applyRes = await fetch(`${srv.url}/admin/api/model/providers/${acc1.providerId}/apply-default`, {
      method: 'POST',
      headers: csrfHeaders,
      body: JSON.stringify({ target: 'image', model: 'gpt-image-2', displayName: 'GPT Image 2' }),
    });
    expect(applyRes.ok).toBe(true);
    const applyJson = (await applyRes.json()) as {
      mediaConfig: { imageGen: { provider: string; providerId: string; oauthAccountId: string; model: string; endpoint: string } };
    };
    expect(applyJson.mediaConfig.imageGen.provider).toBe('openai-codex');
    expect(applyJson.mediaConfig.imageGen.providerId).toBe(acc1.providerId);
    expect(applyJson.mediaConfig.imageGen.oauthAccountId).toBe(acc2.account.id);
    expect(applyJson.mediaConfig.imageGen.model).toBe('gpt-image-2');
    expect(applyJson.mediaConfig.imageGen.endpoint).toBe('https://chatgpt.com/backend-api/codex/responses');

    // enabledMediaModels.image now includes gpt-image-2
    const modelRes1 = (await (await fetch(`${srv.url}/admin/api/model`, { headers: { Cookie: cookieHeader } })).json()) as {
      config: { providers: Array<{ id: string; enabledMediaModels?: Record<string, string[]> }> };
    };
    const codexProv1 = modelRes1.config.providers.find((p) => p.id === acc1.providerId);
    expect(codexProv1?.enabledMediaModels?.image).toContain('gpt-image-2');

    // media.json cleaned stale admin-image-default and updated defaults.image
    const diskMedia = JSON.parse(fs.readFileSync(path.join(dataDir, 'media.json'), 'utf8')) as {
      providers: Array<{ id: string }>;
      defaults: { image: string };
    };
    expect(diskMedia.providers.some((p) => p.id === 'admin-image-default')).toBe(false);
    expect(diskMedia.defaults.image).toBe(`admin-img:${acc1.providerId}:gpt-image-2`);

    // Activating acc1 updates media_config.imageGen.oauthAccountId live & on disk
    const actRes = await fetch(`${srv.url}/admin/api/model/oauth/accounts/${acc1.account.id}/activate`, {
      method: 'POST',
      headers: csrfHeaders,
    });
    expect(actRes.ok).toBe(true);
    const mcAfterAct = (await (await fetch(`${srv.url}/admin/api/media-config`, { headers: { Cookie: cookieHeader } })).json()) as {
      config: { imageGen: { oauthAccountId: string } };
    };
    expect(mcAfterAct.config.imageGen.oauthAccountId).toBe(acc1.account.id);

    // Execute GenerateImage tool end-to-end
    const adminUser = srv.db.getFirstAdminUser()!;
    srv.kernel.tools.setHooks({ fetchImpl: mockFetch });
    const toolRes = await srv.kernel.tools.execute('main', adminUser.id, 'GenerateImage', {
      prompt: 'a cute robotic shiba',
      size: '1024x1024',
    });
    expect(toolRes.isError).toBeFalsy();
    expect((toolRes.output as { ok: boolean; source: string }).ok).toBe(true);
    expect((toolRes.output as { source: string }).source).toBe('media:gpt-image-2');

    // Verify request payload used live synced Codex driver model and passed gpt-image-2 in image_generation tool
    expect(capturedRequests.length).toBe(1);
    const req0 = capturedRequests[0]!;
    expect(req0.headers.originator).toBe('codex_cli_rs');
    expect(req0.headers['chatgpt-account-id']).toBe('acct_img_1');
    expect(req0.headers['x-client-request-id']).toBeTruthy();
    expect(req0.headers['session-id']).toBeTruthy();
    expect(req0.body.model).toBe('gpt-6.3-astra');
    expect(req0.body.tools).toEqual([{ type: 'image_generation', model: 'gpt-image-2', size: '1024x1024' }]);
  });

  it('chatgpt-codex-images stops SSE read on response.completed without waiting for EOF, adapts 400 tools.model, and refreshes 401', async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    let refreshCount = 0;
    const seenPayloads: Array<Record<string, unknown>> = [];
    let callIdx = 0;

    const mockFetch: FetchLike = async (_input, init) => {
      callIdx += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenPayloads.push(body);
      const auth = new Headers(init?.headers).get('authorization');

      if (callIdx === 1) {
        return new Response('Unauthorized', { status: 401 });
      }
      if (callIdx === 2) {
        expect(auth).toBe('Bearer fresh-token');
        return new Response(
          JSON.stringify({ error: { message: "Unknown parameter: 'tools[0].model'" } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // Open stream that emits response.completed and intentionally NEVER closes (tests no hang!)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(
            enc.encode(
              `data: ${JSON.stringify({
                type: 'response.output_item.done',
                item: { type: 'image_generation_call', result: fakePng.toString('base64') },
              })}\n\n`,
            ),
          );
          controller.enqueue(
            enc.encode(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`),
          );
          // intentionally do not call controller.close()
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };

    const res = await generateMediaImageDirect({
      provider: {
        id: 'prov-oauth-openai-codex',
        adapter: 'chatgpt-codex-images',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        oauthAccountId: 'acct-1',
      },
      model: 'gpt-image-2',
      prompt: 'neon city',
      timeoutMs: 10_000,
      fetchImpl: mockFetch,
      resolveOAuthToken: async (_id, opts) => {
        if (opts?.forceRefresh) {
          refreshCount += 1;
          return { token: 'fresh-token', oauthProviderId: 'openai-codex', chatgptAccountId: 'acct_x' };
        }
        return { token: 'stale-token', oauthProviderId: 'openai-codex', chatgptAccountId: 'acct_x' };
      },
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.model).toBe('gpt-image-2');
      expect(res.buffer.equals(fakePng)).toBe(true);
    }
    expect(refreshCount).toBe(1);
    expect(seenPayloads.length).toBe(3);
    expect((seenPayloads[1]!.tools as Array<Record<string, unknown>>)[0]?.model).toBe('gpt-image-2');
    expect((seenPayloads[2]!.tools as Array<Record<string, unknown>>)[0]?.model).toBeUndefined();
  });

  it('generateMediaImageWithResult respects caller AbortSignal cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-abort-img-'));
    dirs.push(tmpDir);
    fs.writeFileSync(
      path.join(tmpDir, 'media.json'),
      JSON.stringify({
        providers: [{ id: 'p1', adapter: 'chatgpt-codex-images', baseUrl: 'https://chatgpt.com/backend-api/codex', apiKey: 'tok', enabled: true }],
        models: [{ id: 'm1', providerId: 'p1', kind: 'image', model: 'gpt-image-2', enabled: true }],
        defaults: { image: 'm1' },
      }),
    );

    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('caller cancelled')), 30);
    const res = await generateMediaImageWithResult(tmpDir, {
      prompt: 'test abort',
      signal: ac.signal,
      fetchImpl: async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.configured).toBe(true);
    }
  });

  it('ADMIN_HTML compiles cleanly and includes media UI picker & state sync fixes', () => {
    expect(ADMIN_HTML).toContain('hasUnifiedSel');
    expect(ADMIN_HTML).toContain("p.baseUrl !== 'demo://local'");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(ADMIN_HTML);
    expect(scriptMatch).toBeTruthy();
    expect(() => new vm.Script(scriptMatch![1]!)).not.toThrow();
  });
});
