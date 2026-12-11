import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { rewriteSharingUrls } from '../server/sharing-api.mjs';
import { VncTickets } from '../server/vnc.mjs';
import { proxyHttp } from '../server/proxy.mjs';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    resolve(new URL(`http://127.0.0.1:${server.address().port}`));
  }));
}
const closeServer = server => new Promise(resolve => server.close(() => resolve()));

test('rewriteSharingUrls and VncTickets.rewrite preserve references (copy-on-write) when untouched and rewrite matching URLs', () => {
  const untouched = [
    { kind: 'assistant', text: 'hello world', nested: { count: 42 } },
    { kind: 'tool', name: 'bash', args: ['ls'] },
  ];
  assert.equal(rewriteSharingUrls(untouched, 'https://prokbot.cosfoc.com'), untouched);

  const tickets = new VncTickets({ device: () => ({ id: 'dev-1' }) });
  assert.equal(tickets.rewrite(untouched, 'dev-1', 'https://prokbot.cosfoc.com'), untouched);

  const mixed = [
    untouched[0],
    {
      agentId: 'bot-1',
      vncUrl: 'http://127.0.0.1:6080/vnc.html?path=websockify%3Ftoken%3D3',
      shareUrl: '/admin?view=sharing',
    },
  ];
  const rwShare = rewriteSharingUrls(mixed, 'https://prokbot.cosfoc.com');
  assert.notEqual(rwShare, mixed);
  assert.equal(rwShare[0], untouched[0]);
  assert.equal(rwShare[1].shareUrl, 'https://prokbot.cosfoc.com/admin?view=sharing');

  const rwVnc = tickets.rewrite(mixed, 'dev-1', 'https://prokbot.cosfoc.com');
  assert.notEqual(rwVnc, mixed);
  assert.equal(rwVnc[0], untouched[0]);
  assert.match(rwVnc[1].vncUrl, /^https:\/\/prokbot\.cosfoc\.com\/vnc\/desktop\/vnc\.html\?/);
  assert.match(rwVnc[1].vncUrl, /ticket=/);
});

test('proxyHttp gzips large JSON responses and skips rewrite callback when needsRewriteBuffer returns false', async t => {
  const bigEntries = Array.from({ length: 120 }, (_, i) => ({ seq: i + 1, kind: 'message', text: `line ${i} `.repeat(8) }));
  const payload = JSON.stringify({ entries: bigEntries });
  let rewriteCalls = 0;

  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(req.url === '/needs-rewrite'
      ? JSON.stringify({ entries: bigEntries, shareUrl: '/admin?view=sharing' })
      : payload);
  });
  const upstreamUrl = await listen(upstream);
  t.after(() => closeServer(upstream));

  const proxy = http.createServer((req, res) => {
    proxyHttp(req, res, {
      target: upstreamUrl,
      path: req.url,
      token: 'internal',
      needsRewriteBuffer: buf => buf.includes('/admin?view=sharing'),
      rewrite: val => {
        rewriteCalls++;
        return rewriteSharingUrls(val, 'https://host.test');
      },
    });
  });
  const proxyUrl = await listen(proxy);
  t.after(() => closeServer(proxy));

  // Fetch directly over http.request so we can inspect raw wire Content-Encoding without auto-decompression.
  const rawGet = (url, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end('{}');
  });

  const fastRes = await rawGet(new URL('/fast', proxyUrl), { 'accept-encoding': 'gzip' });
  assert.equal(fastRes.status, 200);
  assert.equal(fastRes.headers['content-encoding'], 'gzip');
  assert.equal(rewriteCalls, 0, 'rewrite callback skipped when buffer lacks markers');
  assert.equal(gunzipSync(fastRes.body).toString('utf8'), payload);

  const rwRes = await rawGet(new URL('/needs-rewrite', proxyUrl), { 'accept-encoding': 'gzip' });
  assert.equal(rwRes.status, 200);
  assert.equal(rwRes.headers['content-encoding'], 'gzip');
  assert.equal(rewriteCalls, 1, 'rewrite callback runs when buffer matches markers');
  assert.equal(JSON.parse(gunzipSync(rwRes.body).toString('utf8')).shareUrl, 'https://host.test/admin?view=sharing');
});

const dependencies = existsSync(new URL('../server/node_modules/ws/package.json', import.meta.url));

