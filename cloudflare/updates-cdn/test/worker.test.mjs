import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveObjectKey,
  getCachePolicy,
  normalizeEtag,
  computeByteRange,
  buildResponseHeaders,
  handleRequest,
} from '../src/index.js';

function createMockBucket(entries) {
  const calls = { get: [], head: [] };
  const map = new Map(Object.entries(entries));

  function makeMeta(key, entry) {
    return {
      key,
      size: entry.body.byteLength,
      httpEtag: entry.etag,
      writeHttpMetadata(headers) {
        if (entry.contentType) headers.set('Content-Type', entry.contentType);
        if (entry.contentDisposition) headers.set('Content-Disposition', entry.contentDisposition);
        if (entry.cacheControl) headers.set('Cache-Control', entry.cacheControl);
      },
    };
  }

  function parseRangeHeader(raw, total) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(String(raw || '').trim());
    if (!m) return null;
    const [, startStr, endStr] = m;
    if (startStr === '' && endStr !== '') {
      const suffix = Number(endStr);
      return { suffix };
    }
    const start = startStr === '' ? 0 : Number(startStr);
    const end = endStr === '' ? total - 1 : Math.min(Number(endStr), total - 1);
    if (start > end) {
      return { offset: start, length: 0 };
    }
    return { offset: start, length: end - start + 1 };
  }

  return {
    calls,
    async head(key) {
      calls.head.push(key);
      const entry = map.get(key);
      if (!entry) return null;
      return makeMeta(key, entry);
    },
    async get(key, opts) {
      calls.get.push({ key, hasRange: Boolean(opts?.range) });
      const entry = map.get(key);
      if (!entry) return null;
      const meta = makeMeta(key, entry);
      if (opts?.range) {
        const rangeHeader = opts.range instanceof Headers ? opts.range.get('Range') : opts.range;
        const r = parseRangeHeader(rangeHeader, entry.body.byteLength);
        if (r) {
          const computed = computeByteRange(r, entry.body.byteLength);
          const slice = computed.satisfiable
            ? entry.body.subarray(computed.start, computed.end + 1)
            : new Uint8Array(0);
          return { ...meta, range: r, body: new Response(slice).body };
        }
      }
      return { ...meta, body: new Response(entry.body).body };
    },
  };
}

function createMockCache() {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    async match(req) {
      const url = typeof req === 'string' ? req : req.url;
      const entry = store.get(url);
      if (!entry) return undefined;
      return new Response(entry.bytes.slice(), {
        status: entry.status,
        headers: new Headers(entry.headers),
      });
    },
    async put(req, res) {
      const url = typeof req === 'string' ? req : req.url;
      puts.push(url);
      const bytes = new Uint8Array(await res.arrayBuffer());
      store.set(url, {
        status: res.status,
        headers: Array.from(res.headers.entries()),
        bytes,
      });
    },
  };
}

function makeCtx() {
  const pending = [];
  return {
    pending,
    waitUntil(p) {
      pending.push(p);
    },
    async flush() {
      await Promise.all(pending);
    },
  };
}

test('resolveObjectKey handles root, directories, favicon, and rejects traversal', () => {
  assert.equal(resolveObjectKey('/'), 'index.html');
  assert.equal(resolveObjectKey(''), 'index.html');
  assert.equal(resolveObjectKey('/index.html'), 'index.html');
  assert.equal(resolveObjectKey('/docs/'), 'docs/index.html');
  assert.equal(resolveObjectKey('/favicon.ico'), 'assets/site/favicon-32.png');
  assert.equal(resolveObjectKey('/assets/site/desktop-chat.png'), 'assets/site/desktop-chat.png');
  assert.equal(resolveObjectKey('/../secret'), null);
  assert.equal(resolveObjectKey('/assets/%2e%2e/secret'), null);
  assert.equal(resolveObjectKey('/bad\\path'), null);
  assert.equal(resolveObjectKey('/bad%00null'), null);
  assert.equal(resolveObjectKey('/%E0%A4%A'), null);
});

