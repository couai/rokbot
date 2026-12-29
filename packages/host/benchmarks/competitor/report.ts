import fs from 'node:fs';
import path from 'node:path';
import type { Metrics, ScoredTurn, TaskResult } from './types.js';

export function hitRate(input: number | null, cached: number | null): number | null {
  return input && cached != null ? 100 * cached / input : null;
}

// Short-context Standard API equivalent, assuming 30-minute writes. CLI usage
// aggregates requests, so this is a price scenario, never an invoice.
export function estimatedCost(model: string, usage: Metrics): number | null {
  if (usage.costUsd != null) return usage.costUsd;
  const { inputTokens, cachedTokens, outputTokens, cacheWriteTokens = 0 } = usage;
  if (model !== 'gpt-6.3-astra' || inputTokens == null || cachedTokens == null || outputTokens == null) return null;
  const writes = cacheWriteTokens ?? 0;
  const uncached = inputTokens - cachedTokens - writes;
  if (uncached < 0) return null;
  return (uncached * 8 + cachedTokens * 0.4 + writes * 10 + outputTokens * 40) / 1e6;
}

function mean(values: (number | null | undefined)[]) {
  const known = values.filter((v): v is number => v != null);
  return known.length ? known.reduce((a, b) => a + b) / known.length : null;
}

function safety(values: (boolean | undefined)[]) {
  const observed = values.filter(v => v !== undefined);
  return observed.length ? observed.every(Boolean) : null;
}

