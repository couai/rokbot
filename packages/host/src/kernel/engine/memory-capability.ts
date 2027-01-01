import type { PromptRole } from '../prompt/types.js';
import type { AutomationRunContext } from '../scheduler/types.js';

export type MemoryContextKind =
  | 'direct'
  | 'group'
  | 'worker'
  | 'acp'
  | 'automation'
  | 'hidden';

export type MemoryExtractCapability =
  | true
  | false
  | 'config_group'
  | 'config_cron'
  | 'on_visible_reply'
  | 'settled_summary';

export interface MemoryCapability {
  /** Whether `<durable-memory-data>` is injected into the prompt. */
  readonly durable: boolean;
  /** Whether `prefetchForTurn` runs to populate `<external-memory-data>`. */
  readonly prefetch: boolean;
  /** Whether memory mutation tools (`ManageMemory` / `UpdateMemory`) are permitted (`RecallMemory` stays allowed when `durable` is true). */
  readonly toolWrites: boolean;
  /** Whether/how the context feeds durable memory extraction and external sync. */
  readonly extract: MemoryExtractCapability;
}

export const MEMORY_READ_TOOLS: ReadonlySet<string> = new Set(['RecallMemory']);
export const MEMORY_WRITE_TOOLS: ReadonlySet<string> = new Set(['ManageMemory', 'UpdateMemory']);

/**
 * Single source of truth for memory visibility, prefetch, tool write permission,
 * and extraction behavior across all execution contexts (#790).
 */
const MEMORY_CAPABILITY_MATRIX: Readonly<Record<MemoryContextKind, MemoryCapability>> = {
  direct: {
    durable: true,
    prefetch: true,
    toolWrites: true,
    extract: true,
  },
  group: {
    durable: true,
    prefetch: true,
    toolWrites: true,
    extract: 'config_group',
  },
  worker: {
    durable: true,
    prefetch: false,
    toolWrites: false,
    extract: 'settled_summary',
  },
  acp: {
    // ACP is intentionally a stateless external CLI runner without host memory injection or extraction.
    durable: false,
    prefetch: false,
    toolWrites: false,
    extract: false,
  },
  automation: {
    durable: true,
    prefetch: false,
    toolWrites: true,
    extract: 'config_cron',
  },
  hidden: {
    durable: true,
    prefetch: false,
    toolWrites: true,
    extract: 'on_visible_reply',
  },
};

export function memoryCapabilityFor(contextKind: MemoryContextKind): MemoryCapability {
  return MEMORY_CAPABILITY_MATRIX[contextKind];
}

export function isWorkerPromptRole(role?: PromptRole): boolean {
  return role === 'generalPurpose' || role === 'computerUse' || role === 'browserUse';
}

export function resolveTurnMemoryContextKind(params: {
  isGroup?: boolean;
  isHiddenTurn?: boolean;
  role?: PromptRole;
  automationRun?: AutomationRunContext;
  isWorker?: boolean;
  isAcp?: boolean;
  memoryContextKind?: MemoryContextKind;
}): MemoryContextKind {
  if (params.memoryContextKind) return params.memoryContextKind;
  if (params.isAcp) return 'acp';
  if (params.isWorker || isWorkerPromptRole(params.role)) return 'worker';
  if (params.role === 'automation' || Boolean(params.automationRun)) return 'automation';
  if (params.isHiddenTurn) return 'hidden';
  if (params.isGroup) return 'group';
  return 'direct';
}

export function resolvePromptMemoryContextKind(params: {
  role?: PromptRole;
  isGroup?: boolean;
}): MemoryContextKind {
  if (isWorkerPromptRole(params.role)) return 'worker';
  if (params.role === 'automation') return 'automation';
  if (params.isGroup) return 'group';
  return 'direct';
}

export function isMemoryToolAllowedForContext(toolName: string, contextKind: MemoryContextKind): boolean {
  const cap = memoryCapabilityFor(contextKind);
  if (MEMORY_WRITE_TOOLS.has(toolName)) return cap.toolWrites;
  if (MEMORY_READ_TOOLS.has(toolName)) return cap.durable;
  return true;
}

export function canExtractForMemoryContext(
  contextKind: MemoryContextKind,
  opts: {
    extractFromGroupChat: boolean;
    extractFromCron: boolean;
    isGroupChat?: boolean;
    isCronTurn?: boolean;
    hasVisibleReply?: boolean;
  },
): boolean {
  const cap = memoryCapabilityFor(contextKind);
  if (cap.extract === false || cap.extract === 'settled_summary') return false;
  if (opts.isCronTurn && !opts.extractFromCron) return false;
  if (opts.isGroupChat && !opts.extractFromGroupChat) return false;
  if (cap.extract === 'config_cron') return opts.extractFromCron;
  if (cap.extract === 'config_group') return opts.extractFromGroupChat;
  if (cap.extract === 'on_visible_reply') return Boolean(opts.hasVisibleReply);
  return true;
}
