import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { createSelfHostServer } from '../server/index.mjs';
import { CanvasStore } from '../server/canvas-store.mjs';
import { extractSafeTarGz } from '../server/local-apps-store.mjs';

const sse = text => new Response(
  `data: ${JSON.stringify({ id: 'chat_1', model: 'gpt-suggest', choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
);

function makePng(width = 2, height = 2, seed = 1) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, seed)]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(row)), chunk('IEND', Buffer.alloc(0))]);
}

function buildTarGz(entries) {
  const blocks = [];
  for (const { name, content, typeFlag = '0' } of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content ?? '', 'utf8');
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(name.length, 100), 'utf8');
    hdr.write('0000644\0', 100, 8, 'ascii');
    hdr.write('0000000\0', 108, 8, 'ascii');
    hdr.write('0000000\0', 116, 8, 'ascii');
    hdr.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    hdr.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    hdr.fill(0x20, 148, 156);
    hdr.write(typeFlag, 156, 1, 'ascii');
    hdr.write('ustar\0', 257, 6, 'ascii');
    hdr.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(hdr);
    if (data.length > 0) {
      blocks.push(data);
      const pad = 512 - (data.length % 512);
      if (pad < 512) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

async function startHarness(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rokbot-takeover-'));
  let mockHost = null;
  let app = null;
  t.after(async () => {
    await app?.close?.().catch(() => {});
    if (mockHost) await new Promise(r => mockHost.close(r));
    await rm(dir, { recursive: true, force: true });
  });
  const workflowsByAgent = new Map([
    ['bot-1', []],
  ]);
  const transcriptsByAgent = new Map([
    ['bot-1', [
      { id: 'm-1', seq: 1, role: 'user', text: 'Check Kubernetes pods in staging', timestampMs: 1000 },
      { id: 'm-2', seq: 2, role: 'assistant', text: 'All 3 pods in staging namespace are CrashLoopBackOff due to OOM.', timestampMs: 2000 },
    ]],
  ]);
  const calls = [];

  mockHost = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const method = req.url.split('?')[0].replace(/^\/api\//, '');
    calls.push({ method, body });
    if (method === 'acceptAutomationSuggestion' && body.entryId === 'missing') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not found' }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (method === 'listAgents') {
      return res.end(JSON.stringify([{ id: 'bot-1', name: 'Bot One', isRunning: false }]));
    }
    if (method === 'getAgentTranscriptTail') {
      return res.end(JSON.stringify({ entries: transcriptsByAgent.get(body.id) ?? [] }));
    }
    if (method === 'acceptAutomationSuggestion') {
      return res.end(JSON.stringify({ status: 'added', automationId: 'auto-1', message: 'Created routine' }));
    }
    if (method === 'getAgentWorkflows') {
      return res.end(JSON.stringify({ workflows: workflowsByAgent.get(body.id) ?? [] }));
    }
    if (method === 'createAgentWorkflow') {
      if (body.spec?.trigger === undefined) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'createAgentWorkflow: args.spec.trigger: must be object | null, got undefined' }));
      }
      const list = workflowsByAgent.get(body.id) ?? [];
      const wf = { id: body.spec.name, name: body.spec.name, description: body.spec.description ?? '', body: body.spec.body ?? '', trigger: body.spec.trigger, updatedAtMs: Date.now() };
      workflowsByAgent.set(body.id, [...list.filter(w => w.name !== wf.name), wf]);
      return res.end(JSON.stringify({ workflow: wf }));
    }
    if (method === 'updateAgentWorkflow') {
      if (body.spec?.trigger === undefined) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'updateAgentWorkflow: args.spec.trigger: must be object | null, got undefined' }));
      }
      const list = workflowsByAgent.get(body.id) ?? [];
      const wf = { id: body.workflowId, name: body.spec.name, description: body.spec.description ?? '', body: body.spec.body ?? '', trigger: body.spec.trigger, updatedAtMs: Date.now() };
      workflowsByAgent.set(body.id, [...list.filter(w => w.name !== body.spec.name), wf]);
      return res.end(JSON.stringify({ workflow: wf }));
    }
    if (method === 'deleteAgentWorkflow') {
      const list = workflowsByAgent.get(body.id) ?? [];
      workflowsByAgent.set(body.id, list.filter(w => w.name !== body.workflowId && w.id !== body.workflowId));
      return res.end(JSON.stringify({ ok: true }));
    }
    if (method === 'runAgentAutomationNow') {
      return res.end(JSON.stringify({ runId: `run-${body.automationId}` }));
    }
    if (method === 'callMcpAppTool') {
      return res.end(JSON.stringify({ echoed: body.name, args: body.arguments }));
    }
    return res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(r => mockHost.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mockHost.address().port}`;

  app = await createSelfHostServer({
    dataDir: dir,
    hostUrl: mockUrl,
    modelAutoSync: false,
    suggestionsFetch: async () => sse('[{"label":"增加内存限制","prompt":"帮我把 staging 内存限制提高到 1Gi"},{"label":"查看崩溃日志","prompt":"查看 CrashLoopBackOff 日志"}]'),
  });
  await app.models.save({
    version: 1,
    providers: [{ id: 'p1', name: 'P1', apiFormat: 'openai', baseUrl: 'https://p1.example/v1', apiKey: 'sk-test' }],
    profiles: [{ id: 'm1', name: 'M1', providerId: 'p1', model: 'gpt-mini', efforts: ['none', 'low'], contextWindowTokens: 64000, summaryThresholdTokens: 48000 }],
    defaultRoute: { profileId: 'm1', effort: 'low', fallbacks: [] },
    botRoutes: {},
    scenarioRoutes: { suggestions: { profileId: 'm1', effort: 'none', fallbacks: [] } },
  });
  await app.start(0, '127.0.0.1');
  await app.auth.setup(app.auth.setupKey, 'secret-admin-pass-123');
  const pairKey = await app.auth.createPairing();
  const device = await app.auth.pair({ pairingKey: pairKey.pairingKey, deviceName: 'Android-Test', platform: 'ios' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${device.token}` };

  return { dir, app, base, headers, calls };
}

async function rpc(base, headers, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, json: await res.json() };
}

test('#1 SuggestGrokBotReplies returns structured suggestions and respects settings toggle', async t => {
  const { base, headers } = await startHarness(t);

  const ok = await rpc(base, headers, '/aiserver.v1.GrokBotService/SuggestGrokBotReplies', {
    subject: { kind: 'bot', text: 'All 3 pods in staging namespace are CrashLoopBackOff due to OOM.' },
    context: [
      { role: 'GROK_BOT_REPLY_CONTEXT_ROLE_USER', text: 'Check Kubernetes pods in staging' },
      { role: 'GROK_BOT_REPLY_CONTEXT_ROLE_BOT', text: 'All 3 pods in staging namespace are CrashLoopBackOff due to OOM.' },
    ],
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.outcome, 'GROK_BOT_REPLY_SUGGESTIONS_OUTCOME_SUGGESTED');
  assert.equal(ok.json.suggestions.length, 2);
  assert.equal(ok.json.suggestions[0].label, '增加内存限制');
  assert.equal(ok.json.suggestions[0].prompt, '帮我把 staging 内存限制提高到 1Gi');

  // Toggle AI suggestions off -> UNAVAILABLE
  await fetch(`${base}/local/suggestions/settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ enabled: true, aiEnabled: false }),
  });
  const off = await rpc(base, headers, '/aiserver.v1.GrokBotService/SuggestGrokBotReplies', {
    subject: { kind: 'bot', text: 'hello' },
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.outcome, 'GROK_BOT_REPLY_SUGGESTIONS_OUTCOME_UNAVAILABLE');
  assert.deepEqual(off.json.suggestions, []);

  // Unauthenticated -> 401
  const unauth = await fetch(`${base}/aiserver.v1.GrokBotService/SuggestGrokBotReplies`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ subject: { text: 'hi' } }),
  });
  assert.equal(unauth.status, 401);
});

