import type { HostDatabase } from '../storage/db.js';
import { badRequest } from '../util/http.js';
import type { McpStore } from './store.js';

const VALID_HANDOFF_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function sanitizeHandoffId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw badRequest('Invalid handoff_id');
  }
  const trimmed = raw.trim();
  if (!trimmed || !VALID_HANDOFF_ID_RE.test(trimmed)) {
    throw badRequest('Invalid handoff_id format');
  }
  return trimmed;
}
import {
  assertMcpAgentAccess,
  listAccessibleMcpAgents,
  type McpPromptDefinition,
  type McpResourceDefinition,
  type McpResourceTemplateDefinition,
} from './types.js';

export interface BuiltinMcpResourceDeps {
  db: HostDatabase;
  store: McpStore;
  hostVersion: string;
  getModulesSummary: () => Array<{ id: string; version: string; toolCount: number }>;
}

export function createBuiltinMcpResources(deps: BuiltinMcpResourceDeps): {
  resources: McpResourceDefinition[];
  resourceTemplates: McpResourceTemplateDefinition[];
  prompts: McpPromptDefinition[];
} {
  const resources: McpResourceDefinition[] = [
    {
      uri: 'rokbot://info',
      name: 'RokBot Server Info',
      description: 'Host version, active MCP modules, and caller scope summary.',
      mimeType: 'application/json',
      requiredScope: 'read',
      read: async (auth) => ({
        uri: 'rokbot://info',
        mimeType: 'application/json',
        text: JSON.stringify(
          {
            hostVersion: deps.hostVersion,
            user: { id: auth.user.id, username: auth.user.username, role: auth.user.role },
            scopes: [...auth.scopes],
            modules: deps.getModulesSummary(),
          },
          null,
          2,
        ),
      }),
    },
    {
      uri: 'rokbot://handoffs/latest',
      name: 'Latest Active Handoff',
      description: 'Newest pending or claimed RokBot handoff ticket.',
      mimeType: 'application/json',
      requiredScope: 'handoff',
      read: async (auth) => {
        const handoff = deps.store.getHandoff(auth.user.id, 'latest');
        if (handoff?.agentId) {
          assertMcpAgentAccess(auth, deps.db, handoff.agentId);
        }
        return {
          uri: 'rokbot://handoffs/latest',
          mimeType: 'application/json',
          text: JSON.stringify({ handoff }, null, 2),
        };
      },
    },
    {
      uri: 'rokbot://bots',
      name: 'Accessible Bots',
      description: 'List of RokBot Bots/conversations accessible to this token.',
      mimeType: 'application/json',
      requiredScope: 'read',
      read: async (auth) => {
        const bots = listAccessibleMcpAgents(auth, deps.db, false).map((ag) => ({
          id: ag.id,
          name: ag.name,
          title: ag.title,
          isRunning: ag.isRunning,
          lastActivityAtMs: ag.lastActivityAtMs,
        }));
        return {
          uri: 'rokbot://bots',
          mimeType: 'application/json',
          text: JSON.stringify({ bots }, null, 2),
        };
      },
    },
    {
      uri: 'rokbot://memory/user',
      name: 'User Memory',
      description: 'Persistent user-scoped memories stored in RokBot.',
      mimeType: 'application/json',
      requiredScope: 'memory',
      read: async (auth) => {
        const memories = deps.db.listMemoryItemsForOwners([{ scope: 'user', ownerId: auth.user.id }], 100);
        return {
          uri: 'rokbot://memory/user',
          mimeType: 'application/json',
          text: JSON.stringify({ memories }, null, 2),
        };
      },
    },
  ];

  const resourceTemplates: McpResourceTemplateDefinition[] = [
    {
      uriTemplate: 'rokbot://handoffs/{handoffId}',
      name: 'Handoff by ID',
      description: 'Full JSON context of a specific RokBot handoff ticket.',
      mimeType: 'application/json',
      requiredScope: 'handoff',
      match: (uri) => {
        const m = /^rokbot:\/\/handoffs\/([^/?#]+)$/.exec(uri);
        return m?.[1] ? { handoffId: decodeURIComponent(m[1]) } : null;
      },
      read: async (uri, params, auth) => {
        const handoffId = sanitizeHandoffId(params.handoffId ?? '');
        const handoff = deps.store.getHandoff(auth.user.id, handoffId);
        if (handoff?.agentId) {
          assertMcpAgentAccess(auth, deps.db, handoff.agentId);
        }
        return {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify({ handoff }, null, 2),
        };
      },
    },
    {
      uriTemplate: 'rokbot://bots/{agentId}/transcript',
      name: 'Bot Transcript Tail',
      description: 'Recent transcript entries for a specific RokBot Bot.',
      mimeType: 'application/json',
      requiredScope: 'read',
      match: (uri) => {
        const m = /^rokbot:\/\/bots\/([^/?#]+)\/transcript$/.exec(uri);
        return m?.[1] ? { agentId: decodeURIComponent(m[1]) } : null;
      },
      read: async (uri, params, auth) => {
        const agent = assertMcpAgentAccess(auth, deps.db, params.agentId ?? '');
        const tail = deps.db.getTranscriptTail(agent.id, undefined, 40);
        return {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify({ agentId: agent.id, agentName: agent.name, entries: tail.entries }, null, 2),
        };
      },
    },
  ];

  const prompts: McpPromptDefinition[] = [
    {
      name: 'pickup_handoff',
      description: 'Load a RokBot handoff ticket with full conversation context and continue executing the task.',
      requiredScope: 'handoff',
      arguments: [{ name: 'handoff_id', description: 'Handoff ID (defaults to latest).', required: false }],
      get: async (args, auth) => {
        const id = args.handoff_id !== undefined && String(args.handoff_id).trim() !== ''
          ? sanitizeHandoffId(args.handoff_id)
          : 'latest';
        const handoff = deps.store.getHandoff(auth.user.id, id);
        if (handoff?.agentId) {
          assertMcpAgentAccess(auth, deps.db, handoff.agentId);
        }
        return {
          description: handoff ? `Continue RokBot handoff ${handoff.id}` : 'Pick up latest RokBot handoff',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: handoff
                  ? `Please pick up RokBot handoff "${handoff.id}" (call rokbot_handoff_get if needed) and complete the task. Call rokbot_handoff_complete when finished.\n\n${handoff.prompt}`
                  : `Call rokbot_handoff_get(handoffId: "latest") to load the latest handoff from RokBot, execute it, and report back with rokbot_handoff_complete.`,
              },
            },
          ],
        };
      },
    },
    {
      name: 'continue_chat',
      description: 'Continue work based on recent messages from a RokBot Bot conversation.',
      requiredScope: 'read',
      arguments: [
        { name: 'agent_id', description: 'Target RokBot agent ID.', required: true },
        { name: 'limit', description: 'Number of recent messages to load.', required: false },
      ],
      get: async (args, auth) => {
        if (args.agent_id?.trim()) {
          assertMcpAgentAccess(auth, deps.db, args.agent_id.trim());
        }
        return {
          description: `Load recent context from RokBot bot ${args.agent_id || ''}`,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Call rokbot_chat_read(agentId: "${args.agent_id ?? ''}", limit: ${Number(args.limit) || 20}) and rokbot_attachments_list(agentId: "${args.agent_id ?? ''}") to understand the full context before proceeding.`,
              },
            },
          ],
        };
      },
    },
    {
      name: 'report_back',
      description: 'Summarize your completed work and send it back to a RokBot conversation.',
      requiredScope: 'write',
      arguments: [
        { name: 'agent_id', description: 'Target RokBot agent ID.', required: true },
        { name: 'handoff_id', description: 'Optional handoff ID to complete.', required: false },
      ],
      get: async (args, auth) => {
        if (args.agent_id?.trim()) {
          assertMcpAgentAccess(auth, deps.db, args.agent_id.trim());
        }
        const safeHandoffId =
          args.handoff_id !== undefined && String(args.handoff_id).trim() !== ''
            ? sanitizeHandoffId(args.handoff_id)
            : '';
        return {
          description: 'Report progress back to RokBot',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: safeHandoffId
                  ? `Call rokbot_handoff_complete(handoffId: "${safeHandoffId}", summary: "...", details: "...", artifacts: [...]) to report your final results back to RokBot.`
                  : `Call rokbot_chat_post(agentId: "${args.agent_id ?? ''}", title: "Progress Report", content: "...", mode: "note") and rokbot_notify if user attention is needed.`,
              },
            },
          ],
        };
      },
    },
  ];

  return { resources, resourceTemplates, prompts };
}
