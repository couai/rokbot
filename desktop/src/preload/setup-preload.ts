import { contextBridge, ipcRenderer } from 'electron';

export interface SetupInitPayload {
  mode: 'install' | 'uninstall';
  version: string;
  installDir: string;
  detectedExisting: boolean;
  appFolderName: string;
  language: 'zh' | 'en';
  isDark: boolean;
}

export interface SetupInstallOptions {
  installDir: string;
  createDesktopShortcut: boolean;
  createStartMenuShortcut: boolean;
  autoStart: boolean;
  registerProtocol: boolean;
}

export interface SetupProgressEvent {
  pct: number;
  step: string;
}

contextBridge.exposeInMainWorld('rokbotSetup', {
  getInit: (): Promise<SetupInitPayload> => ipcRenderer.invoke('rokbot-setup:init'),
  browseDir: (currentDir: string): Promise<string | null> =>
    ipcRenderer.invoke('rokbot-setup:browse-dir', currentDir),
  startInstall: (
    opts: SetupInstallOptions,
  ): Promise<{ ok: boolean; installDir?: string; error?: string }> =>
    ipcRenderer.invoke('rokbot-setup:start-install', opts),
  startUninstall: (opts: { cleanUserData: boolean }): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('rokbot-setup:start-uninstall', opts),
  launchInstalled: (installDir: string): Promise<void> =>
    ipcRenderer.invoke('rokbot-setup:launch-installed', installDir),
  minimize: (): void => ipcRenderer.send('rokbot-setup:minimize'),
  close: (): void => ipcRenderer.send('rokbot-setup:close'),
  onProgress: (cb: (p: SetupProgressEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: SetupProgressEvent) => cb(payload);
    ipcRenderer.on('rokbot-setup:progress', handler);
    return () => ipcRenderer.removeListener('rokbot-setup:progress', handler);
  },
});
