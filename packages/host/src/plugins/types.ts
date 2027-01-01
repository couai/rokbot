import { badRequest } from '../util/http.js';
import {
  MAX_HTTP_ACTION_PARAMETERS_BYTES,
  validateDeclarativeHttpActions,
  validateHttpRequestFields,
} from '../connectors/http-actions.js';

export interface I18nText {
  zh: string;
  en: string;
}

export type PluginCategory = 'ui' | 'productivity' | 'development' | 'automation' | 'ai';

export const PLUGIN_CATEGORIES: readonly PluginCategory[] = [
  'ui',
  'productivity',
  'development',
  'automation',
  'ai',
] as const;

export type PluginSlotName =
  | 'home.banner'
  | 'chat.banner'
  | 'chat.header.actions'
  | 'chat.composer.actions'
  | 'chat.message.actions'
  | 'botDetail.sections'
  | 'settings.panel'
  | 'message.card'
  | 'workspace.workbench'
  | 'computer.node.card';

export const PLUGIN_SLOTS: readonly PluginSlotName[] = [
  'home.banner',
  'chat.banner',
  'chat.header.actions',
  'chat.composer.actions',
  'chat.message.actions',
  'botDetail.sections',
  'settings.panel',
  'message.card',
  'workspace.workbench',
  'computer.node.card',
] as const;

export interface PluginWorkbenchTabDef {
  id: string;
  title: I18nText;
  icon?: string;
  renderMode: 'iframe' | 'native-component' | 'ports-grid';
  componentId?: string;
  entryUrl?: string;
  uiPath?: string;
  keepAlive?: boolean;
  order?: number;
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

export const WIDGET_TYPES = new Set<PluginWidgetPayload['type']>([
  'stat_grid',
  'kv_list',
  'progress',
  'tabs',
  'markdown',
  'form',
  'button_row',
]);

export interface PluginSlotDef {
  id: string;
  slot: PluginSlotName;
  title: I18nText;
  kind: 'widget' | 'button' | 'badge';
  widget?: PluginWidgetPayload;
  actionId?: string;
  icon?: string;
  badgeText?: I18nText;
}

export type PluginDeclarativeStateOp =
  | 'state.get'
  | 'state.set'
  | 'state.delete'
  | 'state.list'
  | 'state.append'
  | 'state.remove_item';

export type PluginDeclarativeScheduleOp =
  | 'schedule.create'
  | 'schedule.list'
  | 'schedule.update'
  | 'schedule.cancel';

export type PluginDeclarativeHttpOp = 'http.request';

export type PluginDeclarativeOp =
  | PluginDeclarativeStateOp
  | PluginDeclarativeScheduleOp
  | PluginDeclarativeHttpOp;

export interface PluginDeclarativeStateHandler {
  op: PluginDeclarativeStateOp;
  key?: string;
  scope?: 'user' | 'agent';
  prefix?: string;
  maxItems?: number;
}

export interface PluginDeclarativeScheduleHandler {
  op: PluginDeclarativeScheduleOp;
  nameField?: string;
  cronField?: string;
  runAtField?: string;
  dueAtField?: string;
  timeZoneField?: string;
  idField?: string;
  payloadFields?: string[];
  autoRegisterTrigger?: boolean;
}

export interface PluginDeclarativeHttpHandler {
  op: PluginDeclarativeHttpOp;
  connector?: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  urlTemplate: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  bodyTemplate?: unknown;
  authPlacement?: 'bearer' | 'header' | 'query' | 'none';
  authHeaderName?: string;
  authPrefix?: string;
  resultsPath?: string;
  fields?: string[];
  readOnlyHint?: boolean;
}

export type PluginDeclarativeHandler =
  | PluginDeclarativeStateHandler
  | PluginDeclarativeScheduleHandler
  | PluginDeclarativeHttpHandler;

export interface PluginActionDef {
  id: string;
  title?: I18nText;
  handler?: PluginDeclarativeHandler;
  openPanel?: boolean;
}

export interface PluginToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  readOnlyHint?: boolean;
  handler?: PluginDeclarativeHandler;
}

export interface PluginSlashCommandDef {
  command: string;
  title: I18nText;
  description: I18nText;
  actionId?: string;
  insertText?: string;
}

export interface PluginConfigField {
  key: string;
  label: I18nText;
  type: 'string' | 'url' | 'number' | 'boolean' | 'select';
  options?: string[];
  defaultValue?: unknown;
  placeholder?: string;
  description?: I18nText | string;
}

export interface PluginChatCardDef {
  urlPattern?: string;
  title?: I18nText | string;
  badge?: I18nText | string;
  actions?: unknown[];
}

export interface PluginProxyDef {
  mount?: string;
  upstreamConfigKey?: string;
  defaultUpstream?: string;
  ws?: boolean;
}

export interface PluginDeepLinkDef {
  /** Relative URL path prefix scoped to this plugin (e.g. `/plugins/<id>` or `/plugin-ui/<id>`). */
  pathPrefix: string;
  /** Preferred in-app presentation: `'workbench'` tab or `'panel'` web drawer/dialog. */
  openMode?: 'workbench' | 'panel';
  /** Optional workbench tab id to activate when `openMode === 'workbench'`. */
  workbenchTabId?: string;
  /** Optional localized header title (falls back to plugin name). */
  title?: I18nText;
  /** Optional icon hint (falls back to plugin icon). */
  icon?: string;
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

export interface PluginConnectorHttpActionDef {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  urlTemplate: string;
  description?: string;
  parameters?: Record<string, unknown>;
  readOnlyHint?: boolean;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  bodyTemplate?: unknown;
  authPlacement?: 'bearer' | 'header' | 'query' | 'none';
  authHeaderName?: string;
  authPrefix?: string;
  resultsPath?: string;
  fields?: string[];
}

export interface PluginConnectorDef {
  id: string;
  name: string;
  description?: string;
  category?: string;
  transport?: string;
  authType?: 'none' | 'oauth' | 'api-key' | 'bearer' | 'header' | 'custom';
  connectionMode?: 'remote-mcp-oauth' | 'oauth' | 'gateway' | 'token' | 'app-secret' | 'local-mcp' | 'builtin';
  endpointUrl?: string;
  mcpEndpointUrl?: string;
  supportsDcr?: boolean;
  composioToolkit?: string;
  scopes?: string[];
  oauth?: {
    authorizeUrl: string;
    tokenUrl: string;
    scopes?: string[];
    tokenEndpointAuthMethod?: 'client_secret_post' | 'client_secret_basic' | 'none';
    extraAuthParams?: Record<string, string>;
    docsUrl?: string;
  };
  authFields?: Array<{
    key: string;
    label: string;
    labelZh?: string;
    type?: 'text' | 'password' | 'url' | 'select';
    placeholder?: string;
    required?: boolean;
    options?: Array<{ value: string; label: string }>;
    defaultValue?: string;
  }>;
  tokenGuideUrl?: string;
  defaultTools?: Array<{
    name: string;
    description?: string;
    readOnlyHint?: boolean;
    inputSchema?: Record<string, unknown>;
  }>;
  httpActions?: Record<string, PluginConnectorHttpActionDef>;
  tags?: string[];
}

export interface PluginMemoryProviderEndpointDef {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  bodyTemplate?: unknown;
  queryParams?: Record<string, string>;
  resultsPath?: string;
  contentField?: string;
  idField?: string;
  scoreField?: string;
  categoryField?: string;
}

export interface PluginMemoryProviderDef {
  name?: I18nText | string;
  defaultBaseUrl?: string;
  authPlacement?: 'bearer' | 'header' | 'none';
  authHeaderName?: string;
  authPrefix?: string;
  scopeSupport?: 'both' | 'agent_only' | 'user_only';
  headers?: Record<string, string>;
  endpoints: {
    health?: PluginMemoryProviderEndpointDef;
    prefetch?: PluginMemoryProviderEndpointDef;
    recall: PluginMemoryProviderEndpointDef;
    retain?: PluginMemoryProviderEndpointDef;
    forget?: PluginMemoryProviderEndpointDef;
    syncTurn?: PluginMemoryProviderEndpointDef;
  };
}

export type PluginFilesystemPermission = 'none' | 'workspace' | 'profile' | 'read-daemon';

export interface NormalizedPluginPermissions {
  scopes: string[];
  botWake: boolean;
  notifications: boolean;
  network: string[];
  filesystem: PluginFilesystemPermission;
  shell: boolean;
  stateRead?: boolean;
  stateWrite?: boolean;
  schedulesRead?: boolean;
  schedulesWrite?: boolean;
  hasExplicitNotifications?: boolean;
}

const NETWORK_SCOPE_VALUES = new Set(['local', 'loopback', 'lan', 'tailcat']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DANGEROUS_SCHEMA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validateNetworkPermissionEntry(raw: string, label: string, strict: boolean): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (NETWORK_SCOPE_VALUES.has(lower)) return lower;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    if (strict) throw badRequest(`${label} must be a valid https URL, loopback http URL, or scope (local/loopback/lan/tailcat)`);
    return null;
  }
  const isLoopbackHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]');
  if (parsed.protocol !== 'https:' && !isLoopbackHttp) {
    if (strict) throw badRequest(`${label} must use https:, loopback http:, or scope (local/loopback/lan/tailcat)`);
    return null;
  }
  return parsed.origin;
}

