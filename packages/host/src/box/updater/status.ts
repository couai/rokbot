import { sanitizeReleaseNotesByLocale } from '@rokbot/protocol';
import { normalizeDigest } from './registry.js';
import type { BoxUpdateStatus, BoxUpdaterConfig, PersistedBoxUpdaterState } from './types.js';

function compareSemver(a: string, b: string): number {
  const clean = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      ?.split('.')
      .map((n) => Number.parseInt(n, 10) || 0) ?? [0, 0, 0];
  const pa = clean(a);
  const pb = clean(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

export function readBoxManifest(boxManifest: Record<string, unknown> | null) {
  const manifestLatestObj =
    boxManifest?.latest && typeof boxManifest.latest === 'object'
      ? (boxManifest.latest as Record<string, unknown>)
      : null;
  const latestVersionRaw =
    (typeof boxManifest?.version === 'string' && boxManifest.version) ||
    (typeof boxManifest?.versionName === 'string' && boxManifest.versionName) ||
    (typeof manifestLatestObj?.version === 'string' && manifestLatestObj.version) ||
    null;
  const latestImageRaw =
    (typeof boxManifest?.image === 'string' && boxManifest.image) ||
    (typeof manifestLatestObj?.image === 'string' && manifestLatestObj.image) ||
    null;
  const manifestDigestRaw =
    normalizeDigest(typeof boxManifest?.imageDigest === 'string' ? boxManifest.imageDigest : null) ||
    normalizeDigest(typeof manifestLatestObj?.imageDigest === 'string' ? manifestLatestObj.imageDigest : null);
  const releaseNotes =
    (typeof boxManifest?.releaseNotes === 'string' && boxManifest.releaseNotes) ||
    (typeof boxManifest?.notes === 'string' && boxManifest.notes) ||
    (typeof manifestLatestObj?.notes === 'string' && manifestLatestObj.notes) ||
    null;
  const releaseNotesZh =
    (typeof boxManifest?.releaseNotesZh === 'string' && boxManifest.releaseNotesZh) ||
    (typeof manifestLatestObj?.releaseNotesZh === 'string' && manifestLatestObj.releaseNotesZh) ||
    null;
  const releaseNotesEn =
    (typeof boxManifest?.releaseNotesEn === 'string' && boxManifest.releaseNotesEn) ||
    (typeof manifestLatestObj?.releaseNotesEn === 'string' && manifestLatestObj.releaseNotesEn) ||
    null;
  const releaseNotesByLocale =
    sanitizeReleaseNotesByLocale(boxManifest?.releaseNotesByLocale ?? manifestLatestObj?.releaseNotesByLocale) ??
    null;
  const publishedAt =
    (typeof boxManifest?.publishedAt === 'string' && boxManifest.publishedAt) ||
    (typeof manifestLatestObj?.publishedAt === 'string' && manifestLatestObj.publishedAt) ||
    null;
  return {
    latestVersionRaw,
    latestImageRaw,
    manifestDigestRaw,
    releaseNotes,
    releaseNotesZh,
    releaseNotesEn,
    releaseNotesByLocale,
    publishedAt,
  };
}

interface BoxUpdateProbe {
  cfg: BoxUpdaterConfig;
  manifest: ReturnType<typeof readBoxManifest>;
  persisted: PersistedBoxUpdaterState;
  boxdHealth: { ok: boolean; version?: string; imageDigest?: string; imageVersion?: string };
  socketPath: string | null;
  dockerSocketAvailable: boolean;
  containerFound: boolean;
  containerId: string | null;
  containerName: string | null;
  currentImage: string | null;
  currentImageId: string | null;
  currentRepoDigests: string[];
  localTagImageId: string | null;
  configuredImage: string;
  remoteDigest: string | null;
  lastError: string | null;
  isLocalOnly: boolean;
  opts: { registryBaseOverride?: string };
  buildManualCommand(image: string, containerName: string | null): string;
}

export function buildBoxUpdateStatus(probe: BoxUpdateProbe): BoxUpdateStatus {
  const {
    cfg, persisted, boxdHealth, socketPath, dockerSocketAvailable, containerFound,
    containerId, containerName, currentImage, currentImageId, currentRepoDigests,
    localTagImageId, configuredImage, remoteDigest, lastError, isLocalOnly, opts, buildManualCommand,
  } = probe;
  const {
    latestVersionRaw, latestImageRaw, releaseNotes, releaseNotesZh, releaseNotesEn,
    releaseNotesByLocale, publishedAt,
  } = probe.manifest;
  const normalizedRepoDigests = currentRepoDigests
    .map((d) => normalizeDigest(d))
    .filter((d): d is string => Boolean(d));
  const currentDigest =
    normalizedRepoDigests[0] ||
    normalizeDigest(boxdHealth.imageDigest) ||
    normalizeDigest(persisted.lastAppliedDigest) ||
    null;
  const digestCheckUnavailable = Boolean(
    remoteDigest && normalizedRepoDigests.length === 0 && currentDigest === null,
  );
  const switchedToUpstreamImage = Boolean(
    remoteDigest &&
      containerFound &&
      normalizedRepoDigests.length === 0 &&
      currentDigest === null &&
      currentImage &&
      currentImage !== configuredImage,
  );
  const digestMatchesUpstream = Boolean(
    remoteDigest &&
      !switchedToUpstreamImage &&
      ((normalizedRepoDigests.length > 0 && normalizedRepoDigests.includes(remoteDigest)) ||
        (normalizedRepoDigests.length === 0 && currentDigest !== null && currentDigest === remoteDigest)),
  );

  let updateAvailable = false;
  let updateReason: BoxUpdateStatus['updateReason'] = null;

  if (
    remoteDigest &&
    !digestMatchesUpstream &&
    (normalizedRepoDigests.length > 0 || currentDigest !== null || switchedToUpstreamImage)
  ) {
    updateAvailable = true;
    updateReason = 'upstream_image_digest_changed';
  } else if (
    localTagImageId &&
    currentImageId &&
    localTagImageId !== currentImageId
  ) {
    updateAvailable = true;
    updateReason = 'local_image_rebuilt';
  } else if (
    !digestMatchesUpstream &&
    latestVersionRaw &&
    ((boxdHealth.imageVersion && compareSemver(latestVersionRaw, boxdHealth.imageVersion) > 0) ||
      (!boxdHealth.imageVersion &&
        persisted.lastAppliedVersion &&
        compareSemver(latestVersionRaw, persisted.lastAppliedVersion) > 0))
  ) {
    updateAvailable = true;
    updateReason = 'cloud_manifest_update';
  }

  const configuredContainerName = cfg.containerName || null;
  const reportedContainerName = dockerSocketAvailable
    ? containerName
    : (containerName ?? configuredContainerName);
  const canAutoApply = dockerSocketAvailable && containerFound;
  let unavailableReason: string | null = null;
  if (!dockerSocketAvailable) {
    unavailableReason = '未检测到 Docker Socket（可在容器挂载 /var/run/docker.sock:/var/run/docker.sock 开启一键更新）';
  } else if (!containerFound) {
    unavailableReason = '未找到正在运行的本地 Box 容器';
  }

  return {
    configuredImage,
    containerName: reportedContainerName,
    containerId,
    containerFound,
    boxReachable: boxdHealth.ok,
    dockerSocketPath: socketPath,
    dockerSocketAvailable,
    currentImage,
    currentImageId,
    currentDigest,
    digestCheckUnavailable,
    localTagImageId,
    currentBoxdVersion: boxdHealth.version ?? null,
    currentImageVersion: boxdHealth.imageVersion ?? persisted.lastAppliedVersion ?? null,
    remoteDigest,
    latestVersion: latestVersionRaw,
    latestImage: cfg.upstreamImage ? configuredImage : (latestImageRaw ?? (remoteDigest ? configuredImage : null)),
    releaseNotes,
    releaseNotesZh,
    releaseNotesEn,
    releaseNotesByLocale,
    publishedAt,
    updateAvailable,
    updateReason,
    canAutoApply,
    unavailableReason,
    manualCommand: buildManualCommand(configuredImage, containerName ?? configuredContainerName),
    lastError,
    checkedAt: new Date().toISOString(),
    isLocalOnlyTag: isLocalOnly && !opts.registryBaseOverride,
  };
}
