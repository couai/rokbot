import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '../src/kernel/providers/types.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { validatePluginManifest } from '../src/plugins/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34' }];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function bootServer(fetchImpl?: FetchLike) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-http-op-736-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm: false,
    fetchImpl,
    linkPreviewLookupFn: PUBLIC_DNS_LOOKUP,
  });
  servers.push(server);
  await server.start(false);
  const adminUser = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  const memberUser = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'password123',
    role: 'member',
  });
  const mainBot = server.db.getAgentRecord('main')!;
  server.db.insertAgent({
    ...mainBot,
    id: 'alice-bot',
    ownerUserId: memberUser.id,
    name: 'AliceBot',
    title: 'Alice Bot',
    description: '',
    isActive: true,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  });
  return { server, adminUser, memberUser };
}

describe('Issue #736 Plan A: unified declarative http.request tools', () => {
  it('validates http.request handlers and rejects unsafe URLs, methods, and template references', () => {
    const baseManifest = {
      id: 'valid-http-plugin',
      apiVersion: 3,
      name: { zh: 'HTTP 插件', en: 'HTTP Plugin' },
      version: '1.0.0',
      category: 'development',
      permissions: ['tools:register', 'network:outbound'],
    };

    const valid = validatePluginManifest({
      ...baseManifest,
      tools: [
        {
          name: 'get_default_ro',
          description: 'GET defaults to readOnlyHint=true',
          parameters: { type: 'object', properties: { id: { type: 'string' } } },
          handler: {
            op: 'http.request',
            connector: 'My-Gitea',
            method: 'GET',
            urlTemplate: '{{config.baseUrl}}/api/v1/items/{{args.id}}',
          },
        },
        {
          name: 'get_side_effect',
          description: 'GET with explicit readOnlyHint=false override',
          readOnlyHint: false,
          parameters: { type: 'object', properties: {} },
          handler: {
            op: 'http.request',
            connector: 'my-gitea',
            method: 'GET',
            urlTemplate: 'https://api.example.com/trigger',
          },
        },
        {
          name: 'post_readonly_search',
          description: 'POST search with explicit readOnlyHint=true override',
          readOnlyHint: true,
          parameters: {
            type: 'object',
            required: ['q'],
            properties: { q: { type: 'string' } },
          },
          handler: {
            op: 'http.request',
            method: 'POST',
            urlTemplate: 'https://api.example.com/search',
            bodyTemplate: { query: '{{args.q}}' },
          },
        },
      ],
    });

    expect(valid.tools?.[0]?.readOnlyHint).toBe(true);
    expect(valid.tools?.[0]?.handler).toMatchObject({ op: 'http.request', connector: 'my-gitea', method: 'GET' });
    expect(valid.tools?.[1]?.readOnlyHint).toBe(false);
    expect(valid.tools?.[2]?.readOnlyHint).toBe(true);

    // Rejects leading {{args.url}} (SSRF prevention)
    expect(() =>
      validatePluginManifest({
        ...baseManifest,
        tools: [
          {
            name: 'bad_url',
            description: 'Bad URL template',
            parameters: { type: 'object', properties: {} },
            handler: { op: 'http.request', method: 'GET', urlTemplate: '{{args.url}}/items' },
          },
        ],
      }),
    ).toThrow(/urlTemplate/);

    // Rejects ftp:// scheme
    expect(() =>
      validatePluginManifest({
        ...baseManifest,
        tools: [
          {
            name: 'bad_scheme',
            description: 'Bad scheme',
            parameters: { type: 'object', properties: {} },
            handler: { op: 'http.request', method: 'GET', urlTemplate: 'ftp://example.com/file' },
          },
        ],
      }),
    ).toThrow(/urlTemplate/);

    // Rejects invalid HTTP method
    expect(() =>
      validatePluginManifest({
        ...baseManifest,
        tools: [
          {
            name: 'bad_method',
            description: 'Bad method',
            parameters: { type: 'object', properties: {} },
            handler: { op: 'http.request', method: 'TRACE', urlTemplate: 'https://example.com/items' },
          },
        ],
      }),
    ).toThrow(/method/i);

    // Rejects prototype pollution or non-args/config dotted template references
    expect(() =>
      validatePluginManifest({
        ...baseManifest,
        tools: [
          {
            name: 'bad_tpl_proto',
            description: 'Unsafe template key',
            parameters: { type: 'object', properties: {} },
            handler: {
              op: 'http.request',
              method: 'POST',
              urlTemplate: 'https://example.com/items',
              bodyTemplate: { x: '{{args.__proto__}}' },
            },
          },
        ],
      }),
    ).toThrow(/unsafe template reference/i);

    expect(() =>
      validatePluginManifest({
        ...baseManifest,
        tools: [
          {
            name: 'bad_tpl_env',
            description: 'Unknown namespace reference',
            parameters: { type: 'object', properties: {} },
            handler: {
              op: 'http.request',
              method: 'GET',
              urlTemplate: 'https://example.com/items',
              queryParams: { token: '{{env.SECRET}}' },
            },
          },
        ],
      }),
    ).toThrow(/args\.<name> or config\.<key>/i);

    // Rejects CRLF in headers, bad resultsPath, non-boolean readOnlyHint, oversized parameters
    expect(() =>
      validatePluginManifest({
        ...baseManifest,
        tools: [
          {
            name: 'bad_header',
            description: 'CRLF header',
            parameters: { type: 'object', properties: {} },
            handler: {
              op: 'http.request',
              method: 'GET',
              urlTemplate: 'https://example.com/items',
              headers: { 'X-Test': 'ok\r\nInjected: bad' },
            },
          },
        ],
      }),
    ).toThrow(/control characters/i);

    expect(() =>
      validatePluginManifest({
        ...baseManifest,
        tools: [
          {
            name: 'bad_results_path',
            description: 'Bad resultsPath',
            parameters: { type: 'object', properties: {} },
            handler: {
              op: 'http.request',
              method: 'GET',
              urlTemplate: 'https://example.com/items',
              resultsPath: 'data.constructor',
            },
          },
        ],
      }),
    ).toThrow(/resultsPath/i);

    expect(() =>
      validatePluginManifest({
        ...baseManifest,
        tools: [
          {
            name: 'bad_ro',
            description: 'Non-boolean readOnlyHint',
            readOnlyHint: 'yes',
            parameters: { type: 'object', properties: {} },
            handler: { op: 'http.request', method: 'GET', urlTemplate: 'https://example.com/items' },
          },
        ],
      }),
    ).toThrow(/readOnlyHint/i);

    expect(() =>
      validatePluginManifest({
        ...baseManifest,
        tools: [
          {
            name: 'huge_params',
            description: 'Oversized params',
            parameters: {
              type: 'object',
              properties: { blob: { type: 'string', description: 'a'.repeat(33 * 1024) } },
            },
            handler: { op: 'http.request', method: 'GET', urlTemplate: 'https://example.com/items' },
          },
        ],
      }),
    ).toThrow(/parameters/i);
  });

  it('executes tools[].handler.op="http.request" end-to-end with shared connector auth, schema exposure, {{args.*}} expansion, and readOnlyHint overrides', async () => {
    const requests: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = String(init?.method ?? 'GET').toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === 'string' ? init.body : undefined;
      requests.push({ url, method, headers, body });

      if (method === 'GET' && url.includes('/api/v1/repos/acme/app/issues')) {
        return jsonResponse({
          items: [
            { number: 42, title: 'Unified HTTP op', state: 'open', secretInternal: 'omit-me' },
          ],
        });
      }
      if (method === 'POST' && url.endsWith('/api/v1/repos/acme/app/issues')) {
        return jsonResponse({
          issue: { number: 43, html_url: 'https://gitea.example.com/acme/app/issues/43', rawNoise: 'drop' },
        }, 201);
      }
      if (method === 'GET' && url === 'https://public.example.com/ping?v=1') {
        return jsonResponse({ pong: true });
      }
      return jsonResponse({ error: 'Not Found' }, 404);
    };

    const { server, adminUser, memberUser } = await bootServer(mockFetch);
    const engine = getPluginEngine(server.db, { bus: server.bus, fetchImpl: mockFetch });

    engine.createCustomPlugin({
      manifest: {
        id: 'gitea-v3-unified',
        apiVersion: 3,
        name: { zh: 'Gitea 统一插件', en: 'Gitea Unified' },
        description: { zh: '测试统一 http.request 工具', en: 'Test unified http.request tools' },
        version: '1.0.0',
        author: 'Test',
        category: 'development',
        icon: 'git-branch',
        permissions: ['tools:register', 'network:outbound'],
        connectors: [
          {
            id: 'my-gitea',
            name: 'My Gitea',
            category: 'dev',
            authType: 'api-key',
            authFields: [
              { key: 'baseUrl', label: 'Base URL', type: 'url', required: true },
              { key: 'token', label: 'Token', type: 'password', required: true },
            ],
          },
        ],
        tools: [
          {
            name: 'gitea_v3_list_issues',
            description: 'List issues from a repository',
            parameters: {
              type: 'object',
              required: ['owner', 'repo'],
              properties: {
                owner: { type: 'string' },
                repo: { type: 'string' },
                state: { type: 'string', enum: ['open', 'closed'] },
              },
            },
            handler: {
              op: 'http.request',
              connector: 'my-gitea',
              method: 'GET',
              urlTemplate: '{{config.baseUrl}}/api/v1/repos/{{args.owner}}/{{args.repo}}/issues',
              queryParams: { state: '{{args.state}}' },
              authPlacement: 'header',
              authHeaderName: 'Authorization',
              authPrefix: 'token ',
              resultsPath: 'items',
              fields: ['number', 'title', 'state'],
            },
          },
          {
            name: 'gitea_v3_create_issue',
            description: 'Create a Gitea issue',
            parameters: {
              type: 'object',
              required: ['owner', 'repo', 'title'],
              properties: {
                owner: { type: 'string' },
                repo: { type: 'string' },
                title: { type: 'string' },
                body: { type: 'string' },
              },
            },
            handler: {
              op: 'http.request',
              connector: 'my-gitea',
              method: 'POST',
              urlTemplate: '{{config.baseUrl}}/api/v1/repos/{{args.owner}}/{{args.repo}}/issues',
              bodyTemplate: { title: '{{args.title}}', body: '{{args.body}}' },
              authPlacement: 'header',
              authHeaderName: 'Authorization',
              authPrefix: 'token ',
              resultsPath: 'issue',
              fields: ['number', 'html_url'],
            },
          },
          {
            name: 'gitea_v3_get_side_effect',
            description: 'GET endpoint with side effects',
            readOnlyHint: false,
            parameters: { type: 'object', properties: {} },
            handler: {
              op: 'http.request',
              method: 'GET',
              urlTemplate: 'https://public.example.com/ping',
              queryParams: { v: '1' },
            },
          },
        ],
        actions: [
          {
            id: 'ping-public',
            title: { zh: 'Ping', en: 'Ping' },
            handler: {
              op: 'http.request',
              method: 'GET',
              urlTemplate: 'https://public.example.com/ping',
              queryParams: { v: '1' },
            },
          },
        ],
      },
    });

    // 1. LLM sees full parameters schema, description, and readOnlyHint defaults/overrides
    const specs = server.kernel.tools.getToolsForAgent('main');
    const listSpec = specs.find((s) => s.name === 'gitea_v3_list_issues');
    const createSpec = specs.find((s) => s.name === 'gitea_v3_create_issue');
    const sideEffectSpec = specs.find((s) => s.name === 'gitea_v3_get_side_effect');
    expect(listSpec?.description).toContain('List issues from a repository');
    expect(listSpec?.parameters).toEqual({
      type: 'object',
      required: ['owner', 'repo'],
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed'] },
      },
    });
    expect(createSpec?.description).toContain('Create a Gitea issue');
    expect(createSpec?.parameters).toMatchObject({
      type: 'object',
      required: ['owner', 'repo', 'title'],
    });
    expect(sideEffectSpec).toBeDefined();

    // Verify readOnlyHint defaults and overrides propagate to auto-review
    expect(engine.findEnabledTool('gitea_v3_list_issues')?.tool.readOnlyHint).toBe(true);
    expect(engine.findEnabledTool('gitea_v3_create_issue')?.tool.readOnlyHint).toBe(false);
    expect(engine.findEnabledTool('gitea_v3_get_side_effect')?.tool.readOnlyHint).toBe(false);
    expect(server.kernel.tools.checkAutoReview('main', adminUser.id, 'gitea_v3_list_issues', {}).required).toBe(false);
    expect(server.kernel.tools.checkAutoReview('main', adminUser.id, 'gitea_v3_create_issue', {}).required).toBe(true);
    expect(server.kernel.tools.checkAutoReview('main', adminUser.id, 'gitea_v3_get_side_effect', {}).required).toBe(true);

    // 2. Before connector is installed, calling connector-backed tool returns AUTH_REQUIRED + connector-auth card
    const beforeAuth = await server.kernel.tools.execute('main', adminUser.id, 'gitea_v3_list_issues', {
      owner: 'acme',
      repo: 'app',
      state: 'open',
    });
    expect(beforeAuth.isError).toBe(true);
    expect(beforeAuth.renderedCard?.cardType).toBe('connector-auth');
    expect(beforeAuth.renderedCard?.data.connectorId).toBe('my-gitea');

    // 3. Install & configure the shared connector once -> both tools reuse auth + config.baseUrl
    server.connectors.installConnector({
      catalogId: 'my-gitea',
      name: 'My Gitea',
      url: 'https://gitea.example.com/',
      auth: { token: 'gt-secret-token' },
    });

    const listRes = await server.kernel.tools.execute('main', adminUser.id, 'gitea_v3_list_issues', {
      owner: 'acme',
      repo: 'app',
      state: 'open',
    });
    expect(listRes.isError).toBeFalsy();
    expect(listRes.output).toEqual([{ number: 42, title: 'Unified HTTP op', state: 'open' }]);
    expect(requests[0]).toMatchObject({
      method: 'GET',
      url: 'https://gitea.example.com/api/v1/repos/acme/app/issues?state=open',
    });
    expect(requests[0]?.headers.Authorization).toBe('token gt-secret-token');

    const createRes = await server.kernel.tools.execute('main', adminUser.id, 'gitea_v3_create_issue', {
      owner: 'acme',
      repo: 'app',
      title: 'Fix 736',
      body: 'Use http.request',
    });
    expect(createRes.isError).toBeFalsy();
    expect(createRes.output).toEqual({
      number: 43,
      html_url: 'https://gitea.example.com/acme/app/issues/43',
    });
    expect(requests[1]?.method).toBe('POST');
    expect(JSON.parse(requests[1]?.body ?? '{}')).toEqual({
      title: 'Fix 736',
      body: 'Use http.request',
    });

    // 4. Member cannot access admin's non-shared connector
    const memberDenied = await server.kernel.tools.execute('alice-bot', memberUser.id, 'gitea_v3_list_issues', {
      owner: 'acme',
      repo: 'app',
    });
    expect(memberDenied.isError).toBe(true);

    // 5. Connector-less public URL tool and action execution work
    const pingRes = await server.kernel.tools.execute('main', adminUser.id, 'gitea_v3_get_side_effect', {});
    expect(pingRes.isError).toBeFalsy();
    expect(pingRes.output).toEqual({ pong: true });

    const actionRes = await engine.executeAction('gitea-v3-unified', {
      actionId: 'ping-public',
      userId: adminUser.id,
      agentId: 'main',
    });
    expect(actionRes.ok).toBe(true);
    expect(actionRes.data).toEqual({ pong: true });
  });

  it('converts connectors[].httpActions into tools[].handler.op="http.request" with deprecation warning and action-name description fallback', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://legacy.example.com/items?tag=v1') {
        return jsonResponse([{ id: '1', label: 'Legacy' }]);
      }
      return jsonResponse({ error: 'Not Found' }, 404);
    };

    try {
      const { server, adminUser } = await bootServer(mockFetch);
      const engine = getPluginEngine(server.db, { bus: server.bus, fetchImpl: mockFetch });

      const rec = engine.createCustomPlugin({
        manifest: {
          id: 'legacy-http-actions-plugin',
          apiVersion: 3,
          name: { zh: '旧版 httpActions', en: 'Legacy httpActions' },
          version: '1.0.0',
          category: 'productivity',
          permissions: ['connectors'],
          connectors: [
            {
              id: 'legacy-api',
              name: 'Legacy API',
              authType: 'none',
              endpointUrl: 'https://legacy.example.com',
              httpActions: {
                legacy_list_items: {
                  method: 'GET',
                  urlTemplate: '{{config.baseUrl}}/items',
                  queryParams: { tag: '{{args.tag}}' },
                  parameters: {
                    type: 'object',
                    properties: { tag: { type: 'string' } },
                  },
                },
              },
            },
          ],
        },
      });

      expect(
        warnSpy.mock.calls.some((args) => String(args[0]).includes('connectors[].httpActions')),
      ).toBe(true);

      const convertedTool = rec.manifest?.tools?.find((t) => t.name === 'legacy_list_items');
      expect(convertedTool).toBeDefined();
      expect(convertedTool?.description).toBe('legacy_list_items');
      expect(convertedTool?.readOnlyHint).toBe(true);
      expect(convertedTool?.handler).toMatchObject({
        op: 'http.request',
        connector: 'legacy-api',
        method: 'GET',
        urlTemplate: '{{config.baseUrl}}/items',
      });

      // Exposed to LLM and executable even without manually installing connector (authType=none)
      const specs = server.kernel.tools.getToolsForAgent('main');
      const spec = specs.find((s) => s.name === 'legacy_list_items');
      expect(spec?.parameters).toEqual({
        type: 'object',
        properties: { tag: { type: 'string' } },
      });

      const res = await server.kernel.tools.execute('main', adminUser.id, 'legacy_list_items', { tag: 'v1' });
      expect(res.isError).toBeFalsy();
      expect(res.output).toEqual([{ id: '1', label: 'Legacy' }]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
