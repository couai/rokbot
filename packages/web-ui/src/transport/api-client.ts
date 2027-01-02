function uint8ToBase64Local(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export interface HostUpdatesPlatformUrls {
  android?: string;
  ios?: string;
  macos?: string;
  windows?: string;
  linux?: string;
  web?: string;
}

export interface HostUpdatesConfig {
  enabled: boolean;
  upstreamBaseUrl: string;
  track: 'stable' | 'beta';
  autoCheckEnabled: boolean;
  autoCheckIntervalMinutes: number;
  autoPushEnabled: boolean;
  allowProxyDownload: boolean;
  platformUrls: HostUpdatesPlatformUrls;
  updatedAt: string;
}

export type HostUpdatesConfigPatch = Partial<
  Omit<HostUpdatesConfig, 'updatedAt' | 'platformUrls'>
> & {
  platformUrls?: HostUpdatesPlatformUrls;
};

export interface PlatformManifestStatus {
  platform: 'android' | 'ios' | 'mac' | 'win' | 'linux' | 'web';
  upstreamUrl: string;
  fetchedAt: string | null;
  lastError: string | null;
  versionName: string | null;
  versionCode: number | null;
  downloadUrl: string | null;
  releaseNotes: string | null;
  releaseNotesZh?: string | null;
  releaseNotesEn?: string | null;
  releaseNotesByLocale?: Record<string, string> | null;
  deltaCount: number;
  size: number | null;
  publishedAt: string | null;
  lastPushedVersion: string | null;
}

export interface HostUpdatesStatus {
  enabled: boolean;
  upstreamBaseUrl: string;
  track: 'stable' | 'beta';
  lastSyncedAt: string | null;
  platforms: Record<'android' | 'ios' | 'mac' | 'win' | 'linux' | 'web', PlatformManifestStatus>;
}

export interface HostUpdatesConfigResponse {
  ok: boolean;
  canEdit: boolean;
  config: HostUpdatesConfig;
  status: HostUpdatesStatus;
}

import type { BotAvatarStyleId } from '@rokbot/design-tokens';
import type {
  AgentProgressSnapshotResponse,
  AgentSummary,
  ApprovalType,
  AutomationRunsPage,
  AutomationSummary,
  BotTemplate,
  BotToolPermissions,
  CanvasDetailResponse,
  CanvasListResponse,
  CanvasVisibility,
  ConnectorAccount,
  ConnectorCatalogItem,
  ConnectorHealthResult,
  ConnectStatusResponse,
  CreateLibraryDocRequest,
  CreateLibraryLinkRequest,
  CreateSecretRequest,
  EditMessageResponse,
  ExportBotTemplateRequest,
  ForeverBoxStatusResponse,
  HealthResponse,
  HostSettings,
  ImportBotTemplateRequest,
  InlineCompletionResponse,
  InstalledConnector,
  LibraryDocsListResponse,
  LibraryLinksResponse,
  LibraryListResponse,
  LibraryPagesResponse,
  LibraryUnifiedResponse,
  LinkPreviewResponse,
  ListSecretsResponse,
  LocalModelResponse,
  LocalStatusResponse,
  MainAgentResponse,
  ModelCatalogResponse,
  ModelRoutingConfig,
  ModelSummaryResponse,
  ModelTestResponse,
  NotificationItem,
  PluginListResponse,
  QuickPhrase,
  RegenerateMessageResponse,
  RevealSecretResponse,
  RokBotAppPackage,
  SearchAgentsResponse,
  SecretMutationResponse,
  SendPromptRequest,
  SendPromptResponse,
  SetBotModelRoute,
  SetBotModelRouteResponse,
  SetBotVoiceModelRoute,
  SetBotVoiceModelRouteResponse,
  SetDefaultModelRoute,
  SetDefaultModelRouteResponse,
  SetVoiceCallModelRoute,
  SetVoiceCallModelRouteResponse,
  SkillDiffResponse,
  SkillReviewsResponse,
  SkillsListResponse,
  SuggestionsResponse,
  SuggestionsSettings,
  TaskMutateRequest,
  TaskProgressOverviewResponse,
  TemplateDetailResponse,
  TemplateListResponse,
  ThreadsListResponse,
  TolerantTranscriptEntry,
  ToolPermissionLevel,
  TranscriptWindowRequest,
  TranscriptWindowResponse,
  TraysListResponse,
  UpdateLibraryDocRequest,
  UpdateSecretRequest,
  UsageReportResponse,
  VoicePreference,
  VoiceReplayResponse,
  VoiceSessionResponse,
  VoiceStatusResponse,
  VoiceTranscriptionResponse,
  VoiceTransferRequest,
  VoiceTransferResponse,
  WorkflowSummary,
} from '@rokbot/protocol';
import { getDesktopBridge } from './desktop-bridge';
import { BrowserTransport } from './browser-transport';
import { DesktopTransport } from './desktop-transport';
import { TransportError, type RokBotTransport } from './transport';

const LEGACY_MISSING_METHOD_RE =
  /\b404\b|\b501\b|unknown(?:\s+gateway)?\s+method|unknown-method|unsupported(?:\s+gateway)?\s+method|not found/i;

function isLegacyNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (err instanceof TransportError) {
    if (err.status === 404 || err.status === 405 || err.status === 501) return true;
    return LEGACY_MISSING_METHOD_RE.test(msg);
  }
  if (err && typeof err === 'object' && 'status' in err) {
    const s = Number((err as { status?: unknown }).status);
    if (s === 404 || s === 405 || s === 501) return true;
  }
  return LEGACY_MISSING_METHOD_RE.test(msg);
}

export type ActivityInboxStatus = 'unread' | 'read' | 'resolved';

export interface ActivityInboxItem {
  id: string;
  userId: string;
  agentId: string | null;
  kind: string;
  title: string;
  body: string;
  status: ActivityInboxStatus | string;
  payload?: Record<string, unknown>;
  readAtMs?: number | null;
  resolvedAtMs?: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface LegacyToolBloatStats {
  toolEntries: number;
  totalEntries: number;
  toolTokens: number;
  conversationTokens: number;
  toolSharePercent: number;
  recommendSlim: boolean;
}

export interface ContextWorkerUsageTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  costUsd: number | null;
}

export interface ContextAggregateInfo {
  mainUsagePercent: number;
  mainHealth: 'ok' | 'warn' | 'critical';
  workerCount: number;
  activeWorkerCount: number;
  stickyWorkerCount: number;
  maxWorkerUsagePercent: number;
  maxUsagePercent: number;
  totalUsedTokens: number;
  overallHealth: 'ok' | 'warn' | 'critical';
  highestWorkerId: string | null;
}

export interface ContextWorkerPolicyInfo {
  resumeThresholdPercent: number;
  stepThresholdPercent: number;
  idleCompactionEnabled: boolean;
  overflowRetryEnabled: boolean;
}

export interface WorkerContextSnapshot {
  subagentId: string;
  subagentType: string;
  status: string;
  isSticky: boolean;
  model: string;
  usedTokens: number;
  contextWindowTokens: number;
  remainingTokens: number;
  usagePercent: number;
  health: 'ok' | 'warn' | 'critical';
  source: 'live' | 'estimated';
  inFlight: boolean;
  stepsCompleted: number;
  messageCount: number;
  promptPreview: string;
  promptCache: {
    cacheReadTokens: number;
    cacheWriteTokens: number;
    hitRatio: number;
  };
  breakdown?: Record<string, number>;
  usageTotals?: ContextWorkerUsageTotals;
  worktreeBranch?: string;
  startedAtMs: number;
  endedAtMs?: number;
  updatedAtMs: number;
}

export interface ContextOverviewItem {
  agentId: string;
  usedTokens: number;
  contextWindowTokens: number;
  remainingTokens: number;
  usagePercent?: number;
  health?: 'ok' | 'warn' | 'critical';
  breakdown?: Record<string, number>;
  compaction?: Record<string, unknown> & {
    lastCompactedAtMs?: number | null;
    entryCount?: number;
    thresholdTokens?: number;
    workerPolicy?: ContextWorkerPolicyInfo;
  };
  aggregate?: ContextAggregateInfo;
  legacyToolBloat?: LegacyToolBloatStats;
  stickyWorkerId?: string | null;
  workers?: WorkerContextSnapshot[];
  selectedWorkerId?: string;
  workerItems?: Array<{ id?: string; category?: string; label?: string; tokens: number; preview?: string }>;
  items?: Array<{ id?: string; category?: string; label?: string; tokens: number; preview?: string }>;
}

export interface SearchMediaItem {
  agentId: string;
  entryId: string;
  path: string;
  fileName: string;
  mimeType: string;
  kind: string;
  timestampMs: number;
}

export interface ComputerNodeInfo {
  id: string;
  label: string;
  connected: boolean;
  platform: string;
  hostname?: string;
  arch?: string;
  cuaEnabled?: boolean;
  cuaReady?: boolean;
  updatedAtMs?: number;
  capabilities?: string[];
  localToolPermission?: string;
}

export interface VoiceOptionsResponse {
  automatic?: boolean;
  voices: Array<{ id: string; name: string; language?: string; previewText?: string }>;
  speed?: { min: number; max: number; default: number };
  speeds?: number[];
  defaults?: { voiceId?: string; speed?: number };
}

export interface VoiceCallRecordPayload {
  callId?: string;
  id?: string;
  agentId?: string;
  startedAtMs?: number;
  endedAtMs?: number;
  durationMs?: number;
  ending?: string;
  status?: string;
  summary?: string;
  turnCount?: number;
  turns?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface SearchConversationItem {
  entryId: string;
  agentId?: string;
  agentName?: string;
  snippet: string;
  timestampMs: number;
  seq?: number;
  role?: string;
}

export interface SearchConversationResponse {
  ok?: boolean;
  query?: string;
  items: SearchConversationItem[];
  matches?: SearchConversationItem[];
  nextCursor?: string;
  coverage?: { kind?: 'complete' | 'resumable'; scannedUntilMs?: number; continuation?: string };
}

export interface SearchMessagesBotHit {
  agentId: string;
  name: string;
  title?: string;
  description?: string;
  avatarUrl?: string | null;
  avatarShape?: string | null;
  avatarColor?: string | null;
  avatarStyle?: string | null;
  isGroup?: boolean;
  updatedAtMs?: number;
}

export interface SearchMessagesResponse {
  ok?: boolean;
  query?: string;
  bots: SearchMessagesBotHit[];
  matches: SearchConversationItem[];
  items: SearchConversationItem[];
  nextCursor?: string;
  coverage?: { kind?: 'complete' | 'resumable'; scannedUntilMs?: number; continuation?: string };
}

export interface UserProfilePayload {
  displayName?: string;
  avatarDataUrl?: string | null;
  avatarUrl?: string | null;
  updatedAtMs?: number;
}

export interface I18nText {
  zh: string;
  en: string;
}

export type PluginSlotName =
  | 'home.banner'
  | 'chat.banner'
  | 'chat.header.actions'
  | 'chat.composer.actions'
  | 'chat.message.actions'
  | 'botDetail.sections'
  | 'computer.node.card'
  | 'settings.panel'
  | 'workspace.workbench'
  | 'message.card';

export interface PluginWorkbenchTabItem {
  id: string;
  pluginId: string;
  pluginName?: I18nText;
  title: I18nText;
  icon?: string;
  renderMode: 'native-component' | 'iframe' | 'ports-grid';
  componentId?: string;
  uiPath?: string;
  entryUrl?: string;
  keepAlive?: boolean;
  order?: number;
}

export interface AgyMachineInfo {
  machineId: string;
  userId?: string | null;
  label: string;
  platform?: string;
  source?: 'tunnel' | 'local';
  hubOnline: boolean;
  hubPid?: number | null;
  hubPort?: number | null;
  runningCount?: number;
  tailcatLink?: string | null;
  lanUrl?: string | null;
  caffeinate?: { enabled: boolean; pid: number | null; since: number | null };
  connectedAtMs?: number;
  lastHeartbeatMs?: number;
}

export interface AgyLanPortItem {
  port: number;
  url?: string;
  path?: string;
  title?: string;
  process?: string;
}

export interface StatGridWidget {
  type: 'stat_grid';
  title?: I18nText;
  items: {
    label: I18nText;
    value: string | number;
    delta?: string;
    tone?: 'default' | 'accent' | 'success' | 'warn';
  }[];
}

export interface KvListWidget {
  type: 'kv_list';
  title?: I18nText;
  items: {
    key: I18nText;
    value: string;
  }[];
}

export interface ProgressWidget {
  type: 'progress';
  label: I18nText;
  value: number;
  max?: number;
  unit?: string;
  hint?: I18nText;
}

export interface TabsWidget {
  type: 'tabs';
  activeTabId?: string;
  tabs: {
    id: string;
    label: I18nText;
    body: PluginWidgetPayload;
  }[];
}

export interface MarkdownWidget {
  type: 'markdown';
  title?: I18nText;
  content: string;
}

export interface FormWidgetField {
  key: string;
  label: I18nText;
  type: 'string' | 'boolean' | 'select' | 'number';
  placeholder?: string;
  options?: string[];
  defaultValue?: unknown;
  required?: boolean;
}

export interface FormWidget {
  type: 'form';
  title?: I18nText;
  actionId: string;
  submitLabel?: I18nText;
  fields: FormWidgetField[];
}

export interface ButtonRowWidget {
  type: 'button_row';
  title?: I18nText;
  buttons: {
    id: string;
    label: I18nText;
    actionId: string;
    payload?: Record<string, unknown>;
    style?: 'primary' | 'secondary' | 'danger';
    insertText?: string;
  }[];
}

export type PluginWidgetPayload =
  | StatGridWidget
  | KvListWidget
  | ProgressWidget
  | TabsWidget
  | MarkdownWidget
  | FormWidget
  | ButtonRowWidget;

export interface PluginConfigField {
  key: string;
  label: I18nText;
  type: 'string' | 'url' | 'number' | 'boolean' | 'select';
  options?: string[];
  defaultValue?: unknown;
  placeholder?: string;
  description?: I18nText | string;
}

export interface PluginSlashCommandDef {
  command: string;
  title: I18nText;
  description: I18nText;
  actionId?: string;
  insertText?: string;
}

export interface PluginRuntimeSlotItem {
  pluginId: string;
  pluginName: I18nText;
  slotDefId: string;
  slot: PluginSlotName;
  title: I18nText;
  kind: 'widget' | 'button' | 'badge';
  icon?: string;
  badgeText?: I18nText;
  widget?: PluginWidgetPayload;
  actionId?: string;
}

export interface InstalledPluginRecord {
  id: string;
  name: string;
  nameI18n?: I18nText;
  description: string;
  descriptionI18n?: I18nText;
  icon: string;
  category: string;
  version: string;
  author: string;
  experimental: boolean;
  thirdParty: boolean;
  removable: boolean;
  enabled: boolean;
  available: boolean;
  running: boolean;
  hasUi: boolean;
  source: 'builtin' | 'marketplace' | 'custom';
  overridingBuiltin?: boolean;
  events?: string[];
  promptInstructions?: I18nText | string;
  capabilities: string[];
  permissions: string[];
  config: Record<string, unknown>;
  manifest: Record<string, unknown> | null;
  updatedAtMs: number;
  createdAtMs: number;
}

export interface PluginRuntimeDeepLink {
  pluginId: string;
  pluginName: I18nText;
  pathPrefix: string;
  openMode: 'workbench' | 'panel';
  workbenchTabId?: string;
  title?: I18nText;
  icon?: string;
}

export interface PluginRuntimePayload {
  ok: true;
  themeTokens: Record<string, string>;
  slots: Partial<Record<PluginSlotName, PluginRuntimeSlotItem[]>>;
  workbenchTabs?: PluginWorkbenchTabItem[];
  deepLinks?: PluginRuntimeDeepLink[];
  slashCommands: Array<PluginSlashCommandDef & { pluginId: string; pluginName: I18nText }>;
  tools: Array<{ name: string; description: string; parameters: Record<string, unknown>; pluginId: string }>;
  plugins: InstalledPluginRecord[];
}

export interface MarketplacePluginItem {
  id: string;
  name: I18nText | string;
  description: I18nText | string;
  version: string;
  author: string;
  icon: string;
  category: string;
  builtin?: boolean;
  installed?: boolean;
  installedVersion?: string | null;
  updateAvailable?: boolean;
  overridingBuiltin?: boolean;
  canOverrideBuiltin?: boolean;
  registryUrl?: string;
  enabled?: boolean;
  experimental?: boolean;
  permissions?: string[];
  config?: Record<string, unknown>;
  configSchema?: PluginConfigField[];
  hasUi?: boolean;
  tools?: Array<{ name: string; description: string }>;
  slashCommands?: PluginSlashCommandDef[];
  slots?: Array<{ id: string; slot: PluginSlotName; title: I18nText; kind: string }>;
  themeTokens?: Record<string, string>;
}

export interface PluginActionResult {
  ok: boolean;
  toast?: I18nText;
  insertText?: string;
  openPanelUrl?: string;
  openWorkbenchTab?: {
    tabId: string;
    pluginId: string;
    machineId?: string;
    conversationId?: string;
    prompt?: string;
    handoffId?: string;
  };
  widget?: PluginWidgetPayload;
  data?: unknown;
}

interface InboundWebhookHeaders {
  inboundTokenHeader?: string | null;
  inboundSignatureHeader?: string | null;
}

export interface WebhookRecord extends InboundWebhookHeaders {
  id: string;
  agentId: string | null;
  automationId: string | null;
  name: string;
  direction: 'outbound' | 'inbound' | 'both' | string;
  targetUrl: string;
  events: string[];
  enabled: boolean;
  inboundUrl: string;
  lastDeliveryAtMs: number | null;
  lastStatus: number | null;
  createdAtMs: number;
}

export interface WebhookDeliveryLog {
  id: string;
  webhookId: string;
  automationId: string | null;
  statusCode: number;
  ok: boolean;
  sourceIp: string | null;
  signatureValid: boolean | null;
  latencyMs: number | null;
  error: string | null;
  payloadJson: string | null;
  receivedAtMs: number;
}

export interface WebhookTestDelivery {
  id?: string;
  webhookId?: string;
  statusCode?: number;
  ok: boolean;
  latencyMs?: number | null;
  error?: string | null;
}

export interface AutomationWebhookCredentialResponse extends InboundWebhookHeaders {
  automationId: string;
  webhookId?: string;
  url?: string;
  webhookUrl?: string;
  secret?: string;
  key?: string;
  header?: string;
  hasSecret?: boolean;
}

export interface AgentExchangeResponse {
  ok?: boolean;
  entries?: TolerantTranscriptEntry[];
  items?: TolerantTranscriptEntry[];
  peer?: AgentSummary;
}

export interface BotMemoryEntry {
  id?: string;
  scope?: 'agent' | 'user';
  ownerId?: string;
  category?: 'profile' | 'preference' | 'feedback' | 'project' | 'fact' | 'reference';
  status?: 'active' | 'superseded' | 'archived' | 'rejected';
  title?: string;
  date?: string;
  content: string;
  tags?: string[];
  importance?: number;
  confidence?: number;
  pinned?: boolean;
  source?: string;
  evidenceCount?: number;
  supersededBy?: string | null;
  validAtMs?: number | null;
  invalidAtMs?: number | null;
  sourceEntryIds?: string[];
  updatedAtMs?: number;
}

export interface AgentMemoryPolicy {
  learnEnabled: boolean;
  sharedMemoryAccess: 'read_write' | 'read_only' | 'disabled';
  externalProviderEnabled: boolean;
}

export interface MemoryProviderDescriptor {
  id: string;
  kind: string;
  name: string;
  description?: string;
  available?: boolean;
  scopeSupport?: 'both' | 'agent_only' | 'user_only';
  capabilities?: string[];
  tools?: string[];
}

export interface BotMemoryResponse {
  content: string;
  entries: BotMemoryEntry[];
  activeCount?: number;
  archivedCount?: number;
  budgetChars?: number;
  usedChars?: number;
  usagePct?: number;
  learnEnabled?: boolean;
  policy?: AgentMemoryPolicy;
  externalProviderKind?: string;
  externalProviderLabel?: string;
  lastExtractedAtMs?: number | null;
  lastDreamAtMs?: number | null;
  settings?: {
    enabled?: boolean;
    autoDreamEnabled?: boolean;
    writeGuardEnabled?: boolean;
    externalProviderKind?: string;
    externalProviderMode?: string;
    externalProviderLabel?: string;
  };
  updatedAtMs?: number | null;
}

export interface RoutineRunRecord {
  id: string;
  automationId?: string;
  status: 'ok' | 'success' | 'error' | 'failed' | 'running' | 'pending' | string;
  startedAtMs?: number;
  finishedAtMs?: number;
  durationMs?: number | null;
  output?: string | null;
  summary?: string | null;
  error?: string | null;
  trigger?: string | null;
}

export interface ConnectorOAuthAppMeta {
  configured: boolean;
  clientId?: string;
  hasClientSecret: boolean;
  authorizeUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  tokenEndpointAuthMethod?: 'client_secret_post' | 'client_secret_basic' | 'none';
  source: 'db' | 'env' | 'none';
}

export interface ConnectorAuthFieldMeta {
  key: string;
  label: string;
  labelZh?: string;
  type?: 'text' | 'password' | 'url' | 'select';
  placeholder?: string;
  required?: boolean;
  options?: Array<{ value: string; label: string }>;
  defaultValue?: string;
}

export interface BeginOAuthResponse {
  ok?: boolean;
  status?: 'setup_required' | string;
  needsSetup?: boolean;
  strategy?: 'mcp-dcr' | 'composio' | 'oauth-app' | string;
  connectorId?: string;
  name?: string;
  authorizeUrl?: string;
  authUrl?: string;
  url?: string;
  state?: string;
  redirectUri?: string;
  authMethods?: string[];
  defaults?: {
    authorizeUrl?: string;
    tokenUrl?: string;
    scopes?: string[];
    tokenEndpointAuthMethod?: 'client_secret_post' | 'client_secret_basic' | 'none';
    docsUrl?: string;
  };
  authFields?: ConnectorAuthFieldMeta[];
  tokenGuideUrl?: string;
  composioToolkit?: string;
  composioConfigured?: boolean;
  mcpEndpointUrl?: string;
  oauthAppMeta?: ConnectorOAuthAppMeta;
  reason?: string;
  account?: ConnectorAccount;
}

export interface ComposioGatewayStatus {
  configured: boolean;
  enabled: boolean;
  baseUrl: string;
  source: 'db' | 'env' | 'none';
  apiKeyMasked?: string;
  updatedAtMs?: number;
}

export interface ComposioToolkitItem {
  slug: string;
  name: string;
  description?: string;
  logo?: string;
  noAuth?: boolean;
}

export interface LoadedConnectorPackInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  source: 'plugin-engine' | 'disk';
  connectorCount: number;
  connectorIds: string[];
  loadedAtMs: number;
  error?: string;
}

export interface FreeModelPreset {
  id: string;
  name: string;
  apiFormat: 'openai';
  baseUrl: string;
  requiresKey: boolean;
  models: string[];
  badge: string;
  description: string;
  descriptionZh: string;
  docsUrl: string;
}

export interface QuickConnectResult {
  ok: true;
  presetId: string;
  providerId: string;
  profileId: string;
  profileIds: string[];
  defaultRouteChanged: boolean;
  config: ModelRoutingConfig;
  configured: boolean;
}

/**
 * Normalize `updatedAt` in suggestion payloads: handles both ISO-8601 strings
 * and numeric epoch timestamps (ms or seconds) cleanly.
 */
export function normalizeSuggestionUpdatedAt(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 0 && raw < 1e11 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) {
        const ms = n > 0 && n < 1e11 ? n * 1000 : n;
        return new Date(ms).toISOString();
      }
    }
    return trimmed;
  }
  return null;
}

export function normalizeSuggestionsSettings(
  raw: Omit<SuggestionsSettings, 'updatedAt'> & { updatedAt?: string | number | null },
): SuggestionsSettings {
  return {
    ...raw,
    runningChipsEnabled: raw.runningChipsEnabled !== false,
    updatedAt: normalizeSuggestionUpdatedAt(raw.updatedAt),
  };
}

/**
 * Extracts a string response value for `respondToWidget` so option objects without a `value` field
 * (e.g. `{ label: 'Yes' }`) never reach the Host RPC as raw objects.
 */
