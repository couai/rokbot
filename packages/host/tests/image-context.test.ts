import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  deferContextImages,
  imageSourceIdentity,
  MAX_CONTEXT_IMAGES,
  OMITTED_IMAGE_NOTE,
  optimizeMessageImages,
  planContextImages,
  pruneHistoricalImages,
  TOOL_SCREENSHOT_OBSERVATION_PREFIX,
  type ContextImageReference,
} from '../src/kernel/engine/image-context.js';
import { planContext, type SentPrefixState } from '../src/kernel/context-planner.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { createHostServer } from '../src/server/app.js';
import { makeDemoPng, refilterSmallPng } from '../src/util/png.js';

function upload(index: number, mtimeMs = 1): ContextImageReference {
  return { path: `image-${index}.png`, mimeType: 'image/png', sizeBytes: 1, mtimeMs };
}

function load(ref: ContextImageReference) {
  return { mimeType: ref.mimeType, base64: Buffer.from(ref.path).toString('base64') };
}

function imageParts(messages: ChatMessage[]) {
  return messages.flatMap((m) => m.role === 'user' ? m.images ?? [] : []);
}

describe('lossless PNG wire preparation', () => {
  function chunk(type: string, bytes: Buffer) {
    const result = Buffer.alloc(12 + bytes.length);
    result.writeUInt32BE(bytes.length);
    result.write(type, 4);
    bytes.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  }

  it.each([3, 4])('preserves the pixels and metadata of an unfiltered %i-channel PNG', async (channels) => {
    const { createCanvas, loadImage } = await import('@napi-rs/canvas');
    const width = 80;
    const height = 48;
    const seed = makeDemoPng(width, height);
    const header = seed.subarray(16, 29);
    header[9] = channels === 4 ? 6 : 2;
    const stride = 1 + width * channels;
    const rows = Buffer.alloc(height * stride);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * stride + 1 + x * channels;
        rows[i] = x * 4;
        rows[i + 1] = y * 7;
        rows[i + 2] = x + y;
        if (channels === 4) rows[i + 3] = x * 3;
      }
    }
    const pixels = deflateSync(rows);
    const prefix = Buffer.concat([seed.subarray(0, 8), chunk('IHDR', header), chunk('tEXt', Buffer.from('Title\0test'))]);
    const suffix = Buffer.concat([chunk('tEXt', Buffer.from('Author\0test')), seed.subarray(-12)]);
    const source = Buffer.concat([prefix, chunk('IDAT', pixels.subarray(0, 32)), chunk('IDAT', pixels.subarray(32)), suffix]);
    const messages: ChatMessage[] = [{
      role: 'user', content: 'image', images: [{ mimeType: 'image/png', base64: source.toString('base64') }],
    }];
    const output = await optimizeMessageImages(messages, { enabled: true });
    const filtered = Buffer.from(imageParts(output)[0]!.base64, 'base64');
    expect(filtered.length).toBeLessThan(source.length);
    expect(filtered.subarray(0, prefix.length)).toEqual(prefix);
    expect(filtered.subarray(-suffix.length)).toEqual(suffix);
    const decode = async (bytes: Buffer) => {
      const ctx = createCanvas(width, height).getContext('2d');
      ctx.drawImage(await loadImage(bytes), 0, 0);
      return Buffer.from(ctx.getImageData(0, 0, width, height).data);
    };
    expect((await decode(filtered)).equals(await decode(source))).toBe(true);
    expect(refilterSmallPng(filtered)).toBeNull();
    expect(imageParts(messages)[0]!.base64).toBe(source.toString('base64'));
    const screenshot: ChatMessage[] = [{ ...messages[0]!, role: 'user', content: TOOL_SCREENSHOT_OBSERVATION_PREFIX }];
    expect(await optimizeMessageImages(screenshot, { enabled: true })).toBe(screenshot);
  });

  it('skips corrupt, animated, oversized and over-inflating images', () => {
    const image = makeDemoPng();
    const damaged = Buffer.from(image);
    damaged[44] = damaged[44]! ^ 1;
    expect(refilterSmallPng(damaged)).toBeNull();
    expect(refilterSmallPng(Buffer.concat([
      image.subarray(0, 33), chunk('acTL', Buffer.alloc(8)), image.subarray(33),
    ]))).toBeNull();
    expect(refilterSmallPng(makeDemoPng(256, 256))).toBeNull();
    expect(refilterSmallPng(Buffer.concat([
      image.subarray(0, 33), chunk('IDAT', deflateSync(Buffer.alloc(512 * 1024))), image.subarray(-12),
    ]))).toBeNull();
  });
});

