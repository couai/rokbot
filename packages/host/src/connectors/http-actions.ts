import type { ConnectorToolDef } from '@rokbot/protocol';
import type { DeclarativeHttpActionDef } from './catalog/types.js';
import { badRequest } from '../util/http.js';

export const VALID_HTTP_ACTION_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
export const VALID_AUTH_PLACEMENTS = new Set(['bearer', 'header', 'query', 'none']);
export const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
export const LEADING_URL_OR_CONFIG_RE = /^(?:https?:\/\/|\{\{\s*config\.[a-zA-Z0-9_.-]+\s*\}\})/i;
const TEMPLATE_PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

function validateUrlTemplateStructure(urlTemplate: string, errorLabel: string): void {
  if (!urlTemplate || urlTemplate.length > 1024 || !LEADING_URL_OR_CONFIG_RE.test(urlTemplate)) {
    throw badRequest(`${errorLabel} must start with http(s):// or {{config.<key>}}`);
  }
  const configMatch = /^\{\{\s*config\.([a-zA-Z0-9_.-]+)\s*\}\}(.*)$/s.exec(urlTemplate);
  if (configMatch) {
    const rest = configMatch[2] ?? '';
    if (!rest) return;
    const placeholders = [...rest.matchAll(TEMPLATE_PLACEHOLDER_RE)];
    const hasArgPlaceholder = placeholders.some((m) => !(m[1] ?? '').startsWith('config.'));
    if (hasArgPlaceholder && !rest.startsWith('/')) {
      throw badRequest(
        `${errorLabel} must include a literal "/" after {{config.<key>}} before any {{args.*}} placeholder`,
      );
    }
    if (!rest.startsWith('/') && !rest.startsWith('?') && !rest.startsWith('#')) {
      throw badRequest(
        `${errorLabel} must separate {{config.<key>}} from suffixes with "/" or "?"`,
      );
    }
    return;
  }

  const schemeEnd = urlTemplate.indexOf('://') + 3;
  const afterScheme = urlTemplate.slice(schemeEnd);
  const sepMatch = /[/?#]/.exec(afterScheme);
  const authority = sepMatch ? afterScheme.slice(0, sepMatch.index) : afterScheme;
  if (!authority || authority.includes('\\') || authority.includes('{{') || authority.includes('}}')) {
    throw badRequest(
      `${errorLabel} must not contain template placeholders before the path/query separator`,
    );
  }
  let parsedPrefix: URL;
  try {
    parsedPrefix = new URL(urlTemplate.slice(0, schemeEnd + authority.length));
  } catch {
    throw badRequest(`${errorLabel} has an invalid URL authority prefix`);
  }
  if (
    (parsedPrefix.protocol !== 'http:' && parsedPrefix.protocol !== 'https:') ||
    parsedPrefix.username ||
    parsedPrefix.password
  ) {
    throw badRequest(`${errorLabel} must be a valid http(s) URL without embedded credentials`);
  }
}
export const MAX_HTTP_ACTION_DESCRIPTION_LEN = 1000;
export const MAX_HTTP_ACTION_PARAMETERS_BYTES = 32 * 1024;
const TEMPLATE_EXPR_RE = /\{\{([^}]*)\}\}/g;
const TEMPLATE_KEY_RE = /^[a-zA-Z0-9_.-]+$/;
const CONTROL_CHAR_OR_CRLF_RE = /[\x00-\x1f\x7f]/;

