import { rokText } from './i18n.mjs';
import Module, { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { readFile, writeFile, rename, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createNativeComputer } from './native-computer.mjs';
import { startNativeProvider } from './native-provider.mjs';
import { fetchSandMachines } from './sand-machines.mjs';
import { createPluginHost, normalizeComputerBackend } from './plugins/plugin-host.mjs';
import { createNativeComputerPlugin } from './plugins/native-computer-plugin.mjs';
import { createCuaPlugin } from './plugins/cua/index.mjs';
import { createCodexPlugin } from './plugins/codex-plugin.mjs';
import { createCodingAgentsPlugin } from './plugins/coding-agents/index.mjs';

export { normalizeComputerBackend };

// The 0.71.2 Windows daemon runs commands in Windows PowerShell without its own UTF-8 console
// option, so output in the OEM code page (for example Chinese text) is decoded as UTF-8 and garbled.
// 1.1.0 turns the option on in the daemon itself.
const UTF8_CONSOLE = { from: 'new e3(i,t,t,void 0,void 0,void 0,s)', to: 'new e3(i,t,t,void 0,void 0,!0    ,s)' };
const UTF8_BUILT_IN = '{keepBackgroundJobs:!0,powershellUtf8Console:!0,powershellUtf8ChildEnv:!0}';
export function loadLocalExecDaemon(file, platform = process.platform) {
  if (platform !== 'win32') return createRequire(import.meta.url)(file);
  const source = readFileSync(file, 'utf8');
  if (source.includes(UTF8_BUILT_IN) || source.includes('powershellUtf8Console')) return createRequire(import.meta.url)(file);
  if (!source.includes(UTF8_CONSOLE.from)) {
    console.warn('[local-exec] UTF-8 console option not found; command output keeps the system code page');
    return createRequire(import.meta.url)(file);
  }
  const daemon = new Module(file);
  daemon.filename = file;
  daemon.paths = Module._nodeModulePaths(path.dirname(file));
  daemon._compile(source.replace(UTF8_CONSOLE.from, UTF8_CONSOLE.to), file);
  return daemon.exports;
}

export function deferHelloUntilWelcome(provider, { fallbackDelayMs = 2000 } = {}) {
  if (!provider || typeof provider.postBatch !== 'function' || typeof provider.handleRequest !== 'function') {
    return provider;
  }
  const origPostBatch = provider.postBatch.bind(provider);
  const origHandleRequest = provider.handleRequest.bind(provider);
  const origStreamRequests = typeof provider.streamRequests === 'function' ? provider.streamRequests.bind(provider) : null;
  let pendingHello = null;
  let fallbackTimer = null;

  const clearPending = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    pendingHello = null;
  };

  provider.postBatch = async (frames, deadline, ...rest) => {
    const hasHello = Array.isArray(frames) && frames.some(frame => frame?.kind === 'hello');
    if (hasHello && !provider.providerId) {
      clearPending();
      pendingHello = { frames, deadline, rest };
      fallbackTimer = setTimeout(() => {
        const pending = pendingHello;
        fallbackTimer = null;
        if (!pending) return;
        pendingHello = null;
        void origPostBatch(pending.frames, pending.deadline, ...pending.rest);
      }, fallbackDelayMs);
      fallbackTimer.unref?.();
      return { kind: 'deferred' };
    }
    return origPostBatch(frames, deadline, ...rest);
  };

  provider.handleRequest = async (frame, ...rest) => {
    const result = await origHandleRequest(frame, ...rest);
    if (frame?.kind === 'welcome' && provider.providerId) {
      if (pendingHello) {
        const pending = pendingHello;
        clearPending();
        await origPostBatch(pending.frames, pending.deadline, ...pending.rest);
      } else if (provider.executor) {
        let supervised;
        try {
          supervised = await provider.currentSupervised?.();
        } catch {}
        const hello = {
          kind: 'hello',
          localRoot: provider.executor.root,
          terminalsFolder: provider.executor.terminalsFolder,
          computerId: provider.executor.computerId,
          label: provider.executor.computerLabel,
          ...(supervised !== undefined ? { supervised } : {}),
          ...(provider.options?.variant !== undefined ? { variant: provider.options.variant } : {}),
          capabilities: {
            ...(provider.executor.messages?.available?.() ? { messagesOp: true } : {}),
          },
        };
        await origPostBatch([hello], provider.controlPostDeadline);
      }
    }
    return result;
  };

  if (origStreamRequests) {
    provider.streamRequests = async (...args) => {
      try {
        return await origStreamRequests(...args);
      } finally {
        clearPending();
      }
    };
  }

  return provider;
}

