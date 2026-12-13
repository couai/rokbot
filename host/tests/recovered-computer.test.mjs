import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installRecoveredComputer } from '../runtime/recovered-computer.mjs';

class AiServerToolCall {
  static typeName = 'aiserver.v1.ToolCall';
  constructor(init = {}) {
    this.toolCall = init.toolCall;
  }
}

class AgentToolCall {
  static typeName = 'agent.v1.ToolCall';
  constructor(init = {}) {
    this.tool = init.tool;
  }
}

const TOOL_MODULE_SOURCE = `
export function createRecoveredModule(deps) {
  const createComputerTool = () => ({
    serializeError: () => new deps.ToolCall({
      tool: { case: 'computerUseToolCall', value: { error: true } },
    }),
    auditKey: deps.toolDecisionAuditKey,
  });
  const createScreenshotTool = createComputerTool;
  return { createComputerTool, createScreenshotTool };
}
`;

const BOX_MODULE_SOURCE = `
export function createRecoveredModule(deps) {
  class FakeLoopbackSandBox {
    static clock = deps.realClock;
    static diag = deps.reportHostDiagnostic;
  }
  return { LoopbackSandBox: FakeLoopbackSandBox };
}
`;

const SCREENSHOT_MODULE_SOURCE = `
export function createRecoveredModule() {
  const makeTool = () => ({
    async render(_ctx, output) {
      return { content: [
        { type: 'text', text: output.text },
        ...(output.data ? [{ type: 'image', data: output.data, mimeType: 'image/webp' }] : []),
      ], isError: output.isError ?? false };
    },
  });
  return { createComputerTool: makeTool, createScreenshotTool: makeTool };
}
`;

async function installScreenshotFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rokbot-screenshot-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'computer-tool.mjs'), SCREENSHOT_MODULE_SOURCE);
  const { bindings } = await installRecoveredComputer({
    computerRecoveryPlan: { modules: [{
      name: 'computer-tool.mjs', exports: ['createComputerTool', 'createScreenshotTool'],
      dependencies: [], recoveredDependencies: [], originalDependencies: [],
    }] },
    getComputerRecoveryBindings: () => ({ ToolCall: AgentToolCall }),
    installRecoveredComputer: installed => installed,
  }, directory);
  return bindings;
}

const HOST_PATH = 'file:///data/runtime/host-data/agents/test/assets/generated-1.webp';
const OFF_BOX_TEXT = `Screenshot saved to ${HOST_PATH}; attach this file:// path with SendToUser.\nIt is stored off your box; open it with Read.\nCursor is at (12, 34).`;
const WEBP = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WAAAAA==';

test('off-box screenshots keep their inline image and SendToUser path, with no instruction to use Read', async t => {
  const bindings = await installScreenshotFixture(t);
  for (const createTool of [bindings.createScreenshotTool, bindings.createComputerTool]) {
    const result = await createTool().render({}, { text: OFF_BOX_TEXT, data: WEBP });
    assert.deepEqual(result.content[1], { type: 'image', mimeType: 'image/webp', data: WEBP });
    const { text } = result.content[0];
    assert.ok(text.includes(HOST_PATH) && text.includes('SendToUser'));
    assert.match(text, /image is included inline/i);
    assert.doesNotMatch(text, /open it with Read/i);
    assert.match(text, /Cursor is at \(12, 34\)/);
  }
});

test('off-box screenshot guidance reports when no pixels were returned without changing errors or box-local behavior', async t => {
  const { createScreenshotTool } = await installScreenshotFixture(t);
  const tool = createScreenshotTool();
  const result = await tool.render({}, { text: OFF_BOX_TEXT });
  assert.equal(result.content.length, 1);
  assert.match(result.content[0].text, /No inline screenshot image was returned/);
  assert.doesNotMatch(result.content[0].text, /open it with Read/i);
  assert.ok(result.content[0].text.includes(HOST_PATH));

  const error = await tool.render({}, { text: OFF_BOX_TEXT, isError: true });
  assert.equal(error.isError, true);
  assert.equal(error.content[0].text, OFF_BOX_TEXT);
  const text = 'Screenshot saved to file:///tmp/screenshot.webp.';
  assert.equal((await tool.render({}, { text, data: WEBP })).content[0].text, text);
});

