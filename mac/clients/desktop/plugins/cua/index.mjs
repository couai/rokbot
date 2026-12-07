import { createCuaBridge } from './bridge.mjs';
import {
  checkCuaPermissions,
  installCuaDriver,
  openDesktopPermissionSettings,
} from './installer.mjs';
import { findCuaDriver } from './process.mjs';

const SNAPSHOT_TOOLS = new Set([
  'cua_get_window_state',
  'cua_get_desktop_state',
  'cua_list_windows',
  'cua_list_apps',
  'cua_screenshot',
]);

const CUA_PERMISSION_HELP =
  'Allow desktop automation permissions on the target computer (Accessibility and Screen Recording on macOS, or Cua Driver permissions).';

function isSnapshotTool(name) {
  return SNAPSHOT_TOOLS.has(name);
}

function annotateTool(tool) {
  const pruningPolicy = isSnapshotTool(tool?.name) ? 'ephemeral-snapshot' : undefined;
  return {
    ...tool,
    hints: {
      ...(tool?.hints ?? {}),
      pluginId: 'cua-driver',
      imagePolicy: 'high-res-ui',
      ...(pruningPolicy !== undefined ? { pruningPolicy } : {}),
      permissionHelp: CUA_PERMISSION_HELP,
    },
  };
}

/**
 * Built-in plugin wrapping `cua-driver` MCP automation, installer, and permission probes.
 */
export function createCuaPlugin({
  createCua = createCuaBridge,
  installDriver = installCuaDriver,
  findDriver = findCuaDriver,
  openPermissions = openDesktopPermissionSettings,
  checkPermissions = checkCuaPermissions,
} = {}) {
  let bridge = null;
  let tools = [];
  let currentCtx = null;
  let installPromise = null;

  const state = {
    installing: false,
    stage: 'idle',
    error: null,
    needsPermission: false,
    installed: false,
    executable: null,
    available: false,
    toolCount: 0,
    canInstall: ['darwin', 'win32', 'linux'].includes(process.platform),
  };

  function getStatus() {
    return {
      ...state,
      platform: currentCtx?.platform ?? process.platform,
      enabled: Boolean(currentCtx?.enabled?.() ?? true),
    };
  }

  function emitStatus(ctx = currentCtx) {
    ctx?.emitEvent?.('status.changed', getStatus());
  }

  return {
    id: 'cua-driver',
    name: 'Cua Driver',
    description: 'Cross-platform desktop automation via Cua Driver MCP.',
    icon: 'desktop',
    category: 'automation',
    experimental: true,
    slot: 'computer-gui',
    priority: 100,
    platforms: ['darwin', 'win32', 'linux'],
    ui: {
      section: 'computer-gui',
      badge: 'Cua Driver',
    },
    actions: [
      { id: 'install', label: 'Install Cua Driver' },
      { id: 'reload', label: 'Reload Cua Driver' },
      { id: 'open-permissions', label: 'Open Permission Settings', platforms: ['darwin'] },
    ],
    settingsSchema: {
      computerBackendMode: {
        type: 'select',
        options: ['auto', 'cua', 'native', 'both'],
        default: 'auto',
      },
    },

    async start(ctx = {}) {
      currentCtx = ctx;
      const platform = ctx.platform ?? process.platform;
      const env = ctx.env ?? process.env;
      state.canInstall = ['darwin', 'win32', 'linux'].includes(platform);

      try {
        bridge?.close?.();
      } catch {}
      bridge = null;
      tools = [];

      const created = await createCua({
        root: ctx.root,
        enabled: ctx.enabled,
        decideLocalUse: ctx.decideLocalUse,
        findExecutable: findDriver,
        platform,
        env,
      });
      bridge = created ?? null;

      let executable = null;
      if (bridge && Object.hasOwn(bridge, 'executable')) {
        executable = bridge.executable ?? null;
      } else {
        executable = (await findDriver({ platform, env }).catch(() => null)) ?? null;
      }

      tools = (Array.isArray(bridge?.tools) ? bridge.tools : []).map(annotateTool);
      const available = Boolean(bridge?.available && tools.length > 0);
      const needsPermission = available && executable
        ? await checkPermissions({ executable, platform }).catch(() => false)
        : false;

      state.installed = Boolean(executable);
      state.executable = executable;
      state.available = available;
      state.toolCount = tools.length;
      state.needsPermission = Boolean(needsPermission);
      if (!state.installing && state.stage !== 'error') {
        state.stage = available ? 'ready' : 'idle';
      }

      return { tools };
    },

    getTools() {
      return [...tools];
    },

    getStatus,

    async call(req, opts) {
      if (!bridge) {
        return { status: 'failed', error: 'Cua Driver is not installed on this computer.' };
      }
      const outcome = await bridge.call(req, opts);
      if (outcome?.status === 'needs_permission') {
        if (!state.needsPermission) {
          state.needsPermission = true;
          emitStatus();
        }
      } else if (outcome?.status === 'done' && state.needsPermission) {
        state.needsPermission = false;
        emitStatus();
      }
      return outcome;
    },

    async runAction(actionId, payload = {}, actionCtx) {
      const ctx = currentCtx ?? actionCtx ?? {};
      const platform = ctx.platform ?? process.platform;
      const env = ctx.env ?? process.env;

      if (actionId === 'install') {
        if (installPromise) return installPromise;
        installPromise = (async () => {
          state.installing = true;
          state.stage = 'downloading';
          state.error = null;
          emitStatus(ctx);
          try {
            await installDriver({
              profile: ctx.profile,
              platform,
              env,
              onProgress: progress => {
                if (progress?.stage) {
                  state.stage = progress.stage;
                  emitStatus(ctx);
                }
              },
            });
            state.stage = 'reloading';
            emitStatus(ctx);
            await ctx.reloadHost?.();
            if (state.available) {
              state.stage = 'ready';
              state.error = null;
            } else if (state.installed) {
              state.stage = 'error';
              state.error = 'Cua Driver installed, but could not start yet. Check OS permissions and click Refresh.';
            } else {
              state.stage = 'error';
              state.error = 'Cua Driver binary was not found after installation.';
            }
          } catch (error) {
            state.stage = 'error';
            state.error = error?.message || 'Cua Driver installation failed';
          } finally {
            state.installing = false;
            installPromise = null;
            emitStatus(ctx);
          }
          return getStatus();
        })();
        return installPromise;
      }

      if (actionId === 'reload') {
        await ctx.reloadHost?.();
        return getStatus();
      }

      if (actionId === 'open-permissions') {
        const openExternal = payload?.openExternal ?? ctx.openExternal;
        return openPermissions({
          target: payload?.target ?? 'accessibility',
          platform,
          ...(openExternal ? { openExternal } : {}),
        });
      }

      throw new Error(`Unsupported Cua Driver action: ${actionId}`);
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
      state.available = false;
      state.toolCount = 0;
    },
  };
}
