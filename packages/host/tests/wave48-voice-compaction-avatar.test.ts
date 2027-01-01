import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { compactMessagesInPlaceForOverflow } from '../src/kernel/compaction.js';
import { ChatHistory } from '../src/kernel/chat-history.js';
import {
  BackgroundJobManager,
  SummarizationOrchestrator,
  TurnStateHandle,
  TurnSteerController,
  TurnVerificationTracker,
} from '../src/kernel/engine/index.js';
import { ProviderError } from '../src/kernel/providers/index.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { SummaryStreams } from '../src/kernel/summary-streams.js';
import { TurnDelivery } from '../src/kernel/turn-delivery.js';
import { createTurnRetries } from '../src/kernel/turn-retry.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { MAX_TICKETS_PER_USER } from '../src/server/voice/stream-tickets.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function extractTicketFromStreamUrl(streamUrl: string): string {
  const url = new URL(streamUrl, 'http://localhost');
  return url.searchParams.get('ticket') ?? '';
}

function deferred<T = string>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Wave 48-H: Cross-user voice stream isolation, compaction AbortSignal propagation, and async HTTP avatars', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootServerWithUsers() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w48-'));
    const server: HostServer = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxGuiEnabled: false,
      hostBoxWorkspaceDir: path.join(dataDir, 'workspace'),
    });
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123',
    });
    const member = server.auth.createUser({
      username: 'member1',
      displayName: 'Member One',
      password: 'member-password-123',
      role: 'member',
    });
    server.db.setUserQuota(member.id, { mediaRpmLimit: 200 });
    await server.start(false);

    const adminSession = server.auth.login(
      { username: 'admin', password: 'admin-password-123', deviceName: 'AdminDesk', platform: 'desktop' },
      server.url,
    );
    const memberSession = server.auth.login(
      { username: 'member1', password: 'member-password-123', deviceName: 'MemberDesk', platform: 'desktop' },
      server.url,
    );

    const now = Date.now();
    const memberBotId = 'member-bot-1';
    server.db.insertAgent({
      id: memberBotId,
      ownerUserId: member.id,
      name: 'Member Bot',
      title: 'Member Bot',
      description: '',
      instructions: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: '#3B82F6',
      avatarStyle: 'orb',
      isActive: false,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: now,
      lastActivityAtMs: now,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    });

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    return {
      dataDir,
      server,
      admin,
      adminToken: adminSession.token,
      member,
      memberToken: memberSession.token,
      memberBotId,
    };
  }

  describe('1. Cross-user DoS isolation on speech & replay stream tickets', () => {
    it('isolates VoiceGateway speech and replay tickets by caller userId', async () => {
      const { server, admin, adminToken, member, memberToken, memberBotId } = await bootServerWithUsers();

      // Direct VoiceGateway method checks
      const directSpeech = server.voice.createSpeechStream({ text: 'Direct speech', userId: admin.id });
      const directSpeechTicket = extractTicketFromStreamUrl(directSpeech.streamUrl);
      expect(server.voice.getStreamTicket(directSpeechTicket)?.userId).toBe(admin.id);

      const directReplaySync = server.voice.createReplayStream({
        agentId: 'main',
        speaker: 'assistant',
        text: 'Direct sync replay',
        userId: admin.id,
      });
      const directReplaySyncTicket = extractTicketFromStreamUrl(directReplaySync.streamUrl);
      expect(server.voice.getStreamTicket(directReplaySyncTicket)?.userId).toBe(admin.id);

      const directReplayAsync = await server.voice.createReplayStreamAsync({
        agentId: 'main',
        speaker: 'assistant',
        text: 'Direct async replay',
        userId: member.id,
      });
      const directReplayAsyncTicket = extractTicketFromStreamUrl(directReplayAsync.streamUrl);
      expect(server.voice.getStreamTicket(directReplayAsyncTicket)?.userId).toBe(member.id);

      // Fill admin's speech stream quota (32 live tickets) via POST /local/audio/speech/stream
      const adminSpeechTickets: string[] = [];
      for (let i = 0; i < MAX_TICKETS_PER_USER; i += 1) {
        const res = await fetch(`${server.url}/local/audio/speech/stream`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: `Admin speech line ${i}`, agentId: 'main' }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: true; streamUrl: string };
        const ticket = extractTicketFromStreamUrl(body.streamUrl);
        adminSpeechTickets.push(ticket);
        expect(server.voice.getStreamTicket(ticket)?.userId).toBe(admin.id);
      }

      // Member creates speech streams: must NOT evict or abort any of admin's active tickets
      const memberSpeechRes = await fetch(`${server.url}/local/audio/speech/stream`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Member speech line', agentId: memberBotId }),
      });
      expect(memberSpeechRes.status).toBe(200);
      const memberSpeechBody = (await memberSpeechRes.json()) as { ok: true; streamUrl: string };
      const memberSpeechTicket = extractTicketFromStreamUrl(memberSpeechBody.streamUrl);
      expect(server.voice.getStreamTicket(memberSpeechTicket)?.userId).toBe(member.id);

      for (const ticket of adminSpeechTickets) {
        const entry = server.voice.getStreamTicket(ticket);
        expect(entry).not.toBeNull();
        expect(entry?.userId).toBe(admin.id);
        if (entry?.kind === 'live') {
          expect(entry.buffer.abortController.signal.aborted).toBe(false);
        }
      }

      // Admin creating one more speech ticket evicts only admin's oldest ticket, leaving member's untouched
      const adminExtraRes = await fetch(`${server.url}/local/audio/speech/stream`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Admin overflow speech', agentId: 'main' }),
      });
      expect(adminExtraRes.status).toBe(200);
      expect(server.voice.getStreamTicket(adminSpeechTickets[0]!)).toBeNull();
      expect(server.voice.getStreamTicket(memberSpeechTicket)?.userId).toBe(member.id);
    });

    it('isolates POST /local/voice/replay/stream tickets per caller userId', async () => {
      const { server, admin, adminToken, member, memberToken, memberBotId } = await bootServerWithUsers();

      // Fill member's replay quota (32 tickets)
      const memberReplayTickets: string[] = [];
      for (let i = 0; i < MAX_TICKETS_PER_USER; i += 1) {
        const res = await fetch(`${server.url}/local/voice/replay/stream`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId: memberBotId, speaker: 'assistant', text: `Member replay ${i}` }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: true; streamUrl: string };
        const ticket = extractTicketFromStreamUrl(body.streamUrl);
        memberReplayTickets.push(ticket);
        expect(server.voice.getStreamTicket(ticket)?.userId).toBe(member.id);
      }

      // Admin creates replay streams: must NOT evict or abort any of member's tickets
      const adminReplayRes = await fetch(`${server.url}/local/voice/replay/stream`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'main', speaker: 'assistant', text: 'Admin replay line' }),
      });
      expect(adminReplayRes.status).toBe(200);
      const adminReplayBody = (await adminReplayRes.json()) as { ok: true; streamUrl: string };
      const adminReplayTicket = extractTicketFromStreamUrl(adminReplayBody.streamUrl);
      expect(server.voice.getStreamTicket(adminReplayTicket)?.userId).toBe(admin.id);

      for (const ticket of memberReplayTickets) {
        const entry = server.voice.getStreamTicket(ticket);
        expect(entry).not.toBeNull();
        expect(entry?.userId).toBe(member.id);
        if (entry?.kind === 'live') {
          expect(entry.buffer.abortController.signal.aborted).toBe(false);
        }
      }
    });
  });

  describe('2. AbortSignal propagation into compactMessagesInPlaceForOverflow, turn-retry, and worker-loop', () => {
    function buildSampleMessages(): ChatMessage[] {
      return [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Turn 1 question' },
        { role: 'assistant', content: 'Turn 1 answer' },
        { role: 'user', content: 'Turn 2 question' },
        { role: 'assistant', content: 'Turn 2 answer' },
        { role: 'user', content: 'Turn 3 question' },
      ];
    }

    it('returns null immediately if signal is already aborted and cancels in-flight summarizeNow on abort', async () => {
      const summarizer = new SummarizationOrchestrator();
      const summarizeSpy = vi.spyOn(summarizer, 'summarizeNow');

      const preAborted = new AbortController();
      preAborted.abort();
      const resPre = await compactMessagesInPlaceForOverflow({
        agentId: 'main',
        messages: buildSampleMessages(),
        attempt: 1,
        summarizer,
        useLlm: true,
        signal: preAborted.signal,
        streamSummaryFn: vi.fn(async () => 'should not run'),
      });
      expect(resPre).toBeNull();
      expect(summarizeSpy).not.toHaveBeenCalled();

      // In-flight abort cancels summarizeNow promptly without waiting for timeout
      const inFlightCtrl = new AbortController();
      const gate = deferred<string>();
      let seenSignal: AbortSignal | undefined;
      let sawAbortEvent = false;
      const streamSummaryFn = vi.fn(async (p: { signal: AbortSignal }) => {
        seenSignal = p.signal;
        p.signal.addEventListener('abort', () => {
          sawAbortEvent = true;
        }, { once: true });
        return gate.promise;
      });

      const pending = compactMessagesInPlaceForOverflow({
        agentId: 'main',
        messages: buildSampleMessages(),
        attempt: 1,
        summarizer,
        useLlm: true,
        signal: inFlightCtrl.signal,
        streamSummaryFn,
      });

      await vi.waitFor(() => expect(streamSummaryFn).toHaveBeenCalledTimes(1));
      expect(seenSignal?.aborted).toBe(false);
      inFlightCtrl.abort();

      const resAborted = await pending;
      expect(resAborted).toBeNull();
      expect(sawAbortEvent).toBe(true);
      expect(seenSignal?.aborted).toBe(true);
      expect(summarizeSpy).toHaveBeenCalledWith(expect.objectContaining({ signal: inFlightCtrl.signal }));
    });

    it('turn-retry.tryOverflow forwards turn signal into compactMessagesInPlaceForOverflow and aborts cleanly', async () => {
      const { server, admin } = await bootServerWithUsers();
      const conv = server.db.getAgentRecord('main')!;
      const bus = new EventBus(server.db);
      const summarizer = new SummarizationOrchestrator();
      const summaries = new SummaryStreams(server.db, server.router);
      const gate = deferred<string>();
      let seenSignal: AbortSignal | undefined;
      vi.spyOn(summaries, 'streamSummaryText').mockImplementation(async (p) => {
        seenSignal = p.signal;
        return gate.promise;
      });

      const ctrl = new AbortController();
      const turnSteer = new TurnSteerController();
      const backgroundJobs = new BackgroundJobManager();
      const turnState = new TurnStateHandle({ maxSteps: 8 });
      const messages = buildSampleMessages();
      const delivery = new TurnDelivery({
        db: server.db,
        bus,
        convId: conv.id,
        ownerUserId: admin.id,
        speaker: conv,
        turnId: 'turn-1',
        history: new ChatHistory(server.db, server.router, () => false),
      });
      const retries = createTurnRetries(
        {
          db: server.db,
          bus,
          turnSteer,
          history: new ChatHistory(server.db, server.router, () => false),
          summaries,
          summarizer,
          backgroundJobs,
          listSubagents: () => [],
          isDemoLlmMode: () => false,
          invalidateSentPrefixState: () => {},
        },
        {
          conversation: conv,
          speaker: conv,
          signal: ctrl.signal,
          messages,
          turnToolNamesUsed: [],
          addReminder: (m) => messages.push(m),
          steerHandle: null,
          turnState,
          delivery,
          verificationTracker: new TurnVerificationTracker(),
          isSilenceAllowedTurn: false,
        },
      );

      const overflowPromise = retries.tryOverflow(
        new ProviderError('maximum context length exceeded', 400, false),
        'maximum context length exceeded',
        {
          providerId: 'p1',
          profileId: 'prof1',
          model: 'm1',
          contextWindowTokens: 128_000,
          summaryThresholdTokens: 96_000,
          contextMode: 'auto',
        },
      );
      expect(overflowPromise).toBeDefined();
      await vi.waitFor(() => expect(seenSignal).toBeDefined());
      expect(seenSignal?.aborted).toBe(false);

      ctrl.abort();
      const compacted = await overflowPromise;
      expect(compacted).toBeNull();
      expect(seenSignal?.aborted).toBe(true);
    });

    it('WorkerLoop forwards ctx.signal at pre-step resume, in-loop pre-request, and overflow retry compaction sites', async () => {
      const { server, admin } = await bootServerWithUsers();
      vi.spyOn(server.kernel, 'isDemoLlmMode').mockReturnValue(false);
      const candidate = {
        ...server.router.resolveCandidates('main')[0]!,
        contextWindowTokens: 1000,
        summaryThresholdTokens: 700,
        contextMode: 'auto' as const,
      };
      vi.spyOn(server.router, 'snapshotRoute').mockReturnValue({
        orderedItems: [{ profileId: candidate.profileId, providerId: candidate.providerId, model: candidate.model }],
      } as never);
      vi.spyOn(server.router, 'resolveCandidates').mockReturnValue([candidate]);

      const heavyMessages: ChatMessage[] = Array.from({ length: 10 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `Heavy payload ${idx}: ` + 'X'.repeat(420),
      }));

      // 1) Pre-step resume compaction (> 70% window)
      {
        const gate = deferred<string>();
        let workerId = '';
        const summarySpy = vi.spyOn(server.kernel.summaries, 'streamSummaryText').mockImplementation(async (p) => {
          p.signal.addEventListener('abort', () => gate.resolve(''), { once: true });
          setImmediate(() => {
            if (workerId) server.kernel.subagents.abortSubagent(workerId);
          });
          return gate.promise;
        });
        const handle = server.kernel.workerLoop.executeSubagentLoop({
          parentAgentId: 'main',
          conversationAgentId: 'main',
          userId: admin.id,
          prompt: 'Resume heavy task',
          subagentType: 'generalPurpose',
          resumeMessages: heavyMessages,
          background: true,
        });
        workerId = handle.record.id;
        const result = await handle.promise;
        expect(summarySpy).toHaveBeenCalledTimes(1);
        expect(result.ok).toBe(false);
        expect(server.kernel.subagents.getSubagent(workerId)?.status).toBe('aborted');
        summarySpy.mockRestore();
      }

      // 2) In-loop pre-request compaction (> 78% window)
      {
        const gate = deferred<string>();
        let workerId = '';
        const streamSpy = vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* () {
          yield {
            candidate,
            event: { type: 'tool-call', call: { id: 'tc-1', name: 'ListNotes', arguments: {} } },
          } as const;
          yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
        });
        const execSpy = vi.spyOn(server.kernel.tools, 'execute').mockResolvedValue({
          output: { text: 'Y'.repeat(3000) },
        });
        const summarySpy = vi.spyOn(server.kernel.summaries, 'streamSummaryText').mockImplementation(async (p) => {
          p.signal.addEventListener('abort', () => gate.resolve(''), { once: true });
          setImmediate(() => {
            if (workerId) server.kernel.subagents.abortSubagent(workerId);
          });
          return gate.promise;
        });
        const handle = server.kernel.workerLoop.executeSubagentLoop({
          parentAgentId: 'main',
          conversationAgentId: 'main',
          userId: admin.id,
          prompt: 'Trigger step 2 pre-request compaction',
          subagentType: 'generalPurpose',
          resumeMessages: [
            { role: 'user', content: 'Earlier user message' },
            { role: 'assistant', content: 'Earlier assistant message' },
          ],
          background: true,
        });
        workerId = handle.record.id;
        const result = await handle.promise;
        expect(summarySpy).toHaveBeenCalledTimes(1);
        expect(result.ok).toBe(false);
        expect(server.kernel.subagents.getSubagent(workerId)?.status).toBe('aborted');
        summarySpy.mockRestore();
        streamSpy.mockRestore();
        execSpy.mockRestore();
      }

      // 3) Overflow catch retry compaction (provider throws context-length error)
      {
        const gate = deferred<string>();
        let workerId = '';
        const streamSpy = vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* () {
          throw new ProviderError('maximum context length exceeded', 400, false);
        });
        const summarySpy = vi.spyOn(server.kernel.summaries, 'streamSummaryText').mockImplementation(async (p) => {
          p.signal.addEventListener('abort', () => gate.resolve(''), { once: true });
          setImmediate(() => {
            if (workerId) server.kernel.subagents.abortSubagent(workerId);
          });
          return gate.promise;
        });
        const handle = server.kernel.workerLoop.executeSubagentLoop({
          parentAgentId: 'main',
          conversationAgentId: 'main',
          userId: admin.id,
          prompt: 'Trigger provider overflow',
          subagentType: 'generalPurpose',
          resumeMessages: [
            { role: 'user', content: 'Turn 1 user' },
            { role: 'assistant', content: 'Turn 1 assistant' },
            { role: 'user', content: 'Turn 2 user' },
          ],
          background: true,
        });
        workerId = handle.record.id;
        const result = await handle.promise;
        expect(summarySpy).toHaveBeenCalledTimes(1);
        expect(result.ok).toBe(false);
        expect(server.kernel.subagents.getSubagent(workerId)?.status).toBe('aborted');
        streamSpy.mockRestore();
      }
    });
  });

  describe('3. Clean avatar cache & async toAgentSummaryAsync / GET /local/agents', () => {
    it('keeps sync db.toAgentSummary immediate on fs.unlinkSync and shares cache with async helpers', async () => {
      const { server } = await bootServerWithUsers();
      const avatarDir = path.join(server.db.agentsDir, 'main');
      fs.mkdirSync(avatarDir, { recursive: true });
      const avatarPath = path.join(avatarDir, 'avatar.png');
      fs.writeFileSync(avatarPath, PNG_1X1);
      server.db.updateAgentFields('main', { avatarPath, avatarVersion: 5 });

      const rec = server.db.getAgentRecord('main')!;
      const asyncSummary = await server.db.toAgentSummaryAsync(rec, false);
      expect(asyncSummary.avatarDataUrl).toBe(`data:image/png;base64,${PNG_1X1.toString('base64')}`);
      expect(asyncSummary.avatarUrl).toContain('/avatars/main?v=5');

      // Sync call hits shared (mtimeMs, size) cache without calling readFileSync
      const readSyncSpy = vi.spyOn(fs, 'readFileSync');
      const syncSummary = server.db.toAgentSummary(rec, false);
      expect(syncSummary.avatarDataUrl).toBe(asyncSummary.avatarDataUrl);
      expect(readSyncSpy).not.toHaveBeenCalled();

      // Immediate external fs.unlinkSync is reflected right away on both sync and async paths
      fs.unlinkSync(avatarPath);
      const afterUnlinkSync = server.db.toAgentSummary(rec, false);
      expect(afterUnlinkSync.avatarDataUrl).toBeNull();
      expect(afterUnlinkSync.avatarUrl).toBeNull();
      expect(afterUnlinkSync.avatarVersion).toBeNull();

      const afterUnlinkAsync = await server.db.toAgentSummaryAsync(rec, false);
      expect(afterUnlinkAsync.avatarDataUrl).toBeNull();
      expect(afterUnlinkAsync.avatarUrl).toBeNull();
    });

    it('wires GET /local/agents, GET /local/agents/:id, PATCH /local/agents/:id, and /api/listAgents with zero sync statSync/readFileSync', async () => {
      const { server, adminToken } = await bootServerWithUsers();
      const avatarDir = path.join(server.db.agentsDir, 'main');
      fs.mkdirSync(avatarDir, { recursive: true });
      const avatarPath = path.join(avatarDir, 'avatar.png');
      fs.writeFileSync(avatarPath, PNG_1X1);
      server.db.updateAgentFields('main', { avatarPath, avatarVersion: 7 });

      const statSyncSpy = vi.spyOn(fs, 'statSync');
      const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');

      // GET /local/agents (full avatars)
      const listRes = await fetch(`${server.url}/local/agents`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        ok: true;
        agents: Array<{ id: string; avatarDataUrl: string | null; avatarUrl: string | null }>;
      };
      expect(listBody.ok).toBe(true);
      const mainFromList = listBody.agents.find((a) => a.id === 'main');
      expect(mainFromList?.avatarDataUrl).toBe(`data:image/png;base64,${PNG_1X1.toString('base64')}`);
      expect(mainFromList?.avatarUrl).toContain('/avatars/main?v=7');

      // GET /local/agents with x-sand-slim-avatars: 1
      const slimRes = await fetch(`${server.url}/local/agents`, {
        headers: { Authorization: `Bearer ${adminToken}`, 'x-sand-slim-avatars': '1' },
      });
      expect(slimRes.status).toBe(200);
      const slimBody = (await slimRes.json()) as {
        ok: true;
        agents: Array<{ id: string; avatarDataUrl: string | null; avatarUrl: string | null }>;
      };
      const mainSlim = slimBody.agents.find((a) => a.id === 'main');
      expect(mainSlim?.avatarDataUrl).toBeNull();
      expect(mainSlim?.avatarUrl).toContain('/avatars/main?v=7');

      // GET /local/agents/:id
      const getRes = await fetch(`${server.url}/local/agents/main`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(getRes.status).toBe(200);
      const getBody = (await getRes.json()) as {
        ok: true;
        agent: { id: string; avatarDataUrl: string | null; avatarUrl: string | null };
      };
      expect(getBody.agent.id).toBe('main');
      expect(getBody.agent.avatarDataUrl).toBe(`data:image/png;base64,${PNG_1X1.toString('base64')}`);

      // PATCH /local/agents/:id
      const patchRes = await fetch(`${server.url}/local/agents/main`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Updated Title' }),
      });
      expect(patchRes.status).toBe(200);

      // RPC /api/listAgents and /api/getAgent
      const rpcListRes = await fetch(`${server.url}/api/listAgents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(rpcListRes.status).toBe(200);

      const rpcGetRes = await fetch(`${server.url}/api/getAgent`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'main' }),
      });
      expect(rpcGetRes.status).toBe(200);

      expect(statSyncSpy).not.toHaveBeenCalled();
      expect(readFileSyncSpy).not.toHaveBeenCalled();
    });
  });
});
