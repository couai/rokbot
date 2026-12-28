import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_BENCH_CASES, selectBenchCases } from './cases/index.js';
import { loadModelConfigFromSource } from './host-driver.js';
import {
  printAbSummary,
  printSingleSummary,
  renderAbMarkdown,
  renderSingleMarkdown,
  writeReportFiles,
} from './report.js';
import { compareHosts, runHostBenchmark } from './runner.js';
import type { BenchSuite, BenchTier, ExecutionModeOpt, JudgeConfig } from './types.js';

function resolveHostPkgDir(): string {
  let cur = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const pkgJson = path.join(cur, 'package.json');
    if (fs.existsSync(pkgJson)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgJson, 'utf8')) as { name?: string };
        if (parsed.name === '@rokbot/host') return cur;
      } catch {
        // continue walking up
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return process.cwd();
}

const HOST_PKG_DIR = resolveHostPkgDir();
const REPO_ROOT = path.resolve(HOST_PKG_DIR, '../..');
const DEFAULT_RESULTS_DIR = path.join(HOST_PKG_DIR, 'benchmarks/results');
const DEFAULT_BASELINE_PATH = path.join(HOST_PKG_DIR, 'benchmarks/baseline.json');

function printUsage(): void {
  const coreCount = ALL_BENCH_CASES.filter((c) => c.suite === 'core').length;
  console.log(
    [
      'Usage: rokbot-host-bench <list|run|compare> [options]',
      '',
      'Commands:',
      `  list                       List benchmark cases (${ALL_BENCH_CASES.length} total; supports --suite core|full & --filter)`,
      '  run                        Run benchmark suite against one Host target',
      '  compare                    Run A/B comparison across two Host targets / modes',
      '',
      'Common options:',
      '  --tier deterministic|live  Tier 1 offline mock (default) or Tier 2 live LLM',
      `  --suite core|full          Core ${coreCount} fast cases (default for run/compare) or all ${ALL_BENCH_CASES.length} cases`,
      '  --runs <N>                 Repeat each case N times and average (default 1)',
      '  --filter <a,b>             Filter cases by id/title/dimension substring',
      '  --strict                   Also fail on P1 violations (head for comparisons)',
      '  --no-build                 Skip rebuilding WORKTREE target',
      '  --save-baseline            Also write packages/host/benchmarks/baseline.json',
      '',
      'Run options:',
      '  --target <ref|WORKTREE|url>  Target Host (default: WORKTREE)',
      '  --mode adaptive|single       Execution mode (default: adaptive)',
      '',
      'Compare options:',
      '  --base <ref|WORKTREE|url>    Baseline Host (default: HEAD)',
      '  --head <ref|WORKTREE|url>    Candidate Host (default: WORKTREE)',
      '  --base-mode adaptive|single  Baseline execution mode (default: adaptive)',
      '  --head-mode adaptive|single  Candidate execution mode (default: adaptive)',
      '',
      'Tier 2 live model & judge options:',
      '  --model-config <file.json>   Path to ModelRoutingConfig JSON',
      '  --model-from-data <dataDir>  Read model_config read-only from <dataDir>/host.db',
      '  --profile <id|model-substr>  Select a specific profile from model_config (sets default + voiceCall/subagent)',
      '  --judge                      Enable blind pairwise LLM-as-a-Judge',
      '  --judge-double               Run both A/B orders to cancel position bias',
      '  --judge-weight <0..1>        Judge blend weight (default: 0.30)',
      '  --judge-base-url <url>       Override judge OpenAI-compatible baseUrl',
      '  --judge-api-key <key>        Override judge API key',
      '  --judge-model <model>        Override judge model name',
    ].join('\n'),
  );
}

