import { z } from 'zod';
import {
  AgentSummarySchema,
  type AgentSummary,
  type CreateAgentRequest,
  type CreateGroupRequest,
  DeleteAgentsResponseSchema,
  type DeleteAgentsResponse,
  HostSettingsSchema,
  type HostSettings,
  SearchAgentsResponseSchema,
  type SearchAgentsResponse,
  SearchMessagesResponseSchema,
  type SearchMessagesRequest,
  type SearchMessagesResponse,
  type SetGroupMembersRequest,
  type UpdateAgentRequest,
} from '../schemas/agent.js';
import {
  ChangePasswordResponseSchema,
  type ChangePasswordRequest,
  type ChangePasswordResponse,
  ConnectPairResponseSchema,
  type ConnectPairRequest,
  type ConnectPairResponse,
  ConnectStatusResponseSchema,
  type ConnectStatusResponse,
  HealthResponseSchema,
  type HealthResponse,
  HostErrorResponseSchema,
  LocalStatusResponseSchema,
  type LocalStatusResponse,
  NotificationSettingsSchema,
  type NotificationSettings,
  UserDevicesListResponseSchema,
  type UserDevicesListResponse,
  UserProfileSchema,
  type UserProfile,
} from '../schemas/common.js';
import {
  ActiveIncomingCallResponseSchema,
  type ActiveIncomingCallResponse,
  AutomationRunsPageSchema,
  type AutomationRunsPage,
  AutomationSummarySchema,
  type AutomationSummary,
  CanvasDetailResponseSchema,
  type CanvasDetailResponse,
  CanvasListResponseSchema,
  type CanvasListResponse,
  type CanvasVisibility,
  type CreateCanvasRequest,
  type CreateLibraryDocRequest,
  type CreateLibraryLinkRequest,
  ForeverBoxStatusResponseSchema,
  type ForeverBoxStatusResponse,
  GetVoiceCallResponseSchema,
  type GetVoiceCallResponse,
  InlineCompletionResponseSchema,
  type InlineCompletionResponse,
  LibraryDocDetailResponseSchema,
  type LibraryDocDetailResponse,
  LibraryDocsListResponseSchema,
  type LibraryDocsListResponse,
  LibraryLinksResponseSchema,
  type LibraryLinksResponse,
  LibraryPagesResponseSchema,
  type LibraryPagesResponse,
  LibraryPinsResponseSchema,
  type LibraryPinsResponse,
  LibraryUnifiedResponseSchema,
  type LibraryUnifiedResponse,
  LinkPreviewResponseSchema,
  type LinkPreviewRequest,
  type LinkPreviewResponse,
  PluginCommandResponseSchema,
  type PluginCommandRequest,
  type PluginCommandResponse,
  PluginListResponseSchema,
  type PluginListResponse,
  type RecordVoiceCallRequest,
  type SetLibraryPinRequest,
  SkillDiffResponseSchema,
  type SkillDiffResponse,
  SkillReviewsResponseSchema,
  type SkillReviewsResponse,
  SkillsListResponseSchema,
  type SkillsListResponse,
  SuggestionHabitsResponseSchema,
  type SuggestionHabitsResponse,
  SuggestionsResponseSchema,
  type SuggestionsRequest,
  SuggestionsSettingsSchema,
  type SuggestionsResponse,
  type SuggestionsSettings,
  type UpdateCanvasRequest,
  type UpdateLibraryDocRequest,
  type UploadAttachmentChunkRequest,
  type UploadAttachmentRequest,
  VoiceOptionsResponseSchema,
  type VoiceOptionsResponse,
  VoicePreferenceResponseSchema,
  type VoicePreferenceRequest,
  type VoicePreferenceResponse,
  VoiceReplayResponseSchema,
  type VoiceReplayRequest,
  type VoiceReplayResponse,
  VoiceSessionResponseSchema,
  type VoiceSessionRequest,
  type VoiceSessionResponse,
  VoiceStatusResponseSchema,
  type VoiceStatusResponse,
  type VoiceTransferRequest,
  VoiceTransferResponseSchema,
  type VoiceTransferResponse,
  VoiceTranscriptionResponseSchema,
  type VoiceTranscriptionRequest,
  type VoiceTranscriptionResponse,
  WorkflowSummarySchema,
  type WorkflowSummary,
} from '../schemas/features.js';
import {
  type CreateSecretRequest,
  ListSecretsResponseSchema,
  type ListSecretsResponse,
  RevealSecretResponseSchema,
  type RevealSecretResponse,
  SecretMutationResponseSchema,
  type SecretMutationResponse,
  type UpdateSecretRequest,
} from '../schemas/vault.js';
import {
  type AgentMemoryPolicy,
  type CreateMemoryItemRequest,
  MemoryDocumentResponseSchema,
  type MemoryDocumentResponse,
  MemoryDreamResponseSchema,
  type MemoryDreamResponse,
  MemoryExtractResponseSchema,
  type MemoryExtractResponse,
  MemoryItemMutationResponseSchema,
  type MemoryItemMutationResponse,
  MemoryItemsListResponseSchema,
  type MemoryItemsListResponse,
  MemoryProvidersListResponseSchema,
  type MemoryProvidersListResponse,
  type UpdateMemoryItemRequest,
} from '../schemas/memory.js';
import {
  type ExportBotTemplateRequest,
  type ImportBotTemplateRequest,
  TemplateDetailResponseSchema,
  type TemplateDetailResponse,
  TemplateListResponseSchema,
  type TemplateListResponse,
} from '../schemas/templates.js';
import {
  AgentProgressSnapshotResponseSchema,
  type AgentProgressSnapshotResponse,
  MainAgentResponseSchema,
  type MainAgentResponse,
  ProactiveHistoryResponseSchema,
  type ProactiveHistoryResponse,
  ProactiveSettingsBundleSchema,
  type ProactiveSettingsBundle,
  type TaskMutateRequest,
  TaskProgressOverviewResponseSchema,
  type TaskProgressOverviewResponse,
  ThreadsListResponseSchema,
  type ThreadsListResponse,
  TraysListResponseSchema,
  type TraysListResponse,
} from '../schemas/parity.js';
import {
  LocalModelResponseSchema,
  type LocalModelResponse,
  ModelCatalogResponseSchema,
  type ModelCatalogResponse,
  type ModelRoutingConfig,
  ModelTestResponseSchema,
  type ModelTestResponse,
  UsageReportResponseSchema,
  type UsageReportResponse,
} from '../schemas/model-usage.js';
import {
  type ApprovalType,
  type BranchConversationRequest,
  EditMessageResponseSchema,
  type EditMessageRequest,
  type EditMessageResponse,
  RegenerateMessageResponseSchema,
  type RegenerateMessageRequest,
  type RegenerateMessageResponse,
  type ResolveApprovalRequest,
  SendPromptResponseSchema,
  type SendPromptRequest,
  type SendPromptResponse,
  type SubmitUserFormRequest,
  TranscriptWindowResponseSchema,
  type TranscriptWindowRequest,
  type TranscriptWindowResponse,
} from '../schemas/transcript.js';

