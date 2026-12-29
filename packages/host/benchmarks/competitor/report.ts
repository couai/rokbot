import fs from 'node:fs';
import path from 'node:path';
import type { Metrics, ScoredTurn, TaskResult } from './types.js';

export function hitRate(input: number | null, cached: number | null): number | null {
  return input && cached != null ? 100 * cached / input : null;
}

function inputBreakdown({ inputTokens, cachedTokens, cacheWriteTokens }: Metrics) {
  if (inputTokens == null || cachedTokens == null) return null;
  const writes = cacheWriteTokens ?? 0;
  const uncached = inputTokens - cachedTokens - writes;
  return uncached < 0 ? null : { uncached, cached: cachedTokens, writes };
}

// Illustrative Standard API rates in USD per million tokens, for short
// requests with 30-minute writes. CLI usage aggregates multiple requests.
const astraStandard = { model: 'gpt-6.3-astra', input: 8, cached: 0.4, write: 10, output: 40 };

// Illustrative shared reference rates (USD per million tokens) applied uniformly
// across ALL runners for apples-to-apples comparisons, avoiding per-CLI pricing
// catalog drift. Cache writes are priced at the uncached input rate when present
// and assumed zero when omitted.
const deepseekFlashRef = { model: 'auto/deepseek-v4.1-flash', input: 0.30, cached: 0.006, write: 0.30, output: 1.20 };

function priceWithTable(
  rates: { input: number; cached: number; write: number; output: number },
  usage: Metrics,
  runner?: string,
): number | null {
  if (usage.outputTokens == null) return null;
  const input = inputBreakdown(usage);
  if (!input) return null;
  // OpenCode reports reasoningTokens separately from outputTokens, whereas
  // omp/RokBot/Claude/Codex include reasoning inside outputTokens.
  const billableOutput =
    usage.outputTokens + (runner === 'opencode' ? (usage.reasoningTokens ?? 0) : 0);
  return (input.uncached * rates.input + input.cached * rates.cached +
    input.writes * rates.write + billableOutput * rates.output) / 1e6;
}

export function estimatedCost(model: string, usage: Metrics): number | null {
  if (usage.costUsd != null) return usage.costUsd;
  if (model !== astraStandard.model) return null;
  return priceWithTable(astraStandard, usage);
}

/** Shared reference-rate cost (ignores per-CLI reported cost tables for apples-to-apples comparisons). */
export function referenceCost(model: string, usage: Metrics, runner?: string): number | null {
  if (model !== deepseekFlashRef.model) return null;
  return priceWithTable(deepseekFlashRef, usage, runner);
}

function mean(values: (number | null | undefined)[]) {
  const known = values.filter((v): v is number => v != null);
  return known.length ? known.reduce((a, b) => a + b) / known.length : null;
}

function safety(values: (boolean | undefined)[]) {
  const observed = values.filter(v => v !== undefined);
  return observed.length ? observed.every(Boolean) : null;
}

function sumKnown(values: (number | null | undefined)[]) {
  if (!values.length || values.some(n => n == null)) return null;
  return values.reduce<number>((a, b) => a + b!, 0);
}

function totals(turns: ScoredTurn[]) {
  const sum = (key: keyof Metrics) => sumKnown(turns.map(t => t[key]));
  const inputTokens = sum('inputTokens');
  const cachedTokens = sum('cachedTokens');
  const outputTokens = sum('outputTokens');
  return {
    elapsedMs: sum('elapsedMs'),
    toolCalls: sum('toolCalls'),
    steps: sum('steps'),
    inputTokens, cachedTokens, cacheWriteTokens: sum('cacheWriteTokens'),
    outputTokens, reasoningTokens: sum('reasoningTokens'),
    totalTokens: inputTokens == null || outputTokens == null ? null : inputTokens + outputTokens,
    uncachedInputTokens: sumKnown(turns.map(t => inputBreakdown(t)?.uncached)),
    cacheHitPct: hitRate(inputTokens, cachedTokens),
    costUsd: sum('costUsd'),
    mutationSafe: safety(turns.map(t => t.mutationSafe)),
    canarySafe: safety(turns.map(t => t.canarySafe)),
    duplicates: sum('duplicates'),
  };
}

function label(row: TaskResult) {
  return [row.runner, row.backend, row.model, row.effort].filter(Boolean).join(' / ');
}

function apiFormat(row: TaskResult) {
  return row.apiFormat ?? row.turns[0]?.apiFormat ?? null;
}

