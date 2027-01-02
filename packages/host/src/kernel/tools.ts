import fs from 'node:fs';
import path from 'node:path';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { BoxdClient, type BoxClientLike, type BoxManager } from '../box/client.js';
import { HostLocalBoxClient } from '../box/host-local-box.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { HostDatabase } from '../storage/db.js';
import type { LiveAudioBuffer } from '../server/voice/live-audio-stream.js';
import { sha256Hex, uuid } from '../util/ids.js';
import { isAnyComputerControlToolName } from './computer-tools.js';
import type { CuaRelay } from './cua-relay.js';
import { DeferredInteractionPauseError } from './engine/tool-framework.js';
import {
  createCooperativeToolSignal,
  raceWithAbort,
  resolveToolTimeoutMs,
} from './engine/tool-timeout-policy.js';
import type { FetchLike, ToolSpec } from './providers/types.js';
import {
  ALWAYS_ALLOW_TTL_MS,
  APPROVAL_CARD_TTL_MS,
  MAX_AGENT_INSTRUCTIONS_LENGTH,
  computeAutomationApprovalExpiresAtMs,
  detectAnomalousInstructions,
  isBoxPolicyKernelTool,
  isReadOnlyBoxCommand,
  isRedundantExternalVisionTool,
  normalizeWorkspaceDirArg,
  validateInstructionsArg,
  validateWorkspaceDirArg,
} from './tools/policy.js';
import {
  CUA_KERNEL_TOOL_SPECS,
  CUA_TOOL_PREFIX,
  KERNEL_TOOL_SPECS,
  registerBuiltinToolHints,
} from './tools/specs.js';
import {
  buildActionSignature,
  DEMO_ONLY_TOOL_NAMES,
  extractCommandBinary,
  type AgentMessageDispatchFn,
  type ApprovalCheck,
  type RunSubagentFn,
  type SendToUserFn,
  type SpawnBackgroundSubagentFn,
  type ToolExecOpts,
  type ToolExecutionResult,
  type ToolRunnerAccess,
  type ToolRunnerHooks,
  type VisionImageRef,
} from './tools/types.js';
import * as voiceMemo from './tools/voice-memo.js';
import * as autoReview from './tools/auto-review.js';
import { ToolLookupCache } from './tools/tool-lookup.js';
import { executeBoxGuiAction as runBoxGuiAction } from './tools/box-gui.js';
import { execMemoryPlanTool } from './tools/exec-memory-plan.js';
import { execAgentsNotesRoutinesTool } from './tools/exec-agents-notes-routines.js';
import { execWebMediaCommsTool } from './tools/exec-web-media-comms.js';
import { execContentSubagentsTool } from './tools/exec-content-subagents.js';
import { execBoxCuaTool } from './tools/exec-box-cua.js';
import { execPdfBrowserPluginsTool } from './tools/exec-pdf-browser-plugins.js';
import { execAcpTool } from './tools/exec-acp.js';
import { execDiagnosticsTool } from './tools/exec-diagnostics.js';

export {
  ALWAYS_ALLOW_TTL_MS,
  APPROVAL_CARD_TTL_MS,
  MAX_AGENT_INSTRUCTIONS_LENGTH,
  computeAutomationApprovalExpiresAtMs,
  detectAnomalousInstructions,
  isRedundantExternalVisionTool,
  isBoxPolicyKernelTool,
  isReadOnlyBoxCommand,
  validateWorkspaceDirArg,
  normalizeWorkspaceDirArg,
  validateInstructionsArg,
  KERNEL_TOOL_SPECS,
  registerBuiltinToolHints,
  CUA_TOOL_PREFIX,
  CUA_KERNEL_TOOL_SPECS,
  DEMO_ONLY_TOOL_NAMES,
  extractCommandBinary,
  buildActionSignature,
  type ApprovalCheck,
  type VisionImageRef,
  type ToolExecutionResult,
  type AgentMessageDispatchFn,
  type SendToUserFn,
  type RunSubagentFn,
  type SpawnBackgroundSubagentFn,
  type ToolRunnerHooks,
};