export function normaliseWidgetResponseValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of ['value', 'label', 'text', 'title', 'id'] as const) {
      const candidate = obj[key];
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate;
      }
      if (candidate != null && typeof candidate !== 'object') {
        const str = String(candidate);
        if (str.trim().length > 0) return str;
      }
    }
    return '';
  }
  if (value != null) return String(value);
  return '';
}

export class RokBotApi {
  constructor(public transport: RokBotTransport) {}

  // Health & session
  async health(): Promise<HealthResponse> {
    const r = await this.transport.request<HealthResponse>({ method: 'GET', path: '/health', auth: false });
    return r.data;
  }

  async connectStatus(): Promise<ConnectStatusResponse> {
    const r = await this.transport.request<ConnectStatusResponse>({ method: 'GET', path: '/connect/status' });
    return r.data;
  }

  async localStatus(): Promise<LocalStatusResponse> {
    const r = await this.transport.request<
      LocalStatusResponse & {
        userId?: string;
        role?: 'admin' | 'member' | string;
        isAdmin?: boolean;
        hostName?: string;
      }
    >({ method: 'GET', path: '/local/status' });
    const d = r.data;
    if (d && typeof d === 'object' && !d.user && (d.userId || d.role || d.isAdmin !== undefined)) {
      const synthesizedRole: 'admin' | 'member' =
        d.isAdmin === true || d.role === 'admin' ? 'admin' : 'member';
      const uid = d.userId || (synthesizedRole === 'admin' ? 'admin' : 'member');
      return {
        ...d,
        user: {
          id: uid,
          username: uid,
          displayName: d.hostName || uid,
          role: synthesizedRole,
        },
      } as LocalStatusResponse;
    }
    return d;
  }

  async webLogout(): Promise<void> {
    await this.transport.request({ method: 'POST', path: '/web/api/logout', body: {} });
  }

  // Agents & Groups (API_CONTRACT §2.3)
  async listAgents(): Promise<AgentSummary[]> {
    const raw = await this.transport.rpc<AgentSummary[] | { agents: AgentSummary[] }>('listAgents', {});
    return Array.isArray(raw) ? raw : (raw?.agents ?? []);
  }

  getAgent(id: string): Promise<AgentSummary> {
    return this.transport.rpc('getAgent', { id });
  }

  createAgent(body: {
    name: string;
    title?: string;
    description?: string;
    avatarShape?: string;
    avatarColor?: string;
    avatarStyle?: string;
  }): Promise<{ agent: AgentSummary; transcript: unknown[] }> {
    return this.transport.rpc('createAgent', {
      ...body,
      title: body.title?.trim() ?? '',
      description: body.description?.trim() ?? '',
    });
  }

  createGroup(body: {
    name?: string;
    description?: string;
    memberAgentIds: string[];
  }): Promise<{ agent: AgentSummary; transcript: unknown[] }> {
    return this.transport.rpc('createGroup', body);
  }

  setGroupMembers(id: string, memberAgentIds: string[]): Promise<{ agent: AgentSummary }> {
    return this.transport.rpc('setGroupMembers', { id, memberAgentIds });
  }

  updateAgent(
    id: string,
    profile: {
      name?: string;
      title?: string;
      description?: string;
      avatarShape?: string;
      avatarColor?: string;
      avatarStyle?: BotAvatarStyleId;
      voiceId?: string;
      voiceSpeed?: number;
    },
  ): Promise<AgentSummary> {
    return this.transport.rpc('updateAgent', { id, profile });
  }

  setAgentVoice(
    id: string,
    voice: { voiceId?: string; id?: string; speed?: number },
  ): Promise<unknown> {
    return this.transport.rpc('setAgentVoice', { id, voice });
  }

  async setAgentAvatarStyle(id: string, avatarStyle: BotAvatarStyleId): Promise<AgentSummary> {
    try {
      const r = await this.transport.request<AgentSummary | { agent: AgentSummary }>({
        method: 'PATCH',
        path: `/local/agents/${encodeURIComponent(id)}`,
        body: { avatarStyle },
      });
      const data = r.data as AgentSummary & { agent?: AgentSummary };
      return data.agent ?? data;
    } catch {
      return this.transport.rpc<AgentSummary>('agents.setAvatarStyle', { id, avatarStyle });
    }
  }

  duplicateAgent(id: string): Promise<{ agent: AgentSummary }> {
    return this.transport.rpc('duplicateAgent', { id });
  }

  setAgentAvatarBytes(id: string, pngBase64: string): Promise<AgentSummary> {
    return this.transport.rpc('setAgentAvatarBytes', { id, pngBase64 });
  }

  deleteAgents(ids: string[]): Promise<{
    ok?: boolean;
    deletedIds?: string[];
    failedAgentIds?: string[];
    refusedAgentIds?: string[];
  }> {
    return this.transport.rpc('deleteAgents', { ids }, { timeoutMs: 60_000 });
  }

  setAgentUnread(id: string, unread: boolean): Promise<null> {
    return this.transport.rpc('setAgentUnread', { id, isUnread: unread, unread });
  }

  setAgentHiddenFromSidebar(id: string, hidden: boolean): Promise<null> {
    return this.transport.rpc('setAgentHiddenFromSidebar', { id, isHidden: hidden, hidden });
  }

  setAgentNotifyOnUpdates(id: string, enabled: boolean): Promise<null> {
    return this.transport.rpc('setAgentNotifyOnUpdates', { id, enabled, isEnabled: enabled });
  }

  markAgentRead(id: string): Promise<null> {
    return this.transport.rpc('markAgentRead', { id });
  }

  async markAllAgentsRead(): Promise<{ ok?: boolean; cleared?: number }> {
    const r = await this.transport.request<{ ok?: boolean; cleared?: number }>({
      method: 'POST',
      path: '/local/agents/read-all',
      body: {},
    });
    return r.data ?? { ok: true };
  }

  createAgentFromTemplate(body: {
    templateId: string;
    name?: string;
  }): Promise<{ agent: AgentSummary }> {
    return this.transport.rpc('createAgentFromTemplate', body);
  }

  async getAgentDraft(
    agentId: string,
  ): Promise<{ text: string; replyTo?: string | null; updatedAtMs?: number }> {
    const r = await this.transport.request<{
      ok?: boolean;
      text?: string;
      replyTo?: string | null;
      updatedAtMs?: number;
    }>({
      method: 'GET',
      path: `/local/agents/${encodeURIComponent(agentId)}/draft`,
    });
    return {
      text: typeof r.data?.text === 'string' ? r.data.text : '',
      replyTo: r.data?.replyTo ?? null,
      updatedAtMs: typeof r.data?.updatedAtMs === 'number' ? r.data.updatedAtMs : undefined,
    };
  }

  async saveAgentDraft(
    agentId: string,
    text: string,
    replyTo?: string | null,
  ): Promise<void> {
    await this.transport.request({
      method: 'PUT',
      path: `/local/agents/${encodeURIComponent(agentId)}/draft`,
      body: { text, ...(replyTo !== undefined ? { replyTo } : {}) },
    });
  }

  async clearAgentDraft(agentId: string): Promise<void> {
    await this.transport.request({
      method: 'DELETE',
      path: `/local/agents/${encodeURIComponent(agentId)}/draft`,
    });
  }

  markAgentViewed(id: string): Promise<null> {
    return this.transport.rpc('markAgentViewed', { id });
  }

  async searchAgents(query: string, limit = 30): Promise<SearchAgentsResponse> {
    const raw = await this.transport.rpc<
      SearchAgentsResponse & { matches?: Array<{ agentId?: string; id?: string; name?: string; title?: string; snippet?: string }> }
    >('searchAgents', { query, limit });
    if (Array.isArray(raw?.bots)) return raw;
    if (Array.isArray(raw?.matches)) {
      return {
        ...raw,
        bots: raw.matches.map((m) => ({
          id: m.agentId || m.id || '',
          name: m.name || m.agentId || '',
          ...(m.title ? { title: m.title } : {}),
          ...(m.snippet ? { snippet: m.snippet } : {}),
        })) as unknown as SearchAgentsResponse['bots'],
      };
    }
    return { ...raw, bots: [] };
  }

  async searchMessages(
    params:
      | string
      | {
          query: string;
          agentId?: string;
          limit?: number;
          cursor?: string;
          includeBots?: boolean;
        },
    limit = 50,
  ): Promise<SearchMessagesResponse> {
    const payload =
      typeof params === 'string'
        ? { query: params, limit }
        : {
            query: params.query,
            ...(params.agentId ? { agentId: params.agentId } : {}),
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
            ...(params.cursor ? { cursor: params.cursor } : {}),
            ...(params.includeBots !== undefined ? { includeBots: params.includeBots } : {}),
          };
    let raw: Partial<SearchMessagesResponse>;
    try {
      raw = await this.transport.rpc<Partial<SearchMessagesResponse>>('searchMessages', payload);
    } catch (err) {
      if (!isLegacyNotFoundError(err)) throw err;
      let bots: SearchMessagesBotHit[] = [];
      let fallbackMatches: SearchConversationItem[] = [];
      let nextCursor: string | undefined;
      let coverage: SearchMessagesResponse['coverage'];
      let hadLegacySuccess = false;
      try {
        const legacyRaw = await this.transport.rpc<
          Partial<SearchAgentsResponse> & {
            matches?: Array<Record<string, unknown>>;
            coverage?: SearchMessagesResponse['coverage'];
            nextCursor?: string;
          }
        >('searchAgents', {
          query: payload.query,
          limit: payload.limit ?? 50,
          ...(payload.cursor ? { cursor: payload.cursor, continuation: payload.cursor } : {}),
        });
        hadLegacySuccess = true;
        if (Array.isArray(legacyRaw?.bots)) {
          bots = legacyRaw.bots;
        }
        if (Array.isArray(legacyRaw?.matches)) {
          for (const m of legacyRaw.matches) {
            const aid = String(m.agentId ?? m.id ?? '');
            if (!aid) continue;
            if (payload.agentId && aid !== payload.agentId) continue;
            const entryId = typeof m.entryId === 'string' ? m.entryId : '';
            if (entryId) {
              fallbackMatches.push({
                agentId: aid,
                entryId,
                snippet: typeof m.snippet === 'string' ? m.snippet : '',
                timestampMs: typeof m.timestampMs === 'number' ? m.timestampMs : 0,
                ...(typeof m.seq === 'number' ? { seq: m.seq } : {}),
                ...(m.role === 'user' || m.role === 'assistant' ? { role: m.role } : {}),
              });
            } else if (!Array.isArray(legacyRaw?.bots)) {
              bots.push({
                agentId: aid,
                id: aid,
                name: String(m.name ?? aid),
                ...(typeof m.title === 'string' ? { title: m.title } : {}),
                ...(typeof m.snippet === 'string' ? { snippet: m.snippet } : {}),
              } as SearchMessagesBotHit);
            }
          }
        }
        if (typeof legacyRaw?.nextCursor === 'string' && legacyRaw.nextCursor) {
          nextCursor = legacyRaw.nextCursor;
        }
        if (legacyRaw?.coverage) coverage = legacyRaw.coverage;
      } catch (innerErr) {
        if (!isLegacyNotFoundError(innerErr)) throw innerErr;
      }

      if (fallbackMatches.length === 0) {
        try {
          const trRes = await this.transport.request<{
            messageMatches?: Array<{
              agentId?: string;
              entryId?: string;
              seq?: number;
              role?: string;
              timestampMs?: number;
              snippet?: string;
            }>;
          }>({
            method: 'POST',
            path: '/aiserver.v1.GrokBotService/SearchGrokBotTranscripts',
            body: {
              query: payload.query,
              limit: payload.limit ?? 30,
              ...(payload.agentId ? { agentId: payload.agentId } : {}),
            },
          });
          hadLegacySuccess = true;
          const trList = Array.isArray(trRes.data?.messageMatches) ? trRes.data.messageMatches : [];
          fallbackMatches = trList
            .filter((m): m is typeof m & { agentId: string } => typeof m.agentId === 'string' && m.agentId.length > 0)
            .map((m) => ({
              agentId: m.agentId,
              entryId: m.entryId ?? '',
              snippet: typeof m.snippet === 'string' ? m.snippet : '',
              timestampMs: typeof m.timestampMs === 'number' ? m.timestampMs : 0,
              ...(typeof m.seq === 'number' ? { seq: m.seq } : {}),
              ...(m.role === 'user' || m.role === 'assistant' ? { role: m.role } : {}),
            }));
        } catch (trErr) {
          const status =
            trErr instanceof TransportError
              ? trErr.status
              : trErr && typeof trErr === 'object' && 'status' in trErr
                ? Number((trErr as { status?: unknown }).status)
                : NaN;
          if (!isLegacyNotFoundError(trErr) && status !== 400 && status !== 404 && status !== 501) {
            throw trErr;
          }
        }
      }

      if (!hadLegacySuccess) {
        return { ok: false, query: payload.query, bots: [], matches: [], items: [] };
      }
      return {
        ok: true,
        query: payload.query,
        bots,
        matches: fallbackMatches,
        items: fallbackMatches,
        ...(nextCursor ? { nextCursor } : {}),
        ...(coverage ? { coverage } : {}),
      };
    }
    const matches = Array.isArray(raw?.matches)
      ? raw.matches
      : Array.isArray(raw?.items)
        ? raw.items
        : [];
    const items = Array.isArray(raw?.items) ? raw.items : matches;
    return {
      ok: raw?.ok ?? true,
      query: raw?.query ?? payload.query,
      bots: Array.isArray(raw?.bots) ? raw.bots : [],
      matches,
      items,
      ...(raw?.nextCursor ? { nextCursor: raw.nextCursor } : {}),
      ...(raw?.coverage ? { coverage: raw.coverage } : {}),
    };
  }

  async searchMedia(params: {
    query?: string;
    agentId?: string;
    kinds?: string[];
    limit?: number;
    cursor?: string;
  }): Promise<{ items: SearchMediaItem[]; nextCursor?: string }> {
    try {
      return await this.transport.rpc('searchMedia', params);
    } catch (err) {
      if (isLegacyNotFoundError(err)) return { items: [] };
      throw err;
    }
  }

  async searchConversation(
    agentId: string,
    query: string,
    beforeSeq?: number,
  ): Promise<SearchConversationResponse> {
    const raw = await this.transport.rpc<Partial<SearchConversationResponse>>('searchConversation', {
      agentId,
      query,
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    });
    const rawItems = Array.isArray(raw?.items)
      ? raw.items
      : Array.isArray(raw?.matches)
        ? raw.matches
        : [];
    return {
      ok: raw?.ok ?? true,
      query: raw?.query ?? query,
      items: rawItems,
      matches: Array.isArray(raw?.matches) ? raw.matches : rawItems,
      ...(raw?.nextCursor ? { nextCursor: raw.nextCursor } : {}),
      ...(raw?.coverage ? { coverage: raw.coverage } : {}),
    };
  }

  // Transcript
  private normalizeTranscriptWindowResponse(raw: unknown): TranscriptWindowResponse {
    if (Array.isArray(raw)) {
      return { entries: raw as TolerantTranscriptEntry[], nextBeforeSeq: null };
    }
    if (!raw || typeof raw !== 'object') {
      return { entries: [], nextBeforeSeq: null };
    }
    const obj = raw as Record<string, unknown>;
    const nestedPage = obj.page && typeof obj.page === 'object' ? (obj.page as Record<string, unknown>) : null;
    const entriesCandidate =
      (Array.isArray(obj.entries) ? obj.entries : null) ??
      (Array.isArray(nestedPage?.entries) ? nestedPage.entries : null) ??
      (Array.isArray(obj.transcript) ? obj.transcript : null) ??
      (Array.isArray(obj.messages) ? obj.messages : null) ??
      (Array.isArray(obj.items) ? obj.items : null) ??
      [];
    const nextBeforeSeqRaw = obj.nextBeforeSeq ?? nestedPage?.nextBeforeSeq ?? null;
    const nextBeforeSeq =
      typeof nextBeforeSeqRaw === 'number' && Number.isFinite(nextBeforeSeqRaw)
        ? nextBeforeSeqRaw
        : null;
    return {
      entries: entriesCandidate as TolerantTranscriptEntry[],
      nextBeforeSeq,
    };
  }

  async openAgentWindowed(body: TranscriptWindowRequest): Promise<TranscriptWindowResponse> {
    const limit =
      typeof body.limit === 'number' && Number.isFinite(body.limit) && body.limit > 0
        ? Math.floor(body.limit)
        : 80;
    const payload: Record<string, unknown> = { id: body.id, limit };
    try {
      const raw = await this.transport.rpc<unknown>('openAgentWindowed', payload);
      return this.normalizeTranscriptWindowResponse(raw);
    } catch {
      try {
        return await this.getAgentTranscriptTail({ ...body, limit });
      } catch {
        try {
          return await this.getAgentTranscriptWindow({ ...body, limit });
        } catch {
          const full = await this.transport.rpc<unknown>('getAgentTranscript', { id: body.id });
          return this.normalizeTranscriptWindowResponse(full);
        }
      }
    }
  }

  async getAgentTranscriptWindow(
    body: TranscriptWindowRequest,
  ): Promise<TranscriptWindowResponse> {
    const limit =
      typeof body.limit === 'number' && Number.isFinite(body.limit) && body.limit > 0
        ? Math.floor(body.limit)
        : 80;
    const payload: Record<string, unknown> = {
      id: body.id,
      limit,
      ...(body.beforeSeq !== undefined ? { beforeSeq: body.beforeSeq } : {}),
    };
    const raw = await this.transport.rpc<unknown>('getAgentTranscriptWindow', payload);
    return this.normalizeTranscriptWindowResponse(raw);
  }

  async getAgentTranscriptTail(
    body: TranscriptWindowRequest,
  ): Promise<TranscriptWindowResponse> {
    const limit =
      typeof body.limit === 'number' && Number.isFinite(body.limit) && body.limit > 0
        ? Math.floor(body.limit)
        : 80;
    const payload: Record<string, unknown> = {
      id: body.id,
      limit,
      ...(body.beforeSeq !== undefined ? { beforeSeq: body.beforeSeq } : {}),
    };
    const raw = await this.transport.rpc<unknown>('getAgentTranscriptTail', payload);
    return this.normalizeTranscriptWindowResponse(raw);
  }

  // Sending & run control
  sendPrompt(body: SendPromptRequest): Promise<SendPromptResponse> {
    const compatBody: Record<string, unknown> = { ...body };
    const replyTo = (body as Record<string, unknown>).replyTo;
    if (typeof replyTo === 'string' && replyTo && compatBody.replyToId === undefined) {
      compatBody.replyToId = replyTo;
    }
    const quote = (body as Record<string, unknown>).quote;
    if (quote !== undefined && compatBody.replyQuote === undefined) {
      compatBody.replyQuote = quote;
    }
    return this.transport.rpc('sendPrompt', compatBody);
  }

  async promptAcceptanceStatus(clientNonce: string, agentId?: string): Promise<SendPromptResponse> {
    const res = await this.transport.rpc<SendPromptResponse & { outcome?: string }>('promptAcceptanceStatus', {
      clientNonce,
      ...(agentId ? { agentId } : {}),
    });
    if (res && typeof res === 'object' && res.accepted === undefined && res.outcome === 'accepted') {
      return { ...res, accepted: true };
    }
    return res;
  }

  interruptAgentRun(id: string): Promise<{ accepted: boolean }> {
    return this.transport.rpc('interruptAgentRun', { id });
  }

  getSessionProjection(agentId: string): Promise<{
    ok: boolean;
    projection: {
      version: number;
      agentId: string;
      generatedAtMs: number;
      status: { isRunning: boolean; awaitingUserResponse: unknown | null };
      plan: {
        status: string;
        title?: string;
        content?: string;
        feedback?: string;
        version?: number;
      } | null;
      goal: {
        objective?: string;
        status: string;
        roundsCompleted?: number;
        maxRounds?: number;
        blockReason?: string | null;
      } | null;
      workingState: {
        touchedFiles?: string[];
        verifications?: Array<{ command: string; passed: boolean; summary?: string; atMs?: number }>;
      };
      activeSubagents?: Array<{
        id: string;
        title?: string;
        prompt?: string;
        subagentType?: string;
        status?: string;
        model?: string;
        currentActivity?: string;
        background?: boolean;
        startedAtMs?: number;
        endedAtMs?: number;
        stepsCompleted?: number;
        result?: string;
        error?: string;
      }>;
      backgroundJobs?: Array<{
        jobId: string;
        command: string;
        label?: string;
        waitingFor?: string;
        status: string;
        startedAtMs?: number;
        exitCode?: number | null;
      }>;
      pendingApprovalsCount?: number;
      fileSnapshotsCount?: number;
    };
  }> {
    return this.transport.rpc('getSessionProjection', { agentId });
  }

  cancelActiveTool(agentId: string): Promise<{ ok: boolean; cancelled: boolean }> {
    return this.transport.rpc('cancelActiveTool', { agentId });
  }

  stopBackgroundJob(
    agentId: string,
    jobId: string,
  ): Promise<{ ok: boolean; job?: { jobId: string; status: string }; error?: string }> {
    return this.transport.rpc('stopBackgroundJob', { agentId, jobId });
  }

  stopSubagent(
    agentId: string,
    subagentId: string,
    reason?: string,
  ): Promise<{ ok: boolean; stopped: boolean }> {
    return this.transport.rpc('stopSubagent', {
      agentId,
      subagentId,
      ...(reason ? { reason } : {}),
    });
  }

  resolvePlanMode(
    agentId: string,
    decision: 'approve' | 'reject' | 'exit',
    feedback = '',
  ): Promise<{ ok: boolean; plan?: { status: string; title?: string } }> {
    return this.transport.rpc('resolvePlanMode', { agentId, decision, feedback });
  }

  controlAgentGoal(
    agentId: string,
    action: 'pause' | 'resume' | 'clear',
  ): Promise<{ ok: boolean; goal?: { status: string; objective?: string } | null }> {
    return this.transport.rpc('controlAgentGoal', { agentId, action });
  }

  startFreshConversation(
    id: string,
    opts?: { carrySummary?: boolean; hardDelete?: boolean },
  ): Promise<{
    ok?: boolean;
    archived?: boolean;
    topicEpoch?: number;
    carrySummary?: boolean;
    hardDeleted?: boolean;
  } | null> {
    return this.transport.rpc('startFreshConversation', {
      id,
      ...(opts?.carrySummary ? { carrySummary: true } : {}),
      ...(opts?.hardDelete ? { hardDelete: true } : {}),
    });
  }

  clearConversationHistory(id: string): Promise<{ ok?: boolean; hardDeleted?: boolean } | null> {
    return this.transport.rpc('clearConversationHistory', { id });
  }

  rollBackConversation(id: string, toEntryId: string): Promise<null> {
    return this.transport.rpc('rollBackConversation', { id, toEntryId });
  }

  editMessage(
    agentId: string,
    entryId: string,
    content: string,
    rerun = true,
  ): Promise<EditMessageResponse> {
    return this.transport.rpc('editMessage', { agentId, entryId, content, rerun });
  }

  regenerateMessage(agentId: string, entryId?: string): Promise<RegenerateMessageResponse> {
    return this.transport.rpc('regenerateMessage', {
      agentId,
      ...(entryId ? { entryId } : {}),
    });
  }

  branchConversation(
    id: string,
    toEntryId: string,
    name?: string,
  ): Promise<{
    ok: boolean;
    agent: AgentSummary;
    transcript: unknown[];
    branchedFrom: { agentId: string; entryId: string };
  }> {
    return this.transport.rpc('branchConversation', {
      id,
      toEntryId,
      ...(name ? { name } : {}),
    });
  }

  async getLinkPreview(
    url: string,
    opts?: { cacheOnly?: boolean },
  ): Promise<LinkPreviewResponse> {
    try {
      const r = await this.transport.request<LinkPreviewResponse>({
        method: 'POST',
        path: '/local/link-preview',
        body: { url, ...(opts?.cacheOnly ? { cacheOnly: true } : {}) },
      });
      if (r.data?.ok && r.data.preview) {
        return r.data;
      }
    } catch {
      // Fall back to desktop main-process link preview fetcher on legacy Hosts
    }
    if (!opts?.cacheOnly) {
      const desktopPreview = await getDesktopBridge()?.app?.fetchLinkPreview?.(url).catch(() => null);
      if (desktopPreview?.ok && desktopPreview.preview) {
        return {
          ok: true,
          cached: false,
          preview: desktopPreview.preview as unknown as LinkPreviewResponse['preview'],
        };
      }
    }
    return { ok: false, cached: false, preview: null };
  }

