# RokBot Native — UX & Interaction Spec (Track B, cleanroom)

Status: **v0.1 (Wave 0)** · Owner: `spec-auditor` · Companion: [API_CONTRACT.md](./API_CONTRACT.md)

## 0. Provenance
This spec was derived only from observed product behaviour: the public screenshots `docs/images/rokbot-android-*.png`, the product feature list `docs/features.md`, the visual constants in `UiChrome.java` (colours, radii, sizes), the deep-link anchor table in `SettingsDeepLinkRouter.java`, the list-grouping rules exposed by `host/runtime/list-arrangement.mjs`, and the deletion rules of `host/runtime/message-delete.mjs`. No implementation code is reproduced.

Gesture thresholds, persistence keys and timing values marked **(N)** are new design decisions made by this spec for rokbot-native, not observed values.

Copy is bilingual: zh-CN is primary and en is secondary. Strings appear as `zh / en`.

---

## 1. Design tokens

### 1.1 Colour (light / dark)
Token names are canonical. `@rokbot/design-tokens` MUST emit exactly these names (kebab-case in CSS, camelCase in Kotlin and Swift).

| Token | Light | Dark | Use |
|---|---|---|---|
| `bg-paper` | `#FCFCFC` | `#141414` | Screen background |
| `bg-card` | `#FFFFFF` | `#1E1E22` | Cards, row groups, circle buttons, composer |
| `bg-surface-2` | `#F2F2F7` | `#2C2C32` | Inputs, secondary pills, code blocks |
| `bg-header` | `#F8F9FB` | `#1A1A1E` | Top bars and sheets |
| `text-primary` | `#141414` | `#F5F5F7` | |
| `text-secondary` | `#6E6E73` | `#A1A1AA` | Previews, section labels |
| `text-muted` | `#8E8E93` | `#71717A` | Timestamps, hints, chevrons |
| `border` | `#E5E5EA` | `#303038` | 1 dp card stroke, 0.7 dp row dividers |
| `accent` | `#141414` | `#F5F5F7` | Primary button fill |
| `accent-text` | `#FFFFFF` | `#141414` | Text on accent |
| `blue-accent` | `#2563EB` | `#60A5FA` | Links, "NEW" divider, unread dot |
| `user-bubble` | `#141414` | `#2563EB` | |
| `user-bubble-text` | `#FFFFFF` | `#FFFFFF` | |
| `assistant-bubble` | `#F2F2F7` | `#1E1E24` | |
| `assistant-bubble-text` | `#141414` | `#F5F5F7` | |
| `tool-bubble` | `#ECEEF3` | `#25262E` | Tool rows, collapsed reasoning |
| `danger` | `#DC2626` | `#F87171` | Delete, errors |
| `success` | `#16A34A` | `#4ADE80` | Running dot, success |
| `warning` | `#D97706` | `#FBBF24` | Pending (bell), warnings |
| `ripple` | `text-primary` @ 12% (`0x1F` alpha) | same rule | Row press |
| `press-overlay` | `text-primary` @ 16% (`0x2A` alpha) | same rule | Circle button press |

Avatar fallback palette, picked by a stable hash of the agent id: `#2563EB #7C3AED #059669 #D97706 #DB2777 #0891B2 #4F46E5`. The fallback glyph uses the first character of the name for CJK names. Otherwise it uses the initials of the first two words, upper-cased.

### 1.2 Theme selection
The appearance setting is `light | dark | auto`, labelled `浅色 / Light`, `深色 / Dark`, `系统 / System`. `auto` follows the OS night mode. Before pairing, the theme switch on the pairing screen applies. After pairing, the Settings "Appearance" row applies.

