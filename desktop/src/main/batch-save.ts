import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Sanitizes a user/host-supplied filename into a safe single basename and
 * guarantees uniqueness within `usedNames` (case-insensitive).
 */
export function sanitizeBatchFileName(raw: string, usedNames: Set<string>, index: number): string {
  const base = path.basename((raw || '').replace(/\\/g, '/')).trim();
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\.+$/g, '')
    .trim();
  const fallback = `image-${index + 1}.png`;
  const effective = !cleaned || cleaned === '.' || cleaned === '..' ? fallback : cleaned;
  const dotIdx = effective.lastIndexOf('.');
  const stem = (dotIdx > 0 ? effective.slice(0, dotIdx) : effective).slice(0, 180) || `image-${index + 1}`;
  const ext = dotIdx > 0 ? effective.slice(dotIdx).slice(0, 20) : '';

  let candidate = `${stem}${ext}`;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${stem}-${suffix}${ext}`;
    suffix += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Resolves a non-colliding file path inside `targetDir` so batch saving never
 * overwrites existing files in the user's chosen folder.
 */
export async function pickAvailableBatchPath(targetDir: string, sanitizedName: string): Promise<string> {
  const resolvedDir = path.resolve(targetDir);
  const dotIdx = sanitizedName.lastIndexOf('.');
  const stem = dotIdx > 0 ? sanitizedName.slice(0, dotIdx) : sanitizedName;
  const ext = dotIdx > 0 ? sanitizedName.slice(dotIdx) : '';

  let suffix = 1;
  while (suffix < 10_000) {
    const fileName = suffix === 1 ? sanitizedName : `${stem}-${suffix}${ext}`;
    const fullPath = path.resolve(resolvedDir, fileName);
    if (path.dirname(fullPath) !== resolvedDir) {
      throw new Error('Invalid batch destination path');
    }
    try {
      await fs.access(fullPath);
      suffix += 1;
    } catch {
      return fullPath;
    }
  }
  throw new Error('Could not allocate unique destination filename');
}
