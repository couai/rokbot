import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext } from '../auth/service.js';
import type { EventBus } from '../events/bus.js';
import type { AgentKernel } from '../kernel/kernel.js';
import type { PushDispatcher } from '../notifications/push.js';
import type { AttachmentService } from '../server/attachments.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, forbidden, HttpError, notFound, readJson, sendJson } from '../util/http.js';
import { sha256Hex, uuid } from '../util/ids.js';
import {
  buildToolSnippet,
  detectLocalMcpClients,
  installLocalMcpClient,
  MCP_TOOL_DEFINITIONS,
  uninstallLocalMcpClient,
  type McpClientToolId,
} from './installer.js';
import { createBuiltinMcpResources } from './resources.js';
import { McpStore } from './store.js';
import { createBuiltinMcpModules } from './tools.js';
import {
  ALL_MCP_SCOPES,
  DEFAULT_MCP_SCOPES,
  errorTextResult,
  hasScope,
  normalizeScopes,
  type McpAuthContext,
  type McpModule,
  type McpPromptDefinition,
  type McpResourceDefinition,
  type McpResourceTemplateDefinition,
  type McpToolDefinition,
} from './types.js';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
const VALID_TOOL_IDS = new Set<string>(MCP_TOOL_DEFINITIONS.map((d) => d.id));
const MAX_MCP_POST_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MCP_JSONRPC_BATCH_SIZE = 32;
const MAX_MCP_SSE_STREAMS_PER_USER = 8;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface RokBotMcpServerOptions {
  db: HostDatabase;
  bus: EventBus;
  kernel: AgentKernel;
  attachments: AttachmentService;
  push?: PushDispatcher;
  hostVersion: string;
  getConnectedMachines?: () => Array<{
    kind: 'agy-remote' | 'coding-workbench';
    machineId: string;
    label: string;
    hubOnline: boolean;
    platform?: string;
  }>;
}

interface McpSessionEntry {
  userId: string;
  tokenId: string | null;
  bearerHash: string;
  createdAtMs: number;
  lastSeenAtMs: number;
}

interface McpSseStreamEntry {
  res: ServerResponse;
  tokenId: string | null;
  bearerHash: string;
  sessionId?: string;
  close: () => void;
}

interface McpActiveRequestEntry {
  userId: string;
  tokenId: string | null;
  bearerHash: string;
  abortController: AbortController;
}

const mcpServerByDb = new WeakMap<HostDatabase, RokBotMcpServer>();
const mcpServerByBus = new WeakMap<EventBus, RokBotMcpServer>();

export function getMcpServerForDb(db: HostDatabase): RokBotMcpServer | undefined {
  return mcpServerByDb.get(db);
}

export function getMcpServerForBus(bus: EventBus): RokBotMcpServer | undefined {
  return mcpServerByBus.get(bus);
}

export class RokBotMcpServer {
  readonly store: McpStore;
  private readonly modules: McpModule[] = [];
  private readonly tools = new Map<string, McpToolDefinition>();
  private readonly resources = new Map<string, McpResourceDefinition>();
  private readonly resourceTemplates: McpResourceTemplateDefinition[] = [];
  private readonly prompts = new Map<string, McpPromptDefinition>();
  private readonly sessions = new Map<string, McpSessionEntry>();
  private readonly activeSseStreams = new Map<string, Set<McpSseStreamEntry>>();
  private readonly activeRequests = new Set<McpActiveRequestEntry>();
  private readonly hostVersion: string;

