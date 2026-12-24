import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pickAvailableBatchPath, sanitizeBatchFileName } from '../src/main/batch-save.js';
import { IPC_ARG_SCHEMAS } from '../src/main/ipc-security.js';
import { IPC } from '../src/shared/ipc-channels.js';

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('r59 desktop batch image save IPC and filename safety', () => {
  it('validates FILES_SAVE_BATCH payloads and rejects empty or oversized lists', () => {
    const schema = IPC_ARG_SCHEMAS[IPC.FILES_SAVE_BATCH];
    expect(
      schema.safeParse({
        files: [{ defaultName: 'shot.png', dataBase64: 'AAAA' }],
      }).success,
    ).toBe(true);
    expect(schema.safeParse({ files: [] }).success).toBe(false);
    expect(
      schema.safeParse({
        files: Array.from({ length: 201 }, (_, i) => ({
          defaultName: `img-${i}.png`,
          dataBase64: 'AA==',
        })),
      }).success,
    ).toBe(false);
  });

  it('sanitizes traversal/illegal filenames and avoids overwriting existing files', async () => {
    const used = new Set<string>();
    expect(sanitizeBatchFileName('../../evil:name?.png', used, 0)).toBe('evil_name_.png');
    expect(sanitizeBatchFileName('evil:name?.png', used, 1)).toBe('evil_name_-2.png');
    expect(sanitizeBatchFileName('..', used, 2)).toBe('image-3.png');

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-r59-batch-'));
    tmpDirs.push(dir);
    await fs.writeFile(path.join(dir, 'photo.png'), 'existing');
    const resolved = await pickAvailableBatchPath(dir, 'photo.png');
    expect(path.basename(resolved)).toBe('photo-2.png');
    expect(path.dirname(resolved)).toBe(path.resolve(dir));
  });
});
