import { createCodexBridge } from '../codex-bridge.mjs';

/**
 * Built-in plugin wrapping the legacy local Codex coding-agent bridge.
 */
export function createCodexPlugin({ createCodex = createCodexBridge } = {}) {
  let bridge = null;
  let tools = [];
  let currentCtx = null;

  function annotateTools(rawTools) {
    return (Array.isArray(rawTools) ? rawTools : []).map(tool => ({
      ...tool,
      hints: {
        ...(tool?.hints ?? {}),
        pluginId: 'codex-legacy',
      },
    }));
  }

  return {
    id: 'codex-legacy',
    name: 'Codex (Legacy)',
    description: 'Local Codex coding-agent bridge.',
    icon: 'code',
    category: 'development',
    experimental: true,
    defaultEnabled: false,
    slot: 'coding-agent-legacy',
    priority: 50,
    platforms: ['darwin', 'win32', 'linux'],
    ui: {
      section: 'coding-agent',
      badge: 'Codex Legacy',
    },

    async start(ctx = {}) {
      currentCtx = ctx;
      try {
        bridge?.close?.();
      } catch {}
      bridge = null;
      tools = [];

      const created = await createCodex({
        profile: ctx.profile,
        config: ctx.config,
        root: ctx.root,
        decideLocalUse: ctx.decideLocalUse,
        enabled: ctx.enabled,
      });
      bridge = created ?? null;
      tools = annotateTools(created?.tools);
      return { tools };
    },

    getTools() {
      return [...tools];
    },

    getStatus() {
      return {
        available: tools.length > 0,
        toolCount: tools.length,
        enabled: Boolean(currentCtx?.enabled?.() ?? true),
      };
    },

    async call(req, opts) {
      if (!bridge) {
        return { status: 'failed', error: 'Codex is unavailable' };
      }
      return bridge.call(req, opts);
    },

    stop() {
      bridge?.stop?.();
    },

    close() {
      try {
        bridge?.close?.();
      } catch {}
      bridge = null;
      tools = [];
    },
  };
}
