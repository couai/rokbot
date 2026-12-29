export type HotReloadScope = 'all' | 'models' | 'api' | 'media';

export interface HotReloadResult {
  ok: true;
  pid: number;
  uptimeSec: number;
  scope: HotReloadScope;
  changedAgentId?: string;
  reload?: {
    revision: string;
    status: string;
    error: string | null;
    updatedAt: string;
  };
}