test('getCachePolicy applies exact edge cache policies per path', () => {
  assert.equal(
    getCachePolicy('releases/android/v0.1.41/app.apk', new URLSearchParams()),
    'public, max-age=31536000, s-maxage=31536000, immutable',
  );
  assert.equal(
    getCachePolicy('assets/site/desktop-chat.png', new URLSearchParams('v=deadbeef')),
    'public, max-age=31536000, s-maxage=31536000, immutable',
  );
  assert.equal(
    getCachePolicy('assets/site/desktop-chat.png', new URLSearchParams()),
    'public, max-age=604800, s-maxage=2592000',
  );
  assert.equal(
    getCachePolicy('latest/RokBot-android-latest.apk', new URLSearchParams()),
    'public, max-age=300, s-maxage=300',
  );
  assert.equal(
    getCachePolicy('index.html', new URLSearchParams()),
    'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
  );
  assert.equal(
    getCachePolicy('android.json', new URLSearchParams()),
    'public, max-age=60, s-maxage=60, must-revalidate',
  );
  assert.equal(
    getCachePolicy('install-host.sh', new URLSearchParams()),
    'public, max-age=60, s-maxage=60, must-revalidate',
  );
  assert.equal(
    getCachePolicy('ios/manifest.plist', new URLSearchParams()),
    'public, max-age=60, s-maxage=60, must-revalidate',
  );
});

test('normalizeEtag and computeByteRange handle weak ETags and suffix/offset ranges', () => {
  assert.equal(normalizeEtag('W/"abc123"'), 'abc123');
  assert.equal(normalizeEtag('"abc123"'), 'abc123');
  assert.deepEqual(computeByteRange({ offset: 0, length: 10 }, 100), {
    start: 0,
    end: 9,
    length: 10,
    satisfiable: true,
  });
  assert.deepEqual(computeByteRange({ suffix: 5 }, 20), {
    start: 15,
    end: 19,
    length: 5,
    satisfiable: true,
  });
  assert.equal(computeByteRange({ offset: 25, length: 10 }, 20).satisfiable, false);
  assert.equal(computeByteRange({ suffix: 0 }, 20).satisfiable, false);
});

test('buildResponseHeaders preserves Content-Disposition and adds Vary only on text types', () => {
  const binHeaders = buildResponseHeaders(
    {
      httpEtag: '"bin1"',
      writeHttpMetadata(h) {
        h.set('Content-Type', 'application/vnd.android.package-archive');
        h.set('Content-Disposition', 'attachment; filename="RokBot-android-v0.1.41-release-signed.apk"');
      },
    },
    'latest/RokBot-android-latest.apk',
    new URLSearchParams(),
    'cf-edge-miss',
  );
  assert.equal(binHeaders.get('Content-Disposition'), 'attachment; filename="RokBot-android-v0.1.41-release-signed.apk"');
  assert.equal(binHeaders.get('Vary'), null);
  assert.equal(binHeaders.get('Accept-Ranges'), 'bytes');
  assert.equal(binHeaders.get('ETag'), '"bin1"');

  const htmlHeaders = buildResponseHeaders(
    { httpEtag: '"html1"' },
    'index.html',
    new URLSearchParams(),
    'cf-edge-miss',
  );
  assert.equal(htmlHeaders.get('Content-Type'), 'text/html; charset=utf-8');
  assert.equal(htmlHeaders.get('Vary'), 'Accept-Encoding');
});

