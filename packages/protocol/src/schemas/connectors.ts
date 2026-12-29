import { z } from 'zod';

export const ConnectorCategorySchema = z.enum([
  'office',
  'comm',
  'dev',
  'data',
  'sales',
  'finance',
  'design',
  'local',
  'custom',
]);
export type ConnectorCategory = z.infer<typeof ConnectorCategorySchema>;

export const ConnectorConnectionModeSchema = z.enum([
  'remote-mcp-oauth',
  'oauth',
  'gateway',
  'token',
  'app-secret',
  'local-mcp',
  'builtin',
]);
export type ConnectorConnectionMode = z.infer<typeof ConnectorConnectionModeSchema>;

export const ConnectorOAuthProviderConfigSchema = z
  .object({
    authorizeUrl: z.string().url(),
    tokenUrl: z.string().url(),
    scopes: z.array(z.string()).default([]),
    tokenEndpointAuthMethod: z
      .enum(['client_secret_post', 'client_secret_basic', 'none'])
      .optional(),
    extraAuthParams: z.record(z.string(), z.string()).optional(),
    docsUrl: z.string().url().optional(),
  })
  .passthrough();
export type ConnectorOAuthProviderConfig = z.infer<typeof ConnectorOAuthProviderConfigSchema>;

export const ConnectorAuthFieldSchema = z
  .object({
    key: z.string().min(1),
    label: z.string().min(1),
    labelZh: z.string().optional(),
    type: z.enum(['text', 'password', 'url', 'select']).default('text'),
    placeholder: z.string().optional(),
    required: z.boolean().optional(),
    options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
    defaultValue: z.string().optional(),
  })
  .passthrough();
export type ConnectorAuthField = z.infer<typeof ConnectorAuthFieldSchema>;

export const ConnectorCatalogItemSchema = z
  .object({
    id: z.string().min(1),
    slug: z.string().min(1).optional(),
    name: z.string().min(1),
    description: z.string().default(''),
    category: ConnectorCategorySchema,
    transport: z
      .enum(['stdio', 'http', 'sse', 'streamable-http', 'oauth', 'builtin'])
      .or(z.string())
      .default('http'),
    authType: z
      .enum(['none', 'oauth', 'api-key', 'bearer', 'header', 'custom'])
      .default('none'),
    connectionMode: ConnectorConnectionModeSchema.optional(),
    mcpEndpointUrl: z.string().url().optional(),
    supportsDcr: z.boolean().optional(),
    composioToolkit: z.string().optional(),
    oauthProvider: ConnectorOAuthProviderConfigSchema.optional(),
    authFields: z.array(ConnectorAuthFieldSchema).optional(),
    tokenGuideUrl: z.string().url().optional(),
    sourcePluginId: z.string().optional(),
    pluginVersion: z.string().optional(),
    hotReloadable: z.boolean().optional(),
    iconUrl: z.string().optional(),
    iconName: z.string().optional(),
    homepageUrl: z.string().url().optional(),
    endpointUrl: z.string().url().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    scopes: z.array(z.string()).optional(),
    featured: z.boolean().optional(),
    official: z.boolean().optional(),
    tags: z.array(z.string()).optional(),
  })
  .passthrough();
export type ConnectorCatalogItem = z.infer<typeof ConnectorCatalogItemSchema>;

export const ConnectorAuthProviderKindSchema = z.enum([
  'oauth',
  'mcp-oauth',
  'composio',
  'token',
  'app-secret',
  'demo',
]);
export type ConnectorAuthProviderKind = z.infer<typeof ConnectorAuthProviderKindSchema>;