describe('fixed-batch context images', () => {
  it('crosses the absolute cap only at deliberate batch boundaries without rehydrating old images', () => {
    const read = vi.fn(load);
    let wire: ChatMessage[] = [];
    const raw: ChatMessage[] = [];
    const counts: number[] = [];
    const changed: number[] = [];
    for (let turn = 1; turn <= 18; turn++) {
      const input = deferContextImages(`frame ${turn}`, [upload(turn)], read);
      const reply: ChatMessage = { role: 'assistant', content: 'received' };
      const previous = wire;
      wire = planContextImages([...previous, input, reply]);
      raw.push(input, reply);
      counts.push(imageParts(wire).length);
      if (previous.some((m, i) => m !== wire[i])) changed.push(turn);
      expect(read).toHaveBeenCalledTimes(turn);
      expect(planContextImages(wire)).toBe(wire);
    }
    expect(counts).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 5, 6, 7, 8, 5, 6, 7, 8, 5, 6]);
    expect(changed).toEqual([9, 13, 17]);
    read.mockClear();
    expect(planContextImages(raw)).toEqual(wire);
    expect(read.mock.calls.map(([ref]) => ref.path)).toEqual(
      Array.from({ length: 6 }, (_, i) => upload(13 + i).path),
    );
  });

  it('reconstructs raw history on every step and reuses eight exact wire prefixes out of nine', async () => {
    let previous: SentPrefixState | undefined;
    const read = vi.fn(load);
    for (let n = 1; n <= 10; n++) {
      const raw: ChatMessage[] = [{ role: 'system', content: 'stable' }];
      for (let i = 1; i <= n; i++) {
        raw.push(deferContextImages(`frame ${i}`, [upload(i)], read));
        if (i < n) raw.push({ role: 'assistant', content: 'received' });
      }
      const plan = await planContext(raw, { previous, maxContextTokens: 128_000 });
      expect(plan.rebuildReason).toBe(n === 9 ? 'image_batch_evicted' : 'none');
      expect(read).toHaveBeenCalledTimes(n);
      expect(plan.nextSentState.messages).toEqual(plan.messages);
      if (previous && n !== 9) {
        expect(JSON.stringify(plan.messages.slice(0, previous.messages.length))).toBe(JSON.stringify(previous.messages));
      }
      expect(imageParts(plan.messages)).toHaveLength(n > 8 ? n - 4 : n);
      previous = plan.nextSentState;
    }
  });

  it('gives uploads and tool screenshots a shared cap and keeps an entire eight-image incoming group', () => {
    const read = vi.fn(load);
    const shot: ChatMessage = { role: 'user', content: TOOL_SCREENSHOT_OBSERVATION_PREFIX, images: [load(upload(0))] };
    const batch = Array.from({ length: 8 }, (_, i) => upload(i + 1));
    const next = deferContextImages('check these', batch, read);
    const wire = planContextImages([shot, next]);
    expect(imageParts(wire)).toEqual(batch.map(load));
    expect(wire[0]?.content).toContain(OMITTED_IMAGE_NOTE);
    expect(shot.images).toHaveLength(1);
    expect(imageSourceIdentity(shot)).toBeUndefined();
    expect(imageSourceIdentity(wire[1]!)).toBeUndefined();
    expect(JSON.stringify(wire)).not.toContain('mtimeMs');
    expect(read).toHaveBeenCalledTimes(MAX_CONTEXT_IMAGES);
  });

  it('keys raw references by prompt and file revision without reading pixels', () => {
    const read = vi.fn(load);
    const key = (text: string, index: number, rev = 1) =>
      imageSourceIdentity(deferContextImages(text, [upload(index, rev)], read));
    const first = key('original', 1);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(key('original', 1)).toBe(first);
    expect(key('edited', 1)).not.toBe(first);
    expect(key('original', 2)).not.toBe(first);
    expect(key('original', 1, 2)).not.toBe(first);
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps explicit legacy count and staleness policies independent from the chat cap', () => {
    const msgs = Array.from({ length: 5 }, (_, i): ChatMessage[] => [
      { role: 'user', content: `image ${i}`, images: [load(upload(i))] },
      { role: 'assistant', content: 'received' },
    ]).flat();
    expect(imageParts(pruneHistoricalImages(msgs, { minKeep: 2, batchSize: 2, staleTurns: 0 }))).toHaveLength(3);
    expect(imageParts(pruneHistoricalImages(msgs, { minKeep: 2, batchSize: 2, staleTurns: 1 }))).toHaveLength(0);
    expect(imageParts(msgs)).toHaveLength(5);
  });

  it('materializes just the surviving real Host attachments on a cold long-history rebuild', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-image-plan-'));
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    try {
      const userId = server.auth.setupFirstRun({ password: 'test-password' }).id;
      const bot = server.db.getAgentRecord('main')!;
      const dir = path.join(server.db.agentsDir, bot.id, 'attachments');
      fs.mkdirSync(dir, { recursive: true });
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
      for (let i = 1; i <= 10; i++) {
        const file = path.join(dir, upload(i).path);
        fs.writeFileSync(file, png);
        server.db.appendTranscriptEntry(bot.id, {
          kind: 'user-attachment', id: `att-${i}`, batchId: `batch-${i}`, file_path: file, timestampMs: Date.now(),
        });
        server.db.appendTranscriptEntry(bot.id, {
          kind: 'message', id: `msg-${i}`, role: 'user', batchId: `batch-${i}`, content: `frame ${i}`, timestampMs: Date.now(),
        });
      }
      const kernel = server.kernel as unknown as {
        attachments: { readImageDataUrl: (file: string, enforceImageMime?: boolean) => { dataUrl: string } };
        buildChatHistory(id: string, bot: NonNullable<ReturnType<typeof server.db.getAgentRecord>>, opts: object): ChatMessage[];
      };
      const read = vi.spyOn(kernel.attachments, 'readImageDataUrl');
      const raw = kernel.buildChatHistory(bot.id, bot, { role: 'parent', userId, deferImageReads: true });
      expect(raw.filter((m) => imageSourceIdentity(m))).toHaveLength(10);
      expect(read).not.toHaveBeenCalled();
      const wire = planContextImages(raw);
      expect(imageParts(wire)).toHaveLength(6);
      expect(read.mock.calls.map(([file]) => path.basename(file))).toEqual(
        Array.from({ length: 6 }, (_, i) => upload(i + 5).path),
      );
      expect(wire.filter((m) => m.content.includes(OMITTED_IMAGE_NOTE))).toHaveLength(4);
    } finally {
      vi.restoreAllMocks();
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
