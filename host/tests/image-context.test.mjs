import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OMITTED_IMAGE_NOTE,
  estimateImageTokens,
  optimizeMessageImages,
  pruneHistoricalImages,
  readImageDimensions,
  resetImageCache,
} from '../runtime/image-context.mjs';
import { createModelSession } from '../runtime/model-session.mjs';
import { catalogContextPolicy } from '../runtime/model-policy.mjs';

function makeImageConversation(count, { tailOnly = false } = {}) {
  const messages = [];
  if (tailOnly) {
    messages.push({ role: 'user', content: 'start' });
    messages.push({ role: 'assistant', content: [{ type: 'text', text: 'ready' }] });
    messages.push({
      role: 'user',
      content: Array.from({ length: count }, (_, idx) => ({
        type: 'image',
        image: Buffer.from(`img-${idx}`).toString('base64'),
        mimeType: 'image/png',
      })),
    });
    return messages;
  }

  for (let i = 0; i < count; i++) {
    if (i % 3 === 0) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: `turn ${i}` },
          { type: 'image', image: Buffer.from(`img-${i}`).toString('base64'), mimeType: 'image/png' },
        ],
      });
    } else if (i % 3 === 1) {
      messages.push({
        role: 'user',
        content: [
          { type: 'file', data: `data:image/png;base64,${Buffer.from(`img-${i}`).toString('base64')}`, mimeType: 'image/png' },
        ],
      });
    } else {
      messages.push({
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: `call_${i}`,
          toolName: 'Screenshot',
          result: 'ok',
          experimental_content: [
            { type: 'image', data: Buffer.from(`img-${i}`).toString('base64'), mimeType: 'image/png' },
          ],
        }],
      });
    }
    if (i < count - 1) {
      messages.push({ role: 'assistant', content: [{ type: 'text', text: `ack ${i}` }] });
    }
  }
  return messages;
}

function makeUserImageConversation(count) {
  const messages = [];
  for (let i = 0; i < count; i++) {
    if (i % 2 === 0) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: `turn ${i}` },
          { type: 'image', image: Buffer.from(`img-${i}`).toString('base64'), mimeType: 'image/png' },
        ],
      });
    } else {
      messages.push({
        role: 'user',
        content: [
          { type: 'file', data: `data:image/png;base64,${Buffer.from(`img-${i}`).toString('base64')}`, mimeType: 'image/png' },
        ],
      });
    }
    if (i < count - 1) {
      messages.push({ role: 'assistant', content: [{ type: 'text', text: `ack ${i}` }] });
    }
  }
  return messages;
}

function makeToolImageConversation(count) {
  const messages = [{ role: 'user', content: 'start browsing' }];
  for (let i = 0; i < count; i++) {
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: `call_${i}`, toolName: 'Screenshot', args: {} }],
    });
    messages.push({
      role: 'tool',
      content: [{
        type: 'tool-result',
        toolCallId: `call_${i}`,
        toolName: 'Screenshot',
        result: 'ok',
        experimental_content: [
          { type: 'image', data: Buffer.from(`shot-${i}`).toString('base64'), mimeType: 'image/png' },
        ],
      }],
    });
  }
  return messages;
}

function countImages(messages) {
  let kept = 0, omitted = 0;
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const p of m.content) {
      if (p.type === 'image' || p.type === 'file') kept++;
      if (p.type === 'text' && p.text === OMITTED_IMAGE_NOTE) omitted++;
      if (p.type === 'tool-result' && Array.isArray(p.experimental_content)) {
        for (const e of p.experimental_content) {
          if (e.type === 'image') kept++;
          if (e.type === 'text' && e.text === OMITTED_IMAGE_NOTE) omitted++;
        }
      }
    }
  }
  return { kept, omitted };
}

