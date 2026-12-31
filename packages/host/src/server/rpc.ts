import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { AuthContext, AuthService } from '../auth/service.js';
import type { BoxManager } from '../box/client.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { EventBus } from '../events/bus.js';
import type { CuaRelay } from '../kernel/cua-relay.js';
import type { AgentKernel } from '../kernel/kernel.js';
import type { ModelRouter } from '../kernel/router.js';
import type { TeachRecordingService } from '../kernel/teach.js';
import { type AutomationScheduler } from '../kernel/scheduler.js';
import { type HostDatabase } from '../storage/db.js';
import { asArgs, badRequest, forbidden, notFound, optBool, optNum, optStr, str, type Args } from '../util/http.js';
import { AGENT_ID_RE, uuid } from '../util/ids.js';
import type { HotReloadResult, HotReloadScope } from './hot-reload.js';
import type { AttachmentService } from './attachments.js';
import type { VoiceGateway } from './voice.js';
import * as activity from './rpc/activity.js';
import * as agents from './rpc/agents.js';
import * as approvals from './rpc/approvals.js';
import * as automations from './rpc/automations.js';
import * as box from './rpc/box.js';
import * as connectors from './rpc/connectors.js';
import * as conversations from './rpc/conversations.js';
import * as files from './rpc/files.js';
import * as messages from './rpc/messages.js';
import * as modelRoute from './rpc/model-route.js';
import * as runs from './rpc/runs.js';
import * as tasks from './rpc/tasks.js';
import * as teach from './rpc/teach.js';
import * as transcript from './rpc/transcript.js';
import * as voice from './rpc/voice.js';
import * as workflows from './rpc/workflows.js';

export function organicShapeFor(name: string): string {
  return agents.organicShapeFor(name);
}

