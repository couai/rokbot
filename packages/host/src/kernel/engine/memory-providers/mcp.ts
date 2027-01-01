import type { ExternalMemoryProviderConfig, ExternalMemoryProviderKind } from '@rokbot/protocol';
import type { ConnectorsManager } from '../../../connectors/manager.js';
import { scopeAllowedForWrite } from './persistence.js';
import { effectiveScopeForQuery, extractHitsFromArray } from './recall.js';
import { combinedSignal, errorTagFromException } from './transport.js';
import type { ExternalMemoryHit, ExternalMemoryProviderAdapter } from './types.js';

function parseMcpToolOutputHits(
  output: unknown,
  limit: number,
  scope?: 'agent' | 'user',
): ExternalMemoryHit[] {
  const tryParseJson = (val: unknown): unknown => {
    if (typeof val !== 'string') return val;
    const t = val.trim();
    if (!t.startsWith('{') && !t.startsWith('[')) return val;
    try {
      return JSON.parse(t);
    } catch {
      return val;
    }
  };
  const root = tryParseJson(output);
  if (typeof root === 'string') {
    const clean = root.trim();
    return clean ? [{ content: clean, provider: 'mcp', ...(scope ? { scope } : {}) }] : [];
  }
  if (Array.isArray(root)) {
    return extractHitsFromArray(root, 'mcp', limit, { scope });
  }
  if (root && typeof root === 'object') {
    const obj = root as Record<string, unknown>;
    if (Array.isArray(obj.content)) {
      // Standard MCP tool response shape: { content: [{ type: 'text', text: '...' }] }
      const textParts: string[] = [];
      for (const c of obj.content) {
        if (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') {
          textParts.push((c as { text: string }).text);
        }
      }
      if (textParts.length > 0) {
        return parseMcpToolOutputHits(textParts.join('\n'), limit, scope);
      }
    }
    const candidate = obj.results ?? obj.items ?? obj.memories ?? obj.entities ?? obj.relations ?? obj.nodes;
    if (Array.isArray(candidate)) {
      return extractHitsFromArray(candidate, 'mcp', limit, { scope });
    }
    if (typeof obj.text === 'string' && obj.text.trim()) {
      return [{ content: obj.text.trim(), provider: 'mcp', ...(scope ? { scope } : {}) }];
    }
    if (typeof obj.memory === 'string' && obj.memory.trim()) {
      return [{ content: obj.memory.trim(), provider: 'mcp', ...(scope ? { scope } : {}) }];
    }
  }
  return [];
}

export class McpMemoryAdapter implements ExternalMemoryProviderAdapter {
  readonly kind: ExternalMemoryProviderKind = 'mcp';
  readonly label: string;

  constructor(
    private readonly connectorId: string,
    private readonly config: ExternalMemoryProviderConfig,
    private readonly connectors: ConnectorsManager,
    private readonly caller?: { userId?: string; role?: 'admin' | 'member' },
  ) {
    const conn = connectors.getConnector(connectorId);
    this.label = conn?.name ? `MCP: ${conn.name}` : `MCP: ${connectorId}`;
  }

  private resolveTool(kind: 'recall' | 'retain' | 'forget' | 'prefetch'): {
    name: string;
    schemaProps: Record<string, unknown>;
  } | null {
    const conn = this.connectors.getConnector(this.connectorId);
    if (!conn || !conn.enabled) return null;
    const tools = conn.tools ?? [];
    const configured = this.config.mcpTools?.[kind]?.trim();
    if (configured) {
      const exact = tools.find((t) => t.name === configured);
      const props = (exact?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
      return { name: configured, schemaProps: props };
    }
    const fallbackKind = kind === 'prefetch' ? 'recall' : kind;
    const fallbackName = fallbackKind === 'recall' ? this.config.mcpTools?.recall?.trim() : '';
    if (fallbackName) {
      const exact = tools.find((t) => t.name === fallbackName);
      const props = (exact?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
      return { name: fallbackName, schemaProps: props };
    }
    const matchRe =
      fallbackKind === 'recall'
        ? /(?:search|recall|query|read_graph|find_memor|list_memor)/i
        : fallbackKind === 'retain'
          ? /(?:add_memor|create_entit|add_observ|retain|store|save_memor|remember)/i
          : /(?:delete_memor|delete_entit|remove_memor|forget)/i;
    const matched = tools.find((t) => matchRe.test(t.name));
    if (!matched) return null;
    const props = (matched.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
    return { name: matched.name, schemaProps: props };
  }

  private buildScopedArgs(
    schemaProps: Record<string, unknown>,
    base: Record<string, unknown>,
  ): Record<string, unknown> {
    const propKeys = Object.keys(schemaProps);
    if (propKeys.length === 0) return base;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(base)) {
      if (v !== undefined && propKeys.includes(k)) out[k] = v;
    }
    if ('q' in schemaProps && !('q' in out) && typeof base.query === 'string') out.q = base.query;
    if ('text' in schemaProps && !('text' in out) && typeof base.content === 'string') out.text = base.content;
    if ('memory' in schemaProps && !('memory' in out) && typeof base.content === 'string') out.memory = base.content;
    if ('agent_id' in schemaProps && !('agent_id' in out) && base.scope === 'agent') out.agent_id = base.agentId;
    if ('user_id' in schemaProps && !('user_id' in out) && typeof base.userId === 'string') out.user_id = base.userId;
    if ('id' in schemaProps && !('id' in out) && typeof base.itemId === 'string') out.id = base.itemId;
    if ('observations' in schemaProps && !('observations' in out) && Array.isArray(base.items)) {
      out.observations = base.items;
    }
    return Object.keys(out).length > 0 ? out : base;
  }

  async testConnection(signal?: AbortSignal) {
    const t0 = Date.now();
    const conn = this.connectors.getConnector(this.connectorId);
    if (!conn) return { ok: false, latencyMs: 0, detail: `MCP connector not found: ${this.connectorId}` };
    if (!conn.enabled) return { ok: false, latencyMs: 0, detail: `MCP connector is disabled: ${conn.name}` };
    const tool = this.resolveTool('recall');
    if (!tool) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        detail: `No recall tool found on "${conn.name}". Specify mcpTools.recall explicitly.`,
      };
    }
    try {
      const res = await this.connectors.executeTool(
        this.connectorId,
        tool.name,
        this.buildScopedArgs(tool.schemaProps, { query: 'ping', limit: 1 }),
        this.caller,
        combinedSignal(this.config.timeoutMs, signal),
      );
      return {
        ok: !res.isError,
        latencyMs: Date.now() - t0,
        detail: res.isError
          ? `Tool ${tool.name} returned error`
          : `Connected to MCP "${conn.name}" (recall tool: ${tool.name})`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        detail: err instanceof Error ? err.message : 'MCP connection test failed',
      };
    }
  }