export function createDecideLocalUse({
  originalDecide,
  getPermission,
  approvalsPath,
  retirementsPath,
  standingGrantsPath,
}) {
  return async args => {
    const permission = typeof getPermission === 'function' ? getPermission() : 'ask';
    if (permission === 'always' && args?.describes?.action === 'use-app') {
      return { kind: 'allow' };
    }
    return originalDecide({
      ...args,
      permission,
      messagesEnabled: false,
      approvalsPath,
      retirementsPath,
      standingGrantsPath,
    });
  };
}

export async function createLocalExec({
  payload,
  profile,
  config,
  command,
  request,
  window,
  onPluginsChanged,
}) {
  const original = loadLocalExecDaemon(path.join(payload, 'local-exec-daemon/main.cjs'));
  const directory = path.join(profile, 'local-exec');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = path.join(directory, 'workspace');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const settingsPath = path.join(directory, 'settings.json');
  const approvalsPath = path.join(directory, 'approvals.json');
  const retirementsPath = path.join(directory, 'retirements.json');
  const standingGrantsPath = path.join(directory, 'standing-grants.json');
  // The Host derives the platform from this prefix; macOS keeps its original form.
  const machineId = `${process.platform === 'win32' ? 'win' : process.platform === 'linux' ? 'linux' : 'mac'}-${config.deviceId}`;
  let permission = 'ask', writes = Promise.resolve();
  try { const value = JSON.parse(await readFile(settingsPath, 'utf8')); if (['ask', 'never', 'always'].includes(value.permission)) permission = value.permission; } catch {}
  const serialize = task => { writes = writes.catch(() => {}).then(task); return writes; };
  const save = async (filename, value) => { await writeFile(`${filename}.tmp`, JSON.stringify(value), { mode: 0o600 }); await rename(`${filename}.tmp`, filename); };
  const provider = new original.Provider({ root, computerId: machineId, computerLabel: os.hostname(),
    resolveConnection: async () => ({ baseUrl: config.server, token: config.token }),
    isSupervised: async () => !window.isDestroyed(),
    messages: { available: () => false },
    isLocalUseBlocked: args => original.isLocalUseBlocked({ ...args, permission, messagesEnabled: false,
      approvalsPath, retirementsPath, standingGrantsPath }),
    onApprovalRetired: id => serialize(() => original.retireApproval(id, approvalsPath, retirementsPath)),
  });
  deferHelloUntilWelcome(provider);
  const publishPermission = async (value = permission) => {
    // The original Host has separate single-machine and per-machine stores.
    await command('setHostSettings', { localToolPermission: value });
    await command('setHostSettings', { localToolPermission: value, localToolPermissionMachineId: machineId });
  };
  const streamRequests = provider.streamRequests.bind(provider);
  provider.streamRequests = async (...args) => { await publishPermission(); return streamRequests(...args); };
  provider.start();
  // Discovery does not delay the workspace. Built-in capabilities (Cua Driver, macOS native,
  // legacy Codex, and multi-engine Coding Agents) run through the unified PluginHost.
  const decideLocalUse = createDecideLocalUse({
    originalDecide: original.decideLocalUse,
    getPermission: () => permission,
    approvalsPath,
    retirementsPath,
    standingGrantsPath,
  });

  let nativeProvider = null;
  const emitUiStatus = snapshot => {
    try {
      onPluginsChanged?.(snapshot);
    } catch {}
  };

  const pluginHost = createPluginHost({
    profile,
    config,
    root,
    isEnabled: () => permission !== 'never',
    decideLocalUse,
    plugins: [
      createNativeComputerPlugin({
        createNative: ({ enabled, decideLocalUse: decide }) => createNativeComputer({ original, profile, enabled, decideLocalUse: decide }),
      }),
      createCuaPlugin(),
      createCodexPlugin(),
      createCodingAgentsPlugin({ profile, config, root, machineId, decideLocalUse, enabled: () => permission !== 'never' }),
    ],
    onStatusChanged: snapshot => emitUiStatus(snapshot),
    onCatalogChanged: () => {
      void nativeProvider?.refreshCatalog?.().catch(() => {});
    },
  });

  nativeProvider = startNativeProvider({ config, computer: pluginHost.computer });
  void pluginHost.reload().catch(error => console.warn('[plugin-host]', error.name));

  return {
    close: () => {
      provider.close();
      nativeProvider?.close?.();
      nativeProvider = null;
      pluginHost.close();
    },
    machineId,
    getPlugins: () => pluginHost.getSnapshot(),
    reloadPlugins: async () => {
      const snapshot = await pluginHost.reload();
      void nativeProvider?.refreshCatalog?.().catch(() => {});
      return snapshot;
    },
    togglePlugin: async (id, enabled) => {
      const snapshot = await pluginHost.setPluginEnabled(id, enabled);
      void nativeProvider?.refreshCatalog?.().catch(() => {});
      return snapshot;
    },
    updatePluginConfig: async (id, patch) => {
      const snapshot = await pluginHost.updatePluginConfig(id, patch);
      void nativeProvider?.refreshCatalog?.().catch(() => {});
      return snapshot;
    },
    runPluginAction: async (id, actionId, actionPayload) => {
      const result = await pluginHost.runPluginAction(id, actionId, actionPayload);
      emitUiStatus(pluginHost.getSnapshot());
      void nativeProvider?.refreshCatalog?.().catch(() => {});
      return result;
    },
    installPlugin: async payload => {
      const res = await pluginHost.installPlugin(payload);
      void nativeProvider?.refreshCatalog?.().catch(() => {});
      return res;
    },
    uninstallPlugin: async pluginId => {
      const res = await pluginHost.uninstallPlugin(pluginId);
      void nativeProvider?.refreshCatalog?.().catch(() => {});
      return res;
    },
    handlePluginCommand: (id, cmd, args, opts) => pluginHost.handlePluginCommand(id, cmd, args, opts),
    handlers: {
      getLocalToolPermission: () => permission,
      setLocalToolPermission: async args => {
        if (!['ask', 'never', 'always'].includes(args?.permission)) throw new Error(rokText('无效的本机权限设置', 'Invalid local access permission'));
        if (args.machineId && args.machineId !== machineId) {
          await command('setHostSettings', { localToolPermission: args.permission, localToolPermissionMachineId: args.machineId });
          return args.permission;
        }
        await publishPermission(args.permission);
        permission = args.permission; await serialize(() => save(settingsPath, { permission }));
        if (permission === 'never') pluginHost.stopBackground();
        emitUiStatus(pluginHost.getSnapshot());
        return permission;
      },
      recordLocalToolApproval: args => serialize(async () => {
        if (args.machineId && args.machineId !== machineId) throw new Error(rokText('请在目标电脑确认审批。', 'Approve this request on the target computer.'));
        const record = original.parseApproval({ id: args.approvalId, action: args.action, target: args.target });
        if (!record) throw new Error(rokText('本机审批无效', 'Invalid local approval'));
        let entries = [];
        try { entries = JSON.parse(await readFile(approvalsPath, 'utf8')).approvals ?? []; } catch {}
        await save(approvalsPath, { approvals: [...entries.filter(item => item.id !== record.id), record].slice(-500) });
      }),
      clearLocalToolApprovals: () => serialize(async () => { await rm(approvalsPath, { force: true }); await rm(retirementsPath, { force: true }); }),
      getSandMachines: () => fetchSandMachines({
        request,
        command,
        signal: AbortSignal.timeout(10000),
        currentMachine: {
          machineId,
          name: os.hostname(),
          label: os.hostname(),
          platform: process.platform,
          isCurrent: true,
          localToolPermission: permission,
          isOnline: Boolean(provider.providerId),
          connected: Boolean(provider.providerId),
        },
      }),
      getLocalExecutionStatus: () => ({ connected: Boolean(provider.providerId), machineId, root, permission }),
    },
  };
}