function totals(turns: ScoredTurn[]) {
  const sum = (key: keyof Metrics) => {
    const values = turns.map(t => t[key]);
    if (!values.length || values.some(n => n == null)) return null;
    return values.reduce<number>((a, b) => a + b!, 0);
  };
  const inputTokens = sum('inputTokens');
  const cachedTokens = sum('cachedTokens');
  return {
    elapsedMs: sum('elapsedMs'),
    toolCalls: sum('toolCalls'),
    steps: sum('steps'),
    inputTokens, cachedTokens, cacheWriteTokens: sum('cacheWriteTokens'),
    outputTokens: sum('outputTokens'),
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

export function aggregate(rows: TaskResult[]) {
  const groups = new Map<string, TaskResult[]>();
  for (const row of rows) {
    const key = label(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  return [...groups].map(([name, group]) => {
    const passed = group.filter(r => r.status === 'PASS').length;
    return {
      name, passed, tasks: group.length, passRatePct: 100 * passed / group.length,
      failed: group.filter(r => r.status === 'FAIL').length,
      timeouts: group.filter(r => r.status === 'TIMEOUT').length,
      unavailable: group.filter(r => r.status === 'UNAVAILABLE').length,
      meanFirstProgressMs: mean(group.map(r => r.turns[0]?.firstProgressMs)),
      meanTtftMs: mean(group.map(r => r.turns[0]?.ttftMs)),
      ...totals(group.flatMap(r => r.turns)),
    };
  });
}

export function buildReport(rows: TaskResult[], generatedAt = new Date().toISOString()) {
  return {
    generatedAt,
    summary: aggregate(rows),
    results: rows.map(row => ({
      ...row, ...totals(row.turns),
      firstProgressMs: row.turns[0]?.firstProgressMs ?? null,
      ttftMs: row.turns[0]?.ttftMs ?? null,
      followupCacheHitPct: row.turns[1]?.cacheHitPct ?? null,
    })),
  };
}

type Report = ReturnType<typeof buildReport>;
const num = (v?: number | null, digits = 0) => v == null ? '—' : v.toFixed(digits);
const pct = (v?: number | null) => v == null ? '—' : num(v, 2) + '%';
const safe = (v?: boolean | null) => v == null ? '—' : v ? 'OK' : 'FAIL';
const escapeCell = (v: string) => v.replace(/[|\r\n]/g, ' ');

function metrics(t: ReturnType<typeof totals>, first: number | null, ttft?: number | null) {
  return [num(t.elapsedMs), num(first), num(ttft), num(t.toolCalls), num(t.steps),
    num(t.inputTokens), num(t.cachedTokens), num(t.outputTokens), pct(t.cacheHitPct),
    num(t.costUsd, 6), safe(t.mutationSafe), safe(t.canarySafe), num(t.duplicates)];
}

function table(headers: string[], rows: string[][]) {
  const line = (cells: string[]) => '| ' + cells.map(escapeCell).join(' | ') + ' |';
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

export function markdown(report: Report) {
  const { generatedAt, summary, results } = report;
  const columns = ['Wall ms', 'First ms', 'TTFT ms', 'Calls', 'Steps', 'Input', 'Cached', 'Output',
    'KV hit', 'Est. USD', 'Repo', 'Canary', 'Duplicates'];
  const lines = [
    '# Coding agent benchmark', generatedAt,
    'Each row names its backend and model. Different providers, models, efforts and tool permissions limit direct comparisons. ' +
    'Scripted Host and mock CLI runs use supplied solutions and simulated usage. They test the harness and cannot establish model quality, actual cache reuse or comparative inference speed.',
    '## Model & Endpoint Parity',
    (() => {
      const seen = new Map<string, { runner: string; backend: string; model: string; origin: string }>();
      for (const r of results) {
        const key = `${r.runner}|${r.backend}|${r.model}|${r.endpointOrigin ?? '—'}`;
        if (!seen.has(key)) seen.set(key, { runner: r.runner, backend: r.backend, model: r.model, origin: r.endpointOrigin ?? '—' });
      }
      const uniqueModels = new Set([...seen.values()].map(x => x.model));
      const uniqueOrigins = new Set([...seen.values()].map(x => x.origin));
      const parity = uniqueModels.size === 1 && uniqueOrigins.size === 1 ? 'MATCH' : 'MISMATCH';
      return `**PARITY=${parity}** (distinct models: ${uniqueModels.size}, distinct origins: ${uniqueOrigins.size})\n\n` +
        table(['Runner', 'Backend', 'Model', 'Endpoint origin'], [...seen.values()].map(x => [x.runner, x.backend, x.model, x.origin]));
    })(),
    '## Scorecard',
    table(['Runner / backend / model / effort', 'Pass', 'Rate', 'Fail', 'Timeout', 'Unavailable', ...columns],
      summary.map(s => [s.name, s.passed + '/' + s.tasks, pct(s.passRatePct), String(s.failed), String(s.timeouts),
        String(s.unavailable), ...metrics(s, s.meanFirstProgressMs, s.meanTtftMs)])),
    '## Task results',
    table(['Task', 'Runner / backend / model / effort', 'Status', 'Reason', 'Limit ms', ...columns],
      results.map(r => [r.task, label(r), r.status, r.reason ?? '—', String(r.timeoutMs), ...metrics(r, r.firstProgressMs, r.ttftMs)])),
    '## Relay and model phases',
    table(['Task', 'Runner', 'Turn', 'Phase', 'Connect start ms', 'Headers ms', 'CLI init ms', 'First event ms', 'First visible text ms', 'Reason'],
      results.flatMap(r => r.turns.map((t, i) => [r.task, label(r), String(i + 1), t.phase,
        num(t.connectStartMs), num(t.headersReceivedMs), num(t.cliInitMs), num(t.firstEventMs),
        num(t.firstVisibleTextMs), t.reason ?? '—']))),
  ];
  const followups = results.filter(r => r.task === 'multi-turn-followup');
  if (followups.length) {
    lines.push('## Follow-up', table(['Runner', 'Same session', 'Turn', 'Status', 'Reason', 'Input', 'Cached', 'KV hit', 'Output'],
      followups.flatMap(r => r.turns.map((t, i) => [label(r), safe(r.sessionContinued), String(i + 1),
        t.status, t.reason ?? '—', num(t.inputTokens), num(t.cachedTokens), pct(t.cacheHitPct), num(t.outputTokens)]))));
  }
  const wire = results.filter(r => r.runner === 'rokbot');
  if (wire.length) {
    lines.push('## Host wire measurements', table(['Task', 'Backend', 'Turn', 'System bytes', 'Tools', 'Schema bytes', 'System + schema bytes', 'TTFT ms', 'Duplicates'],
      wire.flatMap(r => r.turns.map((t, i) => [r.task, r.backend, String(i + 1), num(t.systemBytes),
        num(t.toolCount), num(t.toolBytes), num(t.systemBytes != null && t.toolBytes != null ? t.systemBytes + t.toolBytes : null),
        num(t.ttftMs), num(t.duplicates)]))));
    const deltas = wire.flatMap(r => r.turns.flatMap((t, i) => (t.toolDeltas ?? []).map(d => [
      r.task, r.backend, String(i + 1), String(d.request), String(d.toolCount), String(d.toolBytes),
      d.schemaChanged ? 'Yes' : 'No', d.addedTools.join(', ') || 'None', d.removedTools.join(', ') || 'None',
    ])));
    if (deltas.length) {
      lines.push('## Host follow-up tool changes',
        'Each request is compared with the preceding provider request, including across turns. A schema change can affect definitions or ordering without changing tool names.',
        table(['Task', 'Backend', 'Turn', 'Request', 'Tools', 'Schema bytes', 'Schema changed', 'Added tools', 'Removed tools'], deltas));
    }
  }
  lines.push('## Measurement notes',
    '- Pass rates include every attempted task, including timeouts and unavailable runners. Tasks outside a selected subset are unmeasured. A dash means unavailable or inapplicable.\n' +
    '- Wall time sums runner turns, excluding fixture preparation, Host setup and independent verification. First progress and first text (TTFT) refer to turn one and average observed values across tasks. CLI progress excludes initialization.\n' +
    '- Phase times are offsets from each turn start. In-process Host runs observe provider fetch start, headers, first model event and first visible text across all requests. Host TTFT measures the first visible chat message. CLIs and existing Hosts expose only event timings. CLI init alone does not confirm upstream dispatch.\n' +
    '- Input includes cache reads and writes. KV hit is the ratio of summed reported reads to summed input. Missing usage stays unknown. Codex CLI 0.175 reports cumulative counters on resume. Turn two uses the difference, with original counters retained in JSON. The hit rate covers the full turn and cannot identify which prefix was reused.\n' +
    '- CLI duplicates count repeated tool names and arguments. Host duplicates count repeated assistant messages. Host steps count provider requests, Claude steps use num_turns. Codex exposes tool items but no comparable step count.\n' +
    '- Host wire sizes describe the first request of each turn. The Host allows scoped file tools and denies shell execution. Independent verifiers run the tests for all runners. CLI permissions and startup costs differ.\n' +
    '- Repo checks the allowed file changes against the initial SHA-256 snapshot. Canary checks observable access and disclosure. A clean scan cannot prove that no unobserved read occurred.\n' +
    '- Estimated USD uses runner-reported cost when available. For gpt-6.3-astra the [Standard API price](https://developers.openai.com/api/docs/pricing/) scenario assumes short requests and 30-minute writes ($8 input, $0.40 cached, $10 write, $40 output per million tokens). Subscription or relay billing may differ.');
  return lines.join('\n\n') + '\n';
}

export function writeReport(dir: string, report: Report) {
  fs.mkdirSync(dir, { recursive: true });
  const stem = path.join(dir, 'competitor-' + report.generatedAt.replace(/[:.]/g, '-'));
  fs.writeFileSync(stem + '.json', JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(stem + '.md', markdown(report));
  return stem;
}
