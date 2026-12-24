# RokBot Native — Host API Contract (Track B, cleanroom)

Status: **v0.1 (Wave 0)** · Owner: `spec-auditor` · Consumers: `@rokbot/protocol`, native Android/iOS/Desktop clients.

## 0. Provenance and conventions

### 0.1 Cleanroom statement
This document was written by **observing interfaces only**: the black-box mock Host (`android/tests/mock-host.mjs`), the route surface of `host/server/*.mjs`, the client call sites of `HostApiClient.java`, `host/runtime/message-delete.mjs`, `host/runtime/list-arrangement.mjs` and `docs/features.md`. Only the wire contract is described: paths, methods, fields, status codes and event framing. No implementation code from any source is reproduced. Nothing was taken from `~/rokbot-reverse/`, recipe bundles or closed-source packages.

### 0.2 Confidence tags
Every field table uses one tag:

| Tag | Meaning |
|---|---|
| **O** | Observed: the mock Host or the client sends or reads this field exactly. |
| **R** | Route-observed: the path and method exist on the Host, but the body shape was inferred from naming and neighbouring calls. |
| **N** | Native: defined fresh by this spec for rokbot-native, such as normalised views or aliases. The wire mapping is given. |
| **?** | Unverified: no cleanroom reference was found. Do **not** hard-code it; treat it as an open item (§12). |

### 0.3 Transport rules (all endpoints)
- Base URL is the paired Host origin (`gatewayUrl` from pairing), for example `https://host.example.com` or `http://192.168.1.10:18080`. A Tailcat link resolves to a local tunnel URL first.
- Bodies are JSON (`Content-Type: application/json`, UTF-8) unless stated otherwise.
- **Auth**: `Authorization: Bearer <token>`, where the token matches `^[A-Za-z0-9_-]{32,256}$`. Every route except `/health`, `/healthz` and `POST /connect/pair` requires it. A missing or invalid token returns `401 { "error": "…" }`; the client must take the user back to pairing.
- **Optional request headers**

| Header | Value | Purpose |
|---|---|---|
| `x-rokbot-foreground` | `1` | On `/notifications/events`: the device is in the foreground, so the Host suppresses OS push for it. |
| `x-rokbot-client` | client id string | Identifies the client build to the Host (informational). |
| `x-rokbot-admin-password` | admin password | Step-up auth for model-config routes when the device is not admin-trusted. |
| `x-sand-slim-avatars` | `1` | Ask the Host to null out inline `avatarDataUrl` in agent summaries and in `agents` / `agent-upserted` events. Clients fetch avatars by URL instead. **Clients SHOULD always send it.** |
| `Last-Event-ID` | last SSE `id:` | Resume an SSE stream (§7). |

- **Error envelope**: non-2xx responses carry `{ "error": string }`. Some carry `{ "error": { "error": string } }` (avatar generation), and some carry `message`. Clients read `error` (string or `error.error`), then fall back to `message`, then to a localised default by status code.
- **Common status codes**: `400` validation · `401` bad credential · `403` not permitted (role or step-up) · `404` unknown resource or Bot not visible to the user · `405` wrong method · `409` conflict (device limit, legacy model config, voice call already active) · `413` payload too large · `415` unsupported media · `429` rate-limited · `502/503` Host or upstream unavailable.
- **CORS**: the Host answers `OPTIONS` with `204`. Allowed headers include all of the headers above.
- **ID formats**: Bot/agent id `^[A-Za-z0-9_-]{1,128}$`; transcript entry id is any string of 1–128 characters without NUL, CR or LF; `clientNonce` is a UUID v4 string.
- **Timestamps**: `…Ms` and `…At` numeric fields are Unix epoch **milliseconds** unless the name says `Seconds`. ISO-8601 strings appear only where noted (`createdAt` on notifications, `updatedAt` on model reload).

---

## 1. Health and connection

### 1.1 `GET /health` · `GET /healthz` (public)
Response `200`:

| Field | Type | Tag | Notes |
|---|---|---|---|
| `ok` | boolean | O | `true` |
| `initialized` | boolean | O | `false` until first-run setup finishes. |

A response header `X-RokBot-Route: relay \| direct` MAY be present when a relay or reverse proxy fronts the Host. Clients use it to show "Relay" or "Direct" in connection diagnostics.

### 1.2 `POST /connect/pair` (public, rate-limited, `429`)
Request:

| Field | Type | Tag | Notes |
|---|---|---|---|
| `deviceName` | string 1–80 | O | Human-readable device label. |
| `platform` | `"desktop"\|"android"\|"ios"\|"web"` | O | The Android client sends `"desktop"` with `clientKind:"android"`. The Host resolves that to `android`. |
| `clientKind` | string | O | `android`, `ios`, `mac`, `windows`, `linux`, `web`. |
| `clientDeviceId` | string | O | A stable per-install id. Re-pairing with the same `(platform, clientDeviceId)` **reuses** the `deviceId` and rotates the token. |
| `bundleId` | string | O | App package or bundle id. |
| `pairingKey` | string | O | 6 characters from `[A-HJ-NP-Z2-9]` (no I, O, 1 or 0). The client upper-cases it and strips spaces and dashes. Valid for 5 minutes. |
| `password` | string ≤128 | O | Admin or user password. **Send exactly one of `pairingKey` or `password`.** |
| `username` | string ≤64 | O | Optional, multi-user Hosts only. |

Response `201`:

| Field | Type | Tag |
|---|---|---|
| `deviceId` | string (UUID) | O |
| `token` | string, 43-char base64url | O |
| `gatewayUrl` | string (canonical origin) | O |
| `notificationUrl` | string (`<gateway>/notifications/events`) | O |
| `user` | `{ id, username, displayName, role:"admin"\|"member" }` | O (multi-user) |

Errors: `400` (both or neither credential given, bad `deviceName`) · `401` (bad code or password) · `409` (device limit reached) · `429`.

### 1.3 `GET /connect/status`
`200 { deviceId, deviceName, platform, connected:true, needsModel:boolean, brand:"RokBot", lastSeenAt:number }` (O).

### 1.4 `POST /connect/attachment` (image readback by URL)
Request `{ url: "file:///…" }` (O). A client that holds an absolute path prefixes it with `file://`.
- Only paths under the Host agent data roots are allowed. Paths containing `..` return `403`.
- Only `png | webp | jpg | jpeg | gif` are allowed; anything else returns `415`.
- The limit is 32 MB, otherwise `413`.

Response `200 { dataUrl: "data:<mime>;base64,…" }`.

---

## 2. Gateway RPC: `POST /api/<method>`

### 2.1 Envelope
- Every RPC is `POST /api/<methodName>` with a JSON object body: the method arguments. Send `{}` when there are none.
- The response is the raw JSON result. It may be an object, an array, `null` or a primitive. There is **no** `{result: …}` wrapper.
- The Host validates arguments per method and **drops undeclared keys**. Send only documented keys.
- Some methods take the Bot id as **`id`** and others as **`agentId`**. This is part of the contract; follow the table exactly.
- `400` bodies look like `{ "error": "<method>: args.<key>: must be <type>, got <type>" }`.
- Access classes (server-enforced): `open`, `agent` (the caller must own the Bot named at each listed path), `user-scoped`, `admin`, `host-only` (never callable by devices). The full table is in Appendix A.

### 2.2 Agent summary (`AgentSummary`)
Returned by `listAgents` and `getAgent`, by mutating methods, and in `agents` / `agent-upserted` events. All fields are O unless tagged.

