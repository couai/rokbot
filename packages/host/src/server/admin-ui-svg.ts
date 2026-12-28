export const BOT_AVATAR_STYLE_ORDER = ['orb', 'chassis', 'antenna', 'visor', 'pixel', 'official'] as const;
export type BotAvatarStyleId = (typeof BOT_AVATAR_STYLE_ORDER)[number];

export const ROKBOT_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">' +
  '<defs>' +
  '<linearGradient id="rk-tile" x1="220" y1="0" x2="820" y2="1024" gradientUnits="userSpaceOnUse">' +
  '<stop offset="0%" stop-color="#faf7ef"/><stop offset="55%" stop-color="#f3eee3"/><stop offset="100%" stop-color="#e8e1d2"/>' +
  '</linearGradient>' +
  '<radialGradient id="rk-cast" cx="54%" cy="56%" r="50%">' +
  '<stop offset="0%" stop-color="#171614" stop-opacity="0.34"/><stop offset="68%" stop-color="#171614" stop-opacity="0.16"/><stop offset="100%" stop-color="#171614" stop-opacity="0"/>' +
  '</radialGradient>' +
  '<radialGradient id="rk-chassis" cx="38%" cy="32%" r="68%">' +
  '<stop offset="0%" stop-color="#4b4e57"/><stop offset="38%" stop-color="#2c2e34"/><stop offset="80%" stop-color="#18191d"/><stop offset="100%" stop-color="#101114"/>' +
  '</radialGradient>' +
  '<linearGradient id="rk-rim" x1="240" y1="200" x2="780" y2="840" gradientUnits="userSpaceOnUse">' +
  '<stop offset="0%" stop-color="#6a6e7a" stop-opacity="0.65"/><stop offset="50%" stop-color="#2a2c31" stop-opacity="0.35"/><stop offset="100%" stop-color="#58534a" stop-opacity="0.45"/>' +
  '</linearGradient>' +
  '<radialGradient id="rk-spark" cx="36%" cy="32%" r="68%">' +
  '<stop offset="0%" stop-color="#8ae2ff"/><stop offset="40%" stop-color="#1890ff"/><stop offset="85%" stop-color="#0055c4"/><stop offset="100%" stop-color="#00398f"/>' +
  '</radialGradient>' +
  '</defs>' +
  '<rect width="1024" height="1024" rx="296" fill="url(#rk-tile)"/>' +
  '<rect x="10" y="10" width="1004" height="1004" rx="286" fill="none" stroke="#ffffff" stroke-opacity="0.88" stroke-width="10"/>' +
  '<rect x="2" y="2" width="1020" height="1020" rx="294" fill="none" stroke="#1f1e1b" stroke-opacity="0.11" stroke-width="4"/>' +
  '<g transform="translate(504 514) scale(0.86) translate(-512 -512)">' +
  '<ellipse cx="536" cy="552" rx="355" ry="355" fill="url(#rk-cast)"/>' +
  '<path d="M 512 172 C 740 172 862 294 862 522 C 862 750 740 872 512 872 C 284 872 162 750 162 522 C 162 294 284 172 512 172 Z" fill="url(#rk-chassis)" stroke="url(#rk-rim)" stroke-width="14" stroke-linejoin="round"/>' +
  '<rect x="334" y="394" width="116" height="256" rx="58" fill="#fffaf0" transform="rotate(18 392 522)"/>' +
  '<rect x="574" y="394" width="116" height="256" rx="58" fill="#fffaf0" transform="rotate(18 632 522)"/>' +
  '<circle cx="852" cy="182" r="50" fill="url(#rk-spark)"/>' +
  '<circle cx="835" cy="165" r="14" fill="#ffffff" fill-opacity="0.72"/>' +
  '</g>' +
  '</svg>';