  constructor(private readonly opts: RokBotMcpServerOptions) {
    this.hostVersion = opts.hostVersion;
    this.store = new McpStore(opts.db, opts.bus);
    mcpServerByDb.set(opts.db, this);
    mcpServerByBus.set(opts.bus, this);

    const builtins = createBuiltinMcpModules({
      db: opts.db,
      bus: opts.bus,
      kernel: opts.kernel,
      attachments: opts.attachments,
      store: this.store,
      push: opts.push,
      hostVersion: opts.hostVersion,
      getModulesSummary: () => this.getModulesSummary(),
      getConnectedMachines: opts.getConnectedMachines,
    });
    for (const mod of builtins) this.registerModule(mod);

    const resBundle = createBuiltinMcpResources({
      db: opts.db,
      store: this.store,
      hostVersion: opts.hostVersion,
      getModulesSummary: () => this.getModulesSummary(),
    });
    for (const r of resBundle.resources) this.resources.set(r.uri, r);
    for (const rt of resBundle.resourceTemplates) this.resourceTemplates.push(rt);
    for (const p of resBundle.prompts) this.prompts.set(p.name, p);
  }

  registerModule(mod: McpModule): void {
    this.modules.push(mod);
    for (const tool of mod.tools ?? []) this.tools.set(tool.name, tool);
    for (const res of mod.resources ?? []) this.resources.set(res.uri, res);
    for (const tpl of mod.resourceTemplates ?? []) this.resourceTemplates.push(tpl);
    for (const prompt of mod.prompts ?? []) this.prompts.set(prompt.name, prompt);
  }

  getModulesSummary(): Array<{ id: string; version: string; toolCount: number }> {
    return this.modules.map((m) => ({
      id: m.id,
      version: m.version,
      toolCount: m.tools?.length ?? 0,
    }));
  }

  getCapabilitiesSummary() {
    return {
      protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      modules: this.getModulesSummary(),
      toolCount: this.tools.size,
      resourceCount: this.resources.size,
      resourceTemplateCount: this.resourceTemplates.length,
      promptCount: this.prompts.size,
      availableScopes: [...ALL_MCP_SCOPES],
      defaultScopes: [...DEFAULT_MCP_SCOPES],
    };
  }

  disconnectTokens(tokenIds: Iterable<string>): number {
    const idSet = new Set<string>();
    for (const id of tokenIds) {
      if (id) idSet.add(id);
    }
    if (idSet.size === 0) return 0;

    let disconnected = 0;
    for (const [sid, session] of this.sessions) {
      if (session.tokenId && idSet.has(session.tokenId)) {
        this.sessions.delete(sid);
        disconnected += 1;
      }
    }
    for (const streamSet of this.activeSseStreams.values()) {
      for (const entry of [...streamSet]) {
        if (entry.tokenId && idSet.has(entry.tokenId)) {
          entry.close();
          disconnected += 1;
        }
      }
    }
    for (const reqEntry of [...this.activeRequests]) {
      if (reqEntry.tokenId && idSet.has(reqEntry.tokenId)) {
        reqEntry.abortController.abort();
      }
    }
    return disconnected;
  }

  disconnectTokenHashes(hashes: Iterable<string>): number {
    const hashSet = new Set<string>();
    for (const h of hashes) {
      if (h) hashSet.add(h);
    }
    if (hashSet.size === 0) return 0;

    let disconnected = 0;
    for (const [sid, session] of this.sessions) {
      if (hashSet.has(session.bearerHash)) {
        this.sessions.delete(sid);
        disconnected += 1;
      }
    }
    for (const streamSet of this.activeSseStreams.values()) {
      for (const entry of [...streamSet]) {
        if (hashSet.has(entry.bearerHash)) {
          entry.close();
          disconnected += 1;
        }
      }
    }
    for (const reqEntry of [...this.activeRequests]) {
      if (hashSet.has(reqEntry.bearerHash)) {
        reqEntry.abortController.abort();
      }
    }
    return disconnected;
  }

  disconnectUser(userId: string): number {
    if (!userId) return 0;
    let disconnected = 0;
    for (const [sid, session] of this.sessions) {
      if (session.userId === userId) {
        this.sessions.delete(sid);
        disconnected += 1;
      }
    }
    const streamSet = this.activeSseStreams.get(userId);
    if (streamSet) {
      for (const entry of [...streamSet]) {
        entry.close();
        disconnected += 1;
      }
      this.activeSseStreams.delete(userId);
    }
    for (const reqEntry of [...this.activeRequests]) {
      if (reqEntry.userId === userId) {
        reqEntry.abortController.abort();
      }
    }
    return disconnected;
  }

