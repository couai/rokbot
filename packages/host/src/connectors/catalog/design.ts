import { oauthEntry } from './oauth-entry.js';
import type { CatalogEntry } from './types.js';

export const DESIGN_ENTRIES: CatalogEntry[] = [
  oauthEntry(
    'figma',
    'Figma',
    'design',
    'Inspect Figma files, design tokens, components, and comments.',
    ['file_read'],
    [{ name: 'figma_get_file', description: 'Read Figma file structure and styles', readOnly: true }],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.figma.com/mcp',
      supportsDcr: true,
      composioToolkit: 'figma',
      oauthProvider: {
        authorizeUrl: 'https://www.figma.com/oauth',
        tokenUrl: 'https://api.figma.com/v1/oauth/token',
        scopes: ['file_read'],
        tokenEndpointAuthMethod: 'client_secret_basic',
        docsUrl: 'https://www.figma.com/developers/apps',
      },
      authFields: [
        { key: 'token', label: 'Personal Access Token', labelZh: '个人访问令牌 (PAT)', type: 'password', placeholder: 'figd_...', required: true },
      ],
      tokenGuideUrl: 'https://www.figma.com/developers/api#access-tokens',
    },
  ),
];