test('OPTIONS returns 204 CORS, POST returns 405, traversal returns 400', async () => {
  const env = { UPDATES_BUCKET: createMockBucket({}) };
  const cache = createMockCache();

  const optRes = await handleRequest(new Request('https://updates.rokbot.cosfoc.com/', { method: 'OPTIONS' }), env, makeCtx(), { cache });
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('Access-Control-Allow-Origin'), '*');

  const postRes = await handleRequest(new Request('https://updates.rokbot.cosfoc.com/', { method: 'POST' }), env, makeCtx(), { cache });
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get('Allow'), 'GET, HEAD, OPTIONS');

  const badRes = await handleRequest(new Request('https://updates.rokbot.cosfoc.com/bad%5cpath'), env, makeCtx(), { cache });
  assert.equal(badRes.status, 400);

  const malformedRes = await handleRequest(new Request('https://updates.rokbot.cosfoc.com/%E0%A4%A'), env, makeCtx(), { cache });
  assert.equal(malformedRes.status, 400);
});

test('GET caches root index.html on miss and serves HIT on repeat without calling R2 again', async () => {
  const encoder = new TextEncoder();
  const bucket = createMockBucket({
    'index.html': {
      body: encoder.encode('<!doctype html><title>RokBot</title>'),
      etag: '"idx-1"',
      contentType: 'text/html; charset=utf-8',
      cacheControl: 'public, max-age=60, must-revalidate',
    },
  });
  const cache = createMockCache();
  const ctx = makeCtx();

  const res1 = await handleRequest(
    new Request('https://updates.rokbot.cosfoc.com/?utm=test'),
    { UPDATES_BUCKET: bucket },
    ctx,
    { cache },
  );
  await ctx.flush();
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('X-RokBot-CDN'), 'cf-edge-miss');
  assert.equal(res1.headers.get('Cache-Control'), 'public, max-age=60, s-maxage=300, stale-while-revalidate=600');
  assert.equal(await res1.text(), '<!doctype html><title>RokBot</title>');
  assert.equal(bucket.calls.get.length, 1);
  assert.deepEqual(cache.puts, ['https://updates.rokbot.cosfoc.com/index.html']);

  const res2 = await handleRequest(
    new Request('https://updates.rokbot.cosfoc.com/'),
    { UPDATES_BUCKET: bucket },
    makeCtx(),
    { cache },
  );
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get('X-RokBot-CDN'), 'cf-edge-hit');
  assert.equal(await res2.text(), '<!doctype html><title>RokBot</title>');
  assert.equal(bucket.calls.get.length, 1);
});

test('HEAD works on miss and hit with empty body and preserved metadata', async () => {
  const bucket = createMockBucket({
    'latest/RokBot-android-latest.apk': {
      body: new TextEncoder().encode('0123456789ABCDEF'),
      etag: '"apk-1"',
      contentType: 'application/vnd.android.package-archive',
      contentDisposition: 'attachment; filename="RokBot-android-v0.1.41-release-signed.apk"',
    },
  });
  const cache = createMockCache();

  const headMiss = await handleRequest(
    new Request('https://updates.rokbot.cosfoc.com/latest/RokBot-android-latest.apk', { method: 'HEAD' }),
    { UPDATES_BUCKET: bucket },
    makeCtx(),
    { cache },
  );
  assert.equal(headMiss.status, 200);
  assert.equal(headMiss.headers.get('Content-Length'), '16');
  assert.equal(headMiss.headers.get('Content-Disposition'), 'attachment; filename="RokBot-android-v0.1.41-release-signed.apk"');
  assert.equal(await headMiss.text(), '');
  assert.equal(bucket.calls.head.length, 1);

  const ctx = makeCtx();
  await handleRequest(
    new Request('https://updates.rokbot.cosfoc.com/latest/RokBot-android-latest.apk'),
    { UPDATES_BUCKET: bucket },
    ctx,
    { cache },
  );
  await ctx.flush();

  const headHit = await handleRequest(
    new Request('https://updates.rokbot.cosfoc.com/latest/RokBot-android-latest.apk', { method: 'HEAD' }),
    { UPDATES_BUCKET: bucket },
    makeCtx(),
    { cache },
  );
  assert.equal(headHit.status, 200);
  assert.equal(headHit.headers.get('X-RokBot-CDN'), 'cf-edge-hit');
  assert.equal(headHit.headers.get('Content-Length'), '16');
  assert.equal(await headHit.text(), '');
  assert.equal(bucket.calls.head.length, 1);
});

