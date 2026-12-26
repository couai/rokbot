// Cleanroom QR Code generator (Byte mode, EC level L, Versions 1-20) rendering crisp
// Unicode half-block matrices directly in the terminal. Zero external dependencies.

// [version, dataCodewords, ecCodewordsPerBlock, numBlocks]
const VER_SPECS = [
  null,
  [1, 19, 7, 1],
  [2, 34, 10, 1],
  [3, 55, 15, 1],
  [4, 80, 20, 1],
  [5, 108, 26, 1],
  [6, 136, 18, 2],
  [7, 156, 20, 2],
  [8, 194, 24, 2],
  [9, 232, 30, 2],
  [10, 274, 18, 4],
  [11, 324, 20, 4],
  [12, 370, 24, 4],
  [13, 428, 26, 4],
  [14, 461, 30, 4],
  [15, 523, 22, 6],
  [16, 589, 24, 6],
  [17, 647, 28, 6],
  [18, 721, 30, 6],
  [19, 795, 28, 7],
  [20, 861, 28, 8],
];

const ALIGN_CENTERS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return Array.from(res);
}

function pickVersion(byteLen) {
  for (let v = 1; v < VER_SPECS.length; v++) {
    const [, dataCw] = VER_SPECS[v];
    const headerBits = v <= 9 ? 12 : 20;
    if (Math.ceil((headerBits + byteLen * 8) / 8) <= dataCw) return v;
  }
  return null;
}

function buildCodewords(bytes, version) {
  const [, dataCw, ecPerBlock, numBlocks] = VER_SPECS[version];
  const bits = [];
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  push(0b0100, 4); // Byte mode
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const maxBits = dataCw * 8;
  push(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    data.push(byte);
  }
  let padToggle = true;
  while (data.length < dataCw) {
    data.push(padToggle ? 0xec : 0x11);
    padToggle = !padToggle;
  }

  const shortLen = Math.floor(dataCw / numBlocks);
  const longBlocks = dataCw % numBlocks;
  const blocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < numBlocks; i++) {
    const len = shortLen + (i >= numBlocks - longBlocks ? 1 : 0);
    const blk = data.slice(offset, offset + len);
    offset += len;
    blocks.push(blk);
    ecBlocks.push(rsEncode(blk, ecPerBlock));
  }

  const out = [];
  const maxBlk = shortLen + (longBlocks > 0 ? 1 : 0);
  for (let i = 0; i < maxBlk; i++) {
    for (const b of blocks) if (i < b.length) out.push(b[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const b of ecBlocks) if (i < b.length) out.push(b[i]);
  }
  return out;
}

function makeMatrix(version) {
  const size = 17 + version * 4;
  const grid = Array.from({ length: size }, () => new Array(size).fill(null));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));

  const set = (r, c, v, isFunc = true) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    grid[r][c] = v ? 1 : 0;
    if (isFunc) reserved[r][c] = true;
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const dark =
          dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        set(r, c, dark, true);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0, true);
    set(i, 6, i % 2 === 0, true);
  }
  set(size - 8, 8, 1, true);

  const centers = ALIGN_CENTERS[version] || [];
  for (const r of centers) {
    for (const c of centers) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) === 2 || (dr === 0 && dc === 0);
          set(r + dr, c + dc, dark, true);
        }
      }
    }
  }

  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) set(8, i, 0, true);
    if (!reserved[i][8]) set(i, 8, 0, true);
  }
  for (let i = 0; i < 8; i++) {
    if (!reserved[8][size - 1 - i]) set(8, size - 1 - i, 0, true);
    if (!reserved[size - 1 - i][8]) set(size - 1 - i, 8, 0, true);
  }
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
    const vInfo = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = (vInfo >> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, bit, true);
      set(b, a, bit, true);
    }
  }
  return { size, grid, reserved };
}

function writeFormatInfo(grid, size, maskPattern = 0) {
  const ecLevelL = 0b01;
  const data = (ecLevelL << 3) | maskPattern;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  // ISO/IEC 18004 Figure 25: fb=0 is LSB -> (0,8) & (8,size-1); fb=14 is MSB -> (8,0) & (size-1,8)
  for (let fb = 0; fb < 15; fb++) {
    const fbit = (bits >>> fb) & 1;
    if (fb < 8) grid[8][size - 1 - fb] = fbit;
    else if (fb === 8) grid[8][7] = fbit;
    else grid[8][14 - fb] = fbit;

    if (fb < 6) grid[fb][8] = fbit;
    else if (fb < 8) grid[fb + 1][8] = fbit;
    else grid[size - 15 + fb][8] = fbit;
  }
  grid[size - 8][8] = 1;
}

export function encodeQrMatrix(text) {
  const bytes = Array.from(Buffer.from(String(text || ''), 'utf8'));
  const version = pickVersion(bytes.length);
  if (!version) return null;
  const codewords = buildCodewords(bytes, version);
  const bits = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) bits.push((cw >> i) & 1);
  }
  const { size, grid, reserved } = makeMatrix(version);
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (reserved[r][c]) continue;
        const bit = bitIdx < bits.length ? bits[bitIdx++] : 0;
        // Mask pattern 0: (r + c) % 2 === 0
        grid[r][c] = bit ^ ((r + c) % 2 === 0 ? 1 : 0);
      }
    }
    upward = !upward;
  }
  writeFormatInfo(grid, size, 0);
  return grid;
}

/** Renders text as a compact terminal QR code using Unicode half-blocks. */
export function renderTerminalQr(text, { margin = 1 } = {}) {
  const matrix = encodeQrMatrix(text);
  if (!matrix) {
    return `(内容过长，无法渲染终端二维码；请直接复制链接：${String(text).slice(0, 64)}…)`;
  }
  const n = matrix.length;
  const total = n + margin * 2;
  const at = (r, c) => {
    const mr = r - margin;
    const mc = c - margin;
    if (mr < 0 || mc < 0 || mr >= n || mc >= n) return 0; // light quiet zone
    return matrix[mr][mc] ? 1 : 0;
  };
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c++) {
      const top = at(r, c);
      const bot = r + 1 < total ? at(r + 1, c) : 0;
      if (top && bot) line += ' ';
      else if (top && !bot) line += '▄';
      else if (!top && bot) line += '▀';
      else line += '█';
    }
    lines.push(line);
  }
  return lines.join('\n');
}