### 1.3 Shape, size and type
| Token | Value |
|---|---|
| `radius-card` | 18 dp (cards, row groups, approval cards) |
| `radius-input` | 14 dp |
| `radius-pill` | 22 dp (text buttons); composer is fully rounded (height / 2) |
| `radius-bubble` | 20 dp |
| `radius-sheet` | 28 dp (top corners) |
| `size-circle-button` | 40 dp (back, more, bell, plus), `bg-card` fill + 1 dp `border` + soft shadow |
| `size-row-min` | 52 dp (settings nav rows) |
| `size-list-avatar` | 48 dp; status dot 12 dp at bottom-right with a 2 dp `bg-paper` ring |
| `size-detail-avatar` | 96 dp |
| `pad-card` | 16 dp horizontal, 14 dp vertical |
| `pad-row` | 16 / 12 / 14 / 12 dp (left/top/right/bottom) |
| `divider-inset` | 16 dp left |
| `type-nav-row` | 16 sp regular |
| `type-input` | 15 sp |
| `type-section-label` | 12 sp bold, `text-secondary`, 14 dp top / 6 dp bottom margin |
| `type-list-title` | 17 sp medium |
| `type-list-preview` | 15 sp, `text-secondary`, 1 line, ellipsis |
| `type-timestamp` | 13 sp, `text-muted` |
| Chevron | 16 dp box, 1.6 dp round stroke, `text-muted` |

### 1.4 Motion (N unless stated)
| Token | Value |
|---|---|
| `dur-fast` | 120 ms |
| `dur-base` | 200 ms |
| `dur-sheet` | 280 ms, standard decelerate |
| `suggestion-bar-fade` | 170 ms (observed) |
| `chip-fade-in` | 200 ms, 45 ms stagger per chip (observed) |
| `shimmer-period` | 1250 ms (observed) |
| Reduced-motion | All of the above become 0 ms crossfades; shimmer becomes a static placeholder |

---

## 2. Information architecture

```mermaid
flowchart LR
  Pair["Pairing"] --> Home
  Home -->|tap row| Chat
  Home -->|"+"| NewSheet["New sheet: New Bot / New Group"]
  Home -->|avatar| Settings["SettingsHome"]
  Home -->|bell| Notif["Notification history"]
  Home -->|search pill| Search
  Chat -->|header pill| BotDetail
  Chat -->|"..."| ChatMenu["Chat menu"]
  BotDetail --> Routines & Library & Computer & Instructions
  Settings --> Usage & Models & Plugins & Computers & Suggestions & Proactive & Push & Updates & About & Connection & Account
```

Deep links: see API_CONTRACT §11. A notification tap opens the Chat directly. Back from that Chat lands on Home, never on an empty stack.

---

## 3. Home (session list)

### 3.1 Layout (compact width)
- **Top bar** (no title):
  - Left: the user avatar (40 dp circle, profile photo or fallback glyph). Tap opens Settings.
  - Right: two circle buttons, **Bell** then **Plus**. The bell glyph is tinted `warning` when any notification is unread. Plus opens the New sheet.
- **Body**: a vertically scrolling list with four collapsible **sections** in fixed order. Empty sections are hidden.
- **Bottom floating bar** (over the content, 16 dp from the edges, above the gesture inset):
  - Left: a 48 dp circle "scan / add-host" button (QR glyph).
  - Right: a full-width **Search** pill (`bg-card`, magnifier glyph, placeholder `搜索 / Search`). Tapping it opens Search with `searchAgents`.
  - The list reserves bottom padding equal to the bar height plus 16 dp, so the last row stays reachable.
- **Pull-to-refresh**: calls `listAgents` and `getHostSettings`.

### 3.2 The four groups
| Order | Key | Title (zh / en) | Membership rule (first match wins) |
|---|---|---|---|
| 1 | `pending` | 待处理 / Needs attention | `pendingAction != null` **or** `awaitingUserResponse != null` |
| 2 | `running` | 进行中 / In progress | `isRunning == true` (or `isComposingMessage`) |
| 3 | `unread` | 未读 / Unread | `hasUnread` **or** `unreadCount > 0` **or** (`lastMessageAt > lastViewedAt` and the last chat entry is from the Bot) |
| 4 | `read` | 已读 / Read | everything else |

