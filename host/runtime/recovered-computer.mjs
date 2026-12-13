import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { constructRecoveredModules } from './recovered-modules.mjs';
import { installRemoteBoxAdapter } from './remote-box.mjs';

const requireFromHere = createRequire(import.meta.url);
const HOST_OWNED_BINDINGS = new Set([
  'realClock',
  'reportHostDiagnostic',
  'reportHostDiagnosticOrStderr',
  'LoopbackSandBox',
  'SandBoxAgentDeletedError',
  'SandBoxDaemonUnreachableError',
  'SandBoxFeatureUnsupportedError',
  'SandBoxNoMonitorAvailableError',
  'SandBoxWindowSeatStaleError',
]);

const LEGACY_OFF_BOX_SCREENSHOT_NOTE = /^It is stored off your box; open it with Read\.$/m;

function withOffBoxScreenshotGuidance(factory) {
  const hasLegacyNote = part => part?.type === 'text' && typeof part.text === 'string' &&
    LEGACY_OFF_BOX_SCREENSHOT_NOTE.test(part.text);
  return function createTool(...args) {
    const tool = factory.apply(this, args);
    if (typeof tool.render !== 'function') return tool;
    return {
      ...tool,
      async render(...renderArgs) {
        const result = await tool.render(...renderArgs);
        if (result?.isError || !Array.isArray(result?.content) || !result.content.some(hasLegacyNote)) return result;

        // The original tool already emits image blocks. The file URL is for sharing the capture,
        // not for reading via the execution box; do not suggest another filesystem operation.
        const hasImage = result.content.some(part => part?.type === 'image' && part.data?.length > 0);
        const guidance = 'The saved file is a Host attachment, not a box file. ' + (hasImage
          ? 'The image is included inline in this result; inspect it directly without reading the file.'
          : 'No inline screenshot image was returned; capture a fresh screenshot if you need to inspect it.');
        return { ...result, content: result.content.map(part => hasLegacyNote(part)
          ? { ...part, text: part.text.replace(LEGACY_OFF_BOX_SCREENSHOT_NOTE, guidance) }
          : part) };
      },
    };
  };
}

function isAgentToolCallType(ToolCall) {
  if (typeof ToolCall !== 'function') return false;
  if (ToolCall.typeName === 'agent.v1.ToolCall') return true;
  if (ToolCall.typeName === 'aiserver.v1.ToolCall') return false;
  try {
    return new ToolCall({ tool: { case: 'computerUseToolCall', value: {} } })?.tool?.case === 'computerUseToolCall';
  } catch {
    return false;
  }
}

function loadRunnerBindingsFromDisk(directory) {
  if (typeof directory !== 'string' || !directory) return undefined;
  const preferReliable = basename(dirname(directory)) === 'reliable-core';
  const fileNames = preferReliable
    ? ['sand-eval-library-reliable.cjs', 'sand-eval-library.cjs']
    : ['sand-eval-library.cjs', 'sand-eval-library-reliable.cjs'];
  for (const base of [resolve(directory, '../..'), resolve(directory, '..'), directory]) {
    for (const fileName of fileNames) {
      const candidate = join(base, fileName);
      if (!existsSync(candidate)) continue;
      const mod = requireFromHere(candidate);
      if (typeof mod?.getComputerRunnerRecoveryBindings === 'function') {
        return mod.getComputerRunnerRecoveryBindings();
      }
    }
  }
  return undefined;
}

/**
 * Resolve runner-side Computer/Screenshot dependencies from sand-eval-library so `host-library`
 * bundle duplicates (most critically `aiserver.v1.ToolCall` shadowing `agent.v1.ToolCall`, plus
 * runner context keys and input/auto-review error classes) cannot break `createComputerTool`.
 */
export function resolveComputerRecoveryBindings(library, directory) {
  const original = library.getComputerRecoveryBindings();
  const resolved = { ...original };
  const runnerBindings = typeof library.getComputerRunnerRecoveryBindings === 'function'
    ? library.getComputerRunnerRecoveryBindings()
    : loadRunnerBindingsFromDisk(directory);
  if (runnerBindings && typeof runnerBindings === 'object') {
    for (const [name, value] of Object.entries(runnerBindings)) {
      if (!HOST_OWNED_BINDINGS.has(name) && value !== undefined) {
        resolved[name] = value;
      }
    }
  }
  if (!isAgentToolCallType(resolved.ToolCall)) {
    for (const getter of [
      library.getEngineRecoveryBindings,
      library.getToolFrameworkRecoveryBindings,
      library.getHarnessRecoveryBindings,
    ]) {
      const candidate = typeof getter === 'function' ? getter()?.ToolCall : undefined;
      if (isAgentToolCallType(candidate)) {
        resolved.ToolCall = candidate;
        break;
      }
    }
  }
  return { original, resolved };
}

export async function installRecoveredComputer(library, directory) {
  const { original, resolved } = resolveComputerRecoveryBindings(library, directory);
  const constructed = await constructRecoveredModules(library.computerRecoveryPlan,
    resolved, directory, 'Computer/Box', { overrides: {
      createComputerTool: withOffBoxScreenshotGuidance,
      createScreenshotTool: withOffBoxScreenshotGuidance,
    } });
  const extraClasses = [library.LoopbackSandBox, original.LoopbackSandBox, constructed.bindings.LoopbackSandBox];
  const deployment = installRemoteBoxAdapter(constructed.bindings, original, process.env, extraClasses);
  const bindings = library.installRecoveredComputer(constructed.bindings);
  // The secrets applier talks to forever-box.box, which is typically the recovered
  // SharedDesktopSandBox wrapping the recovered LoopbackSandBox class created inside
  // createRecoveredModule — a different function object than library.LoopbackSandBox.
  installRemoteBoxAdapter(constructed.bindings, original, process.env, [
    ...extraClasses,
    bindings?.LoopbackSandBox,
    constructed.bindings.LoopbackSandBox,
  ]);
  const shared = constructed.bindings.SharedDesktopSandBox;
  if (shared && typeof shared.prototype.applyEnvironment === 'function') {
    const prev = shared.prototype.applyEnvironment;
    shared.prototype.applyEnvironment = async function applyEnvironment(ctx, update) {
      await prev.call(this, ctx, update);
      let inner = this.inner;
      while (inner && typeof inner.applyEnvironmentToLiveForkWindows !== 'function' && inner.inner) {
        inner = inner.inner;
      }
      if (inner && typeof inner.applyEnvironmentToLiveForkWindows === 'function') {
        await inner.applyEnvironmentToLiveForkWindows(ctx, update);
      }
    };
  }
  // `bindings` is what the library's installRecoveredComputer reports; the classes a per-box SandBox is
  // built from (LoopbackSandBox, buildHostShellArgs, ...) are the constructed ones (host.mjs, box-router).
  return { installed: true, factoryLifetime: 'Once per Host process, before Harness and Host construction',
    bindings, classes: constructed.bindings,
    sharedBindings: library.computerRecoveryPlan.modules.flatMap(module => module.sharedExports ?? []),
    modules: constructed.modules, originalDependencyCount: constructed.originalDependencyCount, deployment };
}
