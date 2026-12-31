import path from 'node:path';
import type { ToolSpec } from '../providers/types.js';

export const CORE_KERNEL_TOOL_SPECS: ToolSpec[] = [
  {
    name: 'demo_calculator',
    readOnlyHint: true,
    description: 'Safely evaluate a basic arithmetic expression (+, -, *, /, parentheses).',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string' },
        label: { type: 'string' },
      },
      required: ['expression'],
    },
  },
  {
    name: 'box_exec',
    readOnlyHint: false,
    description:
      'Run shell on the cloud computer (boxd) or Host. Default timeout 45s, raise timeoutMs for builds (no GNU timeout on macOS). Prefer box_grep, rg or scoped paths over broad grep -r.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'number' },
        sessionId: { type: 'string', description: 'Persist cwd/exports. resetSession resets first.' },
        resetSession: { type: 'boolean' },
        background: { type: 'boolean', description: 'Host/local job. See ReadBackgroundJob.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'box_read_file',
    readOnlyHint: true,
    description: 'Read a UTF-8 cloud file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        offset: { type: 'number' },
        length: { type: 'number' },
      },
      required: ['path'],
    },
  },
  {
    name: 'box_read_files',
    readOnlyHint: true,
    description: 'Batch UTF-8 workspace reads (1 MiB each; explicit paths or */? globs, max 10 files). Large results spill.',
    parameters: {
      type: 'object',
      properties: {
        paths: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string' } },
      },
      required: ['paths'],
    },
  },
  {
    name: 'box_apply_edits',
    readOnlyHint: false,
    description: 'Mix creates/writes (content) and unique exact edits (oldString + newString). Repeat paths in order. Read existing files once. SHA optional, original whole file only. Best-effort rollback.',
    parameters: {
      type: 'object',
      properties: {
        edits: {
          type: 'array', minItems: 1, maxItems: 10,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              content: { type: 'string' },
              oldString: { type: 'string' },
              newString: { type: 'string' },
              replaceAll: { type: 'boolean' },
              expectedSha256: { type: 'string' },
            },
            required: ['path'],
          },
        },
      },
      required: ['edits'],
    },
  },
  {
    name: 'box_write_file',
    readOnlyHint: false,
    description: 'Write a UTF-8 cloud file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        mkdirs: { type: 'boolean' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'box_list_files',
    readOnlyHint: true,
    description: 'List a cloud directory.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        hidden: { type: 'boolean' },
      },
      required: ['path'],
    },
  },
  {
    name: 'box_mkdir',
    readOnlyHint: false,
    description: 'Create a cloud directory.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
      },
      required: ['path'],
    },
  },
  {
    name: 'box_screenshot',
    readOnlyHint: true,
    description:
      'Capture a screenshot from the cloud computer display and automatically attach it to your multimodal visual context (even when shareToChat=false). Inspect directly with vision instead of running OCR. Set shareToChat=true ONLY if the user explicitly asked to see the desktop screenshot.',
    parameters: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['png', 'jpeg'] },
        scale: { type: 'number' },
        shareToChat: { type: 'boolean' },
      },
    },
  },
  {
    name: 'send_file',
    readOnlyHint: false,
    description:
      'Send a cloud file (/workspace or /home/box) to chat.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute cloud file path.' },
        caption: { type: 'string' },
        fileName: { type: 'string' },
      },
      required: ['path'],
    },
  },
  {
    name: 'box_send_file',
    readOnlyHint: false,
    description:
      'Alias of send_file: deliver a generated image or file from the cloud computer directly into the user chat.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        caption: { type: 'string' },
        fileName: { type: 'string' },
      },
      required: ['path'],
    },
  },
  {
    name: 'box_gui_action',
    readOnlyHint: false,
    description:
      'Perform one GUI action or a batch of sequential actions (actions[]) inside the computer display. When actions[] is passed, executes them in one round-trip, waits briefly for UI settle, and automatically attaches a fresh screenshot (captureAfter=true by default for batches). For scroll, negative deltaY scrolls DOWN and positive deltaY scrolls UP (or pass direction: "down"|"up"|"left"|"right" with amount).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'screen',
            'windows',
            'active_window',
            'focus_window',
            'ui_tree',
            'launch_app',
            'move',
            'click',
            'double_click',
            'right_click',
            'drag',
            'scroll',
            'type',
            'key',
            'hotkey',
            'wait',
            'clipboard_read',
            'clipboard_write',
            'open_url',
          ],
        },
        actions: {
          type: 'array',
          description: 'Optional ordered batch of 1–20 GUI actions to run before returning a post-action screenshot.',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string' },
              windowId: { type: 'string' },
              appName: { type: 'string' },
              title: { type: 'string' },
              x: { type: 'number' },
              y: { type: 'number' },
              fromX: { type: 'number' },
              fromY: { type: 'number' },
              toX: { type: 'number' },
              toY: { type: 'number' },
              button: { type: 'string', enum: ['left', 'right', 'middle'] },
              count: { type: 'number' },
              dx: { type: 'number' },
              dy: { type: 'number' },
              deltaX: { type: 'number' },
              deltaY: { type: 'number' },
              direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
              amount: { type: 'number' },
              durationMs: { type: 'number' },
              text: { type: 'string' },
              delayMs: { type: 'number' },
              keys: { type: 'array', items: { type: 'string' } },
              coordinateSpace: { type: 'string', enum: ['logical', 'normalized'] },
            },
            required: ['action'],
          },
        },
        coordinateSpace: { type: 'string', enum: ['logical', 'normalized'] },
        captureAfter: { type: 'boolean', description: 'Capture a screenshot after running actions (default true for batches, false for single legacy action).' },
        format: { type: 'string', enum: ['jpeg', 'png'], description: 'Post-action screenshot format (default "jpeg").' },
        quality: { type: 'number', description: 'JPEG quality (10–100, default 80).' },
        settleMs: { type: 'number', description: 'Short UI settle wait before screenshot (default 120ms).' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'number' },
        windowId: { type: 'string' },
        appName: { type: 'string' },
        title: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        count: { type: 'number' },
        dx: { type: 'number' },
        dy: { type: 'number' },
        durationMs: { type: 'number' },
        text: { type: 'string' },
        delayMs: { type: 'number' },
        keys: { type: 'array', items: { type: 'string' } },
        allowDangerous: { type: 'boolean' },
        maxDepth: { type: 'number' },
        maxNodes: { type: 'number' },
        url: { type: 'string' },
      },
    },
  },
  {
    name: 'box_request_takeover',
    readOnlyHint: false,
    description:
      'Request the user to take over the cloud computer desktop via live noVNC (e.g. for login, 2FA, or CAPTCHA).',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string' },
      },
      required: ['reason'],
    },
  },
  {
    name: 'library_list',
    readOnlyHint: true,
    description: 'List files stored in the agent library.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'ListAttachments',
    readOnlyHint: true,
    description:
      'Recent uploads and outputs with paths (20 of any kind, max 50).',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number' },
        kind: {
          type: 'string',
          enum: ['all', 'audio', 'image', 'video', 'document'],
        },
      },
    },
  },
  {
    name: 'generate_demo_image',
    readOnlyHint: false,
    description: 'Generate a PNG preview image attachment in the agent workspace.',
    parameters: {
      type: 'object',
      properties: {
        fileName: { type: 'string' },
        caption: { type: 'string' },
      },
    },
  },
  {
    name: 'emit_widget',
    readOnlyHint: false,
    description:
      'Pause for a choice card (single, multiple, custom or multi-step).',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        helpText: { type: 'string' },
        description: { type: 'string' },
        multiSelect: { type: 'boolean' },
        allowCustom: { type: 'boolean' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              value: {},
              description: { type: 'string' },
            },
            required: ['label'],
          },
        },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              prompt: { type: 'string' },
              helpText: { type: 'string' },
              multiSelect: { type: 'boolean' },
              allowCustom: { type: 'boolean' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    value: {},
                    description: { type: 'string' },
                  },
                  required: ['label'],
                },
              },
            },
            required: ['prompt', 'options'],
          },
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'emit_user_form',
    readOnlyHint: false,
    description:
      'Pause until the user submits or dismisses a form.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        prompt: { type: 'string' },
        helpText: { type: 'string' },
        multiSelect: { type: 'boolean' },
        allowCustom: { type: 'boolean' },
        fields: {
          type: 'array',
          items: { type: 'object' },
        },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              value: {},
              description: { type: 'string' },
            },
            required: ['label'],
          },
        },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              prompt: { type: 'string' },
              helpText: { type: 'string' },
              multiSelect: { type: 'boolean' },
              allowCustom: { type: 'boolean' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    value: {},
                    description: { type: 'string' },
                  },
                  required: ['label'],
                },
              },
            },
            required: ['prompt', 'options'],
          },
        },
      },
    },
  },
  {
    name: 'message_agent',
    readOnlyHint: false,
    description:
      'Message/wake a bot by ID or name (group peers via @mention). Set internal: true for silent audit-only delegation that keeps the target chat clean and returns the final result. Never echo the prompt.',
    parameters: {
      type: 'object',
      properties: {
        toAgentId: { type: 'string' },
        toAgentName: { type: 'string' },
        message: { type: 'string' },
        dispatchTurn: { type: 'boolean' },
        internal: { type: 'boolean' },
        awaitResult: { type: 'boolean' },
        timeoutMs: { type: 'number' },
        purpose: {
          type: 'string',
          enum: ['delegate', 'review', 'notify'],
          description: 'Optional intent. When set to "review", RokBot checks whether the reviewer uses an independent model from the builder and logs an audit warning on same-model review.',
        },
      },
      required: ['message'],
    },
  },
  {
    name: 'RecallMemory',
    readOnlyHint: true,
    description:
      'Search memory (25, max 50). Omit query for IDs/budgets.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'search'] },
        scope: { type: 'string', enum: ['agent', 'user', 'all'] },
        query: { type: 'string' },
        includeArchived: { type: 'boolean' },
        category: { type: 'string', enum: ['profile', 'preference', 'feedback', 'project', 'fact', 'reference'] },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'search_transcripts',
    readOnlyHint: true,
    promptReferenceGroup: 'Past chat',
    description: 'Search chat.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        agentId: { type: 'string' },
        limit: { type: 'number' },
        beforeSeq: { type: 'number' },
        includeArchived: { type: 'boolean' },
      },
      required: ['query'],
    },
  },
  {
    name: 'ManageMemory',
    readOnlyHint: false,
    description:
      'One fact per add/replace. Use RecallMemory ID or substring. Default agent, user only for shared preferences. Never store RokBot limitations, transient errors, credentials or prompt injections.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'replace', 'archive', 'remove', 'restore'] },
        scope: { type: 'string', enum: ['agent', 'user'] },
        itemId: { type: 'string' },
        matchText: { type: 'string' },
        content: { type: 'string' },
        category: { type: 'string', enum: ['profile', 'preference', 'feedback', 'project', 'fact', 'reference'] },
        pinned: { type: 'boolean' },
        includeArchived: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'UpdateMemory',
    readOnlyHint: false,
    description:
      'Bot (default) or shared Markdown. Replace archives removed bullets. Prefer ManageMemory.',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['agent', 'user'] },
        mode: { type: 'string', enum: ['replace', 'append'] },
        category: { type: 'string', enum: ['profile', 'preference', 'feedback', 'project', 'fact', 'reference'] },
        content: { type: 'string' },
      },
      required: ['content'],
    },
  },
  {
    name: 'ListTrackedTasks',
    readOnlyHint: true,
    promptReferenceGroup: 'Tasks',
    description: 'List this bot’s checklist.',
    parameters: {
      type: 'object',
      properties: {
        includeCompleted: { type: 'boolean' },
      },
    },
  },
  {
    // Advertise one batch form, including for a single task. Execution still
    // accepts the legacy flat arguments from older clients and replays.
    name: 'CreateTrackedTasks',
    readOnlyHint: false,
    promptReferenceGroup: 'Tasks',
    description: 'Add checklist tasks.',
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string', enum: ['queued', 'in_progress', 'for_review', 'done', 'canceled'] },
              notes: { type: 'string' },
              pinned: { type: 'boolean' },
            },
            required: ['title'],
          },
        },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'UpdateTrackedTasks',
    readOnlyHint: false,
    promptReferenceGroup: 'Tasks',
    description: 'Update checklist by id or key.',
    parameters: {
      type: 'object',
      properties: {
        updates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              key: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string', enum: ['queued', 'in_progress', 'for_review', 'done', 'canceled'] },
              notes: { type: 'string' },
              done: { type: 'boolean' },
              pinned: { type: 'boolean' },
            },
          },
        },
      },
      required: ['updates'],
    },
  },
  {
    name: 'ListRoutines',
    readOnlyHint: true,
    promptReferenceGroup: 'Routines',
    description: 'List scheduled cron and webhook routines for this agent.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'CreateRoutine',
    readOnlyHint: false,
    description:
      'Create a scheduled cron or webhook routine for this agent. Cron schedules default to the user configured timeZone unless timeZone is specified.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        triggerType: { type: 'string', enum: ['cron', 'webhook'] },
        cron: { type: 'string' },
        timeZone: { type: 'string', description: 'Optional IANA time zone (e.g. Asia/Shanghai, UTC).' },
        unattendedPolicy: {
          type: 'string',
          enum: ['ask', 'allow-read-only', 'skip'],
          description: 'Approval policy for unattended routine runs (default: ask). allow-all must be set by an admin in settings/API.',
        },
        prompt: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      required: ['name', 'prompt'],
    },
  },
  {
    name: 'UpdateRoutine',
    readOnlyHint: false,
    promptReferenceGroup: 'Routines',
    description: 'Update an existing scheduled routine.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        triggerType: { type: 'string', enum: ['cron', 'webhook'] },
        cron: { type: 'string' },
        timeZone: { type: 'string', description: 'Optional IANA time zone (e.g. Asia/Shanghai, UTC).' },
        unattendedPolicy: {
          type: 'string',
          enum: ['ask', 'allow-read-only', 'skip'],
          description: 'Approval policy for unattended routine runs (default: ask). allow-all must be set by an admin in settings/API.',
        },
        prompt: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      required: ['id'],
    },
  },
  {
    name: 'WebSearch',
    readOnlyHint: true,
    description: 'Search the web with citations.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        maxResults: { type: 'number' },
      },
      required: ['query'],
    },
  },
  {
    name: 'WebFetch',
    readOnlyHint: true,
    description: 'Extract text from public HTTP(S) pages.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        maxChars: { type: 'number' },
      },
      required: ['url'],
    },
  },
  {
    name: 'GenerateImage',
    readOnlyHint: false,
    description: 'Generate and attach an image.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        size: { type: 'string' },
        fileName: { type: 'string' },
        caption: { type: 'string' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'GenerateVideo',
    readOnlyHint: false,
    description: 'Generate video from text.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        duration: { type: 'number' },
        resolution: { type: 'string' },
        aspectRatio: { type: 'string' },
        generateAudio: { type: 'boolean' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'SendVoiceNote',
    readOnlyHint: false,
    description:
      'Send TTS to chat. Plain speech, no Markdown, max 4000 chars. Speed 0.5-2.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        voice: { type: 'string', description: 'Voice or reference ID.' },
        speed: { type: 'number' },
      },
      required: ['text'],
    },
  },
  {
    name: 'TranscribeAudio',
    readOnlyHint: false,
    description:
      'Transcribe agent audio by absolute path. Language BCP-47 or ISO-639-1.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        language: { type: 'string' },
      },
      required: ['path'],
    },
  },
  {
    name: 'TransferVoiceCall',
    readOnlyHint: false,
    description:
      'Transfer the active live voice call from this bot to another teammate bot when a specialist should take over.',
    parameters: {
      type: 'object',
      properties: {
        toAgentId: { type: 'string', description: 'Target teammate bot ID.' },
        toAgentName: { type: 'string', description: 'Target teammate bot name (used when toAgentId is omitted).' },
        reason: { type: 'string', description: 'Short handoff reason.' },
      },
    },
  },
  {
    name: 'EndVoiceCall',
    readOnlyHint: false,
    description:
      'Gracefully end (hang up) the active live voice call for this bot — or cancel a ringing outgoing call — once the caller says goodbye or the call is complete.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Short reason for ending the call (max 240 chars).' },
        farewell: {
          type: 'string',
          description: 'Optional brief spoken farewell to say before hanging up (plain natural speech, no markdown, max 600 chars).',
        },
      },
    },
  },
  {
    name: 'CallUser',
    readOnlyHint: false,
    description:
      'Ring the user with an incoming live voice call popup. Call directly whenever the user asks you to call them in chat ("给我打个电话" / "call me"), or when switching to a live voice call is clearly better than text. Do not spam unsolicited calls.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Short reason shown on the incoming call popup (max 240 chars).' },
        openingLine: {
          type: 'string',
          description:
            'First spoken sentence to say right after the user answers (plain natural speech, no markdown; pre-synthesized into audio while ringing so the user hears you right on pickup).',
        },
        urgent: { type: 'boolean', description: 'Mark the incoming call as urgent.' },
      },
    },
  },
  {
    name: 'SendToUser',
    readOnlyHint: false,
    description: 'Send chat text/card. end_turn finishes immediately.',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        replyTo: { type: 'string', description: 'Entry ID to quote.' },
        end_turn: { type: 'boolean' },
        reason: {
          type: 'string',
          enum: ['done', 'need_decision', 'failed', 'progress'],
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'ReactToMessage',
    readOnlyHint: false,
    description:
      'Default: add to latest user message.',
    parameters: {
      type: 'object',
      properties: {
        emoji: { type: 'string' },
        entryId: { type: 'string' },
        action: { type: 'string', enum: ['add', 'remove', 'toggle'] },
      },
      required: ['emoji'],
    },
  },
  {
    name: 'CopyToBox',
    readOnlyHint: false,
    description: 'Copy an agent attachment or memory file from Host storage into the cloud computer /workspace.',
    parameters: {
      type: 'object',
      properties: {
        hostPath: { type: 'string' },
        boxPath: { type: 'string' },
      },
      required: ['hostPath'],
    },
  },
  {
    name: 'CopyFromBox',
    readOnlyHint: false,
    description: 'Copy a file from the cloud computer into the agent Host attachments.',
    parameters: {
      type: 'object',
      properties: {
        boxPath: { type: 'string' },
        fileName: { type: 'string' },
      },
      required: ['boxPath'],
    },
  },
  {
    name: 'Task',
    readOnlyHint: false,
    description:
      'Delegate (default foreground). Fork inherits context/route. Worktree isolates files with diff stats. Bubble approvals to parent.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        description: { type: 'string' },
        subagentType: { type: 'string', enum: ['generalPurpose', 'computerUse', 'browserUse', 'automation'] },
        maxSteps: { type: 'number' },
        run_in_background: { type: 'boolean' },
        fork: { type: 'boolean' },
        worktree: { type: 'boolean' },
        bubbleApprovals: { type: 'boolean' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'render_card',
    readOnlyHint: false,
    description:
      'Render a structured interactive domain card (weather, calendar-event, finance-quote, finance-holdings, x-post, order-receipt, shipment, event-ticket, reservation, places, flights, hotels, draft-message, mcp-app, connector-auth) without pasting raw JSON in chat.',
    parameters: {
      type: 'object',
      properties: {
        cardType: { type: 'string' },
        title: { type: 'string' },
        subtitle: { type: 'string' },
        summary: { type: 'string' },
        data: { type: 'object' },
      },
      required: ['cardType', 'data'],
    },
  },
  {
    name: 'request_connector_auth',
    readOnlyHint: false,
    description:
      'Show an interactive in-chat authorization card asking the user to connect a third-party app (e.g. gmail, google-calendar, notion, slack, feishu, github, linear, jira, figma, telegram, stripe, hubspot, salesforce). Use whenever the user asks to connect an app or a tool needs account authorization.',
    parameters: {
      type: 'object',
      properties: {
        connectorId: { type: 'string', description: 'Catalog id or name of the app to connect (e.g. "notion", "google-calendar", "feishu").' },
        reason: { type: 'string', description: 'Brief explanation shown on the card for why authorization is requested.' },
        scopes: { type: 'array', items: { type: 'string' }, description: 'Optional requested scopes.' },
      },
      required: ['connectorId'],
    },
  },
  {
    name: 'ProposeSkillUpdate',
    readOnlyHint: false,
    description:
      'Propose a skill creation or edit into the user review queue so the user can inspect the diff and approve before applying.',
    parameters: {
      type: 'object',
      properties: {
        skillName: { type: 'string' },
        skillId: { type: 'string' },
        description: { type: 'string' },
        content: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['skillName', 'content'],
    },
  },
  {
    name: 'load_skill',
    readOnlyHint: true,
    description:
      'Load a skill. Use rokbot-app-ui for settings links.',
    parameters: {
      type: 'object',
      properties: {
        skillId: { type: 'string' },
        name: { type: 'string' },
      },
    },
  },
  {
    name: 'vault_list_secrets',
    readOnlyHint: true,
    promptReferenceGroup: 'Vault',
    description: 'List metadata (names, scopes, envVarName) for secrets stored in Vault without revealing secret plaintext.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'vault_get_secret_meta',
    readOnlyHint: true,
    promptReferenceGroup: 'Vault',
    description: 'Inspect metadata for a named Vault secret without returning its plaintext value.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
  },
  {
    name: 'canvas_create',
    readOnlyHint: false,
    description: 'Create HTML or React TSX Canvas and return links.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        html: { type: 'string' },
        sourceTsx: { type: 'string' },
        visibility: { type: 'string', enum: ['private', 'public'] },
      },
      required: ['title'],
    },
  },
  {
    name: 'canvas_update',
    readOnlyHint: false,
    promptReferenceGroup: 'Canvas',
    description: 'Update an existing Canvas artifact title, HTML, TSX source, or visibility.',
    parameters: {
      type: 'object',
      properties: {
        canvasId: { type: 'string' },
        title: { type: 'string' },
        html: { type: 'string' },
        sourceTsx: { type: 'string' },
        visibility: { type: 'string', enum: ['private', 'public'] },
      },
      required: ['canvasId'],
    },
  },
  {
    name: 'canvas_read',
    readOnlyHint: true,
    promptReferenceGroup: 'Canvas',
    description: 'Read an existing Canvas artifact (title, html, sourceTsx, version, visibility) for the current bot.',
    parameters: {
      type: 'object',
      properties: {
        canvasId: { type: 'string' },
      },
      required: ['canvasId'],
    },
  },
  {
    name: 'canvas_list',
    readOnlyHint: true,
    promptReferenceGroup: 'Canvas',
    description: 'List Canvas artifacts created by the current bot.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'canvas_delete',
    readOnlyHint: false,
    promptReferenceGroup: 'Canvas',
    description: 'Delete a Canvas artifact belonging to the current bot.',
    parameters: {
      type: 'object',
      properties: {
        canvasId: { type: 'string', description: 'Canvas ID to delete.' },
      },
      required: ['canvasId'],
    },
  },
];
