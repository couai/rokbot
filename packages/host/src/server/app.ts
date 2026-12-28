import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import { AuthService, WEB_COOKIE_NAME, type AuthContext } from '../auth/service.js';
import { BoxManager, type BoxMode, type HostWorkspaceIsolationMode } from '../box/client.js';
import { HOST_LOCAL_COMPUTER_ID, HostCuaExecutor } from '../box/host-cua-driver.js';
import { detectHostGuiCapabilities } from '../box/host-os-drivers.js';
import { BoxUpdaterService } from '../box/updater.js';
import { CUA_DRIVER_TOOLS } from '../connectors/catalog.js';
import { ComposioGatewayManager } from '../connectors/composio.js';
import { ConnectorsManager } from '../connectors/manager.js';
import { OAuthPkceManager } from '../connectors/oauth.js';
import { EventBus } from '../events/bus.js';
import { PushDispatcher } from '../notifications/push.js';
import { CuaRelay } from '../kernel/cua-relay.js';
import { AgentKernel } from '../kernel/kernel.js';
import { MagpiePluginHost } from '../kernel/magpie-plugin-host.js';
import { escapeHtml, ModelOAuthManager } from '../kernel/oauth-providers.js';
import { OAuthQuotaService } from '../kernel/oauth-quota.js';
import { ProviderPluginManager } from '../kernel/provider-plugins.js';
import type { FetchLike } from '../kernel/providers/types.js';
import { ModelRouter } from '../kernel/router.js';
import { AutomationScheduler, verifyWebhookBearer, verifyWebhookHmac } from '../kernel/scheduler.js';
import { TeachRecordingService } from '../kernel/teach.js';
import { DEFAULT_MAX_RESUME_ATTEMPTS, recoverInterruptedRuns } from '../kernel/turn-continuity.js';
import { HostDatabase, type CompactionArchiveRestoreReport } from '../storage/db.js';
import { runCheckpointAndVacuum, runIntegrityCheck } from '../storage/maintenance.js';
import {
  badRequest,
  cookie,
  forbidden,
  HttpError,
  isHttpsRequest,
  notFound,
  parseCookies,
  readBody,
  readJson,
  resolveAllowedCorsOrigin,
  sendJson,
} from '../util/http.js';
import { sha256Hex, TOKEN_RE, uuid } from '../util/ids.js';
import { RateLimiter } from '../util/rate-limit.js';
import { handleAdminApi } from './admin-routes.js';
import { buildExternalAdminMediaResolver } from './admin-media-config.js';
import {
  registerExternalAdminMediaResolver,
  registerExternalOAuthResolver,
  unregisterExternalAdminMediaResolver,
  unregisterExternalOAuthResolver,
} from './external-services.js';
import { ROKBOT_FAVICON_SVG } from './admin-ui-svg.js';
import { ADMIN_HTML } from './admin-ui.js';
import { handleAiServerRoute } from './aiserver-routes.js';
import {
  AttachmentService,
  computeFileEtag,
  resolveScaledImageThumbnail,
  serveRangeFile,
} from './attachments.js';
import { renderCanvasShellHtml, renderSandboxedCanvasFrame } from './canvas-compiler.js';
import { handleExtRoutes } from './ext-routes.js';
import { RokBotMcpServer } from '../mcp/server.js';
import { clearExternalServiceConfigCache } from './external-services.js';
import { handlePluginRoutes } from '../plugins/routes.js';
import {
  CODING_WORKBENCH_MOUNT_PREFIX,
  CODING_WORKBENCH_PLUGIN_ID,
  CodingWorkbenchEventBridge,
  createCodingWorkbenchRuntimeContext,
  handleCodingWorkbenchHttp,
  handleCodingWorkbenchUpgrade,
  type CodingWorkbenchRuntimeContext,
} from '../plugins/coding-workbench-remote.js';
import { getPluginEngine } from '../plugins/engine.js';
import { PluginProxyRegistry } from '../plugins/proxy-registry.js';
import { PluginTriggerEngine } from '../plugins/triggers.js';
import {
  AGY_REMOTE_MOUNT_PREFIX,
  AGY_REMOTE_PLUGIN_ID,
  AgyRemoteEventBridge,
  createAgyRuntimeContext,
  handleAgyRemoteHttp,
  handleAgyRemoteUpgrade,
  type AgyRuntimeContext,
} from '../plugins/agy-remote.js';
import { handlePublicFederationIncoming } from './federation.js';
import { renderInvitePageHtml, resolveInviteToken, type InviteTokenRecord } from './invite-page.js';
import { LinkPreviewService, type DnsLookupFn } from './link-preview.js';
import { LocalExecBridge } from './local-exec.js';
import { handleLocalRoute } from './local-routes.js';
import { handlePublicMigrationInbox } from './migrate.js';
import { HOST_BOOT_ID, HOST_VERSION, RpcRouter } from './rpc.js';
import { HostUpdatesService } from './updates.js';
import { TailcatNetworkService } from './tailcat.js';
import { normalizeVncUpgradeUrl, VncProxy } from './vnc.js';
import { VoiceGateway } from './voice.js';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  return raw
    .split(',')
    .map((part) => part.trim())
    .some((part) => {
      if (part === '*') return true;
      const normalized = part.startsWith('W/') ? part.slice(2).trim() : part;
      return normalized === etag;
    });
}

function isHashedStaticAsset(relPath: string, ext: string): boolean {
  if (ext === '.html' || ext === '') return false;
  if (relPath.startsWith('assets/')) return true;
  return /(?:^|\/)[^/]+[-.][a-f0-9A-F_-]{8,}\.[a-z0-9]+$/i.test(relPath);
}

const CORS_COMMON_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, Range, If-Range, Last-Event-ID, x-rokbot-foreground, x-rokbot-client, x-rokbot-admin-password, x-sand-slim-avatars, x-rokbot-web, x-rokbot-csrf, Mcp-Session-Id, MCP-Protocol-Version, X-RokBot-MCP-Token',
  'Access-Control-Expose-Headers':
    'Accept-Ranges, Content-Range, Content-Length, Content-Disposition, Content-Type, x-rokbot-speedtest-bytes, x-rokbot-route, Mcp-Session-Id',
};

export interface HostServerOptions {
  dataDir: string;
  port?: number;
  host?: string;
  forceDemoLlm?: boolean;
  webDistDir?: string;
  keepaliveMs?: number;
  recoveryResumeDelayMs?: number;
  maxDevices?: number;
  pairRateLimit?: number;
  fetchImpl?: FetchLike;
  boxMode?: BoxMode;
  boxExecUrl?: string;
  boxWindowUrl?: string;
  boxVncUrl?: string;
  boxDesktopVncUrl?: string;
  boxToken?: string;
  hostBoxWorkspaceDir?: string;
  hostBoxWorkspaceIsolation?: HostWorkspaceIsolationMode;
  hostBoxAllowedRoots?: string[];
  hostBoxFullFs?: boolean;
  hostBoxGuiEnabled?: boolean;
  hostBoxVncUrl?: string;
  hostBoxVncUsername?: string;
  hostBoxVncPassword?: string;
  linkPreviewLookupFn?: DnsLookupFn;
  allowPrivateUpdateUpstream?: boolean;
  dockerSocketPath?: string;
  tailcatExternalDir?: string;
  tailcatBinaryPath?: string;
  onHostUpdatedRestart?: (info: {
    version: string;
    previousVersion: string | null;
    installDir: string;
    activeScriptPath?: string;
  }) => void;
}

export type HotReloadScope = 'all' | 'models' | 'api' | 'media';

export interface HotReloadResult {
  ok: true;
  pid: number;
  uptimeSec: number;
  scope: HotReloadScope;
  changedAgentId?: string;
  reload?: {
    revision: string;
    status: string;
    error: string | null;
    updatedAt: string;
  };
}

export class HostServer {
  readonly db: HostDatabase;
  readonly auth: AuthService;
  readonly bus: EventBus;
  readonly router: ModelRouter;
  readonly modelOAuth: ModelOAuthManager;
  readonly oauthQuota: OAuthQuotaService;
  readonly providerPlugins: ProviderPluginManager;
  readonly magpiePlugins: MagpiePluginHost;
  readonly boxManager: BoxManager;
  readonly connectors: ConnectorsManager;
  readonly composio: ComposioGatewayManager;
  readonly cuaRelay: CuaRelay;
  readonly attachments: AttachmentService;
  readonly kernel: AgentKernel;
  readonly scheduler: AutomationScheduler;
  readonly attachmentService?: AttachmentService;
  readonly voice: VoiceGateway;
  readonly vnc: VncProxy;
  readonly teach: TeachRecordingService;
  readonly localExec: LocalExecBridge;
  readonly push: PushDispatcher;
  readonly oauth: OAuthPkceManager;
  readonly linkPreview: LinkPreviewService;
  readonly updates: HostUpdatesService;
  readonly boxUpdater: BoxUpdaterService;
  readonly tailcat: TailcatNetworkService;
  readonly agyRuntime: AgyRuntimeContext;
  readonly workbenchRuntime: CodingWorkbenchRuntimeContext;
  readonly pluginTriggers: PluginTriggerEngine;
  readonly pluginProxyRegistry: PluginProxyRegistry<{
    db: HostDatabase;
    engine: ReturnType<typeof getPluginEngine>;
    bus: EventBus;
    runtime: AgyRuntimeContext;
    workbenchRuntime: CodingWorkbenchRuntimeContext;
    optionalAuth?: AuthContext | null;
    authenticate?: (r: http.IncomingMessage) => AuthContext | null;
  }>;
  readonly agyBridge: AgyRemoteEventBridge;
  readonly workbenchBridge: CodingWorkbenchEventBridge;
  readonly mcp: RokBotMcpServer;
  readonly rpc: RpcRouter;
  readonly httpServer: http.Server;

  private readonly oauthResolverToken: symbol;
  private readonly mediaResolverToken: symbol;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly webDistDir: string;
  private readonly fetchImpl?: FetchLike;
  private readonly rateLimiter = new RateLimiter();
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private recoveryTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly recoveryResumeDelayMs: number;
  private actualPort = 0;

