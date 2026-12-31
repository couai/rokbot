import zlib from 'node:zlib';

/**
 * Cleanroom ZIP archive reader and writer (STORE + DEFLATE via `node:zlib`)
 * with Zip-Slip path sanitization and decompression-bomb limits.
 */

export interface ZipInputEntry {
  name: string;
  data: Buffer | string;
  mtime?: Date;
}

export interface ZipParsedEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  readBuffer: () => Buffer;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosTimeDate(d: Date): { time: number; date: number } {
  const yr = Math.max(1980, d.getUTCFullYear());
  const date = ((yr - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1);
  return { time, date };
}

export function normalizeZipEntryName(raw: string): string {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) {
    throw new Error(`unsafe zip entry name: ${raw}`);
  }
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    throw new Error(`zip entry path traversal rejected: ${raw}`);
  }
  return parts.join('/');
}

/** Creates a valid ZIP archive buffer using DEFLATE (falling back to STORE when smaller). */
export function buildZipBuffer(entries: ZipInputEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const item of entries) {
    const safeName = normalizeZipEntryName(item.name);
    const nameBuf = Buffer.from(safeName, 'utf8');
    const raw = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data, 'utf8');
    const crc = crc32(raw);
    const deflated = raw.length > 0 ? zlib.deflateRawSync(raw, { level: 6 }) : raw;
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;
    const { time, date } = dosTimeDate(item.mtime ?? new Date());

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header sig
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(time, 10);
    localHeader.writeUInt16LE(date, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, payload);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0); // central dir sig
    cdHeader.writeUInt16LE(20, 4); // version made by
    cdHeader.writeUInt16LE(20, 6); // version needed
    cdHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt16LE(time, 12);
    cdHeader.writeUInt16LE(date, 14);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(payload.length, 20);
    cdHeader.writeUInt32LE(raw.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(0, 38);
    cdHeader.writeUInt32LE(localOffset, 42);

    centralParts.push(cdHeader, nameBuf);
    localOffset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/** Parses central directory records of a ZIP buffer and validates each entry lazily. */
export function parseZipBuffer(
  zipBuf: Buffer,
  opts: { maxEntries?: number; maxTotalUncompressedBytes?: number; maxEntryBytes?: number } = {},
): ZipParsedEntry[] {
  const maxEntries = opts.maxEntries ?? 2000;
  const maxTotal = opts.maxTotalUncompressedBytes ?? 128 * 1024 * 1024;
  const maxEntry = opts.maxEntryBytes ?? 32 * 1024 * 1024;

  // Scan backwards for End-of-Central-Directory (PK\x05\x06)
  let eocdOffset = -1;
  const minScan = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minScan; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('invalid ZIP archive: missing EOCD');
  }

  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10);
  if (entryCount > maxEntries) {
    throw new Error(`ZIP exceeds maximum entry count (${maxEntries})`);
  }
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + entryCount * 46 > zipBuf.length) {
    throw new Error('corrupt ZIP central directory');
  }

  const results: ZipParsedEntry[] = [];
  let cursor = cdOffset;
  let declaredTotal = 0;
  let actualTotalInflated = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > zipBuf.length || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('invalid ZIP central directory header');
    }
    const method = zipBuf.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);

    const rawName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    // Directory markers end with `/`
    if (rawName.endsWith('/')) continue;
    const safeName = normalizeZipEntryName(rawName);
    if (uncompressedSize > maxEntry) {
      throw new Error(`ZIP entry too large (${safeName})`);
    }
    declaredTotal += uncompressedSize;
    if (declaredTotal > maxTotal) {
      throw new Error('ZIP uncompressed size limit exceeded');
    }

    results.push({
      name: safeName,
      method,
      compressedSize,
      uncompressedSize,
      crc32: expectedCrc,
      readBuffer: () => {
        if (localOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
          throw new Error(`invalid local header for ${safeName}`);
        }
        const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
        const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + lNameLen + lExtraLen;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > zipBuf.length) {
          throw new Error(`truncated ZIP entry ${safeName}`);
        }
        const remaining = maxTotal - actualTotalInflated;
        if (remaining < 0) {
          throw new Error('ZIP uncompressed size limit exceeded');
        }
        const compSlice = zipBuf.subarray(dataStart, dataEnd);
        let rawOut: Buffer;
        if (method === 0) {
          if (compSlice.length > maxEntry) {
            throw new Error(`decompressed ZIP entry exceeds limit (${safeName})`);
          }
          if (compSlice.length > remaining) {
            throw new Error('ZIP uncompressed size limit exceeded');
          }
          rawOut = Buffer.from(compSlice);
        } else if (method === 8) {
          // Enforce cumulative cap during inflation so spoofed uncompressedSize=0 bombs abort early
          const entryCap = Math.max(1, Math.min(maxEntry, remaining + 1));
          try {
            rawOut = zlib.inflateRawSync(compSlice, { maxOutputLength: entryCap });
          } catch (err) {
            if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') {
              if (remaining + 1 <= maxEntry) {
                throw new Error('ZIP uncompressed size limit exceeded');
              }
              throw new Error(`decompressed ZIP entry exceeds limit (${safeName})`);
            }
            throw err;
          }
        } else {
          throw new Error(`unsupported ZIP compression method ${method} for ${safeName}`);
        }
        if (rawOut.length > maxEntry) {
          throw new Error(`decompressed ZIP entry exceeds limit (${safeName})`);
        }
        actualTotalInflated += rawOut.length;
        if (actualTotalInflated > maxTotal) {
          throw new Error('ZIP uncompressed size limit exceeded');
        }
        return rawOut;
      },
    });
  }

  return results;
}
