import { createHmac, randomBytes } from 'node:crypto';
import type { BoxManager } from '../box/client.js';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';

/**
 * Cleanroom Teach-by-Demonstration Recording Service.
 *
 * Captures user mouse/keyboard/navigation actions on a running Cloud Box
 * behind an HMAC-SHA256-verified event queue and synthesizes a reusable
 * `learn-from-demonstration` skill draft when recording stops.
 */

export interface TeachActionEvent {
  seq: number;
  kind: 'click' | 'double_click' | 'type' | 'key' | 'scroll' | 'navigate' | 'note';
  timestampMs: number;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  url?: string;
  selector?: string;
  label?: string;
  screenshotRef?: string;
  signature: string;
}

export interface TeachRecordingSession {
  id: string;
  agentId: string;
  userId: string;
  title: string;
  status: 'recording' | 'stopped';
  startedAtMs: number;
  stoppedAtMs: number | null;
  events: TeachActionEvent[];
  generatedSkillId?: string;
  generatedSkillContent?: string;
  secretKey: string;
}

export class TeachRecordingService {
  private readonly sessions = new Map<string, TeachRecordingSession>();

  constructor(
    private readonly db: HostDatabase,
    private readonly bus: EventBus,
    private readonly boxManager: BoxManager,
  ) {}

  private signEvent(secretKey: string, payload: Omit<TeachActionEvent, 'signature'>): string {
    return createHmac('sha256', secretKey).update(JSON.stringify(payload)).digest('hex');
  }

  startRecording(agentId: string, userId: string, opts: { title?: string } = {}): Record<string, unknown> {
    const existing = this.sessions.get(agentId);
    if (existing && existing.status === 'recording') {
      return this.toPublicStatus(existing);
    }
    const secretKey = randomBytes(24).toString('hex');
    const session: TeachRecordingSession = {
      id: `teach-${uuid().slice(0, 12)}`,
      agentId,
      userId,
      title: opts.title?.trim() || 'Recorded Workflow',
      status: 'recording',
      startedAtMs: Date.now(),
      stoppedAtMs: null,
      events: [],
      secretKey,
    };
    this.sessions.set(agentId, session);
    this.boxManager.setScreenSeat(agentId, 'user');
    this.bus.publish('forever-box', { agentId, teachRecording: this.toPublicStatus(session) }, { ownerUserId: userId, agentId });
    return this.toPublicStatus(session);
  }

  recordEvent(
    agentId: string,
    input: {
      kind: TeachActionEvent['kind'];
      x?: number;
      y?: number;
      text?: string;
      key?: string;
      url?: string;
      selector?: string;
      label?: string;
      screenshotRef?: string;
    },
  ): TeachActionEvent {
    const session = this.sessions.get(agentId);
    if (!session || session.status !== 'recording') {
      throw new Error(`no active teach recording for agent ${agentId}`);
    }
    const base: Omit<TeachActionEvent, 'signature'> = {
      seq: session.events.length + 1,
      kind: input.kind,
      timestampMs: Date.now(),
      ...(typeof input.x === 'number' ? { x: input.x } : {}),
      ...(typeof input.y === 'number' ? { y: input.y } : {}),
      ...(typeof input.text === 'string' ? { text: input.text.slice(0, 500) } : {}),
      ...(typeof input.key === 'string' ? { key: input.key.slice(0, 64) } : {}),
      ...(typeof input.url === 'string' ? { url: input.url.slice(0, 512) } : {}),
      ...(typeof input.selector === 'string' ? { selector: input.selector.slice(0, 200) } : {}),
      ...(typeof input.label === 'string' ? { label: input.label.slice(0, 200) } : {}),
      ...(typeof input.screenshotRef === 'string' ? { screenshotRef: input.screenshotRef.slice(0, 256) } : {}),
    };
    const signed: TeachActionEvent = {
      ...base,
      signature: this.signEvent(session.secretKey, base),
    };
    session.events.push(signed);
    return signed;
  }

  verifyEventSignature(agentId: string, ev: TeachActionEvent): boolean {
    const session = this.sessions.get(agentId);
    if (!session) return false;
    const { signature, ...rest } = ev;
    return this.signEvent(session.secretKey, rest) === signature;
  }