test('pruneHistoricalImages uses separate step-function batches for user images vs tool screenshots', () => {
  // User-only conversation: minKeep = 2, batchSize = 2
  for (let n = 1; n <= 4; n++) {
    const msgs = makeUserImageConversation(n);
    const pruned = pruneHistoricalImages(msgs);
    assert.equal(pruned, msgs, `user n=${n} should not evict`);
    assert.deepEqual(countImages(pruned), { kept: n, omitted: 0 });
  }

  const orig5 = makeUserImageConversation(5);
  const snapshot = structuredClone(orig5);
  const pruned5 = pruneHistoricalImages(orig5);
  assert.deepEqual(orig5, snapshot, 'input must not be mutated');
  assert.deepEqual(countImages(pruned5), { kept: 3, omitted: 2 });

  const pruned6 = pruneHistoricalImages(makeUserImageConversation(6));
  const pruned7 = pruneHistoricalImages(makeUserImageConversation(7));
  assert.deepEqual(countImages(pruned6), { kept: 2, omitted: 4 });
  assert.deepEqual(countImages(pruned7), { kept: 3, omitted: 4 });
  assert.deepEqual(
    pruned7.slice(0, pruned6.length),
    pruned6,
    'user prefix must stay identical from 6 to 7 images to preserve KV cache',
  );

  // Tool-only screenshot conversation: toolKeepMin = 1, toolBatchSize = 2
  for (let n = 1; n <= 3; n++) {
    const msgs = makeToolImageConversation(n);
    assert.equal(pruneHistoricalImages(msgs), msgs, `tool n=${n} should not evict`);
  }
  const tool4 = pruneHistoricalImages(makeToolImageConversation(4));
  const tool5 = pruneHistoricalImages(makeToolImageConversation(5));
  const tool6 = pruneHistoricalImages(makeToolImageConversation(6));
  assert.deepEqual(countImages(tool4), { kept: 2, omitted: 2 });
  assert.deepEqual(countImages(tool5), { kept: 1, omitted: 4 });
  assert.deepEqual(countImages(tool6), { kept: 2, omitted: 4 });
  assert.deepEqual(tool6.slice(0, tool5.length), tool5, 'tool prefix must stay identical from 5 to 6 screenshots');

  // Mixed conversation: tool screenshots drop independently without prematurely dropping user images
  const mixed = [
    ...makeUserImageConversation(2),
    { role: 'assistant', content: [{ type: 'text', text: 'checking screen' }] },
    ...makeToolImageConversation(4).slice(1),
  ];
  const prunedMixed = pruneHistoricalImages(mixed, { staleTurns: 0 });
  // 2 user images stay kept (no user stale sweep because staleTurns=0), 2 of 4 tool screenshots evicted
  assert.deepEqual(countImages(prunedMixed), { kept: 4, omitted: 2 });
});

test('pruneHistoricalImages atomically sweeps stale user images (3 turns) and tool screenshots (2 turns)', () => {
  const withTrailingTurns = (baseMessages, assistantTurns) => {
    const msgs = [...baseMessages, { role: 'assistant', content: [{ type: 'text', text: 'ack last image' }] }];
    for (let i = 0; i < assistantTurns - 1; i++) {
      msgs.push({ role: 'user', content: `follow-up ${i}` });
      msgs.push({ role: 'assistant', content: [{ type: 'text', text: `reply ${i}` }] });
    }
    return msgs;
  };

  // User images: 2 assistant turns (< 3) kept; 3 assistant turns (>= 3) swept
  const userTwoTurns = withTrailingTurns(makeUserImageConversation(2), 2);
  assert.equal(pruneHistoricalImages(userTwoTurns), userTwoTurns);
  assert.deepEqual(countImages(userTwoTurns), { kept: 2, omitted: 0 });

  const userThreeTurns = withTrailingTurns(makeUserImageConversation(2), 3);
  const sweptUser = pruneHistoricalImages(userThreeTurns);
  assert.deepEqual(countImages(sweptUser), { kept: 0, omitted: 2 });

  // staleTurns: 0 disables stale-turn eviction
  assert.equal(pruneHistoricalImages(userThreeTurns, { staleTurns: 0 }), userThreeTurns);

  // Tool screenshots: 1 assistant turn (< 2) kept; 2 assistant turns (>= 2) swept
  const toolOneTurn = withTrailingTurns(makeToolImageConversation(1), 1);
  assert.equal(pruneHistoricalImages(toolOneTurn), toolOneTurn);
  const toolTwoTurns = withTrailingTurns(makeToolImageConversation(1), 2);
  assert.deepEqual(countImages(pruneHistoricalImages(toolTwoTurns)), { kept: 0, omitted: 1 });

  // An image in the current turn after lastAssistantIndex is never evicted,
  // and previously swept historical images stay evicted to preserve the KV cache prefix.
  const withCurrentTurnImage = [
    ...userThreeTurns,
    { role: 'user', content: [{ type: 'image', image: Buffer.from('new').toString('base64'), mimeType: 'image/png' }] },
  ];
  const prunedWithCurrent = pruneHistoricalImages(withCurrentTurnImage);
  assert.deepEqual(countImages(prunedWithCurrent), { kept: 1, omitted: 2 });
  assert.deepEqual(prunedWithCurrent.slice(0, sweptUser.length), sweptUser);

  const afterNextReply = [
    ...withCurrentTurnImage,
    { role: 'assistant', content: [{ type: 'text', text: 'saw new image' }] },
  ];
  assert.deepEqual(countImages(pruneHistoricalImages(afterNextReply)), { kept: 1, omitted: 2 });
});

