#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUTPUT_DIR = path.join(REPO_ROOT, 'docs', 'images', 'readme');
const MAX_SOCIAL_BYTES = 1024 * 1024;

const LOGO_SVG = readFileSync(path.join(REPO_ROOT, 'assets', 'logo', 'rokbot-logo.svg'), 'utf8');
const LOGO_DATA_URI = `data:image/svg+xml;base64,${Buffer.from(LOGO_SVG, 'utf8').toString('base64')}`;

const HERO_BG_2_1_DATA_URI = `data:image/webp;base64,${readFileSync(path.join(OUTPUT_DIR, 'hero-art-bg.webp')).toString('base64')}`;
const HERO_BG_WIDE_DATA_URI = `data:image/webp;base64,${readFileSync(path.join(OUTPUT_DIR, 'hero-art-bg-wide.webp')).toString('base64')}`;

function makeIcons(size) {
  return {
    shield: `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>`,
    sliders: `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2 2 7l10 5 10-5-10-5z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/></svg>`,
    wave: `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/></svg>`,
  };
}

const VARIANTS = [
  {
    id: 'zh',
    outFile: 'hero-card.png',
    rounded: true,
    isSlim: true,
    width: 1280,
    height: 420,
    cornerRadius: 22,
    maskRadiusHi: 88,
    bgDataUri: HERO_BG_WIDE_DATA_URI,
    lang: 'zh-CN',
    badgeText: '开源自托管',
    headlineLine1: '你的私有 AI 团队，',
    headlineLine2: '跑在自己服务器上。',
    headlineSize: '44px',
    headlineWeight: '600',
    tagline: '数据留本地 · 模型自由选 · 六端无缝接力',
    chips: ['本地隐私部署', '多模型自由路由', '语音与云桌面'],
    deployTag: 'Docker 一键部署',
    platformText: 'macOS · Windows · Linux · iOS · Android · Web',
  },
  {
    id: 'en',
    outFile: 'hero-card-en.png',
    rounded: true,
    isSlim: true,
    width: 1280,
    height: 420,
    cornerRadius: 22,
    maskRadiusHi: 88,
    bgDataUri: HERO_BG_WIDE_DATA_URI,
    lang: 'en',
    badgeText: 'Self-Hosted',
    headlineLine1: 'Your private AI team,',
    headlineLine2: 'on your own server.',
    headlineSize: '42px',
    headlineWeight: '700',
    tagline: 'Local data · Bring your own models · 6 native platforms',
    chips: ['Local Privacy', 'Any Model', 'Voice & Cloud Box'],
    deployTag: 'Docker Compose',
    platformText: 'macOS · Windows · Linux · iOS · Android · Web',
  },
  {
    id: 'tr',
    outFile: 'hero-card-tr.png',
    rounded: true,
    isSlim: true,
    width: 1280,
    height: 420,
    cornerRadius: 22,
    maskRadiusHi: 88,
    bgDataUri: HERO_BG_WIDE_DATA_URI,
    lang: 'tr',
    badgeText: 'Self-Hosted',
    headlineLine1: 'Özel AI ekibiniz,',
    headlineLine2: 'kendi sunucunuzda.',
    headlineSize: '40px',
    headlineWeight: '700',
    tagline: 'Yerel veri · Kendi modelleriniz · 6 yerel platform',
    chips: ['Yerel Gizlilik', 'Özgür Model', 'Ses ve Bulut PC'],
    deployTag: 'Docker Compose',
    platformText: 'macOS · Windows · Linux · iOS · Android · Web',
  },
  {
    id: 'social',
    outFile: 'social-preview.png',
    rounded: false,
    isSlim: false,
    width: 1280,
    height: 640,
    cornerRadius: 0,
    maskRadiusHi: 0,
    bgDataUri: HERO_BG_2_1_DATA_URI,
    lang: 'zh-CN',
    badgeText: '开源自托管',
    headlineLine1: '你的私有 AI 团队，',
    headlineLine2: '跑在自己服务器上。',
    headlineSize: '52px',
    headlineWeight: '600',
    tagline: '数据留本地 · 模型自由选 · 六端无缝接力',
    chips: ['本地隐私部署', '多模型自由路由', '语音与云桌面'],
    deployTag: 'Docker 一键部署',
    platformText: 'macOS · Windows · Linux · iOS · Android · Web',
  },
];