test('installRecoveredComputer loads unshadowed runner bindings from adjacent sand-eval-library-reliable.cjs while keeping host-owned bindings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rokbot-rec-comp-disk-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const coreDir = join(root, 'reliable-core', 'v1');
  await mkdir(coreDir, { recursive: true });
  await writeFile(join(coreDir, 'computer-box.mjs'), BOX_MODULE_SOURCE, 'utf8');
  await writeFile(join(coreDir, 'computer-tool.mjs'), TOOL_MODULE_SOURCE, 'utf8');
  await writeFile(
    join(root, 'sand-eval-library-reliable.cjs'),
    `
    const runnerAuditKey = Symbol('runner-audit-key');
    const runnerClock = { id: 'runner-clock' };
    const runnerDiag = () => 'runner-diag';
    class SandEvalAgentToolCall {
      static typeName = 'agent.v1.ToolCall';
      constructor(init = {}) { this.tool = init.tool; }
    }
    module.exports = {
      getComputerRunnerRecoveryBindings: () => ({
        ToolCall: SandEvalAgentToolCall,
        toolDecisionAuditKey: runnerAuditKey,
        realClock: runnerClock,
        reportHostDiagnostic: runnerDiag,
      }),
    };
    `,
    'utf8',
  );

  const hostAuditKey = Symbol('host-audit-key');
  const hostClock = { id: 'host-clock' };
  const hostDiag = () => 'host-diag';
  let installed;
  const library = {
    computerRecoveryPlan: {
      modules: [
        {
          name: 'computer-box.mjs',
          exports: ['LoopbackSandBox'],
          dependencies: ['realClock', 'reportHostDiagnostic'],
          recoveredDependencies: [],
          originalDependencies: ['realClock', 'reportHostDiagnostic'],
        },
        {
          name: 'computer-tool.mjs',
          exports: ['createComputerTool', 'createScreenshotTool'],
          dependencies: ['ToolCall', 'toolDecisionAuditKey'],
          recoveredDependencies: [],
          originalDependencies: ['ToolCall', 'toolDecisionAuditKey'],
        },
      ],
    },
    getComputerRecoveryBindings: () => ({
      ToolCall: AiServerToolCall,
      toolDecisionAuditKey: hostAuditKey,
      realClock: hostClock,
      reportHostDiagnostic: hostDiag,
    }),
    installRecoveredComputer: (bindings) => {
      installed = bindings;
      return Object.keys(bindings);
    },
  };

  await installRecoveredComputer(library, coreDir);
  const serialized = installed.createComputerTool().serializeError(new Error('x'));
  assert.equal(serialized.tool?.case, 'computerUseToolCall');
  assert.equal(installed.createComputerTool().auditKey.description, 'runner-audit-key');
  assert.notEqual(installed.createComputerTool().auditKey, hostAuditKey);
  assert.equal(installed.LoopbackSandBox.clock, hostClock);
  assert.equal(installed.LoopbackSandBox.diag, hostDiag);
});

test('installRecoveredComputer falls back to engine ToolCall when sand-eval-library is absent and host ToolCall is aiserver.v1.ToolCall', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-rec-comp-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'computer-tool.mjs'), TOOL_MODULE_SOURCE, 'utf8');

  const hostAuditKey = Symbol('host-audit-key');
  let installed;
  const library = {
    computerRecoveryPlan: {
      modules: [
        {
          name: 'computer-tool.mjs',
          exports: ['createComputerTool', 'createScreenshotTool'],
          dependencies: ['ToolCall', 'toolDecisionAuditKey'],
          recoveredDependencies: [],
          originalDependencies: ['ToolCall', 'toolDecisionAuditKey'],
        },
      ],
    },
    getComputerRecoveryBindings: () => ({
      ToolCall: AiServerToolCall,
      toolDecisionAuditKey: hostAuditKey,
    }),
    getEngineRecoveryBindings: () => ({
      ToolCall: AgentToolCall,
    }),
    installRecoveredComputer: (bindings) => {
      installed = bindings;
      return Object.keys(bindings);
    },
  };

  await installRecoveredComputer(library, dir);
  const serialized = installed.createScreenshotTool().serializeError(new Error('x'));
  assert.equal(serialized instanceof AgentToolCall, true);
  assert.equal(serialized.tool?.case, 'computerUseToolCall');
});

test('installRecoveredComputer propagates applyEnvironment through nested SharedDesktop/Seat wrapper layers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rokbot-rec-comp-nested-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const applied = [];
  class InnerRemoteBox {
    async applyEnvironmentToLiveForkWindows(_ctx, update) {
      applied.push(['forks', update.env]);
    }
  }
  class SeatRouterWrapper {
    constructor(inner) { this.inner = inner; }
  }
  class SharedDesktopWrapper {
    constructor(inner) { this.inner = inner; }
    async applyEnvironment(_ctx, update) {
      applied.push(['primary', update.env]);
    }
  }
  const bindings = {
    LoopbackSandBox: InnerRemoteBox,
    SharedDesktopSandBox: SharedDesktopWrapper,
    ToolCall: AgentToolCall,
  };
  await installRecoveredComputer({
    directBundle: true,
    computerRecoveryPlan: { directBundle: true, modules: [] },
    getComputerRecoveryBindings: () => bindings,
    installRecoveredComputer: next => next,
  }, dir);
  const shared = new SharedDesktopWrapper(new SeatRouterWrapper(new InnerRemoteBox()));
  await shared.applyEnvironment({}, { env: { FOO: 'bar' } });
  assert.deepEqual(applied, [
    ['primary', { FOO: 'bar' }],
    ['forks', { FOO: 'bar' }],
  ]);
});