test('self-host server: clamps initial open limits, caches getConversationOutline, coalesces in-flight, and invalidates on sendPrompt', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { createSelfHostServer } = await import('../server/index.mjs');
  const seenOpenWindowed = [];
  const seenOpenTail = [];
  let outlineCalls = 0;
  let outlineVersion = 1;
  let releaseFirstOutline;
  const firstOutlineGate = new Promise(r => { releaseFirstOutline = r; });

  const core = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/api/listAgents') {
      res.end(JSON.stringify([{ id: 'bot-long-1', name: 'LongBot' }]));
      return;
    }
    if (req.url === '/api/openAgentWindowed') {
      seenOpenWindowed.push(body);
      res.end(JSON.stringify({ entries: [], hasMore: false }));
      return;
    }
    if (req.url === '/api/openAgentTail') {
      seenOpenTail.push(body);
      res.end(JSON.stringify({ entries: [] }));
      return;
    }
    if (req.url === '/api/getConversationOutline') {
      outlineCalls++;
      if (outlineCalls === 1) await firstOutlineGate;
      res.end(JSON.stringify([{ kind: 'message', id: `m-${outlineVersion}`, text: 'hello '.repeat(120) }]));
      return;
    }
    if (req.url === '/api/sendPrompt') {
      outlineVersion++;
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.end('{}');
  });
  await new Promise(resolve => core.listen(0, '127.0.0.1', resolve));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-perf-open-'));

  const prevMobile = process.env.ROKBOT_OPEN_WINDOW_LIMIT_MOBILE;
  const prevDesktop = process.env.ROKBOT_OPEN_WINDOW_LIMIT_DESKTOP;
  delete process.env.ROKBOT_OPEN_WINDOW_LIMIT_MOBILE;
  delete process.env.ROKBOT_OPEN_WINDOW_LIMIT_DESKTOP;

  const host = await createSelfHostServer({
    dataDir: dir,
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: 'd'.repeat(40),
  });
  await host.start(0, '127.0.0.1');
  t.after(async () => {
    if (prevMobile === undefined) delete process.env.ROKBOT_OPEN_WINDOW_LIMIT_MOBILE;
    else process.env.ROKBOT_OPEN_WINDOW_LIMIT_MOBILE = prevMobile;
    if (prevDesktop === undefined) delete process.env.ROKBOT_OPEN_WINDOW_LIMIT_DESKTOP;
    else process.env.ROKBOT_OPEN_WINDOW_LIMIT_DESKTOP = prevDesktop;
    await host.close();
    await new Promise(resolve => core.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${host.server.address().port}`;
  await host.auth.setup(host.auth.setupKey, 'AdminPass123');
  const { token } = await host.auth.pair({ password: 'AdminPass123', deviceName: 'Phone', platform: 'ios', clientKind: 'android' });
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };

  // 1. openAgentWindowed initial open clamped from 500 -> 80, pagination (beforeSeq) preserved at 500
  await fetch(`${origin}/api/openAgentWindowed`, { method: 'POST', headers, body: JSON.stringify({ id: 'bot-long-1', limit: 500 }) });
  await fetch(`${origin}/api/openAgentWindowed`, { method: 'POST', headers, body: JSON.stringify({ id: 'bot-long-1', limit: 500, beforeSeq: 420 }) });
  await fetch(`${origin}/api/openAgentWindowed`, { method: 'POST', headers, body: JSON.stringify({ id: 'bot-long-1' }) });
  assert.equal(seenOpenWindowed[0].limit, 80);
  assert.equal(seenOpenWindowed[1].limit, 500);
  assert.equal(seenOpenWindowed[2].limit, undefined);

  // 2. openAgentTail initial open clamped from 500 -> 120, beforeSeq/unreadBoundaryAt preserved
  await fetch(`${origin}/api/openAgentTail`, { method: 'POST', headers, body: JSON.stringify({ id: 'bot-long-1', limit: 500 }) });
  await fetch(`${origin}/api/openAgentTail`, { method: 'POST', headers, body: JSON.stringify({ id: 'bot-long-1', limit: 500, unreadBoundaryAt: 100 }) });
  assert.equal(seenOpenTail[0].limit, 120);
  assert.equal(seenOpenTail[1].limit, 500);

  // 3. getConversationOutline in-flight coalescing + LRU cache hit + sendPrompt invalidation
  const p1 = fetch(`${origin}/api/getConversationOutline`, { method: 'POST', headers, body: JSON.stringify({ id: 'bot-long-1' }) });
  const p2 = fetch(`${origin}/api/getConversationOutline`, { method: 'POST', headers, body: JSON.stringify({ id: 'bot-long-1' }) });
  releaseFirstOutline();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const j1 = await r1.json();
  const j2 = await r2.json();
  assert.equal(j1[0].id, 'm-1');
  assert.equal(j2[0].id, 'm-1');
  assert.equal(outlineCalls, 1, 'concurrent outline calls coalesce into 1 upstream request');

  const r3 = await fetch(`${origin}/api/getConversationOutline`, { method: 'POST', headers, body: JSON.stringify({ id: 'bot-long-1' }) });
  assert.equal((await r3.json())[0].id, 'm-1');
  assert.equal(outlineCalls, 1, 'cached outline served without upstream call');

  await fetch(`${origin}/api/sendPrompt`, { method: 'POST', headers, body: JSON.stringify({ agentId: 'bot-long-1', prompt: 'hi' }) });
  const r4 = await fetch(`${origin}/api/getConversationOutline`, { method: 'POST', headers, body: JSON.stringify({ id: 'bot-long-1' }) });
  assert.equal((await r4.json())[0].id, 'm-2');
  assert.equal(outlineCalls, 2, 'sendPrompt invalidates outline cache');
});
