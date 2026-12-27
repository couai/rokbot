import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DiskAssetCache, isImmutableAttachmentStreamUrl } from '../src/main/asset-cache.js';
import { DiskMediaRangeCache, isRangeCovered, mergeByteRanges } from '../src/main/media-range-cache.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('r65 desktop persistent media range cache & upgraded asset cache', () => {
  it('merges overlapping/adjacent byte ranges and checks coverage accurately', () => {
    let ranges: Array<[number, number]> = [];
    ranges = mergeByteRanges(ranges, [0, 9]);
    ranges = mergeByteRanges(ranges, [10, 19]);
    expect(ranges).toEqual([[0, 19]]);
    expect(isRangeCovered(ranges, 5, 15)).toBe(true);
    expect(isRangeCovered(ranges, 0, 20)).toBe(false);

    ranges = mergeByteRanges(ranges, [25, 30]);
    expect(ranges).toEqual([
      [0, 19],
      [25, 30],
    ]);
    ranges = mergeByteRanges(ranges, [18, 26]);
    expect(ranges).toEqual([[0, 30]]);
    expect(isRangeCovered(ranges, 0, 30)).toBe(true);
  });

  it('tees streamed chunks to disk and serves subsequent Range hits without upstream', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-range-cache-'));
    tempDirs.push(dir);
    const cache = new DiskMediaRangeCache(dir);
    const url = new URL('http://127.0.0.1:49001/local/attachments/stream?agentId=a1&path=video.mp4');
    const urlAfterPortChange = new URL('http://127.0.0.1:51234/local/attachments/stream?agentId=a1&path=video.mp4');

    const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const src = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.subarray(0, 10));
        controller.enqueue(payload.subarray(10));
        controller.close();
      },
    });

    const teed = cache.teeStreamToCache(
      'acct-1',
      url,
      { totalSize: payload.length, contentType: 'video/mp4' },
      0,
      src,
    );
    const consumed = Buffer.from(await new Response(teed).arrayBuffer());
    expect(consumed.equals(payload)).toBe(true);

    // Wait briefly for async meta flush
    await new Promise((r) => setTimeout(r, 40));

    // Port-independent cache hit on a fresh DiskMediaRangeCache instance (simulating restart)
    const fresh = new DiskMediaRangeCache(dir);
    const hit = await fresh.serveCachedRange('acct-1', urlAfterPortChange, 'GET', 'bytes=10-19');
    expect(hit).not.toBeNull();
    expect(hit!.status).toBe(206);
    expect(hit!.headers.get('x-rokbot-media-cache')).toBe('hit');
    expect(hit!.headers.get('content-range')).toBe(`bytes 10-19/${payload.length}`);
    expect(Buffer.from(await hit!.arrayBuffer()).toString('utf8')).toBe('ABCDEFGHIJ');
  });

  it('caches images larger than 2 MiB up to 32 MiB and treats /local/attachments/stream as immutable', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-asset-cache-'));
    tempDirs.push(dir);
    const cache = new DiskAssetCache(dir);
    const streamUrl = new URL('http://127.0.0.1:41234/local/attachments/stream?agentId=a1&path=big.png&w=720');
    expect(isImmutableAttachmentStreamUrl(streamUrl)).toBe(true);
    expect(cache.shouldRevalidate('acct-1', streamUrl)).toBe(false);

    const bigImg = Buffer.alloc(3 * 1024 * 1024, 0xab);
    const stored = await cache.put('acct-1', streamUrl, bigImg, { contentType: 'image/png', immutable: true });
    expect(stored).toBe(true);

    const hit = await cache.get('acct-1', streamUrl);
    expect(hit).not.toBeNull();
    expect(hit!.bytes.length).toBe(bigImg.length);
  });

  it('serves subsequent DiskAssetCache hits up to 4 MiB from the in-memory LRU tier without disk reads', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-asset-mem-'));
    tempDirs.push(dir);
    const cache = new DiskAssetCache(dir);
    const thumbUrl = new URL('http://127.0.0.1:41234/local/attachments/stream?agentId=a1&path=thumb.jpg&w=720');
    const smallImg = Buffer.alloc(128 * 1024, 0xcd);

    const stored = await cache.put('acct-1', thumbUrl, smallImg, { contentType: 'image/jpeg', immutable: true });
    expect(stored).toBe(true);

    // Remove the backing disk directory so a hit proves it came from the RAM LRU tier.
    await fs.rm(dir, { recursive: true, force: true });

    const hit = await cache.get('acct-1', thumbUrl);
    expect(hit).not.toBeNull();
    expect(hit!.bytes.length).toBe(smallImg.length);
    expect(hit!.bytes[0]).toBe(0xcd);
  });
});
