// Local tool: CreateGroupChat.
//
// A Bot could already list, read, post to and leave group chats (ListGroupBots, ReadGroupChat,
// PostToGroupChat, RemoveGroupBot) but not start one, so "put alpha and beta in a room with me"
// had no tool. Groups are created by the same local `createGroup` the clients' "+ 创建群聊"
// sends (local-groups.mjs), so a Bot-made room is an ordinary local group: listed in the sidebar,
// persisted across restarts, one member turn per member.
//
// Boundary: the caller is always a member; every requested member must be a Bot this caller can
// reach (the bridge's owner isolation, see createLocalGroupChatPorts). An unreachable id is
// reported as "not found" so the tool cannot be used to probe for other users' Bots, and a room
// named like one of the caller's existing groups is refused instead of made twice.
import { makeLocalHarnessTool } from './local-state-tools.mjs';

export const LOCAL_GROUP_TOOL_NAMES = ['CreateGroupChat'];

// Same limits the clients enforce in mac/clients/desktop/main.mjs and group-create.cjs.
export const MAX_GROUP_NAME_LENGTH = 72;
export const MAX_GROUP_MEMBER_BOTS = 6;

function normalizeGroupName(raw) {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.trim().replace(/\s+/g, ' ');
  return collapsed.length <= MAX_GROUP_NAME_LENGTH ? collapsed : collapsed.slice(0, MAX_GROUP_NAME_LENGTH).trim();
}

/** Read `name` and `memberBotIds` from tool args; `memberBotIds` also accepts a "a, b" string. */
export function parseCreateGroupArgs(args = {}) {
  const name = normalizeGroupName(args.name);
  if (!name) throw new Error('A group name is required.');
  const raw = Array.isArray(args.memberBotIds)
    ? args.memberBotIds
    : (typeof args.memberBotIds === 'string' ? args.memberBotIds.split(',') : []);
  const memberBotIds = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('memberBotIds must be a list of Bot ids.');
    const id = item.trim();
    if (!id) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    memberBotIds.push(id);
  }
  return { name, memberBotIds };
}

// The kernel answers `{ agent: { id, name }, transcript }`; a client may answer `{ id }`.
function replyId(reply) {
  const nested = reply?.agent && typeof reply.agent === 'object' ? reply.agent.id : reply?.agent;
  const raw = typeof nested === 'string' && nested.trim() ? nested : reply?.id;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
}

/**
 * `createGroup(args)` is the local gateway call (the one withLocalGroups restores).
 * `canReach(id)` is the bridge's owner isolation; `listAgents()` is the local roster.
 */
export function createLocalGroupTools({ library, agentId, tm, canReach = () => true, createGroup }) {
  if (typeof createGroup !== 'function') throw new Error('CreateGroupChat needs the local createGroup.');
  const listAgents = () => tm?.roster?.listAgentsSync?.() ?? [];

  const createGroupChat = makeLocalHarnessTool(library, {
    name: 'CreateGroupChat',
    description:
      'Create a group chat and put Bots in it. You are always a member; name only the other Bots ' +
      '(by id from ListGroupBots or your agent directory). Then post with PostToGroupChat and read ' +
      'with ReadGroupChat. Use it when the user asks for a room where several of their Bots work together.',
    schema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: `Group name (1-${MAX_GROUP_NAME_LENGTH} characters). Must differ from the caller's existing groups.`,
        },
        memberBotIds: {
          type: 'array',
          items: { type: 'string' },
          description: `Ids of the other Bots to add (1-${MAX_GROUP_MEMBER_BOTS}; you are added automatically).`,
        },
      },
      required: ['name', 'memberBotIds'],
      additionalProperties: false,
    },
    run: async (args) => {
      const { name, memberBotIds } = parseCreateGroupArgs(args);
      // One roster entry per id (the first), so a Bot is never mistaken for the group it is named in.
      const agents = listAgents().filter((a) => a && typeof a.id === 'string');
      const byId = new Map();
      for (const agent of agents) if (!byId.has(agent.id)) byId.set(agent.id, agent);

      const own = byId.get(agentId);
      if (!own) throw new Error('This Bot is not in the host roster, so it cannot start a group chat.');

      const groupNamed = agents.find((a) => a.isGroup && canReach(a.id) && a.name === name);
      if (groupNamed) {
        throw new Error(`A group named "${name}" already exists (${groupNamed.id}). Post to it instead of making another.`);
      }

      const others = memberBotIds.filter((id) => id !== agentId);
      if (others.length === 0) {
        throw new Error('Name at least one other Bot in memberBotIds; a group needs another Bot besides you.');
      }
      if (others.length > MAX_GROUP_MEMBER_BOTS) {
        throw new Error(`A group can hold at most ${MAX_GROUP_MEMBER_BOTS} Bots; ${others.length} were given.`);
      }
      const missing = [];
      const groups = [];
      for (const id of others) {
        const agent = byId.get(id);
        // Another user's Bot is "not found" here, exactly like an id that does not exist.
        if (!agent || !canReach(id)) { missing.push(id); continue; }
        if (agent.isGroup) { groups.push(id); continue; }
      }
      if (missing.length > 0) {
        throw new Error(`Unknown Bot id(s): ${missing.join(', ')}. Use ListGroupBots or SendToAgent to find a Bot you can reach.`);
      }
      if (groups.length > 0) {
        throw new Error(`Not a Bot (group chats cannot nest): ${groups.join(', ')}.`);
      }

      const memberIds = [agentId, ...others];
      const reply = await createGroup({ name, description: '', memberAgentIds: memberIds, namedBy: 'app' });
      const groupId = replyId(reply);
      if (!groupId) throw new Error('The Host answered the createGroup call without a group id.');
      const memberNames = memberIds.map((id) => (byId.get(id)?.name ?? id));
      return [
        `Created group "${name}" (${groupId}).`,
        `Members (${memberIds.length}): ${memberNames.join(', ')}`,
        'Post with PostToGroupChat { groupBotId: "' + groupId + '", text }.',
      ].join('\n');
    },
  });

  return { tools: [createGroupChat] };
}
