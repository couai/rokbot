import type { DockerContainerInspect, DockerImageConfig } from './types.js';

const STRIPPED_BAKED_ENV_NAMES = new Set(['BOXD_IMAGE_VERSION', 'BOXD_IMAGE_DIGEST']);

function isStrippedBakedEnv(entry: string): boolean {
  const eqIdx = entry.indexOf('=');
  const key = eqIdx >= 0 ? entry.slice(0, eqIdx) : entry;
  return STRIPPED_BAKED_ENV_NAMES.has(key);
}

function stringArraysEqual(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function buildRecreatedContainerConfig(
  oldInsp: Pick<DockerContainerInspect, 'Id' | 'Config'>,
  targetImage: string,
  oldImageConfig?: DockerImageConfig | null,
): Record<string, unknown> {
  const nextConfig: Record<string, unknown> = {
    ...(oldInsp.Config ?? {}),
    Image: targetImage,
  };

  if (Array.isArray(oldInsp.Config?.Env)) {
    const oldImageEnvSet = new Set(Array.isArray(oldImageConfig?.Env) ? oldImageConfig.Env : []);
    const filteredEnv = oldInsp.Config.Env.filter(
      (entry) => !isStrippedBakedEnv(entry) && !oldImageEnvSet.has(entry),
    );
    if (filteredEnv.length > 0) {
      nextConfig.Env = filteredEnv;
    } else {
      delete nextConfig.Env;
    }
  }

  const autoHostname = oldInsp.Id ? oldInsp.Id.slice(0, 12) : '';
  if (autoHostname && typeof nextConfig.Hostname === 'string' && nextConfig.Hostname === autoHostname) {
    delete nextConfig.Hostname;
  }

  if (stringArraysEqual(oldInsp.Config?.Cmd, oldImageConfig?.Cmd)) {
    delete nextConfig.Cmd;
  }
  if (stringArraysEqual(oldInsp.Config?.Entrypoint, oldImageConfig?.Entrypoint)) {
    delete nextConfig.Entrypoint;
  }

  return nextConfig;
}

export function buildContainerCreateBody(
  oldInsp: DockerContainerInspect,
  targetImage: string,
  oldImageConfig: DockerImageConfig | null,
): Record<string, unknown> {
  const newConfig = buildRecreatedContainerConfig(oldInsp, targetImage, oldImageConfig);
  // Preserve mounts, binds, port bindings, shm, restart policy, extra hosts, resource limits.
  const hostConfig: Record<string, unknown> = { ...(oldInsp.HostConfig ?? {}) };
  const networks = oldInsp.NetworkSettings?.Networks ?? {};
  const endpointsConfig: Record<string, Record<string, unknown>> = {};
  for (const [netName, netVal] of Object.entries(networks)) {
    endpointsConfig[netName] = {
      ...(Array.isArray(netVal.Aliases) ? { Aliases: netVal.Aliases } : {}),
      ...(netVal.IPAMConfig ? { IPAMConfig: netVal.IPAMConfig } : {}),
    };
  }
  return {
    ...newConfig,
    HostConfig: hostConfig,
    ...(Object.keys(endpointsConfig).length > 0
      ? { NetworkingConfig: { EndpointsConfig: endpointsConfig } }
      : {}),
  };
}
