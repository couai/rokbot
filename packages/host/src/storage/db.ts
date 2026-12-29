import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openSqlite } from './schema.js';
import { SearchIndex } from './search.js';
import type { ProgressHooks } from './repos/context.js';
import { ensureR14SchemaAndIndexes, seedDefaults } from './db/bootstrap.js';
import type { RepositoryContext } from './db/repository-context.js';
import { usersDevicesQuotasMethods } from './db/users-devices-quotas.js';
import { agentsTraysMethods } from './db/agents-trays.js';
import { transcriptMethods } from './db/transcript.js';
import { settingsLocaleMethods } from './db/settings-locale.js';
import { tasksHabitsLibraryMethods } from './db/tasks-habits-library.js';
import { usageInboxMethods } from './db/usage-inbox.js';
import { orchestrationMethods } from './db/orchestration.js';
import { memoryV3Methods } from './db/memory-v3.js';

export * from './db-types.js';
export {
  DEFAULT_HOST_SETTINGS,
  USER_SCOPED_SETTING_KEYS,
  normalizeExecutionMode,
  normalizeAgentExecutionMode,
  resolveEffectiveExecutionMode,
  isLocalToolPermission,
  isValidMachinePermissionKey,
  sanitizeLocalToolPermissionMap,
  resolveLocalToolPermission,
  sanitizeSidebarSectionTitle,
  normalizeSidebarSections,
  normalizeCollapsedSectionIds,
  normalizeAvatarStyle,
  normalizeTaskStatus,
  formatTaskShortTitle,
} from './db-helpers.js';

const repositoryMethods = {
  ...usersDevicesQuotasMethods,
  ...agentsTraysMethods,
  ...transcriptMethods,
  ...settingsLocaleMethods,
  ...tasksHabitsLibraryMethods,
  ...usageInboxMethods,
  ...orchestrationMethods,
  ...memoryV3Methods,
};

type RepositoryMethods = typeof repositoryMethods;
export interface HostDatabase extends RepositoryMethods {}

export class HostDatabase {
  readonly db: Database.Database;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly agentsDir: string;
  readonly userMemoryDir: string;
  readonly voiceCacheDir: string;
  readonly linkPreviewCacheDir: string;
  readonly search: SearchIndex;
  readonly snapshotEpoch: number = Date.now();
  private snapshotSeqCounter = 0;

  onTaskCompleted?: ProgressHooks['onTaskCompleted'];
  getLiveWorkersForAgent?: ProgressHooks['getLiveWorkersForAgent'];
  getLiveBackgroundJobsForAgent?: ProgressHooks['getLiveBackgroundJobsForAgent'];
  getLiveStepForAgent?: ProgressHooks['getLiveStepForAgent'];

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.agentsDir = path.join(this.dataDir, 'agents');
    fs.mkdirSync(this.agentsDir, { recursive: true });
    this.userMemoryDir = path.join(this.dataDir, 'user-memory');
    fs.mkdirSync(this.userMemoryDir, { recursive: true });
    this.voiceCacheDir = path.join(this.dataDir, 'voice-cache');
    fs.mkdirSync(this.voiceCacheDir, { recursive: true });
    this.linkPreviewCacheDir = path.join(this.dataDir, 'link-preview-cache');
    fs.mkdirSync(this.linkPreviewCacheDir, { recursive: true });
    this.dbPath = path.join(this.dataDir, 'host.db');
    this.db = openSqlite(this.dbPath);
    this.search = new SearchIndex(this.db);
    this.ensureR14SchemaAndIndexes();
    this.seedDefaults();
    this.runMemoryV3MigrationIfNeeded();
  }

  private ensureR14SchemaAndIndexes(): void {
    ensureR14SchemaAndIndexes(this);
  }

  close(): void {
    this.db.close();
  }

  private seedDefaults(): void {
    seedDefaults(this);
  }

  nextSnapshotSeq(): number {
    return ++this.snapshotSeqCounter;
  }

  // Install once, with the same descriptors as ordinary class methods.
  // Calls keep the live database as their receiver, including inside transactions.
  static {
    const prototype: RepositoryContext = this.prototype;
    for (const [name, value] of Object.entries(repositoryMethods)) {
      Object.defineProperty(prototype, name, { value, writable: true, configurable: true });
    }
  }
}