  constructor(opts: HostServerOptions) {
    this.host = opts.host ?? '127.0.0.1';
    this.requestedPort = opts.port ?? 18990;
    this.recoveryResumeDelayMs = opts.recoveryResumeDelayMs ?? 1500;
    this.fetchImpl = opts.fetchImpl;
    this.webDistDir = path.resolve(
      opts.webDistDir ?? process.env.ROKBOT_WEB_DIST ?? path.join(PACKAGE_ROOT, '../web-ui/dist'),
    );

    this.db = new HostDatabase(opts.dataDir);
    this.auth = new AuthService(this.db, {
      maxDevices: opts.maxDevices,
      pairRateLimit: opts.pairRateLimit,
    });
    this.bus = new EventBus(this.db, { keepaliveMs: opts.keepaliveMs });
    this.modelOAuth = new ModelOAuthManager(this.db, opts.fetchImpl, {
      onCompleted: () => this.hotReloadConfig('models'),
      onAccountConnected: async ({ accountId, providerId }) => {
        try {
          await this.router.syncCatalog({ providerId, autoImportChatProfiles: true });
          this.hotReloadConfig('models');
        } catch {
          // non-fatal
        }
        void this.oauthQuota.fetchAndRecordQuota(accountId, { force: true }).catch(() => {});
      },
      enableLoopbackListeners: process.env.VITEST !== 'true',
    });
    this.router = new ModelRouter(this.db, {
      forceDemo: opts.forceDemoLlm,
      fetchImpl: opts.fetchImpl as typeof fetch | undefined,
      oauthManager: this.modelOAuth,
    });
    this.magpiePlugins = new MagpiePluginHost(this.db, this.modelOAuth, {
      dataDir: this.db.dataDir,
      fetchImpl: opts.fetchImpl as typeof fetch | undefined,
      onAccountConnected: async ({ accountId, providerId }) => {
        try {
          await this.router.syncCatalog({ providerId, autoImportChatProfiles: true });
          this.hotReloadConfig('models');
        } catch {
          // non-fatal
        }
        void this.oauthQuota.fetchAndRecordQuota(accountId, { force: true }).catch(() => {});
      },
    });
    this.router.setMagpiePlugins(this.magpiePlugins);
    this.oauthQuota = new OAuthQuotaService(this.db, this.modelOAuth, opts.fetchImpl, this.magpiePlugins);
    this.providerPlugins = new ProviderPluginManager(this.db, opts.fetchImpl);
    this.boxManager = new BoxManager(this.db, {
      boxMode: opts.boxMode,
      defaultExecUrl: opts.boxExecUrl,
      defaultWindowUrl: opts.boxWindowUrl,
      defaultVncUrl: opts.boxVncUrl,
      defaultDesktopVncUrl: opts.boxDesktopVncUrl,
      defaultBoxToken: opts.boxToken,
      hostWorkspaceDir: opts.hostBoxWorkspaceDir,
      hostWorkspaceIsolation: opts.hostBoxWorkspaceIsolation,
      hostAllowedRoots: opts.hostBoxAllowedRoots,
      hostFullFs: opts.hostBoxFullFs,
      hostGuiEnabled: opts.hostBoxGuiEnabled,
      hostVncUrl: opts.hostBoxVncUrl,
      hostVncUsername: opts.hostBoxVncUsername,
      hostVncPassword: opts.hostBoxVncPassword,
      hostVersion: HOST_VERSION,
      fetchImpl: opts.fetchImpl as typeof fetch | undefined,
    });
    this.connectors = new ConnectorsManager(this.db, {
      fetchImpl: opts.fetchImpl,
      lookupFn: opts.linkPreviewLookupFn,
      bus: this.bus,
    });
    this.composio = new ComposioGatewayManager(this.db, opts.fetchImpl, opts.linkPreviewLookupFn);
    this.cuaRelay = new CuaRelay(this.db);
    const hostCuaExecutor = new HostCuaExecutor({
      execFn: async (req) => {
        const client = this.boxManager.getClientForAgent('main');
        if (!client) {
          throw new HttpError(503, 'Host workspace client is unavailable');
        }
        return await client.exec(req);
      },
    });
    this.cuaRelay.setHostCuaProvider({
      isAvailable: () => {
        const cfg = this.boxManager.getConfig();
        return (
          this.boxManager.getMode() === 'host' &&
          cfg.hostGuiEnabled &&
          detectHostGuiCapabilities(true).available
        );
      },
      getComputerDescriptor: () => {
        const cfg = this.boxManager.getConfig();
        const cap = detectHostGuiCapabilities(cfg.hostGuiEnabled);
        if (this.boxManager.getMode() !== 'host' || !cfg.hostGuiEnabled || !cap.available) {
          return null;
        }
        return {
          id: HOST_LOCAL_COMPUTER_ID,
          label: `${os.hostname()} (Host)`,
          hostname: os.hostname(),
          platform: process.platform,
          arch: process.arch,
          connected: true,
          online: true,
          cuaEnabled: true,
          cuaReady: !hostCuaExecutor.isEmergencyStopped(),
          capabilities: [
            'cua',
            'cua-v2',
            'screen',
            'input',
            'accessibility',
            'host-local',
            ...(hostCuaExecutor.hasTryCuaDriver() || cap.hasTryCuaDriver
              ? ['trycua-driver', 'background-cua']
              : []),
          ],
          displays: [],
          permissions: {
            accessibility: 'granted',
            screenRecording: 'granted',
            platform: process.platform,
            canPrompt: process.platform === 'darwin',
          },
          tools: CUA_DRIVER_TOOLS,
          appVersion: null,
          updateChannel: null,
          updateState: 'idle',
          updateProgress: 0,
          latestVersion: null,
          updateError: null,
          updateUpdatedAtMs: null,
          lastSeenAtMs: Date.now(),
        };
      },
      execute: (action, args, timeoutMs) => hostCuaExecutor.execute(action, args, timeoutMs),
      emergencyStop: (reason) => hostCuaExecutor.emergencyStop(reason),
      resetEmergencyStop: () => hostCuaExecutor.resetEmergencyStop(),
    });
    this.attachments = new AttachmentService(this.db);
    this.push = new PushDispatcher(this.db, opts.fetchImpl);
    this.kernel = new AgentKernel(
      this.db,
      this.bus,
      this.router,
      this.boxManager,
      this.connectors,
      this.cuaRelay,
      this.attachments,
      opts.fetchImpl,
      this.push,
    );
    this.scheduler = new AutomationScheduler(this.db, this.bus);
    this.kernel.setScheduler(this.scheduler);
    this.scheduler.setTriggerHandler(async (agentId, prompt, automationId) => {
      const ag = this.db.getAgentRecord(agentId);
      if (!ag) return;
      const beforeSeq = this.db.nextSeq(agentId) - 1;
      if (prompt.includes('[Inbound Webhook Payload]')) {
        this.kernel.sendPrompt({
          agentId,
          userId: ag.ownerUserId,
          clientNonce: uuid(),
          prompt,
          recordHabit: false,
          role: 'automation',
        });
      } else if (ag.isGroup) {
        const name = this.scheduler.getAutomation(agentId, automationId)?.name;
        this.kernel.runGroupRoutine(agentId, ag.ownerUserId, prompt, name);
      } else {
        await this.kernel.runHiddenTurn(agentId, ag.ownerUserId, prompt, { role: 'automation' });
      }
      await this.kernel.drainAgent(agentId);
      const turnReply = this.db.getLatestVisibleBotReplyAfterSeq(agentId, beforeSeq);
      return turnReply?.preview ? turnReply.preview.replace(/\s+/g, ' ').slice(0, 240) : undefined;
    });
    this.voice = new VoiceGateway(this.db, this.bus, this.kernel, opts.fetchImpl, this.push);
    this.kernel.setVoiceMainThreadNoticeHandler((notice) => this.voice.notifyMainThreadEvent(notice));
    this.kernel.tools.setHooks({
      transferVoiceCallFn: (p) => this.voice.transferCallForAgent(p),
      endVoiceCallFn: (p) => this.voice.endCallForAgent(p),
      initiateIncomingCallFn: (p) => this.voice.initiateIncomingCall(p),
    });
    this.vnc = new VncProxy(this.boxManager, this.db);
    this.teach = new TeachRecordingService(this.db, this.bus, this.boxManager);
    this.localExec = new LocalExecBridge();
    this.oauth = new OAuthPkceManager(this.db, this.connectors, opts.fetchImpl, opts.linkPreviewLookupFn);
    this.oauth.setComposioGateway(this.composio);
    this.connectors.setRuntimeDeps({ bus: this.bus, oauth: this.oauth, composio: this.composio });
    this.linkPreview = new LinkPreviewService(this.db.linkPreviewCacheDir, {
      lookupFn: opts.linkPreviewLookupFn,
    });
    this.updates = new HostUpdatesService(this.db, this.bus, {
      dataDir: opts.dataDir,
      push: this.push,
      fetchImpl: opts.fetchImpl as typeof fetch | undefined,
      lookupFn: opts.linkPreviewLookupFn,
      allowPrivateUpstream: opts.allowPrivateUpdateUpstream,
      onHostUpdatedRestart: opts.onHostUpdatedRestart,
    });
    this.boxUpdater = new BoxUpdaterService(this.db, this.bus, this.boxManager, this.updates, {
      fetchImpl: opts.fetchImpl,
      dockerSocketPath: opts.dockerSocketPath,
    });
    this.tailcat = new TailcatNetworkService(opts.dataDir, {
      externalDir: opts.tailcatExternalDir,
      binaryPath: opts.tailcatBinaryPath,
    });
    this.agyRuntime = createAgyRuntimeContext({
      tailcatStateDir: path.join(opts.dataDir, 'agy-tailcat'),
      getTailcatRelayConfig: () => {
        const cfg = this.tailcat.getConfig();
        let relay = cfg.relay?.trim() || '';
        let derpMapURL = cfg.derpMapURL?.trim() || '';
        if (!relay && !derpMapURL) {
          relay = process.env.ROKBOT_TAILCAT_RELAY?.trim() || '';
          derpMapURL = process.env.ROKBOT_TAILCAT_DERP_MAP_URL?.trim() || '';
        }
        if (!relay && !derpMapURL) {
          try {
            const raw = fs.readFileSync(path.join(os.homedir(), 'rokbot-tailcat', 'state', 'tailcat.json'), 'utf8');
            const parsed = JSON.parse(raw) as { relay?: unknown; derpMapURL?: unknown };
            if (typeof parsed.relay === 'string') relay = parsed.relay.trim();
            if (typeof parsed.derpMapURL === 'string') derpMapURL = parsed.derpMapURL.trim();
          } catch {
            // optional external runner state file
          }
        }
        return { relay, derpMapURL };
      },
    });
    this.pluginTriggers = new PluginTriggerEngine(this.db, {
      bus: this.bus,
      wakeBot: async (agentId, ownerUserId, prompt) => {
        try {
          await this.kernel.runHiddenTurn(agentId, ownerUserId, prompt, { role: 'parent' });
          return { ok: true };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      },
    });
    this.pluginTriggers.registerPluginMeta(AGY_REMOTE_PLUGIN_ID, {
      builtin: true,
      name: 'Antigravity Remote',
      events: ['task_done', 'waiting_for_user'],
      permissions: { botWake: true, notifications: true },
    });
    this.pluginTriggers.registerEnricher(AGY_REMOTE_PLUGIN_ID, ({ event, data }) => {
      const convId = String(data.conversationId ?? data.id ?? '').trim();
      const title = String(data.title ?? '').trim() || (convId ? `对话 ${convId.slice(0, 8)}` : 'Antigravity 任务');
      const link = convId ? `${AGY_REMOTE_MOUNT_PREFIX}/c/${encodeURIComponent(convId)}` : `${AGY_REMOTE_MOUNT_PREFIX}/`;
      const label = event === 'waiting_for_user' ? '等待操作' : '已完成';
      const projectId = typeof data.projectId === 'string' && data.projectId.trim() ? data.projectId.trim() : undefined;
      const projectName = typeof data.projectName === 'string' && data.projectName.trim() ? data.projectName.trim() : undefined;
      const projLabel = [projectName, projectId].filter(Boolean).join(' / ');
      return {
        title: `[AGY Remote · ${label}] ${title}`,
        summary: typeof data.latestReply === 'string' && data.latestReply ? data.latestReply.slice(0, 300) : `${title} (${label})`,
        promptContext: `任务: ${title}${projLabel ? `\n项目: ${projLabel}` : ''}\n对话 ID: ${convId || 'N/A'}\n链接: ${link}`,
        projectId,
        conversationId: convId,
      };
    });
    const pluginEngine = getPluginEngine(this.db, { bus: this.bus });
    this.mcp = new RokBotMcpServer({
      db: this.db,
      bus: this.bus,
      kernel: this.kernel,
      attachments: this.attachments,
      push: this.push,
      hostVersion: HOST_VERSION,
      getConnectedMachines: () => {
        const out: Array<{
          kind: 'agy-remote' | 'coding-workbench';
          machineId: string;
          label: string;
          hubOnline: boolean;
          platform?: string;
        }> = [];
        for (const s of this.agyRuntime.tunnelHub.listSessions()) {
          out.push({
            kind: 'agy-remote',
            machineId: s.info.machineId,
            label: s.info.label,
            hubOnline: Boolean(s.info.hubOnline),
            platform: s.info.platform,
          });
        }
        for (const s of this.workbenchRuntime.tunnelHub.listSessions()) {
          out.push({
            kind: 'coding-workbench',
            machineId: s.info.machineId,
            label: s.info.label,
            hubOnline: Boolean(s.info.hubOnline),
            platform: s.info.platform,
          });
        }
        return out;
      },
    });
    this.kernel.setMcpQuestionResolutionHook((askId, resolution) => {
      this.mcp.store.resolveQuestion(askId, resolution);
    });
    pluginEngine.attachMcpStore(this.mcp.store);
    let cachedHostAcpToken: string | null = null;
    this.workbenchRuntime = createCodingWorkbenchRuntimeContext(opts.dataDir, {
      getMcpInjectionConfig: async () => {
        if (!this.actualPort) return null;
        if (!cachedHostAcpToken) {
          const admin = this.db.getFirstAdminUser();
          if (!admin) return null;
          const created = this.mcp.store.createToken(admin.id, {
            name: 'Host Coding Workbench (ACP Auto-Inject)',
            clientKind: 'acp',
          });
          cachedHostAcpToken = created.token;
        }
        return {
          url: `http://127.0.0.1:${this.actualPort}/mcp`,
          token: cachedHostAcpToken,
          name: 'rokbot',
        };
      },
    });
    pluginEngine.attachAgyRuntime(this.agyRuntime);
    pluginEngine.attachWorkbenchRuntime(this.workbenchRuntime);
    pluginEngine.attachTriggerEngine(this.pluginTriggers);
    this.pluginTriggers.registerPluginMeta(CODING_WORKBENCH_PLUGIN_ID, {
      builtin: true,
      name: 'Coding Workbench',
      events: ['task_done', 'waiting_for_user'],
      permissions: { botWake: true, notifications: true },
    });
    this.pluginTriggers.registerEnricher(CODING_WORKBENCH_PLUGIN_ID, ({ event, data }) => {
      const threadId = String(data.threadId ?? data.conversationId ?? data.id ?? '').trim();
      const title = String(data.title ?? '').trim() || (threadId ? `线程 ${threadId.slice(0, 8)}` : '编码任务');
      const link = threadId ? `${CODING_WORKBENCH_MOUNT_PREFIX}/c/${encodeURIComponent(threadId)}` : `${CODING_WORKBENCH_MOUNT_PREFIX}/`;
      const label = event === 'waiting_for_user' ? '等待审批' : '已完成';
      const projectId = typeof data.projectId === 'string' && data.projectId.trim() ? data.projectId.trim() : undefined;
      const projectName = typeof data.projectName === 'string' && data.projectName.trim() ? data.projectName.trim() : undefined;
      const branch = typeof data.branch === 'string' && data.branch.trim() ? data.branch.trim() : undefined;
      const projLabel = [projectName, branch].filter(Boolean).join(' · ');
      return {
        title: `[编码工作台 · ${label}] ${title}`,
        summary:
          event === 'waiting_for_user'
            ? String(data.approvalDetail ?? data.approvalTitle ?? `${title} 等待审批`).slice(0, 300)
            : typeof data.latestReply === 'string' && data.latestReply
              ? data.latestReply.slice(0, 300)
              : `${title} (${label})`,
        promptContext: `任务: ${title}${projLabel ? `\n项目/分支: ${projLabel}` : ''}\n线程 ID: ${threadId || 'N/A'}\n链接: ${link}`,
        projectId,
        conversationId: threadId,
      };
    });
    this.pluginProxyRegistry = new PluginProxyRegistry();
    this.pluginProxyRegistry.register(AGY_REMOTE_PLUGIN_ID, {
      handleHttp: (req, res, url, ctx) =>
        handleAgyRemoteHttp(req, res, url, ctx.optionalAuth ?? null, {
          db: ctx.db,
          engine: ctx.engine,
          bus: ctx.bus,
          runtime: ctx.runtime,
        }),
      handleUpgrade: (req, socket, head, url, ctx) =>
        handleAgyRemoteUpgrade(req, socket, head, url, {
          db: ctx.db,
          engine: ctx.engine,
          bus: ctx.bus,
          runtime: ctx.runtime,
          authenticate: ctx.authenticate ?? (() => null),
        }),
    });
    this.pluginProxyRegistry.register(CODING_WORKBENCH_PLUGIN_ID, {
      handleHttp: (req, res, url, ctx) =>
        handleCodingWorkbenchHttp(req, res, url, ctx.optionalAuth ?? null, {
          db: ctx.db,
          engine: ctx.engine,
          bus: ctx.bus,
          runtime: ctx.workbenchRuntime,
        }),
      handleUpgrade: (req, socket, head, url, ctx) =>
        handleCodingWorkbenchUpgrade(req, socket, head, url, {
          db: ctx.db,
          engine: ctx.engine,
          bus: ctx.bus,
          runtime: ctx.workbenchRuntime,
          authenticate: ctx.authenticate ?? (() => null),
        }),
    });
    this.agyBridge = new AgyRemoteEventBridge(this.db, this.bus, pluginEngine, this.agyRuntime, this.pluginTriggers);
    this.workbenchBridge = new CodingWorkbenchEventBridge(this.db, this.bus, pluginEngine, this.workbenchRuntime, this.pluginTriggers);
    pluginEngine.attachConnectorsReloader(() => {
      this.connectors.reloadPlugins();
    });
    this.connectors.startWatching();
    this.rpc = new RpcRouter({
      db: this.db,
      auth: this.auth,
      bus: this.bus,
      kernel: this.kernel,
      router: this.router,
      hotReloadConfig: (scope, changedAgentId) => this.hotReloadConfig(scope, changedAgentId),
      boxManager: this.boxManager,
      connectors: this.connectors,
      cuaRelay: this.cuaRelay,
      attachments: this.attachments,
      scheduler: this.scheduler,
      voice: this.voice,
      teach: this.teach,
    });

    this.httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          try {
            sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal server error' });
          } catch {
            res.end();
          }
        } else {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      });
    });
    this.httpServer.keepAliveTimeout = 65_000;
    this.httpServer.headersTimeout = 70_000;

    this.httpServer.on('upgrade', (req, socket, head) => {
      let url: URL;
      try {
        url = new URL(normalizeVncUpgradeUrl(req.url), `http://${req.headers.host || 'localhost'}`);
      } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const normPath = url.pathname.replace(/^\/+/, '/');
      if (normPath === '/local/voice/realtime') {
        this.voice.handleUpgrade(req, socket, head);
        return;
      }
      if (normPath.startsWith('/vnc/')) {
        this.vnc.handleUpgrade(req, socket, head, url);
        return;
      }
      if (normPath === '/local/plugins/agy-remote/tunnel') {
        let authCtx = null;
        try {
          authCtx = this.auth.authenticateDeviceRequest(req);
        } catch {
          authCtx = null;
        }
        if (!authCtx) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        this.agyRuntime.tunnelHub.handleDesktopUpgrade(req, socket, head, url, authCtx);
        return;
      }
      if (normPath === '/local/plugins/coding-workbench/tunnel' || normPath === '/local/plugins/coding-workbench/proxy-tunnel') {
        let authCtx = null;
        try {
          authCtx = this.auth.authenticateDeviceRequest(req);
        } catch {
          authCtx = null;
        }
        if (!authCtx) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        this.workbenchRuntime.tunnelHub.handleDesktopUpgrade(req, socket, head, url, authCtx);
        return;
      }
      if (normPath.startsWith('/plugins/')) {
        void this.pluginProxyRegistry
          .handleUpgrade(req, socket, head, url, {
            db: this.db,
            engine: getPluginEngine(this.db, { bus: this.bus }),
            bus: this.bus,
            runtime: this.agyRuntime,
            workbenchRuntime: this.workbenchRuntime,
            authenticate: (r) => {
              try {
                return this.auth.authenticateDeviceRequest(r);
              } catch {
                return null;
              }
            },
          })
          .then((handled) => {
            if (!handled) {
              socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
              socket.destroy();
            }
          })
          .catch(() => {
            try {
              socket.destroy();
            } catch {
              // ignore
            }
          });
        return;
      }
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });

    this.oauthResolverToken = registerExternalOAuthResolver(this.db.dataDir, (accountId, opts) =>
      this.modelOAuth.resolveAccessTokenWithMeta(accountId, opts),
    );
    this.mediaResolverToken = registerExternalAdminMediaResolver(
      this.db.dataDir,
      buildExternalAdminMediaResolver(this.db),
    );
  }

  get port(): number {
    return this.actualPort;
  }

  get url(): string {
    const addr = this.host === '0.0.0.0' || this.host === '::' ? '127.0.0.1' : this.host;
    return `http://${addr}:${this.actualPort}`;
  }

  hotReloadConfig(scope: HotReloadScope = 'all', changedAgentId?: string): HotReloadResult {
    let reload: HotReloadResult['reload'];
    if (scope === 'models' || scope === 'all') {
      const res = this.router.reloadFromDb(changedAgentId ? { agentId: changedAgentId } : undefined);
      reload = res.reload;
      this.bus.publish('model-config', {
        revision: res.reload.revision,
        updatedAt: res.reload.updatedAt,
        ...(changedAgentId ? { changedAgentId } : {}),
        scope,
      });
    }
    if (scope === 'media' || scope === 'all') {
      clearExternalServiceConfigCache();
    }
    if (scope === 'api' || scope === 'all') {
      this.bus.publish('host-settings', { fields: ['runtime', 'tenant', 'cors'] });
    }
    return {
      ok: true,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      scope,
      ...(changedAgentId ? { changedAgentId } : {}),
      ...(reload ? { reload } : {}),
    };
  }

  /** Makes chat history that older auto-compaction checkpoints hid visible again; see HostDatabase. */
  private restoreCompactionArchivedEntries(): void {
    let report: CompactionArchiveRestoreReport;
    try {
      report = this.db.restoreCompactionArchivedEntries();
    } catch (err) {
      console.warn(
        `[rokbot-host] Could not restore entries hidden by old compaction checkpoints: ${(err as Error)?.message ?? err}`,
      );
      return;
    }
    if (report.restoredEntries > 0) {
      console.log(
        `[rokbot-host] Restored ${report.restoredEntries} entries hidden by old compaction checkpoints` +
          (report.keptSupersededEntries > 0 ? ` (${report.keptSupersededEntries} superseded entries left hidden)` : ''),
      );
    }
    if (report.ambiguousAgents.length > 0) {
      console.warn(
        `[rokbot-host] Left ${report.ambiguousAgents.length} conversation(s) untouched: hidden entries below a compaction boundary could not be attributed unambiguously (${report.ambiguousAgents.slice(0, 5).join(', ')}${report.ambiguousAgents.length > 5 ? ', …' : ''})`,
      );
    }
  }

  async start(startScheduler = true): Promise<void> {
    const integrity = runIntegrityCheck(this.db.db);
    if (!integrity.ok) {
      this.db.recordSecurityAudit({
        eventType: 'db_integrity_check_failed',
        outcome: 'error',
        detail: { messages: integrity.messages },
      });
    }
    this.restoreCompactionArchivedEntries();
    // Settles approval cards that expired while the Host was down and keeps watching the rest.
    this.kernel.approvalExpiry.start();
    const maxBindAttempts = process.env.ROKBOT_HANDOFF_WAIT_PID ? 60 : 1;
    let lastBindErr: unknown = null;
    for (let attempt = 0; attempt < maxBindAttempts; attempt++) {
      try {
        await new Promise<void>((resolve, reject) => {
          this.httpServer.once('error', reject);
          this.httpServer.listen(this.requestedPort, this.host, () => {
            this.httpServer.off('error', reject);
            const addr = this.httpServer.address();
            this.actualPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
            resolve();
          });
        });
        lastBindErr = null;
        break;
      } catch (err) {
        lastBindErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EADDRINUSE' && attempt < maxBindAttempts - 1) {
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        throw err;
      }
    }
    if (lastBindErr) throw lastBindErr;
    if (startScheduler) {
      recoverInterruptedRuns(this.db, this.bus, {
        ledger: this.kernel.pendingWorkLedger,
        resumeAgent: ({ agentId, userId, prompt, role, resumeAttempts, interruptedEntries }) => {
          // A group resumes with the members that were working. A turn cut off before it had speakers
          // is routed by the mentions in its prompt instead.
          const groupSpeakerIds = interruptedEntries.some((e) => e.kind === 'turn' && !e.speakerIds)
            ? []
            : [...new Set(interruptedEntries.flatMap((e) => e.speakerIds ?? []))];
          const recoveredAtMs = Date.now();
          const trigger = () => {
            if (!this.db.db.open || this.kernel.pendingWorkLedger.shuttingDown) return;
            // A pending user admission is a durable obligation. Queue it even if
            // another turn arrived while the recovery timer was outstanding.
            if (this.recoveryResumeDelayMs > 0 && !interruptedEntries.some((e) => e.admitted)) {
              const newerUser = this.db.db
                .prepare(
                  "SELECT 1 FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND kind = 'message' AND timestamp_ms > ? AND payload_json LIKE '%\"role\":\"user\"%' LIMIT 1",
                )
                .get(agentId, recoveredAtMs);
              if (newerUser || this.kernel.isAgentBusy(agentId)) {
                this.kernel.pendingWorkLedger.finishRecovery(interruptedEntries);
                return;
              }
            }
            console.log(
              `[rokbot-host] Resuming interrupted work for agent ${agentId} (attempt ${resumeAttempts}/${DEFAULT_MAX_RESUME_ATTEMPTS})`,
            );
            void this.kernel.runHiddenTurn(agentId, userId, prompt, {
              role,
              resumeAttempts,
              recoveredEntries: interruptedEntries,
              ...(groupSpeakerIds.length > 0 ? { groupSpeakerIds } : {}),
            }).catch((err) => console.warn(`[rokbot-host] Failed to resume ${agentId}:`, err));
          };
          if (this.recoveryResumeDelayMs <= 0) {
            trigger();
            return;
          }
          const t = setTimeout(() => {
            this.recoveryTimers.delete(t);
            trigger();
          }, this.recoveryResumeDelayMs);
          t.unref?.();
          this.recoveryTimers.add(t);
        },
      });
      this.kernel.setAutoOnboardingEnabled(true);
      this.kernel.backgroundWatchdog.start();
      this.kernel.idleCompaction.start();
      this.kernel.memoryScheduler.start();
      this.scheduler.start();
      this.kernel.proactive.start();
      this.updates.start();
      this.agyBridge.start();
    }
    await this.tailcat.start(`127.0.0.1:${this.actualPort}`).catch(() => {});
    if (!this.maintenanceTimer) {
      this.maintenanceTimer = setInterval(() => {
        try {
          runCheckpointAndVacuum(this.db.db);
        } catch {
          // ignore periodic maintenance failure
        }
      }, 30 * 60 * 1000);
      this.maintenanceTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    for (const t of this.recoveryTimers) {
      clearTimeout(t);
    }
    this.recoveryTimers.clear();
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    this.kernel.setAutoOnboardingEnabled(false);
    this.scheduler.stop();
    this.kernel.proactive.stop();
    this.kernel.backgroundWatchdog.stop();
    this.kernel.memoryScheduler.stop();
    this.kernel.memoryExtractor.stop();
    this.teach.disposeAll();
    this.connectors.close();
    this.updates.stop();
    this.agyBridge.stop();
    this.workbenchBridge.stop();
    await this.tailcat.close().catch(() => {});
    this.modelOAuth.close();
    unregisterExternalOAuthResolver(this.db.dataDir, this.oauthResolverToken);
    unregisterExternalAdminMediaResolver(this.db.dataDir, this.mediaResolverToken);
    this.workbenchRuntime.tunnelHub.closeAll();
    this.agyRuntime.tunnelHub.closeAll();
    this.agyRuntime.tailcatForwarder.closeAll();
    await this.workbenchRuntime.localProxy?.stop();
    await this.agyRuntime.localProxy.stop();
    await this.kernel.stopAll();
    this.bus.closeAll();
    this.voice.closeAll();
    this.localExec.closeAll();
    try {
      runCheckpointAndVacuum(this.db.db);
    } catch {
      // ignore on shutdown
    }
    await new Promise<void>((resolve) => {
      if (!this.httpServer.listening) {
        resolve();
        return;
      }
      let settled = false;
      let forceCloseTimer: ReturnType<typeof setTimeout> | null = null;
      let hardTimeout: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (forceCloseTimer) clearTimeout(forceCloseTimer);
        if (hardTimeout) clearTimeout(hardTimeout);
        resolve();
      };
      this.httpServer.close(done);
      // Drop idle keep-alive sockets (e.g. reverse proxy pools) immediately so
      // seamless self-update restarts cannot deadlock waiting on open sockets.
      this.httpServer.closeIdleConnections?.();
      forceCloseTimer = setTimeout(() => {
        this.httpServer.closeAllConnections?.();
      }, 250);
      forceCloseTimer.unref?.();
      hardTimeout = setTimeout(done, 3_000);
      hardTimeout.unref?.();
    });
    this.db.close();
  }

  private getOrigin(req: IncomingMessage): string {
    const rawXf = req.headers['x-forwarded-proto'];
    const proto =
      typeof rawXf === 'string' && rawXf.trim()
        ? rawXf.split(',')[0]!.trim().toLowerCase()
        : isHttpsRequest(req)
          ? 'https'
          : 'http';
    const host = req.headers.host ?? `127.0.0.1:${this.actualPort}`;
    return `${proto}://${host}`;
  }

  private async handleInviteRedeem(
    req: IncomingMessage,
    res: ServerResponse,
    token: string,
    publicOrigin: string,
  ): Promise<void> {
    const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
    this.rateLimiter.consumeOrThrow(
      `invite-accept:${remoteIp}`,
      15,
      60_000,
      'too many invite attempts; retry later',
    );
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : username;
    const autoLogin = body.autoLogin === true;
    const rawDeviceName = typeof body.deviceName === 'string' ? body.deviceName.trim() : '';
    const safeDeviceName = (rawDeviceName || 'Web Browser').slice(0, 80);

    // Atomic check-and-increment + user creation inside a single SQLite transaction (prevents maxUses TOCTOU race)
    const redeemTx = this.db.db.transaction(() => {
      const latestInvites = this.db.getJsonScope<InviteTokenRecord[]>('invite_tokens', []);
      const resolution = resolveInviteToken(latestInvites, token);
      if (!resolution.ok) {
        throw new HttpError(resolution.status, resolution.message, undefined, {
          error: resolution.message,
          reason: resolution.reason,
        });
      }
      const createdUser = this.auth.createUser({
        username,
        displayName: displayName || username,
        password,
        role: resolution.role,
      });
      this.db.setJsonScope(
        'invite_tokens',
        latestInvites.map((i) => (i.id === resolution.invite.id ? { ...i, uses: (i.uses ?? 0) + 1 } : i)),
      );
      return { user: createdUser, invite: resolution.invite };
    });
    const { user, invite: redeemedInvite } = redeemTx();
    this.db.recordSecurityAudit({
      eventType: 'invite_redeemed',
      actorUserId: user.id,
      targetId: redeemedInvite.id,
      remoteIp,
      outcome: 'allowed',
      detail: { username: user.username, role: user.role },
    });

    let autoLoginResult: { deviceId: string; token: string } | null = null;
    const headers: Record<string, string> = {};
    if (autoLogin) {
      try {
        const loginRes = this.auth.login(
          {
            username: user.username,
            password,
            platform: 'web',
            clientKind: 'web',
            deviceName: safeDeviceName,
          },
          publicOrigin,
          remoteIp,
        );
        autoLoginResult = { deviceId: loginRes.deviceId, token: loginRes.token };
        headers['Set-Cookie'] = cookie(WEB_COOKIE_NAME, loginRes.token, {
          maxAgeSec: 30 * 86400,
          sameSite: 'Strict',
          secure: isHttpsRequest(req),
        });
      } catch {
        // User creation already succeeded; client can still sign in manually via /web/login
      }
    }

    sendJson(
      res,
      201,
      {
        ok: true,
        user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role },
        webLoginUrl: `${publicOrigin}/web/login`,
        webAppUrl: `${publicOrigin}/web/`,
        ...(autoLoginResult ? { autoLoggedIn: true, deviceId: autoLoginResult.deviceId } : {}),
      },
      headers,
    );
  }

  private getPublicOrigin(req: IncomingMessage): string {
    const configured = process.env.ROKBOT_PUBLIC_URL?.trim().replace(/\/+$/, '');
    if (configured) return configured;
    return this.getOrigin(req);
  }

  private applyCors(req: IncomingMessage, res: ServerResponse): void {
    const globalSettings = this.db.getJsonScope<Record<string, unknown>>('global', {});
    const extraAllowlist = Array.isArray(globalSettings.corsAllowedOrigins)
      ? globalSettings.corsAllowedOrigins.filter((x): x is string => typeof x === 'string')
      : [];
    const allowedOrigin = resolveAllowedCorsOrigin(req, extraAllowlist);
    if (allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
    for (const [k, v] of Object.entries(CORS_COMMON_HEADERS)) {
      res.setHeader(k, v);
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!req.url?.startsWith('/canvas/')) {
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.applyCors(req, res);
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      const origin = this.getOrigin(req);
      const publicOrigin = this.getPublicOrigin(req);
      let url: URL;
      try {
        url = new URL(req.url || '/', origin);
      } catch {
        throw badRequest('invalid request URL or Host header');
      }
      const pathname = url.pathname;
      /* ---------------------- 1. Health ---------------------- */
      if ((pathname === '/health' || pathname === '/healthz') && method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          initialized: this.auth.isInitialized(),
          version: HOST_VERSION.replace(/-native$/i, ''),
          fullVersion: HOST_VERSION,
          bootId: HOST_BOOT_ID,
        });
        return;
      }

      /* ---------------------- 2. Root & Admin UI ---------------------- */
      if (pathname === '/' && method === 'GET') {
        res.writeHead(302, { Location: this.auth.isInitialized() ? '/web/' : '/admin/' });
        res.end();
        return;
      }

      if (
        (pathname === '/favicon.svg' ||
          pathname === '/favicon.ico' ||
          pathname === '/web/favicon.svg' ||
          pathname === '/web/favicon.ico') &&
        (method === 'GET' || method === 'HEAD')
      ) {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(method === 'HEAD' ? undefined : ROKBOT_FAVICON_SVG);
        return;
      }

      if (pathname === '/admin' && (method === 'GET' || method === 'HEAD')) {
        res.writeHead(302, { Location: `/admin/${url.search}`, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      if (pathname === '/admin/' && (method === 'GET' || method === 'HEAD')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(method === 'HEAD' ? undefined : ADMIN_HTML);
        return;
      }

      if (pathname.startsWith('/admin/api/')) {
        const handled = await handleAdminApi(req, res, url, {
          db: this.db,
          auth: this.auth,
          bus: this.bus,
          router: this.router,
          kernel: this.kernel,
          modelOAuth: this.modelOAuth,
          oauthQuota: this.oauthQuota,
          providerPlugins: this.providerPlugins,
          magpiePlugins: this.magpiePlugins,
          hotReloadConfig: (scope, changedAgentId) => this.hotReloadConfig(scope, changedAgentId),
          boxManager: this.boxManager,
          scheduler: this.scheduler,
          connectors: this.connectors,
          oauth: this.oauth,
          composio: this.composio,
          cuaRelay: this.cuaRelay,
          updates: this.updates,
          boxUpdater: this.boxUpdater,
          tailcat: this.tailcat,
          bootId: HOST_BOOT_ID,
          attachments: this.attachments,
          origin: publicOrigin,
          webDistDir: this.resolveWebDistDir(),
          fetchImpl: this.fetchImpl,
        });
        if (!handled) throw notFound('unknown admin endpoint');
        return;
      }

      /* ---------------------- 3. Connect & Login ---------------------- */
      if ((pathname === '/connect/login' || pathname === '/connect/pair') && method === 'POST') {
        const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
        const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
        this.rateLimiter.consumeOrThrow(`connect-login:${remoteIp}`, 30, 60_000, 'too many login attempts; retry later');
        const cookies = parseCookies(req.headers.cookie);
        const existingWebToken = cookies[WEB_COOKIE_NAME];
        const existingWebDev =
          existingWebToken && TOKEN_RE.test(existingWebToken)
            ? this.db.getDeviceByTokenHash(sha256Hex(existingWebToken))
            : null;
        const result = this.auth.login(
          {
            deviceName: String(body.deviceName ?? ''),
            platform: String(body.platform ?? 'desktop'),
            clientKind: typeof body.clientKind === 'string' ? body.clientKind : undefined,
            clientDeviceId: typeof body.clientDeviceId === 'string' ? body.clientDeviceId : undefined,
            bundleId: typeof body.bundleId === 'string' ? body.bundleId : undefined,
            appVersion: typeof body.appVersion === 'string' ? body.appVersion : undefined,
            pairingKey: typeof body.pairingKey === 'string' ? body.pairingKey : undefined,
            password: typeof body.password === 'string' ? body.password : undefined,
            username: typeof body.username === 'string' ? body.username : undefined,
            reuseDeviceId: existingWebDev?.id,
          },
          publicOrigin,
          remoteIp,
        );
        this.db.recordSecurityAudit({
          eventType: 'device_login',
          actorUserId: result.user.id,
          actorDeviceId: result.deviceId,
          targetId: result.deviceId,
          remoteIp,
          outcome: 'allowed',
          detail: { platform: result.platform, username: result.user.username },
        });
        const headers: Record<string, string> = {};
        if (result.platform === 'web') {
          headers['Set-Cookie'] = cookie(WEB_COOKIE_NAME, result.token, {
            maxAgeSec: 30 * 86400,
            sameSite: 'Strict',
            secure: isHttpsRequest(req),
          });
        }
        const tailcatSummary = this.tailcat.getClientSummary();
        sendJson(
          res,
          201,
          {
            deviceId: result.deviceId,
            token: result.token,
            gatewayUrl: result.gatewayUrl,
            notificationUrl: result.notificationUrl,
            user: result.user,
            ...(tailcatSummary.link ? { tailcatLink: tailcatSummary.link } : {}),
            tailcat: tailcatSummary,
          },
          headers,
        );
        return;
      }

      if (pathname === '/connect/status' && method === 'GET') {
        const auth = this.auth.authenticateDeviceRequest(req);
        sendJson(res, 200, {
          deviceId: auth.device?.id ?? 'web',
          deviceName: auth.device?.deviceName ?? auth.user.displayName,
          platform: auth.device?.platform ?? 'web',
          connected: true,
          needsModel: this.router.needsModel(),
          brand: 'RokBot',
          hostName: os.hostname(),
          lastSeenAt: auth.device?.lastSeenAtMs ?? Date.now(),
          user: {
            id: auth.user.id,
            username: auth.user.username,
            displayName: auth.user.displayName,
            role: auth.user.role,
          },
          tailcat: this.tailcat.getClientSummary(),
        });
        return;
      }

      if (pathname === '/connect/attachment' && method === 'POST') {
        const auth = this.auth.authenticateDeviceRequest(req);
        const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
        const fileUrl = typeof body.url === 'string' ? body.url : '';
        const explicitAgentId =
          typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
        const cleaned = fileUrl.startsWith('file://') ? fileUrl.slice(7) : fileUrl;
        const absCleaned = path.isAbsolute(cleaned)
          ? path.resolve(cleaned)
          : path.resolve(this.db.agentsDir, cleaned);
        const realAgentsDir = fs.existsSync(this.db.agentsDir)
          ? fs.realpathSync(this.db.agentsDir)
          : path.resolve(this.db.agentsDir);
        const relLogical = path.relative(this.db.agentsDir, absCleaned);
        const relReal = path.relative(realAgentsDir, absCleaned);
        const pickedRel =
          relLogical && !relLogical.startsWith('..') && !path.isAbsolute(relLogical)
            ? relLogical
            : relReal && !relReal.startsWith('..') && !path.isAbsolute(relReal)
              ? relReal
              : '';
        const inferredAgentId = explicitAgentId ?? (pickedRel ? pickedRel.split(path.sep)[0] : undefined);
        if (!inferredAgentId) {
          throw forbidden('connect/attachment: cannot infer target agent');
        }
        this.auth.assertAgentAccess(auth, inferredAgentId);
        const targetPath =
          !explicitAgentId && !path.isAbsolute(cleaned) && !fileUrl.startsWith('file://')
            ? absCleaned
            : fileUrl;
        sendJson(res, 200, this.attachments.readImageDataUrl(targetPath, true, inferredAgentId));
        return;
      }

      /* ---------------------- 4. Web Auth Helpers & Static Web UI ---------------------- */
      if (pathname === '/web/api/session' && method === 'GET') {
        try {
          const auth = this.auth.authenticateDeviceRequest(req);
          sendJson(res, 200, {
            authenticated: true,
            deviceId: auth.device?.id ?? null,
            user: {
              id: auth.user.id,
              username: auth.user.username,
              displayName: auth.user.displayName,
              role: auth.user.role,
            },
          });
        } catch {
          sendJson(res, 200, { authenticated: false, deviceId: null, user: null });
        }
        return;
      }

      if (pathname === '/web/api/logout' && method === 'POST') {
        try {
          const auth = this.auth.authenticateDeviceRequest(req);
          if (auth.device) {
            this.db.revokeDevice(auth.device.id);
            this.boxManager.revokeTicketsForDevice(auth.device.id);
          }
        } catch {
          // clear cookie regardless
        }
        sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': cookie(WEB_COOKIE_NAME, '', { maxAgeSec: 0, sameSite: 'Strict', secure: isHttpsRequest(req) }) },
        );
        return;
      }

      if (pathname === '/web' && (method === 'GET' || method === 'HEAD')) {
        res.writeHead(302, { Location: `/web/${url.search}`, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      if (pathname.startsWith('/web/') && (method === 'GET' || method === 'HEAD')) {
        this.serveWebUi(req, res, pathname);
        return;
      }

      /* ---------------------- 4b. Invites, OAuth Callback, Federation Incoming ---------------------- */
      if (pathname === '/api/federation/incoming' && method === 'POST') {
        await handlePublicFederationIncoming(req, res, this.db);
        return;
      }

      if (pathname === '/oauth/callback' && method === 'GET') {
        const state = url.searchParams.get('state') ?? '';
        const code = url.searchParams.get('code') ?? '';
        const connectedAccountId =
          url.searchParams.get('connectedAccountId') ??
          url.searchParams.get('connected_account_id') ??
          undefined;
        const oauthErr = url.searchParams.get('error') ?? '';
        const oauthErrDesc = url.searchParams.get('error_description') ?? '';
        const renderOAuthHtml = (opts: {
          statusCode: number;
          ok: boolean;
          title: string;
          detail: string;
          providerLabel?: string;
          postMessageType: 'rokbot-model-oauth-callback' | 'rokbot-oauth-callback';
          postMessageExtra?: Record<string, unknown>;
          deepLinkUrl?: string;
          autoDeepLink?: boolean;
        }) => {
          const safeTitle = escapeHtml(opts.title);
          const safeDetail = escapeHtml(opts.detail);
          const safeProvider = escapeHtml(opts.providerLabel ?? '');
          const safeDeepLink = opts.deepLinkUrl ? escapeHtml(opts.deepLinkUrl) : '';
          const safeDeepLinkJs = opts.deepLinkUrl
            ? JSON.stringify(opts.deepLinkUrl).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
            : 'null';
          const payload = JSON.stringify({
            type: opts.postMessageType,
            ok: opts.ok,
            ...(opts.postMessageExtra ?? {}),
          })
            .replace(/</g, '\\u003c')
            .replace(/>/g, '\\u003e')
            .replace(/&/g, '\\u0026');
          const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${safeTitle}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #FCFCFC; color: #141414; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 16px; }
  .card { max-width: 420px; width: 100%; background: #FFF; border: 1px solid #E5E5EA; border-radius: 18px; padding: 28px 24px; text-align: center; box-shadow: 0 14px 40px rgba(0,0,0,0.08); }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-bottom: 12px; background: ${opts.ok ? 'rgba(22,163,74,0.12)' : 'rgba(220,38,38,0.12)'}; color: ${opts.ok ? '#16A34A' : '#DC2626'}; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 13px; color: #6E6E73; margin: 0 0 18px; word-break: break-word; }
  .actions { display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; }
  button, a.btn { border: 0; background: #141414; color: #FFF; padding: 9px 18px; border-radius: 999px; font-size: 13px; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; }
  a.btn-secondary { background: #F2F2F7; color: #141414; }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">${opts.ok ? 'Connected' : 'Authorization Failed'}</div>
    <h1>${safeTitle}</h1>
    ${safeProvider ? `<p>${safeProvider}</p>` : ''}
    <p>${safeDetail}</p>
    <div class="actions">
      ${safeDeepLink ? `<a class="btn btn-secondary" href="${safeDeepLink}">Open RokBot App</a>` : ''}
      <button type="button" onclick="window.close()">Close Window</button>
    </div>
  </div>
  <script>
    (function () {
      var hasOpener = false;
      try {
        if (window.opener && typeof window.opener.postMessage === 'function') {
          hasOpener = true;
          window.opener.postMessage(${payload}, '*');
        }
      } catch (e) {}
      var dl = ${safeDeepLinkJs};
      if (!hasOpener && ${opts.autoDeepLink ? 'true' : 'false'} && dl) {
        try {
          setTimeout(function () { window.location.href = dl; }, 120);
        } catch (e) {}
      }
    })();
  </script>
</body>
</html>`;
          res.writeHead(opts.statusCode, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(html);
        };

        if (this.modelOAuth.isModelOAuthState(state)) {
          try {
            const result = await this.modelOAuth.completeCallbackOrManual({
              callbackUrl: url.toString(),
              state,
              code,
            });
            this.hotReloadConfig('models');
            renderOAuthHtml({
              statusCode: 200,
              ok: true,
              title: 'Model OAuth Connected',
              detail: `Account "${result.account.accountLabel}" is now linked to provider ${result.providerId}. You can close this window.`,
              providerLabel: result.oauthProviderId,
              postMessageType: 'rokbot-model-oauth-callback',
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const st = err instanceof HttpError ? err.status : 400;
            renderOAuthHtml({
              statusCode: st,
              ok: false,
              title: 'Model OAuth Error',
              detail: msg,
              postMessageType: 'rokbot-model-oauth-callback',
              postMessageExtra: { error: msg },
            });
          }
          return;
        }

        const pendingMeta = state ? this.oauth.getPendingStateMeta(state) : null;
        const acceptHeader = String(req.headers.accept ?? '').toLowerCase();
        const prefersJson = acceptHeader.includes('application/json') && !acceptHeader.includes('text/html');
        if (oauthErr) {
          const detail = oauthErrDesc ? `${oauthErr}: ${oauthErrDesc}` : oauthErr;
          if (state) this.oauth.recordFailedCallback(state, detail);
          if (prefersJson) {
            sendJson(res, 400, { ok: false, error: oauthErr, ...(oauthErrDesc ? { errorDescription: oauthErrDesc } : {}) });
            return;
          }
          const dl = `rokbot://oauth/callback?error=${encodeURIComponent(oauthErr)}${state ? `&state=${encodeURIComponent(state)}` : ''}`;
          renderOAuthHtml({
            statusCode: 400,
            ok: false,
            title: 'Connector OAuth Error',
            detail,
            postMessageType: 'rokbot-oauth-callback',
            postMessageExtra: { state, error: detail, status: 'error' },
            deepLinkUrl: dl,
            autoDeepLink: pendingMeta?.returnTo === 'client',
          });
          return;
        }

        const label = url.searchParams.get('label') ?? undefined;
        try {
          const result = await this.oauth.completeCallback({
            state,
            code,
            label,
            connectedAccountId,
          });
          if (prefersJson) {
            sendJson(res, 200, result);
            return;
          }
          const dl = `rokbot://oauth/callback?connectorId=${encodeURIComponent(result.connectorId)}&accountId=${encodeURIComponent(result.accountId)}&state=${encodeURIComponent(state)}&status=success`;
          renderOAuthHtml({
            statusCode: 200,
            ok: true,
            title: 'Connector Connected',
            detail: `Connector "${result.connectorId}" is now authorized (account ${result.accountId}). You can close this window.`,
            providerLabel: result.connectorId,
            postMessageType: 'rokbot-oauth-callback',
            postMessageExtra: {
              connectorId: result.connectorId,
              accountId: result.accountId,
              state,
              status: 'success',
            },
            deepLinkUrl: dl,
            autoDeepLink: result.returnTo === 'client',
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (state) this.oauth.recordFailedCallback(state, msg);
          if (prefersJson) throw err;
          const st = err instanceof HttpError ? err.status : 400;
          renderOAuthHtml({
            statusCode: st,
            ok: false,
            title: 'Connector OAuth Error',
            detail: msg,
            postMessageType: 'rokbot-oauth-callback',
            postMessageExtra: { state, error: msg, status: 'error' },
          });
        }
        return;
      }

      const publicInviteApiMatch = /^\/api\/public\/invites\/([^/]+)(?:\/(accept))?\/?$/.exec(pathname);
      if (publicInviteApiMatch) {
        let token: string;
        try {
          token = decodeURIComponent(publicInviteApiMatch[1]!);
        } catch {
          throw badRequest('invalid invite token');
        }
        const action = publicInviteApiMatch[2] ?? '';
        if (!action && method === 'GET') {
          const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
          this.rateLimiter.consumeOrThrow(
            `invite-inspect:${remoteIp}`,
            60,
            60_000,
            'too many invite requests; retry later',
          );
          const invites = this.db.getJsonScope<InviteTokenRecord[]>('invite_tokens', []);
          const resolution = resolveInviteToken(invites, token);
          if (!resolution.ok) {
            throw new HttpError(resolution.status, resolution.message, undefined, {
              error: resolution.message,
              reason: resolution.reason,
            });
          }
          sendJson(res, 200, {
            ok: true,
            label: resolution.label,
            role: resolution.role,
            authMode: 'account-password',
            expiresAtMs: resolution.invite.expiresAtMs ?? null,
            maxUses: resolution.maxUses,
            uses: resolution.uses,
            remainingUses: resolution.remainingUses,
            hostName: os.hostname(),
            webLoginUrl: `${publicOrigin}/web/login`,
          });
          return;
        }
        if (action === 'accept' && method === 'POST') {
          await this.handleInviteRedeem(req, res, token, publicOrigin);
          return;
        }
        throw new HttpError(405, 'method not allowed');
      }

      const inviteMatch = /^\/invite\/([^/]+)\/?$/.exec(pathname);
      if (inviteMatch && (method === 'GET' || method === 'HEAD' || method === 'POST')) {
        let token: string;
        try {
          token = decodeURIComponent(inviteMatch[1]!);
        } catch {
          throw badRequest('invalid invite token');
        }
        if (method === 'POST') {
          await this.handleInviteRedeem(req, res, token, publicOrigin);
          return;
        }
        const remoteIp = req.socket.remoteAddress ?? '127.0.0.1';
        this.rateLimiter.consumeOrThrow(
          `invite-inspect:${remoteIp}`,
          60,
          60_000,
          'too many invite requests; retry later',
        );
        const invites = this.db.getJsonScope<InviteTokenRecord[]>('invite_tokens', []);
        const resolution = resolveInviteToken(invites, token);
        const acceptHeader = String(req.headers.accept ?? '').toLowerCase();
        const prefersJson =
          url.searchParams.get('format') === 'json' ||
          (acceptHeader.includes('application/json') && !acceptHeader.includes('text/html'));
        if (prefersJson) {
          if (!resolution.ok) {
            throw new HttpError(resolution.status, resolution.message, undefined, {
              error: resolution.message,
              reason: resolution.reason,
            });
          }
          if (method === 'HEAD') {
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            res.end();
            return;
          }
          sendJson(res, 200, {
            ok: true,
            label: resolution.label,
            role: resolution.role,
            authMode: 'account-password',
            expiresAtMs: resolution.invite.expiresAtMs ?? null,
            maxUses: resolution.maxUses,
            uses: resolution.uses,
            remainingUses: resolution.remainingUses,
            hostName: os.hostname(),
            webLoginUrl: `${publicOrigin}/web/login`,
          });
          return;
        }
        const webDist = this.resolveWebDistDir();
        const webClientAvailable = Boolean(webDist && fs.existsSync(path.join(webDist, 'index.html')));
        const html = renderInvitePageHtml({
          token,
          hostName: os.hostname(),
          publicOrigin,
          webClientAvailable,
          resolution,
        });
        res.writeHead(resolution.ok ? 200 : resolution.status, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(method === 'HEAD' ? undefined : html);
        return;
      }

      /* ---------------------- 4c. Public Migration Inbox & Canvas Share ---------------------- */
      const migInboxMatch = /^\/api\/migrate\/inbox\/([^/]+)$/.exec(pathname);
      if (migInboxMatch && (method === 'GET' || method === 'POST')) {
        await handlePublicMigrationInbox(req, res, decodeURIComponent(migInboxMatch[1]!), this.db);
        return;
      }

      const publicCanvasFrameMatch = /^\/canvas\/([A-Za-z0-9_-]{43})(\/frame)?$/.exec(pathname);
      if (publicCanvasFrameMatch && method === 'GET') {
        const token = publicCanvasFrameMatch[1]!;
        const isFrame = Boolean(publicCanvasFrameMatch[2]) || url.searchParams.get('shell') !== '1';
        const globalSettings = this.db.getJsonScope<Record<string, unknown>>('global', {});
        if (globalSettings.publicCanvasSharingEnabled === false) {
          throw notFound('canvas not found');
        }
        let row = this.db.db
          .prepare("SELECT * FROM canvases WHERE visibility = 'public' AND public_token = ?")
          .get(token) as Record<string, unknown> | undefined;
        let resolvedTitle = row ? String(row.title ?? 'Canvas') : '';
        let resolvedHtml = row ? String(row.html ?? '') : '';
        let resolvedVersion = row ? Number(row.version ?? 1) : 1;
        let resolvedId = row ? String(row.id ?? '') : '';
        if (!row) {
          const libPage = this.db.db
            .prepare('SELECT * FROM library_pages WHERE is_public = 1 AND public_token = ?')
            .get(token) as Record<string, unknown> | undefined;
          if (!libPage) throw notFound('canvas not found');
          resolvedId = String(libPage.id);
          resolvedTitle = String(libPage.title ?? 'Page');
          resolvedHtml = `<article style="padding:20px;max-width:760px;margin:0 auto;white-space:pre-wrap;line-height:1.6">${String(libPage.content ?? '').replace(/</g, '&lt;')}</article>`;
          row = libPage;
        }
        const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
        if (!isFrame) {
          const shell = renderCanvasShellHtml({
            title: resolvedTitle,
            frameSrc: `/canvas/${encodeURIComponent(token)}/frame?theme=${theme}`,
            theme,
            version: resolvedVersion,
          });
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(shell);
          return;
        }
        const { html, csp } = renderSandboxedCanvasFrame(resolvedHtml, resolvedTitle, theme, resolvedId);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': csp,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      /* ---------------------- 4c. Public Bot Template Share (/templates/:shareId) ---------------------- */
      const publicTemplateMatch = /^\/templates\/([^/]+)$/.exec(pathname);
      if (publicTemplateMatch && method === 'GET') {
        const shareId = decodeURIComponent(publicTemplateMatch[1]!);
        const row = this.db.db
          .prepare('SELECT id, share_id, name, title, description, payload_json, is_public, created_at_ms, updated_at_ms FROM bot_templates WHERE share_id = ? AND is_public = 1')
          .get(shareId) as Record<string, unknown> | undefined;
        if (!row) throw notFound('template not found');
        let payload: Record<string, unknown> = {};
        try {
          payload = JSON.parse(String(row.payload_json ?? '{}')) as Record<string, unknown>;
        } catch {
          payload = {};
        }
        sendJson(res, 200, {
          ok: true,
          template: {
            ...payload,
            id: String(row.id),
            shareId: String(row.share_id),
            name: String(row.name),
            title: String(row.title ?? ''),
            description: String(row.description ?? ''),
            public: true,
            createdAtMs: Number(row.created_at_ms),
            updatedAtMs: Number(row.updated_at_ms),
          },
        });
        return;
      }

      /* ---------------------- 5. Inbound HMAC / Bearer Webhooks ---------------------- */
      const hookMatch =
        /^\/webhooks\/trigger\/([^/]+)$/.exec(pathname) ??
        /^\/hooks\/v1\/([^/]+)$/.exec(pathname) ??
        /^\/automations\/webhook\/([^/]+)$/.exec(pathname);
      if (hookMatch && method === 'POST') {
        const webhookId = decodeURIComponent(hookMatch[1]!);
        const row = this.db.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(webhookId) as
          | Record<string, unknown>
          | undefined;
        if (!row || !row.enabled) throw notFound('webhook not found');
        if (row.direction === 'outbound') {
          throw badRequest('webhook is configured as outbound-only');
        }
        const rawBody = await readBody(req, 256 * 1024);
        const authHeader = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
        const sigHeader = req.headers['x-rokbot-signature-256'] ?? req.headers['x-rokbot-signature'];
        const sigStr = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
        const bearerValid = verifyWebhookBearer(String(row.secret), authHeader);
        const hmacValid = verifyWebhookHmac(String(row.secret), rawBody, sigStr);
        if (!bearerValid && !hmacValid) {
          this.db.db
            .prepare(
              `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, source_ip, signature_valid, error, received_at_ms)
               VALUES (?, ?, ?, 401, 0, ?, 0, 'invalid HMAC-SHA256 webhook signature', ?)`,
            )
            .run(uuid(), webhookId, row.automation_id ? String(row.automation_id) : null, req.socket.remoteAddress ?? null, Date.now());
          throw new HttpError(401, 'invalid HMAC-SHA256 webhook signature');
        }

        const boundedRaw = rawBody.subarray(0, 16 * 1024).toString('utf8');
        let parsed: Record<string, unknown> = {};
        let jsonParsed: unknown;
        try {
          if (boundedRaw.length > 0) {
            jsonParsed = JSON.parse(boundedRaw);
            if (jsonParsed && typeof jsonParsed === 'object' && !Array.isArray(jsonParsed)) {
              parsed = jsonParsed as Record<string, unknown>;
            }
          }
        } catch {
          // ignore non-json payload
        }

        if (row.automation_id) {
          const autoRow = this.db.db
            .prepare('SELECT id, agent_id, enabled FROM automations WHERE id = ?')
            .get(String(row.automation_id)) as { id: string; agent_id: string; enabled: number } | undefined;
          if (autoRow && !autoRow.enabled) {
            const pausedAt = Date.now();
            this.db.db
              .prepare(
                `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, source_ip, signature_valid, error, payload_json, received_at_ms)
                 VALUES (?, ?, ?, 409, 0, ?, 1, 'routine is paused', ?, ?)`,
              )
              .run(uuid(), webhookId, String(row.automation_id), req.socket.remoteAddress ?? null, boundedRaw.slice(0, 4096), pausedAt);
            sendJson(res, 409, { ok: false, error: 'routine is paused' });
            return;
          }
        }

        let dispatchedAgentId: string | null = null;
        if (row.agent_id && row.automation_id) {
          dispatchedAgentId = String(row.agent_id);
          await this.scheduler.triggerNow(dispatchedAgentId, String(row.automation_id), {
            rawBody: boundedRaw,
            ...(jsonParsed !== undefined ? { parsed: jsonParsed } : {}),
            contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
            sourceIp: req.socket.remoteAddress ?? null,
          });
        } else {
          const hookOwnerId = row.owner_user_id
            ? String(row.owner_user_id)
            : this.db.getFirstAdminUser()?.id ?? null;
          let ag = row.agent_id ? this.db.getAgentRecord(String(row.agent_id)) : null;
          if (!row.agent_id && hookOwnerId) {
            const requestedAgentId =
              typeof parsed.agentId === 'string' && parsed.agentId.trim() ? parsed.agentId.trim() : '';
            if (requestedAgentId) {
              const candidate = this.db.getAgentRecord(requestedAgentId);
              if (candidate && candidate.ownerUserId === hookOwnerId) {
                ag = candidate;
              }
            }
            if (!ag) {
              ag =
                (this.db.db
                  .prepare('SELECT * FROM agents WHERE owner_user_id = ? ORDER BY created_at_ms ASC LIMIT 1')
                  .get(hookOwnerId) as Record<string, unknown> | undefined)
                  ? this.db.getAgentRecord(
                      String(
                        (
                          this.db.db
                            .prepare('SELECT id FROM agents WHERE owner_user_id = ? ORDER BY created_at_ms ASC LIMIT 1')
                            .get(hookOwnerId) as { id: string }
                        ).id,
                      ),
                    )
                  : null;
            }
          }
          if (ag) {
            const rawPrompt =
              typeof parsed.prompt === 'string' && parsed.prompt.trim()
                ? parsed.prompt.trim()
                : typeof parsed.message === 'string' && parsed.message.trim()
                  ? parsed.message.trim()
                  : typeof parsed.text === 'string' && parsed.text.trim()
                    ? parsed.text.trim()
                    : `[Webhook "${String(row.name)}" triggered]\n${boundedRaw.length > 0 ? boundedRaw.slice(0, 2000) : '{}'}`;
            this.kernel.sendPrompt({
              agentId: ag.id,
              userId: ag.ownerUserId,
              clientNonce: uuid(),
              prompt: rawPrompt,
              recordHabit: false,
            });
            dispatchedAgentId = ag.id;
          }
        }
        const nowHook = Date.now();
        this.db.db
          .prepare('UPDATE webhooks SET last_delivery_at_ms = ?, last_status = 200 WHERE id = ?')
          .run(nowHook, webhookId);
        this.db.db
          .prepare(
            `INSERT INTO webhook_deliveries (id, webhook_id, automation_id, status_code, ok, source_ip, signature_valid, payload_json, received_at_ms)
             VALUES (?, ?, ?, 200, 1, ?, 1, ?, ?)`,
          )
          .run(uuid(), webhookId, row.automation_id ? String(row.automation_id) : null, req.socket.remoteAddress ?? null, boundedRaw.slice(0, 4096), nowHook);
        sendJson(res, 200, {
          ok: true,
          triggered: true,
          dispatched: Boolean(dispatchedAgentId),
          ...(dispatchedAgentId ? { agentId: dispatchedAgentId } : {}),
        });
        return;
      }

      /* ---------------------- 6. VNC Proxy ---------------------- */
      if (pathname.replace(/^\/+/, '/').startsWith('/vnc/')) {
        await this.vnc.handleHttp(req, res, url);
        return;
      }

      /* ---------------------- 6.0 Unified RokBot MCP Server (/mcp) ---------------------- */
      if (pathname === '/mcp' || pathname === '/mcp/') {
        await this.mcp.handleMcpHttp(req, res, url);
        return;
      }

      /* ---------------------- 6a. Generic Plugin Reverse Proxies (/plugins/<id>/*) ---------------------- */
      if (pathname.startsWith('/plugins/')) {
        let optionalAuth = null;
        try {
          optionalAuth = this.auth.authenticateDeviceRequest(req);
        } catch {
          optionalAuth = null;
        }
        const handledProxy = await this.pluginProxyRegistry.handleHttp(req, res, url, {
          db: this.db,
          engine: getPluginEngine(this.db, { bus: this.bus }),
          bus: this.bus,
          runtime: this.agyRuntime,
          workbenchRuntime: this.workbenchRuntime,
          optionalAuth,
        });
        if (handledProxy) return;
      }

      /* ---------------------- 6a2. Ticketed or Authenticated Plugin UI (/plugin-ui/*) ---------------------- */
      if (pathname.startsWith('/plugin-ui/')) {
        let optionalAuth = null;
        try {
          optionalAuth = this.auth.authenticateDeviceRequest(req);
        } catch {
          optionalAuth = null;
        }
        const handledPluginUi = await handlePluginRoutes(req, res, url, optionalAuth, {
          db: this.db,
          bus: this.bus,
          cuaRelay: this.cuaRelay,
          auth: this.auth,
          agyRuntime: this.agyRuntime,
          workbenchRuntime: this.workbenchRuntime,
        });
        if (handledPluginUi) return;
      }

      /* ---------------------- 6b. Public/Cookie Agent Avatars ---------------------- */
      const avatarMatch = /^\/avatars\/([^/]+)$/.exec(pathname);
      if (avatarMatch && (method === 'GET' || method === 'HEAD')) {
        let agentId: string;
        try {
          agentId = decodeURIComponent(avatarMatch[1]!);
        } catch {
          throw badRequest('invalid avatar id');
        }
        const rec = this.db.getAgentRecord(agentId);
        if (!rec || !rec.avatarPath) {
          throw notFound('avatar not found');
        }
        const sigParam = url.searchParams.get('sig');
        const verParam = url.searchParams.get('v') ?? String(rec.avatarVersion);
        let authorizedAvatar = this.db.verifyAvatarSig(agentId, verParam, sigParam);
        if (!authorizedAvatar) {
          try {
            const devAuth = this.auth.authenticateDeviceRequest(req);
            authorizedAvatar =
              rec.ownerUserId === devAuth.user.id || devAuth.user.role === 'admin';
          } catch {
            try {
              const admAuth = this.auth.authenticateAdminSession(req, false);
              authorizedAvatar = admAuth.user.role === 'admin';
            } catch {
              authorizedAvatar = false;
            }
          }
        }
        if (!authorizedAvatar) {
          throw notFound('avatar not found');
        }
        const resolvedRoot = path.resolve(this.db.agentsDir) + path.sep;
        const resolvedPath = path.resolve(rec.avatarPath);
        if (!resolvedPath.startsWith(resolvedRoot) || !fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
          throw notFound('avatar not found');
        }
        const etag = `"av-${rec.avatarVersion}"`;
        if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
          res.writeHead(304, {
            'Cache-Control': 'private, max-age=3600',
            ETag: etag,
          });
          res.end();
          return;
        }
        const buf = fs.readFileSync(resolvedPath);
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': buf.length,
          'Cache-Control': 'private, max-age=3600',
          ETag: etag,
        });
        res.end(method === 'HEAD' ? undefined : buf);
        return;
      }

      /* ---------------------- 6b. Ticketed Media Stream (?ticket=) ---------------------- */
      if (pathname === '/local/attachments/stream' && (method === 'GET' || method === 'HEAD')) {
        const streamTicket = url.searchParams.get('ticket');
        if (streamTicket) {
          const agentId = url.searchParams.get('agentId') ?? '';
          const rawPath = url.searchParams.get('path') ?? '';
          const expStr = url.searchParams.get('exp') ?? '0';
          const exp = Number(expStr);
          if (!Number.isFinite(exp) || exp <= Date.now()) {
            throw forbidden('expired audio stream ticket');
          }
          const secret = this.db.getJsonScope<{ key?: string }>('audio_ticket_secret', {}).key ?? '';
          const expected = secret
            ? createHmac('sha256', secret).update(`${agentId}|${rawPath}|${expStr}`).digest('hex')
            : '';
          const gotBuf = Buffer.from(streamTicket, 'utf8');
          const expBuf = Buffer.from(expected, 'utf8');
          if (!expected || gotBuf.length !== expBuf.length || !timingSafeEqual(gotBuf, expBuf)) {
            throw forbidden('invalid audio stream ticket');
          }
          const file = this.attachments.resolveAttachmentFile(agentId, rawPath);
          const download = url.searchParams.get('download') === '1' || url.searchParams.get('disposition') === 'attachment';
          const st = fs.statSync(file.absPath);
          let servePath = file.absPath;
          let serveSize = file.size;
          let serveType = file.contentType;
          let serveEtag = computeFileEtag(file.absPath, file.size, st.mtimeMs);
          const maxW = Number(url.searchParams.get('w'));
          const qVal = Number(url.searchParams.get('q'));
          if (!download && Number.isFinite(maxW) && maxW >= 128 && file.contentType.startsWith('image/')) {
            const thumb = await resolveScaledImageThumbnail({
              absPath: file.absPath,
              size: file.size,
              mtimeMs: st.mtimeMs,
              contentType: file.contentType,
              maxWidth: maxW,
              quality: Number.isFinite(qVal) ? qVal : undefined,
              cacheDir: path.join(this.attachments.dataDir, 'thumb-cache'),
            });
            if (thumb) {
              servePath = thumb.absPath;
              serveSize = thumb.size;
              serveType = thumb.contentType;
              serveEtag = thumb.etag;
            }
          }
          serveRangeFile(req, res, {
            absPath: servePath,
            size: serveSize,
            contentType: serveType,
            name: file.name,
            disposition: download ? 'attachment' : 'inline',
            cacheControl: 'private, max-age=86400, immutable',
            etag: serveEtag,
          });
          return;
        }
      }

      /* ---------------------- 7. Authenticated Device Routes ---------------------- */
      const auth = this.auth.authenticateDeviceRequest(req);

      if (pathname === '/web/api/change-password' && method === 'POST') {
        const ip = req.socket?.remoteAddress || 'unknown';
        this.rateLimiter.consumeOrThrow(
          `web-chpw:${auth.user.id}:${ip}`,
          10,
          15 * 60_000,
          'too many password change attempts',
        );
        const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
        const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
        const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
        if (!verifyPassword(currentPassword, auth.user.passwordHash)) {
          throw new HttpError(403, 'current password is incorrect');
        }
        if (newPassword.length < 8 || newPassword.length > 128) {
          throw badRequest('newPassword must be 8..128 characters');
        }
        this.db.updateUserPassword(auth.user.id, hashPassword(newPassword));
        this.db.deleteAdminSessionsForUser(auth.user.id, null);
        if (body.revokeOtherDevices === true && auth.device?.id) {
          this.db.revokeOtherDevices(auth.user.id, auth.device.id);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname.startsWith('/aiserver.v1.')) {
        const handledAi = await handleAiServerRoute(req, res, pathname, auth, {
          db: this.db,
          auth: this.auth,
          connectors: this.connectors,
          boxManager: this.boxManager,
          rpc: this.rpc,
        });
        if (!handledAi) throw notFound(`unknown ConnectRPC route: ${pathname}`);
        return;
      }

      const canvasAppMatch = /^\/canvas\/app\/([^/]+)(\/frame)?$/.exec(pathname);
      if (canvasAppMatch && method === 'GET') {
        const canvasId = decodeURIComponent(canvasAppMatch[1]!);
        const isFrame = Boolean(canvasAppMatch[2]);
        const row = this.db.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as Record<string, unknown> | undefined;
        let title = '';
        let htmlSrc = '';
        let version = 1;
        if (row) {
          this.auth.assertAgentAccess(auth, String(row.agent_id));
          title = String(row.title ?? 'Canvas');
          htmlSrc = String(row.html ?? '');
          version = Number(row.version ?? 1);
        } else {
          const libPage = this.db.db.prepare('SELECT * FROM library_pages WHERE id = ?').get(canvasId) as Record<string, unknown> | undefined;
          if (!libPage) throw notFound('canvas not found');
          this.auth.assertAgentAccess(auth, String(libPage.agent_id));
          title = String(libPage.title ?? 'Page');
          htmlSrc = `<article style="padding:20px;max-width:760px;margin:0 auto;white-space:pre-wrap;line-height:1.6">${String(libPage.content ?? '').replace(/</g, '&lt;')}</article>`;
        }
        const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
        if (!isFrame) {
          const shell = renderCanvasShellHtml({
            title,
            frameSrc: `/canvas/app/${encodeURIComponent(canvasId)}/frame?theme=${theme}`,
            theme,
            version,
          });
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(shell);
          return;
        }
        const { html, csp } = renderSandboxedCanvasFrame(htmlSrc, title, theme, canvasId);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': csp,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (pathname.startsWith('/api/')) {
        if (method !== 'POST') throw new HttpError(405, 'method not allowed');
        const rawRpcMethod = pathname.slice('/api/'.length);
        const rpcMethod = rawRpcMethod.startsWith('box:') ? rawRpcMethod.slice(4) : rawRpcMethod;
        // API_CONTRACT §2.3: sendPrompt body limit 256 KB (enforced even for chunked bodies)
        const maxBodyBytes = rpcMethod === 'sendPrompt' ? 256 * 1024 : 40 * 1024 * 1024;
        const body = await readJson(req, maxBodyBytes);
        const result = await this.rpc.dispatch(rpcMethod, body, auth, req);
        sendJson(res, 200, result);
        return;
      }

      if (pathname.startsWith('/local/')) {
        if (pathname === '/local/mcp' || pathname.startsWith('/local/mcp/')) {
          const handledMcp = await this.mcp.handleLocalMcpRoutes(req, res, url, auth, publicOrigin);
          if (handledMcp) return;
        }
        if (
          pathname.startsWith('/local/audio/') ||
          pathname === '/local/voice/session' ||
          pathname === '/local/voice/memo/retry' ||
          pathname === '/local/avatar/generate'
        ) {
          this.rateLimiter.consumeOrThrow(
            `media:${auth.user.id}:${req.socket.remoteAddress ?? ''}`,
            60,
            60_000,
            'media/voice rate limit exceeded',
          );
        }
        const handledExt = await handleExtRoutes(req, res, url, auth, {
          db: this.db,
          auth: this.auth,
          scheduler: this.scheduler,
          hotReloadConfig: (scope, changedAgentId) => this.hotReloadConfig(scope, changedAgentId),
        });
        if (handledExt) return;
        const handled = await handleLocalRoute(
          req,
          res,
          url,
          auth,
          {
            db: this.db,
            auth: this.auth,
            bus: this.bus,
            router: this.router,
            kernel: this.kernel,
            hotReloadConfig: (scope, changedAgentId) => this.hotReloadConfig(scope, changedAgentId),
            boxManager: this.boxManager,
            connectors: this.connectors,
            cuaRelay: this.cuaRelay,
            scheduler: this.scheduler,
            attachments: this.attachments,
            voice: this.voice,
            localExec: this.localExec,
            agyRuntime: this.agyRuntime,
            workbenchRuntime: this.workbenchRuntime,
            oauth: this.oauth,
            composio: this.composio,
            modelOAuth: this.modelOAuth,
            linkPreview: this.linkPreview,
            updates: this.updates,
            rpc: this.rpc,
            push: this.push,
            fetchImpl: this.fetchImpl,
          },
          publicOrigin,
        );
        if (!handled) throw notFound(`unknown local route: ${pathname}`);
        return;
      }

      if (pathname === '/events' && method === 'GET') {
        const lastEventId =
          (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : null) ??
          url.searchParams.get('lastEventId');
        this.bus.subscribeEvents({
          res,
          userId: auth.user.id,
          deviceId: auth.device?.id ?? null,
          role: auth.user.role,
          channelsQuery: url.searchParams.get('channels'),
          lastEventId,
          slimAvatars: req.headers['x-sand-slim-avatars'] === '1',
        });
        return;
      }

      if (pathname === '/notifications/events' && method === 'GET') {
        const lastEventId =
          typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : null;
        this.bus.subscribeNotifications({
          res,
          userId: auth.user.id,
          deviceId: auth.device?.id ?? null,
          foreground: req.headers['x-rokbot-foreground'] === '1',
          lastEventId,
        });
        return;
      }

      if (pathname === '/notifications' && method === 'DELETE') {
        const res0 = this.db.db.prepare('DELETE FROM notifications WHERE user_id = ?').run(auth.user.id);
        sendJson(res, 200, { ok: true, cleared: res0.changes });
        return;
      }

      if (pathname === '/notifications/test' && method === 'POST') {
        const body = (await readJson(req, 32 * 1024).catch(() => ({}))) as Record<string, unknown>;
        const agentId = typeof body.agentId === 'string' && body.agentId ? body.agentId : 'main';
        this.auth.assertAgentAccess(auth, agentId);
        const bypassForeground = body.bypassForeground !== false;
        const suppressed = this.bus.hasForegroundClient(auth.user.id) && !bypassForeground;
        const notificationId = uuid();
        const createdAt = new Date().toISOString();
        const deepLink = `rokbot-local://agent/${agentId}`;
        const notif = {
          id: notificationId,
          type: 'test',
          agentId,
          title: 'Test Notification',
          body: 'Push delivery check from RokBot Host',
          createdAt,
          deepLink,
        };
        this.db.db
          .prepare(
            'INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(notificationId, auth.user.id, agentId, 'test', notif.title, notif.body, deepLink, createdAt, Date.now());
        this.bus.publishNotification(auth.user.id, notif);
        const pushResults = suppressed
          ? []
          : await this.push.dispatchToUserDevices(auth.user.id, notif);
        const pushResult =
          suppressed
            ? null
            : pushResults[0] ??
              (await this.push.dispatchToDeviceConfig(
                auth.device?.pushConfig as Record<string, unknown> | undefined,
                notif,
              ));
        sendJson(res, 200, {
          ok: true,
          delivered: !suppressed,
          suppressed,
          ...(suppressed ? { reason: 'foreground' } : {}),
          provider: String(auth.device?.pushConfig?.provider ?? 'sse'),
          ...(pushResult ? { pushResult } : {}),
          ...(pushResults.length > 0 ? { pushResults } : {}),
          notificationId,
        });
        return;
      }

      if (pathname === '/notifications/read-all' && method === 'POST') {
        const readAtMs = Date.now();
        this.db.setJsonScope(`notifications-read:${auth.user.id}`, { readAtMs });
        this.db.setJsonScope(`notifications-read-ids:${auth.user.id}`, []);
        this.bus.publish(
          'notifications-read',
          { userId: auth.user.id, readAtMs, all: true },
          { ownerUserId: auth.user.id },
        );
        sendJson(res, 200, { ok: true, readAtMs });
        return;
      }

      const singleNotifReadMatch = /^\/notifications\/([^/]+)\/read$/.exec(pathname);
      if (singleNotifReadMatch && method === 'POST') {
        const notifId = decodeURIComponent(singleNotifReadMatch[1]!);
        const existing = this.db.getJsonScope<string[]>(`notifications-read-ids:${auth.user.id}`, []);
        const nextSet = new Set(Array.isArray(existing) ? existing : []);
        nextSet.add(notifId);
        const nextList = [...nextSet].slice(-500);
        this.db.setJsonScope(`notifications-read-ids:${auth.user.id}`, nextList);
        this.bus.publish(
          'notifications-read',
          { userId: auth.user.id, notificationId: notifId },
          { ownerUserId: auth.user.id },
        );
        sendJson(res, 200, { ok: true, id: notifId });
        return;
      }

      if (pathname === '/notifications' && method === 'GET') {
        const readAtMs = this.db.getJsonScope<{ readAtMs?: number }>(`notifications-read:${auth.user.id}`, {}).readAtMs ?? 0;
        const readIdsRaw = this.db.getJsonScope<string[]>(`notifications-read-ids:${auth.user.id}`, []);
        const readIdSet = new Set(Array.isArray(readIdsRaw) ? readIdsRaw : []);
        const rows = this.db.db
          .prepare(
            'SELECT id, type, agent_id, title, body, created_at_iso, deep_link, created_at_ms FROM notifications WHERE user_id = ? ORDER BY created_at_ms DESC LIMIT 100',
          )
          .all(auth.user.id) as Record<string, unknown>[];
        sendJson(
          res,
          200,
          rows.map((r) => ({
            id: String(r.id),
            type: String(r.type),
            agentId: String(r.agent_id),
            title: String(r.title),
            body: String(r.body),
            createdAt: String(r.created_at_iso),
            deepLink: String(r.deep_link),
            read: Number(r.created_at_ms) <= readAtMs || readIdSet.has(String(r.id)),
          })),
        );
        return;
      }

      throw notFound(`not found: ${pathname}`);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, err.body ?? { error: err.message }, err.headers);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 500, { error: msg });
      }
    }
  }

  private resolveWebDistDir(): string {
    return this.updates.getActiveWebDistDir() ?? this.webDistDir;
  }

  private serveWebUi(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    const rel = pathname === '/web' || pathname === '/web/' ? 'index.html' : pathname.slice('/web/'.length);
    const cleaned = rel.split('?')[0]!.replace(/^\/+/, '');
    if (cleaned.includes('..') || /%2e%2e/i.test(cleaned) || cleaned.includes('\0')) {
      sendJson(res, 403, { error: 'forbidden' });
      return;
    }

    const sendCachedStatic = (filePath: string, relKey: string): void => {
      const ext = path.extname(filePath).toLowerCase();
      const buf = fs.readFileSync(filePath);
      const hash = createHash('sha256').update(buf).digest('hex').slice(0, 16);
      const etag = `"web-${hash}"`;
      const hashed = isHashedStaticAsset(relKey, ext);
      const cacheControl = hashed
        ? 'public, max-age=31536000, immutable'
        : ext === '.html'
          ? 'no-cache, must-revalidate'
          : 'public, max-age=3600, must-revalidate';

      if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
        res.writeHead(304, {
          'Cache-Control': cacheControl,
          ETag: etag,
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': STATIC_MIME[ext] ?? 'application/octet-stream',
        'Content-Length': buf.length,
        'Cache-Control': cacheControl,
        ETag: etag,
      });
      res.end(req.method === 'HEAD' ? undefined : buf);
    };

    const activeWebDistDir = this.resolveWebDistDir();
    if (fs.existsSync(activeWebDistDir)) {
      const rootDir = path.resolve(activeWebDistDir);
      const isSafeWebFile = (absPath: string): boolean =>
        (absPath === rootDir || absPath.startsWith(rootDir + path.sep)) &&
        fs.existsSync(absPath) &&
        fs.statSync(absPath).isFile();

      const targetRel = cleaned || 'index.html';
      const candidate = path.resolve(rootDir, targetRel);
      if (isSafeWebFile(candidate)) {
        sendCachedStatic(candidate, targetRel);
        return;
      }

      // Resolve relative Vite assets (base: './') requested under deep SPA routes, e.g.:
      // /web/chat/assets/index-XYZ.js -> assets/index-XYZ.js
      // /web/chat/main/rokbot-icon-192.png -> rokbot-icon-192.png
      const assetsMatch = /(?:^|\/)(assets\/.+)$/.exec(cleaned);
      if (assetsMatch?.[1]) {
        const assetRel = assetsMatch[1];
        const assetAbs = path.resolve(rootDir, assetRel);
        if (isSafeWebFile(assetAbs)) {
          sendCachedStatic(assetAbs, assetRel);
          return;
        }
      }
      if (cleaned.includes('/')) {
        const baseName = path.posix.basename(cleaned);
        const baseExt = path.extname(baseName).toLowerCase();
        if (baseName && baseExt && baseExt !== '.html' && STATIC_MIME[baseExt]) {
          const rootAssetAbs = path.resolve(rootDir, baseName);
          if (isSafeWebFile(rootAssetAbs)) {
            sendCachedStatic(rootAssetAbs, baseName);
            return;
          }
        }
      }

      // SPA fallback to index.html for /web/login, /web/chat/...
      const indexHtml = path.join(rootDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        sendCachedStatic(indexHtml, 'index.html');
        return;
      }
    }

    // Fallback clean HTML when web-ui/dist is not built yet
    const placeholder = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>RokBot Web UI</title><link rel="icon" type="image/svg+xml" href="/favicon.svg" /></head>
<body style="font-family:system-ui,sans-serif;max-width:520px;margin:64px auto;padding:0 16px">
  <h2>RokBot Host Ready</h2>
  <p>Web UI dist was not found at <code>${this.webDistDir}</code>.</p>
  <p>Build <code>@rokbot/web-ui</code> or set <code>ROKBOT_WEB_DIST</code>, or open <a href="/admin/">Host Admin</a>.</p>
</body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : placeholder);
  }
}

export function createHostServer(opts: HostServerOptions): HostServer {
  return new HostServer(opts);
}
