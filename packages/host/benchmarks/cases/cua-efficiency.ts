import { createHash } from 'node:crypto';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { HostOsDriver } from '../../src/box/host-os-drivers.js';
import type { CuaRelay } from '../../src/kernel/cua-relay.js';
import { generateValidPngBuffer } from '../fixtures.js';
import type { BenchCaseSpec, BenchCaseVerification } from '../types.js';

function verify(caseId: string, checks: [boolean, string, string][]): BenchCaseVerification {
  const violations = checks.filter(([ok]) => !ok).map(([, code, message]) => ({
    caseId, code, severity: 'p1' as const, message,
  }));
  return {
    passed: violations.length === 0, score: 100 * (1 - violations.length / checks.length),
    notes: checks.map(([, , note]) => note), violations,
  };
}

// Resolve the benchmark target's own modules during A/B runs. Only the OS is
// simulated, so a test can never move a pointer or read the actual display.
async function desktop(cliPath: string) {
  const { HostCuaExecutor }: typeof import('../../src/box/host-cua-driver.js') =
    await import(pathToFileURL(path.join(path.dirname(cliPath), 'box/host-cua-driver.js')).href);
  const bounds = { x: 0, y: 0, width: 64, height: 64 };
  const display = { ...bounds, id: 'primary', name: 'Fixture', scaleFactor: 1, isPrimary: true };
  const window = { ...bounds, id: 'editor', title: 'Notes', appName: 'Fixture', focused: true };
  const tree = { appName: window.appName, windowTitle: window.title, nodes: [{ role: 'textbox' }] };
  let clicks = 0;
  const captures: number[] = [];
  const active = new Set<string>();
  let peak = 0;
  async function probe<T>(name: string, value: T) {
    active.add(name);
    peak = Math.max(peak, active.size);
    // Yield for one event-loop turn. Serialized calls can never overlap,
    // regardless of machine speed or contention during a benchmark run.
    await setImmediate();
    active.delete(name);
    return value;
  }
  const driver: Pick<HostOsDriver, 'getDisplays' | 'executeInput' | 'screenshot' | 'getActiveWindow' | 'getUiTree'> = {
    async getDisplays() { return [display]; },
    async executeInput(input) {
      if (input.type === 'mouseClick') clicks++;
      return {};
    },
    screenshot() {
      captures.push(clicks);
      return probe('screenshot', {
        bytes: generateValidPngBuffer(clicks), contentType: 'image/png', displayId: display.id,
        width: 64, height: 64, logicalWidth: 64, logicalHeight: 64, scaleFactor: 1,
      });
    },
    getActiveWindow: () => probe('window', window),
    getUiTree: () => probe('tree', tree),
  };
  return {
    executor: new HostCuaExecutor({ osDriver: driver as HostOsDriver }),
    captures, window, tree, get peak() { return peak; },
  };
}

const batch: BenchCaseSpec = {
  id: 'cua-batch-and-screenshot-cache', title: '批量操作与重复截屏复用',
  description: 'Check three verified clicks, exact capture order, the returned frame and an identical follow-up observation.',
  dimension: 'cache_efficiency', suite: 'full', caseWeight: 1, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    if (!ctx.cliPath) return verify(batch.id, [[false, 'LOCAL_TARGET_REQUIRED', 'unsupported=external_host']]);
    const { executor, captures } = await desktop(ctx.cliPath);
    const actions = [10, 20, 30].map((x) => ({ action: 'click', x, y: 20, expectChange: true, delayMs: 0 }));
    const acted = await executor.execute('computer_act', { actions, format: 'png', settleMs: 0 });
    const states = captures.slice();
    const repeated = await executor.execute('computer_observe', { format: 'png' });
    const expected = generateValidPngBuffer(actions.length);
    const hash = createHash('sha256').update(expected).digest('hex').slice(0, 16);
    return verify(batch.id, [
      [acted.ok && acted.completedSteps === actions.length && Array.isArray(acted.steps) &&
        acted.steps.length === actions.length && acted.steps.every((s) => s.changed === true),
      'CUA_CHANGE_DETECTION', `completed=${acted.completedSteps}/${actions.length} reason=${acted.stoppedReason}`],
      [isDeepStrictEqual(states, [0, 1, 2, 3]) && acted.screenshotBase64 === expected.toString('base64'),
        'CUA_REDUNDANT_CAPTURE', `batchCaptures=${states.length} states=${states.join(',')}`],
      [acted.screenHash === hash && acted.screenUnchanged !== true && repeated.screenHash === hash,
        'CUA_FRAME_HASH', `screenHash=${acted.screenHash} repeatHash=${repeated.screenHash}`],
      [repeated.ok && captures.length === states.length + 1 && repeated.screenUnchanged === true,
        'CUA_REPEAT_DETECTION', `repeatCaptures=${captures.length - states.length} screenUnchanged=${repeated.screenUnchanged === true}`],
    ]);
  },
};

