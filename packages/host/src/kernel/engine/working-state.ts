import { createHash } from 'node:crypto';
import type { HostDatabase } from '../../storage/db.js';
import { isVerificationCommand } from './verification-gate.js';

export interface WorkingStateVerification {
  command: string;
  passed: boolean;
  summary: string;
  atMs: number;
}

export interface WorkingStateData {
  touchedFiles: string[];
  verifications: WorkingStateVerification[];
  keyDecisions: string[];
  activeConstraints: string[];
}

const MAX_TOUCHED_FILES = 40;
const MAX_VERIFICATIONS = 15;
const MAX_DECISIONS = 20;
const MAX_CONSTRAINTS = 20;

export function emptyWorkingState(): WorkingStateData {
  return {
    touchedFiles: [],
    verifications: [],
    keyDecisions: [],
    activeConstraints: [],
  };
}

interface StoredWorkingState extends WorkingStateData {
  updatedAtMs?: number;
  bySpeaker?: Record<string, WorkingStateData & { updatedAtMs?: number }>;
}

export class WorkingStateProjector {
  constructor(private readonly db: HostDatabase) {}

  private readRaw(agentId: string): StoredWorkingState | null {
    return this.db.getAgentWorkingState(agentId) as StoredWorkingState | null;
  }

  private normalize(raw?: Partial<WorkingStateData> | null): WorkingStateData {
    if (!raw) return emptyWorkingState();
    return {
      touchedFiles: Array.isArray(raw.touchedFiles) ? raw.touchedFiles.slice(-MAX_TOUCHED_FILES) : [],
      verifications: Array.isArray(raw.verifications) ? raw.verifications.slice(-MAX_VERIFICATIONS) : [],
      keyDecisions: Array.isArray(raw.keyDecisions) ? raw.keyDecisions.slice(-MAX_DECISIONS) : [],
      activeConstraints: Array.isArray(raw.activeConstraints) ? raw.activeConstraints.slice(-MAX_CONSTRAINTS) : [],
    };
  }

  private scopeSpeaker(agentId: string, speakerId?: string): string | undefined {
    return speakerId && speakerId !== agentId ? speakerId : undefined;
  }

  get(agentId: string, speakerId?: string): WorkingStateData {
    const raw = this.readRaw(agentId);
    if (!raw) return emptyWorkingState();
    const scopedId = this.scopeSpeaker(agentId, speakerId);
    if (scopedId) {
      const scoped = raw.bySpeaker && Object.hasOwn(raw.bySpeaker, scopedId)
        ? raw.bySpeaker[scopedId]
        : null;
      return this.normalize(scoped);
    }
    return this.normalize(raw);
  }

  private save(agentId: string, state: WorkingStateData, speakerId?: string): WorkingStateData {
    const trimmed: WorkingStateData = {
      touchedFiles: state.touchedFiles.slice(-MAX_TOUCHED_FILES),
      verifications: state.verifications.slice(-MAX_VERIFICATIONS),
      keyDecisions: state.keyDecisions.slice(-MAX_DECISIONS),
      activeConstraints: state.activeConstraints.slice(-MAX_CONSTRAINTS),
    };
    const existing = this.readRaw(agentId);
    const scopedId = this.scopeSpeaker(agentId, speakerId);
    if (scopedId) {
      const nextBySpeaker: Record<string, WorkingStateData & { updatedAtMs?: number }> = {
        ...(existing?.bySpeaker ?? {}),
        [scopedId]: { ...trimmed, updatedAtMs: Date.now() },
      };
      const payload: StoredWorkingState = {
        ...this.normalize(existing),
        bySpeaker: nextBySpeaker,
      };
      this.db.upsertAgentWorkingState(agentId, payload);
      return trimmed;
    }
    const payload: StoredWorkingState = existing?.bySpeaker
      ? { ...trimmed, bySpeaker: existing.bySpeaker }
      : trimmed;
    this.db.upsertAgentWorkingState(agentId, payload);
    return trimmed;
  }

  recordTouchedFile(agentId: string, filePath: string, speakerId?: string): void {
    const p = String(filePath ?? '').trim();
    if (!p) return;
    const state = this.get(agentId, speakerId);
    const filtered = state.touchedFiles.filter((f) => f !== p);
    filtered.push(p);
    state.touchedFiles = filtered;
    this.save(agentId, state, speakerId);
  }

  recordVerification(agentId: string, command: string, passed: boolean, summary = '', speakerId?: string): void {
    const cmd = String(command ?? '').trim().slice(0, 200);
    if (!cmd) return;
    const state = this.get(agentId, speakerId);
    state.verifications.push({
      command: cmd,
      passed,
      summary: String(summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 180),
      atMs: Date.now(),
    });
    this.save(agentId, state, speakerId);
  }

  recordDecision(agentId: string, decision: string, speakerId?: string): void {
    const d = String(decision ?? '').trim().slice(0, 240);
    if (!d) return;
    const state = this.get(agentId, speakerId);
    if (!state.keyDecisions.includes(d)) {
      state.keyDecisions.push(d);
      this.save(agentId, state, speakerId);
    }
  }

  recordConstraint(agentId: string, constraint: string, speakerId?: string): void {
    const c = String(constraint ?? '').trim().slice(0, 240);
    if (!c) return;
    const state = this.get(agentId, speakerId);
    if (!state.activeConstraints.includes(c)) {
      state.activeConstraints.push(c);
      this.save(agentId, state, speakerId);
    }
  }

