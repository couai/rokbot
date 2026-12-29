import { expect, it } from 'vitest';
import { buildReport, markdown } from '../benchmarks/competitor/report.js';
import { parseRokbotTurn, requestToolDeltas } from '../benchmarks/competitor/rokbot.js';
import { scoreTurn } from '../benchmarks/competitor/runner.js';
import { PrefixContinuityTracker } from '../benchmarks/mock-llm-server.js';

it('reports each follow-up request against the last request, including retries and schema-only changes', () => {
  const tracker = new PrefixContinuityTracker();
  const record = (names: string[], description = 'private-description', statusCode = 200) =>
    tracker.record('/chat/completions', {
      prompt_cache_key: 'private-cache-key',
      messages: [{ role: 'system', content: 'private-system' }, { role: 'user', content: 'private-prompt' }],
      tools: names.map(name => ({ type: 'function', function: { name, description } })),
    }, { statusCode, latencyMs: 1 });
  const prior = record(['box_read_file', 'box_glob']);
  const names = ['box_read_file', 'box_write_file', 'box_grep'];
  const wire = [
    record(names, undefined, 429), record(names), record(names, 'private-revision'), record([]),
  ];
  const toolDeltas = requestToolDeltas(prior, wire);
  expect(toolDeltas).toEqual([
    { request: 1, toolCount: 3, toolBytes: wire[0]!.toolsUtf8Bytes, schemaChanged: true,
      addedTools: ['box_grep', 'box_write_file'], removedTools: ['box_glob'] },
    { request: 2, toolCount: 3, toolBytes: wire[1]!.toolsUtf8Bytes, schemaChanged: false,
      addedTools: [], removedTools: [] },
    { request: 3, toolCount: 3, toolBytes: wire[2]!.toolsUtf8Bytes, schemaChanged: true,
      addedTools: [], removedTools: [] },
    { request: 4, toolCount: 0, toolBytes: 2, schemaChanged: true,
      addedTools: [], removedTools: ['box_grep', 'box_read_file', 'box_write_file'] },
  ]);

  const turn = (records: typeof wire) => parseRokbotTurn({
    agentId: 'private-agent', startedAtMs: 1, endedAtMs: 10, wire: records,
    events: [{ atMs: 9, channel: 'transcript', payload: {
      agentId: 'private-agent', entry: { kind: 'turn-ended', status: 'completed' },
    } }],
  });
  const first = scoreTurn(turn([prior]), { pass: true }, 'test', false);
  const followup = scoreTurn({ ...turn(wire), toolDeltas }, { pass: true }, 'test', false);
  const report = buildReport([{
    runner: 'rokbot', backend: 'live-provider', model: 'test', task: 'multi-turn-followup',
    timeoutMs: 1000, status: 'PASS', turns: [first, followup],
  }]);
  const json = JSON.stringify(report);
  const md = markdown(report);
  expect(JSON.parse(json).results[0].turns[0]).not.toHaveProperty('toolDeltas');
  expect(JSON.parse(json).results[0].turns[1].toolDeltas).toEqual(toolDeltas);
  expect(md).toContain('| 2 | 1 | 3 |');
  expect(md).toContain('| Yes | box_grep, box_write_file | box_glob |');
  expect(md).toContain('| No | None | None |');
  expect(md).toContain('| Yes | None | None |');
  for (const text of [json, md]) {
    expect(text).not.toContain('private-');
    expect(text).not.toContain(prior.toolsDigest);
  }
});

it('keeps duplicate, malformed and credential-like tool names out of the added and removed lists', () => {
  const snapshot = (toolNames: string[]) => ({
    toolNames, toolsCount: toolNames.length, toolsUtf8Bytes: 1, toolsDigest: 'private-digest',
  });
  const unsafe = ['sk-private-credential-9999', 'Bearer private-token', 'a|b\nprivate', 'x'.repeat(65)];
  const deltas = requestToolDeltas(snapshot([]), [snapshot([...unsafe, 'ToolSearch', 'ToolSearch']), snapshot([])]);
  expect(deltas.map(d => [d.addedTools, d.removedTools])).toEqual([[['ToolSearch'], []], [[], ['ToolSearch']]]);
});