function escapeHtml(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function buildHtml(variant) {
  const cardClass = variant.rounded ? 'card is-rounded' : 'card is-fullbleed';
  const icons = makeIcons(variant.isSlim ? 14 : 15);

  const layout = variant.isSlim
    ? {
        leftWidth: '760px',
        leftPadding: '32px 20px 28px 56px',
        logoSize: '36px',
        logoRadius: '10px',
        brandSize: '24px',
        badgePadding: '4px 10px',
        badgeFont: '12px',
        heroCopyPadBottom: '6px',
        headlineLineHeight: '1.16',
        taglineTop: '12px',
        taglineSize: '16.5px',
        chipsTop: '16px',
        chipsGap: '9px',
        chipPadding: '7px 13px',
        chipRadius: '10px',
        chipFont: '12.5px',
        dividerWidth: '540px',
        dividerBottom: '11px',
        deployFont: '12px',
        platformFont: '13px',
      }
    : {
        leftWidth: '690px',
        leftPadding: '52px 20px 46px 64px',
        logoSize: '44px',
        logoRadius: '12px',
        brandSize: '28px',
        badgePadding: '5px 12px',
        badgeFont: '12.5px',
        heroCopyPadBottom: '12px',
        headlineLineHeight: '1.18',
        taglineTop: '18px',
        taglineSize: '18.5px',
        chipsTop: '26px',
        chipsGap: '10px',
        chipPadding: '9px 15px',
        chipRadius: '12px',
        chipFont: '13.5px',
        dividerWidth: '520px',
        dividerBottom: '16px',
        deployFont: '12.5px',
        platformFont: '13.5px',
      };

  return `<!DOCTYPE html>
<html lang="${variant.lang}">
<head>
<meta charset="utf-8" />
<style>
  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }
  html, body {
    width: ${variant.width}px;
    height: ${variant.height}px;
    overflow: hidden;
    background: #eef7fc;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", Inter, sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: geometricPrecision;
  }
  .card {
    position: relative;
    width: ${variant.width}px;
    height: ${variant.height}px;
    overflow: hidden;
    background: #eef7fc;
  }
  .card.is-rounded {
    border-radius: ${variant.cornerRadius}px;
  }
  .card.is-rounded::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: ${variant.cornerRadius}px;
    border: 1px solid rgba(15, 23, 42, 0.09);
    pointer-events: none;
    z-index: 20;
  }

  .bg-art {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: center;
    display: block;
    z-index: 1;
  }

  .left-scrim {
    position: absolute;
    inset: 0;
    background: linear-gradient(
      90deg,
      rgba(244, 249, 252, 0.52) 0%,
      rgba(244, 249, 252, 0.26) 40%,
      transparent 58%
    );
    pointer-events: none;
    z-index: 2;
  }

  .left-col {
    position: relative;
    z-index: 10;
    width: ${layout.leftWidth};
    height: 100%;
    padding: ${layout.leftPadding};
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }

  /* 1. Brand Lockup */
  .brand-lockup {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .brand-logo {
    width: ${layout.logoSize};
    height: ${layout.logoSize};
    border-radius: ${layout.logoRadius};
    filter: drop-shadow(0 6px 16px rgba(14, 74, 92, 0.14));
  }
  .brand-name {
    font-size: ${layout.brandSize};
    font-weight: 700;
    color: #0f172a;
    letter-spacing: -0.03em;
    line-height: 1;
  }
  .brand-badge {
    margin-left: 2px;
    padding: ${layout.badgePadding};
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.88);
    border: 1px solid rgba(15, 23, 42, 0.08);
    box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }
  .badge-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: #0ea5e9;
    box-shadow: 0 0 8px rgba(14, 165, 233, 0.55);
  }
  .badge-text {
    font-size: ${layout.badgeFont};
    font-weight: 600;
    color: #334155;
    line-height: 1;
    letter-spacing: 0.01em;
  }

  /* 2. Two-Tone Sculpted Hero Copy */
  .hero-copy {
    margin: auto 0;
    padding-bottom: ${layout.heroCopyPadBottom};
  }
  .headline {
    font-size: ${variant.headlineSize};
    font-weight: ${variant.headlineWeight};
    line-height: ${layout.headlineLineHeight};
    letter-spacing: -0.035em;
  }
  .headline-line {
    display: block;
    white-space: nowrap;
  }
  .headline-line-1 {
    color: #0f172a;
  }
  .headline-line-2 {
    background: linear-gradient(100deg, #0369a1 0%, #0ea5e9 55%, #0284c7 100%);
    -webkit-background-clip: text;
    color: transparent;
  }

  .tagline {
    margin-top: ${layout.taglineTop};
    font-size: ${layout.taglineSize};
    font-weight: 500;
    color: #475569;
    line-height: 1.4;
    letter-spacing: 0.005em;
  }

  .chips-row {
    margin-top: ${layout.chipsTop};
    display: flex;
    align-items: center;
    gap: ${layout.chipsGap};
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: ${layout.chipPadding};
    border-radius: ${layout.chipRadius};
    font-size: ${layout.chipFont};
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
  }
  .chip-primary {
    background: linear-gradient(180deg, #1e2430 0%, #11151d 100%);
    color: #f8fafc;
    border: 1px solid rgba(255, 255, 255, 0.08);
    box-shadow: 0 10px 22px -8px rgba(15, 23, 42, 0.35);
  }
  .chip-primary svg {
    color: #38bdf8;
  }
  .chip-glass {
    background: rgba(255, 255, 255, 0.88);
    color: #0f172a;
    border: 1px solid rgba(15, 23, 42, 0.08);
    box-shadow: 0 4px 14px -4px rgba(15, 23, 42, 0.07);
  }
  .chip-glass svg {
    color: #0284c7;
  }

  /* 3. Anchored Bottom Platform Strip */
  .bottom-block {
    display: flex;
    flex-direction: column;
  }
  .bottom-divider {
    width: ${layout.dividerWidth};
    height: 1px;
    margin-bottom: ${layout.dividerBottom};
    background: linear-gradient(
      90deg,
      rgba(15, 23, 42, 0.11) 0%,
      rgba(15, 23, 42, 0.04) 75%,
      transparent 100%
    );
  }
  .platform-strip {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .deploy-tag {
    padding: 3px 9px;
    border-radius: 6px;
    background: rgba(14, 165, 233, 0.09);
    border: 1px solid rgba(14, 165, 233, 0.18);
    color: #0369a1;
    font-size: ${layout.deployFont};
    font-weight: 600;
    line-height: 1.3;
    white-space: nowrap;
  }
  .strip-sep {
    width: 1px;
    height: 12px;
    background: rgba(15, 23, 42, 0.14);
    flex-shrink: 0;
  }
  .platform-text {
    font-size: ${layout.platformFont};
    font-weight: 500;
    color: #475569;
    line-height: 1.4;
    letter-spacing: 0.01em;
    white-space: nowrap;
  }
</style>
</head>
<body>
  <div class="${cardClass}">
    <img class="bg-art" src="${variant.bgDataUri}" alt="" />
    <div class="left-scrim"></div>

    <div class="left-col">
      <div class="brand-lockup">
        <img class="brand-logo" src="${LOGO_DATA_URI}" alt="RokBot" />
        <span class="brand-name">RokBot</span>
        <span class="brand-badge">
          <span class="badge-dot"></span>
          <span class="badge-text">${escapeHtml(variant.badgeText)}</span>
        </span>
      </div>

      <div class="hero-copy">
        <h1 class="headline">
          <span class="headline-line headline-line-1">${escapeHtml(variant.headlineLine1)}</span>
          <span class="headline-line headline-line-2">${escapeHtml(variant.headlineLine2)}</span>
        </h1>
        <p class="tagline">${escapeHtml(variant.tagline)}</p>

        <div class="chips-row">
          <span class="chip chip-primary">${icons.shield}<span>${escapeHtml(variant.chips[0])}</span></span>
          <span class="chip chip-glass">${icons.sliders}<span>${escapeHtml(variant.chips[1])}</span></span>
          <span class="chip chip-glass">${icons.wave}<span>${escapeHtml(variant.chips[2])}</span></span>
        </div>
      </div>

      <div class="bottom-block">
        <div class="bottom-divider"></div>
        <div class="platform-strip">
          <span class="deploy-tag">${escapeHtml(variant.deployTag)}</span>
          <span class="strip-sep"></span>
          <span class="platform-text">${escapeHtml(variant.platformText)}</span>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

function renderChromeScreenshot(htmlPath, rawPngPath, width, height, scaleFactor) {
  execFileSync(
    CHROME_BIN,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      `--window-size=${width},${height}`,
      `--force-device-scale-factor=${scaleFactor}`,
      `--screenshot=${rawPngPath}`,
      pathToFileURL(htmlPath).href,
    ],
    { stdio: 'pipe' },
  );
}

function postprocessWithPillow(rawPngPath, finalPngPath, rounded, maskRadiusHi) {
  const pyScript = `
import sys
from PIL import Image, ImageDraw

raw_path, out_path, rounded_flag, radius_hi = sys.argv[1], sys.argv[2], sys.argv[3] == '1', int(sys.argv[4])
img = Image.open(raw_path)

if rounded_flag:
    img = img.convert('RGBA')
    w, h = img.size
    mask_hi = Image.new('L', (w * 2, h * 2), 0)
    draw = ImageDraw.Draw(mask_hi)
    draw.rounded_rectangle([(0, 0), (w * 2 - 1, h * 2 - 1)], radius=radius_hi, fill=255)
    mask = mask_hi.resize((w, h), Image.Resampling.LANCZOS)
    img.putalpha(mask)
    img.save(out_path, format='PNG', optimize=True, compress_level=9)
else:
    img = img.convert('RGB')
    img.save(out_path, format='PNG', optimize=True, compress_level=9)
`;
  execFileSync(
    'python3',
    ['-c', pyScript, rawPngPath, finalPngPath, rounded ? '1' : '0', String(maskRadiusHi)],
    { stdio: 'inherit' },
  );
}

function main() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'rokbot-hero-'));
  try {
    for (const variant of VARIANTS) {
      const htmlPath = path.join(tmpDir, `${variant.id}.html`);
      const outPngPath = path.join(OUTPUT_DIR, variant.outFile);

      writeFileSync(htmlPath, buildHtml(variant), 'utf8');

      if (variant.rounded) {
        const rawPngPath = path.join(tmpDir, `${variant.id}-2x.png`);
        renderChromeScreenshot(htmlPath, rawPngPath, variant.width, variant.height, 2);
        postprocessWithPillow(rawPngPath, outPngPath, true, variant.maskRadiusHi);
        const kb = (statSync(outPngPath).size / 1024).toFixed(1);
        console.log(`Generated ${path.relative(REPO_ROOT, outPngPath)} (${kb} KB @ 2x)`);
      } else {
        const scales = [2, 1.5, 1.25, 1];
        let picked = false;
        for (const scale of scales) {
          const rawPngPath = path.join(tmpDir, `${variant.id}-${scale}x.png`);
          const candPngPath = path.join(tmpDir, `${variant.id}-${scale}x-opt.png`);
          renderChromeScreenshot(htmlPath, rawPngPath, variant.width, variant.height, scale);
          postprocessWithPillow(rawPngPath, candPngPath, false, 0);
          const bytes = statSync(candPngPath).size;
          if (bytes < MAX_SOCIAL_BYTES || scale === 1) {
            copyFileSync(candPngPath, outPngPath);
            const kb = (bytes / 1024).toFixed(1);
            console.log(`Generated ${path.relative(REPO_ROOT, outPngPath)} (${kb} KB @ ${scale}x)`);
            picked = true;
            break;
          }
        }
        if (!picked) {
          throw new Error(`Failed to generate ${variant.outFile} under ${MAX_SOCIAL_BYTES} bytes`);
        }
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