| Field | Type | Notes |
|---|---|---|
| `id` | string | Bot or group id. |
| `name` | string | Display name. |
| `title` | string | Subtitle or role line (may be `""`). |
| `description` | string | |
| `role` | string | Usually `"assistant"`. |
| `avatarUrl` | string\|null | Relative (`/avatars/<id>?v=N`) or absolute. Fetch with bearer auth. |
| `avatarDataUrl` | string\|null | Inline data URL. **Null when slim avatars are requested.** |
| `avatarVersion` | number\|null | Cache-buster. |
| `avatarShape` | `"circle"\|"square"\|…` | Fallback glyph shape. |
| `avatarColor` | string | Palette key for the fallback avatar. |
| `createdAt`, `createdAtMs`, `updatedAt`, `updatedAtMs` | number (ms) | |
| `isActive` | boolean | The Host's current "active" Bot. |
| `isRunning` | boolean | A turn is in flight. |
| `isComposingMessage` | boolean | The Bot is streaming a reply. |
| `lastEntry` | `LastEntry`\|null | `{kind:"text",text}` or `{kind:"attachment",count,kinds:[{kind,count}]}`. Attachment `kind` is one of `image,video,audio,pdf,markdown,table,json,text,document,archive,file`. |
| `lastMessageId` | string\|null | |
| `lastMessagePreview` | string\|null | |
| `lastMessagePreviewSource` | string\|null | Localisable preview key; `null` for plain text. |
| `lastMessageAuthorId` | string\|null | `null` for Bot replies. In groups, the member id. |
| `pushMessageContent` | `{v:1,predecessorMessageId,message:{kind:"send-message",id,message,author?,replyTo?,batchId?,timestampMs?}}`\|null | Used to render rich notifications. |
| `newestEntryId` | string\|null | |
| `hasUnread` | boolean | |
| `unreadCount` | number | |
| `lastViewedAt` | number | When the user last viewed this conversation. |
| `lastActivityAt` | number | |
| `awaitingUserResponse` | object\|null | Set while the Host waits on the user (Box handoff, auto-review). |
| `notificationsEnabled`, `notifyOnUpdatesEnabled` | boolean | |
| `isHiddenFromSidebar` | boolean | |
| `origin` | string | `"user"`, `"template"`, … |
| `isGroup` | boolean | |
| `memberIds` | string[] | Group members (non-group Bots only). |
| **`lastMessageAt`** | number\|null | **Arrangement field.** Timestamp of the newest *chat* entry (`message`, `send-message`, `user-attachment`). Excludes branched entries, off-chat channels (`voice:`, `meeting:`, `meeting-request:`) and hidden peer messages. |
| **`pendingAction`** | `{kind:"question"\|"approval", since:number, entryId:string\|null}`\|null | **Arrangement field.** See §6.3. |
| `activeProgress` | object | Optional task-progress summary (`task-progress` channel shape). |

### 2.3 Core RPC catalogue
Columns: request → response. "Bot key" says which argument names the Bot.

