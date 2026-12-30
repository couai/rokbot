import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import ts from 'typescript';
import { compactUiTree } from '../src/box/compact-ui-tree.js';
import { computeHostScreenBufferDiffRatio, HostCuaExecutor } from '../src/box/host-cua-driver.js';
import type { HostOsDriver } from '../src/box/host-os-drivers.js';
import { EventBus } from '../src/events/bus.js';
import { CuaRelay } from '../src/kernel/cua-relay.js';
import { ContextCacheTracker } from '../src/kernel/engine/context-cache-tracker.js';
import { ToolSpillStore } from '../src/kernel/engine/tool-spill.js';
import { MAX_COMPLETED_CALLS } from '../src/storage/repos/tool-journal.js';
import type { HostServer } from '../src/server/app.js';
import { relayBurst } from './cases/cua-efficiency.js';

type Graph = Map<string, Set<string>>;

// Tarjan's DFS counts each cyclic strongly connected component once, even
// when the same files participate in many different simple cycles.
function cyclicComponents(graph: Graph): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const active = new Set<string>();
  const components: string[][] = [];

  function visit(file: string) {
    const id = index.size;
    index.set(file, id);
    low.set(file, id);
    stack.push(file);
    active.add(file);
    for (const to of graph.get(file)!) {
      if (!index.has(to)) {
        visit(to);
        low.set(file, Math.min(low.get(file)!, low.get(to)!));
      } else if (active.has(to)) {
        low.set(file, Math.min(low.get(file)!, index.get(to)!));
      }
    }
    if (low.get(file) !== id) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      active.delete(member);
      component.push(member);
    } while (member !== file);
    if (component.length > 1 || graph.get(file)!.has(file)) components.push(component.sort());
  }

  for (const file of graph.keys()) if (!index.has(file)) visit(file);
  return components.sort((a, b) => a[0]!.localeCompare(b[0]!));
}

export function analyzeSourceTree(root: string, checkCycles = true) {
  const graph: Graph = new Map();
  const dynamicGraph: Graph = new Map();
  const sizes: { path: string; loc: number }[] = [];
  function scan(dir: string) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) scan(file);
      if (entry.isFile() && /\.tsx?$/.test(file)) {
        graph.set(file, new Set());
        dynamicGraph.set(file, new Set());
      }
    }
  }
  const resolveRelative = (fromFile: string, specifier: string): string | undefined => {
    if (!/^\.{1,2}(?:\/|$)/.test(specifier)) return undefined;
    const base = path.posix.join(path.posix.dirname(fromFile), specifier.replace(/\.jsx?$/, ''));
    return [base, base + '.ts', base + '.tsx', path.posix.join(base, 'index.ts'), path.posix.join(base, 'index.tsx')]
      .find((candidate) => graph.has(candidate));
  };
  scan('');
  let totalLoc = 0;
  for (const [file, imports] of graph) {
    const dynImports = dynamicGraph.get(file)!;
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    // Physical lines, counting a final unterminated line but no phantom trailing row.
    const loc = source.length ? source.split('\n').length - Number(source.endsWith('\n')) : 0;
    sizes.push({ path: file, loc });
    totalLoc += loc;
    if (!checkCycles) continue;
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    for (const stmt of ast.statements) {
      // Include static type-only edges and re-exports. Ignore comments and package dependencies outside the source tree.
      const spec = ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)
        ? stmt.moduleSpecifier
        : ts.isImportEqualsDeclaration(stmt) && ts.isExternalModuleReference(stmt.moduleReference)
          ? stmt.moduleReference.expression : undefined;
      if (!spec || !ts.isStringLiteral(spec)) continue;
      const to = resolveRelative(file, spec.text);
      if (to) imports.add(to);
    }
    const visitDynamic = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        const to = resolveRelative(file, node.arguments[0]!.text);
        if (to) dynImports.add(to);
      }
      ts.forEachChild(node, visitDynamic);
    };
    visitDynamic(ast);
  }
  sizes.sort((a, b) => b.loc - a.loc || a.path.localeCompare(b.path));
  const cycles = checkCycles ? cyclicComponents(graph) : [];
  let dynamicCycles: string[][] = [];
  if (checkCycles) {
    const combined: Graph = new Map();
    for (const [file, staticEdges] of graph) {
      const merged = new Set(staticEdges);
      for (const to of dynamicGraph.get(file)!) merged.add(to);
      combined.set(file, merged);
    }
    dynamicCycles = cyclicComponents(combined).filter((comp) => {
      const memberSet = new Set(comp);
      return comp.some((file) => {
        for (const to of dynamicGraph.get(file)!) {
          if (memberSet.has(to)) return true;
        }
        return false;
      });
    });
  }
  return { totalLoc, files: sizes.length, largest: sizes.slice(0, 15), cycles, dynamicCycles };
}

