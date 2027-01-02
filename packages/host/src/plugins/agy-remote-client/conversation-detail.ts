import { getAllCascadeTrajectories, normalizeConversationItem, type AgyConversationSummary } from './conversations.js';
import { clipText, compactSummary } from './formatting.js';
import { listAgyProjects } from './projects.js';
import { callConnectRpc, type AgyRpcEndpoint } from './transport.js';
import { DEFAULT_AGY_MOUNT_PREFIX } from './upstream.js';

export interface AgyPendingInteraction {
  stepIndex: number;
  trajectoryId: string | null;
  type: string;
  status: string;
  requestedInteraction: unknown;
  summary: string;
}

export interface AgyConversationMessage {
  role: 'user' | 'assistant' | 'tool';
  stepIndex: number;
  createdAt: string | null;
  text?: string;
  imageCount?: number;
  tool?: string;
  status?: string;
  summary?: string;
}

export interface AgyConversationDetail extends AgyConversationSummary {
  totalSteps: number;
  trajectoryId: string | null;
  latestReply: string;
  pendingInteractions: AgyPendingInteraction[];
  messages: AgyConversationMessage[];
}

function summarizeToolStep(step: Record<string, unknown>): { tool: string; status: string; summary: string } {
  const type = String(step?.type || '');
  const status = String(step?.status || '');
  const rc = step?.runCommand as Record<string, unknown> | undefined;
  if (rc) {
    const cmd = rc.commandLine || rc.command || rc.toolSummary || '';
    return { tool: 'run_command', status, summary: compactSummary(cmd, 140) };
  }
  const vf = step?.viewFile as Record<string, unknown> | undefined;
  if (vf) return { tool: 'view_file', status, summary: compactSummary(vf.absolutePath || vf.path || '', 140) };
  const wf = step?.writeToFile as Record<string, unknown> | undefined;
  if (wf) return { tool: 'write_file', status, summary: compactSummary(wf.targetFile || wf.path || '', 140) };
  const rf = step?.replaceFileContent as Record<string, unknown> | undefined;
  if (rf) return { tool: 'edit_file', status, summary: compactSummary(rf.targetFile || rf.path || '', 140) };
  const gen = step?.generic as Record<string, unknown> | undefined;
  if (gen?.toolName) return { tool: String(gen.toolName), status, summary: compactSummary(gen.summary || '', 140) };
  return { tool: type.replace(/^CORTEX_STEP_TYPE_/, '').toLowerCase() || 'tool', status, summary: '' };
}

function summarizeInteraction(step: Record<string, unknown>): string {
  const ri = (step?.requestedInteraction as Record<string, unknown> | undefined)?.interaction as
    | Record<string, unknown>
    | undefined;
  const perm = ri?.permission as Record<string, unknown> | undefined;
  if (perm) return compactSummary(perm.reason || perm.command || perm.target || '需要授权操作', 180);
  const ask = ri?.askQuestion as Record<string, unknown> | undefined;
  if (ask) {
    const qs = Array.isArray(ask.questions) ? (ask.questions as Array<Record<string, unknown>>) : [];
    const first = qs[0]?.question || qs[0]?.prompt || '等待用户回答问题';
    return compactSummary(first, 180);
  }
  const rc = step?.runCommand as Record<string, unknown> | undefined;
  if (rc?.commandLine) return compactSummary(`等待执行命令确认: ${String(rc.commandLine)}`, 180);
  return compactSummary(String(step?.type ?? '').replace(/^CORTEX_STEP_TYPE_/, '') || '等待用户操作', 180);
}

