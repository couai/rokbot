/**
 * Frameless 60fps animated Electron Orbital Setup & Uninstall Wizard HTML generator.
 * Uses the exact 7 canonical organic RokBot SVG mascot silhouettes from `avatar-shapes.ts`
 * with matte radial shading, subtle depth-of-field blur, and calm floating drift keyframes.
 */

const MASCOT_PATHS = {
  hex: 'M1.65 43.87L1.93 41.52L2.26 40.39L3.55 37.19L4.17 36.11L21.59 14.29L27.84 7.26L29.73 5.73L32.79 4.11L33.86 3.68L36.19 3.18L38.76 3.19L41.57 3.71L72.81 11.94L75.45 13.07L76.66 13.78L78.92 15.5L79.85 16.42L81.52 18.53L83.08 21.25L96.53 49.46L97.59 52.16L97.92 53.46L98.11 54.72L98.1 57.14L97.56 59.43L96.75 61.53L96.27 62.63L94.9 64.75L78.24 85.53L71.98 92.56L70.1 94.09L67.03 95.71L65.96 96.15L63.63 96.64L61.06 96.63L58.25 96.12L27.01 87.88L25.66 87.36L23.16 86.04L20.91 84.32L19.97 83.4L18.31 81.29L16.75 78.58L3.97 51.78L2.7 49L2.24 47.66L1.71 45.1L1.65 43.87Z',
  star: 'M20.98 20.87L20.98 16.41L21.15 15.17L22.58 11.79L23.16 10.82L28.96 4.35L29.86 3.7L32.67 2.3L33.77 2L34.95 1.88L36.17 1.95L37.41 2.2L40.59 3.28L41.76 3.91L42.88 4.74L43.94 5.78L51.92 14.78L52.98 15.81L54.15 16.66L55.39 17.31L56.68 17.75L57.98 17.98L59.53 17.87L60.73 17.39L69.95 12.56L71.16 12.08L72.4 11.84L73.67 11.83L74.93 12.03L76.17 12.42L77.36 12.98L78.48 13.71L79.51 14.56L80.43 15.54L81.21 16.62L81.83 17.77L82.28 18.99L82.52 20.26L82.54 21.55L82.31 22.85L79.5 33.02L79.34 33.98L79.36 34.73L79.63 36.01L80.11 37.26L80.8 38.46L81.67 39.57L82.72 40.56L83.92 41.42L94.17 47.59L95.38 48.44L96.41 49.39L97.24 50.43L97.9 51.53L99.26 54.46L99.57 55.67L99.69 56.86L99.62 58.02L99.36 59.12L98.66 60.97L98.21 62L97.58 62.91L92.54 68.57L91.73 69.35L88.58 71.31L87.42 71.72L82.99 72.49L78.01 72.81L78.84 78.95L78.84 83.41L78.68 84.65L77.24 88.03L76.66 89L70.86 95.47L69.97 96.12L67.15 97.52L66.05 97.82L64.88 97.94L63.66 97.88L62.41 97.62L59.23 96.54L58.06 95.92L56.94 95.08L55.88 94.04L47.91 85.04L46.85 84.01L45.68 83.17L44.43 82.52L43.14 82.07L41.84 81.84L40.29 81.95L39.09 82.43L29.87 87.26L28.66 87.75L27.42 87.99L26.15 88L24.9 87.8L23.66 87.4L22.47 86.84L21.34 86.12L20.31 85.26L19.39 84.28L18.61 83.2L17.99 82.05L17.54 80.83L17.3 79.56L17.28 78.27L17.51 76.98L20.32 66.81L20.48 65.84L20.46 65.09L20.19 63.81L19.71 62.56L19.02 61.37L18.15 60.25L17.1 59.26L15.9 58.41L5.66 52.23L4.44 51.39L3.42 50.43L2.58 49.39L1.06 46.55L0.56 45.36L0.25 44.15L0.14 42.96L0.2 41.8L0.46 40.7L1.61 37.83L2.24 36.92L7.28 31.25L8.1 30.48L11.24 28.52L12.4 28.1L16.83 27.34L21.81 27.01L20.98 20.87Z',
  cloud: 'M99.81 49.91L99.64 53.17L98.75 57.64L98 60.13L96.84 62.49L94.39 66.32L93.22 67.85L92.32 68.8L87.93 72.53L85.85 73.92L79.83 76.85L76.45 77.88L74.78 79.81L73.64 80.84L70.52 83.54L68.39 85.03L63.23 87.51L61.77 88.1L59.76 88.7L57.7 89.07L53.55 89.47L50.43 89.51L48.88 89.35L46.33 88.86L41.94 87.41L40.75 88.08L38.32 89.05L36.47 89.51L33.3 90.01L30.74 90.11L28.84 89.97L26.97 89.64L24.54 88.97L21.65 87.76L18.93 86.19L16.42 84.29L14.17 82.1L12.2 79.64L10.56 76.96L9.29 74.08L8.74 72.27L8.25 69.78L7.92 66.66L7.88 64.8L8.06 62.91L8.63 60.39L10.21 56.2L10.75 55.07L10.86 54.53L9.8 51.49L9.24 48.85L8.86 42.31L8.92 40.64L9.33 37.89L11.25 31.47L11.93 29.93L12.77 28.47L14.93 25.19L15.9 23.81L17.78 21.73L22.04 18.13L24.35 16.59L29.84 14.07L32.4 13.2L33.99 12.86L39.27 12.2L41.88 12.11L44.97 12.41L50.39 13.57L53.37 12.24L54.93 11.77L58.69 11.1L61.47 10.9L64.22 11.11L66.39 11.57L69.01 12.43L71.5 13.62L72.93 14.46L74.74 15.74L76.82 17.56L77.98 18.74L80.02 21.34L81.42 23.71L82.11 25.21L82.77 26.04L85.68 27.34L88.34 29.05L92.2 32.39L94.37 34.82L96.19 37.51L97.84 41.03L99.39 46.67L99.81 49.91Z',
  square: 'M0.1 32.08L0.32 30.38L0.89 28.47L1.58 26.99L2.1 26.34L7.22 20.72L8.83 19.72L11.88 18.27L62.24 4.54L64.36 4.32L65.37 4.36L67.27 4.75L68.17 5.1L69.84 6.09L70.62 6.74L72.07 8.34L73.37 10.35L98.27 62.47L99.19 64.76L99.48 65.81L99.72 67.75L99.49 69.44L98.64 72.12L97.72 73.48L92.61 79.1L90.98 80.1L87.95 81.55L37.58 95.29L35.46 95.5L34.45 95.46L32.55 95.07L31.66 94.72L29.98 93.73L28.46 92.33L27.08 90.53L25.86 88.32L1.55 37.36L1.03 36.18L0.34 34.01L0.1 32.08Z',
  heart: 'M86.86 49.91L76.3 75.62L75.3 77.37L72.65 81.21L71.57 82.32L67.94 85.3L66.61 86.13L65.18 86.77L61.25 88.21L59.73 88.56L57.11 88.76L52.96 88.61L51.42 88.39L49.91 88L47.01 86.8L16.39 71.68L13.83 70.12L10.9 67.9L8.66 65.75L6.25 62.85L4.53 60.18L3.11 57.32L1.39 53.09L0.53 49.91L0.1 46.65L0.15 43.36L0.66 38.76L1.43 35.55L2.71 32.5L5.05 28.51L6.54 26.36L8.29 24.41L12.35 21.08L14.95 19.25L16.63 18.32L18.39 17.56L23.65 15.69L26.58 14.99L29.56 14.66L35.21 14.42L37.93 14.62L40.05 14.96L42.98 12.49L45.3 10.91L47.29 9.87L51 8.35L53.81 7.46L56.13 7.01L59.08 6.75L62.07 6.82L65.62 7.32L70.3 8.57L73.69 9.95L76.38 11.4L79.41 13.48L82.17 15.92L84.61 18.67L86.04 20.66L86.99 22.22L88.58 25.52L89.93 29.52L90.61 33.05L90.76 36.05L90.65 37.85L90.12 40.81L88.92 44.78L86.86 49.91Z',
  teardrop: 'M10.49 57.85L10.64 53.2L11.1 49.66L11.46 47.85L19.37 18.78L20.17 16.2L20.92 14.27L21.95 12.15L23.54 9.64L25 7.95L26.41 6.7L28.34 5.49L30.07 4.76L31.95 4.27L33.98 4.08L36.35 4.15L39.43 4.68L42.35 5.56L44.86 6.54L72.34 18.64L73.96 19.49L76.99 21.37L80.75 24.14L83.28 26.42L86.6 30.16L89.22 33.75L91.62 37.95L93.47 42.34L94.73 46.44L95.66 51L96.03 55.58L95.96 59.77L95.46 64.22L94.43 68.57L93.18 72.41L91.51 76.1L89.49 79.74L87.31 82.88L84.95 85.73L81.64 89L78.34 91.64L74.92 93.88L70.71 96.04L67.47 97.33L62.67 98.71L58.26 99.46L54.68 99.72L50.9 99.67L47.02 99.29L43.13 98.52L39 97.29L35.2 95.75L31.27 93.66L27.83 91.34L24.29 88.46L21.08 85.14L18.46 81.79L15.9 77.82L14.46 74.98L12.71 70.47L11.49 66.21L10.68 61.27L10.49 57.85Z',
  blob: 'M95.81 49.91L95.59 54.41L94.93 58.86L93.84 63.24L92.32 67.48L90.39 71.55L88.08 75.41L85.39 79.03L82.37 82.37L79.03 85.39L75.41 88.08L71.55 90.39L67.48 92.32L63.24 93.84L58.86 94.93L54.41 95.59L49.91 95.81L45.41 95.59L40.96 94.93L36.59 93.84L32.34 92.32L28.27 90.39L24.41 88.08L20.79 85.39L17.45 82.37L14.43 79.03L11.75 75.41L9.43 71.55L7.5 67.48L5.98 63.24L4.89 58.86L4.23 54.41L4.01 49.91L4.23 45.41L4.89 40.96L5.98 36.59L7.5 32.34L9.43 28.27L11.75 24.41L14.43 20.79L17.45 17.45L20.79 14.43L24.41 11.75L28.27 9.43L32.34 7.5L36.59 5.98L40.96 4.89L45.41 4.23L49.91 4.01L54.41 4.23L58.86 4.89L63.24 5.98L67.48 7.5L71.55 9.43L75.41 11.75L79.03 14.43L82.37 17.45L85.39 20.79L88.08 24.41L90.39 28.27L92.32 32.34L93.84 36.59L94.93 40.96L95.59 45.41L95.81 49.91Z',
} as const;

