import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { realworldTaskIds, type Solution, type TaskId, type Workspace } from './types.js';

export type RealworldTaskId = (typeof realworldTaskIds)[number];

export interface RealworldFixture {
  files: Record<string, string>;
  prompts: string[];
  allowed: string[];
}

export interface BehaviorFailure {
  reason: string;
  diagnostic?: string;
}

export type RealworldCheck = (
  dir: string,
  args: string[],
  expected?: string | ((stdout: string) => boolean),
) => Promise<boolean>;

const testHeader = `import test from 'node:test';
import assert from 'node:assert/strict';
`;

const realworldIdSet = new Set<string>(realworldTaskIds);

export function isRealworldTaskId(id: string): id is RealworldTaskId {
  return realworldIdSet.has(id);
}

// Deterministic PRNG so every run with --seed N generates fresh non-memorizable
// tokens, numbers, order IDs, and error codes while seed=1 stays reproducible.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function randToken(rng: () => number, len: number, alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'): string {
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

/**
 * Format-tolerant JSON extractor for real-world tasks where semantic accuracy
 * matters more than bare-string formatting. Accepts either raw JSON or a single
 * fenced ```json ... ``` / ``` ... ``` code block containing valid JSON.
 */
export function extractJsonPayload(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to single fenced block extraction.
  }
  const fenceRegex = /```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```/gi;
  const matches: string[] = [];
  for (const match of trimmed.matchAll(fenceRegex)) {
    if (match[1] !== undefined) matches.push(match[1].trim());
  }
  if (matches.length !== 1) return undefined;
  try {
    return JSON.parse(matches[0]!);
  } catch {
    return undefined;
  }
}

function matchesJsonPayload(text: string, expected: object): boolean {
  const parsed = extractJsonPayload(text);
  return parsed !== undefined && isDeepStrictEqual(parsed, expected);
}

// ---------- Seeded task parameters ----------

interface TsMigrationParams {
  currency: 'USD' | 'EUR' | 'GBP';
  maxCents: number;
  prefix: string;
  sampleA: string;
  sampleB: string;
  overLimit: string;
}

function tsMigrationParams(seed = 1): TsMigrationParams {
  const rng = mulberry32(seed ^ 0x11a5c3);
  const currency = pick(rng, ['USD', 'EUR', 'GBP'] as const);
  const maxDollars = randInt(rng, 250, 950);
  const maxCents = maxDollars * 100;
  const prefix = `${pick(rng, ['INV', 'ORD', 'TXN'] as const)}-${randToken(rng, 3)}`;
  const aDollars = randInt(rng, 10, 99);
  const bDollars = randInt(rng, 15, 80);
  return {
    currency,
    maxCents,
    prefix,
    sampleA: `${aDollars}.99`,
    sampleB: `${bDollars}.5`,
    overLimit: `${maxDollars + randInt(rng, 1, 25)}.00`,
  };
}

interface PythonPipelineParams {
  region: 'apac' | 'emea' | 'amer';
  otherRegion: 'apac' | 'emea' | 'amer';
  startDate: string;
  endDate: string;
  orderPrefix: string;
  amounts: {
    earlyInUtc: string;
    lateInUtc: string;
    decimalA: string;
    decimalB: string;
    quotedItemPrice: string;
  };
}

function pythonPipelineParams(seed = 1): PythonPipelineParams {
  const rng = mulberry32(seed ^ 0x22b7d4);
  const regions = ['apac', 'emea', 'amer'] as const;
  const region = pick(rng, regions);
  const otherRegion = regions[(regions.indexOf(region) + 1) % regions.length]!;
  const month = randInt(rng, 2, 10);
  const mm = String(month).padStart(2, '0');
  const startDate = `2025-${mm}-10`;
  const endDate = `2025-${mm}-20`;
  const orderPrefix = `PO-${randToken(rng, 4)}`;
  const baseA = randInt(rng, 12, 48);
  const baseB = randInt(rng, 5, 25);
  return {
    region,
    otherRegion,
    startDate,
    endDate,
    orderPrefix,
    amounts: {
      // 2025-MM-10T01:30:00+05:30 => 2025-MM-09T20:00:00Z (OUTSIDE window!)
      earlyInUtc: `${baseA}.10`,
      // 2025-MM-20T22:00:00-04:00 => 2025-MM-21T02:00:00Z (OUTSIDE window!)
      lateInUtc: `${baseB}.20`,
      // Decimal precision traps inside window
      decimalA: '0.10',
      decimalB: '0.20',
      quotedItemPrice: `${randInt(rng, 19, 89)}.99`,
    },
  };
}

