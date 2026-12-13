// Read-only Hermes bytecode (HBC v98) reader.
//
// Used by the offline bundle indexer (hbc-bundle-index.mjs), by the
// fail-closed anchor diagnostics in hermes-settings.mjs, and by the CLI in the
// same file. It never writes a bundle: no re-assembly, no re-encoding, nothing
// that would invalidate the 20-byte SHA-1 footer. The only supported operation
// is "read the file and say where things are".
//
// Layout facts that are easy to get wrong on this bundle family (all checked
// against the official 1.26.0 (3212) and 1.27.0 (3283) bundles and against the
// independent Python model in ios/tools/hbc98/model.py):
//   1. debugInfoOffset is the u32 at byte 108; u32 at 104 is functionSourceCount.
//      (android/tests/hbc-vm.mjs still reads 104; that is a separate fix.)
//   2. Section order: function headers (12 * functionCount at 128), string
//      kinds, identifier hashes, small string table, overflow string table,
//      string storage, literal value buffer, object key buffer, object shape
//      table, bigint table + storage, regexp table + storage, CJS modules,
//      function source table, then the body area. The header, string-kind,
//      identifier-hash and small-string tables are back-to-back; every section
//      after the small string table starts on the next 4-byte boundary.
//   3. A small string entry is (length << 24) | (offset << 1) | utf16, a
//      23-bit byte offset into the string storage with bit 0 as the UTF-16 flag;
//      only when length === 255 is (offset, length) read from the overflow table.
//      The existing settings rebrand writes (length << 24) | (brandOffset << 1)
//      into a plain entry ('6YgCQb' -> 'rokbot').
//   4. Function headers: a small header is 12 bytes; when flags bit 5
//      (overflowed) is set, the (offset, name) fields are a 24-bit pointer
//      ((nameId << 24) | (w0 & 0xffffff)) to a 40-byte full header. Generic
//      objects also use that layout, so for every function named "SettingsSheet"
//      this pointer holds the function's true offset and size.
//   5. Operand widths come from the repo's own v98 table,
//      ios/tools/hbc98/opcodes-v98.json (219 opcodes; Jmp = 174). With it, every
//      function body of both bundles decodes exactly.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HBC_MAGIC = 0x1f1903c103bc1fc6n;
export const HBC_VERSION = 98;
export const HBC_HEADER_SIZE = 128;
export const HBC_FOOTER_SIZE = 20;
export const FULL_HEADER_SIZE = 40;
const align4 = n => (n + 3) & ~3;

export const F_STRICT = 1 << 2;
export const F_EXCEPTION = 1 << 3;
export const F_DEBUG = 1 << 4;
export const F_OVERFLOWED = 1 << 5;
// The entry function name Hermes gives the module/"global" body. It looks like
// "global", which is also a very common property name, so it is its own bucket.
export const NAME_GLOBAL = '<global>';
// Site-key prefix for `global.<name>` reads in analyzeBundle().sites / the index.
export const GLOBAL_KEY_PREFIX = '\u0001';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const OPCODES_PATH = path.resolve(HERE, '../../ios/tools/hbc98/opcodes-v98.json');
const OPERAND_WIDTH = { Reg8: 1, Reg32: 4, UInt8: 1, UInt16: 2, UInt32: 4, Addr8: 1, Addr32: 4, Imm32: 4, Double: 8 };

let cachedOpcodes = null;
/** Opcode table from the repo's v98 definition: { byId, byName, names }. */
export function loadOpcodes() {
  if (cachedOpcodes) return cachedOpcodes;
  const raw = JSON.parse(fs.readFileSync(OPCODES_PATH, 'utf8'));
  const names = Object.keys(raw);
  const byId = names.map((name, id) => {
    const operands = raw[name];
    const widths = operands.map(t => {
      if (OPERAND_WIDTH[t] === undefined) throw new Error(`unknown operand type ${t} for ${name}`);
      return OPERAND_WIDTH[t];
    });
    return { id, name, operands, widths, size: 1 + widths.reduce((s, w) => s + w, 0) };
  });
  const byName = new Map(byId.map(o => [o.name, o]));
  cachedOpcodes = { byId, byName, names };
  return cachedOpcodes;
}

