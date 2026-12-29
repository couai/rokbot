import { expect, it } from 'vitest';
import { observeWorkerRequests, requestToolDeltas } from '../benchmarks/competitor/rokbot.js';
import { SubagentRuntime } from '../src/kernel/engine/subagent-runtime.js';

it('compares each worker with its own last schema across interleaved requests, retries and resumes', async () => {
  const runtime = new SubagentRuntime();
  const scope = observeWorkerRequests(runtime);
  const snapshot = (count: number, extra?: string) => {
    const names = Array.from({ length: count }, (_, i) => 'tool_' + i);
    if (extra) names.push(extra);
    return {
      worker: scope.getStore(), toolNames: names, toolsCount: names.length,
      toolsDigest: names.join(','), toolsUtf8Bytes: names.length * 100,
    };
  };
  const prior = [snapshot(28)];
  const wire = [snapshot(28)];
  const run = (id: string, body: () => Promise<void>) => runtime.registerAndRun({
    id, parentAgentId: 'private-parent', conversationAgentId: 'private-parent',
    subagentType: 'general', prompt: 'private-prompt', background: true,
  }, async () => {
    await body();
    return { ok: true, result: 'done' };
  }).promise;
  try {
    const a = run('private-worker-a', async () => {
      wire.push(snapshot(19));
      await Promise.resolve();
      wire.push(snapshot(19, 'ReadBackgroundJob'));
    });
    wire.push(snapshot(28));
    const b = run('private-worker-b', async () => {
      wire.push(snapshot(15));
      await a;
      wire.push(snapshot(15));
    });
    await b;
    expect(wire.map(r => r.toolsCount)).toEqual([28, 19, 28, 15, 20, 15]);
    const deltas = requestToolDeltas(prior, wire);
    expect(deltas.filter(d => d.baseline).map(d => d.worker)).toEqual([1, 2]);
    expect(deltas.filter(d => d.schemaChanged)).toEqual([{
      request: 5, worker: 1, toolCount: 20, toolBytes: 2000, schemaChanged: true,
      addedTools: ['ReadBackgroundJob'], removedTools: [],
    }]);
    expect(deltas.flatMap(d => d.removedTools)).toEqual([]);
    expect(JSON.stringify(deltas)).not.toContain('private');
    const next = [snapshot(28)];
    await run('private-worker-a', async () => { next.push(snapshot(19, 'ReadBackgroundJob')); });
    expect(requestToolDeltas(wire, next).every(d => !d.baseline && !d.schemaChanged)).toBe(true);
  } finally {
    scope.disable();
  }
});
