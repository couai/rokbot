import type { McpModule } from './types.js';
import type { BuiltinMcpToolDeps } from './tools/deps.js';
import { createHandoffModule } from './tools/handoff.js';
import { createConversationsModule } from './tools/conversations.js';
import { createMemoryModule } from './tools/memory.js';
import { createLibraryModule } from './tools/library.js';
import { createHitlModule } from './tools/hitl.js';
import { createTasksAndSystemModule } from './tools/tasks-and-system.js';

export type { BuiltinMcpToolDeps };

export function createBuiltinMcpModules(deps: BuiltinMcpToolDeps): McpModule[] {
  return [
    createHandoffModule(deps),
    createConversationsModule(deps),
    createMemoryModule(deps),
    createLibraryModule(deps),
    createHitlModule(deps),
    createTasksAndSystemModule(deps),
  ];
}