- **Sort within a group**: by `lastMessageAt` descending, falling back to `lastActivityAt`, then `updatedAt`. Pinned agents (`HostSettings.pinnedAgentIds`) sort first within their group, in pin order. Hidden agents (`isHiddenFromSidebar`) are excluded.
- **Section header**: `type-section-label` style at 15 sp, `text-secondary`, followed by a chevron-down (rotated −90° when collapsed). Tapping the header toggles collapse with a `dur-base` height animation. A collapsed header shows a count badge, for example `已读 · 12 / Read · 12`.
- **Default collapse** (N): `read` is collapsed once it has more than 20 rows; the other groups start expanded. The user's choice is persisted (§9.4).
- Group membership changes in real time on `agent-upserted`. Rows animate between sections with a shared-element move (`dur-base`).

### 3.3 Row anatomy (72 dp min height)
`[avatar 48] 12dp [title + time] / [preview + trailing]`
- **Title**: the agent name, 1 line, `type-list-title`.
- **Time** (right): `lastMessageAt`, shown as `HH:mm` for today, `昨天 / Yesterday`, a weekday within 7 days, otherwise `M/d` (or `yyyy/M/d` for other years).
- **Preview**: depends on the group.
  - `pending`: the card prompt or summary, for example `需要你允许运行 git push`.
  - `running`: the task-progress text (`activeProgress`) when present, otherwise the latest streaming text with a trailing `…`.
  - Otherwise: `lastEntry` rendered as text, or an attachment summary (`[图片] / [Image]` ×N).
  - In groups, the preview is prefixed with `<member name>: `.
- **Status adornment** on the avatar: a `success` dot when running. The `pending` group uses no dot; the section itself signals it.
- **Unread**: an 8 dp `blue-accent` dot right-aligned on the preview line, shown for `unread` rows only.
- **Group avatar**: up to 4 member avatars in a 2×2 mosaic inside the 48 dp circle.
- **Interactions**:
  - Tap opens the Chat (`openAgentWindowed`).
  - Long-press (450 ms, N) opens the row menu: `置顶/取消置顶 Pin`, `标为已读/未读 Mark read/unread` (`markAgentRead` / `setAgentUnread`), `通知 Notifications` toggle (`setAgentNotifyOnUpdates`), `隐藏 Hide` (`setAgentHiddenFromSidebar`), `删除 Delete` (danger, with confirmation, `deleteAgents`).
  - Swipe-left on a row reveals the `Read/Unread` and `Delete` actions (N).

### 3.4 New sheet ("+")
A bottom sheet with a grabber and the title `新建 / New`. It holds one row group with two rows. Each row has a 48 dp outlined icon circle, a bold title, a subtitle and a chevron:
1. `新建 Bot / New Bot` — `创建一个新的专属 AI 助手 / Create a new personal AI assistant`. Opens the create form (name required; title and description optional) and calls `createAgent`, then opens the new Chat.
2. `新建群组 / New Group` — `拉多个 Bot 在同一群聊中协作 / Bring several Bots into one group chat`. Opens a multi-select picker that allows at most **6** Bots and excludes groups. The optional name defaults to the member names. Calls `createGroup`, then auto-opens the group Chat.

### 3.5 States
- **Empty** (no agents): an illustration, `还没有 Bot / No Bots yet`, and a primary pill `新建 Bot / New Bot`.
- **Offline**: a slim banner under the top bar, `未连接到 Host · 重试 / Not connected · Retry`. The list keeps showing the persisted snapshot (§9.1) at 60% opacity on avatars only.
- **needsModel**: a banner card `尚未配置模型 / Model not configured` with a `去配置 / Configure` action, which opens Settings → Models.
- **box-disk-pressure**: a warning banner when the payload is non-null.

---

## 4. Chat and Composer

### 4.1 Top bar
- Left: a **back** circle button.
- Next to it: an **agent pill** (`bg-card`, 1 dp border, 22 dp radius) containing a 28 dp avatar and the name. Tap opens BotDetail.
- Right: a **more** (`…`) circle button. It opens the chat menu: `搜索 / Search in chat`, `电脑 / Computer`, `上下文 / Context`, `删除消息 / Delete messages` (enters multi-select), `新对话 / Start fresh` (`startFreshConversation`, with confirmation), `通知 / Notifications`.
- While running, a 2 dp indeterminate progress line appears under the bar, together with a **Stop** affordance in the composer (§4.4).