const round = (n: number) => Number(n.toFixed(4));
const warmups = 10;

// Time synchronous operations directly, without introducing promise overhead.
function measure<T>(name: string, iterations: number, run: (i: number) => T, verify?: (value: T) => void) {
  const samples: number[] = [];
  for (let i = 0; i < warmups + iterations; i++) {
    const start = performance.now();
    const result = run(i);
    const elapsed = performance.now() - start;
    verify?.(result);
    if (i >= warmups) samples.push(elapsed);
  }
  return timingStats(name, samples);
}

function timingStats(name: string, samples: number[]) {
  const iterations = samples.length;
  samples.sort((a, b) => a - b);
  const percentile = (q: number) => round(samples[Math.ceil(samples.length * q) - 1]!);
  return {
    name, iterations, p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99),
    meanMs: round(samples.reduce((a, b) => a + b, 0) / iterations), maxMs: percentile(1),
  };
}

function fanout(server: HostServer, userId: string) {
  const bus = new EventBus(server.db);
  const iterations = 200;
  const writes = new Array<number>(50).fill(0);
  try {
    for (let i = 0; i < writes.length; i++) {
      const events = new EventEmitter();
      const sink = Object.assign(events, {
        writeHead() {},
        write(chunk: string) {
          if (chunk.startsWith('id: ')) writes[i]!++;
          return true;
        },
        end() { events.emit('close'); },
      });
      bus.subscribeEvents({
        res: sink as unknown as ServerResponse, userId, role: 'admin',
        channelsQuery: 'transcript', slimAvatars: true,
      });
    }
    const payload = {
      agentId: 'main', type: 'appended',
      entry: { id: 'reply', kind: 'message', role: 'assistant', content: 'Build finished.' },
    };
    const result = measure('EventBus.publish (50 SSE sinks)', iterations, () =>
      bus.publish('transcript', payload, { ownerUserId: userId, agentId: 'main' }));
    assert.ok(writes.every((n) => n === iterations + warmups), 'Missing SSE delivery');
    return result;
  } finally {
    bus.closeAll();
  }
}

// Measure the complete write-ahead intent + completion at steady-state retention.
async function journalWrites({ kernel, db }: HostServer) {
  const samples: number[] = [];
  const iterations = 200;
  const startAt = MAX_COMPLETED_CALLS + warmups;
  for (let i = 0; i < startAt + iterations; i++) {
    const call = {
      conversationId: 'main', turnId: 'bench:step-1', toolCallId: 'call-' + i,
      toolName: 'box_exec', args: { command: 'echo benchmark' },
      execute: async () => ({ output: { exitCode: 0, stdout: 'benchmark' } }),
    };
    const start = performance.now();
    const result = await kernel.toolJournal.run(call);
    const elapsed = performance.now() - start;
    assert.equal(result.status, 'executed');
    if (i >= startAt) samples.push(elapsed);
  }
  assert.equal(db.db.prepare("SELECT count(*) FROM tool_execution_journal WHERE status = 'completed'")
    .pluck().get(), MAX_COMPLETED_CALLS);
  return timingStats('ToolExecutionJournal.run (intent + completion at retention limit)', samples);
}

