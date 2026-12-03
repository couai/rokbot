import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ContextCacheTracker,
  REBUILD_MAX_STALE_IMAGES,
  REBUILD_MIN_SAVED_TOKENS,
  UNCACHED_REBUILD_MIN_SAVED_TOKENS,
  estimateMessagesSize,
  rebuildPaysOff,
} from '../runtime/context-cache-tracker.mjs';
import { createModelSession, clearContextCacheTracker } from '../runtime/model-session.mjs';

test('rebuildPaysOff applies economic break-even and stale-image limits', () => {
  // Below REBUILD_MIN_SAVED_TOKENS and < REBUILD_MAX_STALE_IMAGES -> keep append-only
  assert.equal(
    rebuildPaysOff({ tokens: 40_000, images: 1 }, { tokens: 30_000, images: 0 }, 25_000, 3),
    false,
  );

  // Stale images >= REBUILD_MAX_STALE_IMAGES (2) -> rebuild immediately
  assert.equal(
    rebuildPaysOff({ tokens: 20_000, images: REBUILD_MAX_STALE_IMAGES }, { tokens: 18_000, images: 0 }, 18_000, 1),
    true,
  );

  // Large stale savings crossing break-even stale^2 >= 25 * fresh * growth -> rebuild
  assert.equal(
    rebuildPaysOff(
      { tokens: 80_000, images: 0 },
      { tokens: 50_000, images: 0 },
      78_000,
      4,
    ),
    true,
  );

  // When prompt cache is off, lower uncached threshold applies
  assert.equal(
    rebuildPaysOff(
      { tokens: 20_000, images: 0 },
      { tokens: 20_000 - UNCACHED_REBUILD_MIN_SAVED_TOKENS, images: 0 },
      18_000,
      1,
      true,
    ),
    true,
  );
});

test('ContextCacheTracker supports streaming prefix matching, TTL checks, and LRU eviction', () => {
  let currentNow = 1_000_000;
  const tracker = new ContextCacheTracker({ now: () => currentNow, maxEntries: 2 });

  const msg1 = { role: 'user', content: 'hello' };
  const msg2 = { role: 'assistant', content: [{ type: 'text', text: 'hi' }] };
  const msg3 = { role: 'user', content: 'next question' };

  assert.equal(tracker.predict({ scope: 's1', prefixMessages: [msg1], retentionMs: 60_000 }), 'likely-cold');
  assert.equal(tracker.predict({ scope: 's1', prefixMessages: [msg1], retentionMs: 0 }), 'unknown');

  const obs = tracker.record({ scope: 's1', prefixMessages: [msg1, msg2] }, 1200);
  assert.equal(obs.observedReuse, true);

  // Appending msg3 still matches the [msg1, msg2] prefix via streaming lookback
  assert.equal(
    tracker.predict({ scope: 's1', prefixMessages: [msg1, msg2, msg3], retentionMs: 60_000 }),
    'likely-warm',
  );

  // TTL expiry flips prediction to likely-cold
  currentNow += 70_000;
  assert.equal(
    tracker.predict({ scope: 's1', prefixMessages: [msg1, msg2, msg3], retentionMs: 60_000 }),
    'likely-cold',
  );

  // LRU eviction caps size at maxEntries=2
  tracker.record({ scope: 's2', prefixMessages: [msg1] }, 0);
  tracker.record({ scope: 's3', prefixMessages: [msg3] }, 0);
  assert.equal(tracker.size, 2);
});

test('createModelSession stays append-only across tool loops until stale-image or economic rebuild pays off', async () => {
  clearContextCacheTracker();
  const capturedBodies = [];
  const sseOk = () => new Response(
    `data: ${JSON.stringify({ id: 'c1', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  const session = createModelSession({
    apiFormat: 'openai',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    model: 'deepseek-v4.1-flash',
    contextWindowTokens: 128_000,
    fetchImpl: async (_url, options) => {
      capturedBodies.push(JSON.parse(options.body));
      return sseOk();
    },
  });

  const makeImg = label => Buffer.from(`img-${label}`).toString('base64');
  // Start with 4 user images (at the keep threshold: 0 omitted).
  const initial = [];
  for (let i = 0; i < 4; i++) {
    initial.push({ role: 'user', content: [{ type: 'image', image: makeImg(i), mimeType: 'image/png' }] });
    if (i < 3) initial.push({ role: 'assistant', content: [{ type: 'text', text: `a${i}` }] });
  }
  const executor = session.getExecutor(initial);

  // Step 1: sends all 4 images
  for await (const _ of executor.stream({}, 'inv-1', []).fullStream) void _;
  assert.equal(JSON.stringify(capturedBodies[0]).match(/"type":"image_url"/g)?.length ?? 0, 4);

  // Step 2: append assistant + tool-result with 1 screenshot (stale images delta = 1 < 2) -> append-only!
  executor.appendMessages([
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'Screenshot', args: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'Screenshot', result: 'ok', experimental_content: [{ type: 'image', data: makeImg('t1'), mimeType: 'image/png' }] }] },
  ]);
  for await (const _ of executor.stream({}, 'inv-2', []).fullStream) void _;
  assert.deepEqual(
    capturedBodies[1].messages.slice(0, capturedBodies[0].messages.length),
    capturedBodies[0].messages,
    'step 2 must remain byte-identical append-only prefix',
  );

  // Step 3: append 2 more user images (fresh prunes 2 old user images -> stale delta >= 2) -> triggers rebuild!
  executor.appendMessages([
    { role: 'assistant', content: [{ type: 'text', text: 'need more' }] },
    { role: 'user', content: [{ type: 'image', image: makeImg(4), mimeType: 'image/png' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'one more' }] },
    { role: 'user', content: [{ type: 'image', image: makeImg(5), mimeType: 'image/png' }] },
  ]);
  for await (const _ of executor.stream({}, 'inv-3', []).fullStream) void _;
  const body3Json = JSON.stringify(capturedBodies[2]);
  assert.ok(body3Json.includes('Earlier image omitted from context'), 'step 3 should rebuild and prune stale images');
  assert.ok(estimateMessagesSize(initial).images === 4);
});
