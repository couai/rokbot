export { buildRecreatedContainerConfig } from './updater/container-config.js';
export { fetchUpstreamImageDigest, parseImageRef } from './updater/registry.js';
export { BoxUpdaterService } from './updater/service.js';
export type {
  ApplyBoxUpdateResult,
  BoxUpdaterConfig,
  BoxUpdateStatus,
  DockerContainerConfig,
  DockerContainerInspect,
  DockerImageConfig,
  DockerRequestFn,
  ParsedImageRef,
} from './updater/types.js';
