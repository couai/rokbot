import type { ExternalMemoryProviderConfig } from '@rokbot/protocol';
import type { ConnectorsManager } from '../../connectors/manager.js';
import type { PluginEngine } from '../../plugins/engine.js';
import type { DnsLookupFn } from '../../util/ssrf.js';
import { CustomHttpMemoryAdapter } from './memory-providers/custom-http.js';
import { HindsightAdapter } from './memory-providers/hindsight.js';
import { HonchoAdapter } from './memory-providers/honcho.js';
import { McpMemoryAdapter } from './memory-providers/mcp.js';
import { Mem0Adapter } from './memory-providers/mem0.js';
import { ManifestPluginMemoryAdapter } from './memory-providers/plugin.js';
import { SupermemoryAdapter } from './memory-providers/supermemory.js';
import type { FetchFn } from './memory-providers/transport.js';
import type { ExternalMemoryProviderAdapter } from './memory-providers/types.js';

export { DEFAULT_EXTERNAL_MEMORY_BASE_URLS, DEFAULT_CUSTOM_HTTP_ENDPOINTS } from './memory-providers/config.js';
export type { ExternalMemoryHit, ExternalMemoryRetainItem, ExternalMemoryProviderAdapter } from './memory-providers/types.js';

export interface CreateExternalMemoryProviderOptions {
  fetchImpl?: typeof fetch;
  lookupFn?: DnsLookupFn;
  pluginEngine?: PluginEngine;
  connectorsManager?: ConnectorsManager;
  caller?: { userId?: string; role?: 'admin' | 'member' };
}

export function createExternalMemoryProvider(
  config: ExternalMemoryProviderConfig,
  apiKey: string | null,
  fetchImplOrOpts: FetchFn | CreateExternalMemoryProviderOptions = globalThis.fetch,
  lookupFn?: DnsLookupFn,
): ExternalMemoryProviderAdapter | null {
  const opts: CreateExternalMemoryProviderOptions =
    typeof fetchImplOrOpts === 'function'
      ? { fetchImpl: fetchImplOrOpts, lookupFn }
      : fetchImplOrOpts;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const resolvedLookup = opts.lookupFn ?? lookupFn;

  switch (config.provider) {
    case 'mem0':
      return new Mem0Adapter(config, apiKey, fetchImpl, resolvedLookup);
    case 'supermemory':
      return new SupermemoryAdapter(config, apiKey, fetchImpl, resolvedLookup);
    case 'honcho':
      return new HonchoAdapter(config, apiKey, fetchImpl, resolvedLookup);
    case 'hindsight':
      return new HindsightAdapter(config, apiKey, fetchImpl, resolvedLookup);
    case 'http_custom':
      return new CustomHttpMemoryAdapter(config, apiKey, fetchImpl, resolvedLookup);
    case 'plugin': {
      if (!config.pluginId || !opts.pluginEngine) return null;
      const found = opts.pluginEngine.getMemoryProviderPlugin(config.pluginId);
      if (!found) return null;
      return new ManifestPluginMemoryAdapter(
        found.plugin.id,
        found.def,
        config,
        found.plugin.config,
        apiKey,
        fetchImpl,
        resolvedLookup,
      );
    }
    case 'mcp': {
      if (!config.mcpConnectorId || !opts.connectorsManager) return null;
      return new McpMemoryAdapter(config.mcpConnectorId, config, opts.connectorsManager, opts.caller);
    }
    case 'none':
    default:
      return null;
  }
}
