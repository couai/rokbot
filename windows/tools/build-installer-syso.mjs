#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const RT_ICON = 3;
const RT_GROUP_ICON = 14;
const RT_VERSION = 16;
const LANG_ENGLISH_US = 0x0409;
const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const IMAGE_REL_AMD64_ADDR32NB = 0x0003;
const IMAGE_SCN_CNT_INITIALIZED_DATA = 0x00000040;
const IMAGE_SCN_MEM_READ = 0x40000000;
const IMAGE_SYM_CLASS_STATIC = 3;

const align4 = value => (value + 3) & ~3;


const align4b = value => (value + 3) & ~3;

/**
 * Build one VS_VERSIONINFO-style block: wLength, wValueLength (bytes or words),
 * wType, a null-terminated UTF-16 key, the value (DWORD-aligned after the key),
 * then any child blocks. Lengths are filled in once the whole block is known.
 */
function versionBlock(key, valueBytes, children, { type = 1 } = {}) {
  children = Buffer.concat(children);
  const keyBuf = Buffer.from(key + '\0', 'utf-16le');
  const head = Buffer.alloc(6);
  const keyEnd = 6 + keyBuf.length;
  const keyPad = Buffer.alloc(align4b(keyEnd) - keyEnd);
  const valueEnd = keyEnd + keyPad.length + valueBytes.length;
  const valuePad = Buffer.alloc(align4b(valueEnd) - valueEnd);
  const total = valueEnd + valuePad.length + children.length;
  head.writeUInt16LE(total, 0);
  head.writeUInt16LE(valueBytes.length, 2); // value length in bytes (wValueLength for strings holds a count by spec, but Explorer reads the text)
  head.writeUInt16LE(type, 4);
  return Buffer.concat([head, keyBuf, keyPad, valueBytes, valuePad, children]);
}

/** A fixed 13-DWORD VS_FIXEDFILEINFO with the given numeric version. */
function fixedFileInfo(version) {
  const [major, minor, build, revision] = version.split('.').map(n => Number.parseInt(n, 10) || 0);
  const ms = ((major & 0xffff) << 16) | (minor & 0xffff);
  const ls = ((build & 0xffff) << 16) | (revision & 0xffff);
  const buf = Buffer.alloc(52);
  buf.writeUInt32LE(0xfeef04bd, 0); // signature
  buf.writeUInt32LE(0x00010000, 4); // struct version
  buf.writeUInt32LE(ms, 8); buf.writeUInt32LE(ls, 12); // FileVersion
  buf.writeUInt32LE(ms, 16); buf.writeUInt32LE(ls, 20); // ProductVersion
  buf.writeUInt32LE(0x3f, 24); // FileFlagsMask
  buf.writeUInt32LE(0x0, 28); // FileFlags
  buf.writeUInt32LE(0x4, 32); // FileOS VOS_NT_WINDOWS32
  buf.writeUInt32LE(0x1, 36); // FileType VFT_APP
  return buf;
}

/** RT_VERSION payload: ProductName / FileDescription / CompanyName / InternalName / OriginalFilename = RokBot. */
function versionResource({ productName, version = '0.0.0.0' }) {
  const str = value => Buffer.from(value + '\0', 'utf-16le');
  const strings = [
    versionBlock('CompanyName', str('RokBot'), [], { type: 1 }),
    versionBlock('FileDescription', str(productName), [], { type: 1 }),
    versionBlock('FileVersion', str(version), [], { type: 1 }),
    versionBlock('InternalName', str(productName), [], { type: 1 }),
    versionBlock('OriginalFilename', str(productName + '.exe'), [], { type: 1 }),
    versionBlock('ProductName', str(productName), [], { type: 1 }),
    versionBlock('ProductVersion', str(version), [], { type: 1 }),
  ];
  const table = versionBlock('040904b0', Buffer.alloc(0), strings, { type: 1 });
  const stringFileInfo = versionBlock('StringFileInfo', Buffer.alloc(0), [table], { type: 1 });
  const transBytes = Buffer.alloc(4); transBytes.writeUInt16LE(0x0409, 0); transBytes.writeUInt16LE(1200, 2);
  const fixed = fixedFileInfo(version);
  const root = versionBlock('VS_VERSION_INFO', fixed, [stringFileInfo], { type: 0 });
  // Root's wValueLength is the fixed-file-info size in bytes.
  root.writeUInt16LE(fixed.length, 2);
  return root;
}

