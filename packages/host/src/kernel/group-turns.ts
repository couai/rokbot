import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import {
  arbitrateUnmentionedGroupSpeakers,
  groupRelayNotice,
  type GroupOrchestrator,
  isSilentGroupReply,
  planWaveBatches,
  runOrderedWave,
} from './group-orchestrator.js';
import type { PromptRole } from './prompt-assembler.js';
import type { Usage } from './providers/types.js';
import type { ModelRouter } from './router.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { TurnGeneration, TurnLifecycle } from './turn-lifecycle.js';
import type { GroupRelay, TurnOptions } from './turn-options.js';

interface GroupTurnsDeps {
  db: Pick<HostDatabase, 'listBotPostsAfterSeq' | 'getTranscriptTail' | 'nextSeq'>;
  router: Pick<ModelRouter, 'resolveDecisionProvider' | 'recordDecisionLog'>;
  groupOrchestrator: GroupOrchestrator;
  turns: Pick<TurnLifecycle, 'queued'>;
  pendingWorkLedger: Pick<PendingWorkLedger, 'beginTurn' | 'setTurnSpeakers'>;
  isDemoLlmMode: () => boolean;
  runBotLoop: (
    conversation: AgentRecord, speaker: AgentRecord, userId: string, requestId: string,
    turn: TurnGeneration, isGroup: boolean, regeneratedFromEntryId?: string, turnOpts?: TurnOptions,
  ) => Promise<Usage>;
  executeTurn: (
    agentId: string, userId: string, promptText: string, regeneratedFromEntryId?: string, turnOpts?: TurnOptions,
  ) => Promise<void>;
}

/** Schedule ordered speaker waves and yield unfinished relays to the conversation queue. */
export class GroupTurns {
  constructor(private readonly deps: GroupTurnsDeps) {}

