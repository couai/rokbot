const patchedRawBridges = new WeakSet();
const patchedUserComputers = new WeakSet();

function patchRawLocalExecBridge(bridge, defaultMachineId) {
  if (!bridge || typeof bridge.resolveProvider !== 'function' || typeof bridge.requireProvider !== 'function') {
    return false;
  }
  if (patchedRawBridges.has(bridge)) return true;
  patchedRawBridges.add(bridge);

  const origResolveProvider = bridge.resolveProvider.bind(bridge);
  const origRequireProvider = bridge.requireProvider.bind(bridge);
  const origRouteLabel = typeof bridge.routeLabel === 'function' ? bridge.routeLabel.bind(bridge) : undefined;
  const origGetProviderInfo = typeof bridge.getProviderInfo === 'function' ? bridge.getProviderInfo.bind(bridge) : undefined;

  bridge.resolveProvider = function resolveProvider(computerId, live) {
    if (computerId === undefined && defaultMachineId !== undefined) {
      const preferred = origResolveProvider(defaultMachineId, live);
      if (preferred !== undefined) return preferred;
    }
    return origResolveProvider(computerId, live);
  };

  bridge.requireProvider = function requireProvider(computerId, gate, allowImplicitSelection = false, ownerUserId = gate?.ownerUserId) {
    if (computerId === undefined) {
      if (defaultMachineId !== undefined) {
        const allScoped = bridge.liveProviders(ownerUserId);
        const live = gate?.site === 'messages-op'
          ? allScoped.filter(provider => provider.messagesOp === true)
          : allScoped;
        const preferred = origResolveProvider(defaultMachineId, live);
        if (preferred !== undefined) return preferred;
        return origRequireProvider(undefined, gate, false, ownerUserId);
      }
      return origRequireProvider(undefined, gate, false, ownerUserId);
    }
    return origRequireProvider(computerId, gate, allowImplicitSelection, ownerUserId);
  };

  if (origRouteLabel) {
    bridge.routeLabel = function routeLabel(computerId, ownerUserId) {
      if (computerId === undefined && defaultMachineId !== undefined && bridge.hasComputerId?.(defaultMachineId, ownerUserId)) {
        return origRouteLabel(defaultMachineId, ownerUserId);
      }
      return origRouteLabel(computerId, ownerUserId);
    };
  }

  if (origGetProviderInfo) {
    bridge.getProviderInfo = function getProviderInfo(computerId, ownerUserId) {
      if (computerId === undefined && defaultMachineId !== undefined && bridge.hasComputerId?.(defaultMachineId, ownerUserId)) {
        return origGetProviderInfo(defaultMachineId, ownerUserId);
      }
      return origGetProviderInfo(computerId, ownerUserId);
    };
  }

  return true;
}

/**
 * Pin implicit (unspecified machineId) local-exec routing to a configured default machine,
 * and disallow silent random selection when multiple machines exist without a default.
 * Works with both the SandLocalExecBridge instance and the local-exec extension facade
 * returned by host.getLocalExecBridge().
 */
