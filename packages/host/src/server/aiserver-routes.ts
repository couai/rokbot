import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext, AuthService } from '../auth/service.js';
import type { BoxManager } from '../box/client.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, HttpError, notFound, readBody, sendJson } from '../util/http.js';
import type { RpcRouter } from './rpc.js';

/**
 * Cleanroom `/aiserver.v1.*` ConnectRPC JSON Adapter.
 *
 * Bridges standard ConnectRPC unary JSON calls (`/aiserver.v1.RokBotService/<Method>`,
 * `/aiserver.v1.ActivityInboxService/<Method>`) to `RpcRouter` and host storage,
 * stripping optional 5-byte Connect envelope prefixes when present.
 */

export interface AiServerDeps {
  db: HostDatabase;
  auth: AuthService;
  connectors: ConnectorsManager;
  boxManager: BoxManager;
  rpc: RpcRouter;
}

const ROKBOT_SERVICE_RPC_MAP: Record<string, string> = {
  ListAgents: 'listAgents',
  CountAgents: 'countAgents',
  GetAgent: 'getAgent',
  CreateAgent: 'createAgent',
  CreateAgentFromTemplate: 'createAgentFromTemplate',
  DuplicateAgent: 'duplicateAgent',
  UpdateAgent: 'updateAgent',
  DeleteAgents: 'deleteAgents',
  SetAgentUnread: 'setAgentUnread',
  SetAgentHiddenFromSidebar: 'setAgentHiddenFromSidebar',
  SetAgentNotifyOnUpdates: 'setAgentNotifyOnUpdates',
  SetAgentVoice: 'setAgentVoice',
  MarkAgentRead: 'markAgentRead',
  MarkAgentViewed: 'markAgentViewed',
  OpenAgent: 'openAgent',
  OpenAgentTail: 'openAgentTail',
  OpenAgentWindowed: 'openAgentWindowed',
  GetAgentTranscript: 'getAgentTranscript',
  GetAgentTranscriptTail: 'getAgentTranscriptTail',
  GetAgentTranscriptPage: 'getAgentTranscriptPage',
  GetAgentTranscriptWindow: 'getAgentTranscriptWindow',
  GetConversationOutline: 'getConversationOutline',
  SearchMessages: 'searchMessages',
  SearchAgents: 'searchAgents',
  SearchFiles: 'searchFiles',
  SearchMedia: 'searchMedia',
  SearchConversation: 'searchConversation',
  CreateGroup: 'createGroup',
  SetGroupMembers: 'setGroupMembers',
  SendPrompt: 'sendPrompt',
  InterruptAgentRun: 'interruptAgentRun',
  KickstartAgent: 'kickstartAgent',
  StartFreshConversation: 'startFreshConversation',
  ClearConversationHistory: 'clearConversationHistory',
  ListConversationTopics: 'listConversationTopics',
  RollBackConversation: 'rollBackConversation',
  EditMessage: 'editMessage',
  RegenerateMessage: 'regenerateMessage',
  BranchConversation: 'branchConversation',
  SendDraft: 'sendDraft',
  DiscardDraft: 'discardDraft',
  ReactToMessage: 'reactToMessage',
  VoteFeedback: 'voteFeedback',
  ResolveApproval: 'resolveApproval',
  SubmitUserForm: 'submitUserForm',
  DismissUserForm: 'dismissUserForm',
  RespondToWidget: 'respondToWidget',
  DismissWidget: 'dismissWidget',
  SubmitSecret: 'submitSecret',
  GetHostSettings: 'getHostSettings',
  SetHostSettings: 'setHostSettings',
  GetHostStatus: 'getHostStatus',
  GetHostCapabilities: 'getHostCapabilities',
  GetForeverBoxStatus: 'getForeverBoxStatus',
  EnsureForeverBox: 'ensureForeverBox',
  HandBackForeverBox: 'handBackForeverBox',
  SetScreenSeat: 'setScreenSeat',
  GetScreenSeat: 'getScreenSeat',
  StartTeachRecording: 'startTeachRecording',
  StopTeachRecording: 'stopTeachRecording',
  GetTeachRecordingStatus: 'getTeachRecordingStatus',
  GetAgentTasks: 'getAgentTasks',
  CreateAgentTask: 'createAgentTask',
  UpdateAgentTask: 'updateAgentTask',
  DeleteAgentTask: 'deleteAgentTask',
  MarkAgentTaskDone: 'markAgentTaskDone',
  MarkAgentTaskRead: 'markAgentTaskRead',
  GetAgentAutomations: 'getAgentAutomations',
  ListAllAutomations: 'listAllAutomations',
  CreateAgentAutomation: 'createAgentAutomation',
  UpdateAgentAutomation: 'updateAgentAutomation',
  DeleteAgentAutomation: 'deleteAgentAutomation',
  RunAgentAutomationNow: 'runAgentAutomationNow',
  RerunAutomationFromCard: 'runAgentAutomationNow',
  ListRokBotActivityInbox: 'getActivityInbox',
  MarkAllRokBotActivityInboxRead: 'markAllActivityInboxRead',
  SetRokBotActivityInboxState: 'setActivityInboxState',
  GetAgentWorkflows: 'getAgentWorkflows',
  CreateAgentWorkflow: 'createAgentWorkflow',
  GetVoiceCall: 'getVoiceCall',
  RecordVoiceCall: 'recordVoiceCall',
  ListLibraryPins: 'listLibraryPins',
  SetLibraryPin: 'setLibraryPin',
  GetDocumentPayload: 'getDocumentPayload',
  SetRokBotMcpToolPermissions: 'SetRokBotMcpToolPermissions',
  GetRokBotMcpToolPermissions: 'GetRokBotMcpToolPermissions',
  ListBoxMcpServers: 'listBoxMcpServers',
};