### 4.2 Transcript layout
- The list is bottom-anchored (reverse layout): the newest message sits at the bottom and older pages load on scroll-up (`getAgentTranscriptWindow` / `getAgentTranscriptTail` with `beforeSeq`). A small spinner appears at the top while loading. Scroll position is kept on prepend.
- **Timestamp separators**: a centred `text-muted` 13 sp label (`今天 07:41 / Today 4:26 PM`, `昨天 …`, a date) is inserted before the first message of each day, and before any message more than 15 minutes (N) after the previous one.
- **New divider**: a 1 dp `blue-accent` line on both sides of the label `新消息 / NEW`. It is placed above the first Bot entry newer than the `lastViewedAt` captured on open. It stays until the chat is left.
- **User bubble**: right-aligned, `user-bubble`, max width 78% of the screen, `radius-bubble`, 16 sp text.
- **Assistant bubble**: left-aligned, `assistant-bubble`, max width 86%, full Markdown (headings, lists, code blocks with copy, tables scrollable horizontally, links in `blue-accent`).
- **Group chats**: the avatar and member name sit above the first bubble of each run by the same author.
- **Streaming**: a `send-message` with `streaming:true` renders progressively with a caret. `updated` events replace the entry by `id` in place, without a list jump.
- **Optimistic send**: the user bubble appears immediately in a sending state at 60% opacity with a clock glyph. It is reconciled with the Host entry by `clientNonce`. On failure the bubble shows a `danger` ⚠ and `点按重试 / Tap to retry` (§9.3).
- **Entry rendering** (API_CONTRACT §6.2):

| Kind | Rendering |
|---|---|
| `reasoning` | `tool-bubble` chip `思考中… / Thinking…` (or `已思考 Ns / Thought for Ns`). Tap expands it. |
| `tool-call` + `tool-result` | One compact row: tool glyph, name and status. Tap expands the input and output (monospace, `bg-surface-2`). |
| `approval` | Card (`bg-card`, `radius-card`, border), as in screenshot `approval-card`. Header: a 20 dp category icon tile and the category label (`电脑 / Computer`). Title bold 18 sp. Subtitle `text-secondary`. Detail as a monospace code block (`bg-surface-2`, 12 dp radius, coloured text). Actions right-aligned: secondary `拒绝 / Deny` (`bg-surface-2`), primary `允许一次 / Allow once` (`accent`). An optional overflow offers `始终允许 / Always allow` (24 h, same action, same Bot). Once decided, the card collapses to a one-line state (`已允许 / Allowed` · `已拒绝 / Denied` · `已过期 / Expired`). |
| `form` | Question card: the prompt, then options as full-width pills or form fields. Submit calls `respondToWidget` / `submitUserForm`; dismiss calls `dismissWidget`. |
| `handoff` | Banner card with `接管电脑 / Take over computer`, which opens the VNC viewer. |
| `subagent` | Collapsible row with the sub-agent name and status. |
| `context-compaction` | Centred thin divider `上下文已压缩 / Context compacted`. |
| `turn-started` / `turn-ended` | Invisible. Drive the running state. `turn-ended{status:"error"}` shows an inline error chip with a retry option. |
| unknown kinds | Not rendered. |

- **Jump-to-bottom FAB**: a 40 dp circle that appears once the list is scrolled more than one screen up. It carries a `blue-accent` badge with the count of new entries.

### 4.3 Suggestions bar (above the composer)
- A 32 dp bar with a leading ✦ glyph, horizontally scrolling chips (26 dp tall, max 200 dp wide, 12 sp, outlined pill) and a trailing ✕ to dismiss.
- Chip order: quick phrases, then up to **3** AI suggestions, then frequent suggestions. Data comes from `/local/suggestions`.
- **Prefetch**: when the chat opens and after each Bot turn ends, send `prefetch:true`. Fetch once the composer is focused or empty, debounced 2 s after a reply.
- While loading, show a shimmer of 3 placeholder chips. Chips fade in with a 45 ms stagger.
- Tapping a chip fills the composer and does **not** send. It also posts feedback `tap`. ✕ posts `dismiss` and hides the bar until the next Bot turn.
- The bar is hidden while the user is typing, and hidden when suggestions are disabled.

