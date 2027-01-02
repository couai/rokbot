import path from 'node:path';
import type { ToolSpec } from '../providers/types.js';

export const EXTENDED_KERNEL_TOOL_SPECS: ToolSpec[] = [
  {
    name: 'ListPlugins',
    readOnlyHint: true,
    promptReferenceGroup: 'Diagnostics',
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
    readOnlyHint: false,
    promptReferenceGroup: 'Diagnostics',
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
    readOnlyHint: true,
    description: 'Legacy alias of ListNotes: list saved Library documents/notes for the current bot.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'notes_save',
    readOnlyHint: false,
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
    readOnlyHint: true,
    description: 'Read DOCX/XLSX/PPTX/PDF/text.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, maxChars: { type: 'number' } },
      required: ['path'],
    },
  },
  {
    name: 'spawn_subagent',
    readOnlyHint: false,
    description: 'Background Task. Returns taskId. Approvals bubble by default.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        description: { type: 'string' },
        subagentType: { type: 'string', enum: ['generalPurpose', 'computerUse', 'browserUse', 'automation'] },
        fork: { type: 'boolean' },
        worktree: { type: 'boolean' },
        bubbleApprovals: { type: 'boolean' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'message_subagent',
    readOnlyHint: false,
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
    readOnlyHint: false,
    description:
      'Shared task board for complex multi-agent work only. Claim with expectedVersion. NEVER use for casual chat, simple questions or quick edits.',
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
    readOnlyHint: true,
    description: 'Read/grep spill (def 200, max 500 lines/32 KiB).',
    parameters: {
      type: 'object',
      properties: {
        spillId: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
        grep: { type: 'string' },
        caseInsensitive: { type: 'boolean' },
      },
      required: ['spillId'],
    },
  },
  {
    name: 'ToolSearch',
    readOnlyHint: true,
    description: 'Load deferred tools only when active tools cannot complete the task.',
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
    readOnlyHint: false,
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
    readOnlyHint: false,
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
    readOnlyHint: false,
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
    readOnlyHint: true,
    description: 'List managed background shell jobs started in this conversation.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'ReadBackgroundJob',
    readOnlyHint: true,
    description: 'Read job status/output.',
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
    readOnlyHint: false,
    description: 'Stop background shell job.',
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
    readOnlyHint: false,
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
    readOnlyHint: true,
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
    readOnlyHint: true,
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
    readOnlyHint: true,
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
    readOnlyHint: false,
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
    readOnlyHint: false,
    description: 'Append a coordination note to group workspace memory or trigger follow-up group context.',
    parameters: {
      type: 'object',
      properties: { note: { type: 'string' } },
      required: ['note'],
    },
  },
  {
    name: 'proactive_schedule_hint',
    readOnlyHint: false,
    promptReferenceGroup: 'Routines',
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
    readOnlyHint: false,
    description: 'Execute or wait for completion of a shell command with extended polling budget.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'number' },
        intent: { type: 'string' },
      },
      required: ['command'],
    },
  },
  {
    name: 'await_subagent',
    readOnlyHint: false,
    promptReferenceGroup: 'Workers',
    description: 'Await a subagent result.',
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
    readOnlyHint: false,
    promptReferenceGroup: 'Workers',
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
    readOnlyHint: false,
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
    readOnlyHint: true,
    promptReferenceGroup: 'Workers',
    description: 'List active and recent subagents spawned by this bot.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'DispatchWorkerTask',
    readOnlyHint: false,
    description:
      'Offload genuinely heavy/long/parallel work (broad refactors, full builds/tests, long shell, deep research, browser/GUI) to bg branch; use direct tools (box_read_files, box_apply_edits) for straightforward multi-file reads/edits or quick searches instead. Default: background=true, fork=true (shared cache); notifyOnComplete=true if user awaits reply; reply briefly, stop.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        subagentType: { type: 'string', enum: ['generalPurpose', 'computerUse', 'browserUse', 'automation'] },
        fork: { type: 'boolean' },
        worktree: { type: 'boolean' },
        background: { type: 'boolean' },
        reuseSticky: { type: 'boolean' },
        maxSteps: { type: 'number' },
        bubbleApprovals: { type: 'boolean' },
        notifyOnComplete: { type: 'boolean' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'CheckWorkerStatus',
    readOnlyHint: true,
    description: 'Check worker status and recent steps.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
      },
    },
  },
  {
    name: 'MessageWorker',
    readOnlyHint: false,
    description: 'Steer running or resume sticky worker with new instructions (never to wait). Wakes on done.',
    parameters: {
      type: 'object',
      properties: {
        subagentId: { type: 'string' },
        message: { type: 'string' },
        awaitResult: { type: 'boolean' },
        timeoutMs: { type: 'number' },
        bubbleApprovals: { type: 'boolean' },
      },
      required: ['message'],
    },
  },
  {
    name: 'CancelWorker',
    readOnlyHint: false,
    description: 'Cancel running worker (active if omitted).',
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
    readOnlyHint: true,
    description: 'List bots/groups and IDs.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'CreateAgent',
    readOnlyHint: false,
    description:
      'Create a new teammate bot in RokBot for the user. Before calling, present the drafted bot(s) (name, title/description, instructions, and any workspaceDir) to the user and wait for confirmation (when creating multiple bots, present all drafts together in one message for a single confirmation). If a bot with the same name already exists, use UpdateAgent or choose a different name. Omit workspaceDir unless the user explicitly asks for a dedicated working directory.',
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
          description:
            'Optional absolute working directory for the new bot (admin-owned bots only; must be inside the host workspace or allowed extra roots). Omit by default; only pass when the user explicitly requests a dedicated working directory (requires human approval).',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'UpdateAgent',
    readOnlyHint: false,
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
    readOnlyHint: false,
    description:
      'Delete a non-primary bot owned by the current user. Refuses deleting the primary "main" bot. Deletion is irreversible and removes the bot and its history; confirm with the user first.',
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
    readOnlyHint: false,
    promptReferenceGroup: 'Self',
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
    readOnlyHint: false,
    promptReferenceGroup: 'Self',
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
    readOnlyHint: false,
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
    readOnlyHint: false,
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
    readOnlyHint: false,
    description: 'Group 1-6 bots from ListAgents.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        memberAgentIds: {
          type: 'array',
          items: { type: 'string' },
        },
      },
      required: ['name', 'memberAgentIds'],
    },
  },
  {
    name: 'ListGroupBots',
    readOnlyHint: true,
    promptReferenceGroup: 'Teams',
    description: 'List groups/members.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'ReadGroupChat',
    readOnlyHint: true,
    promptReferenceGroup: 'Teams',
    description: 'Group history (20, max 50).',
    parameters: {
      type: 'object',
      properties: {
        groupId: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['groupId'],
    },
  },
  {
    name: 'PostToGroupChat',
    readOnlyHint: false,
    promptReferenceGroup: 'Teams',
    description: 'Post to group; replyTo quotes ID.',
    parameters: {
      type: 'object',
      properties: {
        groupId: { type: 'string' },
        message: { type: 'string' },
        replyTo: { type: 'string' },
        triggerReplies: { type: 'boolean' },
      },
      required: ['groupId', 'message'],
    },
  },
  {
    name: 'ManageGroupMembers',
    readOnlyHint: false,
    promptReferenceGroup: 'Teams',
    description: 'Edit group members (1-6 bots).',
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
    readOnlyHint: true,
    promptReferenceGroup: 'Notes',
    description: 'List conversation note previews.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'ReadNote',
    readOnlyHint: true,
    promptReferenceGroup: 'Notes',
    description: 'Read a note by ID or title.',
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
    readOnlyHint: false,
    promptReferenceGroup: 'Notes',
    description: 'Save/update note.',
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
    readOnlyHint: true,
    promptReferenceGroup: 'Notes',
    description: 'Search note titles and content.',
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
    readOnlyHint: false,
    promptReferenceGroup: 'Notes',
    description: 'Delete note.',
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
    readOnlyHint: false,
    promptReferenceGroup: 'Routines',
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
    readOnlyHint: false,
    promptReferenceGroup: 'Routines',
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
    readOnlyHint: true,
    promptReferenceGroup: 'Routines',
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
    readOnlyHint: true,
    promptReferenceGroup: 'Diagnostics',
    description: 'Return read-only, non-secret runtime metadata about this RokBot Host (platform, arch, uptime, box mode, timezone, active model).',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'DiagnoseUsage',
    readOnlyHint: true,
    description:
      'Read-only aggregated usage diagnostic for THIS bot, owner user, and authorized scenario(s). Requires an active admin diagnostic grant; never exposes raw rows, other bots/users, prompts, or secrets.',
    parameters: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', '7d', '30d', 'all'] },
        scenario: { type: 'string', description: 'Optional scenario filter within authorized grant scope.' },
        timeZone: { type: 'string', description: 'Optional IANA timezone.' },
      },
    },
  },
  {
    name: 'DiagnoseLatencyAndCache',
    readOnlyHint: true,
    description:
      'Read-only aggregated turn/request latency (First event, first visible text, TTFT, stage timings), cache hit coverage, block fingerprints, and prefix change attribution (facts vs hypotheses) isolated to THIS bot, owner user, and authorized scenario(s).',
    parameters: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', '7d', '30d', 'all'] },
        scenario: { type: 'string', description: 'Optional scenario filter within authorized grant scope.' },
        limit: { type: 'number', description: 'Max recent sanitized turn summaries (1..50).' },
      },
    },
  },
  {
    name: 'DiagnoseSystemHealth',
    readOnlyHint: true,
    description:
      'Read-only plugin/connector health summary, stratified error counts, active anomaly alerts, and local diagnostic reports isolated to THIS bot, owner user, and authorized scenario(s).',
    parameters: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', '7d', '30d'] },
        scenario: { type: 'string' },
      },
    },
  },
  // Precision code/file tools on the cloud computer (box)
  {
    name: 'box_edit_file',
    readOnlyHint: false,
    description: 'Exact UTF-8 edit (unique unless replaceAll).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        oldString: { type: 'string' },
        newString: { type: 'string' },
        replaceAll: { type: 'boolean' },
      },
      required: ['path', 'oldString', 'newString'],
    },
  },
  {
    name: 'box_apply_patch',
    readOnlyHint: false,
    description:
      'Ordered exact edits or creates. Roll back on failure.',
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
    readOnlyHint: true,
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
    readOnlyHint: false,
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
    readOnlyHint: true,
    description: 'Glob path (def /workspace, 100, max 500).',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        maxResults: { type: 'number' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'box_grep',
    readOnlyHint: true,
    description: 'Regex search (def /workspace, 100, max 300).',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        glob: { type: 'string' },
        caseInsensitive: { type: 'boolean' },
        contextLines: { type: 'number' },
        filesOnly: { type: 'boolean' },
        maxResults: { type: 'number' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'box_browser_navigate',
    readOnlyHint: false,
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
    readOnlyHint: true,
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
    readOnlyHint: false,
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
    readOnlyHint: false,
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
    readOnlyHint: false,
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
    readOnlyHint: false,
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
    readOnlyHint: false,
    description:
      'Create a vector PDF from Markdown, HTML, Canvas or structured document JSON using built-in Oasis/VMPrint. Supports CJK without Box. Sends to chat by default.',
    parameters: {
      type: 'object',
      properties: {
        markdown: { type: 'string' },
        documentJson: { type: 'object', description: 'Structured DocumentInput JSON for columns, sections, tables or lists.' },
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
    readOnlyHint: true,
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
    readOnlyHint: false,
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
    readOnlyHint: false,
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
    readOnlyHint: false,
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
  // First-class Kernel ACP tools (Issue #634 Phase 1)
  {
    name: 'acp_list_agents',
    readOnlyHint: true,
    description: 'List enabled external ACP (Agent Client Protocol) agent profiles configured on this Host and built-in presets.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'acp_run',
    readOnlyHint: false,
    description: 'Run a prompt on an external ACP coding agent (e.g. Claude Code, Codex, Gemini CLI, OpenCode, Antigravity) inside a scoped workspace.',
    parameters: {
      type: 'object',
      properties: {
        profileId: { type: 'string', description: 'Enabled ACP agent profile ID from acp_list_agents.' },
        prompt: { type: 'string', description: 'Task prompt to send to the ACP agent.' },
        cwd: { type: 'string', description: 'Optional working directory (must satisfy profile allowedCwds).' },
        mode: { type: 'string', description: 'Optional ACP session mode ID override.' },
        model: { type: 'string', description: 'Optional ACP model ID override.' },
        timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds (default 600000).' },
        background: { type: 'boolean', description: 'When true, return immediately while the ACP run executes in background.' },
        sessionId: { type: 'string', description: 'Optional existing ACP sessionId to resume via session/load.' },
        images: { type: 'array', items: { type: 'string' }, description: 'Optional image file paths (inside workspace or attachments) to send as ACP image blocks.' },
        resourceLinks: {
          type: 'array',
          items: {
            type: 'object',
            required: ['uri'],
            properties: {
              uri: { type: 'string' },
              name: { type: 'string' },
              mimeType: { type: 'string' },
            },
          },
          description: 'Optional resource_link blocks forwarded to the ACP agent.',
        },
      },
      required: ['profileId', 'prompt'],
    },
  },
  {
    name: 'acp_send',
    readOnlyHint: false,
    description: 'Send a follow-up prompt to an existing ACP run/session owned by this Bot.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Existing ACP run ID from acp_run.' },
        prompt: { type: 'string', description: 'Follow-up prompt to send.' },
        mode: { type: 'string', description: 'Optional ACP session mode ID override.' },
        model: { type: 'string', description: 'Optional ACP model ID override.' },
        timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds (default 600000).' },
        images: { type: 'array', items: { type: 'string' }, description: 'Optional image file paths (inside workspace or attachments) to send as ACP image blocks.' },
        resourceLinks: {
          type: 'array',
          items: {
            type: 'object',
            required: ['uri'],
            properties: {
              uri: { type: 'string' },
              name: { type: 'string' },
              mimeType: { type: 'string' },
            },
          },
          description: 'Optional resource_link blocks forwarded to the ACP agent.',
        },
      },
      required: ['runId', 'prompt'],
    },
  },
  {
    name: 'acp_status',
    readOnlyHint: true,
    description: 'Inspect status, streamed result, plan, tool calls, and token usage for one or recent ACP runs.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Optional single ACP run ID.' },
        limit: { type: 'number', description: 'Optional max recent runs to return (default 15, max 50).' },
      },
    },
  },
  {
    name: 'acp_cancel',
    readOnlyHint: false,
    description: 'Cancel a running external ACP agent run.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'ACP run ID to cancel.' },
        reason: { type: 'string', description: 'Optional cancellation reason.' },
      },
      required: ['runId'],
    },
  },
];