  voteFeedback(agentId: string, entryId: string, vote: 'up' | 'down'): Promise<null> {
    return this.transport.rpc('voteFeedback', { agentId, entryId, vote });
  }

  reactToMessage(
    agentId: string,
    entryId: string,
    emoji: string,
  ): Promise<{ ok?: boolean; reactions?: Record<string, string[]> } | null> {
    return this.transport.rpc('reactToMessage', { agentId, entryId, emoji, reaction: emoji });
  }

  async deleteMessages(
    agentId: string,
    ids: string[],
  ): Promise<{ ok: boolean; agentId: string; deletedIds: string[]; remainingCount: number }> {
    const r = await this.transport.request<{
      ok: boolean;
      agentId: string;
      deletedIds: string[];
      remainingCount: number;
    }>({
      method: 'POST',
      path: '/local/messages/delete',
      body: { agentId, ids },
    });
    return r.data;
  }

  // Cards: Approvals, Forms, Secrets
  resolveApproval(params: {
    agentId: string;
    entryId: string;
    approvalType: ApprovalType;
    decision: 'allow' | 'allow-once' | 'deny' | 'always';
    requestId?: string;
  }): Promise<unknown> {
    const map: Record<ApprovalType, string> = {
      'auto-review-approval': 'resolveAutoReviewApproval',
      'local-tool-permission': 'resolveLocalToolPermission',
      'connector-grant': 'resolveConnectorGrant',
      'virtual-card-approval': 'resolveVirtualCardApproval',
      'meeting-join-consent': 'resolveAutoReviewApproval',
      'cookie-origin-approval': 'resolveAutoReviewApproval',
      'publish-approval': 'resolveAutoReviewApproval',
      'x-money-challenge': 'respondToWidget',
      'credential-request': 'submitSecret',
    };
    const method = map[params.approvalType] ?? 'resolveAutoReviewApproval';
    const rawDecision = params.decision;
    let decision: string = rawDecision;
    let resolution: string;
    if (method === 'resolveAutoReviewApproval') {
      if (decision === 'allow-once') decision = 'allow';
      resolution = rawDecision === 'deny' ? 'denied' : rawDecision === 'always' ? 'always' : 'approved';
    } else if (method === 'resolveLocalToolPermission') {
      if (decision === 'allow') decision = 'allow-once';
      resolution =
        rawDecision === 'deny' ? 'deny' : rawDecision === 'always' ? 'always' : 'allow-once';
    } else if (method === 'resolveConnectorGrant') {
      if (decision === 'allow') decision = 'allow-once';
      resolution =
        rawDecision === 'deny'
          ? 'skipped'
          : rawDecision === 'always'
            ? 'always_this_bot'
            : 'allowed';
    } else if (method === 'resolveVirtualCardApproval') {
      if (decision === 'allow') decision = 'allow-once';
      resolution = rawDecision === 'deny' ? 'denied' : 'approved';
    } else {
      resolution = rawDecision === 'deny' ? 'denied' : 'approved';
    }
    const requestId = params.requestId?.trim() || params.entryId;
    const payload: Record<string, unknown> = {
      agentId: params.agentId,
      entryId: params.entryId,
      requestId,
      decision,
      resolution,
    };
    return this.transport.rpc(method, payload);
  }

  respondToWidget(agentId: string, entryId: string, value: unknown): Promise<{ accepted?: boolean } | null> {
    const resolvedValue = normaliseWidgetResponseValue(value);
    return this.transport.rpc('respondToWidget', { agentId, entryId, value: resolvedValue });
  }

  dismissWidget(agentId: string, entryId: string): Promise<{ accepted?: boolean } | null> {
    return this.transport.rpc('dismissWidget', { agentId, entryId });
  }

  submitUserForm(agentId: string, entryId: string, values: Record<string, unknown>): Promise<null> {
    return this.transport.rpc('submitUserForm', { agentId, entryId, values });
  }

  dismissUserForm(agentId: string, entryId: string): Promise<null> {
    return this.transport.rpc('dismissUserForm', { agentId, entryId });
  }

  submitSecret(agentId: string, entryId: string, value: string): Promise<null> {
    return this.transport.rpc('submitSecret', { agentId, entryId, value });
  }

  private readonly binaryUploadSupportByHost = new Map<string, boolean>();

  private binaryUploadScopeKey(): string {
    if (this.transport.mode !== 'browser') return `mode:${this.transport.mode}`;
    const explicit = this.transport.getActiveBaseUrl?.()?.trim().replace(/\/+$/, '');
    if (explicit) return explicit.toLowerCase();
    const assetProbe = this.transport.assetUrl?.('/local/attachments/upload')?.trim();
    if (assetProbe && /^https?:\/\//i.test(assetProbe)) {
      try {
        return new URL(assetProbe).origin.toLowerCase();
      } catch {
        // fall through
      }
    }
    if (typeof window !== 'undefined' && window.location?.origin) {
      return window.location.origin.toLowerCase();
    }
    return 'browser:default';
  }

  clearBinaryUploadCache(): void {
    this.binaryUploadSupportByHost.clear();
  }

  canParallelBinaryUpload(): boolean {
    if (this.transport.mode !== 'browser') return false;
    return this.binaryUploadSupportByHost.get(this.binaryUploadScopeKey()) !== false;
  }

  // Attachments
  async uploadAttachmentChunk(
    body: {
      agentId: string;
      uploadId: string;
      filename: string;
      offset: number;
      totalSize: number;
      bytesBase64: string;
      rawBytes?: Uint8Array;
    },
    opts?: { signal?: AbortSignal },
  ): Promise<{ committedPath?: string }> {
    const raw = body.rawBytes;
    const scopeKey = this.binaryUploadScopeKey();
    if (raw && this.transport.mode === 'browser' && this.binaryUploadSupportByHost.get(scopeKey) !== false) {
      const q = new URLSearchParams({
        agentId: body.agentId,
        uploadId: body.uploadId,
        filename: body.filename,
        offset: String(body.offset),
        totalSize: String(body.totalSize),
      });
      try {
        const res = await this.transport.request<{ committedPath?: string }>({
          method: 'POST',
          path: `/local/attachments/upload?${q.toString()}`,
          body: raw,
          headers: { 'Content-Type': 'application/octet-stream' },
          timeoutMs: 90_000,
          signal: opts?.signal,
        });
        this.binaryUploadSupportByHost.set(scopeKey, true);
        return res.data;
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (status === 404 || status === 405 || status === 501) {
          this.binaryUploadSupportByHost.set(scopeKey, false);
        } else {
          throw err;
        }
      }
    }
    const base64 = body.bytesBase64 || (raw ? uint8ToBase64Local(raw) : '');
    return this.transport.rpc(
      'uploadAttachmentChunk',
      {
        agentId: body.agentId,
        uploadId: body.uploadId,
        filename: body.filename,
        offset: body.offset,
        totalSize: body.totalSize,
        bytesBase64: base64,
      },
      { timeoutMs: 60_000, signal: opts?.signal },
    );
  }

  uploadAttachment(body: {
    agentId: string;
    filename: string;
    bytesBase64: string;
  }): Promise<{ path: string }> {
    return this.transport.rpc('uploadAttachment', body, { timeoutMs: 60_000 });
  }

  readAttachmentImage(path: string, agentId?: string): Promise<{ dataUrl: string }> {
    return this.transport.rpc('readAttachmentImage', {
      path,
      ...(agentId ? { agentId } : {}),
    });
  }

  readAttachmentChunk(
    agentId: string,
    path: string,
    offset = 0,
    length = 65536,
  ): Promise<{ bytesBase64: string; totalSize: number; mime: string }> {
    return this.transport.rpc('readAttachmentChunk', { agentId, path, offset, length });
  }

  // Host settings & status
  getHostSettings(): Promise<HostSettings> {
    return this.transport.rpc('getHostSettings', {});
  }

  setHostSettings(
    patch: Partial<HostSettings> & { localToolPermissionMachineId?: string },
  ): Promise<HostSettings> {
    return this.transport.rpc('setHostSettings', patch);
  }

  getHostStatus(): Promise<{
    hostVersion?: string;
    latestHostVersion?: string;
    hostUpdateAvailable?: boolean;
    isBusy?: boolean;
    capabilities?: string[];
  }> {
    return this.transport.rpc('getHostStatus', {});
  }

  setWindowFocused(focused: boolean): Promise<null> {
    return this.transport.rpc('setWindowFocused', { focused, isFocused: focused });
  }

  getTrays(): Promise<Array<{ id: string; title?: string; message?: string; level?: string }>> {
    return this.transport.rpc('getTrays', {});
  }

  dismissTray(id: string): Promise<null> {
    return this.transport.rpc('dismissTray', { id });
  }

  // ForeverBox (Computer)
  getForeverBoxStatus(id: string): Promise<ForeverBoxStatusResponse> {
    return this.transport.rpc('getForeverBoxStatus', { id });
  }

  ensureForeverBox(id: string): Promise<ForeverBoxStatusResponse> {
    return this.transport.rpc('ensureForeverBox', { id }, { timeoutMs: 65_000 });
  }

  handBackForeverBox(id: string): Promise<null> {
    return this.transport.rpc('handBackForeverBox', { id });
  }