  stopRecording(agentId: string, userId: string, opts: { saveSkill?: boolean } = {}): Record<string, unknown> {
    const session = this.sessions.get(agentId);
    if (!session) {
      return {
        agentId,
        status: 'idle',
        eventsCount: 0,
        events: [],
      };
    }
    if (session.status === 'recording') {
      session.status = 'stopped';
      session.stoppedAtMs = Date.now();
      this.boxManager.setScreenSeat(agentId, 'agent');

      const lines = [
        `# ${session.title}`,
        '',
        '<!-- learn-from-demonstration -->',
        `Recorded ${session.events.length} demonstration step(s).`,
        '',
        '## Steps',
      ];
      for (const ev of session.events) {
        if (ev.kind === 'click' || ev.kind === 'double_click') {
          lines.push(`${ev.seq}. ${ev.kind} at (${ev.x ?? 0}, ${ev.y ?? 0})${ev.label ? ` on "${ev.label}"` : ''}`);
        } else if (ev.kind === 'type') {
          lines.push(`${ev.seq}. type "${(ev.text ?? '').replace(/"/g, '\\"')}"`);
        } else if (ev.kind === 'key') {
          lines.push(`${ev.seq}. press key \`${ev.key ?? 'Enter'}\``);
        } else if (ev.kind === 'navigate') {
          lines.push(`${ev.seq}. navigate to ${ev.url ?? ''}`);
        } else if (ev.kind === 'scroll') {
          lines.push(`${ev.seq}. scroll at (${ev.x ?? 0}, ${ev.y ?? 0})`);
        } else {
          lines.push(`${ev.seq}. ${ev.label || ev.text || 'step'}`);
        }
      }
      const skillContent = lines.join('\n');
      session.generatedSkillContent = skillContent;

      if (opts.saveSkill !== false && session.events.length > 0) {
        const skillId = `sk-${uuid().slice(0, 10)}`;
        const now = Date.now();
        this.db.db
          .prepare(
            `INSERT INTO skills (id, agent_id, name, description, content, author_type, published_by_user_id, published, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, 'teach', ?, 0, ?, ?)`,
          )
          .run(skillId, agentId, session.title, 'Learned from screen demonstration', skillContent, userId, now, now);
        session.generatedSkillId = skillId;
      }

      this.bus.publish('forever-box', { agentId, teachRecording: this.toPublicStatus(session) }, { ownerUserId: userId, agentId });
    }
    return this.toPublicStatus(session);
  }

  /**
   * Uses an LLM synthesizer callback to turn raw recorded coordinates/events into a
   * robust, semantic, parameterized SKILL.md procedure and updates the stored skill.
   * Falls back cleanly to the deterministic draft if the LLM call fails or returns empty.
   */
  async synthesizeSkillWithLlm(
    agentId: string,
    userId: string,
    llmFn: (prompt: string) => Promise<string>,
  ): Promise<{ ok: boolean; skillId?: string; content: string; refined: boolean }> {
    const session = this.sessions.get(agentId);
    if (!session || session.events.length === 0) {
      return { ok: false, content: '', refined: false };
    }
    const fallback = session.generatedSkillContent ?? '';
    const eventDump = session.events
      .map((ev) =>
        `${ev.seq}. ${ev.kind} ${JSON.stringify({
          ...(ev.label ? { label: ev.label } : {}),
          ...(ev.selector ? { selector: ev.selector } : {}),
          ...(ev.url ? { url: ev.url } : {}),
          ...(ev.text ? { text: ev.text } : {}),
          ...(ev.key ? { key: ev.key } : {}),
          ...(ev.x !== undefined ? { x: ev.x, y: ev.y } : {}),
          ...(ev.screenshotRef ? { screenshot: ev.screenshotRef } : {}),
        })}`,
      )
      .join('\n');

    const prompt = [
      `Convert this recorded UI demonstration ("${session.title}") into a clean, reusable, semantic SKILL.md procedure.`,
      'Rules:',
      '- Prefer semantic targets (labels, selectors, URLs, roles) over fragile pixel coordinates.',
      '- Parameterize user-specific inputs (e.g. `<query>`, `<email>`, `<url>`).',
      '- Add brief verification checkpoints and failure handling.',
      '- Output ONLY clean Markdown (no surrounding code fences).',
      '',
      'Recorded events:',
      eventDump,
    ].join('\n');

    let refinedContent = '';
    try {
      refinedContent = (await llmFn(prompt)).trim();
    } catch {
      refinedContent = '';
    }
    if (refinedContent.length < 20) {
      return { ok: true, skillId: session.generatedSkillId, content: fallback, refined: false };
    }

    session.generatedSkillContent = refinedContent;
    if (session.generatedSkillId) {
      this.db.db
        .prepare('UPDATE skills SET content = ?, description = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?')
        .run(refinedContent, 'Learned from screen demonstration (semantic)', Date.now(), session.generatedSkillId, agentId);
    } else {
      const skillId = `sk-${uuid().slice(0, 10)}`;
      const now = Date.now();
      this.db.db
        .prepare(
          `INSERT INTO skills (id, agent_id, name, description, content, author_type, published_by_user_id, published, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, 'teach', ?, 0, ?, ?)`,
        )
        .run(skillId, agentId, session.title, 'Learned from screen demonstration (semantic)', refinedContent, userId, now, now);
      session.generatedSkillId = skillId;
    }
    return { ok: true, skillId: session.generatedSkillId, content: refinedContent, refined: true };
  }

  getStatus(agentId: string): Record<string, unknown> {
    const session = this.sessions.get(agentId);
    if (!session) {
      return {
        agentId,
        status: 'idle',
        eventsCount: 0,
        events: [],
      };
    }
    return this.toPublicStatus(session);
  }

  private toPublicStatus(s: TeachRecordingSession): Record<string, unknown> {
    return {
      id: s.id,
      agentId: s.agentId,
      title: s.title,
      status: s.status,
      startedAtMs: s.startedAtMs,
      stoppedAtMs: s.stoppedAtMs,
      eventsCount: s.events.length,
      events: s.events.map(({ signature: _sig, ...rest }) => rest),
      ...(s.generatedSkillId ? { generatedSkillId: s.generatedSkillId } : {}),
      ...(s.generatedSkillContent ? { generatedSkillContent: s.generatedSkillContent } : {}),
    };
  }
}