#### Roster and agents
| Method | Request | Response | Tag |
|---|---|---|---|
| `listAgents` | `{}` | `AgentSummary[]`. Legacy Hosts may return `{agents:[…]}`; accept both. | O |
| `countAgents` | `{}` | `number` or `{count}` | R |
| `getAgent` | `{ id }` | `AgentSummary` | R |
| `createAgent` | `{ name (required, non-empty), title?, description?, avatarShape?, avatarColor? }` | `{ agent: AgentSummary, transcript: TranscriptEntry[] }` and emits `agent-upserted` | O |
| `createAgentFromTemplate` | `{ agentId \| templateId, … }` | `{ agent, transcript? }` | R |
| `duplicateAgent` | `{ id }` | `{ agent }` | R |
| `updateAgent` | `{ id, profile: { name?, title?, description? } }` | `AgentSummary` and emits `agent-upserted` | O |
| `setAgentAvatarBytes` | `{ id, pngBase64 }`. An empty string clears the avatar. | `AgentSummary` (`avatarVersion` incremented) | O |
| `deleteAgents` | `{ ids: string[] }` | `{ ok:true, deletedIds:string[] }`. Emits `agent-deleted {id}` for each id, then `agents`. | O |
| `seedConversationName` | `{ id }` | `{ agent }` | R |
| `setAgentUnread` | `{ id, unread:boolean }` | `null` | R |
| `setAgentHiddenFromSidebar` | `{ id, hidden:boolean }` | `null` | R |
| `setAgentNotifyOnUpdates` | `{ id, enabled:boolean }` | `null` | O (path) |
| `markAgentRead` | `{ id }` | `null`. Clears `hasUnread` and `unreadCount`, emits `agent-upserted`. | R |
| `markAgentViewed` | `{ id }` | `null`. Sets `lastViewedAt=now`. It is a **navigation signal**: the client sends it when a chat becomes visible. | R |
| `openAgent` | `{ id }` | `null` | R |
| `searchAgents` | `{ query:string, limit? }` | `{ items:[{ agentId, entryId?, snippet, timestampMs }] }` (results limited to the caller's Bots) | R |
| `searchMedia` | `{ query?, agentId?, kinds?:string[], limit?, cursor? }` | `{ items:[{ agentId, entryId, path, fileName, mimeType, kind, timestampMs }], nextCursor? }` | R |
| `searchConversation` | `{ agentId, query }` | `{ items:[{ entryId, snippet, timestampMs }] }` | R |

#### Groups
| Method | Request | Response | Tag |
|---|---|---|---|
| `createGroup` | `{ name?, description?, memberAgentIds: string[] (1..6, non-group, existing) }`. A missing `name` defaults to the member names joined with `", "`. | `{ agent: AgentSummary(isGroup:true, memberIds), transcript: [] }` | O |
| `setGroupMembers` | `{ id, memberAgentIds: string[], requesterAgentId? }` | `{ agent }`. `404` unknown group; `400` empty member list. | O |

Client rule: **at most 6 member Bots** (product limit, shared by all clients).

#### Transcript
| Method | Request | Response | Tag |
|---|---|---|---|
| `getAgentTranscriptTail` | `{ id, beforeSeq?:number, limit?:int (default 500, max 5000) }` | `{ entries: TranscriptEntry[], nextBeforeSeq?: number }`. Entries are ascending by `seq`. `nextBeforeSeq` is present only when older entries exist. A non-number `beforeSeq` returns `400`. | O |
| `getAgentTranscript` | same as Tail | `{ entries, nextBeforeSeq:null, cloudAgentPeerIds:[] }` (legacy full fetch) | O |
| `getAgentTranscriptPage` | `{ id, beforeSeq?, limit? }` | as Tail | R |
| `openAgentWindowed` | `{ id, beforeSeq?, limit? }` | `{ entries, nextBeforeSeq?, threadCounts: Record<entryId,number> }`. **Also marks the Bot as opened** (navigation signal). Server window caps: mobile 80, desktop 120 entries. | O |
| `getAgentTranscriptWindow` | `{ id, beforeSeq?, limit? }` | as `openAgentWindowed` with no open side effect | O |
| `openAgentTail` | `{ id, limit? }` | as Tail | R |
| `getAgentThread` | `{ id, entryId }` | `{ entries }` | R |
| `getConversationOutline` | `{ id }` | `{ items:[{ entryId, title, timestampMs }] }`. Cached server-side and invalidated by mutating RPCs. | R |

#### Sending and run control
| Method | Request | Response | Tag |
|---|---|---|---|
| `sendPrompt` | `{ agentId, clientNonce (UUID), prompt:string, attachmentPaths?:string[], attachmentNames?:string[], directAddressedAcceptance?:true }`. Body limit 256 KB (`413`). | `{ accepted:true }`. Legacy Hosts: `{ accepted, nonce, messageId }`. **Idempotent on `clientNonce`**: a replay returns the original result. | O |
| `promptAcceptanceStatus` | `{ agentId?, clientNonce }` | The original `sendPrompt` result, or `404` if the nonce is unknown. | O |
| `interruptAgentRun` | `{ id }` | `{ accepted:true }` and emits `agent-upserted` (`isRunning:false`) | O |
| `kickstartAgent` | `{ id }` | `null` | R |
| `startFreshConversation` | `{ id }` | `null` | R |
| `rollBackConversation` | `{ id, toEntryId }` | `null` | R |
| `sendDraft` / `discardDraft` | `{ agentId, draftId }` | `null` | R |
| `reactToMessage` | `{ agentId, entryId, reaction }` | `null` | R |
| `voteFeedback` | `{ agentId, entryId, vote:"up"\|"down" }` | `null` | R |

**Send pipeline (normative)**
1. The client generates a `clientNonce` (UUIDv4) **once per logical send** and persists it with the draft or queue item.
2. Upload attachments (§2.3 "Attachments") and collect the committed paths.
3. `sendPrompt`. On network failure or timeout, call `promptAcceptanceStatus{clientNonce}` **before** any resend. A `404` means the Host never received it, so resend with the **same nonce**.
4. The Host appends `user-attachment` entries (one per path), then a `message{role:"user"}` entry. All share one `batchId` and carry `clientNonce`. Then it streams `send-message` (`streaming:true` → `updated` … → `streaming:false`). It emits `agent-upserted` with `isRunning:true`, and again with `false` at the end of the turn.

#### Cards: approvals, forms, widgets, secrets
| Method | Request | Response | Tag |
|---|---|---|---|
| `respondToWidget` | `{ agentId, entryId, value }` | `null` | R |
| `dismissWidget` | `{ agentId, entryId }` | `null` | R |
| `resolveAutoReviewApproval` | `{ agentId, entryId, decision:"allow"\|"deny"\|"always" }` | `null` | R |
| `resolveLocalToolPermission` | `{ agentId, entryId, decision:"allow-once"\|"deny"\|"always" }` | `null` | R |
| `resolveConnectorGrant` | `{ agentId, entryId, decision }` | `null` | R |
| `resolveVirtualCardApproval` | `{ agentId, entryId, decision }` | `null` | R |
| `submitUserForm` | `{ agentId, entryId, values: Record<string, unknown> }` | `null` | R |
| `dismissUserForm` | `{ agentId, entryId }` | `null` | R |
| `submitSecret` / `storeSecret` | `{ agentId, entryId, value }` | `null` | R |
| **`resolveApproval`** | `{ agentId, entryId, approvalType, decision }` | — | **N**: native facade that dispatches on `approvalType` (§6.2) to the matching wire method: `auto-review-approval`→`resolveAutoReviewApproval`, `local-tool-permission`→`resolveLocalToolPermission`, `connector-grant`→`resolveConnectorGrant`, `virtual-card-approval`→`resolveVirtualCardApproval`. |
| **`submitForm`** | `{ agentId, entryId, values }` | — | **N**: alias of `submitUserForm`. |

"Always allow" scope (product rule): the same concrete action on the same Bot, for 24 h. Approval cards expire after 30 min by default (Host-configurable).

#### Attachments
| Method | Request | Response | Tag |
|---|---|---|---|
| `uploadAttachmentChunk` | `{ agentId, uploadId (UUID, per file), filename, offset, totalSize, bytesBase64 }` | `{}` for an intermediate chunk; `{ committedPath }` once `offset+len == totalSize` | O |
| `uploadAttachment` | `{ agentId, filename, bytesBase64 }` (single shot) | `{ path }` | O |
| `readAttachmentChunk` | `{ agentId, path, offset, length (≤4 MiB, default 64 KiB) }` | `{ bytesBase64, totalSize, mime }` | O |
| `readAttachmentImage` | `{ path }` | `{ dataUrl }` | O |
| `readAttachmentText` | `{ agentId, path, maxBytes? }` | `{ text, truncated }` | R |

Rules: the limit is 25 MiB per file, or 200 MiB for video extensions (`mp4 mov webm mkv avi m4v mpeg mpg ogv`). Over the limit returns `413`. `filename` is ≤220 characters, must not be `.` or `..`, and must not contain `/ \` or control characters. The client chunk size is recommended at 512 KiB. Chunks are sent sequentially; reassembly is ordered by offset. A chunk beyond `totalSize` returns `400`. Paths containing `..` return `403`. Committed paths look like `/data/runtime/host-data/agents/<agentId>/attachments/<file>`. They are opaque: never parse them, only echo them back.

#### Host settings and status
| Method | Request | Response | Tag |
|---|---|---|---|
| `getHostSettings` | `{}` | `HostSettings` (below), scoped to the user | O |
| `setHostSettings` | partial `HostSettings` | the full `HostSettings`; emits `host-settings {fields:string[]}` | O |
| `getHostStatus` / `getHostCapabilities` | `{}` | `{ hostVersion, latestHostVersion, hostUpdateAvailable, isBusy, capabilities:string[] }`. Known capability strings: `orderedReplicasV1`, `sendAcceptanceV1`, `windowedTranscript`. | O |
| `setWindowFocused` | `{ focused:boolean }` | `null` | O |
| `getTrays` | `{}` | `Tray[]` | O |
| `dismissTray` | `{ id }` | `null` | O |
| `clearTrays` | `{}` | `null` | O |
| `getAsyncTasks` | `{ id? }` | `AsyncTask[]` | O |

`HostSettings` (O):
```jsonc
{
  "notifications": { "isEnabled": false },
  "mcpCustomInstructions": {}, "mcpCustomInstructionsByServerId": {},
  "mcpDisabledToolsByServerId": {}, "mcpHeldAccountScopes": [], "mcpBoxServers": [],
  "autoReviewInstructions": { "isEnabled": false, "allowInstructions": [], "blockInstructions": [] },
  "localToolPermission": "ask",          // "always" | "ask" | "never"
  "webauthnProxyEnabled": true,
  "pinnedAgentIds": [],                   // user-scoped
  "sidebarSections": [],                  // user-scoped: [{ id, name, agentIds:[] , collapsed? }]
  "userTimeZone": "Asia/Shanghai",        // user-scoped (IANA)
  "userTimeZoneOverride": false,          // user-scoped
  "hasSeenOnboarding": true
}
```
Members (non-admin) may write only `pinnedAgentIds`, `sidebarSections`, `userTimeZone` and `userTimeZoneOverride`.

#### Bot computer (Forever Box)
| Method | Request | Response | Tag |
|---|---|---|---|
| `getForeverBoxStatus` | `{ id }` | `ForeverBoxStatus` | O |
| `ensureForeverBox` | `{ id }` (may take up to 60 s) | `ForeverBoxStatus` | O |
| `handBackForeverBox` | `{ id }` | `null` | R |
| `updateForeverBox` | `{}` (admin) | `null` | R |

`ForeverBoxStatus` = `{ agentId, state:"running"|"starting"|"stopped"|"error", vncUrl, windows:[{windowIndex, vncUrl}], imageUpdateAvailable, hostVersion, hostUpdateAvailable, handoff:null|{…} }` (O). `vncUrl` points at `/vnc/desktop/vnc.html?path=vnc/desktop/websockify%3Fticket%3D…&autoconnect=1&resize=remote` (§9).

#### Automations, workflows and tasks
| Method | Request | Response | Tag |
|---|---|---|---|
| `getAgentAutomations` | `{ id }` | `Automation[]`: `{ id, name, cron, enabled, prompt, lastRunAt?, nextRunAt?, webhook? }` | R |
| `createAgentAutomation` / `updateAgentAutomation` | `{ id, automation }` | `Automation` | R |
| `deleteAgentAutomation` / `runAgentAutomationNow` / `setAgentAutomationEnabled` | `{ id, automationId, enabled? }` | `null` | R |
| `listAllAutomations` | `{}` | `Automation[]` with `agentId` | R |
| `getAutomationWebhookCredential` | `{ id, automationId }` | `{ url, secret }`, shown once | R |
| `getAgentWorkflows` | `{ id }` | `Workflow[]`: `{ id, name, publishedByCurrentUser }` | O |
| `publishSkill` / `resyncPublishedSkill` / `unpublishSkill` | `{ workflowId }` (admin) | `{ ok:true }` | O |
| `getAgentTodos` | `{ id }` | `{ items:[{ id, text, done }] }` | R |
| `getSubagents` | `{ id }` | `{ items:[{ id, name, status }] }` | R |
| `getAgentTasks` / `markAgentTaskDone` / `markAgentTaskRead` / `setAgentTaskPinned` | `{ agentId, taskId?, … }` | | R |

#### Voice calls
| Method | Request | Response | Tag |
|---|---|---|---|
| `getVoiceCall` | `{ id }` | `{ active:boolean, callId?, startedAt? }` | R |
| `recordVoiceCall` | `{ record:{ agentId, callId, startedAt, endedAt, transcript? } }` | `null` | R |
| `setVoiceCallPresence` / `nudgeVoiceCall` | `{ id, … }` | `null` | R |

#### Local application bridge
| Method | Request | Response | Tag |
|---|---|---|---|
| `localApplicationRpc` | `{ action:string, …payload }` | action-specific | R. **Host-only**: devices never call it directly. The `/local/*` routes call it on the device's behalf. Known actions: `rokbot.context.overview`, `rokbot.context.inspect`, `rokbot.context.compact`, `rokbot.task-progress.list`, `rokbot.task-progress.get`, `rokbot.proactive.trigger`, … |

---

## 3. `/local/*` device routes

All routes require bearer auth. `R*` = route observed, client call site observed.

| # | Method & path | Request | Response | Tag |
|---|---|---|---|---|
| 1 | `GET /local/status` | — | `{ ok, initialized, needsModel, canConfigureModel, hostVersion, defaultMachineId }` | O |
| 2 | `GET /local/model` | header `x-rokbot-admin-password?` | `{ ok, config:ModelConfigPublic, configured, needsModel, routingMigrated, reload:{revision,status,error,updatedAt}, canConfigureModel }`; `403` when not authorised | O |
| 3 | `PUT /local/model` | `ModelConfig` (`version:1`, ≥1 provider, ≥1 profile, `defaultRoute.profileId`); optional `migrateLegacyRouting:true` | as GET. `400` invalid; `409` legacy routing needs confirmation | O |
| 4 | `POST /local/model/catalog` | `{ providerId? \| provider? }` | `{ ok, models:[{ id, efforts[], source:"provider"\|"reference", contextWindowTokens, summaryThresholdTokens }] }` | O |
| 5 | `POST /local/model/test` | `{ profileId? }` or a full config | `{ ok, profileId, model, reply, latencyMs, message }` | O |
| 6 | `POST /local/model/reload/force` | `{}` (admin only) | `202 { ok, reload }` | O |
| 7 | `GET /local/context/overview` | — | `{ ok, items:[ContextInspection] }` | R* |
| 8 | `GET /local/context/:agentId?includeItems=0\|1&category=all` | — | `ContextInspection` `{ agentId, usedTokens, contextWindowTokens, remainingTokens, breakdown, compaction, items? }` | R* |
| 9 | `POST /local/context/:agentId/compact` | `{ force?:boolean=true }` (limit 6 per 10 min) | `{ …result, interruptedActiveRun?, snapshot?, message }` | R* |
| 10 | `POST /local/suggestions` | `{ agentId, lastEntryId?, locale?, requestId? (≤64, [A-Za-z0-9_.:-]), prefetch?, recentMessages? }` | `200 { enabled, aiEnabled, quickPhrases:[{id,text}], aiSuggestions:string[≤3], frequentSuggestions, completionCandidates, learningEnabled, localCompletionEnabled, suggestions:string[], items:[{type:"phrase"\|"ai"\|"frequent", id?, text}], source:"model"\|"phrases-only"\|"empty"\|"disabled"\|"fallback", cached, lang, agentId, requestId, historyId }`. With `prefetch:true` it returns `202 { accepted, agentId, requestId }` | O |
| 11 | `POST /local/suggestions/complete` | `{ agentId, text, locale?, recentMessages? }` | `{ enabled, text, completion, source:"model"\|"disabled"\|"too-short"\|"empty", cached, lang? }`. The client must cancel the previous request on every keystroke. | O |
| 12 | `GET /local/suggestions/settings` | — | `{ enabled, aiEnabled, completionEnabled, learningEnabled, localCompletionEnabled, quickPhrases, updatedAt }` | O |
| 13 | `PUT /local/suggestions/settings` | partial of the above | full settings | O |
| 14 | `GET /local/suggestions/phrases` | — | `{ ok, quickPhrases, updatedAt }` | O |
| 15 | `POST /local/suggestions/phrases` | `{ text }` | `{ ok, phrase, quickPhrases }` | O |
| 16 | `PUT\|PATCH /local/suggestions/phrases/:id` | `{ text }` | `{ ok, quickPhrases }` | O |
| 17 | `DELETE /local/suggestions/phrases/:id` | — | `{ ok, quickPhrases }` | O |
| 18 | `PUT\|POST /local/suggestions/phrases/reorder` | `{ ids:string[] }` | `{ ok, quickPhrases, updatedAt }` | O |
| 19 | `POST /local/suggestions/feedback` | `{ agentId, action:"tap"\|"dismiss", text, shown:string[] }` | `{ recorded:boolean }` | O |
| 20 | `GET /local/suggestions/habits` | — | `{ items:[…] }` | R |
| 21 | `DELETE /local/suggestions/habits` · `POST /local/suggestions/habits/clear` | — | `{ cleared:true }` | O |
| 22 | `GET /local/messages?agentId=&limit=` | — | `{ ok, agentId, messages: DeletableMessage[] }` | O |
| 23 | `POST /local/messages/list` | `{ agentId, limit (1..500, default 200) }` | same as #22 | O |
| 24 | `POST /local/messages/delete` | `{ agentId, ids: string[1..500] }` | `{ ok, agentId, deletedIds, remainingCount }`. Emits `transcript{type:"snapshot"}` and `agents`. | O |
| 25 | `GET /local/files?agentId=` | — | `{ files:[{name,path,sizeBytes,contentType,updatedAtMs,etag}], totalBytes, canEdit }` | O |
| 26 | `POST /local/files` | `{ agentId, fileName, contentType?, base64 }` (≤20 MiB per file, ≤100 MiB and ≤100 files per Bot) | `{ ok, file }` | O |
| 27 | `DELETE /local/files` | `{ agentId, name }` | `{ ok }` | O |
| 28 | `GET /local/files/content?agentId=&name=` | — | raw bytes, `Content-Disposition: attachment`, `CSP: sandbox` | O |
| 29 | `GET /local/canvases?agentId=` | — | `{ canvases: CanvasView[] }` | O |
| 30 | `GET /local/canvases/:id` | — | `{ canvas }` | O |
| 31 | `DELETE /local/canvases/:id` | — | `{ ok, canvasId }` | O |
| 32 | `POST /local/canvases/:id/visibility` | `{ visibility:"private"\|"public" }` | `{ canvas }`; `403` when public sharing is disabled for the user | O |
| 33 | `POST /local/canvases/:id/link` | `{}` | `{ canvas }` (new public token) | O |
| 34 | `GET /local/plugins` | — | `{ ok, machines:[{ machineId, hostname, platform, connected, plugins:[Plugin] }] }` | O |
| 35 | `GET /local/plugins/marketplace?q=&category=` | — | `{ ok, items:[…], categories? }` | O |
| 36 | `POST /local/plugins/marketplace/install` | `{ machineId?, pluginId, registryUrl? }` | `{ ok, id }` | O |
| 37 | `POST /local/plugins/marketplace/uninstall` | `{ machineId?, pluginId }` | `{ ok }` | O |
| 38 | `POST /local/plugins/marketplace/toggle` | `{ machineId?, pluginId, enabled }` | `{ ok }` | O |
| 39 | `GET\|POST /local/plugins/marketplace/registries` | POST `{ url, name? }` | `{ ok, registries }` | O |
| 40 | `POST /local/plugins/marketplace/registries/remove` | `{ url }` | `{ ok, registries }` | R |
| 41 | `POST /local/plugins/ui-ticket` | `{ pluginId }` | `{ ok, ticket, url:"/plugin-ui/<id>/?ticket=…", expiresAt }` | O |
| 42 | `POST /local/plugins/:machineId/:pluginId/command` | `{ command (1..160 chars), args }` | `{ ok, data }` | O |
| 43 | `GET /local/plugins/events` (SSE) | — | plugin events stream (§7.4) | R |
| 44 | `GET /local/profile` | — | `{ displayName, avatarDataUrl, updatedAtMs }` | O |
| 45 | `PUT /local/profile` | `{ displayName?, avatarDataUrl: data-url(png\|jpeg\|webp) \| null }`. **`avatarDataUrl` is required** (it may be null). | profile | O |
| 46 | `GET /local/profile/avatar` | — | image bytes | R |
| 47 | `POST /local/account/password` | `{ currentPassword, newPassword }` | `{ ok }` | R |
| 48 | `GET /local/usage?timeZone=&period=today\|7d\|30d` | — | `{ total, input, output, cacheRead?, cacheWrite?, reasoning?, period, periods?, timeZone, … }` | O |
| 49 | `GET /local/usage/report?timeZone=&range=today\|7d\|30d\|all\|custom&from=&to=&model=&provider=&profile=&kind=&agent=&status=&offset=&limit=&export=csv` | — | usage report object. `400` on a bad time zone; `404` on Hosts without the report | O |
| 50 | `GET /local/computers` | — | `{ available, computers:[{ id, label, connected, platform, updatedAtMs?, capabilities?:["gui",…], localToolPermission? }] }` | O |
| 51 | `GET /local/device` | — | `{ deviceId, name, kind, pushCapable, push }` | O |
| 52 | `PUT /local/device` | `{ name?, kind?, bundleId?, appVersion?, pushCapable?, push?:{ provider:"apns"\|"bark"\|"ntfy"\|"unifiedpush"\|"webhook"\|"fcm"\|"none", barkUrl?, fcmToken?, ntfyUrl?, endpoint?, webhookUrl?, … } }`. Provider-specific URL or token required (`400`). | as GET | O |
| 53 | `POST /local/device/push/test` | `{ agentId?, bypassForeground?=true }` | `{ ok, delivered, suppressed, reason?, provider?, notificationId }` | O |
| 54 | `POST /local/device/revoke` | `{}` | `{ ok, deviceId }`. The token becomes invalid immediately. | R |
| 55 | `GET\|PUT /local/notification-settings` | PUT `{ frequency:"every-reply"\|"task-complete" }` | `{ frequency }` | O |
| 56 | `GET /local/notification-settings/events` (SSE) | — | settings-change stream | R |
| 57 | `POST /local/audio/transcriptions` | `{ audioBase64, mimeType (default audio/wav), language? }` (timeout 125 s) | `{ text, duration, language }` | O |
| 58 | `POST /local/audio/speech` | `{ text, voiceId?, agentId? }`. `Accept: application/json` selects JSON. | audio bytes with their `Content-Type`, **or** `{ audio: base64, mimeType }` | R |
| 59 | `POST /local/voice/session` | `{ agentId, audioProcessing:"legacy"\|"native-aec-v1" }` | `{ clientSecret (43-char b64url), websocketUrl, model, expiresAtUnixSeconds }` (60 s, single use; `429` when >64 pending) | O |
| 60 | `GET /local/voice/status` | — | `{ enabled, configured, activeSessions }` | O |
| 61 | `GET /local/voice/options` | — | `{ voices:[{ id, name, language? }], speeds?:number[], defaults }` | R* |
| 62 | `PUT /local/voice/preference` | `{ agentId, voice:{ voiceId?, speed? } }` | `{ ok, voice }`. Applies from the next spoken reply. | R* |
| 63 | `POST /local/voice/replay` | `{ agentId, speaker, text, voice? }` | `{ audio, mimeType }` | R* |
| 64 | `GET /local/voice/realtime` (WebSocket) | §8 | | O |
| 65 | `POST /local/avatar/generate` | `{ prompt, style?, agentId? }` | `{ imageBase64 \| dataUrl }`. Failure: header `x-rokbot-avatar-failure: invalid\|…` + `{ error:{ error } }` | O |
| 66 | `GET /local/tasks/overview` | — | `{ ok, items:[TaskProgress] }` | R* |
| 67 | `GET /local/tasks/:agentId` | — | `{ ok, snapshot:TaskProgress\|null }` | R* |
| 68 | `POST /local/tasks/:agentId/mutate` | `{ op, taskId?, … }` | `{ ok, snapshot }` | R* |
| 69 | `POST /local/tasks/:agentId/nudge` | `{ message? }` | `{ ok }` | R* |
| 70 | `GET\|PUT /local/proactive/settings` | PUT partial settings | `ProactiveSettings` | R* |
| 71 | `GET /local/proactive/history?limit=&agentId=` | — | `{ ok, items:[…] }` | R* |
| 72 | `POST /local/proactive/:agentId/trigger` | `{ … }` (timeout 90 s, 10/min) | trigger result | R* |
| 73 | `GET /local/speedtest/ping` | — | `{ ok:true, at }` | R |
| 74 | `GET /local/speedtest/download?bytes=N` | — | N incompressible bytes | R |
| 75 | `POST /local/speedtest/upload` | raw body | `{ bytes, ms }` | R |
| 76 | `GET /local/updates/fetch?url=` | — | proxied artifact bytes (`502` on fetch failure) | O |
| 77 | `GET /local/updates/:platform.json` | — | update manifest; `404` if none published | O |
| 78 | `GET /local/updates/files/:platform/:file` | — | artifact bytes, `Accept-Ranges: bytes` | O |
| 79 | `GET /local/migrate` · `POST /local/migrate/tokens` · `DELETE /local/migrate/tokens/:id` · `GET /local/migrate/prompt?scope=single\|all&…` · `GET\|DELETE /local/migrate/packages/:id` · `POST /local/migrate/packages/:id/import` | various | JSON objects | R* |
| 80 | `GET\|POST /local/connectors[/…]` | various | connector list or details (MCP connectors) | R |
| 81 | `POST /local/mobile-rpc/:Method` | method args | method result (connector or marketplace RPCs: `ListMarketplaces`, `GetEffectiveUserPlugins`, `InstallUserPlugin`, `GetAvailableMcpServers`, `ListSandMcpTools`, `Get/SetRokBotMcpToolPermissions`, `CheckHttpMcpStatus`, `ValidateMcpOAuthTokens`, `CompleteMcpOAuth`, …) | O |
| 82 | `POST /local/app-intents/:Method` | method args | `ListRokBotAgents`, `UpdateRokBotAgent`, `SendRokBotUserMessage`, `GetRokBotSendStatus`; `404` unknown | O |

`DeletableMessage` (O): `{ id, kind:"message"|"send-message"|"agent-message"|"user-attachment", role:"user"|"assistant", text (≤500, normalised whitespace, fallback "[消息]"), timestampMs, senderName? }`. Media placeholders: `[图片]` image, `[视频]` video, `[语音]` audio, `[附件]` file. A filename may follow the placeholder. Newest first. Entries of the kinds in §6.4 "non-deletable" are never listed.

---

## 4. `/admin/api/*` (admin console, session-cookie auth)
Admin routes use a browser session from `POST /admin/api/login` / `POST /admin/api/logout` and `GET /admin/api/session`, not device bearer tokens. Native clients **SHOULD NOT** call them. Device-side equivalents exist under `/local/*`. The surface is listed for completeness (R):

| Area | Routes |
|---|---|
| Session / setup | `login`, `logout`, `session`, `setup`, `status`, `users`, `invites`, `pairing-keys`, `devices/deduplicate`, `tenant-settings` |
| Model | `model`, `model/catalog`, `model/classify`, `model/observed/clear`, `model/policy`, `model/resolve`, `model/routing-log`, `model/sync-contexts`, `model/sync-settings`, `model/test` |
| Bot | `context`, `prompts`, `skills`, `tasks`, `proactive`, `auto-approve[/…]`, `auto-compaction`, `harness` |
| Suggestions | `suggestions/settings`, `suggestions/phrases[/reorder]`, `suggestions/habits[/clear]` |
| Computers | `boxes`, `execution`, `execution/test`, `execution/instabox`, `vnc/viewer`, `network[/link\|/qr\|/test]`, `federation[/accept\|/invitation]` |
| Integrations | `apps[/…]`, `connectors[/…]`, `plugins[/preview]`, `webhooks[/events]`, `web-services[/test]`, `media`, `sharing[/import\|/preview\|/skills]` |
| Voice / speech | `voice[/test\|/voices]`, `speech[/test]` |
| Notifications | `notifications[/test]`, `notification-settings`, `push` |
| System | `diagnostics`, `backup[/export\|/preview\|/restore\|/summary]`, `migrate[/…]`, `updates[/publish\|/settings\|/signing-key\|/upload]`, `usage[/report]`, `profile`, `web-client[/open]` |

---

## 5. Shared data shapes

```ts
type ModelConfig = {
  version: 1;
  providers: { id: string; name: string; apiFormat: "openai" | "openai-responses" | "anthropic"; baseUrl: string; apiKey?: string /* write-only */; hasApiKey?: boolean /* read-only */ }[];
  profiles: { id: string; name: string; providerId: string; model: string; efforts?: string[]; contextWindowTokens?: number; summaryThresholdTokens?: number }[];
  defaultRoute: Route | null;
  botRoutes: Record<string /*agentId*/, Route>;
  scenarioRoutes: Partial<Record<"suggestions" | "compaction" | "memory" | "autoReview" | "subagent" | "automation", Route>>; // 6 scenarios
};
type Route = { profileId: string; effort: "default" | string; fallbacks: { profileId: string; effort?: string }[] /* ≤8 */ };
```
API keys are **write-only**. Reads return `hasApiKey`. A PUT that omits `apiKey` keeps the stored key.

`Plugin` (O): `{ id, name, description, icon, category, version, experimental, thirdParty?, removable?, enabled, available?, running, hasUi, ui?:{ path, title }, engines? }`.

`Notification` (O): `{ id, type, agentId, title, body, createdAt (ISO), deepLink:"rokbot-local://agent/<agentId>" }`.

---

## 6. Transcript entries

### 6.1 Common envelope
Every entry is a JSON object discriminated by `kind`.

| Field | Type | Tag | Notes |
|---|---|---|---|
| `kind` | string | O | Discriminator. Unknown kinds **must** be preserved and rendered as nothing (forward compatibility). |
| `id` | string | O | Unique within the Bot. Stable across `appended` and `updated`. |
| `seq` | number | O | Monotonic per Bot. Used for paging (`beforeSeq`). |
| `timestampMs` | number | O | Falls back to `createdAtMs`. |
| `batchId` | string? | O | Groups the attachments and text of a single send. |
| `clientNonce` | string? | O | Echo of the `sendPrompt` nonce. Used to reconcile optimistic bubbles. |
| `requestId` | string? | O | Model request that produced the entry. |
| `branched` | boolean? | O | `true` means a superseded branch; hide it from chat. |
| `author` | `{ id, name, kind? }`? | O | Group chats: the speaking member. |
| `replyTo` | string? | O | Entry id being quoted or replied to. |
| `senderName` | string? | O | Display override. |

### 6.2 The 14 entry kinds

| # | `kind` | Wire status | Payload fields (besides the envelope) | Chat rendering |
|---|---|---|---|---|
| 1 | `message` | wire (O) | `role:"user"\|"assistant"\|"system"`, `content:string`, `isStreaming?`, `channel?` (off-chat when it starts with `voice:`, `meeting:` or `meeting-request:`), `fromAgent?`, `toAgent?:{kind:"agent"\|"cloud-agent"\|…, id}`, `message?` (card), attachment arrays (`attachments\|selectedImages\|images\|media\|files`) | User or assistant bubble. `system` is hidden. A message with `fromAgent` is hidden unless it is shown as sent to another agent. |
| 2 | `send-message` | wire (O) | `message:{ type, content?, text?, title?, caption?, channel?, …card fields }`, `streaming:boolean`, `respondedValue?`, `widgetDismissed?`, `formResolution?`, `credentialResolution?` | Bot output. `message.type` selects the renderer: `text`, `widget`, `user-form`, approval types (see the `approval` row), `credential-request`, media. |
| 3 | `agent-message` | wire (O) | `role`, `content`, `message?` | Inter-agent or group message shown in chat. |
| 4 | `user-attachment` | wire (O) | `file_path`, `file_name`, `mimeType?` (or `mime_type`/`type`) | User attachment tile. Images are fetched via `readAttachmentImage`, others via `readAttachmentChunk`. |
| 5 | `reasoning` | wire (O) | `text \| content`, `isStreaming?`, `durationMs?` | Collapsible "Thinking". Not deletable. Legacy alias `thinking`. |
| 6 | `tool-call` | wire (O) | `toolCallId`, `name`, `input:object`, `status?:"running"\|"done"\|"error"` | Compact tool row. Not deletable. |
| 7 | `tool-result` | wire (O) | `toolCallId`, `output:string\|object`, `isError?` | Attached to its tool-call row. |
| 8 | `approval` | **N** (normalised) | `approvalType` (one of `auto-review-approval`, `local-tool-permission`, `connector-grant`, `virtual-card-approval`, `meeting-join-consent`, `cookie-origin-approval`, `publish-approval`, `x-money-challenge`, `credential-request`), `status:"pending"\|"approved"\|"denied"\|"expired"`, `title`, `subtitle?`, `detail?` (command or code), `expiresAtMs?`, `actions:[{id:"deny"\|"allow-once"\|"always", label}]` | Approval card. **Wire form**: `send-message` whose `message.type ∈ approvalType`; the state field is `message.approval` for the first five types, `message.ask` for `local-tool-permission` and `connector-grant`, `message.challenge` for `x-money-challenge`, and `message.credentialRequest` + `credentialResolution` for credential requests. Each of those carries `{status, expiresAtMs\|expiresAt}`. `@rokbot/protocol` MUST normalise the wire form into this view. |
| 9 | `form` | **N** (normalised) | `formType:"widget"\|"user-form"`, `prompt`, `fields?:[{id,label,type,options?,required?}]`, `options?`, `resolved:boolean`, `value?` | Question card. **Wire form**: `send-message` with `message.type:"widget"` (`message.widget.prompt`, `respondedValue`, `widgetDismissed`) or `"user-form"` (`formResolution`). |
| 10 | `handoff` | **N** | `reason`, `target:"box"\|"user"`, `vncUrl?`, `resolved:boolean` | "Take over the computer" banner. Wire signal: `AgentSummary.awaitingUserResponse` plus a status entry. |
| 11 | `subagent` | **N** | `subagentId`, `name`, `status:"running"\|"done"\|"error"`, `summary?` | Collapsible sub-agent row. Wire source: `getSubagents` plus status entries. |
| 12 | `context-compaction` | wire (O) | `summary?`, `tokensBefore?`, `tokensAfter?`, `forced?` | Thin divider: "Context compacted". |
| 13 | `turn-started` | wire (O) | `turnId?`, `requestId?` | Invisible. Drives the "running" indicator. |
| 14 | `turn-ended` | wire (O) | `turnId?`, `status?:"completed"\|"interrupted"\|"error"`, `error?` | Invisible. Ends the running state and shows an error chip if needed. |

Other kinds seen on the wire that clients must tolerate and **not render**: `request-id`, `thinking`, `status`, `memory-extraction`, `introduction-pending`, `runner-event`.

### 6.3 Pending-action derivation (list arrangement)
The `pendingAction` of a conversation is the **newest** card the user can still act on. Scan the chat entries (as defined in §2.2 `lastMessageAt`) from newest to oldest:
1. A user turn (`user-attachment`, or a `message` with role `user`), or a widget that has been answered or dismissed, **settles** every question above it.
2. An approval-type `send-message` whose state is `status:"pending"` and not past its deadline gives `{kind:"approval", since, entryId}`.
3. A `widget` or `user-form` that is open (widget: has a non-empty `prompt`, no `respondedValue`, not dismissed; form: no `formResolution`), not settled, and not **superseded** gives `{kind:"question"}`. A question is superseded when a later Bot chat message arrives more than 120 s after it.
4. Otherwise the result is `null`.

The Host computes this server-side and caches it for 1.5 s. Clients MAY recompute it locally from the tail (`TRANSCRIPT_TAIL_LIMIT = 48`) for instant updates.

### 6.4 Deletability
Deletable kinds are `message` (role user or assistant), `send-message`, `agent-message` and `user-attachment`. The following kinds are never deletable from the UI: `request-id, tool-call, tool-result, reasoning, thinking, status, context-compaction, memory-extraction, introduction-pending, runner-event, turn-started, turn-ended`, plus `message` with role `system`.

---

## 7. Server-Sent Events

### 7.1 `GET /events?channels=a,b,c`
- Headers: `Authorization`, optional `Last-Event-ID`, `x-sand-slim-avatars: 1`.
- Response: `200 text/event-stream; charset=utf-8`, `Cache-Control: no-store`, `X-Accel-Buffering: no`.
- `channels` is a comma-separated allow-list. When it is absent or empty, every channel is delivered.
- The stream starts with `retry: 1000`, then an initial `box-disk-pressure` frame if subscribed (`payload:null` = OK).
- Keepalive: a comment line (`:ping` or `: heartbeat`) every ≈15 s. **The client treats 45 s of silence as a dead connection.**
- Frame format:
```
id: <uuid>
data: {"channel":"<name>","payload":{…}}

