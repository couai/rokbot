import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

/**
 * Streamable-HTTP MCP servers (e.g. an MCP gateway) issue an `Mcp-Session-Id`
 * on `initialize` and reject every other request that does not carry it with
 * HTTP 400 "Bad Request: no valid session ID provided".
 *
 * RokBot calls `initialize` only from testConnector(), so after a Host restart
 * the in-memory session map is empty and every tools/call fails with that 400.
 */
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeStatefulMcp(): Promise<{
  url: string;
  requests: string[];
  sessionsIssued: number;
  invalidateSessions: () => void;
}> {
  const requests: string[] = [];
  let sessionsIssued = 0;
  const valid = new Set<string>();
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: string; method: string };
    requests.push(body.method);

    if (body.method === 'initialize') {
      sessionsIssued += 1;
      const sid = `sess-${sessionsIssued}`;
      valid.add(sid);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Mcp-Session-Id': sid,
      });
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } })}\n\n`);
      return;
    }

    const sid = req.headers['mcp-session-id'];
    if (!sid || !valid.has(String(sid))) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: no valid session ID provided' }, id: null }));
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }] } })}\n\n`);
      return;
    }
    if (body.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pong' }] } })}\n\n`);
      return;
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32601, message: 'unknown method' }, id: null }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return {
    url: `http://127.0.0.1:${addr.port}/mcp/gateway-admin`,
    requests,
    get sessionsIssued() { return sessionsIssued; },
    invalidateSessions() { valid.clear(); },
  };
}

async function setupHost(): Promise<HostServer> {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-mcp-session-'));
  cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const server = createHostServer({ dataDir: path.join(tmpRoot, 'data'), port: 0, forceDemoLlm: true });
  cleanups.push(async () => { await server.stop(); });
  server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
  await server.start(false);
  return server;
}

describe('stateful streamable-HTTP MCP: tools/call without a session (#gateway)', () => {
  it('initializes a session on demand and then succeeds', async () => {
    const mcp = await makeStatefulMcp();
    const server = await setupHost();
    server.connectors.installConnector({
      id: 'gateway-admin', name: 'Gateway Admin', kind: 'mcp-http', url: mcp.url,
      tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} }, enabled: true }],
    });

    const res = await server.connectors.executeTool('gateway-admin', 'echo', {});
    expect(res.isError).toBeFalsy();
    expect(JSON.stringify(res.output)).toContain('pong');
    expect(mcp.requests).toContain('initialize');
  });

  it('recovers when the server drops a stale session (400 no valid session)', async () => {
    const mcp = await makeStatefulMcp();
    const server = await setupHost();
    server.connectors.installConnector({
      id: 'gateway-admin', name: 'Gateway Admin', kind: 'mcp-http', url: mcp.url,
      tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} }, enabled: true }],
    });

    const first = await server.connectors.executeTool('gateway-admin', 'echo', {});
    expect(first.isError).toBeFalsy();

    mcp.invalidateSessions();
    const second = await server.connectors.executeTool('gateway-admin', 'echo', {});
    expect(second.isError).toBeFalsy();
    expect(JSON.stringify(second.output)).toContain('pong');
  });

  it('calls initialize only once on a stateless server (no Mcp-Session-Id returned)', async () => {
    const methods: string[] = [];
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: string; method: string };
      methods.push(body.method);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (body.method === 'initialize') {
        res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } })}\n\n`);
        return;
      }
      if (body.method === 'tools/list') {
        res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }] } })}\n\n`);
        return;
      }
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pong' }] } })}\n\n`);
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));

    const server = await setupHost();
    server.connectors.installConnector({
      id: 'stateless-mcp', name: 'Stateless', kind: 'mcp-http', url: `http://127.0.0.1:${port}/mcp`,
      tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} }, enabled: true }],
    });

    for (let i = 0; i < 3; i++) {
      const res = await server.connectors.executeTool('stateless-mcp', 'echo', {});
      expect(res.isError).toBeFalsy();
    }
    expect(methods.filter((m) => m === 'initialize')).toHaveLength(1);
  });
});