### 4.4 Composer
- A rounded pill (`bg-card`, 1 dp border, height 52 dp minimum, growing to 6 lines then scrolling internally).
- **Leading `+`** (36 dp circle, `bg-surface-2`): opens the attach sheet with Photos, Camera, Files, Library file, and 语音通话 / Voice call.
- **Field**: the hint is `向 <name> 提问 / Ask <name>`.
- **Trailing control**, which changes with state:
  - Empty → 🎤 mic. Hold to dictate via `/local/audio/transcriptions`; tap to toggle.
  - Has text or attachments → ↑ send (`accent` circle).
  - Running and empty → ■ stop, which calls `interruptAgentRun`.
- **Attachments** show as 64 dp thumbnails in a row above the field. Each has a progress ring during chunked upload and an ✕ to remove it. Send stays disabled until every upload has committed.
- **Ghost completion** (`/local/suggestions/complete`): when the caret is at the end, `text-muted` inline text is shown. Accept it with a swipe-right on the field or the Tab key on desktop. Every keystroke cancels the in-flight request.
- **Quote**: a quote strip appears above the field, showing the first line of the quoted message with an ✕. On send, the quoted text is prepended as a Markdown blockquote (N).
- **Keyboard**: the transcript resizes with the IME. Send never closes the keyboard. On hardware keyboards, Enter sends and Shift+Enter inserts a newline (desktop and tablet).

### 4.5 Gesture arbitration (N)
The rules are evaluated per pointer stream, in this order:

| Priority | Gesture | Zone | Recognition | Result |
|---|---|---|---|---|
| 1 | **System / predictive back** | 24 dp left-edge zone (and right edge on Android) | OS-owned | §4.6. Bubble gestures never start inside the edge zones. |
| 2 | **Long-press** | any bubble | 450 ms hold, movement under touch slop | Haptic, then the action menu (§4.7). Cancels pending drags. |
| 3 | **Horizontal drag** | bubble area | after touch slop (8 dp), `|dx| > 1.5·|dy|` claims horizontal; otherwise vertical scroll owns the stream for its whole lifetime | see below |
| 4 | **Vertical scroll** | everywhere | default | list scroll |

- **Swipe-right → quote**:
  - The bubble follows the finger with resistance (1:0.6), up to 96 dp.
  - A reply-arrow glyph fades in at the left. Past **64 dp**, a haptic tick fires and the glyph fills.
  - Releasing past the threshold sets the quote and focuses the composer. Releasing before it springs back (`dur-base`).
  - Only deletable kinds can be quoted (API_CONTRACT §6.4).
- **Swipe-left → timestamp peek**:
  - The **whole transcript** slides left up to 72 dp, revealing the exact time (`HH:mm`, `text-muted` 12 sp) of every visible message in the right gutter.
  - It is purely a peek: releasing always springs back. There is no threshold action.
  - It is disabled while multi-select is active.
- In multi-select mode, horizontal drags are disabled and taps toggle selection.

### 4.6 Back behaviour (edge and predictive)
The back stack is consumed in this order, one item per back gesture:
1. Close an open action menu or popover.
2. Exit multi-select mode (and clear the selection).
3. Clear the quote strip.
4. Dismiss an open bottom sheet (attach, New, confirmation).
5. Hide the IME, only if it is visible and the platform does not already consume back for it.
6. Navigate: Chat → Home, BotDetail → Chat, a Settings sub-page → SettingsHome, SettingsHome → Home.

- On Android 14+, predictive back preview animates the current screen (scale to 90%, rounded corners, peek of the previous screen).
- Steps 1–5 register in-screen callbacks with **higher priority** than navigation, so their preview shows the overlay collapsing rather than a screen change.
- iOS uses the interactive edge pop for step 6 only. Steps 1–5 use explicit controls.
- The draft is saved on every exit (§9.2).