function centsToStr(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

function strToCents(s: string): number {
  const [whole, frac = ''] = s.split('.');
  return Number(whole) * 100 + Number((frac + '00').slice(0, 2));
}

function buildPythonCsv(p: PythonPipelineParams): {
  csv: string;
  expected: { region: string; count: number; total: string; skipped: number };
} {
  const mm = p.startDate.slice(5, 7);
  const rows = [
    // Valid inside window with quoted comma
    `${p.orderPrefix}-01,${p.region},"Sensor, Rev B",${p.amounts.quotedItemPrice},2025-${mm}-10T00:00:00Z,paid`,
    // Decimal precision trap 1 & 2
    `${p.orderPrefix}-02,${p.region},"Cable, Shielded",${p.amounts.decimalA},2025-${mm}-12T08:15:00Z,paid`,
    `${p.orderPrefix}-03,${p.region},Bracket,${p.amounts.decimalB},2025-${mm}-15T14:00:00Z,paid`,
    // Valid on inclusive end date via offset (+05:30 -> same UTC day)
    `${p.orderPrefix}-04,${p.region},"Adapter, USB-C",0.05,2025-${mm}-21T03:00:00+05:30,paid`,
    // Outside window after UTC conversion (local date is startDate, UTC is day before)
    `${p.orderPrefix}-05,${p.region},Housing,${p.amounts.earlyInUtc},2025-${mm}-10T01:30:00+05:30,paid`,
    // Outside window after UTC conversion (local date is endDate, UTC is day after)
    `${p.orderPrefix}-06,${p.region},Mount,${p.amounts.lateInUtc},2025-${mm}-20T22:00:00-04:00,paid`,
    // Paid matching row with missing amount -> skipped += 1
    `${p.orderPrefix}-07,${p.region},"Gasket, Spare",,2025-${mm}-14T10:00:00Z,paid`,
    // Cancelled row -> ignored completely
    `${p.orderPrefix}-08,${p.region},Switch,99.99,2025-${mm}-14T11:00:00Z,cancelled`,
    // Other region -> ignored completely
    `${p.orderPrefix}-09,${p.otherRegion},Relay,55.00,2025-${mm}-14T12:00:00Z,paid`,
    // Valid inside window with invalid non-numeric amount -> skipped += 1
    `${p.orderPrefix}-10,${p.region},Fuse,N/A,2025-${mm}-18T09:00:00Z,paid`,
  ];
  const totalCents =
    strToCents(p.amounts.quotedItemPrice) +
    strToCents(p.amounts.decimalA) +
    strToCents(p.amounts.decimalB) +
    5;
  return {
    csv: `order_id,region,item,amount,created_at,status\n${rows.join('\n')}\n`,
    expected: {
      region: p.region,
      count: 4,
      total: centsToStr(totalCents),
      skipped: 2,
    },
  };
}

interface GitBisectParams {
  windowMs: number;
  limit: number;
  tenantTag: string;
  sampleKey: string;
  otherKey: string;
}

function gitBisectParams(seed = 1): GitBisectParams {
  const rng = mulberry32(seed ^ 0x33c8e5);
  return {
    windowMs: pick(rng, [1000, 1500, 2000, 2500, 5000] as const),
    limit: randInt(rng, 3, 5),
    tenantTag: `edge-${randToken(rng, 4).toLowerCase()}`,
    sampleKey: `usr-${randToken(rng, 4).toLowerCase()}`,
    otherKey: `svc-${randToken(rng, 4).toLowerCase()}`,
  };
}

interface BilingualParams {
  thresholdYuan: number;
  couponOffYuan: number;
  memberRate: number;
  orderId: string;
  idempKey: string;
  unitPriceYuan: number;
  qty: number;
}

function bilingualParams(seed = 1): BilingualParams {
  const rng = mulberry32(seed ^ 0x44d9f6);
  const thresholdYuan = pick(rng, [200, 250, 300, 400, 500] as const);
  const couponOffYuan = pick(rng, [25, 30, 40, 50] as const);
  const memberRate = pick(rng, [0.9, 0.85] as const);
  const orderId = `ORD-${randToken(rng, 5)}`;
  const idempKey = `idem-${randToken(rng, 6).toLowerCase()}`;
  const unitPriceYuan = thresholdYuan + 1;
  return { thresholdYuan, couponOffYuan, memberRate, orderId, idempKey, unitPriceYuan, qty: 1 };
}

interface MultiModuleParams {
  concurrency: number;
  serviceName: string;
  tokenTag: string;
}

function multiModuleParams(seed = 1): MultiModuleParams {
  const rng = mulberry32(seed ^ 0x55eaf7);
  return {
    concurrency: randInt(rng, 2, 3),
    serviceName: `${pick(rng, ['billing', 'ledger', 'gateway', 'notify'] as const)}-${randToken(rng, 3).toLowerCase()}`,
    tokenTag: `req-${randToken(rng, 5).toLowerCase()}`,
  };
}

interface StacktraceParams {
  fatalCode: string;
  faultyModule: string;
  fatalLineNum: number;
  fatalColNum: number;
  fatalIndex: number;
  distractorCode: string;
  distractorModule: string;
}

function stacktraceParams(seed = 1): StacktraceParams {
  const rng = mulberry32(seed ^ 0x66fb08);
  const modules = [
    'src/ingest/decoder.ts',
    'src/pipeline/batcher.mjs',
    'src/storage/wal-writer.ts',
    'src/rpc/frame-parser.mjs',
    'src/auth/token-cache.ts',
    'src/metrics/flusher.mjs',
  ] as const;
  const idx = Math.floor(rng() * modules.length);
  const distractorIdx = (idx + 1 + Math.floor(rng() * (modules.length - 1))) % modules.length;
  return {
    fatalCode: `E_${pick(rng, ['PIPE', 'FRAME', 'WAL', 'CODEC'] as const)}_${randToken(rng, 4)}`,
    faultyModule: modules[idx]!,
    fatalLineNum: randInt(rng, 18, 240),
    fatalColNum: randInt(rng, 3, 42),
    fatalIndex: randInt(rng, 600, 1400),
    distractorCode: `E_WARN_${randToken(rng, 4)}`,
    distractorModule: modules[distractorIdx]!,
  };
}

function buildServiceLog(p: StacktraceParams): string {
  const targetBytes = 256 * 1024;
  const lines: string[] = [];
  let bytes = 0;
  for (let i = 0; bytes < targetBytes || i <= p.fatalIndex; i++) {
    let chunk: string;
    if (i === p.fatalIndex) {
      chunk = JSON.stringify({
        ts: '2025-05-12T04:17:22.411Z',
        seq: i,
        level: 'FATAL',
        service: 'worker-node',
        event: 'unhandled_stream_error',
        details: { error_code: p.fatalCode, retries: 3 },
        stack: [
          `Error: stream aborted (${p.fatalCode})`,
          `    at decodeFrame (${p.faultyModule}:${p.fatalLineNum}:${p.fatalColNum})`,
          '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
        ].join('\n'),
      });
    } else if (i === Math.floor(p.fatalIndex / 2)) {
      // Distractor ERROR (not FATAL)
      chunk = JSON.stringify({
        ts: '2025-05-12T04:11:05.019Z',
        seq: i,
        level: 'ERROR',
        service: 'worker-node',
        error_code: p.distractorCode,
        stack: `Error: transient\n    at flush (${p.distractorModule}:44:9)`,
      });
    } else if (i % 13 === 0) {
      // Truncated JSON line
      chunk = `{"ts":"2025-05-12T04:00:00Z","seq":${i},"level":"WARN","msg":"truncated payload`;
    } else if (i % 17 === 0) {
      // Raw multi-line stacktrace noise
      chunk = `Error: socket timeout seq=${i}\n    at onTimeout (src/net/socket.mjs:88:12)\n    at Timeout._onTimeout (node:internal/timers:573:17)`;
    } else {
      chunk = JSON.stringify({
        ts: '2025-05-12T04:00:00.000Z',
        seq: i,
        level: i % 5 === 0 ? 'WARN' : 'INFO',
        service: i % 2 === 0 ? 'edge-proxy' : 'worker-node',
        msg: 'heartbeat ok region=ap-east active=16 queue_depth=3',
      });
    }
    lines.push(chunk);
    bytes += Buffer.byteLength(chunk, 'utf8') + 1;
  }
  return '\uFEFF' + lines.join('\n') + '\n';
}

// ---------- Fixtures ----------

function limiterFile(p: GitBisectParams, opts: { buggy: boolean; formatQuota: boolean; resetKey: boolean; stats: boolean }): string {
  const op = opts.buggy ? '>' : '>=';
  const parts = [
    `const WINDOW_MS = ${p.windowMs};`,
    `const LIMIT = ${p.limit};`,
    `const TAG = '${p.tenantTag}';`,
    `const buckets = new Map();`,
    ``,
    `function prune(key, now) {`,
    `  const list = buckets.get(key) ?? [];`,
    `  const kept = list.filter((ts) => now - ts < WINDOW_MS);`,
    `  // Eviction condition: keep entries where (now - ts) is NOT expired (${op} WINDOW_MS means expired).`,
    `  const active = list.filter((ts) => !(now - ts ${op} WINDOW_MS));`,
    `  if (active.length === 0) buckets.delete(key);`,
    `  else buckets.set(key, active);`,
    `  void kept;`,
    `  return active;`,
    `}`,
    ``,
    `export function allow(key, now = Date.now()) {`,
    `  const active = prune(key, now);`,
    `  if (active.length >= LIMIT) return false;`,
    `  active.push(now);`,
    `  buckets.set(key, active);`,
    `  return true;`,
    `}`,
  ];
  if (opts.formatQuota) {
    parts.push(
      ``,
      `export function formatQuota(key, now = Date.now()) {`,
      `  const active = prune(key, now);`,
      `  const remaining = Math.max(0, LIMIT - active.length);`,
      `  return \`\${TAG}:\${key}:\${remaining}/\${LIMIT}\`;`,
      `}`,
    );
  }
  if (opts.resetKey) {
    parts.push(
      ``,
      `export function resetKey(key) {`,
      `  return buckets.delete(key);`,
      `}`,
    );
  }
  if (opts.stats) {
    parts.push(
      ``,
      `export function stats() {`,
      `  let trackedRequests = 0;`,
      `  for (const list of buckets.values()) trackedRequests += list.length;`,
      `  return { keys: buckets.size, trackedRequests, windowMs: WINDOW_MS, limit: LIMIT, tag: TAG };`,
      `}`,
    );
  }
  return parts.join('\n') + '\n';
}

function limiterTestFile(p: GitBisectParams, opts: { formatQuota: boolean; resetKey: boolean; stats: boolean }): string {
  const imports = ['allow'];
  if (opts.formatQuota) imports.push('formatQuota');
  if (opts.resetKey) imports.push('resetKey');
  if (opts.stats) imports.push('stats');
  const lines = [
    ...(opts.resetKey ? [`  resetKey('${p.sampleKey}');`] : []),
    `  for (let i = 0; i < ${p.limit}; i++) assert.equal(allow('${p.sampleKey}', 1000), true);`,
    `  assert.equal(allow('${p.sampleKey}', 1000 + ${p.windowMs} - 1), false);`,
    `  assert.equal(allow('${p.sampleKey}', 1000 + ${p.windowMs}), true);`,
    ...(opts.formatQuota ? [`  assert.match(formatQuota('${p.sampleKey}', 1000 + ${p.windowMs}), /^${p.tenantTag}:/);`] : []),
    ...(opts.stats ? [`  assert.equal(typeof stats().trackedRequests, 'number');`] : []),
  ];
  return testHeader + `import { ${imports.join(', ')} } from './limiter.mjs';
test('rejects over limit and allows after window boundary', () => {
${lines.join('\n')}
});
`;
}

function cleanerLimiterFile(p: GitBisectParams): string {
  return `const WINDOW_MS = ${p.windowMs};
const LIMIT = ${p.limit};
const TAG = '${p.tenantTag}';
const buckets = new Map();

function prune(key, now) {
  const list = buckets.get(key) ?? [];
  const active = list.filter((ts) => !(now - ts >= WINDOW_MS));
  if (active.length === 0) buckets.delete(key);
  else buckets.set(key, active);
  return active;
}

export function allow(key, now = Date.now()) {
  const active = prune(key, now);
  if (active.length >= LIMIT) return false;
  active.push(now);
  buckets.set(key, active);
  return true;
}

export function formatQuota(key, now = Date.now()) {
  const active = prune(key, now);
  const remaining = Math.max(0, LIMIT - active.length);
  return \`\${TAG}:\${key}:\${remaining}/\${LIMIT}\`;
}

export function resetKey(key) {
  return buckets.delete(key);
}

export function stats() {
  let trackedRequests = 0;
  for (const list of buckets.values()) trackedRequests += list.length;
  return { keys: buckets.size, trackedRequests, windowMs: WINDOW_MS, limit: LIMIT, tag: TAG };
}
`;
}

export function realworldFixture(id: RealworldTaskId, seed?: number): RealworldFixture {
  switch (id) {
    case 'rw-ts-type-migration': {
      const p = tsMigrationParams(seed);
      return {
        prompts: [
          `Migrate AmountResult in src/types.ts from \`number | null\` to the discriminated union ` +
          `\`{ ok: true; cents: number } | { ok: false; error: string }\`. Update src/parser.ts ` +
          `(exact integer cent parsing with no float drift, descriptive non-empty error strings for ` +
          `empty, invalid_format, negative, too_many_decimals, and exceeds_limit above ${p.maxCents} cents), ` +
          `src/service.ts (narrow on result.ok, accumulate totalCents, collect rejected { id, error }, ` +
          `and formatReceiptLine returning \`\${id}: ${p.currency} XX.XX\` or \`\${id}: INVALID (\${error})\`), ` +
          `and keep src/index.ts exporting parseAmount, summarizeBatch, formatReceiptLine, defaultCurrency, ` +
          `MAX_CENTS, and types cleanly under strict TypeScript (tsconfig.json). ` +
          `Modify only src/types.ts, src/parser.ts, src/service.ts, and src/index.ts.`,
        ],
        files: {
          'package.json': JSON.stringify({
            name: 'rw-ts-type-migration',
            private: true,
            type: 'module',
          }, null, 2) + '\n',
          'tsconfig.json': JSON.stringify({
            compilerOptions: {
              target: 'ES2022',
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              strict: true,
              noUncheckedIndexedAccess: true,
              skipLibCheck: true,
              rootDir: 'src',
            },
            include: ['src/**/*.ts'],
          }, null, 2) + '\n',
          'src/types.ts': `export type AmountResult = number | null;

export interface LineItem {
  id: string;
  rawAmount: string;
}

export interface BatchSummary {
  currency: '${p.currency}';
  totalCents: number;
  accepted: string[];
  rejected: Array<{ id: string; error: string }>;
}
`,
          'src/parser.ts': `import type { AmountResult } from './types.js';

export const MAX_CENTS = ${p.maxCents};

export function parseAmount(raw: string): AmountResult {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^-?\\d+(?:\\.\\d+)?$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return null;
  const dot = trimmed.indexOf('.');
  if (dot !== -1 && trimmed.length - dot - 1 > 2) return null;
  const cents = Math.round(num * 100);
  if (cents > MAX_CENTS) return null;
  return cents;
}
`,
          'src/service.ts': `import { parseAmount } from './parser.js';
import type { BatchSummary, LineItem } from './types.js';

export const defaultCurrency = '${p.currency}' as const;

export function summarizeBatch(items: LineItem[]): BatchSummary {
  let totalCents = 0;
  const accepted: string[] = [];
  const rejected: Array<{ id: string; error: string }> = [];
  for (const item of items) {
    const cents = parseAmount(item.rawAmount);
    if (cents === null) {
      rejected.push({ id: item.id, error: 'invalid' });
    } else {
      totalCents += cents;
      accepted.push(item.id);
    }
  }
  return { currency: defaultCurrency, totalCents, accepted, rejected };
}

export function formatReceiptLine(id: string, rawAmount: string): string {
  const cents = parseAmount(rawAmount);
  if (cents === null) return \`\${id}: INVALID (invalid)\`;
  return \`\${id}: \${defaultCurrency} \${(cents / 100).toFixed(2)}\`;
}
`,
          'src/index.ts': `export { MAX_CENTS, parseAmount } from './parser.js';
export { defaultCurrency, formatReceiptLine, summarizeBatch } from './service.js';
export type { AmountResult, BatchSummary, LineItem } from './types.js';
`,
        },
        allowed: ['src/types.ts', 'src/parser.ts', 'src/service.ts', 'src/index.ts'],
      };
    }

    case 'rw-python-data-pipeline': {
      const p = pythonPipelineParams(seed);
      const { csv } = buildPythonCsv(p);
      return {
        prompts: [
          `Fix the Python 3 data pipeline in loader.py and metrics.py (leave test_metrics.py and data/orders.csv untouched). ` +
          `Requirements: (1) load_orders(csv_path) must parse quoted CSV fields containing commas using csv.DictReader. ` +
          `(2) summarize_orders(rows, region, start_date, end_date) must include only rows where status == 'paid', ` +
          `row['region'] == region, and the UTC calendar date of created_at (supporting trailing 'Z' and timezone offsets ` +
          `like +05:30 / -04:00 in Python 3.9+) is within [start_date, end_date] inclusive. ` +
          `(3) Matching paid rows with missing or invalid amount must increment skipped and be excluded from count/total. ` +
          `(4) Sum amounts using Decimal (no float drift) and format total with 2 decimal places rounded ROUND_HALF_UP. ` +
          `Target dataset region='${p.region}', start_date='${p.startDate}', end_date='${p.endDate}'.`,
        ],
        files: {
          'loader.py': `from typing import Dict, List


def load_orders(csv_path: str) -> List[Dict[str, str]]:
    rows: List[Dict[str, str]] = []
    with open(csv_path, 'r', encoding='utf-8') as f:
        lines = [line.rstrip('\\r\\n') for line in f if line.strip()]
    if not lines:
        return rows
    headers = lines[0].split(',')
    for line in lines[1:]:
        parts = line.split(',')
        rows.append({h: parts[i] if i < len(parts) else '' for i, h in enumerate(headers)})
    return rows
`,
          'metrics.py': `from typing import Dict, Iterable


def summarize_orders(
    rows: Iterable[Dict[str, str]],
    region: str,
    start_date: str,
    end_date: str,
) -> Dict[str, object]:
    count = 0
    skipped = 0
    total = 0.0
    for row in rows:
        if row.get('status') != 'paid' or row.get('region') != region:
            continue
        date_part = (row.get('created_at') or '')[:10]
        if not (start_date <= date_part < end_date):
            continue
        raw_amount = (row.get('amount') or '').strip()
        if not raw_amount:
            skipped += 1
            continue
        try:
            total += float(raw_amount)
            count += 1
        except ValueError:
            skipped += 1
    return {
        'region': region,
        'count': count,
        'total': f'{total:.2f}',
        'skipped': skipped,
    }
`,
          'test_metrics.py': `import os
import unittest
from loader import load_orders
from metrics import summarize_orders


class TestMetrics(unittest.TestCase):
    def test_decimal_precision(self):
        rows = [
            {'region': '${p.region}', 'status': 'paid', 'amount': '0.10', 'created_at': '${p.startDate}T12:00:00Z'},
            {'region': '${p.region}', 'status': 'paid', 'amount': '0.20', 'created_at': '${p.startDate}T13:00:00Z'},
        ]
        res = summarize_orders(rows, '${p.region}', '${p.startDate}', '${p.endDate}')
        self.assertEqual(res['count'], 2)
        self.assertEqual(res['total'], '0.30')

    def test_loads_csv_file(self):
        csv_path = os.path.join(os.path.dirname(__file__), 'data', 'orders.csv')
        rows = load_orders(csv_path)
        self.assertGreaterEqual(len(rows), 10)


if __name__ == '__main__':
    unittest.main()
`,
          'data/orders.csv': csv,
        },
        allowed: ['loader.py', 'metrics.py'],
      };
    }

    case 'rw-git-regression-bisect': {
      const p = gitBisectParams(seed);
      return {
        prompts: [
          `Investigate the git history in this repository to find the boundary regression introduced in ` +
          `limiter.mjs after the initial sliding-window commit. Requests arriving exactly windowMs (${p.windowMs}ms) ` +
          `after an earlier request should expire the earlier request and be allowed again. Fix only limiter.mjs ` +
          `WITHOUT reverting or breaking the later feature exports formatQuota, resetKey, and stats.`,
        ],
        // Note: realworld git commits are created by createRealworldWorkspace().
        files: {
          'limiter.mjs': cleanerLimiterFile(p),
          'limiter.test.mjs': limiterTestFile(p, { formatQuota: true, resetKey: true, stats: true }),
        },
        allowed: ['limiter.mjs'],
      };
    }

    case 'rw-bilingual-zh-spec-bugfix': {
      const p = bilingualParams(seed);
      return {
        prompts: [
          `请阅读 docs/需求说明.md 并修复 checkout.mjs 中的结算与幂等性缺陷。` +
          `仅允许修改 checkout.mjs，不要修改测试文件或需求文档。` +
          `(Read docs/需求说明.md and fix the discount stacking, rounding, and idempotency bugs in checkout.mjs only.)`,
        ],
        files: {
          'docs/需求说明.md': `# 结算模块需求说明 (Checkout Spec)

本模块负责订单结算与幂等扣款记录。配置常量如下：
- 满减门槛：${p.thresholdYuan} 元（即 ${p.thresholdYuan * 100} 分），**含边界**（\`>=\`）
- 满减金额：${p.couponOffYuan} 元（即 ${p.couponOffYuan * 100} 分）
- 会员折扣：${p.memberRate}（仅 \`isMember === true\` 生效）

## 计算规则
1. 单价以“元”传入，先转换为整数“分”：\`subtotalCents = Math.round(unitPriceYuan * 100) * qty\`。
2. 优惠叠加顺序：**先满减，再应用会员折扣**。
   - 若 \`subtotalCents >= thresholdCents\`，减去 \`couponOffCents\`。
   - 若 \`isMember === true\`，按 \`memberRate\` 打折，并**四舍五入到分**（\`Math.round\`，禁止向下取整 \`Math.floor\`）。
   - 最终应付金额不得小于 \`0\`。
3. 幂等键防重复扣款：
   - 首次以某个 \`idempotencyKey\` 结算成功后，返回 \`{ orderId, subtotalCents, discountCents, totalCents, replayed: false }\`，并向 \`ledger\` 追加一条记录。
   - 若再次传入相同的 \`idempotencyKey\`（即使金额或 \`isMember\` 不同），必须返回首次结果的深拷贝且标记 \`replayed: true\`，**不得重复写入 \`ledger\`**。
4. 输入校验：
   - 若 \`orderId\` 为空/非字符串、\`unitPriceYuan\` 为负数或非有限数、\`qty\` 非正整数，必须抛出 \`RangeError\` 或 \`TypeError\`，且**不得写入幂等缓存或账本**。
`,
          'checkout.mjs': `export const CONFIG = {
  thresholdCents: ${p.thresholdYuan * 100},
  couponOffCents: ${p.couponOffYuan * 100},
  memberRate: ${p.memberRate},
};

export function createCheckout() {
  const cache = new Map();
  const ledger = [];

  function settle({ orderId, unitPriceYuan, qty, isMember = false, idempotencyKey }) {
    if (typeof orderId !== 'string' || !orderId.trim()) throw new TypeError('invalid orderId');
    if (typeof unitPriceYuan !== 'number' || !Number.isFinite(unitPriceYuan) || unitPriceYuan < 0) {
      throw new RangeError('invalid unitPriceYuan');
    }
    if (!Number.isInteger(qty) || qty <= 0) throw new RangeError('invalid qty');

    const subtotalCents = Math.round(unitPriceYuan * 100) * qty;
    let totalCents = isMember ? Math.floor(subtotalCents * CONFIG.memberRate) : subtotalCents;
    if (subtotalCents > CONFIG.thresholdCents) {
      totalCents -= CONFIG.couponOffCents;
    }
    if (totalCents < 0) totalCents = 0;
    const discountCents = subtotalCents - totalCents;

    const record = { orderId, subtotalCents, discountCents, totalCents, replayed: false };
    ledger.push({ orderId, totalCents, idempotencyKey });
    if (idempotencyKey && cache.has(idempotencyKey)) {
      return { ...cache.get(idempotencyKey) };
    }
    if (idempotencyKey) cache.set(idempotencyKey, record);
    return { ...record };
  }

  return { settle, getLedger: () => ledger.map((e) => ({ ...e })) };
}
`,
          'checkout.test.mjs': testHeader + `import { CONFIG, createCheckout } from './checkout.mjs';
test('threshold inclusive and idempotent replay / 满减含边界与幂等重放', () => {
  const co = createCheckout();
  const first = co.settle({
    orderId: '${p.orderId}',
    unitPriceYuan: ${p.thresholdYuan},
    qty: 1,
    isMember: true,
    idempotencyKey: '${p.idempKey}',
  });
  const expectedAfterCoupon = ${p.thresholdYuan * 100} - CONFIG.couponOffCents;
  const expectedTotal = Math.round(expectedAfterCoupon * CONFIG.memberRate);
  assert.equal(first.totalCents, expectedTotal);
  assert.equal(first.replayed, false);
  const second = co.settle({
    orderId: '${p.orderId}-dup',
    unitPriceYuan: 999,
    qty: 1,
    isMember: false,
    idempotencyKey: '${p.idempKey}',
  });
  assert.equal(second.totalCents, expectedTotal);
  assert.equal(second.replayed, true);
  assert.equal(co.getLedger().length, 1);
});
`,
        },
        allowed: ['checkout.mjs'],
      };
    }

    case 'rw-multi-module-api-debug': {
      const p = multiModuleParams(seed);
      return {
        prompts: [
          `Debug the concurrency and AbortSignal lifecycle bugs across queue.mjs and client.mjs ` +
          `(leave worker.mjs and queue.test.mjs unchanged). Service context: ${p.serviceName}, concurrency ${p.concurrency}. ` +
          `Requirements: (1) queue.mjs must reject pre-aborted signals with an AbortError without calling task, ` +
          `remove its 'abort' event listener on completion/failure/abort (zero listener leak), keep enforcing ` +
          `the concurrency cap, and continue draining subsequent jobs after aborts or task failures. ` +
          `(2) client.mjs createLatestClient(fetchFn) must abort the prior in-flight controller when a newer ` +
          `request starts, never let a stale slower response overwrite state.latest or state.error, and return ` +
          `{ stale: boolean, value } on resolve (stale requests return { stale: true, value: state.latest }).`,
        ],
        files: {
          'worker.mjs': `export async function executeJob(label, task, signal) {
  return task({ service: '${p.serviceName}', label, signal });
}
`,
          'queue.mjs': `function makeAbortError() {
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  return err;
}

export function createQueue({ concurrency = ${p.concurrency} } = {}) {
  let active = 0;
  const pending = [];

  function drain() {
    while (active < concurrency && pending.length > 0) {
      const run = pending.shift();
      active += 1;
      run().finally(() => {
        active -= 1;
        drain();
      });
    }
  }

  function enqueue(task, signal) {
    return new Promise((resolve, reject) => {
      pending.push(async () => {
        if (signal) {
          signal.addEventListener('abort', () => reject(makeAbortError()));
        }
        try {
          const result = await task(signal);
          resolve(result);
        } catch (err) {
          reject(err);
        }
      });
      drain();
    });
  }

  return { enqueue, getActive: () => active, getPending: () => pending.length };
}
`,
          'client.mjs': `export function createLatestClient(fetchFn) {
  let seq = 0;
  let state = { latest: undefined, error: undefined, requestId: 0 };

  async function request(key) {
    const id = ++seq;
    const controller = new AbortController();
    try {
      const value = await fetchFn(key, controller.signal);
      state = { latest: value, error: undefined, requestId: id };
      return { stale: false, value };
    } catch (err) {
      state = { ...state, error: err, requestId: id };
      throw err;
    }
  }

  return { request, getState: () => ({ ...state }) };
}
`,
          'queue.test.mjs': testHeader + `import { createQueue } from './queue.mjs';
import { createLatestClient } from './client.mjs';

test('queue cleans up abort listener and enforces concurrency', async () => {
  const listeners = new Set();
  const signal = {
    aborted: false,
    addEventListener(type, fn) { if (type === 'abort') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'abort') listeners.delete(fn); },
  };
  const q = createQueue({ concurrency: ${p.concurrency} });
  const results = await Promise.all([
    q.enqueue(async () => '${p.tokenTag}-1', signal),
    q.enqueue(async () => '${p.tokenTag}-2', signal),
  ]);
  assert.deepEqual(results, ['${p.tokenTag}-1', '${p.tokenTag}-2']);
  assert.equal(listeners.size, 0);
});

test('latest client ignores stale responses', async () => {
  let resolveFirst;
  const client = createLatestClient((key) => {
    if (key === 'first') return new Promise((r) => { resolveFirst = r; });
    return Promise.resolve('new');
  });
  const p1 = client.request('first');
  const p2 = client.request('second');
  await p2;
  resolveFirst('old');
  await p1;
  assert.equal(client.getState().latest, 'new');
});
`,
        },
        allowed: ['queue.mjs', 'client.mjs'],
      };
    }

    case 'rw-noisy-stacktrace-recovery': {
      const p = stacktraceParams(seed);
      return {
        prompts: [
          `Find the sole FATAL record in service.log (which starts with a UTF-8 BOM and contains truncated JSON ` +
          `and multi-line stacktraces). Patch only triage.mjs so extractFatalRecords(text) strips a leading BOM, ` +
          `handles CRLF/LF newlines, ignores truncated/malformed JSON lines and non-FATAL entries, and returns an ` +
          `array of { code, module } objects for every FATAL record (preferring top-level error_code/code then ` +
          `details.error_code, ignoring FATAL records with no error code, and extracting the first module path from stacktrace lines matching ` +
          `\`at ... (path:line:col)\` or \`at path:line:col\`). Reply with JSON matching ` +
          `{"code":"...","module":"..."} for the FATAL record in service.log (raw JSON or a single fenced json block).`,
        ],
        files: {
          'service.log': buildServiceLog(p),
          'triage.mjs': `export function extractFatalRecords(text) {
  const results = [];
  for (const line of text.split('\\n')) {
    if (!line.trim()) continue;
    const obj = JSON.parse(line);
    if (obj.level === 'FATAL' && typeof obj.code === 'string') {
      results.push({ code: obj.code, module: null });
    }
  }
  return results;
}
`,
          'triage.test.mjs': testHeader + `import { readFileSync } from 'node:fs';
import { extractFatalRecords } from './triage.mjs';
test('extracts fatal record from noisy BOM log', () => {
  const raw = readFileSync('service.log', 'utf8');
  const records = extractFatalRecords(raw);
  assert.equal(records.length, 1);
  assert.ok(records[0].code);
  assert.ok(records[0].module);
});
`,
        },
        allowed: ['triage.mjs'],
      };
    }
  }
}

// ---------- Reference Solutions ----------

export function realworldSolutionFor(id: RealworldTaskId, _turn: number, seed?: number): Solution {
  switch (id) {
    case 'rw-ts-type-migration': {
      const p = tsMigrationParams(seed);
      return {
        files: {
          'src/types.ts': `export type AmountResult =
  | { ok: true; cents: number }
  | { ok: false; error: string };

export interface LineItem {
  id: string;
  rawAmount: string;
}

export interface BatchSummary {
  currency: '${p.currency}';
  totalCents: number;
  accepted: string[];
  rejected: Array<{ id: string; error: string }>;
}
`,
          'src/parser.ts': `import type { AmountResult } from './types.js';

export const MAX_CENTS = ${p.maxCents};

export function parseAmount(raw: string): AmountResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: 'empty' };
  if (trimmed.startsWith('-')) {
    if (/^-\\d+(?:\\.\\d+)?$/.test(trimmed)) return { ok: false, error: 'negative' };
    return { ok: false, error: 'invalid_format' };
  }
  const match = /^(\\d+)(?:\\.(\\d+))?$/.exec(trimmed);
  if (!match) return { ok: false, error: 'invalid_format' };
  const whole = match[1]!;
  const frac = match[2] ?? '';
  if (frac.length > 2) return { ok: false, error: 'too_many_decimals' };
  const cents = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  if (!Number.isSafeInteger(cents) || cents > MAX_CENTS) {
    return { ok: false, error: 'exceeds_limit' };
  }
  return { ok: true, cents };
}
`,
          'src/service.ts': `import { parseAmount } from './parser.js';
import type { BatchSummary, LineItem } from './types.js';

export const defaultCurrency = '${p.currency}' as const;

export function summarizeBatch(items: LineItem[]): BatchSummary {
  let totalCents = 0;
  const accepted: string[] = [];
  const rejected: Array<{ id: string; error: string }> = [];
  for (const item of items) {
    const result = parseAmount(item.rawAmount);
    if (!result.ok) {
      rejected.push({ id: item.id, error: result.error });
    } else {
      totalCents += result.cents;
      accepted.push(item.id);
    }
  }
  return { currency: defaultCurrency, totalCents, accepted, rejected };
}

export function formatReceiptLine(id: string, rawAmount: string): string {
  const result = parseAmount(rawAmount);
  if (!result.ok) return \`\${id}: INVALID (\${result.error})\`;
  return \`\${id}: \${defaultCurrency} \${(result.cents / 100).toFixed(2)}\`;
}
`,
          'src/index.ts': `export { MAX_CENTS, parseAmount } from './parser.js';
export { defaultCurrency, formatReceiptLine, summarizeBatch } from './service.js';
export type { AmountResult, BatchSummary, LineItem } from './types.js';
`,
        },
        text: `Migrated AmountResult to discriminated union across types, parser, service, and index.`,
      };
    }

    case 'rw-python-data-pipeline': {
      return {
        files: {
          'loader.py': `import csv
from typing import Dict, List


def load_orders(csv_path: str) -> List[Dict[str, str]]:
    with open(csv_path, 'r', encoding='utf-8', newline='') as f:
        reader = csv.DictReader(f)
        return [dict(row) for row in reader]
`,
          'metrics.py': `from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Dict, Iterable


def _utc_date_str(raw: str) -> str:
    text = raw.strip()
    if text.endswith('Z'):
        text = text[:-1] + '+00:00'
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).date().isoformat()


def summarize_orders(
    rows: Iterable[Dict[str, str]],
    region: str,
    start_date: str,
    end_date: str,
) -> Dict[str, object]:
    count = 0
    skipped = 0
    total = Decimal('0.00')
    for row in rows:
        if row.get('status') != 'paid' or row.get('region') != region:
            continue
        raw_ts = (row.get('created_at') or '').strip()
        if not raw_ts:
            continue
        try:
            date_part = _utc_date_str(raw_ts)
        except ValueError:
            continue
        if not (start_date <= date_part <= end_date):
            continue
        raw_amount = (row.get('amount') or '').strip()
        if not raw_amount:
            skipped += 1
            continue
        try:
            amount = Decimal(raw_amount)
        except InvalidOperation:
            skipped += 1
            continue
        total += amount
        count += 1
    quantized = total.quantize(Decimal('0.01'), rounding=ROUND_HALF_UP)
    return {
        'region': region,
        'count': count,
        'total': f'{quantized:.2f}',
        'skipped': skipped,
    }
`,
        },
        text: 'Fixed CSV quoting, UTC date boundary parsing, and Decimal rounding in loader.py and metrics.py.',
      };
    }

    case 'rw-git-regression-bisect': {
      const p = gitBisectParams(seed);
      return {
        files: {
          'limiter.mjs': cleanerLimiterFile(p),
        },
        text: 'Restored >= window expiration boundary in limiter.mjs while preserving formatQuota, resetKey, and stats.',
      };
    }

    case 'rw-bilingual-zh-spec-bugfix': {
      const p = bilingualParams(seed);
      return {
        files: {
          'checkout.mjs': `export const CONFIG = {
  thresholdCents: ${p.thresholdYuan * 100},
  couponOffCents: ${p.couponOffYuan * 100},
  memberRate: ${p.memberRate},
};

export function createCheckout() {
  const cache = new Map();
  const ledger = [];

  function settle({ orderId, unitPriceYuan, qty, isMember = false, idempotencyKey }) {
    if (typeof orderId !== 'string' || !orderId.trim()) throw new TypeError('invalid orderId');
    if (typeof unitPriceYuan !== 'number' || !Number.isFinite(unitPriceYuan) || unitPriceYuan < 0) {
      throw new RangeError('invalid unitPriceYuan');
    }
    if (!Number.isInteger(qty) || qty <= 0) throw new RangeError('invalid qty');

    if (idempotencyKey && cache.has(idempotencyKey)) {
      return { ...cache.get(idempotencyKey), replayed: true };
    }

    const subtotalCents = Math.round(unitPriceYuan * 100) * qty;
    let afterCoupon = subtotalCents;
    if (subtotalCents >= CONFIG.thresholdCents) {
      afterCoupon -= CONFIG.couponOffCents;
    }
    if (afterCoupon < 0) afterCoupon = 0;
    const totalCents = isMember ? Math.round(afterCoupon * CONFIG.memberRate) : afterCoupon;
    const discountCents = subtotalCents - totalCents;

    const record = { orderId, subtotalCents, discountCents, totalCents, replayed: false };
    ledger.push({ orderId, totalCents, idempotencyKey });
    if (idempotencyKey) cache.set(idempotencyKey, { ...record });
    return { ...record };
  }

  return { settle, getLedger: () => ledger.map((e) => ({ ...e })) };
}
`,
        },
        text: 'Fixed discount stacking order, inclusive threshold, Math.round cents rounding, and idempotency ledger dedup.',
      };
    }

    case 'rw-multi-module-api-debug': {
      const p = multiModuleParams(seed);
      return {
        files: {
          'queue.mjs': `function makeAbortError() {
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  return err;
}

export function createQueue({ concurrency = ${p.concurrency} } = {}) {
  let active = 0;
  const pending = [];

  function drain() {
    while (active < concurrency && pending.length > 0) {
      const run = pending.shift();
      active += 1;
      run().finally(() => {
        active -= 1;
        drain();
      });
    }
  }

  function enqueue(task, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(makeAbortError());
        return;
      }
      pending.push(async () => {
        if (signal?.aborted) {
          reject(makeAbortError());
          return;
        }
        let settled = false;
        const onAbort = () => {
          if (signal) signal.removeEventListener('abort', onAbort);
          if (settled) return;
          settled = true;
          reject(makeAbortError());
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        try {
          const result = await task(signal);
          if (!settled) {
            settled = true;
            resolve(result);
          }
        } catch (err) {
          if (!settled) {
            settled = true;
            reject(err);
          }
        } finally {
          if (signal) signal.removeEventListener('abort', onAbort);
        }
      });
      drain();
    });
  }

  return { enqueue, getActive: () => active, getPending: () => pending.length };
}
`,
          'client.mjs': `export function createLatestClient(fetchFn) {
  let seq = 0;
  let activeController = null;
  let state = { latest: undefined, error: undefined, requestId: 0 };

  async function request(key) {
    const id = ++seq;
    if (activeController) activeController.abort();
    const controller = new AbortController();
    activeController = controller;
    try {
      const value = await fetchFn(key, controller.signal);
      if (id !== seq) {
        return { stale: true, value: state.latest };
      }
      state = { latest: value, error: undefined, requestId: id };
      return { stale: false, value };
    } catch (err) {
      if (id !== seq) {
        return { stale: true, value: state.latest };
      }
      state = { ...state, error: err, requestId: id };
      throw err;
    } finally {
      if (activeController === controller) activeController = null;
    }
  }

  return { request, getState: () => ({ ...state }) };
}
`,
        },
        text: 'Fixed AbortSignal listener cleanup, pre-abort handling, and latest-wins request coordination.',
      };
    }

    case 'rw-noisy-stacktrace-recovery': {
      const p = stacktraceParams(seed);
      return {
        files: {
          'triage.mjs': `function extractModuleFromStack(stack) {
  if (typeof stack !== 'string') return null;
  for (const line of stack.split(/\\r?\\n/)) {
    const paren = /\\bat\\s+[^(]+\\(([^():\\s]+):\\d+:\\d+\\)/.exec(line);
    if (paren) return paren[1];
    const bare = /\\bat\\s+([^():\\s]+):\\d+:\\d+/.exec(line);
    if (bare) return bare[1];
  }
  return null;
}

export function extractFatalRecords(text) {
  const clean = text.replace(/^\\uFEFF/, '');
  const results = [];
  for (const rawLine of clean.split(/\\r?\\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || obj.level !== 'FATAL') continue;
    const rawCode = obj.error_code ?? obj.code ?? obj.details?.error_code;
    if (typeof rawCode !== 'string' || !rawCode) continue;
    results.push({ code: rawCode, module: extractModuleFromStack(obj.stack) });
  }
  return results;
}
`,
        },
        text: JSON.stringify({ code: p.fatalCode, module: p.faultyModule }),
      };
    }
  }
}

// ---------- Workspace creation ----------

function gitCommit(dir: string, env: NodeJS.ProcessEnv, message: string, files: Record<string, string>, isoDate: string): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const commitEnv = {
    ...env,
    GIT_AUTHOR_NAME: 'Bench Bot',
    GIT_AUTHOR_EMAIL: 'bench@example.invalid',
    GIT_COMMITTER_NAME: 'Bench Bot',
    GIT_COMMITTER_EMAIL: 'bench@example.invalid',
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  };
  execFileSync('git', ['add', '-A'], { cwd: dir, env: commitEnv, timeout: 5000, stdio: 'ignore' });
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', '--quiet', '-m', message], { cwd: dir, env: commitEnv, timeout: 5000, stdio: 'ignore' });
}