/**
 * Normalize either Host string[] scopes or Desktop object permissions into a unified shape.
 */
export function normalizePluginPermissions(
  raw: unknown,
  opts: { strict?: boolean } = {},
): NormalizedPluginPermissions {
  const strict = opts.strict === true;
  const empty: NormalizedPluginPermissions = {
    scopes: [],
    botWake: false,
    notifications: false,
    network: [],
    filesystem: 'none',
    shell: false,
  };
  if (raw === undefined || raw === null) return empty;

  const scopes: string[] = [];
  const pushScope = (s: string) => {
    const clean = s.trim();
    if (!clean) return;
    if (!scopes.includes(clean)) scopes.push(clean);
  };

  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i += 1) {
      const entry = raw[i];
      if (typeof entry !== 'string') {
        if (strict) throw badRequest(`manifest.permissions[${i}] must be a string`);
        continue;
      }
      const trimmed = entry.trim();
      if (!trimmed || trimmed.length > 80 || CONTROL_CHAR_RE.test(trimmed)) {
        if (strict) throw badRequest(`manifest.permissions[${i}] must be a non-empty string (<= 80 chars, no control chars)`);
        continue;
      }
      pushScope(trimmed);
    }
    const filesystem: PluginFilesystemPermission = scopes.includes('filesystem:read-daemon')
      ? 'read-daemon'
      : scopes.includes('filesystem:profile')
        ? 'profile'
        : scopes.includes('filesystem:workspace')
          ? 'workspace'
          : 'none';
    const notifications = scopes.includes('notifications');
    const stateWrite = scopes.includes('state:write');
    const stateRead = scopes.includes('state:read') || stateWrite;
    const schedulesWrite = scopes.includes('schedules:write');
    const schedulesRead = scopes.includes('schedules:read') || schedulesWrite;
    return {
      scopes,
      botWake: scopes.includes('bot:wake'),
      notifications,
      network: [],
      filesystem,
      shell: scopes.includes('shell:exec'),
      ...(stateRead ? { stateRead: true } : {}),
      ...(stateWrite ? { stateWrite: true } : {}),
      ...(schedulesRead ? { schedulesRead: true } : {}),
      ...(schedulesWrite ? { schedulesWrite: true } : {}),
      ...(notifications ? { hasExplicitNotifications: true } : {}),
    };
  }

  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (obj.scopes !== undefined) {
      if (!Array.isArray(obj.scopes)) {
        if (strict) throw badRequest('manifest.permissions.scopes must be an array');
      } else {
        for (let i = 0; i < obj.scopes.length; i += 1) {
          const entry = obj.scopes[i];
          if (typeof entry !== 'string') {
            if (strict) throw badRequest(`manifest.permissions.scopes[${i}] must be a string`);
            continue;
          }
          const trimmed = entry.trim();
          if (!trimmed || trimmed.length > 80 || CONTROL_CHAR_RE.test(trimmed)) {
            if (strict) throw badRequest(`manifest.permissions.scopes[${i}] must be a non-empty string (<= 80 chars, no control chars)`);
            continue;
          }
          pushScope(trimmed);
        }
      }
    }
    const botWake = obj.botWake === true || scopes.includes('bot:wake');
    if (botWake) pushScope('bot:wake');
    const hasExplicitNotifications = Object.hasOwn(obj, 'notifications');
    const notifications = obj.notifications === true || scopes.includes('notifications');
    if (notifications) pushScope('notifications');
    const network: string[] = [];
    if (obj.network !== undefined) {
      if (!Array.isArray(obj.network)) {
        if (strict) throw badRequest('manifest.permissions.network must be an array');
      } else {
        for (let i = 0; i < Math.min(obj.network.length, 30); i += 1) {
          const item = obj.network[i];
          if (typeof item !== 'string') {
            if (strict) throw badRequest(`manifest.permissions.network[${i}] must be a string`);
            continue;
          }
          const valid = validateNetworkPermissionEntry(item, `manifest.permissions.network[${i}]`, strict);
          if (valid && !network.includes(valid)) network.push(valid);
        }
      }
    }
    if (network.length > 0) pushScope('network:outbound');
    const filesystem: PluginFilesystemPermission =
      obj.filesystem === 'workspace' || obj.filesystem === 'profile' || obj.filesystem === 'read-daemon'
        ? obj.filesystem
        : scopes.includes('filesystem:read-daemon')
          ? 'read-daemon'
          : scopes.includes('filesystem:profile')
            ? 'profile'
            : scopes.includes('filesystem:workspace')
              ? 'workspace'
              : 'none';
    if (filesystem !== 'none') pushScope(`filesystem:${filesystem}`);
    const shell = obj.shell === true || scopes.includes('shell:exec');
    if (shell) pushScope('shell:exec');
    const rawState = obj.state ?? obj.storage;
    const stateWrite =
      rawState === true || rawState === 'write' || scopes.includes('state:write');
    const stateRead =
      stateWrite || rawState === 'read' || scopes.includes('state:read');
    if (stateRead) pushScope('state:read');
    if (stateWrite) pushScope('state:write');
    const rawSchedules = obj.schedules;
    const schedulesWrite =
      rawSchedules === true || rawSchedules === 'write' || scopes.includes('schedules:write');
    const schedulesRead =
      schedulesWrite || rawSchedules === 'read' || scopes.includes('schedules:read');
    if (schedulesRead) pushScope('schedules:read');
    if (schedulesWrite) pushScope('schedules:write');
    return {
      scopes,
      botWake,
      notifications,
      network,
      filesystem,
      shell,
      ...(stateRead ? { stateRead: true } : {}),
      ...(stateWrite ? { stateWrite: true } : {}),
      ...(schedulesRead ? { schedulesRead: true } : {}),
      ...(schedulesWrite ? { schedulesWrite: true } : {}),
      ...(hasExplicitNotifications || notifications ? { hasExplicitNotifications } : {}),
    };
  }

  if (strict) {
    throw badRequest('manifest.permissions must be an array or permissions object');
  }
  return empty;
}

export interface PluginManifest {
  id: string;
  apiVersion?: 1 | 2 | 3;
  name: I18nText;
  description: I18nText;
  version: string;
  author: string;
  category: PluginCategory;
  icon: string;
  permissions: string[];
  events?: string[];
  promptInstructions?: I18nText | string;
  chatCard?: PluginChatCardDef;
  proxy?: PluginProxyDef;
  deepLinks?: PluginDeepLinkDef[];
  connectors?: PluginConnectorDef[];
  memoryProvider?: PluginMemoryProviderDef;
  ui?: {
    themeTokens?: Record<string, string>;
    slots?: PluginSlotDef[];
    workbenchTabs?: PluginWorkbenchTabDef[];
    deepLinks?: PluginDeepLinkDef[];
    panelHtml?: string;
    entry?: string;
    title?: I18nText;
  };
  tools?: PluginToolDef[];
  actions?: PluginActionDef[];
  slashCommands?: PluginSlashCommandDef[];
  configSchema?: PluginConfigField[];
}

export function canPluginReadState(manifest?: PluginManifest | null): boolean {
  if (!manifest) return false;
  const perms = normalizePluginPermissions(manifest.permissions);
  return perms.stateRead === true || perms.stateWrite === true;
}

export function canPluginWriteState(manifest?: PluginManifest | null): boolean {
  if (!manifest) return false;
  const perms = normalizePluginPermissions(manifest.permissions);
  return perms.stateWrite === true;
}

export function canPluginReadSchedules(manifest?: PluginManifest | null): boolean {
  if (!manifest) return false;
  const perms = normalizePluginPermissions(manifest.permissions);
  return perms.schedulesRead === true || perms.schedulesWrite === true;
}

export function canPluginWriteSchedules(manifest?: PluginManifest | null): boolean {
  if (!manifest) return false;
  const perms = normalizePluginPermissions(manifest.permissions);
  return perms.schedulesWrite === true;
}

const VALID_STATE_OPS = new Set<PluginDeclarativeStateOp>([
  'state.get',
  'state.set',
  'state.delete',
  'state.list',
  'state.append',
  'state.remove_item',
]);

const VALID_SCHEDULE_OPS = new Set<PluginDeclarativeScheduleOp>([
  'schedule.create',
  'schedule.list',
  'schedule.update',
  'schedule.cancel',
]);

