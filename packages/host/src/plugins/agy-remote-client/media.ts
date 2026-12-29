export const AGY_MAX_IMAGES_PER_MESSAGE = 8;
export const AGY_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const AGY_MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
export const AGY_SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
]);

export interface AgyImageMediaInput {
  mimeType: string;
  dataBase64: string;
  fileName?: string;
  sizeBytes?: number;
}

export function sniffAgyImageMime(buf: Buffer): string | null {
  if (!buf || buf.length < 4) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    return 'image/svg+xml';
  }
  return null;
}

export function detectAgyImageMime(buf: Buffer, fileNameOrPath?: string): { ok: true; mimeType: string } | { ok: false; error: string } {
  const sniffed = sniffAgyImageMime(buf);
  if (sniffed && AGY_SUPPORTED_IMAGE_MIMES.has(sniffed)) {
    return { ok: true, mimeType: sniffed };
  }
  const label = fileNameOrPath ? `"${fileNameOrPath}"` : 'image';
  const extMatch = typeof fileNameOrPath === 'string' ? /\.([a-z0-9]+)$/i.exec(fileNameOrPath.trim()) : null;
  const extNote = extMatch?.[1] ? ` (extension .${extMatch[1].toLowerCase()})` : '';
  return {
    ok: false,
    error: `Unsupported or invalid image file ${label}${extNote}: supported formats are PNG, JPEG, WebP, GIF, and SVG`,
  };
}

export function buildAgyMediaPayload(
  images: AgyImageMediaInput[] | undefined,
): Array<{ mimeType: string; inlineData: string; description?: string }> {
  if (!images || images.length === 0) return [];
  if (images.length > AGY_MAX_IMAGES_PER_MESSAGE) {
    throw new Error(
      `Too many images (${images.length} > max ${AGY_MAX_IMAGES_PER_MESSAGE} per message)`,
    );
  }
  let totalBytes = 0;
  return images.map((img, idx) => {
    const rawMime = String(img?.mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    if (!AGY_SUPPORTED_IMAGE_MIMES.has(mimeType)) {
      throw new Error(
        `images[${idx}] has unsupported MIME type "${rawMime || 'unknown'}" (supported: PNG, JPEG, WebP, GIF, SVG)`,
      );
    }
    const cleanB64 = String(img?.dataBase64 ?? '').replace(/\s+/g, '');
    if (!cleanB64) {
      throw new Error(`images[${idx}] has empty base64 image data`);
    }
    const approxBytes =
      typeof img.sizeBytes === 'number' && Number.isFinite(img.sizeBytes) && img.sizeBytes > 0
        ? img.sizeBytes
        : Buffer.from(cleanB64, 'base64').length;
    if (approxBytes <= 0) {
      throw new Error(`images[${idx}] decoded to empty image data`);
    }
    if (approxBytes > AGY_MAX_IMAGE_BYTES) {
      throw new Error(
        `images[${idx}]${img.fileName ? ` (${img.fileName})` : ''} exceeds ${Math.round(AGY_MAX_IMAGE_BYTES / (1024 * 1024))} MiB per-image limit (${(approxBytes / (1024 * 1024)).toFixed(2)} MiB)`,
      );
    }
    totalBytes += approxBytes;
    if (totalBytes > AGY_MAX_TOTAL_IMAGE_BYTES) {
      throw new Error(
        `Total image size exceeds ${Math.round(AGY_MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))} MiB limit (${(totalBytes / (1024 * 1024)).toFixed(2)} MiB)`,
      );
    }
    const desc = typeof img.fileName === 'string' && img.fileName.trim() ? img.fileName.trim().slice(0, 200) : '';
    return {
      mimeType,
      inlineData: cleanB64,
      ...(desc ? { description: desc } : {}),
    };
  });
}
