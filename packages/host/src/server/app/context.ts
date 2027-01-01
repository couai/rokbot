import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext } from '../../auth/service.js';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { RokBotMcpServer } from '../../mcp/server.js';
import type { getPluginEngine } from '../../plugins/engine.js';
import type { PluginProxyRegistry } from '../../plugins/proxy-registry.js';
import type { PluginTriggerEngine } from '../../plugins/triggers.js';
import type { RateLimiter } from '../../util/rate-limit.js';
import type { AdminDeps, LocalDeps } from '../route-deps.js';
import type { VncProxy } from '../vnc.js';

// The host wires all route services. Origins, asset paths and the optional
// fetch override belong to request handling, not to the service contract.
type RouteServices = Required<Omit<AdminDeps & LocalDeps, 'bootId' | 'origin' | 'webDistDir' | 'fetchImpl'>>;

export interface PluginProxyContext {
  db: RouteServices['db'];
  engine: ReturnType<typeof getPluginEngine>;
  bus: RouteServices['bus'];
  runtime: RouteServices['agyRuntime'];
  workbenchRuntime: RouteServices['workbenchRuntime'];
  optionalAuth?: AuthContext | null;
  authenticate?: (req: IncomingMessage) => Promise<AuthContext | null> | AuthContext | null;
}

export interface HttpServices extends RouteServices {
  readonly port: number;
  readonly vnc: VncProxy;
  readonly mcp: RokBotMcpServer;
  readonly pluginTriggers: PluginTriggerEngine;
  readonly pluginProxyRegistry: PluginProxyRegistry<PluginProxyContext>;
}

export interface HttpContext {
  readonly services: HttpServices;
  readonly webDistDir: string;
  readonly rateLimiter: RateLimiter;
  readonly fetchImpl?: FetchLike;
}

export interface RequestContext extends HttpContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly method: string;
  readonly publicOrigin: string;
}
