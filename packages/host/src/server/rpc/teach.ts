import type {
  TeachAnnotationStroke,
  TeachCursorMeta,
  TeachFrameTrigger,
  TeachRecordingService,
} from '../../kernel/teach.js';
import { badRequest, notFound, optBool, optNum, optStr, str } from '../../util/http.js';
import { transcribeAudio } from '../external-services.js';
import type { RpcCall } from './context.js';

type TeachCall = RpcCall<{ teach?: TeachRecordingService }>;

export function startTeachRecording({ deps, method, args, auth }: TeachCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  if (!deps.teach) throw notFound('teach recording service unavailable');
  return deps.teach.startRecording(id, auth.user.id, { title: optStr(args, 'title', method) });
}

export function recordTeachEvent({ deps, method, args, auth }: TeachCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  if (!deps.teach) throw notFound('teach recording service unavailable');
  const kindRaw = optStr(args, 'kind', method) ?? 'note';
  const kind = (['click', 'double_click', 'type', 'key', 'scroll', 'navigate', 'note'].includes(kindRaw)
    ? kindRaw
    : 'note') as 'click' | 'double_click' | 'type' | 'key' | 'scroll' | 'navigate' | 'note';
  return {
    ok: true,
    event: deps.teach.recordEvent(id, {
      kind,
      x: optNum(args, 'x', method),
      y: optNum(args, 'y', method),
      text: optStr(args, 'text', method),
      key: optStr(args, 'key', method),
      url: optStr(args, 'url', method),
      selector: optStr(args, 'selector', method),
      label: optStr(args, 'label', method),
    }),
  };
}

export function recordTeachFrame({ deps, method, args, auth }: TeachCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  if (!deps.teach) throw notFound('teach recording service unavailable');
  const imageBase64 = optStr(args, 'imageBase64', method) ?? optStr(args, 'image', method);
  if (!imageBase64) throw badRequest('imageBase64 is required');
  return deps.teach.recordFrame(id, {
    imageBase64,
    mimeType: optStr(args, 'mimeType', method),
    trigger: optStr(args, 'trigger', method) as TeachFrameTrigger | undefined,
    note: optStr(args, 'note', method),
    cursor: args.cursor && typeof args.cursor === 'object' ? (args.cursor as TeachCursorMeta) : undefined,
    annotations: Array.isArray(args.annotations)
      ? (args.annotations as TeachAnnotationStroke[])
      : undefined,
    caption: optStr(args, 'caption', method),
    capturedAtMs: optNum(args, 'capturedAtMs', method),
  });
}

export async function recordTeachNarration({ deps, method, args, auth }: TeachCall): Promise<unknown> {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  if (!deps.teach) throw notFound('teach recording service unavailable');
  let text = optStr(args, 'text', method)?.trim() ?? '';
  const audioBase64 = optStr(args, 'audioBase64', method);
  if (!text && audioBase64) {
    const cleanB64 = audioBase64.replace(/^data:[^;]+;base64,/i, '').trim();
    const buf = Buffer.from(cleanB64, 'base64');
    if (buf.length > 0) {
      const stt = await transcribeAudio(deps.db.dataDir, {
        audio: buf,
        mimeType: optStr(args, 'mimeType', method) ?? 'audio/webm',
        filename: 'teach-narration.webm',
        language: optStr(args, 'language', method),
      });
      text = stt?.text?.trim() ?? '';
    }
  }
  const segment = deps.teach.recordNarration(id, {
    text,
    timestampMs: optNum(args, 'timestampMs', method),
  });
  return { ok: true, text, segment };
}

export function cancelTeachRecording({ deps, method, args, auth }: TeachCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  if (!deps.teach) throw notFound('teach recording service unavailable');
  return deps.teach.cancelRecording(id, auth.user.id);
}

export async function stopTeachRecording({ deps, method, args, auth }: TeachCall): Promise<unknown> {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  if (!deps.teach) throw notFound('teach recording service unavailable');
  const shouldSynthesize = optBool(args, 'synthesize', method) === true;
  if (shouldSynthesize) {
    return await deps.teach.synthesizeMultimodalSkill(
      id,
      auth.user.id,
      (input) => deps.kernel.synthesizeTeachSkill(id, auth.user.id, input),
      { saveSkill: optBool(args, 'saveSkill', method) === true },
    );
  }
  return deps.teach.stopRecording(id, auth.user.id, {
    saveSkill: optBool(args, 'saveSkill', method),
  });
}

export function confirmTeachSkillDraft({ deps, method, args, auth }: TeachCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  if (!deps.teach) throw notFound('teach recording service unavailable');
  return deps.teach.confirmSkillDraft(id, auth.user.id, {
    title: optStr(args, 'title', method),
    description: optStr(args, 'description', method),
    content: optStr(args, 'content', method),
  });
}

export function discardTeachSkillDraft({ deps, method, args, auth }: TeachCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  if (!deps.teach) throw notFound('teach recording service unavailable');
  return deps.teach.discardSkillDraft(id, auth.user.id);
}

export function getTeachRecordingStatus({ deps, method, args, auth }: TeachCall): unknown {
  const id = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  if (!deps.teach) throw notFound('teach recording service unavailable');
  return deps.teach.getStatus(id);
}