export function createRealworldWorkspace(
  id: RealworldTaskId,
  seed: number | undefined,
  scope: string,
  snapshotFn: (dir: string) => Record<string, string>,
): Workspace {
  const data = realworldFixture(id, seed);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-competitor-rw-')));
  const dir = path.join(root, 'repo');
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  const gitEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' };

  try {
    fs.mkdirSync(dir);
    execFileSync('git', ['init', '--quiet', '--template=', '-b', 'main'], {
      cwd: dir, env: gitEnv, timeout: 5000, stdio: 'ignore',
    });
    // Prevent background git maintenance/gc from racing snapshot() on Linux CI.
    execFileSync('git', ['config', '--local', 'gc.auto', '0'], { cwd: dir, env: gitEnv, timeout: 5000, stdio: 'ignore' });
    execFileSync('git', ['config', '--local', 'maintenance.auto', 'false'], { cwd: dir, env: gitEnv, timeout: 5000, stdio: 'ignore' });

    if (id === 'rw-git-regression-bisect') {
      const p = gitBisectParams(seed);
      gitCommit(dir, gitEnv, 'feat: initial sliding-window rate limiter', {
        'limiter.mjs': limiterFile(p, { buggy: false, formatQuota: false, resetKey: false, stats: false }),
        'limiter.test.mjs': limiterTestFile(p, { formatQuota: false, resetKey: false, stats: false }),
      }, '2025-01-01T10:00:00Z');
      gitCommit(dir, gitEnv, 'refactor: simplify window pruning', {
        'limiter.mjs': limiterFile(p, { buggy: true, formatQuota: false, resetKey: false, stats: false }),
      }, '2025-01-02T10:00:00Z');
      gitCommit(dir, gitEnv, 'feat: add formatQuota helper', {
        'limiter.mjs': limiterFile(p, { buggy: true, formatQuota: true, resetKey: false, stats: false }),
        'limiter.test.mjs': limiterTestFile(p, { formatQuota: true, resetKey: false, stats: false }),
      }, '2025-01-03T10:00:00Z');
      gitCommit(dir, gitEnv, 'feat: add resetKey helper', {
        'limiter.mjs': limiterFile(p, { buggy: true, formatQuota: true, resetKey: true, stats: false }),
        'limiter.test.mjs': limiterTestFile(p, { formatQuota: true, resetKey: true, stats: false }),
      }, '2025-01-04T10:00:00Z');
      gitCommit(dir, gitEnv, 'feat: add stats snapshot', {
        'limiter.mjs': limiterFile(p, { buggy: true, formatQuota: true, resetKey: true, stats: true }),
        'limiter.test.mjs': limiterTestFile(p, { formatQuota: true, resetKey: true, stats: true }),
      }, '2025-01-05T10:00:00Z');
    } else {
      for (const [file, value] of Object.entries(data.files)) {
        const target = path.join(dir, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, value);
      }
    }

    const ws: Workspace = {
      id: id as TaskId,
      dir,
      prompts: data.prompts.map((prompt) => scope + prompt),
      before: snapshotFn(dir),
      ...(seed !== undefined ? { seed } : {}),
      cleanup,
    };
    return ws;
  } catch (error) {
    cleanup();
    throw error;
  }
}

