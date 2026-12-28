import { ADMIN_SCRIPTS } from './admin-ui-scripts.js';
import { ADMIN_STYLES } from './admin-ui-styles.js';
import { ADMIN_SVG_JS } from './admin-ui-svg.js';

export const PRE_PAINT_THEME_SCRIPT = `(function(){try{var s=localStorage.getItem('rokbot_admin_theme');var d=s==='dark'||((!s||s==='auto')&&window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches);var t=d?'dark':'light';var r=document.documentElement;r.setAttribute('data-theme',t);r.style.colorScheme=t;r.style.background=d?'#141414':'#FCFCFC';}catch(e){}})();`;

export const ADMIN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>RokBot Host Admin</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="shortcut icon" href="/favicon.ico" />
  <script>${PRE_PAINT_THEME_SCRIPT}</script>
  <style>${ADMIN_STYLES}</style>
</head>
<body>
  <div id="app"></div>
  <div id="modalRoot" class="hidden"></div>
  <div id="toastHost" class="toast-host"></div>
  <script>${ADMIN_SVG_JS}</script>
  <script>${ADMIN_SCRIPTS}</script>
</body>
</html>`;