### 4.7 Long-press action menu and multi-select delete
- **Action menu**: a popover anchored to the bubble; the bubble is lifted, and the rest is dimmed to 40% scrim. Items, filtered by kind:
  - `复制 / Copy`
  - `引用 / Quote`
  - `多选 / Select`
  - `朗读 / Read aloud` (Bot text; `/local/audio/speech`)
  - `重试 / Retry` (failed own message)
  - `删除 / Delete` (danger)
  
  Reaction chips (👍 👎) along the top call `voteFeedback`. Non-deletable kinds show only Copy.
- **Multi-select mode**, entered from Select or Delete:
  - The top bar becomes `✕  已选 N 条 / N selected  [全选 Select all]  🗑`.
  - A 22 dp check circle appears at the leading edge of every deletable bubble. Non-deletable entries are dimmed and cannot be selected.
  - Tap toggles. Long-press-and-drag range-selects (N).
  - The selection is capped at **500**; the 501st tap shows a toast.
- **Delete flow**:
  1. 🗑 opens a confirmation sheet: `删除 N 条消息？仅从本会话记录中移除，Bot 的记忆不受影响 / Delete N messages? They are removed from this conversation history only.` with a danger `删除 / Delete` and `取消 / Cancel`.
  2. Call `POST /local/messages/delete {agentId, ids}`.
  3. Optimistically remove the bubbles with a collapse animation. On error, restore them and show a toast.
  4. Reconcile with `deletedIds`. A `transcript.snapshot` event follows and is applied idempotently.
- The selection source is the in-memory transcript. When the visible transcript is not fully loaded, `/local/messages/list` may back a "select by list" sheet (newest first, limit 200).

---

## 5. BotDetail
Reached from the Chat header pill. On desktop it is the right column (§8).
- **Top bar**:
  - Back circle on the left.
  - `…` circle on the right, with `复制 Bot / Duplicate`, `头像 / Change avatar` (generate via `/local/avatar/generate` or pick a photo, then `setAgentAvatarBytes`), and `删除 Bot / Delete` (danger).
- **Hero**, centred:
  - The 96 dp avatar.
  - The name, 24 sp bold.
  - The title (if any) in `text-secondary`.
  - An `编辑 / Edit` pill (`bg-surface-2`), which opens edit name / title / description and saves with `updateAgent{id, profile}`.
- **Card 1** (row group, each row has a 22 dp leading line icon and a trailing chevron):
  - `例行任务 / Routines`, which opens automations (`getAgentAutomations`).
  - `资料库 / Library` (`/local/files`).
  - `电脑 / Computer`, with trailing state text `空闲 / Idle`, `运行中 / Running` or `启动中 / Starting` from `getForeverBoxStatus`. It opens the VNC viewer (`ensureForeverBox` first).
- **Card 2**: `指令 / Instructions` (the system prompt or description editor).
- **Card 3**: `模型 / Model` with the trailing profile name. It opens the per-Bot route picker (`botRoutes`, admin-trusted devices only).
- **Card 4**: `上下文 / Context`, showing a usage bar (used / window). It opens the context inspector (`/local/context/:id`) with a `压缩 / Compact` action.
- **Card 5**: a `通知 / Notifications` toggle (`setAgentNotifyOnUpdates`). Its caption below, in `text-muted` 13 sp: `当 Bot 完成或等待你时通知 / Get notified when this Bot finishes or is waiting for you`.
- **Groups**: a Members card (member avatars and names, with `+ 添加 / Add`, max 6, calling `setGroupMembers`) replaces the Computer and Model rows.

---

## 6. SettingsHome
Presented as a full-height sheet with a close ✕ circle at top-left (screenshot `settings`). Sections are row groups (`radius-card`). Section labels use `type-section-label`.

1. **Account card**: the profile avatar (48 dp), display name and host label (`RokBot Host`) with a chevron, which opens Account (`/local/profile`). The next row, `用量 / Usage`, opens Usage (charts for today, 7 days and 30 days, from `/local/usage` and `/local/usage/report`).
2. **Connect apps**: `连接应用 / Connect apps`, subtitle `搜索插件 / Search plugins`, which opens Plugins.
3. **Bot** (section label `Bot`):
   - Toggle `自动设置时区 / Set time zone automatically` with the caption `Bot 的电脑跟随本设备时区 / Your Bot's computer follows this device's time zone.` It writes `userTimeZoneOverride=false` and `userTimeZone` from the device.
   - Row `时区 / Time zone`, trailing the IANA name; disabled while automatic is on.
   - Row `Bot 的电脑 / Bot computer`, which opens Computers.
   - Row `导入记忆 / Import memory`, which opens Migrate.