export function renderLivingLogoSvg(size = 44, uid = 'logo', withTile = false): string {
  const vb = withTile ? '0 0 1024 1024' : '-80 -80 1184 1184';
  const tileMarkup = withTile
    ? `<rect width="1024" height="1024" rx="296" fill="url(#${uid}-tile)"/>` +
      `<rect x="10" y="10" width="1004" height="1004" rx="286" fill="none" stroke="#ffffff" stroke-opacity="0.88" stroke-width="10"/>` +
      `<rect x="2" y="2" width="1020" height="1020" rx="294" fill="none" stroke="#1f1e1b" stroke-opacity="0.11" stroke-width="4"/>`
    : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${size}" height="${size}" class="rok-living-logo" aria-hidden="true">` +
    `<defs>` +
    `<linearGradient id="${uid}-tile" x1="220" y1="0" x2="820" y2="1024" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="#faf7ef"/><stop offset="55%" stop-color="#f3eee3"/><stop offset="100%" stop-color="#e8e1d2"/>` +
    `</linearGradient>` +
    `<radialGradient id="${uid}-cast" cx="54%" cy="56%" r="50%">` +
    `<stop offset="0%" stop-color="#171614" stop-opacity="0.34"/><stop offset="68%" stop-color="#171614" stop-opacity="0.16"/><stop offset="100%" stop-color="#171614" stop-opacity="0"/>` +
    `</radialGradient>` +
    `<radialGradient id="${uid}-chassis" cx="38%" cy="32%" r="68%">` +
    `<stop offset="0%" stop-color="#4b4e57"/><stop offset="38%" stop-color="#2c2e34"/><stop offset="80%" stop-color="#18191d"/><stop offset="100%" stop-color="#101114"/>` +
    `</radialGradient>` +
    `<linearGradient id="${uid}-rim" x1="240" y1="200" x2="780" y2="840" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0%" stop-color="#6a6e7a" stop-opacity="0.65"/><stop offset="50%" stop-color="#2a2c31" stop-opacity="0.35"/><stop offset="100%" stop-color="#58534a" stop-opacity="0.45"/>` +
    `</linearGradient>` +
    `<linearGradient id="${uid}-eyewell" x1="0%" y1="0%" x2="100%" y2="100%">` +
    `<stop offset="0%" stop-color="#090a0c"/><stop offset="100%" stop-color="#3c3730"/>` +
    `</linearGradient>` +
    `<radialGradient id="${uid}-spark" cx="36%" cy="32%" r="68%">` +
    `<stop offset="0%" stop-color="#8ae2ff"/><stop offset="40%" stop-color="#1890ff"/><stop offset="85%" stop-color="#0055c4"/><stop offset="100%" stop-color="#00398f"/>` +
    `</radialGradient>` +
    `<radialGradient id="${uid}-glow" cx="50%" cy="50%" r="50%">` +
    `<stop offset="0%" stop-color="#0a84ff" stop-opacity="0.24"/><stop offset="68%" stop-color="#0a84ff" stop-opacity="0.06"/><stop offset="100%" stop-color="#0a84ff" stop-opacity="0"/>` +
    `</radialGradient>` +
    `</defs>` +
    tileMarkup +
    `<circle cx="512" cy="512" r="460" fill="url(#${uid}-glow)" class="rok-logo-breathe"/>` +
    `<g class="rok-logo-orbit">` +
    `<circle cx="512" cy="512" r="466" fill="none" stroke="#0a84ff" stroke-opacity="0.22" stroke-width="10" stroke-dasharray="110 70 40 70"/>` +
    `<circle cx="842" cy="182" r="22" fill="#0a84ff" opacity="0.78"/>` +
    `</g>` +
    `<g class="rok-logo-breathe" transform="translate(504 514) scale(${withTile ? '0.86' : '0.84'}) translate(-512 -512)">` +
    `<ellipse cx="536" cy="552" rx="355" ry="355" fill="url(#${uid}-cast)"/>` +
    `<path d="M 512 172 C 740 172 862 294 862 522 C 862 750 740 872 512 872 C 284 872 162 750 162 522 C 162 294 284 172 512 172 Z" fill="url(#${uid}-chassis)" stroke="url(#${uid}-rim)" stroke-width="14" stroke-linejoin="round"/>` +
    `<rect x="320" y="378" width="144" height="288" rx="72" fill="url(#${uid}-eyewell)" transform="rotate(18 392 522)"/>` +
    `<rect x="560" y="378" width="144" height="288" rx="72" fill="url(#${uid}-eyewell)" transform="rotate(18 632 522)"/>` +
    `<g fill="#fffaf0">` +
    `<rect x="334" y="394" width="116" height="256" rx="58" transform="rotate(18 392 522)"/>` +
    `<rect x="574" y="394" width="116" height="256" rx="58" transform="rotate(18 632 522)"/>` +
    `</g>` +
    `<circle class="rok-beacon" cx="852" cy="182" r="50" fill="url(#${uid}-spark)"/>` +
    `<circle cx="835" cy="165" r="14" fill="#ffffff" fill-opacity="0.72"/>` +
    `</g>` +
    `</svg>`
  );
}

/**
 * Pure browser JS helper defining window.RokBotSvg:
 * - livingLogo(size, uid, withTile)
 * - botAvatar(style, accentColor, size, uid) — canonical order: orb (#1 default), chassis, antenna, visor, pixel
 * - icon(name)
 * - qrSvg(text, size) — cleanroom QR Code generator (Byte mode, versions 1-20, EC level L)
 */
