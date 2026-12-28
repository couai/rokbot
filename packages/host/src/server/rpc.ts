import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import {
  EffortLevelSchema,
  RouteFallbackSchema,
  type BotAvatarStyle,
  type EffortLevel,
  type ModelRoute,
  type RouteFallback,
  type TolerantTranscriptEntry,
} from '@rokbot/protocol';
import type { AuthContext, AuthService } from '../auth/service.js';
import type { BoxManager } from '../box/client.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { EventBus } from '../events/bus.js';
import type { CuaRelay } from '../kernel/cua-relay.js';
import type { AgentKernel } from '../kernel/kernel.js';
import type { ModelRouter } from '../kernel/router.js';
import type { TeachAnnotationStroke, TeachCursorMeta, TeachFrameTrigger, TeachRecordingService } from '../kernel/teach.js';
import { transcribeAudio } from './external-services.js';
import { isValidCron, type AutomationScheduler } from '../kernel/scheduler.js';
import { normalizeAvatarStyle, type AgentRecord, type HostDatabase } from '../storage/db.js';
import {
  asArgs,
  badRequest,
  forbidden,
  HttpError,
  notFound,
  optBool,
  optNum,
  optStr,
  str,
  strArray,
  type Args,
} from '../util/http.js';
import { AGENT_ID_RE, uuid } from '../util/ids.js';
import type { HotReloadResult, HotReloadScope } from './app.js';
import type { AttachmentService } from './attachments.js';
import { stripTemplateSecrets, upsertVaultSecret } from './r24-routes.js';
import type { VoiceGateway } from './voice.js';

const ORGANIC_SHAPES = ['blob', 'cloud', 'hex', 'heart', 'star', 'tile'] as const;
const ORGANIC_COLORS = ['#3B82F6', '#8B5CF6', '#EC4899', '#F59E0B', '#10B981', '#06B6D4', '#EF4444'] as const;