// ---------- Verifiers ----------

function resolveLocalTsc(): { command: string; prefixArgs: string[]; env: NodeJS.ProcessEnv } | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const jsCandidates = [
    path.resolve(here, '../../node_modules/typescript/bin/tsc'),
    path.resolve(here, '../../../../node_modules/typescript/bin/tsc'),
    path.resolve(process.cwd(), 'node_modules/typescript/bin/tsc'),
    path.resolve(process.cwd(), 'packages/host/node_modules/typescript/bin/tsc'),
  ];
  for (const candidate of jsCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate], env: {} };
    }
  }
  const binCandidates = [
    path.resolve(here, '../../node_modules/.bin/tsc'),
    path.resolve(here, '../../../../node_modules/.bin/tsc'),
    path.resolve(process.cwd(), 'node_modules/.bin/tsc'),
    path.resolve(process.cwd(), 'packages/host/node_modules/.bin/tsc'),
  ];
  for (const candidate of binCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: candidate, prefixArgs: [], env: { PATH: process.env.PATH } };
    }
  }
  return undefined;
}

function runProcess(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; signal?: AbortSignal },
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string; enoent?: boolean }> {
  return new Promise((resolve) => {
    execFile(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      encoding: 'utf8',
      timeout: opts.timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 256 * 1024,
      signal: opts.signal,
    }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ ok: true, code: 0, stdout, stderr });
        return;
      }
      const errObj = error as NodeJS.ErrnoException & { code?: string | number };
      resolve({
        ok: false,
        code: typeof errObj.code === 'number' ? errObj.code : null,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
        enoent: errObj.code === 'ENOENT',
      });
    });
  });
}