4. **AI**:
   - `模型 / Model` (admin-trusted only; otherwise the row shows a lock and asks for step-up).
   - `输入建议 / Input suggestions`.
   - `主动互动 / Proactive interaction`.
   - `自动审查 / Auto review` toggle (`autoReviewInstructions.isEnabled`).
   - `本地工具权限 / Local tool permission` (`always | ask | never`).
5. **Notifications**:
   - `通知 / Notifications` toggle (`HostSettings.notifications.isEnabled`).
   - `通知频率 / Frequency` (`每条回复 / Every reply` | `仅任务完成 / Task complete only`).
   - `推送方式 / Push provider`, which opens Push settings.
6. **Appearance**: `外观 / Appearance` (`系统/浅色/深色`), `语言 / Language`.
7. **System**:
   - `连接 / Connection`: host URL, route `Direct/Relay`, latency, re-pair, and `撤销本设备 / Revoke this device` (danger, `/local/device/revoke`).
   - `更新 / Updates`.
   - `关于 / About`.
   - `退出登录 / Sign out` (danger).

Every row is addressable by its deep-link anchor (API_CONTRACT §11), and opening an anchor scrolls to and highlights that row for 1.2 s (N).

---

## 7. Other screens (summary, Wave 1+)
Pairing: QR scan, a 6-character code field, or password, plus a LAN scan list. Search uses `searchAgents` / `searchMedia`. Notification history uses `/notifications`. The VNC viewer is a full-screen web view with a toolbar for keyboard, clipboard and hand-back. Voice call is a full-screen sheet with a waveform, mute, speaker, end, and a voice/speed gear (`/local/voice/options`). Canvas, Library, Plugins/Workbench, Models, Usage and Context are detailed in later waves.

---

## 8. Desktop and tablet layout

### 8.1 Breakpoints (window width)
| Class | Width | Layout |
|---|---|---|
| Compact | < 600 dp | Single stack (mobile behaviour) |
| Medium | 600–1023 dp | 2 columns: list (320 dp) + chat. BotDetail opens as a right sheet over the chat. |
| Expanded | ≥ 1024 dp | **3 columns**: sidebar list (280–360 dp, resizable) · chat (flex, min 480 dp) · detail panel (320–400 dp, collapsible) |

### 8.2 3-column behaviour
- **Left sidebar**:
  - The user avatar and a settings gear at top-left.
  - Buttons `新建 Bot / New Bot` and `新建群组 / New Group` side by side.
  - A search field.
  - The same four groups (§3.2) with collapse memory shared with mobile, per host.
  - The selected row is highlighted with `bg-surface-2`.
- **Centre**: the Chat (§4) without its own back button. The header pill toggles the right panel.
- **Right panel**: BotDetail (§5) by default. It is also the host for Computer (embedded VNC), Canvas preview, Library and Context. Its toggle state is persisted per host.
- **Keyboard shortcuts** (N):

| Shortcut | Action |
|---|---|
| `⌘/Ctrl+N` | New Bot |
| `⌘/Ctrl+Shift+N` | New Group |
| `⌘/Ctrl+K` | Search |
| `⌘/Ctrl+[` / `⌘/Ctrl+]` | Previous / next conversation |
| `⌘/Ctrl+.` | Stop run |
| `Esc` | Back-stack steps 1–4 |
| `⌘/Ctrl+,` | Settings (opens as a modal, 720 dp wide) |

- **Hover** replaces some touch gestures:
  - Hovering a bubble shows a mini toolbar (Quote, Copy, More) and its exact timestamp. This replaces swipe-left peek and swipe-right quote.
  - Right-click equals long-press.
- **Multi-select delete**: Shift-click range-selects; the `Delete` key opens the confirmation.

