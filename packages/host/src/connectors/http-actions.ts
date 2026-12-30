import type { DeclarativeHttpActionDef } from './catalog/types.js';
import { badRequest } from '../util/http.js';

export const VALID_HTTP_ACTION_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const VALID_AUTH_PLACEMENTS = new Set(['bearer', 'header', 'query', 'none']);
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const LEADING_URL_OR_CONFIG_RE = /^(?:https?:\/\/|\{\{\s*config\.[a-zA-Z0-9_.-]+\s*\}\})/i;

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
    const method = String(aObj.method ?? 'GET').toUpperCase();
    if (!VALID_HTTP_ACTION_METHODS.has(method)) {
      throw badRequest(`${prefix}.${cleanName}.method invalid: ${method}`);
    }
    const urlTemplate = typeof aObj.urlTemplate === 'string' ? aObj.urlTemplate.trim() : '';
    if (!urlTemplate || urlTemplate.length > 1024 || !LEADING_URL_OR_CONFIG_RE.test(urlTemplate)) {
      throw badRequest(
        `${prefix}.${cleanName}.urlTemplate must start with http(s):// or {{config.<key>}}`,
      );
    }

    let resultsPath: string | undefined;
    if (aObj.resultsPath !== undefined && aObj.resultsPath !== null && aObj.resultsPath !== '') {
      if (typeof aObj.resultsPath !== 'string' || !isSafeDotPath(aObj.resultsPath)) {
        throw badRequest(`${prefix}.${cleanName}.resultsPath must be a valid dot-separated path (<= 128 chars)`);
      }
      resultsPath = aObj.resultsPath.trim();
    }

    let fields: string[] | undefined;
    if (aObj.fields !== undefined && aObj.fields !== null) {
      if (!Array.isArray(aObj.fields) || aObj.fields.length > 64) {
        throw badRequest(`${prefix}.${cleanName}.fields must be an array of at most 64 dot paths`);
      }
      const cleanedFields: string[] = [];
      for (const f of aObj.fields) {
        if (typeof f !== 'string' || !isSafeDotPath(f)) {
          throw badRequest(`${prefix}.${cleanName}.fields contains invalid path: ${String(f)}`);
        }
        cleanedFields.push(f.trim());
      }
      if (cleanedFields.length > 0) fields = cleanedFields;
    }

    let authPlacement: DeclarativeHttpActionDef['authPlacement'];
    if (aObj.authPlacement !== undefined) {
      if (typeof aObj.authPlacement !== 'string' || !VALID_AUTH_PLACEMENTS.has(aObj.authPlacement)) {
        throw badRequest(`${prefix}.${cleanName}.authPlacement invalid: ${String(aObj.authPlacement)}`);
      }
      authPlacement = aObj.authPlacement as DeclarativeHttpActionDef['authPlacement'];
    }

    const headers =
      aObj.headers && typeof aObj.headers === 'object' && !Array.isArray(aObj.headers)
        ? Object.fromEntries(Object.entries(aObj.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : undefined;
    const queryParams =
      aObj.queryParams && typeof aObj.queryParams === 'object' && !Array.isArray(aObj.queryParams)
        ? Object.fromEntries(Object.entries(aObj.queryParams as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : undefined;

    out[cleanName] = {
      method: method as DeclarativeHttpActionDef['method'],
      urlTemplate,
      ...(headers ? { headers } : {}),
      ...(queryParams ? { queryParams } : {}),
      ...(aObj.bodyTemplate !== undefined ? { bodyTemplate: aObj.bodyTemplate } : {}),
      ...(authPlacement ? { authPlacement } : {}),
      ...(typeof aObj.authHeaderName === 'string' && aObj.authHeaderName.trim()
        ? { authHeaderName: aObj.authHeaderName.trim() }
        : {}),
      ...(typeof aObj.authPrefix === 'string' ? { authPrefix: aObj.authPrefix } : {}),
      ...(resultsPath ? { resultsPath } : {}),
      ...(fields ? { fields } : {}),
    };
  }

  return out;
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