export function validateHttpTemplatePlaceholders(value: unknown, label: string, depth = 0): void {
  if (depth > 20 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    TEMPLATE_EXPR_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TEMPLATE_EXPR_RE.exec(value)) !== null) {
      const inner = (match[1] ?? '').trim();
      if (!inner) {
        throw badRequest(`${label} contains empty template placeholder {{}}`);
      }
      if (!TEMPLATE_KEY_RE.test(inner)) {
        throw badRequest(`${label} contains invalid template reference "{{${inner}}}"`);
      }
      const parts = inner.split('.');
      if (parts.some((p) => !p || FORBIDDEN_PATH_SEGMENTS.has(p))) {
        throw badRequest(`${label} contains unsafe template reference "{{${inner}}}"`);
      }
      if (parts.length > 1 && parts[0] !== 'args' && parts[0] !== 'config') {
        throw badRequest(
          `${label} template reference "{{${inner}}}" must use args.<name> or config.<key>`,
        );
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      validateHttpTemplatePlaceholders(value[i], `${label}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_PATH_SEGMENTS.has(k)) {
        throw badRequest(`${label} contains forbidden key "${k}"`);
      }
      validateHttpTemplatePlaceholders(v, `${label}.${k}`, depth + 1);
    }
  }
}

export function validateHeaderOrQueryMap(
  raw: unknown,
  label: string,
  opts?: { rejectCrlf?: boolean },
): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest(`${label} must be a JSON object`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = k.trim();
    if (!cleanKey || cleanKey.length > 128 || FORBIDDEN_PATH_SEGMENTS.has(cleanKey)) {
      throw badRequest(`${label} contains invalid key "${k}"`);
    }
    if (opts?.rejectCrlf && CONTROL_CHAR_OR_CRLF_RE.test(cleanKey)) {
      throw badRequest(`${label} key "${cleanKey}" contains control characters`);
    }
    const valStr = typeof v === 'string' ? v : String(v);
    if (valStr.length > 2048) {
      throw badRequest(`${label}.${cleanKey} exceeds 2048 character limit`);
    }
    if (opts?.rejectCrlf && CONTROL_CHAR_OR_CRLF_RE.test(valStr)) {
      throw badRequest(`${label}.${cleanKey} contains control characters`);
    }
    validateHttpTemplatePlaceholders(valStr, `${label}.${cleanKey}`);
    out[cleanKey] = valStr;
  }
  return out;
}
const KNOWN_HTTP_ACTION_FIELDS = new Set([
  'method',
  'urlTemplate',
  'description',
  'parameters',
  'readOnlyHint',
  'headers',
  'queryParams',
  'bodyTemplate',
  'authPlacement',
  'authHeaderName',
  'authPrefix',
  'resultsPath',
  'fields',
]);

export function isSafeDotPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return false;
  const parts = trimmed.split('.');
  for (const part of parts) {
    if (!part || FORBIDDEN_PATH_SEGMENTS.has(part)) return false;
    if (!/^[a-zA-Z0-9_$-]+$/.test(part)) return false;
  }
  return true;
}

export const MAX_HTTP_ACTION_BODY_BYTES = 64 * 1024;

export interface ValidatedHttpRequestFields {
  method: DeclarativeHttpActionDef['method'];
  urlTemplate: string;
  readOnlyHint?: boolean;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  bodyTemplate?: unknown;
  authPlacement?: DeclarativeHttpActionDef['authPlacement'];
  authHeaderName?: string;
  authPrefix?: string;
  resultsPath?: string;
  fields?: string[];
}

export function validateHttpRequestFields(
  aObj: Record<string, unknown>,
  label: string,
): ValidatedHttpRequestFields {
  if (aObj.method !== undefined && typeof aObj.method !== 'string') {
    throw badRequest(`${label}.method invalid: ${String(aObj.method)}`);
  }
  const method = String(aObj.method ?? 'GET').toUpperCase();
  if (!VALID_HTTP_ACTION_METHODS.has(method)) {
    throw badRequest(`${label}.method invalid: ${method}`);
  }
  const urlTemplate = typeof aObj.urlTemplate === 'string' ? aObj.urlTemplate.trim() : '';
  validateUrlTemplateStructure(urlTemplate, `${label}.urlTemplate`);
  validateHttpTemplatePlaceholders(urlTemplate, `${label}.urlTemplate`);

  let readOnlyHint: boolean | undefined;
  if (aObj.readOnlyHint !== undefined) {
    if (typeof aObj.readOnlyHint !== 'boolean') {
      throw badRequest(`${label}.readOnlyHint must be a boolean`);
    }
    if (aObj.readOnlyHint === true && method !== 'GET') {
      throw badRequest(`${label}.readOnlyHint=true is only allowed for GET actions`);
    }
    readOnlyHint = aObj.readOnlyHint;
  }

  let resultsPath: string | undefined;
  if (aObj.resultsPath !== undefined && aObj.resultsPath !== null && aObj.resultsPath !== '') {
    if (typeof aObj.resultsPath !== 'string' || !isSafeDotPath(aObj.resultsPath)) {
      throw badRequest(`${label}.resultsPath must be a valid dot-separated path (<= 128 chars)`);
    }
    resultsPath = aObj.resultsPath.trim();
  }

  let fields: string[] | undefined;
  if (aObj.fields !== undefined && aObj.fields !== null) {
    if (!Array.isArray(aObj.fields) || aObj.fields.length > 64) {
      throw badRequest(`${label}.fields must be an array of at most 64 dot paths`);
    }
    const cleanedFields: string[] = [];
    for (const f of aObj.fields) {
      if (typeof f !== 'string' || !isSafeDotPath(f)) {
        throw badRequest(`${label}.fields contains invalid path: ${String(f)}`);
      }
      cleanedFields.push(f.trim());
    }
    if (cleanedFields.length > 0) fields = cleanedFields;
  }

  let authPlacement: DeclarativeHttpActionDef['authPlacement'];
  if (aObj.authPlacement !== undefined) {
    if (typeof aObj.authPlacement !== 'string' || !VALID_AUTH_PLACEMENTS.has(aObj.authPlacement)) {
      throw badRequest(`${label}.authPlacement invalid: ${String(aObj.authPlacement)}`);
    }
    authPlacement = aObj.authPlacement as DeclarativeHttpActionDef['authPlacement'];
  }

  let authHeaderName: string | undefined;
  if (aObj.authHeaderName !== undefined && aObj.authHeaderName !== null) {
    if (typeof aObj.authHeaderName !== 'string') {
      throw badRequest(`${label}.authHeaderName must be a string`);
    }
    const trimmedHeader = aObj.authHeaderName.trim();
    if (trimmedHeader) {
      if (trimmedHeader.length > 128 || CONTROL_CHAR_OR_CRLF_RE.test(trimmedHeader)) {
        throw badRequest(`${label}.authHeaderName invalid`);
      }
      authHeaderName = trimmedHeader;
    }
  }

  let authPrefix: string | undefined;
  if (aObj.authPrefix !== undefined && aObj.authPrefix !== null) {
    if (typeof aObj.authPrefix !== 'string' || aObj.authPrefix.length > 64 || CONTROL_CHAR_OR_CRLF_RE.test(aObj.authPrefix)) {
      throw badRequest(`${label}.authPrefix must be a safe string (<= 64 chars)`);
    }
    authPrefix = aObj.authPrefix;
  }

  const headers = validateHeaderOrQueryMap(aObj.headers, `${label}.headers`, { rejectCrlf: true });
  const queryParams = validateHeaderOrQueryMap(aObj.queryParams, `${label}.queryParams`);

  let bodyTemplate: unknown;
  if (aObj.bodyTemplate !== undefined) {
    let serializedBody: string | undefined;
    try {
      serializedBody = JSON.stringify(aObj.bodyTemplate);
    } catch {
      throw badRequest(`${label}.bodyTemplate must be JSON-serializable`);
    }
    if (serializedBody && Buffer.byteLength(serializedBody, 'utf8') > MAX_HTTP_ACTION_BODY_BYTES) {
      throw badRequest(`${label}.bodyTemplate exceeds ${MAX_HTTP_ACTION_BODY_BYTES} byte limit`);
    }
    validateHttpTemplatePlaceholders(aObj.bodyTemplate, `${label}.bodyTemplate`);
    bodyTemplate = aObj.bodyTemplate;
  }

  return {
    method: method as DeclarativeHttpActionDef['method'],
    urlTemplate,
    ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
    ...(headers ? { headers } : {}),
    ...(queryParams ? { queryParams } : {}),
    ...(bodyTemplate !== undefined ? { bodyTemplate } : {}),
    ...(authPlacement ? { authPlacement } : {}),
    ...(authHeaderName !== undefined ? { authHeaderName } : {}),
    ...(authPrefix !== undefined ? { authPrefix } : {}),
    ...(resultsPath ? { resultsPath } : {}),
    ...(fields ? { fields } : {}),
  };
}

export function validateDeclarativeHttpActions(
  raw: unknown,
  opts?: { fieldPrefix?: string; maxActions?: number },
): Record<string, DeclarativeHttpActionDef> {
  const prefix = opts?.fieldPrefix ?? 'httpActions';
  const maxActions = opts?.maxActions ?? 64;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest(`${prefix} must be a JSON object`);
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > maxActions) {
    throw badRequest(`${prefix} supports at most ${maxActions} actions`);
  }

  const out: Record<string, DeclarativeHttpActionDef> = {};
  for (const [actName, rawAct] of entries) {
    const cleanName = actName.trim();
    if (!cleanName || cleanName.length > 80 || FORBIDDEN_PATH_SEGMENTS.has(cleanName)) {
      throw badRequest(`Invalid ${prefix} action name: ${actName}`);
    }
    if (!rawAct || typeof rawAct !== 'object' || Array.isArray(rawAct)) {
      throw badRequest(`${prefix}.${cleanName} must be an object`);
    }
    const aObj = rawAct as Record<string, unknown>;
    const fieldPrefix = `${prefix}.${cleanName}`;
    const unknownFields = Object.keys(aObj).filter((k) => !KNOWN_HTTP_ACTION_FIELDS.has(k));
    if (unknownFields.length > 0) {
      console.warn(
        `[${fieldPrefix}] Ignoring unknown httpAction field(s): ${unknownFields.join(', ')}`,
      );
    }

    const core = validateHttpRequestFields(aObj, fieldPrefix);

    let description: string | undefined;
    if (aObj.description !== undefined && aObj.description !== null) {
      if (typeof aObj.description !== 'string') {
        throw badRequest(`${fieldPrefix}.description must be a string`);
      }
      const trimmedDesc = aObj.description.trim();
      if (trimmedDesc.length > MAX_HTTP_ACTION_DESCRIPTION_LEN) {
        throw badRequest(
          `${fieldPrefix}.description must be at most ${MAX_HTTP_ACTION_DESCRIPTION_LEN} characters`,
        );
      }
      if (trimmedDesc.length > 0) {
        description = trimmedDesc;
      }
    }

    let parameters: Record<string, unknown> | undefined;
    if (aObj.parameters !== undefined && aObj.parameters !== null) {
      if (typeof aObj.parameters !== 'object' || Array.isArray(aObj.parameters)) {
        throw badRequest(`${fieldPrefix}.parameters must be a JSON Schema object`);
      }
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(aObj.parameters);
      } catch {
        throw badRequest(`${fieldPrefix}.parameters must be JSON-serializable`);
      }
      if (!serialized || Buffer.byteLength(serialized, 'utf8') > MAX_HTTP_ACTION_PARAMETERS_BYTES) {
        throw badRequest(
          `${fieldPrefix}.parameters exceeds ${MAX_HTTP_ACTION_PARAMETERS_BYTES} byte limit`,
        );
      }
      parameters = aObj.parameters as Record<string, unknown>;
    }

    out[cleanName] = {
      ...core,
      ...(description !== undefined ? { description } : {}),
      ...(parameters !== undefined ? { parameters } : {}),
    };
  }

  return out;
}

export function synthesizeHttpActionTools(
  connectorId: string,
  actions: Record<string, DeclarativeHttpActionDef>,
): ConnectorToolDef[] {
  return Object.entries(actions).map(([toolName, act]) => ({
    name: toolName,
    connectorId,
    description: act.description ?? `Declarative ${act.method} HTTP action`,
    readOnlyHint: act.method === 'GET' ? (act.readOnlyHint ?? true) : false,
    enabled: true,
    inputSchema: act.parameters ?? { type: 'object', properties: {} },
  }));
}

export function getBySafeDotPath(obj: unknown, dotPath?: string): unknown {
  if (!dotPath) return obj;
  let cur: unknown = obj;
  for (const part of dotPath.split('.')) {
    if (!part || FORBIDDEN_PATH_SEGMENTS.has(part)) return undefined;
    if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function setBySafeDotPath(target: Record<string, unknown>, dotPath: string, value: unknown): void {
  const parts = dotPath.split('.').filter(Boolean);
  if (parts.length === 0) return;
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i]!;
    if (FORBIDDEN_PATH_SEGMENTS.has(part)) return;
    const existing = Object.prototype.hasOwnProperty.call(cur, part) ? cur[part] : undefined;
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      cur[part] = {};
    }
    cur = cur[part] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1]!;
  if (FORBIDDEN_PATH_SEGMENTS.has(leaf)) return;
  cur[leaf] = value;
}

export function projectObjectFields(obj: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const val = getBySafeDotPath(obj, field);
    if (val !== undefined) {
      setBySafeDotPath(out, field, val);
    }
  }
  return out;
}

export function applyHttpActionProjection(data: unknown, action: Pick<DeclarativeHttpActionDef, 'resultsPath' | 'fields'>): unknown {
  let result = data;
  if (action.resultsPath) {
    const extracted = getBySafeDotPath(result, action.resultsPath);
    if (extracted !== undefined) {
      result = extracted;
    }
  }
  if (action.fields && action.fields.length > 0) {
    if (Array.isArray(result)) {
      result = result.map((item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? projectObjectFields(item as Record<string, unknown>, action.fields!)
          : item,
      );
    } else if (result && typeof result === 'object') {
      result = projectObjectFields(result as Record<string, unknown>, action.fields);
    }
  }
  return result;
}
