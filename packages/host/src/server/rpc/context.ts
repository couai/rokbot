import type { IncomingMessage } from 'node:http';
import type { AuthContext, AuthService } from '../../auth/service.js';
import type { EventBus } from '../../events/bus.js';
import type { AgentKernel } from '../../kernel/kernel.js';
import type { HostDatabase } from '../../storage/db.js';
import type { Args } from '../../util/http.js';

/**
 * A call after the router's host/role checks and argument parsing.
 * Each domain declares the additional services it uses without importing the router.
 */
export interface RpcCall<Services = unknown> {
  deps: {
    auth: AuthService;
    db: HostDatabase;
    bus: EventBus;
    kernel: AgentKernel;
  } & Services;
  method: string;
  args: Args;
  auth: AuthContext;
  req: IncomingMessage;
  slim: boolean;
}