/**
 * Parse a Windows .ico file and produce a deterministic amd64 COFF .syso resource
 * object containing RT_ICON (1..N) and RT_GROUP_ICON (1) with zero timestamps.
 */
export function buildWindowsResourceSyso(icoBuffer, { productName = 'RokBot', resourceVersion = '1.3.0' } = {}) {
  const ico = Buffer.isBuffer(icoBuffer) ? icoBuffer : Buffer.from(icoBuffer);
  if (ico.length < 6 || ico.readUInt16LE(0) !== 0 || ico.readUInt16LE(2) !== 1) {
    throw new Error('Invalid .ico header');
  }
  const count = ico.readUInt16LE(4);
  if (count <= 0 || ico.length < 6 + count * 16) {
    throw new Error('Invalid .ico image directory');
  }

  const icons = [];
  const groupData = Buffer.alloc(6 + count * 14);
  groupData.writeUInt16LE(0, 0);
  groupData.writeUInt16LE(1, 2);
  groupData.writeUInt16LE(count, 4);

  for (let i = 0; i < count; i++) {
    const entryOffset = 6 + i * 16;
    const size = ico.readUInt32LE(entryOffset + 8);
    const offset = ico.readUInt32LE(entryOffset + 12);
    if (!size || offset + size > ico.length) {
      throw new Error(`Invalid .ico entry ${i}`);
    }
    const id = i + 1;
    icons.push({ id, data: ico.subarray(offset, offset + size) });
    ico.copy(groupData, 6 + i * 14, entryOffset, entryOffset + 12);
    groupData.writeUInt16LE(id, 6 + i * 14 + 12);
  }

  const versionData = versionResource({ productName: productName, version: resourceVersion });
  const items = [
    ...icons.map(item => ({ type: RT_ICON, id: item.id, data: item.data })),
    { type: RT_GROUP_ICON, id: 1, data: groupData },
    { type: RT_VERSION, id: 1, data: versionData },
  ];

  // Group items by resource type; each type gets its own one-level directory.
  const typeOrder = [...new Set(items.map(item => item.type))].sort((a, b) => a - b);
  const byType = new Map(typeOrder.map(type => [type, items.filter(item => item.type === type).sort((a, b) => a.id - b.id)]));

  // Layout: root -> one directory per type -> one language directory per item -> data entries -> aligned payloads.
  const rootDirSize = 16 + typeOrder.length * 8;
  const typeDirSize = type => 16 + byType.get(type).length * 8;
  const langDirStride = 16 + 8;
  const dataEntryStride = 16;

  let cursor = rootDirSize;
  const typeDirOffset = new Map();
  for (const type of typeOrder) { typeDirOffset.set(type, cursor); cursor += typeDirSize(type); }
  const langDirsOffset = cursor;
  cursor += items.length * langDirStride;
  const dataEntriesOffset = cursor;
  cursor += items.length * dataEntryStride;
  let payloadCursor = align4(cursor);

  const payloadOffsets = items.map(item => {
    const at = payloadCursor;
    payloadCursor = align4(payloadCursor + item.data.length);
    return at;
  });
  const rsrc = Buffer.alloc(payloadCursor);

  const writeDirHeader = (offset, idEntryCount) => {
    rsrc.writeUInt16LE(0, offset + 12); // NumberOfNamedEntries
    rsrc.writeUInt16LE(idEntryCount, offset + 14); // NumberOfIdEntries
  };
  const writeDirEntry = (offset, id, target, isSubdir) => {
    rsrc.writeUInt32LE(id >>> 0, offset);
    rsrc.writeUInt32LE((target | (isSubdir ? 0x80000000 : 0)) >>> 0, offset + 4);
  };

  // Root directory, one entry per resource type (ascending).
  writeDirHeader(0, typeOrder.length);
  typeOrder.forEach((type, index) => writeDirEntry(16 + index * 8, type, typeDirOffset.get(type), true));

  // Per-type directories point at each item's language directory; language directories carry the data entry.
  const langOffsetOf = new Map();
  let langCursor = langDirsOffset;
  for (const item of items) { langOffsetOf.set(item, langCursor); langCursor += langDirStride; }

  for (const type of typeOrder) {
    const list = byType.get(type);
    writeDirHeader(typeDirOffset.get(type), list.length);
    list.forEach((item, index) => writeDirEntry(typeDirOffset.get(type) + 16 + index * 8, item.id, langOffsetOf.get(item), true));
  }

  const relocations = Buffer.alloc(items.length * 10);
  items.forEach((item, index) => {
    const langOffset = langOffsetOf.get(item);
    const entryOffset = dataEntriesOffset + index * dataEntryStride;
    const dataOffset = payloadOffsets[index];

    writeDirHeader(langOffset, 1);
    writeDirEntry(langOffset + 16, LANG_ENGLISH_US, entryOffset, false);

    rsrc.writeUInt32LE(dataOffset, entryOffset);
    rsrc.writeUInt32LE(item.data.length, entryOffset + 4);
    item.data.copy(rsrc, dataOffset);

    const relocAt = index * 10;
    relocations.writeUInt32LE(entryOffset, relocAt); // VirtualAddress within .rsrc
    relocations.writeUInt32LE(0, relocAt + 4); // SymbolTableIndex (.rsrc)
    relocations.writeUInt16LE(IMAGE_REL_AMD64_ADDR32NB, relocAt + 8);
  });

  const coffHeaderSize = 20;
  const sectionHeaderSize = 40;
  const rawDataOffset = coffHeaderSize + sectionHeaderSize;
  const relocsOffset = rawDataOffset + rsrc.length;
  const symTableOffset = relocsOffset + relocations.length;

  const header = Buffer.alloc(coffHeaderSize);
  header.writeUInt16LE(IMAGE_FILE_MACHINE_AMD64, 0);
  header.writeUInt16LE(1, 2); // NumberOfSections
  header.writeUInt32LE(0, 4); // TimeDateStamp (deterministic)
  header.writeUInt32LE(symTableOffset, 8);
  header.writeUInt32LE(1, 12); // NumberOfSymbols
  header.writeUInt16LE(0, 16); // SizeOfOptionalHeader
  header.writeUInt16LE(0, 18); // Characteristics

  const sectionHeader = Buffer.alloc(sectionHeaderSize);
  sectionHeader.write('.rsrc\0\0\0', 0, 'ascii');
  sectionHeader.writeUInt32LE(rsrc.length, 16); // SizeOfRawData
  sectionHeader.writeUInt32LE(rawDataOffset, 20); // PointerToRawData
  sectionHeader.writeUInt32LE(relocsOffset, 24); // PointerToRelocations
  sectionHeader.writeUInt16LE(items.length, 32); // NumberOfRelocations
  sectionHeader.writeUInt32LE((IMAGE_SCN_CNT_INITIALIZED_DATA | IMAGE_SCN_MEM_READ) >>> 0, 36);

  const symbol = Buffer.alloc(18);
  symbol.write('.rsrc\0\0\0', 0, 'ascii');
  symbol.writeUInt32LE(0, 8); // Value
  symbol.writeInt16LE(1, 12); // SectionNumber (1-based)
  symbol.writeUInt16LE(0, 14); // Type
  symbol.writeUInt8(IMAGE_SYM_CLASS_STATIC, 16);
  symbol.writeUInt8(0, 17); // NumberOfAuxSymbols

  const stringTable = Buffer.alloc(4);
  stringTable.writeUInt32LE(4, 0);

  return Buffer.concat([header, sectionHeader, rsrc, relocations, symbol, stringTable]);
}

export async function writeInstallerSyso({
  icoPath,
  outPath,
  productName = 'RokBot',
  resourceVersion = '1.3.0',
} = {}) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const windowsRoot = path.resolve(here, '..');
  const repoRoot = path.resolve(windowsRoot, '..');
  const resolvedIco = icoPath ?? path.join(repoRoot, 'assets/logo/rokbot.ico');
  const resolvedOut = outPath ?? path.join(windowsRoot, 'installer/rsrc_windows_amd64.syso');
  const syso = buildWindowsResourceSyso(await readFile(resolvedIco), { productName, resourceVersion });
  await writeFile(resolvedOut, syso);
  return { icoPath: resolvedIco, outPath: resolvedOut, bytes: syso.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = name => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  writeInstallerSyso({ icoPath: arg('--ico'), outPath: arg('--out'), productName: arg('--product') ?? 'RokBot', resourceVersion: arg('--version') ?? '1.3.0' })
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