  async exportSharedBrowserState(
    agentId: string,
    allowedHosts: string[],
  ): Promise<{
    ok: boolean;
    allowedHosts: string[];
    cookies: Array<Record<string, unknown>>;
    storage?: Array<Record<string, unknown>>;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      allowedHosts: string[];
      cookies: Array<Record<string, unknown>>;
      storage?: Array<Record<string, unknown>>;
    }>({
      method: 'POST',
      path: `/local/agents/${encodeURIComponent(agentId)}/box/shared-browser/export`,
      body: { allowedHosts },
    });
    return r.data;
  }

  async importSharedBrowserState(
    agentId: string,
    payload: {
      allowedHosts: string[];
      cookies: Array<Record<string, unknown>>;
      storage?: Array<Record<string, unknown>>;
    },
  ): Promise<{
    ok: boolean;
    importedCookies?: number;
    importedOrigins?: number;
    allowedHosts?: string[];
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      importedCookies?: number;
      importedOrigins?: number;
      allowedHosts?: string[];
    }>({
      method: 'POST',
      path: `/local/agents/${encodeURIComponent(agentId)}/box/shared-browser/import`,
      body: payload,
    });
    return r.data;
  }

  // Automations, Workflows, Subagents, Agent Exchange
  getAgentAutomations(id: string): Promise<Array<AutomationSummary & { triggerType?: 'cron' | 'webhook' | 'event' | 'manual' | string; timeZone?: string; eventTrigger?: Record<string, unknown>; webhook?: { id: string } | null }>> {
    return this.transport.rpc('getAgentAutomations', { id });
  }

  createAgentAutomation(
    id: string,
    automation: {
      name: string;
      triggerType?: 'cron' | 'webhook' | 'event' | 'manual';
      cron?: string;
      timeZone?: string;
      eventTrigger?: Record<string, unknown>;
      prompt: string;
      enabled?: boolean;
      unattendedPolicy?: 'ask' | 'allow-read-only' | 'allow-all' | 'skip';
      schedule?: { kind: 'cron' | 'webhook' | 'event' | 'manual'; cron?: string; timeZone?: string };
    },
  ): Promise<AutomationSummary & { triggerType?: 'cron' | 'webhook' | 'event' | 'manual' | string; timeZone?: string; eventTrigger?: Record<string, unknown>; webhook?: { id: string } | null }> {
    return this.transport.rpc('createAgentAutomation', { id, automation });
  }

  updateAgentAutomation(
    id: string,
    automationId: string,
    automation: {
      name?: string;
      triggerType?: 'cron' | 'webhook' | 'event' | 'manual';
      cron?: string;
      timeZone?: string;
      eventTrigger?: Record<string, unknown>;
      prompt?: string;
      enabled?: boolean;
      unattendedPolicy?: 'ask' | 'allow-read-only' | 'allow-all' | 'skip';
      schedule?: { kind: 'cron' | 'webhook' | 'event' | 'manual'; cron?: string; timeZone?: string };
    },
  ): Promise<AutomationSummary & { triggerType?: 'cron' | 'webhook' | 'event' | 'manual' | string; timeZone?: string; eventTrigger?: Record<string, unknown>; webhook?: { id: string } | null }> {
    return this.transport.rpc('updateAgentAutomation', { id, automationId, automation });
  }

  getAutomationWebhookCredential(
    id: string,
    automationId: string,
  ): Promise<AutomationWebhookCredentialResponse & { targetUrl?: string; headers?: Record<string, string> }> {
    return this.transport.rpc('getAutomationWebhookCredential', { id, automationId });
  }

  async updateAutomationWebhook(
    automationId: string,
    patch: InboundWebhookHeaders & { targetUrl?: string; headers?: Record<string, string>; rotateSecret?: boolean },
  ): Promise<AutomationWebhookCredentialResponse & { ok?: boolean; targetUrl?: string; headers?: Record<string, string> }> {
    const r = await this.transport.request<
      AutomationWebhookCredentialResponse & { ok?: boolean; targetUrl?: string; headers?: Record<string, string> }
    >({
      method: 'PATCH',
      path: `/local/automations/${encodeURIComponent(automationId)}/webhook`,
      body: patch,
    });
    return r.data;
  }

  deleteAgentAutomation(id: string, automationId: string): Promise<null> {
    return this.transport.rpc('deleteAgentAutomation', { id, automationId });
  }

  runAgentAutomationNow(id: string, automationId: string): Promise<null> {
    return this.transport.rpc('runAgentAutomationNow', { id, automationId });
  }

  setAgentAutomationEnabled(id: string, automationId: string, enabled: boolean): Promise<null> {
    return this.transport.rpc('setAgentAutomationEnabled', { id, automationId, enabled });
  }

  async getAutomationRuns(
    id: string,
    automationId: string,
    limit = 10,
  ): Promise<RoutineRunRecord[]> {
    try {
      const r = await this.transport.request<
        RoutineRunRecord[] | { runs?: RoutineRunRecord[]; items?: RoutineRunRecord[] }
      >({
        method: 'GET',
        path: `/local/automations/${encodeURIComponent(automationId)}/runs?limit=${encodeURIComponent(String(limit))}`,
      });
      const raw = r.data;
      const list = Array.isArray(raw) ? raw : (raw?.runs ?? raw?.items ?? []);
      return list.slice(0, limit);
    } catch {
      try {
        const res = await this.transport.rpc<
          RoutineRunRecord[] | { runs?: RoutineRunRecord[]; items?: RoutineRunRecord[] }
        >('getAutomationRuns', { id, automationId, limit });
        const list = Array.isArray(res) ? res : (res?.runs ?? res?.items ?? []);
        return list.slice(0, limit);
      } catch {
        return [];
      }
    }
  }

  async getAgentExchange(
    id: string,
    peerAgentId: string,
    limit?: number,
  ): Promise<AgentExchangeResponse> {
    try {
      return await this.transport.rpc('getAgentExchange', {
        id,
        peerAgentId,
        ...(limit !== undefined ? { limit } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? '');
      const isLegacyMissing =
        isLegacyNotFoundError(err) || /unknown gateway method|unknown-method/i.test(msg);
      if (!isLegacyMissing) throw err;
      const bounded = Math.max(1, Math.min(limit ?? 60, 200));
      const fetchLimit = Math.max(bounded * 4, 200);
      let rawEntries: TolerantTranscriptEntry[] = [];
      try {
        const tail = await this.getAgentTranscriptTail({ id, limit: fetchLimit });
        if (Array.isArray(tail?.entries) && tail.entries.length > 0) {
          rawEntries = tail.entries;
        }
      } catch {
        // Fallback below
      }
      if (rawEntries.length === 0) {
        try {
          const win = await this.getAgentTranscriptWindow({ id, limit: fetchLimit });
          if (Array.isArray(win?.entries) && win.entries.length > 0) {
            rawEntries = win.entries;
          }
        } catch {
          // Fallback below
        }
      }
      if (rawEntries.length === 0) {
        try {
          const full = await this.transport.rpc<
            TolerantTranscriptEntry[] | { entries?: TolerantTranscriptEntry[] }
          >('getAgentTranscript', { id });
          rawEntries = Array.isArray(full) ? full : Array.isArray(full?.entries) ? full.entries : [];
        } catch {
          rawEntries = [];
        }
      }
      const refId = (val: unknown): string => {
        if (typeof val === 'string') return val.trim();
        if (val && typeof val === 'object' && 'id' in val) {
          const inner = (val as { id?: unknown }).id;
          return typeof inner === 'string' ? inner.trim() : '';
        }
        return '';
      };
      const filtered = rawEntries.filter((e) => {
        const rec = e as unknown as Record<string, unknown>;
        const kind = typeof rec.kind === 'string' ? rec.kind : '';
        if (kind !== 'message' && kind !== 'agent-message' && kind !== 'send-message') return false;
        const msgObj =
          rec.message && typeof rec.message === 'object'
            ? (rec.message as Record<string, unknown>)
            : undefined;
        const fromId = refId(rec.fromAgent) || refId(msgObj?.fromAgent);
        const toId = refId(rec.toAgent) || refId(msgObj?.toAgent);
        return fromId === peerAgentId || toId === peerAgentId;
      });
      return { ok: true, entries: filtered.slice(-bounded) };
    }
  }

  getAgentWorkflows(id: string): Promise<WorkflowSummary[]> {
    return this.transport.rpc('getAgentWorkflows', { id });
  }

  getSubagents(id: string): Promise<{ items: Array<{ id: string; name: string; status: string }> }> {
    return this.transport.rpc('getSubagents', { id });
  }

  // Models
  async getModelSummary(): Promise<ModelSummaryResponse> {
    try {
      const r = await this.transport.request<ModelSummaryResponse>({
        method: 'GET',
        path: '/local/model/summary',
      });
      return r.data;
    } catch (err) {
      if (!isLegacyNotFoundError(err)) throw err;
      try {
        const legacy = await this.getModelConfig();
        if (legacy?.ok && legacy.config) {
          const providerById = new Map((legacy.config.providers ?? []).map((p) => [p.id, p]));
          const profiles = (legacy.config.profiles ?? []).map((prof) => {
            const prov = providerById.get(prof.providerId);
            return {
              id: prof.id,
              name: prof.name,
              providerId: prof.providerId,
              providerName: prov?.name || prof.providerId,
              model: prof.model,
              authType: prov?.authType ?? 'api-key',
              ...(prov?.accountLabel ? { accountLabel: prov.accountLabel } : {}),
              ...(prov?.oauthStatus ? { oauthStatus: prov.oauthStatus } : {}),
              ...(prov?.oauthExpiresAtMs ? { oauthExpiresAtMs: prov.oauthExpiresAtMs } : {}),
              ...(prof.efforts ? { efforts: prof.efforts } : {}),
              ...(prof.contextWindowTokens !== undefined ? { contextWindowTokens: prof.contextWindowTokens } : {}),
              ...(prof.summaryThresholdTokens !== undefined ? { summaryThresholdTokens: prof.summaryThresholdTokens } : {}),
            };
          });
          return {
            ok: true,
            revision: legacy.reload?.revision ?? '0',
            defaultRoute: legacy.config.defaultRoute ?? null,
            botRoutes: legacy.config.botRoutes ?? {},
            voiceCallRoute: legacy.config.scenarioRoutes?.voiceCall ?? null,
            botVoiceRoutes: legacy.config.botVoiceRoutes ?? {},
            profiles,
            canEditDefaultRoute: Boolean(legacy.canConfigureModel),
          };
        }
      } catch {
        // Fall through to empty summary if /local/model is also unavailable
      }
      return {
        ok: false,
        revision: '0',
        defaultRoute: null,
        botRoutes: {},
        voiceCallRoute: null,
        botVoiceRoutes: {},
        profiles: [],
        canEditDefaultRoute: false,
      };
    }
  }

  private coerceRouteEffort(
    profileId: string,
    effort: string | undefined,
    profiles: Array<{ id: string; efforts?: string[] }>,
  ): string {
    const validEfforts = new Set(profiles.find((p) => p.id === profileId)?.efforts ?? []);
    if (effort && (effort === 'default' || validEfforts.size === 0 || validEfforts.has(effort))) {
      return effort;
    }
    return 'default';
  }

  async setBotModelRoute(
    agentId: string,
    body: SetBotModelRoute,
  ): Promise<SetBotModelRouteResponse> {
    try {
      const r = await this.transport.request<SetBotModelRouteResponse>({
        method: 'POST',
        path: `/local/agents/${encodeURIComponent(agentId)}/model`,
        body,
      });
      return r.data;
    } catch (err) {
      if (!isLegacyNotFoundError(err)) throw err;
      const legacy = await this.getModelConfig();
      if (!legacy?.ok || !legacy.config) throw err;
      const nextBotRoutes = { ...(legacy.config.botRoutes ?? {}) };
      let nextRoute: SetBotModelRouteResponse['route'] = null;
      if (body.profileId === null) {
        delete nextBotRoutes[agentId];
      } else {
        const existing = nextBotRoutes[agentId];
        const effort = this.coerceRouteEffort(
          body.profileId,
          body.effort ?? existing?.effort ?? 'default',
          legacy.config.profiles ?? [],
        );
        nextRoute = {
          profileId: body.profileId,
          effort: effort as NonNullable<SetBotModelRouteResponse['route']>['effort'],
          fallbacks: body.fallbacks ?? existing?.fallbacks ?? [],
        };
        nextBotRoutes[agentId] = nextRoute;
      }
      const isMemberScope = (legacy as { scope?: string }).scope === 'member';
      const saved = isMemberScope
        ? await this.transport
            .request<LocalModelResponse>({
              method: 'PUT',
              path: '/local/model',
              body: { botRoutes: nextBotRoutes },
            })
            .then((r) => r.data)
        : await this.updateModelConfig({
            ...legacy.config,
            botRoutes: nextBotRoutes,
            ...(legacy.routingMigrated === true ? { migrateLegacyRouting: true } : {}),
          });
      return {
        ok: Boolean(saved?.ok),
        agentId,
        applied: 'next_turn',
        wasBusy: false,
        route: nextRoute,
        revision: saved?.reload?.revision ?? legacy.reload?.revision ?? '0',
      };
    }
  }

  async setBotVoiceModelRoute(
    agentId: string,
    body: SetBotVoiceModelRoute,
  ): Promise<SetBotVoiceModelRouteResponse> {
    try {
      const r = await this.transport.request<SetBotVoiceModelRouteResponse>({
        method: 'POST',
        path: `/local/agents/${encodeURIComponent(agentId)}/voice-model`,
        body,
      });
      return r.data;
    } catch (err) {
      if (!isLegacyNotFoundError(err)) throw err;
      const legacy = await this.getModelConfig();
      if (!legacy?.ok || !legacy.config) throw err;
      const nextBotVoiceRoutes = { ...(legacy.config.botVoiceRoutes ?? {}) };
      let nextRoute: SetBotVoiceModelRouteResponse['route'] = null;
      if (body.profileId === null) {
        delete nextBotVoiceRoutes[agentId];
      } else {
        const existing = nextBotVoiceRoutes[agentId];
        const effort = this.coerceRouteEffort(
          body.profileId,
          body.effort ?? existing?.effort ?? 'default',
          legacy.config.profiles ?? [],
        );
        nextRoute = {
          profileId: body.profileId,
          effort: effort as NonNullable<SetBotVoiceModelRouteResponse['route']>['effort'],
        };
        nextBotVoiceRoutes[agentId] = nextRoute;
      }
      const saved = await this.updateModelConfig({
        ...legacy.config,
        botVoiceRoutes: nextBotVoiceRoutes,
        ...(legacy.routingMigrated === true ? { migrateLegacyRouting: true } : {}),
      });
      return {
        ok: Boolean(saved?.ok),
        agentId,
        route: nextRoute,
        revision: saved?.reload?.revision ?? legacy.reload?.revision ?? '0',
      };
    }
  }

  async setVoiceCallModelRoute(body: SetVoiceCallModelRoute): Promise<SetVoiceCallModelRouteResponse> {
    try {
      const r = await this.transport.request<SetVoiceCallModelRouteResponse>({
        method: 'POST',
        path: '/local/model/voice-call-route',
        body,
      });
      return r.data;
    } catch (err) {
      if (!isLegacyNotFoundError(err)) throw err;
      const legacy = await this.getModelConfig();
      if (!legacy?.ok || !legacy.config) throw err;
      const nextScenarioRoutes = { ...(legacy.config.scenarioRoutes ?? {}) };
      let nextRoute: SetVoiceCallModelRouteResponse['voiceCallRoute'] = null;
      if (body.profileId === null) {
        delete nextScenarioRoutes.voiceCall;
      } else {
        const existing = nextScenarioRoutes.voiceCall;
        const effort = this.coerceRouteEffort(
          body.profileId,
          body.effort ?? existing?.effort ?? 'default',
          legacy.config.profiles ?? [],
        );
        nextRoute = {
          profileId: body.profileId,
          effort: effort as NonNullable<SetVoiceCallModelRouteResponse['voiceCallRoute']>['effort'],
        };
        nextScenarioRoutes.voiceCall = nextRoute;
      }
      const saved = await this.updateModelConfig({
        ...legacy.config,
        scenarioRoutes: nextScenarioRoutes,
        ...(legacy.routingMigrated === true ? { migrateLegacyRouting: true } : {}),
      });
      return {
        ok: Boolean(saved?.ok),
        voiceCallRoute: nextRoute,
        revision: saved?.reload?.revision ?? legacy.reload?.revision ?? '0',
      };
    }
  }

  async setDefaultModelRoute(body: SetDefaultModelRoute): Promise<SetDefaultModelRouteResponse> {
    try {
      const r = await this.transport.request<SetDefaultModelRouteResponse>({
        method: 'POST',
        path: '/local/model/default-route',
        body,
      });
      return r.data;
    } catch (err) {
      if (!isLegacyNotFoundError(err)) throw err;
      const legacy = await this.getModelConfig();
      if (!legacy?.ok || !legacy.config) throw err;
      let nextDefault: SetDefaultModelRouteResponse['defaultRoute'] = null;
      if (body.profileId !== null) {
        const existing = legacy.config.defaultRoute;
        const effort = this.coerceRouteEffort(
          body.profileId,
          body.effort ?? existing?.effort ?? 'default',
          legacy.config.profiles ?? [],
        );
        nextDefault = {
          profileId: body.profileId,
          effort: effort as NonNullable<SetDefaultModelRouteResponse['defaultRoute']>['effort'],
          fallbacks: existing?.fallbacks ?? [],
        };
      }
      const isMemberScope = (legacy as { scope?: string }).scope === 'member';
      const saved = isMemberScope
        ? await this.transport
            .request<LocalModelResponse>({
              method: 'PUT',
              path: '/local/model',
              body: { userDefaultRoute: nextDefault },
            })
            .then((r) => r.data)
        : await this.updateModelConfig({
            ...legacy.config,
            defaultRoute: nextDefault,
            ...(legacy.routingMigrated === true ? { migrateLegacyRouting: true } : {}),
          });
      return {
        ok: Boolean(saved?.ok),
        defaultRoute: nextDefault,
        revision: saved?.reload?.revision ?? legacy.reload?.revision ?? '0',
      };
    }
  }

  async getModelConfig(): Promise<LocalModelResponse> {
    try {
      const r = await this.transport.request<LocalModelResponse>({ method: 'GET', path: '/local/model' });
      return r.data;
    } catch (err) {
      if (!isLegacyNotFoundError(err)) throw err;
      return {
        ok: false,
        config: {
          version: 1,
          providers: [],
          profiles: [],
          defaultRoute: null,
          botRoutes: {},
          scenarioRoutes: {},
        },
        configured: false,
        needsModel: false,
        reload: {
          revision: '0',
          status: 'applied',
          error: null,
          updatedAt: new Date(0).toISOString(),
        },
        canConfigureModel: false,
      };
    }
  }

  async updateModelConfig(config: ModelRoutingConfig & { migrateLegacyRouting?: boolean }): Promise<LocalModelResponse> {
    const r = await this.transport.request<LocalModelResponse>({
      method: 'PUT',
      path: '/local/model',
      body: config,
    });
    return r.data;
  }

  async fetchModelCatalog(body: { providerId?: string; provider?: unknown }): Promise<ModelCatalogResponse> {
    const r = await this.transport.request<ModelCatalogResponse>({
      method: 'POST',
      path: '/local/model/catalog',
      body,
    });
    return r.data;
  }

  async testModelConfig(body: Record<string, unknown>): Promise<ModelTestResponse> {
    const r = await this.transport.request<ModelTestResponse>({
      method: 'POST',
      path: '/local/model/test',
      body,
    });
    return r.data;
  }

  async forceModelReload(): Promise<unknown> {
    const r = await this.transport.request({ method: 'POST', path: '/local/model/reload/force', body: {} });
    return r.data;
  }

  async refreshModelOAuth(params: {
    profileId?: string;
    providerId?: string;
    oauthAccountId?: string;
  }): Promise<{ ok: boolean; account?: Record<string, unknown> }> {
    const r = await this.transport.request<{ ok: boolean; account?: Record<string, unknown> }>({
      method: 'POST',
      path: '/local/model/oauth/refresh',
      body: params,
    });
    return r.data ?? { ok: true };
  }

  // Context
  async getContextDetail(
    agentId: string,
    includeItems = true,
    workerId?: string,
  ): Promise<ContextOverviewItem> {
    const qs = new URLSearchParams({
      includeItems: includeItems ? '1' : '0',
      category: 'all',
    });
    if (workerId) qs.set('workerId', workerId);
    const r = await this.transport.request<ContextOverviewItem>({
      method: 'GET',
      path: `/local/context/${encodeURIComponent(agentId)}?${qs.toString()}`,
    });
    return r.data;
  }

  async compactContext(
    agentId: string,
    force = true,
    scope?: 'main' | 'workers' | 'all',
    resetIdleWorkers?: boolean,
  ): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = { force };
    if (scope) body.scope = scope;
    if (resetIdleWorkers !== undefined) body.resetIdleWorkers = resetIdleWorkers;
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: `/local/context/${encodeURIComponent(agentId)}/compact`,
      body,
    });
    return r.data;
  }

  async slimContext(
    agentId: string,
    opts?: { keepRecentMessages?: number; archiveToSubagentHistory?: boolean },
  ): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: `/local/context/${encodeURIComponent(agentId)}/slim`,
      body: opts ?? {},
    });
    return r.data;
  }

  async compactWorkerContext(agentId: string, subagentId?: string): Promise<Record<string, unknown>> {
    const path = subagentId
      ? `/local/context/${encodeURIComponent(agentId)}/workers/${encodeURIComponent(subagentId)}/compact`
      : `/local/context/${encodeURIComponent(agentId)}/workers/compact`;
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path,
      body: {},
    });
    return r.data;
  }

  async resetWorkerContext(agentId: string, subagentId?: string): Promise<Record<string, unknown>> {
    const path = subagentId
      ? `/local/context/${encodeURIComponent(agentId)}/workers/${encodeURIComponent(subagentId)}/reset`
      : `/local/context/${encodeURIComponent(agentId)}/workers/reset`;
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path,
      body: {},
    });
    return r.data;
  }

  // Bot Memory (with Legacy Host /local/memory & /local/context fallbacks)
  async getAgentMemory(agentId: string): Promise<BotMemoryResponse & { readOnly?: boolean; source?: string }> {
    const parsePayload = (d: Record<string, unknown>) => {
      const rawEntries = Array.isArray(d.entries) ? d.entries : Array.isArray(d.items) ? d.items : [];
      const entries: Array<BotMemoryEntry & { date?: string; title?: string }> = rawEntries
        .map((raw) => {
          const item = (raw ?? {}) as Record<string, unknown>;
          const contentStr = String(item.content ?? item.text ?? '');
          return {
            ...(typeof item.id === 'string' && item.id ? { id: item.id } : {}),
            ...(item.scope === 'agent' || item.scope === 'user'
              ? { scope: item.scope as 'agent' | 'user' }
              : {}),
            ...(typeof item.ownerId === 'string' ? { ownerId: item.ownerId } : {}),
            ...(typeof item.category === 'string' ? { category: item.category as BotMemoryEntry['category'] } : {}),
            ...(typeof item.status === 'string' ? { status: item.status as BotMemoryEntry['status'] } : {}),
            ...(typeof item.date === 'string' && item.date ? { date: item.date } : {}),
            ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
            content: contentStr,
            ...(Array.isArray(item.tags) ? { tags: item.tags.filter((t): t is string => typeof t === 'string') } : {}),
            ...(typeof item.importance === 'number' ? { importance: item.importance } : {}),
            ...(typeof item.confidence === 'number' ? { confidence: item.confidence } : {}),
            ...(typeof item.pinned === 'boolean' ? { pinned: item.pinned } : {}),
            ...(typeof item.source === 'string' ? { source: item.source } : {}),
            ...(typeof item.evidenceCount === 'number' ? { evidenceCount: item.evidenceCount } : {}),
            ...(item.supersededBy === null || typeof item.supersededBy === 'string'
              ? { supersededBy: item.supersededBy }
              : {}),
            ...(typeof item.validAtMs === 'number' ? { validAtMs: item.validAtMs } : {}),
            ...(typeof item.invalidAtMs === 'number' ? { invalidAtMs: item.invalidAtMs } : {}),
            ...(typeof item.updatedAtMs === 'number' ? { updatedAtMs: item.updatedAtMs } : {}),
          };
        })
        .filter((item) => item.content.length > 0);
      const rawContent =
        typeof d.content === 'string'
          ? d.content
          : typeof d.memory === 'string'
            ? d.memory
            : typeof d.profile === 'string'
              ? d.profile
              : typeof d.markdown === 'string'
                ? d.markdown
                : '';
      const synthesized = rawContent;
      return {
        content: synthesized,
        entries,
        ...(typeof d.activeCount === 'number' ? { activeCount: d.activeCount } : {}),
        ...(typeof d.archivedCount === 'number' ? { archivedCount: d.archivedCount } : {}),
        ...(typeof d.learnEnabled === 'boolean' ? { learnEnabled: d.learnEnabled } : {}),
        ...(d.lastExtractedAtMs === null || typeof d.lastExtractedAtMs === 'number'
          ? { lastExtractedAtMs: d.lastExtractedAtMs }
          : {}),
        ...(d.lastDreamAtMs === null || typeof d.lastDreamAtMs === 'number'
          ? { lastDreamAtMs: d.lastDreamAtMs }
          : {}),
        ...(d.settings && typeof d.settings === 'object'
          ? { settings: d.settings as BotMemoryResponse['settings'] }
          : {}),
        updatedAtMs: (typeof d.updatedAtMs === 'number' ? d.updatedAtMs : null) as number | null,
      };
    };

    try {
      const r = await this.transport.request<Record<string, unknown>>({
        method: 'GET',
        path: `/local/agents/${encodeURIComponent(agentId)}/memory`,
      });
      return parsePayload((r.data ?? {}) as Record<string, unknown>);
    } catch (err) {
      const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
      if (status !== 404 && status !== 405 && status !== 501) throw err;
    }

    try {
      const r2 = await this.transport.request<Record<string, unknown>>({
        method: 'GET',
        path: `/local/memory?agentId=${encodeURIComponent(agentId)}`,
      });
      return parsePayload((r2.data ?? {}) as Record<string, unknown>);
    } catch (err2) {
      const status2 = (err2 as { status?: number; statusCode?: number })?.status ?? (err2 as { statusCode?: number })?.statusCode;
      if (status2 !== 404 && status2 !== 405 && status2 !== 501) throw err2;
    }

    // Legacy Host fallback 1: try readMainAgentContext RPC if available
    try {
      const mainCtx = await this.transport.rpc<unknown>('readMainAgentContext', { id: agentId });
      const parsedMain = extractMemoryFromMainContext(mainCtx);
      if (parsedMain.content.trim().length > 0 || parsedMain.entries.length > 0) {
        return {
          content: parsedMain.content,
          entries: parsedMain.entries,
          updatedAtMs: null,
          readOnly: true,
          source: 'main_context_fallback',
        };
      }
    } catch {
      // Continue to context snapshot fallback
    }

    // Legacy Host fallback 2: extract memory sections from full context inspection
    try {
      const ctx = await this.transport.request<{
        items?: Array<{ category?: string; title?: string; content?: string; text?: string; preview?: string }>;
        context?: { items?: Array<{ category?: string; title?: string; content?: string; text?: string; preview?: string }> };
      }>({
        method: 'GET',
        path: `/local/context/${encodeURIComponent(agentId)}?includeItems=1&category=all`,
      });
      const ctxItems = Array.isArray(ctx.data?.items)
        ? ctx.data!.items
        : Array.isArray(ctx.data?.context?.items)
          ? ctx.data!.context!.items
          : [];
      const extracted = extractMemoryFromContextItems(ctxItems);
      if (extracted.trim().length > 0) {
        return { content: extracted, entries: [], updatedAtMs: null, readOnly: true, source: 'context_fallback' };
      }
    } catch {
      // Continue to workspace files fallback
    }

    // Legacy Host fallback 3: inspect workspace files for profile.md / memory.md
    try {
      const filesResp = await this.transport.request<{
        files?: Array<{ name?: string; path?: string }>;
        items?: Array<{ name?: string; path?: string }>;
      }>({
        method: 'GET',
        path: `/local/files?agentId=${encodeURIComponent(agentId)}`,
      });
      const fileList = Array.isArray(filesResp.data?.files)
        ? filesResp.data!.files
        : Array.isArray(filesResp.data?.items)
          ? filesResp.data!.items
          : [];
      const memFile = fileList.find((f) => {
        const fname = String(f?.name ?? f?.path ?? '').trim();
        return /(?:^|\/)(?:profile|memory|agent[_-]?memory|user[_-]?memory)\.md$/i.test(fname);
      });
      const targetName = memFile?.name ?? memFile?.path;
      if (targetName) {
        const contentResp = await this.transport.request<string | { content?: string }>({
          method: 'GET',
          path: `/local/files/content?agentId=${encodeURIComponent(agentId)}&name=${encodeURIComponent(targetName)}`,
          responseType: 'text',
        });
        const text =
          typeof contentResp.data === 'string'
            ? contentResp.data
            : typeof contentResp.data?.content === 'string'
              ? contentResp.data.content
              : '';
        if (text.trim().length > 0) {
          return { content: text, entries: [], updatedAtMs: null, readOnly: true, source: 'files_fallback' };
        }
      }
    } catch {
      // Ignore workspace files fallback errors
    }

    return { content: '', entries: [], updatedAtMs: null, readOnly: true, source: 'context_fallback' };
  }

  async updateAgentMemory(
    agentId: string,
    body: { content: string },
  ): Promise<BotMemoryResponse & { ok?: boolean }> {
    let r: { data?: Record<string, unknown> };
    try {
      r = await this.transport.request<Record<string, unknown>>({
        method: 'PUT',
        path: `/local/agents/${encodeURIComponent(agentId)}/memory`,
        body,
      });
    } catch (err) {
      const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
      if (status === 404 || status === 405 || status === 501) {
        try {
          r = await this.transport.request<Record<string, unknown>>({
            method: 'PUT',
            path: '/local/memory',
            body: { agentId, ...body },
          });
        } catch (err2) {
          const status2 = (err2 as { status?: number; statusCode?: number })?.status ?? (err2 as { statusCode?: number })?.statusCode;
          if (status2 === 404 || status2 === 405 || status2 === 501) {
            throw new Error('当前连接的旧版 Host 暂不支持直接编辑 Bot 记忆，请升级 Host');
          }
          throw err2;
        }
      } else {
        throw err;
      }
    }
    const d = (r.data ?? {}) as Record<string, unknown>;
    return {
      ok: typeof d.ok === 'boolean' ? d.ok : true,
      content:
        typeof d.content === 'string'
          ? d.content
          : typeof d.memory === 'string'
            ? d.memory
            : body.content,
      entries: Array.isArray(d.entries) ? (d.entries as BotMemoryEntry[]) : [],
      updatedAtMs: typeof d.updatedAtMs === 'number' ? d.updatedAtMs : Date.now(),
    };
  }

  // Suggestions & Phrases
  async getSuggestions(body: {
    agentId: string;
    lastEntryId?: string;
    locale?: string;
    requestId?: string;
    prefetch?: boolean;
    refresh?: boolean;
    excludeSuggestions?: string[];
    quotes?: Array<string | { id?: string; text?: string; excerpt?: string }>;
    recentMessages?: Array<{ role: string; text: string }>;
  }): Promise<SuggestionsResponse & { updatedAt?: string | null }> {
    const r = await this.transport.request<
      SuggestionsResponse & { updatedAt?: string | number | null }
    >({
      method: 'POST',
      path: '/local/suggestions',
      body,
    });
    const data = r.data;
    if (data && 'updatedAt' in data) {
      return { ...data, updatedAt: normalizeSuggestionUpdatedAt(data.updatedAt) };
    }
    return data as SuggestionsResponse;
  }

  async getInlineCompletion(
    body: { agentId: string; text: string; locale?: string },
    signal?: AbortSignal,
  ): Promise<InlineCompletionResponse> {
    const r = await this.transport.request<InlineCompletionResponse>({
      method: 'POST',
      path: '/local/suggestions/complete',
      body,
      signal,
    });
    return r.data;
  }

  async sendSuggestionFeedback(body: {
    agentId: string;
    action: 'tap' | 'dismiss';
    text: string;
    shown: string[];
  }): Promise<void> {
    await this.transport.request({ method: 'POST', path: '/local/suggestions/feedback', body });
  }

  async getSuggestionsSettings(): Promise<SuggestionsSettings> {
    const r = await this.transport.request<
      Omit<SuggestionsSettings, 'updatedAt'> & { updatedAt?: string | number | null }
    >({
      method: 'GET',
      path: '/local/suggestions/settings',
    });
    return normalizeSuggestionsSettings(r.data);
  }

  async updateSuggestionsSettings(patch: Partial<SuggestionsSettings>): Promise<SuggestionsSettings> {
    const r = await this.transport.request<
      Omit<SuggestionsSettings, 'updatedAt'> & { updatedAt?: string | number | null }
    >({
      method: 'PUT',
      path: '/local/suggestions/settings',
      body: patch,
    });
    return normalizeSuggestionsSettings(r.data);
  }

  async addQuickPhrase(
    text: string,
  ): Promise<{ quickPhrases: QuickPhrase[]; updatedAt?: string | null }> {
    const r = await this.transport.request<{
      quickPhrases: QuickPhrase[];
      updatedAt?: string | number | null;
    }>({
      method: 'POST',
      path: '/local/suggestions/phrases',
      body: { text },
    });
    const { updatedAt, ...rest } = r.data;
    return {
      ...rest,
      ...('updatedAt' in r.data ? { updatedAt: normalizeSuggestionUpdatedAt(updatedAt) } : {}),
    };
  }

  async updateQuickPhrase(
    id: string,
    text: string,
  ): Promise<{ quickPhrases: QuickPhrase[]; updatedAt?: string | null }> {
    const r = await this.transport.request<{
      quickPhrases: QuickPhrase[];
      updatedAt?: string | number | null;
    }>({
      method: 'PUT',
      path: `/local/suggestions/phrases/${encodeURIComponent(id)}`,
      body: { text },
    });
    const { updatedAt, ...rest } = r.data;
    return {
      ...rest,
      ...('updatedAt' in r.data ? { updatedAt: normalizeSuggestionUpdatedAt(updatedAt) } : {}),
    };
  }

  async deleteQuickPhrase(
    id: string,
  ): Promise<{ quickPhrases: QuickPhrase[]; updatedAt?: string | null }> {
    const r = await this.transport.request<{
      quickPhrases: QuickPhrase[];
      updatedAt?: string | number | null;
    }>({
      method: 'DELETE',
      path: `/local/suggestions/phrases/${encodeURIComponent(id)}`,
    });
    const { updatedAt, ...rest } = r.data;
    return {
      ...rest,
      ...('updatedAt' in r.data ? { updatedAt: normalizeSuggestionUpdatedAt(updatedAt) } : {}),
    };
  }

  async reorderQuickPhrases(
    ids: string[],
  ): Promise<{ quickPhrases: QuickPhrase[]; updatedAt?: string | null }> {
    const r = await this.transport.request<{
      quickPhrases: QuickPhrase[];
      updatedAt?: string | number | null;
    }>({
      method: 'PUT',
      path: '/local/suggestions/phrases/reorder',
      body: { ids },
    });
    const { updatedAt, ...rest } = r.data;
    return {
      ...rest,
      ...('updatedAt' in r.data ? { updatedAt: normalizeSuggestionUpdatedAt(updatedAt) } : {}),
    };
  }

  async clearSuggestionHabits(): Promise<void> {
    await this.transport.request({ method: 'POST', path: '/local/suggestions/habits/clear', body: {} });
  }

  // Library files
  async listLibraryFiles(agentId: string): Promise<LibraryListResponse> {
    const r = await this.transport.request<LibraryListResponse>({
      method: 'GET',
      path: `/local/files?agentId=${encodeURIComponent(agentId)}`,
    });
    return r.data;
  }

  async uploadLibraryFile(body: {
    agentId: string;
    fileName: string;
    contentType?: string;
    base64: string;
  }): Promise<unknown> {
    const r = await this.transport.request({ method: 'POST', path: '/local/files', body, timeoutMs: 60_000 });
    return r.data;
  }

  async deleteLibraryFile(agentId: string, name: string): Promise<void> {
    await this.transport.request({ method: 'DELETE', path: '/local/files', body: { agentId, name } });
  }

  async downloadLibraryFileBase64(agentId: string, name: string): Promise<string> {
    const r = await this.transport.request<string>({
      method: 'GET',
      path: `/local/files/content?agentId=${encodeURIComponent(agentId)}&name=${encodeURIComponent(name)}`,
      responseType: 'base64',
    });
    return r.data;
  }

  // Canvases
  async listCanvases(agentId: string): Promise<CanvasListResponse> {
    const r = await this.transport.request<CanvasListResponse>({
      method: 'GET',
      path: `/local/canvases?agentId=${encodeURIComponent(agentId)}`,
    });
    return r.data;
  }

  async getCanvas(id: string): Promise<CanvasDetailResponse> {
    const r = await this.transport.request<CanvasDetailResponse>({
      method: 'GET',
      path: `/local/canvases/${encodeURIComponent(id)}`,
    });
    return r.data;
  }

  async getCanvasFrameHtml(id: string): Promise<string> {
    const r = await this.transport.request<string>({
      method: 'GET',
      path: `/canvas/app/${encodeURIComponent(id)}/frame`,
      responseType: 'text',
    });
    return typeof r.data === 'string' ? r.data : '';
  }

  async deleteCanvas(id: string): Promise<void> {
    await this.transport.request({ method: 'DELETE', path: `/local/canvases/${encodeURIComponent(id)}` });
  }

  async setCanvasVisibility(id: string, visibility: CanvasVisibility): Promise<CanvasDetailResponse> {
    const r = await this.transport.request<CanvasDetailResponse>({
      method: 'POST',
      path: `/local/canvases/${encodeURIComponent(id)}/visibility`,
      body: { visibility },
    });
    return r.data;
  }

  async listCanvasAnnotations(canvasId: string): Promise<Array<{
    id: string;
    canvasId: string;
    userId: string;
    xPct: number;
    yPct: number;
    selector: string;
    comment: string;
    status: 'open' | 'resolved';
    createdAtMs: number;
  }>> {
    const r = await this.transport.request<{
      annotations?: Array<{
        id: string;
        canvasId: string;
        userId: string;
        xPct: number;
        yPct: number;
        selector: string;
        comment: string;
        status: 'open' | 'resolved';
        createdAtMs: number;
      }>;
    }>({
      method: 'GET',
      path: `/local/canvases/${encodeURIComponent(canvasId)}/annotations`,
    });
    return Array.isArray(r.data?.annotations) ? r.data.annotations : [];
  }

  async createCanvasAnnotation(
    canvasId: string,
    payload: { xPct: number; yPct: number; selector?: string; comment: string; sendToBot?: boolean },
  ) {
    const r = await this.transport.request<{
      ok: boolean;
      sentToBot?: boolean;
      annotation: {
        id: string;
        canvasId: string;
        userId: string;
        xPct: number;
        yPct: number;
        selector: string;
        comment: string;
        status: 'open' | 'resolved';
        createdAtMs: number;
      };
    }>({
      method: 'POST',
      path: `/local/canvases/${encodeURIComponent(canvasId)}/annotations`,
      body: payload,
    });
    return r.data;
  }

  async updateCanvasAnnotationStatus(
    canvasId: string,
    annotationId: string,
    status: 'open' | 'resolved',
  ) {
    const r = await this.transport.request<{
      ok: boolean;
      annotation: {
        id: string;
        canvasId: string;
        userId: string;
        xPct: number;
        yPct: number;
        selector: string;
        comment: string;
        status: 'open' | 'resolved';
        createdAtMs: number;
      };
    }>({
      method: 'PATCH',
      path: `/local/canvases/${encodeURIComponent(canvasId)}/annotations/${encodeURIComponent(annotationId)}`,
      body: { status },
    });
    return r.data;
  }

  async deleteCanvasAnnotation(canvasId: string, annotationId: string): Promise<void> {
    await this.transport.request({
      method: 'DELETE',
      path: `/local/canvases/${encodeURIComponent(canvasId)}/annotations/${encodeURIComponent(annotationId)}`,
    });
  }

  // Plugins & Connectors
  async listPlugins(): Promise<PluginListResponse> {
    const r = await this.transport.request<PluginListResponse>({ method: 'GET', path: '/local/plugins' });
    return r.data;
  }

  async searchMarketplace(q = ''): Promise<{ ok: boolean; items: Array<Record<string, unknown>> }> {
    const r = await this.transport.request<{ ok: boolean; items: Array<Record<string, unknown>> }>({
      method: 'GET',
      path: `/local/plugins/marketplace?q=${encodeURIComponent(q)}`,
    });
    return r.data;
  }

  async installPlugin(pluginId: string, machineId?: string): Promise<void> {
    await this.transport.request({
      method: 'POST',
      path: '/local/plugins/marketplace/install',
      body: { pluginId, ...(machineId ? { machineId } : {}) },
    });
  }

  async uninstallPlugin(pluginId: string, machineId?: string): Promise<void> {
    await this.transport.request({
      method: 'POST',
      path: '/local/plugins/marketplace/uninstall',
      body: { pluginId, ...(machineId ? { machineId } : {}) },
    });
  }

  async togglePlugin(pluginId: string, enabled: boolean, machineId?: string): Promise<void> {
    await this.transport.request({
      method: 'POST',
      path: '/local/plugins/marketplace/toggle',
      body: { pluginId, enabled, ...(machineId ? { machineId } : {}) },
    });
  }

  async getPluginRuntime(agentId?: string): Promise<PluginRuntimePayload> {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
    const r = await this.transport.request<PluginRuntimePayload>({
      method: 'GET',
      path: `/local/plugins/runtime${qs}`,
    });
    return r.data;
  }

  async getPluginMarketplace(
    q = '',
    category = 'all',
  ): Promise<{ ok: boolean; items: MarketplacePluginItem[]; categories?: string[] }> {
    const params = new URLSearchParams();
    if (q.trim()) params.set('q', q.trim());
    if (category && category !== 'all') params.set('category', category);
    const qs = params.toString();
    const r = await this.transport.request<{
      ok: boolean;
      items: MarketplacePluginItem[];
      categories?: string[];
    }>({
      method: 'GET',
      path: `/local/plugins/marketplace${qs ? `?${qs}` : ''}`,
    });
    return r.data;
  }

  async createCustomPlugin(body: {
    manifest?: Record<string, unknown>;
    config?: Record<string, unknown>;
    enabled?: boolean;
  } | Record<string, unknown>): Promise<{ ok: boolean; id: string; plugin: InstalledPluginRecord }> {
    const r = await this.transport.request<{ ok: boolean; id: string; plugin: InstalledPluginRecord }>({
      method: 'POST',
      path: '/local/plugins/custom',
      body,
    });
    return r.data;
  }

  async updatePluginConfig(
    pluginId: string,
    config: Record<string, unknown>,
  ): Promise<{ ok: boolean; id: string; config: Record<string, unknown>; plugin: InstalledPluginRecord }> {
    const r = await this.transport.request<{
      ok: boolean;
      id: string;
      config: Record<string, unknown>;
      plugin: InstalledPluginRecord;
    }>({
      method: 'PATCH',
      path: `/local/plugins/${encodeURIComponent(pluginId)}/config`,
      body: { config },
    });
    return r.data;
  }

  async executePluginAction(
    pluginId: string,
    body: {
      actionId?: string;
      slotId?: string;
      agentId?: string;
      payload?: Record<string, unknown>;
    },
  ): Promise<PluginActionResult> {
    const r = await this.transport.request<PluginActionResult>({
      method: 'POST',
      path: `/local/plugins/${encodeURIComponent(pluginId)}/action`,
      body,
    });
    return r.data;
  }

  async reloadPlugin(pluginId?: string): Promise<{ ok: boolean; pluginId: string | null; plugins: InstalledPluginRecord[] }> {
    const r = await this.transport.request<{ ok: boolean; pluginId: string | null; plugins: InstalledPluginRecord[] }>({
      method: 'POST',
      path: '/local/plugins/marketplace/reload',
      body: pluginId ? { pluginId } : {},
    });
    return r.data;
  }

  async upgradePlugin(body: {
    pluginId: string;
    registryUrl?: string;
    bundle?: Record<string, unknown>;
  }): Promise<{ ok: boolean; id: string; plugin: InstalledPluginRecord }> {
    const r = await this.transport.request<{ ok: boolean; id: string; plugin: InstalledPluginRecord }>({
      method: 'POST',
      path: '/local/plugins/marketplace/upgrade',
      body,
    });
    return r.data;
  }

  async listPluginTriggers(pluginId?: string): Promise<{
    ok: boolean;
    triggers: Array<Record<string, unknown>>;
    history: Array<Record<string, unknown>>;
    bots: Array<{ id: string; name: string; title: string; isGroup: boolean }>;
  }> {
    const qs = pluginId ? `?pluginId=${encodeURIComponent(pluginId)}` : '';
    const r = await this.transport.request<{
      ok: boolean;
      triggers: Array<Record<string, unknown>>;
      history: Array<Record<string, unknown>>;
      bots: Array<{ id: string; name: string; title: string; isGroup: boolean }>;
    }>({ method: 'GET', path: `/local/plugins/triggers${qs}` });
    return r.data;
  }

  async createPluginTrigger(body: Record<string, unknown>): Promise<{ ok: boolean; trigger: Record<string, unknown> }> {
    const r = await this.transport.request<{ ok: boolean; trigger: Record<string, unknown> }>({
      method: 'POST',
      path: '/local/plugins/triggers',
      body,
    });
    return r.data;
  }

  async updatePluginTrigger(id: string, patch: Record<string, unknown>): Promise<{ ok: boolean; trigger: Record<string, unknown> }> {
    const r = await this.transport.request<{ ok: boolean; trigger: Record<string, unknown> }>({
      method: 'PATCH',
      path: `/local/plugins/triggers/${encodeURIComponent(id)}`,
      body: patch,
    });
    return r.data;
  }

  async deletePluginTrigger(id: string): Promise<{ ok: boolean; deleted: boolean; id: string }> {
    const r = await this.transport.request<{ ok: boolean; deleted: boolean; id: string }>({
      method: 'DELETE',
      path: `/local/plugins/triggers/${encodeURIComponent(id)}`,
    });
    return r.data;
  }

  async testPluginTrigger(id: string): Promise<{ ok: boolean; triggerId: string; results: Record<string, unknown> }> {
    const r = await this.transport.request<{ ok: boolean; triggerId: string; results: Record<string, unknown> }>({
      method: 'POST',
      path: `/local/plugins/triggers/${encodeURIComponent(id)}/test`,
      body: {},
    });
    return r.data;
  }

  async getPluginState(
    pluginId: string,
    key: string,
    opts?: { scope?: 'user' | 'agent'; agentId?: string },
  ): Promise<{ ok: boolean; found: boolean; key: string; scope: 'user' | 'agent'; agentId: string | null; value: unknown; updatedAtMs?: number }> {
    const qs = new URLSearchParams();
    qs.set('key', key);
    if (opts?.scope) qs.set('scope', opts.scope);
    if (opts?.agentId) qs.set('agentId', opts.agentId);
    const r = await this.transport.request<{
      ok: boolean;
      found: boolean;
      key: string;
      scope: 'user' | 'agent';
      agentId: string | null;
      value: unknown;
      updatedAtMs?: number;
    }>({ method: 'GET', path: `/local/plugins/${encodeURIComponent(pluginId)}/state?${qs.toString()}` });
    return r.data;
  }

  async listPluginState(
    pluginId: string,
    opts?: { scope?: 'user' | 'agent'; agentId?: string; prefix?: string; limit?: number },
  ): Promise<{ ok: boolean; scope: 'user' | 'agent'; agentId: string | null; entries: Array<{ key: string; value: unknown; scope: 'user' | 'agent'; agentId: string | null; byteSize: number; updatedAtMs: number }> }> {
    const qs = new URLSearchParams();
    if (opts?.scope) qs.set('scope', opts.scope);
    if (opts?.agentId) qs.set('agentId', opts.agentId);
    if (opts?.prefix) qs.set('prefix', opts.prefix);
    if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await this.transport.request<{
      ok: boolean;
      scope: 'user' | 'agent';
      agentId: string | null;
      entries: Array<{ key: string; value: unknown; scope: 'user' | 'agent'; agentId: string | null; byteSize: number; updatedAtMs: number }>;
    }>({ method: 'GET', path: `/local/plugins/${encodeURIComponent(pluginId)}/state${suffix}` });
    return r.data;
  }

  async setPluginState(
    pluginId: string,
    key: string,
    value: unknown,
    opts?: { scope?: 'user' | 'agent'; agentId?: string },
  ): Promise<{ ok: boolean; entry: { key: string; value: unknown; scope: 'user' | 'agent'; agentId: string | null; byteSize: number; updatedAtMs: number } }> {
    const r = await this.transport.request<{
      ok: boolean;
      entry: { key: string; value: unknown; scope: 'user' | 'agent'; agentId: string | null; byteSize: number; updatedAtMs: number };
    }>({
      method: 'PUT',
      path: `/local/plugins/${encodeURIComponent(pluginId)}/state/${encodeURIComponent(key)}`,
      body: {
        value,
        ...(opts?.scope ? { scope: opts.scope } : {}),
        ...(opts?.agentId ? { agentId: opts.agentId } : {}),
      },
    });
    return r.data;
  }

  async deletePluginState(
    pluginId: string,
    key: string,
    opts?: { scope?: 'user' | 'agent'; agentId?: string },
  ): Promise<{ ok: boolean; deleted: boolean; key: string; scope: 'user' | 'agent'; agentId: string | null }> {
    const qs = new URLSearchParams();
    if (opts?.scope) qs.set('scope', opts.scope);
    if (opts?.agentId) qs.set('agentId', opts.agentId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await this.transport.request<{ ok: boolean; deleted: boolean; key: string; scope: 'user' | 'agent'; agentId: string | null }>({
      method: 'DELETE',
      path: `/local/plugins/${encodeURIComponent(pluginId)}/state/${encodeURIComponent(key)}${suffix}`,
    });
    return r.data;
  }

  async listAgyMachines(): Promise<AgyMachineInfo[]> {
    try {
      const r = await this.transport.request<{ ok: boolean; machines?: AgyMachineInfo[] }>({
        method: 'GET',
        path: '/local/plugins/agy-remote/machines',
      });
      return Array.isArray(r.data?.machines) ? r.data.machines : [];
    } catch {
      return [];
    }
  }

  async getAgyLanPorts(machineId?: string): Promise<AgyLanPortItem[]> {
    try {
      const r = await this.executePluginAction('agy-remote', {
        actionId: 'lan.ports',
        payload: machineId ? { machineId } : {},
      });
      const data = r.data as { ports?: AgyLanPortItem[] } | undefined;
      return Array.isArray(data?.ports) ? data.ports : [];
    } catch {
      return [];
    }
  }

  /* ---------------- Remote Coding Workbench ---------------- */

  async listWorkbenchProxyMachines(): Promise<
    Array<{
      machineId: string;
      label: string;
      platform: string;
      hubOnline: boolean;
      runningCount: number;
      waitingCount: number;
      engines?: { codex?: boolean; claude?: boolean; agy?: boolean; acp?: boolean };
      transport: 'tunnel' | 'direct' | 'local-hub';
      isHostLocal?: boolean;
    }>
  > {
    try {
      const r = await this.transport.request<{
        ok: boolean;
        machines?: Array<{
          machineId: string;
          label: string;
          platform: string;
          hubOnline: boolean;
          runningCount: number;
          waitingCount: number;
          engines?: { codex?: boolean; claude?: boolean; agy?: boolean; acp?: boolean };
          transport: 'tunnel' | 'direct' | 'local-hub';
          isHostLocal?: boolean;
        }>;
      }>({
        method: 'GET',
        path: '/local/plugins/coding-workbench/proxy-machines',
      });
      return Array.isArray(r.data?.machines) ? r.data.machines : [];
    } catch {
      return [];
    }
  }

  /* ---------------- Unified RokBot MCP Bridge ---------------- */

  async getMcpStatus(): Promise<{
    ok: boolean;
    endpointUrl: string;
    capabilities: {
      protocolVersions: string[];
      modules: Array<{ id: string; version: string; toolCount: number }>;
      toolCount: number;
      resourceCount: number;
      resourceTemplateCount: number;
      promptCount: number;
      availableScopes: string[];
      defaultScopes: string[];
    };
    activeTokenCount: number;
    recentHandoffCount: number;
    tools: Array<{ name: string; title?: string; description: string; requiredScope: string }>;
    toolDefinitions: Array<{
      id: string;
      name: string;
      description: { zh: string; en: string };
      format: 'antigravity-plugin' | 'json' | 'toml';
      configRelative: string;
    }>;
    snippets: Record<string, { config: string; cliCommand?: string; format: 'json' | 'toml' }>;
  }> {
    const r = await this.transport.request({
      method: 'GET',
      path: '/local/mcp/status',
    });
    return r.data as ReturnType<RokBotApi['getMcpStatus']> extends Promise<infer T> ? T : never;
  }

  async listMcpTokens(): Promise<Array<{
    id: string;
    userId: string;
    name: string;
    clientKind: string;
    tokenPrefix: string;
    scopes: string[];
    allowedAgentIds: string[] | null;
    lastUsedAtMs: number | null;
    expiresAtMs: number | null;
    revokedAtMs: number | null;
    createdAtMs: number;
  }>> {
    const r = await this.transport.request<{ ok: boolean; tokens?: Array<Record<string, unknown>> }>({
      method: 'GET',
      path: '/local/mcp/tokens',
    });
    return (Array.isArray(r.data?.tokens) ? r.data.tokens : []) as ReturnType<RokBotApi['listMcpTokens']> extends Promise<infer T> ? T : never;
  }

  async createMcpToken(input: {
    name?: string;
    clientKind?: string;
    scopes?: string[];
    allowedAgentIds?: string[] | null;
    expiresInDays?: number | null;
  }): Promise<{
    ok: boolean;
    token: string;
    endpointUrl: string;
    record: {
      id: string;
      name: string;
      clientKind: string;
      tokenPrefix: string;
      scopes: string[];
      createdAtMs: number;
    };
  }> {
    const r = await this.transport.request({
      method: 'POST',
      path: '/local/mcp/tokens',
      body: input,
    });
    return r.data as ReturnType<RokBotApi['createMcpToken']> extends Promise<infer T> ? T : never;
  }

  async revokeMcpToken(id: string): Promise<{ ok: boolean; id: string }> {
    const r = await this.transport.request<{ ok: boolean; id: string }>({
      method: 'DELETE',
      path: `/local/mcp/tokens/${encodeURIComponent(id)}`,
    });
    return r.data;
  }

  async listMcpHandoffs(params?: {
    status?: string;
    agentId?: string;
    targetTool?: string;
    limit?: number;
  }): Promise<Array<{
    id: string;
    agentId: string;
    agentName: string;
    targetTool: string;
    title: string;
    summary: string;
    prompt: string;
    status: 'pending' | 'claimed' | 'completed' | 'cancelled';
    claimedBy: string | null;
    resultSummary: string | null;
    createdAtMs: number;
    updatedAtMs: number;
  }>> {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.agentId) qs.set('agentId', params.agentId);
    if (params?.targetTool) qs.set('targetTool', params.targetTool);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await this.transport.request<{ ok: boolean; handoffs?: Array<Record<string, unknown>> }>({
      method: 'GET',
      path: `/local/mcp/handoffs${suffix}`,
    });
    return (Array.isArray(r.data?.handoffs) ? r.data.handoffs : []) as ReturnType<RokBotApi['listMcpHandoffs']> extends Promise<infer T> ? T : never;
  }

  async createMcpHandoff(input: {
    agentId: string;
    entryId?: string;
    text?: string;
    targetTool?: string;
    title?: string;
    recentLimit?: number;
  }): Promise<{
    ok: boolean;
    handoff: {
      id: string;
      agentId: string;
      agentName: string;
      title: string;
      summary: string;
      prompt: string;
      mcpPrompt: string;
      plainPrompt: string;
      status: string;
      createdAtMs: number;
    };
  }> {
    const r = await this.transport.request({
      method: 'POST',
      path: '/local/mcp/handoffs',
      body: input,
    });
    return r.data as ReturnType<RokBotApi['createMcpHandoff']> extends Promise<infer T> ? T : never;
  }

  async deleteMcpHandoff(id: string): Promise<{ ok: boolean; id: string }> {
    const r = await this.transport.request<{ ok: boolean; id: string }>({
      method: 'DELETE',
      path: `/local/mcp/handoffs/${encodeURIComponent(id)}`,
    });
    return r.data;
  }

  async detectHostMcpClients(): Promise<{
    ok: boolean;
    endpointUrl: string;
    clients: Array<{
      id: string;
      name: string;
      description: { zh: string; en: string };
      detected: boolean;
      installed: boolean;
      configPath: string;
      mode: 'http' | 'stdio' | null;
      endpointUrl: string | null;
      cliCommand?: string;
    }>;
  }> {
    const r = await this.transport.request({
      method: 'GET',
      path: '/local/mcp/clients',
    });
    return r.data as ReturnType<RokBotApi['detectHostMcpClients']> extends Promise<infer T> ? T : never;
  }

  async installHostMcpClient(input: {
    toolId: string;
    mcpUrl?: string;
    token?: string;
    mode?: 'http' | 'stdio';
  }): Promise<{
    ok: boolean;
    toolId: string;
    configPath: string;
    mode: 'http' | 'stdio';
    endpointUrl: string;
    tokenId?: string;
    clients: Array<{
      id: string;
      name: string;
      description: { zh: string; en: string };
      detected: boolean;
      installed: boolean;
      configPath: string;
      mode: 'http' | 'stdio' | null;
      endpointUrl: string | null;
      cliCommand?: string;
    }>;
  }> {
    const r = await this.transport.request({
      method: 'POST',
      path: '/local/mcp/clients/install',
      body: input,
    });
    return r.data as ReturnType<RokBotApi['installHostMcpClient']> extends Promise<infer T> ? T : never;
  }

  async uninstallHostMcpClient(toolId: string): Promise<{
    ok: boolean;
    toolId: string;
    removed: boolean;
    configPath: string;
    clients: Array<{
      id: string;
      name: string;
      description: { zh: string; en: string };
      detected: boolean;
      installed: boolean;
      configPath: string;
      mode: 'http' | 'stdio' | null;
      endpointUrl: string | null;
      cliCommand?: string;
    }>;
  }> {
    const r = await this.transport.request({
      method: 'POST',
      path: '/local/mcp/clients/uninstall',
      body: { toolId },
    });
    return r.data as ReturnType<RokBotApi['uninstallHostMcpClient']> extends Promise<infer T> ? T : never;
  }

  async issuePluginUiTicket(
    pluginId: string,
  ): Promise<{ ok: boolean; ticket: string; expiresAtMs?: number; uiUrl?: string }> {
    const r = await this.transport.request<{
      ok: boolean;
      ticket: string;
      expiresAtMs?: number;
      expiresAt?: number | string;
      uiUrl?: string;
      url?: string;
    }>({
      method: 'POST',
      path: '/local/plugins/ui-ticket',
      body: { pluginId },
    });
    const d = r.data;
    const rawExpires = d?.expiresAtMs ?? d?.expiresAt;
    const expiresAtMs =
      typeof rawExpires === 'number'
        ? rawExpires
        : typeof rawExpires === 'string'
          ? Date.parse(rawExpires) || undefined
          : undefined;
    return {
      ok: Boolean(d?.ok),
      ticket: d?.ticket ?? '',
      ...(d?.uiUrl || d?.url ? { uiUrl: d.uiUrl || d.url } : {}),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    };
  }

  // Free Model Presets Quick-Connect
  async getModelPresets(): Promise<FreeModelPreset[]> {
    const r = await this.transport.request<{ ok: boolean; presets: FreeModelPreset[] }>({
      method: 'GET',
      path: '/local/models/presets',
    });
    return Array.isArray(r.data?.presets) ? r.data.presets : [];
  }

  async quickConnectModelPreset(body: {
    presetId: string;
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    models?: string[];
    name?: string;
    setAsDefault?: boolean;
  }): Promise<QuickConnectResult> {
    const r = await this.transport.request<QuickConnectResult>({
      method: 'POST',
      path: '/local/models/quick-connect',
      body,
    });
    return r.data;
  }

  // Webhooks
  async listWebhooks(agentId?: string): Promise<WebhookRecord[]> {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
    const r = await this.transport.request<{ ok: boolean; webhooks: WebhookRecord[] }>({
      method: 'GET',
      path: `/local/webhooks${qs}`,
    });
    return Array.isArray(r.data?.webhooks) ? r.data.webhooks : [];
  }

  async createWebhook(body: InboundWebhookHeaders & {
    name: string;
    agentId?: string | null;
    direction?: 'inbound' | 'outbound' | 'both';
    targetUrl?: string;
    events?: string[];
    enabled?: boolean;
  }): Promise<{ ok: boolean; id: string; secret: string; webhook: WebhookRecord }> {
    const r = await this.transport.request<{
      ok: boolean;
      id: string;
      secret: string;
      webhook: WebhookRecord;
    }>({
      method: 'POST',
      path: '/local/webhooks',
      body,
    });
    return r.data;
  }

  async updateWebhook(
    id: string,
    patch: InboundWebhookHeaders & {
      name?: string;
      direction?: 'inbound' | 'outbound' | 'both';
      targetUrl?: string;
      events?: string[];
      enabled?: boolean;
    },
  ): Promise<{ ok: boolean; id: string; webhook: WebhookRecord }> {
    const r = await this.transport.request<{ ok: boolean; id: string; webhook: WebhookRecord }>({
      method: 'PATCH',
      path: `/local/webhooks/${encodeURIComponent(id)}`,
      body: patch,
    });
    return r.data;
  }

  async deleteWebhook(id: string): Promise<void> {
    await this.transport.request({
      method: 'DELETE',
      path: `/local/webhooks/${encodeURIComponent(id)}`,
    });
  }

  async testWebhook(id: string): Promise<{ ok: boolean; delivery: WebhookTestDelivery }> {
    const r = await this.transport.request<{ ok: boolean; delivery: WebhookTestDelivery }>({
      method: 'POST',
      path: `/local/webhooks/${encodeURIComponent(id)}/test`,
      body: {},
    });
    return r.data;
  }

  async getWebhookLogs(id: string): Promise<WebhookDeliveryLog[]> {
    const r = await this.transport.request<{ ok: boolean; logs: WebhookDeliveryLog[] }>({
      method: 'GET',
      path: `/local/webhooks/${encodeURIComponent(id)}/logs`,
    });
    return Array.isArray(r.data?.logs) ? r.data.logs : [];
  }

  async sendPluginCommand(machineId: string, pluginId: string, command: string, args?: unknown): Promise<unknown> {
    const r = await this.transport.request({
      method: 'POST',
      path: `/local/plugins/${encodeURIComponent(machineId)}/${encodeURIComponent(pluginId)}/command`,
      body: { command, ...(args !== undefined ? { args } : {}) },
    });
    return r.data;
  }

  async listConnectors(): Promise<InstalledConnector[]> {
    const r = await this.transport.request<InstalledConnector[] | { connectors: InstalledConnector[] }>({
      method: 'GET',
      path: '/local/connectors',
    });
    return Array.isArray(r.data) ? r.data : (r.data?.connectors ?? []);
  }

  async getConnectorsCatalog(category?: string): Promise<ConnectorCatalogItem[]> {
    const qs = category && category !== 'all' ? `?category=${encodeURIComponent(category)}` : '';
    const r = await this.transport.request<ConnectorCatalogItem[] | { items: ConnectorCatalogItem[] }>({
      method: 'GET',
      path: `/local/connectors/catalog${qs}`,
    });
    return Array.isArray(r.data) ? r.data : (r.data?.items ?? []);
  }

  async installConnector(body: {
    catalogId?: string;
    name: string;
    kind: string;
    category?: string;
    url?: string;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    config?: Record<string, unknown>;
    auth?: Record<string, unknown>;
    headers?: Record<string, string>;
    enabled?: boolean;
  }): Promise<InstalledConnector> {
    const r = await this.transport.request<InstalledConnector | { connector: InstalledConnector }>({
      method: 'POST',
      path: '/local/connectors',
      body,
    });
    const d = r.data as InstalledConnector & { connector?: InstalledConnector };
    return d.connector ?? d;
  }

  async updateConnector(id: string, patch: Record<string, unknown>): Promise<InstalledConnector> {
    const r = await this.transport.request<InstalledConnector>({
      method: 'PATCH',
      path: `/local/connectors/${encodeURIComponent(id)}`,
      body: patch,
    });
    return r.data;
  }

  async deleteConnector(id: string): Promise<void> {
    await this.transport.request({
      method: 'DELETE',
      path: `/local/connectors/${encodeURIComponent(id)}`,
    });
  }

  async testConnector(id: string): Promise<ConnectorHealthResult> {
    const r = await this.transport.request<ConnectorHealthResult>({
      method: 'POST',
      path: `/local/connectors/${encodeURIComponent(id)}/test`,
      body: {},
    });
    return r.data;
  }

  async importRokBotApp(pkg: RokBotAppPackage | Record<string, unknown>): Promise<unknown> {
    const r = await this.transport.request({
      method: 'POST',
      path: '/local/connectors/import',
      body: pkg,
    });
    return r.data;
  }

  async listConnectorAccounts(connectorId?: string): Promise<ConnectorAccount[]> {
    const path = connectorId
      ? `/local/connectors/${encodeURIComponent(connectorId)}/accounts`
      : '/local/connectors/accounts';
    const r = await this.transport.request<ConnectorAccount[] | { accounts: ConnectorAccount[] }>({
      method: 'GET',
      path,
    });
    return Array.isArray(r.data) ? r.data : (r.data?.accounts ?? []);
  }

  async beginConnectorOAuth(
    connectorId: string,
    body?: {
      label?: string;
      returnTo?: string;
      redirectUri?: string;
      strategy?: 'auto' | 'mcp-dcr' | 'composio' | 'oauth-app';
      authorizeUrl?: string;
      tokenUrl?: string;
      clientId?: string;
      clientSecret?: string;
      scopes?: string[];
    },
  ): Promise<BeginOAuthResponse> {
    const r = await this.transport.request<BeginOAuthResponse>({
      method: 'POST',
      path: `/local/connectors/${encodeURIComponent(connectorId)}/authorize`,
      body: body ?? { returnTo: 'client' },
    });
    return r.data;
  }

  async getConnectorOAuthStatus(state: string): Promise<{
    ok: boolean;
    state: string;
    connectorId: string;
    status: 'pending' | 'completed' | 'error';
    accountId?: string;
    error?: string;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      state: string;
      connectorId: string;
      status: 'pending' | 'completed' | 'error';
      accountId?: string;
      error?: string;
    }>({
      method: 'GET',
      path: `/local/connectors/oauth/status?state=${encodeURIComponent(state)}`,
    });
    return r.data;
  }

  async getConnectorOAuthApp(connectorId: string): Promise<{
    ok: boolean;
    connectorId: string;
    redirectUri: string;
    oauthApp: ConnectorOAuthAppMeta;
    defaults: BeginOAuthResponse['defaults'] | null;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      connectorId: string;
      redirectUri: string;
      oauthApp: ConnectorOAuthAppMeta;
      defaults: BeginOAuthResponse['defaults'] | null;
    }>({
      method: 'GET',
      path: `/local/connectors/${encodeURIComponent(connectorId)}/oauth-app`,
    });
    return r.data;
  }

  async saveConnectorOAuthApp(
    connectorId: string,
    body: {
      clientId: string;
      clientSecret?: string | null;
      authorizeUrl?: string;
      tokenUrl?: string;
      scopes?: string[];
      tokenEndpointAuthMethod?: 'client_secret_post' | 'client_secret_basic' | 'none';
    },
  ): Promise<{ ok: boolean; redirectUri: string; oauthApp: ConnectorOAuthAppMeta }> {
    const r = await this.transport.request<{
      ok: boolean;
      redirectUri: string;
      oauthApp: ConnectorOAuthAppMeta;
    }>({
      method: 'PUT',
      path: `/local/connectors/${encodeURIComponent(connectorId)}/oauth-app`,
      body,
    });
    return r.data;
  }

  async deleteConnectorOAuthApp(connectorId: string): Promise<void> {
    await this.transport.request({
      method: 'DELETE',
      path: `/local/connectors/${encodeURIComponent(connectorId)}/oauth-app`,
    });
  }

  async getConnectorGateways(): Promise<{ ok: boolean; composio: ComposioGatewayStatus }> {
    const r = await this.transport.request<{ ok: boolean; composio: ComposioGatewayStatus }>({
      method: 'GET',
      path: '/local/connectors/gateways',
    });
    return r.data;
  }

  async saveComposioGateway(body: {
    apiKey?: string | null;
    enabled?: boolean;
    baseUrl?: string;
  }): Promise<{ ok: boolean; composio: ComposioGatewayStatus }> {
    const r = await this.transport.request<{ ok: boolean; composio: ComposioGatewayStatus }>({
      method: 'PUT',
      path: '/local/connectors/gateways/composio',
      body,
    });
    return r.data;
  }

  async testComposioGateway(): Promise<{
    ok: boolean;
    latencyMs: number;
    authConfigCount?: number;
    error?: string;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      latencyMs: number;
      authConfigCount?: number;
      error?: string;
    }>({
      method: 'POST',
      path: '/local/connectors/gateways/composio/test',
      body: {},
    });
    return r.data;
  }

  async listComposioToolkits(query?: string): Promise<{
    ok: boolean;
    configured: boolean;
    toolkits: ComposioToolkitItem[];
  }> {
    const qs = query?.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
    const r = await this.transport.request<{
      ok: boolean;
      configured: boolean;
      toolkits: ComposioToolkitItem[];
    }>({
      method: 'GET',
      path: `/local/connectors/gateways/composio/toolkits${qs}`,
    });
    return r.data;
  }

  async listConnectorPlugins(): Promise<{
    ok: boolean;
    revision: number;
    packs: LoadedConnectorPackInfo[];
    connectors: ConnectorCatalogItem[];
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      revision: number;
      packs: LoadedConnectorPackInfo[];
      connectors: ConnectorCatalogItem[];
    }>({
      method: 'GET',
      path: '/local/connectors/plugins',
    });
    return r.data;
  }

  async installConnectorPlugin(body: {
    manifest?: Record<string, unknown>;
    bundleUrl?: string;
    sha256?: string;
  }): Promise<{ ok: boolean; pack: LoadedConnectorPackInfo; revision: number; catalogCount: number }> {
    const r = await this.transport.request<{
      ok: boolean;
      pack: LoadedConnectorPackInfo;
      revision: number;
      catalogCount: number;
    }>({
      method: 'POST',
      path: '/local/connectors/plugins/install',
      body,
    });
    return r.data;
  }

  async reloadConnectorPlugins(): Promise<{
    ok: boolean;
    revision: number;
    packs: LoadedConnectorPackInfo[];
    dynamicConnectorCount: number;
    catalogCount: number;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      revision: number;
      packs: LoadedConnectorPackInfo[];
      dynamicConnectorCount: number;
      catalogCount: number;
    }>({
      method: 'POST',
      path: '/local/connectors/plugins/reload',
      body: {},
    });
    return r.data;
  }

  async deleteConnectorPlugin(packId: string): Promise<{ ok: boolean; id: string; revision: number }> {
    const r = await this.transport.request<{ ok: boolean; id: string; revision: number }>({
      method: 'DELETE',
      path: `/local/connectors/plugins/${encodeURIComponent(packId)}`,
    });
    return r.data;
  }

  async connectConnectorAccount(
    connectorId: string,
    body: {
      label?: string;
      email?: string;
      token?: string;
      accessToken?: string;
      apiKey?: string;
      appId?: string;
      appSecret?: string;
      appKey?: string;
      corpId?: string;
      agentId?: string;
      corpSecret?: string;
      webhookUrl?: string;
      region?: string;
      connectionString?: string;
      mode?: string;
      demo?: boolean;
      verify?: boolean;
      code?: string;
      state?: string;
      callbackUrl?: string;
      redirectUri?: string;
    },
  ): Promise<ConnectorAccount & { health?: ConnectorHealthResult }> {
    const r = await this.transport.request<
      ConnectorAccount | { account: ConnectorAccount; health?: ConnectorHealthResult }
    >({
      method: 'POST',
      path: `/local/connectors/${encodeURIComponent(connectorId)}/accounts`,
      body,
    });
    const d = r.data as ConnectorAccount & {
      account?: ConnectorAccount;
      health?: ConnectorHealthResult;
    };
    const acct = d.account ?? d;
    return d.health ? { ...acct, health: d.health } : acct;
  }

  async deleteConnectorAccount(connectorId: string, accountId: string): Promise<void> {
    await this.transport.request({
      method: 'DELETE',
      path: `/local/connectors/${encodeURIComponent(connectorId)}/accounts/${encodeURIComponent(accountId)}`,
    });
  }

  async getBotToolPermissions(agentId: string): Promise<BotToolPermissions> {
    const r = await this.transport.request<BotToolPermissions>({
      method: 'GET',
      path: `/local/agents/${encodeURIComponent(agentId)}/tool-permissions`,
    });
    return r.data;
  }

  async updateBotToolPermissions(
    agentId: string,
    body: {
      defaultLevel?: ToolPermissionLevel;
      tools?: Record<string, ToolPermissionLevel | 'inherit' | '' | null>;
      connectors?: Record<string, ToolPermissionLevel | 'inherit' | '' | null>;
    },
  ): Promise<BotToolPermissions> {
    const r = await this.transport.request<BotToolPermissions>({
      method: 'PUT',
      path: `/local/agents/${encodeURIComponent(agentId)}/tool-permissions`,
      body,
    });
    return r.data;
  }

  async sendComputerCuaCommand(
    computerId: string,
    action: string,
    args: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: `/local/computers/${encodeURIComponent(computerId)}/cua`,
      body: { action, args },
      timeoutMs: 30_000,
    });
    return r.data;
  }

  async getBotProactive(agentId: string): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'GET',
      path: `/local/agents/${encodeURIComponent(agentId)}/proactive`,
    });
    return r.data;
  }

  async updateBotProactive(agentId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'PUT',
      path: `/local/agents/${encodeURIComponent(agentId)}/proactive`,
      body,
    });
    return r.data;
  }

  async testBotProactive(agentId: string): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: `/local/agents/${encodeURIComponent(agentId)}/proactive/test`,
      body: {},
    });
    return r.data;
  }

  // Profile & Account
  async getProfile(): Promise<UserProfilePayload> {
    const r = await this.transport.request<UserProfilePayload>({
      method: 'GET',
      path: '/local/profile',
    });
    return r.data;
  }

  async updateProfile(body: {
    displayName?: string;
    avatarDataUrl?: string | null;
  }): Promise<UserProfilePayload> {
    const r = await this.transport.request<UserProfilePayload>({
      method: 'PUT',
      path: '/local/profile',
      body,
    });
    return r.data;
  }

  async deleteProfileAvatar(): Promise<{ ok?: boolean; profile?: UserProfilePayload }> {
    try {
      const r = await this.transport.request<{ ok?: boolean; profile?: UserProfilePayload }>({
        method: 'DELETE',
        path: '/local/profile/avatar',
      });
      return r.data;
    } catch (err) {
      if (!isLegacyNotFoundError(err)) throw err;
      const cur = await this.transport
        .request<Record<string, unknown>>({ method: 'GET', path: '/local/profile' })
        .then((r) => (r.data && typeof r.data === 'object' ? r.data : {}))
        .catch(() => ({} as Record<string, unknown>));
      const displayName = typeof cur.displayName === 'string' ? cur.displayName : '';
      const r = await this.transport.request<{ ok?: boolean; profile?: UserProfilePayload }>({
        method: 'PUT',
        path: '/local/profile',
        body: { displayName, avatarDataUrl: null },
      });
      return r.data;
    }
  }

  async changePassword(
    currentPassword: string,
    newPassword: string,
    revokeOtherDevices?: boolean,
  ): Promise<{ ok?: boolean; revokedDevicesCount?: number } | void> {
    const r = await this.transport.request<{ ok?: boolean; revokedDevicesCount?: number }>({
      method: 'POST',
      path: '/local/account/password',
      body: {
        currentPassword,
        newPassword,
        ...(revokeOtherDevices !== undefined ? { revokeOtherDevices } : {}),
      },
    });
    return r.data;
  }

  // Usage
  async getUsageReport(params: {
    range?: 'today' | '7d' | '30d' | 'all' | 'custom';
    from?: string;
    to?: string;
    scope?: 'self' | 'all';
    timeZone?: string;
    agent?: string;
    model?: string;
    provider?: string;
    profile?: string;
    kind?: string;
    role?: string;
    subagentId?: string;
    user?: string;
    status?: string;
    offset?: number;
    limit?: number;
  }): Promise<UsageReportResponse> {
    const qs = new URLSearchParams();
    const tz =
      params.timeZone ||
      (typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC');
    if (params.range) qs.set('range', params.range);
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    if (params.scope) qs.set('scope', params.scope);
    if (tz) qs.set('timeZone', tz);
    if (params.agent) qs.set('agent', params.agent);
    if (params.model) qs.set('model', params.model);
    if (params.provider) qs.set('provider', params.provider);
    if (params.profile) qs.set('profile', params.profile);
    if (params.kind) qs.set('kind', params.kind);
    if (params.role) qs.set('role', params.role);
    if (params.subagentId) qs.set('subagentId', params.subagentId);
    if (params.user) qs.set('user', params.user);
    if (params.status) qs.set('status', params.status);
    if (params.offset !== undefined) qs.set('offset', String(params.offset));
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    try {
      const r = await this.transport.request<UsageReportResponse>({
        method: 'GET',
        path: `/local/usage/report?${qs.toString()}`,
      });
      return r.data;
    } catch (err) {
      if (!isLegacyNotFoundError(err)) throw err;
      const period = params.range === '7d' || params.range === '30d' ? params.range : 'today';
      const summary = await this.getUsageSummary(period, tz);
      const total = Number(summary.total ?? 0);
      const input = Number(summary.input ?? 0);
      const output = Number(summary.output ?? 0);
      const today = new Date().toISOString().slice(0, 10);
      return {
        version: 2,
        timeZone: tz,
        generatedAt: new Date().toISOString(),
        today,
        range: { id: period, from: today, to: today, days: 1, unit: 'hour' },
        previous: null,
        filters: {},
        priced: false,
        currency: null,
        totals: {
          requests: 0,
          input,
          output,
          cached: 0,
          cacheWrite: 0,
          reasoning: 0,
          total,
          failed: 0,
          cancelled: 0,
          statusRecorded: 0,
          durationRecorded: 0,
          ttftRecorded: 0,
          avgDurationMs: null,
          p50DurationMs: null,
          p95DurationMs: null,
          avgTtftMs: null,
          p50TtftMs: null,
          outputTokensPerSec: null,
          totalTokensPerSec: null,
          failureRate: null,
          cacheHitRate: null,
          cost: null,
          costRecorded: 0,
        },
        previousTotals: null,
        changes: null,
        series: [],
        buckets: [],
        dimensions: { model: [], provider: [], profile: [], kind: [], agent: [], user: [] },
        options: {},
        recorded: { rows: 0, agent: 0, duration: 0, status: 0, profile: 0 },
        requests: { total: 0, offset: 0, limit: params.limit ?? 20, items: [] },
      };
    }
  }

  async getLocalTurnDiagnostics(params?: {
    agentId?: string;
    scenario?: string;
    model?: string;
    range?: string;
    scope?: 'self' | 'all';
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams();
    if (params?.agentId) qs.set('agentId', params.agentId);
    if (params?.scenario) qs.set('scenario', params.scenario);
    if (params?.model) qs.set('model', params.model);
    if (params?.range) qs.set('range', params.range);
    if (params?.scope) qs.set('scope', params.scope);
    if (params?.limit !== undefined) qs.set('limit', String(params.limit));
    const q = qs.toString();
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'GET',
      path: `/local/diagnostics/turns${q ? `?${q}` : ''}`,
    });
    return r.data;
  }

  async getLocalBenchDiagnostics(params?: {
    scenario?: string;
    contextTier?: string;
    model?: string;
  }): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams();
    if (params?.scenario) qs.set('scenario', params.scenario);
    if (params?.contextTier) qs.set('contextTier', params.contextTier);
    if (params?.model) qs.set('model', params.model);
    const q = qs.toString();
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'GET',
      path: `/local/diagnostics/bench${q ? `?${q}` : ''}`,
    });
    return r.data;
  }

  async getLocalHealthDiagnostics(params?: { scope?: 'self' | 'all' }): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams();
    if (params?.scope) qs.set('scope', params.scope);
    const q = qs.toString();
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'GET',
      path: `/local/diagnostics/health${q ? `?${q}` : ''}`,
    });
    return r.data;
  }

  async exportUsageCsv(params: {
    range?: 'today' | '7d' | '30d' | 'all' | 'custom';
    from?: string;
    to?: string;
    scope?: 'self' | 'all';
    timeZone?: string;
    agent?: string;
    model?: string;
    provider?: string;
    profile?: string;
    kind?: string;
    role?: string;
    subagentId?: string;
    user?: string;
    status?: string;
  }): Promise<{ filename: string; csv: string; count?: number }> {
    const qs = new URLSearchParams({ export: 'csv' });
    const tz =
      params.timeZone ||
      (typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC');
    if (params.range) qs.set('range', params.range);
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    if (params.scope) qs.set('scope', params.scope);
    if (tz) qs.set('timeZone', tz);
    if (params.agent) qs.set('agent', params.agent);
    if (params.model) qs.set('model', params.model);
    if (params.provider) qs.set('provider', params.provider);
    if (params.profile) qs.set('profile', params.profile);
    if (params.kind) qs.set('kind', params.kind);
    if (params.role) qs.set('role', params.role);
    if (params.subagentId) qs.set('subagentId', params.subagentId);
    if (params.user) qs.set('user', params.user);
    if (params.status) qs.set('status', params.status);
    const r = await this.transport.request<string | { filename?: string; csv?: string; count?: number }>({
      method: 'GET',
      path: `/local/usage/report?${qs.toString()}`,
      headers: { Accept: 'application/json' },
    });
    if (typeof r.data === 'string') {
      const disp = r.headers['content-disposition'] || r.headers['Content-Disposition'] || '';
      const match = /filename="?([^";]+)"?/i.exec(disp);
      return {
        filename: match?.[1] || `rokbot-usage-${params.range ?? 'today'}.csv`,
        csv: r.data,
      };
    }
    return {
      filename: r.data?.filename || `rokbot-usage-${params.range ?? 'today'}.csv`,
      csv: r.data?.csv || '',
      count: r.data?.count,
    };
  }

  async getUsageSummary(period: 'today' | '7d' | '30d', timeZone?: string): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ period });
    if (timeZone) qs.set('timeZone', timeZone);
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'GET',
      path: `/local/usage?${qs.toString()}`,
    });
    return r.data;
  }

  // Computers, Device, Notifications
  async getComputers(): Promise<{
    available: boolean;
    computerControlEnabled?: boolean;
    cuaPluginEnabled?: boolean;
    hostLocalAvailable?: boolean;
    computers: ComputerNodeInfo[];
  }> {
    const r = await this.transport.request<{
      available: boolean;
      computerControlEnabled?: boolean;
      cuaPluginEnabled?: boolean;
      hostLocalAvailable?: boolean;
      computers: ComputerNodeInfo[];
    }>({
      method: 'GET',
      path: '/local/computers',
    });
    return r.data;
  }

  async setComputerControlEnabled(enabled: boolean): Promise<{ ok: boolean; enabled: boolean }> {
    const r = await this.transport.request<{ ok: boolean; enabled: boolean }>({
      method: 'PATCH',
      path: '/local/computers/cua/settings',
      body: { enabled },
    });
    return r.data;
  }

  async updateComputer(
    computerId: string,
    patch: { label?: string; cuaEnabled?: boolean },
  ): Promise<{ ok: boolean; computer?: ComputerNodeInfo }> {
    const r = await this.transport.request<{ ok: boolean; computer?: ComputerNodeInfo }>({
      method: 'PATCH',
      path: `/local/computers/${encodeURIComponent(computerId)}`,
      body: patch,
    });
    return r.data;
  }

  async emergencyStopComputer(
    computerId: string,
    reason?: string,
  ): Promise<{ ok: boolean; computerId: string; stopped: boolean }> {
    const r = await this.transport.request<{ ok: boolean; computerId: string; stopped: boolean }>({
      method: 'POST',
      path: `/local/computers/${encodeURIComponent(computerId)}/cua/stop`,
      body: reason ? { reason } : {},
    });
    return r.data;
  }

  async resetComputerEmergencyStop(
    computerId: string,
  ): Promise<{ ok: boolean; computerId: string; stopped: boolean }> {
    const r = await this.transport.request<{ ok: boolean; computerId: string; stopped: boolean }>({
      method: 'POST',
      path: `/local/computers/${encodeURIComponent(computerId)}/cua/reset-stop`,
      body: {},
    });
    return r.data;
  }

  async getDeviceInfo(): Promise<{
    deviceId: string;
    name: string;
    kind: string;
    pushCapable?: boolean;
    push?: Record<string, unknown>;
  }> {
    const r = await this.transport.request<{
      deviceId: string;
      name: string;
      kind: string;
      pushCapable?: boolean;
      push?: Record<string, unknown>;
    }>({ method: 'GET', path: '/local/device' });
    return r.data;
  }

  async updateDeviceInfo(body: Record<string, unknown>): Promise<unknown> {
    const r = await this.transport.request({ method: 'PUT', path: '/local/device', body });
    return r.data;
  }

  async testPush(agentId?: string): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: '/local/device/push/test',
      body: { ...(agentId ? { agentId } : {}), bypassForeground: true },
    });
    return r.data;
  }

  async revokeDevice(): Promise<void> {
    await this.transport.request({ method: 'POST', path: '/local/device/revoke', body: {} });
  }

  async getNotificationSettings(): Promise<{ frequency: 'every-reply' | 'task-complete' }> {
    const r = await this.transport.request<{ frequency: 'every-reply' | 'task-complete' }>({
      method: 'GET',
      path: '/local/notification-settings',
    });
    return r.data;
  }

  async updateNotificationSettings(frequency: 'every-reply' | 'task-complete'): Promise<{ frequency: string }> {
    const r = await this.transport.request<{ frequency: string }>({
      method: 'PUT',
      path: '/local/notification-settings',
      body: { frequency },
    });
    return r.data;
  }

  async getNotifications(): Promise<NotificationItem[]> {
    const r = await this.transport.request<NotificationItem[] | { items?: NotificationItem[] }>({
      method: 'GET',
      path: '/notifications',
    });
    if (Array.isArray(r.data)) return r.data;
    if (r.data && typeof r.data === 'object' && Array.isArray(r.data.items)) return r.data.items;
    return [];
  }

  async clearNotifications(): Promise<void> {
    await this.transport.request({ method: 'DELETE', path: '/notifications' });
  }

  async markNotificationsReadAll(): Promise<void> {
    await this.transport.request({ method: 'POST', path: '/notifications/read-all', body: {} });
  }

  async sendTestNotification(agentId?: string): Promise<void> {
    await this.transport.request({
      method: 'POST',
      path: '/notifications/test',
      body: agentId ? { agentId } : {},
    });
  }

  // Activity Inbox
  async getActivityInbox(
    query: { status?: ActivityInboxStatus | 'unresolved'; agentId?: string; limit?: number } = {},
  ): Promise<ActivityInboxItem[]> {
    const qs = new URLSearchParams();
    if (query.status) qs.set('status', query.status);
    if (query.agentId) qs.set('agentId', query.agentId);
    if (query.limit !== undefined) qs.set('limit', String(query.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await this.transport.request<ActivityInboxItem[] | { items?: ActivityInboxItem[] }>({
      method: 'GET',
      path: `/local/activity-inbox${suffix}`,
    });
    if (Array.isArray(r.data)) return r.data;
    if (r.data && typeof r.data === 'object' && Array.isArray(r.data.items)) {
      return r.data.items;
    }
    return [];
  }

  async markAllActivityInboxRead(): Promise<void> {
    await this.transport.request({
      method: 'POST',
      path: '/local/activity-inbox/read-all',
      body: {},
    });
  }

  async setActivityInboxState(
    itemId: string,
    state: ActivityInboxStatus,
    resolution?: string,
  ): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: `/local/activity-inbox/${encodeURIComponent(itemId)}/state`,
      body: { state, ...(resolution !== undefined ? { resolution } : {}) },
    });
    return r.data ?? {};
  }

  async rerunAutomationFromCard(automationId: string): Promise<Record<string, unknown>> {
    return this.rerunAutomation(automationId);
  }

  // Audio & Voice
  async startTeachRecording(agentId: string, title?: string): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: '/api/startTeachRecording',
      body: { agentId, ...(title ? { title } : {}) },
    });
    return r.data;
  }

  async recordTeachFrame(
    agentId: string,
    payload: {
      imageBase64: string;
      mimeType?: string;
      trigger?: 'start' | 'periodic' | 'window' | 'click' | 'annotation' | 'pick' | 'manual';
      note?: string;
      cursor?: {
        x: number;
        y: number;
        nx?: number;
        ny?: number;
        displayWidth?: number;
        displayHeight?: number;
        appName?: string;
        windowTitle?: string;
        element?: { role?: string; roleDescription?: string; label?: string; value?: string; url?: string };
      };
      annotations?: Array<{
        tool: 'pen' | 'arrow' | 'rect';
        color?: string;
        label?: string;
        points: Array<{ x: number; y: number }>;
      }>;
      caption?: string;
      capturedAtMs?: number;
    },
  ): Promise<{
    ok: boolean;
    framesCount: number;
    annotationsCount: number;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      framesCount: number;
      annotationsCount: number;
    }>({
      method: 'POST',
      path: '/api/recordTeachFrame',
      body: { agentId, ...payload },
    });
    return r.data;
  }

  async recordTeachNarration(
    agentId: string,
    payload: { text?: string; audioBase64?: string; mimeType?: string; language?: string; timestampMs?: number },
  ): Promise<{ ok: boolean; text: string; segment: { seq: number; elapsedLabel: string; text: string } | null }> {
    const r = await this.transport.request<{
      ok: boolean;
      text: string;
      segment: { seq: number; elapsedLabel: string; text: string } | null;
    }>({
      method: 'POST',
      path: '/api/recordTeachNarration',
      body: { agentId, ...payload },
      timeoutMs: 125_000,
    });
    return r.data;
  }

  async stopTeachRecording(
    agentId: string,
    opts: { saveSkill?: boolean; synthesize?: boolean } = {},
  ): Promise<{
    ok?: boolean;
    synthesized?: boolean;
    status?: string;
    draft?: { title: string; description: string; content: string };
    generatedSkillId?: string;
    generatedSkillContent?: string;
    framesUsed?: number;
  }> {
    const r = await this.transport.request<{
      ok?: boolean;
      synthesized?: boolean;
      status?: string;
      draft?: { title: string; description: string; content: string };
      generatedSkillId?: string;
      generatedSkillContent?: string;
      framesUsed?: number;
    }>({
      method: 'POST',
      path: '/api/stopTeachRecording',
      body: { agentId, ...opts },
      timeoutMs: 65_000,
    });
    return r.data;
  }

  async cancelTeachRecording(agentId: string): Promise<{ ok: boolean; status: string }> {
    const r = await this.transport.request<{ ok: boolean; status: string }>({
      method: 'POST',
      path: '/api/cancelTeachRecording',
      body: { agentId },
    });
    return r.data;
  }

  async confirmTeachSkillDraft(
    agentId: string,
    overrides: { title?: string; description?: string; content?: string },
  ): Promise<{ ok: boolean; skillId?: string; title: string; description: string; content: string }> {
    const r = await this.transport.request<{
      ok: boolean;
      skillId?: string;
      title: string;
      description: string;
      content: string;
    }>({
      method: 'POST',
      path: '/api/confirmTeachSkillDraft',
      body: { agentId, ...overrides },
    });
    return r.data;
  }

  async discardTeachSkillDraft(agentId: string): Promise<{ ok: boolean; status: string }> {
    const r = await this.transport.request<{ ok: boolean; status: string }>({
      method: 'POST',
      path: '/api/discardTeachSkillDraft',
      body: { agentId },
    });
    return r.data;
  }

  async transcribeAudio(audioBase64: string, mimeType = 'audio/webm', language?: string): Promise<VoiceTranscriptionResponse> {
    const r = await this.transport.request<VoiceTranscriptionResponse>({
      method: 'POST',
      path: '/local/audio/transcriptions',
      body: { audioBase64, mimeType, ...(language ? { language } : {}) },
      timeoutMs: 125_000,
    });
    return r.data;
  }

  async synthesizeSpeech(text: string, agentId?: string, voiceId?: string): Promise<{ audio: string; mimeType: string }> {
    const r = await this.transport.request<{ audio: string; mimeType: string }>({
      method: 'POST',
      path: '/local/audio/speech',
      headers: { Accept: 'application/json' },
      body: { text, ...(agentId ? { agentId } : {}), ...(voiceId ? { voiceId } : {}) },
    });
    return r.data;
  }

  async createSpeechStream(
    text: string,
    agentId?: string,
    voiceId?: string,
    speed?: number,
  ): Promise<{ ok?: boolean; streamUrl: string; mimeType?: string; expiresAtMs?: number }> {
    const r = await this.transport.request<{
      ok?: boolean;
      streamUrl: string;
      mimeType?: string;
      expiresAtMs?: number;
    }>({
      method: 'POST',
      path: '/local/audio/speech/stream',
      body: {
        text,
        ...(agentId ? { agentId } : {}),
        ...(voiceId ? { voiceId } : {}),
        ...(speed !== undefined ? { speed } : {}),
      },
    });
    return r.data;
  }

  async createVoiceSession(
    agentId: string,
    audioProcessing: 'legacy' | 'native-aec-v1' = 'legacy',
    voice?: VoicePreference,
    incomingCallId?: string,
  ): Promise<VoiceSessionResponse> {
    const r = await this.transport.request<VoiceSessionResponse>({
      method: 'POST',
      path: '/local/voice/session',
      body: {
        agentId,
        audioProcessing,
        ...(voice ? { voice } : {}),
        ...(incomingCallId ? { incomingCallId } : {}),
      },
    });
    return r.data;
  }

  async getActiveIncomingCall(): Promise<{ ok?: boolean; call: Record<string, unknown> | null }> {
    const r = await this.transport.request<{ ok?: boolean; call: Record<string, unknown> | null }>({
      method: 'GET',
      path: '/local/voice/incoming',
    });
    return r.data;
  }

  async respondIncomingCall(
    callId: string,
    action: 'accept' | 'decline',
  ): Promise<{ ok?: boolean; callId?: string; status?: string }> {
    const r = await this.transport.request<{ ok?: boolean; callId?: string; status?: string }>({
      method: 'POST',
      path: `/local/voice/incoming/${encodeURIComponent(callId)}/respond`,
      body: { action },
    });
    return r.data;
  }

  async triggerProactiveCall(
    agentId: string,
    body: { reason?: string; openingLine?: string; urgent?: boolean; test?: boolean } = {},
  ): Promise<{ ok?: boolean; call?: Record<string, unknown> }> {
    const r = await this.transport.request<{ ok?: boolean; call?: Record<string, unknown> }>({
      method: 'POST',
      path: `/local/agents/${encodeURIComponent(agentId)}/proactive-call`,
      body,
    });
    return r.data;
  }

  async getVoiceStatus(): Promise<VoiceStatusResponse> {
    const r = await this.transport.request<VoiceStatusResponse>({ method: 'GET', path: '/local/voice/status' });
    return r.data;
  }

  async getVoiceOptions(): Promise<VoiceOptionsResponse> {
    const r = await this.transport.request<VoiceOptionsResponse>({ method: 'GET', path: '/local/voice/options' });
    return r.data;
  }

  async updateVoicePreference(
    agentId: string,
    voice: { id?: string; voiceId?: string; speed?: number },
  ): Promise<{ ok?: boolean; applied?: boolean; voice?: VoicePreference } | void> {
    const r = await this.transport.request<{
      ok?: boolean;
      applied?: boolean;
      voice?: VoicePreference;
    }>({ method: 'PUT', path: '/local/voice/preference', body: { agentId, voice } });
    return r.data;
  }

  async replayVoiceTurn(body: {
    agentId: string;
    speaker: 'user' | 'assistant';
    text: string;
    voice?: VoicePreference;
    callId?: string;
  }): Promise<VoiceReplayResponse> {
    const r = await this.transport.request<VoiceReplayResponse>({
      method: 'POST',
      path: '/local/voice/replay',
      body,
      timeoutMs: 60_000,
    });
    return r.data;
  }

  async createVoiceReplayStream(body: {
    agentId: string;
    speaker: 'user' | 'assistant';
    text: string;
    voice?: VoicePreference;
    callId?: string;
  }): Promise<{
    ok?: boolean;
    streamUrl: string;
    mimeType?: string;
    source?: 'cache' | 'tts';
    durationMs?: number;
    expiresAtMs?: number;
  }> {
    const r = await this.transport.request<{
      ok?: boolean;
      streamUrl: string;
      mimeType?: string;
      source?: 'cache' | 'tts';
      durationMs?: number;
      expiresAtMs?: number;
    }>({
      method: 'POST',
      path: '/local/voice/replay/stream',
      body,
      timeoutMs: 60_000,
    });
    return r.data;
  }

  async retryVoiceMemo(
    agentId: string,
    entryId: string,
  ): Promise<{ ok: boolean; status?: 'ready' | 'synthesizing'; entry?: unknown }> {
    const r = await this.transport.request<{ ok: boolean; status?: 'ready' | 'synthesizing'; entry?: unknown }>({
      method: 'POST',
      path: '/local/voice/memo/retry',
      body: { agentId, entryId },
      timeoutMs: 30_000,
    });
    return r.data;
  }

  async submitVoiceFeedback(body: {
    agentId: string;
    callId: string;
    rating: 'good' | 'bad';
    comment?: string;
  }): Promise<{ ok?: boolean } | void> {
    const r = await this.transport.request<{ ok?: boolean }>({
      method: 'POST',
      path: '/local/voice/feedback',
      body,
    });
    return r.data;
  }

  async getVoiceCall(
    agentId: string,
    callId?: string,
  ): Promise<VoiceCallRecordPayload | null> {
    const args: Record<string, unknown> = { id: agentId };
    if (callId) args.callId = callId;
    const raw = await this.transport.rpc<unknown>('getVoiceCall', args);
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    // Native Host wrapper: { active, callId?, startedAt?, lastCall }
    if ('lastCall' in obj || ('active' in obj && !('turns' in obj) && !('callId' in obj))) {
      const last = obj.lastCall;
      if (!last || typeof last !== 'object') return null;
      const lastObj = last as Record<string, unknown>;
      const lastId =
        (typeof lastObj.callId === 'string' && lastObj.callId) ||
        (typeof lastObj.id === 'string' && lastObj.id) ||
        '';
      if (callId && lastId && lastId !== callId) return null;
      return lastObj as VoiceCallRecordPayload;
    }
    // Optional { call: { ... } } wrapper
    if (obj.call && typeof obj.call === 'object' && !Array.isArray(obj.turns)) {
      return obj.call as VoiceCallRecordPayload;
    }
    // Legacy Host direct object: { callId, startedAtMs, endedAtMs, durationMs, ending, turns }
    return obj as VoiceCallRecordPayload;
  }

  // Avatar generation
  async generateAvatar(
    prompt: string,
    style?: string,
    agentId?: string,
  ): Promise<{ imageBase64?: string; dataUrl?: string; mimeType?: string }> {
    const r = await this.transport.request<{
      imageBase64?: string;
      dataUrl?: string;
      mimeType?: string;
      success?: { imageData?: string; mimeType?: string };
    }>({
      method: 'POST',
      path: '/local/avatar/generate',
      body: {
        prompt,
        description: prompt,
        ...(style ? { style } : {}),
        ...(agentId ? { agentId } : {}),
      },
      timeoutMs: 60_000,
    });
    const d = r.data;
    if (d?.success?.imageData) {
      const mime = d.success.mimeType || 'image/png';
      return {
        imageBase64: d.success.imageData,
        mimeType: mime,
        dataUrl: `data:${mime};base64,${d.success.imageData}`,
      };
    }
    return d;
  }

  // Proactive
  async getProactiveSettings(): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({ method: 'GET', path: '/local/proactive/settings' });
    return r.data;
  }

  async updateProactiveSettings(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'PUT',
      path: '/local/proactive/settings',
      body: patch,
    });
    return r.data;
  }

  async getProactiveHistory(limit = 30): Promise<{ items: Array<Record<string, unknown>> }> {
    const r = await this.transport.request<{ items: Array<Record<string, unknown>> }>({
      method: 'GET',
      path: `/local/proactive/history?limit=${limit}`,
    });
    return r.data;
  }

  async triggerProactive(agentId: string): Promise<unknown> {
    const r = await this.transport.request({
      method: 'POST',
      path: `/local/proactive/${encodeURIComponent(agentId)}/trigger`,
      body: {},
      timeoutMs: 90_000,
    });
    return r.data;
  }

  // Speedtest, Migrate, Updates
  async speedtestPing(): Promise<{ ok: boolean; at: number; rttMs: number }> {
    const start = performance.now();
    try {
      const r = await this.transport.request<{ ok: boolean; at: number }>({ method: 'GET', path: '/local/speedtest/ping' });
      return { ...r.data, rttMs: Math.round(performance.now() - start) };
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status !== 404 && status !== 405) throw err;
      const r = await this.transport.request<{ ok?: boolean }>({ method: 'GET', path: '/health', auth: false });
      return { ok: r.data?.ok !== false, at: Date.now(), rttMs: Math.round(performance.now() - start) };
    }
  }

  async speedtestBandwidth(opts?: {
    downloadBytes?: number;
    uploadBytes?: number;
  }): Promise<{
    ok: boolean;
    rttMs: number;
    downloadMbps: number | null;
    uploadMbps: number | null;
    downloadBytes: number;
    uploadBytes: number;
  }> {
    const dlTarget = opts?.downloadBytes ?? 1024 * 1024;
    const ulTarget = opts?.uploadBytes ?? 512 * 1024;
    const ping = await this.speedtestPing();

    let downloadMbps: number | null = null;
    let downloadBytes = 0;
    try {
      const dlStart = performance.now();
      const dl = await this.transport.request<unknown>({
        method: 'GET',
        path: `/local/speedtest/download?bytes=${dlTarget}`,
        responseType: 'base64',
        timeoutMs: 12_000,
      });
      const dlMs = Math.max(1, performance.now() - dlStart);
      if (dl.status >= 200 && dl.status < 300) {
        const hdr = Number(dl.headers?.['x-rokbot-speedtest-bytes'] || dlTarget);
        downloadBytes = Number.isFinite(hdr) && hdr > 0 ? hdr : dlTarget;
        downloadMbps = Number(((downloadBytes * 8) / (dlMs * 1000)).toFixed(2));
      }
    } catch {
      downloadMbps = null;
    }

    let uploadMbps: number | null = null;
    let uploadBytes = 0;
    try {
      const chunk = new Uint8Array(ulTarget);
      for (let i = 0; i < ulTarget; i += 4096) chunk[i] = (i * 31) & 0xff;
      let bin = '';
      for (let i = 0; i < chunk.length; i += 0x8000) {
        bin += String.fromCharCode(...chunk.subarray(i, i + 0x8000));
      }
      const b64 = btoa(bin);
      const ulStart = performance.now();
      const ul = await this.transport.request<{ bytes?: number; ms?: number }>({
        method: 'POST',
        path: '/local/speedtest/upload',
        body: b64,
        headers: {
          'content-type': 'application/octet-stream',
          'x-rokbot-body-encoding': 'base64',
        },
        timeoutMs: 12_000,
      });
      const ulMsClient = Math.max(1, performance.now() - ulStart);
      if (ul.status >= 200 && ul.status < 300) {
        uploadBytes = ul.data?.bytes && ul.data.bytes > 0 ? ul.data.bytes : ulTarget;
        const ulMs = ul.data?.ms && ul.data.ms > 0 ? ul.data.ms : ulMsClient;
        uploadMbps = Number(((uploadBytes * 8) / (ulMs * 1000)).toFixed(2));
      }
    } catch {
      uploadMbps = null;
    }

    return {
      ok: Boolean(ping.ok),
      rttMs: ping.rttMs,
      downloadMbps,
      uploadMbps,
      downloadBytes,
      uploadBytes,
    };
  }

  async getMigrateInfo(): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({ method: 'GET', path: '/local/migrate' });
    return r.data;
  }

  async previewMigratePackage(id: string): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'GET',
      path: `/local/migrate/packages/${encodeURIComponent(id)}`,
    });
    return r.data;
  }

  async importMigratePackage(
    id: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: `/local/migrate/packages/${encodeURIComponent(id)}/import`,
      body,
      timeoutMs: 180_000,
    });
    return r.data;
  }

  async discardMigratePackage(id: string): Promise<unknown> {
    const r = await this.transport.request({
      method: 'DELETE',
      path: `/local/migrate/packages/${encodeURIComponent(id)}`,
    });
    return r.data;
  }

  async uploadMigratePackage(file: File): Promise<Record<string, unknown>> {
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) {
      bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    }
    const b64 = btoa(bin);
    const isJson = /\.json$/i.test(file.name) || file.type.includes('json');
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: `/local/migrate/packages?name=${encodeURIComponent(file.name)}`,
      body: b64,
      headers: {
        'content-type': isJson ? 'application/json' : 'application/zip',
        'x-rokbot-body-encoding': 'base64',
      },
      timeoutMs: 120_000,
    });
    return r.data;
  }

  async createMigrateToken(body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: '/local/migrate/tokens',
      body: body ?? {},
    });
    return r.data;
  }

  async deleteMigrateToken(id: string): Promise<void> {
    await this.transport.request({ method: 'DELETE', path: `/local/migrate/tokens/${encodeURIComponent(id)}` });
  }

  async getUpdatesManifest(
    platform = 'web',
    opts: { refresh?: boolean } = {},
  ): Promise<Record<string, unknown> | null> {
    try {
      const qs = opts.refresh ? '?refresh=1' : '';
      const r = await this.transport.request<Record<string, unknown>>({
        method: 'GET',
        path: `/local/updates/${encodeURIComponent(platform)}.json${qs}`,
      });
      return r.data;
    } catch {
      return null;
    }
  }

  async applyWebUpdate(): Promise<{
    ok: boolean;
    version: string;
    previousVersion?: string | null;
    appliedAt?: string;
    downloadUrl?: string;
    sha256?: string;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      version: string;
      previousVersion?: string | null;
      appliedAt?: string;
      downloadUrl?: string;
      sha256?: string;
    }>({
      method: 'POST',
      path: '/local/updates/apply-web',
      timeoutMs: 120_000,
    });
    return r.data;
  }

  async getUpdatesConfig(): Promise<HostUpdatesConfigResponse> {
    const r = await this.transport.request<HostUpdatesConfigResponse>({
      method: 'GET',
      path: '/local/updates/config',
    });
    return r.data;
  }

  async updateUpdatesConfig(patch: HostUpdatesConfigPatch): Promise<HostUpdatesConfigResponse> {
    const r = await this.transport.request<HostUpdatesConfigResponse>({
      method: 'PUT',
      path: '/local/updates/config',
      body: patch,
    });
    return r.data;
  }

  async syncUpdates(opts: { notify?: boolean; platforms?: string[] } = {}): Promise<{
    ok: boolean;
    notified: boolean;
    results: Array<{
      platform: string;
      ok: boolean;
      upstreamUrl: string;
      versionName: string | null;
      versionCode: number | null;
      isNewVersion: boolean;
      notified: boolean;
      stale?: boolean;
      error?: string;
    }>;
    status: HostUpdatesStatus;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      notified: boolean;
      results: Array<{
        platform: string;
        ok: boolean;
        upstreamUrl: string;
        versionName: string | null;
        versionCode: number | null;
        isNewVersion: boolean;
        notified: boolean;
        stale?: boolean;
        error?: string;
      }>;
      status: HostUpdatesStatus;
    }>({
      method: 'POST',
      path: '/local/updates/sync',
      body: opts,
    });
    return r.data;
  }

  async notifyUpdates(opts: { platform?: string; force?: boolean; locale?: string } = {}): Promise<{
    ok: boolean;
    deliveredUsers: number;
    platforms: string[];
    status: HostUpdatesStatus;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      deliveredUsers: number;
      platforms: string[];
      status: HostUpdatesStatus;
    }>({
      method: 'POST',
      path: '/local/updates/notify',
      body: opts,
    });
    return r.data;
  }

  async getUpdatesOverview(opts: { refresh?: boolean } = {}): Promise<{
    ok: boolean;
    canEdit: boolean;
    host: {
      currentVersion: string;
      fullVersion: string;
      latestVersion: string | null;
      updateAvailable: boolean;
      releaseNotes: string | null;
      releaseNotesZh?: string | null;
      releaseNotesEn?: string | null;
      releaseNotesByLocale?: Record<string, string> | null;
      downloadUrl: string | null;
      publishedAt: string | null;
    };
    web: {
      currentVersion: string;
      latestVersion: string | null;
      updateAvailable: boolean;
      releaseNotes: string | null;
      releaseNotesZh?: string | null;
      releaseNotesEn?: string | null;
      releaseNotesByLocale?: Record<string, string> | null;
      downloadUrl: string | null;
      publishedAt: string | null;
    };
    computers: Array<{
      id: string;
      label: string;
      hostname?: string;
      platform: string;
      normalizedPlatform: string;
      arch?: string;
      online: boolean;
      connected: boolean;
      appVersion: string | null;
      updateChannel: string | null;
      updateState: string;
      updateProgress: number;
      latestVersion: string | null;
      updateAvailable: boolean;
      updateError: string | null;
      updateUpdatedAtMs: number | null;
      lastSeenAtMs?: number;
    }>;
    config: HostUpdatesConfig;
    status: HostUpdatesStatus;
  }> {
    const qs = opts.refresh ? '?refresh=1' : '';
    const r = await this.transport.request({
      method: 'GET',
      path: `/local/updates/overview${qs}`,
    });
    return r.data as any;
  }

  async applyHostUpdate(opts: { track?: string } = {}): Promise<{
    ok: boolean;
    version: string;
    previousVersion: string | null;
    appliedAt: string;
    webUpdated: boolean;
    restarting: boolean;
    seamless: boolean;
  }> {
    const r = await this.transport.request({
      method: 'POST',
      path: '/local/updates/apply-host',
      body: opts,
      timeoutMs: 180_000,
    });
    return r.data as any;
  }

  async applyComputerUpdate(
    computerId: string,
    opts: { targetVersion?: string; autoRestart?: boolean } = {},
  ): Promise<{
    ok: boolean;
    command: { commandId: string; computerId: string; targetVersion: string | null; autoRestart: boolean; status: string };
    computer: Record<string, unknown>;
  }> {
    const r = await this.transport.request({
      method: 'POST',
      path: `/local/updates/computers/${encodeURIComponent(computerId)}/apply`,
      body: { autoRestart: true, ...opts },
    });
    return r.data as any;
  }

  // Round 24 Wave 3 Parity APIs: Vault Secrets, Main Agent, Trays, Skills Diff/Review,
  // Automations Runs/Rerun, Unified Library & Links/Pages, Templates, Voice Transfer, Tasks & Threads
  async listSecrets(query: { scope?: string; agentId?: string } = {}): Promise<ListSecretsResponse> {
    const qs = new URLSearchParams();
    if (query.scope) qs.set('scope', query.scope);
    if (query.agentId) qs.set('agentId', query.agentId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await this.transport.request<ListSecretsResponse>({
      method: 'GET',
      path: `/local/secrets${suffix}`,
    });
    return r.data;
  }

  async createSecret(body: CreateSecretRequest): Promise<SecretMutationResponse> {
    const r = await this.transport.request<SecretMutationResponse>({
      method: 'POST',
      path: '/local/secrets',
      body,
    });
    return r.data;
  }

  async updateSecret(id: string, body: UpdateSecretRequest): Promise<SecretMutationResponse> {
    const r = await this.transport.request<SecretMutationResponse>({
      method: 'PATCH',
      path: `/local/secrets/${encodeURIComponent(id)}`,
      body,
    });
    return r.data;
  }

  async revealSecret(id: string): Promise<RevealSecretResponse> {
    const r = await this.transport.request<RevealSecretResponse>({
      method: 'POST',
      path: `/local/secrets/${encodeURIComponent(id)}/reveal`,
      body: {},
    });
    return r.data;
  }

  async deleteSecret(id: string): Promise<{ ok: boolean; id: string }> {
    const r = await this.transport.request<{ ok: boolean; id: string }>({
      method: 'DELETE',
      path: `/local/secrets/${encodeURIComponent(id)}`,
    });
    return r.data;
  }

  // Memory v2 APIs
  async getUserMemory(): Promise<BotMemoryResponse> {
    const r = await this.transport.request<BotMemoryResponse>({
      method: 'GET',
      path: '/local/memory',
    });
    return {
      content: r.data?.content ?? '',
      entries: Array.isArray(r.data?.entries) ? r.data.entries : [],
      activeCount: r.data?.activeCount,
      archivedCount: r.data?.archivedCount,
      settings: r.data?.settings,
      updatedAtMs: r.data?.updatedAtMs ?? null,
    };
  }

  async updateUserMemory(content: string): Promise<BotMemoryResponse> {
    const r = await this.transport.request<BotMemoryResponse>({
      method: 'PUT',
      path: '/local/memory',
      body: { content },
    });
    return {
      content: r.data?.content ?? content,
      entries: Array.isArray(r.data?.entries) ? r.data.entries : [],
      activeCount: r.data?.activeCount,
      archivedCount: r.data?.archivedCount,
      updatedAtMs: r.data?.updatedAtMs ?? null,
    };
  }

  async createMemoryItem(body: {
    scope: 'agent' | 'user';
    agentId?: string;
    category?: BotMemoryEntry['category'];
    title?: string;
    content: string;
    pinned?: boolean;
  }): Promise<{ ok: boolean; item: BotMemoryEntry }> {
    const r = await this.transport.request<{ ok: boolean; item: BotMemoryEntry }>({
      method: 'POST',
      path: '/local/memory/items',
      body,
    });
    return r.data;
  }

  async updateMemoryItem(
    id: string,
    body: {
      category?: BotMemoryEntry['category'];
      status?: BotMemoryEntry['status'];
      title?: string;
      content?: string;
      pinned?: boolean;
    },
  ): Promise<{ ok: boolean; item: BotMemoryEntry }> {
    const r = await this.transport.request<{ ok: boolean; item: BotMemoryEntry }>({
      method: 'PATCH',
      path: `/local/memory/items/${encodeURIComponent(id)}`,
      body,
    });
    return r.data;
  }

  async deleteMemoryItem(id: string): Promise<{ ok: boolean; id: string }> {
    const r = await this.transport.request<{ ok: boolean; id: string }>({
      method: 'DELETE',
      path: `/local/memory/items/${encodeURIComponent(id)}`,
    });
    return r.data;
  }

  async extractAgentMemoryNow(agentId: string): Promise<{
    ok: boolean;
    added: number;
    superseded: number;
    reinforced: number;
    archived: number;
    skippedReason?: string;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      added: number;
      superseded: number;
      reinforced: number;
      archived: number;
      skippedReason?: string;
    }>({
      method: 'POST',
      path: `/local/agents/${encodeURIComponent(agentId)}/memory/extract`,
      body: {},
    });
    return r.data;
  }

  async setAgentMemoryLearnEnabled(
    agentId: string,
    learnEnabled: boolean,
  ): Promise<{ ok: boolean; agentId: string; learnEnabled: boolean; policy?: AgentMemoryPolicy }> {
    return this.updateAgentMemoryPolicy(agentId, { learnEnabled });
  }

  async updateAgentMemoryPolicy(
    agentId: string,
    patch: Partial<AgentMemoryPolicy>,
  ): Promise<{ ok: boolean; agentId: string; learnEnabled: boolean; policy?: AgentMemoryPolicy }> {
    const r = await this.transport.request<{ ok: boolean; agentId: string; learnEnabled: boolean; policy?: AgentMemoryPolicy }>({
      method: 'PATCH',
      path: `/local/agents/${encodeURIComponent(agentId)}/memory/settings`,
      body: patch,
    });
    return r.data;
  }

  async getMemoryProviders(): Promise<{
    ok: boolean;
    providers: MemoryProviderDescriptor[];
    activeKind: string;
    activeLabel: string;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      providers: MemoryProviderDescriptor[];
      activeKind: string;
      activeLabel: string;
    }>({
      method: 'GET',
      path: '/local/memory/providers',
    });
    return r.data;
  }

  async runMemoryDream(agentId?: string): Promise<{
    ok: boolean;
    scannedAgents: number;
    merged: number;
    superseded: number;
    archived: number;
    skippedReason?: string;
  }> {
    const r = await this.transport.request<{
      ok: boolean;
      scannedAgents: number;
      merged: number;
      superseded: number;
      archived: number;
      skippedReason?: string;
    }>({
      method: 'POST',
      path: '/local/memory/dream',
      body: agentId ? { agentId, force: true } : { force: true },
    });
    return r.data;
  }

  async getMainAgent(): Promise<MainAgentResponse> {
    const r = await this.transport.request<MainAgentResponse>({
      method: 'GET',
      path: '/local/main-agent',
    });
    return r.data;
  }

  async setMainAgent(agentId: string | null): Promise<MainAgentResponse> {
    const normalized = agentId?.trim() || null;
    try {
      const r = await this.transport.request<MainAgentResponse>({
        method: 'PUT',
        path: '/local/main-agent',
        body: { agentId: normalized },
      });
      return r.data;
    } catch (err) {
      const status =
        typeof err === 'object' && err !== null && 'status' in err
          ? Number((err as { status?: unknown }).status)
          : typeof err === 'object' && err !== null && 'statusCode' in err
            ? Number((err as { statusCode?: unknown }).statusCode)
            : NaN;
      if (status === 404 || status === 405 || status === 501) {
        await this.setHostSettings({ mainAgentId: normalized } as Partial<HostSettings>);
        return { ok: true, mainAgentId: normalized };
      }
      throw err;
    }
  }

  async listTrays(): Promise<TraysListResponse> {
    try {
      const r = await this.transport.request<TraysListResponse>({
        method: 'GET',
        path: '/local/trays',
      });
      return r.data;
    } catch {
      const items = await this.getTrays();
      return { ok: true, trays: items as TraysListResponse['trays'] };
    }
  }

  async clearTrays(): Promise<void> {
    await this.transport.request({
      method: 'POST',
      path: '/api/clearTrays',
      body: {},
    });
  }

  async listAcpAgents(agentId?: string): Promise<{
    ok: boolean;
    agents: Array<{
      id: string;
      name: string;
      description?: string;
      sandbox: string;
      accessScope?: string;
      defaultMode?: string;
      defaultModel?: string;
      allowedCwds?: string[];
      presetId?: string;
    }>;
    canConfigure: boolean;
  }> {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
    const r = await this.transport.request<{
      ok: boolean;
      agents: Array<{
        id: string;
        name: string;
        description?: string;
        sandbox: string;
        accessScope?: string;
        defaultMode?: string;
        defaultModel?: string;
        allowedCwds?: string[];
        presetId?: string;
      }>;
      canConfigure: boolean;
    }>({
      method: 'GET',
      path: `/local/acp/agents${qs}`,
    });
    return r.data;
  }

  async listAgentSkills(agentId: string): Promise<SkillsListResponse> {
    const r = await this.transport.request<SkillsListResponse>({
      method: 'GET',
      path: `/local/skills?agentId=${encodeURIComponent(agentId)}`,
    });
    return r.data;
  }

  async getSkillDiff(
    skillId: string,
    query: { fromVersion?: number; toVersion?: number } = {},
  ): Promise<SkillDiffResponse> {
    const qs = new URLSearchParams();
    if (query.fromVersion !== undefined) qs.set('fromVersion', String(query.fromVersion));
    if (query.toVersion !== undefined) qs.set('toVersion', String(query.toVersion));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await this.transport.request<SkillDiffResponse>({
      method: 'GET',
      path: `/local/skills/${encodeURIComponent(skillId)}/diff${suffix}`,
    });
    return r.data;
  }

  async listSkillReviews(query: { agentId?: string; status?: string } = {}): Promise<SkillReviewsResponse> {
    const qs = new URLSearchParams();
    if (query.agentId) qs.set('agentId', query.agentId);
    if (query.status) qs.set('status', query.status);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await this.transport.request<SkillReviewsResponse>({
      method: 'GET',
      path: `/local/skills/reviews${suffix}`,
    });
    return r.data;
  }

  async approveSkillReview(reviewId: string): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: `/local/skills/reviews/${encodeURIComponent(reviewId)}/approve`,
      body: {},
    });
    return r.data;
  }

  async rejectSkillReview(reviewId: string): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: `/local/skills/reviews/${encodeURIComponent(reviewId)}/reject`,
      body: {},
    });
    return r.data;
  }

  async publishSkill(skillId: string): Promise<{ ok: boolean; skill?: Record<string, unknown> }> {
    const r = await this.transport.request<{ ok: boolean; skill?: Record<string, unknown> }>({
      method: 'POST',
      path: `/local/skills/${encodeURIComponent(skillId)}/publish`,
      body: {},
    });
    return r.data;
  }

  async runSkillEval(skillId: string): Promise<{ ok: boolean; eval?: Record<string, unknown>; skill?: Record<string, unknown> }> {
    const r = await this.transport.request<{ ok: boolean; eval?: Record<string, unknown>; skill?: Record<string, unknown> }>({
      method: 'POST',
      path: `/local/skills/${encodeURIComponent(skillId)}/eval`,
      body: {},
    });
    return r.data;
  }

  async deleteSkill(skillId: string): Promise<{ ok: boolean; id?: string }> {
    const r = await this.transport.request<{ ok: boolean; id?: string }>({
      method: 'DELETE',
      path: `/local/skills/${encodeURIComponent(skillId)}`,
    });
    return r.data;
  }

  async listAutomationRuns(
    automationId: string,
    query: { cursor?: string; limit?: number } = {},
  ): Promise<AutomationRunsPage> {
    const qs = new URLSearchParams();
    if (query.cursor) qs.set('cursor', query.cursor);
    if (query.limit !== undefined) qs.set('limit', String(query.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await this.transport.request<AutomationRunsPage>({
      method: 'GET',
      path: `/local/automations/${encodeURIComponent(automationId)}/runs${suffix}`,
    });
    return r.data;
  }

  async rerunAutomation(automationId: string): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: `/local/automations/${encodeURIComponent(automationId)}/rerun`,
      body: {},
    });
    return r.data;
  }

  async listUnifiedLibrary(
    query: { agentId?: string; kind?: string; q?: string; sort?: string; cursor?: string; limit?: number } = {},
  ): Promise<LibraryUnifiedResponse> {
    const qs = new URLSearchParams();
    if (query.agentId) qs.set('agentId', query.agentId);
    if (query.kind && query.kind !== 'all') qs.set('kind', query.kind);
    if (query.q) qs.set('q', query.q);
    if (query.sort) qs.set('sort', query.sort);
    if (query.cursor) qs.set('cursor', query.cursor);
    if (query.limit !== undefined) qs.set('limit', String(query.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await this.transport.request<LibraryUnifiedResponse>({
      method: 'GET',
      path: `/local/library${suffix}`,
    });
    return r.data;
  }

  async listLibraryDocs(agentId: string): Promise<LibraryDocsListResponse> {
    const r = await this.transport.request<LibraryDocsListResponse>({
      method: 'GET',
      path: `/local/docs?agentId=${encodeURIComponent(agentId)}`,
    });
    return r.data;
  }

  async createLibraryDoc(body: CreateLibraryDocRequest): Promise<unknown> {
    const r = await this.transport.request({
      method: 'POST',
      path: '/local/docs',
      body,
    });
    return r.data;
  }

  async updateLibraryDoc(docId: string, body: UpdateLibraryDocRequest): Promise<unknown> {
    const r = await this.transport.request({
      method: 'PATCH',
      path: `/local/docs/${encodeURIComponent(docId)}`,
      body,
    });
    return r.data;
  }

  async deleteLibraryDoc(docId: string): Promise<void> {
    await this.transport.request({
      method: 'DELETE',
      path: `/local/docs/${encodeURIComponent(docId)}`,
    });
  }

  async listLibraryLinks(query: { agentId?: string; cursor?: string; limit?: number } = {}): Promise<LibraryLinksResponse> {
    const qs = new URLSearchParams();
    if (query.agentId) qs.set('agentId', query.agentId);
    if (query.cursor) qs.set('cursor', query.cursor);
    if (query.limit !== undefined) qs.set('limit', String(query.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await this.transport.request<LibraryLinksResponse>({
      method: 'GET',
      path: `/local/library/links${suffix}`,
    });
    return r.data;
  }

  async createLibraryLink(body: CreateLibraryLinkRequest): Promise<unknown> {
    const r = await this.transport.request({
      method: 'POST',
      path: '/local/library/links',
      body,
    });
    return r.data;
  }

  async deleteLibraryLink(id: string): Promise<void> {
    await this.transport.request({
      method: 'DELETE',
      path: `/local/library/links/${encodeURIComponent(id)}`,
    });
  }

  async listLibraryPages(query: { agentId?: string; cursor?: string; limit?: number } = {}): Promise<LibraryPagesResponse> {
    const qs = new URLSearchParams();
    if (query.agentId) qs.set('agentId', query.agentId);
    if (query.cursor) qs.set('cursor', query.cursor);
    if (query.limit !== undefined) qs.set('limit', String(query.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const r = await this.transport.request<LibraryPagesResponse>({
      method: 'GET',
      path: `/local/library/pages${suffix}`,
    });
    return r.data;
  }

  async createLibraryPage(body: {
    agentId: string;
    title: string;
    content?: string;
    slug?: string;
    public?: boolean;
  }): Promise<unknown> {
    const r = await this.transport.request({
      method: 'POST',
      path: '/local/library/pages',
      body,
    });
    return r.data;
  }

  async deleteLibraryPage(id: string): Promise<void> {
    await this.transport.request({
      method: 'DELETE',
      path: `/local/library/pages/${encodeURIComponent(id)}`,
    });
  }

  async listTemplates(): Promise<TemplateListResponse> {
    const r = await this.transport.request<TemplateListResponse>({
      method: 'GET',
      path: '/local/templates',
    });
    return r.data;
  }

  async exportTemplate(body: ExportBotTemplateRequest): Promise<TemplateDetailResponse> {
    const r = await this.transport.request<TemplateDetailResponse>({
      method: 'POST',
      path: '/local/templates/export',
      body,
    });
    return r.data;
  }

  async importTemplate(body: ImportBotTemplateRequest | { template: BotTemplate }): Promise<Record<string, unknown>> {
    const r = await this.transport.request<Record<string, unknown>>({
      method: 'POST',
      path: '/local/templates/import',
      body,
    });
    return r.data;
  }

  async transferVoiceCall(body: VoiceTransferRequest): Promise<VoiceTransferResponse> {
    const r = await this.transport.request<VoiceTransferResponse>({
      method: 'POST',
      path: '/local/voice/transfer',
      body,
    });
    return r.data;
  }

  async getTasksOverview(): Promise<TaskProgressOverviewResponse> {
    const r = await this.transport.request<TaskProgressOverviewResponse>({
      method: 'GET',
      path: '/local/tasks/overview',
    });
    return r.data;
  }

  async getAgentTasksProgress(agentId: string): Promise<AgentProgressSnapshotResponse> {
    const r = await this.transport.request<AgentProgressSnapshotResponse>({
      method: 'GET',
      path: `/local/tasks/${encodeURIComponent(agentId)}`,
    });
    return r.data;
  }

  async mutateAgentTasks(agentId: string, body: TaskMutateRequest): Promise<AgentProgressSnapshotResponse> {
    const r = await this.transport.request<AgentProgressSnapshotResponse>({
      method: 'POST',
      path: `/local/tasks/${encodeURIComponent(agentId)}/mutate`,
      body,
    });
    return r.data;
  }

  async nudgeAgentTasks(agentId: string, body: { note?: string; prompt?: string } = {}): Promise<unknown> {
    const r = await this.transport.request({
      method: 'POST',
      path: `/local/tasks/${encodeURIComponent(agentId)}/nudge`,
      body,
    });
    return r.data;
  }

  async markTasksSeen(body: { agentId?: string; seenAtMs?: number } = {}): Promise<unknown> {
    const r = await this.transport.request({
      method: 'POST',
      path: '/local/tasks/seen',
      body,
    });
    return r.data;
  }

  async listThreads(agentId: string): Promise<ThreadsListResponse> {
    const r = await this.transport.request<ThreadsListResponse>({
      method: 'GET',
      path: `/local/threads?agentId=${encodeURIComponent(agentId)}`,
    });
    return r.data;
  }
}

export function extractMemoryFromText(rawText: string): string {
  const sysText = String(rawText ?? '');
  if (!sysText.trim()) return '';

  const found: string[] = [];
  const seen = new Set<string>();
  const add = (s: string) => {
    const trimmed = s.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      found.push(trimmed);
    }
  };

  const xmlRe =
    /<((?:agent|bot|user|shared|long[_-]?term|persistent|recalled|recent)?[_-]?memor(?:y|ies|y[_-]?profile|y[_-]?context|y[_-]?log)|user[_-]?profile|agent[_-]?profile|recent[_-]?facts)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let xmlMatch: RegExpExecArray | null;
  while ((xmlMatch = xmlRe.exec(sysText)) !== null) {
    add(xmlMatch[2] ?? '');
  }
  if (found.length > 0) return found.join('\n\n');

  const headingRe =
    /^(#{1,4})\s*(?:(?:Memory|Memories|Long[- ]term Memory|Persistent Memory|Agent Memory|Bot Memory|User Memory|Shared User Memory|User Profile|Bot Profile|Profile|Recent Facts|Known Facts|About the User|What you remember)\b|记忆|长期记忆|持久记忆|用户记忆|共享用户记忆|用户画像|Bot\s*记忆|最近事实|已知事实)[^\n]*$/gim;
  let hMatch: RegExpExecArray | null;
  while ((hMatch = headingRe.exec(sysText)) !== null) {
    const level = (hMatch[1] ?? '##').length;
    const start = hMatch.index;
    const after = start + hMatch[0].length;
    const rest = sysText.slice(after);
    const nextRe = new RegExp(`^#{1,${level}}\\s+`, 'm');
    const nextMatch = nextRe.exec(rest);
    const end = nextMatch ? after + nextMatch.index : sysText.length;
    add(sysText.slice(start, end));
  }
  if (found.length > 0) return found.join('\n\n');

  const bracketRe = /^\[(?:Memory|Memories|User Memory|Agent Memory|Shared User Memory|记忆)\][^\n]*\n([\s\S]*?)(?=\n\[[A-Z\u4e00-\u9fa5][^\]]{1,40}\]|$)/gim;
  let bMatch: RegExpExecArray | null;
  while ((bMatch = bracketRe.exec(sysText)) !== null) {
    add(bMatch[0] ?? '');
  }
  return found.join('\n\n');
}

export function extractMemoryFromContextItems(
  items: Array<{ category?: string; title?: string; content?: string; text?: string; preview?: string }>,
): string {
  const toText = (it: { content?: string; text?: string; preview?: string }) =>
    String(it.content ?? it.text ?? it.preview ?? '');

  const primaryText = items
    .filter((it) => {
      const cat = (it.category ?? '').toLowerCase();
      return !cat || cat === 'system' || cat === 'developer';
    })
    .map(toText)
    .filter((s) => s.trim().length > 0)
    .join('\n\n');
  const fromPrimary = extractMemoryFromText(primaryText);
  if (fromPrimary) return fromPrimary;

  const taggedText = items
    .filter((it) => /(?:memory|profile|记忆)/i.test(`${it.category ?? ''} ${it.title ?? ''}`))
    .map(toText)
    .filter((s) => s.trim().length > 0)
    .join('\n\n');
  if (taggedText) {
    return extractMemoryFromText(taggedText) || taggedText.trim();
  }
  return '';
}

export function extractMemoryFromMainContext(
  raw: unknown,
): { content: string; entries: Array<BotMemoryEntry & { date?: string; title?: string }> } {
  if (!raw) return { content: '', entries: [] };
  if (typeof raw === 'string') {
    return { content: extractMemoryFromText(raw), entries: [] };
  }
  if (typeof raw !== 'object') return { content: '', entries: [] };
  const d = raw as Record<string, unknown>;
  const entries: Array<BotMemoryEntry & { date?: string; title?: string }> = [];
  const rawArr = Array.isArray(d.memories)
    ? d.memories
    : Array.isArray(d.memoryEntries)
      ? d.memoryEntries
      : Array.isArray(d.entries)
        ? d.entries
        : [];
  for (const item of rawArr) {
    if (typeof item === 'string' && item.trim()) {
      entries.push({ content: item.trim() });
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const text = String(obj.content ?? obj.text ?? obj.value ?? '').trim();
      if (text) {
        entries.push({
          ...(typeof obj.id === 'string' && obj.id ? { id: obj.id } : {}),
          ...(typeof obj.date === 'string' && obj.date ? { date: obj.date } : {}),
          ...(typeof obj.title === 'string' && obj.title ? { title: obj.title } : {}),
          content: text,
          ...(typeof obj.updatedAtMs === 'number' ? { updatedAtMs: obj.updatedAtMs } : {}),
        });
      }
    }
  }
  const directFields = [
    d.memory,
    d.agentMemory,
    d.botMemory,
    d.userMemory,
    d.memoryProfile,
    d.profile,
  ];
  for (const field of directFields) {
    if (typeof field === 'string' && field.trim()) {
      return { content: field.trim(), entries };
    }
  }
  if (entries.length > 0) {
    const synthesized = entries
      .map((e) => {
        const heading = e.title || e.date;
        return heading ? `## ${heading}\n${e.content}` : `- ${e.content}`;
      })
      .join('\n\n');
    return { content: synthesized, entries };
  }
  const promptText = [d.systemPrompt, d.context, d.prompt]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('\n\n');
  if (promptText) {
    const extracted = extractMemoryFromText(promptText);
    if (extracted) return { content: extracted, entries: [] };
  }
  const nestedItems = Array.isArray(d.items)
    ? d.items
    : Array.isArray(d.sections)
      ? d.sections
      : [];
  if (nestedItems.length > 0) {
    const extracted = extractMemoryFromContextItems(
      nestedItems as Array<{ category?: string; title?: string; content?: string; text?: string; preview?: string }>,
    );
    if (extracted) return { content: extracted, entries: [] };
  }
  return { content: '', entries: [] };
}

export function createDefaultTransport(): RokBotTransport {
  const bridge = getDesktopBridge();
  return bridge ? new DesktopTransport(bridge) : new BrowserTransport();
}

export const api = new RokBotApi(createDefaultTransport());

export function resetTransportForTesting(transport: RokBotTransport): void {
  api.transport = transport;
  api.clearBinaryUploadCache();
}
