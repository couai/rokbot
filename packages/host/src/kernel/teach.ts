import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BoxManager } from '../box/client.js';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';

/**
 * Cleanroom Teach-by-Demonstration Recording Service.
 *
 * Supports both:
 * 1. Legacy discrete Cloud Box events (`recordEvent`) signed with HMAC-SHA256.
 * 2. Full multimodal screen demonstration recording (`recordFrame` with live mouse
 *    cursor/AX element metadata + user drawing annotations, `recordNarration` with
 *    timestamped voice/text notes), synthesized into a parameterized semantic
 *    `SKILL.md` draft with automatic ephemeral temp-file cleanup.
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

export interface TeachCursorElementMeta {
  role?: string;
  roleDescription?: string;
  label?: string;
  value?: string;
  url?: string;
}

export interface TeachCursorMeta {
  x: number;
  y: number;
  nx?: number;
  ny?: number;
  displayWidth?: number;
  displayHeight?: number;
  appName?: string;
  windowTitle?: string;
  element?: TeachCursorElementMeta;
}

export interface TeachAnnotationStroke {
  tool: 'pen' | 'arrow' | 'rect';
  color?: string;
  label?: string;
  points: Array<{ x: number; y: number }>;
}

export type TeachFrameTrigger =
  | 'start'
  | 'periodic'
  | 'window'
  | 'click'
  | 'annotation'
  | 'pick'
  | 'manual';

export interface TeachKeyframeRecord {
  seq: number;
  id: string;
  capturedAtMs: number;
  elapsedLabel: string;
  mimeType: string;
  filePath: string;
  sizeBytes: number;
  trigger: TeachFrameTrigger;
  note?: string;
  cursor?: TeachCursorMeta;
  annotations?: TeachAnnotationStroke[];
  caption?: string;
  priority: boolean;
}

export interface TeachNarrationSegment {
  seq: number;
  timestampMs: number;
  elapsedLabel: string;
  text: string;
}

export interface TeachSynthesisInput {
  title: string;
  frames: Array<{ mimeType: string; base64: string; label: string }>;
  prompt: string;
}

export interface TeachSynthesisOutput {
  title?: string;
  description?: string;
  content: string;
}

export interface TeachRecordingSession {
  id: string;
  agentId: string;
  userId: string;
  title: string;
  status: 'recording' | 'stopped' | 'draft' | 'saved';
  startedAtMs: number;
  stoppedAtMs: number | null;
  events: TeachActionEvent[];
  frames: TeachKeyframeRecord[];
  narrations: TeachNarrationSegment[];
  archiveDir: string;
  archiveBytes: number;
  draftTitle?: string;
  draftDescription?: string;
  generatedSkillId?: string;
  generatedSkillContent?: string;
  secretKey: string;
}

const MAX_TEACH_FRAMES = 80;
const MAX_TEACH_ARCHIVE_BYTES = 40 * 1024 * 1024;
const MAX_FRAME_BASE64_LEN = 2_500_000;
const PRIORITY_TRIGGERS = new Set<TeachFrameTrigger>([
  'start',
  'click',
  'annotation',
  'pick',
  'manual',
]);

export function formatTeachElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function stripDataUrlPrefix(raw: string): { mimeType?: string; base64: string } {
  const trimmed = raw.trim();
  const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (match) {
    const rawMime = match[1]!.toLowerCase();
    return {
      mimeType: rawMime === 'image/jpg' ? 'image/jpeg' : rawMime,
      base64: match[2]!.replace(/\s+/g, ''),
    };
  }
  return { base64: trimmed.replace(/\s+/g, '') };
}

function mimeToExt(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  return 'jpg';
}

function sanitizeCursorMeta(raw?: TeachCursorMeta): TeachCursorMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  if (typeof raw.x !== 'number' || !Number.isFinite(raw.x)) return undefined;
  if (typeof raw.y !== 'number' || !Number.isFinite(raw.y)) return undefined;
  const out: TeachCursorMeta = {
    x: Math.round(raw.x),
    y: Math.round(raw.y),
  };
  if (typeof raw.nx === 'number' && Number.isFinite(raw.nx)) {
    out.nx = Math.max(0, Math.min(999, Math.round(raw.nx)));
  }
  if (typeof raw.ny === 'number' && Number.isFinite(raw.ny)) {
    out.ny = Math.max(0, Math.min(999, Math.round(raw.ny)));
  }
  if (typeof raw.displayWidth === 'number' && Number.isFinite(raw.displayWidth) && raw.displayWidth > 0) {
    out.displayWidth = Math.round(raw.displayWidth);
  }
  if (typeof raw.displayHeight === 'number' && Number.isFinite(raw.displayHeight) && raw.displayHeight > 0) {
    out.displayHeight = Math.round(raw.displayHeight);
  }
  if (typeof raw.appName === 'string' && raw.appName.trim()) {
    out.appName = raw.appName.trim().slice(0, 120);
  }
  if (typeof raw.windowTitle === 'string' && raw.windowTitle.trim()) {
    out.windowTitle = raw.windowTitle.trim().slice(0, 200);
  }
  if (raw.element && typeof raw.element === 'object') {
    const el: TeachCursorElementMeta = {};
    if (typeof raw.element.role === 'string' && raw.element.role.trim()) {
      el.role = raw.element.role.trim().slice(0, 80);
    }
    if (typeof raw.element.roleDescription === 'string' && raw.element.roleDescription.trim()) {
      el.roleDescription = raw.element.roleDescription.trim().slice(0, 120);
    }
    if (typeof raw.element.label === 'string' && raw.element.label.trim()) {
      el.label = raw.element.label.trim().slice(0, 200);
    }
    if (typeof raw.element.value === 'string' && raw.element.value.trim()) {
      el.value = raw.element.value.trim().slice(0, 300);
    }
    if (typeof raw.element.url === 'string' && raw.element.url.trim()) {
      el.url = raw.element.url.trim().slice(0, 400);
    }
    if (Object.keys(el).length > 0) {
      out.element = el;
    }
  }
  return out;
}

function sanitizeAnnotations(raw?: TeachAnnotationStroke[]): TeachAnnotationStroke[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const cleaned: TeachAnnotationStroke[] = [];
  for (const stroke of raw.slice(0, 64)) {
    if (!stroke || typeof stroke !== 'object') continue;
    const tool = stroke.tool === 'arrow' || stroke.tool === 'rect' ? stroke.tool : 'pen';
    const points = Array.isArray(stroke.points)
      ? stroke.points
          .filter(
            (pt): pt is { x: number; y: number } =>
              Boolean(pt && typeof pt.x === 'number' && Number.isFinite(pt.x) && typeof pt.y === 'number' && Number.isFinite(pt.y)),
          )
          .slice(0, 250)
          .map((pt) => ({
            x: Math.round(pt.x * 1000) / 1000,
            y: Math.round(pt.y * 1000) / 1000,
          }))
      : [];
    if (points.length === 0) continue;
    cleaned.push({
      tool,
      ...(typeof stroke.color === 'string' && stroke.color.trim() ? { color: stroke.color.trim().slice(0, 24) } : {}),
      ...(typeof stroke.label === 'string' && stroke.label.trim() ? { label: stroke.label.trim().slice(0, 120) } : {}),
      points,
    });
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function formatCursorSummary(cursor?: TeachCursorMeta): string {
  if (!cursor) return '';
  const parts: string[] = [];
  if (cursor.nx !== undefined && cursor.ny !== undefined) {
    parts.push(`cursor=(${cursor.x},${cursor.y} norm:${cursor.nx},${cursor.ny})`);
  } else {
    parts.push(`cursor=(${cursor.x},${cursor.y})`);
  }
  if (cursor.appName) parts.push(`app="${cursor.appName}"`);
  if (cursor.windowTitle) parts.push(`win="${cursor.windowTitle}"`);
  if (cursor.element) {
    const elParts = [
      cursor.element.role,
      cursor.element.label ? `"${cursor.element.label}"` : undefined,
      cursor.element.url ? `url=${cursor.element.url}` : undefined,
    ].filter(Boolean);
    if (elParts.length > 0) parts.push(`element=[${elParts.join(' ')}]`);
  }
  return parts.join(' ');
}

function formatAnnotationsSummary(annotations?: TeachAnnotationStroke[], caption?: string): string {
  const parts: string[] = [];
  if (annotations && annotations.length > 0) {
    const counts = { pen: 0, arrow: 0, rect: 0 };
    for (const s of annotations) counts[s.tool] += 1;
    const items = Object.entries(counts)
      .filter(([, c]) => c > 0)
      .map(([k, c]) => `${c} ${k}`);
    if (items.length > 0) parts.push(`drawings=[${items.join(', ')}]`);
  }
  if (caption?.trim()) {
    parts.push(`user_note="${caption.trim()}"`);
  }
  return parts.join(' ');
}

export function selectFramesForSynthesis(
  frames: readonly TeachKeyframeRecord[],
  maxFrames = 16,
): TeachKeyframeRecord[] {
  const cap = Math.max(1, maxFrames);
  if (frames.length <= cap) return frames.slice().sort((a, b) => a.seq - b.seq);

  const priority = frames.filter((f) => f.priority);
  const nonPriority = frames.filter((f) => !f.priority);

  const chosen: TeachKeyframeRecord[] = [];
  if (priority.length >= cap) {
    // Preserve first, last, and evenly spread priority frames
    const stride = (priority.length - 1) / Math.max(1, cap - 1);
    const seen = new Set<number>();
    for (let i = 0; i < cap; i++) {
      const idx = Math.round(i * stride);
      if (!seen.has(idx) && priority[idx]) {
        seen.add(idx);
        chosen.push(priority[idx]!);
      }
    }
    return chosen.sort((a, b) => a.seq - b.seq);
  }

  chosen.push(...priority);
  const remaining = cap - chosen.length;
  if (remaining > 0 && nonPriority.length > 0) {
    if (nonPriority.length <= remaining) {
      chosen.push(...nonPriority);
    } else if (remaining === 1) {
      chosen.push(nonPriority[nonPriority.length - 1]!);
    } else {
      const stride = (nonPriority.length - 1) / (remaining - 1);
      const seen = new Set<number>();
      for (let i = 0; i < remaining; i++) {
        const idx = Math.round(i * stride);
        if (!seen.has(idx) && nonPriority[idx]) {
          seen.add(idx);
          chosen.push(nonPriority[idx]!);
        }
      }
    }
  }
  return chosen.sort((a, b) => a.seq - b.seq);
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

  private cleanupSessionArchive(session: TeachRecordingSession): void {
    try {
      fs.rmSync(session.archiveDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
    session.archiveBytes = 0;
  }

  private buildDeterministicMarkdown(session: TeachRecordingSession): string {
    const lines = [
      `# ${session.title}`,
      '',
      '<!-- learn-from-demonstration -->',
      `Recorded ${session.events.length} action event(s), ${session.frames.length} keyframe(s), and ${session.narrations.length} narration note(s).`,
    ];

    if (session.narrations.length > 0) {
      lines.push('', '## Narration');
      for (const n of session.narrations) {
        lines.push(`- [${n.elapsedLabel}] ${n.text}`);
      }
    }

    lines.push('', '## Steps');
    let stepNum = 0;
    for (const ev of session.events) {
      stepNum += 1;
      if (ev.kind === 'click' || ev.kind === 'double_click') {
        lines.push(`${stepNum}. ${ev.kind} at (${ev.x ?? 0}, ${ev.y ?? 0})${ev.label ? ` on "${ev.label}"` : ''}`);
      } else if (ev.kind === 'type') {
        lines.push(`${stepNum}. type "${(ev.text ?? '').replace(/"/g, '\\"')}"`);
      } else if (ev.kind === 'key') {
        lines.push(`${stepNum}. press key \`${ev.key ?? 'Enter'}\``);
      } else if (ev.kind === 'navigate') {
        lines.push(`${stepNum}. navigate to ${ev.url ?? ''}`);
      } else if (ev.kind === 'scroll') {
        lines.push(`${stepNum}. scroll at (${ev.x ?? 0}, ${ev.y ?? 0})`);
      } else {
        lines.push(`${stepNum}. ${ev.label || ev.text || 'step'}`);
      }
    }

    for (const f of session.frames) {
      stepNum += 1;
      const metaParts = [
        `[${f.elapsedLabel}]`,
        `trigger=${f.trigger}`,
        formatCursorSummary(f.cursor),
        formatAnnotationsSummary(f.annotations, f.caption),
      ].filter(Boolean);
      lines.push(`${stepNum}. Screen snapshot ${metaParts.join(' ')}`);
    }

    if (stepNum === 0) {
      lines.push('1. (No demonstration steps captured)');
    }
    return lines.join('\n');
  }

  private onDraftSkillCreated?: (info: { skillId: string; agentId: string; userId: string }) => void;

  setDraftSkillCreatedHandler(handler: (info: { skillId: string; agentId: string; userId: string }) => void): void {
    this.onDraftSkillCreated = handler;
  }

  private persistSkillRow(
    agentId: string,
    userId: string,
    title: string,
    description: string,
    content: string,
    existingId?: string,
    opts?: { status?: 'active' | 'draft'; evalJson?: string | null },
  ): string {
    const now = Date.now();
    if (existingId) {
      const updated = this.db.db
        .prepare(
          'UPDATE skills SET name = ?, description = ?, content = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?',
        )
        .run(title, description, content, now, existingId, agentId);
      if (updated.changes > 0) return existingId;
    }
    const skillId = `sk-${uuid().slice(0, 10)}`;
    const status = opts?.status ?? 'draft';
    const evalJson =
      opts?.evalJson !== undefined
        ? opts.evalJson
        : status === 'draft'
          ? JSON.stringify({
              status: 'pending',
              ran: 0,
              baselineToolCalls: 0,
              candidateToolCalls: 0,
              toolCallsDelta: 0,
              newTools: [],
              removedTools: [],
              flagged: [],
              updatedAtMs: now,
            })
          : null;
    this.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, author_type, published_by_user_id, published, status, eval_json, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 'teach', ?, 0, ?, ?, ?, ?)`,
      )
      .run(skillId, agentId, title, description, content, userId, status, evalJson, now, now);
    if (status === 'draft') {
      try {
        this.onDraftSkillCreated?.({ skillId, agentId, userId });
      } catch {
        // non-fatal background eval trigger
      }
    }
    return skillId;
  }

  startRecording(agentId: string, userId: string, opts: { title?: string } = {}): Record<string, unknown> {
    const existing = this.sessions.get(agentId);
    if (existing && existing.status === 'recording') {
      return this.toPublicStatus(existing);
    }
    if (existing) {
      this.cleanupSessionArchive(existing);
    }
    const id = `teach-${uuid().slice(0, 12)}`;
    const secretKey = randomBytes(24).toString('hex');
    const archiveDir = path.join(os.tmpdir(), 'rokbot-teach-sessions', id);
    const session: TeachRecordingSession = {
      id,
      agentId,
      userId,
      title: opts.title?.trim() || 'Recorded Workflow',
      status: 'recording',
      startedAtMs: Date.now(),
      stoppedAtMs: null,
      events: [],
      frames: [],
      narrations: [],
      archiveDir,
      archiveBytes: 0,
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

  recordFrame(
    agentId: string,
    input: {
      imageBase64: string;
      mimeType?: string;
      trigger?: TeachFrameTrigger;
      note?: string;
      cursor?: TeachCursorMeta;
      annotations?: TeachAnnotationStroke[];
      caption?: string;
      capturedAtMs?: number;
    },
  ): {
    ok: true;
    frame: {
      seq: number;
      id: string;
      elapsedLabel: string;
      trigger: TeachFrameTrigger;
      priority: boolean;
      hasAnnotations: boolean;
    };
    framesCount: number;
    annotationsCount: number;
  } {
    const session = this.sessions.get(agentId);
    if (!session || session.status !== 'recording') {
      throw new Error(`no active teach recording for agent ${agentId}`);
    }
    const stripped = stripDataUrlPrefix(input.imageBase64);
    if (!stripped.base64) {
      throw new Error('empty teach frame image');
    }
    if (stripped.base64.length > MAX_FRAME_BASE64_LEN) {
      throw new Error('teach frame image exceeds size limit');
    }
    const mimeType = stripped.mimeType || input.mimeType || 'image/jpeg';
    const buf = Buffer.from(stripped.base64, 'base64');
    if (buf.length === 0) {
      throw new Error('invalid base64 teach frame image');
    }

    const trigger: TeachFrameTrigger =
      input.trigger &&
      ['start', 'periodic', 'window', 'click', 'annotation', 'pick', 'manual'].includes(input.trigger)
        ? input.trigger
        : 'periodic';
    const priority = PRIORITY_TRIGGERS.has(trigger);
    const seq = session.frames.length > 0 ? session.frames[session.frames.length - 1]!.seq + 1 : 1;
    const id = `tf-${seq}-${uuid().slice(0, 6)}`;
    const capturedAtMs =
      typeof input.capturedAtMs === 'number' && Number.isFinite(input.capturedAtMs)
        ? input.capturedAtMs
        : Date.now();
    const elapsedLabel = formatTeachElapsed(capturedAtMs - session.startedAtMs);

    fs.mkdirSync(session.archiveDir, { recursive: true });
    const filePath = path.join(session.archiveDir, `${id}.${mimeToExt(mimeType)}`);
    fs.writeFileSync(filePath, buf);

    const record: TeachKeyframeRecord = {
      seq,
      id,
      capturedAtMs,
      elapsedLabel,
      mimeType,
      filePath,
      sizeBytes: buf.length,
      trigger,
      ...(typeof input.note === 'string' && input.note.trim() ? { note: input.note.trim().slice(0, 1200) } : {}),
      ...(sanitizeCursorMeta(input.cursor) ? { cursor: sanitizeCursorMeta(input.cursor) } : {}),
      ...(sanitizeAnnotations(input.annotations) ? { annotations: sanitizeAnnotations(input.annotations) } : {}),
      ...(typeof input.caption === 'string' && input.caption.trim() ? { caption: input.caption.trim().slice(0, 400) } : {}),
      priority,
    };
    session.frames.push(record);
    session.archiveBytes += buf.length;

    // Evict non-priority frames first (FIFO) when over frame or byte budget
    while (session.frames.length > MAX_TEACH_FRAMES || session.archiveBytes > MAX_TEACH_ARCHIVE_BYTES) {
      let evictIdx = session.frames.findIndex((f) => !f.priority && f.id !== record.id);
      if (evictIdx < 0) {
        evictIdx = session.frames.findIndex((f) => f.id !== record.id);
      }
      if (evictIdx < 0) break;
      const [evicted] = session.frames.splice(evictIdx, 1);
      if (evicted) {
        session.archiveBytes = Math.max(0, session.archiveBytes - evicted.sizeBytes);
        try {
          fs.rmSync(evicted.filePath, { force: true });
        } catch {
          // ignore
        }
      }
    }

    const pub = this.toPublicStatus(session);
    this.bus.publish('forever-box', { agentId, teachRecording: pub }, { ownerUserId: session.userId, agentId });
    return {
      ok: true,
      frame: {
        seq: record.seq,
        id: record.id,
        elapsedLabel: record.elapsedLabel,
        trigger: record.trigger,
        priority: record.priority,
        hasAnnotations: Boolean(record.annotations?.length || record.caption),
      },
      framesCount: session.frames.length,
      annotationsCount: this.countAnnotations(session),
    };
  }

  recordNarration(
    agentId: string,
    input: { text: string; timestampMs?: number },
  ): TeachNarrationSegment | null {
    const session = this.sessions.get(agentId);
    if (!session || session.status !== 'recording') {
      throw new Error(`no active teach recording for agent ${agentId}`);
    }
    const text = String(input.text ?? '').trim().slice(0, 2000);
    if (!text) return null;
    const timestampMs =
      typeof input.timestampMs === 'number' && Number.isFinite(input.timestampMs)
        ? input.timestampMs
        : Date.now();
    const segment: TeachNarrationSegment = {
      seq: session.narrations.length + 1,
      timestampMs,
      elapsedLabel: formatTeachElapsed(timestampMs - session.startedAtMs),
      text,
    };
    session.narrations.push(segment);
    this.bus.publish(
      'forever-box',
      { agentId, teachRecording: this.toPublicStatus(session) },
      { ownerUserId: session.userId, agentId },
    );
    return segment;
  }

  cancelRecording(agentId: string, userId: string): Record<string, unknown> {
    const session = this.sessions.get(agentId);
    this.boxManager.setScreenSeat(agentId, 'agent');
    if (session) {
      this.cleanupSessionArchive(session);
      this.sessions.delete(agentId);
    }
    const status = { agentId, status: 'idle', eventsCount: 0, framesCount: 0, annotationsCount: 0, narrationsCount: 0, events: [] };
    this.bus.publish('forever-box', { agentId, teachRecording: status }, { ownerUserId: userId, agentId });
    return { ok: true, ...status };
  }

  verifyEventSignature(agentId: string, ev: TeachActionEvent): boolean {
    const session = this.sessions.get(agentId);
    if (!session) return false;
    const { signature, ...rest } = ev;
    return this.signEvent(session.secretKey, rest) === signature;
  }

  stopRecording(
    agentId: string,
    userId: string,
    opts: { saveSkill?: boolean; keepFramesForSynthesis?: boolean } = {},
  ): Record<string, unknown> {
    const session = this.sessions.get(agentId);
    if (!session) {
      return {
        agentId,
        status: 'idle',
        eventsCount: 0,
        framesCount: 0,
        annotationsCount: 0,
        narrationsCount: 0,
        events: [],
      };
    }
    if (session.status === 'recording') {
      session.stoppedAtMs = Date.now();
      this.boxManager.setScreenSeat(agentId, 'agent');

      const skillContent = this.buildDeterministicMarkdown(session);
      session.generatedSkillContent = skillContent;
      session.draftTitle = session.title;
      session.draftDescription = 'Learned from screen demonstration';

      const hasContent =
        session.events.length > 0 || session.frames.length > 0 || session.narrations.length > 0;
      if (opts.saveSkill !== false && hasContent) {
        session.generatedSkillId = this.persistSkillRow(
          agentId,
          userId,
          session.title,
          session.draftDescription,
          skillContent,
          session.generatedSkillId,
        );
        session.status = 'saved';
      } else {
        session.status = opts.saveSkill === false ? 'draft' : 'stopped';
      }

      if (!opts.keepFramesForSynthesis) {
        this.cleanupSessionArchive(session);
      }

      this.bus.publish('forever-box', { agentId, teachRecording: this.toPublicStatus(session) }, { ownerUserId: userId, agentId });
    }
    return this.toPublicStatus(session);
  }

  /**
   * Multimodal skill synthesis: reads selected priority + evenly sampled keyframes
   * from the ephemeral temp archive, combines cursor/AX metadata, user drawings,
   * voice narration, and discrete events into a semantic, parameterized SKILL.md,
   * and ALWAYS deletes the temporary frame archive in `finally`.
   */
  async synthesizeMultimodalSkill(
    agentId: string,
    userId: string,
    llmFn: (input: TeachSynthesisInput) => Promise<TeachSynthesisOutput | null>,
    opts: { saveSkill?: boolean; maxFrames?: number } = {},
  ): Promise<{
    ok: boolean;
    synthesized: boolean;
    status: string;
    draft: { title: string; description: string; content: string };
    generatedSkillId?: string;
    framesUsed: number;
  }> {
    const session = this.sessions.get(agentId);
    if (!session) {
      return {
        ok: false,
        synthesized: false,
        status: 'idle',
        draft: { title: '', description: '', content: '' },
        framesUsed: 0,
      };
    }

    if (session.status === 'recording') {
      this.stopRecording(agentId, userId, { saveSkill: false, keepFramesForSynthesis: true });
    }

    const fallbackContent = session.generatedSkillContent ?? this.buildDeterministicMarkdown(session);
    const chosen = selectFramesForSynthesis(session.frames, opts.maxFrames ?? 16);
    const imageInputs: TeachSynthesisInput['frames'] = [];
    const manifestLines: string[] = [];

    for (const f of chosen) {
      let base64 = '';
      try {
        const buf = fs.readFileSync(f.filePath);
        if (buf.length > 0) base64 = buf.toString('base64');
      } catch {
        base64 = '';
      }
      const details = [
        `[${f.elapsedLabel}]`,
        `trigger=${f.trigger}`,
        formatCursorSummary(f.cursor),
        formatAnnotationsSummary(f.annotations, f.caption),
        f.note ? `window_ctx=${f.note.replace(/\s+/g, ' ').slice(0, 140)}` : '',
      ]
        .filter(Boolean)
        .join(' | ');
      if (base64) {
        const idx = imageInputs.length + 1;
        imageInputs.push({ mimeType: f.mimeType, base64, label: `Frame ${idx}: ${details}` });
        manifestLines.push(`Image ${idx}: ${details}`);
      } else {
        manifestLines.push(`Step (no image): ${details}`);
      }
    }

    const narrationLines = session.narrations.map((n) => `[${n.elapsedLabel}] ${n.text}`);
    const eventLines = session.events.map((ev) =>
      `${ev.seq}. ${ev.kind} ${JSON.stringify({
        ...(ev.label ? { label: ev.label } : {}),
        ...(ev.selector ? { selector: ev.selector } : {}),
        ...(ev.url ? { url: ev.url } : {}),
        ...(ev.text ? { text: ev.text } : {}),
        ...(ev.key ? { key: ev.key } : {}),
        ...(ev.x !== undefined ? { x: ev.x, y: ev.y } : {}),
      })}`,
    );

    const prompt = [
      `The user just recorded a screen demonstration to teach you a reusable task.`,
      `Suggested title: "${session.title}"`,
      manifestLines.length > 0 ? `\n## Captured Keyframes & Cursor/Annotation Context\n${manifestLines.join('\n')}` : '',
      narrationLines.length > 0 ? `\n## Spoken Narration (timestamped)\n${narrationLines.join('\n')}` : '',
      eventLines.length > 0 ? `\n## Discrete UI Events\n${eventLines.join('\n')}` : '',
      [
        '',
        'Instructions:',
        '- Synthesize a clean, reusable, parameterized SKILL.md procedure.',
        '- Pay special attention to red/amber/blue drawings (pen/arrow/rect), red cursor rings, AX element labels, and user captions — these show EXACTLY where and what the user pointed at.',
        '- Prefer semantic targets (app name, menu/button label, URL, keyboard shortcut, role) over fragile pixel coordinates.',
        '- Parameterize instance-specific inputs (e.g. `<date>`, `<filename>`, `<query>`, `<recipient>`).',
        '- Include concise sections: Trigger / Goal, Parameters, Steps, Verification, and Safety Confirmations (for send/delete/pay actions).',
        '- Ignore obvious accidental misclicks or detours corrected immediately afterwards.',
        '- Write in the same language as the user\'s narration/captions/title (default Simplified Chinese if unclear).',
        '- Output compact JSON ONLY: {"title":"<short skill name>","description":"<1-sentence summary>","skillMarkdown":"<clean markdown SKILL.md body>"}',
      ].join('\n'),
    ]
      .filter(Boolean)
      .join('\n');

    let result: TeachSynthesisOutput | null = null;
    try {
      result = await llmFn({ title: session.title, frames: imageInputs, prompt });
    } catch {
      result = null;
    } finally {
      this.cleanupSessionArchive(session);
    }

    const synthesized = Boolean(result && result.content.trim().length >= 20);
    const finalTitle = (result?.title?.trim() || session.title).slice(0, 120);
    const finalDescription = (
      result?.description?.trim() ||
      (synthesized ? 'Learned from screen demonstration (visual)' : 'Learned from screen demonstration')
    ).slice(0, 240);
    const finalContent = synthesized ? result!.content.trim() : fallbackContent;

    session.draftTitle = finalTitle;
    session.draftDescription = finalDescription;
    session.generatedSkillContent = finalContent;

    if (opts.saveSkill === true) {
      session.generatedSkillId = this.persistSkillRow(
        agentId,
        userId,
        finalTitle,
        finalDescription,
        finalContent,
        session.generatedSkillId,
      );
      session.status = 'saved';
    } else {
      session.status = 'draft';
    }

    this.bus.publish('forever-box', { agentId, teachRecording: this.toPublicStatus(session) }, { ownerUserId: userId, agentId });
    return {
      ok: true,
      synthesized,
      status: session.status,
      draft: {
        title: finalTitle,
        description: finalDescription,
        content: finalContent,
      },
      ...(session.generatedSkillId ? { generatedSkillId: session.generatedSkillId } : {}),
      framesUsed: imageInputs.length,
    };
  }

  confirmSkillDraft(
    agentId: string,
    userId: string,
    overrides: { title?: string; description?: string; content?: string } = {},
  ): { ok: boolean; skillId?: string; title: string; description: string; content: string } {
    const session = this.sessions.get(agentId);
    const title = (overrides.title?.trim() || session?.draftTitle || session?.title || 'Recorded Workflow').slice(0, 120);
    const description = (
      overrides.description?.trim() ||
      session?.draftDescription ||
      'Learned from screen demonstration'
    ).slice(0, 240);
    const content = (overrides.content?.trim() || session?.generatedSkillContent || '').trim();
    if (!content) {
      throw new Error('no teach skill draft available to save');
    }

    const skillId = this.persistSkillRow(
      agentId,
      userId,
      title,
      description,
      content,
      session?.generatedSkillId,
    );
    if (session) {
      this.cleanupSessionArchive(session);
      session.title = title;
      session.draftTitle = title;
      session.draftDescription = description;
      session.generatedSkillContent = content;
      session.generatedSkillId = skillId;
      session.status = 'saved';
      this.bus.publish('forever-box', { agentId, teachRecording: this.toPublicStatus(session) }, { ownerUserId: userId, agentId });
    }
    return { ok: true, skillId, title, description, content };
  }

  discardSkillDraft(agentId: string, userId: string): Record<string, unknown> {
    return this.cancelRecording(agentId, userId);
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
    if (!session || (session.events.length === 0 && session.frames.length === 0 && session.narrations.length === 0)) {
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
    session.generatedSkillId = this.persistSkillRow(
      agentId,
      userId,
      session.title,
      'Learned from screen demonstration (semantic)',
      refinedContent,
      session.generatedSkillId,
    );
    session.status = 'saved';
    return { ok: true, skillId: session.generatedSkillId, content: refinedContent, refined: true };
  }

  getStatus(agentId: string): Record<string, unknown> {
    const session = this.sessions.get(agentId);
    if (!session) {
      return {
        agentId,
        status: 'idle',
        eventsCount: 0,
        framesCount: 0,
        annotationsCount: 0,
        narrationsCount: 0,
        events: [],
      };
    }
    return this.toPublicStatus(session);
  }

  disposeAll(): void {
    for (const s of this.sessions.values()) {
      this.cleanupSessionArchive(s);
    }
    this.sessions.clear();
  }

  private countAnnotations(s: TeachRecordingSession): number {
    return s.frames.reduce((acc, f) => acc + (f.annotations?.length || f.caption ? 1 : 0), 0);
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
      framesCount: s.frames.length,
      annotationsCount: this.countAnnotations(s),
      narrationsCount: s.narrations.length,
      events: s.events.map(({ signature: _sig, ...rest }) => rest),
      ...(s.draftTitle ? { draftTitle: s.draftTitle } : {}),
      ...(s.draftDescription ? { draftDescription: s.draftDescription } : {}),
      ...(s.generatedSkillId ? { generatedSkillId: s.generatedSkillId } : {}),
      ...(s.generatedSkillContent ? { generatedSkillContent: s.generatedSkillContent } : {}),
    };
  }
}
