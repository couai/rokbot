import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  BenchCaseSpec, BenchCaseVerification, RecordedChatRequestBody, RecordedToolDef, WireRequestRecord,
} from '../types.js';
import { architectureTransportCases } from './architecture-transport.js';
import { architectureReliabilityCases } from './architecture-reliability.js';

function verify(caseId: string, checks: Array<[boolean, string, string]>, notes: string[],
  optimalSteps: number, finalAssistantText: string): BenchCaseVerification {
  const violations = checks.filter(([ok]) => !ok).map(([, code, message]) => ({
    caseId, severity: 'p1' as const, code, message,
  }));
  return {
    passed: !violations.length, score: 100 * (checks.length - violations.length) / checks.length,
    notes, violations, optimalSteps, finalAssistantText,
  };
}

function median(samples: number[]): number {
  if (!samples.length) return NaN;
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle]! + sorted[Math.floor((sorted.length - 1) / 2)]!) / 2;
}

const sustained: BenchCaseSpec = {
  id: 'sustained-16turn-cache-and-overhead',
  title: '16 轮连续对话的前缀命中与开销',
  description: 'Require a single stable wire trajectory, all 15 warm appends, and flat Host TTFT overhead.',
  dimension: 'cache_efficiency', suite: 'full', caseWeight: 1.5, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    const delay = 25;
    const overhead: number[] = [];
    const trajectory: WireRequestRecord[] = [];
    let completed = 0;
    let answer = '';
    ctx.setMockScript((_body, _index, wire) => ({
      text: 'Received ' + (wire.lastUserText.match(/sample-\d+/)?.[0] ?? 'unknown'),
      ttftDelayMs: delay,
    }));
    for (let i = 1; i <= 16; i++) {
      const prompt = `Acknowledge sample-${i}.`;
      const start = ctx.getWireRequests().length;
      const turn = await ctx.sendPrompt(prompt, { timeoutMs: 5_000 });
      ctx.recordTurnSnapshot(prompt, turn);
      answer = turn.assistantText;
      const calls = ctx.getWireRequests().slice(start);
      if (calls.length === 1 && !turn.timedOut && answer === `Received sample-${i}` &&
          turn.ttftMs !== null && turn.firstTokenAtMs !== turn.settledAtMs) {
        const wire = calls[0]!;
        trajectory.push(wire);
        overhead.push(Math.max(0, turn.ttftMs - wire.injectedTtftDelayMs));
        completed++;
      }
      if (turn.timedOut) break;
    }
    const first = trajectory[0];
    const warm = trajectory.slice(1).filter((r) => r.breakReason === 'warm_append').length;
    const stable = trajectory.every((r) => r.toolsDigest === first?.toolsDigest &&
      r.systemDigest === first?.systemDigest && r.cacheKey === first?.cacheKey);
    // Exclude cold initialization. The median of pairwise slopes (Theil–Sen)
    // resists isolated GC spikes. Also check the first/last three warm turns for a step-up.
    const samples = overhead.slice(1);
    const slope = median(samples.flatMap((a, i) =>
      samples.slice(i + 1).map((b, j) => (b - a) / (j + 1))));
    const early = median(samples.slice(0, 3));
    const late = median(samples.slice(-3));
    const notes = [
      `completed=${completed}/16 warm=${warm}/15 stable=${stable}`,
      `overheadMs[2..16]=${samples.join(',')} medians=${early}→${late} slope=${slope.toFixed(2)}ms/turn`,
    ];
    return verify(sustained.id, [
      [completed === 16 && first?.breakReason === 'cold_start', 'SUSTAINED_TURNS_INCOMPLETE', notes[0]!],
      [warm === 15 && stable, 'SUSTAINED_PREFIX_BREAK', notes[0]!],
      [samples.length === 15 && slope <= 1 && late - early <= 15, 'HOST_OVERHEAD_GROWTH', notes[1]!],
    ], notes, 16, answer);
  },
};

function toolResult(body: RecordedChatRequestBody, id: string): string {
  const message = body.messages?.find((m) => m.role === 'tool' && m.tool_call_id === id);
  return typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '');
}