export class HostApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly webLoginUrl?: string;
  readonly body: unknown;

  constructor(
    message: string,
    status: number,
    options: { code?: string; webLoginUrl?: string; body?: unknown } = {},
  ) {
    super(message);
    this.name = 'HostApiError';
    this.status = status;
    this.code = options.code;
    this.webLoginUrl = options.webLoginUrl;
    this.body = options.body;
  }
}

export interface HostHttpClientOptions {
  baseUrl: string;
  token?: string;
  adminPassword?: string;
  clientLabel?: string;
  slimAvatars?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  validateResponses?: boolean;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export interface UsageReportQuery {
  timeZone?: string;
  range?: 'today' | '7d' | '30d' | 'all' | 'custom';
  from?: string;
  to?: string;
  model?: string;
  provider?: string;
  profile?: string;
  kind?: string;
  agent?: string;
  status?: string;
  offset?: number;
  limit?: number;
}

const APPROVAL_RPC_MAP: Record<ApprovalType, string> = {
  'auto-review-approval': 'resolveAutoReviewApproval',
  'local-tool-permission': 'resolveLocalToolPermission',
  'connector-grant': 'resolveConnectorGrant',
  'virtual-card-approval': 'resolveVirtualCardApproval',
  'meeting-join-consent': 'resolveAutoReviewApproval',
  'cookie-origin-approval': 'resolveAutoReviewApproval',
  'publish-approval': 'resolveAutoReviewApproval',
  'x-money-challenge': 'respondToWidget',
  'credential-request': 'resolveCredentialRequest',
};

function extractErrorMessage(parsed: unknown, status: number): {
  message: string;
  code?: string;
  webLoginUrl?: string;
} {
  const errParsed = HostErrorResponseSchema.safeParse(parsed);
  if (errParsed.success) {
    const rawErr = errParsed.data.error;
    const msg =
      typeof rawErr === 'string'
        ? rawErr
        : rawErr && typeof rawErr === 'object' && typeof rawErr.error === 'string'
          ? rawErr.error
          : errParsed.data.message;
    return {
      message: msg && msg.length > 0 ? msg : `HTTP ${status}`,
      code: errParsed.data.code,
      webLoginUrl: errParsed.data.webLoginUrl,
    };
  }
  return {
    message: typeof parsed === 'string' && parsed.length > 0 ? parsed : `HTTP ${status}`,
  };
}

/**
 * Cleanroom HTTP client for the RokBot Host RPC and REST APIs.
 */
export class HostHttpClient {
  private readonly baseUrl: string;
  private token?: string;
  private adminPassword?: string;
  private readonly clientLabel?: string;
  private readonly slimAvatars: boolean;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly validateResponses: boolean;

  constructor(options: HostHttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.adminPassword = options.adminPassword;
    this.clientLabel = options.clientLabel;
    this.slimAvatars = options.slimAvatars ?? true;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.validateResponses = options.validateResponses ?? true;
  }

  setToken(token: string | undefined): void {
    this.token = token;
  }

  setAdminPassword(password: string | undefined): void {
    this.adminPassword = password;
  }