export const ConnectorAccountSchema = z
  .object({
    id: z.string().min(1),
    connectorId: z.string().min(1),
    label: z.string().optional(),
    email: z.string().optional(),
    subject: z.string().optional(),
    status: z.enum(['active', 'expired', 'revoked', 'error', 'pending']).default('active'),
    authProvider: ConnectorAuthProviderKindSchema.optional(),
    externalAccountId: z.string().optional(),
    scopes: z.array(z.string()).default([]),
    expiresAtMs: z.number().nullable().optional(),
    connectedAtMs: z.number().optional(),
    lastRefreshedAtMs: z.number().nullable().optional(),
    isDefault: z.boolean().optional(),
  })
  .passthrough();
export type ConnectorAccount = z.infer<typeof ConnectorAccountSchema>;

export const InstalledConnectorSchema = z
  .object({
    id: z.string().min(1),
    catalogId: z.string().optional(),
    name: z.string().min(1),
    kind: z.enum(['mcp-http', 'mcp-stdio', 'oauth', 'app', 'custom']).or(z.string()).default('mcp-http'),
    category: ConnectorCategorySchema.optional(),
    enabled: z.boolean().default(true),
    url: z.string().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    envKeys: z.array(z.string()).optional(),
    customInstructions: z.string().optional(),
    disabledTools: z.array(z.string()).default([]),
    accounts: z.array(ConnectorAccountSchema).default([]),
    activeAccountId: z.string().nullable().optional(),
    status: z
      .enum(['connected', 'disconnected', 'auth-required', 'error', 'unknown'])
      .default('unknown'),
    lastCheckedAtMs: z.number().nullable().optional(),
    error: z.string().nullable().optional(),
  })
  .passthrough();
export type InstalledConnector = z.infer<typeof InstalledConnectorSchema>;

export const ConnectorToolDefSchema = z
  .object({
    name: z.string().min(1),
    exposedName: z.string().min(1).optional(),
    connectorId: z.string().min(1).optional(),
    title: z.string().optional(),
    description: z.string().default(''),
    inputSchema: z.record(z.string(), z.unknown()).optional(),
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    enabled: z.boolean().default(true),
  })
  .passthrough();
export type ConnectorToolDef = z.infer<typeof ConnectorToolDefSchema>;

export const ToolPermissionLevelSchema = z.enum(['allow', 'ask', 'deny']);
export type ToolPermissionLevel = z.infer<typeof ToolPermissionLevelSchema>;

export const BotToolPermissionsSchema = z
  .object({
    agentId: z.string().min(1),
    defaultLevel: ToolPermissionLevelSchema.default('ask'),
    tools: z.record(z.string(), ToolPermissionLevelSchema).default({}),
    connectors: z.record(z.string(), ToolPermissionLevelSchema).default({}),
    updatedAtMs: z.number().optional(),
  })
  .passthrough();
export type BotToolPermissions = z.infer<typeof BotToolPermissionsSchema>;

export const ConnectorHealthResultSchema = z
  .object({
    connectorId: z.string().min(1),
    ok: z.boolean(),
    status: z.enum(['healthy', 'degraded', 'auth-required', 'unreachable', 'error']),
    latencyMs: z.number().nonnegative().optional(),
    toolCount: z.number().int().nonnegative().optional(),
    oauthValid: z.boolean().optional(),
    checkedAtMs: z.number(),
    message: z.string().optional(),
    error: z.string().nullable().optional(),
  })
  .passthrough();
export type ConnectorHealthResult = z.infer<typeof ConnectorHealthResultSchema>;

export const RokBotAppPackageSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    version: z.string().min(1),
    description: z.string().default(''),
    category: ConnectorCategorySchema.optional(),
    author: z.string().optional(),
    iconUrl: z.string().optional(),
    entryUrl: z.string().optional(),
    connectors: z.array(z.string()).default([]),
    skills: z.array(z.string()).default([]),
    permissions: z.array(z.string()).default([]),
    hasUi: z.boolean().default(false),
    installed: z.boolean().default(false),
    enabled: z.boolean().default(true),
  })
  .passthrough();
export type RokBotAppPackage = z.infer<typeof RokBotAppPackageSchema>;