export const ADMIN_SVG_JS = `
(function () {
  var _uidSeq = 1;
  function nextUid(prefix) {
    return (prefix || 'r') + (_uidSeq++);
  }

  function livingLogo(size, uid, withTile) {
    size = size || 44;
    uid = uid || nextUid('logo');
    var vb = withTile ? '0 0 1024 1024' : '-80 -80 1184 1184';
    var tile = withTile
      ? '<rect width="1024" height="1024" rx="296" fill="url(#' + uid + '-tile)"/>' +
        '<rect x="10" y="10" width="1004" height="1004" rx="286" fill="none" stroke="#ffffff" stroke-opacity="0.88" stroke-width="10"/>' +
        '<rect x="2" y="2" width="1020" height="1020" rx="294" fill="none" stroke="#1f1e1b" stroke-opacity="0.11" stroke-width="4"/>'
      : '';
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + vb + '" width="' + size + '" height="' + size + '" class="rok-living-logo" aria-hidden="true">' +
      '<defs>' +
      '<linearGradient id="' + uid + '-tile" x1="220" y1="0" x2="820" y2="1024" gradientUnits="userSpaceOnUse">' +
      '<stop offset="0%" stop-color="#faf7ef"/><stop offset="55%" stop-color="#f3eee3"/><stop offset="100%" stop-color="#e8e1d2"/>' +
      '</linearGradient>' +
      '<radialGradient id="' + uid + '-cast" cx="54%" cy="56%" r="50%">' +
      '<stop offset="0%" stop-color="#171614" stop-opacity="0.34"/><stop offset="68%" stop-color="#171614" stop-opacity="0.16"/><stop offset="100%" stop-color="#171614" stop-opacity="0"/>' +
      '</radialGradient>' +
      '<radialGradient id="' + uid + '-chassis" cx="38%" cy="32%" r="68%">' +
      '<stop offset="0%" stop-color="#4b4e57"/><stop offset="38%" stop-color="#2c2e34"/><stop offset="80%" stop-color="#18191d"/><stop offset="100%" stop-color="#101114"/>' +
      '</radialGradient>' +
      '<linearGradient id="' + uid + '-rim" x1="240" y1="200" x2="780" y2="840" gradientUnits="userSpaceOnUse">' +
      '<stop offset="0%" stop-color="#6a6e7a" stop-opacity="0.65"/><stop offset="50%" stop-color="#2a2c31" stop-opacity="0.35"/><stop offset="100%" stop-color="#58534a" stop-opacity="0.45"/>' +
      '</linearGradient>' +
      '<linearGradient id="' + uid + '-eyewell" x1="0%" y1="0%" x2="100%" y2="100%">' +
      '<stop offset="0%" stop-color="#090a0c"/><stop offset="100%" stop-color="#3c3730"/>' +
      '</linearGradient>' +
      '<radialGradient id="' + uid + '-spark" cx="36%" cy="32%" r="68%">' +
      '<stop offset="0%" stop-color="#8ae2ff"/><stop offset="40%" stop-color="#1890ff"/><stop offset="85%" stop-color="#0055c4"/><stop offset="100%" stop-color="#00398f"/>' +
      '</radialGradient>' +
      '<radialGradient id="' + uid + '-glow" cx="50%" cy="50%" r="50%">' +
      '<stop offset="0%" stop-color="#0a84ff" stop-opacity="0.24"/><stop offset="68%" stop-color="#0a84ff" stop-opacity="0.06"/><stop offset="100%" stop-color="#0a84ff" stop-opacity="0"/>' +
      '</radialGradient>' +
      '</defs>' +
      tile +
      '<circle cx="512" cy="512" r="460" fill="url(#' + uid + '-glow)" class="rok-logo-breathe"/>' +
      '<g class="rok-logo-orbit">' +
      '<circle cx="512" cy="512" r="466" fill="none" stroke="#0a84ff" stroke-opacity="0.22" stroke-width="10" stroke-dasharray="110 70 40 70"/>' +
      '<circle cx="842" cy="182" r="22" fill="#0a84ff" opacity="0.82"/>' +
      '</g>' +
      '<g class="rok-logo-breathe" transform="translate(504 514) scale(' + (withTile ? '0.86' : '0.84') + ') translate(-512 -512)">' +
      '<ellipse cx="536" cy="552" rx="355" ry="355" fill="url(#' + uid + '-cast)"/>' +
      '<path d="M 512 172 C 740 172 862 294 862 522 C 862 750 740 872 512 872 C 284 872 162 750 162 522 C 162 294 284 172 512 172 Z" fill="url(#' + uid + '-chassis)" stroke="url(#' + uid + '-rim)" stroke-width="14" stroke-linejoin="round"/>' +
      '<rect x="320" y="378" width="144" height="288" rx="72" fill="url(#' + uid + '-eyewell)" transform="rotate(18 392 522)"/>' +
      '<rect x="560" y="378" width="144" height="288" rx="72" fill="url(#' + uid + '-eyewell)" transform="rotate(18 632 522)"/>' +
      '<g fill="#fffaf0">' +
      '<rect x="334" y="394" width="116" height="256" rx="58" transform="rotate(18 392 522)"/>' +
      '<rect x="574" y="394" width="116" height="256" rx="58" transform="rotate(18 632 522)"/>' +
      '</g>' +
      '<circle class="rok-beacon" cx="852" cy="182" r="50" fill="url(#' + uid + '-spark)"/>' +
      '<circle cx="835" cy="165" r="14" fill="#ffffff" fill-opacity="0.72"/>' +
      '</g>' +
      '</svg>'
    );
  }

  var SHAPES = {
    blob: 'M95.81 49.91L95.59 54.41L94.93 58.86L93.84 63.24L92.32 67.48L90.39 71.55L88.08 75.41L85.39 79.03L82.37 82.37L79.03 85.39L75.41 88.08L71.55 90.39L67.48 92.32L63.24 93.84L58.86 94.93L54.41 95.59L49.91 95.81L45.41 95.59L40.96 94.93L36.59 93.84L32.34 92.32L28.27 90.39L24.41 88.08L20.79 85.39L17.45 82.37L14.43 79.03L11.75 75.41L9.43 71.55L7.5 67.48L5.98 63.24L4.89 58.86L4.23 54.41L4.01 49.91L4.23 45.41L4.89 40.96L5.98 36.59L7.5 32.34L9.43 28.27L11.75 24.41L14.43 20.79L17.45 17.45L20.79 14.43L24.41 11.75L28.27 9.43L32.34 7.5L36.59 5.98L40.96 4.89L45.41 4.23L49.91 4.01L54.41 4.23L58.86 4.89L63.24 5.98L67.48 7.5L71.55 9.43L75.41 11.75L79.03 14.43L82.37 17.45L85.39 20.79L88.08 24.41L90.39 28.27L92.32 32.34L93.84 36.59L94.93 40.96L95.59 45.41L95.81 49.91Z',
    cloud: 'M99.81 49.91L99.64 53.17L98.75 57.64L98 60.13L96.84 62.49L94.39 66.32L93.22 67.85L92.32 68.8L87.93 72.53L85.85 73.92L79.83 76.85L76.45 77.88L74.78 79.81L73.64 80.84L70.52 83.54L68.39 85.03L63.23 87.51L61.77 88.1L59.76 88.7L57.7 89.07L53.55 89.47L50.43 89.51L48.88 89.35L46.33 88.86L41.94 87.41L40.75 88.08L38.32 89.05L36.47 89.51L33.3 90.01L30.74 90.11L28.84 89.97L26.97 89.64L24.54 88.97L21.65 87.76L18.93 86.19L16.42 84.29L14.17 82.1L12.2 79.64L10.56 76.96L9.29 74.08L8.74 72.27L8.25 69.78L7.92 66.66L7.88 64.8L8.06 62.91L8.63 60.39L10.21 56.2L10.75 55.07L10.86 54.53L9.8 51.49L9.24 48.85L8.86 42.31L8.92 40.64L9.33 37.89L11.25 31.47L11.93 29.93L12.77 28.47L14.93 25.19L15.9 23.81L17.78 21.73L22.04 18.13L24.35 16.59L29.84 14.07L32.4 13.2L33.99 12.86L39.27 12.2L41.88 12.11L44.97 12.41L50.39 13.57L53.37 12.24L54.93 11.77L58.69 11.1L61.47 10.9L64.22 11.11L66.39 11.57L69.01 12.43L71.5 13.62L72.93 14.46L74.74 15.74L76.82 17.56L77.98 18.74L80.02 21.34L81.42 23.71L82.11 25.21L82.77 26.04L85.68 27.34L88.34 29.05L92.2 32.39L94.37 34.82L96.19 37.51L97.84 41.03L99.39 46.67L99.81 49.91Z',
    hex: 'M1.65 43.87L1.93 41.52L2.26 40.39L3.55 37.19L4.17 36.11L21.59 14.29L27.84 7.26L29.73 5.73L32.79 4.11L33.86 3.68L36.19 3.18L38.76 3.19L41.57 3.71L72.81 11.94L75.45 13.07L76.66 13.78L78.92 15.5L79.85 16.42L81.52 18.53L83.08 21.25L96.53 49.46L97.59 52.16L97.92 53.46L98.11 54.72L98.1 57.14L97.56 59.43L96.75 61.53L96.27 62.63L94.9 64.75L78.24 85.53L71.98 92.56L70.1 94.09L67.03 95.71L65.96 96.15L63.63 96.64L61.06 96.63L58.25 96.12L27.01 87.88L25.66 87.36L23.16 86.04L20.91 84.32L19.97 83.4L18.31 81.29L16.75 78.58L3.97 51.78L2.7 49L2.24 47.66L1.71 45.1L1.65 43.87Z',
    heart: 'M86.86 49.91L76.3 75.62L75.3 77.37L72.65 81.21L71.57 82.32L67.94 85.3L66.61 86.13L65.18 86.77L61.25 88.21L59.73 88.56L57.11 88.76L52.96 88.61L51.42 88.39L49.91 88L47.01 86.8L16.39 71.68L13.83 70.12L10.9 67.9L8.66 65.75L6.25 62.85L4.53 60.18L3.11 57.32L1.39 53.09L0.53 49.91L0.1 46.65L0.15 43.36L0.66 38.76L1.43 35.55L2.71 32.5L5.05 28.51L6.54 26.36L8.29 24.41L12.35 21.08L14.95 19.25L16.63 18.32L18.39 17.56L23.65 15.69L26.58 14.99L29.56 14.66L35.21 14.42L37.93 14.62L40.05 14.96L42.98 12.49L45.3 10.91L47.29 9.87L51 8.35L53.81 7.46L56.13 7.01L59.08 6.75L62.07 6.82L65.62 7.32L70.3 8.57L73.69 9.95L76.38 11.4L79.41 13.48L82.17 15.92L84.61 18.67L86.04 20.66L86.99 22.22L88.58 25.52L89.93 29.52L90.61 33.05L90.76 36.05L90.65 37.85L90.12 40.81L88.92 44.78L86.86 49.91Z',
    star: 'M20.98 20.87L20.98 16.41L21.15 15.17L22.58 11.79L23.16 10.82L28.96 4.35L29.86 3.7L32.67 2.3L33.77 2L34.95 1.88L36.17 1.95L37.41 2.2L40.59 3.28L41.76 3.91L42.88 4.74L43.94 5.78L51.92 14.78L52.98 15.81L54.15 16.66L55.39 17.31L56.68 17.75L57.98 17.98L59.53 17.87L60.73 17.39L69.95 12.56L71.16 12.08L72.4 11.84L73.67 11.83L74.93 12.03L76.17 12.42L77.36 12.98L78.48 13.71L79.51 14.56L80.43 15.54L81.21 16.62L81.83 17.77L82.28 18.99L82.52 20.26L82.54 21.55L82.31 22.85L79.5 33.02L79.34 33.98L79.36 34.73L79.63 36.01L80.11 37.26L80.8 38.46L81.67 39.57L82.72 40.56L83.92 41.42L94.17 47.59L95.38 48.44L96.41 49.39L97.24 50.43L97.9 51.53L99.26 54.46L99.57 55.67L99.69 56.86L99.62 58.02L99.36 59.12L98.66 60.97L98.21 62L97.58 62.91L92.54 68.57L91.73 69.35L88.58 71.31L87.42 71.72L82.99 72.49L78.01 72.81L78.84 78.95L78.84 83.41L78.68 84.65L77.24 88.03L76.66 89L70.86 95.47L69.97 96.12L67.15 97.52L66.05 97.82L64.88 97.94L63.66 97.88L62.41 97.62L59.23 96.54L58.06 95.92L56.94 95.08L55.88 94.04L47.91 85.04L46.85 84.01L45.68 83.17L44.43 82.52L43.14 82.07L41.84 81.84L40.29 81.95L39.09 82.43L29.87 87.26L28.66 87.75L27.42 87.99L26.15 88L24.9 87.8L23.66 87.4L22.47 86.84L21.34 86.12L20.31 85.26L19.39 84.28L18.61 83.2L17.99 82.05L17.54 80.83L17.3 79.56L17.28 78.27L17.51 76.98L20.32 66.81L20.48 65.84L20.46 65.09L20.19 63.81L19.71 62.56L19.02 61.37L18.15 60.25L17.1 59.26L15.9 58.41L5.66 52.23L4.44 51.39L3.42 50.43L2.58 49.39L1.06 46.55L0.56 45.36L0.25 44.15L0.14 42.96L0.2 41.8L0.46 40.7L1.61 37.83L2.24 36.92L7.28 31.25L8.1 30.48L11.24 28.52L12.4 28.1L16.83 27.34L21.81 27.01L20.98 20.87Z',
    tile: 'M0.1 32.08L0.32 30.38L0.89 28.47L1.58 26.99L2.1 26.34L7.22 20.72L8.83 19.72L11.88 18.27L62.24 4.54L64.36 4.32L65.37 4.36L67.27 4.75L68.17 5.1L69.84 6.09L70.62 6.74L72.07 8.34L73.37 10.35L98.27 62.47L99.19 64.76L99.48 65.81L99.72 67.75L99.49 69.44L98.64 72.12L97.72 73.48L92.61 79.1L90.98 80.1L87.95 81.55L37.58 95.29L35.46 95.5L34.45 95.46L32.55 95.07L31.66 94.72L29.98 93.73L28.46 92.33L27.08 90.53L25.86 88.32L1.55 37.36L1.03 36.18L0.34 34.01L0.1 32.08Z'
  };

  var SHAPE_ALIASES = {
    blob: 'blob', circle: 'blob', pebble: 'blob',
    cloud: 'cloud', clover: 'cloud',
    hex: 'hex', hexagon: 'hex',
    heart: 'heart',
    star: 'star', sparkle: 'star', flower: 'star',
    tile: 'tile', square: 'tile', squircle: 'tile', rounded: 'tile', tablet: 'tile'
  };

  var STYLE_ACCENTS = {
    orb: '#06B6D4',
    chassis: '#2563EB',
    antenna: '#7C3AED',
    visor: '#F97316',
    pixel: '#10B981',
    official: '#1084FE'
  };

  var NAMED_COLORS = {
    blue: '#06B6D4',
    teal: '#14B8A6',
    cyan: '#06B6D4',
    purple: '#7C3AED',
    violet: '#7C3AED',
    orange: '#F97316',
    amber: '#F59E0B',
    green: '#10B981',
    emerald: '#10B981',
    pink: '#EC4899',
    magenta: '#FF309B',
    indigo: '#4F46E5',
    red: '#EF4444'
  };

  function resolveAccent(style, raw) {
    if (!raw) return STYLE_ACCENTS[style];
    var low = String(raw).trim().toLowerCase();
    if (NAMED_COLORS[low]) return NAMED_COLORS[low];
    if (low.charAt(0) === '#') return raw;
    return STYLE_ACCENTS[style];
  }

  function resolveShapeId(raw) {
    if (!raw) return 'blob';
    var key = String(raw).trim().toLowerCase();
    return SHAPE_ALIASES[key] || 'blob';
  }

  function parseHexRgb(hex) {
    var clean = String(hex || '').replace('#', '');
    if (clean.length !== 6) return [6, 182, 212];
    var n = parseInt(clean, 16);
    if (isNaN(n)) return [6, 182, 212];
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function mixHex(baseHex, targetHex, amount) {
    var b = parseHexRgb(baseHex);
    var t = parseHexRgb(targetHex);
    var f = Math.max(0, Math.min(1, amount));
    var r = Math.round(b[0] + (t[0] - b[0]) * f);
    var g = Math.round(b[1] + (t[1] - b[1]) * f);
    var bl = Math.round(b[2] + (t[2] - b[2]) * f);
    return '#' + ((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1);
  }

  function botAvatar(style, accent, size, shape) {
    style = style || 'orb';
    if (!STYLE_ACCENTS[style]) style = 'orb';
    accent = resolveAccent(style, accent);
    size = size || 54;
    var shapeId = resolveShapeId(shape);
    var shapePath = SHAPES[shapeId] || SHAPES.blob;
    var uid = nextUid('av');
    var topColor = mixHex(accent, '#FFFFFF', 0.24);
    var botColor = mixHex(accent, '#0A0F1C', 0.34);
    var highlight = mixHex(accent, '#FFFFFF', 0.56);

    var defs =
      '<defs>' +
      '<clipPath id="' + uid + '-clip"><path d="' + shapePath + '"/></clipPath>' +
      '<linearGradient id="' + uid + '-body" x1="50" y1="8" x2="50" y2="92" gradientUnits="userSpaceOnUse">' +
      '<stop offset="0%" stop-color="' + topColor + '"/>' +
      '<stop offset="52%" stop-color="' + accent + '"/>' +
      '<stop offset="100%" stop-color="' + botColor + '"/>' +
      '</linearGradient>' +
      '<radialGradient id="' + uid + '-gloss" cx="36%" cy="30%" r="48%">' +
      '<stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.36"/>' +
      '<stop offset="55%" stop-color="' + highlight + '" stop-opacity="0.14"/>' +
      '<stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/>' +
      '</radialGradient>' +
      '</defs>';

    var body =
      '<path d="' + shapePath + '" fill="url(#' + uid + '-body)"/>' +
      '<g clip-path="url(#' + uid + '-clip)">' +
      '<ellipse cx="36" cy="30" rx="36" ry="28" transform="rotate(-18 36 30)" fill="url(#' + uid + '-gloss)"/>' +
      '<path d="' + shapePath + '" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="2.4" stroke-linejoin="round"/>' +
      '</g>';

    if (style === 'orb') {
      return (
        '<svg viewBox="0 0 100 100" width="' + size + '" height="' + size + '" data-avatar-style="orb" data-avatar-shape="' + shapeId + '" class="rok-living-logo" aria-hidden="true">' +
        defs +
        '<radialGradient id="' + uid + '-core" cx="46%" cy="42%" r="54%">' +
        '<stop offset="0%" stop-color="#FFFDF9" stop-opacity="0.30"/>' +
        '<stop offset="55%" stop-color="' + highlight + '" stop-opacity="0.12"/>' +
        '<stop offset="100%" stop-color="#FFFDF9" stop-opacity="0"/>' +
        '</radialGradient>' +
        '<g class="rok-logo-breathe">' +
        body +
        '<g clip-path="url(#' + uid + '-clip)">' +
        '<circle cx="46" cy="42" r="38" fill="url(#' + uid + '-core)" class="rok-orb-core"/>' +
        '</g>' +
        '<g transform="translate(40.5 52) rotate(-24)"><rect x="-4.6" y="-11" width="9.2" height="22" rx="4.6" fill="#FFFFFF"/></g>' +
        '<g transform="translate(59.5 48) rotate(-24)"><rect x="-4.6" y="-9" width="9.2" height="18" rx="4.6" fill="#FFFFFF"/></g>' +
        '</g>' +
        '<g class="rok-orb-orbit">' +
        '<circle cx="50" cy="11" r="6.8" fill="' + highlight + '" fill-opacity="0.34"/>' +
        '<circle cx="50" cy="11" r="2.9" fill="#FFFFFF"/>' +
        '</g>' +
        '</svg>'
      );
    }

    if (style === 'official') {
      return (
        '<svg viewBox="0 0 100 100" width="' + size + '" height="' + size + '" data-avatar-style="official" data-avatar-shape="' + shapeId + '" aria-hidden="true">' +
        '<path d="' + shapePath + '" fill="' + accent + '"/>' +
        '<path d="' + shapePath + '" fill="none" stroke="rgba(0,0,0,0.06)" stroke-width="1.2" stroke-linejoin="round"/>' +
        '<rect x="31" y="34" width="12" height="26.4" rx="6" fill="#FFFFFF"/>' +
        '<rect x="57" y="34" width="12" height="26.4" rx="6" fill="#FFFFFF"/>' +
        '</svg>'
      );
    }

    if (style === 'chassis') {
      return (
        '<svg viewBox="0 0 100 100" width="' + size + '" height="' + size + '" data-avatar-style="chassis" data-avatar-shape="' + shapeId + '" aria-hidden="true">' +
        defs +
        body +
        '<circle cx="74" cy="22" r="4.4" fill="' + highlight + '" class="rok-beacon"/>' +
        '<g transform="translate(40 54) rotate(-26)"><rect x="-5.1" y="-11.75" width="10.2" height="23.5" rx="5.1" fill="#FFFFFF"/></g>' +
        '<g transform="translate(60 49) rotate(-26)"><rect x="-5.1" y="-9.5" width="10.2" height="19" rx="5.1" fill="#FFFFFF"/></g>' +
        '</svg>'
      );
    }

    if (style === 'antenna') {
      return (
        '<svg viewBox="0 0 100 100" width="' + size + '" height="' + size + '" data-avatar-style="antenna" data-avatar-shape="' + shapeId + '" aria-hidden="true">' +
        defs +
        '<path d="M36 27 Q34 17 30 9" fill="none" stroke="' + accent + '" stroke-width="4" stroke-linecap="round"/>' +
        '<path d="M64 27 Q66 17 70 9" fill="none" stroke="' + accent + '" stroke-width="4" stroke-linecap="round"/>' +
        '<circle cx="30" cy="9" r="4.4" fill="' + highlight + '" class="rok-beacon"/>' +
        '<circle cx="70" cy="9" r="4.4" fill="' + highlight + '" class="rok-beacon"/>' +
        '<g transform="translate(8 15) scale(0.84)">' + body + '</g>' +
        '<rect x="28" y="44" width="44" height="24" rx="11" fill="#0F172A"/>' +
        '<ellipse cx="40.8" cy="56" rx="4" ry="5.8" fill="#FFFFFF"/>' +
        '<ellipse cx="59.2" cy="56" rx="4" ry="5.8" fill="#FFFFFF"/>' +
        '<circle cx="39.8" cy="54.2" r="1.3" fill="' + highlight + '"/>' +
        '<circle cx="58.2" cy="54.2" r="1.3" fill="' + highlight + '"/>' +
        '</svg>'
      );
    }

    if (style === 'visor') {
      return (
        '<svg viewBox="0 0 100 100" width="' + size + '" height="' + size + '" data-avatar-style="visor" data-avatar-shape="' + shapeId + '" aria-hidden="true">' +
        defs +
        body +
        '<rect x="25" y="41" width="50" height="22" rx="6.5" fill="#090D16" stroke="rgba(255,255,255,0.22)" stroke-width="1.5"/>' +
        '<rect x="36" y="46.8" width="7" height="10.4" rx="2.6" fill="' + highlight + '" class="rok-scan-bar"/>' +
        '<rect x="57" y="46.8" width="7" height="10.4" rx="2.6" fill="' + highlight + '" class="rok-scan-bar"/>' +
        '</svg>'
      );
    }

    // pixel
    return (
      '<svg viewBox="0 0 100 100" width="' + size + '" height="' + size + '" data-avatar-style="pixel" data-avatar-shape="' + shapeId + '" aria-hidden="true">' +
      defs +
      body +
      '<rect x="38.5" y="32.5" width="5.6" height="2.8" rx="1" fill="' + highlight + '"/>' +
      '<rect x="47.2" y="32.5" width="5.6" height="2.8" rx="1" fill="#FFFFFF" class="rok-beacon"/>' +
      '<rect x="55.9" y="32.5" width="5.6" height="2.8" rx="1" fill="' + highlight + '"/>' +
      '<rect x="29.5" y="39" width="41" height="32" rx="6" fill="#0B101B"/>' +
      '<rect x="39" y="48.5" width="3.6" height="3.6" rx="0.8" fill="#F8FAFC"/>' +
      '<rect x="39" y="53.5" width="3.6" height="3.6" rx="0.8" fill="#F8FAFC"/>' +
      '<rect x="53.4" y="48.5" width="3.6" height="3.6" rx="0.8" fill="#F8FAFC"/>' +
      '<rect x="53.4" y="53.5" width="3.6" height="3.6" rx="0.8" fill="#F8FAFC"/>' +
      '</svg>'
    );
  }

  var ICONS = {
    overview: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    bots: '<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 3v5"/><circle cx="12" cy="3" r="1"/><circle cx="9" cy="14" r="1.2"/><circle cx="15" cy="14" r="1.2"/>',
    models: '<path d="M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4z"/>',
    media: '<path d="M12 3v18M7 8v8M17 6v12M3 11v2M21 10v4"/>',
    memory: '<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/>',
    connectors: '<path d="M12 2v5M7 7h10v4a5 5 0 0 1-10 0V7zM12 16v6"/>',
    devices: '<rect x="5" y="2" width="14" height="20" rx="2.5"/><line x1="12" y1="18" x2="12.01" y2="18"/>',
    audit: '<path d="M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-4z"/><path d="M9 12l2 2 4-4"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    diagnostics: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
    moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
    globe: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
    external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
    menu: '<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>',
    eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>',
    desktop: '<rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
    chart: '<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>',
    tasks: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9 9h6M9 13h6M9 17h4"/>',
    webhook: '<path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2"/><path d="m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06"/><path d="m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8"/>',
    box: '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5M12 22V12"/>',
    update: '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>',
    invite: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="22" y1="11" x2="16" y2="11"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
    qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v3M14 20h3M20 20h1"/>',
    bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
    sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
    sparkles: '<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/><path d="M5 3v4M3 5h4M19 17v4M17 19h4"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    refresh: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    play: '<polygon points="6 4 20 12 6 20 6 4"/>',
    plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
    trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
    edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
    search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    cpu: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/>',
    activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
    layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'
  };

  function icon(name, size) {
    size = size || 16;
    var body = ICONS[name] || ICONS.overview;
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="' + size + '" height="' + size + '" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
  }

  /* Cleanroom QR Code SVG Generator (Byte mode, Versions 1..8, Error Correction L) */
  var QR_GF_EXP = new Array(512);
  var QR_GF_LOG = new Array(256);
  (function initGf() {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      QR_GF_EXP[i] = x;
      QR_GF_LOG[x] = i;
      x <<= 1;
      if (x & 256) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) QR_GF_EXP[j] = QR_GF_EXP[j - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
  }

  function rsGenerator(degree) {
    var poly = [1];
    for (var i = 0; i < degree; i++) {
      var next = new Array(poly.length + 1);
      for (var k = 0; k < next.length; k++) next[k] = 0;
      var root = QR_GF_EXP[i];
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], root);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    var gen = rsGenerator(ecLen);
    var res = new Array(data.length + ecLen);
    for (var i = 0; i < res.length; i++) res[i] = i < data.length ? data[i] : 0;
    for (var j = 0; j < data.length; j++) {
      var factor = res[j];
      if (factor !== 0) {
        for (var k = 0; k < gen.length; k++) {
          res[j + k] ^= gfMul(gen[k], factor);
        }
      }
    }
    return res.slice(data.length);
  }

  // [version, totalDataCodewords, ecPerBlock, blocks, alignPositions] — ISO/IEC 18004 EC level L
  var QR_SPEC_L = [
    null,
    [1, 19, 7, 1, []],
    [2, 34, 10, 1, [6, 18]],
    [3, 55, 15, 1, [6, 22]],
    [4, 80, 20, 1, [6, 26]],
    [5, 108, 26, 1, [6, 30]],
    [6, 136, 18, 2, [6, 34]],
    [7, 156, 20, 2, [6, 22, 38]],
    [8, 194, 24, 2, [6, 24, 42]],
    [9, 232, 30, 2, [6, 26, 46]],
    [10, 274, 18, 4, [6, 28, 50]],
    [11, 324, 20, 4, [6, 30, 54]],
    [12, 370, 24, 4, [6, 32, 58]],
    [13, 428, 26, 4, [6, 34, 62]],
    [14, 461, 30, 4, [6, 26, 46, 66]],
    [15, 523, 22, 6, [6, 26, 48, 70]],
    [16, 589, 24, 6, [6, 26, 50, 74]],
    [17, 647, 28, 6, [6, 30, 54, 78]],
    [18, 721, 30, 6, [6, 30, 56, 82]],
    [19, 795, 28, 7, [6, 30, 58, 86]],
    [20, 861, 28, 8, [6, 34, 62, 90]]
  ];

  function encodeUtf8(str) {
    if (typeof TextEncoder !== 'undefined') return Array.prototype.slice.call(new TextEncoder().encode(str));
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        var c2 = str.charCodeAt(++i);
        var cp = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff));
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f)
        );
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return out;
  }

  function qrSvg(text, pxSize) {
    pxSize = pxSize || 168;
    var bytes = encodeUtf8(String(text || ''));
    var spec = null;
    for (var v = 1; v < QR_SPEC_L.length; v++) {
      var headerBytes = v <= 9 ? 2 : 3;
      if (bytes.length + headerBytes <= QR_SPEC_L[v][1]) { spec = QR_SPEC_L[v]; break; }
    }
    if (!spec) return '';
    var ver = spec[0], dataCap = spec[1], ecLen = spec[2], numBlocks = spec[3], align = spec[4];
    var size = ver * 4 + 17;

    var bits = [];
    function pushBits(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }
    pushBits(4, 4); // Byte mode
    pushBits(bytes.length, ver <= 9 ? 8 : 16);
    for (var b = 0; b < bytes.length; b++) pushBits(bytes[b], 8);
    var totalBits = dataCap * 8;
    for (var t = 0; t < 4 && bits.length < totalBits; t++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    var padIdx = 0;
    while (bits.length < totalBits) {
      pushBits(padIdx % 2 === 0 ? 0xec : 0x11, 8);
      padIdx++;
    }

    var codewords = [];
    for (var cw = 0; cw < bits.length; cw += 8) {
      var byteVal = 0;
      for (var bi = 0; bi < 8; bi++) byteVal = (byteVal << 1) | bits[cw + bi];
      codewords.push(byteVal);
    }

    var blockSize = Math.floor(codewords.length / numBlocks);
    var extra = codewords.length % numBlocks;
    var dataBlocks = [], ecBlocks = [], offset = 0;
    for (var blk = 0; blk < numBlocks; blk++) {
      var len = blockSize + (blk >= numBlocks - extra ? 1 : 0);
      var slice = codewords.slice(offset, offset + len);
      offset += len;
      dataBlocks.push(slice);
      ecBlocks.push(rsEncode(slice, ecLen));
    }

    var interleaved = [];
    var maxD = blockSize + (extra > 0 ? 1 : 0);
    for (var idx = 0; idx < maxD; idx++) {
      for (var nb = 0; nb < numBlocks; nb++) {
        if (idx < dataBlocks[nb].length) interleaved.push(dataBlocks[nb][idx]);
      }
    }
    for (var eIdx = 0; eIdx < ecLen; eIdx++) {
      for (var nb2 = 0; nb2 < numBlocks; nb2++) interleaved.push(ecBlocks[nb2][eIdx]);
    }

    var modules = new Array(size);
    var isFunc = new Array(size);
    for (var r = 0; r < size; r++) {
      modules[r] = new Array(size);
      isFunc[r] = new Array(size);
      for (var c = 0; c < size; c++) { modules[r][c] = 0; isFunc[r][c] = false; }
    }

    function setFunc(rr, cc, val) {
      if (rr >= 0 && rr < size && cc >= 0 && cc < size) {
        modules[rr][cc] = val ? 1 : 0;
        isFunc[rr][cc] = true;
      }
    }

    function drawFinder(top, left) {
      for (var dr = -1; dr <= 7; dr++) {
        for (var dc = -1; dc <= 7; dc++) {
          var inB = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          var dark = inB && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setFunc(top + dr, left + dc, dark);
        }
      }
    }
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    for (var k = 8; k < size - 8; k++) {
      setFunc(6, k, k % 2 === 0);
      setFunc(k, 6, k % 2 === 0);
    }

    for (var ai = 0; ai < align.length; ai++) {
      for (var aj = 0; aj < align.length; aj++) {
        var ar = align[ai], ac = align[aj];
        if ((ar < 9 && ac < 9) || (ar < 9 && ac > size - 10) || (ar > size - 10 && ac < 9)) continue;
        for (var dr2 = -2; dr2 <= 2; dr2++) {
          for (var dc2 = -2; dc2 <= 2; dc2++) {
            setFunc(ar + dr2, ac + dc2, Math.max(Math.abs(dr2), Math.abs(dc2)) !== 1);
          }
        }
      }
    }

    // Reserve format areas + dark module
    for (var f = 0; f < 9; f++) {
      if (f !== 6) { setFunc(8, f, false); setFunc(f, 8, false); }
    }
    for (var f2 = 0; f2 < 8; f2++) {
      setFunc(8, size - 1 - f2, false);
      if (f2 < 7) setFunc(size - 1 - f2, 8, false);
    }
    setFunc(size - 8, 8, true);

    // Reserve & write 18-bit BCH(18,6) version information for Version >= 7 (ISO/IEC 18004)
    if (ver >= 7) {
      var vRem = ver;
      for (var vi = 0; vi < 12; vi++) {
        vRem = (vRem << 1) ^ (((vRem >>> 11) & 1) ? 0x1f25 : 0);
      }
      var vInfo = (ver << 12) | (vRem & 0xfff);
      for (var vbIdx = 0; vbIdx < 18; vbIdx++) {
        var vBit = ((vInfo >>> vbIdx) & 1) === 1;
        var vr = size - 11 + (vbIdx % 3);
        var vc = Math.floor(vbIdx / 3);
        setFunc(vr, vc, vBit); // bottom-left 3x6
        setFunc(vc, vr, vBit); // top-right 6x3
      }
    }

    var bitStream = [];
    for (var m = 0; m < interleaved.length; m++) {
      for (var mb = 7; mb >= 0; mb--) bitStream.push((interleaved[m] >>> mb) & 1);
    }

    var bitPos = 0;
    var up = true;
    for (var col = size - 1; col >= 1; col -= 2) {
      if (col === 6) col--;
      for (var step = 0; step < size; step++) {
        var row = up ? size - 1 - step : step;
        for (var dc3 = 0; dc3 < 2; dc3++) {
          var cc2 = col - dc3;
          if (!isFunc[row][cc2]) {
            var bit = bitPos < bitStream.length ? bitStream[bitPos++] : 0;
            // Mask pattern 0: (row + col) % 2 === 0
            modules[row][cc2] = bit ^ (((row + cc2) % 2 === 0) ? 1 : 0);
          }
        }
      }
      up = !up;
    }

    // Format info for EC level L (01) + Mask 0 (000) -> data 01000, BCH + 0x5412 = 0x77c4
    // fb=0 is LSB -> (0,8) & (8,size-1); fb=14 is MSB -> (8,0) & (size-1,8)
    var fmt = 0x77c4;
    for (var fb = 0; fb < 15; fb++) {
      var fbit = (fmt >>> fb) & 1;
      if (fb < 8) modules[8][size - 1 - fb] = fbit;
      else if (fb === 8) modules[8][7] = fbit;
      else modules[8][14 - fb] = fbit;

      if (fb < 6) modules[fb][8] = fbit;
      else if (fb < 8) modules[fb + 1][8] = fbit;
      else modules[size - 15 + fb][8] = fbit;
    }
    modules[size - 8][8] = 1;

    var rects = '';
    for (var rr2 = 0; rr2 < size; rr2++) {
      for (var cc3 = 0; cc3 < size; cc3++) {
        if (modules[rr2][cc3]) {
          rects += '<rect x="' + cc3 + '" y="' + rr2 + '" width="1" height="1"/>';
        }
      }
    }
    var vb = size + 8;
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 ' + vb + ' ' + vb + '" width="' + pxSize + '" height="' + pxSize + '" shape-rendering="crispEdges" aria-label="QR Code">' +
      '<rect x="-4" y="-4" width="' + vb + '" height="' + vb + '" fill="#FFFFFF"/>' +
      '<g fill="#141414">' + rects + '</g>' +
      '</svg>'
    );
  }

  window.RokBotSvg = {
    livingLogo: livingLogo,
    botAvatar: botAvatar,
    icon: icon,
    qrSvg: qrSvg,
    styleOrder: ['orb', 'chassis', 'antenna', 'visor', 'pixel', 'official']
  };
})();
`;
