
import { NOTIFICATION_SOUND_IDS, type NotificationSound } from '@rokbot/protocol';

import { buildWidgetDeck } from '../../../kernel/widget-deck.js';
import { badRequest, HttpError, notFound, readBody, readJson, sendJson } from '../../../util/http.js';
import { uuid } from '../../../util/ids.js';
import { generateArtisticAvatarPng } from '../../../util/png.js';

import { generateMediaImage, getVoiceOptions, transcribeAudio } from '../../external-services.js';
import * as voiceModule from '../../voice.js';
import { normalizeVoicePreference, synthesizeDemoWav } from '../../voice.js';
import { enforceMemberMediaQuota, type SynthesizeSpeechAudioFn, getUserNotificationSettings, type LocalRouteContext } from './helpers.js';

export async function handleLocalDevicesAudioVoiceRoutes(ctx: LocalRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, auth, deps, origin } = ctx;

  /* ---------------------- 51-54. Device & Push ---------------------- */
  if (pathname === '/local/device' && method === 'GET') {
    const dev = auth.device;
    sendJson(res, 200, {
      deviceId: dev?.id ?? 'admin-session',
      name: dev?.deviceName ?? auth.user.displayName,
      kind: dev?.clientKind ?? 'web',
      pushCapable: dev?.pushCapable ?? false,
      push: dev?.pushConfig ?? { provider: 'none' },
      locale: dev ? (deps.db.getDeviceLocale(dev.id) ?? null) : null,
    });
    return true;
  }

  if (pathname === '/local/device' && method === 'PUT') {
    if (!auth.device) throw badRequest('no device bound to request');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const push = (body.push as Record<string, unknown> | undefined) ?? auth.device.pushConfig;
    const provider = String(push.provider ?? 'none');
    if (provider !== 'none') {
      const hasTarget = Boolean(push.barkUrl || push.fcmToken || push.ntfyUrl || push.endpoint || push.webhookUrl || push.deviceToken);
      if (!hasTarget) throw badRequest(`push provider ${provider} requires a token or URL`);
    }
    if (typeof body.locale === 'string' && body.locale.trim().length > 0 && body.locale.trim().length <= 32) {
      deps.db.setDeviceLocale(auth.device.id, body.locale.trim());
    }
    deps.db.db
      .prepare(
        `UPDATE devices SET device_name = ?, client_kind = ?, bundle_id = ?, app_version = ?, push_capable = ?, push_config_json = ? WHERE id = ?`,
      )
      .run(
        typeof body.name === 'string' ? body.name : auth.device.deviceName,
        typeof body.kind === 'string' ? body.kind : auth.device.clientKind,
        typeof body.bundleId === 'string' ? body.bundleId : auth.device.bundleId,
        typeof body.appVersion === 'string' ? body.appVersion : auth.device.appVersion,
        body.pushCapable !== undefined ? (body.pushCapable ? 1 : 0) : auth.device.pushCapable ? 1 : 0,
        JSON.stringify(push),
        auth.device.id,
      );
    const updated = deps.db.getDeviceById(auth.device.id)!;
    sendJson(res, 200, {
      deviceId: updated.id,
      name: updated.deviceName,
      kind: updated.clientKind,
      pushCapable: updated.pushCapable,
      push: updated.pushConfig,
      locale: deps.db.getDeviceLocale(updated.id) ?? null,
    });
    return true;
  }

  if (pathname === '/local/device/push/test' && method === 'POST') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const rawAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : '';
    let agentId = rawAgentId;
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
    } else {
      const owned = deps.db.db
        .prepare('SELECT id FROM agents WHERE owner_user_id = ? ORDER BY created_at_ms ASC LIMIT 1')
        .get(auth.user.id) as { id?: string } | undefined;
      agentId = owned?.id ?? '';
    }
    const bypassForeground = body.bypassForeground !== false;
    const fg = deps.bus.hasForegroundClient(auth.user.id);
    const suppressed = fg && !bypassForeground;
    const notificationId = uuid();
    const createdAt = new Date().toISOString();
    const notif = {
      id: notificationId,
      type: 'test',
      agentId,
      title: 'Test Notification',
      body: 'Push delivery check from RokBot Host',
      createdAt,
      deepLink: `rokbot-local://agent/${agentId}`,
    };
    deps.db.db
      .prepare(
        'INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(notificationId, auth.user.id, agentId, 'test', notif.title, notif.body, notif.deepLink, createdAt, Date.now());
    deps.bus.publishNotification(auth.user.id, notif);
    const pushResults = suppressed || !deps.push
      ? []
      : await deps.push.dispatchToUserDevices(auth.user.id, notif);
    sendJson(res, 200, {
      ok: true,
      delivered: !suppressed,
      suppressed,
      ...(suppressed ? { reason: 'foreground' } : {}),
      provider: String(auth.device?.pushConfig?.provider ?? 'sse'),
      ...(pushResults.length > 0 ? { pushResults } : {}),
      notificationId,
    });
    return true;
  }

  if (pathname === '/local/device/revoke' && method === 'POST') {
    if (!auth.device) throw badRequest('no device bound');
    deps.db.revokeDevice(auth.device.id);
    sendJson(res, 200, { ok: true, deviceId: auth.device.id });
    return true;
  }

  /* ------------------ 55-56. Notification Settings ------------------ */
  if (pathname === '/local/notification-settings' && (method === 'GET' || method === 'PUT')) {
    const key = `notif_settings:${auth.user.id}`;
    const cur = getUserNotificationSettings(deps.db, auth.user.id);
    if (method === 'GET') {
      sendJson(res, 200, cur);
      return true;
    }
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    let frequency = cur.frequency;
    if (body.frequency !== undefined) {
      if (
        body.frequency !== 'every-reply' &&
        body.frequency !== 'task-complete' &&
        body.frequency !== 'action-needed'
      ) {
        throw badRequest('frequency must be every-reply | task-complete | action-needed');
      }
      frequency = body.frequency;
    }
    let sound = cur.sound;
    if (body.sound !== undefined) {
      if (typeof body.sound !== 'string' || !(NOTIFICATION_SOUND_IDS as readonly string[]).includes(body.sound)) {
        throw badRequest(`sound must be one of: ${NOTIFICATION_SOUND_IDS.join(', ')}`);
      }
      sound = body.sound as NotificationSound;
    }
    let playSound = cur.playSound;
    if (body.playSound !== undefined) {
      if (typeof body.playSound !== 'boolean') throw badRequest('playSound must be boolean');
      playSound = body.playSound;
    }
    const next = { frequency, sound, playSound };
    deps.db.setJsonScope(key, next);
    deps.bus.publishNotificationSettingsEvent(auth.user.id, next);
    sendJson(res, 200, next);
    return true;
  }

  if (pathname === '/local/notification-settings/events' && method === 'GET') {
    const initial = getUserNotificationSettings(deps.db, auth.user.id);
    deps.bus.subscribeSimpleStream('notification-settings', res, auth.user.id, initial);
    return true;
  }

  const notifSoundMatch = /^\/local\/notification-sounds\/([^/]+)\.wav$/.exec(pathname);
  if (notifSoundMatch && method === 'GET') {
    const soundId = decodeURIComponent(notifSoundMatch[1]!);
    if (!(NOTIFICATION_SOUND_IDS as readonly string[]).includes(soundId) || soundId === 'none') {
      throw notFound(`unknown notification sound: ${soundId}`);
    }
    const { wav } = synthesizeDemoWav(`notification:${soundId}`, { voiceId: 'nova', speed: 1.5 });
    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'Content-Length': wav.length,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(wav);
    return true;
  }

  /* ------------------------- 57-63. Audio & Voice ------------------------- */
  if (pathname === '/local/audio/transcriptions' && method === 'POST') {
    const contentType = String(req.headers['content-type'] ?? '');
    let lang = '';
    let audioBuf: Buffer | null = null;
    let mimeType = 'audio/wav';
    let filename = '';

    if (contentType.toLowerCase().includes('multipart/form-data')) {
      const rawBody = await readBody(req, 26 * 1024 * 1024);
      const webReq = new Request('http://localhost/local/audio/transcriptions', {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: new Uint8Array(rawBody),
      });
      const form = await webReq.formData();
      const langField = form.get('language');
      if (typeof langField === 'string' && langField.trim()) lang = langField.trim();
      const fileField = form.get('file');
      if (fileField instanceof Blob) {
        audioBuf = Buffer.from(await fileField.arrayBuffer());
        if (fileField.type) mimeType = fileField.type;
        if ('name' in fileField && typeof (fileField as File).name === 'string' && (fileField as File).name) {
          filename = (fileField as File).name;
        }
      }
    } else {
      const body = (await readJson(req, 26 * 1024 * 1024)) as Record<string, unknown>;
      lang = typeof body.language === 'string' && body.language.trim() ? body.language.trim() : '';
      const b64 =
        typeof body.audioBase64 === 'string'
          ? body.audioBase64
          : typeof body.audio === 'string'
            ? body.audio
            : '';
      if (b64.trim()) {
        audioBuf = Buffer.from(b64.trim(), 'base64');
      }
      if (typeof body.mimeType === 'string' && body.mimeType.trim()) {
        mimeType = body.mimeType.trim();
      }
      if (typeof body.filename === 'string' && body.filename.trim()) {
        filename = body.filename.trim();
      }
    }

    if (audioBuf && audioBuf.length > 0) {
      const stt = await transcribeAudio(deps.db.dataDir, {
        audio: audioBuf,
        mimeType,
        filename: filename || undefined,
        language: lang || undefined,
        fetchImpl: deps.fetchImpl,
      });
      if (stt) {
        const resolvedLang = stt.language ?? (lang || undefined);
        sendJson(res, 200, {
          ok: true,
          text: stt.text,
          ...(resolvedLang ? { language: resolvedLang } : {}),
          provider: stt.provider,
        });
        return true;
      }
    }

    if (deps.kernel?.isDemoLlmMode() || process.env.ROKBOT_ALLOW_DEMO_STT === '1') {
      sendJson(res, 200, { text: 'Transcribed audio sample.', duration: 1.2, language: lang || 'en' });
      return true;
    }
    sendJson(res, 503, {
      ok: false,
      error: 'Speech transcription failed or STT provider is not configured',
    });
    return true;
  }

  if (pathname === '/local/audio/speech' && method === 'POST') {
    const body = (await readJson(req, 256 * 1024)) as Record<string, unknown>;
    const rawText = typeof body.text === 'string' ? body.text : typeof body.input === 'string' ? body.input : '';
    const text = rawText.trim();
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : undefined;
    if (agentId) {
      deps.auth.assertAgentAccess(auth, agentId);
    }
    const agentVoice = agentId ? deps.db.getAgentRecord(agentId)?.voice : undefined;
    const requestedVoice =
      typeof body.voice === 'string' && body.voice.trim()
        ? body.voice.trim()
        : typeof body.voiceId === 'string' && body.voiceId.trim()
          ? body.voiceId.trim()
          : typeof agentVoice?.voiceId === 'string' && agentVoice.voiceId.trim()
            ? agentVoice.voiceId.trim()
            : undefined;
    const rawSpeed = typeof body.speed === 'number' && Number.isFinite(body.speed)
      ? body.speed
      : typeof agentVoice?.speed === 'number' && Number.isFinite(agentVoice.speed)
        ? agentVoice.speed
        : undefined;
    const speed = rawSpeed !== undefined ? Math.max(0.25, Math.min(4.0, rawSpeed)) : undefined;

    const voiceExports = voiceModule as Record<string, unknown>;
    const synth = typeof voiceExports['synthesizeSpeechAudio'] === 'function'
      ? (voiceExports['synthesizeSpeechAudio'] as SynthesizeSpeechAudioFn)
      : undefined;
    let audioBuffer: Buffer;
    let contentType: string;
    if (typeof synth === 'function') {
      const result = await synth({
        text: text || ' ',
        voice: requestedVoice,
        speed,
        dataDir: deps.db.dataDir,
        fetchImpl: deps.fetchImpl,
      });
      audioBuffer = result.buffer;
      contentType = result.contentType || 'audio/mpeg';
    } else {
      const demo = synthesizeDemoWav(text || ' ', { voiceId: requestedVoice, speed });
      audioBuffer = demo.wav;
      contentType = 'audio/wav';
    }

    if ((req.headers.accept ?? '').includes('application/json')) {
      sendJson(res, 200, { audio: audioBuffer.toString('base64'), mimeType: contentType });
    } else {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': audioBuffer.length,
        'Cache-Control': 'no-store',
      });
      res.end(audioBuffer);
    }
    return true;
  }

  if (pathname === '/local/voice/session' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const incomingCallId =
      typeof body.incomingCallId === 'string' && body.incomingCallId.trim()
        ? body.incomingCallId.trim()
        : undefined;
    const sess = deps.voice.createSession({
      agentId,
      userId: auth.user.id,
      deviceId: auth.device?.id ?? null,
      audioProcessing: typeof body.audioProcessing === 'string' ? body.audioProcessing : 'native-aec-v1',
      voice: body.voice,
      origin,
      incomingCallId,
    });
    sendJson(res, 200, sess);
    return true;
  }

  if (pathname === '/local/voice/incoming' && method === 'GET') {
    sendJson(res, 200, { ok: true, call: deps.voice.getActiveIncomingCallForUser(auth.user.id) });
    return true;
  }

  const incRespMatch = /^\/local\/voice\/incoming\/([^/]+)\/respond$/.exec(pathname);
  if (incRespMatch && method === 'POST') {
    const callId = decodeURIComponent(incRespMatch[1]!);
    const body = (await readJson(req, 8 * 1024)) as Record<string, unknown>;
    const action = body.action === 'accept' || body.action === 'decline' ? body.action : null;
    if (!action) throw badRequest('action must be "accept" or "decline"');
    const result = deps.voice.respondToIncomingCall({
      callId,
      userId: auth.user.id,
      action,
      deviceId: auth.device?.id ?? null,
    });
    if (!result.ok) {
      throw new HttpError(result.status, result.error);
    }
    sendJson(res, 200, {
      ok: true,
      callId: result.call.callId,
      status: result.call.status,
      alreadyResolved: result.alreadyResolved,
      call: result.call,
    });
    return true;
  }

  if (pathname === '/local/voice/status' && method === 'GET') {
    sendJson(res, 200, deps.voice.getStatus());
    return true;
  }

  if (pathname === '/local/voice/options' && method === 'GET') {
    sendJson(res, 200, getVoiceOptions(deps.db.dataDir));
    return true;
  }

  if (pathname === '/local/voice/preference' && method === 'PUT') {
    const body = (await readJson(req, 32 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    const rec = deps.auth.assertAgentAccess(auth, agentId);
    const voiceInput =
      body.voice && typeof body.voice === 'object' ? (body.voice as Record<string, unknown>) : body;
    const voice = normalizeVoicePreference(voiceInput, normalizeVoicePreference(rec.voice));
    deps.db.updateAgentFields(agentId, { voice: { ...voice } });
    const applied = deps.voice.updateActiveSessionVoice(agentId, voice);
    sendJson(res, 200, { ok: true, applied, voice });
    return true;
  }

  if (pathname === '/local/voice/replay' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const agentId = String(body.agentId ?? '');
    deps.auth.assertAgentAccess(auth, agentId);
    const speaker = body.speaker === 'user' ? 'user' : 'assistant';
    const text = String(body.text ?? '');
    const replay = await deps.voice.replayTurnAsync({
      agentId,
      speaker,
      text,
      voice: body.voice,
      callId: typeof body.callId === 'string' ? body.callId : undefined,
    });
    sendJson(res, 200, replay);
    return true;
  }

  if (pathname === '/local/voice/memo/retry' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'voice');
    const body = (await readJson(req, 16 * 1024)) as Record<string, unknown>;
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
    if (!agentId || !entryId) {
      sendJson(res, 400, { ok: false, error: 'agentId and entryId are required' });
      return true;
    }
    deps.auth.assertAgentAccess(auth, agentId);
    const result = deps.kernel.tools.retryVoiceMemoSynthesis(agentId, entryId, auth.user.id);
    if (!result.ok) {
      sendJson(res, result.statusCode ?? 400, { ok: false, error: result.error ?? 'Retry failed' });
      return true;
    }
    sendJson(res, 200, { ok: true, status: result.status, entry: result.entry });
    return true;
  }

  /* ------------------------- 65. Avatar Generate ------------------------- */
  if (pathname === '/local/avatar/generate' && method === 'POST') {
    enforceMemberMediaQuota(deps.db, auth, 'avatar');
    const body = (await readJson(req, 64 * 1024)) as Record<string, unknown>;
    const prompt = String(body.prompt ?? '').trim();
    if (!prompt) {
      sendJson(res, 400, { error: { error: 'prompt required' } }, { 'x-rokbot-avatar-failure': 'invalid' });
      return true;
    }
    const generated = await generateMediaImage(deps.db.dataDir, {
      prompt,
      size: typeof body.size === 'string' ? body.size : undefined,
      fetchImpl: deps.fetchImpl,
    });
    if (generated) {
      const imageBase64 = generated.buffer.toString('base64');
      sendJson(res, 200, {
        ok: true,
        imageBase64,
        dataUrl: `data:${generated.mimeType};base64,${imageBase64}`,
        model: generated.model,
      });
      return true;
    }
    const png = generateArtisticAvatarPng(prompt, 256);
    const imageBase64 = png.toString('base64');
    sendJson(res, 200, { ok: true, imageBase64, dataUrl: `data:image/png;base64,${imageBase64}` });
    return true;
  }

  /* ------------------------- 65b. Mobile Widget Deck ------------------------- */
  if (pathname === '/local/widget/deck' && method === 'GET') {
    const rawLimit = Number(url.searchParams.get('limit'));
    const deck = buildWidgetDeck(deps.db, {
      userId: auth.user.id,
      role: auth.user.role,
      timeZone: url.searchParams.get('tz') ?? url.searchParams.get('timeZone'),
      context: url.searchParams.get('ctx') ?? url.searchParams.get('context'),
      limit: Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined,
    });
    sendJson(res, 200, deck);
    return true;
  }

  return false;
}