/** Opcode index by v98 name (e.g. opcodeIndex('GetById') === 69). */
export function opcodeIndex(name) {
  const o = loadOpcodes().byName.get(name);
  if (!o) throw new Error(`unknown HBC v98 opcode ${name}`);
  return o.id;
}

export function opcodeName(op) {
  const o = loadOpcodes().byId[op];
  return o ? o.name : `op${op}`;
}

// ---------------------------------------------------------------------------
// Header and sections
// ---------------------------------------------------------------------------

export function readHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HBC_HEADER_SIZE + HBC_FOOTER_SIZE) return null;
  if (buf.readBigUInt64LE(0) !== HBC_MAGIC) return null;
  if (buf.readUInt32LE(8) !== HBC_VERSION) return null;
  const u32 = o => buf.readUInt32LE(o);
  return {
    version: HBC_VERSION,
    sourceHash: buf.subarray(12, 32).toString('hex'),
    fileLength: u32(32),
    globalCodeIndex: u32(36),
    functionCount: u32(40),
    stringKindCount: u32(44),
    identifierCount: u32(48),
    stringCount: u32(52),
    overflowStringCount: u32(56),
    stringStorageSize: u32(60),
    bigIntCount: u32(64),
    bigIntStorageSize: u32(68),
    regExpCount: u32(72),
    regExpStorageSize: u32(76),
    literalValueBufferSize: u32(80),
    objKeyBufferSize: u32(84),
    objShapeTableCount: u32(88),
    numStringSwitchImms: u32(92),
    segmentID: u32(96),
    cjsModuleCount: u32(100),
    functionSourceCount: u32(104),
    // NB: byte 108. hbc-vm.mjs reads 104 here; that value is functionSourceCount.
    debugInfoOffset: u32(108),
    options: buf[112],
  };
}

/** Start of every metadata section (no 4-byte alignment; see the header note). */
export function readLayout(buf, header = readHeader(buf)) {
  if (!header || header.fileLength !== buf.length) return null;
  const h = header;
  const fhOff = HBC_HEADER_SIZE;
  const p0 = fhOff + 12 * h.functionCount;
  // Function headers start at 128, then string kinds and identifier hashes sit
  // back-to-back; every later section starts on the next 4-byte boundary.
  // (Checked by walking the sections: only this alignment makes the shape
  // table, the bigint/regexp/CJS/function-source tables and the body area line
  // up with the header's counts on both official bundles.)
  const sections = {
    skOff: () => 4 * h.stringKindCount,
    ihOff: () => 4 * h.identifierCount,
    stOff: () => 4 * h.stringCount,
    ovOff: () => 8 * h.overflowStringCount,
    ssOff: () => h.stringStorageSize,
    lvOff: () => h.literalValueBufferSize,
    okOff: () => h.objKeyBufferSize,
    shOff: () => 8 * h.objShapeTableCount,
    biOff: () => 8 * h.bigIntCount,
    biStOff: () => h.bigIntStorageSize,
    reOff: () => 8 * h.regExpCount,
    reStOff: () => h.regExpStorageSize,
    cjsOff: () => 8 * h.cjsModuleCount,
    fsOff: () => 8 * h.functionSourceCount,
  };
  const L = { functionCount: h.functionCount, stringCount: h.stringCount, fhOff };
  let p = p0;
  for (const [name, size] of Object.entries(sections)) {
    L[name] = p;
    p += size();
    if (name !== 'skOff' && name !== 'ihOff') p = align4(p);
  }
  L.codeStart = p;
  const debugEnd = buf.length - HBC_FOOTER_SIZE;
  if (L.codeStart > h.debugInfoOffset || h.debugInfoOffset > debugEnd) return null;
  L.codeEnd = h.debugInfoOffset;
  return L;
}

// ---------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------

/** Small header of function `index`, plus the 24-bit full-header pointer when overflowed. */
export function readSmallHeader(buf, L, index) {
  const a = L.fhOff + 12 * index;
  const w0 = buf.readUInt32LE(a);
  const w1 = buf.readUInt32LE(a + 4);
  const flags = buf[a + 11];
  const nameId = (w1 >>> 14) & 0xff;
  const overflowPointer = ((nameId << 24) | (w0 & 0xffffff)) >>> 0;
  return {
    index,
    offset: w0 & 0x1ffffff, // low 25 bits; bit 24 is part of the overflow pointer address
    offsetField: w0 & 0x1ffffff,
    paramCount: (w0 >>> 25) & 31,
    loopDepth: (w0 >>> 30) & 3,
    size: w1 & 0x3fff,
    nameId,
    numRegs: (w1 >>> 22) & 31,
    nonPtrRegs: (w1 >>> 27) & 31,
    frame: buf[a + 8],
    readCacheSize: buf[a + 9],
    cacheByte: buf[a + 10],
    flags,
    overflowed: (flags & F_OVERFLOWED) !== 0,
    overflowPointer,
  };
}

