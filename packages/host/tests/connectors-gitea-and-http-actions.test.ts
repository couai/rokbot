import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyHttpActionProjection, validateDeclarativeHttpActions } from '../src/connectors/http-actions.js';
import { findCatalogItem } from '../src/connectors/catalog.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Gitea/Forgejo preset, custom UI httpActions, and resultsPath/fields trimming (#629)', () => {
  it('exposes the built-in gitea catalog preset with readOnlyHint flags and trimmed fields', () => {
    const gitea = findCatalogItem('gitea');
    expect(gitea).toBeDefined();
    expect(gitea?.kind).toBe('app');
    expect(gitea?.authType).toBe('api-key');
    expect(gitea?.connectionMode).toBe('token');
    expect(gitea?.authFields?.map((f) => f.key)).toEqual(['baseUrl', 'token']);
    expect(gitea?.httpActions?.gitea_list_issues?.fields).toContain('user.login');
    expect(gitea?.defaultTools.find((t) => t.name === 'gitea_list_issues')?.readOnlyHint).toBe(true);
    expect(gitea?.defaultTools.find((t) => t.name === 'gitea_create_comment')?.readOnlyHint).toBe(false);
    expect(gitea?.defaultTools.find((t) => t.name === 'gitea_merge_pr')?.destructiveHint).toBe(true);
  });

  it('validates resultsPath/fields and blocks prototype-pollution segments', () => {
    const valid = validateDeclarativeHttpActions({
      list_items: {
        method: 'GET',
        urlTemplate: '{{config.baseUrl}}/api/v1/items',
        resultsPath: 'data.items',
        fields: ['id', 'title', 'user.login'],
      },
    });
    expect(valid.list_items?.resultsPath).toBe('data.items');
    expect(valid.list_items?.fields).toEqual(['id', 'title', 'user.login']);

    expect(() =>
      validateDeclarativeHttpActions({
        bad: { method: 'GET', urlTemplate: 'https://example.com', resultsPath: '__proto__.polluted' },
      }),
    ).toThrow(/resultsPath/i);
    expect(() =>
      validateDeclarativeHttpActions({
        bad: { method: 'GET', urlTemplate: 'https://example.com', fields: ['constructor.prototype'] },
      }),
    ).toThrow(/fields/i);
    expect(() =>
      validateDeclarativeHttpActions({
        bad: { method: 'GET', urlTemplate: '{{args.url}}/steal' },
      }),
    ).toThrow(/urlTemplate/i);

    const projected = applyHttpActionProjection(
      {
        data: {
          items: [
            { id: 1, title: 'Bug', body: 'x'.repeat(5000), user: { login: 'alice', email: 'secret@example.com' } },
          ],
        },
      },
      valid.list_items!,
    );
    expect(projected).toEqual([{ id: 1, title: 'Bug', user: { login: 'alice' } }]);
  });

  it('executes built-in gitea preset and custom UI http-api connector with secret sealing & SSRF guards', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-gitea-'));
    tmpDirs.push(dataDir);
    const seen: Array<{ url: string; headers: Record<string, string>; method: string; body?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k] = v;
      }
      seen.push({ url, headers, method: String(init?.method ?? 'GET'), body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.includes('/team/missing/')) {
        return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
      }
      if (url.includes('/issues/12/comments')) {
        return new Response(JSON.stringify({ id: 99, body: 'Looks good' }), { status: 201 });
      }
      if (url.includes('/issues')) {
        return new Response(
          JSON.stringify([
            {
              id: 101,
              number: 12,
              title: 'Self-hosted runner issue',
              state: 'open',
              body: 'huge body '.repeat(400),
              user: { login: 'bob', avatar_url: 'https://example.com/a.png' },
              updated_at: '2026-12-30T00:00:00Z',
              html_url: 'https://git.example.com/org/repo/issues/12',
            },
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    };
    const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const server = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: false,
      fetchImpl: mockFetch,
      linkPreviewLookupFn: publicDns,
    });
    servers.push(server);
    await server.start(false);
    const setupRes = await fetch(`${server.url}/admin/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'password123' }),
    });
    expect(setupRes.status).toBe(201);
    const cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const adminHeaders = { Cookie: cookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' };

    // 1. Install Gitea preset + account containing baseUrl & token
    const instGitea = await fetch(`${server.url}/admin/api/connectors`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ catalogId: 'gitea', enabled: true }),
    });
    expect(instGitea.status).toBe(201);
    const acctRes = await fetch(`${server.url}/admin/api/connectors/gitea/accounts`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ label: 'selfhost', baseUrl: 'https://git.example.com', token: 'gitea-secret-123' }),
    });
    expect(acctRes.status).toBe(201);

    const listRes = await server.connectors.executeTool('gitea', 'gitea_list_issues', {
      owner: 'org',
      repo: 'app',
      state: 'open',
      limit: 20,
    });
    expect(listRes.isError).toBeFalsy();
    expect(seen[0]?.url).toBe('https://git.example.com/api/v1/repos/org/app/issues?state=open&limit=20&type=issues');
    expect(seen[0]?.headers.Authorization).toBe('token gitea-secret-123');
    // Body was trimmed by fields projection
    expect(listRes.output).toEqual([
      {
        id: 101,
        number: 12,
        title: 'Self-hosted runner issue',
        state: 'open',
        updated_at: '2026-12-30T00:00:00Z',
        html_url: 'https://git.example.com/org/repo/issues/12',
        user: { login: 'bob' },
      },
    ]);

    const commentRes = await server.connectors.executeTool('gitea', 'gitea_create_comment', {
      owner: 'org',
      repo: 'app',
      index: 12,
      body: 'On it!',
    });
    expect(commentRes.isError).toBeFalsy();
    expect(seen[1]?.method).toBe('POST');
    expect(JSON.parse(seen[1]?.body ?? '{}')).toEqual({ body: 'On it!' });

    // 2. Custom UI http-api connector created via Admin API with httpActions + secret sealing
    const instCustom = await fetch(`${server.url}/admin/api/connectors`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'my-forgejo',
        name: 'My Forgejo',
        kind: 'http-api',
        category: 'custom',
        url: 'https://forgejo.example.com',
        auth: { bearerToken: 'fj-top-secret' },
        headers: { 'X-Custom-Key': 'hdr-secret' },
        httpActions: {
          fj_list_issues: {
            method: 'GET',
            urlTemplate: '{{config.baseUrl}}/api/v1/repos/{{args.owner}}/{{args.repo}}/issues',
            fields: ['number', 'title'],
          },
        },
      }),
    });
    expect(instCustom.status).toBe(201);
    const customBody = (await instCustom.json()) as { connector: { tools: Array<{ name: string }>; config: Record<string, unknown> } };
    expect(customBody.connector.tools.map((t) => t.name)).toContain('fj_list_issues');
    // Secrets never leak into config_json
    expect(customBody.connector.config.headers).toBeUndefined();

    const customExec = await server.connectors.executeTool('my-forgejo', 'fj_list_issues', {
      owner: 'team',
      repo: 'core',
    });
    expect(customExec.isError).toBeFalsy();
    expect(seen[2]?.headers.Authorization).toBe('Bearer fj-top-secret');
    expect(customExec.output).toEqual([{ number: 12, title: 'Self-hosted runner issue' }]);

    // Error responses are preserved unmodified (not stripped by fields)
    const errExec = await server.connectors.executeTool('my-forgejo', 'fj_list_issues', {
      owner: 'team',
      repo: 'missing',
    });
    expect(errExec.isError).toBe(true);
    expect(errExec.output).toEqual({ error: 'Not Found' });
  });

  it('validates description/parameters/readOnlyHint, warns on unknown fields, synthesizes schemas, and refreshes on updateConnector (#736)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const validated = validateDeclarativeHttpActions({
        list_items: {
          method: 'GET',
          urlTemplate: '{{config.baseUrl}}/api/v1/items',
          description: 'List items filtered by status',
          readOnlyHint: false,
          parameters: {
            type: 'object',
            required: ['status'],
            properties: {
              status: { type: 'string', enum: ['open', 'closed'] },
            },
          },
          futureHint: 'should-warn-not-throw',
        },
      });
      expect(validated.list_items?.description).toBe('List items filtered by status');
      expect(validated.list_items?.readOnlyHint).toBe(false);
      expect(validated.list_items?.parameters).toEqual({
        type: 'object',
        required: ['status'],
        properties: {
          status: { type: 'string', enum: ['open', 'closed'] },
        },
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('futureHint');
    } finally {
      warnSpy.mockRestore();
    }

    expect(() =>
      validateDeclarativeHttpActions({
        bad: { method: 'GET', urlTemplate: 'https://example.com', parameters: ['not-an-object'] },
      }),
    ).toThrow(/parameters/i);
    expect(() =>
      validateDeclarativeHttpActions({
        bad: {
          method: 'GET',
          urlTemplate: 'https://example.com',
          parameters: { type: 'object', properties: { blob: { type: 'string', description: 'x'.repeat(33 * 1024) } } },
        },
      }),
    ).toThrow(/parameters/i);
    expect(() =>
      validateDeclarativeHttpActions({
        bad: { method: 'GET', urlTemplate: 'https://example.com', description: 'x'.repeat(1001) },
      }),
    ).toThrow(/description/i);
    expect(() =>
      validateDeclarativeHttpActions({
        bad: { method: 'GET', urlTemplate: 'https://example.com', readOnlyHint: 'yes' },
      }),
    ).toThrow(/readOnlyHint/i);
    expect(() =>
      validateDeclarativeHttpActions({
        bad: { method: 'POST', urlTemplate: 'https://example.com/items', readOnlyHint: true },
      }),
    ).toThrow(/readOnlyHint=true is only allowed for GET/i);

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-http-actions-736-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    servers.push(server);
    await server.start(false);

    const setupRes = await fetch(`${server.url}/admin/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'password123' }),
    });
    expect(setupRes.status).toBe(201);
    const cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const adminHeaders = { Cookie: cookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' };

    // 1. Install custom http-api connector with parameters, description, readOnlyHint, and fallback action
    const installRes = await fetch(`${server.url}/admin/api/connectors`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'custom-tracker',
        name: 'Custom Tracker',
        kind: 'http-api',
        category: 'custom',
        url: 'https://tracker.example.com',
        httpActions: {
          search_items: {
            method: 'GET',
            urlTemplate: '{{config.baseUrl}}/api/v1/items/search?q={{args.q}}',
            description: 'Search tracker items by query',
            readOnlyHint: true,
            parameters: {
              type: 'object',
              required: ['q'],
              properties: { q: { type: 'string' } },
            },
          },
          legacy_ping: {
            method: 'GET',
            urlTemplate: '{{config.baseUrl}}/ping',
          },
        },
      }),
    });
    expect(installRes.status).toBe(201);
    const installed = (await installRes.json()) as {
      connector: {
        tools: Array<{ name: string; description: string; readOnlyHint?: boolean; inputSchema: Record<string, unknown> }>;
      };
    };
    const searchTool = installed.connector.tools.find((t) => t.name === 'search_items');
    expect(searchTool).toMatchObject({
      name: 'search_items',
      description: 'Search tracker items by query',
      readOnlyHint: true,
      inputSchema: {
        type: 'object',
        required: ['q'],
        properties: { q: { type: 'string' } },
      },
    });
    const pingTool = installed.connector.tools.find((t) => t.name === 'legacy_ping');
    expect(pingTool).toMatchObject({
      name: 'legacy_ping',
      description: 'Declarative GET HTTP action',
      readOnlyHint: true,
      inputSchema: { type: 'object', properties: {} },
    });

    // 2. updateConnector refreshes tools when httpActions changes (even when tools_json was non-empty)
    const updateRes = await fetch(`${server.url}/admin/api/connectors/custom-tracker`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        httpActions: {
          search_items: {
            method: 'GET',
            urlTemplate: '{{config.baseUrl}}/api/v2/items/search?q={{args.q}}&limit={{args.limit}}',
            description: 'Search tracker items v2',
            readOnlyHint: false,
            parameters: {
              type: 'object',
              required: ['q', 'limit'],
              properties: { q: { type: 'string' }, limit: { type: 'number' } },
            },
          },
          create_item: {
            method: 'POST',
            urlTemplate: '{{config.baseUrl}}/api/v1/items',
            description: 'Create a tracker item',
            parameters: {
              type: 'object',
              required: ['title'],
              properties: { title: { type: 'string' } },
            },
          },
        },
      }),
    });
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as {
      connector: {
        tools: Array<{ name: string; description: string; readOnlyHint?: boolean; inputSchema: Record<string, unknown> }>;
      };
    };
    expect(updated.connector.tools.map((t) => t.name)).toEqual(['search_items', 'create_item']);
    expect(updated.connector.tools.find((t) => t.name === 'search_items')).toMatchObject({
      description: 'Search tracker items v2',
      readOnlyHint: false,
      inputSchema: {
        type: 'object',
        required: ['q', 'limit'],
        properties: { q: { type: 'string' }, limit: { type: 'number' } },
      },
    });
    expect(updated.connector.tools.find((t) => t.name === 'create_item')).toMatchObject({
      description: 'Create a tracker item',
      readOnlyHint: false,
      inputSchema: {
        type: 'object',
        required: ['title'],
        properties: { title: { type: 'string' } },
      },
    });

    // 3. Plugin connector pack with httpActions (no defaultTools) exposes synthesized tools in catalog & on install
    const packRes = await fetch(`${server.url}/admin/api/connectors/plugins/install`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        manifest: {
          id: 'notes-api-pack',
          name: 'Notes API Pack',
          version: '1.0.0',
          connectors: [
            {
              id: 'notes-api',
              name: 'Notes API',
              category: 'office',
              authType: 'bearer',
              httpActions: {
                notes_query: {
                  method: 'GET',
                  urlTemplate: 'https://notes.example.com/api/search',
                  description: 'Query remote notes',
                  parameters: {
                    type: 'object',
                    required: ['tag'],
                    properties: { tag: { type: 'string' } },
                  },
                },
              },
            },
          ],
        },
      }),
    });
    expect(packRes.status).toBe(201);
    const catalogEntry = server.connectors.findCatalogEntry('notes-api');
    expect(catalogEntry?.defaultTools).toHaveLength(1);
    expect(catalogEntry?.defaultTools[0]).toMatchObject({
      name: 'notes_query',
      description: 'Query remote notes',
      readOnlyHint: true,
      inputSchema: {
        type: 'object',
        required: ['tag'],
        properties: { tag: { type: 'string' } },
      },
    });
    const instPackConn = server.connectors.installConnector({ catalogId: 'notes-api' });
    expect(instPackConn.tools[0]).toMatchObject({
      name: 'notes_query',
      description: 'Query remote notes',
      readOnlyHint: true,
      inputSchema: {
        type: 'object',
        required: ['tag'],
        properties: { tag: { type: 'string' } },
      },
    });
  });
});
