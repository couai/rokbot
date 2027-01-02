import fs from 'node:fs';
import path from 'node:path';

export function readHostPackageVersion(moduleUrl?: string): string {
  const baseUrl = moduleUrl ?? import.meta.url;
  const candidates: (string | URL)[] = moduleUrl
    ? [
        new URL('../package.json', baseUrl),
        new URL('../../package.json', baseUrl),
      ]
    : [
        new URL('../package.json', baseUrl),
        new URL('../../package.json', baseUrl),
        path.resolve(process.cwd(), 'package.json'),
        path.resolve(process.cwd(), 'packages/host/package.json'),
      ];
  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as { name?: string; version?: string };
      if (
        typeof parsed.version === 'string' &&
        parsed.version.trim() &&
        (!parsed.name || parsed.name === '@rokbot/host' || parsed.name === '@rokbot/host-native')
      ) {
        return parsed.version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return moduleUrl ? '0.0.0' : '0.1.13';
}

export const HOST_VERSION = `${readHostPackageVersion()}-native`;

export function resolveHostVersion(override?: string | null): string {
  if (typeof override === 'string' && override.trim()) {
    return override.trim();
  }
  return HOST_VERSION;
}