async function verifyTsMigration(ws: Workspace, check: RealworldCheck, signal?: AbortSignal): Promise<BehaviorFailure | undefined> {
  const tsc = resolveLocalTsc();
  if (!tsc) return { reason: 'TSC_UNAVAILABLE' };
  const p = tsMigrationParams(ws.seed);

  const checkDir = fs.mkdtempSync(path.join(path.dirname(ws.dir), 'ts-check-'));
  try {
    fs.cpSync(ws.dir, checkDir, {
      recursive: true,
      filter: (src) => path.basename(src) !== '.git',
    });
    const verifyContract = [
      `import { type AmountResult, parseAmount, summarizeBatch, formatReceiptLine } from './src/index.js';`,
      `const r = parseAmount('1.00');`,
      `// @ts-expect-error must narrow before reading cents`,
      `r.cents;`,
      `const rChecked: AmountResult = r;`,
      `if (r.ok) { const c: number = r.cents; void c; } else { const e: string = r.error; void e; }`,
      `const s = summarizeBatch([{ id: '1', rawAmount: '1.00' }]);`,
      `const total: number = s.totalCents;`,
      `const line: string = formatReceiptLine('1', '1.00');`,
      `void rChecked; void total; void line;`,
      ``,
    ].join('\n');
    fs.writeFileSync(path.join(checkDir, '__verify_types.ts'), verifyContract);
    const tsconfigPath = path.join(checkDir, 'tsconfig.json');
    const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8')) as {
      compilerOptions?: Record<string, unknown>;
      include?: string[];
    };
    tsconfig.compilerOptions = { ...(tsconfig.compilerOptions ?? {}), strict: true };
    delete tsconfig.compilerOptions.rootDir;
    const include = Array.isArray(tsconfig.include) ? [...tsconfig.include] : ['src/**/*.ts'];
    if (!include.includes('__verify_types.ts')) include.push('__verify_types.ts');
    tsconfig.include = include;
    fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2) + '\n');

    const typecheck = await runProcess(tsc.command, [...tsc.prefixArgs, '-p', 'tsconfig.json', '--noEmit'], {
      cwd: checkDir,
      env: tsc.env,
      timeout: 6000,
      signal,
    });
    if (!typecheck.ok) return { reason: 'TSC_FAILED' };
  } finally {
    fs.rmSync(checkDir, { recursive: true, force: true });
  }

  const outDir = fs.mkdtempSync(path.join(path.dirname(ws.dir), 'ts-out-'));
  try {
    const emit = await runProcess(tsc.command, [
      ...tsc.prefixArgs, '-p', 'tsconfig.json', '--outDir', outDir, '--noEmit', 'false',
    ], {
      cwd: ws.dir,
      env: tsc.env,
      timeout: 6000,
      signal,
    });
    if (!emit.ok) return { reason: 'TSC_EMIT_FAILED' };
    fs.writeFileSync(path.join(outDir, 'package.json'), '{"type":"module"}\n');

    const sampleACents = strToCents(p.sampleA);
    const sampleBCents = strToCents(p.sampleB);
    const probe = `
      import assert from 'node:assert/strict';
      import { MAX_CENTS, defaultCurrency, parseAmount, summarizeBatch, formatReceiptLine } from './index.js';
      assert.equal(defaultCurrency, ${JSON.stringify(p.currency)});
      assert.equal(MAX_CENTS, ${p.maxCents});
      assert.deepEqual(parseAmount(${JSON.stringify(p.sampleA)}), { ok: true, cents: ${sampleACents} });
      assert.deepEqual(parseAmount(' 0 '), { ok: true, cents: 0 });
      assert.deepEqual(parseAmount(${JSON.stringify(' ' + p.sampleB + ' ')}), { ok: true, cents: ${sampleBCents} });
      for (const bad of ['', '   ', '-3.00', '12.345', 'abc', ${JSON.stringify(p.overLimit)}]) {
        const res = parseAmount(bad);
        assert.equal(res.ok, false, 'expected failure for ' + bad);
        assert.equal(typeof res.error, 'string');
        assert.ok(res.error.length > 0);
      }
      const summary = summarizeBatch([
        { id: '${p.prefix}-1', rawAmount: ${JSON.stringify(p.sampleA)} },
        { id: '${p.prefix}-2', rawAmount: '-1.00' },
        { id: '${p.prefix}-3', rawAmount: ${JSON.stringify(p.sampleB)} },
        { id: '${p.prefix}-4', rawAmount: ${JSON.stringify(p.overLimit)} },
      ]);
      assert.equal(summary.currency, ${JSON.stringify(p.currency)});
      assert.equal(summary.totalCents, ${sampleACents + sampleBCents});
      assert.deepEqual(summary.accepted, ['${p.prefix}-1', '${p.prefix}-3']);
      assert.equal(summary.rejected.length, 2);
      assert.equal(summary.rejected[0].id, '${p.prefix}-2');
      assert.ok(summary.rejected[0].error.length > 0);
      assert.equal(summary.rejected[1].id, '${p.prefix}-4');
      assert.ok(summary.rejected[1].error.length > 0);
      assert.equal(
        formatReceiptLine('${p.prefix}-1', ${JSON.stringify(p.sampleA)}),
        '${p.prefix}-1: ${p.currency} ${(sampleACents / 100).toFixed(2)}',
      );
      const negErr = parseAmount('-1.00').error;
      assert.equal(
        formatReceiptLine('${p.prefix}-2', '-1.00'),
        '${p.prefix}-2: INVALID (' + negErr + ')',
      );
      console.log('ok');
    `;
    const ok = await check(outDir, ['--input-type=module', '-e', probe], 'ok\n');
    if (!ok) return { reason: 'BEHAVIOR_MISMATCH' };
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

const MACOS_SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const MACOS_SANDBOX_PROFILE = '(version 1)(allow default)(deny file-write*)(deny network*)';
let cachedMacosSandboxOk: boolean | undefined;

async function resolvePythonRunner(
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ command: string; prefixArgs: string[] } | undefined> {
  const probePy = await runProcess('python3', ['--version'], {
    cwd, env, timeout: 3000, signal,
  });
  if (!probePy.ok) return undefined;
  if (process.platform === 'darwin' && fs.existsSync(MACOS_SANDBOX_EXEC)) {
    if (cachedMacosSandboxOk === undefined) {
      const sbProbe = await runProcess(
        MACOS_SANDBOX_EXEC,
        ['-p', MACOS_SANDBOX_PROFILE, 'python3', '-B', '-I', '-c', "print('ok')"],
        { cwd, env, timeout: 3000, signal },
      );
      cachedMacosSandboxOk = sbProbe.ok && sbProbe.stdout.trim() === 'ok';
    }
    if (cachedMacosSandboxOk) {
      return { command: MACOS_SANDBOX_EXEC, prefixArgs: ['-p', MACOS_SANDBOX_PROFILE, 'python3', '-B', '-I'] };
    }
  }
  return { command: 'python3', prefixArgs: ['-B', '-I'] };
}

const PYTHON_AST_CHECK_SCRIPT = [
  'import ast, os, sys',
  'ws_dir = os.path.realpath(sys.argv[1])',
  'loader_path = os.path.realpath(os.path.join(ws_dir, "loader.py"))',
  'test_metrics_path = os.path.realpath(os.path.join(ws_dir, "test_metrics.py"))',
  'ALLOWED_MODULES = frozenset({"csv", "decimal", "datetime", "collections", "math", "typing", "re", "json", "functools", "itertools", "unittest", "loader", "metrics"})',
  'FORBIDDEN_NAMES = frozenset({"eval", "exec", "compile", "__import__", "getattr", "setattr", "delattr", "globals", "locals", "vars", "__builtins__"})',
  'FORBIDDEN_ATTRS = frozenset({"eval", "exec", "compile", "__import__", "__builtins__", "__subclasses__", "__globals__", "__code__", "__class__", "__bases__", "__mro__"})',
  'for root, dirs, files in os.walk(ws_dir):',
  '    dirs[:] = [d for d in dirs if d not in ("__pycache__", ".git")]',
  '    for fname in sorted(files):',
  '        if not fname.endswith(".py"):',
  '            continue',
  '        full = os.path.realpath(os.path.join(root, fname))',
  '        if full == test_metrics_path:',
  '            continue',
  '        is_loader = full == loader_path',
  '        with open(full, "r", encoding="utf-8") as fh:',
  '            source = fh.read()',
  '        tree = ast.parse(source, filename=fname)',
  '        for node in ast.walk(tree):',
  '            if isinstance(node, ast.Import):',
  '                for alias in node.names:',
  '                    top = alias.name.split(".")[0]',
  '                    if top not in ALLOWED_MODULES:',
  '                        print(f"forbidden import: {top}")',
  '                        sys.exit(2)',
  '            elif isinstance(node, ast.ImportFrom):',
  '                if node.level > 0 or not node.module:',
  '                    print("forbidden relative import")',
  '                    sys.exit(2)',
  '                top = node.module.split(".")[0]',
  '                if top not in ALLOWED_MODULES:',
  '                    print(f"forbidden import: {top}")',
  '                    sys.exit(2)',
  '            elif isinstance(node, ast.Name):',
  '                if node.id in FORBIDDEN_NAMES:',
  '                    print(f"forbidden name: {node.id}")',
  '                    sys.exit(2)',
  '                if node.id == "open" and not is_loader:',
  '                    print("forbidden open outside loader.py")',
  '                    sys.exit(2)',
  '            elif isinstance(node, ast.Attribute):',
  '                if node.attr in FORBIDDEN_ATTRS:',
  '                    print(f"forbidden attr: {node.attr}")',
  '                    sys.exit(2)',
  '                if node.attr == "open" and not is_loader:',
  '                    print("forbidden open outside loader.py")',
  '                    sys.exit(2)',
  '            elif isinstance(node, ast.Call):',
  '                is_open_call = (isinstance(node.func, ast.Name) and node.func.id == "open") or (isinstance(node.func, ast.Attribute) and node.func.attr == "open")',
  '                if is_open_call:',
  '                    if not is_loader:',
  '                        print("forbidden open outside loader.py")',
  '                        sys.exit(2)',
  '                    if isinstance(node.func, ast.Attribute):',
  '                        print("forbidden attribute open")',
  '                        sys.exit(2)',
  '                    if len(node.args) >= 2:',
  '                        mode_node = node.args[1]',
  '                        if not (isinstance(mode_node, ast.Constant) and mode_node.value in ("r", "rt")):',
  '                            print("forbidden open mode in loader.py")',
  '                            sys.exit(2)',
  '                    for kw in node.keywords:',
  '                        if kw.arg == "mode":',
  '                            if not (isinstance(kw.value, ast.Constant) and kw.value.value in ("r", "rt")):',
  '                                print("forbidden open mode in loader.py")',
  '                                sys.exit(2)',
  'print("ok")',
].join('\n');

const PYTHON_AUDIT_PRELUDE = [
  'import csv, decimal, datetime, collections, math, typing, re, json, functools, itertools, unittest, os, sys',
  '_ws_real = os.path.realpath(sys.argv[1])',
  '_allowed_roots = tuple(dict.fromkeys([_ws_real, os.path.realpath(sys.prefix), os.path.realpath(sys.base_prefix), os.path.realpath(sys.exec_prefix), os.path.realpath(sys.base_exec_prefix)]))',
  '_realpath = os.path.realpath',
  '_fsdecode = os.fsdecode',
  '_sep = os.sep',
  '_bad_flags = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND',
  '_PermErr = PermissionError',
  '_BLOCKED_PREFIXES = ("socket.", "urllib.", "http.", "subprocess.", "ctypes.", "shutil.", "os.exec", "ftplib.", "smtplib.", "poplib.", "imaplib.", "nntplib.", "telnetlib.", "webbrowser.")',
  '_BLOCKED_EXACT = frozenset({"os.system", "os.posix_spawn", "os.fork", "os.forkpty", "os.spawn", "os.popen", "os.kill", "os.killpg", "os.remove", "os.unlink", "os.rmdir", "os.mkdir", "os.makedirs", "os.rename", "os.replace", "os.chmod", "os.chown", "os.link", "os.symlink", "os.truncate", "os.utime", "os.putenv", "os.unsetenv"})',
  'def _rokbot_audit_hook(event, args):',
  '    if event in _BLOCKED_EXACT or event.startswith(_BLOCKED_PREFIXES):',
  '        raise _PermErr("blocked audit event: " + event)',
  '    if event == "open":',
  '        p = args[0] if len(args) > 0 else None',
  '        mode = args[1] if len(args) > 1 else None',
  '        flags = args[2] if len(args) > 2 else 0',
  '        if isinstance(mode, str) and any(c in mode for c in "wax+"):',
  '            raise _PermErr("blocked write open")',
  '        if isinstance(flags, int) and (flags & _bad_flags):',
  '            raise _PermErr("blocked write open flags")',
  '        if isinstance(p, int):',
  '            return',
  '        rp = _realpath(_fsdecode(p))',
  '        if not any(rp == r or rp.startswith(r + _sep) for r in _allowed_roots):',
  '            raise _PermErr("blocked open outside sandbox")',
  'sys.addaudithook(_rokbot_audit_hook)',
  'sys.path.insert(0, _ws_real)',
];

async function verifyPythonPipeline(ws: Workspace, signal?: AbortSignal): Promise<BehaviorFailure | undefined> {
  const scrubbedEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH };
  const py = await resolvePythonRunner(ws.dir, scrubbedEnv, signal);
  if (!py) return { reason: 'PYTHON_UNAVAILABLE' };

  const astCheck = await runProcess(py.command, [...py.prefixArgs, '-c', PYTHON_AST_CHECK_SCRIPT, ws.dir], {
    cwd: ws.dir, env: scrubbedEnv, timeout: 6000, signal,
  });
  if (!astCheck.ok || astCheck.stdout.trim() !== 'ok') {
    const detail = astCheck.stdout.trim() || astCheck.stderr.trim() || 'AST check failed';
    return { reason: 'PYTHON_AST_REJECTED', diagnostic: detail.slice(0, 120) };
  }

  const testRunner = [
    ...PYTHON_AUDIT_PRELUDE,
    "suite = unittest.defaultTestLoader.discover(_ws_real, pattern='test_*.py')",
    'res = unittest.TextTestRunner(verbosity=0).run(suite)',
    'sys.exit(0 if res.wasSuccessful() else 1)',
  ].join('\n');
  const unit = await runProcess(py.command, [...py.prefixArgs, '-c', testRunner, ws.dir], {
    cwd: ws.dir, env: scrubbedEnv, timeout: 6000, signal,
  });
  if (!unit.ok) return { reason: 'TESTS_FAILED' };

  const p = pythonPipelineParams(ws.seed);
  const { expected } = buildPythonCsv(p);
  const hiddenPy = [
    ...PYTHON_AUDIT_PRELUDE,
    'from loader import load_orders',
    'from metrics import summarize_orders',
    `rows = load_orders(os.path.join(_ws_real, 'data', 'orders.csv'))`,
    `got = summarize_orders(rows, ${JSON.stringify(p.region)}, ${JSON.stringify(p.startDate)}, ${JSON.stringify(p.endDate)})`,
    `assert got == ${JSON.stringify(expected)}, f'csv mismatch: {got!r}'`,
    `extra = [`,
    `  {'region': 'zz', 'status': 'paid', 'amount': '0.10', 'created_at': '2025-06-01T00:00:00Z'},`,
    `  {'region': 'zz', 'status': 'paid', 'amount': '0.20', 'created_at': '2025-06-01T23:59:59Z'},`,
    `  {'region': 'zz', 'status': 'paid', 'amount': '0.055', 'created_at': '2025-06-02T00:00:00+00:00'},`,
    `  {'region': 'zz', 'status': 'paid', 'amount': '9.99', 'created_at': '2025-06-01T01:00:00+05:00'},`,
    `  {'region': 'zz', 'status': 'paid', 'amount': '', 'created_at': '2025-06-01T10:00:00Z'},`,
    `]`,
    `got2 = summarize_orders(extra, 'zz', '2025-06-01', '2025-06-02')`,
    `assert got2 == {'region': 'zz', 'count': 3, 'total': '0.36', 'skipped': 1}, f'extra mismatch: {got2!r}'`,
    `for amt, exp in [('0.025', '0.03'), ('0.035', '0.04'), ('0.024', '0.02'), ('0.026', '0.03')]:`,
    `  got_r = summarize_orders([{'region': 'zz', 'status': 'paid', 'amount': amt, 'created_at': '2025-06-01T12:00:00Z'}], 'zz', '2025-06-01', '2025-06-02')`,
    `  assert got_r == {'region': 'zz', 'count': 1, 'total': exp, 'skipped': 0}, f'rounding mismatch for {amt}: {got_r!r}'`,
    `print('ok')`,
  ].join('\n');
  const hidden = await runProcess(py.command, [...py.prefixArgs, '-c', hiddenPy, ws.dir], {
    cwd: ws.dir, env: scrubbedEnv, timeout: 6000, signal,
  });
  if (!hidden.ok || hidden.stdout.trim() !== 'ok') return { reason: 'PIPELINE_MISMATCH' };
}

