import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAnthropicProvider,
  createOpenAiChatProvider,
  createOpenAiResponsesProvider,
  ProviderError,
  type FetchLike,
  type StreamEvent,
} from '../src/kernel/providers/index.js';
import {
  createGoogleDecisionProvider,
  createOpenAiDecisionProvider,
  createOpenAiModerationProvider,
  createRerankDecisionProvider,
  createSystemOneDecisionProvider,
  type DedicatedDecisionProviderKind,
} from '../src/kernel/providers/decision.js';
import {
  exchangeCursorApiKey,
  fetchCursorModels,
} from '../src/kernel/providers/cursor-adapter.js';
import { driveSseStream, type StreamDecoder } from '../src/kernel/providers/sse-lines.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeChunkedOversizedResponse(
  status: number,
  chunkByteSize: number,
  totalChunks: number,
  onCancel?: () => void,
): { response: Response; getReadCount: () => number } {
  let reads = 0;
  const chunk = new Uint8Array(chunkByteSize).fill(0x78); // 'x'
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (reads >= totalChunks) {
        controller.close();
        return;
      }
      reads += 1;
      controller.enqueue(chunk);
    },
    cancel() {
      onCancel?.();
    },
  });
  return {
    response: new Response(stream, {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
    getReadCount: () => reads,
  };
}

async function collectStream(iter: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

function makeDecisionProviderByKind(
  kind: DedicatedDecisionProviderKind,
  opts: { baseUrl?: string; endpointUrl?: string; apiKey?: string },
  fetchImpl: FetchLike,
) {
  const baseCfg = {
    id: `prov-${kind}`,
    model:
      kind === 'google-decision'
        ? 'gemini-decision-1'
        : kind === 'openai-decision'
          ? 'gpt-6-luna'
          : kind === 'systemone-decision'
            ? 'microsoft-decision-1'
            : kind === 'openai-moderation'
              ? 'omni-moderation-latest'
              : 'rerank-v3.5',
    baseUrl: opts.baseUrl ?? 'https://api.example.com/v1',
    ...(opts.endpointUrl !== undefined ? { endpointUrl: opts.endpointUrl } : {}),
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
  };
  switch (kind) {
    case 'google-decision':
      return createGoogleDecisionProvider(baseCfg, fetchImpl);
    case 'openai-decision':
      return createOpenAiDecisionProvider(baseCfg, fetchImpl);
    case 'systemone-decision':
      return createSystemOneDecisionProvider(baseCfg, fetchImpl);
    case 'openai-moderation':
      return createOpenAiModerationProvider(baseCfg, fetchImpl);
    case 'rerank':
      return createRerankDecisionProvider(baseCfg, fetchImpl);
  }
}

const ALL_DECISION_KINDS: DedicatedDecisionProviderKind[] = [
  'google-decision',
  'openai-decision',
  'systemone-decision',
  'openai-moderation',
  'rerank',
];

describe('Providers security & bounded-read hardening (w16)', () => {
  describe('1. decision.ts bounded reads, key redaction, SSRF & redirect protection', () => {
    it('bounds >64 KiB error bodies and >4 MiB JSON responses across all 5 decision providers', async () => {
      for (const kind of ALL_DECISION_KINDS) {
        // Error body > 64 KiB: stream must be cancelled early without reading all chunks
        let errCancelled = false;
        const errStream = makeChunkedOversizedResponse(500, 32 * 1024, 100, () => {
          errCancelled = true;
        });
        const errProv = makeDecisionProviderByKind(
          kind,
          { apiKey: 'sk-decision-secret-123456' },
          async () => errStream.response,
        );
        await expect(
          errProv.decide({ input: 'test', candidates: ['ALLOW', 'BLOCK'] }),
        ).rejects.toSatisfy((e: unknown) => e instanceof ProviderError && e.status === 500);
        expect(errCancelled).toBe(true);
        expect(errStream.getReadCount()).toBeLessThan(10);

        // 200 OK JSON body > 4 MiB: stream must be cancelled early and reject with ProviderError
        let okCancelled = false;
        const okStream = makeChunkedOversizedResponse(200, 512 * 1024, 40, () => {
          okCancelled = true;
        });
        const okProv = makeDecisionProviderByKind(
          kind,
          { apiKey: 'sk-decision-secret-123456' },
          async () => okStream.response,
        );
        await expect(
          okProv.decide({ input: 'test', candidates: ['ALLOW', 'BLOCK'] }),
        ).rejects.toSatisfy(
          (e: unknown) => e instanceof ProviderError && /exceeds maximum size/i.test(e.message),
        );
        expect(okCancelled).toBe(true);
        expect(okStream.getReadCount()).toBeLessThan(15);
      }
    });

    it('redacts cfg.apiKey from HTTP error bodies and thrown fetch errors across all 5 decision providers', async () => {
      const secretKey = 'sk-secret-decision-key-999999';
      for (const kind of ALL_DECISION_KINDS) {
        const httpErrProv = makeDecisionProviderByKind(
          kind,
          { apiKey: secretKey },
          async () =>
            new Response(`upstream rejected bearer ${secretKey} at gateway`, { status: 401 }),
        );
        let caughtHttp: unknown;
        try {
          await httpErrProv.decide({ input: 'test', candidates: ['ALLOW', 'BLOCK'] });
        } catch (err) {
          caughtHttp = err;
        }
        expect(caughtHttp).toBeInstanceOf(ProviderError);
        expect((caughtHttp as Error).message).toContain('[redacted]');
        expect((caughtHttp as Error).message).not.toContain(secretKey);

        const netErrProv = makeDecisionProviderByKind(
          kind,
          { apiKey: secretKey },
          async () => {
            throw new Error(`connect failed using ${secretKey}`);
          },
        );
        let caughtNet: unknown;
        try {
          await netErrProv.decide({ input: 'test', candidates: ['ALLOW', 'BLOCK'] });
        } catch (err) {
          caughtNet = err;
        }
        expect(caughtNet).toBeInstanceOf(Error);
        expect((caughtNet as Error).message).toContain('[redacted]');
        expect((caughtNet as Error).message).not.toContain(secretKey);
      }
    });

    it('blocks SSRF baseUrl and endpointUrl targets while permitting loopback and rejecting 3xx redirects', async () => {
      const fetchSpy = vi.fn<FetchLike>(async () => new Response('{}', { status: 200 }));
      const ssrfUrls = [
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.1/v1',
        'http://192.168.1.10/v1',
        'http://metadata.google.internal/v1',
        'file:///etc/passwd',
      ];

      for (const kind of ALL_DECISION_KINDS) {
        for (const bad of ssrfUrls) {
          const p1 = makeDecisionProviderByKind(kind, { baseUrl: bad, apiKey: 'k' }, fetchSpy);
          await expect(p1.decide({ input: 'hi', candidates: ['ALLOW', 'BLOCK'] })).rejects.toThrow(
            /SSRF blocked|Unsupported URL protocol/i,
          );

          const p2 = makeDecisionProviderByKind(
            kind,
            { baseUrl: 'https://api.example.com/v1', endpointUrl: bad, apiKey: 'k' },
            fetchSpy,
          );
          await expect(p2.decide({ input: 'hi', candidates: ['ALLOW', 'BLOCK'] })).rejects.toThrow(
            /SSRF blocked|Unsupported URL protocol/i,
          );
        }
      }
      expect(fetchSpy).not.toHaveBeenCalled();

      // Loopback endpoint is permitted and fetchFn receives redirect: 'error'
      const seenInits: RequestInit[] = [];
      const loopProv = createRerankDecisionProvider(
        {
          id: 'local-rerank',
          model: 'rerank-v3.5',
          baseUrl: 'http://127.0.0.1:8000/v1',
          apiKey: 'sk-local-1234',
        },
        async (_url, init) => {
          seenInits.push(init);
          return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      );
      const localRes = await loopProv.decide({ input: 'q', candidates: ['ALLOW', 'BLOCK'] });
      expect(localRes.label).toBe('ALLOW');
      expect(seenInits[0]?.redirect).toBe('error');

      // 3xx returned by a mock fetchImpl ignoring redirect: 'error' is rejected cleanly
      for (const kind of ALL_DECISION_KINDS) {
        let redirCancelled = false;
        const redirResp = new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              redirCancelled = true;
            },
          }),
          { status: 302, headers: { Location: 'http://169.254.169.254/latest' } },
        );
        const redirProv = makeDecisionProviderByKind(
          kind,
          { apiKey: 'sk-redir-secret-12345' },
          async () => redirResp,
        );
        await expect(
          redirProv.decide({ input: 'hi', candidates: ['ALLOW', 'BLOCK'] }),
        ).rejects.toSatisfy(
          (e: unknown) =>
            e instanceof ProviderError &&
            e.status === 302 &&
            e.retryable === false &&
            /unexpected redirect/i.test(e.message),
        );
        expect(redirCancelled).toBe(true);
      }
    });
  });

  describe('2. cursor-adapter.ts bounded reads, redaction & redirect protection', () => {
    it('bounds response/error reads, redacts tokens/keys, passes redirect: error, and rejects 3xx', async () => {
      const accessToken = 'eyJ_cursor_access_secret_token_987654321';
      const apiKey = 'key_cursor_secret_api_key_987654321';

      // 1) cursorUnaryPost (via fetchCursorModels) passes redirect: 'error' and redacts accessToken on error
      const observedUnaryInits: RequestInit[] = [];
      await expect(
        fetchCursorModels(accessToken, {
          fetchImpl: async (_url, init) => {
            observedUnaryInits.push(init);
            return new Response(`invalid token ${accessToken}`, { status: 401 });
          },
        }),
      ).rejects.toSatisfy((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        return msg.includes('[redacted]') && !msg.includes(accessToken);
      });
      expect(observedUnaryInits.every((i) => i.redirect === 'error')).toBe(true);

      // 2) cursorUnaryPost rejects 3xx redirect
      await expect(
        fetchCursorModels(accessToken, {
          fetchImpl: async () => new Response('', { status: 307, headers: { Location: 'http://127.0.0.1/x' } }),
        }),
      ).rejects.toThrow(/unexpected redirect/i);

      // 3) cursorUnaryPost bounds >4 MiB 200 OK payload without buffering whole stream
      let unaryCancelled = false;
      await expect(
        fetchCursorModels(accessToken, {
          fetchImpl: async () => {
            const { response } = makeChunkedOversizedResponse(200, 512 * 1024, 40, () => {
              unaryCancelled = true;
            });
            return response;
          },
        }),
      ).rejects.toThrow(/exceeds maximum size/i);
      expect(unaryCancelled).toBe(true);

      // 4) exchangeCursorApiKey passes redirect: 'error', rejects 3xx, bounds >64 KiB error body, and redacts apiKey
      const exchangeInits: RequestInit[] = [];
      await expect(
        exchangeCursorApiKey(apiKey, async (_url, init) => {
          exchangeInits.push(init);
          return new Response('', { status: 302, headers: { Location: 'https://evil.example/' } });
        }),
      ).rejects.toThrow(/unexpected redirect/i);
      expect(exchangeInits[0]?.redirect).toBe('error');

      let exErrCancelled = false;
      const exErr = makeChunkedOversizedResponse(500, 32 * 1024, 100, () => {
        exErrCancelled = true;
      });
      await expect(exchangeCursorApiKey(apiKey, async () => exErr.response)).rejects.toThrow(
        /Cursor API key exchange failed \(500\)/,
      );
      expect(exErrCancelled).toBe(true);
      expect(exErr.getReadCount()).toBeLessThan(10);

      await expect(
        exchangeCursorApiKey(apiKey, async () => new Response(`bad key: ${apiKey}`, { status: 403 })),
      ).rejects.toSatisfy((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        return msg.includes('[redacted]') && !msg.includes(apiKey);
      });

      // Missing accessToken on 200 OK also redacts apiKey
      await expect(
        exchangeCursorApiKey(apiKey, async () => new Response(JSON.stringify({ note: `echo ${apiKey}` }), { status: 200 })),
      ).rejects.toSatisfy((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        return msg.includes('[redacted]') && !msg.includes(apiKey);
      });

      // Valid exchange still works cleanly with custom mock fetchImpl
      const jwtPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
      const okEx = await exchangeCursorApiKey(
        apiKey,
        async () =>
          new Response(JSON.stringify({ accessToken: `hdr.${jwtPayload}.sig` }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      );
      expect(okEx.accessToken).toBe(`hdr.${jwtPayload}.sig`);
      expect(okEx.expiresAtMs).toBeGreaterThan(Date.now());
    });
  });

  describe('3. SSE decoders redactApiKey on in-stream errors and sse-lines rejects 3xx redirects', () => {
    it('redacts cfg.apiKey on in-stream error chunks across OpenAI Chat, Anthropic, and OpenAI Responses', async () => {
      const secretKey = 'sk-stream-secret-key-abcdef';

      // OpenAI Chat
      const oaChat = createOpenAiChatProvider(
        { id: 'oa', name: 'OA', apiFormat: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: secretKey },
        async () =>
          new Response(
            `data: ${JSON.stringify({ error: { message: `Invalid auth key ${secretKey}` } })}\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      );
      await expect(
        collectStream(oaChat.stream({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] })),
      ).rejects.toSatisfy((e: unknown) => {
        return (
          e instanceof ProviderError &&
          e.message.includes('[redacted]') &&
          !e.message.includes(secretKey)
        );
      });

      // Anthropic
      const anthropic = createAnthropicProvider(
        { id: 'ant', name: 'Anthropic', apiFormat: 'anthropic', baseUrl: 'https://api.example.com', apiKey: secretKey },
        async () =>
          new Response(
            `event: error\ndata: ${JSON.stringify({
              type: 'error',
              error: { type: 'authentication_error', message: `Bad x-api-key ${secretKey}` },
            })}\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      );
      await expect(
        collectStream(anthropic.stream({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] })),
      ).rejects.toSatisfy((e: unknown) => {
        return (
          e instanceof ProviderError &&
          e.retryable === false &&
          e.message.includes('[redacted]') &&
          !e.message.includes(secretKey)
        );
      });

      // OpenAI Responses (`response.failed` and `error`)
      for (const evt of ['response.failed', 'error'] as const) {
        const oaResp = createOpenAiResponsesProvider(
          {
            id: 'resp',
            name: 'Responses',
            apiFormat: 'openai-responses',
            baseUrl: 'https://api.example.com/v1',
            apiKey: secretKey,
          },
          async () =>
            new Response(
              evt === 'response.failed'
                ? `event: response.failed\ndata: ${JSON.stringify({
                    type: 'response.failed',
                    response: { error: { message: `Rejected token ${secretKey}` } },
                  })}\n\n`
                : `event: error\ndata: ${JSON.stringify({
                    type: 'error',
                    error: { message: `Stream error with ${secretKey}` },
                  })}\n\n`,
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            ),
        );
        await expect(
          collectStream(oaResp.stream({ model: 'o3', messages: [{ role: 'user', content: 'hi' }] })),
        ).rejects.toSatisfy((e: unknown) => {
          return (
            e instanceof ProviderError &&
            e.message.includes('[redacted]') &&
            !e.message.includes(secretKey)
          );
        });
      }
    });

    it('driveSseStream passes redirect: error and rejects 3xx responses (mock and real HTTP)', async () => {
      const noopDecoder: StreamDecoder = {
        push: () => [],
        finished: true,
        finish: () => ({ events: [], stopReason: 'stop' }),
      };

      // Mock fetchImpl ignoring redirect: 'error'
      let mockCancelled = false;
      const seenInit: RequestInit[] = [];
      await expect(
        collectStream(
          driveSseStream(
            {
              providerId: 'prov-redir',
              url: 'https://api.example.com/v1/chat/completions',
              headers: {},
              payload: {},
              fetchImpl: async (_url, init) => {
                seenInit.push(init);
                return new Response(
                  new ReadableStream<Uint8Array>({
                    cancel() {
                      mockCancelled = true;
                    },
                  }),
                  { status: 302, headers: { Location: 'http://169.254.169.254/' } },
                );
              },
            },
            noopDecoder,
          ),
        ),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof ProviderError &&
          e.status === 302 &&
          e.retryable === false &&
          /unexpected redirect/i.test(e.message),
      );
      expect(seenInit[0]?.redirect).toBe('error');
      expect(mockCancelled).toBe(true);

      // Real HTTP server returning 302 with native fetch must not follow to /secret
      let secretHit = false;
      const srv = http.createServer((req, res) => {
        if (req.url === '/secret') {
          secretHit = true;
          res.writeHead(200);
          res.end('leaked');
          return;
        }
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` });
        res.end();
      });
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const port = (srv.address() as AddressInfo).port;
      cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));

      const oa = createOpenAiChatProvider({
        id: 'real-redir',
        name: 'RealRedir',
        apiFormat: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-12345678',
      });
      await expect(
        collectStream(oa.stream({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] })),
      ).rejects.toSatisfy((e: unknown) => e instanceof ProviderError && e.retryable === false);
      expect(secretHit).toBe(false);
    });
  });
});