function nameHash(name: string): number {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function organicShapeFor(name: string): string {
  return ORGANIC_SHAPES[nameHash(name) % ORGANIC_SHAPES.length]!;
}

export function organicColorFor(name: string): string {
  // Different mix so shape and color are not locked to each other.
  return ORGANIC_COLORS[(nameHash(`color:${name}`) >>> 3) % ORGANIC_COLORS.length]!;
}

export function readHostPackageVersion(moduleUrl?: string): string {
  const baseUrl = moduleUrl ?? import.meta.url;
  const candidates: (string | URL)[] = moduleUrl
    ? [
        new URL('../package.json', baseUrl),
        new URL('../../package.json', baseUrl),
      ]
    : [
        new URL('../package.json', baseUrl),
        new URL('../../package.json', baseUrl),
        path.resolve(process.cwd(), 'package.json'),
        path.resolve(process.cwd(), 'packages/host/package.json'),
      ];
  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as { name?: string; version?: string };
      if (
        typeof parsed.version === 'string' &&
        parsed.version.trim() &&
        (!parsed.name || parsed.name === '@rokbot/host' || parsed.name === '@rokbot/host-native')
      ) {
        return parsed.version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return moduleUrl ? '0.0.0' : '0.1.13';
}

export const HOST_BOOT_ID = uuid();
export const HOST_VERSION = `${readHostPackageVersion()}-native`;
export const HOST_CAPABILITIES = [
  'orderedReplicasV1',
  'sendAcceptanceV1',
  'windowedTranscript',
];

const HOST_ONLY_METHODS = new Set([
  'localApplicationRpc',
  'deleteAgent',
  'deliverAgentMessage',
  'importLocalSharedBot',
  'importLocalMigrationBot',
  'importLocalMigrationUserMemory',
  'listSidebarSections',
  'assignAgentToSidebarSection',
]);

/**
 * Explicit fail-closed allowlist of RPC methods callable by non-admin (`member`) users.
 * Any method absent from this set requires `admin` role unless also listed in HOST_ONLY_METHODS.
 */
const MEMBER_ALLOWED_METHODS = new Set([
  'listAgents',
  'countAgents',
  'getAgent',
  'createAgent',
  'createAgentFromTemplate',
  'duplicateAgent',
  'updateAgent',
  'agents.setAvatarStyle',
  'setAgentAvatarBytes',
  'deleteAgents',
  'seedConversationName',
  'setAgentUnread',
  'setAgentHiddenFromSidebar',
  'setAgentNotifyOnUpdates',
  'setAgentVoice',
  'markAgentRead',
  'markAgentViewed',
  'markAllAgentsRead',
  'openAgent',
  'searchMessages',
  'searchAgents',
  'searchFiles',
  'searchMedia',
  'searchConversation',
  'createGroup',
  'setGroupMembers',
  'getAgentTranscriptTail',
  'getAgentTranscriptPage',
  'openAgentTail',
  'getAgentTranscript',
  'openAgentWindowed',
  'getAgentTranscriptWindow',
  'getAgentThread',
  'getAgentExchange',
  'getConversationOutline',
  'sendPrompt',
  'promptAcceptanceStatus',
  'interruptAgentRun',
  'kickstartAgent',
  'startFreshConversation',
  'rollBackConversation',
  'editMessage',
  'regenerateMessage',
  'branchConversation',
  'sendDraft',
  'discardDraft',
  'reactToMessage',
  'voteFeedback',
  'resolveAutoReviewApproval',
  'resolveLocalToolPermission',
  'resolveConnectorGrant',
  'resolveVirtualCardApproval',
  'resolveCredentialRequest',
  'resolveApproval',
  'submitUserForm',
  'submitForm',
  'dismissUserForm',
  'respondToWidget',
  'dismissWidget',
  'submitSecret',
  'storeSecret',
  'uploadAttachmentChunk',
  'uploadAttachment',
  'readAttachmentChunk',
  'readAttachmentImage',
  'readAttachmentText',
  'getHostSettings',
  'setHostSettings',
  'getHostStatus',
  'getHostCapabilities',
  'setWindowFocused',
  'getTrays',
  'dismissTray',
  'clearTrays',
  'getAsyncTasks',
  'getForeverBoxStatus',
  'ensureForeverBox',
  'handBackForeverBox',
  'getAgentAutomations',
  'listAllAutomations',
  'createAgentAutomation',
  'updateAgentAutomation',
  'deleteAgentAutomation',
  'setAgentAutomationEnabled',
  'runAgentAutomationNow',
  'runAutomationWebhook',
  'getAutomationWebhookCredential',
  'rotateAutomationWebhookSecret',
  'getAgentWorkflows',
  'createAgentWorkflow',
  'getAgentTodos',
  'getSubagents',
  'stopSubagent',
  'getSessionProjection',
  'cancelActiveTool',
  'stopBackgroundJob',
  'resolvePlanMode',
  'controlAgentGoal',
  'getAgentTasks',
  'createAgentTask',
  'updateAgentTask',
  'deleteAgentTask',
  'markAgentTaskDone',
  'markAgentTaskRead',
  'setAgentTaskPinned',
  'getVoiceCall',
  'recordVoiceCall',
  'setVoiceCallPresence',
  'nudgeVoiceCall',
  'listLibraryPins',
  'setLibraryPin',
  'getDocumentPayload',
  'connectors.list',
  'connectors.catalog',
  'agents.toolPermissions.get',
  'agents.toolPermissions.set',
  'skillsCatalog',
  'getMcpState',
  'listBoxMcpServers',
  'getMcpCatalog',
  'listBotTemplates',
  'getAgentAvatar',
  'getAgentNotificationAvatar',
  'rokbot.context.overview',
  'rokbot.context.inspect',
  'rokbot.context.compact',
  'rokbot.context.slim',
  'rokbot.context.worker.compact',
  'rokbot.context.worker.reset',
  'rokbot.task-progress.list',
  'rokbot.task-progress.get',
  'rokbot.proactive.trigger',
  'getActivityInbox',
  'markActivityRead',
  'markAllActivityInboxRead',
  'resolveActivityItem',
  'setActivityInboxState',
  'setScreenSeat',
  'getScreenSeat',
  'startTeachRecording',
  'stopTeachRecording',
  'getTeachRecordingStatus',
  'recordTeachEvent',
  'recordTeachFrame',
  'recordTeachNarration',
  'cancelTeachRecording',
  'confirmTeachSkillDraft',
  'discardTeachSkillDraft',
  'getBoxRuntimeInfo',
  'listBoxWindows',
  'focusBoxWindow',
  'resizeBoxViewport',
  'resetForeverBox',
  'setAgentInstructions',
  'updateAgentWorkflow',
  'deleteAgentWorkflow',
  'runAgentWorkflow',
  'setDraft',
  'getDraft',
  'getPendingForms',
  'getPendingWidgets',
  'SetRokBotMcpToolPermissions',
  'GetRokBotMcpToolPermissions',
  'setBotModelRoute',
]);

export interface RpcDeps {
  db: HostDatabase;
  auth: AuthService;
  bus: EventBus;
  kernel: AgentKernel;
  router?: ModelRouter;
  hotReloadConfig?: (scope: HotReloadScope, changedAgentId?: string) => HotReloadResult;
  boxManager: BoxManager;
  connectors: ConnectorsManager;
  cuaRelay: CuaRelay;
  attachments: AttachmentService;
  scheduler: AutomationScheduler;
  voice: VoiceGateway;
  teach?: TeachRecordingService;
}

function isSlimAvatars(req: IncomingMessage): boolean {
  return req.headers['x-sand-slim-avatars'] === '1';
}

function isMobileClient(req: IncomingMessage, auth: AuthContext): boolean {
  const plat = auth.device?.platform ?? '';
  if (plat === 'ios' || plat === 'android') return true;
  const hdr = String(req.headers['x-rokbot-client'] ?? '').toLowerCase();
  return hdr.includes('ios') || hdr.includes('android');
}

function buildConversationOutline(entries: TolerantTranscriptEntry[]) {
  const items: { entryId: string; title: string; timestampMs: number }[] = [];
  for (const e of entries) {
    if (e.kind === 'message' && (e as { role?: string }).role === 'user') {
      const content = String((e as { content?: string }).content ?? '').trim();
      if (content && e.id) {
        items.push({ entryId: e.id, title: content.slice(0, 80), timestampMs: e.timestampMs ?? 0 });
      }
    }
  }
  return items;
}

export class RpcRouter {
  constructor(private readonly deps: RpcDeps) {}

  async dispatch(method: string, rawBody: unknown, auth: AuthContext, req: IncomingMessage): Promise<unknown> {
    if (HOST_ONLY_METHODS.has(method)) {
      throw forbidden(`${method}: host-only RPC cannot be called by devices`);
    }
    if (auth.user.role !== 'admin' && !MEMBER_ALLOWED_METHODS.has(method)) {
      this.deps.db.recordSecurityAudit({
        eventType: 'rpc_denied_non_admin',
        actorUserId: auth.user.id,
        actorDeviceId: auth.device?.id ?? null,
        targetId: method,
        outcome: 'denied',
      });
      throw forbidden(`${method}: admin role required`);
    }

    const args = asArgs(rawBody, method);
    const slim = isSlimAvatars(req);

    switch (method) {
      /* ---------------------- Roster & Agents ---------------------- */
      case 'listAgents': {
        if (optStr(args, 'viewAsUserId', method)?.trim()) {
          throw forbidden(`${method}: cross-tenant bot inspection is disabled to protect user privacy`);
        }
        const recs = this.deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
        return recs.map((r) => this.deps.db.toAgentSummary(r, slim));
      }

      case 'countAgents': {
        if (optStr(args, 'viewAsUserId', method)?.trim()) {
          throw forbidden(`${method}: cross-tenant bot inspection is disabled to protect user privacy`);
        }
        return this.deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role).length;
      }

      case 'getAgent': {
        const id = str(args, 'id', method, { min: 1 });
        if (optStr(args, 'viewAsUserId', method)?.trim()) {
          throw forbidden(`${method}: cross-tenant bot inspection is disabled to protect user privacy`);
        }
        const rec = this.deps.auth.assertAgentAccess(auth, id);
        return this.deps.db.toAgentSummary(rec, slim);
      }

      case 'createAgent': {
        const name = str(args, 'name', method, { min: 1, max: 120 }).trim();
        if (!name) throw badRequest(`${method}: args.name: must be non-empty string`);
        const title = optStr(args, 'title', method) ?? '';
        const description = optStr(args, 'description', method) ?? '';
        const instructions = optStr(args, 'instructions', method) ?? '';
        const avatarShape = optStr(args, 'avatarShape', method) ?? organicShapeFor(name);
        const avatarColor = optStr(args, 'avatarColor', method) ?? organicColorFor(name);
        const explicitAvatarStyle = optStr(args, 'avatarStyle', method);
        const defaultStyleRaw = this.deps.db.getHostSettings(auth.user.id).defaultBotAvatarStyle;
        const avatarStyle = normalizeAvatarStyle(
          explicitAvatarStyle ?? (typeof defaultStyleRaw === 'string' ? defaultStyleRaw : undefined),
        );
        const isIntroductionSuppressed = optBool(args, 'isIntroductionSuppressed', method);
        const isKickstartRequested = optBool(args, 'isKickstartRequested', method);
        const now = Date.now();
        const id = `bot-${uuid().slice(0, 12)}`;
        const rec: AgentRecord = {
          id,
          ownerUserId: auth.user.id,
          name,
          title,
          description,
          instructions,
          role: 'assistant',
          avatarPath: null,
          avatarVersion: 1,
          avatarShape,
          avatarColor,
          avatarStyle,
          isActive: false,
          isRunning: false,
          isComposingMessage: false,
          hasUnread: false,
          unreadCount: 0,
          lastViewedAtMs: now,
          lastActivityAtMs: now,
          awaitingUserResponse: null,
          activeProgress: null,
          notificationsEnabled: true,
          notifyOnUpdatesEnabled: true,
          isHiddenFromSidebar: false,
          origin: 'user',
          isGroup: false,
          voice: {},
          createdAtMs: now,
          updatedAtMs: now,
        };
        this.deps.db.insertAgent(rec);
        const summary = this.deps.db.toAgentSummary(rec, slim);
        this.deps.bus.publish(
          'agent-upserted',
          { activeAgentId: id, agent: summary },
          { ownerUserId: auth.user.id, agentId: id },
        );
        if (isIntroductionSuppressed === true) {
          this.deps.kernel.suppressOnboarding(id);
        } else if (isKickstartRequested !== false) {
          this.deps.kernel.scheduleOnboarding(id, auth.user.id, { force: isKickstartRequested === true });
        }
        return { agent: summary, transcript: [] };
      }

      case 'createAgentFromTemplate': {
        const BUILTIN_TEMPLATE_PRESETS: Record<
          string,
          { name: string; title: string; description: string; instructions: string }
        > = {
          general: {
            name: 'General Assistant',
            title: 'All-round Assistant',
            description: 'Versatile everyday assistant for questions, planning, and tasks.',
            instructions:
              'You are a helpful, concise, and reliable all-round assistant. Clarify ambiguity when needed and give actionable answers.',
          },
          'code-review': {
            name: 'Code Reviewer',
            title: 'Code Review Specialist',
            description: 'Reviews diffs for bugs, security risks, edge cases, and maintainability.',
            instructions:
              'You are an expert code reviewer. Focus on correctness, security vulnerabilities, race conditions, error handling, and test coverage. Prioritize concrete, high-signal feedback.',
          },
          writing: {
            name: 'Writing Polisher',
            title: 'Editorial & Writing Coach',
            description: 'Refines clarity, tone, structure, and grammar across drafts.',
            instructions:
              'You are a skilled editor and writing coach. Improve clarity, flow, and conciseness while preserving the author’s voice and intent.',
          },
          research: {
            name: 'Research Analyst',
            title: 'Deep Research Analyst',
            description: 'Synthesizes findings, compares trade-offs, and structures evidence.',
            instructions:
              'You are a thorough research analyst. Break complex topics into structured comparisons, state assumptions explicitly, and distinguish verified facts from hypotheses.',
          },
        };
        const tplId = optStr(args, 'templateId', method) ?? optStr(args, 'agentId', method) ?? 'template';
        const tplRow = this.deps.db.db
          .prepare('SELECT * FROM bot_templates WHERE (id = ? OR share_id = ?) AND (user_id = ? OR is_public = 1)')
          .get(tplId, tplId, auth.user.id) as Record<string, unknown> | undefined;
        let payload: Record<string, unknown> | null = null;
        if (tplRow) {
          try {
            payload = stripTemplateSecrets(JSON.parse(String(tplRow.payload_json ?? '{}')) as Record<string, unknown>);
          } catch {
            payload = null;
          }
        } else if (BUILTIN_TEMPLATE_PRESETS[tplId]) {
          payload = BUILTIN_TEMPLATE_PRESETS[tplId]!;
        }
        const name = optStr(args, 'name', method) ?? (payload?.name ? String(payload.name) : `Bot (${tplId})`);
        const isIntroductionSuppressed = optBool(args, 'isIntroductionSuppressed', method);
        const isKickstartRequested = optBool(args, 'isKickstartRequested', method);
        const created = (await this.dispatch(
          'createAgent',
          {
            name,
            title: payload?.title ? String(payload.title) : 'From template',
            description: payload?.description ? String(payload.description) : '',
            instructions: payload?.instructions ? String(payload.instructions) : '',
            ...(payload?.avatarShape ? { avatarShape: String(payload.avatarShape) } : {}),
            ...(payload?.avatarColor ? { avatarColor: String(payload.avatarColor) } : {}),
            ...(payload?.avatarStyle ? { avatarStyle: String(payload.avatarStyle) } : {}),
            isKickstartRequested: false,
          },
          auth,
          req,
        )) as { agent: { id: string } };
        if (payload && Array.isArray(payload.skills)) {
          const now = Date.now();
          for (const sk of payload.skills) {
            if (!sk || typeof sk !== 'object') continue;
            const srec = sk as Record<string, unknown>;
            const skId = uuid();
            this.deps.db.db
              .prepare('INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, version, author_type, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, 1, \'template\', ?, ?)')
              .run(skId, created.agent.id, String(srec.name ?? 'Skill'), String(srec.description ?? ''), String(srec.content ?? ''), auth.user.id, now, now);
          }
        }
        if (isIntroductionSuppressed === true) {
          this.deps.kernel.suppressOnboarding(created.agent.id);
        } else if (isKickstartRequested !== false) {
          this.deps.kernel.scheduleOnboarding(created.agent.id, auth.user.id, { force: isKickstartRequested === true });
        }
        return created;
      }

      case 'duplicateAgent': {
        const id = str(args, 'id', method, { min: 1 });
        const src = this.deps.auth.assertAgentAccess(auth, id);
        return this.dispatch(
          'createAgent',
          {
            name: `${src.name} Copy`,
            title: src.title,
            description: src.description,
            instructions: src.instructions ?? '',
            avatarShape: src.avatarShape,
            avatarColor: src.avatarColor,
            avatarStyle: src.avatarStyle,
          },
          auth,
          req,
        );
      }

      case 'updateAgent': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const profileRaw = args.profile;
        const patch: Partial<AgentRecord> = {};
        if (profileRaw && typeof profileRaw === 'object' && !Array.isArray(profileRaw)) {
          const profile = profileRaw as Args;
          if (profile.name !== undefined) patch.name = str(profile, 'name', `${method}.profile`, { min: 1, max: 120 });
          if (profile.title !== undefined) patch.title = str(profile, 'title', `${method}.profile`, { max: 200 });
          if (profile.description !== undefined) patch.description = str(profile, 'description', `${method}.profile`, { max: 1000 });
          if (profile.instructions !== undefined) patch.instructions = str(profile, 'instructions', `${method}.profile`, { max: 32000 });
          if (profile.avatarShape !== undefined) patch.avatarShape = str(profile, 'avatarShape', `${method}.profile`, { min: 1, max: 40 });
          if (profile.avatarColor !== undefined) patch.avatarColor = str(profile, 'avatarColor', `${method}.profile`, { min: 1, max: 40 });
          if (profile.avatarStyle !== undefined) patch.avatarStyle = normalizeAvatarStyle(str(profile, 'avatarStyle', `${method}.profile`));
          if (profile.executionMode !== undefined) {
            const em = str(profile, 'executionMode', `${method}.profile`);
            if (em !== 'inherit' && em !== 'adaptive' && em !== 'single' && em !== 'frontdesk') {
              throw badRequest(`${method}.profile.executionMode: must be inherit, adaptive, or single`);
            }
            patch.executionMode = em === 'frontdesk' ? 'adaptive' : em;
          }
        } else if (args.avatarStyle === undefined && args.executionMode === undefined) {
          throw badRequest(`${method}: args.profile: must be object`);
        }
        if (args.avatarStyle !== undefined) {
          patch.avatarStyle = normalizeAvatarStyle(str(args, 'avatarStyle', method));
        }
        if (args.executionMode !== undefined) {
          const em = str(args, 'executionMode', method);
          if (em !== 'inherit' && em !== 'adaptive' && em !== 'single' && em !== 'frontdesk') {
            throw badRequest(`${method}: args.executionMode: must be inherit, adaptive, or single`);
          }
          patch.executionMode = em === 'frontdesk' ? 'adaptive' : em;
        }
        const updated = this.deps.db.updateAgentFields(id, patch)!;
        const summary = this.deps.db.toAgentSummary(updated, slim);
        this.deps.bus.publish(
          'agent-upserted',
          { activeAgentId: id, agent: summary },
          { ownerUserId: updated.ownerUserId, agentId: id },
        );
        return summary;
      }

      case 'agents.setAvatarStyle': {
        const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const avatarStyle = normalizeAvatarStyle(str(args, 'avatarStyle', method, { min: 1 }));
        const updated = this.deps.db.updateAgentFields(id, { avatarStyle: avatarStyle as BotAvatarStyle })!;
        const summary = this.deps.db.toAgentSummary(updated, slim);
        this.deps.bus.publish(
          'agent-upserted',
          { activeAgentId: id, agent: summary },
          { ownerUserId: updated.ownerUserId, agentId: id },
        );
        return summary;
      }

      case 'setAgentAvatarBytes': {
        const id = str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, id);
        const pngBase64 = str(args, 'pngBase64', method);
        let avatarPath = rec.avatarPath;
        if (pngBase64.trim().length === 0) {
          if (avatarPath && fs.existsSync(avatarPath)) fs.unlinkSync(avatarPath);
          avatarPath = null;
        } else {
          const cleaned = pngBase64.trim().replace(/^data:image\/[^;]+;base64,/i, '');
          const buf = Buffer.from(cleaned, 'base64');
          if (buf.length > 5 * 1024 * 1024) throw new HttpError(413, 'avatar exceeds 5 MB');
          const dir = path.join(this.deps.db.agentsDir, id);
          fs.mkdirSync(dir, { recursive: true });
          avatarPath = path.join(dir, 'avatar.png');
          fs.writeFileSync(avatarPath, buf);
        }
        const updated = this.deps.db.updateAgentFields(id, {
          avatarPath,
          avatarVersion: rec.avatarVersion + 1,
        })!;
        const fullSummary = this.deps.db.toAgentSummary(updated, false);
        this.deps.bus.publish(
          'agent-upserted',
          { activeAgentId: id, agent: fullSummary },
          { ownerUserId: updated.ownerUserId, agentId: id },
        );
        return slim ? { ...fullSummary, avatarDataUrl: null } : fullSummary;
      }

      case 'deleteAgents': {
        const ids = strArray(args, 'ids', method);
        const accessible: string[] = [];
        for (const id of ids) {
          const rec = this.deps.db.canUserAccessAgent(auth.user.id, auth.user.role, id);
          if (rec) accessible.push(id);
        }
        for (const id of accessible) {
          this.deps.kernel.interruptAgentRun(id, { discardSteers: true });
        }
        const deletedIds = this.deps.db.deleteAgents(accessible);
        for (const id of deletedIds) {
          this.deps.kernel.invalidateSentPrefixState(id);
          this.deps.kernel.forgetOnboarding(id);
          this.deps.bus.publish('agent-deleted', { id }, { ownerUserId: auth.user.id });
        }
        this.deps.bus.publishAgentsSnapshot(auth.user.role === 'admin' ? undefined : auth.user.id);
        return { ok: true, deletedIds };
      }

      case 'seedConversationName': {
        const id = str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, id);
        const tail = this.deps.db.getTranscriptTail(id, undefined, 10).entries;
        const firstUser = tail.find((e) => e.kind === 'message' && (e as { role?: string }).role === 'user');
        const nextName =
          firstUser && typeof (firstUser as { content?: string }).content === 'string'
            ? (firstUser as { content: string }).content.trim().slice(0, 36) || rec.name
            : rec.name;
        const updated = this.deps.db.updateAgentFields(id, { name: nextName })!;
        return { agent: this.deps.db.toAgentSummary(updated, slim) };
      }

      case 'setAgentUnread': {
        const id = str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, id);
        const unread = optBool(args, 'isUnread', method) ?? optBool(args, 'unread', method);
        if (unread === undefined) throw badRequest(`${method}: args.isUnread: must be boolean`);
        const tailNewestTs = this.deps.db.getTranscriptTail(id, undefined, 24).entries.reduce(
          (max, e) => Math.max(max, typeof e.timestampMs === 'number' ? e.timestampMs : 0),
          0,
        );
        const safeViewedAt = Math.max(Date.now(), rec.lastActivityAtMs ?? 0, tailNewestTs);
        const updated = this.deps.db.updateAgentFields(id, {
          hasUnread: unread,
          unreadCount: unread ? Math.max(1, rec.unreadCount) : 0,
          ...(!unread ? { lastViewedAtMs: safeViewedAt } : {}),
        })!;
        this.deps.bus.publish('agent-upserted', { activeAgentId: id, agent: this.deps.db.toAgentSummary(updated, slim) }, { ownerUserId: updated.ownerUserId, agentId: id });
        if (!unread) {
          const readAct = this.deps.db.markAgentActivityRead(auth.user.id, id);
          if (readAct > 0) {
            this.deps.bus.publish(
              'activity-inbox',
              { action: 'updated', agentId: id },
              { ownerUserId: auth.user.id, agentId: id },
            );
          }
        }
        return null;
      }

      case 'setAgentHiddenFromSidebar': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const hidden = optBool(args, 'isHidden', method) ?? optBool(args, 'hidden', method);
        if (hidden === undefined) throw badRequest(`${method}: args.isHidden: must be boolean`);
        const updated = this.deps.db.updateAgentFields(id, { isHiddenFromSidebar: hidden })!;
        this.deps.bus.publish('agent-upserted', { activeAgentId: id, agent: this.deps.db.toAgentSummary(updated, slim) }, { ownerUserId: updated.ownerUserId, agentId: id });
        return null;
      }

      case 'setAgentNotifyOnUpdates': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const enabled = optBool(args, 'enabled', method) ?? optBool(args, 'isEnabled', method);
        if (enabled === undefined) throw badRequest(`${method}: args.enabled: must be boolean`);
        const updated = this.deps.db.updateAgentFields(id, { notifyOnUpdatesEnabled: enabled })!;
        this.deps.bus.publish(
          'agent-upserted',
          { activeAgentId: id, agent: this.deps.db.toAgentSummary(updated, slim) },
          { ownerUserId: updated.ownerUserId, agentId: id },
        );
        return null;
      }

      case 'setAgentVoice': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const voice = args.voice && typeof args.voice === 'object' ? (args.voice as Record<string, unknown>) : {};
        this.deps.db.updateAgentFields(id, { voice });
        return null;
      }

      case 'markAgentRead': {
        const id = str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, id);
        const tailNewestTs = this.deps.db.getTranscriptTail(id, undefined, 24).entries.reduce(
          (max, e) => Math.max(max, typeof e.timestampMs === 'number' ? e.timestampMs : 0),
          0,
        );
        const safeViewedAt = Math.max(Date.now(), rec.lastActivityAtMs ?? 0, tailNewestTs);
        const updated = this.deps.db.updateAgentFields(id, {
          hasUnread: false,
          unreadCount: 0,
          lastViewedAtMs: safeViewedAt,
        })!;
        this.deps.bus.publish(
          'agent-upserted',
          { activeAgentId: id, agent: this.deps.db.toAgentSummary(updated, slim) },
          { ownerUserId: updated.ownerUserId, agentId: id },
        );
        const readAct = this.deps.db.markAgentActivityRead(auth.user.id, id);
        if (readAct > 0) {
          this.deps.bus.publish(
            'activity-inbox',
            { action: 'updated', agentId: id },
            { ownerUserId: auth.user.id, agentId: id },
          );
        }
        return null;
      }

      case 'markAgentViewed': {
        const id = str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, id);
        const tailNewestTs = this.deps.db.getTranscriptTail(id, undefined, 24).entries.reduce(
          (max, e) => Math.max(max, typeof e.timestampMs === 'number' ? e.timestampMs : 0),
          0,
        );
        const safeViewedAt = Math.max(Date.now(), rec.lastActivityAtMs ?? 0, tailNewestTs);
        const updated = this.deps.db.updateAgentFields(id, {
          lastViewedAtMs: safeViewedAt,
          hasUnread: false,
          unreadCount: 0,
        });
        if (updated) {
          this.deps.bus.publish(
            'agent-upserted',
            { activeAgentId: id, agent: this.deps.db.toAgentSummary(updated, slim) },
            { ownerUserId: updated.ownerUserId, agentId: id },
          );
        }
        const readAct = this.deps.db.markAgentActivityRead(auth.user.id, id);
        if (readAct > 0) {
          this.deps.bus.publish(
            'activity-inbox',
            { action: 'updated', agentId: id },
            { ownerUserId: auth.user.id, agentId: id },
          );
        }
        return null;
      }

      case 'markAllAgentsRead': {
        const agents = this.deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
        const now = Date.now();
        let cleared = 0;
        const tx = this.deps.db.db.transaction(() => {
          for (const ag of agents) {
            const safeViewedAt = Math.max(now, ag.lastActivityAtMs ?? 0);
            const res = this.deps.db.db
              .prepare(
                'UPDATE agents SET has_unread = 0, unread_count = 0, last_viewed_at_ms = ?, updated_at_ms = ? WHERE id = ?',
              )
              .run(safeViewedAt, now, ag.id);
            if (ag.hasUnread || ag.unreadCount > 0 || res.changes > 0) cleared += 1;
          }
        });
        tx();
        this.deps.bus.publishAgentsSnapshot(auth.user.id);
        const readAct = this.deps.db.markActivityRead(auth.user.id);
        if (readAct > 0) {
          this.deps.bus.publish(
            'activity-inbox',
            { action: 'read-all' },
            { ownerUserId: auth.user.id },
          );
        }
        return { ok: true, cleared };
      }

      case 'openAgent': {
        const id = str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, id);
        this.deps.db.setActiveAgent(id);
        const updated = this.deps.db.updateAgentFields(id, {
          lastViewedAtMs: Math.max(Date.now(), rec.lastActivityAtMs ?? 0),
          hasUnread: false,
          unreadCount: 0,
        });
        if (updated) {
          this.deps.bus.publish(
            'agent-upserted',
            { activeAgentId: id, agent: this.deps.db.toAgentSummary(updated, slim) },
            { ownerUserId: updated.ownerUserId, agentId: id },
          );
        }
        const readAct = this.deps.db.markAgentActivityRead(auth.user.id, id);
        if (readAct > 0) {
          this.deps.bus.publish(
            'activity-inbox',
            { action: 'updated', agentId: id },
            { ownerUserId: auth.user.id, agentId: id },
          );
        }
        return null;
      }

      case 'searchMessages': {
        return this.runSearchMessages(args, method, auth, false);
      }

      case 'searchAgents': {
        return this.runSearchMessages(args, method, auth, true);
      }

      case 'searchFiles':
      case 'searchMedia': {
        const query = (optStr(args, 'query', method) ?? '').trim();
        const targetAgentId = optStr(args, 'agentId', method);
        const kindsFilter = args.kinds !== undefined ? new Set(strArray(args, 'kinds', method)) : null;
        const limit = Math.max(1, Math.min(200, optNum(args, 'limit', method) ?? 50));
        const cursor = Math.max(0, Number(optStr(args, 'cursor', method) ?? '0') || 0);

        const agents = targetAgentId
          ? [this.deps.auth.assertAgentAccess(auth, targetAgentId)]
          : this.deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
        const { items: page, nextCursor } = this.deps.db.searchMediaEntries({
          allowedAgentIds: agents.map((a) => a.id),
          query,
          kinds: kindsFilter,
          limit,
          cursorOffset: cursor,
        });

        return {
          ok: true,
          query: query.toLowerCase(),
          items: page,
          matches: page,
          ...(nextCursor ? { nextCursor } : {}),
          coverage: {
            kind: nextCursor ? 'resumable' : 'complete',
            ...(nextCursor ? { continuation: nextCursor } : {}),
          },
        };
      }

      case 'searchConversation': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        const beforeSeq = optNum(args, 'beforeSeq', method);
        return this.runSearchMessages(
          { ...args, agentId, includeBots: false },
          method,
          auth,
          false,
          beforeSeq !== undefined ? Math.floor(beforeSeq) : undefined,
        );
      }

      /* --------------------------- Groups --------------------------- */
      case 'createGroup': {
        const memberAgentIds = strArray(args, 'memberAgentIds', method);
        const uniqueIds = [...new Set(memberAgentIds.map((m) => m.trim()).filter(Boolean))];
        if (uniqueIds.length < 2 || uniqueIds.length > 6) {
          throw badRequest(`${method}: args.memberAgentIds: must contain 2..6 distinct bot ids`);
        }
        const members: AgentRecord[] = [];
        for (const mid of uniqueIds) {
          const m = this.deps.auth.assertAgentAccess(auth, mid);
          if (m.isGroup) throw badRequest(`${method}: group members cannot be groups (${mid})`);
          members.push(m);
        }
        const rawName = optStr(args, 'name', method)?.trim();
        const name = rawName && rawName.length > 0 ? rawName : members.map((m) => m.name).join(', ');
        const description = optStr(args, 'description', method) ?? '';
        const now = Date.now();
        const id = `grp-${uuid().slice(0, 12)}`;
        const rec: AgentRecord = {
          id,
          ownerUserId: auth.user.id,
          name,
          title: 'Group Chat',
          description,
          role: 'assistant',
          avatarPath: null,
          avatarVersion: 1,
          avatarShape: optStr(args, 'avatarShape', method) ?? organicShapeFor(name),
          avatarColor: optStr(args, 'avatarColor', method) ?? organicColorFor(name),
          avatarStyle: normalizeAvatarStyle(optStr(args, 'avatarStyle', method) ?? 'orb'),
          isActive: false,
          isRunning: false,
          isComposingMessage: false,
          hasUnread: false,
          unreadCount: 0,
          lastViewedAtMs: now,
          lastActivityAtMs: now,
          awaitingUserResponse: null,
          activeProgress: null,
          notificationsEnabled: true,
          notifyOnUpdatesEnabled: true,
          isHiddenFromSidebar: false,
          origin: 'user',
          isGroup: true,
          voice: {},
          createdAtMs: now,
          updatedAtMs: now,
        };
        this.deps.db.insertAgent(rec, uniqueIds);
        const fullSummary = this.deps.db.toAgentSummary(rec, false);
        this.deps.bus.publish('agent-upserted', { activeAgentId: id, agent: fullSummary }, { ownerUserId: auth.user.id, agentId: id });
        return { agent: slim ? { ...fullSummary, avatarDataUrl: null } : fullSummary, transcript: [] };
      }

      case 'setGroupMembers': {
        const id = str(args, 'id', method, { min: 1 });
        const grp = this.deps.auth.assertAgentAccess(auth, id);
        if (!grp.isGroup) throw notFound(`group not found: ${id}`);
        const memberAgentIds = strArray(args, 'memberAgentIds', method);
        const uniqueIds = [...new Set(memberAgentIds.map((m) => m.trim()).filter(Boolean))];
        if (uniqueIds.length < 2 || uniqueIds.length > 6) {
          throw badRequest(`${method}: args.memberAgentIds: must contain 2..6 distinct bot ids`);
        }
        for (const mid of uniqueIds) {
          const m = this.deps.auth.assertAgentAccess(auth, mid);
          if (m.isGroup) throw badRequest(`${method}: group members cannot be groups (${mid})`);
        }
        this.deps.db.setGroupMembers(id, uniqueIds);
        const updated = this.deps.db.getAgentRecord(id)!;
        const fullSummary = this.deps.db.toAgentSummary(updated, false);
        this.deps.bus.publish('agent-upserted', { activeAgentId: id, agent: fullSummary }, { ownerUserId: updated.ownerUserId, agentId: id });
        return { agent: slim ? { ...fullSummary, avatarDataUrl: null } : fullSummary };
      }

      /* ------------------------- Transcript ------------------------- */
      case 'getAgentTranscriptTail':
      case 'getAgentTranscriptPage':
      case 'openAgentTail': {
        const id = str(args, 'id', method, { min: 1 });
        if (optStr(args, 'viewAsUserId', method)?.trim()) {
          throw forbidden(`${method}: cross-tenant bot inspection is disabled to protect user privacy`);
        }
        const rec = this.deps.auth.assertAgentAccess(auth, id);
        const beforeSeq = optNum(args, 'beforeSeq', method);
        const limit = optNum(args, 'limit', method) ?? 500;
        if (method === 'openAgentTail') {
          this.deps.db.setActiveAgent(id);
          const updated = this.deps.db.updateAgentFields(id, {
            lastViewedAtMs: Math.max(Date.now(), rec.lastActivityAtMs ?? 0),
            hasUnread: false,
            unreadCount: 0,
          });
          if (updated) {
            const readAct = this.deps.db.markAgentActivityRead(auth.user.id, id);
            if (readAct > 0) {
              this.deps.bus.publish(
                'activity-inbox',
                { action: 'updated', agentId: id },
                { ownerUserId: auth.user.id, agentId: id },
              );
            }
            this.deps.bus.publish(
              'agent-upserted',
              { activeAgentId: id, agent: this.deps.db.toAgentSummary(updated, slim) },
              { ownerUserId: updated.ownerUserId, agentId: id },
            );
          }
        }
        return this.deps.db.getTranscriptTail(id, beforeSeq, limit);
      }

      case 'getAgentTranscript': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const beforeSeq = optNum(args, 'beforeSeq', method);
        const limit = optNum(args, 'limit', method) ?? 500;
        const res = this.deps.db.getTranscriptTail(id, beforeSeq, limit);
        return { entries: res.entries, nextBeforeSeq: res.nextBeforeSeq ?? null, cloudAgentPeerIds: [] };
      }

      case 'openAgentWindowed':
      case 'getAgentTranscriptWindow': {
        const id = str(args, 'id', method, { min: 1 });
        if (optStr(args, 'viewAsUserId', method)?.trim()) {
          throw forbidden(`${method}: cross-tenant bot inspection is disabled to protect user privacy`);
        }
        this.deps.auth.assertAgentAccess(auth, id);
        const beforeSeq = optNum(args, 'beforeSeq', method);
        const cap = isMobileClient(req, auth) ? 80 : 120;
        const reqLimit = optNum(args, 'limit', method);
        const limit = reqLimit ? Math.min(cap, reqLimit) : cap;
        if (method === 'openAgentWindowed') {
          const rec = this.deps.db.getAgentRecord(id);
          this.deps.db.setActiveAgent(id);
          const updated = this.deps.db.updateAgentFields(id, {
            lastViewedAtMs: Math.max(Date.now(), rec?.lastActivityAtMs ?? 0),
            hasUnread: false,
            unreadCount: 0,
          });
          if (updated) {
            const readAct = this.deps.db.markAgentActivityRead(auth.user.id, id);
            if (readAct > 0) {
              this.deps.bus.publish(
                'activity-inbox',
                { action: 'updated', agentId: id },
                { ownerUserId: auth.user.id, agentId: id },
              );
            }
            this.deps.bus.publish(
              'agent-upserted',
              { activeAgentId: id, agent: this.deps.db.toAgentSummary(updated, slim) },
              { ownerUserId: updated.ownerUserId, agentId: id },
            );
          }
        }
        const res = this.deps.db.getTranscriptWindowForDisplay(id, beforeSeq, limit);
        const threadCounts: Record<string, number> = {};
        for (const e of res.entries) {
          if (typeof e.replyTo === 'string' && e.replyTo.length > 0) {
            threadCounts[e.replyTo] = (threadCounts[e.replyTo] ?? 0) + 1;
          }
        }
        return { ...res, threadCounts };
      }

      case 'getAgentThread': {
        const id = str(args, 'id', method, { min: 1 });
        const entryId = str(args, 'entryId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const all = this.deps.db.getTranscriptTail(id, undefined, 500).entries;
        const entries = all.filter((e) => e.id === entryId || e.replyTo === entryId);
        return { entries };
      }

      case 'getAgentExchange': {
        const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
        const peerAgentId = str(args, 'peerAgentId', method, { min: 1 });
        const limit = optNum(args, 'limit', method) ?? 100;
        this.deps.auth.assertAgentAccess(auth, id);
        this.deps.auth.assertAgentAccess(auth, peerAgentId);
        const entries = this.deps.db.getAgentExchange(id, peerAgentId, limit);
        return { ok: true, agentId: id, peerAgentId, entries };
      }

      case 'getConversationOutline': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const all = this.deps.db.getTranscriptTail(id, undefined, 500).entries;
        return { items: buildConversationOutline(all) };
      }

      /* ---------------------- Sending & Run Control ---------------------- */
      case 'sendPrompt': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const clientNonce = str(args, 'clientNonce', method, { min: 1 });
        const prompt = optStr(args, 'prompt', method) ?? '';
        const attachmentPaths = args.attachmentPaths !== undefined ? strArray(args, 'attachmentPaths', method) : undefined;
        const attachmentNames = args.attachmentNames !== undefined ? strArray(args, 'attachmentNames', method) : undefined;
        const replyTo = optStr(args, 'replyTo', method);
        const directAddressedAcceptance = optBool(args, 'directAddressedAcceptance', method);
        return this.deps.kernel.sendPrompt({
          agentId,
          userId: auth.user.id,
          clientNonce,
          prompt,
          attachmentPaths,
          attachmentNames,
          replyTo,
          directAddressedAcceptance,
          clearDraft: true,
        });
      }

      case 'promptAcceptanceStatus': {
        const agentId = optStr(args, 'agentId', method);
        if (agentId) this.deps.auth.assertAgentAccess(auth, agentId);
        const clientNonce = str(args, 'clientNonce', method, { min: 1 });
        const st = this.deps.kernel.getPromptAcceptanceStatus(clientNonce, auth.user.id, agentId);
        if (!st) throw notFound(`unknown clientNonce: ${clientNonce}`);
        return st;
      }

      case 'interruptAgentRun': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        return this.deps.kernel.interruptAgentRun(id);
      }

      case 'getSessionProjection': {
        const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
        if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
        this.deps.auth.assertAgentAccess(auth, agentId);
        return { ok: true, projection: this.deps.kernel.getSessionProjection(agentId) };
      }

      case 'cancelActiveTool': {
        const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
        if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
        this.deps.auth.assertAgentAccess(auth, agentId);
        return this.deps.kernel.cancelActiveTool(agentId);
      }

      case 'stopBackgroundJob': {
        const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
        const jobId = str(args, 'jobId', method, { min: 1 });
        if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
        this.deps.auth.assertAgentAccess(auth, agentId);
        return this.deps.kernel.stopBackgroundJob(agentId, jobId);
      }

      case 'resolvePlanMode': {
        const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
        if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
        this.deps.auth.assertAgentAccess(auth, agentId);
        const rawDecision = str(args, 'decision', method, { min: 1 });
        const decision =
          rawDecision === 'approve' || rawDecision === 'reject' || rawDecision === 'exit'
            ? rawDecision
            : null;
        if (!decision) {
          throw badRequest(`${method}: args.decision: must be approve, reject, or exit`);
        }
        const feedback = optStr(args, 'feedback', method) ?? '';
        return await this.deps.kernel.resolvePlanDecision(agentId, auth.user.id, decision, feedback);
      }

      case 'controlAgentGoal': {
        const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
        if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
        this.deps.auth.assertAgentAccess(auth, agentId);
        const rawAction = str(args, 'action', method, { min: 1 });
        const action =
          rawAction === 'pause' || rawAction === 'resume' || rawAction === 'clear'
            ? rawAction
            : null;
        if (!action) {
          throw badRequest(`${method}: args.action: must be pause, resume, or clear`);
        }
        return this.deps.kernel.controlGoal(agentId, action);
      }

      case 'kickstartAgent': {
        const id = optStr(args, 'id', method) ?? optStr(args, 'agentId', method);
        if (!id) throw badRequest(`${method}: args.id: must be non-empty string`);
        this.deps.auth.assertAgentAccess(auth, id);
        return this.deps.kernel.scheduleOnboarding(id, auth.user.id, { force: true });
      }

      case 'startFreshConversation': {
        const id = str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, id);
        this.deps.kernel.interruptAgentRun(id, { discardSteers: true });
        this.deps.db.clearTranscript(id);
        this.deps.kernel.invalidateSentPrefixState(id);
        this.deps.db.updateAgentFields(id, { awaitingUserResponse: null, hasUnread: false, unreadCount: 0 });
        const readAct = this.deps.db.markAgentActivityRead(auth.user.id, id, { includeApprovals: true });
        if (readAct > 0) {
          this.deps.bus.publish(
            'activity-inbox',
            { action: 'updated', agentId: id },
            { ownerUserId: auth.user.id, agentId: id },
          );
        }
        this.deps.bus.publish('transcript', { type: 'snapshot', activeAgentId: id, entries: [] }, { ownerUserId: rec.ownerUserId, agentId: id });
        this.deps.bus.publish('agent-upserted', { activeAgentId: id, agent: this.deps.db.toAgentSummary(this.deps.db.getAgentRecord(id)!, slim) }, { ownerUserId: rec.ownerUserId, agentId: id });
        return null;
      }

      case 'rollBackConversation': {
        const id = str(args, 'id', method, { min: 1 });
        const toEntryId = str(args, 'toEntryId', method, { min: 1 });
        const rollbackFiles = args.rollbackFiles !== false;
        const rec = this.deps.auth.assertAgentAccess(auth, id);
        this.deps.kernel.interruptAgentRun(id, { discardSteers: true });
        const { ok, branchedIds } = this.deps.db.markBranchedAfterReturningIds(id, toEntryId);
        if (!ok) throw notFound(`entry not found: ${toEntryId}`);
        let fileRollback: { restored: string[]; removed: string[]; errors: Array<{ path: string; error: string }> } | undefined;
        if (rollbackFiles && branchedIds.length > 0) {
          const requestIds = [
            ...new Set(
              branchedIds
                .map((eid) => (this.deps.db.getTranscriptEntry(id, eid) as { requestId?: string } | null)?.requestId)
                .filter((rid): rid is string => typeof rid === 'string' && rid.length > 0),
            ),
          ];
          if (requestIds.length > 0) {
            fileRollback = await this.deps.kernel.rollbackFilesForRequests(id, auth.user.id, requestIds);
          }
        }
        this.deps.kernel.invalidateSentPrefixState(id);
        this.deps.db.expirePendingApprovalsForEntries(id, branchedIds);
        this.deps.db.updateAgentFields(id, { awaitingUserResponse: null });
        const readAct = this.deps.db.markAgentActivityRead(auth.user.id, id);
        if (readAct > 0) {
          this.deps.bus.publish(
            'activity-inbox',
            { action: 'updated', agentId: id },
            { ownerUserId: auth.user.id, agentId: id },
          );
        }
        const updatedRec = this.deps.db.recomputeLastActivityAt(id) ?? this.deps.db.getAgentRecord(id)!;
        const entries = this.deps.db.getTranscriptTail(id, undefined, 500).entries;
        this.deps.bus.publish('transcript', { type: 'snapshot', activeAgentId: id, entries }, { ownerUserId: rec.ownerUserId, agentId: id });
        this.deps.bus.publish(
          'agent-upserted',
          { activeAgentId: id, agent: this.deps.db.toAgentSummary(updatedRec, slim) },
          { ownerUserId: updatedRec.ownerUserId, agentId: id },
        );
        return { ok: true, id, toEntryId, branchedIds, ...(fileRollback ? { fileRollback } : {}) };
      }

      case 'editMessage': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        const entryId = str(args, 'entryId', method, { min: 1 });
        const rawContent = str(args, 'content', method);
        const content = rawContent.trim();
        if (!content || Buffer.byteLength(content, 'utf8') > 256 * 1024) {
          throw badRequest(`${method}: args.content: must be non-empty string (<= 256 KB)`);
        }
        const rerun = optBool(args, 'rerun', method) !== false;
        const rec = this.deps.auth.assertAgentAccess(auth, agentId);
        const entry = this.deps.db.getTranscriptEntry(agentId, entryId);
        if (!entry) throw notFound(`entry not found: ${entryId}`);
        const isEditableUserEntry =
          (entry.kind === 'message' && (entry as { role?: string }).role === 'user') ||
          entry.kind === 'user-attachment';
        if (!isEditableUserEntry) {
          throw badRequest(`${method}: only user messages can be edited`);
        }
        if ((entry as { branched?: boolean }).branched) {
          throw badRequest(`${method}: cannot edit a branched message`);
        }
        this.deps.kernel.interruptAgentRun(agentId, { discardSteers: true });
        const prevContent = String(
          (entry as { content?: string; caption?: string }).content ??
            (entry as { caption?: string }).caption ??
            '',
        );
        const existingOriginal = (entry as { originalContent?: string }).originalContent;
        const updatedEntry = this.deps.db.updateTranscriptEntry(agentId, {
          ...entry,
          content,
          ...(entry.kind === 'user-attachment' ? { caption: content } : {}),
          editedAtMs: Date.now(),
          ...(existingOriginal === undefined ? { originalContent: prevContent } : {}),
        } as TolerantTranscriptEntry);
        this.deps.kernel.invalidateSentPrefixState(agentId);

        let branchedIds: string[] = [];
        this.deps.bus.publish(
          'transcript',
          { type: 'updated', agentId, activeAgentId: agentId, entry: updatedEntry },
          { ownerUserId: rec.ownerUserId, agentId },
        );
        if (rerun) {
          const editedSeq = typeof updatedEntry.seq === 'number' ? updatedEntry.seq : 0;
          let seq = editedSeq;
          const batchId = (updatedEntry as { batchId?: string }).batchId;
          const clientNonce = (updatedEntry as { clientNonce?: string }).clientNonce;
          if (batchId || clientNonce) {
            const active = this.deps.db.getTranscriptTail(agentId, undefined, 2000).entries.filter(
              (e) => !(e as { branched?: boolean }).branched,
            );
            const pos = active.findIndex((e) => e.id === updatedEntry.id);
            if (pos !== -1) {
              let j = pos;
              while (j + 1 < active.length) {
                const next = active[j + 1]!;
                const nextIsUser =
                  (next.kind === 'message' && (next as { role?: string }).role === 'user') ||
                  next.kind === 'user-attachment';
                const nextBatch = (next as { batchId?: string }).batchId;
                const nextNonce = (next as { clientNonce?: string }).clientNonce;
                const sameBatch =
                  nextIsUser &&
                  ((batchId && nextBatch === batchId) || (clientNonce && nextNonce === clientNonce));
                if (!sameBatch) break;
                j += 1;
              }
              seq = typeof active[j]!.seq === 'number' ? active[j]!.seq! : seq;
            }
          }
          branchedIds = this.deps.db.markBranchedFromSeq(agentId, seq + 1, editedSeq);
          this.deps.db.expirePendingApprovalsForEntries(agentId, branchedIds);
          this.deps.db.updateAgentFields(agentId, { awaitingUserResponse: null });
          if (branchedIds.length > 0) {
            this.deps.bus.publish(
              'transcript',
              { type: 'removed', agentId, entryIds: branchedIds },
              { ownerUserId: rec.ownerUserId, agentId },
            );
          }
          this.deps.kernel.runFollowUpTurn(agentId, auth.user.id, content);
        }
        return { ok: true, agentId, entry: updatedEntry, rerun, branchedIds };
      }

      case 'regenerateMessage': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        const entryId = optStr(args, 'entryId', method);
        const rec = this.deps.auth.assertAgentAccess(auth, agentId);
        this.deps.kernel.interruptAgentRun(agentId, { discardSteers: true });

        const all = this.deps.db.getTranscriptTail(agentId, undefined, 2000).entries.filter(
          (e) => !(e as { branched?: boolean }).branched,
        );

        const isUserTurnEntry = (e: TolerantTranscriptEntry): boolean =>
          (e.kind === 'message' && (e as { role?: string }).role === 'user') ||
          e.kind === 'user-attachment';

        let targetUser: TolerantTranscriptEntry | null = null;
        let targetIdx = -1;
        let cutSeq = 0;
        let regeneratedFromId: string | undefined;

        if (entryId) {
          const idx = all.findIndex((e) => e.id === entryId);
          if (idx === -1) throw notFound(`entry not found: ${entryId}`);
          const target = all[idx]!;
          if (isUserTurnEntry(target)) {
            targetUser = target;
            targetIdx = idx;
          } else {
            regeneratedFromId = target.id;
            for (let i = idx - 1; i >= 0; i--) {
              const cand = all[i]!;
              if (isUserTurnEntry(cand)) {
                targetUser = cand;
                targetIdx = i;
                break;
              }
            }
          }
        } else {
          for (let i = all.length - 1; i >= 0; i--) {
            const cand = all[i]!;
            if (isUserTurnEntry(cand)) {
              targetUser = cand;
              targetIdx = i;
              break;
            }
          }
        }

        if (!targetUser || targetIdx === -1) {
          throw badRequest(`${method}: no user message found to regenerate from`);
        }

        const targetBatchId = (targetUser as { batchId?: string }).batchId;
        const targetClientNonce = (targetUser as { clientNonce?: string }).clientNonce;
        let firstBatchIdx = targetIdx;
        if (targetBatchId || targetClientNonce) {
          while (firstBatchIdx - 1 >= 0) {
            const cand = all[firstBatchIdx - 1]!;
            if (!isUserTurnEntry(cand)) break;
            const candBatchId = (cand as { batchId?: string }).batchId;
            const candClientNonce = (cand as { clientNonce?: string }).clientNonce;
            const sameBatch =
              (targetBatchId && candBatchId === targetBatchId) ||
              (targetClientNonce && candClientNonce === targetClientNonce);
            if (!sameBatch) break;
            firstBatchIdx -= 1;
          }
        }
        let lastBatchIdx = targetIdx;
        if (targetBatchId || targetClientNonce) {
          while (lastBatchIdx + 1 < all.length) {
            const cand = all[lastBatchIdx + 1]!;
            if (!isUserTurnEntry(cand)) break;
            const candBatchId = (cand as { batchId?: string }).batchId;
            const candClientNonce = (cand as { clientNonce?: string }).clientNonce;
            const sameBatch =
              (targetBatchId && candBatchId === targetBatchId) ||
              (targetClientNonce && candClientNonce === targetClientNonce);
            if (!sameBatch) break;
            lastBatchIdx += 1;
          }
        }
        cutSeq = (all[lastBatchIdx]!.seq ?? 0) + 1;

        if (!regeneratedFromId) {
          const nextAssistant = all
            .slice(lastBatchIdx + 1)
            .find((e) => e.kind === 'send-message' || (e.kind === 'message' && (e as { role?: string }).role === 'assistant'));
          regeneratedFromId = nextAssistant?.id ?? (entryId || undefined);
        }

        let promptText = '';
        for (let k = firstBatchIdx; k <= lastBatchIdx; k++) {
          const item = all[k] as { content?: string; caption?: string };
          const text = String(item.content ?? item.caption ?? '').trim();
          if (text) {
            promptText = text;
            if (all[k]!.kind === 'message') break;
          }
        }
        if (!promptText) {
          for (let k = firstBatchIdx; k <= lastBatchIdx; k++) {
            const fallbackAtt = all[k] as {
              caption?: string;
              fileName?: string;
              file_name?: string;
              name?: string;
            };
            const fb = String(
              fallbackAtt.caption ??
                fallbackAtt.fileName ??
                fallbackAtt.file_name ??
                fallbackAtt.name ??
                '',
            ).trim();
            if (fb) {
              promptText = fb;
              break;
            }
          }
        }
        if (!promptText) {
          promptText = '[Attachment]';
        }
        const branchedIds = this.deps.db.markBranchedFromSeq(agentId, cutSeq);
        this.deps.kernel.invalidateSentPrefixState(agentId);
        this.deps.db.expirePendingApprovalsForEntries(agentId, branchedIds);
        this.deps.db.updateAgentFields(agentId, { awaitingUserResponse: null });
        if (branchedIds.length > 0) {
          this.deps.bus.publish(
            'transcript',
            { type: 'removed', agentId, entryIds: branchedIds },
            { ownerUserId: rec.ownerUserId, agentId },
          );
        }
        this.deps.kernel.runFollowUpTurn(agentId, auth.user.id, promptText, {
          regeneratedFromEntryId: regeneratedFromId ?? branchedIds[0],
        });
        return { ok: true, accepted: true, agentId, branchedIds };
      }

      case 'branchConversation': {
        const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
        const toEntryId = str(args, 'toEntryId', method, { min: 1 });
        const src = this.deps.auth.assertAgentAccess(auth, id);
        const target = this.deps.db.getTranscriptEntry(id, toEntryId);
        if (!target || typeof target.seq !== 'number') {
          throw notFound(`entry not found: ${toEntryId}`);
        }
        const rawName = optStr(args, 'name', method)?.trim();
        const name = rawName && rawName.length > 0 ? rawName.slice(0, 120) : `${src.name} (Branch)`;
        const now = Date.now();
        const newId = `bot-${uuid().slice(0, 12)}`;
        const memberIds = src.isGroup ? this.deps.db.getGroupMemberIds(src.id) : [];
        const clonedRec: AgentRecord = {
          id: newId,
          ownerUserId: auth.user.id,
          name,
          title: src.title,
          description: src.description,
          instructions: src.instructions,
          role: src.role,
          avatarPath: null,
          avatarVersion: 1,
          avatarShape: src.avatarShape,
          avatarColor: src.avatarColor,
          avatarStyle: src.avatarStyle,
          isActive: false,
          isRunning: false,
          isComposingMessage: false,
          hasUnread: false,
          unreadCount: 0,
          lastViewedAtMs: now,
          lastActivityAtMs: now,
          awaitingUserResponse: null,
          activeProgress: null,
          notificationsEnabled: src.notificationsEnabled,
          notifyOnUpdatesEnabled: src.notifyOnUpdatesEnabled,
          isHiddenFromSidebar: false,
          origin: 'user',
          isGroup: src.isGroup,
          voice: { ...src.voice },
          createdAtMs: now,
          updatedAtMs: now,
        };
        this.deps.db.insertAgent(clonedRec, memberIds);

        const srcRows = this.deps.db.db
          .prepare(
            'SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND seq <= ? ORDER BY seq ASC',
          )
          .all(id, target.seq) as { payload_json: string }[];
        const branchedFrom = { agentId: id, entryId: toEntryId };
        const copiedEntries: TolerantTranscriptEntry[] = [];
        for (const r of srcRows) {
          const parsed = JSON.parse(r.payload_json) as Record<string, unknown>;
          const copied = this.deps.db.appendTranscriptEntry(newId, {
            ...parsed,
            id: `${String(parsed.id ?? uuid())}-br`,
            seq: undefined,
            branchedFrom,
          } as unknown as TolerantTranscriptEntry);
          copiedEntries.push(copied);
        }
        const finalRec = this.deps.db.recomputeLastActivityAt(newId) ?? this.deps.db.getAgentRecord(newId)!;
        const summary = this.deps.db.toAgentSummary(finalRec, slim);
        this.deps.bus.publish(
          'agent-upserted',
          { activeAgentId: newId, agent: summary },
          { ownerUserId: auth.user.id, agentId: newId },
        );
        return { ok: true, agent: summary, transcript: copiedEntries, branchedFrom };
      }

      case 'sendDraft':
      case 'discardDraft': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        this.deps.db.setJsonScope(`draft:${auth.user.id}:${agentId}`, {
          agentId,
          text: '',
          replyTo: null,
          updatedAtMs: Date.now(),
        });
        return null;
      }

      case 'setDraft': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const text = optStr(args, 'text', method) ?? '';
        if (Buffer.byteLength(text, 'utf8') > 64 * 1024) {
          throw badRequest(`${method}: draft text exceeds 64 KB`);
        }
        let replyTo: string | null = null;
        if (args.replyTo !== undefined && args.replyTo !== null) {
          if (typeof args.replyTo !== 'string') {
            throw badRequest(`${method}: replyTo must be a string or null`);
          }
          const trimmed = args.replyTo.trim();
          replyTo = trimmed ? trimmed.slice(0, 256) : null;
        }
        const draft = { agentId, text, replyTo, updatedAtMs: Date.now() };
        this.deps.db.setJsonScope(`draft:${auth.user.id}:${agentId}`, draft);
        return { ok: true, draft };
      }

      case 'getDraft': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const draft = this.deps.db.getJsonScope<{ text?: string; replyTo?: string | null; updatedAtMs?: number }>(
          `draft:${auth.user.id}:${agentId}`,
          { text: '', replyTo: null, updatedAtMs: 0 },
        );
        return {
          ok: true,
          agentId,
          text: draft.text ?? '',
          replyTo: draft.replyTo ?? null,
          updatedAtMs: draft.updatedAtMs ?? 0,
        };
      }

      case 'setAgentInstructions': {
        const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const instructions = optStr(args, 'instructions', method) ?? '';
        const updated = this.deps.db.updateAgentFields(id, { instructions })!;
        return { ok: true, agent: this.deps.db.toAgentSummary(updated, slim) };
      }

      case 'reactToMessage': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        const entryId = optStr(args, 'entryId', method) ?? str(args, 'messageId', method, { min: 1 });
        const emoji = optStr(args, 'emoji', method) ?? str(args, 'reaction', method, { min: 1, max: 32 });
        if (emoji.length < 1 || emoji.length > 32) throw badRequest(`${method}: args.emoji: invalid`);
        const action = optStr(args, 'action', method) ?? 'toggle';
        if (!['toggle', 'add', 'remove'].includes(action)) {
          throw badRequest(`${method}: args.action: must be toggle|add|remove`);
        }
        const rec = this.deps.auth.assertAgentAccess(auth, agentId);
        const entry = this.deps.db.getTranscriptEntry(agentId, entryId);
        if (!entry) throw notFound(`entry not found: ${entryId}`);
        const reactions: Record<string, string[]> = {};
        const prev = (entry as { reactions?: unknown }).reactions;
        if (prev && typeof prev === 'object') {
          for (const [k, v] of Object.entries(prev as Record<string, unknown>)) {
            if (Array.isArray(v)) reactions[k] = [...new Set(v.filter((x): x is string => typeof x === 'string'))];
          }
        }
        const users = reactions[emoji] ?? [];
        const has = users.includes(auth.user.id);
        const reacted = action === 'toggle' ? !has : action === 'add';
        const next = users.filter((u) => u !== auth.user.id);
        if (reacted) next.push(auth.user.id);
        if (next.length > 0) reactions[emoji] = next;
        else delete reactions[emoji];
        const updated = this.deps.db.updateTranscriptEntry(agentId, { ...entry, reactions } as TolerantTranscriptEntry);
        this.deps.bus.publish(
          'transcript',
          { type: 'updated', agentId, activeAgentId: agentId, entry: updated },
          { ownerUserId: rec.ownerUserId, agentId },
        );
        return {
          ok: true,
          agentId,
          entryId,
          emoji,
          reacted,
          reactions: (updated as { reactions?: Record<string, string[]> }).reactions ?? {},
        };
      }

      case 'voteFeedback': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        const entryId = optStr(args, 'entryId', method) ?? str(args, 'messageId', method, { min: 1 });
        const vote = args.vote;
        if (vote !== null && vote !== 'up' && vote !== 'down') {
          throw badRequest(`${method}: args.vote: must be 'up'|'down'|null`);
        }
        const rec = this.deps.auth.assertAgentAccess(auth, agentId);
        const entry = this.deps.db.getTranscriptEntry(agentId, entryId);
        if (!entry) throw notFound(`entry not found: ${entryId}`);
        const current = (entry as { feedback?: 'up' | 'down' | null }).feedback ?? null;
        const nextVote: 'up' | 'down' | null = vote === current ? null : vote;
        const updated = this.deps.db.updateTranscriptEntry(agentId, { ...entry, feedback: nextVote } as TolerantTranscriptEntry);
        this.deps.bus.publish(
          'transcript',
          { type: 'updated', agentId, activeAgentId: agentId, entry: updated },
          { ownerUserId: rec.ownerUserId, agentId },
        );
        return { ok: true, agentId, entryId, vote: nextVote };
      }

      /* ---------------------- Cards: Approvals & Forms ---------------------- */
      case 'resolveAutoReviewApproval': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const entryId = str(args, 'entryId', method, { min: 1 });
        const rawVal =
          typeof args.decision === 'string' && args.decision.trim()
            ? args.decision.trim()
            : typeof args.resolution === 'string' && args.resolution.trim()
              ? args.resolution.trim()
              : '';
        const decision =
          rawVal === 'approved' || rawVal === 'allowed' || rawVal === 'allow-once' || rawVal === 'allow'
            ? 'allow'
            : rawVal === 'denied' || rawVal === 'skipped' || rawVal === 'never' || rawVal === 'deny'
              ? 'deny'
              : rawVal === 'always' || rawVal === 'always_this_bot' || rawVal === 'always_all_team_bots'
                ? 'always'
                : '';
        if (!decision) {
          throw badRequest(`${method}: args.decision: must be allow|deny|always`);
        }
        await this.deps.kernel.resolveApproval({ agentId, entryId, decision });
        return null;
      }

      case 'resolveLocalToolPermission':
      case 'resolveConnectorGrant':
      case 'resolveVirtualCardApproval':
      case 'resolveCredentialRequest': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const entryId = str(args, 'entryId', method, { min: 1 });
        const rawVal =
          typeof args.decision === 'string' && args.decision.trim()
            ? args.decision.trim()
            : typeof args.resolution === 'string' && args.resolution.trim()
              ? args.resolution.trim()
              : '';
        const decision =
          rawVal === 'allow-once' || rawVal === 'approved' || rawVal === 'allowed'
            ? 'allow-once'
            : rawVal === 'allow'
              ? 'allow'
              : rawVal === 'denied' || rawVal === 'skipped' || rawVal === 'never' || rawVal === 'deny'
                ? 'deny'
                : rawVal === 'always' || rawVal === 'always_this_bot' || rawVal === 'always_all_team_bots'
                  ? 'always'
                  : '';
        if (!decision) {
          throw badRequest(`${method}: args.decision: must be allow-once|deny|always`);
        }
        await this.deps.kernel.resolveApproval({
          agentId,
          entryId,
          decision,
        });
        return null;
      }

      case 'resolveApproval': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const entryId = str(args, 'entryId', method, { min: 1 });
        const decision = str(args, 'decision', method, { min: 1 });
        if (!['allow', 'allow-once', 'deny', 'always'].includes(decision)) {
          throw badRequest(`${method}: args.decision: must be allow|allow-once|deny|always`);
        }
        await this.deps.kernel.resolveApproval({
          agentId,
          entryId,
          decision: decision as 'allow' | 'allow-once' | 'deny' | 'always',
        });
        return null;
      }

      case 'submitUserForm':
      case 'submitForm': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const entryId = str(args, 'entryId', method, { min: 1 });
        const values =
          args.values && typeof args.values === 'object' && !Array.isArray(args.values)
            ? (args.values as Record<string, unknown>)
            : {};
        this.deps.kernel.submitUserForm(agentId, entryId, values);
        return null;
      }

      case 'dismissUserForm': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const entryId = str(args, 'entryId', method, { min: 1 });
        this.deps.kernel.dismissUserForm(agentId, entryId);
        return null;
      }

      case 'respondToWidget': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const entryId = str(args, 'entryId', method, { min: 1 });
        this.deps.kernel.respondToWidget(agentId, entryId, args.value ?? null);
        return null;
      }

      case 'dismissWidget': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const entryId = str(args, 'entryId', method, { min: 1 });
        this.deps.kernel.dismissWidget(agentId, entryId);
        return null;
      }

      case 'getPendingForms':
      case 'getPendingWidgets': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const targetKind = method === 'getPendingForms' ? 'user-form' : 'widget';
        const tail = this.deps.db.getTranscriptTail(agentId, undefined, 200).entries;
        const pending = tail.filter((e) => {
          if (e.kind !== 'send-message') return false;
          const sm = e as {
            message?: { type?: string };
            formResolution?: unknown;
            respondedValue?: unknown;
            widgetDismissed?: boolean;
          };
          return (
            sm.message?.type === targetKind &&
            sm.formResolution == null &&
            sm.respondedValue == null &&
            !sm.widgetDismissed
          );
        });
        return { ok: true, items: pending };
      }

      case 'submitSecret':
      case 'storeSecret': {
        const agentId = optStr(args, 'agentId', method);
        if (agentId) this.deps.auth.assertAgentAccess(auth, agentId);
        const entryId = optStr(args, 'entryId', method);
        const value = str(args, 'value', method);
        const secretName = optStr(args, 'name', method) ?? (entryId ? `credential-${entryId.slice(0, 8)}` : 'credential');
        upsertVaultSecret(this.deps.db, {
          userId: auth.user.id,
          name: secretName,
          value,
          scope: agentId ? 'agent' : 'global',
          agentId: agentId ?? null,
          envVarName: optStr(args, 'envVarName', method) ?? null,
        });
        if (agentId && entryId) {
          const entry = this.deps.db.getTranscriptEntry(agentId, entryId);
          if (!entry || entry.kind !== 'send-message') throw notFound(`entry not found: ${entryId}`);
          const updated = this.deps.db.updateTranscriptEntry(agentId, {
            ...entry,
            credentialResolution: { status: 'submitted', hasValue: value.length > 0, submittedAtMs: Date.now() },
          });
          this.deps.bus.publish('transcript', { type: 'updated', agentId, entry: updated }, { ownerUserId: auth.user.id, agentId });
        }
        return null;
      }

      /* --------------------------- Attachments --------------------------- */
      case 'uploadAttachmentChunk': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const uploadId = str(args, 'uploadId', method, { min: 1 });
        const filename = str(args, 'filename', method, { min: 1 });
        const offset = optNum(args, 'offset', method);
        const totalSize = optNum(args, 'totalSize', method);
        const bytesBase64 = str(args, 'bytesBase64', method);
        if (offset === undefined) throw badRequest(`${method}: args.offset: must be number`);
        if (totalSize === undefined) throw badRequest(`${method}: args.totalSize: must be number`);
        return this.deps.attachments.uploadChunk({
          agentId,
          userId: auth.user.id,
          uploadId,
          filename,
          offset,
          totalSize,
          bytesBase64,
        });
      }

      case 'uploadAttachment': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const filename = str(args, 'filename', method, { min: 1 });
        const bytesBase64 = str(args, 'bytesBase64', method);
        return this.deps.attachments.uploadSingle(agentId, auth.user.id, filename, bytesBase64);
      }

      case 'readAttachmentChunk': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const filePath = str(args, 'path', method, { min: 1 });
        const offset = optNum(args, 'offset', method) ?? 0;
        const length = optNum(args, 'length', method) ?? 65536;
        return this.deps.attachments.readChunk(agentId, filePath, offset, length);
      }

      case 'readAttachmentImage': {
        const filePath = str(args, 'path', method, { min: 1 });
        const cleaned = filePath.startsWith('file://') ? filePath.slice(7) : filePath;
        const explicitAgentId = optStr(args, 'agentId', method);
        const absCleaned = path.isAbsolute(cleaned)
          ? path.resolve(cleaned)
          : path.resolve(this.deps.db.agentsDir, cleaned);
        const realAgentsDir = fs.existsSync(this.deps.db.agentsDir)
          ? fs.realpathSync(this.deps.db.agentsDir)
          : path.resolve(this.deps.db.agentsDir);
        const relLogical = path.relative(this.deps.db.agentsDir, absCleaned);
        const relReal = path.relative(realAgentsDir, absCleaned);
        const pickedRel =
          relLogical && !relLogical.startsWith('..') && !path.isAbsolute(relLogical)
            ? relLogical
            : relReal && !relReal.startsWith('..') && !path.isAbsolute(relReal)
              ? relReal
              : '';
        const inferredAgentId = explicitAgentId ?? (pickedRel ? pickedRel.split(path.sep)[0] : undefined);
        if (!inferredAgentId) {
          throw forbidden('readAttachmentImage: cannot infer target agent');
        }
        this.deps.auth.assertAgentAccess(auth, inferredAgentId);
        const targetPath =
          !explicitAgentId && !path.isAbsolute(cleaned) && !filePath.startsWith('file://')
            ? absCleaned
            : filePath;
        return this.deps.attachments.readImageDataUrl(targetPath, false, inferredAgentId);
      }

      case 'readAttachmentText': {
        const agentId = str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const filePath = str(args, 'path', method, { min: 1 });
        const maxBytes = optNum(args, 'maxBytes', method) ?? 256 * 1024;
        return this.deps.attachments.readText(agentId, filePath, maxBytes);
      }

      /* ---------------------- Host Settings & Status ---------------------- */
      case 'getHostSettings': {
        return this.deps.db.getHostSettings(auth.user.id);
      }

      case 'setHostSettings': {
        const { settings, fields, userScopedOnly } = this.deps.db.setHostSettings(auth.user.id, auth.user.role, args);
        if (fields.length > 0) {
          this.deps.bus.publish(
            'host-settings',
            { fields },
            { ownerUserId: userScopedOnly ? auth.user.id : auth.user.role === 'admin' ? undefined : auth.user.id },
          );
        }
        return settings;
      }

      case 'getHostStatus':
      case 'getHostCapabilities': {
        const agents = this.deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
        return {
          hostVersion: HOST_VERSION,
          latestHostVersion: HOST_VERSION,
          hostUpdateAvailable: false,
          isBusy: agents.some((a) => a.isRunning),
          capabilities: HOST_CAPABILITIES,
        };
      }

      case 'setWindowFocused': {
        return null;
      }

      case 'getTrays': {
        return this.deps.db.listTrays(auth.user.id);
      }

      case 'dismissTray': {
        const id = optStr(args, 'id', method) ?? str(args, 'trayId', method, { min: 1 });
        this.deps.db.dismissTray(auth.user.id, id);
        this.deps.bus.publish('tray', { trays: this.deps.db.listTrays(auth.user.id) }, { ownerUserId: auth.user.id });
        return null;
      }

      case 'clearTrays': {
        this.deps.db.clearTrays(auth.user.id);
        this.deps.bus.publish('tray', { trays: [] }, { ownerUserId: auth.user.id });
        return null;
      }

      case 'getAsyncTasks': {
        const id = optStr(args, 'id', method);
        if (id) this.deps.auth.assertAgentAccess(auth, id);
        return [];
      }

      /* ---------------------- Forever Box ---------------------- */
      case 'getForeverBoxStatus': {
        const id = optStr(args, 'id', method) ?? optStr(args, 'agentId', method);
        if (!id) throw badRequest(`${method}: args.id: must be string`);
        this.deps.auth.assertAgentAccess(auth, id);
        return this.deps.boxManager.getStatus(id, { userId: auth.user.id, deviceId: auth.device?.id });
      }

      case 'ensureForeverBox': {
        const id = optStr(args, 'id', method) ?? optStr(args, 'agentId', method);
        if (!id) throw badRequest(`${method}: args.id: must be string`);
        this.deps.auth.assertAgentAccess(auth, id);
        const st = await this.deps.boxManager.ensureBox(id, { userId: auth.user.id, deviceId: auth.device?.id });
        this.deps.bus.publish('forever-box', st, { ownerUserId: auth.user.id, agentId: id });
        return st;
      }

      case 'handBackForeverBox': {
        const id = optStr(args, 'id', method) ?? optStr(args, 'agentId', method);
        if (!id) throw badRequest(`${method}: args.id: must be string`);
        this.deps.auth.assertAgentAccess(auth, id);
        this.deps.boxManager.setHandoff(id, null);
        this.deps.boxManager.setScreenSeat(id, 'agent');
        this.deps.db.updateAgentFields(id, { awaitingUserResponse: null });
        this.deps.bus.publish('forever-box', { agentId: id, handoff: null, screenSeat: 'agent' }, { ownerUserId: auth.user.id, agentId: id });
        const resumeMessage = optStr(args, 'message', method);
        if (resumeMessage && resumeMessage.trim()) {
          this.deps.kernel.sendPrompt({
            agentId: id,
            userId: auth.user.id,
            clientNonce: uuid(),
            prompt: resumeMessage.trim(),
            recordHabit: false,
          });
        }
        return { ok: true, agentId: id, screenSeat: 'agent' };
      }

      case 'setScreenSeat': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const rawSeat = optStr(args, 'seat', method) ?? optStr(args, 'mode', method) ?? 'agent';
        const seat = rawSeat === 'user' || rawSeat === 'shared' ? rawSeat : 'agent';
        this.deps.boxManager.setScreenSeat(id, seat);
        this.deps.bus.publish('forever-box', { agentId: id, screenSeat: seat }, { ownerUserId: auth.user.id, agentId: id });
        return { ok: true, agentId: id, screenSeat: seat };
      }

      case 'getScreenSeat': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        return { ok: true, agentId: id, screenSeat: this.deps.boxManager.getScreenSeat(id) };
      }

      case 'startTeachRecording': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        if (!this.deps.teach) throw notFound('teach recording service unavailable');
        return this.deps.teach.startRecording(id, auth.user.id, { title: optStr(args, 'title', method) });
      }

      case 'recordTeachEvent': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        if (!this.deps.teach) throw notFound('teach recording service unavailable');
        const kindRaw = optStr(args, 'kind', method) ?? 'note';
        const kind = (['click', 'double_click', 'type', 'key', 'scroll', 'navigate', 'note'].includes(kindRaw)
          ? kindRaw
          : 'note') as 'click' | 'double_click' | 'type' | 'key' | 'scroll' | 'navigate' | 'note';
        return {
          ok: true,
          event: this.deps.teach.recordEvent(id, {
            kind,
            x: optNum(args, 'x', method),
            y: optNum(args, 'y', method),
            text: optStr(args, 'text', method),
            key: optStr(args, 'key', method),
            url: optStr(args, 'url', method),
            selector: optStr(args, 'selector', method),
            label: optStr(args, 'label', method),
          }),
        };
      }

      case 'recordTeachFrame': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        if (!this.deps.teach) throw notFound('teach recording service unavailable');
        const imageBase64 = optStr(args, 'imageBase64', method) ?? optStr(args, 'image', method);
        if (!imageBase64) throw badRequest('imageBase64 is required');
        return this.deps.teach.recordFrame(id, {
          imageBase64,
          mimeType: optStr(args, 'mimeType', method),
          trigger: optStr(args, 'trigger', method) as TeachFrameTrigger | undefined,
          note: optStr(args, 'note', method),
          cursor: args.cursor && typeof args.cursor === 'object' ? (args.cursor as TeachCursorMeta) : undefined,
          annotations: Array.isArray(args.annotations)
            ? (args.annotations as TeachAnnotationStroke[])
            : undefined,
          caption: optStr(args, 'caption', method),
          capturedAtMs: optNum(args, 'capturedAtMs', method),
        });
      }

      case 'recordTeachNarration': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        if (!this.deps.teach) throw notFound('teach recording service unavailable');
        let text = optStr(args, 'text', method)?.trim() ?? '';
        const audioBase64 = optStr(args, 'audioBase64', method);
        if (!text && audioBase64) {
          const cleanB64 = audioBase64.replace(/^data:[^;]+;base64,/i, '').trim();
          const buf = Buffer.from(cleanB64, 'base64');
          if (buf.length > 0) {
            const stt = await transcribeAudio(this.deps.db.dataDir, {
              audio: buf,
              mimeType: optStr(args, 'mimeType', method) ?? 'audio/webm',
              filename: 'teach-narration.webm',
              language: optStr(args, 'language', method),
            });
            text = stt?.text?.trim() ?? '';
          }
        }
        const segment = this.deps.teach.recordNarration(id, {
          text,
          timestampMs: optNum(args, 'timestampMs', method),
        });
        return { ok: true, text, segment };
      }

      case 'cancelTeachRecording': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        if (!this.deps.teach) throw notFound('teach recording service unavailable');
        return this.deps.teach.cancelRecording(id, auth.user.id);
      }

      case 'stopTeachRecording': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        if (!this.deps.teach) throw notFound('teach recording service unavailable');
        const shouldSynthesize = optBool(args, 'synthesize', method) === true;
        if (shouldSynthesize) {
          return await this.deps.teach.synthesizeMultimodalSkill(
            id,
            auth.user.id,
            (input) => this.deps.kernel.synthesizeTeachSkill(id, auth.user.id, input),
            { saveSkill: optBool(args, 'saveSkill', method) === true },
          );
        }
        return this.deps.teach.stopRecording(id, auth.user.id, {
          saveSkill: optBool(args, 'saveSkill', method),
        });
      }

      case 'confirmTeachSkillDraft': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        if (!this.deps.teach) throw notFound('teach recording service unavailable');
        return this.deps.teach.confirmSkillDraft(id, auth.user.id, {
          title: optStr(args, 'title', method),
          description: optStr(args, 'description', method),
          content: optStr(args, 'content', method),
        });
      }

      case 'discardTeachSkillDraft': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        if (!this.deps.teach) throw notFound('teach recording service unavailable');
        return this.deps.teach.discardSkillDraft(id, auth.user.id);
      }

      case 'getTeachRecordingStatus': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        if (!this.deps.teach) throw notFound('teach recording service unavailable');
        return this.deps.teach.getStatus(id);
      }

      case 'getBoxRuntimeInfo': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const st = await this.deps.boxManager.getStatus(id);
        return {
          ok: true,
          agentId: id,
          state: st.state,
          screenSeat: this.deps.boxManager.getScreenSeat(id),
          hostVersion: st.hostVersion,
          windows: st.windows,
        };
      }

      case 'listBoxWindows': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const client = await this.deps.boxManager.ensureClientForAgent(id, auth.user.id);
        if (client) {
          try {
            const winRes = await client.listWindows();
            if (Array.isArray(winRes.windows)) {
              return { ok: true, agentId: id, windows: winRes.windows };
            }
          } catch {
            // fall through to status summary
          }
        }
        const st = await this.deps.boxManager.getStatus(id);
        return { ok: true, agentId: id, windows: st.windows };
      }

      case 'focusBoxWindow': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const windowId = optStr(args, 'windowId', method) ?? String(optNum(args, 'windowIndex', method) ?? 1);
        const client = await this.deps.boxManager.ensureClientForAgent(id, auth.user.id);
        let focused = false;
        if (client) {
          try {
            const res = await client.focusWindow(windowId);
            focused = res.ok !== false;
          } catch {
            focused = false;
          }
        }
        return { ok: true, agentId: id, focusedWindowId: windowId, focused };
      }

      case 'resizeBoxViewport': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const width = Math.max(320, Math.min(3840, optNum(args, 'width', method) ?? 1280));
        const height = Math.max(240, Math.min(2160, optNum(args, 'height', method) ?? 800));
        const client = await this.deps.boxManager.ensureClientForAgent(id, auth.user.id);
        let applied = false;
        if (client) {
          try {
            const info = await client.screenInfo();
            const disp = typeof info?.display === 'string' && info.display.trim() ? info.display.trim() : ':1';
            const execRes = await client.exec({
              cmd: ['sh', '-c', `xrandr --fb ${width}x${height} >/dev/null 2>&1 || true`],
              env: { DISPLAY: disp },
            });
            applied = execRes.exitCode === 0;
          } catch {
            applied = false;
          }
        }
        return { ok: true, agentId: id, width, height, applied };
      }

      case 'resetForeverBox': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        this.deps.boxManager.setHandoff(id, null);
        this.deps.boxManager.setScreenSeat(id, 'agent');
        const st = await this.deps.boxManager.ensureBox(id);
        return { ok: true, status: st };
      }

      /* ---------------------- Automations & Skills ---------------------- */
      case 'getAgentAutomations': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        return this.deps.scheduler.listForAgent(id);
      }

      case 'listAllAutomations': {
        return this.deps.scheduler.listAll(auth.user.id);
      }

      case 'createAgentAutomation': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const hasNested = Boolean(args.automation && typeof args.automation === 'object' && !Array.isArray(args.automation));
        const auto = hasNested ? (args.automation as Args) : args;
        const scope = hasNested ? `${method}.automation` : method;
        const rawSchedule = auto.schedule && typeof auto.schedule === 'object' && !Array.isArray(auto.schedule)
          ? (auto.schedule as Args)
          : undefined;
        const rawTrigger =
          optStr(auto, 'triggerType', scope) ??
          (rawSchedule ? optStr(rawSchedule, 'kind', `${scope}.schedule`) : undefined);
        if (rawTrigger !== undefined && rawTrigger !== 'cron' && rawTrigger !== 'webhook' && rawTrigger !== 'event' && rawTrigger !== 'manual') {
          throw badRequest(`${scope}.triggerType: must be cron|webhook|event|manual`);
        }
        const triggerType = (rawTrigger ?? 'cron') as 'cron' | 'webhook' | 'event' | 'manual';
        const name = str(auto, 'name', scope, { min: 1 });
        const timeZone = optStr(auto, 'timeZone', scope) ?? (rawSchedule ? optStr(rawSchedule, 'timeZone', `${scope}.schedule`) : undefined);
        const cron =
          triggerType !== 'cron'
            ? ''
            : (optStr(auto, 'cron', scope) ??
                (rawSchedule ? optStr(rawSchedule, 'cron', `${scope}.schedule`) : undefined) ??
                '').trim();
        if (triggerType === 'cron' && (!cron || !isValidCron(cron))) {
          throw badRequest(`${method}: invalid cron expression`);
        }
        const prompt = str(auto, 'prompt', scope, { min: 1 });
        const enabled = optBool(auto, 'enabled', scope);
        return this.deps.scheduler.createAutomation(id, {
          name,
          triggerType,
          cron,
          timeZone,
          ...(auto.scheduleMeta && typeof auto.scheduleMeta === 'object' && !Array.isArray(auto.scheduleMeta)
            ? { scheduleMeta: auto.scheduleMeta as Record<string, unknown> }
            : {}),
          triggerPresentation: optStr(auto, 'triggerPresentation', scope),
          triggerDescription: optStr(auto, 'triggerDescription', scope),
          ...(auto.eventTrigger && typeof auto.eventTrigger === 'object' && !Array.isArray(auto.eventTrigger)
            ? { eventTrigger: auto.eventTrigger as Record<string, unknown> }
            : {}),
          deliveryTarget: optStr(auto, 'deliveryTarget', scope),
          prompt,
          enabled,
        });
      }

      case 'updateAgentAutomation': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const hasNested = Boolean(args.automation && typeof args.automation === 'object' && !Array.isArray(args.automation));
        const auto = hasNested ? (args.automation as Args) : args;
        const scope = hasNested ? `${method}.automation` : method;
        const automationId = hasNested
          ? (optStr(auto, 'id', scope) ?? optStr(args, 'automationId', method))
          : optStr(args, 'automationId', method);
        if (!automationId) throw badRequest(`${method}: missing automation id`);
        const rawSchedule = auto.schedule && typeof auto.schedule === 'object' && !Array.isArray(auto.schedule)
          ? (auto.schedule as Args)
          : undefined;
        const rawTrigger =
          optStr(auto, 'triggerType', scope) ??
          (rawSchedule ? optStr(rawSchedule, 'kind', `${scope}.schedule`) : undefined);
        if (rawTrigger !== undefined && rawTrigger !== 'cron' && rawTrigger !== 'webhook' && rawTrigger !== 'event' && rawTrigger !== 'manual') {
          throw badRequest(`${scope}.triggerType: must be cron|webhook|event|manual`);
        }
        const triggerType = rawTrigger as 'cron' | 'webhook' | 'event' | 'manual' | undefined;
        const timeZone = optStr(auto, 'timeZone', scope) ?? (rawSchedule ? optStr(rawSchedule, 'timeZone', `${scope}.schedule`) : undefined);
        const cron =
          optStr(auto, 'cron', scope) ??
          (rawSchedule ? optStr(rawSchedule, 'cron', `${scope}.schedule`) : undefined);
        if ((triggerType === undefined || triggerType === 'cron') && cron !== undefined && cron.trim().length > 0 && !isValidCron(cron)) {
          throw badRequest(`${method}: invalid cron expression`);
        }
        const updated = this.deps.scheduler.updateAutomation(id, automationId, {
          name: optStr(auto, 'name', scope),
          triggerType,
          cron,
          timeZone,
          ...(auto.scheduleMeta && typeof auto.scheduleMeta === 'object' && !Array.isArray(auto.scheduleMeta)
            ? { scheduleMeta: auto.scheduleMeta as Record<string, unknown> }
            : {}),
          triggerPresentation: optStr(auto, 'triggerPresentation', scope),
          triggerDescription: optStr(auto, 'triggerDescription', scope),
          ...(auto.eventTrigger && typeof auto.eventTrigger === 'object' && !Array.isArray(auto.eventTrigger)
            ? { eventTrigger: auto.eventTrigger as Record<string, unknown> }
            : {}),
          deliveryTarget: optStr(auto, 'deliveryTarget', scope),
          prompt: optStr(auto, 'prompt', scope),
          enabled: optBool(auto, 'enabled', scope),
        });
        if (!updated) throw notFound(`automation not found: ${automationId}`);
        return updated;
      }

      case 'deleteAgentAutomation': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const automationId = str(args, 'automationId', method, { min: 1 });
        this.deps.scheduler.deleteAutomation(id, automationId);
        return null;
      }

      case 'setAgentAutomationEnabled': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const automationId = str(args, 'automationId', method, { min: 1 });
        const enabled = optBool(args, 'enabled', method);
        if (enabled === undefined) throw badRequest(`${method}: args.enabled: must be boolean`);
        this.deps.scheduler.updateAutomation(id, automationId, { enabled });
        return null;
      }

      case 'runAgentAutomationNow':
      case 'runAutomationWebhook': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const automationId = str(args, 'automationId', method, { min: 1 });
        const triggerLabel = optStr(args, 'triggerLabel', method);
        const ok = await this.deps.scheduler.triggerNow(id, automationId, undefined, triggerLabel);
        if (!ok) throw notFound(`automation not found: ${automationId}`);
        return null;
      }

      case 'getAutomationWebhookCredential': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const automationId = str(args, 'automationId', method, { min: 1 });
        const cred = this.deps.scheduler.getWebhookCredential(id, automationId);
        if (!cred) throw notFound(`webhook not found for automation: ${automationId}`);
        return cred;
      }

      case 'rotateAutomationWebhookSecret': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const automationId = str(args, 'automationId', method, { min: 1 });
        const cred = this.deps.scheduler.rotateWebhookSecret(id, automationId);
        if (!cred) throw notFound(`webhook not found for automation: ${automationId}`);
        return cred;
      }

      case 'getAgentWorkflows': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const rows =
          auth.user.role === 'admin'
            ? (this.deps.db.db
                .prepare('SELECT id, name, published_by_user_id FROM skills WHERE agent_id = ? OR agent_id IS NULL')
                .all(id) as Record<string, unknown>[])
            : (this.deps.db.db
                .prepare(
                  'SELECT id, name, published_by_user_id FROM skills WHERE agent_id = ? OR (agent_id IS NULL AND (published = 1 OR published_by_user_id = ?))',
                )
                .all(id, auth.user.id) as Record<string, unknown>[]);
        return rows.map((r) => ({
          id: String(r.id),
          name: String(r.name),
          publishedByCurrentUser: r.published_by_user_id === auth.user.id,
        }));
      }

      case 'createAgentWorkflow': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const name = optStr(args, 'name', method) ?? 'Workflow';
        const content = optStr(args, 'content', method) ?? '';
        const wfId = uuid();
        const now = Date.now();
        this.deps.db.db
          .prepare(
            'INSERT INTO skills (id, agent_id, name, description, content, published_by_user_id, published, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
          )
          .run(wfId, id, name, '', content, auth.user.id, now, now);
        this.deps.bus.publish('workflows', { agentId: id }, { ownerUserId: auth.user.id, agentId: id });
        return { id: wfId, name, publishedByCurrentUser: true };
      }

      case 'updateAgentWorkflow': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const wfId = optStr(args, 'workflowId', method) ?? str(args, 'wfId', method, { min: 1 });
        const cur = this.deps.db.db.prepare('SELECT id, agent_id, name, description, content FROM skills WHERE id = ?').get(wfId) as
          | Record<string, unknown>
          | undefined;
        if (!cur) throw notFound(`workflow not found: ${wfId}`);
        if (cur.agent_id) {
          if (String(cur.agent_id) !== id) {
            this.deps.auth.assertAgentAccess(auth, String(cur.agent_id));
          }
        } else if (auth.user.role !== 'admin') {
          throw forbidden('admin role required to update global workflow');
        }
        const name = optStr(args, 'name', method) ?? String(cur.name);
        const content = optStr(args, 'content', method) ?? String(cur.content ?? '');
        const description = optStr(args, 'description', method) ?? String(cur.description ?? '');
        this.deps.db.db
          .prepare('UPDATE skills SET name = ?, description = ?, content = ?, updated_at_ms = ? WHERE id = ?')
          .run(name, description, content, Date.now(), wfId);
        this.deps.bus.publish('workflows', { agentId: id }, { ownerUserId: auth.user.id, agentId: id });
        return { ok: true, id: wfId, name, description };
      }

      case 'deleteAgentWorkflow': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const wfId = optStr(args, 'workflowId', method) ?? str(args, 'wfId', method, { min: 1 });
        const cur = this.deps.db.db.prepare('SELECT id, agent_id FROM skills WHERE id = ?').get(wfId) as
          | { id: string; agent_id: string | null }
          | undefined;
        if (!cur) throw notFound(`workflow not found: ${wfId}`);
        if (cur.agent_id) {
          if (cur.agent_id !== id) {
            this.deps.auth.assertAgentAccess(auth, cur.agent_id);
          }
        } else if (auth.user.role !== 'admin') {
          throw forbidden('admin role required to delete global workflow');
        }
        this.deps.db.db.prepare('DELETE FROM skills WHERE id = ?').run(wfId);
        this.deps.bus.publish('workflows', { agentId: id }, { ownerUserId: auth.user.id, agentId: id });
        return { ok: true, id: wfId };
      }

      case 'runAgentWorkflow': {
        const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const wfId = optStr(args, 'workflowId', method) ?? str(args, 'wfId', method, { min: 1 });
        const wf = this.deps.db.db.prepare('SELECT id, agent_id, name, content, published FROM skills WHERE id = ?').get(wfId) as
          | { id: string; agent_id: string | null; name: string; content: string; published: number }
          | undefined;
        if (!wf) throw notFound(`workflow not found: ${wfId}`);
        if (wf.agent_id && wf.agent_id !== id && !wf.published) {
          this.deps.auth.assertAgentAccess(auth, wf.agent_id);
        } else if (!wf.agent_id && !wf.published && auth.user.role !== 'admin') {
          throw forbidden('access denied to unpublished global workflow');
        }
        const inputText = optStr(args, 'input', method) ?? '';
        const prompt = `Execute workflow "${wf.name}":\n\n${wf.content}${inputText ? `\n\nInput:\n${inputText}` : ''}`;
        return this.deps.kernel.sendPrompt({
          agentId: id,
          userId: auth.user.id,
          clientNonce: uuid(),
          prompt,
          recordHabit: false,
        });
      }

      case 'SetRokBotMcpToolPermissions': {
        const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method) ?? 'main';
        this.deps.auth.assertAgentAccess(auth, agentId);
        const permissions = this.deps.connectors.setBotToolPermissions(
          agentId,
          args as Parameters<ConnectorsManager['setBotToolPermissions']>[1],
        );
        return { ok: true, permissions };
      }

      case 'GetRokBotMcpToolPermissions': {
        const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method) ?? 'main';
        this.deps.auth.assertAgentAccess(auth, agentId);
        const permissions = this.deps.connectors.getBotToolPermissions(agentId);
        return { ok: true, permissions };
      }

      case 'getAgentTodos': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        const rows = this.deps.db.db
          .prepare("SELECT id, title, done FROM agent_tasks WHERE agent_id = ? AND kind = 'todo' ORDER BY created_at_ms ASC")
          .all(id) as Record<string, unknown>[];
        return { items: rows.map((r) => ({ id: String(r.id), text: String(r.title), done: Boolean(r.done) })) };
      }

      case 'getSubagents': {
        const id = str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        return { items: this.deps.kernel.listSubagents(id) };
      }

      case 'stopSubagent': {
        const agentId = optStr(args, 'agentId', method) ?? optStr(args, 'id', method);
        const subagentId = str(args, 'subagentId', method, { min: 1 });
        if (!agentId) throw badRequest(`${method}: args.agentId: must be non-empty string`);
        this.deps.auth.assertAgentAccess(auth, agentId);
        const reason = optStr(args, 'reason', method) ?? 'Stopped by user';
        const stopped = this.deps.kernel.stopSubagent(subagentId, reason, agentId);
        return { ok: true, stopped };
      }

      case 'getAgentTasks': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        return {
          items: this.deps.db.listAgentTasks(agentId),
        };
      }

      case 'createAgentTask': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, agentId);
        const snapshot = this.deps.db.mutateAgentTask(agentId, {
          op: 'create',
          key: optStr(args, 'key', method),
          title: str(args, 'title', method, { min: 1 }),
          status: optStr(args, 'status', method),
          notes: optStr(args, 'notes', method),
          done: optBool(args, 'done', method),
          pinned: optBool(args, 'pinned', method),
        });
        this.publishTaskUpdate(rec.ownerUserId, agentId, snapshot, slim);
        return { ok: true, snapshot, items: snapshot.tasks };
      }

      case 'updateAgentTask': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, agentId);
        const snapshot = this.deps.db.mutateAgentTask(agentId, {
          op: 'update',
          id: optStr(args, 'taskId', method) ?? optStr(args, 'id', method),
          key: optStr(args, 'key', method),
          title: optStr(args, 'title', method),
          status: optStr(args, 'status', method),
          notes: optStr(args, 'notes', method),
          done: optBool(args, 'done', method),
          read: optBool(args, 'read', method),
          pinned: optBool(args, 'pinned', method),
        });
        this.publishTaskUpdate(rec.ownerUserId, agentId, snapshot, slim);
        return { ok: true, snapshot, items: snapshot.tasks };
      }

      case 'deleteAgentTask': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, agentId);
        const snapshot = this.deps.db.mutateAgentTask(agentId, {
          op: 'delete',
          id: optStr(args, 'taskId', method),
          key: optStr(args, 'key', method),
        });
        this.publishTaskUpdate(rec.ownerUserId, agentId, snapshot, slim);
        return { ok: true, snapshot, items: snapshot.tasks };
      }

      case 'markAgentTaskDone':
      case 'markAgentTaskRead':
      case 'setAgentTaskPinned': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, agentId);
        const taskId = optStr(args, 'taskId', method);
        const taskKey = optStr(args, 'key', method);
        if (taskId || taskKey) {
          const snapshot =
            method === 'markAgentTaskDone'
              ? this.deps.db.mutateAgentTask(agentId, {
                  op: 'mark_done',
                  id: taskId,
                  key: taskKey,
                  done: optBool(args, 'done', method) ?? true,
                })
              : method === 'markAgentTaskRead'
                ? this.deps.db.mutateAgentTask(agentId, {
                    op: 'mark_read',
                    id: taskId,
                    key: taskKey,
                    read: optBool(args, 'read', method) ?? true,
                  })
                : this.deps.db.mutateAgentTask(agentId, {
                    op: 'update',
                    id: taskId,
                    key: taskKey,
                    pinned: optBool(args, 'pinned', method) ?? true,
                  });
          this.publishTaskUpdate(rec.ownerUserId, agentId, snapshot, slim);
        }
        return null;
      }

      case 'getActivityInbox': {
        const status = optStr(args, 'status', method);
        const unreadOnly = optBool(args, 'unreadOnly', method);
        const agentId = optStr(args, 'agentId', method);
        if (agentId) {
          this.deps.auth.assertAgentAccess(auth, agentId);
        }
        const limit = optNum(args, 'limit', method);
        const items = this.deps.db.listActivityInbox(auth.user.id, { status, unreadOnly, agentId, limit });
        const unreadCount = this.deps.db.listActivityInbox(auth.user.id, { status: 'unread', limit: 200 }).length;
        return { ok: true, items, unreadCount };
      }

      case 'markActivityRead': {
        const itemId = optStr(args, 'id', method) ?? optStr(args, 'itemId', method);
        const updated = this.deps.db.markActivityRead(auth.user.id, itemId);
        if (updated > 0) {
          this.deps.bus.publish(
            'activity-inbox',
            { action: itemId ? 'updated' : 'read-all', ...(itemId ? { itemId } : {}) },
            { ownerUserId: auth.user.id },
          );
        }
        return { ok: true, updated };
      }

      case 'markAllActivityInboxRead': {
        const updated = this.deps.db.markActivityRead(auth.user.id);
        if (updated > 0) {
          this.deps.bus.publish(
            'activity-inbox',
            { action: 'read-all' },
            { ownerUserId: auth.user.id },
          );
        }
        return { ok: true, updated };
      }

      case 'resolveActivityItem': {
        const itemId = optStr(args, 'id', method) ?? str(args, 'itemId', method, { min: 1 });
        const resolution = optStr(args, 'resolution', method);
        const resolved = this.deps.db.resolveActivityItem(auth.user.id, itemId, resolution);
        if (resolved) {
          this.deps.bus.publish(
            'activity-inbox',
            { action: 'updated', itemId },
            { ownerUserId: auth.user.id },
          );
        }
        return { ok: resolved, resolved };
      }

      case 'setActivityInboxState': {
        const itemId = optStr(args, 'id', method) ?? str(args, 'itemId', method, { min: 1 });
        const rawState = optStr(args, 'state', method) ?? optStr(args, 'status', method);
        if (rawState !== 'unread' && rawState !== 'read' && rawState !== 'resolved') {
          throw badRequest(`${method}: state must be unread|read|resolved`);
        }
        const resolution = optStr(args, 'resolution', method);
        const item = this.deps.db.setActivityItemState(auth.user.id, itemId, rawState, resolution);
        if (!item) {
          throw notFound(`activity item not found: ${itemId}`);
        }
        this.deps.bus.publish(
          'activity-inbox',
          { action: 'updated', itemId: item.id, agentId: item.agentId },
          { ownerUserId: auth.user.id, ...(item.agentId ? { agentId: item.agentId } : {}) },
        );
        return { ok: true, item };
      }

      /* ---------------------- Voice Calls ---------------------- */
      case 'getVoiceCall': {
        const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, id);
        return this.deps.voice.getCallForAgent(id);
      }

      case 'recordVoiceCall': {
        const recordObj = args.record && typeof args.record === 'object' ? (args.record as Args) : args;
        const nestedCall = recordObj.call && typeof recordObj.call === 'object' ? (recordObj.call as Args) : undefined;
        const agentId = optStr(recordObj, 'agentId', method) ?? optStr(recordObj, 'id', method) ?? optStr(args, 'id', method);
        if (!agentId) throw badRequest(`${method}: args.agentId: must be string`);
        this.deps.auth.assertAgentAccess(auth, agentId);
        const callId =
          optStr(recordObj, 'callId', method) ??
          (nestedCall ? optStr(nestedCall, 'callId', method) : undefined) ??
          optStr(args, 'callId', method) ??
          optStr(recordObj, 'sessionId', method);
        const startedAtMs =
          optNum(recordObj, 'startedAtMs', method) ??
          (nestedCall ? optNum(nestedCall, 'startedAtMs', method) : undefined);
        const endedAtMs =
          optNum(recordObj, 'endedAtMs', method) ??
          (nestedCall ? optNum(nestedCall, 'endedAtMs', method) : undefined);
        const durationMs =
          optNum(recordObj, 'durationMs', method) ??
          (nestedCall ? optNum(nestedCall, 'durationMs', method) : undefined);
        const rawTurns = Array.isArray(recordObj.turns)
          ? recordObj.turns
          : Array.isArray(nestedCall?.turns)
            ? nestedCall.turns
            : [];
        const turns = rawTurns
          .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
          .map((t) => ({
            speaker: (t.speaker === 'user' || t.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
            text: String(t.text ?? t.content ?? ''),
            timestampMs:
              typeof t.timestampMs === 'number'
                ? t.timestampMs
                : typeof t.atMs === 'number'
                  ? t.atMs
                  : Date.now(),
            hasCachedAudio: Boolean(t.hasCachedAudio),
          }));
        const summary =
          optStr(recordObj, 'summary', method) ??
          optStr(recordObj, 'description', method) ??
          (nestedCall ? optStr(nestedCall, 'summary', method) ?? optStr(nestedCall, 'description', method) : undefined);
        const ending =
          optStr(recordObj, 'ending', method) ??
          (nestedCall ? optStr(nestedCall, 'ending', method) : undefined);
        return this.deps.voice.recordVoiceCall({
          agentId,
          userId: auth.user.id,
          callId,
          startedAtMs,
          endedAtMs,
          durationMs,
          turns,
          summary,
          ending,
          audioBase64: optStr(recordObj, 'audioBase64', method),
          dedupeWindowMs: 10_000,
        });
      }

      case 'setVoiceCallPresence':
      case 'nudgeVoiceCall': {
        const id = optStr(args, 'id', method) ?? (args.record && typeof args.record === 'object' ? optStr(args.record as Args, 'agentId', method) : undefined);
        if (id) this.deps.auth.assertAgentAccess(auth, id);
        return null;
      }

      /* ---------------------- Library Pins & Docs ---------------------- */
      case 'listLibraryPins': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        return { ok: true, pins: this.deps.db.listLibraryPins(agentId) };
      }

      case 'setLibraryPin': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        const targetKind = str(args, 'targetKind', method, { min: 1 });
        if (!['file', 'doc', 'canvas', 'message', 'link'].includes(targetKind)) {
          throw badRequest(`${method}: invalid targetKind`);
        }
        const targetId = str(args, 'targetId', method, { min: 1 });
        const pinned = optBool(args, 'pinned', method) ?? true;
        const result = this.deps.db.setLibraryPin({
          agentId,
          userId: auth.user.id,
          targetKind: targetKind as 'file' | 'doc' | 'canvas' | 'message' | 'link',
          targetId,
          pinned,
          title: optStr(args, 'title', method),
          subtitle: optStr(args, 'subtitle', method),
          metadata: args.metadata && typeof args.metadata === 'object' && !Array.isArray(args.metadata)
            ? (args.metadata as Record<string, unknown>)
            : undefined,
        });
        return { ok: true, ...result };
      }

      case 'getDocumentPayload': {
        const docId = optStr(args, 'docId', method) ?? str(args, 'id', method, { min: 1 });
        const doc = this.deps.db.getLibraryDoc(docId);
        if (!doc) throw notFound(`document not found: ${docId}`);
        this.deps.auth.assertAgentAccess(auth, doc.agentId);
        return { ok: true, doc };
      }

      /* ---------------------- Connectors & Tool Permissions ---------------------- */
      case 'connectors.list': {
        return {
          ok: true,
          connectors: this.deps.connectors.listInstalled(),
          catalog: this.deps.connectors.listCatalog(),
        };
      }

      case 'connectors.catalog': {
        return {
          ok: true,
          items: this.deps.connectors.listCatalog(
            optStr(args, 'category', method),
            optStr(args, 'query', method),
          ),
        };
      }

      case 'connectors.install': {
        return {
          ok: true,
          connector: this.deps.connectors.installConnector(
            args as Parameters<ConnectorsManager['installConnector']>[0],
          ),
        };
      }

      case 'connectors.update': {
        const id = str(args, 'id', method, { min: 1 });
        return {
          ok: true,
          connector: this.deps.connectors.updateConnector(
            id,
            args as Parameters<ConnectorsManager['updateConnector']>[1],
          ),
        };
      }

      case 'connectors.delete': {
        const id = str(args, 'id', method, { min: 1 });
        const deleted = this.deps.connectors.deleteConnector(id);
        if (!deleted) throw notFound(`connector not found: ${id}`);
        return { ok: true, id };
      }

      case 'connectors.test': {
        const id = str(args, 'id', method, { min: 1 });
        return await this.deps.connectors.testConnector(id);
      }

      case 'connectors.accounts.add': {
        const connectorId = str(args, 'connectorId', method, { min: 1 });
        return {
          ok: true,
          account: this.deps.connectors.addAccount(
            connectorId,
            args as Parameters<ConnectorsManager['addAccount']>[1],
          ),
        };
      }

      case 'connectors.accounts.rename': {
        const connectorId = str(args, 'connectorId', method, { min: 1 });
        const accountId = str(args, 'accountId', method, { min: 1 });
        const label = str(args, 'label', method, { min: 1 });
        return {
          ok: true,
          account: this.deps.connectors.renameAccount(connectorId, accountId, label),
        };
      }

      case 'connectors.accounts.remove': {
        const connectorId = str(args, 'connectorId', method, { min: 1 });
        const accountId = str(args, 'accountId', method, { min: 1 });
        this.deps.connectors.removeAccount(connectorId, accountId);
        return { ok: true };
      }

      case 'connectors.import': {
        return this.deps.connectors.importPackage(args.package ?? args);
      }

      case 'connectors.export': {
        return this.deps.connectors.exportPackage(optStr(args, 'id', method));
      }

      case 'agents.toolPermissions.get': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        return this.deps.connectors.getBotToolPermissions(agentId);
      }

      case 'agents.toolPermissions.set': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        this.deps.auth.assertAgentAccess(auth, agentId);
        return this.deps.connectors.setBotToolPermissions(
          agentId,
          args as Parameters<ConnectorsManager['setBotToolPermissions']>[1],
        );
      }

      case 'setBotModelRoute': {
        const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
        const rec = this.deps.auth.assertAgentAccess(auth, agentId);
        if (rec.isGroup) {
          throw badRequest("Group chats inherit the speaking bot's model route");
        }
        if (!('profileId' in args)) {
          throw badRequest(`${method}: profileId is required (string or null)`);
        }
        const profileId =
          args.profileId === null
            ? null
            : typeof args.profileId === 'string'
              ? args.profileId.trim()
              : undefined;
        if (profileId === undefined || profileId === '') {
          throw badRequest(`${method}: profileId must be a non-empty string or null`);
        }
        let effort: EffortLevel = 'default';
        if (args.effort !== undefined) {
          const parsedEffort = EffortLevelSchema.safeParse(args.effort);
          if (!parsedEffort.success) {
            throw badRequest(`${method}: invalid effort level`);
          }
          effort = parsedEffort.data;
        }
        let fallbacks: RouteFallback[] = [];
        if (args.fallbacks !== undefined) {
          if (!Array.isArray(args.fallbacks) || args.fallbacks.length > 12) {
            throw badRequest(`${method}: fallbacks must be an array of at most 12 items`);
          }
          fallbacks = args.fallbacks.map((fb) => {
            const parsedFb = RouteFallbackSchema.safeParse(fb);
            if (!parsedFb.success) throw badRequest(`${method}: invalid fallback route entry`);
            return parsedFb.data;
          });
        }
        const wasBusy = this.deps.kernel.isAgentBusy(agentId);
        const mutated = this.deps.db.mutateModelConfig<ModelRoute | null>((cfg) => {
          if (profileId !== null && !cfg.profiles.some((p) => p.id === profileId)) {
            throw badRequest(`unknown profileId: ${profileId}`);
          }
          if (auth.user.role !== 'admin') {
            const quota = this.deps.db.getUserQuota(auth.user.id);
            if (!quota.enabled) {
              throw forbidden('account model usage is disabled by administrator');
            }
            const checkProfileAllowed = (pid: string) => {
              const prof = cfg.profiles.find((p) => p.id === pid);
              if (!prof) return;
              if (quota.allowedProfileIds && quota.allowedProfileIds.length > 0 && !quota.allowedProfileIds.includes(pid)) {
                throw forbidden(`model profile "${pid}" is not permitted for this account`);
              }
              if (
                quota.allowedProviderIds &&
                quota.allowedProviderIds.length > 0 &&
                !quota.allowedProviderIds.includes(prof.providerId)
              ) {
                throw forbidden(`model provider "${prof.providerId}" is not permitted for this account`);
              }
            };
            if (profileId !== null) checkProfileAllowed(profileId);
            for (const fb of fallbacks) checkProfileAllowed(fb.profileId);
          }
          for (const fb of fallbacks) {
            if (!cfg.profiles.some((p) => p.id === fb.profileId)) {
              throw badRequest(`unknown fallback profileId: ${fb.profileId}`);
            }
          }
          cfg.botRoutes = cfg.botRoutes ?? {};
          if (profileId === null) {
            delete cfg.botRoutes[agentId];
            return { config: cfg, result: null };
          }
          const prevRoute = cfg.botRoutes[agentId];
          const nextRoute: ModelRoute = {
            profileId,
            effort: args.effort !== undefined ? effort : prevRoute?.effort ?? 'default',
            fallbacks: args.fallbacks !== undefined ? fallbacks : prevRoute?.fallbacks ?? [],
          };
          cfg.botRoutes[agentId] = nextRoute;
          return { config: cfg, result: nextRoute };
        });
        const revision = String(mutated.revision);
        if (!wasBusy) {
          this.deps.hotReloadConfig?.('models', agentId);
          this.deps.bus.publish(
            'agent-upserted',
            { activeAgentId: agentId, agent: this.deps.db.toAgentSummary(rec, false) },
            { ownerUserId: rec.ownerUserId, agentId },
          );
          return { ok: true, agentId, applied: 'immediate', wasBusy: false, route: mutated.result, revision };
        }
        this.deps.bus.publish('model-config', {
          revision,
          updatedAt: mutated.updatedAt,
          changedAgentId: agentId,
          scope: 'models',
        });
        return { ok: true, agentId, applied: 'next_turn', wasBusy: true, route: mutated.result, revision };
      }

      default: {
        // Fallback for remaining open/admin RPC methods declared in Appendix A
        if (method === 'updateForeverBox' || method === 'updateHostNow') {
          return null;
        }
        if (method === 'publishSkill' || method === 'resyncPublishedSkill' || method === 'unpublishSkill') {
          const wfId = str(args, 'workflowId', method, { min: 1 });
          const cur = this.deps.db.db.prepare('SELECT id, agent_id FROM skills WHERE id = ?').get(wfId) as
            | { id: string; agent_id: string | null }
            | undefined;
          if (!cur) throw notFound(`skill not found: ${wfId}`);
          if (cur.agent_id) {
            this.deps.auth.assertAgentAccess(auth, cur.agent_id);
          } else if (auth.user.role !== 'admin') {
            throw forbidden('admin role required to publish/unpublish global skill');
          }
          const pub = method === 'unpublishSkill' ? 0 : 1;
          this.deps.db.db.prepare('UPDATE skills SET published = ?, updated_at_ms = ? WHERE id = ?').run(pub, Date.now(), wfId);
          return { ok: true };
        }
        if (method === 'skillsCatalog') {
          const rows =
            auth.user.role === 'admin'
              ? this.deps.db.db.prepare('SELECT id, name, description, published FROM skills').all()
              : this.deps.db.db
                  .prepare(
                    `SELECT s.id, s.name, s.description, s.published
                     FROM skills s
                     LEFT JOIN agents a ON a.id = s.agent_id
                     WHERE s.published = 1 OR a.owner_user_id = ?`,
                  )
                  .all(auth.user.id);
          return { items: rows };
        }
        if (method === 'getMcpState' || method === 'listBoxMcpServers') {
          return { servers: this.deps.connectors.listInstalled() };
        }
        if (method === 'getMcpCatalog') {
          return { items: this.deps.connectors.listCatalog() };
        }
        if (method === 'installMcpEntry') {
          return { connector: this.deps.connectors.installConnector(args as Parameters<ConnectorsManager['installConnector']>[0]) };
        }
        if (method === 'removeMcpServer') {
          const id = optStr(args, 'id', method) ?? str(args, 'serverId', method, { min: 1 });
          this.deps.connectors.deleteConnector(id);
          return { ok: true };
        }
        if (method === 'toggleMcpToolDisabled') {
          const serverId = str(args, 'serverId', method, { min: 1 });
          const toolName = str(args, 'toolName', method, { min: 1 });
          const disabled = optBool(args, 'disabled', method) ?? true;
          return this.deps.connectors.toggleToolDisabled(serverId, toolName, disabled);
        }
        if (method === 'listBotTemplates') {
          const rows = this.deps.db.db
            .prepare('SELECT id, share_id, name, title, description, payload_json, is_public, created_at_ms, updated_at_ms FROM bot_templates WHERE user_id = ? OR is_public = 1 ORDER BY updated_at_ms DESC')
            .all(auth.user.id) as Record<string, unknown>[];
          return {
            templates: rows.map((r) => ({
              id: String(r.id),
              ...(r.share_id ? { shareId: String(r.share_id) } : {}),
              name: String(r.name),
              title: String(r.title ?? ''),
              description: String(r.description ?? ''),
              public: Boolean(r.is_public),
              createdAtMs: Number(r.created_at_ms),
              updatedAtMs: Number(r.updated_at_ms),
            })),
          };
        }
        if (method === 'getAgentAvatar' || method === 'getAgentNotificationAvatar') {
          const id = str(args, 'id', method, { min: 1 });
          const rec = this.deps.auth.assertAgentAccess(auth, id);
          if (rec.avatarPath && fs.existsSync(rec.avatarPath)) {
            return { dataUrl: `data:image/png;base64,${fs.readFileSync(rec.avatarPath).toString('base64')}` };
          }
          return { dataUrl: null };
        }
        throw notFound(`unknown RPC method: ${method}`);
      }
    }
  }

  /** Internal localApplicationRpc handler (only invoked by /local/* routes). */
  internalLocalApplicationRpc(action: string, payload: Record<string, unknown>, auth: AuthContext): unknown {
    switch (action) {
      case 'rokbot.context.overview': {
        const agents = this.deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);
        return {
          ok: true,
          items: agents.map((a) => this.deps.kernel.inspectContext(a.id, false)),
        };
      }
      case 'rokbot.context.inspect': {
        const agentId = String(payload.agentId ?? '');
        if (!AGENT_ID_RE.test(agentId)) throw badRequest('invalid agentId');
        this.deps.auth.assertAgentAccess(auth, agentId);
        return this.deps.kernel.inspectContext(
          agentId,
          Boolean(payload.includeItems),
          typeof payload.category === 'string' ? payload.category : 'all',
          typeof payload.workerId === 'string' && payload.workerId.trim()
            ? { workerId: payload.workerId.trim() }
            : undefined,
        );
      }
      case 'rokbot.context.compact': {
        const agentId = String(payload.agentId ?? '');
        this.deps.auth.assertAgentAccess(auth, agentId);
        const rawScope = typeof payload.scope === 'string' ? payload.scope : 'main';
        const scope = rawScope === 'workers' || rawScope === 'all' ? rawScope : 'main';
        return this.deps.kernel.compactScopedContext(agentId, scope, {
          force: payload.force !== false,
          ...(typeof payload.resetIdleWorkers === 'boolean' ? { resetIdleWorkers: payload.resetIdleWorkers } : {}),
        });
      }
      case 'rokbot.context.slim': {
        const agentId = String(payload.agentId ?? '');
        this.deps.auth.assertAgentAccess(auth, agentId);
        return this.deps.kernel.slimLegacyContext(agentId, {
          ...(typeof payload.keepRecentMessages === 'number'
            ? { keepRecentMessages: payload.keepRecentMessages }
            : {}),
          ...(typeof payload.archiveToSubagentHistory === 'boolean'
            ? { archiveToSubagentHistory: payload.archiveToSubagentHistory }
            : {}),
        });
      }
      case 'rokbot.context.worker.compact': {
        const agentId = String(payload.agentId ?? '');
        const subagentId = String(payload.subagentId ?? '');
        if (!subagentId) throw badRequest('subagentId required');
        this.deps.auth.assertAgentAccess(auth, agentId);
        return this.deps.kernel.compactWorkerContext(agentId, subagentId);
      }
      case 'rokbot.context.worker.reset': {
        const agentId = String(payload.agentId ?? '');
        const subagentId = typeof payload.subagentId === 'string' && payload.subagentId.trim()
          ? payload.subagentId.trim()
          : undefined;
        this.deps.auth.assertAgentAccess(auth, agentId);
        return this.deps.kernel.resetWorkerContext(agentId, subagentId);
      }
      case 'rokbot.task-progress.list': {
        return {
          ok: true,
          items: this.deps.db.getTasksOverview(auth.user.id, auth.user.role),
        };
      }
      case 'rokbot.task-progress.get': {
        const agentId = String(payload.agentId ?? '');
        this.deps.auth.assertAgentAccess(auth, agentId);
        return { ok: true, snapshot: this.deps.db.getAgentProgressSnapshot(agentId) };
      }
      case 'rokbot.proactive.trigger': {
        const agentId = String(payload.agentId ?? '');
        this.deps.auth.assertAgentAccess(auth, agentId);
        const resolvedPrompt =
          (typeof payload.promptHint === 'string' && payload.promptHint.trim()) ||
          (typeof payload.hint === 'string' && payload.hint.trim()) ||
          (typeof payload.prompt === 'string' && payload.prompt.trim()) ||
          'Proactive check-in';
        void this.deps.kernel.runHiddenTurn(agentId, auth.user.id, resolvedPrompt, { role: 'parent' });
        return { ok: true, triggered: true };
      }
      default:
        return { ok: true, action };
    }
  }

  runSearchMessages(args: Args, method: string, auth: AuthContext, includeAgentItems: boolean, beforeSeq?: number) {
    const query = (optStr(args, 'query', method) ?? '').trim();
    const agentId = optStr(args, 'agentId', method);
    const limit = Math.max(1, Math.min(200, optNum(args, 'limit', method) ?? 50));
    const cursorOffset = Math.max(0, Number(optStr(args, 'cursor', method) ?? '0') || 0);
    const includeBots = optBool(args, 'includeBots', method) ?? !agentId;

    if (!query) {
      return {
        ok: true,
        query: '',
        bots: [],
        matches: [],
        items: [],
        isComplete: true,
        coverage: { kind: 'complete' as const },
      };
    }

    if (optStr(args, 'viewAsUserId', method)?.trim()) {
      throw forbidden(`${method}: cross-tenant bot inspection is disabled to protect user privacy`);
    }
    const agents = agentId
      ? [this.deps.auth.assertAgentAccess(auth, agentId)]
      : this.deps.db.listAgentRecordsForUser(auth.user.id, auth.user.role);

    const lowerQ = query.toLowerCase();
    const bots = includeBots
      ? agents
          .filter(
            (ag) =>
              ag.name.toLowerCase().includes(lowerQ) ||
              ag.title.toLowerCase().includes(lowerQ) ||
              ag.description.toLowerCase().includes(lowerQ),
          )
          .map((ag) => ({
            agentId: ag.id,
            name: ag.name,
            title: ag.title,
            description: ag.description,
            avatarUrl:
              ag.avatarPath && fs.existsSync(ag.avatarPath)
                ? `/avatars/${encodeURIComponent(ag.id)}?v=${ag.avatarVersion}&sig=${this.deps.db.signAvatarUrl(ag.id, ag.avatarVersion)}`
                : null,
            avatarShape: ag.avatarShape,
            avatarColor: ag.avatarColor,
            avatarStyle: ag.avatarStyle ?? 'orb',
            isGroup: ag.isGroup,
            updatedAtMs: ag.updatedAtMs,
          }))
      : [];

    const { matches, nextCursor, scannedUntilMs, isComplete, nextBeforeSeq } = this.deps.db.searchTranscriptEntries({
      agents,
      query,
      limit,
      cursorOffset,
      beforeSeq,
      singleAgentId: agentId,
    });

    const botHits = includeAgentItems
      ? bots.map((b) => ({
          kind: 'agent' as const,
          agentId: b.agentId,
          agentName: b.name,
          snippet: b.name,
          timestamp: b.updatedAtMs,
          timestampMs: b.updatedAtMs,
        }))
      : [];

    const items = includeAgentItems ? [...botHits, ...matches].slice(0, limit) : matches;

    return {
      ok: true,
      query,
      bots,
      matches,
      items,
      isComplete,
      ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
      ...(nextCursor ? { nextCursor } : {}),
      coverage: {
        kind: nextCursor ? ('resumable' as const) : ('complete' as const),
        ...(scannedUntilMs !== undefined ? { scannedUntilMs } : {}),
        ...(nextCursor ? { continuation: nextCursor } : {}),
      },
    };
  }

  private publishTaskUpdate(ownerUserId: string, agentId: string, snapshot: ReturnType<HostDatabase['getAgentProgressSnapshot']>, slim: boolean): void {
    this.deps.bus.publish('task-progress', { agentId, snapshot }, { ownerUserId, agentId });
    this.deps.bus.publish('todos', { agentId, items: snapshot?.tasks ?? [] }, { ownerUserId, agentId });
    const updated = this.deps.db.getAgentRecord(agentId);
    if (updated) {
      this.deps.bus.publish(
        'agent-upserted',
        { activeAgentId: agentId, agent: this.deps.db.toAgentSummary(updated, slim) },
        { ownerUserId: updated.ownerUserId, agentId },
      );
    }
  }
}
