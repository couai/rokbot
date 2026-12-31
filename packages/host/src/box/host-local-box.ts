export { clearHostGuiCapabilityCache, detectHostGuiCapabilities, type HostGuiCapability } from './host-os-drivers.js';
export { HostLocalBoxClient } from './local/client.js';
export { DEFAULT_TIMEOUT_MS } from './local/exec.js';
export { sanitizeHostChildEnv } from './local/launch.js';
export {
  assertNotProtectedHostPath,
  isMacosTccProtectedPath,
  isSubPathOrSame,
  resolveLongestExistingRealPath,
} from './local/paths.js';
export type { BoxClientLike, HostIsolatedParentGuard, HostLocalBoxConfig } from './local/types.js';