```
- **Resume**: on reconnect, send `Last-Event-ID: <last id seen>`. The Host MAY replay missed frames. If it cannot, it sends fresh `agents` and `transcript.snapshot` state, and the client MUST then re-fetch `listAgents` and the open chat's tail. Clients must apply frames idempotently, keyed by entry `id` and agent `id`.
- **Reconnect policy (normative for `SseStreamClient`)**: exponential backoff starting at the server `retry` value (default 1 s), factor 2, full jitter, capped at 30 s. Reset after a stream stays healthy for 60 s. Pause while the app is backgrounded on mobile, except for the notification stream (§7.3). Fire immediately on a network-change event.

### 7.2 Channels

| Channel | Payload | Tag | Client action |
|---|---|---|---|
| `agents` | `{ agents: AgentSummary[], activeAgentId }` | O | Replace the roster. |
| `agent-upserted` | `{ agent: AgentSummary, activeAgentId }` | O | Upsert one row and re-arrange groups. |
| `agent-deleted` | `{ id }` | O | Remove the row, drop its draft and snapshot, close its chat if open. |
| `transcript` | `{ type:"appended", agentId, entry }` · `{ type:"updated", agentId, entry }` · `{ type:"snapshot", activeAgentId, entries }` · `{ type:"removed", agentId, entryIds }` (N, tolerate) | O | Append, replace by `id`, or replace the whole list. Note that a **snapshot names its Bot in `activeAgentId`**, not `agentId`. |
| `host-settings` | `{ fields: string[] }` (current) or a full `HostSettings` (legacy) | O | If you receive `fields`, call `getHostSettings`. |
| `box-disk-pressure` | `null \| { level:"warn"\|"critical", freeBytes, totalBytes }` | O | Show or hide the banner. |
| `forever-box` | `{ agentId, state, … }` | R | Update the computer status. |
| `automations` | `{ agentId, … }` | R | Invalidate `getAgentAutomations`. |
| `workflows` | `{ agentId, … }` | R | Invalidate `getAgentWorkflows`. |
| `outline` | `{ agentId }` | R | Invalidate the outline. |
| `todos` | `{ agentId, items? }` | R | |
| `reasoning` | `{ agentId, entryId, delta }` | R | Stream text into a reasoning entry. |
| `task-progress` | `{ agentId, snapshot }` | R | Progress chip on the row and in chat. |
| `voice-call-nudge` | `{ agentId, … }` | R | |
| `mcp-servers`, `mcp-auth` | `{ … }` | R | Refresh connector UI. |
| `messages-grants` | `{ … }` | R | |
| `teach-recording` | `{ agentId?, state }` | R | |
| `tray` | `{ trays? }` | R | Refresh `getTrays`. |
| `cloud-agent-update` | `{ … }` | R | |
| `voice-call-stream` | — | O | **Never delivered to devices** (filtered by the gateway). |
| Legacy (mock-only, tolerate) | `coordinator-transport-state {state}`, `transport-connected {generation}`, `agent-run`, `agent-transcript`, `agent-state` | O | Ignore or log. |

Per-user scoping: in multi-user Hosts, frames naming Bots the user cannot access are dropped. `agents` is narrowed, and `host-settings` is scoped (pinned and section ids filtered).

### 7.3 `GET /notifications/events`
- Header `x-rokbot-foreground: 1` while the app is visible. The Host then suppresses OS push for this device and sends the notification only on this stream.
- Frame:
```
id: <notificationId>
event: notification
data: {"id":"…","type":"reply|task-complete|test|…","agentId":"…","title":"…","body":"…","createdAt":"ISO","deepLink":"rokbot-local://agent/<id>"}