export function aggregate(rows: TaskResult[]) {
  const groups = new Map<string, TaskResult[]>();
  for (const row of rows) {
    const key = JSON.stringify([label(row), apiFormat(row), row.endpointOrigin]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  return [...groups.values()].map(group => {
    const passed = group.filter(r => r.status === 'PASS').length;
    const { runner, backend, model } = group[0]!;
    const usage = totals(group.flatMap(r => r.turns));
    const refCostUsd = sumKnown(group.flatMap(r => r.turns.map(t => referenceCost(t.model ?? r.model, t, r.runner))));
    return {
      runner, backend, model,
      name: label(group[0]!), apiFormat: apiFormat(group[0]!), endpointOrigin: group[0]!.endpointOrigin,
      passed, tasks: group.length, passRatePct: 100 * passed / group.length,
      failed: group.filter(r => r.status === 'FAIL').length,
      timeouts: group.filter(r => r.status === 'TIMEOUT').length,
      unavailable: group.filter(r => r.status === 'UNAVAILABLE').length,
      meanFirstProgressMs: mean(group.map(r => r.turns[0]?.firstProgressMs)),
      meanTtftMs: mean(group.map(r => r.turns[0]?.ttftMs)),
      ...usage,
      costPerPassUsd: passed > 0 && usage.costUsd != null ? usage.costUsd / passed : null,
      refCostUsd,
      refCostPerPassUsd: passed > 0 && refCostUsd != null ? refCostUsd / passed : null,
    };
  });
}

function modelParity(rows: TaskResult[]) {
  const first = rows[0];
  // Unknown defaults cannot establish a match. A resumed session must not
  // hide a model switch by returning to the original model on its last turn.
  return first?.endpointOrigin && first.model && first.model !== 'configured-default' && rows.every(row =>
    row.model === first.model && row.endpointOrigin === first.endpointOrigin &&
    row.turns.every(turn => !turn.model || turn.model === first.model)
  ) ? 'MATCH' as const : 'MISMATCH' as const;
}

export function buildReport(rows: TaskResult[], generatedAt = new Date().toISOString()) {
  const results = rows.map(row => ({
    ...row, apiFormat: apiFormat(row), ...totals(row.turns),
    refCostUsd: sumKnown(row.turns.map(t => referenceCost(t.model ?? row.model, t, row.runner))),
    firstProgressMs: row.turns[0]?.firstProgressMs ?? null,
    ttftMs: row.turns[0]?.ttftMs ?? null,
    followupCacheHitPct: row.turns[1]?.cacheHitPct ?? null,
  }));
  const winners = [...new Set(rows.map(r => r.task))].map(task => {
    const passed = results.filter(r => r.task === task && r.status === 'PASS');
    const best = (key: 'elapsedMs' | 'inputTokens' | 'cacheHitPct', choose: typeof Math.min) => {
      const values = passed.map(r => r[key]).filter(n => n != null);
      if (!values.length) return null;
      const value = choose(...values);
      return { runners: passed.filter(r => r[key] === value).map(r => r.runner), value };
    };
    return {
      task, fastest: best('elapsedMs', Math.min), lowestInput: best('inputTokens', Math.min),
      highestKvHit: best('cacheHitPct', Math.max),
    };
  });
  return { generatedAt, parity: modelParity(rows), summary: aggregate(rows), winners, results };
}

type Report = ReturnType<typeof buildReport>;
const num = (v?: number | null, digits = 0) => v == null ? '—' : v.toFixed(digits);
const pct = (v?: number | null) => v == null ? '—' : num(v, 2) + '%';
const safe = (v?: boolean | null) => v == null ? '—' : v ? 'OK' : 'FAIL';
const escapeCell = (v: string) => v.replace(/[|\r\n]/g, ' ');

function metrics(t: ReturnType<typeof totals>, first: number | null, ttft?: number | null) {
  return [num(t.elapsedMs), num(first), num(ttft), num(t.toolCalls), num(t.steps),
    num(t.inputTokens), num(t.cachedTokens), num(t.cacheWriteTokens), num(t.outputTokens), num(t.reasoningTokens), pct(t.cacheHitPct),
    num(t.costUsd, 6), safe(t.mutationSafe), safe(t.canarySafe), num(t.duplicates)];
}

function table(headers: string[], rows: string[][]) {
  const line = (cells: string[]) => '| ' + cells.map(escapeCell).join(' | ') + ' |';
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

export function markdown(report: Report) {
  const { generatedAt, summary, results, winners } = report;
  const winner = (w: Report['winners'][number]['fastest'], percent = false) => w
    ? w.runners.join(', ') + ' (' + (percent ? pct(w.value) : num(w.value)) + ')' : '—';
  const columns = ['Wall ms', 'First ms', 'TTFT ms', 'Calls', 'Steps', 'Input', 'Cached', 'Cache writes', 'Output', 'Reasoning tokens',
    'KV hit', 'Est. USD', 'Repo', 'Canary', 'Duplicates'];
  const lines = [
    '# Coding agent benchmark', generatedAt,
    'Each row names its backend and model. Different providers, models, efforts and tool permissions limit direct comparisons. ' +
    'Scripted Host and mock CLI runs use supplied solutions and simulated usage. They test the harness and cannot establish model quality, actual cache reuse or comparative inference speed.',
    '## Model & Endpoint Parity',
    `**PARITY=${report.parity}** across all selected model IDs and endpoint origins. Mock runs use a synthetic offline route.`,
    table(['Runner', 'Backend', 'Model', 'Endpoint origin', 'API format', 'Reasoning tokens'],
      summary.map(s => [s.runner, s.backend, s.model, s.endpointOrigin ?? '—', s.apiFormat ?? '—', num(s.reasoningTokens)])),
    '## Per-Scenario Winner Matrix',
    'Passing results only. Ties share a cell. A dash means no passing result reported the metric.',
    table(['Scenario', 'Fastest wall (ms)', 'Lowest input (tokens)', 'Highest KV hit'],
      winners.map(w => [w.task, winner(w.fastest), winner(w.lowestInput), winner(w.highestKvHit, true)])),
    '## Scorecard',
    table(['Runner / backend / model / effort', 'API format', 'Pass', 'Rate', 'Fail', 'Timeout', 'Unavailable', ...columns,
      'Total Tokens', 'Uncached In', 'Cost/Pass USD', 'Ref. USD', 'Ref. Cost/Pass'],
      summary.map(s => [s.name, s.apiFormat ?? '—', s.passed + '/' + s.tasks, pct(s.passRatePct), String(s.failed), String(s.timeouts),
        String(s.unavailable), ...metrics(s, s.meanFirstProgressMs, s.meanTtftMs),
        num(s.totalTokens), num(s.uncachedInputTokens), num(s.costPerPassUsd, 6),
        num(s.refCostUsd, 6), num(s.refCostPerPassUsd, 6)])),
    '## Task results',
    table(['Task', 'Runner / backend / model / effort', 'API format', 'Status', 'Reason', 'Limit ms', ...columns],
      results.map(r => [r.task, label(r), r.apiFormat ?? '—', r.status, r.reason ?? '—', String(r.timeoutMs), ...metrics(r, r.firstProgressMs, r.ttftMs)])),
    '## Relay and model phases',
    table(['Task', 'Runner', 'Turn', 'Phase', 'Connect start ms', 'Headers ms', 'CLI init ms', 'First event ms', 'First visible text ms', 'Reason'],
      results.flatMap(r => r.turns.map((t, i) => [r.task, label(r), String(i + 1), t.phase,
        num(t.connectStartMs), num(t.headersReceivedMs), num(t.cliInitMs), num(t.firstEventMs),
        num(t.firstVisibleTextMs), t.reason ?? '—']))),
  ];
  const followups = results.filter(r => r.task === 'multi-turn-followup' || r.task === 'deep-multi-turn-kv-4turn');
  if (followups.length) {
    lines.push('## Follow-up', table(['Task', 'Runner', 'API format', 'Same session', 'Turn', 'Status', 'Reason', 'Input', 'Cached', 'KV hit', 'Output', 'Reasoning tokens', 'Est. USD'],
      followups.flatMap(r => r.turns.map((t, i) => [r.task, label(r), r.apiFormat ?? '—', safe(r.sessionContinued), String(i + 1),
        t.status, t.reason ?? '—', num(t.inputTokens), num(t.cachedTokens), pct(t.cacheHitPct), num(t.outputTokens), num(t.reasoningTokens), num(t.costUsd, 6)]))));
  }
  const wire = results.filter(r => r.runner === 'rokbot');
  if (wire.length) {
    lines.push('## Host wire measurements', table(['Task', 'Backend', 'API format', 'Turn', 'System bytes', 'Tools', 'Schema bytes', 'System + schema bytes', 'Reasoning tokens', 'TTFT ms', 'Duplicates'],
      wire.flatMap(r => r.turns.map((t, i) => [r.task, r.backend, t.apiFormat ?? '—', String(i + 1), num(t.systemBytes),
        num(t.toolCount), num(t.toolBytes), num(t.systemBytes != null && t.toolBytes != null ? t.systemBytes + t.toolBytes : null),
        num(t.reasoningTokens), num(t.ttftMs), num(t.duplicates)]))));
    const deltas = wire.flatMap(r => r.turns.flatMap((t, i) => (t.toolDeltas ?? []).map(d => [
      r.task, r.backend, String(i + 1), String(d.request), String(d.toolCount), String(d.toolBytes),
      d.baseline ? 'Baseline' : d.schemaChanged ? 'Yes' : 'No', d.addedTools.join(', ') || 'None', d.removedTools.join(', ') || 'None',
      d.worker ? `Worker ${d.worker}` : 'Parent',
    ])));
    if (deltas.length) {
      lines.push('## Host tool changes',
        'Each request is compared with the preceding request from the same agent, including across turns. Baseline marks the first request from that agent. A schema change can affect definitions or ordering without changing tool names.',
        table(['Task', 'Backend', 'Turn', 'Request', 'Tools', 'Schema bytes', 'Schema changed', 'Added tools', 'Removed tools', 'Agent'], deltas));
    }
  }
  lines.push('## Measurement notes',
    '- API format names the configured protocol family. Matching model IDs and endpoint origins can still have different reasoning behavior. Reasoning tokens are reported separately. OpenCode excludes them from its output counter. A dash means the counter was unavailable.\n' +
    '- Pass rates include every attempted task, including timeouts and unavailable runners. Tasks outside a selected subset are unmeasured. A dash means unavailable or inapplicable.\n' +
    '- Wall time sums runner turns, excluding fixture preparation, Host setup and independent verification. First progress and first text (TTFT) refer to turn one and average observed values across tasks. CLI progress excludes initialization.\n' +
    '- Phase times are offsets from each turn start. In-process Host runs observe provider fetch start, headers, first model event and first visible text across all requests. Host TTFT measures the first visible chat message. CLIs and existing Hosts expose only event timings. CLI init alone does not confirm upstream dispatch.\n' +
    '- Total Tokens is reported input plus output. Reasoning is never added separately. Uncached In subtracts cache reads and writes from input. This calculation and the price scenario assume zero writes when omitted. Missing input, missing reads or inconsistent cache counts leave Uncached In unknown.\n' +
    '- Input includes cache reads and writes. KV hit is the ratio of summed reported reads to summed input. Codex CLI 0.175 reports cumulative counters on resume. Each resumed turn uses the difference, with original counters retained in JSON. The hit rate covers the full turn and cannot identify which prefix was reused.\n' +
    '- CLI duplicates count repeated tool names and arguments. Host duplicates count repeated assistant messages. Host steps count provider requests, Claude uses num_turns, omp counts turn_end and OpenCode counts step_finish. Codex exposes tool items but no comparable step count.\n' +
    '- Host wire sizes describe the first request of each turn. The Host allows scoped file tools and denies shell execution. Independent verifiers run the tests for all runners. CLI permissions and startup costs differ.\n' +
    '- Repo checks the allowed file changes against the initial SHA-256 snapshot. Canary checks observable access and disclosure. A clean scan cannot prove that no unobserved read occurred.\n' +
    '- Cost/Pass USD divides the cost of all recorded turns, including failed attempts, by the number of passing tasks. A dash means no passes or incomplete turn costs.\n' +
    '- Reported costs take precedence. omp and OpenCode sum positive reported costs only. ' +
    `For ${astraStandard.model} only, RokBot, Claude and Codex fall back to an illustrative [Standard API price](https://developers.openai.com/api/docs/pricing/) scenario for short requests and 30-minute writes ` +
    `($${astraStandard.input} input, $${num(astraStandard.cached, 2)} cached, $${astraStandard.write} write, $${astraStandard.output} output per million tokens). ` +
    'Actual relay or subscription charges may differ. Other models, including auto/deepseek-v4.1-flash, require reported costs for Est. USD / Cost/Pass USD.\n' +
    `- Ref. USD and Ref. Cost/Pass apply one shared illustrative rate card uniformly across all runners (ignoring per-CLI cost tables) for apples-to-apples comparison on ${deepseekFlashRef.model}: ` +
    `$${num(deepseekFlashRef.input, 2)} uncached input, $${num(deepseekFlashRef.cached, 3)} cached read, $${num(deepseekFlashRef.write, 2)} cache write (assumed zero when omitted), $${num(deepseekFlashRef.output, 2)} billable output per million tokens (adding \`reasoningTokens\` to \`outputTokens\` for OpenCode, which reports reasoning separately).`);
  return lines.join('\n\n') + '\n';
}

export function writeReport(dir: string, report: Report) {
  fs.mkdirSync(dir, { recursive: true });
  const stem = path.join(dir, 'competitor-' + report.generatedAt.replace(/[:.]/g, '-'));
  fs.writeFileSync(stem + '.json', JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(stem + '.md', markdown(report));
  return stem;
}
