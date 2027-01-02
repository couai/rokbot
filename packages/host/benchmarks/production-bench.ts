import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildProductionBenchTrends,
  compareProductionBenchRuns,
  PRODUCTION_BENCH_SCENARIOS,
  runIsolatedProductionBench,
  type BenchContextTier,
  type ProductionBenchRunRecord,
} from '../src/kernel/diagnostics/production-bench.js';

function resolveHostPkgDir(): string {
  let cur = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const pkgJson = path.join(cur, 'package.json');
    if (fs.existsSync(pkgJson)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgJson, 'utf8')) as { name?: string };
        if (parsed.name === '@rokbot/host') return cur;
      } catch {
        // continue
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return process.cwd();
}

function parseFlags(argv: string[]): { sub: string; flags: Map<string, string | true> } {
  const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'run';
  const rest = argv[0] && !argv[0].startsWith('-') ? argv.slice(1) : argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq >= 0) {
      flags.set(a.slice(2, eq), a.slice(eq + 1));
    } else if (rest[i + 1] && !rest[i + 1]!.startsWith('--')) {
      flags.set(a.slice(2), rest[++i]!);
    } else {
      flags.set(a.slice(2), true);
    }
  }
  return { sub, flags };
}

function getStr(flags: Map<string, string | true>, key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === 'string' ? v : undefined;
}

function fmtMs(v: number | null): string {
  return v === null ? 'n/a' : `${Math.round(v)}ms`;
}

function fmtPct(v: number | null): string {
  return v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`;
}

function printUsage(): void {
  console.log(
    [
      'Usage: pnpm bench:production <list|run|compare> [options]',
      '',
      'Commands:',
      '  list                          List production-shape scenarios',
      '  run                           Run isolated same-scenario benchmark across models & contexts',
      '  compare                       Compare two versions/models on identical (scenario, contextTier)',
      '',
      'Options (strictly isolated synthetic test data; never accesses prod DB/creds):',
      '  --scenarios <a,b>             Comma-separated scenario IDs or names',
      '  --contexts <short,medium,long>',
      '  --models <m1,m2>              Comma-separated model labels',
      '  --runs <N>                    Iterations per cell (default: 3)',
      '  --version-label <v>           Candidate host/prompt version tag',
      '  --base-version <v>            Baseline version tag for compare',
      '  --base-file <path.json>       Optional saved run JSON for baseline',
      '  --head-file <path.json>       Optional saved run JSON for candidate',
      '  --out-json <path.json>        Write JSON report artifact',
    ].join('\n'),
  );
}

function parseContexts(raw?: string): BenchContextTier[] {
  if (!raw) return ['short', 'medium', 'long'];
  const valid = new Set<BenchContextTier>(['short', 'medium', 'long']);
  const out = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is BenchContextTier => valid.has(s as BenchContextTier));
  return out.length > 0 ? out : ['short', 'medium', 'long'];
}

function main(): void {
  const { sub, flags } = parseFlags(process.argv.slice(2));
  if (sub === 'help' || flags.has('help')) {
    printUsage();
    return;
  }

  if (sub === 'list') {
    console.log(`Production Bench Scenarios (${PRODUCTION_BENCH_SCENARIOS.length}):`);
    for (const s of PRODUCTION_BENCH_SCENARIOS) {
      console.log(`  ${s.id.padEnd(24)} [${s.scenario}] ${s.description}`);
    }
    return;
  }

  const scenarios = getStr(flags, 'scenarios')?.split(',').map((s) => s.trim()).filter(Boolean);
  const contexts = parseContexts(getStr(flags, 'contexts'));
  const runsPerCell = Math.max(1, Number.parseInt(getStr(flags, 'runs') ?? '3', 10) || 3);
  const modelList = getStr(flags, 'models')?.split(',').map((s) => s.trim()).filter(Boolean);
  const models = modelList?.map((m, idx) => ({
    model: m,
    providerId: `prov-bench-${idx + 1}`,
    baseLatencyMs: 65 + idx * 45,
    supportsCache: true,
  }));

  if (sub === 'compare') {
    const baseFile = getStr(flags, 'base-file');
    const headFile = getStr(flags, 'head-file');
    const baseVersion = getStr(flags, 'base-version') ?? 'baseline';
    const headVersion = getStr(flags, 'version-label') ?? 'candidate';

    const baseRuns: ProductionBenchRunRecord[] = baseFile
      ? (JSON.parse(fs.readFileSync(baseFile, 'utf8')) as { runs?: ProductionBenchRunRecord[] }).runs ?? []
      : runIsolatedProductionBench({
          scenarios,
          contexts,
          models: models?.slice(0, 1),
          hostVersion: baseVersion,
          runsPerCell,
        });
    const headRuns: ProductionBenchRunRecord[] = headFile
      ? (JSON.parse(fs.readFileSync(headFile, 'utf8')) as { runs?: ProductionBenchRunRecord[] }).runs ?? []
      : runIsolatedProductionBench({
          scenarios,
          contexts,
          models: models && models.length > 1 ? models.slice(1, 2) : models,
          hostVersion: headVersion,
          runsPerCell,
        });

    const comparisons = compareProductionBenchRuns(baseRuns, headRuns);
    console.log(`Same-Scenario Comparison (${baseVersion} vs ${headVersion}): ${comparisons.length} cells`);
    for (const c of comparisons) {
      console.log(
        `  ${c.scenarioId.padEnd(22)} ${c.contextTier.padEnd(7)} base=${c.base.model}@${c.base.hostVersion} cand=${c.candidate.model}@${c.candidate.hostVersion} ` +
          `TTFT_P50=${fmtMs(c.base.ttftP50Ms)}->${fmtMs(c.candidate.ttftP50Ms)} ` +
          `Cache=${fmtPct(c.base.cacheHitRate)}->${fmtPct(c.candidate.cacheHitRate)} ${c.regression ? '[REGRESSION]' : '[OK]'}`,
      );
    }
    const outJson = getStr(flags, 'out-json');
    if (outJson) {
      fs.mkdirSync(path.dirname(outJson), { recursive: true });
      fs.writeFileSync(outJson, JSON.stringify({ ok: true, baseRuns, headRuns, comparisons }, null, 2));
    }
    return;
  }

  const hostVersion = getStr(flags, 'version-label') ?? '0.3.15-bench';
  const runs = runIsolatedProductionBench({
    scenarios,
    contexts,
    models,
    hostVersion,
    runsPerCell,
  });
  const trends = buildProductionBenchTrends(runs);
  console.log(`bench:production completed (${runs.length} cells, version=${hostVersion})`);
  for (const r of runs) {
    console.log(
      `  ${r.scenarioId.padEnd(22)} ${r.contextTier.padEnd(7)} ${r.model.padEnd(24)} ` +
        `First=${fmtMs(r.firstEventP50Ms)} FirstVis=${fmtMs(r.firstVisibleP50Ms)} TTFT_P50=${fmtMs(r.ttftP50Ms)} Total_P50=${fmtMs(r.totalP50Ms)} Cache=${fmtPct(r.cacheHitRate)}`,
    );
  }
  const resultsDir = path.join(resolveHostPkgDir(), 'benchmarks/results');
  const outJson =
    getStr(flags, 'out-json') ?? path.join(resultsDir, `production-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(outJson, JSON.stringify({ ok: true, runs, trends }, null, 2));
  console.log(`Report JSON: ${outJson}`);
}

main();