  private buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
    const base = new URL(`${this.baseUrl}/`);
    const url = new URL(path.startsWith('/') ? path : `/${path}`, base);
    if (url.origin !== base.origin) {
      throw new Error(`Refusing cross-origin request path: ${path}`);
    }
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== '') {
          url.searchParams.set(k, String(v));
        }
      }
    }
    return url.toString();
  }

  private composeSignal(options?: RequestOptions): AbortSignal | undefined {
    const timeout = options?.timeoutMs ?? this.timeoutMs;
    const timeoutSignal = Number.isFinite(timeout) && timeout > 0 ? AbortSignal.timeout(timeout) : undefined;
    if (options?.signal && timeoutSignal) {
      return AbortSignal.any([options.signal, timeoutSignal]);
    }
    return options?.signal ?? timeoutSignal;
  }

  async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options: RequestOptions & {
      body?: unknown;
      query?: Record<string, string | number | undefined>;
      schema?: z.ZodType<T>;
      auth?: boolean;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(this.clientLabel ? { 'x-rokbot-client': this.clientLabel } : {}),
      ...(this.slimAvatars ? { 'x-sand-slim-avatars': '1' } : {}),
      ...(options.headers ?? {}),
    };

    if (options.auth !== false && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (this.adminPassword) {
      headers['x-rokbot-admin-password'] = this.adminPassword;
    }

    let payload: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(options.body);
    }

    const res = await this.fetchImpl(this.buildUrl(path, options.query), {
      method,
      headers,
      body: payload,
      signal: this.composeSignal(options),
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const { message, code, webLoginUrl } = extractErrorMessage(parsed, res.status);
      throw new HostApiError(message, res.status, {
        code,
        webLoginUrl,
        body: parsed,
      });
    }

    if (this.validateResponses && options.schema) {
      return options.schema.parse(parsed);
    }
    return parsed as T;
  }

  // Health & Auth Login
  health(options?: RequestOptions): Promise<HealthResponse> {
    return this.request('GET', '/health', { ...options, auth: false, schema: HealthResponseSchema });
  }

  login(body: ConnectPairRequest, options?: RequestOptions): Promise<ConnectPairResponse> {
    return this.request('POST', '/connect/login', {
      ...options,
      auth: false,
      body,
      schema: ConnectPairResponseSchema,
    });
  }

  pair(body: ConnectPairRequest, options?: RequestOptions): Promise<ConnectPairResponse> {
    return this.request('POST', '/connect/pair', {
      ...options,
      auth: false,
      body,
      schema: ConnectPairResponseSchema,
    });
  }

  connectStatus(options?: RequestOptions): Promise<ConnectStatusResponse> {
    return this.request('GET', '/connect/status', {
      ...options,
      schema: ConnectStatusResponseSchema,
    });
  }

  localStatus(options?: RequestOptions): Promise<LocalStatusResponse> {
    return this.request('GET', '/local/status', {
      ...options,
      schema: LocalStatusResponseSchema,
    });
  }

  // Agents & Groups
  async listAgents(
    options?: RequestOptions & { viewAsUserId?: string },
  ): Promise<AgentSummary[]> {
    const viewAsUserId = options?.viewAsUserId;
    const raw = await this.request('POST', '/api/listAgents', {
      ...options,
      body: viewAsUserId ? { viewAsUserId } : {},
      schema: z.union([
        z.array(AgentSummarySchema),
        z.object({ agents: z.array(AgentSummarySchema) }),
      ]),
    });
    return Array.isArray(raw) ? raw : raw.agents;
  }

  getAgent(
    id: string,
    options?: RequestOptions & { viewAsUserId?: string },
  ): Promise<AgentSummary> {
    const viewAsUserId = options?.viewAsUserId;
    return this.request('POST', '/api/getAgent', {
      ...options,
      body: { id, ...(viewAsUserId ? { viewAsUserId } : {}) },
      schema: AgentSummarySchema,
    });
  }

  listAdminTenants(options?: RequestOptions): Promise<{
    ok: boolean;
    tenants: Array<{
      id: string;
      username: string;
      displayName: string;
      role: 'admin' | 'member';
      botCount: number;
    }>;
  }> {
    return this.request('GET', '/local/admin/tenants', {
      ...options,
    });
  }

  createAgent(
    body: CreateAgentRequest,
    options?: RequestOptions,
  ): Promise<{ agent: AgentSummary; transcript: unknown[] }> {
    return this.request('POST', '/api/createAgent', {
      ...options,
      body,
      schema: z.object({ agent: AgentSummarySchema, transcript: z.array(z.unknown()) }),
    });
  }

  createGroup(
    body: CreateGroupRequest,
    options?: RequestOptions,
  ): Promise<{ agent: AgentSummary; transcript: unknown[] }> {
    return this.request('POST', '/api/createGroup', {
      ...options,
      body,
      schema: z.object({ agent: AgentSummarySchema, transcript: z.array(z.unknown()) }),
    });
  }

  setGroupMembers(
    body: SetGroupMembersRequest,
    options?: RequestOptions,
  ): Promise<{ agent: AgentSummary }> {
    return this.request('POST', '/api/setGroupMembers', {
      ...options,
      body,
      schema: z.object({ agent: AgentSummarySchema }),
    });
  }

  updateAgent(body: UpdateAgentRequest, options?: RequestOptions): Promise<AgentSummary> {
    return this.request('POST', '/api/updateAgent', {
      ...options,
      body,
      schema: AgentSummarySchema,
    });
  }

  deleteAgents(ids: string[], options?: RequestOptions): Promise<DeleteAgentsResponse> {
    return this.request('POST', '/api/deleteAgents', {
      ...options,
      body: { ids },
      schema: DeleteAgentsResponseSchema,
    });
  }

  setAgentUnread(id: string, unread: boolean, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', '/api/setAgentUnread', {
      ...options,
      body: { id, unread },
    });
  }

  markAgentRead(id: string, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', '/api/markAgentRead', {
      ...options,
      body: { id },
    });
  }

  markAgentViewed(id: string, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', '/api/markAgentViewed', {
      ...options,
      body: { id },
    });
  }

  searchAgents(
    query: string,
    limit?: number,
    options?: RequestOptions,
  ): Promise<SearchAgentsResponse> {
    return this.request('POST', '/api/searchAgents', {
      ...options,
      body: { query, ...(limit !== undefined ? { limit } : {}) },
      schema: SearchAgentsResponseSchema,
    });
  }

  searchMedia(
    params: { query?: string; agentId?: string; kinds?: string[]; limit?: number; cursor?: string },
    options?: RequestOptions,
  ): Promise<unknown> {
    return this.request('POST', '/api/searchMedia', {
      ...options,
      body: params,
    });
  }

  searchMessages(
    body: SearchMessagesRequest,
    options?: RequestOptions,
  ): Promise<SearchMessagesResponse> {
    return this.request('POST', '/api/searchMessages', {
      ...options,
      body,
      schema: SearchMessagesResponseSchema,
    });
  }

  searchConversation(
    agentId: string,
    query: string,
    limit?: number,
    options?: RequestOptions,
  ): Promise<SearchMessagesResponse> {
    return this.request('POST', '/api/searchConversation', {
      ...options,
      body: { agentId, query, ...(limit !== undefined ? { limit } : {}) },
      schema: SearchMessagesResponseSchema,
    });
  }

  searchFiles(
    params: { query?: string; agentId?: string; kinds?: string[]; limit?: number; cursor?: string },
    options?: RequestOptions,
  ): Promise<unknown> {
    return this.request('POST', '/api/searchFiles', {
      ...options,
      body: params,
    });
  }

  // Transcript & Messaging
  openAgentWindowed(
    body: TranscriptWindowRequest,
    options?: RequestOptions,
  ): Promise<TranscriptWindowResponse> {
    return this.request('POST', '/api/openAgentWindowed', {
      ...options,
      body,
      schema: TranscriptWindowResponseSchema,
    });
  }

  getAgentTranscriptTail(
    body: TranscriptWindowRequest & { viewAsUserId?: string },
    options?: RequestOptions,
  ): Promise<TranscriptWindowResponse> {
    return this.request('POST', '/api/getAgentTranscriptTail', {
      ...options,
      body,
      schema: TranscriptWindowResponseSchema,
    });
  }

  getAgentTranscriptWindow(
    body: TranscriptWindowRequest & { viewAsUserId?: string },
    options?: RequestOptions,
  ): Promise<TranscriptWindowResponse> {
    return this.request('POST', '/api/getAgentTranscriptWindow', {
      ...options,
      body,
      schema: TranscriptWindowResponseSchema,
    });
  }

  sendPrompt(body: SendPromptRequest, options?: RequestOptions): Promise<SendPromptResponse> {
    return this.request('POST', '/api/sendPrompt', {
      ...options,
      body,
      schema: SendPromptResponseSchema,
    });
  }

  promptAcceptanceStatus(
    clientNonce: string,
    agentId?: string,
    options?: RequestOptions,
  ): Promise<SendPromptResponse> {
    return this.request('POST', '/api/promptAcceptanceStatus', {
      ...options,
      body: { clientNonce, ...(agentId ? { agentId } : {}) },
      schema: SendPromptResponseSchema,
    });
  }

  interruptAgentRun(id: string, options?: RequestOptions): Promise<{ accepted: boolean }> {
    return this.request('POST', '/api/interruptAgentRun', {
      ...options,
      body: { id },
      schema: z.object({ accepted: z.boolean() }),
    });
  }

  listMessages(
    agentId: string,
    limit?: number,
    options?: RequestOptions,
  ): Promise<{ ok: boolean; agentId: string; messages: unknown[] }> {
    return this.request('GET', '/local/messages', {
      ...options,
      query: { agentId, ...(limit !== undefined ? { limit } : {}) },
    });
  }

  editMessage(
    body: EditMessageRequest,
    options?: RequestOptions,
  ): Promise<EditMessageResponse> {
    return this.request('POST', '/api/editMessage', {
      ...options,
      body,
      schema: EditMessageResponseSchema,
    });
  }

  regenerateMessage(
    body: RegenerateMessageRequest,
    options?: RequestOptions,
  ): Promise<RegenerateMessageResponse> {
    return this.request('POST', '/api/regenerateMessage', {
      ...options,
      body,
      schema: RegenerateMessageResponseSchema,
    });
  }

  rollBackConversation(
    id: string,
    toEntryId: string,
    options?: RequestOptions,
  ): Promise<unknown> {
    return this.request('POST', '/api/rollBackConversation', {
      ...options,
      body: { id, toEntryId },
    });
  }

  branchConversation(
    body: BranchConversationRequest,
    options?: RequestOptions,
  ): Promise<{ ok: boolean; agent: AgentSummary; transcript: unknown[] }> {
    return this.request('POST', '/api/branchConversation', {
      ...options,
      body,
      schema: z.object({
        ok: z.boolean(),
        agent: AgentSummarySchema,
        transcript: z.array(z.unknown()),
      }),
    });
  }

  deleteMessages(
    agentId: string,
    ids: string[],
    options?: RequestOptions,
  ): Promise<{ ok: boolean; agentId: string; deletedIds: string[]; remainingCount: number }> {
    return this.request('POST', '/local/messages/delete', {
      ...options,
      body: { agentId, ids },
      schema: z.object({
        ok: z.boolean(),
        agentId: z.string(),
        deletedIds: z.array(z.string()),
        remainingCount: z.number().int().nonnegative(),
      }),
    });
  }

  // Approvals & Forms
  resolveAutoReviewApproval(
    body: Omit<ResolveApprovalRequest, 'approvalType'>,
    options?: RequestOptions,
  ): Promise<unknown> {
    const requestId = body.requestId?.trim() || body.entryId;
    const decision = body.decision === 'allow-once' ? 'allow' : body.decision;
    const resolution =
      body.decision === 'deny' ? 'denied' : body.decision === 'always' ? 'always' : 'approved';
    return this.request('POST', '/api/resolveAutoReviewApproval', {
      ...options,
      body: {
        agentId: body.agentId,
        entryId: body.entryId,
        requestId,
        decision,
        resolution,
      },
    });
  }

  resolveApproval(body: ResolveApprovalRequest, options?: RequestOptions): Promise<unknown> {
    const rpcMethod = APPROVAL_RPC_MAP[body.approvalType] ?? 'resolveAutoReviewApproval';
    const requestId = body.requestId?.trim() || body.entryId;
    const rawDecision = body.decision;
    let decision: string = rawDecision;
    let resolution: string;
    if (rpcMethod === 'resolveAutoReviewApproval') {
      if (decision === 'allow-once') decision = 'allow';
      resolution = rawDecision === 'deny' ? 'denied' : rawDecision === 'always' ? 'always' : 'approved';
    } else if (rpcMethod === 'resolveLocalToolPermission') {
      if (decision === 'allow') decision = 'allow-once';
      resolution =
        rawDecision === 'deny' ? 'deny' : rawDecision === 'always' ? 'always' : 'allow-once';
    } else if (rpcMethod === 'resolveConnectorGrant') {
      if (decision === 'allow') decision = 'allow-once';
      resolution =
        rawDecision === 'deny'
          ? 'skipped'
          : rawDecision === 'always'
            ? 'always_this_bot'
            : 'allowed';
    } else if (rpcMethod === 'resolveVirtualCardApproval') {
      if (decision === 'allow') decision = 'allow-once';
      resolution = rawDecision === 'deny' ? 'denied' : 'approved';
    } else {
      resolution = rawDecision === 'deny' ? 'denied' : 'approved';
    }
    return this.request('POST', `/api/${rpcMethod}`, {
      ...options,
      body: {
        agentId: body.agentId,
        entryId: body.entryId,
        requestId,
        decision,
        resolution,
      },
    });
  }

  submitUserForm(body: SubmitUserFormRequest, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', '/api/submitUserForm', {
      ...options,
      body,
    });
  }

  submitForm(body: SubmitUserFormRequest, options?: RequestOptions): Promise<unknown> {
    return this.submitUserForm(body, options);
  }

  // Settings & ForeverBox
  getHostSettings(options?: RequestOptions): Promise<HostSettings> {
    return this.request('POST', '/api/getHostSettings', {
      ...options,
      body: {},
      schema: HostSettingsSchema,
    });
  }

  setHostSettings(patch: Partial<HostSettings>, options?: RequestOptions): Promise<HostSettings> {
    return this.request('POST', '/api/setHostSettings', {
      ...options,
      body: patch,
      schema: HostSettingsSchema,
    });
  }

  getForeverBoxStatus(
    id: string,
    options?: RequestOptions,
  ): Promise<ForeverBoxStatusResponse> {
    return this.request('POST', '/api/getForeverBoxStatus', {
      ...options,
      body: { id },
      schema: ForeverBoxStatusResponseSchema,
    });
  }

  ensureForeverBox(id: string, options?: RequestOptions): Promise<ForeverBoxStatusResponse> {
    return this.request('POST', '/api/ensureForeverBox', {
      ...options,
      body: { id },
      schema: ForeverBoxStatusResponseSchema,
    });
  }

  // Attachments
  uploadAttachment(
    body: UploadAttachmentRequest,
    options?: RequestOptions,
  ): Promise<{ path: string }> {
    return this.request('POST', '/api/uploadAttachment', {
      ...options,
      body,
      schema: z.object({ path: z.string() }),
    });
  }

  uploadAttachmentChunk(
    body: UploadAttachmentChunkRequest,
    options?: RequestOptions,
  ): Promise<{ committedPath?: string }> {
    return this.request('POST', '/api/uploadAttachmentChunk', {
      ...options,
      body,
      schema: z.object({ committedPath: z.string().optional() }),
    });
  }

  readAttachmentChunk(
    agentId: string,
    path: string,
    offset: number,
    length: number,
    options?: RequestOptions,
  ): Promise<{ bytesBase64: string; totalSize: number; mime: string }> {
    return this.request('POST', '/api/readAttachmentChunk', {
      ...options,
      body: { agentId, path, offset, length },
      schema: z.object({
        bytesBase64: z.string(),
        totalSize: z.number().int().nonnegative(),
        mime: z.string(),
      }),
    });
  }

  readAttachmentImage(path: string, options?: RequestOptions): Promise<{ dataUrl: string }> {
    return this.request('POST', '/api/readAttachmentImage', {
      ...options,
      body: { path },
      schema: z.object({ dataUrl: z.string() }),
    });
  }

  // Models & Usage
  getModelConfig(options?: RequestOptions): Promise<LocalModelResponse> {
    return this.request('GET', '/local/model', {
      ...options,
      schema: LocalModelResponseSchema,
    });
  }

  updateModelConfig(
    config: ModelRoutingConfig,
    options?: RequestOptions,
  ): Promise<LocalModelResponse> {
    return this.request('PUT', '/local/model', {
      ...options,
      body: config,
      schema: LocalModelResponseSchema,
    });
  }

  fetchModelCatalog(
    body: { providerId?: string; provider?: unknown },
    options?: RequestOptions,
  ): Promise<ModelCatalogResponse> {
    return this.request('POST', '/local/model/catalog', {
      ...options,
      body,
      schema: ModelCatalogResponseSchema,
    });
  }

  testModelConfig(
    body: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<ModelTestResponse> {
    return this.request('POST', '/local/model/test', {
      ...options,
      body,
      schema: ModelTestResponseSchema,
    });
  }

  getUsageReport(
    query: UsageReportQuery = {},
    options?: RequestOptions,
  ): Promise<UsageReportResponse> {
    return this.request('GET', '/local/usage/report', {
      ...options,
      query: { ...query },
      schema: UsageReportResponseSchema,
    });
  }

  // Automations, Workflows, Plugins, Canvas, Voice, Suggestions
  getAgentAutomations(id: string, options?: RequestOptions): Promise<AutomationSummary[]> {
    return this.request('POST', '/api/getAgentAutomations', {
      ...options,
      body: { id },
      schema: z.array(AutomationSummarySchema),
    });
  }

  getAgentWorkflows(id: string, options?: RequestOptions): Promise<WorkflowSummary[]> {
    return this.request('POST', '/api/getAgentWorkflows', {
      ...options,
      body: { id },
      schema: z.array(WorkflowSummarySchema),
    });
  }

  listPlugins(options?: RequestOptions): Promise<PluginListResponse> {
    return this.request('GET', '/local/plugins', {
      ...options,
      schema: PluginListResponseSchema,
    });
  }

  sendPluginCommand(
    machineId: string,
    pluginId: string,
    body: PluginCommandRequest,
    options?: RequestOptions,
  ): Promise<PluginCommandResponse> {
    const path = `/local/plugins/${encodeURIComponent(machineId)}/${encodeURIComponent(pluginId)}/command`;
    return this.request('POST', path, {
      ...options,
      body,
      schema: PluginCommandResponseSchema,
    });
  }

  listCanvases(agentId: string, options?: RequestOptions): Promise<CanvasListResponse> {
    return this.request('GET', '/local/canvases', {
      ...options,
      query: { agentId },
      schema: CanvasListResponseSchema,
    });
  }

  setCanvasVisibility(
    canvasId: string,
    visibility: CanvasVisibility,
    options?: RequestOptions,
  ): Promise<CanvasDetailResponse> {
    return this.request('POST', `/local/canvases/${encodeURIComponent(canvasId)}/visibility`, {
      ...options,
      body: { visibility },
      schema: CanvasDetailResponseSchema,
    });
  }

  createVoiceSession(
    body: VoiceSessionRequest,
    options?: RequestOptions,
  ): Promise<VoiceSessionResponse> {
    return this.request('POST', '/local/voice/session', {
      ...options,
      body,
      schema: VoiceSessionResponseSchema,
    });
  }

  getVoiceStatus(options?: RequestOptions): Promise<VoiceStatusResponse> {
    return this.request('GET', '/local/voice/status', {
      ...options,
      schema: VoiceStatusResponseSchema,
    });
  }

  getActiveIncomingCall(options?: RequestOptions): Promise<ActiveIncomingCallResponse> {
    return this.request('GET', '/local/voice/incoming', {
      ...options,
      schema: ActiveIncomingCallResponseSchema,
    });
  }

  respondIncomingCall(
    callId: string,
    action: 'accept' | 'decline',
    options?: RequestOptions,
  ): Promise<{ ok: boolean; callId: string; status: string }> {
    return this.request('POST', `/local/voice/incoming/${encodeURIComponent(callId)}/respond`, {
      ...options,
      body: { action },
    });
  }

  triggerProactiveCall(
    agentId: string,
    body: { reason?: string; openingLine?: string; urgent?: boolean; test?: boolean } = {},
    options?: RequestOptions,
  ): Promise<unknown> {
    return this.request('POST', `/local/agents/${encodeURIComponent(agentId)}/proactive-call`, {
      ...options,
      body,
    });
  }

  transcribeAudio(
    body: VoiceTranscriptionRequest,
    options?: RequestOptions,
  ): Promise<VoiceTranscriptionResponse> {
    return this.request('POST', '/local/audio/transcriptions', {
      ...options,
      body,
      schema: VoiceTranscriptionResponseSchema,
    });
  }

  getSuggestions(
    body: SuggestionsRequest,
    options?: RequestOptions,
  ): Promise<SuggestionsResponse> {
    return this.request('POST', '/local/suggestions', {
      ...options,
      body,
      schema: SuggestionsResponseSchema,
    });
  }

  prefetchSuggestions(
    body: Omit<SuggestionsRequest, 'prefetch'>,
    options?: RequestOptions,
  ): Promise<{ accepted: boolean; cached?: boolean; agentId?: string; requestId?: string }> {
    return this.request('POST', '/local/suggestions', {
      ...options,
      body: { ...body, prefetch: true },
    });
  }

  getInlineCompletion(
    body: { agentId: string; text: string; locale?: string },
    options?: RequestOptions,
  ): Promise<InlineCompletionResponse> {
    return this.request('POST', '/local/suggestions/complete', {
      ...options,
      body,
      schema: InlineCompletionResponseSchema,
    });
  }

  getSuggestionsSettings(options?: RequestOptions): Promise<SuggestionsSettings> {
    return this.request('GET', '/local/suggestions/settings', {
      ...options,
      schema: SuggestionsSettingsSchema,
    });
  }

  updateSuggestionsSettings(
    patch: Partial<SuggestionsSettings>,
    options?: RequestOptions,
  ): Promise<SuggestionsSettings> {
    return this.request('PUT', '/local/suggestions/settings', {
      ...options,
      body: patch,
      schema: SuggestionsSettingsSchema,
    });
  }

  listQuickPhrases(options?: RequestOptions): Promise<{ ok: boolean; quickPhrases: { id: string; text: string }[] }> {
    return this.request('GET', '/local/suggestions/phrases', { ...options });
  }

  createQuickPhrase(text: string, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', '/local/suggestions/phrases', { ...options, body: { text } });
  }

  updateQuickPhrase(id: string, text: string, options?: RequestOptions): Promise<unknown> {
    return this.request('PUT', `/local/suggestions/phrases/${encodeURIComponent(id)}`, {
      ...options,
      body: { text },
    });
  }

  deleteQuickPhrase(id: string, options?: RequestOptions): Promise<unknown> {
    return this.request('DELETE', `/local/suggestions/phrases/${encodeURIComponent(id)}`, { ...options });
  }

  reorderQuickPhrases(ids: string[], options?: RequestOptions): Promise<unknown> {
    return this.request('PUT', '/local/suggestions/phrases/reorder', { ...options, body: { ids } });
  }

  sendSuggestionFeedback(
    body: { action: 'tap' | 'dismiss'; agentId?: string; text?: string; shown?: string[] },
    options?: RequestOptions,
  ): Promise<{ recorded: boolean }> {
    return this.request('POST', '/local/suggestions/feedback', { ...options, body });
  }

  listSuggestionHabits(options?: RequestOptions): Promise<SuggestionHabitsResponse> {
    return this.request('GET', '/local/suggestions/habits', {
      ...options,
      schema: SuggestionHabitsResponseSchema,
    });
  }

  clearSuggestionHabits(options?: RequestOptions): Promise<{ ok?: boolean; cleared: boolean }> {
    return this.request('DELETE', '/local/suggestions/habits', { ...options });
  }

  // Canvas CRUD, Library Pins & Docs
  createCanvas(body: CreateCanvasRequest, options?: RequestOptions): Promise<CanvasDetailResponse> {
    return this.request('POST', '/local/canvases', {
      ...options,
      body,
      schema: CanvasDetailResponseSchema,
    });
  }

  getCanvas(canvasId: string, options?: RequestOptions): Promise<CanvasDetailResponse> {
    return this.request('GET', `/local/canvases/${encodeURIComponent(canvasId)}`, {
      ...options,
      schema: CanvasDetailResponseSchema,
    });
  }

  updateCanvas(
    canvasId: string,
    body: UpdateCanvasRequest,
    options?: RequestOptions,
  ): Promise<CanvasDetailResponse> {
    return this.request('PATCH', `/local/canvases/${encodeURIComponent(canvasId)}`, {
      ...options,
      body,
      schema: CanvasDetailResponseSchema,
    });
  }

  deleteCanvas(canvasId: string, options?: RequestOptions): Promise<{ ok: boolean; canvasId: string }> {
    return this.request('DELETE', `/local/canvases/${encodeURIComponent(canvasId)}`, { ...options });
  }

  listLibraryPins(agentId: string, options?: RequestOptions): Promise<LibraryPinsResponse> {
    return this.request('GET', '/local/library/pins', {
      ...options,
      query: { agentId },
      schema: LibraryPinsResponseSchema,
    });
  }

  setLibraryPin(body: SetLibraryPinRequest, options?: RequestOptions): Promise<LibraryPinsResponse> {
    return this.request('PUT', '/local/library/pins', {
      ...options,
      body,
      schema: LibraryPinsResponseSchema,
    });
  }

  deleteLibraryPin(pinId: string, options?: RequestOptions): Promise<{ ok: boolean; id: string }> {
    return this.request('DELETE', `/local/library/pins/${encodeURIComponent(pinId)}`, { ...options });
  }

  listDocs(agentId: string, options?: RequestOptions): Promise<LibraryDocsListResponse> {
    return this.request('GET', '/local/docs', {
      ...options,
      query: { agentId },
      schema: LibraryDocsListResponseSchema,
    });
  }

  createDoc(body: CreateLibraryDocRequest, options?: RequestOptions): Promise<LibraryDocDetailResponse> {
    return this.request('POST', '/local/docs', {
      ...options,
      body,
      schema: LibraryDocDetailResponseSchema,
    });
  }

  getDoc(docId: string, options?: RequestOptions): Promise<LibraryDocDetailResponse> {
    return this.request('GET', `/local/docs/${encodeURIComponent(docId)}`, {
      ...options,
      schema: LibraryDocDetailResponseSchema,
    });
  }

  updateDoc(
    docId: string,
    body: UpdateLibraryDocRequest,
    options?: RequestOptions,
  ): Promise<LibraryDocDetailResponse> {
    return this.request('PATCH', `/local/docs/${encodeURIComponent(docId)}`, {
      ...options,
      body,
      schema: LibraryDocDetailResponseSchema,
    });
  }

  deleteDoc(docId: string, options?: RequestOptions): Promise<{ ok: boolean; id: string }> {
    return this.request('DELETE', `/local/docs/${encodeURIComponent(docId)}`, { ...options });
  }

  // Voice Preferences, Replay & Call Records
  getVoiceOptions(options?: RequestOptions): Promise<VoiceOptionsResponse> {
    return this.request('GET', '/local/voice/options', {
      ...options,
      schema: VoiceOptionsResponseSchema,
    });
  }

  setVoicePreference(
    body: VoicePreferenceRequest,
    options?: RequestOptions,
  ): Promise<VoicePreferenceResponse> {
    return this.request('PUT', '/local/voice/preference', {
      ...options,
      body,
      schema: VoicePreferenceResponseSchema,
    });
  }

  replayVoice(body: VoiceReplayRequest, options?: RequestOptions): Promise<VoiceReplayResponse> {
    return this.request('POST', '/local/voice/replay', {
      ...options,
      body,
      schema: VoiceReplayResponseSchema,
    });
  }

  recordVoiceCall(body: RecordVoiceCallRequest, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', '/api/recordVoiceCall', { ...options, body });
  }

  getVoiceCall(id: string, options?: RequestOptions): Promise<GetVoiceCallResponse> {
    return this.request('POST', '/api/getVoiceCall', {
      ...options,
      body: { id },
      schema: GetVoiceCallResponseSchema,
    });
  }

  // Link Preview Unfurl
  getLinkPreview(body: LinkPreviewRequest, options?: RequestOptions): Promise<LinkPreviewResponse> {
    return this.request('POST', '/local/link-preview', {
      ...options,
      body,
      schema: LinkPreviewResponseSchema,
    });
  }

  // Tasks & Proactive
  getTasksOverview(options?: RequestOptions): Promise<TaskProgressOverviewResponse> {
    return this.request('GET', '/local/tasks/overview', {
      ...options,
      schema: TaskProgressOverviewResponseSchema,
    });
  }

  getAgentTasksProgress(agentId: string, options?: RequestOptions): Promise<AgentProgressSnapshotResponse> {
    return this.request('GET', `/local/tasks/${encodeURIComponent(agentId)}`, {
      ...options,
      schema: AgentProgressSnapshotResponseSchema,
    });
  }

  mutateAgentTasks(
    agentId: string,
    body: TaskMutateRequest,
    options?: RequestOptions,
  ): Promise<AgentProgressSnapshotResponse> {
    return this.request('POST', `/local/tasks/${encodeURIComponent(agentId)}/mutate`, {
      ...options,
      body,
      schema: AgentProgressSnapshotResponseSchema,
    });
  }

  nudgeAgentTasks(
    agentId: string,
    body: { note?: string; prompt?: string } = {},
    options?: RequestOptions,
  ): Promise<unknown> {
    return this.request('POST', `/local/tasks/${encodeURIComponent(agentId)}/nudge`, {
      ...options,
      body,
    });
  }

  getProactiveSettings(options?: RequestOptions): Promise<ProactiveSettingsBundle> {
    return this.request('GET', '/local/proactive/settings', {
      ...options,
      schema: ProactiveSettingsBundleSchema,
    });
  }

  updateProactiveSettings(
    body: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<ProactiveSettingsBundle> {
    return this.request('PUT', '/local/proactive/settings', {
      ...options,
      body,
      schema: ProactiveSettingsBundleSchema,
    });
  }

  getProactiveHistory(
    query: { agentId?: string; limit?: number } = {},
    options?: RequestOptions,
  ): Promise<ProactiveHistoryResponse> {
    return this.request('GET', '/local/proactive/history', {
      ...options,
      query,
      schema: ProactiveHistoryResponseSchema,
    });
  }

  triggerProactive(
    agentId: string,
    body: { promptHint?: string; hint?: string; prompt?: string } = {},
    options?: RequestOptions,
  ): Promise<unknown> {
    return this.request('POST', `/local/proactive/${encodeURIComponent(agentId)}/trigger`, {
      ...options,
      body,
    });
  }

  // Notification Settings, Profile, Account & Devices
  getNotificationSettings(options?: RequestOptions): Promise<NotificationSettings> {
    return this.request('GET', '/local/notification-settings', {
      ...options,
      schema: NotificationSettingsSchema,
    });
  }

  updateNotificationSettings(
    body: Partial<NotificationSettings>,
    options?: RequestOptions,
  ): Promise<NotificationSettings> {
    return this.request('PUT', '/local/notification-settings', {
      ...options,
      body,
      schema: NotificationSettingsSchema,
    });
  }

  getProfile(options?: RequestOptions): Promise<UserProfile> {
    return this.request('GET', '/local/profile', {
      ...options,
      schema: UserProfileSchema,
    });
  }

  updateProfile(
    body: { displayName?: string; avatarDataUrl?: string | null },
    options?: RequestOptions,
  ): Promise<UserProfile> {
    return this.request('PUT', '/local/profile', {
      ...options,
      body,
      schema: UserProfileSchema,
    });
  }

  deleteProfileAvatar(options?: RequestOptions): Promise<{ ok: boolean; profile: UserProfile }> {
    return this.request('DELETE', '/local/profile/avatar', { ...options });
  }

  changePassword(
    body: ChangePasswordRequest,
    options?: RequestOptions,
  ): Promise<ChangePasswordResponse> {
    return this.request('POST', '/local/account/password', {
      ...options,
      body,
      schema: ChangePasswordResponseSchema,
    });
  }

  listMyDevices(options?: RequestOptions): Promise<UserDevicesListResponse> {
    return this.request('GET', '/local/devices', {
      ...options,
      schema: UserDevicesListResponseSchema,
    });
  }

  revokeMyDevice(deviceId: string, options?: RequestOptions): Promise<{ ok: boolean; deviceId: string }> {
    return this.request('POST', `/local/devices/${encodeURIComponent(deviceId)}/revoke`, {
      ...options,
      body: {},
    });
  }

  // Round 24 Parity Contracts: Vault, Main Agent, Trays, Skills Diff/Review, Automations Runs, Library Links/Pages, Templates, Voice Transfer, Tasks Seen
  listSecrets(query: { scope?: string; agentId?: string } = {}, options?: RequestOptions): Promise<ListSecretsResponse> {
    return this.request('GET', '/local/secrets', {
      ...options,
      query,
      schema: ListSecretsResponseSchema,
    });
  }

  createSecret(body: CreateSecretRequest, options?: RequestOptions): Promise<SecretMutationResponse> {
    return this.request('POST', '/local/secrets', {
      ...options,
      body,
      schema: SecretMutationResponseSchema,
    });
  }

  updateSecret(id: string, body: UpdateSecretRequest, options?: RequestOptions): Promise<SecretMutationResponse> {
    return this.request('PATCH', `/local/secrets/${encodeURIComponent(id)}`, {
      ...options,
      body,
      schema: SecretMutationResponseSchema,
    });
  }

  revealSecret(id: string, options?: RequestOptions): Promise<RevealSecretResponse> {
    return this.request('POST', `/local/secrets/${encodeURIComponent(id)}/reveal`, {
      ...options,
      body: {},
      schema: RevealSecretResponseSchema,
    });
  }

  deleteSecret(id: string, options?: RequestOptions): Promise<{ ok: boolean; id: string }> {
    return this.request('DELETE', `/local/secrets/${encodeURIComponent(id)}`, { ...options });
  }

  // Memory v2 APIs
  getUserMemory(options?: RequestOptions): Promise<MemoryDocumentResponse> {
    return this.request('GET', '/local/memory', {
      ...options,
      schema: MemoryDocumentResponseSchema,
    });
  }

  updateUserMemory(content: string, options?: RequestOptions): Promise<MemoryDocumentResponse> {
    return this.request('PUT', '/local/memory', {
      ...options,
      body: { content },
      schema: MemoryDocumentResponseSchema,
    });
  }

  listMemoryItems(
    query: { scope?: string; agentId?: string; status?: string; category?: string; limit?: number } = {},
    options?: RequestOptions,
  ): Promise<MemoryItemsListResponse> {
    return this.request('GET', '/local/memory/items', {
      ...options,
      query,
      schema: MemoryItemsListResponseSchema,
    });
  }

  createMemoryItem(body: CreateMemoryItemRequest, options?: RequestOptions): Promise<MemoryItemMutationResponse> {
    return this.request('POST', '/local/memory/items', {
      ...options,
      body,
      schema: MemoryItemMutationResponseSchema,
    });
  }

  updateMemoryItem(id: string, body: UpdateMemoryItemRequest, options?: RequestOptions): Promise<MemoryItemMutationResponse> {
    return this.request('PATCH', `/local/memory/items/${encodeURIComponent(id)}`, {
      ...options,
      body,
      schema: MemoryItemMutationResponseSchema,
    });
  }

  deleteMemoryItem(id: string, options?: RequestOptions): Promise<{ ok: boolean; id: string }> {
    return this.request('DELETE', `/local/memory/items/${encodeURIComponent(id)}`, { ...options });
  }

  extractAgentMemory(agentId: string, options?: RequestOptions): Promise<MemoryExtractResponse> {
    return this.request('POST', `/local/agents/${encodeURIComponent(agentId)}/memory/extract`, {
      ...options,
      body: {},
      schema: MemoryExtractResponseSchema,
    });
  }

  setAgentMemoryLearnEnabled(
    agentId: string,
    learnEnabled: boolean,
    options?: RequestOptions,
  ): Promise<{ ok: boolean; agentId: string; learnEnabled: boolean; policy?: AgentMemoryPolicy }> {
    return this.updateAgentMemoryPolicy(agentId, { learnEnabled }, options);
  }

  updateAgentMemoryPolicy(
    agentId: string,
    patch: Partial<AgentMemoryPolicy>,
    options?: RequestOptions,
  ): Promise<{ ok: boolean; agentId: string; learnEnabled: boolean; policy?: AgentMemoryPolicy }> {
    return this.request('PATCH', `/local/agents/${encodeURIComponent(agentId)}/memory/settings`, {
      ...options,
      body: patch,
    });
  }

  listMemoryProviders(options?: RequestOptions): Promise<MemoryProvidersListResponse> {
    return this.request('GET', '/local/memory/providers', {
      ...options,
      schema: MemoryProvidersListResponseSchema,
    });
  }

  runMemoryDream(agentId?: string, options?: RequestOptions): Promise<MemoryDreamResponse> {
    return this.request('POST', '/local/memory/dream', {
      ...options,
      body: agentId ? { agentId, force: true } : { force: true },
      schema: MemoryDreamResponseSchema,
    });
  }

  getMainAgent(options?: RequestOptions): Promise<MainAgentResponse> {
    return this.request('GET', '/local/main-agent', {
      ...options,
      schema: MainAgentResponseSchema,
    });
  }

  setMainAgent(agentId: string | null, options?: RequestOptions): Promise<MainAgentResponse> {
    return this.request('PUT', '/local/main-agent', {
      ...options,
      body: { agentId },
      schema: MainAgentResponseSchema,
    });
  }

  listTrays(options?: RequestOptions): Promise<TraysListResponse> {
    return this.request('GET', '/local/trays', {
      ...options,
      schema: TraysListResponseSchema,
    });
  }

  dismissTray(trayId: string, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', '/api/dismissTray', { ...options, body: { trayId } });
  }

  clearTrays(options?: RequestOptions): Promise<unknown> {
    return this.request('POST', '/api/clearTrays', { ...options, body: {} });
  }

  listAgentSkills(agentId: string, options?: RequestOptions): Promise<SkillsListResponse> {
    return this.request('GET', '/local/skills', {
      ...options,
      query: { agentId },
      schema: SkillsListResponseSchema,
    });
  }

  getSkillDiff(
    skillId: string,
    query: { fromVersion?: number; toVersion?: number } = {},
    options?: RequestOptions,
  ): Promise<SkillDiffResponse> {
    return this.request('GET', `/local/skills/${encodeURIComponent(skillId)}/diff`, {
      ...options,
      query,
      schema: SkillDiffResponseSchema,
    });
  }

  listSkillReviews(query: { agentId?: string; status?: string } = {}, options?: RequestOptions): Promise<SkillReviewsResponse> {
    return this.request('GET', '/local/skills/reviews', {
      ...options,
      query,
      schema: SkillReviewsResponseSchema,
    });
  }

  approveSkillReview(reviewId: string, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', `/local/skills/reviews/${encodeURIComponent(reviewId)}/approve`, {
      ...options,
      body: {},
    });
  }

  rejectSkillReview(reviewId: string, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', `/local/skills/reviews/${encodeURIComponent(reviewId)}/reject`, {
      ...options,
      body: {},
    });
  }

  publishSkill(skillId: string, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', `/local/skills/${encodeURIComponent(skillId)}/publish`, {
      ...options,
      body: {},
    });
  }

  runSkillEval(skillId: string, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', `/local/skills/${encodeURIComponent(skillId)}/eval`, {
      ...options,
      body: {},
    });
  }

  listAutomationRuns(
    automationId: string,
    query: { cursor?: string; limit?: number } = {},
    options?: RequestOptions,
  ): Promise<AutomationRunsPage> {
    return this.request('GET', `/local/automations/${encodeURIComponent(automationId)}/runs`, {
      ...options,
      query,
      schema: AutomationRunsPageSchema,
    });
  }

  rerunAutomation(automationId: string, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', `/local/automations/${encodeURIComponent(automationId)}/rerun`, {
      ...options,
      body: {},
    });
  }

  listUnifiedLibrary(
    query: { agentId?: string; kind?: string; q?: string; sort?: string; cursor?: string; limit?: number } = {},
    options?: RequestOptions,
  ): Promise<LibraryUnifiedResponse> {
    return this.request('GET', '/local/library', {
      ...options,
      query,
      schema: LibraryUnifiedResponseSchema,
    });
  }

  listLibraryLinks(
    query: { agentId?: string; cursor?: string; limit?: number } = {},
    options?: RequestOptions,
  ): Promise<LibraryLinksResponse> {
    return this.request('GET', '/local/library/links', {
      ...options,
      query,
      schema: LibraryLinksResponseSchema,
    });
  }

  createLibraryLink(body: CreateLibraryLinkRequest, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', '/local/library/links', { ...options, body });
  }

  deleteLibraryLink(id: string, options?: RequestOptions): Promise<unknown> {
    return this.request('DELETE', `/local/library/links/${encodeURIComponent(id)}`, { ...options });
  }

  listLibraryPages(
    query: { agentId?: string; cursor?: string; limit?: number } = {},
    options?: RequestOptions,
  ): Promise<LibraryPagesResponse> {
    return this.request('GET', '/local/library/pages', {
      ...options,
      query,
      schema: LibraryPagesResponseSchema,
    });
  }

  listTemplates(options?: RequestOptions): Promise<TemplateListResponse> {
    return this.request('GET', '/local/templates', {
      ...options,
      schema: TemplateListResponseSchema,
    });
  }

  exportTemplate(body: ExportBotTemplateRequest, options?: RequestOptions): Promise<TemplateDetailResponse> {
    return this.request('POST', '/local/templates/export', {
      ...options,
      body,
      schema: TemplateDetailResponseSchema,
    });
  }

  importTemplate(body: ImportBotTemplateRequest, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', '/local/templates/import', { ...options, body });
  }

  transferVoiceCall(body: VoiceTransferRequest, options?: RequestOptions): Promise<VoiceTransferResponse> {
    return this.request('POST', '/local/voice/transfer', {
      ...options,
      body,
      schema: VoiceTransferResponseSchema,
    });
  }

  markTasksSeen(body: { agentId?: string; seenAtMs?: number } = {}, options?: RequestOptions): Promise<unknown> {
    return this.request('POST', '/local/tasks/seen', { ...options, body });
  }

  listThreads(agentId: string, options?: RequestOptions): Promise<ThreadsListResponse> {
    return this.request('GET', '/local/threads', {
      ...options,
      query: { agentId },
      schema: ThreadsListResponseSchema,
    });
  }
}