  private async runSearch(
    kind: 'recall' | 'prefetch',
    params: Parameters<ExternalMemoryProviderAdapter['recall']>[0],
  ): Promise<ExternalMemoryHit[]> {
    const effScope = effectiveScopeForQuery(params.scope, this.config.scopePolicy);
    if (!effScope) return [];
    const tool = this.resolveTool(kind);
    if (!tool) return [];
    try {
      const args = this.buildScopedArgs(tool.schemaProps, {
        query: params.query,
        limit: params.limit,
        scope: effScope,
        userId: params.userId,
        agentId: params.agentId,
        namespace: this.config.namespace || undefined,
      });
      const res = await this.connectors.executeTool(
        this.connectorId,
        tool.name,
        args,
        this.caller,
        combinedSignal(this.config.timeoutMs, params.signal),
      );
      if (res.isError) return [];
      return parseMcpToolOutputHits(res.output, params.limit, effScope === 'all' ? undefined : effScope);
    } catch {
      return [];
    }
  }

  recall(params: Parameters<ExternalMemoryProviderAdapter['recall']>[0]) {
    return this.runSearch('recall', params);
  }

  prefetch(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['prefetch']>>[0]) {
    return this.runSearch('prefetch', params);
  }

  async retain(params: Parameters<ExternalMemoryProviderAdapter['retain']>[0]) {
    if (params.items.length === 0 || !scopeAllowedForWrite(params.scope, this.config.scopePolicy)) {
      return { ok: true, written: 0 };
    }
    const tool = this.resolveTool('retain');
    if (!tool) return { ok: false, written: 0 };
    try {
      const nsPrefix = this.config.namespace ? `[${this.config.namespace}:${params.scope}] ` : '';
      let written = 0;
      for (const item of params.items.slice(0, 8)) {
        const args = this.buildScopedArgs(tool.schemaProps, {
          content: `${nsPrefix}${item.content}`,
          category: item.category,
          scope: params.scope,
          userId: params.userId,
          agentId: params.agentId,
          namespace: this.config.namespace || undefined,
          items: [{ entityName: `${params.scope}:${params.scope === 'agent' ? params.agentId : params.userId}`, contents: [item.content] }],
        });
        const res = await this.connectors.executeTool(
          this.connectorId,
          tool.name,
          args,
          this.caller,
          combinedSignal(this.config.retainTimeoutMs ?? 60_000, params.signal),
        );
        if (!res.isError) written += 1;
      }
      return { ok: written > 0, written };
    } catch (err) {
      return { ok: false, written: 0, error: errorTagFromException(err) };
    }
  }

  async forget(params: Parameters<NonNullable<ExternalMemoryProviderAdapter['forget']>>[0]) {
    if (!scopeAllowedForWrite(params.scope, this.config.scopePolicy)) return { ok: true, deleted: 0 };
    const tool = this.resolveTool('forget');
    if (!tool) return { ok: false, deleted: 0 };
    try {
      const args = this.buildScopedArgs(tool.schemaProps, {
        itemId: params.itemId,
        content: params.content,
        scope: params.scope,
        userId: params.userId,
        agentId: params.agentId,
        namespace: this.config.namespace || undefined,
      });
      const res = await this.connectors.executeTool(
        this.connectorId,
        tool.name,
        args,
        this.caller,
        combinedSignal(this.config.timeoutMs, params.signal),
      );
      return { ok: !res.isError, deleted: res.isError ? 0 : 1 };
    } catch {
      return { ok: false, deleted: 0 };
    }
  }
}