const VALID_HTTP_OPS = new Set<PluginDeclarativeHttpOp>(['http.request']);

const KNOWN_HTTP_HANDLER_FIELDS = new Set([
  'op',
  'connector',
  'method',
  'urlTemplate',
  'headers',
  'queryParams',
  'bodyTemplate',
  'authPlacement',
  'authHeaderName',
  'authPrefix',
  'resultsPath',
  'fields',
  'readOnlyHint',
]);

const READ_DECLARATIVE_OPS = new Set<string>(['state.get', 'state.list', 'schedule.list']);

function parseDeclarativeHandler(raw: unknown, label: string): PluginDeclarativeHandler {
  const hObj = asObject(raw, label);
  const opRaw = requireNonEmptyString(hObj.op, `${label}.op`, 40);
  if (VALID_HTTP_OPS.has(opRaw as PluginDeclarativeHttpOp)) {
    const unknownFields = Object.keys(hObj).filter((k) => !KNOWN_HTTP_HANDLER_FIELDS.has(k));
    if (unknownFields.length > 0) {
      console.warn(
        `[${label}] Ignoring unknown http.request handler field(s): ${unknownFields.join(', ')}`,
      );
    }
    let connector: string | undefined;
    if (hObj.connector !== undefined && hObj.connector !== null) {
      const cid = requireNonEmptyString(hObj.connector, `${label}.connector`, 64).toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(cid)) {
        throw badRequest(`${label}.connector invalid: ${cid}`);
      }
      connector = cid;
    }
    const core = validateHttpRequestFields(hObj, label);
    return {
      op: opRaw as PluginDeclarativeHttpOp,
      ...(connector !== undefined ? { connector } : {}),
      ...core,
    };
  }
  if (VALID_SCHEDULE_OPS.has(opRaw as PluginDeclarativeScheduleOp)) {
    const out: PluginDeclarativeScheduleHandler = { op: opRaw as PluginDeclarativeScheduleOp };
    for (const k of ['nameField', 'cronField', 'runAtField', 'dueAtField', 'timeZoneField', 'idField'] as const) {
      if (hObj[k] !== undefined) out[k] = requireNonEmptyString(hObj[k], `${label}.${k}`, 64);
    }
    if (hObj.payloadFields !== undefined) {
      if (!Array.isArray(hObj.payloadFields)) throw badRequest(`${label}.payloadFields must be an array`);
      out.payloadFields = hObj.payloadFields.map((f, idx) => requireNonEmptyString(f, `${label}.payloadFields[${idx}]`, 64));
    }
    if (typeof hObj.autoRegisterTrigger === 'boolean') {
      out.autoRegisterTrigger = hObj.autoRegisterTrigger;
    }
    return out;
  }
  if (!VALID_STATE_OPS.has(opRaw as PluginDeclarativeStateOp)) {
    throw badRequest(`${label}.op invalid: ${String(opRaw)}`);
  }
  const out: PluginDeclarativeStateHandler = { op: opRaw as PluginDeclarativeStateOp };
  if (hObj.key !== undefined) {
    out.key = requireNonEmptyString(hObj.key, `${label}.key`, 128);
  }
  if (hObj.scope !== undefined) {
    if (hObj.scope !== 'user' && hObj.scope !== 'agent') {
      throw badRequest(`${label}.scope must be "user" or "agent"`);
    }
    out.scope = hObj.scope;
  }
  if (hObj.prefix !== undefined) {
    if (typeof hObj.prefix !== 'string' || hObj.prefix.length > 128) {
      throw badRequest(`${label}.prefix must be a string (<= 128 chars)`);
    }
    out.prefix = hObj.prefix;
  }
  if (hObj.maxItems !== undefined) {
    if (typeof hObj.maxItems !== 'number' || !Number.isFinite(hObj.maxItems) || hObj.maxItems < 1 || hObj.maxItems > 500) {
      throw badRequest(`${label}.maxItems must be a number in 1..500`);
    }
    out.maxItems = Math.floor(hObj.maxItems);
  }
  return out;
}

function sanitizeUiEntryPath(raw: unknown, label: string): string {
  const rel = requireNonEmptyString(raw, label, 200).replace(/\\/g, '/').replace(/^\.\//, '');
  if (rel.startsWith('/') || rel.includes('..') || /[\x00-\x1f\x7f]/.test(rel)) {
    throw badRequest(`${label} must be a safe relative path`);
  }
  return rel;
}

export interface PluginActionResult {
  ok: boolean;
  code?: string;
  toast?: I18nText;
  insertText?: string;
  openPanelUrl?: string;
  openWorkbenchTab?: {
    tabId: string;
    pluginId?: string;
    machineId?: string;
    conversationId?: string;
    prompt?: string;
    handoffId?: string;
  };
  widget?: PluginWidgetPayload;
  data?: unknown;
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

export interface PluginRuntimeMountedPlugin {
  id: string;
  mountPrefix: string;
  hasUi: boolean;
  capabilities: {
    workbenchTabs: boolean;
    deepLinks: boolean;
    tools: boolean;
    slashCommands: boolean;
  };
}

export interface PluginRuntimePayload {
  ok: true;
  themeTokens: Record<string, string>;
  slots: Record<PluginSlotName, PluginRuntimeSlotItem[]>;
  workbenchTabs: Array<PluginWorkbenchTabDef & { pluginId: string; pluginName: I18nText }>;
  deepLinks: PluginRuntimeDeepLink[];
  slashCommands: Array<PluginSlashCommandDef & { pluginId: string; pluginName: I18nText }>;
  tools: Array<PluginToolDef & { pluginId: string }>;
  plugins: InstalledPluginRecord[];
  mountedPlugins: PluginRuntimeMountedPlugin[];
}

export interface UiTicketEntry {
  pluginId: string;
  userId: string;
  expiresAtMs: number;
}

/** Read-only host capabilities used by the remote plugin proxies and watchers. */
export interface RemotePluginHost {
  getInstalled(pluginId: string): InstalledPluginRecord | null;
  verifyUiTicketDetails(pluginId: string, ticket: string | null | undefined): UiTicketEntry | null;
}

export interface InstalledPluginRecord {
  id: string;
  name: string;
  nameI18n: I18nText;
  description: string;
  descriptionI18n: I18nText;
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
  manifest: PluginManifest | null;
  updatedAtMs: number;
  createdAtMs: number;
}

export interface MarketplacePluginItem {
  id: string;
  name: I18nText;
  description: I18nText;
  version: string;
  author: string;
  icon: string;
  category: string;
  builtin: boolean;
  installed: boolean;
  installedVersion?: string | null;
  updateAvailable?: boolean;
  overridingBuiltin?: boolean;
  canOverrideBuiltin?: boolean;
  enabled: boolean;
  experimental: boolean;
  permissions: string[];
  config: Record<string, unknown>;
  configSchema: PluginConfigField[];
  hasUi: boolean;
  tools: PluginToolDef[];
  slashCommands: PluginSlashCommandDef[];
  slots: PluginSlotDef[];
  themeTokens: Record<string, string>;
}

const RESERVED_KERNEL_TOOL_NAMES = new Set([
  'demo_calculator',
  'box_exec',
  'box_read_file',
  'box_read_files',
  'box_apply_edits',
  'box_write_file',
  'box_list_files',
  'box_mkdir',
  'box_screenshot',
  'box_gui_action',
  'box_request_takeover',
  'library_list',
  'generate_demo_image',
  'request_approval',
]);

const DANGEROUS_PANEL_TAGS =
  'script|style|iframe|object|embed|applet|base|meta|link|frame|frameset|template|noscript|noembed|noframes|xmp|plaintext|svg|math|foreignobject|animate|animatemotion|animatetransform|set|mpath|handler|listener|use';
const PAIRED_DANGEROUS_TAG_RE = new RegExp(
  `<(${DANGEROUS_PANEL_TAGS})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`,
  'gi',
);
const STRAY_DANGEROUS_TAG_RE = new RegExp(`<\\/?(${DANGEROUS_PANEL_TAGS})\\b[^>]*\\/?>`, 'gi');
const UNCLOSED_SCRIPT_OR_STYLE_RE = /<(script|style)\b[^>]*>[\s\S]*$/gi;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)[;,]/i;

function decodeBasicHtmlEntities(raw: string): string {
  return raw
    .replace(/&#(\d+);?/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n');
}

function isDangerousUri(rawVal: string): boolean {
  const decoded = decodeBasicHtmlEntities(rawVal);
  const compact = decoded.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  if (!compact) return false;
  if (compact.startsWith('javascript:') || compact.startsWith('vbscript:')) return true;
  if (compact.startsWith('data:')) {
    return !SAFE_DATA_IMAGE_RE.test(compact);
  }
  return false;
}

function isDangerousStyleValue(rawVal: string): boolean {
  const decoded = decodeBasicHtmlEntities(rawVal)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/\\/g, '');
  const compact = decoded.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  return (
    compact.includes('expression(') ||
    compact.includes('url(') ||
    compact.includes('@import') ||
    compact.includes('-moz-binding') ||
    compact.includes('behavior:') ||
    compact.includes('javascript:') ||
    compact.includes('vbscript:') ||
    compact.includes('data:')
  );
}

/**
 * Strip active script execution vectors and dangerous tags/attributes from plugin HTML panels.
 */
export function sanitizePanelHtml(rawHtml: string): string {
  let out = rawHtml.replace(/\u0000/g, '');
  // Fixed-point loop prevents nested tags like <scr<script>ipt> or comments from re-forming dangerous tags
  for (let i = 0; i < 8; i++) {
    const prev = out;
    out = out.replace(/<!--[\s\S]*?-->/g, '');
    out = out.replace(PAIRED_DANGEROUS_TAG_RE, '');
    out = out.replace(STRAY_DANGEROUS_TAG_RE, '');
    out = out.replace(UNCLOSED_SCRIPT_OR_STYLE_RE, '');
    if (out === prev) break;
  }

  // Sanitize attributes only inside HTML tags so plain body text is left untouched
  out = out.replace(
    /<([a-zA-Z][a-zA-Z0-9:-]*)((?:[\s/](?:[^>"'`]|"[^"]*"|'[^']*'|`[^`]*`)*)?)>/g,
    (_tag, tagName: string, rawAttrs: string) => {
      if (!rawAttrs) return `<${tagName}>`;
      let attrs = rawAttrs;
      // Strip inline event handlers (on*=...) including slash-separated ones like <img/onerror=...>
      attrs = attrs.replace(
        /(^|[\s/"'`])on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s/>]+)/gi,
        (_m, lead: string) => (lead === '"' || lead === "'" || lead === '`' ? `${lead} ` : ' '),
      );
      // Strip srcdoc attribute
      attrs = attrs.replace(
        /(^|[\s/"'`])srcdoc\s*=\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s/>]+)/gi,
        (_m, lead: string) => (lead === '"' || lead === "'" || lead === '`' ? `${lead} ` : ' '),
      );
      // Sanitize style attributes
      attrs = attrs.replace(
        /(^|[\s/])style\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s/>]+))/gi,
        (_m, sep: string, dq?: string, sq?: string, bq?: string, bare?: string) => {
          const val = (dq ?? sq ?? bq ?? bare ?? '').trim();
          if (isDangerousStyleValue(val)) return sep.startsWith('/') ? ' ' : sep;
          return `${sep}style="${val.replace(/"/g, '&quot;')}"`;
        },
      );
      // Neutralize javascript:/vbscript:/dangerous data: URIs in URL attributes
      attrs = attrs.replace(
        /(\b(?:href|src|xlink:href|action|formaction|poster|data|background)\s*=\s*)(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s/>]+))/gi,
        (_m, prefix: string, dq?: string, sq?: string, bq?: string, bare?: string) => {
          const val = (dq ?? sq ?? bq ?? bare ?? '').trim();
          if (isDangerousUri(val)) {
            return `${prefix}"#"`;
          }
          return `${prefix}"${val.replace(/"/g, '&quot;')}"`;
        },
      );
      // Sanitize srcset candidates
      attrs = attrs.replace(
        /(\bsrcset\s*=\s*)(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s/>]+))/gi,
        (_m, prefix: string, dq?: string, sq?: string, bq?: string, bare?: string) => {
          const val = (dq ?? sq ?? bq ?? bare ?? '').trim();
          const hasBadCandidate = val.split(',').some((part) => isDangerousUri(part.trim().split(/\s+/)[0] ?? ''));
          if (hasBadCandidate) return `${prefix}"#"`;
          return `${prefix}"${val.replace(/"/g, '&quot;')}"`;
        },
      );
      const cleanedAttrs = attrs.replace(/\s+/g, ' ').trimEnd();
      return cleanedAttrs ? `<${tagName}${cleanedAttrs.startsWith(' ') || cleanedAttrs.startsWith('/') ? cleanedAttrs : ` ${cleanedAttrs}`}>` : `<${tagName}>`;
    },
  );

  return out.trim();
}

function asObject(val: unknown, label: string): Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    throw badRequest(`${label} must be an object`);
  }
  return val as Record<string, unknown>;
}

