#!/usr/bin/env node
// Generate and verify all direct-bundle recipes in host/recipes/host/ against the pinned f998b54 sources.
//
//   node --max-old-space-size=8192 host/recipes/generator/pipelines/all-host.mjs \
//     --source-root "$SCRATCH/host/src-f998b54/sand-host" \
//     --out host/recipes/host \
//     --target-out "$SCRATCH/host/gen-f998b54/seed" \
//     --report "$SCRATCH/host/gen-f998b54/report.json"
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { assemble, describeDifference, firstDifference, rebuild, verify } from '../lib/assemble.mjs';
import {
  buildBlobWorkerLibraryTail,
  buildHostLibraryTail,
  buildSandEvalLibraryTail,
} from '../lib/bridges.mjs';
import { createBlobWorkerLibraryRule } from '../lib/blob-worker-library.mjs';
import { createHostLibraryRule } from '../lib/host-library.mjs';
import { createSandEvalLibraryRule } from '../lib/sand-eval-library.mjs';
import { compress, recipeFor } from '../lib/recipe.mjs';
import {
  buildReleaseReliability,
  DIRECT_RELIABILITY_SPECS,
  hostReliableExtraEdits,
  sandEvalReliableExtraEdits,
} from '../lib/reliability.mjs';
import { loadSource, sha256 } from '../lib/source.mjs';
import { loadCard, python } from './host-library.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const hostDir = resolve(here, '../../..');
const defaultRecipesDir = join(hostDir, 'recipes/host');
const BYTEPATCH = join(hostDir, 'release/bytepatch.py');

const FORBIDDEN_TOKENS = [
  'grokbot-bytepatch',
  '/opt/grokbot',
  'GROKBOT_RUNTIME_DIR',
  'GROKBOT_EXECUTION_URL',
  '__grokbotPromptPolicy',
];

function arg(name, fallback = null) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : fallback;
}

function assertNoForbiddenTokens(text, label) {
  for (const tok of FORBIDDEN_TOKENS) {
    if (text.includes(tok)) {
      throw new Error(`${label}: contains forbidden token ${tok}`);
    }
  }
}

function generateLibraryWithChecks({ rule, sourceObj, outRecipePath, outTargetPath, workDir, checkLoad }) {
  const started = Date.now();
  const { edits } = rule.edits(sourceObj);
  const tail = Buffer.from(rule.tail(sourceObj), 'latin1');
  const { ordered, target } = assemble(sourceObj, edits, tail);
  const rebuilt = rebuild(sourceObj, ordered, tail);
  const diff = firstDifference(target, rebuilt);
  if (diff >= 0) {
    throw new Error(`${rule.target}: plan A and plan B disagree: ${describeDifference(target, rebuilt, diff)}`);
  }
  verify(sourceObj, ordered, target, { name: `${rule.target} (plans A/B agree)`, rules: [rule] });
  assertNoForbiddenTokens(target.toString('latin1'), rule.target);

  const recipe = recipeFor(sourceObj, ordered, tail, target);
  mkdirSync(dirname(outRecipePath), { recursive: true });
  writeFileSync(outRecipePath, compress(recipe));
  mkdirSync(dirname(outTargetPath), { recursive: true });
  writeFileSync(outTargetPath, target);

  const applied = join(workDir, `${rule.target.replaceAll('/', '__')}.applied.cjs`);
  python(['apply', '--source', sourceObj.path, '--patch', outRecipePath, '--output', applied]);
  const applyMatches = sha256(readFileSync(applied)) === sha256(target);
  if (!applyMatches) throw new Error(`${rule.target}: bytepatch apply mismatch`);

  const planPath = join(workDir, `${rule.target.replaceAll('/', '__')}.plan.json`);
  writeFileSync(planPath, JSON.stringify({ schema: 'rokbot-bytepatch/v1', sourceSha256: sourceObj.sha256, plan: recipe.plan }));
  const repinnedPath = join(workDir, `${rule.target.replaceAll('/', '__')}.repinned.gbp.gz`);
  python(['repin', '--source', sourceObj.path, '--plan', planPath, '--output', repinnedPath]);
  const repinned = join(workDir, `${rule.target.replaceAll('/', '__')}.repinned.cjs`);
  python(['apply', '--source', sourceObj.path, '--patch', repinnedPath, '--output', repinned]);
  const repinMatches = sha256(readFileSync(repinned)) === sha256(target);
  if (!repinMatches) throw new Error(`${rule.target}: bytepatch repin mismatch`);

  let load = null;
  if (checkLoad) {
    load = loadCard(dirname(sourceObj.path), outTargetPath);
    if (load.default?.error || load.deepStack?.error) {
      throw new Error(`${rule.target}: loadCard failed: ${JSON.stringify(load)}`);
    }
  }

  return {
    target: rule.target,
    source: rule.source,
    bytes: target.length,
    sha256: sha256(target),
    edits: ordered.length,
    planA_eq_B: true,
    planC: true,
    applyMatches,
    repinMatches,
    load,
    ms: Date.now() - started,
  };
}

