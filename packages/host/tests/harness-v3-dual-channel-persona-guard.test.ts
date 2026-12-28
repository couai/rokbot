import { describe, expect, it } from 'vitest';
import {
  CORE_ALWAYS_ON_TOOLS,
  HEAVY_ORCHESTRATION_TOOLS,
  HybridMemoryEngine,
  partitionDeferredTools,
  TurnVerificationTracker,
} from '../src/kernel/engine/index.js';
import type { ToolSpec } from '../src/kernel/providers/types.js';
import { KERNEL_TOOL_SPECS } from '../src/kernel/tools.js';

describe('harness v3 dual-channel anti-regression & persona protection', () => {
  it('keeps high-frequency everyday tools always-on and defers heavy orchestration tools with negative constraints', () => {
    for (const toolName of [
      'SendToUser',
      'SendVoiceNote',
      'GenerateImage',
      'GenerateVideo',
      'TranscribeAudio',
      'WriteNote',
      'WebSearch',
      'WebFetch',
      'RecallMemory',
    ]) {
      expect(CORE_ALWAYS_ON_TOOLS.has(toolName)).toBe(true);
    }

    const smallToolset: ToolSpec[] = [
      { name: 'SendVoiceNote', description: 'Send voice', parameters: { type: 'object', properties: {} } },
      { name: 'WebSearch', description: 'Search web', parameters: { type: 'object', properties: {} } },
      { name: 'ManagePlan', description: 'Plan mode', parameters: { type: 'object', properties: {} } },
      { name: 'ManageGoal', description: 'Goal mode', parameters: { type: 'object', properties: {} } },
      { name: 'RunRalphLoop', description: 'Ralph loop', parameters: { type: 'object', properties: {} } },
      { name: 'TeamTasks', description: 'Team tasks', parameters: { type: 'object', properties: {} } },
      { name: 'RunWorkflow', description: 'Workflow', parameters: { type: 'object', properties: {} } },
      { name: 'ReadSpilledOutput', description: 'Read spill', parameters: { type: 'object', properties: {} } },
    ];

    // Even when total tools <= 45, heavy orchestration tools stay deferred while ReadSpilledOutput stays always-on for KV cache stability
    const normal = partitionDeferredTools(smallToolset, new Set(), { enabled: true, threshold: 45 });
    expect(normal.activeTools.map((t) => t.name)).toEqual(['ReadSpilledOutput', 'SendVoiceNote', 'WebSearch']);
    for (const h of ['ManagePlan', 'ManageGoal', 'RunRalphLoop', 'TeamTasks', 'RunWorkflow']) {
      expect(normal.deferredCatalog.some((e) => e.name === h)).toBe(true);
    }

    // Pure companion/concise bot with boxMode=none hides heavy orchestration tools completely
    const companion = partitionDeferredTools(smallToolset, new Set(), {
      enabled: true,
      threshold: 45,
      hideHeavyTools: true,
    });
    expect(companion.activeTools.map((t) => t.name)).toEqual(['ReadSpilledOutput', 'SendVoiceNote', 'WebSearch']);
    for (const h of HEAVY_ORCHESTRATION_TOOLS) {
      expect(companion.deferredCatalog.some((e) => e.name === h)).toBe(false);
    }

    // Heavy tools carry explicit negative constraints against casual chat over-engineering
    for (const name of ['ManagePlan', 'ManageGoal', 'RunRalphLoop', 'TeamTasks', 'RunWorkflow']) {
      const spec = KERNEL_TOOL_SPECS.find((s) => s.name === name);
      expect(spec, `missing spec for ${name}`).toBeDefined();
      expect(spec!.description).toMatch(/NEVER use for casual chat/i);
    }
  });

  it('preserves warm companion memory verbatim under 4000 chars and skips verification gate on notes/companion turns', () => {
    const engine = new HybridMemoryEngine({} as never);
    const warmMemory =
      '我们一起在周末去过西湖散步，她喜欢喝拿铁加一点肉桂，最近在准备一次轻松的日本旅行。希望我聊天时保持温暖自然的口吻。';
    expect(engine.formatBoundedPromptMemory(warmMemory, [], 4000)).toBe(warmMemory);

    // Notes / markdown never trigger VerificationGate
    const gateNotes = new TurnVerificationTracker();
    gateNotes.recordToolCall('box_write_file', { path: '/workspace/notes/trip.md' }, false);
    expect(
      gateNotes.shouldNudgeVerification({ offeredToolNames: new Set(['box_exec']), remainingSteps: 5 }),
    ).toBeNull();

    // Companion / voice skips VerificationGate even if a script was edited
    const gateCompanion = new TurnVerificationTracker();
    gateCompanion.recordToolCall('box_edit_file', { path: '/workspace/app.ts' }, false);
    expect(
      gateCompanion.shouldNudgeVerification({
        offeredToolNames: new Set(['box_exec']),
        remainingSteps: 5,
        skipForVoiceOrCompanion: true,
      }),
    ).toBeNull();

    // Coding bot still gets nudged once for unverified box_apply_patch edits
    const gateCoding = new TurnVerificationTracker();
    gateCoding.recordToolCall('box_apply_patch', { edits: [{ path: '/workspace/index.ts', newString: 'x' }] }, false);
    expect(
      gateCoding.shouldNudgeVerification({
        offeredToolNames: new Set(['box_exec']),
        remainingSteps: 5,
      }),
    ).toContain('Verification check');
    expect(
      gateCoding.shouldNudgeVerification({
        offeredToolNames: new Set(['box_exec']),
        remainingSteps: 5,
      }),
    ).toBeNull();
  });
});