/**
 * Full header a small header points at (40 bytes at the 24-bit overflow
 * pointer), or null when the pointer is outside the body area.
 */
export function readFullHeader(buf, L, s) {
  const p = s.overflowPointer;
  if (p < HBC_HEADER_SIZE || p + FULL_HEADER_SIZE > L.codeEnd) return null;
  const u = o => buf.readUInt32LE(p + o);
  return {
    pointer: p, offset: u(0), paramCount: u(4), loopDepth: u(8), size: u(12), nameId: u(16),
    numRegs: u(20), nonPtrRegs: u(24), frame: u(28), readCacheSize: buf[p + 32],
  };
}

/** A full header describes a real body when the body lies inside the body area. */
function fullHeaderFits(full, L, stringCount) {
  if (!full) return false;
  if (full.nameId >= stringCount) return false;
  return full.size === 0 || (full.offset >= L.codeStart && full.offset + full.size <= L.codeEnd);
}

/**
 * Function `index` as one header says it is. Two tiers, both verified on the
 * official 1.26/1.27 bundles:
 *   A (small, `resolved: true`): the 12-byte header itself. `nameId` is the low
 *     byte of the function name string id (the id itself lives in the full
 *     header); `offset`/`size` are the body. This is how the existing patcher
 *     finds SettingsSheet/AboutBlock (findFunctions compares those low bytes).
 *   B (`resolved: false`): generic objects and very large functions, whose
 *     low-byte name is some other string; `nameId` is then the full header's
 *     real string id. `matchesAnchor` only accepts B when the body checks out.
 */
export function readFunction(buf, L, index, stringCount = readHeaderStringCount(buf)) {
  const s = readSmallHeader(buf, L, index);
  const full = readFullHeader(buf, L, s);
  const b = fullHeaderFits(full, L, stringCount) ? full : null;
  return {
    index,
    nameId: s.nameId,
    smallName: s.nameId,
    nameIdB: b ? b.nameId : null,
    offset: s.offset,
    size: s.size,
    paramCount: s.paramCount,
    loopDepth: s.loopDepth,
    numRegs: s.numRegs,
    nonPtrRegs: s.nonPtrRegs,
    frame: s.frame,
    flags: s.flags,
    overflowed: s.overflowed,
    fullHeader: b,
    resolved: true,
  };
}

/** Body offset/size/name id as tier B sees them (generic objects, large bodies). */
export function tierB(f) {
  if (!f.fullHeader) return null;
  const h = f.fullHeader;
  return { offset: h.offset, size: h.size, nameId: h.nameId, paramCount: h.paramCount, numRegs: h.numRegs, nonPtrRegs: h.nonPtrRegs, frame: h.frame };
}

/** stringCount straight from the header (a function name id must point at a string). */
export function readHeaderStringCount(buf) {
  return buf.readUInt32LE(52);
}

// ---------------------------------------------------------------------------
// Strings
// ---------------------------------------------------------------------------

/** Raw small-table word plus resolved storage offset/length for string `id`. */
export function stringEntry(buf, L, id) {
  if (!Number.isInteger(id) || id < 0 || id >= L.stringCount) throw new RangeError(`string id ${id} out of range (0..${L.stringCount - 1})`);
  const w = buf.readUInt32LE(L.stOff + 4 * id);
  // (length << 24) | (offset << 1) | utf16: bit 0 is the UTF-16 flag,
  // bits 1..23 are the byte offset (matches build-hbc-recipe.mjs and hermes-settings.mjs).
  const utf16 = (w & 1) !== 0;
  let offset = (w >>> 1) & 0x7fffff;
  let length = w >>> 24;
  const overflow = length === 255; // then (offset, length) live in the overflow table
  if (overflow) {
    const o = L.ovOff + 8 * offset;
    offset = buf.readUInt32LE(o);
    length = buf.readUInt32LE(o + 4);
  }
  return { utf16, offset, length, bytes: length * (utf16 ? 2 : 1), overflow };
}