test('If-None-Match returns 304 for both strong and weak ETags', async () => {
  const bucket = createMockBucket({
    'android.json': {
      body: new TextEncoder().encode('{"ok":true}'),
      etag: '"ver-41"',
      contentType: 'application/json; charset=utf-8',
    },
  });
  const cache = createMockCache();
  const ctx = makeCtx();

  await handleRequest(new Request('https://updates.rokbot.cosfoc.com/android.json'), { UPDATES_BUCKET: bucket }, ctx, { cache });
  await ctx.flush();

  const resWeak = await handleRequest(
    new Request('https://updates.rokbot.cosfoc.com/android.json', {
      headers: { 'If-None-Match': 'W/"ver-41"' },
    }),
    { UPDATES_BUCKET: bucket },
    makeCtx(),
    { cache },
  );
  assert.equal(resWeak.status, 304);
  assert.equal(resWeak.headers.get('X-RokBot-CDN'), 'cf-edge-hit-304');

  const resStrong = await handleRequest(
    new Request('https://updates.rokbot.cosfoc.com/android.json', {
      headers: { 'If-None-Match': '"ver-41"' },
    }),
    { UPDATES_BUCKET: bucket },
    makeCtx(),
    { cache },
  );
  assert.equal(resStrong.status, 304);
});

test('Range GET returns 206 streaming from R2 without calling cache.put', async () => {
  const bucket = createMockBucket({
    'releases/host/v0.1.2/rokbot-host-v0.1.2.tar.gz': {
      body: new TextEncoder().encode('ABCDEFGHIJKLMNOPQRSTUVWXYZ'),
      etag: '"host-1"',
      contentType: 'application/gzip',
      contentDisposition: 'attachment; filename="rokbot-host-v0.1.2.tar.gz"',
    },
  });
  const cache = createMockCache();

  const res1 = await handleRequest(
    new Request('https://updates.rokbot.cosfoc.com/releases/host/v0.1.2/rokbot-host-v0.1.2.tar.gz', {
      headers: { Range: 'bytes=0-9' },
    }),
    { UPDATES_BUCKET: bucket },
    makeCtx(),
    { cache },
  );
  assert.equal(res1.status, 206);
  assert.equal(res1.headers.get('Content-Range'), 'bytes 0-9/26');
  assert.equal(res1.headers.get('Content-Length'), '10');
  assert.equal(res1.headers.get('Content-Disposition'), 'attachment; filename="rokbot-host-v0.1.2.tar.gz"');
  assert.equal(res1.headers.get('X-RokBot-CDN'), 'cf-r2-range');
  assert.equal(await res1.text(), 'ABCDEFGHIJ');
  assert.equal(cache.puts.length, 0);

  const resSuffix = await handleRequest(
    new Request('https://updates.rokbot.cosfoc.com/releases/host/v0.1.2/rokbot-host-v0.1.2.tar.gz', {
      headers: { Range: 'bytes=-5' },
    }),
    { UPDATES_BUCKET: bucket },
    makeCtx(),
    { cache },
  );
  assert.equal(resSuffix.status, 206);
  assert.equal(resSuffix.headers.get('Content-Range'), 'bytes 21-25/26');
  assert.equal(resSuffix.headers.get('Content-Length'), '5');
  assert.equal(await resSuffix.text(), 'VWXYZ');
  assert.equal(cache.puts.length, 0);
});

test('missing key returns 404', async () => {
  const bucket = createMockBucket({});
  const cache = createMockCache();
  const res = await handleRequest(
    new Request('https://updates.rokbot.cosfoc.com/does-not-exist.png'),
    { UPDATES_BUCKET: bucket },
    makeCtx(),
    { cache },
  );
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('X-RokBot-CDN'), 'cf-r2-404');
});
