import { oauthEntry } from './oauth-entry.js';
import type { CatalogEntry } from './types.js';

export const DATA_ENTRIES: CatalogEntry[] = [
  oauthEntry(
    'supabase',
    'Supabase',
    'data',
    'Manage Supabase databases, schemas, Edge Functions, and logs via MCP.',
    ['database:read'],
    [{ name: 'supabase_list_tables', description: 'List Supabase database tables', readOnly: true }],
    {
      connectionMode: 'remote-mcp-oauth',
      mcpEndpointUrl: 'https://mcp.supabase.com/mcp',
      supportsDcr: true,
      composioToolkit: 'supabase',
      authFields: [
        { key: 'token', label: 'Personal Access Token', labelZh: 'Supabase PAT', type: 'password', placeholder: 'sbp_...' },
      ],
      tokenGuideUrl: 'https://supabase.com/dashboard/account/tokens',
    },
  ),
  oauthEntry(
    'postgresql',
    'PostgreSQL',
    'data',
    'Inspect schemas and run read-only analytics queries on PostgreSQL.',
    ['db:read'],
    [{ name: 'pg_query', description: 'Execute a read-only SQL query against PostgreSQL', readOnly: true }],
    {
      authType: 'custom',
      connectionMode: 'token',
      authFields: [
        { key: 'connectionString', label: 'Connection String', labelZh: '数据库连接串', type: 'password', placeholder: 'postgres://user:pass@host:5432/db', required: true },
      ],
    },
  ),
  oauthEntry(
    'duckdb',
    'DuckDB',
    'data',
    'Run analytical SQL queries over local Parquet, CSV, and DuckDB datasets.',
    ['db:read'],
    [{ name: 'duckdb_query', description: 'Execute a read-only analytical query in DuckDB', readOnly: true }],
    { authType: 'none', connectionMode: 'local-mcp' },
  ),
];
