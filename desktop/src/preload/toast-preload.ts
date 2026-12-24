import { contextBridge, ipcRenderer } from 'electron';

export type ToastActionType = 'click' | 'close' | 'pause' | 'resume';

contextBridge.exposeInMainWorld('rokbotToast', {
  action: (type: ToastActionType, id: string) => {
    ipcRenderer.send('rokbot:toast-action', { type, id });
  },
  ready: () => {
    ipcRenderer.send('rokbot:toast-ready');
  },
  onRender: (cb: (payload: unknown) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: unknown) => cb(payload);
    ipcRenderer.on('rokbot:toast-render', handler);
    return () => {
      ipcRenderer.removeListener('rokbot:toast-render', handler);
    };
  },
});
