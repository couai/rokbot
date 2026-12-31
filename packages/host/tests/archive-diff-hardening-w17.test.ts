import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { computeUnifiedDiff } from '../src/util/diff.js';
import {
  extractDocumentText,
  extractDocxText,
  extractPptxText,
  extractXlsxText,
} from '../src/util/doc-extract.js';
import { extractTarArchiveToDir, extractTarFileToDir } from '../src/util/tar.js';
import { buildZipBuffer, parseZipBuffer } from '../src/util/zip.js';

function spoofZipUncompressedSizesToZero(zipBuf: Buffer): Buffer {
  const patched = Buffer.from(zipBuf);
  let cursor = 0;
  // Patch local file headers (PK\x03\x04) and central directory headers (PK\x01\x02)
  while (cursor + 4 <= patched.length) {
    const sig = patched.readUInt32LE(cursor);
    if (sig === 0x04034b50 && cursor + 30 <= patched.length) {
      const compSize = patched.readUInt32LE(cursor + 18);
      const nameLen = patched.readUInt16LE(cursor + 26);
      const extraLen = patched.readUInt16LE(cursor + 28);
      patched.writeUInt32LE(0, cursor + 22);
      cursor += 30 + nameLen + extraLen + compSize;
      continue;
    }
    if (sig === 0x02014b50 && cursor + 46 <= patched.length) {
      const nameLen = patched.readUInt16LE(cursor + 28);
      const extraLen = patched.readUInt16LE(cursor + 30);
      const commentLen = patched.readUInt16LE(cursor + 32);
      patched.writeUInt32LE(0, cursor + 24);
      cursor += 46 + nameLen + extraLen + commentLen;
      continue;
    }
    break;
  }
  return patched;
}

function buildRawStoreZipWithSpoofedZeroSize(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8); // STORE
    lh.writeUInt32LE(item.data.length, 18);
    lh.writeUInt32LE(0, 22); // spoofed uncompressedSize: 0
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, item.data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10); // STORE
    cd.writeUInt32LE(item.data.length, 20);
    cd.writeUInt32LE(0, 24); // spoofed uncompressedSize: 0
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(localOffset, 42);
    centralParts.push(cd, nameBuf);

    localOffset += lh.length + nameBuf.length + item.data.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeTarHeader(name: string, size: number, typeflag = '0'): Buffer {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, 'utf8');
  hdr.write(typeflag === '5' ? '0000755\0' : '0000644\0', 100, 'ascii');
  hdr.write('0000000\0', 108, 'ascii');
  hdr.write('0000000\0', 116, 'ascii');
  hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  hdr.write('00000000000\0', 136, 'ascii');
  hdr.write('        ', 148, 'ascii');
  hdr[156] = typeflag.charCodeAt(0);
  hdr.write('ustar\0', 257, 'ascii');
  hdr.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i]!;
  hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return hdr;
}

function buildPaxRecord(keyword: string, value: string): Buffer {
  const body = Buffer.from(` ${keyword}=${value}\n`, 'utf8');
  let len = String(body.length).length + body.length;
  // Recompute if digit width of length changes
  while (String(len).length + body.length !== len) {
    len = String(len).length + body.length;
  }
  return Buffer.concat([Buffer.from(String(len), 'ascii'), body]);
}

function padTarData(data: Buffer): Buffer {
  if (data.length === 0) return Buffer.alloc(0);
  const rem = data.length % 512;
  return rem === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rem, 0)]);
}

function buildTarWithEntries(
  entries: Array<{
    name: string;
    content?: Buffer | string;
    typeflag?: string;
    paxRecords?: Array<[string, string]>;
    globalPaxRecords?: Array<[string, string]>;
  }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    if (e.globalPaxRecords && e.globalPaxRecords.length > 0) {
      const paxPayload = Buffer.concat(e.globalPaxRecords.map(([k, v]) => buildPaxRecord(k, v)));
      blocks.push(makeTarHeader('pax_global_header', paxPayload.length, 'g'));
      blocks.push(padTarData(paxPayload));
    }
    if (e.paxRecords && e.paxRecords.length > 0) {
      const paxPayload = Buffer.concat(e.paxRecords.map(([k, v]) => buildPaxRecord(k, v)));
      blocks.push(makeTarHeader('PaxHeader/entry', paxPayload.length, 'x'));
      blocks.push(padTarData(paxPayload));
    }
    const data =
      e.content === undefined ? Buffer.alloc(0) : Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, 'utf8');
    blocks.push(makeTarHeader(e.name, data.length, e.typeflag ?? '0'));
    blocks.push(padTarData(data));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