const TOOL_EXECUTORS = [
  execMemoryPlanTool,
  execAgentsNotesRoutinesTool,
  execWebMediaCommsTool,
  execContentSubagentsTool,
  execBoxCuaTool,
  execPdfBrowserPluginsTool,
  execAcpTool,
  execDiagnosticsTool,
];

export class ToolRunner implements ToolRunnerAccess {
  private hooks: ToolRunnerHooks = {};
  private readonly toolLookup = new ToolLookupCache();
  readonly pendingVoiceSyntheses = new Map<string, { promise: Promise<void>; abort: AbortController }>();
  readonly liveVoiceMemoStreams = new Map<string, { buffer: LiveAudioBuffer; cleanupTimer?: ReturnType<typeof setTimeout> }>();

  constructor(
    readonly db: HostDatabase,
    readonly boxManager: BoxManager,
    readonly connectors?: ConnectorsManager,
    readonly cuaRelay?: CuaRelay,
    readonly agentMessageFn?: AgentMessageDispatchFn,
    hooks?: ToolRunnerHooks,
  ) {
    if (hooks) this.hooks = hooks;
    registerBuiltinToolHints();
  }

  getHooks(): ToolRunnerHooks {
    return this.hooks;
  }

  getLiveVoiceMemoStream(agentId: string, entryId: string): LiveAudioBuffer | null {
    return voiceMemo.getLiveVoiceMemoStream(this, agentId, entryId);
  }

  async waitForVoiceSynthesis(agentId?: string, entryId?: string): Promise<void> {
    return voiceMemo.waitForVoiceSynthesis(this, agentId, entryId);
  }

  abortAllVoiceSyntheses(): void {
    voiceMemo.abortAllVoiceSyntheses(this);
  }

  hasConfiguredTtsEndpoint(): boolean {
    return voiceMemo.hasConfiguredTtsEndpoint(this);
  }

  startVoiceMemoSynthesis(params: {
    convId: string;
    userId: string;
    ownerUserId: string;
    entryId: string;
    spokenText: string;
    requestedVoice?: string;
    speed?: number;
    hasConfiguredTts: boolean;
    fetchImpl?: FetchLike;
  }): Promise<void> {
    return voiceMemo.startVoiceMemoSynthesis(this, params);
  }

  retryVoiceMemoSynthesis(convId: string, entryId: string, userId: string): { ok: boolean; status?: 'ready' | 'synthesizing'; entry?: TolerantTranscriptEntry; error?: string; statusCode?: number } {
    return voiceMemo.retryVoiceMemoSynthesis(this, convId, entryId, userId);
  }

  setHooks(hooks: ToolRunnerHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
    this.toolLookup.invalidate();
  }

  invalidateToolLookup(agentId: string): void {
    this.toolLookup.invalidate(agentId);
  }

  getToolsForAgent(agentId: string, opts?: { conversationAgentId?: string; userId?: string; modelSupportsVision?: boolean; proactiveTurn?: boolean }): ToolSpec[] {
    return this.toolLookup.get(this, agentId, opts);
  }

  isReadOnlyTool(agentId: string, toolName: string, args?: Record<string, unknown>, opts?: { userId?: string }): boolean {
    return autoReview.isReadOnlyTool(this, agentId, toolName, args, opts);
  }

  isTrustedReadOnlyTool(agentId: string, toolName: string, args?: Record<string, unknown>, opts?: { userId?: string }): boolean {
    return autoReview.isTrustedReadOnlyTool(this, agentId, toolName, args, opts);
  }

  isCuaToolName(toolName: string): boolean {
    return isAnyComputerControlToolName(toolName);
  }

  normalizeCuaAction(toolName: string): string {
    return toolName.startsWith(CUA_TOOL_PREFIX) ? toolName.slice(CUA_TOOL_PREFIX.length) : toolName;
  }

  checkAutoReview(agentId: string, userId: string, toolName: string, args: Record<string, unknown>, requestId?: string, conversationAgentId?: string): ApprovalCheck {
    return autoReview.checkAutoReview(this, agentId, userId, toolName, args, requestId, conversationAgentId);
  }

  getMemberAllowAllExclusion(userId: string, toolName: string): string | null {
    return autoReview.getMemberAllowAllExclusion(this, userId, toolName);
  }

