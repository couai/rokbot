import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostServer } from '../src/server/app.js';
import {
  detectLocalMcpClients,
  installLocalMcpClient,
  MCP_TOOL_DEFINITIONS,
  uninstallLocalMcpClient,
} from '../src/mcp/installer.js';
import { buildAgyMountShimScript } from '../src/plugins/agy-remote.js';
import { getPluginEngine } from '../src/plugins/engine.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function bootHost() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mcp-host-'));
  const server = new HostServer({
    dataDir,
    port: 0,
    forceDemoLlm: true,
    boxMode: 'host',
  });
  await server.start(false);
  const port = server.port;
  const baseUrl = `http://127.0.0.1:${port}`;
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  const login = server.auth.login(
    {
      deviceName: 'MCP Test Device',
      platform: 'desktop',
      username: 'admin',
      password: 'password123',
    },
    baseUrl,
  );
  const agents = server.db.listAgentRecordsForUser(admin.id, 'admin');
  const mainAgent = agents[0]!;
  return { server, dataDir, baseUrl, admin, deviceToken: login.token, mainAgent };
}

async function mcpRpc(
  baseUrl: string,
  token: string,
  body: Record<string, unknown>,
  sessionId?: string,
) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id'),
    json: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

describe('Unified RokBot MCP Server', () => {
  it('enforces scoped bearer auth, session handshake, resources, prompts, and revocation', async () => {
    const { baseUrl, server, admin, mainAgent } = await bootHost();

    // Missing auth -> 401
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(unauth.status).toBe(401);

    // Mint a read-only scoped token
    const readOnly = server.mcp.store.createToken(admin.id, {
      name: 'Read Only',
      clientKind: 'cursor',
      scopes: ['read'],
    });
    expect(readOnly.token.startsWith('rbk_mcp_')).toBe(true);

    // Initialize + session ID
    const initRes = await mcpRpc(baseUrl, readOnly.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.sessionId).toBeTruthy();
    expect((initRes.json?.result as { protocolVersion?: string })?.protocolVersion).toBe('2025-03-26');

    // Notification -> 202 empty
    const notifRes = await mcpRpc(
      baseUrl,
      readOnly.token,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      initRes.sessionId ?? undefined,
    );
    expect(notifRes.status).toBe(202);

    // tools/list returns >= 18 tools
    const listRes = await mcpRpc(baseUrl, readOnly.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = ((listRes.json?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    expect(tools.length).toBeGreaterThanOrEqual(18);
    expect(tools).toContain('rokbot_handoff_get');
    expect(tools).toContain('rokbot_ask_user');

    // Read-only token blocked from rokbot_chat_post (requires write scope)
    const denied = await mcpRpc(baseUrl, readOnly.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'rokbot_chat_post', arguments: { agentId: mainAgent.id, content: 'blocked' } },
    });
    expect((denied.json?.result as { isError?: boolean })?.isError).toBe(true);

    // Resources & Prompts
    const resList = await mcpRpc(baseUrl, readOnly.token, { jsonrpc: '2.0', id: 4, method: 'resources/list' });
    expect(((resList.json?.result as { resources?: unknown[] })?.resources ?? []).length).toBe(4);
    const tplList = await mcpRpc(baseUrl, readOnly.token, { jsonrpc: '2.0', id: 5, method: 'resources/templates/list' });
    expect(((tplList.json?.result as { resourceTemplates?: unknown[] })?.resourceTemplates ?? []).length).toBe(2);
    const infoRead = await mcpRpc(baseUrl, readOnly.token, {
      jsonrpc: '2.0',
      id: 6,
      method: 'resources/read',
      params: { uri: 'rokbot://info' },
    });
    expect(String((infoRead.json?.result as { contents?: Array<{ text: string }> })?.contents?.[0]?.text)).toContain('hostVersion');

    const promptList = await mcpRpc(baseUrl, readOnly.token, { jsonrpc: '2.0', id: 7, method: 'prompts/list' });
    expect(((promptList.json?.result as { prompts?: unknown[] })?.prompts ?? []).length).toBe(3);

    // Revoke token -> 401
    expect(server.mcp.store.revokeToken(admin.id, readOnly.record.id)).toBe(true);
    const afterRevoke = await mcpRpc(baseUrl, readOnly.token, { jsonrpc: '2.0', id: 8, method: 'ping' });
    expect(afterRevoke.status).toBe(401);
  });

  it('supports handoffs, chat read/search/post, attachments, memory, library, tasks, and custom modules', async () => {
    const { baseUrl, server, admin, mainAgent } = await bootHost();
    const { token } = server.mcp.store.createToken(admin.id, {
      name: 'Full Token',
      clientKind: 'antigravity',
      scopes: ['read', 'handoff', 'memory', 'library', 'notify', 'write', 'tasks', 'invoke'],
    });

    // Seed transcript + attachments
    server.db.appendTranscriptEntry(mainAgent.id, {
      kind: 'message',
      id: 'u1',
      role: 'user',
      content: '请帮我排查 auth token 刷新的 bug',
      timestampMs: Date.now() - 10_000,
    });
    server.db.appendTranscriptEntry(mainAgent.id, {
      kind: 'message',
      id: 'a1',
      role: 'assistant',
      content: '我怀疑 refresh 逻辑在并发下竞争了，详见截图',
      timestampMs: Date.now() - 5_000,
    });
    const attDir = path.join(server.db.agentsDir, mainAgent.id, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    fs.writeFileSync(path.join(attDir, 'shot.png'), TINY_PNG);
    fs.writeFileSync(path.join(attDir, 'notes.txt'), 'token refresh notes', 'utf8');

    // Device token fallback works too
    const bots = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'rokbot_bots_list', arguments: {} },
    });
    expect((bots.json?.result as { structuredContent?: { count?: number } })?.structuredContent?.count).toBeGreaterThanOrEqual(1);

    // Chat read & search
    const readRes = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'rokbot_chat_read', arguments: { agentId: mainAgent.id, limit: 10 } },
    });
    const msgs = (readRes.json?.result as { structuredContent?: { messages?: Array<{ content: string }> } })?.structuredContent?.messages ?? [];
    expect(msgs.some((m) => m.content.includes('auth token'))).toBe(true);

    const searchRes = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'rokbot_chat_search', arguments: { query: 'refresh' } },
    });
    expect((searchRes.json?.result as { structuredContent?: { count?: number } })?.structuredContent?.count).toBeGreaterThanOrEqual(1);

    // Attachment read: PNG -> image block; TXT -> text
    const pngRes = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'rokbot_attachment_read', arguments: { agentId: mainAgent.id, path: 'attachments/shot.png' } },
    });
    const pngBlocks = (pngRes.json?.result as { content?: Array<{ type: string; mimeType?: string }> })?.content ?? [];
    expect(pngBlocks.some((b) => b.type === 'image' && b.mimeType === 'image/png')).toBe(true);

    const txtRes = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'rokbot_attachment_read', arguments: { agentId: mainAgent.id, path: 'attachments/notes.txt' } },
    });
    expect((txtRes.json?.result as { structuredContent?: { text?: string } })?.structuredContent?.text).toBe('token refresh notes');

    // Handoff create -> list -> get(claim) -> complete (posts back to chat)
    const ho = server.mcp.store.buildHandoffFromAgent({
      userId: admin.id,
      userRole: 'admin',
      agentId: mainAgent.id,
      entryId: 'a1',
      text: '修复 refresh 并发竞争',
      targetTool: 'agy-remote',
    });
    expect(ho.id.startsWith('ho_')).toBe(true);
    expect(ho.mcpPrompt).toContain(ho.id);

    const hoGet = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'rokbot_handoff_get', arguments: { handoffId: ho.id } },
    });
    const fetchedHo = (hoGet.json?.result as { structuredContent?: { handoff?: { status: string; context: { recentMessages: unknown[] } } } })?.structuredContent?.handoff;
    expect(fetchedHo?.status).toBe('claimed');
    expect(fetchedHo?.context.recentMessages.length).toBeGreaterThanOrEqual(2);

    const hoDone = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'rokbot_handoff_complete',
        arguments: { handoffId: ho.id, summary: '已加锁修复 refresh 竞争', artifacts: ['PR #42'] },
      },
    });
    expect((hoDone.json?.result as { structuredContent?: { postedEntryId?: string } })?.structuredContent?.postedEntryId).toBeTruthy();

    // Memory save & search
    const memSave = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'rokbot_memory_save', arguments: { title: 'Pref', content: 'Prefer Vitest over Jest', tags: ['test'] } },
    });
    expect((memSave.json?.result as { structuredContent?: { ok?: boolean } })?.structuredContent?.ok).toBe(true);
    const memSearch = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'rokbot_memory_search', arguments: { query: 'Vitest' } },
    });
    expect((memSearch.json?.result as { structuredContent?: { count?: number } })?.structuredContent?.count).toBeGreaterThanOrEqual(1);

    // Canvas publish & list/read
    const pub = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'rokbot_canvas_publish', arguments: { agentId: mainAgent.id, title: 'Report', content: '<h1>OK</h1>', kind: 'canvas' } },
    });
    const canvasId = (pub.json?.result as { structuredContent?: { id?: string } })?.structuredContent?.id!;
    const libRead = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'rokbot_library_read', arguments: { id: canvasId, kind: 'canvas' } },
    });
    expect((libRead.json?.result as { structuredContent?: { html?: string } })?.structuredContent?.html).toBe('<h1>OK</h1>');

    // Tasks upsert & list
    await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'rokbot_tasks_upsert', arguments: { agentId: mainAgent.id, title: 'Verify fix', status: 'in_progress' } },
    });
    const tList = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'rokbot_tasks_list', arguments: { agentId: mainAgent.id } },
    });
    expect(((tList.json?.result as { structuredContent?: { tasks?: Array<{ title: string }> } })?.structuredContent?.tasks ?? []).some((t) => t.title === 'Verify fix')).toBe(true);

    // Custom module extensibility
    server.mcp.registerModule({
      id: 'custom-ext',
      version: '1.0.0',
      description: 'Test extension module',
      tools: [
        {
          name: 'custom_ping',
          description: 'Returns pong',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => ({ content: [{ type: 'text', text: 'pong' }] }),
        },
      ],
    });
    const pingRes = await mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'custom_ping', arguments: {} },
    });
    expect((pingRes.json?.result as { content?: Array<{ text: string }> })?.content?.[0]?.text).toBe('pong');
  });

  it('resolves rokbot_ask_user via kernel.submitUserForm without waking the Bot LLM', async () => {
    const { baseUrl, server, admin, mainAgent } = await bootHost();
    const { token } = server.mcp.store.createToken(admin.id, {
      name: 'HITL Token',
      clientKind: 'claude-code',
      scopes: ['read', 'notify'],
    });

    const resumeSpy = vi.spyOn(server.kernel as unknown as { resumeAfterCard: () => void }, 'resumeAfterCard');

    const askPromise = mcpRpc(baseUrl, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'rokbot_ask_user',
        arguments: {
          agentId: mainAgent.id,
          question: 'Deploy to staging?',
          options: ['Yes', 'No'],
          wait: true,
          timeoutSec: 10,
        },
      },
    });

    // Wait briefly for the form entry to be persisted
    let askEntryId = '';
    for (let i = 0; i < 40; i++) {
      const tail = server.db.getTranscriptTail(mainAgent.id, undefined, 10).entries;
      const found = tail.find(
        (e) => e.kind === 'send-message' && Boolean((e as { message?: { mcpAskId?: string } }).message?.mcpAskId),
      );
      if (found?.id) {
        askEntryId = found.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(askEntryId).toBeTruthy();

    server.kernel.submitUserForm(mainAgent.id, askEntryId, { choice: 'Yes' });

    const askRes = await askPromise;
    const sc = (askRes.json?.result as { structuredContent?: { status?: string; answer?: Record<string, unknown> } })?.structuredContent;
    expect(sc?.status).toBe('answered');
    expect(sc?.answer).toEqual({ choice: 'Yes' });
    expect(resumeSpy).not.toHaveBeenCalled();
  });

  it('creates durable handoff from agy-remote handoff-message action and embeds prefill shim', async () => {
    const { server, admin, mainAgent } = await bootHost();
    const engine = getPluginEngine(server.db, { bus: server.bus });
    engine.attachMcpStore(server.mcp.store);
    engine.installPlugin({ pluginId: 'agy-remote' });

    server.db.appendTranscriptEntry(mainAgent.id, {
      kind: 'message',
      id: 'm1',
      role: 'user',
      content: '重构登录流程',
      timestampMs: Date.now() - 1000,
    });

    const res = await engine.executeAction('agy-remote', {
      actionId: 'handoff-message',
      agentId: mainAgent.id,
      userId: admin.id,
      payload: { text: '把 OAuth 回调改成 PKCE', entryId: 'm1' },
    });
    expect(res.ok).toBe(true);
    expect(res.openWorkbenchTab?.tabId).toBe('agy-remote');
    expect(res.openWorkbenchTab?.handoffId).toMatch(/^ho_/);
    expect(res.openWorkbenchTab?.prompt).toContain(res.openWorkbenchTab?.handoffId ?? '');

    const shim = buildAgyMountShimScript('/plugins/agy-remote', 'zh', 'mbp-1');
    expect(shim).toContain('rokbot:prefill-prompt');
    expect(shim).toContain('rokbot-handoff-bar');
  });

  it('installs and uninstalls across all 8 coding tools cleanly without clobbering existing config', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mcp-home-'));
    cleanups.push(async () => fs.rmSync(tmpHome, { recursive: true, force: true }));

    // Seed unrelated entries in Claude Code and Codex
    fs.writeFileSync(
      path.join(tmpHome, '.claude.json'),
      JSON.stringify({ mcpServers: { other: { command: 'other-mcp' } }, theme: 'dark' }),
      'utf8',
    );
    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.codex', 'config.toml'),
      'model = "o3"\n\n[mcp_servers.existing]\ncommand = "foo"\n',
      'utf8',
    );

    const fakeEnv = { ...process.env, XDG_CONFIG_HOME: path.join(tmpHome, '.config'), CODEX_HOME: path.join(tmpHome, '.codex') };
    for (const def of MCP_TOOL_DEFINITIONS) {
      const res = installLocalMcpClient({
        toolId: def.id,
        mcpUrl: 'http://127.0.0.1:18990/mcp',
        token: 'rbk_mcp_testtoken',
        homeDir: tmpHome,
        env: fakeEnv,
      });
      expect(res.ok).toBe(true);
      expect(fs.existsSync(res.configPath)).toBe(true);
    }

    // Verify Antigravity plugin bundle files
    const agyDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'rokbot-bridge');
    expect(fs.existsSync(path.join(agyDir, 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(agyDir, 'mcp_config.json'))).toBe(true);
    expect(fs.existsSync(path.join(agyDir, 'rules', 'AGENTS.md'))).toBe(true);

    // Verify detection sees all 8 installed
    const detected = detectLocalMcpClients(tmpHome, fakeEnv);
    expect(detected).toHaveLength(8);
    expect(detected.every((c) => c.installed)).toBe(true);

    // Uninstall all 8
    for (const def of MCP_TOOL_DEFINITIONS) {
      const rem = uninstallLocalMcpClient(def.id, tmpHome, fakeEnv);
      expect(rem.removed).toBe(true);
    }

    // Unrelated entries preserved
    const claudeAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
      theme: string;
    };
    expect(claudeAfter.theme).toBe('dark');
    expect(claudeAfter.mcpServers.other).toBeTruthy();
    expect(claudeAfter.mcpServers.rokbot).toBeUndefined();

    const codexAfter = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
    expect(codexAfter).toContain('model = "o3"');
    expect(codexAfter).toContain('[mcp_servers.existing]');
    expect(codexAfter).not.toContain('[mcp_servers.rokbot]');
  });
});