function decodeConnectJsonBody(raw: Buffer): Record<string, unknown> {
  if (raw.length === 0) return {};
  // Connect streaming envelope: 1 byte flags + 4 byte big-endian length
  let slice = raw;
  if (raw.length >= 5 && (raw[0] === 0 || raw[0] === 1 || raw[0] === 2)) {
    const frameLen = raw.readUInt32BE(1);
    if (5 + frameLen <= raw.length) {
      slice = raw.subarray(5, 5 + frameLen);
    }
  }
  const text = slice.toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw badRequest('ConnectRPC request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export async function handleAiServerRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  auth: AuthContext,
  deps: AiServerDeps,
): Promise<boolean> {
  const match = /^\/aiserver\.v1\.([A-Za-z0-9_]+)\/([A-Za-z0-9_]+)$/.exec(pathname);
  if (!match) return false;
  if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
    throw new HttpError(405, 'ConnectRPC routes require POST');
  }

  const service = match[1]!;
  const method = match[2]!;
  const rawBody = await readBody(req, 16 * 1024 * 1024);
  let body: Record<string, unknown>;
  try {
    body = decodeConnectJsonBody(rawBody);
  } catch (err) {
    sendJson(res, 400, { code: 'invalid_argument', message: err instanceof Error ? err.message : 'invalid JSON' });
    return true;
  }

  try {
    if (service === 'ActivityInboxService') {
      if (method === 'ListActivityInbox' || method === 'ListRokBotActivityInbox') {
        sendJson(res, 200, await deps.rpc.dispatch('getActivityInbox', body, auth, req));
        return true;
      }
      if (method === 'MarkActivityRead') {
        sendJson(res, 200, await deps.rpc.dispatch('markActivityRead', body, auth, req));
        return true;
      }
      if (method === 'MarkAllActivityInboxRead' || method === 'MarkAllRokBotActivityInboxRead') {
        sendJson(res, 200, await deps.rpc.dispatch('markAllActivityInboxRead', body, auth, req));
        return true;
      }
      if (method === 'ResolveActivityItem') {
        sendJson(res, 200, await deps.rpc.dispatch('resolveActivityItem', body, auth, req));
        return true;
      }
      if (method === 'SetActivityInboxState' || method === 'SetRokBotActivityInboxState') {
        sendJson(res, 200, await deps.rpc.dispatch('setActivityInboxState', body, auth, req));
        return true;
      }
      throw notFound(`unknown ActivityInboxService method: ${method}`);
    }

    if (service === 'AutomationsService') {
      if (method === 'RerunFromCard' || method === 'RunNow') {
        const automationId =
          typeof body.automationId === 'string' && body.automationId.trim()
            ? body.automationId.trim()
            : typeof body.id === 'string' && body.id.trim()
              ? body.id.trim()
              : '';
        if (!automationId) {
          throw badRequest(`${method}: automationId is required`);
        }
        const row = deps.db.db
          .prepare('SELECT agent_id FROM automations WHERE id = ?')
          .get(automationId) as { agent_id: string } | undefined;
        if (!row) {
          throw notFound(`automation not found: ${automationId}`);
        }
        deps.auth.assertAgentAccess(auth, row.agent_id);
        await deps.rpc.dispatch(
          'runAgentAutomationNow',
          {
            ...body,
            id: row.agent_id,
            agentId: row.agent_id,
            automationId,
            triggerLabel: method === 'RerunFromCard' ? 'rerun' : 'manual',
          },
          auth,
          req,
        );
        sendJson(res, 200, { ok: true, id: automationId, automationId, agentId: row.agent_id, triggered: true });
        return true;
      }
      throw notFound(`unknown AutomationsService method: ${method}`);
    }

    if (service === 'RokBotService' || service === 'HostService') {
      const rpcName = ROKBOT_SERVICE_RPC_MAP[method];
      if (!rpcName) {
        throw notFound(`unknown ConnectRPC method: ${service}/${method}`);
      }
      const normalizedArgs: Record<string, unknown> = { ...body };
      if (!normalizedArgs.id && typeof normalizedArgs.agentId === 'string') {
        normalizedArgs.id = normalizedArgs.agentId;
      }
      if (method === 'RerunAutomationFromCard') {
        const automationId =
          typeof normalizedArgs.automationId === 'string' && normalizedArgs.automationId.trim()
            ? normalizedArgs.automationId.trim()
            : '';
        if (!normalizedArgs.id && automationId) {
          const row = deps.db.db
            .prepare('SELECT agent_id FROM automations WHERE id = ?')
            .get(automationId) as { agent_id: string } | undefined;
          if (!row) throw notFound(`automation not found: ${automationId}`);
          normalizedArgs.id = row.agent_id;
          normalizedArgs.agentId = row.agent_id;
        }
        if (!normalizedArgs.triggerLabel) {
          normalizedArgs.triggerLabel = 'rerun';
        }
      }
      const result = await deps.rpc.dispatch(rpcName, normalizedArgs, auth, req);
      sendJson(res, 200, result === null ? { ok: true } : result);
      return true;
    }

    throw notFound(`unknown ConnectRPC service: aiserver.v1.${service}`);
  } catch (err) {
    if (err instanceof HttpError) {
      const code =
        err.status === 400
          ? 'invalid_argument'
          : err.status === 401
            ? 'unauthenticated'
            : err.status === 403
              ? 'permission_denied'
              : err.status === 404
                ? 'not_found'
                : 'internal';
      sendJson(res, err.status, { code, message: err.message });
      return true;
    }
    throw err;
  }
}
