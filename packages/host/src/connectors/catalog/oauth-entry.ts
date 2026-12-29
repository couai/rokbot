import type {
  ConnectorAuthField,
  ConnectorConnectionMode,
  ConnectorOAuthProviderConfig,
} from '@rokbot/protocol';
import type { CatalogEntry } from './types.js';

export function oauthEntry(
  id: string,
  name: string,
  category: CatalogEntry['category'],
  description: string,
  scopes: string[],
  tools: { name: string; description: string; readOnly?: boolean; params?: Record<string, unknown> }[],
  opts: {
    featured?: boolean;
    authType?: CatalogEntry['authType'];
    iconName?: string;
    connectionMode?: ConnectorConnectionMode;
    mcpEndpointUrl?: string;
    supportsDcr?: boolean;
    composioToolkit?: string;
    oauthProvider?: ConnectorOAuthProviderConfig;
    authFields?: ConnectorAuthField[];
    tokenGuideUrl?: string;
  } = {},
): CatalogEntry {
  return {
    id,
    slug: id,
    name,
    description,
    category,
    transport: opts.mcpEndpointUrl ? 'streamable-http' : 'oauth',
    kind: 'oauth',
    authType: opts.authType ?? 'oauth',
    connectionMode: opts.connectionMode ?? (opts.mcpEndpointUrl ? 'remote-mcp-oauth' : 'oauth'),
    ...(opts.mcpEndpointUrl ? { mcpEndpointUrl: opts.mcpEndpointUrl, endpointUrl: opts.mcpEndpointUrl } : {}),
    ...(opts.supportsDcr !== undefined ? { supportsDcr: opts.supportsDcr } : {}),
    ...(opts.composioToolkit ? { composioToolkit: opts.composioToolkit } : {}),
    ...(opts.oauthProvider ? { oauthProvider: opts.oauthProvider } : {}),
    ...(opts.authFields ? { authFields: opts.authFields } : {}),
    ...(opts.tokenGuideUrl ? { tokenGuideUrl: opts.tokenGuideUrl } : {}),
    iconName: opts.iconName ?? id,
    scopes,
    featured: opts.featured ?? false,
    official: true,
    tags: [category, opts.mcpEndpointUrl ? 'mcp' : 'oauth', id],
    defaultTools: tools.map((t) => ({
      name: t.name,
      connectorId: id,
      description: t.description,
      readOnlyHint: t.readOnly ?? false,
      enabled: true,
      inputSchema: {
        type: 'object',
        properties: t.params ?? { query: { type: 'string' } },
      },
    })),
  };
}
