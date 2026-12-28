import path from 'node:path';
import type { ToolSpec } from '../providers/types.js';

export const EXTENDED_KERNEL_TOOL_SPECS: ToolSpec[] = [
  {
    name: 'ListPlugins',
    description: 'List installed RokBot plugins (and optionally browse marketplace plugins).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional search query for marketplace lookup.' },
        includeMarketplace: { type: 'boolean', description: 'Include available marketplace plugins (default false).' },
      },
    },
  },
  {
    name: 'ManagePlugin',
    description:
      'Enable, disable, reload, install, or uninstall a RokBot plugin (admin role required). Optionally updates plugin config.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['enable', 'disable', 'reload', 'install', 'uninstall'] },
        pluginId: { type: 'string', description: 'Target plugin ID (e.g. "agy-remote").' },
        config: { type: 'object', description: 'Optional plugin config patch to apply.' },
      },
      required: ['action', 'pluginId'],
    },
  },
  {
    name: 'notes_list',
    description: 'Legacy alias of ListNotes: list saved Library documents/notes for the current bot.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'notes_save',
    description: 'Legacy alias of WriteNote: create or update a persistent Library document/note for the current bot.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        format: { type: 'string' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'doc_extract_text',
    description: 'Extract readable UTF-8 text from .docx, .xlsx, .pptx, .pdf, or text attachments in agent storage.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, maxChars: { type: 'number' } },
      required: ['path'],
    },
  },
  {
    name: 'search_transcripts',
    description: 'Full-text FTS5 search over accessible bot conversation transcripts.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        agentId: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['query'],
    },
  },
  {
    name: 'spawn_subagent',
    description: 'Launch an asynchronous subagent background task and track its taskId.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        description: { type: 'string' },
        subagentType: { type: 'string', enum: ['generalPurpose', 'computerUse', 'browserUse', 'automation'] },
        fork: {
          type: 'boolean',
          description:
            'Reuse parent prefix, prompt, route and schemas.',
        },
        worktree: {
          type: 'boolean',
          description:
            'Isolate in a git worktree.',
        },
        bubbleApprovals: {
          type: 'boolean',
          description:
            'Route approvals to parent instead of failing (default true).',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'message_subagent',
    description:
      'Steer a running subagent or resume a completed session.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
        message: { type: 'string' },
        awaitResult: { type: 'boolean', description: 'Wait for completion.' },
        timeoutMs: { type: 'number' },
        bubbleApprovals: {
          type: 'boolean',
          description: 'Route approvals to parent.',
        },
      },
      required: ['subagentId', 'message'],
    },
  },
  {
    name: 'TeamTasks',
    description:
      'Shared multi-agent task board for coordinating work between the parent agent and subagents (create, list, claim with CAS, complete, block). ONLY use for complex multi-agent engineering/research collaborations when explicitly requested or warranted. NEVER use for casual chat, simple questions, or quick single-turn edits.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'claim', 'complete', 'block'] },
        taskId: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        dependsOn: { type: 'array', items: { type: 'string' } },
        result: { type: 'string' },
        ownerId: { type: 'string' },
        expectedVersion: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'ReadSpilledOutput',
    description:
      'Read lines or search spilled tool output (32 KiB page).',
    parameters: {
      type: 'object',
      properties: {
        spillId: { type: 'string' },
        offset: { type: 'number', description: 'First line, default 1.' },
        limit: { type: 'number', description: 'Lines/matches, default 200, max 500.' },
        grep: { type: 'string', description: 'Regex or substring.' },
        caseInsensitive: { type: 'boolean' },
      },
      required: ['spillId'],
    },
  },
  {
    name: 'ToolSearch',
    description:
      'Find and activate built-in, MCP or plugin schemas by query or exact names.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        names: { type: 'array', items: { type: 'string' } },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'ManagePlan',
    description:
      'Manage first-class Plan Mode (enter read-only exploration, update plan text, submit for review, approve, reject, exit, or inspect status). ONLY use when the user explicitly asks to plan first or for complex multi-file architectural changes. NEVER use for casual chat, simple questions, or quick single-turn edits.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['enter', 'update', 'submit', 'approve', 'reject', 'exit', 'status'] },
        title: { type: 'string' },
        content: { type: 'string' },
        feedback: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'ManageGoal',
    description:
      'Manage a durable long-horizon completion goal for this conversation (supports same-session autonomous rounds or Ralph fresh-worker iteration with CAS versioning and circuit breakers). ONLY use for long-running/overnight tasks or when the user explicitly requests autonomous goal tracking. NEVER use for casual chat, simple questions, or quick single-turn edits.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'pause', 'resume', 'complete', 'block', 'clear', 'status'] },
        objective: { type: 'string' },
        acceptanceCriteria: { type: 'string' },
        mode: { type: 'string', enum: ['same_session', 'ralph_fresh'] },
        maxRounds: { type: 'number' },
        maxTokenBudget: { type: 'number' },
        reason: { type: 'string' },
        expectedVersion: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'RunRalphLoop',
    description:
      'Run a foreground sequence of fresh-context worker rounds toward one immutable objective, passing only the previous handoff and structured workspace state. ONLY use for complex multi-round engineering/research objectives when explicitly requested. NEVER use for casual chat or simple single-turn tasks.',
    parameters: {
      type: 'object',
      properties: {
        objective: { type: 'string' },
        acceptanceCriteria: { type: 'string' },
        maxRounds: { type: 'number' },
        maxTokenBudget: { type: 'number' },
      },
      required: ['objective'],
    },
  },
  {
    name: 'ListBackgroundJobs',
    description: 'List managed background shell jobs started in this conversation.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'ReadBackgroundJob',
    description: 'Read buffered output (tail, line slice, or grep) of a managed background shell job.',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        tailLines: { type: 'number' },
        offset: { type: 'number' },
        limit: { type: 'number' },
        grep: { type: 'string' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'StopBackgroundJob',
    description: 'Terminate a running managed background shell job.',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'RunWorkflow',
    description:
      'Run a declarative multi-agent DAG workflow (subagent, parallel fan-out with {{item}}, reduce with {{steps.<id>}}). ONLY use for complex multi-step fan-out/reduce workflows when explicitly requested. NEVER use for casual chat or single-turn questions.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        failFast: { type: 'boolean' },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              kind: { type: 'string', enum: ['subagent', 'parallel', 'reduce'] },
              prompt: { type: 'string' },
              items: { type: 'array', items: { type: 'string' } },
              subagentType: { type: 'string' },
              maxSteps: { type: 'number' },
              dependsOn: { type: 'array', items: { type: 'string' } },
              maxConcurrency: { type: 'number' },
            },
            required: ['id', 'kind', 'prompt'],
          },
        },
      },
      required: ['steps'],
    },
  },
  {
    name: 'McpListResources',
    description: 'List MCP resources exposed by an enabled connector.',
    parameters: {
      type: 'object',
      properties: {
        connectorId: { type: 'string' },
      },
      required: ['connectorId'],
    },
  },
  {
    name: 'McpReadResource',
    description: 'Read a specific MCP resource URI from an enabled connector.',
    parameters: {
      type: 'object',
      properties: {
        connectorId: { type: 'string' },
        uri: { type: 'string' },
      },
      required: ['connectorId', 'uri'],
    },
  },
  {
    name: 'McpListPrompts',
    description: 'List reusable MCP prompt templates exposed by an enabled connector.',
    parameters: {
      type: 'object',
      properties: {
        connectorId: { type: 'string' },
      },
      required: ['connectorId'],
    },
  },
  {
    name: 'wake_parent',
    description: 'Deliver a completion summary or blocker update back to a parent conversation.',
    parameters: {
      type: 'object',
      properties: {
        parentAgentId: { type: 'string' },
        summary: { type: 'string' },
      },
      required: ['parentAgentId', 'summary'],
    },
  },
  {
    name: 'group_broadcast_note',
    description: 'Append a coordination note to group workspace memory or trigger follow-up group context.',
    parameters: {
      type: 'object',
      properties: { note: { type: 'string' } },
      required: ['note'],
    },
  },
  {
    name: 'proactive_schedule_hint',
    description: 'Update proactive outreach promptHint or schedule note for this bot.',
    parameters: {
      type: 'object',
      properties: {
        promptHint: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      required: ['promptHint'],
    },
  },
  {
    name: 'await_shell',
    description: 'Execute or wait for completion of a shell command with extended polling budget.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
      required: ['command'],
    },
  },
  {
    name: 'await_subagent',
    description: 'Wait for a background subagent to settle and return its final outcome.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
      required: ['subagentId'],
    },
  },
  {
    name: 'steer_subagent',
    description: 'Queue a steering instruction to be delivered to a running background subagent on its next step.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['subagentId', 'message'],
    },
  },
  {
    name: 'stop_subagent',
    description: 'Abort a running background subagent.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['subagentId'],
    },
  },
  {
    name: 'list_subagents',
    description: 'List active and recent subagents spawned by this bot.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'DispatchWorkerTask',
    description:
      'Delegate code, desktop, browser, connector or research work. Independent tasks can run in parallel. Frontdesk: reply briefly in the same step and stop. Completion wakes you.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        subagentType: { type: 'string', enum: ['generalPurpose', 'computerUse', 'browserUse', 'automation'] },
        fork: { type: 'boolean', description: 'Inherit parent prefix for cache reuse.' },
        worktree: { type: 'boolean', description: 'Isolated git worktree, bypasses workspace lock.' },
        background: { type: 'boolean', description: 'Default true, required in Frontdesk.' },
        reuseSticky: { type: 'boolean', description: 'Resume recent worker if available.' },
        maxSteps: { type: 'number' },
        bubbleApprovals: {
          type: 'boolean',
          description: 'Show approval card instead of failing (default true in background).',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'CheckWorkerStatus',
    description: 'Check live status, active activity, elapsed time, and recent steps of running or recent worker tasks.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string', description: 'Optional specific worker/subagent ID.' },
      },
    },
  },
  {
    name: 'MessageWorker',
    description:
      'Asynchronously steer a running worker or resume the latest sticky worker for this conversation with NEW follow-up instructions. NEVER call this right after DispatchWorkerTask to wait on it or say "继续" — workers wake the parent automatically when done.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string', description: 'Optional worker ID; defaults to the latest sticky worker.' },
        message: { type: 'string', description: 'Follow-up instruction for the worker.' },
        awaitResult: { type: 'boolean', description: 'Ignored in Dual-Brain Frontdesk mode (always asynchronous).' },
        timeoutMs: { type: 'number' },
        bubbleApprovals: {
          type: 'boolean',
          description: 'When true, interactive approval requests raise a card in the conversation instead of failing the tool.',
        },
      },
      required: ['message'],
    },
  },
  {
    name: 'CancelWorker',
    description: 'Cancel a running worker (or the active worker for this conversation when subagentId is omitted).',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
        reason: { type: 'string' },
      },
    },
  },
  // Bot team management tools (local-state-tools.mjs parity)
  {
    name: 'ListAgents',
    description: 'List all bots and group chats accessible to the current user (id, name, title, description, isGroup, memberIds).',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'CreateAgent',
    description:
      'Create a new teammate bot in RokBot for the user. Use this directly whenever the user asks to create a new bot/assistant in their workspace.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Display name of the new bot.' },
        title: { type: 'string', description: 'Optional short role/title.' },
        description: { type: 'string', description: 'Optional task description or persona summary.' },
        instructions: { type: 'string', description: 'Optional persistent system instructions for the bot.' },
        avatarShape: { type: 'string', description: 'Optional avatar shape (blob, cloud, hex, heart, star, tile).' },
        avatarColor: { type: 'string', description: 'Optional hex color for the avatar.' },
        avatarStyle: { type: 'string', description: 'Optional avatar style.' },
        kickstart: { type: 'boolean', description: 'Whether to start the new bot onboarding welcome turn automatically.' },
        workspaceDir: {
          type: 'string',
          description: 'Optional absolute working directory for the new bot (admin-owned bots only; must be inside the host workspace or allowed extra roots). Pass null/empty to leave it unset.',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'UpdateAgent',
    description: 'Update another accessible bot profile (name, title, description, instructions, avatar shape/color/style, voice).',
    parameters: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Target bot ID (from ListAgents).' },
        name: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        instructions: { type: 'string' },
        avatarShape: { type: 'string' },
        avatarColor: { type: 'string' },
        avatarStyle: { type: 'string' },
        voiceId: { type: 'string', description: 'Default TTS voice ID or reference ID for this bot.' },
        voiceSpeed: { type: 'number', description: 'Default TTS speech speed (0.5 to 2.0).' },
        voiceLanguage: { type: 'string', description: 'Default voice language code (e.g. "zh-CN", "en-US").' },
        workspaceDir: {
          type: 'string',
          description: 'Optional absolute working directory for the target bot (admin-owned bots only); pass null or an empty string to clear the override.',
        },
      },
      required: ['agentId'],
    },
  },
  {
    name: 'DeleteAgent',
    description: 'Delete a non-primary bot owned by the current user. Refuses deleting the primary "main" bot.',
    parameters: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Target bot ID to delete.' },
      },
      required: ['agentId'],
    },
  },
  // Bot self-management tools
  {
    name: 'UpdateProfile',
    description: 'Update this bot own profile (name, title, description, instructions, avatar shape/color/style, voice, notification/sidebar settings).',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        instructions: { type: 'string' },
        avatarShape: { type: 'string' },
        avatarColor: { type: 'string' },
        avatarStyle: { type: 'string' },
        voiceId: { type: 'string', description: 'Default TTS voice ID or reference ID for this bot.' },
        voiceSpeed: { type: 'number', description: 'Default TTS speech speed (0.5 to 2.0).' },
        voiceLanguage: { type: 'string', description: 'Default voice language code (e.g. "zh-CN", "en-US").' },
        notifyOnUpdatesEnabled: { type: 'boolean' },
        isHiddenFromSidebar: { type: 'boolean' },
      },
    },
  },
  {
    name: 'UpdateAvatar',
    description: 'Set this bot avatar image from a PNG, JPEG, or WebP file on the box (/workspace or /home/box) or agent attachment storage.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the image file.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'UpdateSkill',
    description: 'Create or update a reusable skill saved directly on this bot.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing skill ID to update; omit to create a new skill.' },
        name: { type: 'string', description: 'Short skill name.' },
        description: { type: 'string', description: 'Brief one-line summary shown in the skill catalog.' },
        content: { type: 'string', description: 'Full markdown instructions for the skill.' },
        body: { type: 'string', description: 'Alias for content.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'DeleteSkill',
    description: 'Delete a skill belonging to this bot by its ID.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Skill ID to delete.' },
      },
      required: ['id'],
    },
  },
  // Group chat orchestration tools (local-group-tools.mjs parity)
  {
    name: 'CreateGroupChat',
    description: 'Create a group chat room with 1 to 6 accessible teammate bots.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Group chat name.' },
        description: { type: 'string', description: 'Optional room purpose/topic.' },
        memberAgentIds: {
          type: 'array',
          items: { type: 'string' },
          description: '1 to 6 non-group bot IDs from ListAgents.',
        },
      },
      required: ['name', 'memberAgentIds'],
    },
  },
  {
    name: 'ListGroupBots',
    description: 'List all group chats accessible to the current user along with their member bots.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'ReadGroupChat',
    description: 'Read recent messages from a group chat room.',
    parameters: {
      type: 'object',
      properties: {
        groupId: { type: 'string' },
        limit: { type: 'number', description: 'Default 20, max 50.' },
      },
      required: ['groupId'],
    },
  },
  {
    name: 'PostToGroupChat',
    description: 'Post a message into a group chat room as this bot.',
    parameters: {
      type: 'object',
      properties: {
        groupId: { type: 'string' },
        message: { type: 'string' },
        replyTo: { type: 'string', description: 'Group entry ID to quote.' },
        triggerReplies: { type: 'boolean', description: 'Wake group members.' },
      },
      required: ['groupId', 'message'],
    },
  },
  {
    name: 'ManageGroupMembers',
    description: 'Add, remove, or replace members of an accessible group chat (1 to 6 non-group bots).',
    parameters: {
      type: 'object',
      properties: {
        groupId: { type: 'string' },
        action: { type: 'string', enum: ['add', 'remove', 'set'] },
        memberAgentIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['groupId', 'action', 'memberAgentIds'],
    },
  },
  // Notes, routines & host system tools (local-notes/routine/system-tools.mjs parity)
  {
    name: 'ListNotes',
    description: 'List saved notes/documents for this conversation with previews and timestamps.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'ReadNote',
    description: 'Read the full content of a saved note by docId or title.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string' },
        title: { type: 'string' },
      },
    },
  },
  {
    name: 'WriteNote',
    description: 'Create or update a persistent note/document in this conversation library.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        format: { type: 'string' },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'SearchNotes',
    description: 'Search saved notes by keyword across titles and content.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['query'],
    },
  },
  {
    name: 'DeleteNote',
    description: 'Delete a saved note belonging to this conversation by docId.',
    parameters: {
      type: 'object',
      properties: {
        docId: { type: 'string' },
      },
      required: ['docId'],
    },
  },
  {
    name: 'DeleteRoutine',
    description: 'Delete a scheduled routine/automation on this bot by ID.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    name: 'SetRoutineEnabled',
    description: 'Pause or resume a scheduled routine/automation on this bot.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      required: ['id', 'enabled'],
    },
  },
  {
    name: 'InspectRoutineSchedule',
    description: 'Inspect schedule, enabled state, next run time, and last run status for routines on this bot.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional single routine ID to inspect.' },
      },
    },
  },
  {
    name: 'HostSystemInfo',
    description: 'Return read-only, non-secret runtime metadata about this RokBot Host (platform, arch, uptime, box mode, timezone, active model).',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  // Precision code/file tools on the cloud computer (box)
  {
    name: 'box_edit_file',
    description:
      'Replace exact UTF-8 text on the box. Prefer over box_write_file for edits.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path.' },
        oldString: { type: 'string' },
        newString: { type: 'string' },
        replaceAll: { type: 'boolean', description: 'Allow multiple matches and replace all.' },
        expectedSha256: { type: 'string', description: 'Guard against stale file content.' },
        force: { type: 'boolean', description: 'Skip stale-observation / read-before-edit guard.' },
      },
      required: ['path', 'oldString', 'newString'],
    },
  },
  {
    name: 'box_apply_patch',
    description:
      'Apply exact edits or create files atomically. Roll back on failure.',
    parameters: {
      type: 'object',
      properties: {
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              oldString: { type: 'string' },
              newString: { type: 'string' },
              replaceAll: { type: 'boolean' },
              createIfMissing: { type: 'boolean' },
              expectedSha256: { type: 'string' },
              force: { type: 'boolean' },
            },
            required: ['path', 'newString'],
          },
        },
      },
      required: ['edits'],
    },
  },
  {
    name: 'ListTurnFileChanges',
    description: 'List file snapshots recorded for recent mutating turns in this conversation.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'RollbackTurnFiles',
    description: 'Rollback file changes recorded for specific turn requestId(s) using saved pre-write snapshots.',
    parameters: {
      type: 'object',
      properties: {
        requestIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['requestIds'],
    },
  },
  {
    name: 'box_glob',
    description: 'Find files matching a glob pattern under a directory on the box (e.g. "**/*.ts").',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Relative to path.' },
        path: { type: 'string', description: 'Default /workspace.' },
        maxResults: { type: 'number', description: 'Default 100, max 500.' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'box_grep',
    description: 'Search file contents on the box using an extended regular expression.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string', description: 'File or directory, default /workspace.' },
        glob: { type: 'string', description: 'Filename filter.' },
        caseInsensitive: { type: 'boolean' },
        maxResults: { type: 'number', description: 'Lines, default 100, max 300.' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'box_browser_navigate',
    description:
      'Open a URL (http/https/about:blank) or navigate history in the cloud computer Chromium browser via CDP and return title, URL, and text preview.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target URL for action="goto".' },
        action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'], description: 'Navigation action (default "goto").' },
        waitMs: { type: 'number', description: 'Extra settle wait in ms after load (default 600).' },
      },
    },
  },
  {
    name: 'box_browser_snapshot',
    description:
      'Capture the current cloud computer browser DOM text and numbered interactive element refs (`e1`, `e2`, ...) for reliable clicking and typing.',
    parameters: {
      type: 'object',
      properties: {
        maxTextChars: { type: 'number', description: 'Max visible body text chars (default 6000).' },
        maxElements: { type: 'number', description: 'Max interactive element refs (default 60).' },
      },
    },
  },
  {
    name: 'box_browser_act',
    description:
      'Interact with the cloud computer browser page: click, type, press a key, select an option, scroll, wait, upload files, or capture a full/element PNG screenshot. Prefer `ref` from `box_browser_snapshot`.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'type', 'press', 'select', 'scroll', 'wait', 'upload', 'screenshot'] },
        ref: { type: 'string', description: 'Element ref from box_browser_snapshot (e.g. "e3").' },
        selector: { type: 'string', description: 'Optional CSS selector fallback.' },
        text: { type: 'string', description: 'Text to enter for action="type".' },
        key: { type: 'string', description: 'Key name for action="press" (e.g. "Enter", "Tab", "Escape").' },
        value: { type: 'string', description: 'Option value for action="select".' },
        clear: { type: 'boolean', description: 'Clear existing value before typing (default true).' },
        deltaY: { type: 'number', description: 'Vertical scroll pixels for action="scroll" (default 600).' },
        waitMs: { type: 'number', description: 'Wait duration in ms.' },
        files: { type: 'array', items: { type: 'string' }, description: 'File paths under /workspace or /home/box for action="upload".' },
        savePath: { type: 'string', description: 'Optional PNG output path under /workspace for action="screenshot".' },
      },
      required: ['action'],
    },
  },
  {
    name: 'box_browser_eval',
    description:
      'Evaluate a JavaScript expression inside the active cloud computer browser page and return its JSON value (capped at 16 KB).',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JavaScript expression to evaluate in page context.' },
      },
      required: ['expression'],
    },
  },
  {
    name: 'box_browser_tabs',
    description:
      'Manage multiple browser tabs in the cloud computer Chromium instance: list, open a new tab, switch active tab, or close a tab.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'switch', 'close'] },
        url: { type: 'string', description: 'Target URL for action="new" (defaults to about:blank).' },
        targetId: { type: 'string', description: 'Tab targetId for action="switch" or "close".' },
      },
      required: ['action'],
    },
  },
  {
    name: 'box_browser_console',
    description:
      'Capture browser console logs/warnings, uncaught JS exceptions, failed network requests, and HTTP >= 400 responses from the active tab.',
    parameters: {
      type: 'object',
      properties: {
        durationMs: { type: 'number', description: 'Observation duration in ms (100..8000, default 800).' },
        reload: { type: 'boolean', description: 'Reload page before capturing logs/network (default false).' },
      },
    },
  },
  {
    name: 'render_pdf',
    description:
      'Create a vector PDF from Markdown, Canvas or VMPrint JSON. Supports CJK without Box. Sends to chat by default.',
    parameters: {
      type: 'object',
      properties: {
        markdown: { type: 'string' },
        documentJson: { type: 'object', description: 'VMPrint DocumentInput for columns, pageTemplates or TOC.' },
        canvasId: { type: 'string' },
        title: { type: 'string' },
        fileName: { type: 'string' },
        preset: { type: 'string', enum: ['report', 'academic', 'clean'], description: 'Default report.' },
        pageSize: { type: 'string', enum: ['A4', 'LETTER', 'A5'], description: 'Default A4.' },
        margins: { type: 'object', description: 'Points: {top, right, bottom, left}.' },
        sendToChat: { type: 'boolean' },
        caption: { type: 'string' },
      },
    },
  },
  {
    name: 'oasis_browse',
    description:
      'L1 zero-screenshot browser: open a URL, raw HTML, or Canvas in Oasis and return a compact spatial SDL sketch with revision-locked `@eN` handles (0 vision tokens).',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        html: { type: 'string' },
        canvasId: { type: 'string' },
        mode: { type: 'string', enum: ['viewport', 'document', 'subtree'] },
        maxBytes: { type: 'number' },
      },
    },
  },
  {
    name: 'oasis_act',
    description:
      'L1 zero-screenshot Oasis action: fail-closed revision-locked click, type, fillForm, press, scroll, find, diff, back, forward, reload, eval, or close.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'type', 'fillForm', 'press', 'scroll', 'find', 'diff', 'back', 'forward', 'reload', 'eval', 'close'] },
        handle: { type: 'string', description: 'SDL handle e.g. "@e3".' },
        revision: { type: 'string', description: 'Revision token from previous oasis_browse/oasis_act for fail-closed locking.' },
        text: { type: 'string' },
        fields: { type: 'array', items: { type: 'object' } },
        query: { type: 'string' },
        kind: { type: 'string' },
        sinceRevision: { type: 'string' },
        key: { type: 'string' },
        deltaY: { type: 'number' },
        clear: { type: 'boolean' },
        submit: { type: 'boolean' },
        expression: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'oasis_print_pdf',
    description:
      'Render a live web page, raw HTML, or Canvas into a crisp vector PDF using Oasis’s built-in VMPrint typesetter and send it directly to chat.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        html: { type: 'string' },
        canvasId: { type: 'string' },
        format: { type: 'string', enum: ['A4', 'LETTER', 'LEGAL', 'A3', 'A5'] },
        landscape: { type: 'boolean' },
        title: { type: 'string' },
        fileName: { type: 'string' },
        sendToChat: { type: 'boolean' },
        caption: { type: 'string' },
      },
    },
  },
  {
    name: 'oasis_render_png',
    description:
      'Render a web page, HTML snippet, Canvas, or a single `@eN` element crop to a crisp PNG via Oasis and send it directly to chat.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        html: { type: 'string' },
        canvasId: { type: 'string' },
        handle: { type: 'string' },
        revision: { type: 'string' },
        fullDocument: { type: 'boolean' },
        fileName: { type: 'string' },
        sendToChat: { type: 'boolean' },
        caption: { type: 'string' },
      },
    },
  },
];
