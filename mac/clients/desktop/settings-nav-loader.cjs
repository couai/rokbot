// Loaded by the desktop preload (macOS, Windows, Linux). Installs the grouped settings navigation
// (settings-nav.cjs) on the official renderer. The groups are a pure DOM layout of the official
// settings dialog, so no Host requests are involved; only the UI language comes from main.
(() => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || window !== window.top) return;
  let ipcRenderer;
  try { ({ ipcRenderer } = require('electron')); } catch { return; }
  const nav = require('./settings-nav.cjs');

  let locale = '';
  try { locale = ipcRenderer.sendSync('rokbot-local:locale') || ''; } catch {}

  const start = () => {
    const settingsNav = nav.installSettingsNav({ document, locale });

    // Any change of the dialog (a section opened by React, our own group list) is re-synced; our
    // own mutations are skipped and queued self-records are drained so sync() cannot loop on itself.
    let syncing = false;
    let modalScrimOpen = false;
    const syncModalScrim = () => {
      const nextModal = Boolean(
        document.querySelector('[data-component="base-dialog-backdrop"]:not([data-closed]), .sand-settings-dialog'),
      );
      if (nextModal === modalScrimOpen) return;
      modalScrimOpen = nextModal;
      ipcRenderer.send?.('rokbot-local:modal-scrim', nextModal);
    };
    const isOwnMutation = m => {
      const target = m.target;
      if (!target) return false;
      if (target === document.documentElement && m.type === 'attributes' && m.attributeName === 'class') return true;
      return typeof target.closest === 'function'
        && Boolean(target.closest('.rokbot-settings-nav-host')
          || target.closest('[data-rokbot-settings-pane]')
          || target.closest('[data-rokbot-proactive-page]')
          || target.closest('[data-rokbot-proactive-nav]')
          || target.closest('[data-rokbot-about-settings]')
          || target.closest('[data-rokbot-about-page]')
          || target.closest('[data-rokbot-about-nav]')
          || target.closest('[data-rokbot-plugins-page]')
          || target.closest('[data-rokbot-plugins-nav]')
          || target.closest('[data-rokbot-plugin-settings]')
          || target.closest('[data-rokbot-coding-entry]')
          || target.closest('[data-rokbot-coding-card]')
          || target.closest('[data-rokbot-suggestions-page]')
          || target.closest('[data-rokbot-suggestions-nav]'));
    };
    let observer = null;
    const runSync = () => {
      if (syncing) return;
      syncing = true;
      try {
        settingsNav.sync();
        syncModalScrim();
      } finally {
        observer?.takeRecords?.();
        syncing = false;
      }
    };
    observer = new MutationObserver(mutations => {
      if (mutations.every(isOwnMutation)) return;
      runSync();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current', 'data-active', 'class', 'data-closed'] });
    runSync();

    // The official renderer can switch language without a reload.
    ipcRenderer.on?.('rokbot-local:locale', (_event, next) => { if (typeof next === 'string') settingsNav.setLocale(next); });
  };

  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