function planCVerifySmallFile(targetPath, bytes) {
  const text = bytes.toString('utf8');
  assertNoForbiddenTokens(text, targetPath);
  if (targetPath.endsWith('.mjs')) {
    parse(text, { sourceType: 'module', errorRecovery: false });
  } else if (targetPath.endsWith('.cjs')) {
    parse(text, { sourceType: 'script', errorRecovery: false });
  } else if (targetPath.endsWith('.json')) {
    JSON.parse(text);
  } else {
    throw new Error(`Unexpected file extension: ${targetPath}`);
  }
}

function batchPythonRecipes(items, sourceRoot, outRecipesDir, workDir) {
  const specPath = join(workDir, 'batch-spec.json');
  writeFileSync(specPath, JSON.stringify({
    bytepatchDir: dirname(BYTEPATCH),
    sourceRoot,
    outRecipesDir,
    items,
  }));

  const pyScript = `
import base64, hashlib, json, sys
from pathlib import Path

spec = json.loads(Path(sys.argv[1]).read_text())
sys.path.insert(0, spec['bytepatchDir'])
import bytepatch

source_root = Path(spec['sourceRoot'])
out_dir = Path(spec['outRecipesDir'])
cache = {}
results = []

def monotonic_plan_from_ops(ops, source_len):
    plan = []
    cursor = 0
    pending = bytearray()
    for op in ops:
        if op[0] == 'copy':
            at, length = op[1], op[2]
            if at >= cursor:
                if at > cursor or pending:
                    plan.append({'from': [cursor, at], 'data': base64.b64encode(bytes(pending)).decode('ascii')})
                    pending.clear()
                cursor = at + length
                continue
            pending.extend(src_bytes[at:at + length])
        else:
            pending.extend(base64.b64decode(op[1]))
    if cursor < source_len or pending:
        plan.append({'from': [cursor, source_len], 'data': base64.b64encode(bytes(pending)).decode('ascii')})
    return plan

for item in spec['items']:
    src_rel = item['source']
    if src_rel not in cache:
        raw = (source_root / src_rel).read_bytes()
        cache[src_rel] = (raw, bytepatch.index_source(raw), bytepatch.PatchSource(raw))
    src_bytes, src_index, patch_src = cache[src_rel]
    target_bytes = Path(item['targetFile']).read_bytes()
    expected_sha = hashlib.sha256(target_bytes).hexdigest()

    recipe = bytepatch.create(src_bytes, target_bytes, index=src_index)
    patch_path = out_dir / item['patch']
    bytepatch.save(patch_path, recipe)

    loaded = bytepatch.load(patch_path)
    applied = bytepatch.apply(src_bytes, loaded)
    apply_ok = (hashlib.sha256(applied).hexdigest() == expected_sha) and (applied == target_bytes)

    plan = monotonic_plan_from_ops(loaded['ops'], len(src_bytes))
    repinned, repin_bytes = bytepatch.from_plan(src_bytes, plan)
    repin_ok = (hashlib.sha256(repin_bytes).hexdigest() == expected_sha) and (repin_bytes == target_bytes)

    if not (apply_ok and repin_ok):
        raise AssertionError(f"Mismatch on {item['target']}: apply={apply_ok}, repin={repin_ok}")

    results.append({
        'target': item['target'],
        'patch': item['patch'],
        'bytes': len(target_bytes),
        'sha256': expected_sha,
        'ops': len(loaded['ops']),
        'applyMatches': apply_ok,
        'repinMatches': repin_ok,
    })

print(json.dumps(results))
`;
  const scriptPath = join(workDir, 'batch_recipes.py');
  writeFileSync(scriptPath, pyScript);
  const res = spawnSync('python3', ['-B', scriptPath, specPath], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 600_000 });
  if (res.status !== 0) {
    throw new Error(`batch_recipes.py failed:\n${res.stderr}\n${res.stdout}`);
  }
  return JSON.parse(res.stdout.trim());
}

