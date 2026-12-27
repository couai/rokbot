import fs from 'node:fs/promises';
import path from 'node:path';
import type { WorkbenchCustomPaths, WorkbenchProject, WorkbenchThread } from './types.js';

const MAX_ITEMS_PER_THREAD = 500;
const MAX_CHECKPOINTS_PER_THREAD = 30;

interface PersistedState {
  version: 1;
  customPaths?: WorkbenchCustomPaths;
  projects: WorkbenchProject[];
  threads: WorkbenchThread[];
}

export class WorkbenchStore {
  private customPaths: WorkbenchCustomPaths = {};
  private projects: WorkbenchProject[] = [];
  private threads: WorkbenchThread[] = [];
  private loaded = false;
  private saveChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as Partial<PersistedState>;
      this.customPaths =
        raw.customPaths && typeof raw.customPaths === 'object'
          ? {
              ...(typeof raw.customPaths.codexPath === 'string' && raw.customPaths.codexPath.trim()
                ? { codexPath: raw.customPaths.codexPath.trim() }
                : {}),
              ...(typeof raw.customPaths.claudePath === 'string' && raw.customPaths.claudePath.trim()
                ? { claudePath: raw.customPaths.claudePath.trim() }
                : {}),
              ...(typeof raw.customPaths.agyPath === 'string' && raw.customPaths.agyPath.trim()
                ? { agyPath: raw.customPaths.agyPath.trim() }
                : {}),
              ...(typeof raw.customPaths.acpCommand === 'string' && raw.customPaths.acpCommand.trim()
                ? { acpCommand: raw.customPaths.acpCommand.trim() }
                : {}),
            }
          : {};
      this.projects = Array.isArray(raw.projects) ? raw.projects : [];
      this.threads = Array.isArray(raw.threads)
        ? raw.threads.map((t) => ({
            ...t,
            status: t.status === 'running' || t.status === 'awaiting_approval' ? 'interrupted' : t.status,
            pendingApprovals: [],
            checkpoints: Array.isArray(t.checkpoints) ? t.checkpoints.slice(-MAX_CHECKPOINTS_PER_THREAD) : [],
            items: Array.isArray(t.items) ? t.items.slice(-MAX_ITEMS_PER_THREAD) : [],
          }))
        : [];
    } catch {
      this.customPaths = {};
      this.projects = [];
      this.threads = [];
    }
  }

  save(): Promise<void> {
    const run = async (): Promise<void> => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const payload: PersistedState = {
        version: 1,
        ...(Object.keys(this.customPaths).length > 0 ? { customPaths: this.customPaths } : {}),
        projects: this.projects,
        threads: this.threads.map((t) => ({
          ...t,
          pendingApprovals: [],
          checkpoints: Array.isArray(t.checkpoints) ? t.checkpoints.slice(-MAX_CHECKPOINTS_PER_THREAD) : [],
          items: t.items.slice(-MAX_ITEMS_PER_THREAD),
        })),
      };
      const tmp = `${this.filePath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
      await fs.rename(tmp, this.filePath);
    };
    const next = this.saveChain.then(run, run);
    this.saveChain = next.catch(() => {});
    return next;
  }

  getCustomPaths(): WorkbenchCustomPaths {
    return { ...this.customPaths };
  }

  setCustomPaths(next: WorkbenchCustomPaths): void {
    this.customPaths = {
      ...(next.codexPath?.trim() ? { codexPath: next.codexPath.trim() } : {}),
      ...(next.claudePath?.trim() ? { claudePath: next.claudePath.trim() } : {}),
      ...(next.agyPath?.trim() ? { agyPath: next.agyPath.trim() } : {}),
      ...(next.acpCommand?.trim() ? { acpCommand: next.acpCommand.trim() } : {}),
    };
  }

  getProjects(): WorkbenchProject[] {
    return this.projects;
  }

  getThreads(): WorkbenchThread[] {
    return this.threads;
  }

  getThread(threadId: string): WorkbenchThread | undefined {
    return this.threads.find((t) => t.id === threadId);
  }

  upsertProject(project: WorkbenchProject): void {
    const idx = this.projects.findIndex((p) => p.id === project.id || p.path === project.path);
    if (idx >= 0) this.projects[idx] = project;
    else this.projects.unshift(project);
  }

  removeProject(projectId: string): void {
    this.projects = this.projects.filter((p) => p.id !== projectId);
  }

  upsertThread(thread: WorkbenchThread): void {
    if (thread.items.length > MAX_ITEMS_PER_THREAD) {
      thread.items = thread.items.slice(-MAX_ITEMS_PER_THREAD);
    }
    const idx = this.threads.findIndex((t) => t.id === thread.id);
    if (idx >= 0) this.threads[idx] = thread;
    else this.threads.unshift(thread);
  }

  removeThread(threadId: string): void {
    this.threads = this.threads.filter((t) => t.id !== threadId);
  }
}