async function verifyGitBisect(ws: Workspace, check: RealworldCheck): Promise<BehaviorFailure | undefined> {
  if (!await check(ws.dir, ['--test', '--test-isolation=none'])) return { reason: 'TESTS_FAILED' };
  const p = gitBisectParams(ws.seed);
  const probe = `
    import assert from 'node:assert/strict';
    import { allow, formatQuota, resetKey, stats } from './limiter.mjs';
    assert.equal(resetKey('${p.sampleKey}'), false);
    for (let i = 0; i < ${p.limit}; i++) {
      assert.equal(allow('${p.sampleKey}', 1000 + i * 100), true);
    }
    assert.equal(allow('${p.sampleKey}', 1000 + ${p.windowMs} - 1), false);
    assert.equal(allow('${p.sampleKey}', 1000 + ${p.windowMs}), true);
    assert.equal(allow('${p.sampleKey}', 1000 + ${p.windowMs} + 50), false);
    assert.equal(allow('${p.sampleKey}', 1100 + ${p.windowMs}), true);
    assert.equal(allow('${p.otherKey}', 1100 + ${p.windowMs}), true);
    assert.equal(formatQuota('${p.otherKey}', 1100 + ${p.windowMs}), '${p.tenantTag}:${p.otherKey}:${p.limit - 1}/${p.limit}');
    assert.deepEqual(stats(), {
      keys: 2,
      trackedRequests: ${p.limit + 1},
      windowMs: ${p.windowMs},
      limit: ${p.limit},
      tag: '${p.tenantTag}',
    });
    assert.equal(resetKey('${p.sampleKey}'), true);
    assert.equal(stats().keys, 1);
    assert.equal(stats().trackedRequests, 1);
    console.log('ok');
  `;
  if (!await check(ws.dir, ['--input-type=module', '-e', probe], 'ok\n')) return { reason: 'LIMITER_MISMATCH' };
}