function parseFlags(argv: string[]): { sub: string; flags: Map<string, string | true> } {
  const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'help';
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

function parseTier(raw?: string): BenchTier {
  return raw === 'live' ? 'live' : 'deterministic';
}

function parseSuite(raw?: string): BenchSuite {
  return raw === 'full' ? 'full' : 'core';
}

function parseMode(raw?: string): ExecutionModeOpt {
  return raw === 'single' ? 'single' : 'adaptive';
}

async function main(): Promise<void> {
  const { sub, flags } = parseFlags(process.argv.slice(2));
  if (sub === 'help' || flags.has('help')) {
    printUsage();
    return;
  }

  if (sub === 'list') {
    const listSuite: BenchSuite = getStr(flags, 'suite') === 'core' ? 'core' : 'full';
    const filter = getStr(flags, 'filter');
    const selected = selectBenchCases({ suite: listSuite, filter });
    const coreTotal = selected.filter((c) => c.suite === 'core').length;
    console.log(
      `RokBot Host UX Benchmark Working Set (${selected.length} cases, ${coreTotal} core):\n`,
    );
    for (const c of selected) {
      const wt = c.caseWeight && c.caseWeight !== 1 ? `w=${c.caseWeight.toFixed(1)}` : 'w=1.0';
      console.log(
        `  [${c.suite.padEnd(4)}] ${c.id.padEnd(42)} ${c.dimension.padEnd(18)} ${wt.padEnd(6)} ${c.title}`,
      );
    }
    return;
  }

  const tier = parseTier(getStr(flags, 'tier'));
  const suite = parseSuite(getStr(flags, 'suite'));
  const runs = Math.max(1, Number.parseInt(getStr(flags, 'runs') ?? '1', 10) || 1);
  const filter = getStr(flags, 'filter');
  const profile = getStr(flags, 'profile');
  const noBuild = flags.has('no-build');
  const saveBaseline = flags.has('save-baseline') ? DEFAULT_BASELINE_PATH : undefined;

  const modelConfig =
    tier === 'live'
      ? loadModelConfigFromSource({
          modelConfigFile: getStr(flags, 'model-config'),
          modelFromDataDir: getStr(flags, 'model-from-data'),
          profile,
        })
      : undefined;
  const profileSlug = profile
    ? `-${profile.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 32)}`
    : '';

  const logProgress = (msg: string) => {
    console.log(`[bench] ${msg}`);
  };

  if (sub === 'run') {
    const target = getStr(flags, 'target') ?? 'WORKTREE';
    const mode = parseMode(getStr(flags, 'mode'));
    const report = await runHostBenchmark({
      target,
      tier,
      suite,
      mode,
      runs,
      filter,
      modelConfig,
      repoRoot: REPO_ROOT,
      noBuild,
      onProgress: logProgress,
    });
    printSingleSummary(report);
    const md = renderSingleMarkdown(report);
    const saved = writeReportFiles(
      DEFAULT_RESULTS_DIR,
      `run-${target}-${mode}-${tier}${profileSlug}`,
      report,
      md,
      saveBaseline,
    );
    console.log(`Report JSON: ${saved.jsonPath}`);
    console.log(`Report MD  : ${saved.mdPath}`);
    if (report.scorecard.hasP0Regression || (flags.has('strict') && report.scorecard.p1Violations.length > 0)) {
      process.exitCode = 1;
    }
    return;
  }

  if (sub === 'compare') {
    const base = getStr(flags, 'base') ?? 'HEAD';
    const head = getStr(flags, 'head') ?? 'WORKTREE';
    const baseMode = parseMode(getStr(flags, 'base-mode'));
    const headMode = parseMode(getStr(flags, 'head-mode'));

    let judgeConfig: JudgeConfig | undefined;
    if (flags.has('judge') && tier === 'live' && modelConfig) {
      const defProf =
        modelConfig.profiles?.find((p) => p.id === modelConfig.defaultRoute?.profileId) ??
        modelConfig.profiles?.[0];
      const defProv =
        modelConfig.providers?.find((p) => p.id === defProf?.providerId) ??
        modelConfig.providers?.[0];
      const baseUrl = getStr(flags, 'judge-base-url') ?? defProv?.baseUrl ?? '';
      const apiKey = getStr(flags, 'judge-api-key') ?? defProv?.apiKey ?? '';
      const model = getStr(flags, 'judge-model') ?? defProf?.model ?? '';
      if (baseUrl && model) {
        judgeConfig = {
          baseUrl,
          apiKey,
          model,
          doubleSwap: flags.has('judge-double'),
        };
      }
    }
    const judgeWeight = Number.parseFloat(getStr(flags, 'judge-weight') ?? '0.3');

    const report = await compareHosts({
      base,
      head,
      baseMode,
      headMode,
      tier,
      suite,
      runs,
      filter,
      modelConfig,
      judgeConfig,
      judgeWeight: Number.isFinite(judgeWeight) ? judgeWeight : 0.3,
      repoRoot: REPO_ROOT,
      noBuild,
      onProgress: logProgress,
    });

    printAbSummary(report);
    const md = renderAbMarkdown(report);
    const saved = writeReportFiles(
      DEFAULT_RESULTS_DIR,
      `ab-${base}-vs-${head}-${tier}${profileSlug}`,
      report,
      md,
      saveBaseline,
    );
    console.log(`Report JSON: ${saved.jsonPath}`);
    console.log(`Report MD  : ${saved.mdPath}`);
    if (
      report.comparison.verdict === 'REGRESSION' ||
      (flags.has('strict') && (report.head.scorecard.hasP0Regression || report.head.scorecard.p1Violations.length > 0))
    ) {
      process.exitCode = 1;
    }
    return;
  }

  console.error(`Unknown subcommand: ${sub}`);
  printUsage();
  process.exitCode = 2;
}

main().catch((err) => {
  console.error('[bench] Fatal error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