test('#2 UploadUserProfilePicture saves cropped bytes and serves via /local/profile/avatar', async t => {
  const { base, headers } = await startHarness(t);
  const pngBytes = makePng(4, 4, 7);
  const res = await rpc(base, headers, '/aiserver.v1.DashboardService/UploadUserProfilePicture', {
    contentType: 'image/png',
    bytes: pngBytes.toString('base64'),
  });
  assert.equal(res.status, 200);
  assert.match(res.json.profilePictureUrl, /\/local\/profile\/avatar\?v=\d+$/);

  const imgRes = await fetch(res.json.profilePictureUrl, { headers: { authorization: headers.authorization } });
  assert.equal(imgRes.status, 200);
  const fetched = Buffer.from(await imgRes.arrayBuffer());
  assert.equal(Buffer.compare(fetched, pngBytes), 0);

  const badType = await rpc(base, headers, '/aiserver.v1.DashboardService/UploadUserProfilePicture', {
    contentType: 'image/svg+xml',
    bytes: Buffer.from('<svg/>').toString('base64'),
  });
  assert.equal(badType.status, 400);
});

test('#3 SearchGrokBotTranscripts searches transcript history and returns flat matches', async t => {
  const { base, headers } = await startHarness(t);
  const res = await rpc(base, headers, '/aiserver.v1.GrokBotService/SearchGrokBotTranscripts', {
    target: 'GROK_BOT_TRANSCRIPT_SEARCH_TARGET_MESSAGES',
    query: 'CrashLoopBackOff',
    limit: 10,
    agentId: 'bot-1',
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.complete, true);
  assert.equal(res.json.messageMatches.length, 1);
  assert.equal(res.json.messageMatches[0].agentId, 'bot-1');
  assert.equal(res.json.messageMatches[0].entryId, 'm-2');
  assert.equal(res.json.messageMatches[0].role, 'assistant');
  assert.match(res.json.messageMatches[0].snippet, /CrashLoopBackOff/);
});

test('#4 AcceptGrokBotAutomationSuggestion bridges to Host acceptAutomationSuggestion', async t => {
  const { base, headers } = await startHarness(t);
  const added = await rpc(base, headers, '/aiserver.v1.GrokBotService/AcceptGrokBotAutomationSuggestion', {
    agentId: 'bot-1',
    entryId: 'm-2',
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(added.status, 200);
  assert.equal(added.json.result, 'GROK_BOT_AUTOMATION_SUGGESTION_ACCEPT_RESULT_ADDED');
  assert.equal(added.json.automationId, 'auto-1');

  const notOffered = await rpc(base, headers, '/aiserver.v1.GrokBotService/AcceptGrokBotAutomationSuggestion', {
    agentId: 'bot-1',
    entryId: 'missing',
  });
  assert.equal(notOffered.status, 200);
  assert.equal(notOffered.json.result, 'GROK_BOT_AUTOMATION_SUGGESTION_ACCEPT_RESULT_NOT_OFFERED');
});

test('#5 & #6 Skill CRUD, version history revisions, rollback, and reference item removal', async t => {
  const { base, headers, app } = await startHarness(t);

  // Add skill
  const add = await rpc(base, headers, '/aiserver.v1.GrokBotService/AddGrokBotAgentSkill', {
    agentId: 'bot-1',
    name: 'deploy-check',
    description: 'Check deploy health',
    content: '# v1 body\ncheck /health',
  });
  assert.equal(add.status, 200);
  assert.equal(add.json.skill.name, 'deploy-check');

  // Update skill
  const upd = await rpc(base, headers, '/aiserver.v1.GrokBotService/UpdateGrokBotAgentSkill', {
    agentId: 'bot-1',
    name: 'deploy-check',
    description: 'Check deploy health v2',
    content: '# v2 body\ncheck /ready',
  });
  assert.equal(upd.status, 200);

  // List revisions
  const hist = await rpc(base, headers, '/aiserver.v1.GrokBotService/ListGrokBotSkillRevisions', {
    agentId: 'bot-1',
    name: 'deploy-check',
  });
  assert.equal(hist.status, 200);
  assert.equal(hist.json.revisions.length, 2);
  const latestUpdateRev = hist.json.revisions[0];
  const initialCreateRev = hist.json.revisions[1];
  assert.equal(initialCreateRev.created, true);

  // Revert latest update -> restores v1 body!
  const revertUpdate = await rpc(base, headers, '/aiserver.v1.GrokBotService/RevertGrokBotSkill', {
    agentId: 'bot-1',
    name: 'deploy-check',
    revisionId: latestUpdateRev.id,
    skillVersion: latestUpdateRev.resultVersion,
  });
  assert.equal(revertUpdate.status, 200);
  assert.equal(revertUpdate.json.removed, false);
  assert.equal(revertUpdate.json.skill.body, '# v1 body\ncheck /health');

  // Revert initial creation -> removes skill!
  const revertCreate = await rpc(base, headers, '/aiserver.v1.GrokBotService/RevertGrokBotSkill', {
    agentId: 'bot-1',
    name: 'deploy-check',
    revisionId: initialCreateRev.id,
    skillVersion: initialCreateRev.resultVersion,
  });
  assert.equal(revertCreate.status, 200);
  assert.equal(revertCreate.json.removed, true);

  const listAfter = await rpc(base, headers, '/aiserver.v1.GrokBotService/ListGrokBotAgentSkills', {
    agentId: 'bot-1',
  });
  assert.equal(listAfter.json.skills.length, 0);

  // #6 Bot reference removal
  await app.skillRevisions.setReferences('bot-1', [
    { id: 'ref-1', title: 'Runbook', url: 'https://example.com/rb' },
    { id: 'ref-2', title: 'Spec', url: 'https://example.com/spec' },
  ]);
  const remRef = await rpc(base, headers, '/aiserver.v1.GrokBotService/RemoveGrokBotAgentReferenceItem', {
    agentId: 'bot-1',
    itemId: 'ref-1',
  });
  assert.equal(remRef.status, 200);
  assert.deepEqual(remRef.json.references.map(r => r.id), ['ref-2']);
});

test('#8 Canvas/Pages RPCs: metadata, payload, slug address, connector action, automation trigger', async t => {
  const { dir, base, headers } = await startHarness(t);
  const store = new CanvasStore(dir, {
    compile: async source => ({ ok: true, code: `console.log(${JSON.stringify(source)})` }),
  });
  const created = await store.write({
    agentId: 'bot-1',
    title: 'Cluster Status',
    source: 'export default function App(){return null}',
  });
  assert.equal(created.ok, true);
  const canvasId = created.meta.id;

  const list = await rpc(base, headers, '/aiserver.v1.DashboardService/ListUserCanvases', { pageSize: 10 });
  assert.equal(list.status, 200);
  assert.equal(list.json.canvases.length, 1);
  assert.equal(list.json.canvases[0].canvasId, canvasId);

  const setSlug = await rpc(base, headers, '/aiserver.v1.DashboardService/SetPageAddress', {
    storeId: 'rokbot',
    canvasId,
    slug: 'cluster-status',
  });
  assert.equal(setSlug.status, 200);
  assert.equal(setSlug.json.slug, 'cluster-status');

  const resolved = await rpc(base, headers, '/aiserver.v1.DashboardService/ResolvePageAddress', {
    slug: 'cluster-status',
    apex: 'rokbot.local',
  });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.json.canvasId, canvasId);

  const payload = await rpc(base, headers, '/aiserver.v1.DashboardService/GetCanvasPayload', {
    storeId: 'rokbot',
    canvasId,
  });
  assert.equal(payload.status, 200);
  const decodedJs = zlib.gunzipSync(Buffer.from(payload.json.renderBundleGzip, 'base64')).toString('utf8');
  assert.match(decodedJs, /Cluster Status|App/);

  const actionRes = await rpc(base, headers, '/aiserver.v1.DashboardService/RunCanvasConnectorAction', {
    storeId: 'rokbot',
    canvasId,
    agentId: 'bot-1',
    tool: 'restart_pod',
    slotValueJson: '{"pod":"api-1"}',
  });
  assert.equal(actionRes.status, 200);
  assert.equal(actionRes.json.outcome, 'OUTCOME_DONE');
  assert.match(actionRes.json.resultJson, /restart_pod/);

  const autoRun = await rpc(base, headers, '/aiserver.v1.GrokBotService/RunGrokBotAgentAutomationFromPage', {
    agentId: 'bot-1',
    automationId: 'auto-99',
  });
  assert.equal(autoRun.status, 200);
  assert.equal(autoRun.json.runId, 'run-auto-99');
});

test('#9 Mini-App PublishApp, tar-slip rejection, visibility, and /apps/<slug> HTTP serving', async t => {
  const { base, headers } = await startHarness(t);

  // Reject path traversal & symlink in tar.gz
  assert.throws(() => extractSafeTarGz(buildTarGz([{ name: '../evil.txt', content: 'pwn' }])), /Path traversal/);
  assert.throws(() => extractSafeTarGz(buildTarGz([{ name: 'link', content: '', typeFlag: '2' }])), /Unsupported or unsafe/);

  const archiveTarGz = buildTarGz([
    { name: 'index.html', content: '<!doctype html><h1>Hello MiniApp</h1>' },
    { name: 'app.js', content: 'console.log("ok");' },
  ]).toString('base64');

  const pub = await rpc(base, headers, '/aiserver.v1.AppPublishService/PublishApp', {
    slug: 'hello-app',
    archiveTarGz,
    visibility: 'APP_VISIBILITY_PRIVATE',
  });
  assert.equal(pub.status, 200);
  assert.equal(pub.json.slug, 'hello-app');
  assert.equal(pub.json.step, 'APP_PUBLISH_STEP_DONE');

  // Private app: anonymous request gets 404, owner gets 200
  const anonPriv = await fetch(`${base}/apps/hello-app/index.html`);
  assert.equal(anonPriv.status, 404);
  const ownerPriv = await fetch(`${base}/apps/hello-app/index.html`, { headers: { authorization: headers.authorization } });
  assert.equal(ownerPriv.status, 200);
  assert.match(await ownerPriv.text(), /Hello MiniApp/);

  // Make public -> anonymous gets 200
  const upd = await rpc(base, headers, '/aiserver.v1.AppPublishService/UpdateApp', {
    slug: 'hello-app',
    visibility: 'APP_VISIBILITY_PUBLIC',
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.app.visibility, 'APP_VISIBILITY_PUBLIC');

  const anonPub = await fetch(`${base}/apps/hello-app/`);
  assert.equal(anonPub.status, 200);
  assert.match(await anonPub.text(), /Hello MiniApp/);
});
