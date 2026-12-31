import type { HostDatabase } from '../../storage/db.js';

export type PlanStatus = 'inactive' | 'planning' | 'awaiting_approval' | 'approved' | 'rejected';

export interface AgentPlanRecord {
  agentId: string;
  status: PlanStatus;
  title: string;
  content: string;
  feedback: string;
  version: number;
  updatedAtMs: number;
}

export const PLAN_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'box_write_file',
  'box_edit_file',
  'box_apply_patch',
  'box_apply_edits',
  'box_mkdir',
  'box_exec',
  'await_shell',
  'CreateAgent',
  'UpdateAgent',
  'DeleteNote',
  'DeleteAgent',
  'UpdateSkill',
  'DeleteSkill',
  'CreateRoutine',
  'UpdateRoutine',
  'DeleteRoutine',
  'canvas_create',
  'canvas_update',
  'canvas_delete',
  'DispatchWorkerTask',
  'computer_act',
  'computer_driver',
  'oasis_act',
]);

export class PlanModeManager {
  constructor(private readonly db: HostDatabase) {}

  get(agentId: string): AgentPlanRecord {
    const row = this.db.getAgentPlan(agentId);
    if (!row) {
      return {
        agentId,
        status: 'inactive',
        title: '',
        content: '',
        feedback: '',
        version: 0,
        updatedAtMs: 0,
      };
    }
    return row;
  }

  enter(agentId: string, params: { title?: string; content?: string } = {}): AgentPlanRecord {
    const cur = this.get(agentId);
    return this.db.upsertAgentPlan({
      agentId,
      status: 'planning',
      title: params.title ?? cur.title ?? '',
      content: params.content ?? cur.content ?? '',
      feedback: '',
      version: cur.version + 1,
      updatedAtMs: Date.now(),
    });
  }

  update(agentId: string, params: { title?: string; content?: string }): AgentPlanRecord {
    const cur = this.get(agentId);
    const status: PlanStatus = cur.status === 'inactive' ? 'planning' : cur.status;
    return this.db.upsertAgentPlan({
      agentId,
      status,
      title: params.title ?? cur.title,
      content: params.content ?? cur.content,
      feedback: cur.feedback,
      version: cur.version + 1,
      updatedAtMs: Date.now(),
    });
  }

  submit(agentId: string, params: { title?: string; content?: string } = {}): AgentPlanRecord {
    const cur = this.get(agentId);
    return this.db.upsertAgentPlan({
      agentId,
      status: 'awaiting_approval',
      title: params.title ?? cur.title,
      content: params.content ?? cur.content,
      feedback: '',
      version: cur.version + 1,
      updatedAtMs: Date.now(),
    });
  }

  approve(agentId: string, feedback = ''): AgentPlanRecord {
    const cur = this.get(agentId);
    return this.db.upsertAgentPlan({
      agentId,
      status: 'approved',
      title: cur.title,
      content: cur.content,
      feedback,
      version: cur.version + 1,
      updatedAtMs: Date.now(),
    });
  }

  reject(agentId: string, feedback = ''): AgentPlanRecord {
    const cur = this.get(agentId);
    return this.db.upsertAgentPlan({
      agentId,
      status: 'rejected',
      title: cur.title,
      content: cur.content,
      feedback,
      version: cur.version + 1,
      updatedAtMs: Date.now(),
    });
  }

  exit(agentId: string): AgentPlanRecord {
    const cur = this.get(agentId);
    return this.db.upsertAgentPlan({
      agentId,
      status: 'inactive',
      title: cur.title,
      content: cur.content,
      feedback: '',
      version: cur.version + 1,
      updatedAtMs: Date.now(),
    });
  }

  isWriteGated(agentId: string): boolean {
    const status = this.get(agentId).status;
    return status === 'planning' || status === 'awaiting_approval' || status === 'rejected';
  }

  isToolBlockedByPlanMode(agentId: string, toolName: string, args?: Record<string, unknown>): boolean {
    if (!this.isWriteGated(agentId)) return false;
    if (PLAN_MUTATING_TOOLS.has(toolName)) return true;
    if (toolName === 'box_gui_action') {
      const action = String(args?.action ?? '');
      const readOnly = !Array.isArray(args?.actions) && ['screen', 'windows', 'active_window', 'ui_tree'].includes(action);
      return !readOnly;
    }
    if (toolName === 'computer_window') {
      const action = String(args?.action ?? 'list').toLowerCase();
      return !['list', 'get', 'active', 'info'].includes(action);
    }
    return false;
  }

  formatRuntimeSection(agentId: string): string {
    const plan = this.get(agentId);
    if (plan.status === 'inactive') return '';
    const lines = [`## Active Plan Mode (${plan.status}, v${plan.version})`];
    if (plan.title) lines.push(`- Title: ${plan.title}`);
    if (this.isWriteGated(agentId)) {
      lines.push(
        '- READ-ONLY GUARD ACTIVE: Do NOT edit files, run shell commands, or mutate state. Explore and refine the plan, then call `ManagePlan({ action: "submit", title, content })` for user review.',
      );
    } else if (plan.status === 'approved') {
      lines.push('- Plan approved: proceed with implementation following the agreed plan.');
    }
    if (plan.feedback) lines.push(`- Review feedback: ${plan.feedback}`);
    if (plan.content) {
      const body = plan.content.length > 2000 ? `${plan.content.slice(0, 2000)}…` : plan.content;
      lines.push(`\n${body}`);
    }
    return lines.join('\n');
  }
}
