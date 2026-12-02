import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ExecutionNode, validateExecutionNode } from '../server/execution-node.mjs';
import { createSelfHostServer } from '../server/index.mjs';
import { createExecutionGateway } from '../deploy/execution-gateway.mjs';

const listen = server => new Promise(resolve => {
  const sockets = new Set();
  server.on('connection', sock => { sockets.add(sock); sock.once('close', () => sockets.delete(sock)); });
  server._testSockets = sockets;
  server.listen(0, '127.0.0.1', () => resolve(server.address()));
});
const close = server => new Promise(resolve => {
  for (const sock of server._testSockets ?? []) sock.destroy();
  server.closeAllConnections?.();
  server.close(resolve);
});

test('validateExecutionNode validates, preserves, and clears edgeCookie', () => {
  const token = 'a'.repeat(40);
  const cookie = '__Host-instabox_port_auth=example-port-token-not-a-secret';
  const saved = validateExecutionNode({
    enabled: true,
    name: 'instabox',
    url: 'https://18443-demo.instabox.tech',
    token,
    edgeCookie: cookie,
  });
  assert.equal(saved.edgeCookie, cookie);

  const kept = validateExecutionNode({ enabled: true, url: 'https://18443-demo.instabox.tech' }, saved);
  assert.equal(kept.edgeCookie, cookie);
  assert.equal(kept.token, token);

  const clearedByFlag = validateExecutionNode({ clearEdgeCookie: true }, saved);
  assert.equal(clearedByFlag.edgeCookie, '');

  const clearedByUrlChange = validateExecutionNode({
    enabled: true,
    url: 'https://18443-other.instabox.tech',
    token,
  }, saved);
  assert.equal(clearedByUrlChange.edgeCookie, '');

  for (const bad of ['no-equals', 'a=b; c=d', 'a=b\r\nx: 1', 'a=b c']) {
    assert.throws(
      () => validateExecutionNode({ enabled: true, url: 'https://18443-demo.instabox.tech', token, edgeCookie: bad }),
      /edge cookie/i,
    );
  }
});

