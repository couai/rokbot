import { createNativeComputer } from '../native-computer.mjs';

/**
 * Built-in plugin wrapping the bundled macOS native computer-use helper.
 */
export function createNativeComputerPlugin({ createNative = createNativeComputer } = {}) {
  let instance = null;
  let tools = [];
  let currentCtx = null;

  function annotateTools(rawTools) {
    return (Array.isArray(rawTools) ? rawTools : []).map(tool => ({
      ...tool,
      hints: {
        ...(tool?.hints ?? {}),
        pluginId: 'native-computer',
        imagePolicy: 'high-res-ui',
      },
    }));
  }

  return {
    id: 'native-computer',
    name: 'Native Computer',
    description: 'Built-in macOS native computer-use helper.',
    icon: 'monitor',
    category: 'automation',
    slot: 'computer-gui',
    priority: 50,
    platforms: ['darwin'],
    ui: {
      section: 'computer-gui',
      badge: 'macOS Native',
    },

    async start(ctx = {}) {
      currentCtx = ctx;
      try {
        instance?.close?.();
      } catch {}
      instance = null;
      tools = [];

      const created = await createNative({
        enabled: ctx.enabled,
        decideLocalUse: ctx.decideLocalUse,
      });
      instance = created ?? null;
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
      if (!instance) {
        return { status: 'failed', error: 'Computer helper unavailable' };
      }
      return instance.call(req, opts);
    },

    stop() {
      instance?.stop?.();
    },

    close() {
      try {
        instance?.close?.();
      } catch {}
      instance = null;
      tools = [];
    },
  };
}