function parseHex(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function mixHex(baseHex: string, targetHex: string, amount: number): string {
  const [br, bg, bb] = parseHex(baseHex);
  const [tr, tg, tb] = parseHex(targetHex);
  const f = Math.max(0, Math.min(1, amount));
  const r = Math.round(br + (tr - br) * f);
  const g = Math.round(bg + (tg - bg) * f);
  const b = Math.round(bb + (tb - bb) * f);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

interface MascotSpec {
  id: string;
  shape: keyof typeof MASCOT_PATHS;
  hex: string;
  size: number;
  x: string;
  y: string;
  rot: number;
  blur: number;
  opacity: number;
  dur: string;
  dx: number;
  dy: number;
  sway: number;
  dots?: boolean;
  eyeOffsetY?: number;
  eyeScale?: number;
}

const ORBITAL_SPECS: MascotSpec[] = [
  { id: 'hex', shape: 'hex', hex: '#8E9AAF', size: 42, x: '44%', y: '13%', rot: -8, blur: 1.9, opacity: 0.78, dur: '6.8s', dx: 4, dy: 6, sway: 2.2, eyeScale: 0.85 },
  { id: 'star', shape: 'star', hex: '#D89614', size: 70, x: '13%', y: '26%', rot: -10, blur: 0, opacity: 0.96, dur: '7.4s', dx: 6, dy: -5, sway: 2.4 },
  { id: 'cloud', shape: 'cloud', hex: '#D96B27', size: 76, x: '87%', y: '24%', rot: 4, blur: 0, opacity: 0.98, dur: '8.1s', dx: -6, dy: 6, sway: -2.0, eyeOffsetY: 1 },
  { id: 'square', shape: 'square', hex: '#8462E8', size: 50, x: '8%', y: '56%', rot: -14, blur: 0.4, opacity: 0.92, dur: '6.4s', dx: 5, dy: 6, sway: -2.6 },
  { id: 'heart', shape: 'heart', hex: '#D94462', size: 52, x: '92%', y: '53%', rot: 10, blur: 0, opacity: 0.94, dur: '7.0s', dx: -5, dy: 5, sway: 2.2, eyeOffsetY: -2, eyeScale: 0.9 },
  { id: 'teardrop', shape: 'teardrop', hex: '#179E8D', size: 56, x: '12%', y: '82%', rot: -6, blur: 0, opacity: 0.9, dur: '8.3s', dx: 6, dy: -5, sway: 1.9, eyeOffsetY: 5 },
  { id: 'blob', shape: 'blob', hex: '#236CEB', size: 62, x: '88%', y: '82%', rot: 6, blur: 0, opacity: 0.94, dur: '8.7s', dx: -6, dy: -5, sway: 1.8, dots: true },
];

function renderMascotSvg(spec: MascotSpec, uidPrefix: string, desaturated = false): string {
  const uid = `${uidPrefix}-${spec.id}`;
  const top = mixHex(spec.hex, '#FFFBF5', 0.08);
  const bot = mixHex(spec.hex, '#1D1815', 0.12);
  const strokeCol = mixHex(spec.hex, '#1D1815', 0.22);
  const filterParts: string[] = [];
  if (spec.blur > 0) filterParts.push(`blur(${spec.blur}px)`);
  if (desaturated) filterParts.push('saturate(0.16)');
  filterParts.push(
    `drop-shadow(0 ${Math.round(spec.size * 0.12)}px ${Math.round(spec.size * 0.22)}px ${
      desaturated ? 'rgba(100,116,139,0.16)' : `${spec.hex}36`
    })`,
  );

  const face = spec.dots
    ? `<g transform="translate(50, ${50 + (spec.eyeOffsetY ?? 0)}) rotate(-6)">
         <circle class="orb-dot d1" cx="-13.5" cy="0" r="4.8" fill="#FFFFFF" opacity="0.78"/>
         <circle class="orb-dot d2" cx="0" cy="0" r="4.8" fill="#FFFFFF" opacity="0.96"/>
         <circle class="orb-dot d3" cx="13.5" cy="0" r="4.8" fill="#FFFFFF" opacity="0.78"/>
       </g>`
    : `<g transform="translate(50, ${50 + (spec.eyeOffsetY ?? 0)}) scale(${spec.eyeScale ?? 1}) rotate(-7)">
         <rect x="-12.5" y="-11.5" width="9.2" height="23" rx="4.6" fill="#FFFFFF"/>
         <rect x="3.3" y="-11.5" width="9.2" height="23" rx="4.6" fill="#FFFFFF"/>
       </g>`;

  return `<div class="mascot-wrap" data-mascot="${spec.id}" style="left:${spec.x};top:${spec.y};opacity:${desaturated ? (spec.opacity * 0.6).toFixed(2) : spec.opacity};--rot:${spec.rot}deg;--dx:${spec.dx}px;--dy:${spec.dy}px;--sway:${spec.sway}deg;animation-duration:${spec.dur};">
    <svg width="${spec.size}" height="${spec.size}" viewBox="0 0 100 100" style="filter:${filterParts.join(' ')};display:block;">
      <defs>
        <radialGradient id="${uid}-g" cx="38%" cy="30%" r="72%">
          <stop offset="0%" stop-color="${top}"/>
          <stop offset="56%" stop-color="${spec.hex}"/>
          <stop offset="100%" stop-color="${bot}"/>
        </radialGradient>
      </defs>
      <path d="${MASCOT_PATHS[spec.shape]}" fill="url(#${uid}-g)" stroke="${strokeCol}" stroke-opacity="0.16" stroke-width="1.2"/>
      ${face}
    </svg>
  </div>`;
}

export function buildSetupWizardHtml(options: {
  mode: 'install' | 'uninstall';
  appIconDataUrl: string;
}): string {
  const isUninstall = options.mode === 'uninstall';
  const safeIcon = JSON.stringify(options.appIconDataUrl);
  const mascotsHtml = ORBITAL_SPECS.map((s) => renderMascotSvg(s, 'm', isUninstall)).join('');
  const heroOrbHtml = renderMascotSvg(
    {
      id: 'hero-orb',
      shape: 'blob',
      hex: '#236CEB',
      size: 92,
      x: '50%',
      y: '34%',
      rot: 3,
      blur: 0,
      opacity: 1,
      dur: '4.2s',
      dx: 0,
      dy: -6,
      sway: 2.2,
      dots: true,
    },
    'hero',
    isUninstall,
  );

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: file:;" />
<title>RokBot Setup</title>
<style>
  :root {
    --bg: #FCFCFC;
    --card: rgba(255, 255, 255, 0.92);
    --fg: #0F172A;
    --fg-sub: #52525B;
    --fg-muted: #71717A;
    --fg-faint: #94A3B8;
    --border: #E4E4E7;
    --border-strong: #0B0B0B;
    --input-bg: rgba(255, 255, 255, 0.96);
    --soft: #F4F4F5;
    --accent: #0B0B0B;
    --accent-fg: #FFFFFF;
    --mist-1: rgba(56, 189, 248, 0.13);
    --mist-2: rgba(167, 139, 250, 0.08);
    --shadow: 0 18px 46px rgba(15, 23, 42, 0.18), 0 0 0 1px rgba(15, 23, 42, 0.08);
  }
  html.dark {
    --bg: #111114;
    --card: rgba(24, 24, 28, 0.92);
    --fg: #FAFAFA;
    --fg-sub: #A1A1AA;
    --fg-muted: #8E8E93;
    --fg-faint: #636366;
    --border: rgba(255, 255, 255, 0.12);
    --border-strong: #FAFAFA;
    --input-bg: rgba(30, 30, 35, 0.96);
    --soft: rgba(255, 255, 255, 0.08);
    --accent: #FAFAFA;
    --accent-fg: #0B0B0B;
    --mist-1: rgba(37, 99, 235, 0.2);
    --mist-2: rgba(124, 58, 237, 0.12);
    --shadow: 0 22px 54px rgba(0, 0, 0, 0.56), 0 0 0 1px rgba(255, 255, 255, 0.12);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body {
    width: 100%; height: 100%; overflow: hidden;
    background: transparent;
    padding: 14px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif;
    -webkit-font-smoothing: antialiased;
    color: var(--fg);
  }
  .shell {
    width: 100%; height: 100%;
    border-radius: 18px;
    background: var(--bg);
    box-shadow: var(--shadow);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    position: relative;
  }
  .titlebar {
    height: 38px;
    padding: 0 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    position: relative;
    z-index: 30;
    -webkit-app-region: drag;
    flex-shrink: 0;
  }
  .tb-left { display: flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 600; color: var(--fg); }
  .tb-left img { width: 16px; height: 16px; border-radius: 4px; }
  .tb-right { display: flex; align-items: center; gap: 6px; -webkit-app-region: no-drag; }
  .mini-pill {
    height: 24px; padding: 0 9px; border-radius: 99px;
    border: 1px solid var(--border); background: var(--card); color: var(--fg);
    font-size: 10.5px; font-weight: 600; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .win-btn {
    width: 26px; height: 24px; border-radius: 7px; border: none; background: transparent;
    color: var(--fg-muted); font-size: 14px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    transition: background 140ms ease, color 140ms ease;
  }
  .win-btn:hover { background: var(--soft); color: var(--fg); }
  .win-btn.close:hover { background: #ef4444; color: #fff; }
  .stage {
    flex: 1; position: relative; overflow: hidden;
    display: flex; flex-direction: column;
  }
  .mist {
    position: absolute; left: 50%; top: 44%; transform: translate(-50%, -50%);
    width: 390px; height: 390px; border-radius: 50%;
    background: radial-gradient(circle, var(--mist-1) 0%, var(--mist-2) 44%, transparent 72%);
    pointer-events: none; z-index: 0;
    animation: mistPulse 6s ease-in-out infinite;
  }
  @keyframes mistPulse {
    0%, 100% { transform: translate(-50%, -50%) scale(1); }
    50% { transform: translate(-50%, -50%) scale(1.07); }
  }
  .mascot-wrap {
    position: absolute;
    pointer-events: none;
    z-index: 1;
    transform: translate(-50%, -50%) rotate(var(--rot, 0deg));
    animation-name: floatDrift;
    animation-timing-function: ease-in-out;
    animation-iteration-count: infinite;
    transition: opacity 260ms ease, filter 260ms ease;
  }
  @keyframes floatDrift {
    0%, 100% { transform: translate(calc(-50% - var(--dx, 0px)), calc(-50% - var(--dy, 0px))) rotate(calc(var(--rot, 0deg) - var(--sway, 0deg))); }
    50% { transform: translate(calc(-50% + var(--dx, 0px)), calc(-50% + var(--dy, 0px))) rotate(calc(var(--rot, 0deg) + var(--sway, 0deg))); }
  }
  .orb-dot { animation: dotPulse 1.4s ease-in-out infinite; }
  .orb-dot.d2 { animation-delay: 0.18s; }
  .orb-dot.d3 { animation-delay: 0.36s; }
  @keyframes dotPulse {
    0%, 100% { opacity: 0.52; }
    50% { opacity: 1; }
  }
  .view {
    position: relative; z-index: 10; flex: 1;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 0 72px 14px; text-align: center;
    animation: viewIn 220ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  .hidden { display: none !important; }
  @keyframes viewIn {
    from { opacity: 0; transform: translateY(8px); }
    to { opacity: 1; transform: translateY(0); }
  }
  h1.brand { font-size: 36px; font-weight: 800; letter-spacing: -0.03em; line-height: 1.05; }
  p.tagline { font-size: 13.5px; color: var(--fg-sub); margin-top: 6px; line-height: 1.5; }
  .existing-pill {
    margin-top: 9px; padding: 3px 10px; border-radius: 99px;
    border: 1px solid var(--border); background: var(--soft);
    font-size: 11px; font-weight: 500; color: var(--fg-sub);
  }
  .path-area { width: 100%; max-width: 430px; margin-top: 16px; text-align: left; }
  .path-label { font-size: 11px; color: var(--fg-muted); margin-bottom: 5px; padding-left: 2px; }
  .path-box {
    display: flex; align-items: center; gap: 6px;
    background: var(--input-bg); border: 1px solid var(--border);
    border-radius: 11px; padding: 4px 4px 4px 11px;
    box-shadow: 0 4px 14px rgba(15, 23, 42, 0.04);
  }
  .path-box input {
    flex: 1; min-width: 0; border: none; outline: none; background: transparent;
    color: var(--fg); font-size: 12px;
    font-family: "Cascadia Mono", "Consolas", "SF Mono", monospace;
    user-select: text;
  }
  .browse-btn {
    height: 28px; padding: 0 12px; border-radius: 8px; border: none;
    background: var(--soft); color: var(--fg); font-size: 11.5px; font-weight: 600;
    cursor: pointer; flex-shrink: 0;
  }
  .browse-btn:hover { opacity: 0.85; }
  .adv-card {
    margin-top: 9px;
    background: var(--card);
    backdrop-filter: blur(16px);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 11px 13px;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 9px 14px;
    animation: viewIn 180ms ease;
  }
  .chk-row {
    display: flex; align-items: center; gap: 7px;
    font-size: 11.5px; color: var(--fg); cursor: pointer;
  }
  .chk-row input {
    appearance: none; -webkit-appearance: none;
    position: relative; flex-shrink: 0; margin: 0;
    width: 15px; height: 15px; border-radius: 4px;
    border: 1.5px solid var(--border-strong, rgba(17, 17, 17, 0.28));
    background: var(--bg-card, #ffffff);
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
  }
  .chk-row input:hover {
    border-color: var(--accent);
  }
  .chk-row input:focus-visible {
    outline: none;
    box-shadow: 0 0 0 2px rgba(17, 17, 17, 0.16);
  }
  .chk-row input:checked {
    background: var(--accent);
    border-color: var(--accent);
  }
  .chk-row input:checked::after {
    content: "";
    position: absolute;
    left: 4px; top: 1px;
    width: 4.5px; height: 8px;
    border: solid var(--accent-fg, #ffffff);
    border-width: 0 1.8px 1.8px 0;
    transform: rotate(45deg);
  }
  .cta-wrap {
    margin-top: 16px; display: flex; flex-direction: column; align-items: center; gap: 9px;
  }
  .btn-primary {
    min-width: 172px; height: 39px; padding: 0 26px; border-radius: 99px; border: none;
    background: var(--accent); color: var(--accent-fg);
    font-size: 13.5px; font-weight: 600; cursor: pointer;
    box-shadow: 0 8px 20px rgba(11, 11, 11, 0.16);
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    transition: transform 140ms ease, opacity 140ms ease;
  }
  .btn-primary:hover { opacity: 0.9; }
  .btn-primary:active { transform: scale(0.98); }
  .btn-primary:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn-ghost {
    min-width: 96px; height: 36px; padding: 0 18px; border-radius: 99px;
    border: 1px solid var(--border); background: var(--card); color: var(--fg);
    font-size: 12.5px; font-weight: 600; cursor: pointer;
  }
  .btn-ghost:hover { background: var(--soft); }
  .adv-toggle {
    background: none; border: none; color: var(--fg-muted); font-size: 11.5px;
    cursor: pointer; padding: 3px 8px; border-radius: 8px;
  }
  .adv-toggle:hover { color: var(--fg); background: var(--soft); }
  .err-box {
    margin-top: 10px; max-width: 430px; padding: 8px 12px; border-radius: 10px;
    background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.28);
    color: #dc2626; font-size: 11.5px;
  }
  .foot-note {
    text-align: center; font-size: 10.5px; color: var(--fg-faint);
    padding: 0 18px 12px; position: relative; z-index: 15; flex-shrink: 0;
  }
  .prog-wrap { width: 100%; max-width: 390px; display: flex; flex-direction: column; gap: 10px; margin-top: 145px; }
  .prog-track { width: 100%; height: 7px; border-radius: 99px; background: var(--soft); overflow: hidden; }
  .prog-fill { height: 100%; width: 0%; border-radius: 99px; background: var(--accent); transition: width 180ms ease; }
  .prog-step { font-size: 11.5px; color: var(--fg-muted); font-family: "Cascadia Mono", "Consolas", monospace; }
  .done-badge {
    width: 44px; height: 44px; border-radius: 50%;
    background: var(--accent); color: var(--accent-fg);
    display: flex; align-items: center; justify-content: center;
    font-size: 20px; font-weight: 700; margin-bottom: 10px;
  }
  .frost-card {
    width: 100%; max-width: 460px; padding: 22px 24px; border-radius: 16px;
    background: var(--card); backdrop-filter: blur(18px);
    border: 1px solid var(--border); box-shadow: 0 16px 36px rgba(15, 23, 42, 0.08);
    text-align: left; display: flex; flex-direction: column; gap: 11px;
  }
  .radio-card {
    border: 1.5px solid var(--border); border-radius: 12px; padding: 11px 13px;
    display: flex; gap: 10px; align-items: flex-start; cursor: pointer; background: var(--input-bg);
    transition: border-color 140ms ease;
  }
  .radio-card.selected { border-color: var(--border-strong); }
  .radio-card input { margin-top: 2px; accent-color: var(--accent); cursor: pointer; }
  .radio-card strong { display: block; font-size: 12.5px; color: var(--fg); }
  .radio-card span { display: block; font-size: 11px; color: var(--fg-muted); margin-top: 2px; }
</style>
</head>
<body>
<div class="shell">
  <div class="titlebar">
    <div class="tb-left">
      <img id="tb-icon" alt="" />
      <span id="tb-title">${isUninstall ? '卸载 RokBot' : 'RokBot 安装'}</span>
    </div>
    <div class="tb-right">
      <button type="button" class="mini-pill" id="btn-lang">中 / EN</button>
      <button type="button" class="win-btn" id="btn-theme" title="Toggle theme">☀</button>
      <button type="button" class="win-btn" id="btn-min" title="Minimize">—</button>
      <button type="button" class="win-btn close" id="btn-close" title="Close">×</button>
    </div>
  </div>

  <div class="stage">
    ${isUninstall ? '' : '<div class="mist"></div>'}
    <div id="orbital-layer">${mascotsHtml}</div>
    <div id="hero-orb-layer" class="hidden">${heroOrbHtml}</div>

    ${
      isUninstall
        ? `
      <div class="view" id="view-un-confirm" style="padding:0 44px 14px;">
        <div class="frost-card">
          <div>
            <div id="un-title" style="font-size:18px;font-weight:700;">卸载 RokBot 桌面版？</div>
            <div id="un-path" style="font-size:11.5px;color:var(--fg-muted);margin-top:3px;font-family:Consolas,monospace;word-break:break-all;"></div>
          </div>
          <label class="radio-card selected" id="rc-keep">
            <input type="radio" name="un-mode" value="keep" checked />
            <div>
              <strong id="un-keep-t">保留账号、聊天缓存与偏好设置（推荐）</strong>
              <span id="un-keep-d">仅移除应用程序与快捷方式，下次重装后可直接恢复连接。</span>
            </div>
          </label>
          <label class="radio-card" id="rc-clean">
            <input type="radio" name="un-mode" value="clean" />
            <div>
              <strong id="un-clean-t">彻底卸载并清除本地数据</strong>
              <span id="un-clean-d">同时删除 %APPDATA%\\RokBotDesktop（不影响 Host 端数据）。</span>
            </div>
          </label>
          <div id="un-err" class="err-box hidden"></div>
          <div style="display:flex;justify-content:flex-end;gap:9px;padding-top:4px;">
            <button type="button" class="btn-ghost" id="btn-un-cancel">取消</button>
            <button type="button" class="btn-primary" id="btn-un-confirm" style="min-width:120px;height:36px;font-size:12.5px;">确认卸载</button>
          </div>
        </div>
      </div>

      <div class="view hidden" id="view-un-done">
        <div class="done-badge">✓</div>
        <h1 class="brand" style="font-size:24px;" id="un-done-t">已成功卸载 RokBot</h1>
        <p class="tagline" id="un-done-d">程序文件正在后台清理，感谢使用 RokBot。</p>
        <div class="cta-wrap">
          <button type="button" class="btn-primary" id="btn-un-finish" style="min-width:132px;height:37px;">完成</button>
        </div>
      </div>
      `
        : `
      <div class="view" id="view-install-main">
        <h1 class="brand">RokBot</h1>
        <p class="tagline" id="txt-tagline">你的全天候私有 AI 团队，真正替你把事情做完</p>
        <div class="existing-pill hidden" id="existing-badge"></div>

        <div class="path-area">
          <div class="path-label" id="txt-path-label">安装位置（选择目录后自动追加 \\RokBot）</div>
          <div class="path-box">
            <input type="text" id="input-dir" spellcheck="false" />
            <button type="button" class="browse-btn" id="btn-browse">浏览…</button>
          </div>
          <div class="adv-card hidden" id="adv-card">
            <label class="chk-row"><input type="checkbox" id="chk-desktop" checked /><span id="lbl-desktop">创建桌面快捷方式</span></label>
            <label class="chk-row"><input type="checkbox" id="chk-startmenu" checked /><span id="lbl-startmenu">创建开始菜单快捷方式</span></label>
            <label class="chk-row"><input type="checkbox" id="chk-autostart" /><span id="lbl-autostart">开机自动启动 RokBot</span></label>
            <label class="chk-row"><input type="checkbox" id="chk-protocol" checked /><span id="lbl-protocol">关联 rokbot:// 协议</span></label>
          </div>
        </div>

        <div id="inst-err" class="err-box hidden"></div>

        <div class="cta-wrap">
          <button type="button" class="btn-primary" id="btn-install">开始安装 →</button>
          <button type="button" class="adv-toggle" id="btn-adv">▸ 更多安装选项（快捷方式 / 自启 / 协议）</button>
        </div>
      </div>

      <div class="view hidden" id="view-installing">
        <div class="prog-wrap">
          <div style="font-size:19px;font-weight:700;" id="prog-title">正在安装 RokBot… 0%</div>
          <div class="prog-track"><div class="prog-fill" id="prog-fill"></div></div>
          <div class="prog-step" id="prog-step">准备安装环境…</div>
        </div>
      </div>

      <div class="view hidden" id="view-done">
        <div class="done-badge">✓</div>
        <h1 class="brand" style="font-size:26px;" id="done-title">已准备就绪</h1>
        <p class="tagline" id="done-path"></p>
        <div class="cta-wrap" style="flex-direction:row;gap:10px;margin-top:18px;">
          <button type="button" class="btn-ghost" id="btn-done-close">关闭</button>
          <button type="button" class="btn-primary" id="btn-launch">立即启动 RokBot →</button>
        </div>
      </div>
      `
    }
  </div>

  <div class="foot-note" id="foot-note">私有部署 · 数据与记忆完全掌握在自己手中</div>
</div>

<script>
(() => {
  const MODE = ${JSON.stringify(options.mode)};
  const ICON_URI = ${safeIcon};
  document.getElementById('tb-icon').src = ICON_URI;

  if (!window.rokbotSetup) {
    const errEl = document.getElementById(MODE === 'uninstall' ? 'un-err' : 'inst-err');
    if (errEl) {
      errEl.textContent = 'Setup bridge failed to initialize (window.rokbotSetup missing).';
      errEl.classList.remove('hidden');
    }
    return;
  }

  let lang = 'zh';
  let isDark = false;
  let version = '0.1.4';
  let advOpen = false;
  let finalInstallDir = '';

  const T = {
    zh: {
      tbInstall: 'RokBot 安装',
      tbUninstall: '卸载 RokBot',
      tagline: '你的全天候私有 AI 团队，真正替你把事情做完',
      existing: '已检测到旧版安装目录 · 将直接覆盖升级',
      pathLabel: '安装位置（选择目录后自动追加 \\\\RokBot）',
      browse: '浏览…',
      install: '开始安装 →',
      advShow: '▸ 更多安装选项（快捷方式 / 自启 / 协议）',
      advHide: '▾ 收起安装选项',
      desktop: '创建桌面快捷方式',
      startmenu: '创建开始菜单快捷方式',
      autostart: '开机自动启动 RokBot',
      protocol: '关联 rokbot:// 协议',
      installing: '正在安装 RokBot…',
      doneTitle: '已准备就绪',
      launch: '立即启动 RokBot →',
      close: '关闭',
      foot: '私有部署 · 数据与记忆完全掌握在自己手中',
      unTitle: '卸载 RokBot 桌面版？',
      unKeepT: '保留账号、聊天缓存与偏好设置（推荐）',
      unKeepD: '仅移除应用程序与快捷方式，下次重装后可直接恢复连接。',
      unCleanT: '彻底卸载并清除本地数据',
      unCleanD: '同时删除 %APPDATA%\\\\RokBotDesktop（不影响 Host 端数据）。',
      unCancel: '取消',
      unConfirm: '确认卸载',
      unDoneT: '已成功卸载 RokBot',
      unDoneD: '程序文件正在后台清理，感谢使用 RokBot。',
      unFinish: '完成',
    },
    en: {
      tbInstall: 'RokBot Setup',
      tbUninstall: 'Uninstall RokBot',
      tagline: 'Your always-on private AI team that finishes the work',
      existing: 'Existing installation detected · Will upgrade in place',
      pathLabel: 'Install location (auto-appends \\\\RokBot)',
      browse: 'Browse…',
      install: 'Install →',
      advShow: '▸ More options (Shortcuts / Startup / Protocol)',
      advHide: '▾ Hide options',
      desktop: 'Create desktop shortcut',
      startmenu: 'Create Start Menu shortcut',
      autostart: 'Launch RokBot at sign-in',
      protocol: 'Register rokbot:// protocol',
      installing: 'Installing RokBot…',
      doneTitle: 'Ready to launch',
      launch: 'Launch RokBot →',
      close: 'Close',
      foot: 'Self-hosted · Your data and memory stay yours',
      unTitle: 'Uninstall RokBot Desktop?',
      unKeepT: 'Keep account, cache & preferences (Recommended)',
      unKeepD: 'Removes app files and shortcuts; reinstall restores your connection.',
      unCleanT: 'Remove app and delete local data',
      unCleanD: 'Also deletes %APPDATA%\\\\RokBotDesktop (Host data is untouched).',
      unCancel: 'Cancel',
      unConfirm: 'Uninstall',
      unDoneT: 'RokBot Uninstalled',
      unDoneD: 'Program files are finishing cleanup in the background.',
      unFinish: 'Done',
    },
  };

  function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  function applyLang() {
    const d = T[lang];
    setText('tb-title', MODE === 'uninstall' ? d.tbUninstall : d.tbInstall);
    setText('foot-note', 'v' + version + ' · ' + d.foot);
    if (MODE === 'install') {
      setText('txt-tagline', d.tagline);
      setText('existing-badge', d.existing);
      setText('txt-path-label', d.pathLabel);
      setText('btn-browse', d.browse);
      setText('btn-install', d.install);
      setText('btn-adv', advOpen ? d.advHide : d.advShow);
      setText('lbl-desktop', d.desktop);
      setText('lbl-startmenu', d.startmenu);
      setText('lbl-autostart', d.autostart);
      setText('lbl-protocol', d.protocol);
      setText('done-title', d.doneTitle);
      setText('btn-launch', d.launch);
      setText('btn-done-close', d.close);
    } else {
      setText('un-title', d.unTitle);
      setText('un-keep-t', d.unKeepT);
      setText('un-keep-d', d.unKeepD);
      setText('un-clean-t', d.unCleanT);
      setText('un-clean-d', d.unCleanD);
      setText('btn-un-cancel', d.unCancel);
      setText('btn-un-confirm', d.unConfirm);
      setText('un-done-t', d.unDoneT);
      setText('un-done-d', d.unDoneD);
      setText('btn-un-finish', d.unFinish);
    }
  }

  function applyTheme() {
    document.documentElement.classList.toggle('dark', isDark);
    setText('btn-theme', isDark ? '☾' : '☀');
  }

  document.getElementById('btn-lang').addEventListener('click', () => {
    lang = lang === 'zh' ? 'en' : 'zh';
    applyLang();
  });
  document.getElementById('btn-theme').addEventListener('click', () => {
    isDark = !isDark;
    applyTheme();
  });
  document.getElementById('btn-min').addEventListener('click', () => window.rokbotSetup.minimize());
  document.getElementById('btn-close').addEventListener('click', () => window.rokbotSetup.close());

  window.rokbotSetup.getInit().then((init) => {
    lang = init.language === 'en' ? 'en' : 'zh';
    isDark = Boolean(init.isDark);
    version = init.version || version;
    finalInstallDir = init.installDir || '';
    applyTheme();
    applyLang();
    if (MODE === 'install') {
      document.getElementById('input-dir').value = init.installDir || '';
      if (init.detectedExisting) {
        document.getElementById('existing-badge').classList.remove('hidden');
      }
    } else {
      setText('un-path', 'v' + version + ' · ' + (init.installDir || ''));
    }
  });

  if (MODE === 'install') {
    const advCard = document.getElementById('adv-card');
    document.getElementById('btn-adv').addEventListener('click', () => {
      advOpen = !advOpen;
      advCard.classList.toggle('hidden', !advOpen);
      setText('btn-adv', advOpen ? T[lang].advHide : T[lang].advShow);
    });

    document.getElementById('btn-browse').addEventListener('click', async () => {
      const input = document.getElementById('input-dir');
      const picked = await window.rokbotSetup.browseDir(input.value);
      if (picked) input.value = picked;
    });

    window.rokbotSetup.onProgress((p) => {
      const pct = Math.max(0, Math.min(100, Math.round(p.pct || 0)));
      setText('prog-title', T[lang].installing + ' ' + pct + '%');
      document.getElementById('prog-fill').style.width = pct + '%';
      if (p.step) setText('prog-step', p.step);
    });

    document.getElementById('btn-install').addEventListener('click', async () => {
      const errBox = document.getElementById('inst-err');
      errBox.classList.add('hidden');
      const dir = document.getElementById('input-dir').value.trim();
      if (!dir) return;

      document.getElementById('view-install-main').classList.add('hidden');
      document.getElementById('orbital-layer').style.opacity = '0.72';
      document.getElementById('hero-orb-layer').classList.remove('hidden');
      document.getElementById('view-installing').classList.remove('hidden');

      const res = await window.rokbotSetup.startInstall({
        installDir: dir,
        createDesktopShortcut: document.getElementById('chk-desktop').checked,
        createStartMenuShortcut: document.getElementById('chk-startmenu').checked,
        autoStart: document.getElementById('chk-autostart').checked,
        registerProtocol: document.getElementById('chk-protocol').checked,
      });

      if (!res || !res.ok) {
        document.getElementById('view-installing').classList.add('hidden');
        document.getElementById('hero-orb-layer').classList.add('hidden');
        document.getElementById('orbital-layer').style.opacity = '1';
        document.getElementById('view-install-main').classList.remove('hidden');
        errBox.textContent = (res && res.error) || 'Install failed';
        errBox.classList.remove('hidden');
        return;
      }

      finalInstallDir = res.installDir || dir;
      document.getElementById('view-installing').classList.add('hidden');
      document.getElementById('hero-orb-layer').classList.add('hidden');
      document.getElementById('orbital-layer').style.opacity = '1';
      setText('done-path', finalInstallDir);
      document.getElementById('view-done').classList.remove('hidden');
    });

    document.getElementById('btn-done-close').addEventListener('click', () => window.rokbotSetup.close());
    document.getElementById('btn-launch').addEventListener('click', async () => {
      await window.rokbotSetup.launchInstalled(finalInstallDir);
      window.rokbotSetup.close();
    });
  } else {
    const rcKeep = document.getElementById('rc-keep');
    const rcClean = document.getElementById('rc-clean');
    for (const el of document.querySelectorAll('input[name="un-mode"]')) {
      el.addEventListener('change', () => {
        const clean = document.querySelector('input[name="un-mode"]:checked').value === 'clean';
        rcKeep.classList.toggle('selected', !clean);
        rcClean.classList.toggle('selected', clean);
      });
    }
    document.getElementById('btn-un-cancel').addEventListener('click', () => window.rokbotSetup.close());
    document.getElementById('btn-un-finish').addEventListener('click', () => window.rokbotSetup.close());
    document.getElementById('btn-un-confirm').addEventListener('click', async () => {
      const btn = document.getElementById('btn-un-confirm');
      btn.disabled = true;
      const cleanUserData = document.querySelector('input[name="un-mode"]:checked').value === 'clean';
      const res = await window.rokbotSetup.startUninstall({ cleanUserData });
      if (!res || !res.ok) {
        btn.disabled = false;
        const errBox = document.getElementById('un-err');
        errBox.textContent = (res && res.error) || 'Uninstall failed';
        errBox.classList.remove('hidden');
        return;
      }
      document.getElementById('view-un-confirm').classList.add('hidden');
      document.getElementById('view-un-done').classList.remove('hidden');
    });
  }
})();
</script>
</body>
</html>`;
}