function requireNonEmptyString(val: unknown, label: string, maxLen = 200): string {
  if (typeof val !== 'string') throw badRequest(`${label} must be a string`);
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw badRequest(`${label} must be a non-empty string (<= ${maxLen} chars)`);
  }
  return trimmed;
}

function parseI18nText(val: unknown, label: string, maxLen = 400): I18nText {
  if (typeof val === 'string') {
    const s = requireNonEmptyString(val, label, maxLen);
    return { zh: s, en: s };
  }
  const obj = asObject(val, label);
  const enRaw = typeof obj.en === 'string' ? obj.en.trim() : '';
  const zhRaw = typeof obj.zh === 'string' ? obj.zh.trim() : '';
  const en = enRaw || zhRaw;
  const zh = zhRaw || enRaw;
  if (!en || !zh) throw badRequest(`${label} must contain non-empty zh/en text`);
  if (en.length > maxLen || zh.length > maxLen) {
    throw badRequest(`${label} exceeds max length ${maxLen}`);
  }
  return { zh, en };
}

function validateWidgetPayload(raw: unknown, label: string): PluginWidgetPayload {
  const obj = asObject(raw, label);
  const type = String(obj.type ?? '') as PluginWidgetPayload['type'];
  if (!WIDGET_TYPES.has(type)) {
    throw badRequest(`${label}.type is invalid: ${type}`);
  }
  if (type === 'tabs' && Array.isArray(obj.tabs)) {
    for (let i = 0; i < obj.tabs.length; i += 1) {
      const tab = asObject(obj.tabs[i], `${label}.tabs[${i}]`);
      validateWidgetPayload(tab.body, `${label}.tabs[${i}].body`);
    }
  }
  return obj as unknown as PluginWidgetPayload;
}

/**
 * Validates and normalizes a plugin-scoped deep-link `pathPrefix` so a plugin can only
 * claim relative routes under its own namespace:
 * - `/plugins/<pluginId>` or `/plugins/<pluginId>/<sub...>`
 * - `/plugin-ui/<pluginId>` or `/plugin-ui/<pluginId>/<sub...>`
 * - `/local/plugins/<pluginId>/ui` or `/local/plugins/<pluginId>/ui/<sub...>`
 */
export function normalizePluginDeepLinkPrefix(rawPrefix: string, pluginId: string): string | null {
  if (typeof rawPrefix !== 'string' || typeof pluginId !== 'string') return null;
  const trimmed = rawPrefix.trim();
  const cleanId = pluginId.trim();
  if (!trimmed || !cleanId) return null;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  if (trimmed.includes('\\') || trimmed.includes('?') || trimmed.includes('#') || /[\s\u0000-\u001f]/.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/\/+$/, '');
  const segs = normalized.split('/').filter(Boolean);
  for (const s of segs) {
    let dec = s;
    try {
      dec = decodeURIComponent(s);
    } catch {
      return null;
    }
    if (dec === '..' || dec === '.' || dec.includes('\\') || dec.includes('/')) {
      return null;
    }
  }
  const allowedNamespaces = [
    `/plugins/${cleanId}`,
    `/plugin-ui/${cleanId}`,
    `/local/plugins/${cleanId}/ui`,
  ];
  const inNamespace = allowedNamespaces.some(
    (ns) => normalized === ns || normalized.startsWith(`${ns}/`),
  );
  return inNamespace ? normalized : null;
}

function parseDeepLinkDefs(rawList: unknown, pluginId: string, fieldName: string): PluginDeepLinkDef[] {
  if (!Array.isArray(rawList)) {
    throw badRequest(`${fieldName} must be an array`);
  }
  if (rawList.length > 16) {
    throw badRequest(`${fieldName} exceeds max 16 entries`);
  }
  const seen = new Set<string>();
  const out: PluginDeepLinkDef[] = [];
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const item = asObject(rawList[idx], `${fieldName}[${idx}]`);
    const rawPrefix = requireNonEmptyString(item.pathPrefix, `${fieldName}[${idx}].pathPrefix`, 200);
    const pathPrefix = normalizePluginDeepLinkPrefix(rawPrefix, pluginId);
    if (!pathPrefix) {
      throw badRequest(
        `${fieldName}[${idx}].pathPrefix must be scoped under /plugins/${pluginId}, /plugin-ui/${pluginId}, or /local/plugins/${pluginId}/ui`,
      );
    }
    if (seen.has(pathPrefix)) continue;
    seen.add(pathPrefix);
    const def: PluginDeepLinkDef = { pathPrefix };
    if (item.openMode !== undefined) {
      const mode = String(item.openMode);
      if (mode !== 'workbench' && mode !== 'panel') {
        throw badRequest(`${fieldName}[${idx}].openMode must be "workbench" or "panel"`);
      }
      def.openMode = mode;
    }
    if (item.workbenchTabId !== undefined) {
      def.workbenchTabId = requireNonEmptyString(item.workbenchTabId, `${fieldName}[${idx}].workbenchTabId`, 64);
    }
    if (item.title !== undefined) {
      def.title = parseI18nText(item.title, `${fieldName}[${idx}].title`, 120);
    }
    if (item.icon !== undefined) {
      def.icon = requireNonEmptyString(item.icon, `${fieldName}[${idx}].icon`, 40);
    }
    out.push(def);
  }
  return out;
}