describe('W17 Archive & Diff Hardening', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe('util/zip.ts cumulative inflated byte guard', () => {
    it('rejects multi-entry DEFLATE ZIP bombs with spoofed uncompressedSize: 0', () => {
      const chunk = Buffer.from('A'.repeat(600), 'utf8');
      const validZip = buildZipBuffer([
        { name: 'part1.txt', data: chunk },
        { name: 'part2.txt', data: chunk },
        { name: 'part3.txt', data: chunk },
        { name: 'part4.txt', data: chunk },
      ]);
      const spoofedZip = spoofZipUncompressedSizesToZero(validZip);

      const entries = parseZipBuffer(spoofedZip, {
        maxTotalUncompressedBytes: 1500,
        maxEntryBytes: 1000,
      });
      expect(entries).toHaveLength(4);
      expect(entries.every((e) => e.uncompressedSize === 0)).toBe(true);

      expect(entries[0]!.readBuffer().length).toBe(600);
      expect(entries[1]!.readBuffer().length).toBe(600);
      expect(() => entries[2]!.readBuffer()).toThrow(/limit exceeded/i);
    });

    it('tracks cumulative readBuffer() calls across repeated reads of the same entry and STORE entries', () => {
      const storeZip = buildRawStoreZipWithSpoofedZeroSize([
        { name: 'a.bin', data: Buffer.alloc(700, 0x41) },
        { name: 'b.bin', data: Buffer.alloc(700, 0x42) },
      ]);
      const storeEntries = parseZipBuffer(storeZip, {
        maxTotalUncompressedBytes: 1000,
        maxEntryBytes: 900,
      });
      expect(storeEntries[0]!.readBuffer().length).toBe(700);
      expect(() => storeEntries[1]!.readBuffer()).toThrow(/limit exceeded/i);

      const deflateZip = spoofZipUncompressedSizesToZero(
        buildZipBuffer([{ name: 'repeat.txt', data: Buffer.from('B'.repeat(500), 'utf8') }]),
      );
      const repeatEntries = parseZipBuffer(deflateZip, {
        maxTotalUncompressedBytes: 1200,
        maxEntryBytes: 1000,
      });
      expect(repeatEntries[0]!.readBuffer().length).toBe(500);
      expect(repeatEntries[0]!.readBuffer().length).toBe(500);
      expect(() => repeatEntries[0]!.readBuffer()).toThrow(/limit exceeded/i);
    });
  });

  describe('util/doc-extract.ts early maxChars loop bound', () => {
    function corruptThirdEntryPayload(zipBuf: Buffer, targetName: string): Buffer {
      // Flip compressed payload bytes of a later entry so reading it would fail zlib inflation
      const idx = zipBuf.indexOf(Buffer.from(targetName, 'utf8'));
      if (idx < 0) throw new Error(`missing ${targetName}`);
      const patched = Buffer.from(zipBuf);
      const dataStart = idx + targetName.length;
      for (let i = 0; i < 8 && dataStart + i < patched.length; i++) {
        patched[dataStart + i] = patched[dataStart + i]! ^ 0xff;
      }
      return patched;
    }

    it('breaks early in extractDocxText before reading subsequent entries once maxChars is reached', () => {
      const zip = buildZipBuffer([
        {
          name: 'word/document.xml',
          data: `<w:document><w:body><w:p><w:r><w:t>${'D'.repeat(120)}</w:t></w:r></w:p></w:body></w:document>`,
        },
        {
          name: 'word/comments.xml',
          data: `<w:comments><w:comment><w:p><w:r><w:t>${'C'.repeat(200)}</w:t></w:r></w:p></w:comment></w:comments>`,
        },
      ]);
      const poisoned = corruptThirdEntryPayload(zip, 'word/comments.xml');
      const out = extractDocxText(poisoned, 80);
      expect(out).toBe('D'.repeat(80));
    });

    it('breaks early in extractXlsxText across sheets and rows once maxChars is reached', () => {
      const manyRows = Array.from({ length: 50 }, (_, i) => `<row><c><v>ROW_${i}_${'X'.repeat(20)}</v></c></row>`).join('');
      const zip = buildZipBuffer([
        { name: 'xl/worksheets/sheet1.xml', data: `<worksheet><sheetData>${manyRows}</sheetData></worksheet>` },
        { name: 'xl/worksheets/sheet2.xml', data: `<worksheet><sheetData><row><c><v>${'S2'.repeat(100)}</v></c></row></sheetData></worksheet>` },
      ]);
      const poisoned = corruptThirdEntryPayload(zip, 'xl/worksheets/sheet2.xml');
      const out = extractXlsxText(poisoned, 90);
      expect(out.length).toBe(90);
      expect(out).toContain('# sheet1');
      expect(out).not.toContain('# sheet2');
    });

    it('breaks early in extractPptxText before reading later slides and notes once maxChars is reached', () => {
      const zip = buildZipBuffer([
        { name: 'ppt/slides/slide1.xml', data: `<p:sld><a:p><a:r><a:t>${'P'.repeat(120)}</a:t></a:r></a:p></p:sld>` },
        { name: 'ppt/slides/slide2.xml', data: `<p:sld><a:p><a:r><a:t>${'Q'.repeat(120)}</a:t></a:r></a:p></p:sld>` },
        { name: 'ppt/notesSlides/notesSlide1.xml', data: `<p:notes><a:p><a:r><a:t>${'N'.repeat(120)}</a:t></a:r></a:p></p:notes>` },
      ]);
      const poisoned = corruptThirdEntryPayload(corruptThirdEntryPayload(zip, 'ppt/slides/slide2.xml'), 'ppt/notesSlides/notesSlide1.xml');
      const out = extractPptxText(poisoned, 60);
      expect(out.length).toBe(60);
      expect(out).toContain('## Slide 1');
      expect(out).not.toContain('## Slide 2');
    });

    it('preserves truncated: true in extractDocumentText when Office docs hit 128 KiB limit', () => {
      const bigParagraph = `<w:p><w:r><w:t>${'Z'.repeat(70_000)}</w:t></w:r></w:p>`;
      const docxZip = buildZipBuffer([
        { name: 'word/document.xml', data: `<w:document><w:body>${bigParagraph}</w:body></w:document>` },
        { name: 'word/footer1.xml', data: `<w:ftr>${bigParagraph}</w:ftr>` },
      ]);
      const res = extractDocumentText(docxZip, 'big.docx');
      expect(res?.kind).toBe('text');
      expect(res?.truncated).toBe(true);
      expect(res?.text.length).toBe(128 * 1024);
    });
  });

  describe('util/diff.ts windowed Myers trace & maxD fallback', () => {
    it('maintains exact Myers diff parity for normal and localized edits', () => {
      const from = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].join('\n');
      const to = ['alpha', 'beta-2', 'gamma', 'inserted', 'delta', 'epsilon'].join('\n');
      const diff = computeUnifiedDiff(from, to, { contextLines: 1, includeHeader: true, fromLabel: 'old', toLabel: 'new' });
      expect(diff).toBe([
        '--- old',
        '+++ new',
        '@@ -1,4 +1,5 @@',
        ' alpha',
        '-beta',
        '+beta-2',
        ' gamma',
        '+inserted',
        ' delta',
      ].join('\n'));

      // Large file with small edit distance (d <= 2000) still uses Myers for tight localized hunks
      const baseLines = Array.from({ length: 2000 }, (_, i) => `common-line-${i}`);
      const modLines = [...baseLines];
      modLines[500] = 'edited-line-500';
      modLines[1500] = 'edited-line-1500';
      const localized = computeUnifiedDiff(baseLines.join('\n'), modLines.join('\n'), { contextLines: 1 });
      expect(localized).toContain('-common-line-500');
      expect(localized).toContain('+edited-line-500');
      expect(localized).toContain('-common-line-1500');
      expect(localized).toContain('+edited-line-1500');
      expect(localized.split('\n').length).toBeLessThan(20);
    });

    it('falls back cleanly when divergent inputs exceed maxD=2000 without 512 MiB Int32Array spike', () => {
      const prefix = Array.from({ length: 10 }, (_, i) => `prefix-${i}`);
      const suffix = Array.from({ length: 10 }, (_, i) => `suffix-${i}`);
      const aMid = Array.from({ length: 2500 }, (_, i) => `old-only-${i}`);
      const bMid = Array.from({ length: 2500 }, (_, i) => `new-only-${i}`);
      const fromText = [...prefix, ...aMid, ...suffix].join('\n');
      const toText = [...prefix, ...bMid, ...suffix].join('\n');

      const t0 = Date.now();
      const diff = computeUnifiedDiff(fromText, toText, { contextLines: 2 });
      const elapsedMs = Date.now() - t0;

      expect(elapsedMs).toBeLessThan(2000);
      expect(diff).toContain(' prefix-8\n prefix-9\n-old-only-0');
      expect(diff).toContain('+new-only-2499\n suffix-0\n suffix-1');
    });
  });

  describe('util/tar.ts multi-byte PAX UTF-8 and directory symlink containment', () => {
    it('parses multi-byte UTF-8 PAX extended & global headers without byte-offset drift', () => {
      const outDirBuf = mkTemp('rokbot-tar-pax-buf-');
      const outDirFile = mkTemp('rokbot-tar-pax-file-');
      const multiBytePath = '目录/子目录🚀/测试文档-日本語-🎉.txt';
      const payload = 'hello-utf8-pax';
      const tarBuf = buildTarWithEntries([
        {
          name: 'fallback-name.txt',
          content: payload,
          globalPaxRecords: [
            ['comment', '全局备注-αβγ-🔥'],
            ['vendor', 'rokbot'],
          ],
          paxRecords: [
            ['comment', '条目备注-中文Emoji🚀✨'],
            ['path', multiBytePath],
            ['size', String(Buffer.byteLength(payload, 'utf8'))],
          ],
        },
      ]);

      const res1 = extractTarArchiveToDir(tarBuf, outDirBuf);
      expect(res1.filesExtracted).toBe(1);
      expect(fs.readFileSync(path.join(outDirBuf, multiBytePath), 'utf8')).toBe(payload);

      const tgzPath = path.join(mkTemp('rokbot-tar-tgz-'), 'pax-utf8.tar.gz');
      fs.writeFileSync(tgzPath, zlib.gzipSync(tarBuf));
      return extractTarFileToDir(tgzPath, outDirFile).then((res2) => {
        expect(res2.filesExtracted).toBe(1);
        expect(fs.readFileSync(path.join(outDirFile, multiBytePath), 'utf8')).toBe(payload);
      });
    });

    it('blocks directory creation and file writes through symlinked directories inside destDir', async () => {
      const outsideDir = mkTemp('rokbot-tar-outside-');
      const destBuf = mkTemp('rokbot-tar-sym-buf-');
      const destStream = mkTemp('rokbot-tar-sym-stream-');

      fs.symlinkSync(outsideDir, path.join(destBuf, 'sub'), 'dir');
      fs.symlinkSync(outsideDir, path.join(destStream, 'sub'), 'dir');

      const dirEscapeTar = buildTarWithEntries([{ name: 'sub/nested/', typeflag: '5' }]);
      expect(() => extractTarArchiveToDir(dirEscapeTar, destBuf)).toThrow(/symlink|escape/i);
      expect(fs.existsSync(path.join(outsideDir, 'nested'))).toBe(false);

      const fileEscapeTar = buildTarWithEntries([{ name: 'sub/nested/pwned.txt', content: 'evil' }]);
      expect(() => extractTarArchiveToDir(fileEscapeTar, destBuf)).toThrow(/symlink|escape/i);
      expect(fs.existsSync(path.join(outsideDir, 'nested'))).toBe(false);

      const tarPath = path.join(mkTemp('rokbot-tar-file-'), 'escape.tar');
      fs.writeFileSync(tarPath, fileEscapeTar);
      await expect(extractTarFileToDir(tarPath, destStream)).rejects.toThrow(/symlink|escape/i);
      expect(fs.existsSync(path.join(outsideDir, 'nested'))).toBe(false);
    });

    it('replaces dangling leaf symlinks instead of writing through them to outside paths', async () => {
      const outsideDir = mkTemp('rokbot-tar-dangling-out-');
      const destDir = mkTemp('rokbot-tar-dangling-dest-');
      const outsideTarget = path.join(outsideDir, 'should-not-exist.txt');
      fs.symlinkSync(outsideTarget, path.join(destDir, 'leaf.txt'));

      const safeTar = buildTarWithEntries([{ name: 'leaf.txt', content: 'safe-content' }]);
      const res = extractTarArchiveToDir(safeTar, destDir);
      expect(res.filesExtracted).toBe(1);
      expect(fs.existsSync(outsideTarget)).toBe(false);
      expect(fs.lstatSync(path.join(destDir, 'leaf.txt')).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(destDir, 'leaf.txt'), 'utf8')).toBe('safe-content');

      // Also verify streaming tar path
      const destStream = mkTemp('rokbot-tar-dangling-stream-');
      fs.symlinkSync(outsideTarget, path.join(destStream, 'leaf.txt'));
      const tarPath = path.join(mkTemp('rokbot-tar-dangling-file-'), 'leaf.tar');
      fs.writeFileSync(tarPath, safeTar);
      const resStream = await extractTarFileToDir(tarPath, destStream);
      expect(resStream.filesExtracted).toBe(1);
      expect(fs.existsSync(outsideTarget)).toBe(false);
      expect(fs.lstatSync(path.join(destStream, 'leaf.txt')).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(destStream, 'leaf.txt'), 'utf8')).toBe('safe-content');
    });
  });
});
