import { createHash } from 'node:crypto';
import type { ConnectorToolDef } from '@rokbot/protocol';

export const MAX_TOOL_FUNCTION_NAME_LEN = 64;
export const VALID_TOOL_FUNCTION_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const HASH_LEN = 8;

function shortHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, HASH_LEN);
}

export function isValidToolFunctionName(value: unknown): value is string {
  return typeof value === 'string' && VALID_TOOL_FUNCTION_NAME_RE.test(value);
}

/**
 * Sanitize an external MCP/connector tool name so it always matches `^[a-zA-Z0-9_-]{1,64}$`.
 * Already-valid names (`<= 64` chars) are returned verbatim; any lossy normalization
 * (invalid chars replaced or overlong name truncated) includes a deterministic hash of
 * the exact raw name so distinct tools (e.g. `a.b` vs `a/b`, or pure-CJK names) never collide.
 */
export function sanitizeConnectorToolName(rawName: string): string {
  if (VALID_TOOL_FUNCTION_NAME_RE.test(rawName)) {
    return rawName;
  }
  const hash = shortHash(rawName);
  const cleaned = rawName
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  const maxPrefixLen = MAX_TOOL_FUNCTION_NAME_LEN - 1 - HASH_LEN;
  const prefix = cleaned.slice(0, maxPrefixLen).replace(/[_-]+$/g, '') || 'mcp';
  return `${prefix}_${hash}`;
}

/**
 * Build a connector-qualified function name `conn_<connectorId>__<tool>` guaranteed to
 * match `^[a-zA-Z0-9_-]{1,64}$`. Preserves the legacy `conn_${connectorId}__${rawToolName}`
 * format verbatim whenever it is already valid and `<= 64` characters.
 */
export function buildQualifiedConnectorToolName(connectorId: string, rawToolName: string): string {
  const rawQualified = `conn_${connectorId}__${rawToolName}`;
  if (VALID_TOOL_FUNCTION_NAME_RE.test(rawQualified)) {
    return rawQualified;
  }
  const hash = shortHash(`${connectorId}\0${rawToolName}`);
  const safeConn = connectorId
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '') || 'conn';
  const safeTool = rawToolName
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '') || 'mcp';
  // Budget: "conn_" (5) + connPart + "__" (2) + toolPart + "_" (1) + hash (8) <= 64 => connPart + toolPart <= 48
  const bodyBudget = MAX_TOOL_FUNCTION_NAME_LEN - 5 - 2 - 1 - HASH_LEN;
  const reservedForTool = Math.min(safeTool.length, 24);
  const connBudget = Math.max(8, bodyBudget - reservedForTool);
  const connPart = safeConn.slice(0, connBudget).replace(/[_-]+$/g, '') || 'c';
  const toolBudget = Math.max(1, bodyBudget - connPart.length);
  const toolPart = safeTool.slice(0, toolBudget).replace(/[_-]+$/g, '') || 't';
  return `conn_${connPart}__${toolPart}_${hash}`;
}

function disambiguationCandidate(safeBase: string, seed: string, attempt: number): string {
  const hash = shortHash(attempt === 0 ? seed : `${seed}\0${attempt}`);
  const maxPrefixLen = MAX_TOOL_FUNCTION_NAME_LEN - 1 - HASH_LEN;
  const prefix = safeBase.slice(0, maxPrefixLen).replace(/[_-]+$/g, '') || 'mcp';
  return `${prefix}_${hash}`;
}

/**
 * Guarantee uniqueness against `seen` without exceeding 64 chars or violating `^[a-zA-Z0-9_-]+$`.
 */
export function disambiguateToolName(baseName: string, seed: string, seen: ReadonlySet<string>): string {
  const safeBase = isValidToolFunctionName(baseName) ? baseName : sanitizeConnectorToolName(baseName);
  if (!seen.has(safeBase)) {
    return safeBase;
  }
  for (let attempt = 0; ; attempt++) {
    const candidate = disambiguationCandidate(safeBase, seed, attempt);
    if (!seen.has(candidate)) {
      return candidate;
    }
  }
}

/** Check whether `candidate` could have been produced by `disambiguateToolName(baseName, seed, ...)`. */
export function matchesDisambiguatedToolName(
  candidate: string,
  baseName: string,
  seed: string,
  maxAttempts = 4,
): boolean {
  if (!isValidToolFunctionName(candidate)) return false;
  const safeBase = isValidToolFunctionName(baseName) ? baseName : sanitizeConnectorToolName(baseName);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (disambiguationCandidate(safeBase, seed, attempt) === candidate) {
      return true;
    }
  }
  return false;
}

/**
 * Normalize persisted/loaded connector tools:
 * - Drops invalid/empty tool definitions and deduplicates identical raw `name` entries.
 * - Preserves the original MCP `name` so `tools/call`, `disabledTools`, and UI labels work.
 * - Attaches a deterministic, unique `exposedName` (`^[a-zA-Z0-9_-]{1,64}$`) whenever
 *   the raw name is invalid/overlong or collides after sanitization.
 */
export function normalizeConnectorTools(
  tools: readonly ConnectorToolDef[],
  connectorId?: string,
): ConnectorToolDef[] {
  const out: ConnectorToolDef[] = [];
  const seenRaw = new Set<string>();
  const seenExposed = new Set<string>();
  for (const rawTool of tools) {
    if (!rawTool || typeof rawTool !== 'object') continue;
    if (typeof rawTool.name !== 'string' || rawTool.name.trim().length === 0) continue;
    if (seenRaw.has(rawTool.name)) continue;
    seenRaw.add(rawTool.name);

    const seed = connectorId ? `${connectorId}\0${rawTool.name}` : rawTool.name;
    const baseExposed = sanitizeConnectorToolName(rawTool.name);
    const exposedName = disambiguateToolName(baseExposed, seed, seenExposed);
    seenExposed.add(exposedName);

    const next: ConnectorToolDef = { ...rawTool };
    if (exposedName !== rawTool.name) {
      next.exposedName = exposedName;
    } else {
      delete next.exposedName;
    }
    out.push(next);
  }
  return out;
}
