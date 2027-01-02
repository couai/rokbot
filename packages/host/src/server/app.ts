import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuthService } from '../auth/service.js';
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
import { ModelOAuthManager } from '../kernel/oauth-providers.js';
import { OAuthQuotaService } from '../kernel/oauth-quota.js';
import { ProviderPluginManager } from '../kernel/provider-plugins.js';
import type { FetchLike } from '../kernel/providers/types.js';
import { ModelRouter } from '../kernel/router.js';
import { AutomationScheduler } from '../kernel/scheduler.js';
import { TeachRecordingService } from '../kernel/teach.js';
import { HostDatabase } from '../storage/db.js';
import { HttpError } from '../util/http.js';
import { uuid } from '../util/ids.js';
import type { PluginProxyContext } from './app/context.js';
import { createHostHttpServer } from './app/http-server.js';
import { HostLifecycle } from './app/lifecycle.js';
import { AttachmentService } from './attachments.js';
import { RokBotMcpServer } from '../mcp/server.js';
import { clearExternalServiceConfigCache } from './external-services.js';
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
import { LinkPreviewService, type DnsLookupFn } from './link-preview.js';
import { LocalExecBridge } from './local-exec.js';
import type { HotReloadResult, HotReloadScope } from './hot-reload.js';
import { HOST_VERSION, RpcRouter } from './rpc.js';
import { HostUpdatesService } from './updates.js';
import { TailcatNetworkService } from './tailcat.js';
import { VncProxy } from './vnc.js';
import { VoiceGateway } from './voice.js';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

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
  /** Called when an admin asks for a graceful Host restart from the UI. */
  onHostRestartRequest?: () => void;
}

export type { HotReloadResult, HotReloadScope } from './hot-reload.js';

export const ACP_TOKEN_CACHE_MAX_ENTRIES = 256;
export const ACP_TOKEN_REFRESH_MARGIN_MS = 60 * 60 * 1000;

export interface ScopedAcpTokenEntry {
  tokenId: string;
  token: string;
  expiresAtMs: number;
}

/**
 * Bounded LRU cache for per-(userId, agentId) ACP MCP tokens that verifies
 * expiry (with proactive 1h rotation) and DB revocation before reuse.
 */
export class ScopedAcpTokenCache {
  private readonly cache = new Map<string, ScopedAcpTokenEntry>();

  constructor(
    private readonly db: HostDatabase,
    private readonly store: RokBotMcpServer['store'],
    private readonly maxEntries = ACP_TOKEN_CACHE_MAX_ENTRIES,
    private readonly refreshMarginMs = ACP_TOKEN_REFRESH_MARGIN_MS,
  ) {}

  get size(): number {
    return this.cache.size;
  }

