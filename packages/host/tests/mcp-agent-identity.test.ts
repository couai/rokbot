import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

/**
 * An MCP server must be able to tell which bot is calling it.
 *
 * `executeTool` accepted only userId/role; the calling agentId never reached
 * the MCP JSON-RPC request, and MCP sessions were keyed by connector only, so
 * every bot shared one Mcp-Session-Id for a stateful server.
 */
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeIdentityMcp(): Promise<{
  url: string;
  agentHeaders: Array<string | undefined>;
  sessionsIssued: number;
}> {
  const agentHeaders: Array<string | undefined> = [];
  let sessionsIssued = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: string; method: string };
    const header = req.headers['x-rokbot-agent-id'];
    agentHeaders.push(Array.isArray(header) ? header[0] : header);

    if (body.method === 'initialize') {
      sessionsIssued += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': `sess-${sessionsIssued}` });
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } })}\n\n`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pong' }] } })}\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return {
    url: `http://127.0.0.1:${addr.port}/mcp/gateway-admin`,
    agentHeaders,
    get sessionsIssued() { return sessionsIssued; },
  };
}

async function setupHost(): Promise<HostServer> {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-mcp-agent-id-'));
  cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const server = createHostServer({ dataDir: path.join(tmpRoot, 'data'), port: 0, forceDemoLlm: true });
  cleanups.push(async () => { await server.stop(); });
  server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
  await server.start(false);
  return server;
}

describe('MCP caller identity (per-bot agent id)', () => {
  it('sends X-RokBot-Agent-Id for the calling bot and isolates sessions per bot', async () => {
    const mcp = await makeIdentityMcp();
    const server = await setupHost();
    server.connectors.installConnector({
      id: 'gateway-admin', name: 'Gateway Admin', kind: 'mcp-http', url: mcp.url,
      tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} }, enabled: true }],
    });

    const a = await server.connectors.executeTool('gateway-admin', 'echo', {}, { agentId: 'bot-a' });
    const b = await server.connectors.executeTool('gateway-admin', 'echo', {}, { agentId: 'bot-b' });
    expect(a.isError).toBeFalsy();
    expect(b.isError).toBeFalsy();
    expect(mcp.agentHeaders).toContain('bot-a');
    expect(mcp.agentHeaders).toContain('bot-b');
    // one MCP session per bot, not one shared per connector
    expect(mcp.sessionsIssued).toBe(2);
  });

  it('keeps the old behaviour when no agentId is passed', async () => {
    const mcp = await makeIdentityMcp();
    const server = await setupHost();
    server.connectors.installConnector({
      id: 'gateway-admin', name: 'Gateway Admin', kind: 'mcp-http', url: mcp.url,
      tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} }, enabled: true }],
    });
    const res = await server.connectors.executeTool('gateway-admin', 'echo', {});
    expect(res.isError).toBeFalsy();
    expect(mcp.agentHeaders.every((h) => h === undefined)).toBe(true);
  });
});
