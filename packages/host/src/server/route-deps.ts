import type { AuthService } from '../auth/service.js';
import type { BoxManager } from '../box/client.js';
import type { BoxUpdaterService } from '../box/updater.js';
import type { ComposioGatewayManager } from '../connectors/composio.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { OAuthPkceManager } from '../connectors/oauth.js';
import type { EventBus } from '../events/bus.js';
import type { AcpAgentRegistry } from '../kernel/acp/registry.js';
import type { CuaRelay } from '../kernel/cua-relay.js';
import type { AgentKernel } from '../kernel/kernel.js';
import type { MagpiePluginHost } from '../kernel/magpie-plugin-host.js';
import type { ModelOAuthManager } from '../kernel/oauth-providers.js';
import type { OAuthQuotaService } from '../kernel/oauth-quota.js';
import type { ProviderPluginManager } from '../kernel/provider-plugins.js';
import type { FetchLike } from '../kernel/providers/types.js';
import type { ModelRouter } from '../kernel/router.js';
import type { AutomationScheduler } from '../kernel/scheduler.js';
import type { PushDispatcher } from '../notifications/push.js';
import type { AgyRuntimeContext } from '../plugins/agy-remote.js';
import type { CodingWorkbenchRuntimeContext } from '../plugins/coding-workbench-remote.js';
import type { HostDatabase } from '../storage/db.js';
import type { AttachmentService } from './attachments.js';
import type { HotReloadResult, HotReloadScope } from './hot-reload.js';
import type { LinkPreviewService } from './link-preview.js';
import type { LocalExecBridge } from './local-exec.js';
import type { RpcRouter } from './rpc.js';
import type { TailcatNetworkService } from './tailcat.js';
import type { HostUpdatesService } from './updates.js';
import type { VoiceGateway } from './voice.js';

export interface AdminDeps {
  db: HostDatabase;
  auth: AuthService;
  bus: EventBus;
  router: ModelRouter;
  kernel?: AgentKernel;
  acpRegistry?: AcpAgentRegistry;
  modelOAuth?: ModelOAuthManager;
  oauthQuota?: OAuthQuotaService;
  providerPlugins?: ProviderPluginManager;
  magpiePlugins?: MagpiePluginHost;
  hotReloadConfig?: (scope: HotReloadScope, changedAgentId?: string) => HotReloadResult;
  boxManager: BoxManager;
  scheduler: AutomationScheduler;
  connectors: ConnectorsManager;
  oauth?: OAuthPkceManager;
  composio?: ComposioGatewayManager;
  cuaRelay: CuaRelay;
  updates?: HostUpdatesService;
  /** Start a graceful Host restart (re-exec with the same argv). Returns false when unavailable. */
  requestHostRestart?: () => boolean;
  /** Whether the running Host can restart itself (a restart hook is wired). */
  canRestartHost?: () => boolean;
  boxUpdater?: BoxUpdaterService;
  tailcat?: TailcatNetworkService;
  bootId?: string;
  attachments?: AttachmentService;
  origin?: string;
  webDistDir?: string;
  fetchImpl?: FetchLike;
}

export interface LocalDeps {
  db: HostDatabase;
  auth: AuthService;
  bus: EventBus;
  router: ModelRouter;
  kernel: AgentKernel;
  hotReloadConfig?: (scope: HotReloadScope, changedAgentId?: string) => HotReloadResult;
  boxManager: BoxManager;
  connectors: ConnectorsManager;
  cuaRelay: CuaRelay;
  scheduler: AutomationScheduler;
  attachments: AttachmentService;
  voice: VoiceGateway;
  localExec?: LocalExecBridge;
  agyRuntime?: AgyRuntimeContext;
  workbenchRuntime?: CodingWorkbenchRuntimeContext;
  oauth?: OAuthPkceManager;
  composio?: ComposioGatewayManager;
  modelOAuth?: ModelOAuthManager;
  linkPreview: LinkPreviewService;
  updates?: HostUpdatesService;
  rpc: RpcRouter;
  push?: PushDispatcher;
  fetchImpl?: FetchLike;
}
