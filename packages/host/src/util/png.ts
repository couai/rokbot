import { deflateSync, inflateSync } from 'node:zlib';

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

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Bound both the compressed input and scanline buffer on the prompt path. */
export const MAX_PNG_REFILTER_BYTES = 128 * 1024;

/**
 * Some encoders deflate unfiltered RGB(A) rows. Try PNG's lossless Paeth
 * predictor on those images only. Keep all metadata and alpha verbatim and
 * leave interlaced, animated, already filtered or malformed PNGs alone.
 */
export function refilterSmallPng(png: Buffer): Buffer | null {
  if (png.length < 57 || png.length > MAX_PNG_REFILTER_BYTES ||
      png.readBigUInt64BE(0) !== 0x89504e470d0a1a0an || png.readUInt32BE(8) !== 13 ||
      png.toString('latin1', 12, 16) !== 'IHDR' || png[24] !== 8 ||
      png[26] !== 0 || png[27] !== 0 || png[28] !== 0) return null;
  const channels = png[25] === 2 ? 3 : png[25] === 6 ? 4 : 0;
  const stride = 1 + png.readUInt32BE(16) * channels;
  const size = stride * png.readUInt32BE(20);
  if (stride <= 1 || size === 0 || size > MAX_PNG_REFILTER_BYTES) return null;

  const data: Buffer[] = [];
  let start = 0;
  let end = 0;
  let complete = false;
  for (let i = 8; i + 12 <= png.length;) {
    const next = i + 12 + png.readUInt32BE(i);
    if (next > png.length || png.readUInt32BE(next - 4) !== crc32(png.subarray(i + 4, next - 4))) return null;
    const type = png.toString('latin1', i + 4, i + 8);
    if (type === 'acTL') return null;
    if (type === 'IDAT') {
      if (end && end !== i) return null;
      start ||= i;
      end = next;
      data.push(png.subarray(i + 8, next - 4));
    }
    if (type === 'IEND') {
      complete = next === png.length && next === i + 12;
      break;
    }
    i = next;
  }
  if (!start || !complete) return null;

  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(data), { maxOutputLength: size });
  } catch {
    return null;
  }
  if (raw.length !== size) return null;
  // Work backwards so the left, above and upper-left samples are still raw.
  for (let row = size - stride; row >= 0; row -= stride) {
    if (raw[row] !== 0) return null;
    for (let i = row + stride - 1; i > row; i--) {
      const left = i > row + channels ? raw[i - channels]! : 0;
      const up = row ? raw[i - stride]! : 0;
      const corner = row && i > row + channels ? raw[i - stride - channels]! : 0;
      const a = Math.abs(up - corner);
      const b = Math.abs(left - corner);
      const c = Math.abs(left + up - 2 * corner);
      raw[i] = raw[i]! - (a <= b && a <= c ? left : b <= c ? up : corner);
    }
    raw[row] = 4;
  }

  const compressed = deflateSync(raw, { level: 3 });
  return compressed.length + 12 < end - start
    ? Buffer.concat([png.subarray(0, start), pngChunk('IDAT', compressed), png.subarray(end)])
    : null;
}

/**
 * Generates a valid RGBA PNG image (clean gradient badge) with zero external deps.
 */
export function makeDemoPng(width = 96, height = 96): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const idx = rowStart + 1 + x * 4;
      const dx = x - width / 2;
      const dy = y - height / 2;
      const inCircle = dx * dx + dy * dy <= (width * 0.34) ** 2;
      if (inCircle) {
        raw[idx] = 255;
        raw[idx + 1] = 255;
        raw[idx + 2] = 255;
        raw[idx + 3] = 255;
      } else {
        raw[idx] = Math.round(32 + (x / width) * 64);
        raw[idx + 1] = Math.round(96 + (y / height) * 90);
        raw[idx + 2] = 235;
        raw[idx + 3] = 255;
      }
    }
  }

  const compressed = deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

type Rgb = readonly [number, number, number];

interface AvatarTheme {
  bg1: Rgb;
  bg2: Rgb;
  bg3: Rgb;
  orb1: Rgb;
  orb2: Rgb;
  body1: Rgb;
  body2: Rgb;
  accent: Rgb;
  eye: Rgb;
  silhouette: 'cat' | 'robot' | 'cyber' | 'halo' | 'orb';
  sparkles: boolean;
  halo: boolean;
}