  observeToolOutcome(
    agentId: string,
    toolName: string,
    args: Record<string, unknown>,
    isError: boolean,
    output?: unknown,
    speakerId?: string,
  ): void {
    if (toolName === 'box_write_file' || toolName === 'box_edit_file') {
      if (!isError && typeof args.path === 'string' && args.path.trim()) {
        this.recordTouchedFile(agentId, args.path, speakerId);
      }
      return;
    }
    if ((toolName === 'box_apply_patch' || toolName === 'box_apply_edits') && !isError && Array.isArray(args.edits)) {
      for (const edit of args.edits) {
        const p =
          edit && typeof edit === 'object' && typeof (edit as { path?: unknown }).path === 'string'
            ? (edit as { path: string }).path.trim()
            : '';
        if (p) this.recordTouchedFile(agentId, p, speakerId);
      }
      return;
    }
    if (toolName === 'box_exec' || toolName === 'await_shell') {
      const cmd = typeof args.command === 'string' ? args.command : '';
      if (cmd && isVerificationCommand(cmd)) {
        let summary = '';
        if (output && typeof output === 'object') {
          const rec = output as { exitCode?: number; stdout?: string; stderr?: string };
          summary =
            typeof rec.exitCode === 'number'
              ? `exit=${rec.exitCode}`
              : String(rec.stderr || rec.stdout || '').slice(0, 120);
        }
        this.recordVerification(agentId, cmd, !isError, summary, speakerId);
      }
    }
  }

  clear(agentId: string, speakerId?: string): void {
    const scopedId = this.scopeSpeaker(agentId, speakerId);
    if (scopedId) {
      const existing = this.readRaw(agentId);
      if (!existing?.bySpeaker || !Object.hasOwn(existing.bySpeaker, scopedId)) return;
      const nextBySpeaker = { ...existing.bySpeaker };
      delete nextBySpeaker[scopedId];
      const payload: StoredWorkingState = {
        ...this.normalize(existing),
        ...(Object.keys(nextBySpeaker).length > 0 ? { bySpeaker: nextBySpeaker } : {}),
      };
      this.db.upsertAgentWorkingState(agentId, payload);
      return;
    }
    this.db.upsertAgentWorkingState(agentId, emptyWorkingState());
  }

  computeProgressFingerprint(agentId: string): string {
    const state = this.get(agentId);
    const tasks = this.db
      .listAgentTasks(agentId)
      .map((t) => `${t.id}:${t.status}:${t.updatedAtMs}`)
      .sort();
    const teamTasks = this.db
      .listTeamTasks(agentId)
      .map((t) => `${t.id}:${t.status}:${t.version}`)
      .sort();
    const payload = JSON.stringify({
      files: state.touchedFiles,
      verifs: state.verifications.map((v) => `${v.command}:${v.passed}`),
      decisions: state.keyDecisions,
      tasks,
      teamTasks,
    });
    return createHash('sha256').update(payload).digest('hex').slice(0, 20);
  }

  formatForPrompt(
    agentId: string,
    opts?: { maxAgeMs?: number; force?: boolean; now?: number; speakerId?: string },
  ): string {
    const rawRow = this.readRaw(agentId);
    if (!rawRow) return '';
    const scopedId = this.scopeSpeaker(agentId, opts?.speakerId);
    const scopedRow = scopedId
      ? (rawRow.bySpeaker && Object.hasOwn(rawRow.bySpeaker, scopedId) ? rawRow.bySpeaker[scopedId] : null)
      : rawRow;
    if (!scopedRow) return '';
    if (
      !opts?.force &&
      typeof opts?.maxAgeMs === 'number' &&
      opts.maxAgeMs > 0 &&
      Array.isArray(scopedRow.verifications)
    ) {
      const updatedAtMs =
        scopedRow.updatedAtMs ??
        scopedRow.verifications.reduce((max, v) => Math.max(max, v.atMs || 0), 0);
      if (updatedAtMs > 0 && (opts.now ?? Date.now()) - updatedAtMs > opts.maxAgeMs) {
        return '';
      }
    }
    const state = this.normalize(scopedRow);
    const hasAny =
      state.touchedFiles.length > 0 ||
      state.verifications.length > 0 ||
      state.keyDecisions.length > 0 ||
      state.activeConstraints.length > 0;
    if (!hasAny) return '';

    const lines = ['<working-state>'];
    if (state.activeConstraints.length > 0) {
      lines.push('Active constraints:');
      for (const c of state.activeConstraints.slice(-10)) lines.push(`- ${c}`);
    }
    if (state.touchedFiles.length > 0) {
      lines.push(`Touched files (${state.touchedFiles.length}): ${state.touchedFiles.slice(-20).join(', ')}`);
    }
    if (state.verifications.length > 0) {
      lines.push('Recent verifications:');
      for (const v of state.verifications.slice(-8)) {
        lines.push(`- [${v.passed ? 'PASS' : 'FAIL'}] \`${v.command}\`${v.summary ? ` (${v.summary})` : ''}`);
      }
    }
    if (state.keyDecisions.length > 0) {
      lines.push('Key decisions:');
      for (const d of state.keyDecisions.slice(-10)) lines.push(`- ${d}`);
    }
    lines.push('</working-state>');
    return lines.join('\n');
  }
}