  private isTokenActive(tokenId: string, userId: string, now: number): boolean {
    try {
      const row = this.db.db
        .prepare('SELECT revoked_at_ms, expires_at_ms FROM mcp_tokens WHERE id = ? AND user_id = ?')
        .get(tokenId, userId) as { revoked_at_ms: number | null; expires_at_ms: number | null } | undefined;
      if (!row || row.revoked_at_ms != null) return false;
      if (row.expires_at_ms != null && Number(row.expires_at_ms) - now <= this.refreshMarginMs) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  getOrCreate(userId: string, agentId: string): string {
    const cacheKey = `${userId}\0${agentId}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached) {
      const notExpiringSoon = cached.expiresAtMs - now > this.refreshMarginMs;
      if (notExpiringSoon && this.isTokenActive(cached.tokenId, userId, now)) {
        this.cache.delete(cacheKey);
        this.cache.set(cacheKey, cached);
        return cached.token;
      }
      this.cache.delete(cacheKey);
    }

    // Never mint or reuse an admin token for a member user's Bot.
    const created = this.store.createToken(userId, {
      name: `ACP Kernel (${agentId})`,
      clientKind: 'acp',
      allowedAgentIds: [agentId],
      expiresInDays: 1,
    });
    const expiresAtMs =
      typeof created.record.expiresAtMs === 'number' && Number.isFinite(created.record.expiresAtMs)
        ? created.record.expiresAtMs
        : now + 24 * 60 * 60 * 1000;

    while (this.cache.size >= Math.max(1, this.maxEntries)) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(cacheKey, {
      tokenId: created.record.id,
      token: created.token,
      expiresAtMs,
    });
    return created.token;
  }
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
  private readonly onHostRestartRequest?: () => void;

  canRestartHost(): boolean {
    return Boolean(this.onHostRestartRequest);
  }

  /** Request a graceful Host restart (admin UI button). Re-execs the same entry point. */
  requestHostRestart(): boolean {
    if (!this.onHostRestartRequest) return false;
    this.onHostRestartRequest();
    return true;
  }
  readonly boxUpdater: BoxUpdaterService;
  readonly tailcat: TailcatNetworkService;
  readonly agyRuntime: AgyRuntimeContext;
  readonly workbenchRuntime: CodingWorkbenchRuntimeContext;
  readonly pluginTriggers: PluginTriggerEngine;
  readonly pluginProxyRegistry: PluginProxyRegistry<PluginProxyContext>;
  readonly agyBridge: AgyRemoteEventBridge;
  readonly workbenchBridge: CodingWorkbenchEventBridge;
  readonly mcp: RokBotMcpServer;
  readonly rpc: RpcRouter;
  readonly httpServer: http.Server;

  private readonly lifecycle: HostLifecycle;

  constructor(opts: HostServerOptions) {
    const webDistDir = path.resolve(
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
      execute: (action, args, timeoutMs, options) => hostCuaExecutor.execute(action, args, timeoutMs, options),
      emergencyStop: (reason) => hostCuaExecutor.emergencyStop(reason),
      resetEmergencyStop: () => hostCuaExecutor.resetEmergencyStop(),
    });
    this.attachments = new AttachmentService(this.db);
    this.push = new PushDispatcher(this.db, opts.fetchImpl, undefined, undefined,
      (deviceId) => this.bus.isDeviceForeground(deviceId));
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
      { hostVersion: HOST_VERSION },
    );
    this.scheduler = new AutomationScheduler(this.db, this.bus);
    this.kernel.setScheduler(this.scheduler);
    this.scheduler.setRunTimeoutCleanupHandler(({ runId }) => {
      this.kernel.expirePendingApprovalsForAutomationRun(runId, 'Routine run timed out');
    });
    this.scheduler.setTriggerHandler(async (agentId, prompt, automationId, runContext) => {
      const ag = this.db.getAgentRecord(agentId);
      if (!ag) return;
      const beforeSeq = this.db.nextSeq(agentId) - 1;
      if (runContext?.trigger === 'webhook') {
        this.kernel.sendPrompt({
          agentId,
          userId: ag.ownerUserId,
          clientNonce: uuid(),
          prompt,
          recordHabit: false,
          role: 'automation',
          ...(runContext ? { automationRun: runContext } : {}),
        });
      } else if (ag.isGroup) {
        const name = this.scheduler.getAutomation(agentId, automationId)?.name;
        this.kernel.runGroupRoutine(agentId, ag.ownerUserId, prompt, name, runContext);
      } else {
        await this.kernel.runHiddenTurn(agentId, ag.ownerUserId, prompt, {
          role: 'automation',
          ...(runContext ? { automationRun: runContext } : {}),
        });
      }
      await this.kernel.drainAgent(agentId);
      if (runContext) {
        while (this.kernel.hasPendingApprovalsForAutomationRun(runContext.runId)) {
          const outcome = await this.kernel.waitForAutomationApprovalSettlement(runContext.runId);
          await this.kernel.drainAgent(agentId);
          if (outcome.decision === 'expire') {
            this.kernel.consumeAutomationApprovalOutcome(runContext.runId);
            throw new Error(
              `approval_timeout: Routine approval expired without response${outcome.toolName ? ` (${outcome.toolName})` : ''}`,
            );
          }
          if (outcome.decision === 'abort') {
            this.kernel.consumeAutomationApprovalOutcome(runContext.runId);
            throw new Error('run_timeout: Routine run aborted while awaiting approval');
          }
        }
        const lastOutcome = this.kernel.consumeAutomationApprovalOutcome(runContext.runId);
        if (lastOutcome?.decision === 'expire') {
          throw new Error(
            `approval_timeout: Routine approval expired without response${lastOutcome.toolName ? ` (${lastOutcome.toolName})` : ''}`,
          );
        }
        if (lastOutcome?.decision === 'abort') {
          throw new Error('run_timeout: Routine run aborted while awaiting approval');
        }
      }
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
    this.teach.setDraftSkillCreatedHandler(({ skillId, agentId, userId }) => {
      void this.kernel.evaluateDraftSkill(skillId, agentId, userId).catch(() => {});
    });
    this.localExec = new LocalExecBridge();
    this.oauth = new OAuthPkceManager(this.db, this.connectors, opts.fetchImpl, opts.linkPreviewLookupFn);
    this.oauth.setComposioGateway(this.composio);
    this.connectors.setRuntimeDeps({ bus: this.bus, oauth: this.oauth, composio: this.composio });
    this.linkPreview = new LinkPreviewService(this.db.linkPreviewCacheDir, {
      lookupFn: opts.linkPreviewLookupFn,
    });
    this.onHostRestartRequest = opts.onHostRestartRequest;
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
          const cleanOwnerId = typeof ownerUserId === 'string' ? ownerUserId.trim() : '';
          const user = cleanOwnerId ? this.db.getUserById(cleanOwnerId) : null;
          if (!user || !this.db.canUserAccessAgent(user.id, user.role, agentId)) {
            return { ok: false, reason: 'access_denied' };
          }
          await this.kernel.runHiddenTurn(agentId, user.id, prompt, { role: 'parent', proactiveTurn: true });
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
    const pluginEngine = getPluginEngine(this.db, { bus: this.bus, fetchImpl: opts.fetchImpl });
    pluginEngine.attachConnectorsManager(this.connectors);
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
    const scopedAcpTokens = new ScopedAcpTokenCache(this.db, this.mcp.store);
    this.kernel.acpRunner.setMcpConfigProvider(async (userId, agentId) => {
      if (!this.port) return null;
      const token = scopedAcpTokens.getOrCreate(userId, agentId);
      return {
        url: `http://127.0.0.1:${this.port}/mcp`,
        token,
        name: 'rokbot',
      };
    });
    pluginEngine.attachMcpStore(this.mcp.store);
    let cachedHostAcpToken: { tokenId: string; token: string } | null = null;
    this.workbenchRuntime = createCodingWorkbenchRuntimeContext(opts.dataDir, {
      getMcpInjectionConfig: async () => {
        if (!this.port) return null;
        if (cachedHostAcpToken) {
          const row = this.db.db
            .prepare('SELECT revoked_at_ms, expires_at_ms FROM mcp_tokens WHERE id = ?')
            .get(cachedHostAcpToken.tokenId) as
            | { revoked_at_ms: number | null; expires_at_ms: number | null }
            | undefined;
          if (
            !row ||
            row.revoked_at_ms != null ||
            (row.expires_at_ms != null && Number(row.expires_at_ms) - Date.now() <= ACP_TOKEN_REFRESH_MARGIN_MS)
          ) {
            cachedHostAcpToken = null;
          }
        }
        if (!cachedHostAcpToken) {
          const admin = this.db.getFirstAdminUser();
          if (!admin) return null;
          const created = this.mcp.store.createToken(admin.id, {
            name: 'Host Coding Workbench (ACP Auto-Inject)',
            clientKind: 'acp',
          });
          cachedHostAcpToken = { tokenId: created.record.id, token: created.token };
        }
        return {
          url: `http://127.0.0.1:${this.port}/mcp`,
          token: cachedHostAcpToken.token,
          name: 'rokbot',
        };
      },
    });
    pluginEngine.attachAgyRuntime(this.agyRuntime);
    pluginEngine.attachWorkbenchRuntime(this.workbenchRuntime);
    pluginEngine.attachTriggerEngine(this.pluginTriggers);
    this.scheduler.setPluginScheduleHandler(async (evt) => {
      const installed = pluginEngine.getInstalled(evt.pluginId);
      if (!installed || !installed.enabled) return;
      await this.pluginTriggers.handleEvent({
        pluginId: evt.pluginId,
        event: 'plugin.schedule',
        ownerUserId: evt.ownerUserId,
        data: {
          scheduleId: evt.automationId,
          agentId: evt.agentId,
          name: evt.name,
          isOneShot: evt.isOneShot,
          ...evt.payload,
        },
      });
    });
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
    this.agyBridge = new AgyRemoteEventBridge(this.db, this.bus, pluginEngine, this.agyRuntime, this.pluginTriggers, {
      onAgentWorkChanged: (agentId) => {
        this.kernel.syncActiveProgress(agentId, { publish: true });
      },
    });
    this.kernel.registerExternalWorkerProvider((agentId) => this.agyBridge.getLiveWorkersForAgent(agentId));
    pluginEngine.attachAgyTaskListener((ev) => {
      if (ev.kind === 'started') {
        this.agyBridge.noteTaskDispatched(ev);
      } else if (ev.kind === 'cancelled') {
        this.agyBridge.noteTaskCancelled(ev.conversationId);
      } else if (ev.kind === 'watched') {
        this.agyBridge.syncWatchedAgentsProgress(ev.agentId ? [ev.agentId] : undefined);
      }
    });
    this.pluginTriggers.onChange((agentIds) => {
      this.agyBridge.syncWatchedAgentsProgress(agentIds);
    });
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

    this.httpServer = createHostHttpServer(this, webDistDir, opts.fetchImpl);
    this.lifecycle = new HostLifecycle(this, opts);
  }

  get port(): number {
    return this.lifecycle.port;
  }

  get acpRegistry() {
    return this.kernel.acpRegistry;
  }

  get url(): string {
    return this.lifecycle.url;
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

  async start(startScheduler = true): Promise<void> {
    await this.lifecycle.start(startScheduler);
  }

  async stop(): Promise<void> {
    await this.lifecycle.stop();
  }
}

export function createHostServer(opts: HostServerOptions): HostServer {
  return new HostServer(opts);
}