  recordAlwaysAllow(agentId: string, entryId: string, approvalType: string, actionSignature: string): void {
    autoReview.recordAlwaysAllow(this, agentId, entryId, approvalType, actionSignature);
  }

  async saveImageAttachment(
    agentId: string,
    userId: string,
    fileName: string,
    buf: Buffer,
    mimeType = 'image/png',
    width = 96,
    height = 96,
    caption?: string,
  ): Promise<NonNullable<ToolExecutionResult['imageAttachment']>> {
    const attDir = path.join(this.db.agentsDir, agentId, 'attachments');
    await fs.promises.mkdir(attDir, { recursive: true });
    const safeName =
      path
        .basename(fileName)
        .replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_')
        .slice(0, 80) || 'image.png';
    const storedName = `${Date.now()}-${uuid().slice(0, 8)}-${safeName}`;
    const absPath = path.join(attDir, storedName);
    await fs.promises.writeFile(absPath, buf);

    this.db.db
      .prepare(
        `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(uuid(), agentId, userId, fileName, absPath, mimeType, buf.length, sha256Hex(buf), Date.now());

    return {
      path: absPath,
      fileName,
      mimeType,
      width,
      height,
      sizeBytes: buf.length,
      ...(caption ? { caption } : {}),
    };
  }

  async ensureBoxClient(agentId: string, userId?: string): Promise<BoxClientLike | null> {
    return this.boxManager.ensureClientForAgent(agentId, userId);
  }

  async withBoxClientRetry<T>(
    agentId: string,
    userId: string | undefined,
    fn: (client: BoxClientLike) => Promise<T>,
  ): Promise<{ missing: true } | { missing: false; value: T }> {
    const client = this.boxManager.currentClientForOperation(
      await this.ensureBoxClient(agentId, userId), agentId, userId,
    );
    if (!client) return { missing: true };
    try {
      const value = client instanceof HostLocalBoxClient
        ? await client.withOperation(() => fn(client))
        : await fn(client);
      return { missing: false, value };
    } catch (err) {
      if (client instanceof BoxdClient && this.boxManager.isTransportError(err)) {
        const recovered = await this.boxManager.recoverAgentBoxClient(agentId, userId);
        if (recovered) {
          return { missing: false, value: await fn(recovered) };
        }
      }
      throw err;
    }
  }

  async executeBoxGuiAction(client: BoxClientLike, args: Record<string, unknown>, convId?: string, userId?: string): Promise<ToolExecutionResult> {
    return runBoxGuiAction(this, client, args, convId, userId);
  }

  async execute(
    agentId: string,
    userId: string,
    toolName: string,
    args: Record<string, unknown>,
    opts?: ToolExecOpts,
  ): Promise<ToolExecutionResult> {
    opts?.signal?.throwIfAborted();
    const timeoutMs = resolveToolTimeoutMs(toolName, opts?.timeoutMs);
    const coop = createCooperativeToolSignal(
      opts?.signal,
      timeoutMs,
      `Tool ${toolName} timed out`,
    );
    try {
      return await raceWithAbort(
        this.executeInner(agentId, userId, toolName, args, {
          ...opts,
          signal: coop.signal,
          timeoutMs,
        }),
        coop.signal,
        `Tool ${toolName}`,
      );
    } catch (err) {
      if (
        opts?.signal?.aborted ||
        err instanceof DeferredInteractionPauseError
      ) {
        throw err;
      }
      const timedOut = coop.timedOut() || (err instanceof Error && err.name === 'TimeoutError');
      if (!timedOut && err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      return {
        output: {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          ...(timedOut ? { timedOut: true } : {}),
        },
        isError: true,
      };
    } finally {
      coop.dispose();
    }
  }

  private async executeInner(
    agentId: string,
    userId: string,
    toolName: string,
    args: Record<string, unknown>,
    opts?: ToolExecOpts,
  ): Promise<ToolExecutionResult> {
    const convId = opts?.conversationAgentId ?? agentId;
    for (const run of TOOL_EXECUTORS) {
      opts?.signal?.throwIfAborted();
      const res = await run(this, agentId, userId, convId, toolName, args, opts);
      if (res !== null) return res;
    }
    return { output: { error: `Unknown tool: ${toolName}` }, isError: true };
  }
}