/**
 * Validate and normalize a user- or marketplace-supplied PluginManifest, sanitizing panelHtml.
 */
export function validatePluginManifest(raw: unknown, opts: { allowBuiltinId?: boolean } = {}): PluginManifest {
  const obj = asObject(raw, 'manifest');
  const id = requireNonEmptyString(obj.id, 'manifest.id', 64);
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(id)) {
    throw badRequest('manifest.id must match /^[a-z0-9][a-z0-9_-]{1,63}$/');
  }
  if (!opts.allowBuiltinId && id === 'cua-driver') {
    throw badRequest('manifest.id "cua-driver" is reserved');
  }

  const name = parseI18nText(obj.name, 'manifest.name', 120);
  const description =
    obj.description !== undefined ? parseI18nText(obj.description, 'manifest.description', 500) : { zh: name.zh, en: name.en };
  const version = obj.version !== undefined ? requireNonEmptyString(obj.version, 'manifest.version', 32) : '1.0.0';
  const author = obj.author !== undefined ? requireNonEmptyString(obj.author, 'manifest.author', 80) : 'Custom Author';
  const category = String(obj.category ?? 'productivity') as PluginCategory;
  if (!PLUGIN_CATEGORIES.includes(category)) {
    throw badRequest(`manifest.category must be one of: ${PLUGIN_CATEGORIES.join(', ')}`);
  }
  const icon = obj.icon !== undefined ? requireNonEmptyString(obj.icon, 'manifest.icon', 40) : 'puzzle';

  const permissions = normalizePluginPermissions(obj.permissions, { strict: true }).scopes;

  let ui: PluginManifest['ui'];
  if (obj.ui !== undefined) {
    const uiObj = asObject(obj.ui, 'manifest.ui');
    ui = {};
    if (uiObj.themeTokens !== undefined) {
      const tokensObj = asObject(uiObj.themeTokens, 'manifest.ui.themeTokens');
      const themeTokens: Record<string, string> = {};
      for (const [k, v] of Object.entries(tokensObj)) {
        if (!/^(--[a-zA-Z0-9_-]+|[a-zA-Z][a-zA-Z0-9_-]*)$/.test(k)) {
          throw badRequest(`Invalid themeToken key: ${k}`);
        }
        themeTokens[k] = requireNonEmptyString(v, `manifest.ui.themeTokens.${k}`, 120);
      }
      ui.themeTokens = themeTokens;
    }
    if (uiObj.slots !== undefined) {
      if (!Array.isArray(uiObj.slots)) throw badRequest('manifest.ui.slots must be an array');
      ui.slots = uiObj.slots.map((rawSlot, idx) => {
        const sObj = asObject(rawSlot, `manifest.ui.slots[${idx}]`);
        const slotId = requireNonEmptyString(sObj.id, `manifest.ui.slots[${idx}].id`, 64);
        const slot = String(sObj.slot ?? '') as PluginSlotName;
        if (!PLUGIN_SLOTS.includes(slot)) {
          throw badRequest(`manifest.ui.slots[${idx}].slot invalid: ${slot}`);
        }
        const kind = String(sObj.kind ?? 'widget') as PluginSlotDef['kind'];
        if (kind !== 'widget' && kind !== 'button' && kind !== 'badge') {
          throw badRequest(`manifest.ui.slots[${idx}].kind invalid: ${kind}`);
        }
        const title = parseI18nText(sObj.title, `manifest.ui.slots[${idx}].title`, 120);
        const def: PluginSlotDef = { id: slotId, slot, title, kind };
        if (sObj.actionId !== undefined) {
          def.actionId = requireNonEmptyString(sObj.actionId, `manifest.ui.slots[${idx}].actionId`, 80);
        }
        if (sObj.icon !== undefined) {
          def.icon = requireNonEmptyString(sObj.icon, `manifest.ui.slots[${idx}].icon`, 40);
        }
        if (sObj.badgeText !== undefined) {
          def.badgeText = parseI18nText(sObj.badgeText, `manifest.ui.slots[${idx}].badgeText`, 60);
        }
        if (sObj.widget !== undefined) {
          def.widget = validateWidgetPayload(sObj.widget, `manifest.ui.slots[${idx}].widget`);
        }
        return def;
      });
    }
    if (uiObj.workbenchTabs !== undefined) {
      if (!Array.isArray(uiObj.workbenchTabs)) {
        throw badRequest('manifest.ui.workbenchTabs must be an array');
      }
      ui.workbenchTabs = uiObj.workbenchTabs.map((rawTab, idx) => {
        const tObj = asObject(rawTab, `manifest.ui.workbenchTabs[${idx}]`);
        const tabId = requireNonEmptyString(tObj.id, `manifest.ui.workbenchTabs[${idx}].id`, 64);
        const title = parseI18nText(tObj.title, `manifest.ui.workbenchTabs[${idx}].title`, 120);
        const renderMode = String(tObj.renderMode ?? 'iframe') as PluginWorkbenchTabDef['renderMode'];
        if (renderMode !== 'iframe' && renderMode !== 'native-component' && renderMode !== 'ports-grid') {
          throw badRequest(`manifest.ui.workbenchTabs[${idx}].renderMode invalid: ${renderMode}`);
        }
        const tab: PluginWorkbenchTabDef = { id: tabId, title, renderMode };
        if (tObj.icon !== undefined) tab.icon = requireNonEmptyString(tObj.icon, `manifest.ui.workbenchTabs[${idx}].icon`, 40);
        if (tObj.componentId !== undefined) tab.componentId = requireNonEmptyString(tObj.componentId, `manifest.ui.workbenchTabs[${idx}].componentId`, 80);
        if (tObj.entryUrl !== undefined) tab.entryUrl = requireNonEmptyString(tObj.entryUrl, `manifest.ui.workbenchTabs[${idx}].entryUrl`, 240);
        if (typeof tObj.keepAlive === 'boolean') tab.keepAlive = tObj.keepAlive;
        if (typeof tObj.order === 'number' && Number.isFinite(tObj.order)) tab.order = tObj.order;
        return tab;
      });
    }
    if (uiObj.panelHtml !== undefined) {
      if (typeof uiObj.panelHtml !== 'string') {
        throw badRequest('manifest.ui.panelHtml must be a string');
      }
      if (uiObj.panelHtml.length > 256 * 1024) {
        throw badRequest('manifest.ui.panelHtml exceeds 256 KB');
      }
      ui.panelHtml = sanitizePanelHtml(uiObj.panelHtml);
    }
    if (uiObj.deepLinks !== undefined) {
      ui.deepLinks = parseDeepLinkDefs(uiObj.deepLinks, id, 'manifest.ui.deepLinks');
    }
    if (uiObj.entry !== undefined) {
      ui.entry = sanitizeUiEntryPath(uiObj.entry, 'manifest.ui.entry');
    }
    if (uiObj.title !== undefined) {
      ui.title = parseI18nText(uiObj.title, 'manifest.ui.title', 120);
    }
  }

  let deepLinks: PluginDeepLinkDef[] | undefined;
  if (obj.deepLinks !== undefined) {
    deepLinks = parseDeepLinkDefs(obj.deepLinks, id, 'manifest.deepLinks');
  } else if (ui?.deepLinks?.length) {
    deepLinks = ui.deepLinks;
  }

  let tools: PluginToolDef[] | undefined;
  if (obj.tools !== undefined) {
    if (!Array.isArray(obj.tools)) throw badRequest('manifest.tools must be an array');
    tools = obj.tools.map((rawTool, idx) => {
      const tObj = asObject(rawTool, `manifest.tools[${idx}]`);
      const toolName = requireNonEmptyString(tObj.name, `manifest.tools[${idx}].name`, 64);
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(toolName)) {
        throw badRequest(`manifest.tools[${idx}].name must match ^[a-zA-Z0-9_-]{1,64}$`);
      }
      if (RESERVED_KERNEL_TOOL_NAMES.has(toolName) || toolName.startsWith('plg_cua_driver_')) {
        throw badRequest(`manifest.tools[${idx}].name "${toolName}" conflicts with reserved kernel tool`);
      }
      const desc = requireNonEmptyString(tObj.description, `manifest.tools[${idx}].description`, 400);
      const parameters =
        tObj.parameters !== undefined
          ? asObject(tObj.parameters, `manifest.tools[${idx}].parameters`)
          : tObj.inputSchema !== undefined
            ? asObject(tObj.inputSchema, `manifest.tools[${idx}].inputSchema`)
            : { type: 'object', properties: {} };
      let serializedParams: string | undefined;
      try {
        serializedParams = JSON.stringify(parameters);
      } catch {
        throw badRequest(`manifest.tools[${idx}].parameters must be JSON-serializable`);
      }
      if (!serializedParams || Buffer.byteLength(serializedParams, 'utf8') > MAX_HTTP_ACTION_PARAMETERS_BYTES) {
        throw badRequest(
          `manifest.tools[${idx}].parameters exceeds ${MAX_HTTP_ACTION_PARAMETERS_BYTES} byte limit`,
        );
      }
      if (tObj.readOnlyHint !== undefined && typeof tObj.readOnlyHint !== 'boolean') {
        throw badRequest(`manifest.tools[${idx}].readOnlyHint must be a boolean`);
      }
      const handler =
        tObj.handler !== undefined
          ? parseDeclarativeHandler(tObj.handler, `manifest.tools[${idx}].handler`)
          : undefined;
      const resolvedReadOnlyHint = handler
        ? handler.op === 'http.request'
          ? typeof tObj.readOnlyHint === 'boolean'
            ? tObj.readOnlyHint
            : typeof handler.readOnlyHint === 'boolean'
              ? handler.readOnlyHint
              : handler.method === 'GET'
          : READ_DECLARATIVE_OPS.has(handler.op)
            ? (typeof tObj.readOnlyHint === 'boolean' ? tObj.readOnlyHint : true)
            : false
        : tObj.readOnlyHint === false
          ? false
          : undefined;
      return {
        name: toolName,
        description: desc,
        parameters,
        ...(resolvedReadOnlyHint !== undefined ? { readOnlyHint: resolvedReadOnlyHint } : {}),
        ...(handler ? { handler } : {}),
      };
    });
  }

  let actions: PluginActionDef[] | undefined;
  if (obj.actions !== undefined) {
    if (!Array.isArray(obj.actions)) throw badRequest('manifest.actions must be an array');
    actions = obj.actions.map((rawAct, idx) => {
      const aObj = asObject(rawAct, `manifest.actions[${idx}]`);
      const actionId = requireNonEmptyString(aObj.id, `manifest.actions[${idx}].id`, 80);
      const out: PluginActionDef = { id: actionId };
      if (aObj.title !== undefined) {
        out.title = parseI18nText(aObj.title, `manifest.actions[${idx}].title`, 120);
      }
      if (aObj.handler !== undefined) {
        out.handler = parseDeclarativeHandler(aObj.handler, `manifest.actions[${idx}].handler`);
      }
      if (typeof aObj.openPanel === 'boolean') {
        out.openPanel = aObj.openPanel;
      }
      return out;
    });
  }

  let slashCommands: PluginSlashCommandDef[] | undefined;
  if (obj.slashCommands !== undefined) {
    if (!Array.isArray(obj.slashCommands)) throw badRequest('manifest.slashCommands must be an array');
    slashCommands = obj.slashCommands.map((rawCmd, idx) => {
      const cObj = asObject(rawCmd, `manifest.slashCommands[${idx}]`);
      let cmd = requireNonEmptyString(cObj.command, `manifest.slashCommands[${idx}].command`, 40);
      if (!cmd.startsWith('/')) cmd = `/${cmd}`;
      if (!/^\/[a-z0-9_-]{1,32}$/i.test(cmd)) {
        throw badRequest(`manifest.slashCommands[${idx}].command invalid: ${cmd}`);
      }
      const title = parseI18nText(cObj.title, `manifest.slashCommands[${idx}].title`, 80);
      const cmdDesc =
        cObj.description !== undefined
          ? parseI18nText(cObj.description, `manifest.slashCommands[${idx}].description`, 240)
          : title;
      const out: PluginSlashCommandDef = { command: cmd, title, description: cmdDesc };
      if (cObj.actionId !== undefined) {
        out.actionId = requireNonEmptyString(cObj.actionId, `manifest.slashCommands[${idx}].actionId`, 80);
      }
      if (typeof cObj.insertText === 'string') {
        out.insertText = cObj.insertText;
      }
      return out;
    });
  }

  const parseConfigFieldList = (rawList: unknown[], labelPrefix: string, defaultLabelFromKey = false): PluginConfigField[] =>
    rawList.map((rawField, idx) => {
      const fObj = asObject(rawField, `${labelPrefix}[${idx}]`);
      const key = requireNonEmptyString(fObj.key, `${labelPrefix}[${idx}].key`, 64);
      const label =
        fObj.label !== undefined
          ? parseI18nText(fObj.label, `${labelPrefix}[${idx}].label`, 120)
          : defaultLabelFromKey
            ? { zh: key, en: key }
            : parseI18nText(fObj.label, `${labelPrefix}[${idx}].label`, 120);
      const type = String(fObj.type ?? 'string') as PluginConfigField['type'];
      if (type !== 'string' && type !== 'url' && type !== 'number' && type !== 'boolean' && type !== 'select') {
        throw badRequest(`${labelPrefix}[${idx}].type invalid: ${type}`);
      }
      const field: PluginConfigField = { key, label, type };
      if (fObj.options !== undefined) {
        if (!Array.isArray(fObj.options)) throw badRequest(`${labelPrefix}[${idx}].options must be array`);
        field.options = fObj.options.map((o, oi) => requireNonEmptyString(o, `${labelPrefix}[${idx}].options[${oi}]`, 80));
      }
      if (fObj.defaultValue !== undefined) field.defaultValue = fObj.defaultValue;
      if (typeof fObj.placeholder === 'string') field.placeholder = fObj.placeholder.slice(0, 200);
      if (fObj.description !== undefined) {
        field.description = typeof fObj.description === 'string'
          ? fObj.description.slice(0, 400)
          : parseI18nText(fObj.description, `${labelPrefix}[${idx}].description`, 400);
      }
      return field;
    });

  let configSchema: PluginConfigField[] | undefined;
  if (obj.configSchema !== undefined) {
    if (!Array.isArray(obj.configSchema)) throw badRequest('manifest.configSchema must be an array');
    configSchema = parseConfigFieldList(obj.configSchema, 'manifest.configSchema');
  } else if (obj.settingsSchema !== undefined) {
    if (Array.isArray(obj.settingsSchema)) {
      configSchema = parseConfigFieldList(obj.settingsSchema, 'manifest.settingsSchema', true);
    } else if (obj.settingsSchema && typeof obj.settingsSchema === 'object') {
      const schemaObj = obj.settingsSchema as Record<string, unknown>;
      if (schemaObj.properties && typeof schemaObj.properties === 'object' && !Array.isArray(schemaObj.properties)) {
        const derived: PluginConfigField[] = [];
        for (const [rawKey, rawProp] of Object.entries(schemaObj.properties as Record<string, unknown>)) {
          const propKey = rawKey.trim();
          if (!propKey || propKey.length > 64 || DANGEROUS_SCHEMA_KEYS.has(propKey)) continue;
          if (!rawProp || typeof rawProp !== 'object' || Array.isArray(rawProp)) continue;
          const pObj = rawProp as Record<string, unknown>;
          const label =
            pObj.title !== undefined
              ? parseI18nText(pObj.title, `manifest.settingsSchema.properties.${propKey}.title`, 120)
              : { zh: propKey, en: propKey };
          const hasEnum = Array.isArray(pObj.enum) && pObj.enum.length > 0;
          const rawType = typeof pObj.type === 'string' ? pObj.type : 'string';
          const type: PluginConfigField['type'] = hasEnum
            ? 'select'
            : rawType === 'boolean' || rawType === 'number' || rawType === 'url'
              ? rawType
              : rawType === 'integer'
                ? 'number'
                : pObj.format === 'uri'
                  ? 'url'
                  : 'string';
          const field: PluginConfigField = { key: propKey, label, type };
          if (hasEnum) {
            field.options = (pObj.enum as unknown[])
              .map((o) => (typeof o === 'string' ? o.trim() : String(o)))
              .filter((o) => o.length > 0 && o.length <= 80);
          }
          if (pObj.default !== undefined) field.defaultValue = pObj.default;
          if (typeof pObj.placeholder === 'string') field.placeholder = pObj.placeholder.slice(0, 200);
          if (pObj.description !== undefined) {
            field.description = typeof pObj.description === 'string'
              ? pObj.description.slice(0, 400)
              : parseI18nText(pObj.description, `manifest.settingsSchema.properties.${propKey}.description`, 400);
          }
          derived.push(field);
        }
        configSchema = derived;
      }
    }
  }

  let apiVersion: 1 | 2 | 3 | undefined;
  if (obj.apiVersion !== undefined) {
    const n = Number(obj.apiVersion);
    if (n !== 1 && n !== 2 && n !== 3) throw badRequest('manifest.apiVersion must be 1, 2, or 3');
    apiVersion = n;
  }

  let events: string[] | undefined;
  if (Array.isArray(obj.events)) {
    const eventRe = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const rawEv of obj.events) {
      if (typeof rawEv !== 'string') continue;
      const clean = rawEv.trim();
      if (!eventRe.test(clean)) continue;
      const low = clean.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(clean);
      if (out.length >= 32) break;
    }
    if (out.length > 0) events = out;
  }

  let promptInstructions: I18nText | string | undefined;
  if (obj.promptInstructions !== undefined) {
    promptInstructions =
      typeof obj.promptInstructions === 'string'
        ? obj.promptInstructions.trim().slice(0, 4000)
        : parseI18nText(obj.promptInstructions, 'manifest.promptInstructions', 4000);
  }

  let chatCard: PluginChatCardDef | undefined;
  if (obj.chatCard && typeof obj.chatCard === 'object' && !Array.isArray(obj.chatCard)) {
    const cc = obj.chatCard as Record<string, unknown>;
    chatCard = {
      ...(typeof cc.urlPattern === 'string' ? { urlPattern: cc.urlPattern.trim().slice(0, 512) } : {}),
      ...(cc.title !== undefined ? { title: typeof cc.title === 'string' ? cc.title.slice(0, 120) : parseI18nText(cc.title, 'manifest.chatCard.title', 120) } : {}),
      ...(cc.badge !== undefined ? { badge: typeof cc.badge === 'string' ? cc.badge.slice(0, 64) : parseI18nText(cc.badge, 'manifest.chatCard.badge', 64) } : {}),
      ...(Array.isArray(cc.actions) ? { actions: cc.actions.slice(0, 8) } : {}),
    };
  }

  let proxy: PluginProxyDef | undefined;
  if (obj.proxy && typeof obj.proxy === 'object' && !Array.isArray(obj.proxy)) {
    const px = obj.proxy as Record<string, unknown>;
    proxy = {
      ...(typeof px.mount === 'string' ? { mount: px.mount.trim().slice(0, 128) } : {}),
      ...(typeof px.upstreamConfigKey === 'string' ? { upstreamConfigKey: px.upstreamConfigKey.trim().slice(0, 64) } : {}),
      ...(typeof px.defaultUpstream === 'string' ? { defaultUpstream: px.defaultUpstream.trim().slice(0, 256) } : {}),
      ...(typeof px.ws === 'boolean' ? { ws: px.ws } : {}),
    };
  }

  let connectors: PluginConnectorDef[] | undefined;
  if (obj.connectors !== undefined) {
    if (!Array.isArray(obj.connectors)) {
      throw badRequest('manifest.connectors must be an array');
    }
    const RESERVED_CONNECTOR_IDS = new Set([
      'mcp-filesystem',
      'mcp-git',
      'mcp-sqlite',
      'mcp-fetch',
      'cua-driver',
    ]);
    const validHttpUrl = (raw: string, label: string): string => {
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        throw badRequest(`${label} must be a valid URL`);
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw badRequest(`${label} must use http or https protocol`);
      }
      return parsed.toString();
    };
    const VALID_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
    connectors = obj.connectors.map((rawConn, idx) => {
      const cObj = asObject(rawConn, `manifest.connectors[${idx}]`);
      const cid = requireNonEmptyString(cObj.id, `manifest.connectors[${idx}].id`, 64).toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(cid)) {
        throw badRequest(`manifest.connectors[${idx}].id invalid: ${cid}`);
      }
      if (RESERVED_CONNECTOR_IDS.has(cid)) {
        throw badRequest(`manifest.connectors[${idx}].id "${cid}" is reserved`);
      }
      const cname = requireNonEmptyString(cObj.name, `manifest.connectors[${idx}].name`, 120);
      const endpointUrl =
        typeof cObj.endpointUrl === 'string' && cObj.endpointUrl.trim()
          ? validHttpUrl(cObj.endpointUrl.trim(), `manifest.connectors[${idx}].endpointUrl`)
          : undefined;
      const mcpEndpointUrl =
        typeof cObj.mcpEndpointUrl === 'string' && cObj.mcpEndpointUrl.trim()
          ? validHttpUrl(cObj.mcpEndpointUrl.trim(), `manifest.connectors[${idx}].mcpEndpointUrl`)
          : undefined;
      let oauth: PluginConnectorDef['oauth'] | undefined;
      if (cObj.oauth !== undefined) {
        const oObj = asObject(cObj.oauth, `manifest.connectors[${idx}].oauth`);
        const authUrl = validHttpUrl(
          requireNonEmptyString(oObj.authorizeUrl, `manifest.connectors[${idx}].oauth.authorizeUrl`, 512),
          `manifest.connectors[${idx}].oauth.authorizeUrl`,
        );
        const tokenUrl = validHttpUrl(
          requireNonEmptyString(oObj.tokenUrl, `manifest.connectors[${idx}].oauth.tokenUrl`, 512),
          `manifest.connectors[${idx}].oauth.tokenUrl`,
        );
        oauth = {
          authorizeUrl: authUrl,
          tokenUrl,
          ...(Array.isArray(oObj.scopes) ? { scopes: oObj.scopes.map(String) } : {}),
          ...(oObj.tokenEndpointAuthMethod === 'client_secret_post' ||
          oObj.tokenEndpointAuthMethod === 'client_secret_basic' ||
          oObj.tokenEndpointAuthMethod === 'none'
            ? { tokenEndpointAuthMethod: oObj.tokenEndpointAuthMethod }
            : {}),
          ...(oObj.extraAuthParams && typeof oObj.extraAuthParams === 'object' && !Array.isArray(oObj.extraAuthParams)
            ? { extraAuthParams: Object.fromEntries(Object.entries(oObj.extraAuthParams as Record<string, unknown>).map(([k, v]) => [k, String(v)])) }
            : {}),
          ...(typeof oObj.docsUrl === 'string' && oObj.docsUrl.trim()
            ? { docsUrl: validHttpUrl(oObj.docsUrl.trim(), `manifest.connectors[${idx}].oauth.docsUrl`) }
            : {}),
        };
      }
      let httpActions: Record<string, PluginConnectorHttpActionDef> | undefined;
      if (cObj.httpActions !== undefined) {
        httpActions = validateDeclarativeHttpActions(cObj.httpActions, {
          fieldPrefix: `manifest.connectors[${idx}].httpActions`,
        });
      }
      const defaultTools = Array.isArray(cObj.defaultTools)
        ? cObj.defaultTools.map((rawT, ti) => {
            const tObj = asObject(rawT, `manifest.connectors[${idx}].defaultTools[${ti}]`);
            const toolName = requireNonEmptyString(tObj.name, `manifest.connectors[${idx}].defaultTools[${ti}].name`, 80);
            const backedAction = httpActions?.[toolName];
            const readOnlyHint =
              backedAction !== undefined &&
              backedAction.method === 'GET' &&
              backedAction.readOnlyHint !== false &&
              tObj.readOnlyHint === true
                ? true
                : tObj.readOnlyHint === false
                  ? false
                  : undefined;
            return {
              name: toolName,
              description: typeof tObj.description === 'string' ? tObj.description.slice(0, 400) : '',
              ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
              inputSchema:
                tObj.inputSchema && typeof tObj.inputSchema === 'object' && !Array.isArray(tObj.inputSchema)
                  ? (tObj.inputSchema as Record<string, unknown>)
                  : { type: 'object', properties: {} },
            };
          })
        : undefined;
      return {
        id: cid,
        name: cname,
        ...(typeof cObj.description === 'string' ? { description: cObj.description.slice(0, 500) } : {}),
        ...(typeof cObj.category === 'string' ? { category: cObj.category.slice(0, 40) } : {}),
        ...(typeof cObj.transport === 'string' ? { transport: cObj.transport.slice(0, 40) } : {}),
        ...(typeof cObj.authType === 'string' ? { authType: cObj.authType as PluginConnectorDef['authType'] } : {}),
        ...(typeof cObj.connectionMode === 'string' ? { connectionMode: cObj.connectionMode as PluginConnectorDef['connectionMode'] } : {}),
        ...(endpointUrl ? { endpointUrl } : {}),
        ...(mcpEndpointUrl ? { mcpEndpointUrl } : {}),
        ...(typeof cObj.supportsDcr === 'boolean' ? { supportsDcr: cObj.supportsDcr } : {}),
        ...(typeof cObj.composioToolkit === 'string' ? { composioToolkit: cObj.composioToolkit.slice(0, 80) } : {}),
        ...(Array.isArray(cObj.scopes) ? { scopes: cObj.scopes.map(String) } : {}),
        ...(oauth ? { oauth } : {}),
        ...(Array.isArray(cObj.authFields) ? { authFields: cObj.authFields as PluginConnectorDef['authFields'] } : {}),
        ...(typeof cObj.tokenGuideUrl === 'string' && cObj.tokenGuideUrl.trim()
          ? { tokenGuideUrl: validHttpUrl(cObj.tokenGuideUrl.trim(), `manifest.connectors[${idx}].tokenGuideUrl`) }
          : {}),
        ...(defaultTools ? { defaultTools } : {}),
        ...(httpActions ? { httpActions } : {}),
        ...(Array.isArray(cObj.tags) ? { tags: cObj.tags.map(String).slice(0, 16) } : {}),
      } satisfies PluginConnectorDef;
    });
  }

  let memoryProvider: PluginMemoryProviderDef | undefined;
  if (obj.memoryProvider !== undefined) {
    const mpObj = asObject(obj.memoryProvider, 'manifest.memoryProvider');
    const endpointsObj = asObject(mpObj.endpoints, 'manifest.memoryProvider.endpoints');
    const VALID_MP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
    const parseEndpoint = (rawEp: unknown, epName: string): PluginMemoryProviderEndpointDef => {
      const eObj = asObject(rawEp, `manifest.memoryProvider.endpoints.${epName}`);
      const epPath = requireNonEmptyString(eObj.path, `manifest.memoryProvider.endpoints.${epName}.path`, 512);
      if (!epPath.startsWith('/') && !/^https?:\/\//i.test(epPath)) {
        throw badRequest(`manifest.memoryProvider.endpoints.${epName}.path must start with "/" or http(s)://`);
      }
      const method = eObj.method !== undefined ? String(eObj.method).toUpperCase() : undefined;
      if (method !== undefined && !VALID_MP_METHODS.has(method)) {
        throw badRequest(`manifest.memoryProvider.endpoints.${epName}.method invalid: ${method}`);
      }
      return {
        ...(method ? { method: method as PluginMemoryProviderEndpointDef['method'] } : {}),
        path: epPath,
        ...(eObj.bodyTemplate !== undefined ? { bodyTemplate: eObj.bodyTemplate } : {}),
        ...(eObj.queryParams && typeof eObj.queryParams === 'object' && !Array.isArray(eObj.queryParams)
          ? { queryParams: Object.fromEntries(Object.entries(eObj.queryParams as Record<string, unknown>).map(([k, v]) => [k, String(v).slice(0, 256)])) }
          : {}),
        ...(typeof eObj.resultsPath === 'string' ? { resultsPath: eObj.resultsPath.trim().slice(0, 128) } : {}),
        ...(typeof eObj.contentField === 'string' ? { contentField: eObj.contentField.trim().slice(0, 64) } : {}),
        ...(typeof eObj.idField === 'string' ? { idField: eObj.idField.trim().slice(0, 64) } : {}),
        ...(typeof eObj.scoreField === 'string' ? { scoreField: eObj.scoreField.trim().slice(0, 64) } : {}),
        ...(typeof eObj.categoryField === 'string' ? { categoryField: eObj.categoryField.trim().slice(0, 64) } : {}),
      };
    };
    const defaultBaseUrl =
      typeof mpObj.defaultBaseUrl === 'string' && mpObj.defaultBaseUrl.trim()
        ? (() => {
            const rawUrl = mpObj.defaultBaseUrl.trim();
            let parsed: URL;
            try {
              parsed = new URL(rawUrl);
            } catch {
              throw badRequest('manifest.memoryProvider.defaultBaseUrl must be a valid URL');
            }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
              throw badRequest('manifest.memoryProvider.defaultBaseUrl must use http or https');
            }
            return parsed.toString().replace(/\/+$/, '');
          })()
        : undefined;
    const authPlacement =
      mpObj.authPlacement === 'bearer' || mpObj.authPlacement === 'header' || mpObj.authPlacement === 'none'
        ? mpObj.authPlacement
        : 'bearer';
    const scopeSupport =
      mpObj.scopeSupport === 'both' || mpObj.scopeSupport === 'agent_only' || mpObj.scopeSupport === 'user_only'
        ? mpObj.scopeSupport
        : 'both';
    memoryProvider = {
      ...(mpObj.name !== undefined
        ? { name: typeof mpObj.name === 'string' ? mpObj.name.trim().slice(0, 120) : parseI18nText(mpObj.name, 'manifest.memoryProvider.name', 120) }
        : {}),
      ...(defaultBaseUrl ? { defaultBaseUrl } : {}),
      authPlacement,
      ...(typeof mpObj.authHeaderName === 'string' ? { authHeaderName: mpObj.authHeaderName.trim().slice(0, 64) } : {}),
      ...(typeof mpObj.authPrefix === 'string' ? { authPrefix: mpObj.authPrefix.slice(0, 32) } : {}),
      scopeSupport,
      ...(mpObj.headers && typeof mpObj.headers === 'object' && !Array.isArray(mpObj.headers)
        ? { headers: Object.fromEntries(Object.entries(mpObj.headers as Record<string, unknown>).map(([k, v]) => [k, String(v).slice(0, 256)])) }
        : {}),
      endpoints: {
        recall: parseEndpoint(endpointsObj.recall, 'recall'),
        ...(endpointsObj.health !== undefined ? { health: parseEndpoint(endpointsObj.health, 'health') } : {}),
        ...(endpointsObj.prefetch !== undefined ? { prefetch: parseEndpoint(endpointsObj.prefetch, 'prefetch') } : {}),
        ...(endpointsObj.retain !== undefined ? { retain: parseEndpoint(endpointsObj.retain, 'retain') } : {}),
        ...(endpointsObj.forget !== undefined ? { forget: parseEndpoint(endpointsObj.forget, 'forget') } : {}),
        ...(endpointsObj.syncTurn !== undefined ? { syncTurn: parseEndpoint(endpointsObj.syncTurn, 'syncTurn') } : {}),
      },
    };
  }

  // Backward compatibility: convert connectors[].httpActions into tools[].handler.op = 'http.request'
  if (connectors?.some((c) => c.httpActions && Object.keys(c.httpActions).length > 0)) {
    const existingToolNames = new Set((tools ?? []).map((t) => t.name));
    const convertedTools: PluginToolDef[] = [];
    for (const conn of connectors) {
      if (!conn.httpActions) continue;
      const entries = Object.entries(conn.httpActions);
      if (entries.length === 0) continue;
      console.warn(
        `[plugin-manifest:${id}] connectors[].httpActions on "${conn.id}" is deprecated; migrate to tools[].handler.op="http.request"`,
      );
      for (const [actionName, act] of entries) {
        if (existingToolNames.has(actionName)) continue;
        existingToolNames.add(actionName);
        convertedTools.push({
          name: actionName,
          description: act.description ?? actionName,
          parameters: act.parameters ?? { type: 'object', properties: {} },
          readOnlyHint: act.readOnlyHint ?? act.method === 'GET',
          handler: {
            op: 'http.request',
            connector: conn.id,
            method: act.method,
            urlTemplate: act.urlTemplate,
            ...(act.headers ? { headers: act.headers } : {}),
            ...(act.queryParams ? { queryParams: act.queryParams } : {}),
            ...(act.bodyTemplate !== undefined ? { bodyTemplate: act.bodyTemplate } : {}),
            ...(act.authPlacement ? { authPlacement: act.authPlacement } : {}),
            ...(act.authHeaderName ? { authHeaderName: act.authHeaderName } : {}),
            ...(act.authPrefix !== undefined ? { authPrefix: act.authPrefix } : {}),
            ...(act.resultsPath ? { resultsPath: act.resultsPath } : {}),
            ...(act.fields ? { fields: act.fields } : {}),
            ...(act.readOnlyHint !== undefined ? { readOnlyHint: act.readOnlyHint } : {}),
          },
        });
      }
    }
    if (convertedTools.length > 0) {
      tools = [...(tools ?? []), ...convertedTools];
    }
  }

  return {
    id,
    ...(apiVersion !== undefined ? { apiVersion } : {}),
    name,
    description,
    version,
    author,
    category,
    icon,
    permissions,
    ...(events ? { events } : {}),
    ...(promptInstructions ? { promptInstructions } : {}),
    ...(chatCard ? { chatCard } : {}),
    ...(proxy ? { proxy } : {}),
    ...(deepLinks ? { deepLinks } : {}),
    ...(connectors ? { connectors } : {}),
    ...(memoryProvider ? { memoryProvider } : {}),
    ...(ui ? { ui } : {}),
    ...(tools ? { tools } : {}),
    ...(actions ? { actions } : {}),
    ...(slashCommands ? { slashCommands } : {}),
    ...(configSchema ? { configSchema } : {}),
  };
}
