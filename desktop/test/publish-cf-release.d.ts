declare module '*publish-cf-release.mjs' {
  export const DELTA_MAGIC: Buffer;
  export const LEGACY_DELTA_MAGIC: Buffer;
  export const BUNDLE_MAGIC: Buffer;
  export function generateDeltaRaw(baseBuf: Buffer, targetBuf: Buffer, opts?: { cdcMask?: number }): Buffer;
  export function generateDelta(baseBuf: Buffer, targetBuf: Buffer, opts?: { cdcMask?: number }): Buffer;
  export function applyDeltaRaw(baseBuf: Buffer, raw: Buffer): Buffer;
  export function applyDelta(baseBuf: Buffer, deltaGzipBuf: Buffer): Buffer;
  export function computeBundleFingerprint(appDir: string): string;
  export function extractMacAppClean(zipPath: string, destDir: string): string;
  export function createRbBundlePatch(params: {
    baseAppDir: string;
    targetAppDir: string;
    fromVersion?: string;
    toVersion?: string;
    outPath?: string;
    deltaRatioThreshold?: number;
  }): {
    gzBuf: Buffer;
    manifest: {
      format: 'RBBUNDLE1';
      fromVersion?: string;
      toVersion?: string;
      baseFingerprint: string;
      targetFingerprint: string;
      ops: Array<Record<string, unknown>>;
    };
    rawSize: number;
    gzSize: number;
    sha256: string;
    stats: {
      deleted: number;
      symlinks: number;
      deltas: number;
      replaced: number;
      unchanged: number;
      deltaBytes: number;
      replaceBytes: number;
    };
  };
  export function runWithConcurrency<T, R>(
    items: T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>,
  ): Promise<R[]>;
  export function mergeNewerManifest(
    remoteManifest: Record<string, unknown> | null | undefined,
    localStateManifest: Record<string, unknown> | null | undefined,
  ): Record<string, unknown> | null;
  export function withManifestLock<T>(
    lockDir: string,
    fn: () => Promise<T>,
    opts?: { retryMs?: number; staleMs?: number; timeoutMs?: number },
  ): Promise<T>;
  export function renderLandingHtml(params: {
    domain: string;
    publishedAt: string;
    channel: string;
    releaseNotes?: string;
    android?: Record<string, unknown> | null;
    mac?: Record<string, unknown> | null;
    win?: Record<string, unknown> | null;
    linux?: Record<string, unknown> | null;
    ios?: Record<string, unknown> | null;
    host?: Record<string, unknown> | null;
    web?: Record<string, unknown> | null;
    hasSiteAssets?: boolean;
    assetHashes?: Record<string, string>;
  }): string;
}
