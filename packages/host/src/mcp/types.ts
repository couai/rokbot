import type { AgentRecord, HostDatabase, UserRow } from '../storage/db.js';
import { HttpError } from '../util/http.js';

export type McpScope =
  | 'read'
  | 'handoff'
  | 'memory'
  | 'library'
  | 'notify'
  | 'write'
  | 'invoke'
  | 'tasks'
  | 'admin';

export const ALL_MCP_SCOPES: readonly McpScope[] = [
  'read',
  'handoff',
  'memory',
  'library',
  'notify',
  'write',
  'invoke',
  'tasks',
  'admin',
] as const;

export const DEFAULT_MCP_SCOPES: readonly McpScope[] = [
  'read',
  'handoff',
  'memory',
  'library',
  'notify',
  'write',
  'tasks',
] as const;

export interface McpAuthContext {
  user: UserRow;
  tokenId: string | null;
  tokenName: string;
  clientKind: string;
  scopes: Set<McpScope>;
  allowedAgentIds: Set<string> | null;
  via: 'mcp-token' | 'device-token';
}

export interface McpToolContentBlock {
  type: 'text' | 'image';
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface McpToolResult {
  content: McpToolContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpToolDefinition {
  name: string;
  title?: string;
  description: string;
  requiredScope?: McpScope;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  handler: (
    args: Record<string, unknown>,
    auth: McpAuthContext,
    meta: { signal?: AbortSignal },
  ) => Promise<McpToolResult>;
}

export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text: string;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  requiredScope?: McpScope;
  read: (auth: McpAuthContext) => Promise<McpResourceContent>;
}

export interface McpResourceTemplateDefinition {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
  requiredScope?: McpScope;
  match: (uri: string) => Record<string, string> | null;
  read: (uri: string, params: Record<string, string>, auth: McpAuthContext) => Promise<McpResourceContent>;
}

export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpPromptMessage {
  role: 'user' | 'assistant';
  content: { type: 'text'; text: string };
}

export interface McpPromptDefinition {
  name: string;
  description?: string;
  arguments?: McpPromptArgument[];
  requiredScope?: McpScope;
  get: (
    args: Record<string, string>,
    auth: McpAuthContext,
  ) => Promise<{ description?: string; messages: McpPromptMessage[] }>;
}

export interface McpModule {
  id: string;
  version: string;
  description: string;
  tools?: McpToolDefinition[];
  resources?: McpResourceDefinition[];
  resourceTemplates?: McpResourceTemplateDefinition[];
  prompts?: McpPromptDefinition[];
}

export interface McpTokenRecord {
  id: string;
  userId: string;
  name: string;
  clientKind: string;
  tokenPrefix: string;
  scopes: McpScope[];
  allowedAgentIds: string[] | null;
  lastUsedAtMs: number | null;
  expiresAtMs: number | null;
  revokedAtMs: number | null;
  createdAtMs: number;
}

export interface McpHandoffAttachment {
  id?: string;
  fileName: string;
  path: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface McpHandoffMessage {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  timestampMs?: number;
}

export interface McpHandoffContext {
  agentDescription?: string;
  agentTitle?: string;
  clickedEntryId?: string | null;
  clickedText?: string;
  recentMessages: McpHandoffMessage[];
  attachments: McpHandoffAttachment[];
  extra?: Record<string, unknown>;
}

export interface McpHandoffRecord {
  id: string;
  userId: string;
  agentId: string;
  agentName: string;
  entryId: string | null;
  targetTool: string;
  title: string;
  summary: string;
  prompt: string;
  context: McpHandoffContext;
  status: 'pending' | 'claimed' | 'completed' | 'cancelled';
  claimedBy: string | null;
  externalSessionId: string | null;
  resultSummary: string | null;
  result: Record<string, unknown> | null;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number | null;
}

export interface McpUserQuestionRecord {
  id: string;
  userId: string;
  agentId: string;
  entryId: string;
  handoffId: string | null;
  clientName: string;
  question: string;
  options: Array<{ id: string; label: string; description?: string }>;
  status: 'pending' | 'answered' | 'dismissed' | 'expired';
  answer: Record<string, unknown> | null;
  createdAtMs: number;
  answeredAtMs: number | null;
}

export function normalizeScopes(raw: unknown): McpScope[] {
  if (!Array.isArray(raw)) return [...DEFAULT_MCP_SCOPES];
  const valid = new Set<string>(ALL_MCP_SCOPES);
  const out: McpScope[] = [];
  for (const item of raw) {
    const s = String(item ?? '').trim().toLowerCase();
    if (valid.has(s) && !out.includes(s as McpScope)) {
      out.push(s as McpScope);
    }
  }
  return out.length > 0 ? out : [...DEFAULT_MCP_SCOPES];
}

export function hasScope(auth: McpAuthContext, scope: McpScope): boolean {
  if (auth.scopes.has('admin') && auth.user.role === 'admin') return true;
  return auth.scopes.has(scope);
}

export function assertScope(auth: McpAuthContext, scope: McpScope): void {
  if (!hasScope(auth, scope)) {
    throw new HttpError(403, `MCP token is missing required scope "${scope}"`);
  }
}

export function assertMcpAgentAccess(
  auth: McpAuthContext,
  db: HostDatabase,
  agentId: string,
): AgentRecord {
  const clean = String(agentId || '').trim();
  if (!clean) {
    throw new HttpError(400, 'agentId is required');
  }
  if (auth.allowedAgentIds && !auth.allowedAgentIds.has(clean)) {
    throw new HttpError(403, `MCP token is not authorized to access agent "${clean}"`);
  }
  const rec = db.canUserAccessAgent(auth.user.id, auth.user.role, clean);
  if (!rec) {
    throw new HttpError(404, `Agent not found: ${clean}`);
  }
  return rec;
}

export function listAccessibleMcpAgents(
  auth: McpAuthContext,
  db: HostDatabase,
  includeHidden = false,
): AgentRecord[] {
  return db.listAgentRecordsForUser(auth.user.id, auth.user.role).filter((ag) => {
    if (!includeHidden && ag.isHiddenFromSidebar) return false;
    if (auth.allowedAgentIds && !auth.allowedAgentIds.has(ag.id)) return false;
    return true;
  });
}

export function jsonTextResult(
  data: Record<string, unknown>,
  extraBlocks: McpToolContentBlock[] = [],
  isError = false,
): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }, ...extraBlocks],
    structuredContent: data,
    ...(isError ? { isError: true } : {}),
  };
}

export function errorTextResult(message: string): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }],
    isError: true,
  };
}
