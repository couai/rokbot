// Zero-dependency ANSI Terminal GUI (TUI) engine with accurate CJK double-width alignment,
// alternate-screen rendering, keyboard parser, and interactive modal overlays.

const NO_COLOR = Boolean(process.env.NO_COLOR || process.env.TERM === 'dumb');
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;

export function stripAnsi(str) {
  return String(str ?? '').replace(ANSI_RE, '');
}

export function isWideCodePoint(cp) {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x2fffd) ||
      (cp >= 0x30000 && cp <= 0x3fffd))
  );
}

export function displayWidth(str) {
  const clean = stripAnsi(str);
  let w = 0;
  for (const ch of clean) {
    const cp = ch.codePointAt(0);
    if (cp === 0 || (cp >= 0x0300 && cp <= 0x036f)) continue;
    w += isWideCodePoint(cp) ? 2 : 1;
  }
  return w;
}

export function truncateWidth(str, maxWidth) {
  if (maxWidth <= 0) return '';
  const clean = stripAnsi(str);
  if (displayWidth(clean) <= maxWidth) return clean;
  let w = 0;
  let out = '';
  const limit = Math.max(0, maxWidth - 1);
  for (const ch of clean) {
    const cw = isWideCodePoint(ch.codePointAt(0)) ? 2 : 1;
    if (w + cw > limit) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

export function padRight(str, width) {
  const cur = displayWidth(str);
  if (cur >= width) return truncateWidth(str, width);
  return `${str}${' '.repeat(width - cur)}`;
}

const wrap = (code, s) => (NO_COLOR ? String(s) : `\x1b[${code}m${s}\x1b[0m`);

export const style = {
  bold: (s) => wrap('1', s),
  dim: (s) => wrap('2', s),
  cyan: (s) => wrap('36', s),
  blue: (s) => wrap('34', s),
  green: (s) => wrap('32', s),
  yellow: (s) => wrap('33', s),
  red: (s) => wrap('31', s),
  magenta: (s) => wrap('35', s),
  inverse: (s) => wrap('7', s),
  badgeOk: (s) => (NO_COLOR ? `[${s}]` : `\x1b[1;32m● ${s}\x1b[0m`),
  badgeWarn: (s) => (NO_COLOR ? `[${s}]` : `\x1b[1;33m● ${s}\x1b[0m`),
  badgeErr: (s) => (NO_COLOR ? `[${s}]` : `\x1b[1;31m● ${s}\x1b[0m`),
  badgeInfo: (s) => (NO_COLOR ? `[${s}]` : `\x1b[1;36m● ${s}\x1b[0m`),
};

export function boxLines(lines, width, { title = '', active = false } = {}) {
  const inner = Math.max(4, width - 2);
  const borderCol = active ? style.cyan : style.dim;
  const titleStr = title ? ` ${title} ` : '';
  const topFill = Math.max(0, inner - displayWidth(titleStr) - 1);
  const top = borderCol(`╭─`) + (title ? style.bold(titleStr) : '') + borderCol(`${'─'.repeat(topFill)}╮`);
  const body = lines.map((raw) => {
    const clean = stripAnsi(raw);
    const pad = Math.max(0, inner - displayWidth(clean) - 2);
    const content = displayWidth(clean) > inner - 2 ? truncateWidth(raw, inner - 2) : `${raw}${' '.repeat(pad)}`;
    return `${borderCol('│')} ${content} ${borderCol('│')}`;
  });
  const bottom = borderCol(`╰${'─'.repeat(inner)}╯`);
  return [top, ...body, bottom];
}

export function mergeColumns(leftLines, rightLines, leftWidth, rightWidth, height, gap = ' ') {
  const out = [];
  for (let i = 0; i < height; i++) {
    const l = leftLines[i] ?? ' '.repeat(leftWidth);
    const r = rightLines[i] ?? '';
    const lPad = Math.max(0, leftWidth - displayWidth(l));
    const rPad = Math.max(0, rightWidth - displayWidth(r));
    out.push(`${l}${' '.repeat(lPad)}${gap}${r}${' '.repeat(rPad)}`);
  }
  return out;
}

export function overlayCenter(baseLines, modalLines, cols, rows) {
  const out = [...baseLines];
  const mw = Math.max(...modalLines.map((l) => displayWidth(l)), 20);
  const mh = modalLines.length;
  const startRow = Math.max(1, Math.floor((rows - mh) / 2));
  const startCol = Math.max(0, Math.floor((cols - mw) / 2));
  for (let i = 0; i < mh && startRow + i < out.length; i++) {
    const row = startRow + i;
    const prefix = sliceWidthPrefix(out[row], startCol);
    const padLeft = ' '.repeat(Math.max(0, startCol - displayWidth(prefix)));
    const suffix = sliceWidthFrom(out[row], startCol + displayWidth(modalLines[i]));
    out[row] = `${prefix}${padLeft}${modalLines[i]}${suffix}`;
  }
  return out;
}

function sliceWidthPrefix(line, targetWidth) {
  const clean = stripAnsi(line);
  let w = 0;
  let res = '';
  for (const ch of clean) {
    const cw = isWideCodePoint(ch.codePointAt(0)) ? 2 : 1;
    if (w + cw > targetWidth) break;
    res += ch;
    w += cw;
  }
  return res;
}

function sliceWidthFrom(line, startWidth) {
  const clean = stripAnsi(line);
  let w = 0;
  let res = '';
  for (const ch of clean) {
    const cw = isWideCodePoint(ch.codePointAt(0)) ? 2 : 1;
    if (w >= startWidth) res += ch;
    w += cw;
  }
  return res;
}

export function parseKeypress(buf) {
  const s = buf.toString('utf8');
  if (s === '\u0003') return { name: 'ctrl+c' };
  if (s === '\u001b') return { name: 'escape' };
  if (s === '\r' || s === '\n') return { name: 'enter' };
  if (s === '\t') return { name: 'tab' };
  if (s === '\u007f' || s === '\b') return { name: 'backspace' };
  if (s === '\x1b[A') return { name: 'up' };
  if (s === '\x1b[B') return { name: 'down' };
  if (s === '\x1b[C') return { name: 'right' };
  if (s === '\x1b[D') return { name: 'left' };
  if (s === '\x1b[5~') return { name: 'pgup' };
  if (s === '\x1b[6~') return { name: 'pgdn' };
  if (s === '\x1b[H' || s === '\x1bOH') return { name: 'home' };
  if (s === '\x1b[F' || s === '\x1bOF') return { name: 'end' };
  if (s.startsWith('\x1b')) return { name: 'unknown', raw: s };
  return { name: 'char', char: s };
}

export class Screen {
  constructor() {
    this.active = false;
  }

  enter() {
    if (this.active) return;
    this.active = true;
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
  }

  leave() {
    if (!this.active) return;
    this.active = false;
    process.stdout.write('\x1b[?25h\x1b[?1049l');
  }

  paint(lines) {
    if (!this.active) return;
    const body = lines.map((l) => `${l}\x1b[K`).join('\r\n');
    process.stdout.write(`\x1b[H${body}\x1b[J`);
  }
}