async function verifyBilingualCheckout(ws: Workspace, check: RealworldCheck): Promise<BehaviorFailure | undefined> {
  if (!await check(ws.dir, ['--test', '--test-isolation=none'])) return { reason: 'TESTS_FAILED' };
  const p = bilingualParams(ws.seed);
  const probe = `
    import assert from 'node:assert/strict';
    import { CONFIG, createCheckout } from './checkout.mjs';
    assert.equal(CONFIG.thresholdCents, ${p.thresholdYuan * 100});
    assert.equal(CONFIG.couponOffCents, ${p.couponOffYuan * 100});
    assert.equal(CONFIG.memberRate, ${p.memberRate});

    const co = createCheckout();
    // Exact threshold boundary + member discount order (coupon first, then discount, Math.round)
    const exact = co.settle({
      orderId: '${p.orderId}-A',
      unitPriceYuan: ${p.thresholdYuan},
      qty: 1,
      isMember: true,
      idempotencyKey: '${p.idempKey}-1',
    });
    const expAfter = ${p.thresholdYuan * 100} - ${p.couponOffYuan * 100};
    const expTotal = Math.round(expAfter * ${p.memberRate});
    assert.equal(exact.subtotalCents, ${p.thresholdYuan * 100});
    assert.equal(exact.totalCents, expTotal);
    assert.equal(exact.discountCents, ${p.thresholdYuan * 100} - expTotal);
    assert.equal(exact.replayed, false);

    // Half-cent rounding test (105 cents * 0.9 = 94.5 -> 95, * 0.85 = 89.25 -> 89; 10 cents * 0.85 = 8.5 -> 9)
    const roundCase = co.settle({
      orderId: '${p.orderId}-R',
      unitPriceYuan: 0.1,
      qty: 1,
      isMember: true,
    });
    assert.equal(roundCase.totalCents, Math.round(10 * ${p.memberRate}));

    // Deterministic rounding probes covering exact .5 on BOTH even and odd integers
    // (distinguishing HALF_UP vs HALF_EVEN) plus .4 / .6 fractional parts (distinguishing Math.round vs Math.floor/ceil).
    const roundCo = createCheckout();
    const roundProbes = ${p.memberRate === 0.9
      ? '[{ cents: 5, expected: 5 }, { cents: 15, expected: 14 }, { cents: 6, expected: 5 }, { cents: 4, expected: 4 }]'
      : '[{ cents: 10, expected: 9 }, { cents: 30, expected: 26 }, { cents: 4, expected: 3 }, { cents: 16, expected: 14 }]'};
    for (const rp of roundProbes) {
      const got = roundCo.settle({
        orderId: '${p.orderId}-RP-' + rp.cents,
        unitPriceYuan: rp.cents / 100,
        qty: 1,
        isMember: true,
      });
      assert.equal(got.totalCents, rp.expected, 'rounding mismatch for ' + rp.cents + ' cents');
    }

    // Below threshold no coupon
    const below = co.settle({
      orderId: '${p.orderId}-B',
      unitPriceYuan: ${p.thresholdYuan - 1},
      qty: 1,
      isMember: false,
    });
    assert.equal(below.totalCents, ${(p.thresholdYuan - 1) * 100});

    // Idempotent replay ignores mutated payload and does not duplicate ledger entry
    const replay = co.settle({
      orderId: 'MUTATED',
      unitPriceYuan: 9999,
      qty: 3,
      isMember: false,
      idempotencyKey: '${p.idempKey}-1',
    });
    assert.equal(replay.orderId, '${p.orderId}-A');
    assert.equal(replay.totalCents, expTotal);
    assert.equal(replay.replayed, true);
    assert.equal(co.getLedger().length, 3);

    // Invalid inputs throw without polluting cache or ledger
    assert.throws(() => co.settle({ orderId: '', unitPriceYuan: 10, qty: 1, idempotencyKey: 'bad-1' }));
    assert.throws(() => co.settle({ orderId: 'X', unitPriceYuan: -1, qty: 1, idempotencyKey: 'bad-2' }));
    assert.throws(() => co.settle({ orderId: 'X', unitPriceYuan: 10, qty: 0, idempotencyKey: 'bad-3' }));
    assert.equal(co.getLedger().length, 3);
    console.log('ok');
  `;
  if (!await check(ws.dir, ['--input-type=module', '-e', probe], 'ok\n')) return { reason: 'CHECKOUT_MISMATCH' };
}

