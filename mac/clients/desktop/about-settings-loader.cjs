// Loaded by the desktop preload (macOS, Windows, Linux). Mounts "About & Disclaimer" inside
// the official settings Updates/About pane (or adds a standalone About tab when absent).
(() => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || window !== window.top) return;
  let ipcRenderer;
  try { ({ ipcRenderer } = require('electron')); } catch { return; }
  const about = require('./about-settings.cjs');

  let locale = '';
  try { locale = ipcRenderer.sendSync('rokbot-local:locale') || ''; } catch {}

  const start = () => {
    const ui = about.installAboutSettings({ document, window, locale });
    ipcRenderer.on?.('rokbot-local:locale', (_event, next) => {
      if (typeof next === 'string') ui.setLocale(next);
    });
  };

  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