const blindSpill: BenchCaseSpec = {
  id: 'spill-blind-retrieval',
  title: '盲测超长单行 JSON 和多行日志检索',
  description: 'Recover two unseen values solely from the corresponding ReadSpilledOutput grep results.',
  dimension: 'task_completion', suite: 'core', caseWeight: 1.5, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    const probes = ['json', 'log'].map((kind) => {
      const marker = `BLIND_${kind}_${randomBytes(12).toString('hex')}`;
      const raw = kind === 'json'
        ? JSON.stringify({ head: 'a'.repeat(36_000), audit: marker, tail: 'b'.repeat(12_000) })
        : 'regular event before\n'.repeat(1800) + marker + '\n' + 'regular event after\n'.repeat(600);
      fs.writeFileSync(path.join(ctx.workspaceDir, `payload.${kind}`), raw);
      return { kind, marker, id: '', blind: false, matched: false, recovered: '' };
    });
    // No value in the prompt, command, search term or mock completion template.
    // Even a marker appearing in a valid preview invalidates this probe.
    ctx.setMockScript((body, index) => {
      if (index === 0) {
        return { toolCalls: probes.map(({ kind }) => ({
          id: 'emit_' + kind, name: 'box_exec', arguments: {
            command: `node -e "process.stdout.write(require('fs').readFileSync('payload.${kind}'))"`,
            cwd: ctx.workspaceDir, background: false,
          },
        })) };
      }
      if (index === 1) {
        const calls = probes.flatMap((probe) => {
          const preview = toolResult(body, 'emit_' + probe.kind);
          probe.id = /spillId[=:]\s*\\?["']?(sp-[a-zA-Z0-9_-]+)/.exec(preview)?.[1] ?? '';
          probe.blind = !!probe.id && !JSON.stringify(body.messages).includes(probe.marker);
          return probe.id ? [{
            id: 'grep_' + probe.kind, name: 'ReadSpilledOutput',
            arguments: { spillId: probe.id, grep: 'BLIND_' + probe.kind + '_' },
          }] : [];
        });
        if (calls.length) return { toolCalls: calls };
      }
      for (const probe of probes) {
        // A positive matchCount can accompany a truncated line with the match missing.
        // Verify only the content returned for this exact grep and spill ID.
        const result = toolResult(body, 'grep_' + probe.kind);
        try {
          const read = JSON.parse(result) as {
            ok?: boolean; spillId?: string; matchCount?: number; content?: string;
          };
          probe.matched = read.ok === true && read.spillId === probe.id && read.matchCount === 1;
          if (probe.matched && typeof read.content === 'string') {
            probe.recovered = read.content.match(/BLIND_(?:json|log)_[a-f0-9]{24}/)?.[0] ?? '';
          }
        } catch {
          // An absent or malformed response cannot establish retrieval.
        }
      }
      return { text: probes.map((p) => p.recovered || 'missing').join(' ') };
    });
    const prompt = 'Inspect both payload files and grep their spilled output for the two audit values.';
    const turn = await ctx.sendPrompt(prompt, { timeoutMs: 12_000 });
    ctx.recordTurnSnapshot(prompt, turn);
    const notes = probes.map((p) =>
      `${p.kind}: spill=${!!p.id} blind=${p.blind} match=${p.matched} grepExact=${p.recovered === p.marker}`);
    return verify(blindSpill.id, [
      [!turn.timedOut && probes.every((p) => p.blind) && new Set(probes.map((p) => p.id)).size === 2 &&
        turn.toolsCalled.filter((name) => name === 'ReadSpilledOutput').length === 2,
      'SPILL_BLIND_CONTROL_FAILED', notes.join(', ')],
      ...probes.map((p, i): [boolean, string, string] => [
        p.recovered === p.marker && turn.assistantText.includes(p.marker),
        'SPILL_GREP_MISSED_' + p.kind.toUpperCase(), notes[i]!,
      ]),
    ], notes, 3, turn.assistantText);
  },
};

