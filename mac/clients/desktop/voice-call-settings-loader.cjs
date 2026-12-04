// Loaded by the desktop preload (macOS, Windows, Linux). Fills the call bar's settings tray
// (voice-call-settings.cjs) through main-process IPC; the Host is reached by main.mjs.
(() => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || window !== window.top) return;
  let ipcRenderer;
  try { ({ ipcRenderer } = require('electron')); } catch { return; }
  if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
  const voiceCallSettings = require('./voice-call-settings.cjs');
  let locale = '';
  try { locale = ipcRenderer.sendSync('rokbot-local:locale') || ''; } catch {}
  const start = () => {
    const controller = voiceCallSettings.installVoiceCallSettings({
      document,
      window,
      locale,
      load: () => ipcRenderer.invoke('rokbot-local:voice-call-settings'),
      save: (agentId, voice) => ipcRenderer.invoke('rokbot-local:voice-call-preference', { agentId, voice }),
    });
    ipcRenderer.on?.('rokbot-local:locale', (_event, next) => { if (typeof next === 'string') controller?.setLocale(next); });
  };
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
