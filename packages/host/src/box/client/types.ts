import type { BoxMode } from '@rokbot/protocol';
import type { DerivedBoxEndpoint, RegisteredBoxKind } from '../registry.js';

export type HostWorkspaceIsolationMode = 'shared' | 'isolated';

export interface ResolvedHostWorkspace {
  isolationMode: HostWorkspaceIsolationMode;
  scoped: boolean;
  workspaceRoot: string;
  allowedRoots: string[];
  /** Extra folders explicitly allowed for this bot (host mode, even with workspaceDir override). */
  botAllowedRoots: string[];
  agentHomeDir: string;
  explicitOverride: string | null;
  sharedRoot: string;
}

export interface BoxRuntimeConfig {
  mode: BoxMode;
  remoteExecUrl: string;
  remoteWindowUrl: string;
  remoteVncUrl: string;
  remoteDesktopVncUrl: string;
  remoteToken: string;
  hostWorkspaceDir: string;
  hostWorkspaceIsolation: HostWorkspaceIsolationMode;
  hostAllowedRoots: string[];
  hostFullFs: boolean;
  hostGuiEnabled: boolean;
  hostVncUrl: string;
  hostVncUsername: string;
  hostVncPassword: string;
}

export interface PublicBoxRuntimeConfig extends Omit<BoxRuntimeConfig, 'remoteToken' | 'hostVncPassword'> {
  hasRemoteToken: boolean;
  hasHostVncPassword: boolean;
}

export interface ResolvedExecutionCapabilities {
  resolved: ResolvedAgentBox;
  boxMode: BoxMode;
  boxAvailable: boolean;
  hasContainerBox: boolean;
  hasShellAndFiles: boolean;
  hasBoxBrowser: boolean;
  hasOfficeSuite: boolean;
  hasGui: boolean;
  hasVnc: boolean;
  workspaceRoot?: string;
  hostFullFs?: boolean;
  hostAllowedRoots?: string[];
  hostname?: string;
  platform?: string;
  arch?: string;
}

export interface BoxdEndpoint {
  execBaseUrl: string;
  windowBaseUrl: string;
  vncBaseUrl?: string;
  desktopVncBaseUrl?: string;
  token: string;
  edgeCookie?: string;
}

export interface ForeverBoxStatus {
  agentId: string;
  state: 'running' | 'starting' | 'stopped' | 'error' | 'disabled';
  mode?: BoxMode;
  boxId?: string | null;
  boxName?: string | null;
  boxKind?: RegisteredBoxKind | 'host' | 'none';
  errorCode?: string;
  workspaceRoot?: string;
  hostname?: string;
  guiAvailable?: boolean;
  vncAvailable?: boolean;
  idleProbeSkipped?: boolean;
  reason?: string;
  vncUrl: string;
  windows: { windowIndex: number; vncUrl: string; width?: number; height?: number }[];
  imageUpdateAvailable: boolean;
  hostVersion: string;
  hostUpdateAvailable: boolean;
  handoff: Record<string, unknown> | null;
}

export interface ResolvedAgentBox {
  kind: 'box' | 'host' | 'none' | 'unavailable';
  source: 'bot' | 'user' | 'global';
  mode: BoxMode;
  boxId?: string;
  boxName?: string;
  boxKind?: RegisteredBoxKind;
  endpoint?: DerivedBoxEndpoint;
  errorCode?: 'E_NO_BOX' | 'E_BOX_UNAVAILABLE';
  reason?: string;
}

export interface VncTargetResult {
  origin: string | null;
  token?: string;
  edgeCookie?: string;
  isHost: boolean;
  isDisabled: boolean;
  boxId?: string;
  reason?: string;
  vncUsername?: string;
  vncPassword?: string;
}

export interface VncViewerRecord {
  id: string;
  agentId: string;
  slot: 'desktop' | 'fork';
  userId?: string;
  deviceId?: string;
  connectedAtMs: number;
  remoteAddr?: string;
}

export type ScreenSeatMode = 'agent' | 'user' | 'shared';
