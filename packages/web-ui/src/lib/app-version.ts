import pkg from '../../package.json';

declare const __ROKBOT_WEB_VERSION__: string | undefined;

const RAW_VERSION =
  typeof __ROKBOT_WEB_VERSION__ === 'string' && __ROKBOT_WEB_VERSION__.trim()
    ? __ROKBOT_WEB_VERSION__.trim()
    : typeof pkg?.version === 'string' && pkg.version.trim()
      ? pkg.version.trim()
      : '0.0.0';

/** Current Web UI version sourced dynamically from `@rokbot/web-ui/package.json`. */
export const WEB_UI_VERSION: string = RAW_VERSION;

export function parseSemverParts(version: string): [number, number, number] {
  const parts = version
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]!
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! > pb[i]! ? 1 : -1;
  }
  return 0;
}

/** Returns true when `remote` is a valid non-legacy version strictly newer than `current`. */
export function isNewerSemver(remote: string | null | undefined, current: string = WEB_UI_VERSION): boolean {
  const trimmed = typeof remote === 'string' ? remote.trim() : '';
  if (!trimmed || /^v?1\./i.test(trimmed)) return false;
  return compareSemver(trimmed, current) > 0;
}