test('ExecutionNode redacts edgeCookie from publicConfig and sends both Cookie and Bearer on /health and /exec probe', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-edge-cookie-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const gwToken = 'g'.repeat(48);
  const edgeCookie = '__Host-instabox_port_auth=example-edge-cookie-not-a-secret';
  const seen = [];

  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, cookie: req.headers.cookie, auth: req.headers.authorization });
    if (req.headers.cookie !== edgeCookie) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      return res.end('edge unauthorized');
    }
    if (req.headers.authorization !== `Bearer ${gwToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        protocol: 'rokbot-execution/v1',
        ready: true,
        services: { exec: true, windows: true, desktop: true, fork: true },
      }));
    }
    if (req.url === '/exec/agent.v1.ControlService/Exec') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const payload = Buffer.from('[]', 'utf8').toString('base64');
      return res.end(`${JSON.stringify({ event: { case: 'stdout', value: { data: payload, encoding: 'base64' } } })}\n`);
    }
    res.writeHead(404);
    res.end();
  });
  const addr = await listen(server);
  t.after(() => close(server));

  const node = await new ExecutionNode(dataDir).load();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const pub = await node.save({
    enabled: true,
    name: 'probe',
    url: baseUrl,
    privateNetwork: true,
    token: gwToken,
    edgeCookie,
  });
  assert.equal(pub.hasToken, true);
  assert.equal(pub.hasEdgeCookie, true);
  assert.equal(JSON.stringify(pub).includes(edgeCookie), false);
  assert.equal(JSON.stringify(pub).includes(gwToken), false);

  const ok = await node.test({});
  assert.equal(ok.ok, true);
  assert.equal(ok.services.desktop, true);

  // Without edge cookie the simulated edge blocks the request with 401.
  const denied = await node.test({ clearEdgeCookie: true });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 401);

  await writeFile(join(dataDir, 'execution-active.json'), JSON.stringify({
    revision: node.store.value.revision,
    config: node.store.value.config,
  }));
  const probe = await node.probeViewerSession();
  assert.equal(probe.result.case, 'success');
  const execHit = seen.find(item => item.url === '/exec/agent.v1.ControlService/Exec');
  assert.equal(execHit?.cookie, edgeCookie);
  assert.equal(execHit?.auth, `Bearer ${gwToken}`);
});

test('Self-Host VNC HTTP + WebSocket proxy carries edgeCookie + Bearer through simulated private edge to execution gateway', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rokbot-vnc-edge-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const gwToken = 't'.repeat(48);
  const edgeCookie = '__Host-instabox_port_auth=example-private-cookie-not-a-secret';

  // 1. Mock box websockify on port 6080 (serving vnc.html + RFB banner over WS).
  const mockVnc = http.createServer((req, res) => {
    if (req.url.startsWith('/vnc.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<html><body>noVNC-ok</body></html>');
    }
    res.writeHead(404);
    res.end();
  });
  mockVnc.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: binary\r\n\r\n`,
    );
    const payload = Buffer.from('RFB 003.008\n', 'utf8');
    const frame = Buffer.concat([Buffer.from([0x82, payload.length]), payload]);
    socket.write(frame);
  });
  const vncAddr = await listen(mockVnc);
  t.after(() => close(mockVnc));

  // 2. Real execution-gateway pointing desktop at mockVnc.
  const gateway = createExecutionGateway({
    token: gwToken,
    boxHost: '127.0.0.1',
    boxToken: 'local',
    ports: { exec: vncAddr.port, windows: vncAddr.port, desktop: vncAddr.port, fork: vncAddr.port },
  });
  const gwAddr = await gateway.start(0, '127.0.0.1');
  t.after(() => gateway.close());

  // 3. Simulated Instabox private edge requiring Cookie and preserving Authorization.
  const edge = http.createServer((req, res) => {
    if (req.headers.cookie !== edgeCookie) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      return res.end('This URL is private');
    }
    const headers = { ...req.headers, host: `127.0.0.1:${gwAddr.port}` };
    delete headers.cookie;
    const up = http.request({ host: '127.0.0.1', port: gwAddr.port, path: req.url, method: req.method, headers }, upRes => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    req.pipe(up);
  });
  edge.on('upgrade', (req, socket, head) => {
    if (req.headers.cookie !== edgeCookie) {
      return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    }
    const headers = { ...req.headers, host: `127.0.0.1:${gwAddr.port}` };
    delete headers.cookie;
    const up = http.request({ host: '127.0.0.1', port: gwAddr.port, path: req.url, method: 'GET', headers });
    up.on('upgrade', (upRes, upSock, upHead) => {
      let raw = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}\r\n`;
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
        raw += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      }
      socket.write(`${raw}\r\n`);
      if (upHead.length) socket.write(upHead);
      if (head.length) upSock.write(head);
      upSock.pipe(socket).pipe(upSock);
    });
    up.on('response', upRes => {
      upRes.resume();
      socket.end(`HTTP/1.1 ${upRes.statusCode} Rejected\r\nConnection: close\r\n\r\n`);
    });
    up.end();
  });
  const edgeAddr = await listen(edge);
  t.after(() => close(edge));

  // 4. Real Self-Host server configured with execution node + edgeCookie.
  const config = {
    enabled: true,
    name: 'probe-native-root',
    url: `http://127.0.0.1:${edgeAddr.port}`,
    privateNetwork: true,
    token: gwToken,
    edgeCookie,
  };
  await writeFile(join(dataDir, 'execution-node.json'), JSON.stringify({ version: 1, revision: 'rev-1', config }));
  await writeFile(join(dataDir, 'execution-active.json'), JSON.stringify({ revision: 'rev-1', config }));

  const selfHost = await createSelfHostServer({ dataDir, publicPort: 0, hostUrl: 'http://127.0.0.1:9' });
  const hostAddr = await selfHost.start(0, '127.0.0.1', 0);
  t.after(() => selfHost.close());

  const device = await selfHost.auth.addDevice('Test Mac', 'macos', () => () => {});
  const origin = `http://127.0.0.1:${hostAddr.port}`;
  const rewritten = selfHost.tickets.rewrite({ vncUrl: 'http://127.0.0.1:6080/vnc.html?path=websockify' }, device.deviceId, origin);
  assert.ok(rewritten.vncUrl.startsWith(`${origin}/vnc/desktop/vnc.html?`));

  // HTTP page load through Self-Host -> Edge -> Gateway -> mockVnc.
  const pageRes = await fetch(rewritten.vncUrl);
  assert.equal(pageRes.status, 200);
  assert.match(await pageRes.text(), /noVNC-ok/);

  // WebSocket upgrade using the rewritten `path` parameter (exact noVNC path).
  const pageUrl = new URL(rewritten.vncUrl);
  const wsPath = pageUrl.searchParams.get('path');
  assert.ok(wsPath.startsWith('/vnc/desktop/websockify?'));

  const firstPayload = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: hostAddr.port,
      path: wsPath,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Protocol': 'binary',
        Origin: origin,
      },
    });
    req.on('upgrade', (_res, sock, head) => {
      let buf = Buffer.from(head);
      const tryRead = () => {
        if (buf.length >= 2) {
          const len = buf[1] & 0x7f;
          if (buf.length >= 2 + len) {
            const text = buf.subarray(2, 2 + len).toString('utf8');
            sock.destroy();
            resolve(text);
          }
        }
      };
      tryRead();
      sock.on('data', chunk => { buf = Buffer.concat([buf, chunk]); tryRead(); });
    });
    req.on('response', res => reject(new Error(`Unexpected HTTP ${res.statusCode}`)));
    req.on('error', reject);
    req.end();
  });
  assert.equal(firstPayload, 'RFB 003.008\n');
});
