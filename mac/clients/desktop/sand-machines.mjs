/**
 * Builds the `getSandMachines` roster from Host `GET /local/computers`, merging the
 * local machine entry (when running on Desktop) with all other connected computers.
 */
const validPerm = value => (value === 'ask' || value === 'always' || value === 'never' ? value : null);

export async function fetchSandMachines({ request, command, signal, currentMachine = null } = {}) {
  const fallback = currentMachine ? [currentMachine] : [];
  if (typeof request !== 'function') {
    return { machines: fallback, currentMachineRemoved: false };
  }
  try {
    const [computersRes, settingsRes] = await Promise.allSettled([
      request('/local/computers', null, signal, 'GET'),
      typeof command === 'function' ? command('getHostSettings', {}, signal) : Promise.resolve(null),
    ]);
    if (computersRes.status !== 'fulfilled') {
      return { machines: fallback, currentMachineRemoved: false };
    }
    const data = computersRes.value;
    const hostSettings = settingsRes.status === 'fulfilled' && settingsRes.value && typeof settingsRes.value === 'object'
      ? settingsRes.value
      : null;
    const byMachine = hostSettings?.localToolPermissionByMachineId && typeof hostSettings.localToolPermissionByMachineId === 'object'
      ? hostSettings.localToolPermissionByMachineId
      : null;
    const ceiling = validPerm(hostSettings?.localToolPermissionCeiling);
    const fallbackPerm = validPerm(hostSettings?.localToolPermission);
    const applyCeiling = perm => {
      if (ceiling === 'never') return 'never';
      if (ceiling === 'ask' && perm === 'always') return 'ask';
      return perm;
    };

    const byId = new Map();
    if (currentMachine?.machineId) {
      byId.set(currentMachine.machineId, { ...currentMachine });
    }
    const items = Array.isArray(data?.computers) ? data.computers : [];
    for (const item of items) {
      if (!item || typeof item.id !== 'string' || !item.id) continue;
      const existing = byId.get(item.id);
      const isCurrent = Boolean(existing?.isCurrent || (currentMachine?.machineId && item.id === currentMachine.machineId));
      const connected = item.connected === true;
      const label = (typeof item.label === 'string' && item.label.trim()) || existing?.label || item.id;
      const resolvedPerm = isCurrent && validPerm(existing?.localToolPermission)
        ? existing.localToolPermission
        : (validPerm(byMachine?.[item.id])
          ?? validPerm(item.localToolPermission)
          ?? validPerm(existing?.localToolPermission)
          ?? fallbackPerm
          ?? 'ask');
      byId.set(item.id, {
        ...(existing ?? {}),
        machineId: item.id,
        name: label,
        label,
        platform: item.platform ?? existing?.platform ?? 'darwin',
        isCurrent,
        connected,
        isOnline: existing?.isOnline ?? connected,
        capabilities: Array.isArray(item.capabilities) ? item.capabilities : existing?.capabilities ?? [],
        localToolPermission: applyCeiling(resolvedPerm),
        ...(connected ? { lastRegisteredAtMs: existing?.lastRegisteredAtMs ?? Date.now() } : {}),
      });
    }
    return { machines: [...byId.values()], currentMachineRemoved: false };
  } catch {
    return { machines: fallback, currentMachineRemoved: false };
  }
}