export function runAll({ sourceRoot, outRecipesDir, targetOutDir, reportPath }) {
  const started = Date.now();
  const manifest = JSON.parse(readFileSync(join(defaultRecipesDir, 'manifest.json'), 'utf8'));
  const version = manifest.archive?.version;
  if (!version) throw new Error('manifest.json missing archive.version');
  const workDir = mkdtempSync(join(tmpdir(), 'rokbot-gen-all-'));

  try {
    mkdirSync(outRecipesDir, { recursive: true });
    mkdirSync(targetOutDir, { recursive: true });

    const sourcesByName = {
      'host-main.cjs': loadSource(join(sourceRoot, 'host-main.cjs'), 'host-main.cjs'),
      'sand-eval-runner.cjs': loadSource(join(sourceRoot, 'sand-eval-runner.cjs'), 'sand-eval-runner.cjs'),
      'agent-isolation/agent-store-worker.cjs': loadSource(join(sourceRoot, 'agent-isolation/agent-store-worker.cjs'), 'agent-isolation/agent-store-worker.cjs'),
    };
    for (const [name, src] of Object.entries(sourcesByName)) {
      if (src.sha256 !== manifest.sourceSha256[name]) {
        throw new Error(`Source sha256 mismatch for ${name}: ${src.sha256} !== ${manifest.sourceSha256[name]}`);
      }
    }

    // 1. Build dynamic recovery bridge tails for all 3 direct-bundle libraries
    const hostTail = buildHostLibraryTail(sourcesByName);
    const sandEvalTail = buildSandEvalLibraryTail(sourcesByName);
    const blobWorkerTail = buildBlobWorkerLibraryTail(sourcesByName);

    // 2. Generate & check the 5 library bundles (A/B/C + bytepatch apply/repin + loadCard)
    // Generate sand-eval first so host-library loadCard can resolve its lazy sibling if tested.
    const libReports = [];

    const sandEvalBaseRule = createSandEvalLibraryRule({
      target: 'sand-eval-library.cjs',
      tailText: sandEvalTail.tail,
      exportedNames: sandEvalTail.exported,
    });
    libReports.push(generateLibraryWithChecks({
      rule: sandEvalBaseRule,
      sourceObj: sourcesByName['sand-eval-runner.cjs'],
      outRecipePath: join(outRecipesDir, 'sand-eval-library.cjs.gbp.gz'),
      outTargetPath: join(targetOutDir, 'sand-eval-library.cjs'),
      workDir,
      checkLoad: true,
    }));

    const hostBaseRule = createHostLibraryRule({
      target: 'host-library.cjs',
      tailText: hostTail.tail,
    });
    libReports.push(generateLibraryWithChecks({
      rule: hostBaseRule,
      sourceObj: sourcesByName['host-main.cjs'],
      outRecipePath: join(outRecipesDir, 'host-library.cjs.gbp.gz'),
      outTargetPath: join(targetOutDir, 'host-library.cjs'),
      workDir,
      checkLoad: true,
    }));

    const blobWorkerRule = createBlobWorkerLibraryRule({
      tailText: blobWorkerTail.tail,
    });
    libReports.push(generateLibraryWithChecks({
      rule: blobWorkerRule,
      sourceObj: sourcesByName['agent-isolation/agent-store-worker.cjs'],
      outRecipePath: join(outRecipesDir, 'blob-worker-library.cjs.gbp.gz'),
      outTargetPath: join(targetOutDir, 'blob-worker-library.cjs'),
      workDir,
      checkLoad: true,
    }));

    const sandEvalRelRule = createSandEvalLibraryRule({
      target: 'release-reliability/sand-eval-library-reliable.cjs',
      tailText: sandEvalTail.tail,
      exportedNames: sandEvalTail.exported,
      extraEdits: sandEvalReliableExtraEdits,
    });
    libReports.push(generateLibraryWithChecks({
      rule: sandEvalRelRule,
      sourceObj: sourcesByName['sand-eval-runner.cjs'],
      outRecipePath: join(outRecipesDir, 'release-reliability__sand-eval-library-reliable.cjs.gbp.gz'),
      outTargetPath: join(targetOutDir, 'release-reliability/sand-eval-library-reliable.cjs'),
      workDir,
      checkLoad: true,
    }));

    const hostRelRule = createHostLibraryRule({
      target: 'release-reliability/host-library-reliable.cjs',
      tailText: hostTail.tail,
      extraEdits: hostReliableExtraEdits,
    });
    libReports.push(generateLibraryWithChecks({
      rule: hostRelRule,
      sourceObj: sourcesByName['host-main.cjs'],
      outRecipePath: join(outRecipesDir, 'release-reliability__host-library-reliable.cjs.gbp.gz'),
      outTargetPath: join(targetOutDir, 'release-reliability/host-library-reliable.cjs'),
      workDir,
      checkLoad: true,
    }));

    // 3. Build remaining direct-bundle worker entry, provenances, and release-reliability metadata
    const smallTargets = new Map();
    const sourceBySmallTarget = new Map();
    const setSmall = (target, buf, source) => {
      smallTargets.set(target, buf);
      sourceBySmallTarget.set(target, source);
    };

    const workerEntryText = [
      `const { join } = require('node:path');`,
      `const { pathToFileURL } = require('node:url');`,
      `const runtime = process.env.ROKBOT_RUNTIME_DIR || join(__dirname, '../../../runtime');`,
      `import(pathToFileURL(join(runtime, 'recovered-blob-worker.mjs')).href)`,
      `  .then(module => module.startRecoveredBlobWorker(join(__dirname, '../..')))`,
      `  .catch(error => { console.error('[recovered-blob-worker] startup failed', error); process.exit(1); });`,
      '',
    ].join('\n');
    const workerEntryBuf = Buffer.from(workerEntryText, 'utf8');
    setSmall('recovered-worker/agent-isolation/agent-store-worker.cjs', workerEntryBuf, 'agent-isolation/agent-store-worker.cjs');

    const libReportByTarget = new Map(libReports.map(r => [r.target, r]));
    const hostProvBuf = Buffer.from(JSON.stringify({
      schema: 'rokbot-direct-bundle-provenance/v1',
      directBundle: true,
      source: `<user-project>/artifacts/host-${version}/sand-host/host-main.cjs`,
      sourceSha256: sourcesByName['host-main.cjs'].sha256,
      destination: '<user-project>/.runtime/host-library.cjs',
      sha256: libReportByTarget.get('host-library.cjs').sha256,
      patches: ['Direct-bundle AST extraction & live lexical binding mutation (__rokbotDirectBundle)'],
      exported: hostTail.exported,
    }, null, 2) + '\n', 'utf8');
    setSmall('host-library-provenance.json', hostProvBuf, 'host-main.cjs');

    const sandEvalProvBuf = Buffer.from(JSON.stringify({
      schema: 'rokbot-direct-bundle-provenance/v1',
      directBundle: true,
      source: `<user-project>/artifacts/host-${version}/sand-host/sand-eval-runner.cjs`,
      sourceSha256: sourcesByName['sand-eval-runner.cjs'].sha256,
      destination: '<user-project>/.runtime/sand-eval-library.cjs',
      sha256: libReportByTarget.get('sand-eval-library.cjs').sha256,
      patches: ['Direct-bundle AST extraction & live lexical binding mutation (__rokbotDirectBundle)'],
      exported: sandEvalTail.exported,
    }, null, 2) + '\n', 'utf8');
    setSmall('sand-eval-library-provenance.json', sandEvalProvBuf, 'sand-eval-runner.cjs');

    const blobWorkerProvBuf = Buffer.from(JSON.stringify({
      schema: 'rokbot-direct-bundle-provenance/v1',
      directBundle: true,
      source: `<user-project>/artifacts/host-${version}/sand-host/agent-isolation/agent-store-worker.cjs`,
      sourceSha256: sourcesByName['agent-isolation/agent-store-worker.cjs'].sha256,
      sha256: libReportByTarget.get('blob-worker-library.cjs').sha256,
      entry: '<user-project>/.runtime/recovered-worker/agent-isolation/agent-store-worker.cjs',
      entrySha256: sha256(workerEntryBuf),
      patches: ['Direct-bundle worker factory bridge (__rokbotDirectBundle)'],
      bindings: blobWorkerTail.bindings,
      sharedBindings: blobWorkerTail.sharedBindings,
    }, null, 2) + '\n', 'utf8');
    setSmall('blob-worker-library-provenance.json', blobWorkerProvBuf, 'agent-isolation/agent-store-worker.cjs');

    const relFiles = buildReleaseReliability({
      hostLibraryReliableBytes: readFileSync(join(targetOutDir, 'release-reliability/host-library-reliable.cjs')),
      sandEvalLibraryReliableBytes: readFileSync(join(targetOutDir, 'release-reliability/sand-eval-library-reliable.cjs')),
      hostProvenanceBytes: Buffer.from(JSON.stringify({
        schema: 'rokbot-direct-bundle-provenance/v1',
        directBundle: true,
        source: `sand-host/host-main.cjs`,
        sourceSha256: sourcesByName['host-main.cjs'].sha256,
        target: 'host-library-reliable.cjs',
        sha256: libReportByTarget.get('release-reliability/host-library-reliable.cjs').sha256,
        exported: hostTail.exported,
      }, null, 2) + '\n', 'utf8'),
      sandEvalProvenanceBytes: Buffer.from(JSON.stringify({
        schema: 'rokbot-direct-bundle-provenance/v1',
        directBundle: true,
        source: `sand-host/sand-eval-runner.cjs`,
        sourceSha256: sourcesByName['sand-eval-runner.cjs'].sha256,
        target: 'sand-eval-library-reliable.cjs',
        sha256: libReportByTarget.get('release-reliability/sand-eval-library-reliable.cjs').sha256,
        exported: sandEvalTail.exported,
      }, null, 2) + '\n', 'utf8'),
      blobWorkerProvenanceBytes: blobWorkerProvBuf,
      appliedPatches: [
        ...DIRECT_RELIABILITY_SPECS.host.map(s => `host:${s.id}`),
        ...DIRECT_RELIABILITY_SPECS.sandEval.map(s => `sand-eval:${s.id}`),
      ],
    });
    for (const [k, v] of relFiles.entries()) {
      if (k === 'release-reliability/host-library-reliable.cjs' || k === 'release-reliability/sand-eval-library-reliable.cjs') continue;
      const src = k.includes('sand-eval')
        ? 'sand-eval-runner.cjs'
        : k.includes('blob-worker')
          ? 'agent-isolation/agent-store-worker.cjs'
          : 'host-main.cjs';
      setSmall(k, v, src);
    }

    // 4. Rebuild manifest.files cleanly for direct-bundle targets
    const entries = [
      ...libReports.map(r => ({
        source: r.source,
        target: r.target,
        patch: `${r.target.replaceAll('/', '__')}.gbp.gz`,
      })),
      ...[...smallTargets.keys()].map(target => ({
        source: sourceBySmallTarget.get(target),
        target,
        patch: `${target.replaceAll('/', '__')}.gbp.gz`,
      })),
    ].sort((a, b) => a.target.localeCompare(b.target));
    manifest.files = entries;

    // 5. Plan C verify & write all small targets to targetOutDir
    const batchItems = [];
    for (const entry of entries) {
      if (libReportByTarget.has(entry.target)) continue;
      const bytes = smallTargets.get(entry.target);
      planCVerifySmallFile(entry.target, bytes);
      const outPath = join(targetOutDir, entry.target);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, bytes);
      batchItems.push({
        source: entry.source,
        target: entry.target,
        patch: entry.patch,
        targetFile: outPath,
      });
    }

    const smallReports = batchPythonRecipes(batchItems, sourceRoot, outRecipesDir, workDir);

    const summary = {
      version,
      directBundle: true,
      totalRecipes: entries.length,
      libraryRecipes: libReports.length,
      smallRecipes: smallReports.length,
      allApplyMatched: libReports.every(r => r.applyMatches) && smallReports.every(r => r.applyMatches),
      allRepinMatched: libReports.every(r => r.repinMatches) && smallReports.every(r => r.repinMatches),
      elapsedMs: Date.now() - started,
      libraries: libReports,
    };

    writeFileSync(
      join(outRecipesDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2) + '\n',
    );

    if (reportPath) {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, JSON.stringify({ summary, smallReports, manifest }, null, 2) + '\n');
    }
    return summary;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sourceRoot = arg('--source-root');
  const outRecipesDir = arg('--out', defaultRecipesDir);
  const targetOutDir = arg('--target-out');
  const reportPath = arg('--report', null);
  if (!sourceRoot || !targetOutDir) {
    throw new Error('Usage: all-host.mjs --source-root <dir> --out <recipes-dir> --target-out <seed-dir> [--report <file>]');
  }
  const summary = runAll({ sourceRoot, outRecipesDir, targetOutDir, reportPath });
  console.log(JSON.stringify(summary, null, 2));
}