  /** The members a group turn starts with. Empty when the ones it was meant for are gone or done. */
  private async resolveFirstGroupWave(
    group: AgentRecord,
    promptText: string,
    signal: AbortSignal,
    turnOpts?: TurnOptions,
  ): Promise<{ wave: Array<{ speaker: AgentRecord; hop: number; addressedBy: string[] }>; silentSkip: boolean }> {
    const relay = turnOpts?.groupRelay;
    if (relay) {
      const postedSince = new Set(this.deps.db.listBotPostsAfterSeq(group.id, relay.afterSeq).map((post) => post.authorId));
      const wave = relay.wave.flatMap(({ speakerId, hop, addressedBy }) =>
        postedSince.has(speakerId)
          ? []
          : this.deps.groupOrchestrator.selectMembers(group, [speakerId]).map((speaker) => ({ speaker, hop, addressedBy })),
      );
      return { wave, silentSkip: false };
    }
    if (turnOpts?.groupSpeakerIds) {
      const speakers = this.deps.groupOrchestrator.selectMembers(group, turnOpts.groupSpeakerIds);
      return { wave: speakers.map((speaker) => ({ speaker, hop: 1, addressedBy: [] })), silentSkip: false };
    }
    const meta = this.deps.groupOrchestrator.selectInitialSpeakersWithMeta(group, promptText);
    let chosenSpeakers = meta.speakers;
    if (!meta.explicit && meta.members.length > 0 && !this.deps.isDemoLlmMode()) {
      const gate = await this.deps.router.resolveDecisionProvider({ scenario: 'decisionGate' }).catch(() => null);
      if (gate && gate.provider.kind !== 'openai-moderation') {
        const recentContext = this.deps.db
          .getTranscriptTail(group.id, undefined, 48)
          .entries.filter(
            (e) =>
              !(e as { branched?: boolean }).branched &&
              (e.kind === 'message' || e.kind === 'send-message' || e.kind === 'user-attachment'),
          )
          .slice(-6)
          .map((e) => {
            const msg = e as {
              kind?: string;
              role?: string;
              content?: unknown;
              message?: { content?: unknown };
              author?: { name?: string };
              caption?: unknown;
              file_name?: unknown;
              fileName?: unknown;
              name?: unknown;
              file_path?: unknown;
              filePath?: unknown;
              path?: unknown;
              mime_type?: unknown;
              mimeType?: unknown;
              attachments?: unknown;
              attachment?: unknown;
            };
            const who = msg.author?.name || msg.role || (msg.kind === 'user-attachment' ? 'user' : 'member');
            if (msg.kind === 'user-attachment') {
              const extractAttLabel = (rec: {
                fileName?: unknown;
                file_name?: unknown;
                name?: unknown;
                filePath?: unknown;
                file_path?: unknown;
                path?: unknown;
                mimeType?: unknown;
                mime_type?: unknown;
              }): string | undefined => {
                const fn =
                  (typeof rec.file_name === 'string' && rec.file_name.trim()) ||
                  (typeof rec.fileName === 'string' && rec.fileName.trim()) ||
                  (typeof rec.name === 'string' && rec.name.trim()) ||
                  '';
                if (fn) return fn;
                const fp =
                  (typeof rec.file_path === 'string' && rec.file_path.trim()) ||
                  (typeof rec.filePath === 'string' && rec.filePath.trim()) ||
                  (typeof rec.path === 'string' && rec.path.trim()) ||
                  '';
                if (fp) {
                  const base = fp.split(/[/\\]/).pop()?.trim();
                  if (base) return base;
                }
                return (
                  (typeof rec.mime_type === 'string' && rec.mime_type.trim()) ||
                  (typeof rec.mimeType === 'string' && rec.mimeType.trim()) ||
                  undefined
                );
              };
              const flatName = extractAttLabel(msg);
              const nestedList = Array.isArray(msg.attachments)
                ? msg.attachments
                : msg.attachment && typeof msg.attachment === 'object' && !Array.isArray(msg.attachment)
                  ? [msg.attachment]
                  : [];
              const nestedNames = nestedList
                .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object' && !Array.isArray(a)))
                .map((a) => extractAttLabel(a) || 'file')
                .join(', ');
              const names = nestedNames || flatName || 'attachment';
              const cap = typeof msg.caption === 'string' ? msg.caption.trim() : '';
              const txt = typeof msg.content === 'string' ? msg.content.trim() : '';
              const body = [cap || txt, `[Attachment: ${names}]`].filter(Boolean).join(' ');
              return `${who}: ${body.slice(0, 200)}`;
            }
            const rawText = typeof msg.content === 'string'
              ? msg.content
              : typeof msg.message?.content === 'string'
                ? msg.message.content
                : '';
            return `${who}: ${rawText.slice(0, 200)}`;
          })
          .join('\n');
        const arb = await arbitrateUnmentionedGroupSpeakers(gate.provider, {
          members: meta.members,
          promptText,
          recentContext,
          signal,
        });
        this.deps.router.recordDecisionLog({
          agentId: group.id,
          scenario: 'groupArbitration',
          providerId: gate.providerId,
          model: gate.model,
          ok: arb.action !== 'fallback',
          label: arb.label,
          ...(arb.latencyMs !== undefined ? { latencyMs: arb.latencyMs } : {}),
        });
        if (arb.action === 'silent') {
          return { wave: [], silentSkip: true };
        }
        if (arb.action === 'speak' && arb.speakers.length > 0) {
          chosenSpeakers = arb.speakers;
        }
      }
    }
    return { wave: chosenSpeakers.map((speaker) => ({ speaker, hop: 1, addressedBy: [] })), silentSkip: false };
  }