export async function getAgyConversationDetail(
  baseUrl: AgyRpcEndpoint,
  conversationId: string,
  opts: {
    maxMessages?: number;
    includeTools?: boolean;
    maxCharsPerMessage?: number;
    mountPrefix?: string;
  } = {},
): Promise<AgyConversationDetail> {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId) throw new Error('conversationId is required');
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const includeTools = opts.includeTools !== false;
  const safeMaxMessages = Math.max(
    1,
    Math.min(50, Number.isFinite(Number(opts.maxMessages)) ? Math.floor(Number(opts.maxMessages)) : 12),
  );
  const safeMaxChars = Math.max(
    100,
    Math.min(8000, Number.isFinite(Number(opts.maxCharsPerMessage)) ? Math.floor(Number(opts.maxCharsPerMessage)) : 1500),
  );

  const [convRes, stepsRes, trajRes, projectsRes] = await Promise.allSettled([
    callConnectRpc(baseUrl, '/product.v1.ConversationService/GetConversation', { conversationId: cleanId }),
    callConnectRpc(baseUrl, '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps', {
      cascadeId: cleanId,
      stepOffset: 0,
    }),
    getAllCascadeTrajectories(baseUrl),
    listAgyProjects(baseUrl, { mountPrefix }),
  ]);

  if (convRes.status === 'rejected' && stepsRes.status === 'rejected') {
    throw convRes.reason;
  }

  const conv = convRes.status === 'fulfilled' ? convRes.value : { id: cleanId };
  const trajMap = trajRes.status === 'fulfilled' ? trajRes.value : {};
  const traj = trajMap[cleanId];
  const projectMap = new Map(
    (projectsRes.status === 'fulfilled' ? projectsRes.value : []).map((p) => [p.id, p]),
  );
  const meta = normalizeConversationItem(conv, traj, projectMap, mountPrefix);

  const steps =
    stepsRes.status === 'fulfilled' && Array.isArray(stepsRes.value?.steps)
      ? (stepsRes.value.steps as Array<Record<string, unknown>>)
      : [];

  const extracted: AgyConversationMessage[] = [];
  const pendingInteractions: AgyPendingInteraction[] = [];
  let latestReply = '';

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const type = String(step.type || '');
    const status = String(step.status || '');
    const stepMeta = step.metadata as Record<string, unknown> | undefined;
    const createdAt = typeof stepMeta?.createdAt === 'string' ? stepMeta.createdAt : null;
    const srcInfo = stepMeta?.sourceTrajectoryStepInfo as Record<string, unknown> | undefined;
    const trajectoryId =
      (typeof srcInfo?.trajectoryId === 'string' ? srcInfo.trajectoryId : null)
      ?? (typeof traj?.trajectoryId === 'string' ? traj.trajectoryId : null);

    if (status.includes('WAITING') || step.requestedInteraction) {
      pendingInteractions.push({
        stepIndex: i,
        trajectoryId,
        type,
        status,
        requestedInteraction: step.requestedInteraction ?? null,
        summary: summarizeInteraction(step),
      });
    }

    if (type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      const ui = step.userInput as Record<string, unknown> | undefined;
      const items = Array.isArray(ui?.items) ? (ui.items as Array<Record<string, unknown>>) : [];
      const media = Array.isArray(ui?.media) ? (ui.media as Array<Record<string, unknown>>) : [];
      const text = items
        .map((it) => (typeof it?.text === 'string' ? it.text : ''))
        .filter(Boolean)
        .join('\n')
        .trim();
      const imageLabels = media
        .map((m) => String(m?.description || m?.displayName || m?.mimeType || 'image').trim())
        .filter(Boolean);
      const displayText = text || (imageLabels.length > 0 ? imageLabels.map((l) => `[image: ${l}]`).join(' ') : '');
      if (displayText) {
        extracted.push({
          role: 'user',
          stepIndex: i,
          createdAt,
          text: clipText(displayText, safeMaxChars),
          ...(media.length > 0 ? { imageCount: media.length } : {}),
        });
      }
      continue;
    }

    if (type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
      const pr = step.plannerResponse as Record<string, unknown> | undefined;
      const reply = String(pr?.modifiedResponse || pr?.response || '').trim();
      if (reply) {
        latestReply = reply;
        extracted.push({ role: 'assistant', stepIndex: i, createdAt, text: clipText(reply, safeMaxChars) });
      }
      continue;
    }

    if (includeTools && type && type !== 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE') {
      const toolInfo = summarizeToolStep(step);
      extracted.push({
        role: 'tool',
        stepIndex: i,
        createdAt,
        tool: toolInfo.tool,
        status: toolInfo.status,
        summary: toolInfo.summary,
      });
    }
  }

  return {
    ...meta,
    totalSteps: steps.length || meta.stepCount || 0,
    trajectoryId: typeof traj?.trajectoryId === 'string' ? traj.trajectoryId : null,
    latestReply: clipText(latestReply, safeMaxChars),
    pendingInteractions,
    messages: extracted.slice(-safeMaxMessages),
  };
}
