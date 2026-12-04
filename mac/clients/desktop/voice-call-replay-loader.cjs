// Loaded by the desktop preload (macOS, Windows, Linux). Attaches replay controls to
// saved voice-call transcript turns via main-process IPC.
(() => {
  if (typeof document === 'undefined' || typeof window === 'undefined' || window !== window.top) return;
  let ipcRenderer;
  try { ({ ipcRenderer } = require('electron')); } catch { return; }
  if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;
  const voiceCallReplay = require('./voice-call-replay.cjs');
  let locale = '';
  try { locale = ipcRenderer.sendSync('rokbot-local:locale') || ''; } catch {}
  const start = () => {
    const controller = voiceCallReplay.installVoiceCallReplay({
      document,
      window,
      locale,
      replay: (payload) => ipcRenderer.invoke('rokbot-local:voice-call-replay', payload),
    });
    ipcRenderer.on?.('rokbot-local:locale', (_event, next) => { if (typeof next === 'string') controller?.setLocale(next); });
  };
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
