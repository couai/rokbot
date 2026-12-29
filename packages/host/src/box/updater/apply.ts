import { badRequest, HttpError } from '../../util/http.js';
import type { ApplyBoxUpdateResult, BoxUpdateStatus, PersistedBoxUpdaterState } from './types.js';

export function assertBoxCanUpdate(status: BoxUpdateStatus): asserts status is BoxUpdateStatus & {
  dockerSocketPath: string;
  containerId: string;
  containerName: string;
} {
  if (!status.dockerSocketAvailable || !status.dockerSocketPath) {
    throw badRequest(status.unavailableReason || 'Docker socket unavailable for Box update');
  }
  if (!status.containerFound || !status.containerId || !status.containerName) {
    throw badRequest('No local Box container found to update');
  }
}

type PublishEvent = (payload: Record<string, unknown>) => void;

interface RollbackOutcome {
  origName: string;
  backupName: string;
  renamedToBackup: boolean;
  renameRestored: boolean;
  oldStarted: boolean;
  rollbackErrors: string[];
}

export function reportBoxRollback(err: unknown, outcome: RollbackOutcome, publish: PublishEvent): never {
  const { origName, backupName, renamedToBackup, renameRestored, oldStarted, rollbackErrors } = outcome;
  const msg = err instanceof Error ? err.message : String(err);
  const rollbackSucceeded = renameRestored && oldStarted && rollbackErrors.length === 0;
  if (rollbackSucceeded) {
    publish({
      phase: 'rolled_back',
      containerName: origName,
      error: msg,
      at: new Date().toISOString(),
    });
    throw new HttpError(502, `Box 镜像更新失败（已自动回滚至旧版 Box 容器）: ${msg}`);
  }

  const rollbackDetail = rollbackErrors.join('; ');
  console.warn(
    `[rokbot-host] box updater: rollback failed for ${origName}${renamedToBackup ? ` (backup ${backupName})` : ''}: ${rollbackDetail}`,
  );
  publish({
    phase: 'rollback_failed',
    containerName: origName,
    ...(renamedToBackup ? { backupContainerName: backupName } : {}),
    error: msg,
    rollbackError: rollbackDetail,
    at: new Date().toISOString(),
  });
  throw new HttpError(
    502,
    `Box 镜像更新失败且自动回滚失败（原容器${renamedToBackup ? `备份名 ${backupName}` : ` ${origName}`}，请手动检查 Docker 容器）: ${msg}; rollback: ${rollbackDetail}`,
  );
}

interface AppliedImage {
  origName: string;
  targetImage: string;
  previousImageId: string | null;
  newImageId: string | null;
  newDigest: string | null;
  pulled: boolean;
  status: BoxUpdateStatus;
}

// The replacement is already healthy. Persistence is best-effort from here on.
export function finishBoxUpdate(
  image: AppliedImage,
  actions: {
    saveState(state: PersistedBoxUpdaterState): void;
    invalidateCache(): void;
    publish: PublishEvent;
  },
): ApplyBoxUpdateResult {
  const { origName, targetImage, previousImageId, newImageId, newDigest, pulled, status } = image;
  const updatedAt = new Date().toISOString();
  try {
    actions.saveState({
      lastAppliedDigest: newDigest,
      lastAppliedImageId: newImageId,
      lastAppliedVersion: status.latestVersion ?? status.currentImageVersion ?? null,
      lastAppliedAt: updatedAt,
      lastStatus: null,
    });
  } catch (saveErr) {
    console.warn(
      '[rokbot-host] box updater: failed to persist updater state after update:',
      saveErr instanceof Error ? saveErr.message : String(saveErr),
    );
  }
  actions.invalidateCache();

  actions.publish({
    phase: 'updated',
    containerName: origName,
    targetImage,
    newImageId,
    newDigest,
    at: updatedAt,
  });

  return {
    ok: true,
    containerName: origName,
    targetImage,
    previousImageId,
    newImageId,
    newDigest,
    pulled,
    rolledBack: false,
    updatedAt,
  };
}