// Exercise the production executor with deterministic buffers, never the OS.
// Compare the same repeated frame through the public and local transports.
async function cuaFrameTimings(previous: Buffer, next: Buffer) {
  let bytes = previous;
  const driver = {
    getDisplays: async () => [],
    executeInput: async () => {
      bytes = bytes === previous ? next : previous;
      return {};
    },
    screenshot: async () => ({
      bytes, contentType: 'image/png', displayId: 'fixture', width: 800, height: 600,
      logicalWidth: 800, logicalHeight: 600, scaleFactor: 1,
    }),
  } satisfies Partial<HostOsDriver>;
  const executor = new HostCuaExecutor({ osDriver: driver as unknown as HostOsDriver });
  const initial = await executor.execute('cua_screenshot');
  const encodedBytes = initial.screenshotBase64!.length;
  assert.equal(encodedBytes, Math.ceil(previous.length / 3) * 4);
  const timings = [];
  for (const local of [false, true]) {
    const samples: number[] = [];
    let delivered = 0;
    const options = local ? { onFrame: (frame: { bytes: Buffer }) => {
      if (frame.bytes === previous) delivered++;
    } } : {};
    for (let i = 0; i < warmups + 100; i++) {
      const start = performance.now();
      const result = await executor.execute('cua_screenshot', {}, 15_000, options);
      const elapsed = performance.now() - start;
      assert.equal(result.screenUnchanged, true);
      assert.equal(result.screenshotBase64, local ? undefined : initial.screenshotBase64);
      if (i >= warmups) samples.push(elapsed);
    }
    if (local) assert.equal(delivered, warmups + 100);
    timings.push(timingStats(`CUA repeat frame (512 KiB, ${local ? 0 : encodedBytes} B base64)`, samples));
  }
  const samples: number[] = [];
  for (let i = 0; i < warmups + 10; i++) {
    const start = performance.now();
    const result = await executor.execute('cua_act', {
      action: 'click', x: 1, y: 1, expectChange: true, captureAfter: false,
    });
    const elapsed = performance.now() - start;
    assert.equal(result.stoppedReason, 'completed');
    assert.ok(Array.isArray(result.steps) && result.steps[0]?.changed === true);
    if (i >= warmups) samples.push(elapsed);
  }
  timings.push(timingStats('CUA expectChange (immediate change, 150 ms budget)', samples));
  return timings;
}

