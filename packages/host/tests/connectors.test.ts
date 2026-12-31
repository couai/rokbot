import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostHttpClient, normaliseTranscript } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { uuid } from '../src/util/ids.js';

describe('Connectors Engine, Local MCPs, Remote SSE MCP, OAuth Accounts & Permissions', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  let client: HostHttpClient;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-conn-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const paired = server.auth.pair(
      { deviceName: 'Desktop', platform: 'desktop', clientDeviceId: 'desk-1', password: 'password123' },
      server.url,
    );
    token = paired.token;
    client = new HostHttpClient({ baseUrl: server.url, token });
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('lists 4 local MCP presets and 22+ OAuth apps across 7 categories (without cua-driver fake connector)', async () => {
    const res = await fetch(`${server.url}/local/connectors/catalog`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      items: { id: string; category: string }[];
      categories: string[];
    };
    expect(json.ok).toBe(true);
    const ids = new Set(json.items.map((i) => i.id));
    expect(ids.has('cua-driver')).toBe(false);
    for (const preset of ['mcp-filesystem', 'mcp-git', 'mcp-sqlite', 'mcp-fetch']) {
      expect(ids.has(preset)).toBe(true);
    }
    for (const cat of ['office', 'comm', 'dev', 'data', 'sales', 'finance', 'design']) {
      expect(json.items.some((i) => i.category === cat)).toBe(true);
    }
    expect(json.items.length).toBeGreaterThanOrEqual(26);
  });

  it('executes mcp-filesystem with strict jail & symlink escape rejection, mcp-git, mcp-sqlite, and SSRF-guarded mcp-fetch', async () => {
    const jailDir = path.join(tmpDir, 'jail');
    fs.mkdirSync(jailDir, { recursive: true });
    const outsideFile = path.join(tmpDir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'TOP_SECRET');
    fs.symlinkSync(outsideFile, path.join(jailDir, 'escape-link.txt'));

    // 1. mcp-filesystem
    server.connectors.installConnector({
      catalogId: 'mcp-filesystem',
      config: { rootDir: jailDir },
    });
    const wRes = await server.connectors.executeTool('mcp-filesystem', 'fs_write_file', {
      path: 'hello/notes.txt',
      content: 'RokBot Cleanroom MCP\nLine 2',
    });
    expect(wRes.isError).toBeFalsy();

    const lRes = await server.connectors.executeTool('mcp-filesystem', 'fs_list_dir', { path: '.' });
    expect(JSON.stringify(lRes.output)).toContain('hello');

    const rRes = await server.connectors.executeTool('mcp-filesystem', 'fs_read_file', { path: 'hello/notes.txt' });
    expect((rRes.output as { content: string }).content).toContain('RokBot Cleanroom MCP');

    const sRes = await server.connectors.executeTool('mcp-filesystem', 'fs_search', { query: 'Cleanroom' });
    expect((sRes.output as { matches: unknown[] }).matches.length).toBeGreaterThanOrEqual(1);

    // Traversal & symlink escape blocked
    const travRes = await server.connectors.executeTool('mcp-filesystem', 'fs_read_file', { path: '../secret.txt' });
    expect(travRes.isError).toBe(true);
    const symRes = await server.connectors.executeTool('mcp-filesystem', 'fs_read_file', { path: 'escape-link.txt' });
    expect(symRes.isError).toBe(true);

    // 2. mcp-git (real temp git repo)
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@rokbot.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# RokBot\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init commit'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# RokBot Updated\n');

    server.connectors.installConnector({ catalogId: 'mcp-git', config: { repoDir } });
    const gitStatus = await server.connectors.executeTool('mcp-git', 'git_status', {});
    expect((gitStatus.output as { status: string }).status).toContain('README.md');
    const gitLog = await server.connectors.executeTool('mcp-git', 'git_log', { limit: 5 });
    expect((gitLog.output as { commits: string[] }).commits[0]).toContain('init commit');
    const gitDiff = await server.connectors.executeTool('mcp-git', 'git_diff', {});
    expect((gitDiff.output as { diff: string }).diff).toContain('RokBot Updated');

    // 3. mcp-sqlite (read-only SELECT only)
    const sqlitePath = path.join(tmpDir, 'sample.db');
    const sdb = new Database(sqlitePath);
    sdb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items (name) VALUES ('alpha'), ('beta');");
    sdb.close();
    server.connectors.installConnector({ catalogId: 'mcp-sqlite', config: { dbPath: sqlitePath } });
    const tables = await server.connectors.executeTool('mcp-sqlite', 'sqlite_list_tables', {});
    expect(JSON.stringify(tables.output)).toContain('items');
    const qOk = await server.connectors.executeTool('mcp-sqlite', 'sqlite_query', { sql: 'SELECT name FROM items ORDER BY id' });
    expect((qOk.output as { rowCount: number }).rowCount).toBe(2);
    const qDrop = await server.connectors.executeTool('mcp-sqlite', 'sqlite_query', { sql: 'DROP TABLE items' });
    expect(qDrop.isError).toBe(true);

    // 4. mcp-fetch SSRF guard
    const mockTarget = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok-local');
    });
    await new Promise<void>((r) => mockTarget.listen(0, '127.0.0.1', r));
    const port = (mockTarget.address() as { port: number }).port;
    try {
      server.connectors.installConnector({ catalogId: 'mcp-fetch', config: { allowLocalhost: false } });
      const blockedLocal = await server.connectors.executeTool('mcp-fetch', 'http_fetch', {
        url: `http://127.0.0.1:${port}/`,
      });
      expect(blockedLocal.isError).toBe(true);
      expect(JSON.stringify(blockedLocal.output)).toMatch(/SSRF/i);

      const blockedMeta = await server.connectors.executeTool('mcp-fetch', 'http_fetch', {
        url: 'http://169.254.169.254/latest/meta-data/',
      });
      expect(blockedMeta.isError).toBe(true);

      const blockedPrivate = await server.connectors.executeTool('mcp-fetch', 'http_fetch', {
        url: 'http://10.0.0.5/internal',
      });
      expect(blockedPrivate.isError).toBe(true);

      server.connectors.updateConnector('mcp-fetch', { config: { allowLocalhost: true } });
      const allowedLocal = await server.connectors.executeTool('mcp-fetch', 'http_fetch', {
        url: `http://127.0.0.1:${port}/`,
      });
      expect(allowedLocal.isError).toBeFalsy();
      expect((allowedLocal.output as { body: string }).body).toBe('ok-local');
    } finally {
      await new Promise<void>((r) => mockTarget.close(() => r()));
    }
  });

  it('allows private-network endpoints only for global MCP connectors', async () => {
    const calls: string[] = [];
    (server.connectors as unknown as { fetchImpl: typeof fetch }).fetchImpl = async (input) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 'test', result: { ok: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    server.connectors.installConnector({
      id: 'global-lan-mcp',
      name: 'Global LAN MCP',
      kind: 'mcp-http',
      url: 'http://192.168.1.170:18790/mcp',
    });
    const globalResult = await server.connectors.executeTool('global-lan-mcp', 'ping', {});
    expect(globalResult.isError).toBeFalsy();
    // initialize (lazy MCP session bootstrap) + the tools/call itself
    expect(calls).toEqual(['http://192.168.1.170:18790/mcp', 'http://192.168.1.170:18790/mcp']);

    server.connectors.installConnector({
      id: 'tenant-lan-mcp',
      name: 'Tenant LAN MCP',
      kind: 'mcp-http',
      url: 'http://192.168.1.170:18790/mcp',
      ownerUserId: 'member-1',
    });
    const tenantResult = await server.connectors.executeTool('tenant-lan-mcp', 'ping', {});
    expect(tenantResult.isError).toBe(true);
    expect(JSON.stringify(tenantResult.output)).toMatch(/SSRF blocked/);
    expect(calls).toHaveLength(2);
  });

  it('discovers and executes remote HTTP/SSE MCP tools, manages OAuth accounts, and imports/exports rokbot-app packages', async () => {
    const mcpServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: string; method: string; params?: Record<string, unknown> };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (body.method === 'initialize') {
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05' } })}\n\n`);
      } else if (body.method === 'tools/list') {
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [{ name: 'remote_echo', description: 'Echo input text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }],
            },
          })}\n\n`,
        );
      } else if (body.method === 'tools/call') {
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { echoed: (body.params?.arguments as { text?: string })?.text ?? '' },
          })}\n\n`,
        );
      }
      res.end();
    });
    await new Promise<void>((r) => mcpServer.listen(0, '127.0.0.1', r));
    const port = (mcpServer.address() as { port: number }).port;

    try {
      const instRes = await fetch(`${server.url}/local/connectors`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'remote-demo', name: 'Remote SSE MCP', kind: 'mcp-sse', url: `http://127.0.0.1:${port}/mcp` }),
      });
      expect(instRes.status).toBe(201);

      const testRes = await fetch(`${server.url}/local/connectors/remote-demo/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      const testJson = (await testRes.json()) as { ok: boolean; toolCount: number };
      expect(testJson.ok).toBe(true);
      expect(testJson.toolCount).toBe(1);

      const execOut = await server.connectors.executeTool('remote-demo', 'remote_echo', { text: 'hello sse' });
      expect((execOut.output as { echoed: string }).echoed).toBe('hello sse');

      // OAuth multi-account flow (demo OAuth + real PAT)
      await fetch(`${server.url}/local/connectors`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ catalogId: 'github' }),
      });
      const a1 = await fetch(`${server.url}/local/connectors/github/accounts`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Demo Work', demo: true }),
      });
      expect(a1.status).toBe(201);
      const acct1 = ((await a1.json()) as { account: { id: string } }).account;

      const renameRes = await fetch(`${server.url}/local/connectors/github/accounts/${acct1.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Renamed Work' }),
      });
      expect(((await renameRes.json()) as { account: { label: string } }).account.label).toBe('Renamed Work');

      const delRes = await fetch(`${server.url}/local/connectors/github/accounts/${acct1.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(delRes.status).toBe(200);

      // Export & Import rokbot-app
      const expRes = await fetch(`${server.url}/local/connectors/remote-demo/export`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const pkg = (await expRes.json()) as { id: string; connectors: string[] };
      expect(pkg.id).toBe('remote-demo');

      await fetch(`${server.url}/local/connectors/remote-demo`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const impRes = await fetch(`${server.url}/local/connectors/import`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(pkg),
      });
      expect(impRes.status).toBe(200);
      expect(server.connectors.getConnector('remote-demo')).toBeTruthy();
    } finally {
      await new Promise<void>((r) => mcpServer.close(() => r()));
    }
  });

  it('enforces per-bot allow | ask | deny permissions, auto-approve rules, audit log, and executes real MCP tool on Approve', async () => {
    const jailDir = path.join(tmpDir, 'bot-ws');
    fs.mkdirSync(jailDir, { recursive: true });
    fs.writeFileSync(path.join(jailDir, 'manifest.json'), '{"ok":true}');
    server.connectors.installConnector({ catalogId: 'mcp-filesystem', config: { rootDir: jailDir } });

    // Set per-bot permission to 'ask' for fs_list_dir
    const permRes = await fetch(`${server.url}/local/agents/main/tool-permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultLevel: 'ask', tools: { fs_list_dir: 'ask' } }),
    });
    expect(permRes.status).toBe(200);

    // Prompt triggers Demo LLM -> fs_list_dir -> paused with awaitingUserResponse approval card
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'list files via mcp' });
    await server.kernel.drainAgent('main');

    const agentMid = server.db.getAgentRecord('main')!;
    expect(agentMid.awaitingUserResponse).toBeTruthy();

    const tail1 = normaliseTranscript((await client.getAgentTranscriptTail({ id: 'main' })).entries);
    const apr = tail1.find((e) => e.kind === 'approval' && (e as { status: string }).status === 'pending') as { id: string };
    expect(apr).toBeTruthy();

    // Approve -> executes real fs_list_dir and appends tool-result + summary
    await client.resolveApproval({
      agentId: 'main',
      entryId: apr.id,
      approvalType: 'connector-grant',
      decision: 'allow',
    });

    const tail2 = (await client.getAgentTranscriptTail({ id: 'main' })).entries;
    const tr = tail2.find((e) => e.kind === 'tool-result') as { output: unknown };
    expect(tr).toBeTruthy();
    expect(JSON.stringify(tr.output)).toContain('manifest.json');

    const audit = server.connectors.listAutoApproveAudit('main', 20);
    expect(audit.some((a) => a.toolName === 'fs_list_dir' && a.decision === 'ask')).toBe(true);
  });

  it('supports POST /local/connectors/:id/authorize and GET /oauth/callback HTML postMessage + Accept JSON negotiation', async () => {
    Object.assign(server.oauth as unknown as Record<string, unknown>, {
      fetchImpl: async () =>
        new Response(JSON.stringify({ access_token: 'notion-real-tok', refresh_token: 'notion-ref', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    const authRes = await fetch(`${server.url}/local/connectors/notion/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        authorizeUrl: 'https://oauth.example.com/authorize',
        tokenUrl: 'https://oauth.example.com/token',
        clientId: 'client-notion-123',
        scopes: ['read'],
      }),
    });
    expect(authRes.status).toBe(200);
    const authJson = (await authRes.json()) as {
      ok: boolean;
      connectorId: string;
      state: string;
      authorizeUrl: string;
      authUrl: string;
      codeChallengeMethod: string;
    };
    expect(authJson.ok).toBe(true);
    expect(authJson.connectorId).toBe('notion');
    expect(authJson.codeChallengeMethod).toBe('S256');
    expect(authJson.authorizeUrl).toBe(authJson.authUrl);
    expect(authJson.authorizeUrl).toContain('state=');

    const cbHtmlRes = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(authJson.state)}&code=notion-auth-code`,
      { headers: { Accept: 'text/html' } },
    );
    expect(cbHtmlRes.status).toBe(200);
    expect(cbHtmlRes.headers.get('content-type')).toContain('text/html');
    const html = await cbHtmlRes.text();
    expect(html).toContain('rokbot-oauth-callback');
    expect(html).toContain('rokbot://oauth/callback?');
    expect(html).toContain('notion');

    const authRes2 = await fetch(`${server.url}/local/connectors/notion/authorize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        authorizeUrl: 'https://oauth.example.com/authorize',
        tokenUrl: 'https://oauth.example.com/token',
        clientId: 'client-notion-123',
      }),
    });
    const authJson2 = (await authRes2.json()) as { state: string };
    const cbJsonRes = await fetch(
      `${server.url}/oauth/callback?state=${encodeURIComponent(authJson2.state)}&code=notion-json-code`,
      { headers: { Accept: 'application/json' } },
    );
    expect(cbJsonRes.status).toBe(200);
    const cbJson = (await cbJsonRes.json()) as { ok: boolean; connectorId: string; accountId: string };
    expect(cbJson.ok).toBe(true);
    expect(cbJson.connectorId).toBe('notion');
    expect(cbJson.accountId).toBeTruthy();
  });
});
