// Loaded by the desktop preload (macOS, Windows, Linux). Injects the standalone Plugins
// settings tab & virtual page (Coding Agents Workbench launcher, CUA Driver, Native & Codex).
(() => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || window !== window.top) return;
  let ipcRenderer;
  try { ({ ipcRenderer } = require('electron')); } catch { return; }
  if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
  const pluginSettings = require('./plugin-settings.cjs');

  let locale = '';
  try { locale = ipcRenderer.sendSync('rokbot-local:locale') || ''; } catch {}

  const api = {
    getPlugins: () => ipcRenderer.invoke('rokbot-local:plugins-list'),
    togglePlugin: (pluginId, enabled) => ipcRenderer.invoke('rokbot-local:plugin-toggle', { pluginId, enabled }),
    updatePluginConfig: (pluginId, patch) => ipcRenderer.invoke('rokbot-local:plugin-config', { pluginId, patch }),
    runPluginAction: (pluginId, actionId, payload) => ipcRenderer.invoke('rokbot-local:plugin-action', { pluginId, actionId, payload }),
    getMarketplace: opts => ipcRenderer.invoke('rokbot-local:plugins-marketplace', opts ?? {}),
    installPlugin: payload => ipcRenderer.invoke('rokbot-local:plugin-install', payload ?? {}),
    uninstallPlugin: payload => ipcRenderer.invoke('rokbot-local:plugin-uninstall', payload ?? {}),
    pluginRegistries: payload => ipcRenderer.invoke('rokbot-local:plugin-registries', payload ?? {}),
    openPluginUi: (pluginId, opts) => ipcRenderer.invoke('rokbot-local:plugin-open-ui', { pluginId, ...(opts ?? {}) }),
    onPluginsChanged: cb => {
      if (typeof cb !== 'function') return () => {};
      const listener = (_event, snapshot) => cb(snapshot);
      ipcRenderer.on?.('rokbot-local:plugins-changed', listener);
      return () => ipcRenderer.removeListener?.('rokbot-local:plugins-changed', listener);
    },
  };

  const start = () => {
    const ui = pluginSettings.installPluginSettings({ document, window, locale, api });
    ipcRenderer.on?.('rokbot-local:locale', (_event, next) => {
      if (typeof next === 'string') ui.setLocale(next);
    });
  };

  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