export function installDefaultMachineRouting(localExec, rawDefaultMachineId) {
  const defaultMachineId = typeof rawDefaultMachineId === 'string' && rawDefaultMachineId.trim().length > 0
    ? rawDefaultMachineId.trim()
    : undefined;
  if (!localExec) return defaultMachineId;

  const isRawBridge = patchRawLocalExecBridge(localExec, defaultMachineId);

  let rawPatched = isRawBridge;
  const origResolve = localExec.userComputers?.resolve?.bind(localExec.userComputers);
  const ensureRawBridgePatched = () => {
    if (rawPatched) return true;
    try {
      const list = localExec.userComputers?.list?.() ?? [];
      for (const computer of list) {
        const resolved = origResolve?.(computer.id);
        const rawBridge = resolved?.box?.bridge;
        if (rawBridge && patchRawLocalExecBridge(rawBridge, defaultMachineId)) {
          rawPatched = true;
          return true;
        }
      }
    } catch {
      // Ignore until a provider registers.
    }
    return false;
  };

  if (localExec.userComputers && typeof origResolve === 'function' && !patchedUserComputers.has(localExec.userComputers)) {
    patchedUserComputers.add(localExec.userComputers);
    localExec.userComputers.resolve = function resolve(id, scope) {
      ensureRawBridgePatched();
      if (id === undefined && defaultMachineId !== undefined) {
        const preferred = origResolve(defaultMachineId, scope);
        if (preferred !== undefined) return preferred;
      }
      return origResolve(id, scope);
    };
  }

  if (typeof localExec.userComputersForOwner === 'function') {
    const origForOwner = localExec.userComputersForOwner.bind(localExec);
    localExec.userComputersForOwner = function userComputersForOwner(ownerUserId) {
      const uc = origForOwner(ownerUserId);
      if (uc && typeof uc.resolve === 'function' && !patchedUserComputers.has(uc)) {
        patchedUserComputers.add(uc);
        const origScopedResolve = uc.resolve.bind(uc);
        uc.resolve = function resolve(id, scope) {
          ensureRawBridgePatched();
          if (id === undefined && defaultMachineId !== undefined) {
            const preferred = origScopedResolve(defaultMachineId, scope);
            if (preferred !== undefined) return preferred;
          }
          return origScopedResolve(id, scope);
        };
      }
      return uc;
    };
  }

  if (isRawBridge) {
    return defaultMachineId;
  }

  if (typeof localExec.registerProvider === 'function') {
    const origRegister = localExec.registerProvider.bind(localExec);
    localExec.registerProvider = function registerProvider(sendFrame) {
      const unregister = origRegister(sendFrame);
      ensureRawBridgePatched();
      return unregister;
    };
  }

  if (typeof localExec.submitResponses === 'function') {
    const origSubmit = localExec.submitResponses.bind(localExec);
    localExec.submitResponses = function submitResponses(batch) {
      const result = origSubmit(batch);
      ensureRawBridgePatched();
      return result;
    };
  }

  if (localExec.box && typeof localExec.box.ensureReady === 'function') {
    const origEnsureReady = localExec.box.ensureReady.bind(localExec.box);
    localExec.box.ensureReady = async function ensureReady(ctx, agentId) {
      ensureRawBridgePatched();
      const ready = await origEnsureReady(ctx, agentId);
      const rawBridge = ready?.remoteAccessor?.execManager?.bridge;
      if (rawBridge) {
        rawPatched = patchRawLocalExecBridge(rawBridge, defaultMachineId) || rawPatched;
      }
      return ready;
    };
  }

  ensureRawBridgePatched();
  return defaultMachineId;
}

const VALID_PERMISSIONS = new Set(['ask', 'always', 'never']);

function capPermission(value, ceiling) {
  const perm = VALID_PERMISSIONS.has(value) ? value : 'ask';
  if (ceiling === 'never') return 'never';
  if (ceiling === 'ask' && perm === 'always') return 'ask';
  return perm;
}

/** Report the original bridge's registered/live machines to its parent process. */
export function observeHostComputers(bridge, { send, intervalMs = 5000, getPermissions } = {}) {
  if (!send && !process.send) return { bridge, refresh() {}, close() {} };
  send ??= value => {
    if (process.connected) process.send(value, () => {});
  };
  let publishing = false;
  const publish = async () => {
    if (publishing) return;
    publishing = true;
    try {
      let perms = null;
      if (typeof getPermissions === 'function') {
        try { perms = await getPermissions(); } catch {}
      }
      const ceiling = VALID_PERMISSIONS.has(perms?.ceiling) ? perms.ceiling : undefined;
      const defaultPermission = VALID_PERMISSIONS.has(perms?.defaultPermission) ? perms.defaultPermission : undefined;
      const byMachine = perms?.byMachineId && typeof perms.byMachineId === 'object' ? perms.byMachineId : null;
      const rawComputers = typeof bridge.listComputers === 'function'
        ? bridge.listComputers()
        : bridge.userComputers.list();
      const computers = rawComputers.map(({ id, label, connected, ownerUserId }) => {
        const rawPerm = VALID_PERMISSIONS.has(byMachine?.[id]) ? byMachine[id] : defaultPermission;
        const localToolPermission = rawPerm !== undefined ? capPermission(rawPerm, ceiling) : undefined;
        return {
          id, label, connected: connected === true,
          platform: id.startsWith('mac-') ? 'darwin' : id.startsWith('win-') ? 'win32' : 'unknown',
          capabilities: ['exec', 'files'],
          ...(ownerUserId ? { ownerUserId } : {}),
          ...(localToolPermission !== undefined ? { localToolPermission } : {}),
        };
      });
      send({ type: 'local-computers', available: true, computers });
    } catch {
      send({ type: 'local-computers', available: false, computers: [] });
    } finally {
      publishing = false;
    }
  };
  const timer = setInterval(() => void publish(), intervalMs);
  timer.unref();
  void publish();
  return {
    refresh: () => void publish(),
    bridge: {
      ...bridge,
      registerProvider(sendFrame) {
        const unregister = bridge.registerProvider(sendFrame);
        void publish();
        return () => { unregister(); void publish(); };
      },
      submitResponses(batch) {
        const result = bridge.submitResponses(batch);
        void publish();
        return result;
      },
    },
    close() {
      clearInterval(timer);
      send({ type: 'local-computers', available: false, computers: [] });
    },
  };
}
