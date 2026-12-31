import type { ConnectorCatalogItem, ConnectorToolDef } from '@rokbot/protocol';

export interface DeclarativeHttpActionDef {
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

export interface CatalogEntry extends ConnectorCatalogItem {
  kind: 'mcp-stdio' | 'mcp-http' | 'oauth' | 'app' | 'builtin';
  defaultTools: ConnectorToolDef[];
  httpActions?: Record<string, DeclarativeHttpActionDef>;
}