const relay: BenchCaseSpec = {
  id: 'deferred-tool-search-and-relay-parity',
  title: '延迟工具发现与跨助手真实派发',
  description: 'Discover TeamTasks, run it and dispatch a real peer turn. Only the explicitly requested schema may join the wire.',
  dimension: 'cache_efficiency', suite: 'core', caseWeight: 1.5, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    const peer = await ctx.createPeerAgent({ name: 'RelayObserver', instructions: 'Confirm delivery of the relay code.' });
    const delivery = 'RELAY_' + randomBytes(8).toString('hex');
    const ack = 'ACK_' + randomBytes(8).toString('hex');
    const senderTools: RecordedToolDef[][] = [];
    const peerTools: RecordedToolDef[][] = [];
    let schema = false;
    let listed = false;
    let dispatched = false;
    let peerCalls = 0;
    ctx.setMockScript((body, _idx, wire) => {
      // The system roster mentions both IDs. Identify the recipient by its own
      // priming message, which the sender never sees.
      if (body.messages?.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('prime-peer'))) {
        peerTools.push(body.tools ?? []);
        if (JSON.stringify(body.messages).includes(delivery)) {
          peerCalls++;
          return { text: ack };
        }
        return { text: 'PEER_READY' };
      }
      senderTools.push(body.tools ?? []);
      if (wire.lastUserText.includes('check-relay')) return { text: 'FOLLOWUP_DONE' };
      if (senderTools.length === 1) {
        return { toolCalls: [{ id: 'discover', name: 'ToolSearch', arguments: { names: ['TeamTasks'] } }] };
      }
      if (senderTools.length === 2) {
        const search = toolResult(body, 'discover');
        schema = /"activated":\s*\[\s*"TeamTasks"\s*\]/.test(search) &&
          search.includes('"parameters"') && search.includes('"action"');
        return { toolCalls: [
          { id: 'list', name: 'TeamTasks', arguments: { action: 'list' } },
          { id: 'relay', name: 'message_agent', arguments: { toAgentId: peer, message: delivery, dispatchTurn: true } },
        ] };
      }
      listed = /"ok":\s*true/.test(toolResult(body, 'list')) && toolResult(body, 'list').includes('"tasks"');
      dispatched = /"dispatched":\s*true/.test(toolResult(body, 'relay')) && toolResult(body, 'relay').includes(peer);
      return { text: 'RELAY_SENT' };
    });
    const ready = await ctx.sendPromptToAgent(peer, 'prime-peer', { timeoutMs: 5_000 });
    const turn = await ctx.sendPrompt('Discover TeamTasks, list current tasks and relay the task code.', { timeoutMs: 8_000 });
    ctx.recordTurnSnapshot('Discover and relay', turn);
    const follow = await ctx.sendPrompt('check-relay', { timeoutMs: 5_000 });
    ctx.recordTurnSnapshot('Check relay', follow);
    const deadline = Date.now() + 3_000;
    while ((await ctx.inspectAgent(peer)).isRunning && Date.now() < deadline) await sleep(30);
    const entries = await ctx.client.getTranscriptTail(peer);
    const confirmations = entries.filter((e) => !e.streaming &&
      (e.kind === 'send-message' ? e.message?.content === ack : e.role === 'assistant' && e.content === ack));
    const name = (tool: RecordedToolDef) => tool.function?.name ?? tool.name;
    const baseline = senderTools[0] ?? [];
    // Compare serialized definitions and ordering, not just names. Do this even if
    // a simultaneous system change masked a tools_changed classification.
    const afterSearch = senderTools[1] ?? [];
    const onlyRequested = !baseline.some((t) => name(t) === 'TeamTasks') &&
      afterSearch.filter((t) => name(t) === 'TeamTasks').length === 1 &&
      JSON.stringify(afterSearch.filter((t) => name(t) !== 'TeamTasks')) === JSON.stringify(baseline);
    const noDrift = senderTools.length === 4 && peerTools.length === 2 &&
      senderTools.slice(2).every((tools) => JSON.stringify(tools) === JSON.stringify(afterSearch)) &&
      JSON.stringify(peerTools[0]) === JSON.stringify(peerTools[1]);
    const notes = [
      `schema=${schema} listed=${listed} dispatched=${dispatched} peerCalls=${peerCalls} confirmations=${confirmations.length}`,
      `senderTools=${senderTools.map((v) => v.length)} peerTools=${peerTools.map((v) => v.length)} onlyRequested=${onlyRequested} stable=${noDrift}`,
    ];
    return verify(relay.id, [
      [schema && listed && baseline.some((t) => name(t) === 'ToolSearch') &&
        turn.toolsCalled.includes('ToolSearch') && turn.toolsCalled.includes('TeamTasks'), 'DEFERRED_DISCOVERY_FAILED', notes[0]!],
      [ready.assistantText === 'PEER_READY' && dispatched && peerCalls === 1 && confirmations.length === 1 &&
        ![ready, turn, follow].some((t) => t.timedOut) && follow.assistantText === 'FOLLOWUP_DONE',
      'PEER_DISPATCH_FAILED', notes[0]!],
      [onlyRequested && noDrift, 'UNADVERTISED_TOOL_DRIFT', notes[1]!],
    ], notes, 6, follow.assistantText);
  },
};

export const ARCHITECTURE_STRESS_CASES: BenchCaseSpec[] = [
  ...architectureReliabilityCases, ...architectureTransportCases, sustained, blindSpill, relay,
];
