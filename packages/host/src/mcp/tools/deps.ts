import type { EventBus } from '../../events/bus.js';
import type { AgentKernel } from '../../kernel/kernel.js';
import type { PushDispatcher } from '../../notifications/push.js';
import type { AttachmentService } from '../../server/attachments.js';
import type { HostDatabase } from '../../storage/db.js';
import type { McpStore } from '../store.js';

export interface BuiltinMcpToolDeps {
  db: HostDatabase;
  bus: EventBus;
  kernel: AgentKernel;
  attachments: AttachmentService;
  store: McpStore;
  push?: PushDispatcher;
  hostVersion: string;
  getModulesSummary: () => Array<{ id: string; version: string; toolCount: number }>;
  getConnectedMachines?: () => Array<{
    kind: 'agy-remote' | 'coding-workbench';
    machineId: string;
    label: string;
    hubOnline: boolean;
    platform?: string;
  }>;
}