test('pruneHistoricalImages never evicts images from the current turn after the last assistant message', () => {
  const msgs = makeImageConversation(10, { tailOnly: true });
  const pruned = pruneHistoricalImages(msgs);
  assert.deepEqual(countImages(pruned), { kept: 10, omitted: 0 });
});

test('readImageDimensions and estimateImageTokens handle PNG, GIF, JPEG, WebP, and invalid inputs', () => {
  // PNG 2000x1500
  const png = Buffer.alloc(24, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(2000, 16);
  png.writeUInt32BE(1500, 20);
  assert.deepEqual(readImageDimensions(png), { width: 2000, height: 1500 });
  assert.equal(estimateImageTokens(png), Math.ceil((2000 * 1500) / 750));

  // GIF 800x600
  const gif = Buffer.alloc(10, 0);
  gif.write('GIF89a', 0, 'ascii');
  gif.writeUInt16LE(800, 6);
  gif.writeUInt16LE(600, 8);
  assert.deepEqual(readImageDimensions(gif), { width: 800, height: 600 });
  assert.equal(estimateImageTokens(gif), 1024);

  // JPEG SOF0 1600x900
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    0x03, 0x84, // height 900
    0x06, 0x40, // width 1600
    0x03, 0x01, 0x11, 0x00,
  ]);
  assert.deepEqual(readImageDimensions(jpeg), { width: 1600, height: 900 });

  // WebP VP8X 1280x720
  const webp = Buffer.alloc(30, 0);
  webp.write('RIFF', 0, 'ascii');
  webp.write('WEBP', 8, 'ascii');
  webp.write('VP8X', 12, 'ascii');
  webp.writeUIntLE(1280 - 1, 24, 3);
  webp.writeUIntLE(720 - 1, 27, 3);
  assert.deepEqual(readImageDimensions(webp), { width: 1280, height: 720 });

  // Invalid / truncated
  assert.equal(readImageDimensions(Buffer.from('not-an-image')), null);
  assert.equal(estimateImageTokens(Buffer.from('not-an-image')), 1024);
});