// Measure real multi-connection WAL write contention across 4 worker threads + main thread.
async function concurrentWalWrites({ db }: HostServer, _userId: string) {
  const mode = String(db.db.pragma('journal_mode', { simple: true })).toLowerCase();
  assert.equal(mode, 'wal', `Expected WAL journal_mode, got ${mode}`);
  const dbPath = db.db.name;
  assert.ok(dbPath && dbPath !== ':memory:', `Expected file-backed WAL database, got ${dbPath}`);

  const workerCount = 4;
  const opsPerWriter = 40;
  const require = createRequire(import.meta.url);
  const sqliteModulePath = require.resolve('better-sqlite3');

  db.db.pragma('busy_timeout = 5000');
  db.db.exec(`
    DROP TABLE IF EXISTS bench_wal_contention;
    CREATE TABLE bench_wal_contention (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      writer TEXT NOT NULL,
      seq INTEGER NOT NULL,
      payload TEXT NOT NULL,
      ts_ms INTEGER NOT NULL
    );
  `);

  const workerCode = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { performance } = require('node:perf_hooks');
    const Database = require(workerData.sqliteModulePath);

    const wdb = new Database(workerData.dbPath);
    wdb.pragma('journal_mode = WAL');
    wdb.pragma('busy_timeout = 5000');
    const insertStmt = wdb.prepare(
      'INSERT INTO bench_wal_contention (writer, seq, payload, ts_ms) VALUES (?, ?, ?, ?)'
    );
    const writeTx = wdb.transaction((writer, seq, payload, ts) => {
      insertStmt.run(writer, seq, payload, ts);
    });

    parentPort.on('message', (msg) => {
      if (msg !== 'go') return;
      const latencies = [];
      let busyErrors = 0;
      const otherErrors = [];
      let inserted = 0;
      for (let i = 0; i < workerData.opsPerWriter; i++) {
        const t0 = performance.now();
        try {
          writeTx.immediate(workerData.writerId, i, 'wal-' + workerData.writerId + '-' + i, Date.now());
          inserted += 1;
        } catch (err) {
          const code = err && err.code;
          if (code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT') {
            busyErrors += 1;
          } else {
            otherErrors.push(String(err));
          }
        }
        latencies.push(performance.now() - t0);
      }
      wdb.close();
      parentPort.postMessage({ latencies, busyErrors, otherErrors, inserted });
    });
    parentPort.postMessage('ready');
  `;

  type WorkerOutcome = {
    latencies: number[];
    busyErrors: number;
    otherErrors: string[];
    inserted: number;
  };

  const workers: Worker[] = [];
  const readyPromises: Promise<void>[] = [];
  const resultPromises: Promise<WorkerOutcome>[] = [];

  for (let w = 0; w < workerCount; w++) {
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: {
        dbPath,
        sqliteModulePath,
        writerId: `worker-${w}`,
        opsPerWriter,
      },
    });
    workers.push(worker);
    readyPromises.push(
      new Promise<void>((resolve, reject) => {
        const onMsg = (m: unknown) => {
          if (m === 'ready') {
            worker.off('message', onMsg);
            resolve();
          }
        };
        worker.on('message', onMsg);
        worker.once('error', reject);
      }),
    );
    resultPromises.push(
      new Promise<WorkerOutcome>((resolve, reject) => {
        const onMsg = (m: unknown) => {
          if (m && typeof m === 'object' && 'latencies' in m) {
            worker.off('message', onMsg);
            resolve(m as WorkerOutcome);
          }
        };
        worker.on('message', onMsg);
        worker.once('error', reject);
      }),
    );
  }

  try {
    await Promise.all(readyPromises);
    const mainInsert = db.db.prepare(
      'INSERT INTO bench_wal_contention (writer, seq, payload, ts_ms) VALUES (?, ?, ?, ?)',
    );
    const mainWriteTx = db.db.transaction((seq: number) => {
      mainInsert.run('main', seq, `wal-main-${seq}`, Date.now());
    });

    // Release all 4 worker connections at once while main also writes concurrently.
    for (const worker of workers) worker.postMessage('go');

    const mainLatencies: number[] = [];
    let busyErrors = 0;
    const otherErrors: string[] = [];
    let mainInserted = 0;

    for (let i = 0; i < opsPerWriter; i++) {
      const t0 = performance.now();
      try {
        mainWriteTx.immediate(i);
        mainInserted += 1;
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT') {
          busyErrors += 1;
        } else {
          otherErrors.push(String(err));
        }
      }
      mainLatencies.push(performance.now() - t0);
      if (i % 5 === 4) await setImmediate();
    }

    const workerResults = await Promise.all(resultPromises);
    const samples: number[] = [...mainLatencies];
    let totalInserted = mainInserted;
    for (const r of workerResults) {
      samples.push(...r.latencies);
      busyErrors += r.busyErrors;
      otherErrors.push(...r.otherErrors);
      totalInserted += r.inserted;
    }

    assert.equal(busyErrors, 0, `Expected zero SQLITE_BUSY errors, got ${busyErrors}`);
    assert.deepEqual(otherErrors, [], `Unexpected worker SQLite errors: ${otherErrors.join('; ')}`);
    const rowCount = Number(
      (db.db.prepare('SELECT COUNT(*) AS cnt FROM bench_wal_contention').get() as { cnt: number }).cnt,
    );
    const expectedRows = (workerCount + 1) * opsPerWriter;
    assert.equal(totalInserted, expectedRows, `Expected ${expectedRows} inserted rows, got ${totalInserted}`);
    assert.equal(rowCount, expectedRows, `Expected ${expectedRows} persisted rows in WAL DB, got ${rowCount}`);

    return timingStats(`Concurrent WAL writes (${workerCount} workers + main, ${expectedRows} tx)`, samples);
  } finally {
    await Promise.allSettled(workers.map((w) => w.terminate()));
    db.db.exec('DROP TABLE IF EXISTS bench_wal_contention;');
  }
}

function fillSeededHighEntropyBytes(buf: Buffer, seed = 0x9e3779b9): void {
  let state = seed >>> 0;
  for (let i = 0; i < buf.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    buf[i] = state & 0xff;
  }
}

async function cuaHotPaths({ db }: HostServer, userId: string) {
  const previous = Buffer.allocUnsafe(512 * 1024);
  fillSeededHighEntropyBytes(previous);
  const next = Buffer.from(previous);
  const diffStart = (next.length * 3) / 4;
  for (let i = diffStart; i < next.length; i++) {
    next[i] = (previous[i]! + 128) & 0xff;
  }
  const diff = measure('CUA buffer diff (512 KiB, 1,024 samples)', 500,
    () => computeHostScreenBufferDiffRatio(previous, next), (ratio) => assert.equal(ratio, 0.25));

  const relay = new CuaRelay(db);
  const { id } = relay.registerComputer({ id: 'bench-relay', tools: [] }, userId);
  const samples: number[] = [];
  const pairs = 64;
  for (let i = 0; i < warmups + 100; i++) {
    const start = performance.now();
    const { delivered, duplicates } = await relayBurst(relay, id, pairs);
    const elapsed = performance.now() - start;
    assert.equal(delivered, pairs);
    assert.equal(duplicates, 0);
    if (i >= warmups) samples.push(elapsed);
  }
  return [diff, timingStats(`CUA relay burst (${pairs} dispatch + pull + submit)`, samples),
    ...await cuaFrameTimings(previous, next)];
}

function uiTreeCompaction() {
  const nodes = Array.from({ length: 20 }, (_, i) => {
    const bounds = { x: 8, y: i * 24, width: 120, height: 20 };
    return [
      { role: 'AXGroup', title: '', ...bounds },
      { role: 'ControlType.Pane', ...bounds, width: 0, title: 'Hidden' },
      { role: 'AXButton', id: i, title: 'Open   file', description: 'Open file', ...bounds },
      { role: 'separator', ...bounds },
      { role: 'AXStaticText', value: 'Document preview. '.repeat(30), ...bounds },
      { role: 'ControlType.Edit', title: '搜索', ...bounds },
    ];
  }).flat();
  const tree = { appName: 'Editor', windowTitle: 'Files', nodes };
  const sample = compactUiTree(tree);
  const name = `CUA compactUiTree (${nodes.length} → ${sample.tree.nodes.length} nodes, ${sample.rawNodeBytes} → ${sample.compactNodeBytes} B)`;
  return measure(name, 500, () => compactUiTree(tree), (out) => {
    assert.equal(out.prunedNodes, 60);
    assert.equal(out.tree.nodes.length, 60);
    assert.equal(out.tree.nodes[57]!.id, 19);
    assert.ok(out.compactNodeBytes < out.rawNodeBytes);
  });
}

async function hotPaths(server: HostServer, userId: string) {
  const { db, kernel } = server;
  const agent = db.getAgentRecord('main')!;
  const history = Array.from({ length: 200 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: (i % 2 ? 'I checked the workspace and saved a summary of the build.'
      : 'Check the latest build and summarize the results in this thread.')
      + ' Step ' + i + (i % 10 === 0 ? ' checkpoint' : ''),
  }));
  function seed(start: number, end: number) {
    for (let i = start; i < end; i++) {
      db.appendTranscriptEntry(agent.id, {
        ...history[i]!, kind: 'message', id: 'entry-' + i, timestampMs: 1_700_000_000_000 + i,
      });
    }
    assert.equal(db.getTranscriptTail(agent.id).entries.length, end);
  }
  seed(0, 100);
  // assemble() builds the system prompt. History lives in the conversation DB;
  // serialization of chat messages is a separate kernel operation.
  const prompt = measure('PromptAssembler.assemble (100 entries)', 200, () =>
    kernel.prompts.assemble({
      speaker: agent, conversation: agent, userId, locale: 'en', boxAvailable: true,
      boxMode: 'host', boxGuiAvailable: false, modelSupportsVision: true,
      extraRuntimeSections: [{ key: 'active_goal', content: 'Verify the build and report any failures.' }],
    }), (out) => assert.ok(out.prompt.length > 0));
  seed(100, 200);
  const transcript = measure('HostDatabase.getTranscriptTail (200 rows)', 200,
    () => db.getTranscriptTail(agent.id, undefined, 200), (out) => assert.equal(out.entries.length, 200));
  const usage = measure('HostDatabase.recordUsage', 200, () =>
    db.recordUsage({ userId, agentId: agent.id, providerId: 'demo', profileId: 'demo',
      model: 'bench', input: 1200, output: 120, cacheRead: 800, latencyMs: 250 }));
  // Ensure a missing SQLite FTS5 build cannot silently benchmark the LIKE fallback.
  assert.equal(db.db.prepare("SELECT count(*) FROM messages_fts WHERE messages_fts MATCH 'checkpoint'")
    .pluck().get(), 20);
  const search = measure('HostDatabase.searchTranscriptEntries (FTS5)', 200, () =>
    db.searchTranscriptEntries({ agents: [agent], query: 'checkpoint', cursorOffset: 0,
      limit: 20, singleAgentId: agent.id }), (out) => assert.equal(out.matches.length, 20));

  // Use a different, previously unqueried agent for each cold lookup. The current
  // runner has no public cache flag, so the warm arm repeats the real call.
  const botCount = 100 + warmups;
  const bots = Array.from({ length: botCount }, (_, i) => 'bench-' + i);
  for (const id of bots) db.insertAgent({ ...agent, id, name: id, isActive: false });
  const list = measure('HostDatabase.listAgentRecordsForUser (' + (botCount + 1) + ' bots)', 200,
    () => db.listAgentRecordsForUser(userId, 'admin'), (out) => assert.equal(out.length, botCount + 1));
  const tools = (id: string) => kernel.tools.getToolsForAgent(id, {
    userId, conversationAgentId: id, modelSupportsVision: true,
  });
  const toolCount = tools(agent.id).length;
  assert.ok(toolCount > 0);
  const checkTools = (out: ReturnType<typeof tools>) => assert.equal(out.length, toolCount);
  const cold = measure('ToolRunner.getToolsForAgent (cold agent)', 100, (i) => tools(bots[i]!), checkTools);
  const warm = measure('ToolRunner.getToolsForAgent (primed agent)', 100, () => tools(agent.id), checkTools);

  const tracker = new ContextCacheTracker({ now: () => 1000 });
  const prefix = { scope: agent.id, prefixMessages: history.slice(0, 100), retentionMs: 60_000 };
  tracker.record(prefix);
  const cache = measure('ContextCacheTracker.predict (100 messages)', 500,
    () => tracker.predict(prefix), (out) => assert.equal(out, 'likely-warm'));

  const store = new ToolSpillStore(path.join(db.dataDir, 'spills'), { maxFilesPerAgent: 2 });
  const row = 'x'.repeat(127) + '\n';
  const half = row.repeat(20_480);
  const payload = half + 'CHECKPOINT-4321'.padEnd(127) + '\n' + half.slice(row.length);
  assert.equal(Buffer.byteLength(payload), 5 * 1024 * 1024);
  const spill = measure('ToolSpillStore.save + grep (5 MiB)', 100, (i) => {
    // The tool name contributes to the content hash. Force a physical write on every sample.
    const record = store.save(agent.id, 'box_exec_' + i, payload);
    return store.read(agent.id, record.spillId, { grep: 'CHECKPOINT' });
  }, (out) => assert.ok(out.ok && out.matchCount === 1 && out.content?.includes('CHECKPOINT-4321')));
  return [prompt, cold, warm, transcript, list, usage, search, cache, spill,
    fanout(server, userId), await journalWrites(server), await concurrentWalWrites(server, userId),
    uiTreeCompaction(), ...await cuaHotPaths(server, userId)];
}

function snapshot(server: HostServer) {
  const maps: Record<string, number> = {};
  for (const [scope, obj] of Object.entries({
    kernel: server.kernel, tools: server.kernel.tools, router: server.router, box: server.boxManager,
  })) {
    for (const [name, value] of Object.entries(obj)) {
      if (value instanceof Map) maps[scope + '.' + name] = value.size;
    }
  }
  for (const [name, count] of Object.entries(server.kernel.getTurnLifecycleSizes())) maps['kernel.' + name] = count;
  maps['kernel.contextCacheTracker'] = server.kernel.contextCacheTracker.size;
  global.gc?.();
  return { heapUsedMiB: round(process.memoryUsage().heapUsed / 2 ** 20), maps };
}

async function memoryProbe(server: HostServer, userId: string) {
  const { db, kernel } = server;
  const agent = db.getAgentRecord('main')!;
  // Pre-create the agents to isolate turn costs and exercise per-agent caches.
  // One forced compaction per agent also respects the per-conversation rate limit.
  const agents = Array.from({ length: 100 }, (_, i) => 'probe-' + i);
  for (const id of agents) db.insertAgent({ ...agent, id, name: id, isActive: false });
  async function cycle(agentId: string) {
    const ack = kernel.sendPrompt({ agentId, userId, clientNonce: 'nonce-' + agentId, prompt: 'slow reply' });
    assert.ok(ack.accepted);
    // The demo provider yields on its first chunk. Let the queue actually start
    // before interrupting so this never measures cancelling a queued no-op.
    await setImmediate();
    assert.ok(db.getAgentRecord(agentId)?.isRunning, 'No running turn for ' + agentId);
    kernel.interruptAgentRun(agentId);
    await kernel.drainAgent(agentId);
    assert.ok(!kernel.isAgentBusy(agentId));
    assert.ok(db.getTranscriptTail(agentId).entries.some((e) =>
      e.kind === 'turn-ended' && e.status === 'interrupted'), 'Missing interrupted turn');
    assert.ok((await kernel.compactContext(agentId, true)).compacted);
  }
  await cycle(agent.id); // exclude one-time machinery and provider initialization
  const before = snapshot(server);
  for (const agentId of agents) await cycle(agentId);
  await setImmediate();
  const after = snapshot(server);
  return {
    turns: agents.length, forcedGc: Boolean(global.gc), before, after,
    heapDeltaMiB: round(after.heapUsedMiB - before.heapUsedMiB),
  };
}

async function withHost<T>(dir: string, run: (host: HostServer, userId: string) => T | Promise<T>) {
  const { HostServer } = await import('../src/server/app.js');
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const host = new HostServer({
    dataDir: dir, host: '127.0.0.1', port: 0, forceDemoLlm: true, boxMode: 'host',
    hostBoxGuiEnabled: false, hostBoxFullFs: false, hostBoxWorkspaceDir: workspace,
    fetchImpl: async () => { throw new Error('Unexpected network request in arch benchmark'); },
  });
  try {
    await host.start(false);
    const user = host.auth.setupFirstRun({ username: 'benchmark', password: 'local-benchmark-only' });
    return await run(host, user.id);
  } finally {
    await host.stop();
  }
}

async function longLivedMemoryProbe(server: HostServer, userId: string) {
  const { db, kernel } = server;
  const baseAgent = db.getAgentRecord('main')!;
  const agentId = 'long-lived-probe';
  db.insertAgent({ ...baseAgent, id: agentId, name: agentId, isActive: false });
  const totalTurns = 100;
  let compactions = 0;

  async function runOneTurn(i: number) {
    const ack = kernel.sendPrompt({ agentId, userId, clientNonce: `ll-nonce-${i}`, prompt: 'slow reply' });
    assert.ok(ack.accepted);
    await setImmediate();
    assert.ok(db.getAgentRecord(agentId)?.isRunning, `No running turn for ${agentId} turn ${i}`);
    kernel.interruptAgentRun(agentId);
    await kernel.drainAgent(agentId);
    assert.ok(!kernel.isAgentBusy(agentId));
    if (i % 25 === 0) {
      const res = await kernel.compactContext(agentId, true);
      if (res.compacted) compactions += 1;
    }
  }

  await runOneTurn(0); // warm up before taking baseline snapshot
  const before = snapshot(server);
  for (let i = 1; i <= totalTurns; i++) {
    await runOneTurn(i);
  }
  await setImmediate();
  const after = snapshot(server);
  const activeTranscriptEntries = db.getTranscriptTail(agentId, undefined, 5000).entries.length;
  const dbPath = db.db.name;
  const dbSizeBytes = dbPath && dbPath !== ':memory:' && fs.existsSync(dbPath)
    ? fs.statSync(dbPath).size
    : 0;
  return {
    turns: totalTurns,
    compactions,
    forcedGc: Boolean(global.gc),
    before,
    after,
    heapDeltaMiB: round(after.heapUsedMiB - before.heapUsedMiB),
    activeTranscriptEntries,
    dbSizeBytes,
  };
}

async function collect(hostRoot: string, scratch: string) {
  const host = analyzeSourceTree(path.join(hostRoot, 'src'));
  const { totalLoc, files, largest } = analyzeSourceTree(path.join(hostRoot, '../web-ui/src'), false);
  const timings = await withHost(path.join(scratch, 'hot'), hotPaths);
  const multiAgent = await withHost(path.join(scratch, 'probe'), memoryProbe);
  const longLived = await withHost(path.join(scratch, 'long-lived'), longLivedMemoryProbe);
  const memory = { ...multiAgent, multiAgent, longLived };
  return {
    node: process.version, platform: process.platform, arch: process.arch,
    gcWarning: !memory.forcedGc,
    host: { ...host, cycleCount: host.cycles.length, dynamicCycleCount: host.dynamicCycles.length },
    web: { totalLoc, files, largest },
    warmupIterations: warmups, timings, memory,
  };
}

function markdown({ host, web, timings, memory, node, platform, arch }: Awaited<ReturnType<typeof collect>>) {
  const lines = [
    '# Architecture benchmark', '', node + ' · ' + platform + ' ' + arch, '',
    ...(!memory.forcedGc
      ? ['> Warning: --expose-gc unavailable; heap deltas include uncollected garbage.', '']
      : []),
    '| Source | Files | Physical LOC | Static Cyclic SCCs | Dynamic Cyclic SCCs |', '|---|---:|---:|---:|---:|',
    `| host/src | ${host.files} | ${host.totalLoc} | ${host.cycles.length} | ${host.dynamicCycles.length} |`,
    `| web-ui/src | ${web.files} | ${web.totalLoc} | — | — |`, '',
    'Host static cycles include relative static imports, type-only dependencies and re-exports. Dynamic cycles include SCCs containing at least one relative `import(...)` call expression.', '',
    '| Host | LOC | Web UI | LOC |', '|---|---:|---|---:|',
  ];
  for (let i = 0; i < Math.max(host.largest.length, web.largest.length); i++) {
    const a = host.largest[i], b = web.largest[i];
    lines.push(`| ${a?.path ?? ''} | ${a?.loc ?? ''} | ${b?.path ?? ''} | ${b?.loc ?? ''} |`);
  }
  lines.push('', '| Hot path | n | p50 ms | p95 ms | p99 ms | Mean ms | Max ms |',
    '|---|---:|---:|---:|---:|---:|---:|');
  for (const t of timings) {
    lines.push(`| ${t.name} | ${t.iterations} | ${t.p50Ms} | ${t.p95Ms} | ${t.p99Ms} | ${t.meanMs} | ${t.maxMs} |`);
  }
  lines.push('', 'Tool lookups compare first use per agent with repeated calls on a primed agent. The runner exposes no cache-hit signal.',
    '', `## Memory after ${memory.turns} prompt, abort and compaction cycles (100-agent churn)`, '',
    `One agent per turn. Forced GC ${memory.forcedGc ? 'enabled' : 'unavailable'}. Heap ${memory.before.heapUsedMiB} → ${memory.after.heapUsedMiB} MiB (Δ ${memory.heapDeltaMiB} MiB).`,
    '', '| Map | Before | After |', '|---|---:|---:|');
  for (const [key, count] of Object.entries(memory.after.maps)) {
    if (count || memory.before.maps[key] || /^kernel\.(activeTurns|queues|waitingTurns)$/.test(key)) {
      lines.push(`| ${key} | ${memory.before.maps[key] ?? 0} | ${count} |`);
    }
  }
  const ll = memory.longLived;
  lines.push(
    '',
    `## Long-lived agent memory (1 agent × ${ll.turns} turns, ${ll.compactions} compactions)`,
    '',
    `Heap ${ll.before.heapUsedMiB} → ${ll.after.heapUsedMiB} MiB (Δ ${ll.heapDeltaMiB} MiB). Active transcript entries: ${ll.activeTranscriptEntries}. SQLite DB size: ${(ll.dbSizeBytes / 1024).toFixed(1)} KiB.`,
  );
  return lines.join('\n');
}

export async function main(hostRoot: string, scratch: string, args: string[]) {
  if (args.length && (args.length !== 2 || args[0] !== '--json' || !args[1])) {
    throw new Error('Usage: pnpm bench:arch [--json <path>]');
  }
  const report = await collect(hostRoot, scratch);
  if (args[1]) {
    const output = path.resolve(process.env.INIT_CWD ?? process.cwd(), args[1]);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  }
  console.log(markdown(report));
}
