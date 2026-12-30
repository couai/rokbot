import type { UserRole, AgentTaskRow, SuggestionHabitRow, LibraryPinRow, LibraryDocRow } from '../db-types.js';
import * as tasksHabitsLibrary from '../repos/tasks-habits-library.js';
import type { RepositoryContext } from './repository-context.js';

export const tasksHabitsLibraryMethods = {
  listAgentTasks(agentId: string): AgentTaskRow[] {
    return tasksHabitsLibrary.listAgentTasks(this, agentId);
  },

  recomputeActiveProgress(agentId: string): Record<string, unknown> | null {
    return tasksHabitsLibrary.recomputeActiveProgress(this, agentId);
  },

  getAgentProgressSnapshot(agentId: string) {
    return tasksHabitsLibrary.getAgentProgressSnapshot(this, agentId);
  },

  getTasksOverview(userId: string, role: UserRole, includeRuns = false) {
    return tasksHabitsLibrary.getTasksOverview(this, userId, role, includeRuns);
  },

  mutateAgentTask(agentId: string, payload: {
      op: string;
      id?: string;
      key?: string;
      title?: string;
      status?: string;
      notes?: string;
      done?: boolean;
      read?: boolean;
      pinned?: boolean;
    }) {
    return tasksHabitsLibrary.mutateAgentTask(this, agentId, payload);
  },

  recordSuggestionHabit(userId: string, agentId: string, text: string, action: 'send' | 'tap' | 'dismiss'): void {
    tasksHabitsLibrary.recordSuggestionHabit(this, userId, agentId, text, action);
  },

  listSuggestionHabits(userId: string, agentId?: string, limit = 100): SuggestionHabitRow[] {
    return tasksHabitsLibrary.listSuggestionHabits(this, userId, agentId, limit);
  },

  clearSuggestionHabits(userId: string): number {
    return tasksHabitsLibrary.clearSuggestionHabits(this, userId);
  },

  listLibraryPins(agentId: string): LibraryPinRow[] {
    return tasksHabitsLibrary.listLibraryPins(this, agentId);
  },

  setLibraryPin(params: {
    agentId: string;
    userId: string;
    targetKind: LibraryPinRow['targetKind'];
    targetId: string;
    pinned: boolean;
    title?: string;
    subtitle?: string;
    metadata?: Record<string, unknown>;
  }): { pinned: boolean; pin: LibraryPinRow | null; pins: LibraryPinRow[] } {
    return tasksHabitsLibrary.setLibraryPin(this, params);
  },

  deleteLibraryPin(pinId: string): LibraryPinRow | null {
    return tasksHabitsLibrary.deleteLibraryPin(this, pinId);
  },

  listLibraryDocs(agentId: string): LibraryDocRow[] {
    return tasksHabitsLibrary.listLibraryDocs(this, agentId);
  },

  getLibraryDoc(id: string): LibraryDocRow | null {
    return tasksHabitsLibrary.getLibraryDoc(this, id);
  },

  createLibraryDoc(params: {
    agentId: string;
    userId: string;
    title: string;
    content: string;
    format?: string;
  }): LibraryDocRow {
    return tasksHabitsLibrary.createLibraryDoc(this, params);
  },

  updateLibraryDoc(id: string, patch: { title?: string; content?: string; format?: string }): LibraryDocRow | null {
    return tasksHabitsLibrary.updateLibraryDoc(this, id, patch);
  },

  deleteLibraryDoc(id: string): boolean {
    return tasksHabitsLibrary.deleteLibraryDoc(this, id);
  },

  getJsonScope<T>(scope: string, fallback: T): T {
    return tasksHabitsLibrary.getJsonScope(this, scope, fallback);
  },
} satisfies ThisType<RepositoryContext>;
