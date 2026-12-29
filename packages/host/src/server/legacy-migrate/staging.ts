import fs from 'node:fs';
import { uuid } from '../../util/ids.js';
import type { LegacyHostMigrationBundle } from './bundle.js';

const STAGING_TTL_MS = 15 * 60 * 1000;
const STAGING_MAX_ENTRIES = 8;

interface StagedEntry {
  id: string;
  ownerUserId: string;
  bundle: LegacyHostMigrationBundle;
  tempDirs: string[];
  createdAtMs: number;
}

export class LegacyMigrationStagingStore {
  private readonly entries = new Map<string, StagedEntry>();

  put(ownerUserId: string, bundle: LegacyHostMigrationBundle, tempDirs: string[] = []): string {
    this.gc();
    while (this.entries.size >= STAGING_MAX_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.remove(oldestKey);
    }
    const id = `lmig-${uuid().slice(0, 12)}`;
    this.entries.set(id, {
      id,
      ownerUserId,
      bundle,
      tempDirs,
      createdAtMs: Date.now(),
    });
    return id;
  }

  get(id: string, ownerUserId: string): StagedEntry | null {
    this.gc();
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.ownerUserId !== ownerUserId) return null;
    return entry;
  }

  remove(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    for (const d of entry.tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }

  gc(): void {
    const cutoff = Date.now() - STAGING_TTL_MS;
    for (const [id, entry] of this.entries.entries()) {
      if (entry.createdAtMs < cutoff) {
        this.remove(id);
      }
    }
  }
}

export const globalLegacyMigrationStaging = new LegacyMigrationStagingStore();