const screenshotBase64 = generateValidPngBuffer().toString('base64');
const dataUrl = 'data:image/png;base64,' + screenshotBase64;

// Exercise real dispatch, queue draining and matched completions in both the
// deterministic gate and the timed hot path. Include legacy duplicate metadata.
export async function relayBurst(relay: CuaRelay, computerId: string, count: number) {
  let delivered = 0;
  let duplicates = 0;
  for (let i = 0; i < count; i++) {
    const pending = relay.dispatchCommand(computerId, 'cua_observe', {}, 1_000);
    const commands = relay.pullPending(computerId);
    const matched = commands.length === 1 && relay.submitResult(computerId, commands[0]!.requestId, {
      ok: true, screenshotBase64, dataUrl, metadata: { screenshotBase64, dataUrl, ordinal: i },
    }).matched;
    const result = await pending;
    if (matched && result.ok && result.screenshotBase64 === screenshotBase64 && result.metadata?.ordinal === i) delivered++;
    if (result.metadata && ('screenshotBase64' in result.metadata || 'dataUrl' in result.metadata)) duplicates++;
  }
  return { delivered, duplicates };
}

const observe: BenchCaseSpec = {
  id: 'cua-observe-parallel-and-relay-efficiency', title: '并行观察与桌面中继写入开销',
  description: 'Verify overlapping screenshot, window and UI tree probes, and count SQLite heartbeat writes during matched relay commands.',
  dimension: 'responsiveness', suite: 'full', caseWeight: 1, fixture: 'empty', tiers: ['deterministic'],
  async run(ctx) {
    if (!ctx.cliPath) return verify(observe.id, [[false, 'LOCAL_TARGET_REQUIRED', 'unsupported=external_host']]);
    const fixture = await desktop(ctx.cliPath);
    const result = await fixture.executor.execute('computer_observe', { format: 'png', includeUiTree: true });
    const dist = path.dirname(ctx.cliPath);
    const { HostDatabase }: typeof import('../../src/storage/db.js') =
      await import(pathToFileURL(path.join(dist, 'storage/db.js')).href);
    const { CuaRelay }: typeof import('../../src/kernel/cua-relay.js') =
      await import(pathToFileURL(path.join(dist, 'kernel/cua-relay.js')).href);
    const db = new HostDatabase(path.join(ctx.workspaceDir, 'cua-relay-db'));
    try {
      const { id } = new CuaRelay(db).registerComputer({ id: 'fixture', tools: [] });
      // Start with a cold relay. Count actual writes even if the timestamp
      // stays identical across many round trips in the same millisecond.
      db.db.exec(`
        CREATE TEMP TABLE touches (id TEXT);
        CREATE TEMP TRIGGER count_touches AFTER UPDATE OF last_seen_at_ms ON registered_computers
        BEGIN INSERT INTO touches VALUES (NEW.id); END;
      `);
      const relay = new CuaRelay(db);
      const count = 64;
      const { delivered, duplicates } = await relayBurst(relay, id, count);
      const writes = db.db.prepare('SELECT count(*) FROM touches WHERE id = ?').pluck().get(id);
      return verify(observe.id, [
        [result.ok && fixture.peak === 3 && result.screenshotBase64 === generateValidPngBuffer(0).toString('base64') &&
          isDeepStrictEqual(result.activeWindow, fixture.window) && isDeepStrictEqual(result.uiTree, fixture.tree),
        'CUA_OBSERVE_SERIALIZED', `peakConcurrentProbes=${fixture.peak}/3`],
        [delivered === count && duplicates === 0, 'CUA_RELAY_PAYLOAD',
          `delivered=${delivered}/${count} duplicateMetadata=${duplicates}`],
        [writes === 1 && relay.getComputer(id)?.online === true, 'CUA_RELAY_HEARTBEAT',
          `sqliteTouches=${writes} pullSubmitPairs=${count}`],
      ]);
    } finally {
      db.close();
    }
  },
};

export const CUA_EFFICIENCY_CASES = [batch, observe];