function fnv1a(input: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function makeRng(seed: number): () => number {
  let s = seed || 0x9e3779b9;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function shiftRgb(c: Rgb, dr: number, dg: number, db: number): Rgb {
  return [clamp255(c[0] + dr), clamp255(c[1] + dg), clamp255(c[2] + db)];
}

const DEFAULT_THEMES: readonly AvatarTheme[] = [
  {
    bg1: [30, 58, 138], bg2: [99, 102, 241], bg3: [56, 189, 248],
    orb1: [129, 140, 248], orb2: [34, 211, 238],
    body1: [248, 250, 252], body2: [199, 210, 254], accent: [56, 189, 248], eye: [30, 41, 59],
    silhouette: 'orb', sparkles: true, halo: false,
  },
  {
    bg1: [124, 45, 18], bg2: [234, 88, 12], bg3: [251, 191, 36],
    orb1: [253, 186, 116], orb2: [244, 63, 94],
    body1: [255, 247, 237], body2: [254, 215, 170], accent: [249, 115, 22], eye: [67, 20, 7],
    silhouette: 'halo', sparkles: true, halo: true,
  },
  {
    bg1: [19, 78, 74], bg2: [16, 185, 129], bg3: [110, 231, 183],
    orb1: [52, 211, 153], orb2: [45, 212, 191],
    body1: [240, 253, 250], body2: [167, 243, 208], accent: [16, 185, 129], eye: [6, 78, 59],
    silhouette: 'orb', sparkles: false, halo: false,
  },
  {
    bg1: [88, 28, 135], bg2: [192, 38, 211], bg3: [244, 114, 182],
    orb1: [232, 121, 249], orb2: [96, 165, 250],
    body1: [253, 244, 255], body2: [245, 208, 254], accent: [236, 72, 153], eye: [59, 7, 100],
    silhouette: 'halo', sparkles: true, halo: true,
  },
  {
    bg1: [15, 23, 42], bg2: [37, 99, 235], bg3: [14, 165, 233],
    orb1: [56, 189, 248], orb2: [168, 85, 247],
    body1: [241, 245, 249], body2: [191, 219, 254], accent: [14, 165, 233], eye: [15, 23, 42],
    silhouette: 'orb', sparkles: true, halo: false,
  },
];

function resolveAvatarTheme(prompt: string, h1: number, h2: number): AvatarTheme {
  const p = prompt.toLowerCase();
  const hasCat = /猫|cat|kitty|kitten|fox|狐/.test(p);
  const hasCyber = /赛博|cyber|neon|朋克/.test(p);
  const hasSpace = /星空|space|galaxy|star|宇宙|星/.test(p);
  const hasForest = /森林|forest|green|自然|leaf|树|绿/.test(p);
  const hasFire = /火焰|fire|red|flame|燃|火|红/.test(p);
  const hasOcean = /海洋|ocean|blue|sea|水|海|蓝/.test(p);
  const hasGold = /黄金|gold|sun|阳|金|日/.test(p);
  const hasSakura = /樱花|pink|heart|樱|粉|桃/.test(p);
  const hasMinimal = /极简|minimal|mono|简约|黑白/.test(p);
  const hasRobot = /机器人|robot|mecha|机甲|bot|ai/.test(p);
  const hasPurple = /紫|purple|violet|薰衣草/.test(p);

  let base: AvatarTheme;
  if (hasCyber) {
    base = {
      bg1: [14, 11, 46], bg2: [134, 25, 143], bg3: [6, 182, 212],
      orb1: [244, 63, 94], orb2: [34, 211, 238],
      body1: [236, 254, 255], body2: [165, 243, 252], accent: [232, 121, 249], eye: [6, 182, 212],
      silhouette: hasCat ? 'cat' : 'cyber', sparkles: true, halo: true,
    };
  } else if (hasSpace) {
    base = {
      bg1: [9, 13, 38], bg2: [49, 46, 129], bg3: [124, 58, 237],
      orb1: [56, 189, 248], orb2: [192, 132, 252],
      body1: [238, 242, 255], body2: [196, 181, 253], accent: [56, 189, 248], eye: [30, 27, 75],
      silhouette: hasCat ? 'cat' : hasRobot ? 'robot' : 'halo', sparkles: true, halo: true,
    };
  } else if (hasFire) {
    base = {
      bg1: [69, 10, 10], bg2: [220, 38, 38], bg3: [245, 158, 11],
      orb1: [251, 146, 60], orb2: [253, 224, 71],
      body1: [255, 247, 237], body2: [254, 202, 202], accent: [249, 115, 22], eye: [69, 10, 10],
      silhouette: hasCat ? 'cat' : 'orb', sparkles: true, halo: true,
    };
  } else if (hasForest) {
    base = {
      bg1: [6, 78, 59], bg2: [16, 185, 129], bg3: [163, 230, 53],
      orb1: [110, 231, 183], orb2: [250, 204, 21],
      body1: [240, 253, 244], body2: [187, 247, 208], accent: [34, 197, 94], eye: [6, 78, 59],
      silhouette: hasCat ? 'cat' : 'orb', sparkles: true, halo: false,
    };
  } else if (hasOcean) {
    base = {
      bg1: [12, 74, 110], bg2: [2, 132, 199], bg3: [45, 212, 191],
      orb1: [56, 189, 248], orb2: [103, 232, 249],
      body1: [240, 249, 255], body2: [186, 230, 253], accent: [14, 165, 233], eye: [12, 74, 110],
      silhouette: hasCat ? 'cat' : 'orb', sparkles: true, halo: false,
    };
  } else if (hasGold) {
    base = {
      bg1: [113, 63, 18], bg2: [217, 119, 6], bg3: [253, 224, 71],
      orb1: [254, 240, 138], orb2: [251, 146, 60],
      body1: [255, 251, 235], body2: [254, 243, 199], accent: [245, 158, 11], eye: [69, 26, 3],
      silhouette: hasCat ? 'cat' : 'halo', sparkles: true, halo: true,
    };
  } else if (hasSakura) {
    base = {
      bg1: [157, 23, 77], bg2: [244, 114, 182], bg3: [253, 230, 238],
      orb1: [251, 207, 232], orb2: [196, 181, 253],
      body1: [255, 241, 242], body2: [251, 207, 232], accent: [244, 63, 94], eye: [131, 24, 67],
      silhouette: hasCat ? 'cat' : 'halo', sparkles: true, halo: true,
    };
  } else if (hasMinimal) {
    base = {
      bg1: [24, 24, 27], bg2: [63, 63, 70], bg3: [161, 161, 170],
      orb1: [228, 228, 231], orb2: [113, 113, 122],
      body1: [250, 250, 250], body2: [212, 212, 216], accent: [82, 82, 91], eye: [24, 24, 27],
      silhouette: hasCat ? 'cat' : 'halo', sparkles: false, halo: true,
    };
  } else if (hasRobot) {
    base = {
      bg1: [15, 23, 42], bg2: [51, 65, 85], bg3: [14, 165, 233],
      orb1: [56, 189, 248], orb2: [99, 102, 241],
      body1: [226, 232, 240], body2: [148, 163, 184], accent: [56, 189, 248], eye: [34, 211, 238],
      silhouette: 'robot', sparkles: true, halo: false,
    };
  } else if (hasPurple) {
    base = {
      bg1: [59, 7, 100], bg2: [126, 34, 206], bg3: [192, 132, 252],
      orb1: [216, 180, 254], orb2: [244, 114, 182],
      body1: [250, 245, 255], body2: [233, 213, 255], accent: [168, 85, 247], eye: [59, 7, 100],
      silhouette: hasCat ? 'cat' : 'halo', sparkles: true, halo: true,
    };
  } else if (hasCat) {
    base = {
      bg1: [124, 45, 18], bg2: [249, 115, 22], bg3: [253, 186, 116],
      orb1: [254, 215, 170], orb2: [244, 114, 182],
      body1: [255, 251, 235], body2: [254, 215, 170], accent: [244, 114, 182], eye: [67, 20, 7],
      silhouette: 'cat', sparkles: true, halo: false,
    };
  } else {
    base = DEFAULT_THEMES[h1 % DEFAULT_THEMES.length]!;
  }

  // Perturb palette slightly by prompt hash so distinct prompts in the same theme still produce distinct artwork
  const dr = ((h2 & 0x1f) - 16);
  const dg = (((h2 >>> 5) & 0x1f) - 16);
  const db = (((h2 >>> 10) & 0x1f) - 16);
  return {
    ...base,
    bg1: shiftRgb(base.bg1, dr, dg * 0.6, db),
    bg2: shiftRgb(base.bg2, dg, db, dr * 0.6),
    bg3: shiftRgb(base.bg3, db * 0.7, dr * 0.7, dg),
    orb1: shiftRgb(base.orb1, dr * 0.8, -dg * 0.5, db * 0.8),
    orb2: shiftRgb(base.orb2, -dr * 0.5, dg * 0.8, db * 0.5),
    halo: base.halo || ((h1 >>> 12) & 3) === 0,
  };
}

function sdTriangle(px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  const e0x = bx - ax, e0y = by - ay;
  const e1x = cx - bx, e1y = cy - by;
  const e2x = ax - cx, e2y = ay - cy;
  const v0x = px - ax, v0y = py - ay;
  const v1x = px - bx, v1y = py - by;
  const v2x = px - cx, v2y = py - cy;

  const t0 = Math.max(0, Math.min(1, (v0x * e0x + v0y * e0y) / (e0x * e0x + e0y * e0y)));
  const t1 = Math.max(0, Math.min(1, (v1x * e1x + v1y * e1y) / (e1x * e1x + e1y * e1y)));
  const t2 = Math.max(0, Math.min(1, (v2x * e2x + v2y * e2y) / (e2x * e2x + e2y * e2y)));

  const pq0x = v0x - e0x * t0, pq0y = v0y - e0y * t0;
  const pq1x = v1x - e1x * t1, pq1y = v1y - e1y * t1;
  const pq2x = v2x - e2x * t2, pq2y = v2y - e2y * t2;

  const s = Math.sign(e0x * e2y - e0y * e2x);
  const d0 = pq0x * pq0x + pq0y * pq0y;
  const d1 = pq1x * pq1x + pq1y * pq1y;
  const d2 = pq2x * pq2x + pq2y * pq2y;
  const c0 = s * (v0x * e0y - v0y * e0x);
  const c1 = s * (v1x * e1y - v1y * e1x);
  const c2 = s * (v2x * e2y - v2y * e2x);
  const d = Math.min(d0, d1, d2);
  const inside = Math.min(c0, c1, c2);
  return -Math.sqrt(d) * Math.sign(inside);
}

function sdRoundedBox(px: number, py: number, bx: number, by: number, r: number): number {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/**
 * Generates a prompt-reactive artistic 256x256 RGBA PNG avatar with zero external deps.
 * Distinct prompts produce distinct multi-stop gradients, glowing orbs, silhouettes,
 * specular glass highlights, and expressive eyes.
 */
export function generateArtisticAvatarPng(prompt: string, size = 256): Buffer {
  const normalized = prompt.trim() || 'rokbot';
  const h1 = fnv1a(normalized, 2166136261);
  const h2 = fnv1a(`v2:${normalized}`, 0x811c9dc5 ^ h1);
  const rng = makeRng(h1 ^ (h2 << 1));
  const theme = resolveAvatarTheme(normalized, h1, h2);

  const width = Math.max(32, Math.min(512, Math.round(size)));
  const height = width;

  const angle = (rng() * Math.PI * 2);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  // 3 glowing aurora bokeh orbs in normalized [-1, 1] space
  const orbs = [
    { x: -0.55 + rng() * 0.45, y: -0.55 + rng() * 0.45, r: 0.65 + rng() * 0.35, color: theme.orb1, alpha: 0.55 },
    { x: 0.25 + rng() * 0.45, y: 0.2 + rng() * 0.45, r: 0.65 + rng() * 0.35, color: theme.orb2, alpha: 0.52 },
    { x: -0.25 + rng() * 0.5, y: 0.45 + rng() * 0.25, r: 0.5 + rng() * 0.25, color: theme.accent, alpha: 0.34 },
  ];

  // Twinkling sparkles/stars
  const starCount = theme.sparkles ? 10 + Math.floor(rng() * 8) : 0;
  const stars: { x: number; y: number; r: number; bright: number }[] = [];
  for (let i = 0; i < starCount; i++) {
    const a = rng() * Math.PI * 2;
    const dist = 0.56 + rng() * 0.38;
    stars.push({
      x: Math.cos(a) * dist,
      y: Math.sin(a) * dist,
      r: 0.014 + rng() * 0.022,
      bright: 0.6 + rng() * 0.4,
    });
  }

  const eyeOffsetX = 0.145 + rng() * 0.02;
  const eyeY = -0.02 + (rng() - 0.5) * 0.04;
  const eyeRadius = theme.silhouette === 'cat' ? 0.068 : 0.062;
  const isRobotVisor = theme.silhouette === 'robot' || theme.silhouette === 'cyber';
  const headSquishY = theme.silhouette === 'cat' ? 0.92 : 0.96 + (rng() - 0.5) * 0.06;

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  const invHalf = 2 / width;
  const pxEdge = 2.2 / width;

  for (let py = 0; py < height; py++) {
    const rowStart = py * stride;
    raw[rowStart] = 0;
    const ny = (py + 0.5) * invHalf - 1;

    for (let px = 0; px < width; px++) {
      const nx = (px + 0.5) * invHalf - 1;

      // 1. Multi-stop diagonal + radial background gradient
      const proj = (nx * cosA + ny * sinA) * 0.5 + 0.5;
      const radial = Math.min(1, Math.hypot(nx, ny) * 0.72);
      const tGrad = Math.max(0, Math.min(1, proj * 0.72 + (1 - radial) * 0.28));

      let r: number;
      let g: number;
      let b: number;
      if (tGrad < 0.5) {
        const k = tGrad * 2;
        r = theme.bg1[0] + (theme.bg2[0] - theme.bg1[0]) * k;
        g = theme.bg1[1] + (theme.bg2[1] - theme.bg1[1]) * k;
        b = theme.bg1[2] + (theme.bg2[2] - theme.bg1[2]) * k;
      } else {
        const k = (tGrad - 0.5) * 2;
        r = theme.bg2[0] + (theme.bg3[0] - theme.bg2[0]) * k;
        g = theme.bg2[1] + (theme.bg3[1] - theme.bg2[1]) * k;
        b = theme.bg2[2] + (theme.bg3[2] - theme.bg2[2]) * k;
      }

      // 2. Glowing layered radial orbs
      for (let i = 0; i < orbs.length; i++) {
        const o = orbs[i]!;
        const d = Math.hypot(nx - o.x, ny - o.y) / o.r;
        if (d < 1) {
          const glow = (1 - d * d);
          const a = glow * glow * o.alpha;
          r = r + (o.color[0] - r) * a;
          g = g + (o.color[1] - g) * a;
          b = b + (o.color[2] - b) * a;
        }
      }

      // 3. Subtle orbital halo ring behind silhouette
      if (theme.halo) {
        const rx = nx * 0.92;
        const ry = (ny + 0.04) * 1.12;
        const ringDist = Math.abs(Math.hypot(rx, ry) - 0.67);
        if (ringDist < 0.06) {
          const ringGlow = Math.exp(-ringDist * ringDist / 0.00055);
          const a = ringGlow * 0.65;
          r = r + (255 - r) * a * 0.55 + (theme.accent[0] - r) * a * 0.45;
          g = g + (255 - g) * a * 0.55 + (theme.accent[1] - g) * a * 0.45;
          b = b + (255 - b) * a * 0.55 + (theme.accent[2] - b) * a * 0.45;
        }
      }

      // 4. Twinkling stars/sparkles
      for (let i = 0; i < stars.length; i++) {
        const st = stars[i]!;
        const dx = Math.abs(nx - st.x);
        const dy = Math.abs(ny - st.y);
        if (dx < st.r * 2.2 && dy < st.r * 2.2) {
          const cross = Math.exp(-((dx * dx) / (st.r * st.r * 0.12) + (dy * dy) / (st.r * st.r * 1.8)))
            + Math.exp(-((dy * dy) / (st.r * st.r * 0.12) + (dx * dx) / (st.r * st.r * 1.8)));
          const a = Math.min(1, cross * 0.75 * st.bright);
          r = r + (255 - r) * a;
          g = g + (255 - g) * a;
          b = b + (255 - b) * a;
        }
      }

      // 5. Character silhouette SDF
      const cy = ny - 0.05;
      let bodySdf: number;
      let innerEarMask = 0;
      if (theme.silhouette === 'cat') {
        const head = Math.hypot(nx, cy / headSquishY) - 0.46;
        const earL = sdTriangle(nx, ny, -0.40, -0.14, -0.34, -0.60, -0.06, -0.34) - 0.035;
        const earR = sdTriangle(nx, ny, 0.40, -0.14, 0.34, -0.60, 0.06, -0.34) - 0.035;
        bodySdf = Math.min(head, earL, earR);
        const inL = sdTriangle(nx, ny, -0.34, -0.20, -0.31, -0.50, -0.13, -0.34);
        const inR = sdTriangle(nx, ny, 0.34, -0.20, 0.31, -0.50, 0.13, -0.34);
        innerEarMask = 1 - smoothstep(-pxEdge, pxEdge, Math.min(inL, inR));
      } else if (isRobotVisor) {
        const head = sdRoundedBox(nx, cy, 0.46, 0.41, 0.18);
        const antStem = sdRoundedBox(nx, ny + 0.47, 0.035, 0.11, 0.02);
        const antTip = Math.hypot(nx, ny + 0.60) - 0.062;
        bodySdf = Math.min(head, antStem, antTip);
      } else {
        const head = Math.hypot(nx, cy / headSquishY) - 0.47;
        const nubL = Math.hypot(nx + 0.33, ny + 0.34) - 0.13;
        const nubR = Math.hypot(nx - 0.33, ny + 0.34) - 0.13;
        bodySdf = ((h1 >>> 8) & 1) === 0 ? head : Math.min(head, nubL, nubR);
      }

      // Soft drop shadow beneath silhouette
      const shadowDist = Math.hypot(nx, (ny - 0.14) / 0.92) - 0.46;
      if (shadowDist > -0.1 && shadowDist < 0.22) {
        const sh = (1 - smoothstep(-0.04, 0.20, shadowDist)) * 0.28;
        r *= 1 - sh;
        g *= 1 - sh;
        b *= 1 - sh;
      }

      // Fill silhouette with smooth anti-aliasing + internal shading + rim light + specular glass highlight
      const bodyAlpha = 1 - smoothstep(-pxEdge, pxEdge, bodySdf);
      if (bodyAlpha > 0.001) {
        const shadeT = Math.max(0, Math.min(1, (nx * 0.35 + ny * 0.65) * 0.6 + 0.5));
        let br = theme.body1[0] + (theme.body2[0] - theme.body1[0]) * shadeT;
        let bg = theme.body1[1] + (theme.body2[1] - theme.body1[1]) * shadeT;
        let bb = theme.body1[2] + (theme.body2[2] - theme.body1[2]) * shadeT;

        // Inner ear blush for cat/fox
        if (innerEarMask > 0.01) {
          const ea = innerEarMask * 0.55;
          br = br + (theme.accent[0] - br) * ea;
          bg = bg + (theme.accent[1] - bg) * ea;
          bb = bb + (theme.accent[2] - bb) * ea;
        }

        // Rim light around silhouette border
        const rim = smoothstep(-0.11, -0.005, bodySdf) * 0.35;
        br = br + (theme.accent[0] - br) * rim;
        bg = bg + (theme.accent[1] - bg) * rim;
        bb = bb + (theme.accent[2] - bb) * rim;

        // Upper-left specular glass highlight
        const specDist = Math.hypot((nx + 0.17) * 1.15, (ny + 0.22) * 1.75);
        if (specDist < 0.26) {
          const sa = (1 - smoothstep(0.04, 0.26, specDist)) * 0.58;
          br = br + (255 - br) * sa;
          bg = bg + (255 - bg) * sa;
          bb = bb + (255 - bb) * sa;
        }

        // Expressive eyes / robot visor
        if (isRobotVisor) {
          const visorSdf = sdRoundedBox(nx, ny - 0.02, 0.33, 0.125, 0.085);
          const visorAlpha = 1 - smoothstep(-pxEdge, pxEdge, visorSdf);
          if (visorAlpha > 0.001) {
            let vr = 15;
            let vg = 23;
            let vb = 42;
            const eL = Math.hypot(nx + eyeOffsetX, ny - 0.02) - 0.056;
            const eR = Math.hypot(nx - eyeOffsetX, ny - 0.02) - 0.056;
            const eyeGlow = Math.exp(-Math.min(Math.max(eL, 0), Math.max(eR, 0)) * 22);
            const eyeCore = 1 - smoothstep(-pxEdge, pxEdge, Math.min(eL, eR));
            vr = vr + (theme.eye[0] - vr) * Math.min(1, eyeGlow * 0.55 + eyeCore * 0.9);
            vg = vg + (theme.eye[1] - vg) * Math.min(1, eyeGlow * 0.55 + eyeCore * 0.9);
            vb = vb + (theme.eye[2] - vb) * Math.min(1, eyeGlow * 0.55 + eyeCore * 0.9);
            const hlL = Math.hypot(nx + eyeOffsetX + 0.018, ny - 0.002) - 0.018;
            const hlR = Math.hypot(nx - eyeOffsetX + 0.018, ny - 0.002) - 0.018;
            const hl = 1 - smoothstep(-pxEdge, pxEdge, Math.min(hlL, hlR));
            vr = vr + (255 - vr) * hl;
            vg = vg + (255 - vg) * hl;
            vb = vb + (255 - vb) * hl;
            br = br + (vr - br) * visorAlpha;
            bg = bg + (vg - bg) * visorAlpha;
            bb = bb + (vb - bb) * visorAlpha;
          }
        } else {
          // Soft cheek blush
          const chL = Math.hypot((nx + 0.23) * 1.1, (ny - 0.13) * 1.55);
          const chR = Math.hypot((nx - 0.23) * 1.1, (ny - 0.13) * 1.55);
          const chMin = Math.min(chL, chR);
          if (chMin < 0.13) {
            const ba = (1 - smoothstep(0.02, 0.13, chMin)) * 0.34;
            br = br + (244 - br) * ba;
            bg = bg + (114 - bg) * ba;
            bb = bb + (182 - bb) * ba;
          }

          // Expressive eyes + white catchlights
          const eL = Math.hypot(nx + eyeOffsetX, (ny - eyeY) * 0.92) - eyeRadius;
          const eR = Math.hypot(nx - eyeOffsetX, (ny - eyeY) * 0.92) - eyeRadius;
          const eyeAlpha = 1 - smoothstep(-pxEdge, pxEdge, Math.min(eL, eR));
          if (eyeAlpha > 0.001) {
            let er = theme.eye[0];
            let eg = theme.eye[1];
            let eb = theme.eye[2];
            const cL = Math.hypot(nx + eyeOffsetX + 0.02, ny - eyeY + 0.02) - 0.022;
            const cR = Math.hypot(nx - eyeOffsetX + 0.02, ny - eyeY + 0.02) - 0.022;
            const catchAlpha = 1 - smoothstep(-pxEdge, pxEdge, Math.min(cL, cR));
            er = er + (255 - er) * catchAlpha;
            eg = eg + (255 - eg) * catchAlpha;
            eb = eb + (255 - eb) * catchAlpha;
            br = br + (er - br) * eyeAlpha;
            bg = bg + (eg - bg) * eyeAlpha;
            bb = bb + (eb - bb) * eyeAlpha;
          }

          // Cute subtle smile arc
          const smileY = ny - (eyeY + 0.125);
          if (Math.abs(nx) < 0.11 && smileY > -0.02 && smileY < 0.09) {
            const arc = Math.abs(Math.hypot(nx, smileY + 0.03) - 0.085);
            const smAlpha = (1 - smoothstep(0.008, 0.022, arc)) * 0.85;
            br = br + (theme.eye[0] - br) * smAlpha;
            bg = bg + (theme.eye[1] - bg) * smAlpha;
            bb = bb + (theme.eye[2] - bb) * smAlpha;
          }
        }

        r = r + (br - r) * bodyAlpha;
        g = g + (bg - g) * bodyAlpha;
        b = b + (bb - b) * bodyAlpha;
      }

      // Subtle vignette at corners
      const vig = Math.max(0, Math.hypot(nx, ny) - 0.85) * 0.25;
      const idx = rowStart + 1 + px * 4;
      raw[idx] = clamp255(r * (1 - vig));
      raw[idx + 1] = clamp255(g * (1 - vig));
      raw[idx + 2] = clamp255(b * (1 - vig));
      raw[idx + 3] = 255;
    }
  }

  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