export function stringText(buf, L, id) {
  const e = stringEntry(buf, L, id);
  const start = L.ssOff + e.offset;
  if (start + e.bytes > L.ssOff + (L.lvOff - L.ssOff)) throw new RangeError(`string ${id} storage out of range`);
  return e.utf16 ? buf.toString('utf16le', start, start + 2 * e.length) : buf.toString('utf8', start, start + e.length);
}

/** Per-string kind: 1 for identifier (property-name) strings, 0 for plain strings. */
export function readStringKinds(buf, L) {
  const kinds = new Uint8Array(L.stringCount);
  let base = 0;
  for (let i = 0; i < L.stringKindCount && base < L.stringCount; i++) {
    const w = buf.readUInt32LE(L.skOff + 4 * i);
    const count = w & 0x7fffffff;
    kinds.fill((w >>> 31) === 1 ? 1 : 0, base, Math.min(base + count, L.stringCount));
    base += count;
  }
  return kinds;
}

/** All strings, id -> text (~111k entries on 1.27; ~16 MB of JS strings). */
export function readAllStrings(buf, L) {
  const out = new Array(L.stringCount);
  for (let id = 0; id < L.stringCount; id++) out[id] = stringText(buf, L, id);
  return out;
}

// ---------------------------------------------------------------------------
// Serialized literal values and object shapes
// ---------------------------------------------------------------------------

export const TAG_NULL = 0, TAG_TRUE = 1, TAG_FALSE = 2, TAG_NUMBER = 3, TAG_LONG_STRING = 4, TAG_SHORT_STRING = 5,
  TAG_BYTE_STRING = 6, TAG_INTEGER = 7;

/**
 * Decodes `count` serialized values starting at `base + off`.
 * Returns { values, end } with `end` the offset one past the last value.
 */
export function decodeLiteralValues(buf, L, base, off, count, strings = null) {
  let p = base + off;
  const values = [];
  const end = base + (base === L.lvOff ? L.literalValueBufferSize : base === L.okOff ? L.objKeyBufferSize : count * 12 + 16);
  const str = id => (strings ? strings[id] : stringText(buf, L, id));
  while (values.length < count) {
    if (p >= end) throw new RangeError('serialized values run past their buffer');
    const tag = buf[p++];
    let n = tag & 0x0f;
    if (tag & 0x80) n = (n << 8) | buf[p++];
    const type = (tag >> 4) & 7;
    for (let i = 0; i < n; i++) {
      if (p > end) throw new RangeError('serialized values run past their buffer');
      if (type === TAG_NULL) values.push(null);
      else if (type === TAG_TRUE) values.push(true);
      else if (type === TAG_FALSE) values.push(false);
      else if (type === TAG_NUMBER) { values.push(buf.readDoubleLE(p)); p += 8; }
      else if (type === TAG_LONG_STRING) { values.push(str(buf.readUInt32LE(p))); p += 4; }
      else if (type === TAG_SHORT_STRING) { values.push(str(buf.readUInt16LE(p))); p += 2; }
      else if (type === TAG_BYTE_STRING) { values.push(str(buf[p])); p += 1; }
      else if (type === TAG_INTEGER) { values.push(buf.readInt32LE(p)); p += 4; }
      else throw new RangeError(`unknown serialized tag type ${type}`);
    }
  }
  return { values, end: p };
}

