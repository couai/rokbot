import { getAgyConversationDetail } from './conversation-detail.js';
import { compactSummary } from './formatting.js';
import { buildAgyMediaPayload, type AgyImageMediaInput } from './media.js';
import { listAgyProjects, resolveAgyProjectId } from './projects.js';
import { callConnectRpc, type AgyRpcEndpoint } from './transport.js';
import { DEFAULT_AGY_MOUNT_PREFIX } from './upstream.js';

const MEDIA_RPC_TIMEOUT_MS = 30_000;

export async function createAgyTask(
  baseUrl: AgyRpcEndpoint,
  opts: {
    prompt?: string;
    images?: AgyImageMediaInput[];
    projectId?: string;
    projectName?: string;
    defaultProjectId?: string;
    title?: string;
    model?: string;
    tags?: string[];
    environmentId?: string;
    mountPrefix?: string;
  } = {},
): Promise<{
  ok: true;
  id: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  runState: string;
  imageCount?: number;
  url: string;
}> {
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const cleanPrompt = typeof opts.prompt === 'string' ? opts.prompt.trim() : '';
  const mediaPayload = buildAgyMediaPayload(opts.images);
  const hasImages = mediaPayload.length > 0;
  const resolvedProjectId = await resolveAgyProjectId(baseUrl, {
    projectId: opts.projectId,
    projectName: opts.projectName,
    defaultProjectId: opts.defaultProjectId,
  });
  // Antigravity's CreateConversation currently returns 501 for inline media prompt parts.
  // When images are attached, create the conversation without prompt first, then dispatch
  // text + inline media via LanguageServerService/SendUserCascadeMessage.
  const body: Record<string, unknown> = {
    ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
    ...(typeof opts.environmentId === 'string' && opts.environmentId.trim()
      ? { environmentId: opts.environmentId.trim() }
      : {}),
    ...(typeof opts.title === 'string' && opts.title.trim() ? { title: opts.title.trim().slice(0, 120) } : {}),
    ...(typeof opts.model === 'string' && opts.model.trim() ? { model: opts.model.trim() } : {}),
    ...(Array.isArray(opts.tags) && opts.tags.length > 0
      ? { tags: opts.tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim().slice(0, 32)).slice(0, 16) }
      : {}),
    ...(!hasImages && cleanPrompt ? { prompt: [{ text: cleanPrompt }] } : {}),
  };

  const res = await callConnectRpc(baseUrl, '/product.v1.ConversationService/CreateConversation', body, 15_000);
  const conv = (res?.conversation && typeof res.conversation === 'object'
    ? res.conversation
    : res) as Record<string, unknown>;
  const id = String(conv?.id || '').trim();
  if (!id) throw new Error('Antigravity CreateConversation returned no conversation id');

  if (hasImages) {
    try {
      await callConnectRpc(
        baseUrl,
        '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
        {
          cascadeId: id,
          items: cleanPrompt ? [{ text: cleanPrompt }] : [],
          media: mediaPayload,
        },
        MEDIA_RPC_TIMEOUT_MS,
      );
    } catch (err) {
      await callConnectRpc(baseUrl, '/product.v1.ConversationService/DeleteConversation', { conversationId: id }, 5_000).catch(
        () => undefined,
      );
      throw err;
    }
  }

  let projName: string | null = null;
  if (resolvedProjectId) {
    try {
      const projects = await listAgyProjects(baseUrl, { mountPrefix });
      projName = projects.find((p) => p.id === resolvedProjectId)?.name ?? null;
    } catch {}
  }

  const ann = (conv?.annotations ?? {}) as Record<string, unknown>;
  const st = (conv?.state ?? {}) as Record<string, unknown>;
  const meta = (conv?.metadata ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    id,
    title: compactSummary(ann.title || opts.title || st.summary || cleanPrompt || '新任务', 100),
    projectId: (typeof meta.projectId === 'string' && meta.projectId) || resolvedProjectId || null,
    projectName: projName,
    runState: hasImages ? 'RUN_STATE_RUNNING' : String(st.runState || (cleanPrompt ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE')),
    ...(hasImages ? { imageCount: mediaPayload.length } : {}),
    url: `${mountPrefix}/c/${encodeURIComponent(id)}`,
  };
}

export async function sendAgyMessage(
  baseUrl: AgyRpcEndpoint,
  opts: {
    conversationId: string;
    prompt?: string;
    images?: AgyImageMediaInput[];
    cascadeConfig?: Record<string, unknown>;
    mountPrefix?: string;
  },
): Promise<{ ok: true; conversationId: string; imageCount?: number; url: string }> {
  const mountPrefix = opts.mountPrefix ?? DEFAULT_AGY_MOUNT_PREFIX;
  const cleanId = String(opts.conversationId || '').trim();
  const cleanPrompt = typeof opts.prompt === 'string' ? opts.prompt.trim() : '';
  const mediaPayload = buildAgyMediaPayload(opts.images);
  if (!cleanId) throw new Error('conversationId is required');
  if (!cleanPrompt && mediaPayload.length === 0) throw new Error('prompt or images is required');

  const body: Record<string, unknown> = {
    cascadeId: cleanId,
    items: cleanPrompt ? [{ text: cleanPrompt }] : [],
    ...(mediaPayload.length > 0 ? { media: mediaPayload } : {}),
    ...(opts.cascadeConfig && typeof opts.cascadeConfig === 'object' ? { cascadeConfig: opts.cascadeConfig } : {}),
  };
  await callConnectRpc(
    baseUrl,
    '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
    body,
    mediaPayload.length > 0 ? MEDIA_RPC_TIMEOUT_MS : 15_000,
  );
  return {
    ok: true,
    conversationId: cleanId,
    ...(mediaPayload.length > 0 ? { imageCount: mediaPayload.length } : {}),
    url: `${mountPrefix}/c/${encodeURIComponent(cleanId)}`,
  };
}

export async function cancelAgyTask(
  baseUrl: AgyRpcEndpoint,
  opts: { conversationId: string; killBackgroundTasks?: boolean; force?: boolean },
): Promise<{ ok: true; conversationId: string; forced: boolean }> {
  const cleanId = String(opts.conversationId || '').trim();
  if (!cleanId) throw new Error('conversationId is required');
  if (opts.force) {
    await callConnectRpc(baseUrl, '/exa.language_server_pb.LanguageServerService/ForceStopCascadeTree', {
      conversationId: cleanId,
    });
    return { ok: true, conversationId: cleanId, forced: true };
  }
  await callConnectRpc(baseUrl, '/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation', {
    cascadeId: cleanId,
    killBackgroundTasks: opts.killBackgroundTasks !== false,
  });
  return { ok: true, conversationId: cleanId, forced: false };
}

export async function updateAgyConversation(
  baseUrl: AgyRpcEndpoint,
  opts: {
    conversationId: string;
    title?: string;
    archived?: boolean;
    pinned?: boolean;
    starred?: boolean;
    tags?: string[];
  },
): Promise<{ ok: true; conversationId: string; annotations: Record<string, unknown> }> {
  const cleanId = String(opts.conversationId || '').trim();
  if (!cleanId) throw new Error('conversationId is required');
  const annotations: Record<string, unknown> = {};
  if (typeof opts.title === 'string') annotations.title = opts.title.trim().slice(0, 120);
  if (typeof opts.archived === 'boolean') annotations.archived = opts.archived;
  if (typeof opts.pinned === 'boolean') annotations.pinned = opts.pinned;
  if (typeof opts.starred === 'boolean') annotations.starred = opts.starred;
  if (Array.isArray(opts.tags)) {
    annotations.tags = opts.tags
      .filter((t) => typeof t === 'string' && t.trim())
      .map((t) => t.trim().slice(0, 32))
      .slice(0, 16);
  }
  if (Object.keys(annotations).length === 0) {
    throw new Error('At least one annotation field must be provided');
  }
  const conv = await callConnectRpc(baseUrl, '/product.v1.ConversationService/UpdateConversation', {
    conversationId: cleanId,
    annotations,
  });
  return {
    ok: true,
    conversationId: cleanId,
    annotations: (conv?.annotations && typeof conv.annotations === 'object'
      ? conv.annotations
      : annotations) as Record<string, unknown>,
  };
}

export async function respondAgyInteraction(
  baseUrl: AgyRpcEndpoint,
  opts: {
    conversationId: string;
    trajectoryId?: string;
    stepIndex?: number;
    kind?: 'permission' | 'ask_question';
    allow?: boolean;
    scope?: string;
    denyReason?: string;
    responses?: unknown[];
    cancelled?: boolean;
  },
): Promise<{ ok: true; conversationId: string; trajectoryId: string; stepIndex: number; kind: 'permission' | 'ask_question' }> {
  const cleanId = String(opts.conversationId || '').trim();
  if (!cleanId) throw new Error('conversationId is required');

  let resolvedTrajectoryId = typeof opts.trajectoryId === 'string' ? opts.trajectoryId.trim() : '';
  let resolvedStepIndex = Number.isInteger(opts.stepIndex) ? (opts.stepIndex as number) : null;

  if (!resolvedTrajectoryId || resolvedStepIndex === null) {
    const detail = await getAgyConversationDetail(baseUrl, cleanId, { maxMessages: 4, includeTools: false });
    const latestPending = detail.pendingInteractions.at(-1);
    if (!latestPending) {
      throw new Error(`No pending interaction found for conversation ${cleanId}`);
    }
    if (!resolvedTrajectoryId) resolvedTrajectoryId = latestPending.trajectoryId || detail.trajectoryId || '';
    if (resolvedStepIndex === null) resolvedStepIndex = latestPending.stepIndex;
  }

  if (!resolvedTrajectoryId) {
    throw new Error(`Could not resolve trajectoryId for conversation ${cleanId}`);
  }

  const normalizedKind = opts.kind === 'ask_question' ? 'ask_question' : 'permission';
  const interaction: Record<string, unknown> = {
    trajectoryId: resolvedTrajectoryId,
    stepIndex: resolvedStepIndex,
    ...(normalizedKind === 'ask_question'
      ? {
          askQuestion: {
            responses: Array.isArray(opts.responses) ? opts.responses : [],
            cancelled: Boolean(opts.cancelled),
          },
        }
      : {
          permission: {
            allow: Boolean(opts.allow ?? true),
            scope: typeof opts.scope === 'string' && opts.scope ? opts.scope : 'PERMISSION_SCOPE_ONCE',
            ...(opts.denyReason ? { userDenyInstruction: String(opts.denyReason) } : {}),
          },
        }),
  };

  await callConnectRpc(baseUrl, '/exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction', {
    cascadeId: cleanId,
    interaction,
  });

  return {
    ok: true,
    conversationId: cleanId,
    trajectoryId: resolvedTrajectoryId,
    stepIndex: resolvedStepIndex,
    kind: normalizedKind,
  };
}