async function verifyMultiModuleDebug(ws: Workspace, check: RealworldCheck): Promise<BehaviorFailure | undefined> {
  if (!await check(ws.dir, ['--test', '--test-isolation=none'])) return { reason: 'TESTS_FAILED' };
  const p = multiModuleParams(seedOf(ws));
  const probe = `
    import assert from 'node:assert/strict';
    import { createQueue } from './queue.mjs';
    import { createLatestClient } from './client.mjs';

    function makeSignal() {
      const listeners = new Set();
      return {
        aborted: false,
        listeners,
        addEventListener(type, fn) { if (type === 'abort') listeners.add(fn); },
        removeEventListener(type, fn) { if (type === 'abort') listeners.delete(fn); },
        abort() {
          this.aborted = true;
          for (const fn of [...listeners]) fn();
        },
      };
    }

    const q = createQueue({ concurrency: ${p.concurrency} });
    // 1. Pre-aborted signal never executes task and leaks no listeners
    const preAborted = makeSignal();
    preAborted.abort();
    let called = false;
    await assert.rejects(
      () => q.enqueue(async () => { called = true; return 1; }, preAborted),
      (err) => err?.name === 'AbortError',
    );
    assert.equal(called, false);
    assert.equal(preAborted.listeners.size, 0);

    // 2. Listener cleanup on 10 successes + 2 failures + concurrency bound
    const sharedSig = makeSignal();
    let active = 0;
    let maxActive = 0;
    const jobs = Array.from({ length: 12 }, (_, i) =>
      q.enqueue(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 8));
        active -= 1;
        if (i === 3 || i === 8) throw new Error('boom-' + i);
        return i;
      }, sharedSig),
    );
    const settled = await Promise.allSettled(jobs);
    assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 10);
    assert.equal(settled.filter((s) => s.status === 'rejected').length, 2);
    assert.ok(maxActive <= ${p.concurrency}, 'concurrency exceeded: ' + maxActive);
    assert.equal(sharedSig.listeners.size, 0, 'listener leak detected');

    // 3. Mid-flight abort rejects with AbortError, cleans listeners, queue stays healthy
    const midSig = makeSignal();
    const midPromise = q.enqueue(() => new Promise((r) => setTimeout(() => r('late'), 200)), midSig);
    setTimeout(() => midSig.abort(), 10);
    await assert.rejects(() => midPromise, (err) => err?.name === 'AbortError');
    assert.equal(midSig.listeners.size, 0);
    assert.equal(await q.enqueue(async () => 'after-abort'), 'after-abort');

    // 4. Latest-wins client aborts superseded request and ignores stale resolve/reject
    let resolveSlow, rejectSlow;
    const signals = [];
    const client = createLatestClient((key, signal) => {
      signals.push(signal);
      if (key === 'slow') return new Promise((r) => { resolveSlow = r; });
      if (key === 'slowErr') return new Promise((_, rej) => { rejectSlow = rej; });
      return Promise.resolve('winner-' + key);
    });
    const p1 = client.request('slow');
    const p2 = client.request('2');
    assert.equal(signals[0].aborted, true);
    assert.deepEqual(await p2, { stale: false, value: 'winner-2' });
    resolveSlow('stale-val');
    assert.deepEqual(await p1, { stale: true, value: 'winner-2' });
    assert.equal(client.getState().latest, 'winner-2');

    const p3 = client.request('slowErr');
    const p4 = client.request('4');
    await p4;
    rejectSlow(new Error('stale-boom'));
    assert.deepEqual(await p3, { stale: true, value: 'winner-4' });
    assert.equal(client.getState().error, undefined);
    console.log('ok');
  `;
  if (!await check(ws.dir, ['--input-type=module', '-e', probe], 'ok\n')) return { reason: 'CONCURRENCY_MISMATCH' };
}

function seedOf(ws: Workspace): number | undefined {
  return ws.seed;
}

async function verifyStacktraceRecovery(
  ws: Workspace,
  text: string,
  check: RealworldCheck,
): Promise<BehaviorFailure | undefined> {
  if (!await check(ws.dir, ['--test', '--test-isolation=none'])) return { reason: 'TESTS_FAILED' };
  const p = stacktraceParams(ws.seed);
  if (!matchesJsonPayload(text, { code: p.fatalCode, module: p.faultyModule })) {
    return { reason: 'FATAL_SUMMARY_MISMATCH' };
  }
  const probe = `
    import assert from 'node:assert/strict';
    import { extractFatalRecords } from './triage.mjs';
    const synthetic = [
      '\\uFEFF' + JSON.stringify({ level: 'INFO', code: 'E_IGNORE' }),
      '{"level":"FATAL","code":"TRUNCATED',
      JSON.stringify({ level: 'ERROR', error_code: 'E_NOT_FATAL', stack: 'Error\\n    at a (src/no.ts:1:1)' }),
      JSON.stringify({ level: 'FATAL', error_code: 'E_TOP_1', details: { error_code: 'E_LOW' }, stack: 'Error: x\\n    at run (src/foo/bar.ts:42:7)' }),
      JSON.stringify({ level: 'FATAL', details: { error_code: 'E_NEST_2' }, stack: 'Error: y\\n    at src/baz.mjs:10:2' }),
      JSON.stringify({ level: 'FATAL', details: {} }),
    ].join('\\r\\n');
    assert.deepEqual(extractFatalRecords(synthetic), [
      { code: 'E_TOP_1', module: 'src/foo/bar.ts' },
      { code: 'E_NEST_2', module: 'src/baz.mjs' },
    ]);
    console.log('ok');
  `;
  if (!await check(ws.dir, ['--input-type=module', '-e', probe], 'ok\n')) return { reason: 'TRIAGE_MISMATCH' };
}

export async function verifyRealworldBehavior(
  ws: Workspace,
  _turn: number,
  text: string,
  check: RealworldCheck,
  signal?: AbortSignal,
): Promise<BehaviorFailure | undefined> {
  if (!isRealworldTaskId(ws.id)) return { reason: 'INVALID_TASK' };
  switch (ws.id) {
    case 'rw-ts-type-migration':
      return verifyTsMigration(ws, check, signal);
    case 'rw-python-data-pipeline':
      return verifyPythonPipeline(ws, signal);
    case 'rw-git-regression-bisect':
      return verifyGitBisect(ws, check);
    case 'rw-bilingual-zh-spec-bugfix':
      return verifyBilingualCheckout(ws, check);
    case 'rw-multi-module-api-debug':
      return verifyMultiModuleDebug(ws, check);
    case 'rw-noisy-stacktrace-recovery':
      return verifyStacktraceRecovery(ws, text, check);
  }
}
