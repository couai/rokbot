import type { countUsers } from '../repos/users-devices-quotas.js';
import type { getAgentRecord } from '../repos/agents-trays.js';
import type { nextSeq } from '../repos/transcript.js';
import type { getHostSettings } from '../repos/settings-locale.js';
import type { listAgentTasks } from '../repos/tasks-habits-library.js';
import type { recordUsage } from '../repos/usage-inbox.js';
import type { upsertSubagentSession } from '../repos/orchestration.js';
import type { getMemoryItemById } from '../repos/memory-v3.js';

// Each repository declares its own store contract on the first argument.
// Check the receiver of the method groups and the assembled class against
// those same contracts without importing HostDatabase back into a group.
export type RepositoryContext =
  Parameters<typeof countUsers>[0] &
  Parameters<typeof getAgentRecord>[0] &
  Parameters<typeof nextSeq>[0] &
  Parameters<typeof getHostSettings>[0] &
  Parameters<typeof listAgentTasks>[0] &
  Parameters<typeof recordUsage>[0] &
  Parameters<typeof upsertSubagentSession>[0] &
  Parameters<typeof getMemoryItemById>[0];