test('optimizeMessageImages compresses small-byte high-res PNGs and accepts downscaled output within maxImageBytes', async () => {
  resetImageCache();
  // Small byte length (< 48KB) but high resolution (2000x1500) in PNG IHDR header
  const smallHighResPng = Buffer.alloc(12 * 1024, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(smallHighResPng, 0);
  smallHighResPng.write('IHDR', 12, 'ascii');
  smallHighResPng.writeUInt32BE(2000, 16);
  smallHighResPng.writeUInt32BE(1500, 20);

  let calls = 0;
  const compressImage = async () => {
    calls++;
    return {
      bytes: Buffer.alloc(20 * 1024, 0x77), // larger bytes than 12KB raw, but downscaled & <= 160KB
      mimeType: 'image/jpeg',
      origWidth: 2000,
      origHeight: 1500,
      width: 1024,
      height: 768,
    };
  };

  const msgs = [{ role: 'user', content: [{ type: 'image', image: smallHighResPng.toString('base64'), mimeType: 'image/png' }] }];
  const out = await optimizeMessageImages(msgs, { compressImage });
  assert.equal(calls, 1, 'high-res PNG below 48KB must still be resized');
  assert.equal(out[0].content[0].mimeType, 'image/jpeg');
});

test('optimizeMessageImages compresses images >= 48KB and forwards maxImageBytes option/env', async () => {
  resetImageCache();
  const mediumPng = Buffer.alloc(50 * 1024, 0x42);
  const seen = [];
  const compressImage = async (bytes, opts) => {
    seen.push({ len: bytes.length, maxImageBytes: opts.maxImageBytes });
    return { bytes: Buffer.from('small-jpeg'), mimeType: 'image/jpeg' };
  };
  const msgs = [{ role: 'user', content: [{ type: 'image', image: mediumPng.toString('base64'), mimeType: 'image/png' }] }];
  const out = await optimizeMessageImages(msgs, { compressImage, maxImageBytes: 120_000 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].len, mediumPng.length);
  assert.equal(seen[0].maxImageBytes, 120_000);
  assert.equal(out[0].content[0].mimeType, 'image/jpeg');

  const prevEnv = process.env.ROKBOT_IMAGE_MAX_BYTES;
  process.env.ROKBOT_IMAGE_MAX_BYTES = '90000';
  try {
    await optimizeMessageImages(msgs, { compressImage });
    assert.equal(seen.length, 2);
    assert.equal(seen[1].maxImageBytes, 90_000);
  } finally {
    if (prevEnv === undefined) delete process.env.ROKBOT_IMAGE_MAX_BYTES;
    else process.env.ROKBOT_IMAGE_MAX_BYTES = prevEnv;
  }
});

test('optimizeMessageImages compresses large images, hits SHA-256 cache, skips tiny/remote/errors cleanly', async () => {
  resetImageCache();
  const largePng = Buffer.alloc(120 * 1024, 0x41);
  const largeB64 = largePng.toString('base64');
  const smallB64 = Buffer.from('AAAA').toString('base64');
  let calls = 0;

  const compressImage = async (bytes) => {
    calls++;
    assert.equal(bytes.length, largePng.length);
    return {
      bytes: Buffer.from('compressed-jpeg-bytes'),
      mimeType: 'image/jpeg',
      origWidth: 1920,
      origHeight: 1080,
      width: 1024,
      height: 576,
    };
  };

  const messages = [
    {
      role: 'user',
      content: [
        { type: 'image', image: smallB64, mimeType: 'image/png' },
        { type: 'image', image: 'https://example.com/pic.png', mimeType: 'image/png' },
        { type: 'image', image: `data:image/png;base64,${largeB64}`, mimeType: 'image/png' },
      ],
    },
    { role: 'assistant', content: [{ type: 'text', text: 'saw it' }] },
    {
      role: 'tool',
      content: [{
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'Screenshot',
        result: 'ok',
        experimental_content: [
          { type: 'image', data: largeB64, mimeType: 'image/png' },
        ],
      }],
    },
  ];

  const first = await optimizeMessageImages(messages, { compressImage });
  assert.equal(calls, 1, 'same image payload in second message should hit SHA-256 cache');
  assert.equal(first[0].content[0].image, smallB64, 'tiny image remains untouched');
  assert.equal(first[0].content[1].image, 'https://example.com/pic.png', 'remote URL remains untouched');
  assert.equal(first[0].content[2].mimeType, 'image/jpeg');
  assert.equal(first[0].content[2].image, `data:image/jpeg;base64,${Buffer.from('compressed-jpeg-bytes').toString('base64')}`);
  assert.equal(first[2].content[0].experimental_content[0].mimeType, 'image/jpeg');
  assert.equal(first[2].content[0].experimental_content[0].data, Buffer.from('compressed-jpeg-bytes').toString('base64'));

  // Repeat on next turn -> 0 additional compressImage calls.
  await optimizeMessageImages(messages, { compressImage });
  assert.equal(calls, 1);

  // Failing compressor falls back gracefully to original image.
  resetImageCache();
  const broken = await optimizeMessageImages(messages, {
    compressImage: async () => { throw new Error('decoder boom'); },
  });
  assert.equal(broken[0].content[2].image, `data:image/png;base64,${largeB64}`);

  // Non-shrinking compressor keeps original image.
  resetImageCache();
  const bigger = await optimizeMessageImages(messages, {
    compressImage: async (bytes) => ({ bytes: Buffer.alloc(bytes.length + 100, 1), mimeType: 'image/jpeg' }),
  });
  assert.equal(bigger[0].content[2].mimeType, 'image/png');
});

function sseForFormat(apiFormat) {
  if (apiFormat === 'anthropic') {
    const events = [
      { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'ok' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }
  if (apiFormat === 'openai-responses') {
    const events = [
      { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', delta: 'ok' },
      { type: 'response.completed', response: { id: 'r1', model: 'm', output: [{ id: 'msg_1', type: 'message', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 10, output_tokens: 1 } } },
    ];
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }
  const events = [
    { id: 'c1', model: 'm', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } },
  ];
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('createModelSession applies image pruning and compression across all 3 API formats', async () => {
  resetImageCache();
  const bigPng = Buffer.alloc(100 * 1024, 0x55).toString('base64');
  const smallJpeg = Buffer.from('tiny-jpeg');
  const compressImage = async () => ({ bytes: smallJpeg, mimeType: 'image/jpeg' });

  for (const apiFormat of ['openai', 'openai-responses', 'anthropic']) {
    resetImageCache();
    let capturedBody;
    const messages = [];
    for (let i = 0; i < 9; i++) {
      messages.push({ role: 'user', content: [{ type: 'image', image: bigPng, mimeType: 'image/png' }] });
      if (i < 8) messages.push({ role: 'assistant', content: [{ type: 'text', text: `r${i}` }] });
    }
    const session = createModelSession({
      apiFormat,
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'test-key',
      model: 'test-model',
      imageContext: { compressImage },
      fetchImpl: async (_url, options) => {
        capturedBody = JSON.parse(options.body);
        return sseForFormat(apiFormat);
      },
    });
    const res = session.getExecutor(messages).stream({}, 'inv-img', []);
    for await (const _ of res.fullStream) { /* drain */ }
    await res.response;

    const serialized = JSON.stringify(capturedBody);
    const jpegMatches = serialized.match(/image\/jpeg;base64,/g) || serialized.match(/"media_type":"image\/jpeg"/g) || [];
    assert.equal(jpegMatches.length, 3, `${apiFormat} should send 3 compressed JPEG images (9 - 6 evicted)`);
    assert.ok(serialized.includes('Earlier image omitted from context'), `${apiFormat} should include omission marker`);
  }
});

test('catalogContextPolicy scales summaryThresholdTokens proportionally for 1M and smaller context windows', () => {
  assert.deepEqual(catalogContextPolicy('deepseek-v4.1-flash', 1_048_576), {
    contextWindowTokens: 1_048_576,
    summaryThresholdTokens: 786_000,
    contextSource: 'provider',
  });
  assert.deepEqual(catalogContextPolicy('provider-200k', 200_000), {
    contextWindowTokens: 200_000,
    summaryThresholdTokens: 150_000,
    contextSource: 'provider',
  });
  assert.deepEqual(catalogContextPolicy('provider-128k', 128_000), {
    contextWindowTokens: 128_000,
    summaryThresholdTokens: 96_000,
    contextSource: 'provider',
  });
});
