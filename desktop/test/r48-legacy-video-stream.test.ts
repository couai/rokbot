import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearLegacyMediaMetaCache,
  parseHttpRange,
  serveAttachmentViaRpcChunks,
} from '../src/main/legacy-media-stream.js';

describe('Legacy Host readAttachmentChunk Range/HEAD/GET streaming', () => {
  beforeEach(() => {
    clearLegacyMediaMetaCache();
  });

  const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');

  function makeMockRpc(acceptedPath: string) {
    return vi.fn(async (_method: string, args: unknown) => {
      const a = args as { agentId: string; path: string; offset: number; length: number };
      if (a.path !== acceptedPath) {
        throw new Error(`Not found: ${a.path}`);
      }
      const slice = payload.subarray(a.offset, a.offset + a.length);
      return {
        bytesBase64: slice.toString('base64'),
        totalSize: payload.byteLength,
        mime: 'application/octet-stream',
      };
    }) as unknown as <T = unknown>(method: string, args?: unknown) => Promise<T>;
  }

  it('parses bounded, open-ended, suffix, and invalid Range headers', () => {
    expect(parseHttpRange('bytes=0-9', 36)).toEqual({ start: 0, end: 9 });
    expect(parseHttpRange('bytes=10-', 36)).toEqual({ start: 10, end: 35 });
    expect(parseHttpRange('bytes=-5', 36)).toEqual({ start: 31, end: 35 });
    expect(parseHttpRange('bytes=50-60', 36)).toBe('unsatisfiable');
    expect(parseHttpRange(null, 36)).toBeNull();
  });

  it('falls back to file:// candidate path, infers video/mp4, and serves HEAD + 200 + 206', async () => {
    const rpc = makeMockRpc('file:///tmp/demo.mp4');

    const headRes = await serveAttachmentViaRpcChunks({
      rpc,
      cacheKey: 'http://legacy:8000',
      agentId: 'bot-1',
      rawPath: '/tmp/demo.mp4',
      method: 'HEAD',
      rangeHeader: null,
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('Content-Type')).toBe('video/mp4');
    expect(headRes.headers.get('Accept-Ranges')).toBe('bytes');
    expect(headRes.headers.get('Content-Length')).toBe(String(payload.byteLength));
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    const rangeRes = await serveAttachmentViaRpcChunks({
      rpc,
      cacheKey: 'http://legacy:8000',
      agentId: 'bot-1',
      rawPath: '/tmp/demo.mp4',
      method: 'GET',
      rangeHeader: 'bytes=0-9',
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('Content-Range')).toBe(`bytes 0-9/${payload.byteLength}`);
    expect(await rangeRes.text()).toBe('0123456789');

    const openRangeRes = await serveAttachmentViaRpcChunks({
      rpc,
      cacheKey: 'http://legacy:8000',
      agentId: 'bot-1',
      rawPath: '/tmp/demo.mp4',
      method: 'GET',
      rangeHeader: 'bytes=30-',
    });
    expect(openRangeRes.status).toBe(206);
    expect(openRangeRes.headers.get('Content-Range')).toBe(`bytes 30-35/${payload.byteLength}`);
    expect(await openRangeRes.text()).toBe('UVWXYZ');

    const fullRes = await serveAttachmentViaRpcChunks({
      rpc,
      cacheKey: 'http://legacy:8000',
      agentId: 'bot-1',
      rawPath: '/tmp/demo.mp4',
      method: 'GET',
      rangeHeader: null,
    });
    expect(fullRes.status).toBe(200);
    expect(await fullRes.text()).toBe(payload.toString('utf8'));
  });
});