---

## 9. Local persistence (client-side, N)
Storage is per **host profile**. The key prefix is `rb:<hostId>:` where `hostId = sha256(gatewayUrl + deviceId)[:16]`. Credentials (`token`) live only in the OS secure store (Keystore / Keychain / DPAPI or libsecret) and never in these stores.

### 9.1 Home snapshot
- Key `rb:<hostId>:home` → `{ v:1, savedAt, agents: AgentSummary[] (slim, avatarDataUrl stripped), hostSettings: {pinnedAgentIds, sidebarSections}, profile:{displayName, avatarUrl} }`.
- Written (debounced 1 s) after every successful `listAgents` and after applying roster events.
- Cold start renders the snapshot synchronously (stale-while-revalidate), then refreshes and diffs.
- A snapshot older than 7 days is shown with the offline banner until a refresh succeeds.
- Per-chat tail cache: `rb:<hostId>:tail:<agentId>` holds the last 80 entries (LRU, 30 chats max).

### 9.2 Per-agent drafts
- Key `rb:<hostId>:draft:<agentId>` → `{ text, quote?:{entryId, excerpt}, attachments:[{localUri, name, size, committedPath?}], updatedAt }`.
- Saved 300 ms after the last edit and on every exit, background or back.
- Restored when the Chat opens, with the caret at the end.
- Cleared only after `sendPrompt` returns `accepted`. It is moved into the retry queue (§9.3) on failure.
- A Home row with a draft shows the preview `[草稿] / [Draft] <text>` in `danger` colour for the label (N).
- Drafts of deleted agents (`agent-deleted`) are purged.

### 9.3 Failed-send retry queue
- Key `rb:<hostId>:outbox` → an ordered list of `{ id, agentId, clientNonce, prompt, attachmentPaths, attachmentNames, pendingUploads:[…], attempts, nextAttemptAt, lastError, createdAt }`.
- **FIFO per agent**: a later message to the same agent never overtakes an earlier failed one.
- **Retry**:
  1. Finish any pending uploads (resumable by `uploadId` / offset).
  2. Call `promptAcceptanceStatus{clientNonce}`. If the Host already accepted the send, mark it sent.
  3. Otherwise call `sendPrompt` with the **same `clientNonce`**.
- **Schedule**: automatic retries with exponential backoff (2 s, 4 s, 8 s … capped at 60 s), at most 5 automatic attempts, triggered on reconnect and on network change. After that the bubble stays failed until `Tap to retry`.
- **Permanent errors** (`400`, `403`, `404`, `413`) stop automatic retry immediately and show the error text.
- The user can `删除 / Discard` a failed item from the bubble menu.

### 9.4 Section collapse memory
- Key `rb:<hostId>:sections` → `{ pending:boolean, running:boolean, unread:boolean, read:boolean, custom:{ [sectionId]: boolean } }`, where `true` means collapsed.
- Written on every toggle and shared between the mobile and desktop sidebars of the same install.
- User sidebar sections (`HostSettings.sidebarSections`) store their collapse state locally under `custom`. Collapse state is never written back to the Host.

### 9.5 Other preferences
`rb:<hostId>:rightPanelOpen`, `rb:global:appearance` (`light|dark|auto`), `rb:global:lastHostId`, and `rb:<hostId>:suggestionsDismissedAt:<agentId>`.

---

## 10. Accessibility and i18n
- Minimum touch target is 48 dp. Circle buttons are 40 dp visually, with 48 dp hit slop.
- Every icon-only control has a content description (for example `返回 / Back`, `更多 / More`, `新建 / New`, `通知 / Notifications`).
- Section headers expose `expanded` / `collapsed` state.
- Gesture actions (quote, timestamp peek, delete) are also reachable from the long-press menu and from accessibility custom actions.
- Dynamic type is supported up to 200%. List rows grow in height and never truncate titles to fewer than 1 line.
- Contrast: all text and background token pairs above meet WCAG AA in both themes. `text-muted` is used only for non-essential metadata.
- Times use the device locale and the user time zone (`HostSettings.userTimeZone` when the override is set).