  async runGroupSpeakers(
    group: AgentRecord,
    userId: string,
    promptText: string,
    requestId: string,
    turn: TurnGeneration,
    regeneratedFromEntryId?: string,
    turnOpts?: TurnOptions,
  ): Promise<Usage> {
    const { signal } = turn;
    turn.assertLive();
    const first = await this.resolveFirstGroupWave(group, promptText, signal, turnOpts);
    let currentWave = first.wave;
    const agg: Usage = { input: 0, output: 0, cacheRead: 0, reasoning: 0 };
    if (first.silentSkip) {
      return agg;
    }
    if (currentWave.length === 0) {
      if (turnOpts?.groupRelay || turnOpts?.groupSpeakerIds) return agg;
      return this.deps.runBotLoop(group, group, userId, requestId, turn, true, regeneratedFromEntryId, turnOpts);
    }

    let totalPosts = turnOpts?.groupRelay?.posts ?? 0;
    let ranWave = false;

    while (currentWave.length > 0 && totalPosts < this.deps.groupOrchestrator.maxPostsPerTurn) {
      if (signal.aborted) break;
      // A relay can run for hours. Between two steps a waiting turn (a user message, usually) goes first
      // and the relay continues behind it. Every turn runs a wave before it yields, so two cannot stall.
      if (ranWave && this.deps.turns.queued(group.id) > 0) {
        this.continueGroupRelay(group.id, userId, promptText, turnOpts?.role, {
          wave: currentWave.map(({ speaker, hop, addressedBy }) => ({ speakerId: speaker.id, hop, addressedBy })),
          posts: totalPosts,
          afterSeq: this.deps.db.nextSeq(group.id) - 1,
        });
        return agg;
      }
      ranWave = true;
      if (turnOpts?.pendingWorkKey) {
        this.deps.pendingWorkLedger.setTurnSpeakers(
          turnOpts.pendingWorkKey,
          currentWave.map((item) => item.speaker.id),
        );
      }

      const nextWave: typeof currentWave = [];
      const notStarted = new Set(currentWave.map((item) => item.speaker.id));
      let wavePosts = 0;
      for (const batch of planWaveBatches(currentWave)) {
        if (signal.aborted || totalPosts >= this.deps.groupOrchestrator.maxPostsPerTurn) break;
        const remainingBudget = this.deps.groupOrchestrator.maxPostsPerTurn - totalPosts;
        const sliced = batch.slice(0, remainingBudget);
        for (const item of sliced) notStarted.delete(item.speaker.id);
        const batchStartSeq = this.deps.db.nextSeq(group.id) - 1;

        const results = await runOrderedWave(sliced, ({ speaker, addressedBy }) =>
          this.deps.runBotLoop(
            group,
            speaker,
            userId,
            requestId,
            turn,
            true,
            regeneratedFromEntryId,
            // The turn's own hidden prompt was for the members it started with.
            addressedBy.length > 0
              ? {
                  ...turnOpts,
                  hiddenPrompt: groupRelayNotice(addressedBy),
                  contextNotice: true,
                }
              : turnOpts,
          ),
        );
        const batchPosts = this.deps.db.listBotPostsAfterSeq(group.id, batchStartSeq);

        let firstWaveError: unknown;
        let anySucceededInWave = false;
        for (const res of results) {
          const { speaker, hop } = res.speaker;
          if (!res.ok) {
            if (firstWaveError === undefined) firstWaveError = res.error;
            continue;
          }
          anySucceededInWave = true;
          const u = res.value;
          agg.input += u.input;
          agg.output += u.output;
          agg.cacheRead = (agg.cacheRead ?? 0) + (u.cacheRead ?? 0);
          agg.reasoning = (agg.reasoning ?? 0) + (u.reasoning ?? 0);

          // Every post counts: a member may deliver an attachment or hand over and add a remark.
          const speakerPosts = batchPosts.filter(
            (post) => post.authorId === speaker.id && (!isSilentGroupReply(post.text) || Boolean(post.hasAttachments)),
          );
          if (speakerPosts.length === 0) continue;
          totalPosts += speakerPosts.length;
          wavePosts += speakerPosts.length;

          const authoredTexts = speakerPosts.map((post) => post.text).filter((t) => !isSilentGroupReply(t));
          const followUps = authoredTexts.length > 0
            ? this.deps.groupOrchestrator.extractFollowUpMentions(group, speaker.id, authoredTexts.join('\n'), hop)
            : [];
          for (const nextSpeaker of followUps) {
            // A member whose turn in this wave is still to come reads the message there.
            if (notStarted.has(nextSpeaker.id)) continue;
            const queued = nextWave.find((n) => n.speaker.id === nextSpeaker.id);
            if (queued) queued.addressedBy.push(speaker.name);
            else nextWave.push({ speaker: nextSpeaker, hop: hop + 1, addressedBy: [speaker.name] });
          }
        }
        if (!signal.aborted && wavePosts === 0 && !anySucceededInWave && firstWaveError !== undefined && nextWave.length === 0) {
          throw firstWaveError;
        }
      }
      currentWave = nextWave;
    }
    if (currentWave.length > 0 && !signal.aborted) {
      console.warn(
        `[rokbot-host] group ${group.id}: ${currentWave.length} member(s) still addressed after ${totalPosts} posts; waiting for the user`,
      );
    }
    return agg;
  }

  /** Queue the rest of a group relay behind the turns already waiting. */
  private continueGroupRelay(
    groupId: string,
    userId: string,
    promptText: string,
    role: PromptRole | undefined,
    groupRelay: GroupRelay,
  ): void {
    const pendingWorkKey = this.deps.pendingWorkLedger.beginTurn(
      groupId,
      `queued-${uuid().slice(0, 12)}`,
      promptText,
      Date.now(),
      {
        userId,
        role: role === 'automation' ? 'automation' : 'parent',
        speakerIds: groupRelay.wave.map((item) => item.speakerId),
      },
    );
    void this.deps.executeTurn(groupId, userId, promptText, undefined, { role, pendingWorkKey, groupRelay });
  }
}