/** String keys of object shape `shape`, or null when the shape is unusable. */
export function shapeKeys(buf, L, shape, strings = null) {
  if (shape < 0 || shape >= L.objShapeTableCount) return null;
  const o = L.shOff + 8 * shape;
  if (o + 8 > buf.length) return null;
  const keyOff = buf.readUInt32LE(o);
  const n = buf.readUInt32LE(o + 4);
  if (n > 4096 || keyOff > L.objKeyBufferSize) return null;
  try {
    const keys = decodeLiteralValues(buf, L, L.okOff, keyOff, n, strings).values;
    return keys.every(k => typeof k === 'string') ? keys : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Body decoding
// ---------------------------------------------------------------------------

/**
 * Walks the instructions of a body. `visit(rel, spec, operands)` receives the
 * decoded operand values and returns false to stop. Returns true when the body
 * decoded cleanly to its end.
 */
export function walkInstructions(buf, offset, size, visit) {
  const { byId } = loadOpcodes();
  let pc = 0;
  while (pc < size) {
    const spec = byId[buf[offset + pc]];
    if (!spec || pc + spec.size > size) return false;
    const operands = [];
    let p = offset + pc + 1;
    for (let k = 0; k < spec.operands.length; k++) {
      const w = spec.widths[k];
      const t = spec.operands[k];
      operands.push(w === 1 ? (t === 'Addr8' ? buf.readInt8(p) : buf.readUInt8(p))
        : w === 2 ? buf.readUInt16LE(p)
          : w === 4 ? ((t === 'Addr32' || t === 'Imm32') ? buf.readInt32LE(p) : buf.readUInt32LE(p))
            : buf.readDoubleLE(p));
      p += w;
    }
    if (visit(pc, spec, operands) === false) return true;
    pc += spec.size;
  }
  return true;
}

const shortLiteral = v => {
  if (typeof v === 'string') return v.length > 32 ? `${v.slice(0, 32)}…` : v;
  return v;
};

/**
 * Instruction listing of function `fn`: [{ rel, op, name, size, size, text }].
 * NewObjectWithBuffer* lines carry the shape keys and literal values, which is
 * what anchor rules match on. `complete` is false when the body does not decode.
 */
export function disassembleFunction(buf, L, fn, { strings = null, maxInstructions = 200000 } = {}) {
  const out = [];
  let stopped = false;
  const opNew = opcodeIndex('NewObjectWithBuffer');
  const opNewLong = opcodeIndex('NewObjectWithBufferLong');
  const complete = walkInstructions(buf, fn.offset, fn.size, (rel, spec, operands) => {
    if (out.length >= maxInstructions) { stopped = true; return false; }
    const parts = operands.map((v, k) => {
      const t = spec.operands[k];
      return t.startsWith('Reg') ? `r${v}` : t === 'UInt8' || t === 'UInt16' || t === 'UInt32' ? `a${k}=${v}` : String(v);
    });
    let text = `${spec.name} ${parts.join(' ')}`.trim();
    if (spec.id === opNew || spec.id === opNewLong) {
      const [shape, valueOff] = operands.slice(1, 3);
      const keys = shapeKeys(buf, L, shape, strings);
      let values = null;
      try { values = keys ? decodeLiteralValues(buf, L, L.lvOff, valueOff, keys.length, strings).values : null; } catch { values = null; }
      text += `  # shape=${shape} lit=${valueOff}`;
      if (keys) text += ` {${keys.map((k, i) => `${k}=${values ? JSON.stringify(shortLiteral(values[i])) : '?'}`).join(', ')}}`;
    }
    out.push({ rel, op: spec.id, name: spec.name, size: spec.size, text });
  });
  return { complete: complete && !stopped, instructions: out };
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

export const NAME_EMPTY = 'empty';
export const NAME_COMPILER = 'compiler';
export const NAME_SOURCE = 'source';

const ANON = /^\?anon_\d+_/;
const TEMP = /^(t\d+|_temp\d*|tmp\d+|_\d+|__\d+|\$+[\w$]*|closure\d+|arg\d+)$/;

/**
 * Compiler-generated vs. source name. Hermes keeps function names
 * (--name-strings); anonymous arrows show up as "" or "?anon_N_<enclosing>",
 * temporaries as "t1"/"_temp". Six-character i18n keys (V1fa9u) are data that
 * happens to sit in the same table, never a function name to match on.
 */
export function nameKind(name) {
  if (name === '') return NAME_EMPTY;
  if (ANON.test(name)) return NAME_COMPILER;
  if (TEMP.test(name)) return NAME_COMPILER;
  return NAME_SOURCE;
}

/** Structural buckets for a name when matching loose input (anchor rules in JSON). */
export function inferNameKind(name) {
  if (name === NAME_GLOBAL) return 'global';
  if (name === '') return 'empty';
  if (ANON.test(name)) return 'compiler';
  if (TEMP.test(name)) return 'compiler';
  if (/^[A-Z]/.test(name)) return 'component';
  if (/^use[A-Z0-9]/.test(name)) return 'hook';
  if (/^on[A-Z]/.test(name)) return 'handler';
  if (/^[a-z_$][\w$]*$/.test(name)) return 'function';
  return 'source';
}

// ---------------------------------------------------------------------------
// Whole-bundle analysis (one sweep; what the offline index is generated from)
// ---------------------------------------------------------------------------

/**
 * Opcodes whose operands carry string ids. Each entry lists [stringOperandIndex,
 * receiverOperandIndex?] - the receiver is the object register a property read
 * goes through ("global.<name>").
 */
const STRING_OPERAND_OPS = {
  LoadConstString: [[1]], LoadConstStringLongIndex: [[1]],
  GetByIdShort: [[3], 1], GetById: [[3], 1], GetByIdLong: [[3], 1], TryGetById: [[3], 1], TryGetByIdLong: [[3], 1],
  PutByIdLoose: [[3], 1], PutByIdStrict: [[3], 1], PutByIdLooseLong: [[3], 1], PutByIdStrictLong: [[3], 1],
  TryPutByIdLoose: [[3], 1], TryPutByIdStrict: [[3], 1], TryPutByIdLooseLong: [[3], 1], TryPutByIdStrictLong: [[3], 1],
  GetByIdWithReceiverLong: [[4]], GetByValWithReceiver: [],
  DefineOwnById: [[3]], DefineOwnByIdLong: [[3]],
  CreateRegExp: [[1]],
};
// Opcode name -> operand index of the created closure (always the last operand:
// CreateClosure reg,closure,env / CreateAsyncClosure reg,reg,closure,env).
const CLOSURE_OPS = {
  CreateClosure: 2, CreateClosureLongIndex: 2, CreateAsyncClosure: 3, CreateAsyncClosureLongIndex: 3,
  CreateGeneratorClosure: 2, CreateGeneratorClosureLongIndex: 2,
};
const NEW_OBJECT_OPS = { NewObjectWithBuffer: false, NewObjectWithBufferLong: true };

/** A serialized value reduced to something JSON-able and comparable. */
export function literalBrief(v) {
  if (typeof v === 'string') return v.length > 64 ? `${v.slice(0, 64)}…` : v;
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
  return v;
}

/**
 * Single sweep over a v98 bundle. Returns
 *   header, layout, strings
 *   funcs       per function index: { index, nameIdSmall, nameIdFull, offset, size,
 *               params, regs, frame, overflowed, decodes, name } (name null when
 *               neither tier gives a usable name)
 *   byName      Map<name, number[]>
 *   sites       Map<string, [{ fn, pc, kind }]> for property reads ('id'),
 *               string loads ('string'), global reads ('global') and object
 *               literals ('literal' + shape/keys)
 *   literals    [{ fn, pc, shape, keys, values, valueOffset }]
 *   stats
 * All reads are bounds-checked; a body that does not decode contributes no
 * sites and is counted in stats.decodeFailures.
 */
export function analyzeBundle(buf, { header = readHeader(buf), closures = true } = {}) {
  if (!header) throw new Error('not a Hermes v98 execution bundle');
  const L = readLayout(buf, header);
  if (!L) throw new Error('function/section layout does not self-parse');
  const strings = readAllStrings(buf, L);
  const ops = loadOpcodes().byName;
  const op = name => ops.get(name).id;
  const stringOps = new Map();
  for (const [name, spec] of Object.entries(STRING_OPERAND_OPS)) {
    if (!ops.has(name)) continue;
    stringOps.set(op(name), { name, stringIndexes: spec[0], receiverIndex: typeof spec[1] === 'number' ? spec[1] : null });
  }
  const closureOps = new Map(Object.entries(CLOSURE_OPS).filter(([n]) => ops.has(n)).map(([n, i]) => [op(n), i]));
  const newObjectOps = new Map(Object.keys(NEW_OBJECT_OPS).filter(n => ops.has(n)).map(n => [op(n), NEW_OBJECT_OPS[n]]));
  const getGlobalObjectOp = op('GetGlobalObject');

  const funcs = new Array(header.functionCount);
  const byName = new Map();
  const sites = new Map();
  const literals = [];
  const addSite = (key, site) => {
    if (!sites.has(key)) sites.set(key, []);
    sites.get(key).push(site);
  };
  const stats = { functions: header.functionCount, emptyBodies: 0, decodeFailures: 0, overflowed: 0, tierB: 0, named: 0 };

  for (let i = 0; i < header.functionCount; i++) {
    const f = readFunction(buf, L, i, header.stringCount);
    const b = tierB(f);
    // Tier A (small header) is the anchor view. Tier B (the full header the
    // overflow pointer addresses) is preferred only when it describes a bigger
    // body, which is the case for large functions and generic objects.
    const aDecodes = f.size === 0 || walkInstructions(buf, f.offset, f.size, () => {});
    // Tier B wins whenever its body is inside the body area and decodes: its
    // name id is the real one and its size is the one the headers mean, even
    // when a future build shrinks a body below its small-header hint.
    let useB = false;
    if (b) {
      const bDecodes = b.size === 0 || walkInstructions(buf, b.offset, b.size, () => {});
      useB = bDecodes;
    }
    let name = strings[f.nameId] ?? null;
    let nameFrom = 'small';
    let offset = f.offset;
    let size = f.size;
    let decodes = aDecodes;
    if (useB) {
      name = strings[b.nameId] ?? null;
      nameFrom = 'full';
      offset = b.offset;
      size = b.size;
      decodes = b.size === 0 || walkInstructions(buf, b.offset, b.size, () => {});
      stats.tierB++;
    }
    if (f.overflowed) stats.overflowed++;
    if (size === 0) stats.emptyBodies++;
    if (!decodes) stats.decodeFailures++;
    if (name) stats.named++;
    funcs[i] = {
      index: i, name, nameFrom, nameIdSmall: f.nameId, nameIdFull: b ? b.nameId : null,
      offset, size, params: f.paramCount, regs: f.numRegs, nonPtrRegs: f.nonPtrRegs, frame: f.frame,
      overflowed: f.overflowed, decodes,
    };
    if (name !== null) {
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(i);
    }
    if (!decodes || size === 0) continue;

    // Sites. Object literals are decoded in a second phase so a body that only
    // fails at its end can never contribute a misaligned shape.
    const pending = [];
    let lastIns = null;
    const ok = walkInstructions(buf, offset, size, (pc, spec, operands) => {
      if (spec.id === getGlobalObjectOp) lastIns = { id: spec.id, operands };
      const s = stringOps.get(spec.id);
      if (s) {
        for (const k of s.stringIndexes) {
          const id = operands[k];
          if (id >= strings.length) continue;
          const key = strings[id];
          const isProp = !s.name.startsWith('LoadConstString');
          addSite(key, { fn: i, pc, kind: isProp ? 'id' : 'string' });
          if (s.receiverIndex !== null && spec.name.startsWith('Get') && k === s.stringIndexes[0]) {
            // "global.<name>": the receiver register was loaded from the global
            // object by the immediately preceding instruction.
            const recv = operands[s.receiverIndex];
            if (pc > 0 && lastIns && lastIns.id === getGlobalObjectOp && lastIns.operands[0] === recv) {
              addSite(`${GLOBAL_KEY_PREFIX}${key}`, { fn: i, pc, kind: 'global' });
            }
          }
        }
      }
      if (closures && closureOps.has(spec.id)) {
        const callee = operands[closureOps.get(spec.id)];
        if (callee < funcs.length) addSite(`#closure:${callee}`, { fn: i, pc, kind: 'closure' });
      }
      if (newObjectOps.has(spec.id)) pending.push({ pc, wide: newObjectOps.get(spec.id), shape: operands[1], valueOffset: operands[2] });
    });
    if (!ok) { stats.decodeFailures++; funcs[i].decodes = false; continue; }
    for (const p of pending) {
      const keys = shapeKeys(buf, L, p.shape, strings);
      let values = null;
      if (keys) {
        try { values = decodeLiteralValues(buf, L, L.lvOff, p.valueOffset, keys.length, strings).values.map(literalBrief); } catch { values = null; }
      }
      const lit = { fn: i, pc: p.pc, shape: p.shape, keys, values, valueOffset: p.valueOffset };
      literals.push(lit);
      if (keys) addSite(`#keys:${keys.join(',')}`, { fn: i, pc: p.pc, kind: 'literal' });
    }
  }
  return { buffer: buf, header, layout: L, strings, funcs, byName, sites, literals, stats };
}