  private extractBearerToken(req: IncomingMessage): string | null {
    const authHdr = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
    if (typeof authHdr === 'string' && /^Bearer\s+/i.test(authHdr)) {
      const tok = authHdr.replace(/^Bearer\s+/i, '').trim();
      if (tok) return tok;
    }
    const altHdr = req.headers['x-rokbot-mcp-token'];
    const altVal = Array.isArray(altHdr) ? altHdr[0] : altHdr;
    if (typeof altVal === 'string' && altVal.trim()) {
      return altVal.trim();
    }
    return null;
  }

  async handleMcpHttp(req: IncomingMessage, res: ServerResponse, _url: URL): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, X-RokBot-MCP-Token',
        'Access-Control-Expose-Headers': 'Mcp-Session-Id',
      });
      res.end();
      return;
    }

    const token = this.extractBearerToken(req);
    const auth = token ? this.store.authenticateBearer(token) : null;
    if (!auth || !token) {
      res.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'WWW-Authenticate': 'Bearer realm="RokBot MCP"',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Unauthorized: valid RokBot MCP bearer token required' },
        }),
      );
      return;
    }
    const bearerHash = sha256Hex(token);

    const incomingSessionId = Array.isArray(req.headers['mcp-session-id'])
      ? req.headers['mcp-session-id'][0]
      : req.headers['mcp-session-id'];

    if (method === 'DELETE') {
      if (incomingSessionId) {
        const existing = this.sessions.get(incomingSessionId);
        if (existing && existing.userId !== auth.user.id) {
          sendJson(res, 403, { error: 'Forbidden: session belongs to another user' });
          return;
        }
        this.sessions.delete(incomingSessionId);
      }
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (method === 'GET') {
      if (incomingSessionId) {
        const existing = this.sessions.get(incomingSessionId);
        if (existing && existing.userId !== auth.user.id) {
          sendJson(res, 403, { error: 'Forbidden: session belongs to another user' });
          return;
        }
      }
      const userStreams = this.activeSseStreams.get(auth.user.id);
      if (userStreams && userStreams.size >= MAX_MCP_SSE_STREAMS_PER_USER) {
        sendJson(res, 429, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: `Too many concurrent MCP SSE streams (max ${MAX_MCP_SSE_STREAMS_PER_USER})` },
        });
        return;
      }
      // Streamable HTTP SSE channel (keepalive notifications)
      const streamSet = userStreams ?? new Set<McpSseStreamEntry>();
      if (!userStreams) this.activeSseStreams.set(auth.user.id, streamSet);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        ...(incomingSessionId ? { 'Mcp-Session-Id': incomingSessionId } : {}),
      });
      res.write(': rokbot-mcp ready\n\n');
      const timer = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(timer);
        }
      }, 25_000);
      timer.unref?.();
      let streamEntry!: McpSseStreamEntry;
      const cleanup = () => {
        clearInterval(timer);
        const current = this.activeSseStreams.get(auth.user.id);
        if (current) {
          current.delete(streamEntry);
          if (current.size === 0) this.activeSseStreams.delete(auth.user.id);
        }
      };
      streamEntry = {
        res,
        tokenId: auth.tokenId,
        bearerHash,
        sessionId: incomingSessionId?.trim() || undefined,
        close: () => {
          cleanup();
          try {
            res.end();
          } catch {
            // ignore
          }
        },
      };
      streamSet.add(streamEntry);
      req.once('close', cleanup);
      res.once('close', cleanup);
      return;
    }

    if (method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    let body: unknown;
    try {
      body = await readJson(req, MAX_MCP_POST_BODY_BYTES);
    } catch (err) {
      const status = err instanceof HttpError && err.status === 413 ? 413 : 400;
      sendJson(res, status, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : 'Invalid JSON' },
      });
      return;
    }

    if (!body || typeof body !== 'object') {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC request body' },
      });
      return;
    }

    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > MAX_MCP_JSONRPC_BATCH_SIZE) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32600,
            message:
              body.length === 0
                ? 'Invalid Request: empty JSON-RPC batch'
                : `Invalid Request: JSON-RPC batch size exceeds maximum (${MAX_MCP_JSONRPC_BATCH_SIZE})`,
          },
        });
        return;
      }
    }

    const abortController = new AbortController();
    const onClose = () => abortController.abort();
    const activeReqEntry: McpActiveRequestEntry = {
      userId: auth.user.id,
      tokenId: auth.tokenId,
      bearerHash,
      abortController,
    };
    this.activeRequests.add(activeReqEntry);
    res.once('close', onClose);

    try {
      let responseSessionId: string | undefined = incomingSessionId?.trim() || undefined;
      if (responseSessionId) {
        const s = this.sessions.get(responseSessionId);
        if (s) {
          if (s.userId !== auth.user.id) {
            sendJson(res, 403, { error: 'Forbidden: session belongs to another user' });
            return;
          }
          s.lastSeenAtMs = Date.now();
        }
      }

      const messages: JsonRpcRequest[] = Array.isArray(body) ? (body as JsonRpcRequest[]) : [body as JsonRpcRequest];
      const responses: JsonRpcResponse[] = [];

      for (const msg of messages) {
        if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
          if (msg && typeof msg === 'object' && 'id' in msg) {
            responses.push({
              jsonrpc: '2.0',
              id: msg.id ?? null,
              error: { code: -32600, message: 'Invalid JSON-RPC request' },
            });
          }
          continue;
        }
        const isNotification = msg.id === undefined;
        if (msg.method === 'initialize' && !responseSessionId) {
          const now = Date.now();
          const maxIdleMs = 24 * 60 * 60_000;
          for (const [sid, s] of this.sessions) {
            if (now - s.lastSeenAtMs > maxIdleMs) {
              this.sessions.delete(sid);
            }
          }
          if (this.sessions.size >= 200) {
            const oldest = [...this.sessions.entries()].sort((a, b) => a[1].lastSeenAtMs - b[1].lastSeenAtMs)[0];
            if (oldest) this.sessions.delete(oldest[0]);
          }
          responseSessionId = `rbk-sess-${uuid()}`;
          this.sessions.set(responseSessionId, {
            userId: auth.user.id,
            tokenId: auth.tokenId,
            bearerHash,
            createdAtMs: now,
            lastSeenAtMs: now,
          });
        }
        const rpcRes = await this.dispatchRpc(msg, auth, abortController.signal);
        if (!isNotification && rpcRes) {
          responses.push(rpcRes);
        }
      }

      const headers: Record<string, string> = {
        'Cache-Control': 'no-store',
        ...(responseSessionId ? { 'Mcp-Session-Id': responseSessionId } : {}),
      };

      if (responses.length === 0) {
        res.writeHead(202, headers);
        res.end();
        return;
      }

      const payload = Array.isArray(body) ? responses : responses[0];
      sendJson(res, 200, payload, headers);
    } finally {
      this.activeRequests.delete(activeReqEntry);
      res.off('close', onClose);
    }
  }

  private async dispatchRpc(
    msg: JsonRpcRequest,
    auth: McpAuthContext,
    signal: AbortSignal,
  ): Promise<JsonRpcResponse | null> {
    const id = msg.id ?? null;
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;

    try {
      switch (msg.method) {
        case 'initialize': {
          const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
          const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: {
                tools: { listChanged: false },
                resources: { listChanged: false, subscribe: false },
                prompts: { listChanged: false },
              },
              serverInfo: {
                name: 'rokbot',
                version: this.hostVersion,
              },
              instructions:
                'RokBot MCP Bridge: use rokbot_handoff_get to pull full task context, rokbot_chat_read/search & rokbot_attachment_read to inspect conversations/files, rokbot_memory_search/save for persistent memory, rokbot_ask_user to request user input on RokBot mobile/desktop, and rokbot_handoff_complete to report results back.',
            },
          };
        }
        case 'notifications/initialized':
        case 'notifications/cancelled':
          return null;
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };
        case 'tools/list': {
          const list = [...this.tools.values()].map((t) => ({
            name: t.name,
            ...(t.title ? { title: t.title } : {}),
            description: t.description,
            inputSchema: t.inputSchema,
            ...(t.annotations ? { annotations: t.annotations } : {}),
          }));
          return { jsonrpc: '2.0', id, result: { tools: list } };
        }
        case 'tools/call': {
          const name = typeof params.name === 'string' ? params.name : '';
          const tool = this.tools.get(name);
          if (!tool) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown MCP tool: ${name}` },
            };
          }
          if (tool.requiredScope && !hasScope(auth, tool.requiredScope)) {
            return {
              jsonrpc: '2.0',
              id,
              result: errorTextResult(`MCP token is missing required scope "${tool.requiredScope}"`),
            };
          }
          const args =
            params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
              ? (params.arguments as Record<string, unknown>)
              : {};
          try {
            const res = await tool.handler(args, auth, { signal });
            return { jsonrpc: '2.0', id, result: res };
          } catch (err) {
            return {
              jsonrpc: '2.0',
              id,
              result: errorTextResult(err instanceof Error ? err.message : String(err)),
            };
          }
        }
        case 'resources/list': {
          const list = [...this.resources.values()].map((r) => ({
            uri: r.uri,
            name: r.name,
            ...(r.description ? { description: r.description } : {}),
            ...(r.mimeType ? { mimeType: r.mimeType } : {}),
          }));
          return { jsonrpc: '2.0', id, result: { resources: list } };
        }
        case 'resources/templates/list': {
          const list = this.resourceTemplates.map((rt) => ({
            uriTemplate: rt.uriTemplate,
            name: rt.name,
            ...(rt.description ? { description: rt.description } : {}),
            ...(rt.mimeType ? { mimeType: rt.mimeType } : {}),
          }));
          return { jsonrpc: '2.0', id, result: { resourceTemplates: list } };
        }
        case 'resources/read': {
          const uri = typeof params.uri === 'string' ? params.uri : '';
          const direct = this.resources.get(uri);
          if (direct) {
            if (direct.requiredScope && !hasScope(auth, direct.requiredScope)) {
              return { jsonrpc: '2.0', id, error: { code: -32003, message: `Missing scope "${direct.requiredScope}"` } };
            }
            const content = await direct.read(auth);
            return { jsonrpc: '2.0', id, result: { contents: [content] } };
          }
          for (const tpl of this.resourceTemplates) {
            const matched = tpl.match(uri);
            if (!matched) continue;
            if (tpl.requiredScope && !hasScope(auth, tpl.requiredScope)) {
              return { jsonrpc: '2.0', id, error: { code: -32003, message: `Missing scope "${tpl.requiredScope}"` } };
            }
            const content = await tpl.read(uri, matched, auth);
            return { jsonrpc: '2.0', id, result: { contents: [content] } };
          }
          return { jsonrpc: '2.0', id, error: { code: -32002, message: `Resource not found: ${uri}` } };
        }
        case 'prompts/list': {
          const list = [...this.prompts.values()].map((p) => ({
            name: p.name,
            ...(p.description ? { description: p.description } : {}),
            ...(p.arguments ? { arguments: p.arguments } : {}),
          }));
          return { jsonrpc: '2.0', id, result: { prompts: list } };
        }
        case 'prompts/get': {
          const name = typeof params.name === 'string' ? params.name : '';
          const prompt = this.prompts.get(name);
          if (!prompt) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown MCP prompt: ${name}` } };
          }
          if (prompt.requiredScope && !hasScope(auth, prompt.requiredScope)) {
            return { jsonrpc: '2.0', id, error: { code: -32003, message: `Missing scope "${prompt.requiredScope}"` } };
          }
          const rawArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
          const strArgs: Record<string, string> = {};
          for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
            if (v !== undefined && v !== null) strArgs[k] = String(v);
          }
          const result = await prompt.get(strArgs, auth);
          return { jsonrpc: '2.0', id, result };
        }
        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          };
      }
    } catch (err) {
      const code = err instanceof HttpError && err.status === 403 ? -32003 : -32000;
      return {
        jsonrpc: '2.0',
        id,
        error: { code, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  /* ------------------------- Local REST Management ------------------------- */

  async handleLocalMcpRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    auth: AuthContext,
    publicOrigin: string,
  ): Promise<boolean> {
    const pathname = url.pathname;
    if (pathname !== '/local/mcp' && !pathname.startsWith('/local/mcp/')) {
      return false;
    }
    const method = (req.method ?? 'GET').toUpperCase();
    const mcpUrl = `${publicOrigin.replace(/\/+$/, '')}/mcp`;

    if (pathname === '/local/mcp/status' && method === 'GET') {
      const tokens = this.store.listTokens(auth.user.id);
      const handoffs = this.store.listHandoffs(auth.user.id, { limit: 10 });
      const snippets: Record<string, { config: string; cliCommand?: string; format: 'json' | 'toml' }> = {};
      for (const def of MCP_TOOL_DEFINITIONS) {
        snippets[def.id] = buildToolSnippet(def.id, mcpUrl);
      }
      sendJson(res, 200, {
        ok: true,
        endpointUrl: mcpUrl,
        capabilities: this.getCapabilitiesSummary(),
        activeTokenCount: tokens.filter((t) => !t.revokedAtMs).length,
        recentHandoffCount: handoffs.length,
        tools: [...this.tools.values()].map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          requiredScope: t.requiredScope ?? 'read',
        })),
        toolDefinitions: MCP_TOOL_DEFINITIONS,
        snippets,
      });
      return true;
    }

    // Tokens
    if (pathname === '/local/mcp/tokens' && method === 'GET') {
      sendJson(res, 200, { ok: true, tokens: this.store.listTokens(auth.user.id) });
      return true;
    }
    if (pathname === '/local/mcp/tokens' && method === 'POST') {
      const body = (await readJson(req, 64 * 1024).catch(() => ({}))) as Record<string, unknown>;
      const rawScopes = body.scopes !== undefined ? normalizeScopes(body.scopes) : [...DEFAULT_MCP_SCOPES];
      if (rawScopes.includes('admin') && auth.user.role !== 'admin') {
        throw forbidden('Only admins can mint admin-scoped MCP tokens');
      }
      const created = this.store.createToken(auth.user.id, {
        name: typeof body.name === 'string' ? body.name : undefined,
        clientKind: typeof body.clientKind === 'string' ? body.clientKind : 'generic',
        scopes: rawScopes,
        allowedAgentIds: Array.isArray(body.allowedAgentIds)
          ? body.allowedAgentIds.map(String).filter(Boolean)
          : null,
        expiresInDays: typeof body.expiresInDays === 'number' ? body.expiresInDays : null,
      });
      sendJson(res, 201, { ok: true, ...created, endpointUrl: mcpUrl });
      return true;
    }
    const tokenDelMatch = /^\/local\/mcp\/tokens\/([^/]+)$/.exec(pathname);
    if (tokenDelMatch && method === 'DELETE') {
      const id = decodeURIComponent(tokenDelMatch[1]!);
      const ok = this.store.revokeToken(auth.user.id, id);
      if (!ok) throw notFound(`MCP token not found: ${id}`);
      this.disconnectTokens([id]);
      sendJson(res, 200, { ok: true, id });
      return true;
    }

    // Handoffs
    if (pathname === '/local/mcp/handoffs' && method === 'GET') {
      const items = this.store.listHandoffs(auth.user.id, {
        status: url.searchParams.get('status') ?? undefined,
        agentId: url.searchParams.get('agentId') ?? undefined,
        targetTool: url.searchParams.get('targetTool') ?? undefined,
        limit: Number(url.searchParams.get('limit') ?? 30),
      });
      sendJson(res, 200, { ok: true, handoffs: items });
      return true;
    }
    if (pathname === '/local/mcp/handoffs' && method === 'POST') {
      const body = (await readJson(req, 512 * 1024)) as Record<string, unknown>;
      const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
      if (!agentId) throw badRequest('agentId is required');
      const handoff = this.store.buildHandoffFromAgent({
        userId: auth.user.id,
        userRole: auth.user.role,
        agentId,
        entryId: typeof body.entryId === 'string' ? body.entryId : null,
        text: typeof body.text === 'string' ? body.text : null,
        targetTool: typeof body.targetTool === 'string' ? body.targetTool : 'any',
        title: typeof body.title === 'string' ? body.title : null,
        recentLimit: typeof body.recentLimit === 'number' ? body.recentLimit : undefined,
      });
      sendJson(res, 201, { ok: true, handoff });
      return true;
    }
    const hoMatch = /^\/local\/mcp\/handoffs\/([^/]+)$/.exec(pathname);
    if (hoMatch) {
      const id = decodeURIComponent(hoMatch[1]!);
      if (method === 'GET') {
        const handoff = this.store.getHandoff(auth.user.id, id);
        if (!handoff) throw notFound(`Handoff not found: ${id}`);
        sendJson(res, 200, { ok: true, handoff });
        return true;
      }
      if (method === 'DELETE') {
        const ok = this.store.deleteHandoff(auth.user.id, id);
        if (!ok) throw notFound(`Handoff not found: ${id}`);
        sendJson(res, 200, { ok: true, id });
        return true;
      }
    }

    // Host-local multi-tool installer (admin-only since it writes host config files)
    if (pathname === '/local/mcp/clients' && method === 'GET') {
      if (auth.user.role !== 'admin') {
        throw forbidden('Admin permission required to inspect host local MCP clients');
      }
      sendJson(res, 200, { ok: true, endpointUrl: mcpUrl, clients: detectLocalMcpClients() });
      return true;
    }
    if (pathname === '/local/mcp/clients/install' && method === 'POST') {
      if (auth.user.role !== 'admin') {
        throw forbidden('Admin permission required to install MCP on the host');
      }
      const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
      const toolId = String(body.toolId ?? '').trim() as McpClientToolId;
      if (!VALID_TOOL_IDS.has(toolId)) throw badRequest(`Unsupported toolId: ${toolId}`);
      const mode = body.mode === 'stdio' ? 'stdio' : 'http';
      const targetUrl = typeof body.mcpUrl === 'string' && body.mcpUrl.trim() ? body.mcpUrl.trim() : mcpUrl;
      let token = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : '';
      let mintedTokenId: string | null = null;
      if (!token) {
        const created = this.store.createToken(auth.user.id, {
          name: `${toolId} (auto-installed)`,
          clientKind: toolId,
          scopes: [...DEFAULT_MCP_SCOPES],
        });
        token = created.token;
        mintedTokenId = created.record.id;
      }
      const result = installLocalMcpClient({ toolId, mcpUrl: targetUrl, token, mode });
      sendJson(res, 200, {
        ...result,
        endpointUrl: targetUrl,
        ...(mintedTokenId ? { tokenId: mintedTokenId } : {}),
        clients: detectLocalMcpClients(),
      });
      return true;
    }
    if (pathname === '/local/mcp/clients/uninstall' && method === 'POST') {
      if (auth.user.role !== 'admin') {
        throw forbidden('Admin permission required to uninstall MCP on the host');
      }
      const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
      const toolId = String(body.toolId ?? '').trim() as McpClientToolId;
      if (!VALID_TOOL_IDS.has(toolId)) throw badRequest(`Unsupported toolId: ${toolId}`);
      const result = uninstallLocalMcpClient(toolId);
      sendJson(res, 200, { ...result, clients: detectLocalMcpClients() });
      return true;
    }

    throw notFound(`Unknown MCP route: ${pathname}`);
  }
}