export function organicColorFor(name: string): string {
  return agents.organicColorFor(name);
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
  'clearConversationHistory',
  'listConversationTopics',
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
    const call = { deps: this.deps, method, args, auth, req, slim };

    switch (method) {
      case 'listAgents': return agents.listAgents(call);
      case 'countAgents': return agents.countAgents(call);
      case 'getAgent': return agents.getAgent(call);
      case 'createAgent': return agents.createAgent(call);
      case 'createAgentFromTemplate': return agents.createAgentFromTemplate(call, this.dispatch.bind(this));
      case 'duplicateAgent': return agents.duplicateAgent(call, this.dispatch.bind(this));
      case 'updateAgent': return agents.updateAgent(call);
      case 'agents.setAvatarStyle': return agents.setAvatarStyle(call);
      case 'setAgentAvatarBytes': return agents.setAgentAvatarBytes(call);
      case 'deleteAgents': return agents.deleteAgents(call);
      case 'createGroup': return agents.createGroup(call);
      case 'setGroupMembers': return agents.setGroupMembers(call);
      case 'setAgentInstructions': return agents.setAgentInstructions(call);
      case 'listBotTemplates': return agents.listBotTemplates(call);
      case 'getAgentAvatar':
      case 'getAgentNotificationAvatar': return agents.getAgentAvatar(call);

      case 'seedConversationName': return activity.seedConversationName(call);
      case 'setAgentUnread': return activity.setAgentUnread(call);
      case 'setAgentHiddenFromSidebar': return activity.setAgentHiddenFromSidebar(call);
      case 'setAgentNotifyOnUpdates': return activity.setAgentNotifyOnUpdates(call);
      case 'setAgentVoice': return activity.setAgentVoice(call);
      case 'markAgentRead': return activity.markAgentRead(call);
      case 'markAgentViewed': return activity.markAgentViewed(call);
      case 'markAllAgentsRead': return activity.markAllAgentsRead(call);
      case 'openAgent': return activity.openAgent(call);
      case 'getActivityInbox': return activity.getActivityInbox(call);
      case 'markActivityRead': return activity.markActivityRead(call);
      case 'markAllActivityInboxRead': return activity.markAllActivityInboxRead(call);
      case 'resolveActivityItem': return activity.resolveActivityItem(call);
      case 'setActivityInboxState': return activity.setActivityInboxState(call);

      case 'searchMessages': return this.runSearchMessages(args, method, auth, false);
      case 'searchAgents': return this.runSearchMessages(args, method, auth, true);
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

      case 'getAgentTranscriptTail':
      case 'getAgentTranscriptPage':
      case 'openAgentTail': return transcript.getTranscriptTail(call);
      case 'getAgentTranscript': return transcript.getAgentTranscript(call);
      case 'openAgentWindowed':
      case 'getAgentTranscriptWindow': return transcript.getTranscriptWindow(call);
      case 'getAgentThread': return transcript.getAgentThread(call);
      case 'getAgentExchange': return transcript.getAgentExchange(call);
      case 'getConversationOutline': return transcript.getConversationOutline(call);

      case 'sendPrompt': return runs.sendPrompt(call);
      case 'promptAcceptanceStatus': return runs.promptAcceptanceStatus(call);
      case 'interruptAgentRun': return runs.interruptAgentRun(call);
      case 'getSessionProjection': return runs.getSessionProjection(call);
      case 'cancelActiveTool': return runs.cancelActiveTool(call);
      case 'stopBackgroundJob': return runs.stopBackgroundJob(call);
      case 'resolvePlanMode': return runs.resolvePlanMode(call);
      case 'controlAgentGoal': return runs.controlAgentGoal(call);
      case 'kickstartAgent': return runs.kickstartAgent(call);
      case 'getSubagents': return runs.getSubagents(call);
      case 'stopSubagent': return runs.stopSubagent(call);

      case 'startFreshConversation': return conversations.startFreshConversation(call);
      case 'clearConversationHistory': return conversations.clearConversationHistory(call);
      case 'listConversationTopics': return conversations.listConversationTopics(call);
      case 'rollBackConversation': return conversations.rollBackConversation(call);
      case 'editMessage': return conversations.editMessage(call);
      case 'regenerateMessage': return conversations.regenerateMessage(call);
      case 'branchConversation': return conversations.branchConversation(call);

      case 'sendDraft':
      case 'discardDraft': return messages.clearDraft(call);
      case 'setDraft': return messages.setDraft(call);
      case 'getDraft': return messages.getDraft(call);
      case 'reactToMessage': return messages.reactToMessage(call);
      case 'voteFeedback': return messages.voteFeedback(call);

      case 'resolveAutoReviewApproval': return approvals.resolveAutoReviewApproval(call);
      case 'resolveLocalToolPermission':
      case 'resolveConnectorGrant':
      case 'resolveVirtualCardApproval':
      case 'resolveCredentialRequest': return approvals.resolvePermission(call);
      case 'resolveApproval': return approvals.resolveApproval(call);
      case 'submitUserForm':
      case 'submitForm': return approvals.submitUserForm(call);
      case 'dismissUserForm': return approvals.dismissUserForm(call);
      case 'respondToWidget': return approvals.respondToWidget(call);
      case 'dismissWidget': return approvals.dismissWidget(call);
      case 'getPendingForms':
      case 'getPendingWidgets': return approvals.getPendingCards(call);
      case 'submitSecret':
      case 'storeSecret': return approvals.storeSecret(call);

      case 'searchFiles':
      case 'searchMedia': return files.searchMedia(call);
      case 'uploadAttachmentChunk': return files.uploadAttachmentChunk(call);
      case 'uploadAttachment': return files.uploadAttachment(call);
      case 'readAttachmentChunk': return files.readAttachmentChunk(call);
      case 'readAttachmentImage': return files.readAttachmentImage(call);
      case 'readAttachmentText': return files.readAttachmentText(call);
      case 'listLibraryPins': return files.listLibraryPins(call);
      case 'setLibraryPin': return files.setLibraryPin(call);
      case 'getDocumentPayload': return files.getDocumentPayload(call);

      case 'getForeverBoxStatus': return box.getForeverBoxStatus(call);
      case 'ensureForeverBox': return box.ensureForeverBox(call);
      case 'handBackForeverBox': return box.handBackForeverBox(call);
      case 'setScreenSeat': return box.setScreenSeat(call);
      case 'getScreenSeat': return box.getScreenSeat(call);
      case 'getBoxRuntimeInfo': return box.getBoxRuntimeInfo(call);
      case 'listBoxWindows': return box.listBoxWindows(call);
      case 'focusBoxWindow': return box.focusBoxWindow(call);
      case 'resizeBoxViewport': return box.resizeBoxViewport(call);
      case 'resetForeverBox': return box.resetForeverBox(call);

      case 'startTeachRecording': return teach.startTeachRecording(call);
      case 'recordTeachEvent': return teach.recordTeachEvent(call);
      case 'recordTeachFrame': return teach.recordTeachFrame(call);
      case 'recordTeachNarration': return teach.recordTeachNarration(call);
      case 'cancelTeachRecording': return teach.cancelTeachRecording(call);
      case 'stopTeachRecording': return teach.stopTeachRecording(call);
      case 'confirmTeachSkillDraft': return teach.confirmTeachSkillDraft(call);
      case 'discardTeachSkillDraft': return teach.discardTeachSkillDraft(call);
      case 'getTeachRecordingStatus': return teach.getTeachRecordingStatus(call);

      case 'getAgentAutomations': return automations.getAgentAutomations(call);
      case 'listAllAutomations': return automations.listAllAutomations(call);
      case 'createAgentAutomation': return automations.createAgentAutomation(call);
      case 'updateAgentAutomation': return automations.updateAgentAutomation(call);
      case 'deleteAgentAutomation': return automations.deleteAgentAutomation(call);
      case 'setAgentAutomationEnabled': return automations.setAgentAutomationEnabled(call);
      case 'runAgentAutomationNow':
      case 'runAutomationWebhook': return automations.triggerAutomation(call);
      case 'getAutomationWebhookCredential': return automations.getAutomationWebhookCredential(call);
      case 'rotateAutomationWebhookSecret': return automations.rotateAutomationWebhookSecret(call);

      case 'getAgentWorkflows': return workflows.getAgentWorkflows(call);
      case 'createAgentWorkflow': return workflows.createAgentWorkflow(call);
      case 'updateAgentWorkflow': return workflows.updateAgentWorkflow(call);
      case 'deleteAgentWorkflow': return workflows.deleteAgentWorkflow(call);
      case 'runAgentWorkflow': return workflows.runAgentWorkflow(call);
      case 'publishSkill':
      case 'resyncPublishedSkill':
      case 'unpublishSkill': return workflows.setSkillPublished(call);
      case 'skillsCatalog': return workflows.skillsCatalog(call);

      case 'SetRokBotMcpToolPermissions': return connectors.setMcpToolPermissions(call);
      case 'GetRokBotMcpToolPermissions': return connectors.getMcpToolPermissions(call);
      case 'connectors.list': return connectors.list(call);
      case 'connectors.catalog': return connectors.catalog(call);
      case 'connectors.install': return connectors.install(call);
      case 'connectors.update': return connectors.update(call);
      case 'connectors.delete': return connectors.deleteConnector(call);
      case 'connectors.test': return connectors.test(call);
      case 'connectors.accounts.add': return connectors.accountsAdd(call);
      case 'connectors.accounts.rename': return connectors.accountsRename(call);
      case 'connectors.accounts.remove': return connectors.accountsRemove(call);
      case 'connectors.import': return connectors.importPackage(call);
      case 'connectors.export': return connectors.exportPackage(call);
      case 'agents.toolPermissions.get': return connectors.agentsToolPermissionsGet(call);
      case 'agents.toolPermissions.set': return connectors.agentsToolPermissionsSet(call);
      case 'getMcpState':
      case 'listBoxMcpServers': return connectors.getMcpState(call);
      case 'getMcpCatalog': return connectors.getMcpCatalog(call);
      case 'installMcpEntry': return connectors.installMcpEntry(call);
      case 'removeMcpServer': return connectors.removeMcpServer(call);
      case 'toggleMcpToolDisabled': return connectors.toggleMcpToolDisabled(call);

      case 'getAgentTodos': return tasks.getAgentTodos(call);
      case 'getAgentTasks': return tasks.getAgentTasks(call);
      case 'createAgentTask': return tasks.createAgentTask(call, this.publishTaskUpdate.bind(this));
      case 'updateAgentTask': return tasks.updateAgentTask(call, this.publishTaskUpdate.bind(this));
      case 'deleteAgentTask': return tasks.deleteAgentTask(call, this.publishTaskUpdate.bind(this));
      case 'markAgentTaskDone':
      case 'markAgentTaskRead':
      case 'setAgentTaskPinned': return tasks.setTaskFlag(call, this.publishTaskUpdate.bind(this));

      case 'getVoiceCall': return voice.getVoiceCall(call);
      case 'recordVoiceCall': return voice.recordVoiceCall(call);
      case 'setVoiceCallPresence':
      case 'nudgeVoiceCall': return voice.setVoiceCallPresence(call);

      case 'setBotModelRoute': return modelRoute.setBotModelRoute(call);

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

      case 'updateForeverBox':
      case 'updateHostNow':
        return null;
      default:
        throw notFound(`unknown RPC method: ${method}`);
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
        void this.deps.kernel.runHiddenTurn(agentId, auth.user.id, resolvedPrompt, { role: 'parent', proactiveTurn: true });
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
    const includeArchived = optBool(args, 'includeArchived', method) ?? false;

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
      includeArchived,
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
