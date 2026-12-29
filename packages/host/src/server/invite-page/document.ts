import { PRE_PAINT_THEME_SCRIPT } from '../admin-ui.js';
import { INVITE_STYLES } from './styles.js';

interface InviteDocument {
  pageTitle: string;
  ogDesc: string;
  bodyInner: string;
  clientScript: string;
}

export function renderInviteDocument({ pageTitle, ogDesc, bodyInner, clientScript }: InviteDocument): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <meta property="og:title" content="${pageTitle}" />
  <meta property="og:description" content="${ogDesc}" />
  <meta property="og:type" content="website" />
  <title>${pageTitle}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="shortcut icon" href="/favicon.ico" />
  <script>${PRE_PAINT_THEME_SCRIPT}</script>
  <style>${INVITE_STYLES}</style>
</head>
<body>
  <div class="auth-screen">
    <div class="auth-topbar">
      <button type="button" class="pill-btn" id="themeToggleBtn"></button>
      <select class="lang-select" id="langSelect" aria-label="Language">
        <option value="zh">中文</option>
        <option value="en">English</option>
      </select>
    </div>
    <main class="auth-card">
      ${bodyInner}
    </main>
  </div>
  <script>${clientScript}</script>
</body>
</html>`;
}