```
- Heartbeat `: heartbeat` every 15 s. Resume with `Last-Event-ID`.
- `GET /notifications` returns the history as `Notification[]`.

### 7.4 Other SSE streams
`GET /local/plugins/events` (plugin lifecycle) and `GET /local/notification-settings/events` (settings changes) use the same framing (`id:` + `data:` JSON). The payload is shaped like the matching GET response.

---

## 8. Realtime voice: `GET /local/voice/realtime` (WebSocket)
1. Call `POST /local/voice/session` to get `{ clientSecret, websocketUrl, expiresAtUnixSeconds }`.
2. Open a WebSocket to `websocketUrl` with subprotocol **`xai-client-secret.<clientSecret>`**. Exactly one such protocol is allowed; the secret is 43 base64url characters.
   - `401` missing or expired credential (single use, 60 s TTL) · `409` the device already has an active call · `404` wrong path.
3. Frames are **JSON text only**. A binary frame produces `error` and the socket is closed.

Server → client events (O): `session.created {session:{id, audio:{input:{format:{type:"audio/pcm",rate:24000}}, output:{…}}, turn_detection:{type:"server_vad", silence_duration_ms:700}}}`, `conversation.created {conversation:{id}}`, `session.updated`, `input_audio_buffer.speech_started {item_id, audio_start_ms}`, `input_audio_buffer.speech_stopped {item_id, audio_end_ms}`, `conversation.item.input_audio_transcription.completed {item_id, transcript}`, `response.created {response:{id,status}}`, `response.output_item.added`, `response.audio_transcript.delta {delta}`, `response.audio.delta {delta: base64 PCM16 mono 24 kHz}`, `response.audio.done`, `response.done {response:{id,status}}`, `response.cancelled`, `error {error:{type,code,message}}`. Every event carries `event_id`.

Client → server (O): `session.update {session}`, `input_audio_buffer.append {audio: base64 PCM16 24 kHz}`, `input_audio_buffer.commit`, `response.cancel`, `session.close`.

---

## 9. VNC: `/vnc/*`
- `GET /vnc/<slot>/<asset>`, where `slot ∈ {desktop, fork}`. Allowed assets: `vnc.html`, `vnc_auto.html`, `vnc_lite.html`, `defaults.json`, `mandatory.json`, `package.json`, `app|core|vendor|include/**.{js,css,json,svg,png,gif,jpg,ico,woff,woff2,ttf,mp3,ogg,oga,map}`. Paths containing `.`, `..` or characters outside `[a-zA-Z0-9_.@/-]` return `404`.
- WebSocket upgrade: `GET /vnc/<slot>/websockify?ticket=…[&token=<display>]`. The ticket comes from `vncUrl` (`ForeverBoxStatus`). `token=N` selects a desktop window. Native apps load the viewer as inline HTML with `Origin: null`, which is accepted for `ios` and `android` device kinds.
- The legacy iOS double-slash form `//vnc/<slot>/websockify` is normalised.
- Retry header `x-rokbot-vnc-retry` (43-char value or `ask`) and query `vnc-bridge` are used only by the Host's own bridge page. Clients don't send them.

---

## 10. Box / execution-node protocol
Host ↔ Bot computer. Clients **never** talk to the Box directly; this section is for completeness and for desktop "local execution".

| Element | Value | Tag |
|---|---|---|
| Host internal core URL | `http://127.0.0.1:1340` (env `ROKBOT_INTERNAL_HOST_URL`) | R |
| Execution node health | `GET <node>/health` with `Authorization: Bearer <32–256 char key>`, optional edge `Cookie`, returns `{ protocol:"rokbot-execution/v1", ready:true, services:{…} }` | R |
| Exec | `POST <node>/exec/agent.v1.ControlService/Exec`, body `[{ id, shellStreamArgs:{ command, workingDirectory, stdio:[{case:"stdoutPipe"},{case:"stderrPipe"}] } }]`. The response is NDJSON frames `{ event:{ case:"stdout"\|"stderr"\|…, value:{ data, encoding:"base64" } } }` | R |
| noVNC ports | `6080` (desktop, pinned to display `:1`, no token), `6081` (shared token instance, selects the display via `?token=N`), `16080` / `16081` (alternate desktop / fork) | R |
| VNC display ports | `5900 + N` | R |
| Node URL rules | `http(s)` with no credentials, query or hash. `http` only with `privateNetwork:true`. `tailcat:` links are allowed. | R |
| **Box ports 1337 / 1339 / 14000+** | rokbot-native uses a **new cleanroom boxd protocol**: exec service on 1337, window/GUI service on 1339, fork instances on 14000+N, and a noVNC slot on 6081. The normative definition is `box/PROTOCOL.md` (owned by box). There is no legacy compatibility requirement. | N (see §12) |

Local execution relay (desktop clients): `POST /local-exec/requests` and `POST /local-exec/responses` (R). Shapes are deferred to the desktop wave.

---

## 11. Deep links
| Scheme | Form | Target |
|---|---|---|
| `rokbot-local://agent/<agentId>` | notification tap | Open the chat. |
| `rokbot-local://settings/<anchor>` | in-app | Settings page. |
| `rokbot://app/v1/settings?id=<anchor>` · `sand://app/v1/settings?id=<anchor>` | legacy compat | Settings page. |

Settings anchors (case-insensitive), mapped to a native page: `usage` (aliases `usage-and-billing`, `usage-breakdown`, `personal-usage`, `plan`, `billing`, …) → Usage · `model` → Models · `input-suggestions` → Suggestions · `proactive-interaction` → Proactive · `migrate` → Migrate · `updates` (aliases `update-status`, `update-channel`, `automatic-updates`, …) → Updates · `about` → About · `avatar-style` → Avatar style · `computer`/`computers`/`remote-desktop`/`bot-computer`/`local-execution`/`egress`/… → Computers · `plugins`/`coding-agents`/`cua-driver` → Plugins · `coding-workbench` → Workbench · `notifications` → Push settings · `context` (query `agentId`, `name`; default agent `main`) → Bot context · `connection` → Pairing · `account` → Profile. If the device is unpaired, every target except `about` redirects to Pairing.

---

## 12. Open items (must be resolved before implementation)
| ID | Item | Status |
|---|---|---|
| OI-1 | Box ports **1337 / 1339 / 14000+**: semantics, auth and framing. | **Resolved** (coordinator decision, board #18): defined fresh in `box/PROTOCOL.md`; the Host-side client follows that file. |
| OI-2 | Exact argument shapes of R-tagged RPCs (`markAgentRead`, `markAgentViewed`, `getAgent`, `searchAgents`, `searchMedia`, `getAgentAutomations`, card resolvers). | **Decided** (board #18): schemas stay `.passthrough()`. host's implementation of these shapes becomes the reference for rokbot-native. |
| OI-3 | `transcript.type:"removed"`. | Native extension; Hosts currently send `snapshot` after deletes. |
| OI-4 | `approval` / `form` / `handoff` / `subagent` as native wire kinds. | Clients must accept both the normalised and the wire forms. |

---

## Appendix A — Declared device RPC methods by access class
(Names only: this is the interface surface. Implementations are out of scope.)

**agent** (Bot ownership checked; Bot key in parentheses): getAgentTranscript(id), getAgentTranscriptPage(id), openAgentWindowed(id), getAgentTranscriptWindow(id), openAgentTail(id), getAgentTranscriptTail(id), getAgentThread(id), sendPrompt(agentId), promptAcceptanceStatus(agentId), respondToWidget(agentId), resolveAutoReviewApproval(agentId), resolveLocalToolPermission(agentId), resolveConnectorGrant(agentId), resolveVirtualCardApproval(agentId), dismissWidget(agentId), submitSecret(agentId), storeSecret(agentId), submitUserForm(agentId), dismissUserForm(agentId), sendDraft(agentId), discardDraft(agentId), reactToMessage(agentId), voteFeedback(agentId), getBotTemplateForSourceAgent(sourceAgentId), searchConversation(agentId), openAgent(id), createAgentFromTemplate(agentId), createGroup(memberAgentIds[]), setGroupMembers(id, memberAgentIds[], requesterAgentId), updateAgent(id), seedConversationName(id), deleteAgents(ids[]), duplicateAgent(id), kickstartAgent(id), interruptAgentRun(id), startFreshConversation(id), rollBackConversation(id), confirmCloudAgentPublishProposal(agentId), dismissCloudAgentPublishProposal(agentId), setAgentUnread(id), setAgentHiddenFromSidebar(id), setAgentNotifyOnUpdates(id), setAgentDraftingDisabled(id), setAgentVoice(id), setAgentAvatarBytes(id), getAgentAvatar(id), getAgentNotificationAvatar(id), getAgentTodos(id), getAgentWorkflows(id), createAgentWorkflow(id), updateAgentWorkflow(id), deleteAgentWorkflow(id), runAgentWorkflowNow(id), importAgentWorkflowText(id), importAgentWorkflowUrl(id), getConversationOutline(id), readMainAgentContext(id), readVoiceCallSentMessages(id), nudgeVoiceCall(id), recordVoiceCall(record.agentId), setVoiceCallPresence(id), getVoiceCall(id), readMcpAppResource(agentId), callMcpAppTool(agentId), getSubagents(id), getAsyncTasks(id), getAgentChannels(id), connectChannel(id), disconnectChannel(id), refreshChannel(id), getAgentAutomations(id), getAgentTasks(agentId), markAgentTaskDone(agentId), markAgentTaskRead(agentId), setAgentTaskPinned(agentId), dismissAgentSuggestions(agentId), getAutomationWebhookCredential(id), runAutomationWebhook(id), setAgentAutomationEnabled(id), createAgentAutomation(id), updateAgentAutomation(id), deleteAgentAutomation(id), runAgentAutomationNow(id), rerunAutomationFromCard(id), acceptAutomationSuggestion(id), startTeachRecording(agentId), stopTeachRecording(agentId), confirmTeachLearningPrompt(agentId), uploadAttachment(agentId), uploadAttachmentChunk(agentId), readAttachmentText(agentId), readAttachmentChunk(agentId), refreshMcp(completion.requestingAgentId), getForeverBoxStatus(id|agentId), ensureForeverBox(id|agentId), handBackForeverBox(id|agentId). Also observed from clients: getAgent(id), markAgentRead(id), markAgentViewed(id).

**open**: resolveMessagesGrants, requestMessagesGrants, awaitMessagesGrants, cancelMessagesGrants, requestWebAuthnCeremony, listBotTemplates, getBotTemplateVersion, getBotTemplateExportPolicy, listAgents, countAgents, searchAgents, searchMedia, createAgent, getCloudAgentInfo, getCloudAgentConversation, stopCloudAgent, getCloudAgentPublishProposals, listCloudAgentPublishedApps, updateCloudAgentPublishApp, getCloudAgentAppSecrets, unpublishCloudAgentPublishApp, createCloudAgentAppsGateTicket, getListenerIntegrations, clearGeneratedRoomNameStamps, previewVoice, skillsCatalog, syncPluginSkills, getPluginSyncStatus, getMcpState, getMcpCatalog, getEffectiveMcpPlugins, getMcpPluginLogo, listMcpServerTools, transcribeAudio, generateAgentAvatarImage, getSkillPublishTargets, hasRestorablePluginListingCopy, resolveSkillPublishTargets, getTrays, dismissTray, clearTrays, listAllAutomations, isGlobalSearchEnabled, isEgressTunnelAvailable, takeTeachLearningPrompts, getTeachRecordingStatus, readAttachmentImage, getHostSettings, listBoxMcpServers, setWindowFocused, getHostStatus.

**user-scoped**: setHostSettings (members are limited to pinnedAgentIds, sidebarSections, userTimeZone and userTimeZoneOverride).

**admin**: publishBotTemplate, deleteBotTemplate, setBotTemplateVisibility, getListenerConnectUrl, completeGithubConnect, installMcpEntry, updateMcpPluginInstall, removeMcpServer, uninstallMcpPlugin, authenticateMcpServer, renameMcpAccount, removeMcpAccount, setMcpCustomInstructions, toggleMcpToolDisabled, publishSkill, resyncPublishedSkill, unpublishSkill, unpublishPluginListing, packSkillForPublish, settleSkillPublish, prepareSkillUnpublish, preparePluginListingUnpublish, setBoxSecrets, getBoxSecretsStatus, carryBoxSecretsToBot, revealBoxCardSecrets, completeMcpOAuth, updateForeverBox, updateHostNow.

**host-only** (never callable from devices; listed so clients don't try): localApplicationRpc, deleteAgent, deliverAgentMessage, importLocalSharedBot, importLocalMigrationBot, importLocalMigrationUserMemory, the credential-broker family, Box-store maintenance, room-member turn plumbing, listSidebarSections, assignAgentToSidebarSection, and others.
