export interface BoxUpdaterConfig {
  upstreamImage: string;
  containerName: string;
  autoCheck: boolean;
  updatedAt: string;
}

export interface ParsedImageRef {
  raw: string;
  registry: string;
  registryHost: string;
  repository: string;
  tag: string;
  digest: string | null;
  isLocalOnly: boolean;
}

export interface BoxUpdateStatus {
  configuredImage: string;
  containerName: string | null;
  containerId: string | null;
  containerFound: boolean;
  boxReachable: boolean;
  dockerSocketPath: string | null;
  dockerSocketAvailable: boolean;
  currentImage: string | null;
  currentImageId: string | null;
  currentDigest: string | null;
  digestCheckUnavailable: boolean;
  localTagImageId: string | null;
  currentBoxdVersion: string | null;
  currentImageVersion: string | null;
  remoteDigest: string | null;
  latestVersion: string | null;
  latestImage: string | null;
  releaseNotes: string | null;
  releaseNotesZh?: string | null;
  releaseNotesEn?: string | null;
  releaseNotesByLocale?: Record<string, string> | null;
  publishedAt: string | null;
  updateAvailable: boolean;
  updateReason:
    | 'upstream_image_digest_changed'
    | 'local_image_rebuilt'
    | 'cloud_manifest_update'
    | null;
  canAutoApply: boolean;
  unavailableReason: string | null;
  manualCommand: string;
  lastError: string | null;
  checkedAt: string | null;
  isLocalOnlyTag: boolean;
}

export interface ApplyBoxUpdateResult {
  ok: true;
  containerName: string;
  targetImage: string;
  previousImageId: string | null;
  newImageId: string | null;
  newDigest: string | null;
  pulled: boolean;
  rolledBack: boolean;
  updatedAt: string;
}

export interface DockerContainerSummary {
  Id: string;
  Names?: string[];
  Image?: string;
  ImageID?: string;
  State?: string;
  Status?: string;
  Labels?: Record<string, string>;
}

export interface DockerImageConfig {
  Env?: string[] | null;
  Cmd?: string[] | null;
  Entrypoint?: string[] | null;
  [key: string]: unknown;
}

export interface DockerContainerConfig {
  Image?: string;
  Hostname?: string;
  Env?: string[] | null;
  Cmd?: string[] | null;
  Entrypoint?: string[] | null;
  Labels?: Record<string, string>;
  [key: string]: unknown;
}

export interface DockerContainerInspect {
  Id: string;
  Name: string;
  Image: string;
  State?: { Running?: boolean; Status?: string; Health?: { Status?: string } };
  Config?: DockerContainerConfig;
  HostConfig?: Record<string, unknown>;
  NetworkSettings?: {
    Networks?: Record<string, Record<string, unknown>>;
  };
}

export interface DockerImageInspect {
  Id: string;
  RepoTags?: string[];
  RepoDigests?: string[];
  Config?: DockerImageConfig;
}

export type DockerRequestFn = (
  method: string,
  apiPath: string,
  opts?: { body?: unknown; timeoutMs?: number; rawStream?: boolean },
) => Promise<{ status: number; text: string }>;

export interface PersistedBoxUpdaterState {
  lastAppliedDigest?: string | null;
  lastAppliedImageId?: string | null;
  lastAppliedVersion?: string | null;
  lastAppliedAt?: string | null;
  lastStatus?: BoxUpdateStatus | null;
}
