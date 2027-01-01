export type ChangelogPlatform = 'win' | 'mac' | 'linux' | 'web';

type BulletTag = 'all' | 'desktop' | 'win' | 'mac' | 'linux' | 'web';

interface TaggedHighlight {
  zh: string;
  en: string;
  platforms?: BulletTag[];
}

export interface ChangelogRelease {
  version: string;
  date: string;
  highlightsZh: string[];
  highlightsEn: string[];
  highlightsByLocale?: Record<string, string[]>;
  items?: TaggedHighlight[];
}

export const BUILTIN_CHANGELOG: ChangelogRelease[] = [
  {
    version: '0.3.15',
    date: '2027-01-02',
    highlightsZh: [
      '记忆可见性边界与外部记忆全链路加固（#780、#784、#787、#788、#790、#791、#796、#807）：引入 memoryCapabilityFor(contextKind) 能力矩阵，收紧 Worker 只读边界与静默完成方案 B；群聊记忆提取归属发言成员，Worker 唤醒后 NO_REPLY 仍沉淀摘要、peer-internal 回复进入记忆并新增 worker_summary 来源标签；补齐双向提取互斥、本地写路径同步外部 provider、失败 forget 重试重放、切换话题刷出与短消息预取回退。',
      '任务进展面板人性化、通知 Markdown 渲染与 Deepgram Token 认证（#804、#808、#809）：Host 与三端客户端将原始 Shell 命令映射为友好短语与等待提示；Android 通知支持 Spanned 富文本，iOS/Desktop/Web 通知转为干净纯文本；Deepgram 媒体探针与 speak 请求改用 Authorization: Token 并新增 deepgram-speak TTS 协议。',
      '语音通话、Android 稳定体验与 Cloud Box 修复（#778、#782、#792、#795、#798）：修复空转录误报、打断轮文本串轮、静音 UI 提示、Android 语音错误中文化及前台 CallStyle 横幅弹出；修复 Android 语音条首次点击转圈、回前台刷新延迟与草稿未完成附件自动重传；Cloud Box main-desktop noVNC 绑定 0.0.0.0。',
    ],
    highlightsEn: [
      'Memory Visibility Boundaries & External Memory Reliability (#780, #784, #787, #788, #790, #791, #796, #807): Introduces the memoryCapabilityFor(contextKind) capability matrix enforcing read-only worker boundaries and silent completion (Plan B), attributes group-chat extraction to speaker.id, preserves NO_REPLY worker summaries and peer-internal memories with worker_summary source tags, adds bidirectional extraction mutual exclusion, syncs all local write paths with external providers, retries/replays failed forgets, flushes memories on topic switch, and falls back to recent user messages on short-message prefetch.',
      'Humanized Task Progress, Notification Markdown & Deepgram Token Auth (#804, #808, #809): Humanizes raw shell commands with waiting hints across Host, Web, Android, and iOS; renders Markdown notifications as rich Spanned text on Android and clean plain text across iOS, Desktop, and Web; switches Deepgram probes and speak requests to Authorization: Token with a new deepgram-speak TTS protocol.',
      'Voice Call, Android Stability & Cloud Box Fixes (#778, #782, #792, #795, #798): Fixes false stt_unavailable on empty STT, interrupted turn text leakage, muted UI hints, Android error localization, and foreground CallStyle banners; fixes Android voice memo single-tap infinite spinner, foreground transcript refresh delay, and draft attachment upload recovery; binds Cloud Box main-desktop noVNC to 0.0.0.0.',
    ],
    items: [
      {
        zh: '任务进展面板优先展示工具意图并将 Shell 命令映射为友好短语，通知文本转为干净纯文本，记忆列表展示 worker_summary 来源标签（#807–#809）。',
        en: 'Humanizes shell commands with waiting hints in the task progress panel, strips markdown into clean plain text for web/desktop notifications, and displays worker_summary memory source tags (#807-#809).',
        platforms: ['desktop', 'web'],
      },
    ],
  },
  {
    version: '0.3.14',
    date: '2027-01-01',
    highlightsZh: [
      'Routine 无人值守策略、Owner 级 allow-all 与 MCP 按 Bot 隔离（#751、#753、#754）：Web、Android 与 iOS 开放 Routine unattendedPolicy 配置（含管理员门控与风险提示），支持 Bot 拥有者按运行时角色边界开启 allow-all 及三档 extraAllowedTools；MCP 请求透传 X-RokBot-Agent-Id 并按 (connector, account, agent) 隔离有状态会话。',
      'Hindsight 与外部记忆可靠性全面修复（#759、#765、#768、#773、#774）：关闭 Hindsight bank enable_observations 并增加召回去重兜底，写路径新增独立 retainTimeoutMs（默认 60000 ms），修复 retain/recall schema 与 document_id 删除，按操作隔离熔断器与每 bank 超时，在 Dream 整合与抽取期间同步传播 forget/retain，并支持删除拥有者清理 bank 与内网访问开关。',
      'VNC 结构化状态页、agent-notes 插件与全端安全加固（#750、#752、#755、#762、#766）：修复 agent-notes 插件与 VNC 兜底状态/重试界面；全面加固多租户 RBAC、KV 前缀稳定性、沙箱 CSP/Origin 隔离、local-exec 解析、CUA 边界、WebView/链接策略、语音生命周期与 Tailcat 恢复。',
    ],
    highlightsEn: [
      'Routine unattendedPolicy, Owner allow-all & Per-Bot MCP Isolation (#751, #753, #754): Exposes routine unattendedPolicy configuration with admin gating and risk warnings across Web, Android, and iOS, enables owner-level allow-all with runtime role scoping and 3-tier extraAllowedTools, and isolates stateful MCP sessions per bot with X-RokBot-Agent-Id.',
      'Hindsight & External Memory Reliability Overhaul (#759, #765, #768, #773, #774): Disables Hindsight bank enable_observations with recall dedup, separates write-path retainTimeoutMs (default 60000 ms), fixes retain/recall schemas and document_id forget, isolates breakers by operation and per-bank timeouts, propagates forget/retain during dream consolidation and extraction, cleans banks on owner deletion, and adds allowPrivateNetworks.',
      'Structured VNC Fallback, agent-notes Plugin & Cross-Platform Hardening (#750, #752, #755, #762, #766): Makes the bundled agent-notes plugin work and upgrades VNC fallback to structured status/retry UX; hardens multi-tenant RBAC, KV prefix stability, sandbox CSP/origin isolation, local-exec parsing, CUA bounds, WebView/link policies, voice lifecycle, and Tailcat recovery.',
    ],
    items: [
      {
        zh: '开放 Routine unattendedPolicy 配置与 Owner 级 allow-all 权限控制，修复 VNC 结构化状态/重试界面与 agent-notes 插件（#750、#752–#754）。',
        en: 'Exposes routine unattendedPolicy and owner-level allow-all controls, upgrades VNC fallback to structured status/retry UX, and fixes the bundled agent-notes plugin (#750, #752-#754).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '加固插件 iframe 沙箱 CSP/Origin 隔离、local-exec 命令解析、CUA 边界、语音停止生命周期、输入框听写竞态与切换账号彻底清理（#755、#762）。',
        en: 'Hardens plugin iframe sandbox CSP/origin isolation, local-exec parsing, CUA bounds, audio stop lifecycle, composer dictation races, and account-switch cleanup (#755, #762).',
        platforms: ['desktop', 'web'],
      },
    ],
  },
  {
    version: '0.3.13',
    date: '2027-01-01',
    highlightsZh: [
      'Bot 活动面板重设计、自然引用与语音离屏续播（#747、#748）：重设计左下角 Bot 活动面板并过滤过期任务与失效验证摘要；语音条滑出屏幕后继续稳定播放，并将 1:1 replyTo 引用调整为克制自然的真人习惯。',
      '声明式 HTTP 工具收口、ManageMemory 标签与插件调度（#740、#744、#746）：将声明式 HTTP 工具统一收口至 tools[].handler.op = http.request（保留 httpActions 兼容别名），支持 parameters/description/readOnlyHint 与 schedule.update，并为 ManageMemory 补齐 tags 参数。',
      '性能、稳定与跨端安全全面打磨（#738、#741–#743、#745）：修复阻塞式 fs open 与 macOS TCC 路径卡顿、用量页缓冲推理 Token 速度失真、内嵌设置 App 目录卡片截断及 iOS 输入框打字乱序/光标跳动；全面加固 KV 前缀稳定性、流式延迟、沙箱隔离、IPC/URL/鉴权与并发竞态。',
    ],
    highlightsEn: [
      'Bot Activity Panel Redesign, Natural Quoting & Off-Screen Voice Playback (#747, #748): Redesigns the bottom-left bot activity panel and filters stale tasks and outdated verification summaries; keeps voice memo playback alive across off-screen scrolling and makes 1:1 replyTo quotes natural like human chat.',
      'Declarative HTTP Tools, ManageMemory Tags & Schedule Updates (#740, #744, #746): Unifies declarative HTTP tools under tools[].handler.op = http.request (preserving httpActions compatibility), adds parameters/description/readOnlyHint and schedule.update, and adds tags support to ManageMemory.',
      'Performance, Stability & Cross-Platform Hardening (#738, #741-#743, #745): Fixes blocking fs open and macOS TCC event-loop stalls, buffered reasoning usage token speed distortion, embedded settings app catalog card truncation, and iOS composer text scrambling/caret jumps; hardens KV prefix stability, streaming latency, sandboxing, IPC/URL/auth checks, and concurrency races.',
    ],
    items: [
      {
        zh: '重设计左下角 Bot 活动面板并过滤过期任务，支持语音条离屏后继续播放（#747、#748）。',
        en: 'Redesigned bottom-left bot activity panel with stale task filtering and persistent off-screen voice memo playback (#747, #748).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '插件工作台支持 tools[].handler.op = http.request 声明式配置，修复内嵌设置 App 目录卡片截断与用量页 Token 速度失真（#738、#743、#746）。',
        en: 'Supports declarative tools[].handler.op = http.request editing in Plugin Studio, fixes embedded settings app catalog card truncation, and corrects usage token speeds (#738, #743, #746).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '新增 URL 安全校验、聊天/发件箱竞态修复与桌面端 IPC、回环源/CSRF、唤醒及更新器生命周期加固（#745）。',
        en: 'Adds strict URL safety validation, chat/outbox race fixes, and Desktop IPC, loopback origin/CSRF, power-wake, and updater lifecycle hardening (#745).',
        platforms: ['desktop', 'web'],
      },
    ],
  },
  {
    version: '0.3.12',
    date: '2026-12-31',
    highlightsZh: [
      '长会话压缩与记忆连续性升级（#709、#718、#728、#729、#731、#734）：上线全局压缩默认配置与三态 contextMode，按模型窗口比例自动分档压缩阈值并支持回退摘要路由；连续压缩保留 priorSummary 并引入 Anchored Iterative Summarization（结构化持久段 + ADD/SUPERSEDE），同时增强 search_transcripts 对压缩前历史的检索召回。',
      '/fresh 软归档新话题与全端引用/审批/乐观气泡体验统一（#717、#722、#724、#732）：/fresh 改用 topic_epoch 软归档并支持可选 carrySummary 种子与显式彻底删除；Web、Android 与 iOS 统一切换为 Whisper Hairline 无边框引用回复样式、展示工作线程审批来源，并基于受理写入条目实现乐观气泡精确消解与删除回滚。',
      '后台调度、Webhook 与桌面/移动端控制打磨（#706、#710、#716、#719、#723、#727、#730、#733）：新增后台工作线程空闲唤醒与 SendToUser.reason、agy-remote 默认运行态与完成自动唤醒、自动化自作用域 Routine 放行、入站 Webhook 自定义认证头、/admin/ ETag/304、溢出工具输出存根回放与 64 KB 语义压缩、桌面端清空快捷键与自定义 CUA 急停键，以及 Android 任务卡片防误触与撤销恢复。',
    ],
    highlightsEn: [
      'Long-Session Compaction & Recall Upgrades (#709, #718, #728, #729, #731, #734): Adds global compaction defaults with tri-state contextMode, scales default thresholds by model context window with summarization route fallback, preserves priorSummary across compactions and introduces Anchored Iterative Summarization (structured sections + ADD/SUPERSEDE), and enhances search_transcripts for pre-compaction recall.',
      'Soft-Archived Topics & Cross-Client Reply/Approval/Reconciliation Parity (#717, #722, #724, #732): Upgrades /fresh to topic_epoch soft archiving with optional carrySummary seeding and explicit permanent deletion; ships Whisper Hairline borderless quote-reply UI, worker approval source cards, and entry-backed optimistic bubble reconciliation and deletion rollback across Web, Android, and iOS.',
      'Worker Scheduling, Webhooks & Desktop/Android Hardening (#706, #710, #716, #719, #723, #727, #730, #733): Adds idle-deferred worker wakeups and SendToUser.reason, agy-remote live working status and completion wakeups, self-scoped routine management in automations, custom inbound webhook auth headers, /admin/ ETag/304, spilled-only tool stubs and 64 KB compression, shortcut clearing and configurable CUA emergency stop on Desktop, and Android task tap safeguards with undo/restore.',
    ],
    items: [
      {
        zh: '支持 /fresh topic_epoch 软归档话题分隔、可选 carrySummary 种子与显式彻底删除（#732）。',
        en: 'Adds /fresh topic_epoch soft-archived topic dividers, optional carrySummary seeding, and explicit permanent deletion (#732).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '统一切换 Whisper Hairline 无边框引用回复样式，审批卡片展示工作线程来源，并基于受理写入条目精确消解乐观气泡（#717、#722、#724）。',
        en: 'Ships Whisper Hairline borderless quote-reply UI, worker approval source badges, and entry-backed optimistic bubble reconciliation (#717, #722, #724).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '支持清空桌面端全局快捷键与自定义 CUA 急停快捷键，并新增入站 Webhook 自定义认证头配置（#716、#727）。',
        en: 'Supports clearing global shortcuts, customizing the CUA emergency stop shortcut, and configuring custom inbound webhook auth headers (#716, #727).',
        platforms: ['desktop', 'web'],
      },
    ],
  },
  {
    version: '0.3.11',
    date: '2026-12-31',
    highlightsZh: [
      '智能建议总开关与快捷动作开关（#687）：新增建议功能总开关（关闭后隐藏并停用所有建议浮层、快捷短语、习惯学习与补全）以及运行中快捷动作条开关，状态持久同步至本地与服务端。',
      '非简中界面的 Host 进度文案本地化与 CJK 标题保留（#690、#694）：在英文及其他非简中界面中自动翻译 Host 下发的简中步骤标签，同时保留繁体中文、日文与自然语言任务标题。',
      '后台调度校准、静默自动化隔离与移动端通知/HTTPS 修复（#685、#689、#691–#693、#695–#697）：重任务自动移交后台执行并稳定工具 Schema 缓存，隔离静默只读自动化不干扰主对话，并修复 Android 后台通知游标初始化与直连 HTTPS 偏好路由。',
      '「不回复」根因修复、用户插话抢占与触发器配额清理（#702、#705）：恢复工具前开场保障并支持用户消息优先抢占后台唤醒，杜绝主/子任务静默结束并为追补回复自动附带 replyTo 引用；仅统计活跃触发器配额并自动清理已过期/已触发记录。',
    ],
    highlightsEn: [
      'Suggestions Master Switch & Running-Chips Toggle (#687): Adds a master suggestions switch (turning off all suggestion surfaces, quick phrases, habits, and completions) plus a running-chips toggle persisted in UI state and Host settings.',
      'Localized Host Progress Labels & CJK Preservation (#690, #694): Translates Host-generated Simplified Chinese progress labels in non-zh-CN UIs while preserving Traditional Chinese, Japanese, and natural-language CJK titles.',
      'Background Delegation, Silent Automation Isolation & Mobile Reliability (#685, #689, #691–#693, #695–#697): Auto-handoffs heavy turns to background workers with stable tool schemas, isolates silent read-only automations, and fixes Android background notification cursor seeding and direct HTTPS routing.',
      'User-Visible Reply Guarantees, Preemption & Trigger Quota Pruning (#702, #705): Restores pre-tool kickoff safeguards, adds user-priority preemption ahead of queued background wakeups, prevents silent turn/worker endings, attaches catch-up replyTo quoting, and counts only active triggers toward quotas while pruning expired/completed one-shots.',
    ],
    items: [
      {
        zh: '新增建议功能总开关与运行中快捷动作条开关，并在界面状态与设置中持久化（#687）。',
        en: 'Adds a master suggestions switch and running-chips toggle persisted in UI state and settings (#687).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '为非简体中文界面翻译 Host 简中步骤标签，同时保留繁体中文、日文与自然语言任务标题（#690、#694）。',
        en: 'Localizes Host-generated Simplified Chinese step labels for non-zh-CN UIs while preserving zh-TW, Japanese, and natural-language CJK titles (#690, #694).',
        platforms: ['desktop', 'web'],
      },
    ],
  },
  {
    version: '0.3.10',
    date: '2026-12-30',
    highlightsZh: [
      '直连优先传输、并发分片上传与 Tailcat 韧性加固（#674、#680、#682）：默认走直连 HTTPS 并优先直传，Web、Android 与 Host 上线并发二进制附件上传与故障转移恢复，并优化 Tailcat 诊断精度、回退路由与 Tunnel 拷贝。',
      '工具权限统一、技能评测反馈闭环与原生鸿蒙支持（#501、#668–#671、#675、#676、#678）：统一工具权限单一事实来源并收紧 ACP 权限审批；新增技能消融评测、独立复核路由与插件平台 v3 / 自动化界面闭环；新增原生 HarmonyOS NEXT 支持。',
      '非阻塞横向建议条、Android 滚动消除卡顿与稳定性修复（#672、#673、#677、#679、#683）：全端默认恢复非阻塞横向建议条（支持预览与二次点击撤销），Android 新增 Baseline Profile 消除滚动卡顿，并修复流式回复默认值与 Admin UI 模型配置保存模式覆盖问题。',
    ],
    highlightsEn: [
      'Direct-First Transfers, Concurrent Uploads & Tailcat Resilience (#674, #680, #682): Defaults to direct HTTPS and prefers direct transfers over relay, adds concurrent binary uploads with failover recovery across Web, Android, and Host, and hardens Tailcat diagnostics, fallback routing, and tunnel copying.',
      'Tool Permission Unification, Feedback Loop & HarmonyOS NEXT Support (#501, #668–#671, #675, #676, #678): Establishes a single source of truth for tool permissions and tightens ACP approval checks; adds skill ablation evaluation, independent review routing, and Plugin v3 / automation UI parity; and adds native HarmonyOS NEXT support.',
      'Horizontal Suggestion Strip, Smooth Android Scrolling & Core Fixes (#672, #673, #677, #679, #683): Restores the non-blocking horizontal suggestion strip by default across Web, Host, Android, and iOS; adds an Android Baseline Profile to eliminate scroll jank; and fixes the `streamingReplies` default, context pruning guards, and Admin UI model profile `contextMode` persistence.',
    ],
    items: [
      {
        zh: '并发二进制附件上传与故障转移恢复，并优先通过直连 HTTPS 传输文件（#680、#682）。',
        en: 'Concurrent binary attachment uploads with failover recovery and direct-over-relay HTTPS transfer preference (#680, #682).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '补齐插件平台 v3、ACP 配置与自动化界面闭环，并上线技能消融评测面板（#671、#676、#678）。',
        en: 'Closes Plugin v3, ACP profile, and automation UI gaps and adds the skill ablation evaluation panel (#671, #676, #678).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '默认恢复非阻塞横向建议条（边缘渐隐、悬停预览、尾部刷新与二次点击撤销）及流式回复默认值修复（#672、#673）。',
        en: 'Restores the non-blocking horizontal suggestion strip by default (edge fade, hover preview, tail refresh, tap-again undo) and fixes the `streamingReplies` default (#672, #673).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '内置 Tailcat 辅助组件升级直连优先、Tunnel 拷贝加固与回退路由韧性修复（#674、#680、#682）。',
        en: 'Bundled Tailcat helper upgrades for direct-over-relay preference, tunnel copy hardening, and fallback routing resilience (#674, #680, #682).',
        platforms: ['desktop'],
      },
    ],
  },
  {
    version: '0.3.9',
    date: '2026-12-30',
    highlightsZh: [
      '内核级 ACP v1 一等能力与实时进度胶囊（#651、#656、#657）：抽取共享 `@rokbot/protocol/acp` 传输层并去重 Host / Desktop 客户端，支持管理端自定义 ACP Agent、权限域与沙箱路径配置、LRU 连接池、`elicitation` 表单桥接，以及任务胶囊与抽屉内的实时 ACP 进度展示。',
      '插件平台 v3 完整落地与桌面插件通道（#649、#650、#654、#655）：上线隔离 `plugin_state` 持久化存储与声明式 `state.*` 原语、`POST /local/plugins/:id/events`、入站 Webhook 插件路由、插件定时器与零代码 `rokbot-schedule` 样例，并打通 Host ↔ Desktop `CuaRelay` 插件工具调用通道与 `httpActions` 自定义 UI。',
      '首字/首信号延迟优化、流式语音与多端媒体画廊（#647、#648、#652、#653、#658、#662、#663、#664）：语音备忘录/通话/朗读/回放全面支持流式播放、合并配文图片画廊与媒体文字分离交互、非阻塞建议微光、自定义建议提示词、TTFT 提速与打断新任务必回复，并修复 macOS 息屏唤醒后 Dock 图标恢复。',
    ],
    highlightsEn: [
      'First-Class Kernel ACP v1 & Live Progress Capsule (#651, #656, #657): Extracts a shared `@rokbot/protocol/acp` transport deduplicating Host and Desktop, adds user-defined ACP agent profiles with access scopes, OS sandbox extra paths, LRU pooling, `elicitation` form bridging, and live ACP progress in `TaskCapsule` and `ToolDetailDrawer`.',
      'Plugin Platform v3 & Desktop Plugin Tool Channel (#649, #650, #654, #655): Ships isolated `plugin_state` storage with declarative `state.*` primitives, `POST /local/plugins/:id/events`, inbound webhook plugin routing, plugin schedules with zero-code `rokbot-schedule`, custom UI `httpActions`, and the Host <-> Desktop `CuaRelay` plugin tool channel.',
      'Lower TTFT, Streaming Audio Playback & Captioned Galleries (#647, #648, #652, #653, #658, #662, #663, #664): Enables streaming playback for voice memos, calls, read-aloud, and replay; merges captioned image galleries; adds non-blocking suggestion shimmer, custom completion prompts, faster TTFT/first-signal latency, guaranteed mid-turn new-task replies, and macOS Dock icon restoration on wake.',
    ],
    items: [
      {
        zh: 'Kernel ACP v1 进度胶囊与结构化运行抽屉，以及 `@rokbot/protocol/acp` 共享连接层（#656、#657）。',
        en: 'Kernel ACP v1 live progress capsule, structured run drawer, and shared `@rokbot/protocol/acp` connection layer (#656, #657).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '插件平台 v3：隔离状态 iframe 桥接、连接器 `httpActions` 自定义 UI、Gitea/Forgejo 预设，以及 Host ↔ Desktop `CuaRelay` 插件工具通道（#649、#650、#654、#655）。',
        en: 'Plugin Platform v3: isolated state iframe bridge, custom UI `httpActions`, Gitea/Forgejo preset, and Host <-> Desktop `CuaRelay` plugin tool channel (#649, #650, #654, #655).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '语音备忘录、通话、朗读与回放流式播放，以及合并配文图片画廊与媒体/文字分离交互（#653、#658）。',
        en: 'Streaming audio playback across voice memos, calls, read-aloud, and replay, plus merged captioned image galleries and separated media/text interactions (#653, #658).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '预取缓存短路、非阻塞建议微光、自定义 AI 建议/补全提示词与 TTFT/消息渲染修复（#647、#648、#663）。',
        en: 'Prefetch cache short-circuit, non-blocking suggestion shimmer, customizable AI suggestion/completion prompts, and TTFT/transcript rendering fixes (#647, #648, #663).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '修复 macOS 关窗驻留托盘并在长时间息屏解锁后 Dock 图标消失的问题（#662）。',
        en: 'Restores macOS regular activation policy and Dock icon visibility on power wake, unlock, and tray hide (#662).',
        platforms: ['mac'],
      },
    ],
  },
  {
    version: '0.3.8',
    date: '2026-12-30',
    highlightsZh: [
      '插件平台 v3 权限与清单统一（#635、#636）：Desktop 插件 SDK 同步支持 `apiVersion: 3`、主机字符串权限与对象权限互转、保留 `tools[].readOnlyHint` 与 `settingsSchema` 互操作，并强化插件工具审批、多租户 `agentId` 鉴权与实时触发器权限校验。',
      '自动化无人值守审批策略、KV 缓存加固与同级交流隔离（#638、#640、#641、#631）：配套 Host 服务端上线自动化 `unattendedPolicy`（支持只读放行/跳过/超时自动收敛）、确定性工具目录与摘要缓存、实时语音与媒体稳定性加固，以及内部同级协作历史可见性与目标会话隔离。',
    ],
    highlightsEn: [
      'Plugin Platform v3 Permissions & Manifest Unification (#635, #636): Desktop Plugin SDK now supports `apiVersion: 3` with Host scope/object permission normalization, preserves `tools[].readOnlyHint` and `settingsSchema`, and aligns with Host tool approval routing, multi-tenant `agentId` authorization, and live trigger permission checks.',
      'Unattended Automation Policies, KV Cache Hardening & Internal-Peer Isolation (#638, #640, #641, #631): Pairs with Host upgrades introducing automation `unattendedPolicy` and bounded approval TTLs, immutable tool-catalog/digest caching, hardened voice/media handling, and isolated internal-peer exchange history.',
    ],
    items: [
      {
        zh: '插件平台 v3：Desktop 插件 SDK 新增 `apiVersion: 3` 支持与 Host/Desktop 权限双向规范化，保留 `readOnlyHint` 与 `settingsSchema`（#636）。',
        en: 'Plugin Platform v3: Desktop Plugin SDK adds `apiVersion: 3` support with Host/Desktop permission normalization, preserving `readOnlyHint` and `settingsSchema` (#636).',
        platforms: ['desktop'],
      },
      {
        zh: '插件工具审批、多租户 `agentId` 鉴权与触发器实时权限校验（#635、#636），以及自动化无人值守审批策略与 KV 缓存/语音媒体可靠性加固（#638、#640、#641）。',
        en: 'Plugin tool approval routing, multi-tenant `agentId` authorization, and live trigger permission enforcement (#635, #636), paired with unattended automation policies and KV cache/voice/media hardening (#638, #640, #641).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '内部同级协作历史记录与目标会话隔离验证对齐（#631）。',
        en: 'Internal-peer exchange history visibility and target-session isolation alignment (#631).',
        platforms: ['desktop', 'web'],
      },
    ],
  },
  {
    version: '0.3.7',
    date: '2026-12-30',
    highlightsZh: [
      '60fps 聊天与侧边栏滚动优化及可折叠窄轨（#578、#591、#597）：WeakMap 行复用、视口按需加载重卡片、记忆化侧边栏行/置顶瓷贴，并新增可折叠窄轨模式、未读呼吸圆点与悬浮预览。',
      '建议浮层重构、快捷短语直发与 Bot 间协作跳底（#589、#590）：转换为轻量上弹选择浮层、支持多端同步展示样式、点击快捷短语直接发送，并为 Bot 间协作抽屉新增快速跳底按钮。',
      '流中断线恢复、防陈旧刷新丢消息与语音挂断等待（#586、#596、#598、#582、#563）：错误条新增 Continue/Retry 操作，防止陈旧 transcript 刷新覆盖实时消息，等待主动来电播报完成后再挂断，并修复单美元符号/词内下划线与代理网关地址保留（#583）。',
    ],
    highlightsEn: [
      '60fps Chat & Sidebar Scroll Optimization + Collapsible Rail (#578, #591, #597): WeakMap row reuse, viewport-gated heavy cards, memoized sidebar rows/tiles, and a collapsible sidebar rail with unread dots and hover preview.',
      'Suggestions Popover, Quick-Phrase Tap-to-Send & Exchange Jump-to-Bottom (#589, #590): Upward select popover with synced display style, context-aware refresh, tap-to-send quick phrases, and quick jump-to-bottom in `AgentExchangeDrawer`.',
      'Stream Recovery, Stale Refresh Guard & Voice Hangup Wait (#586, #596, #598, #582, #563): Continue/Retry actions on turn error chips, protection against stale refreshes dropping live messages, speech playback wait before call hangup, single-dollar/underscore Markdown guards, and FRP/proxy `gatewayUrl` preservation (#583).',
    ],
    items: [
      {
        zh: '60fps 聊天与 Bot 列表滚动优化，新增可折叠侧边栏窄轨与悬浮预览（#578、#591、#597）。',
        en: '60fps chat and bot-list scrolling with collapsible sidebar rail and hover preview (#578, #591, #597).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '建议浮层重构、多端同步展示样式、快捷短语点击直发与 Bot 间协作快速跳底（#589、#590）。',
        en: 'Suggestions select popover, synced display style, tap-to-send quick phrases, and inter-bot exchange jump-to-bottom (#589, #590).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '错误条 Continue/Retry 恢复、防陈旧刷新丢消息、语音播报挂断等待与 Markdown 符号防护（#586、#596、#598、#582、#563）。',
        en: 'Turn error Continue/Retry actions, stale transcript refresh guard, voice playback wait before hangup, and Markdown dollar/underscore guards (#586, #596, #598, #582, #563).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '桌面端 Host 桥接在 FRP / 反向代理下保留可达 `gatewayUrl`（#583）。',
        en: 'Preserves reachable `gatewayUrl` behind FRP and reverse proxies in the desktop host bridge (#583).',
        platforms: ['desktop'],
      },
      {
        zh: '修复便携版 ZIP 更新回退与编码工作台 `.cmd` 启动 `EINVAL` 报错（#564）。',
        en: 'Fixes portable ZIP update fallback and `.cmd` shim `EINVAL` spawn errors in coding workbench bridges (#564).',
        platforms: ['win'],
      },
    ],
  },
  {
    version: '0.3.6',
    date: '2026-12-29',
    highlightsZh: [
      'Composer 诚实回执、SSE 去重窗与引用回复上下文（#538、#543）：持久化草稿 `clientNonce`，HTTP 409 冲突保留草稿，独立 256-ID 去重窗抑制重复回调，并透传 `replyTo` 引用消息。',
      '主题切换颜色同步与首次 SSE 握手提示优化（#548、#549）：隐藏首次连接期间的重连提示条，切换主题时同步桌面端配色。',
    ],
    highlightsEn: [
      'Truthful Composer Acks, SSE Dedupe & Quoted Reply Context (#538, #543): Persists draft `clientNonce`, preserves drafts on HTTP 409 conflict, adds independent 256-ID SSE dedupe buffers, and sends `replyTo` quoted message context.',
      'Theme Color Sync & Initial SSE Banner Fix (#548, #549): Hides the transient reconnecting banner during initial SSE handshake and keeps desktop colors synchronized on theme switch.',
    ],
    items: [
      {
        zh: 'Composer 诚实回执、`clientNonce` 持久化、HTTP 409 保留草稿、SSE 256-ID 去重窗及 `replyTo` 引用回复上下文（#538、#543）。',
        en: 'Truthful Composer acks, persistent `clientNonce`, HTTP 409 draft retention, 256-ID SSE dedupe buffers, and `replyTo` quoted reply context (#538, #543).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '隐藏首次 SSE 握手期间的重连提示条（#549）。',
        en: 'Suppresses the transient reconnecting banner during initial SSE handshake (#549).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '主题切换时保持桌面端配色同步（#548）。',
        en: 'Keeps desktop colors synchronized when switching themes (#548).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '修复 Windows 安装向导外阴影被裁剪的问题（#544）。',
        en: 'Removes the clipped outer shadow on the Windows setup wizard (#544).',
        platforms: ['win'],
      },
    ],
  },
  {
    version: '0.3.5',
    date: '2026-12-29',
    highlightsZh: [
      'Host 架构全面加固与 52 项基准 100% 通过（#533、#535、#536）：默认启用 OS 级读写隔离、原子事务 Prompt 入站与 SQLite 工具执行日志（~69× 加速）；重构回合中止状态机杜绝吞后续消息；统一上下文规划器与不可变语音历史（`audio_end_ms` 精确截断）；修复单行 JSON/长日志溢出检索（−53%/−72.5% 延迟）；精简系统提示词与工具 Schema（−22.0% 线缆体积）并消除意外工具变更；新增单调游标 + `retiredAnchors` 修复 SSE 断线重连丢末尾消息，52/52 基准严格门禁 `P0=0 P1=0`（缓存命中率 `96.7%`）。',
      'CUA 桌面操控效率 Wave 1（#536）：直接 Buffer 字节比对（0.0015 ms p50）、`expectChange` 批量截图复用（截图数 −42.9%）、并行屏幕观察（`screenshot`/`activeWindow`/`uiTree`）、5 秒显示器拓扑缓存、自适应 settle 预算、SHA-256 重复帧去重与 CUA Relay SQLite 心跳节流（写入 −99.2%）。',
      'Web / Desktop / Admin UI 体验与修复（#529、#531、#534、#535）：首次启动自动跟随系统语言（回退英文）；管理后台与模型选择器适配移动端视口；修复 OAuth 生图配置持久化与超时并补充 GPT Image 2 目录；修复 `WebFetch` Clash/Surge Fake-IP 拦截及自定义 `mcp-http` 鉴权头丢失与 HTTP 401 状态标记。',
      'Android & iOS 体验升级（#530、#532）：Android 消除富文本聊天冷启动向上滚动掉帧并去重通知渠道；双端上线自然语言任务进度文案与桌面小组件交互式轮换。',
    ],
    highlightsEn: [
      'Host Architecture Hardening & 52/52 Strict Benchmark Pass (#533, #535, #536): Defaults scoped execution to OS confinement, adds atomic prompt admission & SQLite tool execution journal (~69× faster), fences turn aborts cleanly, unifies context planning & immutable voice history with `audio_end_ms` cutoff, adds match-centered spill retrieval (−53%/−72.5% latency), compacts wire budget (−22.0%) with zero unexpected tool promotions, and fixes SSE reconnect replay via monotonic cursors + `retiredAnchors` (`52/52 PASS`, `P0=0 P1=0`, `96.7%` warm append).',
      'CUA Efficiency Wave 1 (#536): Direct Buffer frame diffing (0.0015 ms p50), `expectChange` screenshot reuse (−42.9% captures), parallel screen observation, 5s display cache, adaptive settle budgeting, SHA-256 unchanged-frame attachment reuse, and throttled CUA Relay SQLite heartbeats (−99.2% writes).',
      'Web, Desktop & Admin UI Improvements (#529, #531, #534, #535): First-run system locale detection with English fallback; mobile viewport adaptation for Admin UI & model pickers; OAuth imageGen persistence/timeout fixes with GPT Image 2 in Codex catalog; `WebFetch` Clash/Surge Fake-IP domain exemption; custom `mcp-http` auth/header preservation and HTTP 401 `auth-required` status.',
      'Android & iOS Upgrades (#530, #532): Eliminates Android cold upward scroll jank on rich chat messages, dedupes Android notification channels, and ships natural-language task progress plus interactive widget rotation on both mobile platforms.',
    ],
    items: [
      {
        zh: 'Host 架构加固（OS 隔离、SQLite 工具日志、中止状态机、SSE 单调游标重放），52/52 基准通过 `P0=0 P1=0`（#533、#535、#536）。',
        en: 'Host hardening (OS confinement, SQLite tool journal, abort fencing, SSE cursor replay), 52/52 strict benchmark pass `P0=0 P1=0` (#533, #535, #536).',
        platforms: ['all'],
      },
      {
        zh: 'CUA 效率 Wave 1：Buffer 差分、截图复用（−42.9%）、并行观察与心跳节流（−99.2%）（#536）。',
        en: 'CUA Efficiency Wave 1: Buffer diffing, screenshot reuse (−42.9%), parallel observe, and heartbeat throttling (−99.2%) (#536).',
        platforms: ['all'],
      },
      {
        zh: '首次启动跟随系统语言、移动端管理后台适配、`mcp-http` 鉴权头保留与 HTTP 401 状态修复（#529、#534、#535）。',
        en: 'First-run system locale, mobile Admin UI adaptation, `mcp-http` header preservation, and HTTP 401 state handling (#529, #534, #535).',
        platforms: ['desktop', 'web'],
      },
    ],
  },
  {
    version: '0.3.4',
    date: '2026-12-29',
    highlightsZh: [
      '统一静默回复契约并修复 `[无回复]` 与零宽空气泡（#526）：后台任务唤醒、定时任务、入站 Webhook 与主动检查统一采用空输出或精确 `NO_REPLY` 静默协议，不再出现多余的 `[无回复]` 或零宽空灰气泡，历史零宽消息读取时自动归一化隐藏。',
      'Memory v3 透明有界记忆（#517）：支持单 Bot / 全局共享作用域隔离、防投毒 `WriteGuard`、可插拔记忆 Provider、`ManageMemory` 工具以及全端记忆管理界面与实时 SSE 同步。',
      '精简提示词与工具延迟加载（#514、#516、#520、#521）：新增精简中文基础提示词预设与管理后台编辑器，CUA/GUI/浏览器重型工具按需加载，App UI 与设置链接拆入只读内置技能，并优化 `ToolSearch` 排序与上下文对齐。',
      '桌面/Web 与移动端体验升级（#509、#515、#518、#519、#522、#523）：支持侧边栏分组拖拽排序与折叠未读呼吸圆点；删除例行任务卡片立即生效；修复 Streamable-HTTP MCP 会话延迟初始化；Android 消除富链接滚动卡顿并新增 Antigravity 工作台持久化缓存；发版流水线升级为混合并行 CI 与动态 `/latest` CDN 路由。',
    ],
    highlightsEn: [
      'Unified Silent Reply Contract & Zero-Width Bubble Fix (#526): Standardizes background wakeups, scheduled routines, inbound webhooks, and proactive check-ins on empty output or exact `NO_REPLY`, eliminating spurious `[无回复]` and zero-width empty bubbles and normalizing legacy invisible-only entries cleanly on read.',
      'Memory v3 Transparent Bounded Memory (#517): Adds per-Bot/global scope isolation, anti-poisoning `WriteGuard`, pluggable memory providers, `ManageMemory` tooling, and live-synced memory UI across Host, Web, Android, and iOS.',
      'Prompt Compaction & Deferred Tools (#514, #516, #520, #521): Adds a compact Chinese base prompt preset with Admin UI editor, defers heavy CUA/GUI/browser schemas behind `ToolSearch`, moves App UI/settings links into an on-demand read-only skill, and improves `ToolSearch` ranking and context accounting.',
      'Web, Desktop & Mobile Polish (#509, #515, #518, #519, #522, #523): Adds drag-and-drop sidebar section reordering and pulsing unread dots on collapsed sections; drops deleted routine cards immediately; adds lazy Streamable-HTTP MCP session init; eliminates Android rich-link scroll jank and adds persistent Antigravity workbench caching; upgrades release CI to hybrid non-Apple builds with dynamic `/latest` CDN routing.',
    ],
    items: [
      {
        zh: '统一静默回复契约（`NO_REPLY` / 空输出），修复后台唤醒 `[无回复]` 与零宽空气泡（#526）。',
        en: 'Unified silent reply contract (`NO_REPLY` / empty output), fixing spurious `[无回复]` and zero-width bubbles (#526).',
        platforms: ['all'],
      },
      {
        zh: 'Memory v3 透明有界记忆、WriteGuard 防投毒与跨端实时同步（#517）。',
        en: 'Memory v3 transparent bounded memory, WriteGuard, and cross-client live sync (#517).',
        platforms: ['all'],
      },
      {
        zh: '侧边栏分组拖拽排序、折叠未读呼吸圆点与删除例行任务卡片立即生效（#515、#519、#523）。',
        en: 'Drag-and-drop sidebar section reordering, pulsing unread dot on collapsed sections, and instant routine deletion (#515, #519, #523).',
        platforms: ['desktop', 'web'],
      },
    ],
  },
  {
    version: '0.3.3',
    date: '2026-12-29',
    highlightsZh: [
      '自适应懒双脑（Harness v4）与两档执行模式（#493、#494、#495）：默认 `adaptive` 常规回合零额外开销，并发子代理字节一致前缀分叉首步 KV 缓存命中达 ~99.6%，长命令自动转后台并在结束时唤醒，冷窗零 LLM 微压缩回收上下文；下线旧全局 `frontdesk` 并自动无感迁移至 `adaptive`，`BotDetailPanel` 与管理后台精简为跟随全局 / 自适应 / 单脑。',
      '全端语音通话优雅挂断（`EndVoiceCall`）（#496）：Bot 结束对话后可主动调用 `EndVoiceCall`，经 `voice.ended` 协议在告别语音播放完毕后优雅挂断，不截断尾音也不触发重连循环。',
      '移动 Web 60fps 滚动优化与交互修复（#479、#480、#487、#488、#497、#502、#508、#510）：新增 Shiki HTML LRU 缓存、`Intl.DateTimeFormat` 复用、触摸端关闭悬停探针与毛玻璃/卫星动画、离屏 pane `content-visibility: hidden`；修复底部输入框拖拽遮罩卡住、窄屏侧边栏拖拽、弹窗留白、分区菜单翻转与编码工作台代理跳转，并支持官方 Grok Bot 头像风格。',
      'Host 稳定性、权限隔离与通知去噪（#465、#472、#478、#481、#483、#490、#491、#492、#499、#502）：支持 `CreateAgent`/`UpdateAgent` 配置受限 `workspaceDir`；自动化调度器增加并发防重入与超时；静默启动期孤儿告警并合并重复失败通知；隐藏被拒绝的 box 策略工具、修复管理后台用量报表崩溃与上下文窗口 `0` 误压缩、修复多端点 `testProfile()` 误路由。',
    ],
    highlightsEn: [
      'Adaptive Lazy Dual-Brain (Harness v4) & Two-Mode Execution (#493, #494, #495): Defaults to `adaptive` with zero overhead on normal turns, byte-exact prefix-sharing forks (~99.6% step-0 KV cache hit on parallel subagents), auto-background `box_exec` promotion with completion wakeup, and zero-LLM cold-window micro-compaction; retires global `frontdesk` with transparent migration to `adaptive` and trims `BotDetailPanel` / Admin UI selectors to Inherit / Adaptive / Single.',
      'Graceful Bot-Initiated Voice Call Hangup (`EndVoiceCall`) (#496): Bots can end active voice calls cleanly via the `voice.ended` audio-drain protocol without cutting off farewell TTS audio or triggering reconnect loops.',
      'Mobile Web 60fps Scroll Performance & UX Fixes (#479, #480, #487, #488, #497, #502, #508, #510): Adds Shiki HTML LRU caching, `Intl.DateTimeFormat` reuse, touch-device trim of hover probes/backdrop-filter/idle-orb animations, and `content-visibility: hidden` for inactive panes; fixes stuck composer file-drop overlay, narrow sidebar resizing, modal padding, menu auto-flip placement, Coding Workbench proxy redirects, and adds the official Grok Bot avatar style.',
      'Host Reliability, Containment & Notification Cleanup (#465, #472, #478, #481, #483, #490, #491, #492, #499, #502): Supports admin-only symlink-safe `workspaceDir` on `CreateAgent`/`UpdateAgent`; adds in-flight guards & timeouts to `AutomationScheduler`; silences startup routine orphan alerts and coalesces repeated failure notifications; hides denied box-policy tools, fixes Admin Console usage report crash, treats `0` context window as auto, and fixes multi-endpoint `router.testProfile()` misrouting.',
    ],
    items: [
      {
        zh: '自适应懒双脑（Harness v4）两档模式（`adaptive` / `single`）与字节一致前缀分叉（~99.6% 缓存命中）（#493、#494、#495）。',
        en: 'Adaptive Lazy Dual-Brain (Harness v4) two-mode execution (`adaptive` / `single`) with byte-exact prefix-sharing forks (~99.6% cache hit) (#493, #494, #495).',
        platforms: ['all'],
      },
      {
        zh: '`EndVoiceCall` 语音优雅挂断协议与官方 Grok Bot 头像风格（#496、#497）。',
        en: 'Graceful `EndVoiceCall` voice hangup protocol and official Grok Bot avatar style (#496, #497).',
        platforms: ['all'],
      },
      {
        zh: '移动 Web 60fps 滚动优化、拖拽遮罩卡住修复、窄屏侧边栏拖拽与弹窗/菜单布局修复（#479、#480、#487、#488、#502、#510）。',
        en: 'Mobile Web 60fps scroll optimizations, stuck file-drop overlay fix, narrow sidebar resizing, and modal/menu layout fixes (#479, #480, #487, #488, #502, #510).',
        platforms: ['desktop', 'web'],
      },
    ],
  },
  {
    version: '0.3.2',
    date: '2026-12-28',
    highlightsZh: [
      'Host 跨轮 KV 缓存与执行效率全面优化（#471）：压缩后 `workingState` 改走运行时增量消息；`ReadSpilledOutput` 设为常驻；新增内容寻址幂等 spill 与 Worker 前缀缓存；`syncedAttachments` 移出静态提示词；修复 Anthropic `<system-reminder>` 断点与 OpenRouter `cache_control` 注入；空闲压缩感知长缓存 TTL；并发 Worker 唤醒合并并附带 `changedFiles`；跳过未变更附件上传与已老化历史图片读取；消除 `runBotLoop` 每步 O(N) 重复开销并精简前台工具集。',
      '双脑同步默认关闭并修复 8 项协作缺陷（#467）：默认关闭 `dualBrainFrontdesk`，修复 Bot 间 `message_agent` 与工具白名单缺失、Connector/MCP 域过滤、Worker 审批死锁与高危命令护栏、唤醒分流、中断切换、图片透传与 KV 缓存一致性。',
      'OAuth 提示词缓存、扩展推理档位与流式节流（#469）：补齐 GitHub Copilot / Cursor / Qwen / Gemini 的 OAuth 提示词缓存与请求头；全端支持 `ultra` 与 `persistent` 推理强度；Host / iOS 引入流式 SSE 节流与合并渲染并修复 iOS WeatherCard 单位显示。',
      '按 Bot 工作区隔离与 Web 体验修复（#458、#462、#464、#470）：支持每 Bot 独立工作区及 `workspaceDir` 显式覆盖；聊天顶栏毛玻璃操作胶囊与可折叠 Inbound Webhook 卡片；反向代理 / FRP 下保留可达 `gatewayUrl`；剪贴板复制补充 `execCommand` 回退与失败提示。',
    ],
    highlightsEn: [
      'Host KV Cache, Worker Workflow & Loop Efficiency (#471): Moves post-compaction `workingState` out of `role: system`; makes `ReadSpilledOutput` always-on; adds content-addressed idempotent spills and Worker prefix caching; moves `syncedAttachments` to runtime context; fixes Anthropic `<system-reminder>` breakpoints and adds OpenRouter `cache_control` with 400 fallback; adds TTL-aware idle compaction, parallel worker classifiers, Auto-Review `allow` cache, concurrent worker wakeup coalescing with `changedFiles`, box attachment upload dedupe, O(N) loop hot-path cleanup, aged image skip, and slimmer `FRONTDESK_SLIM_TOOLS`.',
      'Dual-Brain Default-OFF & 8 Collaboration Fixes (#467): Defaults `dualBrainFrontdesk` back to `false` and fixes inter-bot `message_agent`/tool whitelists, Connector/MCP domain filters, worker approval deadlocks & high-risk command guardrails, wakeup triage, abort-and-pivot, image forwarding, and KV cache parity.',
      'OAuth Prompt Caching, Extended Reasoning Efforts & Streaming Throttle (#469): Adds OAuth prompt caching & headers for GitHub Copilot, Cursor, Qwen, and Gemini; adds `ultra` and `persistent` reasoning efforts across Host/Web/Android/iOS; adds SSE/DB streaming throttle on Host and 60fps coalescing on iOS plus WeatherCard unit fix.',
      'Per-Bot Workspace Isolation & Web UX Fixes (#458, #462, #464, #470): Adds per-bot workspace isolation and explicit `workspaceDir` overrides, frosted chat header action pill & collapsible Inbound Webhook card, reachable `gatewayUrl` preservation behind FRP/reverse proxies, and `execCommand` clipboard fallback with error feedback.',
    ],
    items: [
      {
        zh: '13 项 KV 缓存、Worker 工作流合并与每步循环效率优化（#471）；双脑模式默认关闭并修复 8 项工具与审批问题（#467）。',
        en: '13 KV-cache, worker workflow coalescing, and per-step loop efficiency optimizations (#471); Dual-Brain defaulted off with 8 tool/approval fixes (#467).',
        platforms: ['all'],
      },
      {
        zh: 'OAuth 提示词缓存与扩展推理档位（`ultra` / `persistent`），以及流式节流与每 Bot 工作区隔离（#458、#469）。',
        en: 'OAuth prompt caching, extended reasoning efforts (`ultra` / `persistent`), streaming throttle, and per-bot workspace isolation (#458, #469).',
        platforms: ['all'],
      },
      {
        zh: 'Web 端顶栏毛玻璃胶囊、可折叠 Webhook 卡片、FRP `gatewayUrl` 保留与剪贴板 `execCommand` 回退（#462、#464、#470）。',
        en: 'Web UI frosted header action pill, collapsible Webhook card, FRP `gatewayUrl` preservation, and `execCommand` clipboard fallback (#462, #464, #470).',
        platforms: ['web'],
      },
    ],
  },
  {
    version: '0.3.1',
    date: '2026-12-28',
    highlightsZh: [
      '插件富文本链接修复：Web / Android / iOS 现已支持将反引号包裹或裸写的 `/plugins/...`、`/plugin-ui/...`、`/local/plugins/.../ui` 路径自动识别为可点击的友好链接芯片（如 `反重力远程 · 94e2d042`），插件停用时平滑降级为纯文本（#459）。',
      '移动端任务胶囊与列表分组优化：前台空闲但后台 Worker 运行中的 Bot 正确归入「进行中」并常驻顶部任务胶囊，当 `done == total` 时显示不确定进度转圈而非卡住的 100% 圆环（#459）。',
      '桌面端对齐的左下角动态 Bot 气泡：Android 与 iOS 接入 `getSessionProjection`（3 秒静默轮询、零加载闪烁、无停止/催促按钮），支持内联计划批准/驳回与长期目标暂停/恢复（#459）。',
      'Android 编码工作台全面重构与下载支持：消除黑屏闪现与首屏卡顿，支持系统返回键与页内后退、全非端口页在浏览器打开（同步修复 iOS）、文件上传选择器以及 `blob:` / `data:` / 同源鉴权 HTTP 下载保存到系统下载目录（#459）。',
      '修复 Android 未读消息雪崩提示：修复历史消息向前加载时被误判为数百条新消息的问题（`↓ 635 条新消息` / `未在已加载的记录中找到该消息`）（#459）。',
    ],
    highlightsEn: [
      'Plugin Rich Link Fix: Web, Android, and iOS now turn both backtick-wrapped and bare `/plugins/...`, `/plugin-ui/...`, and `/local/plugins/.../ui` paths into clickable friendly chips (e.g. `Antigravity Remote · 94e2d042`), degrading cleanly when disabled (#459).',
      'Mobile Task Capsule & Grouping: Bots with idle frontdesk and active background workers now classify into Running and keep the top Task Capsule visible, showing an indeterminate spinner instead of a stuck 100% ring when `done == total` (#459).',
      'Desktop-Parity Bottom-Left Activity Popover: Android and iOS now poll `getSessionProjection` every 3s without loading spinner flicker or stop/nudge clutter, adding inline Plan Approve/Reject and Goal Pause/Resume (#459).',
      'Android Coding Workbench Overhaul & Downloads: Eliminates black flash and startup freeze, adds in-page browser Back navigation, enables Open-in-Browser for all non-ports-grid tabs (also fixed on iOS), adds file upload chooser, and saves `blob:`, `data:`, and same-origin authenticated HTTP downloads to MediaStore Downloads (#459).',
      'Android Unread Arrival Avalanche Fix: Prevents prepended older history and hidden tool rows from triggering false unread arrival counts or jump-to-message errors (#459).',
    ],
    items: [
      {
        zh: '支持反引号包裹及裸写的 `/plugins/...`、`/plugin-ui/...`、`/local/plugins/.../ui` 路径自动转为可点击友好链接芯片（如 `反重力远程 · 94e2d042`）（#459）。',
        en: 'Linkifies both backtick-wrapped and bare `/plugins/...`, `/plugin-ui/...`, and `/local/plugins/.../ui` paths into clickable friendly chips (e.g. `Antigravity Remote · 94e2d042`) (#459).',
        platforms: ['all'],
      },
      {
        zh: '移动端「进行中」分组、顶部任务胶囊、桌面端对齐的左下角动态 Bot 气泡与 `getSessionProjection` 静默轮询（#459）。',
        en: 'Mobile Running grouping, top Task Capsule visibility, and Desktop-parity bottom-left activity popover backed by silent `getSessionProjection` polling (#459).',
        platforms: ['all'],
      },
      {
        zh: 'Web 端工作台与插件链接行为对齐（#459）。',
        en: 'Web UI plugin link rendering parity for backtick and bare routes (#459).',
        platforms: ['web'],
      },
    ],
  },
  {
    version: '0.3.0',
    date: '2026-12-28',
    highlightsZh: [
      '双脑前台默认开启与并行加速：主从模式（dualBrainFrontdesk）现已默认开启，更新后直接生效（管理后台可随时关闭）；主线程专注即时沟通与轻量问答，重任务并发派发至独立后台线程并在派单后单轮自动收尾，路由提示改为持久化隐藏锚点不破坏 KV 缓存（#427、#442、#449）。',
      '跨轮 KV 缓存稳定化与 Harness v3：引入 dsh 启发式上下文增量、热压缩、规范化工具与分叉子代理策略，消除缓存悬崖并恢复语音缓存命中；升级只读并发、结果落盘、持久化恢复、ToolSearch、Plan Mode、Goal/Ralph 循环与多上下文独立压缩（#416、#419、#422、#431、#435、#440）。',
      '主动语音来电与全端语音革新：支持可选 Bot 主动来电弹窗与后台唤醒（#443）；隔离语音工作线程防止阻塞与重复播报（#434）；新增 Watch-Along 屏幕记忆与边讲边画演示教学录屏（#438）；语音备忘录支持流式占位与合成就绪自动播放（#426、#451），打断说话完整保留 ASR 开口词（#441），并统一 /model 语音媒体注册表（#407）。',
      'Memory v2、Vault 与统一 MCP / 编码工作台：支持 Memory v2 自动提取、Auto Dream 与外部记忆提供商（Mem0 / Supermemory / Honcho / Hindsight）及 Vault 密钥重复编辑（#447）；统一 MCP 桥接、跨工具交接与 ACP 编码工作台引擎（#414、#430）；接入 trycua cua-driver 后台无感 CUA（#411、#413）。',
      '小组件、灵动岛与稳定性修复：统一任务胶囊 / 小组件 / 实时活动并新增样式定制预览（#429、#444）；后台任务期间左下角动态 Bot 常驻并去除弹窗闪烁（#433、#439、#450）；修复后台视频/文件产物交付（#450）、未读角标自动对账（#446）、Favicon 抖动（#452）、图表悬停抖动（#448）与 Markdown 表格滚动条（#409、#410）。',
    ],
    highlightsEn: [
      'Dual-Brain Frontdesk Default-ON & Parallel Dispatch: Dual-brain orchestration (dualBrainFrontdesk) is now enabled by default and active immediately after upgrading (toggleable in Admin UI); dispatches heavy work to parallel non-blocking worker threads (1-call auto-end) with persisted anchored lane hints preserving KV cache stability (#427, #442, #449).',
      'KV Cache Stabilization & Harness v3: Ships dsh-inspired context deltas, warm compaction, canonical tool ordering, and forked subagents to eliminate cache cliffs and restore voice cache hits; upgrades read-only concurrency, spill-to-disk, durable resume, ToolSearch, Plan Mode, Goal/Ralph loops, and multi-thread context windows with scoped compaction (#416, #419, #422, #431, #435, #440).',
      'Proactive Incoming Calls & Voice Overhaul: Adds opt-in Bot-initiated voice calls with popups and background wake-up (#443), isolated voice workers (#434), Watch-Along screen memory and Teach-by-Demonstration recording (#438), streaming voice memo bubbles with auto-play on synthesis ready (#426, #451), barge-in ASR preservation (#441), and a unified /model voice & media registry (#407).',
      'Memory v2, Vault & Unified MCP / Coding Workbench: Adds Memory v2 auto-extraction, Auto Dream, external providers (Mem0/Supermemory/Honcho/Hindsight), and repeatable Vault secret editing (#447); ships unified MCP bridge, ACP workbench engine, and coding-workbench plugin (#414, #430); integrates trycua cua-driver background CUA (#411, #413).',
      'Widgets, Live Activities & Reliability Fixes: Unifies Task Capsule, Smart Widgets, and Live Activities with style preview and quick pin (#429, #444); keeps the living bottom-left Bot visible during background work without popover flicker (#433, #439, #450); fixes worker video/file delivery (#450), activity inbox unread badges (#446), favicon flicker (#452), chart hover jitter (#448), and Markdown table scrollbars (#409, #410).',
    ],
    items: [
      {
        zh: '双脑前台（主从模式）现已默认开启（管理后台可随时关闭），支持并行非阻塞派单、可选 JEV 决策路由、4 向 + NEW_TASK 运行中插话，并持久化路由锚点保护跨轮 KV 缓存（#427、#442、#449）。',
        en: 'Dual-brain frontdesk is now enabled by default (toggleable in Admin UI) with parallel non-blocking dispatch, optional JEV routing, 4-way + NEW_TASK interjection, and persisted lane hints preserving KV cache stability (#427, #442, #449).',
        platforms: ['all'],
      },
      {
        zh: '消除跨轮 KV 缓存悬崖，新增上下文增量、热压缩、规范化工具与多上下文线程独立检查/压缩/角色化用量统计（#415、#416、#431、#435、#440）。',
        en: 'Eliminates cross-turn KV cache cliffs with context deltas, warm compaction, canonical tools, and multi-thread context inspection/compaction/analytics (#415, #416, #431, #435, #440).',
        platforms: ['all'],
      },
      {
        zh: '新增可选 Bot 主动语音来电、隔离语音工作线程、Watch-Along 屏幕记忆、边讲边画演示教学录屏、Barge-in ASR 保留与语音备忘录自动播放（#426、#434、#438、#441、#443、#451）。',
        en: 'Adds opt-in proactive Bot calls, isolated voice workers, Watch-Along screen memory, Teach-by-Demo recording, barge-in ASR preservation, and voice memo auto-play (#426, #434, #438, #441, #443, #451).',
        platforms: ['all'],
      },
      {
        zh: '新增 Memory v2 自动提取、外部记忆提供商与 Vault 密钥重复编辑（#447）；统一 MCP 桥接、ACP 编码工作台与后台无感 CUA（trycua cua-driver）（#411、#413、#414、#430）。',
        en: 'Adds Memory v2 auto-extraction, external memory providers, repeatable Vault secret editing (#447), unified MCP bridge, ACP workbench, and trycua cua-driver CUA (#411, #413, #414, #430).',
        platforms: ['all'],
      },
      {
        zh: '修复后台任务视频/文件产物交付、未读角标自动对账与自然第一人称话术，后台任务期间左下角动态 Bot 常驻（#446、#450）。',
        en: 'Fixes worker video/file artifact delivery, activity inbox unread reconciliation, and first-person voice, keeping the living Bot visible during background work (#446, #450).',
        platforms: ['all'],
      },
      {
        zh: '修复行内链接 Favicon 水平闪烁（#452）、图表悬停抖动（#448）、Markdown 裸 <br> 与表格滚动条/全屏弹窗适配（#409、#410）。',
        en: 'Fixes inline link favicon horizontal flicker (#452), chart hover jitter (#448), bare <br> line breaks, and Markdown table scrollbars/modals (#409, #410).',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '改进 Windows 麦克风拾音、AGC、设备选择、STT 语言处理与 CUA UTF-8 编码（#428、#434）。',
        en: 'Improves Windows mic pickup, AGC, device selection, STT language handling, and CUA UTF-8 encoding (#428, #434).',
        platforms: ['win'],
      },
    ],
  },
  {
    version: '0.2.1',
    date: '2026-12-27',
    highlightsZh: [
      'Host v0.2.1 新增智能旋转桌面小组件数据接口（GET /local/widget/deck）、灵动岛与实时任务状态推送，以及移动端四维网络诊断与手动重连错误反馈支持。',
      '新增 Google / OpenAI / System-One 多厂商 Decisions 决策模型适配（#393）；修复 VNC 顶层桥接浮层与跨模式共享浏览器状态同步（#400）。',
      '修复 Host 无感重启时的 HTTP 长连接死锁（#395）以及 Box 镜像摘要一致时的重复更新循环（#397），并优化桌面端 CUA 指示器按长任务门控与独立「原生电脑控制」设置。',
    ],
    highlightsEn: [
      'Host v0.2.1 adds the smart rotating home-screen widget deck API (GET /local/widget/deck), Dynamic Island & Live Updates push support, and 4-category mobile network diagnostics with humanized reconnect error feedback.',
      'Adds multi-vendor Google / OpenAI / System-One Decisions model adapters (#393) and fixes VNC parent-origin bridge overlays and cross-mode shared browser sync (#400).',
      'Prevents seamless Host restart deadlocks on open HTTP sockets (#395), stops Box manifest update loops when digests match (#397), and gates desktop CUA indicators to long-running Bot-scoped tasks with standalone Native Computer Control settings.',
    ],
    items: [
      {
        zh: 'Host v0.2.1 新增智能旋转桌面小组件数据接口（GET /local/widget/deck）、灵动岛与实时任务状态推送，以及四维网络诊断与手动重连错误反馈支持。',
        en: 'Host v0.2.1 adds the smart rotating home-screen widget deck API (GET /local/widget/deck), Dynamic Island & Live Updates push support, and 4-category network diagnostics with humanized reconnect feedback.',
        platforms: ['all'],
      },
      {
        zh: '新增 Google / OpenAI / System-One 多厂商 Decisions 决策模型适配（#393）；修复 VNC 顶层桥接浮层与跨模式共享浏览器状态同步（#400）。',
        en: 'Adds Google / OpenAI / System-One Decisions model adapters (#393) and fixes VNC parent-origin bridge overlays and cross-mode shared browser sync (#400).',
        platforms: ['all'],
      },
      {
        zh: '修复 Host 无感重启时的 HTTP 长连接死锁（#395）以及 Box 镜像摘要一致时的重复更新循环（#397）。',
        en: 'Prevents seamless Host restart deadlocks on open HTTP sockets (#395) and stops Box manifest update loops when digests match (#397).',
        platforms: ['all'],
      },
      {
        zh: '桌面端 CUA 指示器按长任务与 Bot 维度精准门控，并拆出独立「原生电脑控制」设置面板。',
        en: 'Desktop CUA indicators are now gated to long-running Bot-scoped tasks with a standalone Native Computer Control settings panel.',
        platforms: ['desktop'],
      },
      {
        zh: '修复 Windows 悬浮按钮在任务栏显示为独立窗口的问题。',
        en: 'Fixes the Windows floating button appearing as a separate taskbar window.',
        platforms: ['win'],
      },
      {
        zh: '为 v0.2.0 之前的 Linux 桌面客户端提供明确的手动升级引导提示（#396）。',
        en: 'Prompts manual upgrade guidance for pre-v0.2.0 Linux desktop clients (#396).',
        platforms: ['linux'],
      },
    ],
  },
  {
    version: '0.2.0',
    date: '2026-12-27',
    highlightsZh: [
      'Host v0.2.0 原生多模态识图门控与「语音与媒体」多接入重构：支持原生视觉的模型直接识图，自动隐藏冗余外部识图工具；每项语音与媒体能力均支持主选 / 次选 / 备用多接入配置、故障自动切换与折叠卡片一键切换。',
      '全新 Native CUA v2、Canvas 批注能力与全局设置模糊搜索；桌面端 Spotlight 浮窗全面升级，支持指点屏幕对话、语音通话与快捷入口。',
      '新增 OAuth 2.1 DCR / Composio 与对话内连接器授权卡片、Decision 模型与自适应路由、7 档可视化 Routine 定时任务编排，并加固 Tailcat 节点就绪与故障切换及客户端自动更新体验。',
    ],
    highlightsEn: [
      'Host v0.2.0 introduces native multimodal vision gating (vision-capable models inspect images directly while redundant external vision tools are hidden automatically) and redesigns Voice & Media with multi-connection primary/secondary/backup failover and collapsible quick-switch cards.',
      'Ships Native CUA v2, Canvas annotations, and fuzzy Settings search, plus an upgraded Desktop Spotlight floating experience with Point-and-Chat, Voice Call, and quick access.',
      'Adds OAuth 2.1 DCR / Composio and in-chat connector authorization cards, Decision model & adaptive routing, a visual 7-tier Routine scheduler, and hardened Tailcat peer readiness/failover and updater flows.',
    ],
    items: [
      {
        zh: 'Host v0.2.0 原生多模态识图门控与「语音与媒体」多接入重构：支持原生视觉的模型直接识图，自动隐藏冗余外部识图工具；每项语音与媒体能力均支持主选 / 次选 / 备用多接入配置、故障自动切换与折叠卡片一键切换。',
        en: 'Host v0.2.0 introduces native multimodal vision gating (vision-capable models inspect images directly while redundant external vision tools are hidden automatically) and redesigns Voice & Media with multi-connection primary/secondary/backup failover and collapsible quick-switch cards.',
        platforms: ['all'],
      },
      {
        zh: '全新 Native CUA v2、Canvas 批注能力与全局设置模糊搜索，大幅提升复杂任务交互效率。',
        en: 'Ships Native CUA v2, Canvas annotations, and fuzzy Settings search for smoother multi-step workflows.',
        platforms: ['all'],
      },
      {
        zh: '桌面端 Spotlight 浮窗全面升级，支持指点屏幕对话、语音通话与快捷入口，并完善客户端自动更新体验。',
        en: 'Upgraded Desktop Spotlight floating experience with Point-and-Chat, Voice Call, and quick access, along with improved in-app auto-update flows.',
        platforms: ['desktop'],
      },
      {
        zh: '新增 OAuth 2.1 DCR / Composio 与对话内连接器授权卡片、Decision 模型与自适应路由、7 档可视化 Routine 定时任务编排，并加固 Tailcat 节点就绪与故障切换稳定性。',
        en: 'Adds OAuth 2.1 DCR / Composio and in-chat connector authorization cards, Decision model & adaptive routing, a visual 7-tier Routine scheduler, and hardened Tailcat peer readiness/failover.',
        platforms: ['all'],
      },
    ],
  },
  {
    version: '0.1.31',
    date: '2026-12-26',
    highlightsZh: [
      'Host v0.1.24 多租户权限与隔离体系全面重构：严守数据面与控制面分离（管理员日常聊天默认仅展示自己的 Bot，新增只读租户视角切换器）、Fail-Closed 权限模型、全链路 SSRF/本地 MCP/插件/CUA/Canvas/Box/记忆隔离、每用户配额与高风险命令审批防绕过。',
      '移除聊天文件 25 MB / 200 MB 上传上限：Host 改为分片流式落盘校验与 Box 流式同步，各客户端同步放开大文件聊天上传。',
      '全端权限门控与账号切换缓存清理机制对齐，确保多租户切换与受限角色访问行为一致。',
    ],
    highlightsEn: [
      'Host v0.1.24 overhauls multi-tenant permissions and isolation: strict data-plane vs. control-plane split (admins see only their own Bots by default with an optional read-only tenant inspection switcher), fail-closed authorization, full SSRF/local-MCP/plugin/CUA/Canvas/Box/memory isolation, per-user quotas, and non-bypassable high-risk shell guardrails for members.',
      'Removed the 25 MB / 200 MB chat file upload limits: Host now commits chunked uploads via streaming disk writes and streams Box attachment sync, unlocking large chat file uploads across all clients.',
      'Aligned fail-closed role checks and account-switch cache purging across clients for consistent multi-tenant isolation.',
    ],
    items: [
      {
        zh: 'Host v0.1.24 多租户权限与隔离体系全面重构：严守数据面与控制面分离（管理员日常聊天默认仅展示自己的 Bot，新增只读租户视角切换器）、Fail-Closed 权限模型、全链路 SSRF/本地 MCP/插件/CUA/Canvas/Box/记忆隔离、每用户配额与高风险命令审批防绕过。',
        en: 'Host v0.1.24 overhauls multi-tenant permissions and isolation: strict data-plane vs. control-plane split (admins see only their own Bots by default with an optional read-only tenant inspection switcher), fail-closed authorization, full SSRF/local-MCP/plugin/CUA/Canvas/Box/memory isolation, per-user quotas, and non-bypassable high-risk shell guardrails for members.',
        platforms: ['all'],
      },
      {
        zh: '移除聊天文件 25 MB / 200 MB 上传上限：Host 改为分片流式落盘校验与 Box 流式同步，各客户端同步放开大文件聊天上传。',
        en: 'Removed the 25 MB / 200 MB chat file upload limits: Host now commits chunked uploads via streaming disk writes and streams Box attachment sync, unlocking large chat file uploads across all clients.',
        platforms: ['all'],
      },
      {
        zh: '全端权限门控与账号切换缓存清理机制对齐，确保多租户切换与受限角色访问行为一致。',
        en: 'Aligned fail-closed role checks and account-switch cache purging across clients for consistent multi-tenant isolation.',
        platforms: ['all'],
      },
      {
        zh: '移动端浏览器视频查看（LightboxModal）支持双指缩放、拖拽平移与双击复位。',
        en: 'Mobile Web video viewer (LightboxModal) now supports pinch-to-zoom, pan, and double-tap reset.',
        platforms: ['web'],
      },
    ],
  },
  {
    version: '0.1.30',
    date: '2026-12-26',
    highlightsZh: [
      'Host v0.1.23 修复 agy-remote 完成/等待审批触发器在 Tunnel 模式及带 projectId/projectName 过滤时无法触发的问题（#347），并补齐事件元数据与触发器可观测性日志；支持在发起任务与发消息工具中附带图片附件。',
      'Host v0.1.23 新增可选 voiceCall 场景路由（轻量语音 sidecar，#340），优化 widget/表单选择回传标签与 reasoning 标签隔离（#345），Routine cron 时区默认跟随 userTimeZone 并支持 schema 推送 URL 键（#339），支持热插拔 manifest 声明的插件 Deep Link。',
      '修复运行中或已读会话出现幻影未读蓝点的问题，并重设计模型选择体验（官方厂商图标与可折叠 Provider 列表）。',
    ],
    highlightsEn: [
      'Host v0.1.23 fixes agy-remote task_done/waiting_for_user triggers over WS tunnels (#347) with projectId/projectName enrichment and trigger observability logging, and adds image attachment support for agy-remote task/message tools.',
      'Host v0.1.23 adds optional voiceCall scenario routing with a lightweight voice sidecar (#340), formats widget/form selection follow-ups with labels while isolating reasoning tags (#345), defaults routine cron timeZone to userTimeZone and supports schema push URL keys (#339), and supports hot-pluggable manifest-declared plugin deep links.',
      'Fixed phantom unread blue dots for running and already-read chats, and refreshed the model picker experience with official vendor icons and collapsible provider lists.',
    ],
    items: [
      {
        zh: 'Host v0.1.23 修复 agy-remote 完成/等待审批触发器在 Tunnel 模式及带 projectId/projectName 过滤时无法触发的问题（#347），并补齐事件元数据与触发器可观测性日志；支持在发起任务与发消息工具中附带图片附件。',
        en: 'Host v0.1.23 fixes agy-remote task_done/waiting_for_user triggers over WS tunnels (#347) with projectId/projectName enrichment and trigger observability logging, and adds image attachment support for agy-remote task/message tools.',
        platforms: ['all'],
      },
      {
        zh: 'Host v0.1.23 新增可选 voiceCall 场景路由（轻量语音 sidecar，#340），优化 widget/表单选择回传标签与 reasoning 标签隔离（#345），Routine cron 时区默认跟随 userTimeZone 并支持 schema 推送 URL 键（#339），支持热插拔 manifest 声明的插件 Deep Link。',
        en: 'Host v0.1.23 adds optional voiceCall scenario routing with a lightweight voice sidecar (#340), formats widget/form selection follow-ups with labels while isolating reasoning tags (#345), defaults routine cron timeZone to userTimeZone and supports schema push URL keys (#339), and supports hot-pluggable manifest-declared plugin deep links.',
        platforms: ['all'],
      },
      {
        zh: '修复运行中或已读会话出现幻影未读蓝点的问题，并重设计模型选择体验（官方厂商图标与可折叠 Provider 列表）。',
        en: 'Fixed phantom unread blue dots for running and already-read chats, and refreshed the model picker experience with official vendor icons and collapsible provider lists.',
        platforms: ['all'],
      },
    ],
  },
  {
    version: '0.1.29',
    date: '2026-12-26',
    highlightsZh: [
      'Host v0.1.22 全面稳定性与安全加固：修复 Gemini/Anthropic/OpenAI 多模型协议与上下文压缩边界、Box/Instabox/CUA/插件/技能权限隔离、异常 Host 请求头 DoS 防护、媒体流与插件 UI Ticket 鉴权、OAuth 原地刷新及管理后台多项表单对齐。',
      '主动关怀自动降级与休眠：多次未回复或长期无交互的 Bot 会自动渐进拉长间隔并进入休眠（避免频繁唤醒闲置 Bot），用户重新回复后自动恢复。',
      '修复桌面端与 Web 端切换 Bot 会话时的 keep-alive 列表空白问题（Virtuoso epoch 重建与激活滚动恢复、工具尾部自动回填），并在切换后保留已加载的历史消息。',
      'Host v0.1.21 支持重启后自动恢复中断与排队中的任务并修复悬挂工具调用；新增按可见消息计数的转录窗口、task_key 兼容匹配与工具异常隔离，缓冲纯空白流式分片以消除空气泡。',
    ],
    highlightsEn: [
      'Host v0.1.22 comprehensive stability & security hardening: fixed Gemini/Anthropic/OpenAI provider & compaction edge cases, Box/Instabox/CUA/plugin/skill permission boundaries, malformed-Host/upgrade DoS protections, ticketed media/plugin-UI auth, in-place OAuth token refresh, and Admin Console parity.',
      'Automatic proactive care degradation & dormancy: inactive Bots with repeated unanswered outreach progressively back off and enter dormant mode to avoid unnecessary wake-ups, resetting automatically once the user replies.',
      'Fixed keep-alive <Virtuoso> blank screens when switching Bots (epoch remount guard, activation scroll recovery, auto-backfill for tool-only tails) and preserved loaded older history across chat switches.',
      'Host v0.1.21 auto-resumes interrupted and queued turns on restart with dangling tool-call repair; added display-aware transcript windowing, task_key matching for tracked tasks, safe tool error containment, and blank streaming chunk buffering.',
    ],
    items: [
      {
        zh: 'Host v0.1.22 全面稳定性与安全加固：修复 Gemini/Anthropic/OpenAI 多模型协议与上下文压缩边界、Box/Instabox/CUA/插件/技能权限隔离、异常 Host 请求头 DoS 防护、媒体流与插件 UI Ticket 鉴权、OAuth 原地刷新及管理后台多项表单对齐。',
        en: 'Host v0.1.22 comprehensive stability & security hardening: fixed Gemini/Anthropic/OpenAI provider & compaction edge cases, Box/Instabox/CUA/plugin/skill permission boundaries, malformed-Host/upgrade DoS protections, ticketed media/plugin-UI auth, in-place OAuth token refresh, and Admin Console parity.',
        platforms: ['all'],
      },
      {
        zh: '主动关怀自动降级与休眠：多次未回复或长期无交互的 Bot 会自动渐进拉长间隔并进入休眠（避免频繁唤醒闲置 Bot），用户重新回复后自动恢复。',
        en: 'Automatic proactive care degradation & dormancy: inactive Bots with repeated unanswered outreach progressively back off and enter dormant mode to avoid unnecessary wake-ups, resetting automatically once the user replies.',
        platforms: ['all'],
      },
      {
        zh: '修复桌面端与 Web 端切换 Bot 会话时的 keep-alive 列表空白问题（Virtuoso epoch 重建与激活滚动恢复、工具尾部自动回填），并在切换后保留已加载的历史消息。',
        en: 'Fixed keep-alive <Virtuoso> blank screens when switching Bots (epoch remount guard, activation scroll recovery, auto-backfill for tool-only tails) and preserved loaded older history across chat switches.',
        platforms: ['desktop', 'web'],
      },
      {
        zh: 'Host v0.1.21 支持重启后自动恢复中断与排队中的任务并修复悬挂工具调用；新增按可见消息计数的转录窗口、task_key 兼容匹配与工具异常隔离，缓冲纯空白流式分片以消除空气泡。',
        en: 'Host v0.1.21 auto-resumes interrupted and queued turns on restart with dangling tool-call repair; added display-aware transcript windowing, task_key matching for tracked tasks, safe tool error containment, and blank streaming chunk buffering.',
        platforms: ['all'],
      },
    ],
  },
  {
    version: '0.1.28',
    date: '2026-12-25',
    highlightsZh: [
      '优化前后台切换与休眠唤醒后的 SSE 长连接恢复：支持零延迟唤醒退避队列、快速响应头超时检测与失效连接池清理。',
      '修复切回前台后消息发送误卡「待发送队列」及重连后待发消息等待旧退避计时的问题，恢复在线即刻冲刷。',
      'Host 端强化旧版迁移完整性并开启 SSE TCP Keep-Alive 与 NoDelay，加速连接状态感知。',
    ],
    highlightsEn: [
      'Accelerated foreground/wake SSE reconnection with zero-delay backoff wakeups, fast header timeouts, and stale connection eviction.',
      'Fixed outgoing messages stalling in the queued state right after foreground return and flushed pending outbox items immediately upon reconnect.',
      'Hardened Host legacy migration completeness and enabled SSE TCP Keep-Alive & NoDelay for faster link recovery.',
    ],
    items: [
      {
        zh: '优化前后台切换与休眠唤醒后的 SSE 长连接恢复：支持零延迟唤醒退避队列、快速响应头超时检测与失效连接池清理。',
        en: 'Accelerated foreground/wake SSE reconnection with zero-delay backoff wakeups, fast header timeouts, and stale connection eviction.',
        platforms: ['all'],
      },
      {
        zh: '修复切回前台后消息发送误卡「待发送队列」及重连后待发消息等待旧退避计时的问题，恢复在线即刻冲刷。',
        en: 'Fixed outgoing messages stalling in the queued state right after foreground return and flushed pending outbox items immediately upon reconnect.',
        platforms: ['all'],
      },
      {
        zh: 'Host 端强化旧版迁移完整性并开启 SSE TCP Keep-Alive 与 NoDelay，加速连接状态感知。',
        en: 'Hardened Host legacy migration completeness and enabled SSE TCP Keep-Alive & NoDelay for faster link recovery.',
        platforms: ['all'],
      },
    ],
  },
  {
    version: '0.1.27',
    date: '2026-12-25',
    highlightsZh: [
      '设置结构精简重组：「外观与交互」移至第二栏，拆清账户、外观与通知分组。',
      '独立拎出「流式回答」开关，置于「对话与流式」顶部，不再混入外观或会话列表设置。',
      '优化云电脑 VNC 启动连接遮罩、超时与旧版回退；修复 Host 系统更新弹窗关闭回调并增强网络/OAuth 重试。',
    ],
    highlightsEn: [
      'Reorganized Settings cleanly: moved Appearance & Interaction to the 2nd section and separated Account, Appearance, and Notifications.',
      'Extracted Streaming Replies into a standalone card at the top of Chat & Streaming instead of burying it inside Appearance or Conversation List.',
      'Improved cloud computer VNC connecting overlay, connect timeout, and legacy fallback; fixed Host system update modal close callback and hardened network/OAuth retries.',
    ],
    items: [
      {
        zh: '设置结构精简重组：「外观与交互」移至第二栏，拆清账户、外观与通知分组。',
        en: 'Reorganized Settings cleanly: moved Appearance & Interaction to the 2nd section and separated Account, Appearance, and Notifications.',
        platforms: ['all'],
      },
      {
        zh: '独立拎出「流式回答」开关，置于「对话与流式」顶部，不再混入外观或会话列表设置。',
        en: 'Extracted Streaming Replies into a standalone card at the top of Chat & Streaming instead of burying it inside Appearance or Conversation List.',
        platforms: ['all'],
      },
      {
        zh: '优化云电脑 VNC 启动连接遮罩、超时与旧版回退，并修复 Host 系统更新弹窗关闭回调。',
        en: 'Improved cloud computer VNC connecting overlay, connect timeout, and legacy fallback, and fixed Host system update modal close callback.',
        platforms: ['all'],
      },
    ],
  },
  {
    version: '0.1.22',
    date: '2026-12-25',
    highlightsZh: [
      '严格插件化改造：Antigravity 远程、编码工作台与本地端口预览仅在安装并启用后显示，隔离多账号插件缓存，修复工作台 404/未启用报错展示与 Windows 标题栏按钮遮挡。',
      '桌面端内置真实 Plugin SDK（安装、卸载、启用/停用持久化与安全 UI 资源读取），优化旧版 Host 兼容提示。',
      '恢复原版流体光球星环绕转粒子动效（哑光配色无炫光），桌面端/Web 端切换 Bot 会话秒开无白屏闪烁。',
      'Android 端 Bot 长按升级为 iOS 同款 Peek & Pop 预览卡片与背景模糊菜单。',
      '仓库结构精简重构：移除各端 `-native` 后缀，合并备份旧版 `main` 为 `legacy-main`，纯自研版本成为主分支。',
    ],
    highlightsEn: [
      'Strict plugin gating: Antigravity Remote, Coding Workbench, and Local Port Preview only appear when installed & enabled, with per-account plugin cache isolation, friendly workbench error recovery, and Windows titlebar overlay clearance.',
      'Added full desktop Plugin SDK support (install, uninstall, persisted toggle, and safe UI asset reads) with clearer legacy Host compatibility diagnostics.',
      'Restored the original matte orbiting satellite particle on the fluid orb avatar, and added instant keep-alive/prefetched Bot switching on Desktop & Web with zero blank-white flash.',
      'Upgraded Android Bot long-press to iOS-style Peek & Pop preview card with dimmed/blurred action menu.',
      'Cleaned up repository structure by removing `-native` suffixes, backing up legacy `main` to `legacy-main`, and promoting self-developed RokBot to `main`.',
    ],
    items: [
      {
        zh: '严格插件化改造：Antigravity 远程、编码工作台与本地端口预览仅在安装并启用后显示，隔离多账号插件缓存并修复工作台 404/未启用报错展示。',
        en: 'Strict plugin gating: Antigravity Remote, Coding Workbench, and Local Port Preview only appear when installed & enabled, with per-account plugin cache isolation and friendly workbench error recovery.',
        platforms: ['all'],
      },
      {
        zh: '修复 Windows 标题栏按钮遮挡工作台右上角操作的问题。',
        en: 'Fixed Windows titlebar window controls overlapping top-right workbench actions.',
        platforms: ['win'],
      },
      {
        zh: '桌面端内置真实 Plugin SDK（安装、卸载、启用/停用持久化与安全 UI 资源读取），优化旧版 Host 兼容提示。',
        en: 'Added full desktop Plugin SDK support (install, uninstall, persisted toggle, and safe UI asset reads) with clearer legacy Host compatibility diagnostics.',
        platforms: ['desktop'],
      },
      {
        zh: '桌面端/Web 端切换 Bot 会话秒开无白屏闪烁，恢复原版流体光球星环绕转粒子动效（哑光配色无炫光）。',
        en: 'Added instant keep-alive/prefetched Bot switching on Desktop & Web with zero blank-white flash, and restored the original matte orbiting satellite particle on the fluid orb avatar.',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '仓库结构精简重构：移除各端 `-native` 后缀，纯自研版本成为主分支。',
        en: 'Cleaned up repository structure by removing `-native` suffixes and promoting self-developed RokBot to `main`.',
        platforms: ['all'],
      },
    ],
  },
  {
    version: '0.1.21',
    date: '2026-12-25',
    highlightsZh: [
      '新版 Host 插件化三层深度集成：常驻保活工作台（Antigravity 远程 / Codex & Claude 编码工作台 / 本地端口预览）、电脑托管状态融合、消息菜单交给工作台、/agy 与 /workbench 命令，以及任务完成通知点击直达对应会话。',
      '全端支持流式语音转写，说话时实时增量出字且无重复。',
      '修复桌面端顶部悬浮通话与操作按钮被窗口拖拽拦截的问题，修复反重力 AGY Remote 桌面端黑屏，兼容全局搜索 searchMessages。',
      '修复群聊 Bot 改名同步、头像置于名称左侧并移除冗余快速 @ 栏。',
    ],
    highlightsEn: [
      'Deep 3-layer plugin integration for New Host: persistent keep-alive workbench hub (Antigravity Remote / Codex & Claude Coding Workbench / Local Port Preview), computer hosting status fusion, message handoff actions, /agy & /workbench slash commands, and task-done notification deep-links.',
      'Streaming voice dictation across all supported clients with live incremental transcription and deduplication.',
      'Fixed Electron top floating call/action buttons hijacked by window dragging, fixed AGY Remote black screen on Desktop, and added searchMessages fallback compatibility.',
      'Synced live Bot renames in group chats, moved speaker avatars to the left of names, and removed the redundant quick @ strip.',
    ],
    items: [
      {
        zh: '新版 Host 插件化三层深度集成：常驻保活工作台（Antigravity 远程 / Codex & Claude 编码工作台 / 本地端口预览）、电脑托管状态融合、消息菜单交给工作台、/agy 与 /workbench 命令，以及任务完成通知点击直达对应会话。',
        en: 'Deep 3-layer plugin integration for New Host: persistent keep-alive workbench hub (Antigravity Remote / Codex & Claude Coding Workbench / Local Port Preview), computer hosting status fusion, message handoff actions, /agy & /workbench slash commands, and task-done notification deep-links.',
        platforms: ['all'],
      },
      {
        zh: '全端支持流式语音转写，说话时实时增量出字且无重复。',
        en: 'Streaming voice dictation across all supported clients with live incremental transcription and deduplication.',
        platforms: ['all'],
      },
      {
        zh: '修复桌面端顶部悬浮通话与操作按钮被窗口拖拽拦截的问题，修复反重力 AGY Remote 桌面端黑屏，兼容全局搜索 searchMessages。',
        en: 'Fixed Electron top floating call/action buttons hijacked by window dragging, fixed AGY Remote black screen on Desktop, and added searchMessages fallback compatibility.',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '修复群聊 Bot 改名同步、头像置于名称左侧并移除冗余快速 @ 栏。',
        en: 'Synced live Bot renames in group chats, moved speaker avatars to the left of names, and removed the redundant quick @ strip.',
        platforms: ['all'],
      },
    ],
  },
  {
    version: '0.1.20',
    date: '2026-12-24',
    highlightsZh: [
      '修复桌面端与网页端连接旧版 Host 打开云电脑时无法操作（表现为类似透明遮罩层拦截点击/键盘）的问题：桌面端内嵌注入 VNC 控制桥接并隐藏原生侧栏按钮，网页端无桥接时切换控制权自动切换交互会话。',
      '优化桌面端自动聚焦体验：新建 Bot、点击 Bot 名称编辑及主要弹窗打开时自动聚焦输入框。',
    ],
    highlightsEn: [
      'Fixed uncontrollable Cloud Computer sessions on Desktop and Web against Legacy Host (appearing like an invisible overlay blocking clicks/keyboard): Desktop now injects the VNC control bridge and hides stock noVNC chrome, and Web automatically reloads into an interactive session when unbridged.',
      'Improved Desktop auto-focus UX across New Bot, inline Bot name editing, and primary dialogs.',
    ],
    items: [
      {
        zh: '修复桌面端与网页端连接旧版 Host 打开云电脑时无法操作（表现为类似透明遮罩层拦截点击/键盘）的问题：桌面端内嵌注入 VNC 控制桥接并隐藏原生侧栏按钮，网页端无桥接时切换控制权自动切换交互会话。',
        en: 'Fixed uncontrollable Cloud Computer sessions on Desktop and Web against Legacy Host (appearing like an invisible overlay blocking clicks/keyboard): Desktop now injects the VNC control bridge and hides stock noVNC chrome, and Web automatically reloads into an interactive session when unbridged.',
        platforms: ['desktop', 'web'],
      },
      {
        zh: '优化桌面端自动聚焦体验：新建 Bot、点击 Bot 名称编辑及主要弹窗打开时自动聚焦输入框。',
        en: 'Improved Desktop auto-focus UX across New Bot, inline Bot name editing, and primary dialogs.',
        platforms: ['desktop'],
      },
    ],
  },
  {
    version: '0.1.19',
    date: '2026-12-24',
    highlightsZh: [
      '流体光球去除高光炫光特效，保持柔和纯色呼吸与单星环粒子，新增「Grok Bot 样式」外观选项。',
      '修复云电脑（VNC）连接与显示异常：禁用不兼容的 WebCodecs VideoDecoder 并保留 websockify 路径前导斜杠。',
    ],
    highlightsEn: [
      'Removed specular glare from the Fluid Orb avatar style for a clean matte finish with a single orbital particle, and added the "Grok Bot Style" appearance option.',
      'Fixed cloud computer (VNC) rendering and connection reliability by disabling incompatible WebCodecs VideoDecoder before noVNC boots and preserving leading slashes on websockify paths.',
    ],
    items: [
      {
        zh: '流体光球去除高光炫光特效，保持柔和纯色呼吸与单星环粒子，新增「Grok Bot 样式」外观选项。',
        en: 'Removed specular glare from the Fluid Orb avatar style for a clean matte finish with a single orbital particle, and added the "Grok Bot Style" appearance option.',
        platforms: ['all'],
      },
      {
        zh: '修复云电脑（VNC）连接与显示异常：禁用不兼容的 WebCodecs VideoDecoder 并保留 websockify 路径前导斜杠。',
        en: 'Fixed cloud computer (VNC) rendering and connection reliability by disabling incompatible WebCodecs VideoDecoder before noVNC boots and preserving leading slashes on websockify paths.',
        platforms: ['all'],
      },
    ],
  },
  {
    version: '0.1.18',
    date: '2026-12-24',
    highlightsZh: [
      '修复桌面端与 Web 端交互式画布（Canvas）在旧版 Host 下的白屏渲染问题，自动同步深浅主题，并消除点击卡片或链接弹出双层弹窗的问题。',
      '优化语音通话回执卡片展开与收起过渡动效，消除收起时的宽度跳变与文字回流。',
    ],
    highlightsEn: [
      'Fixed blank interactive Canvas rendering on Desktop and Web UI against Legacy Host, synced light/dark themes, and eliminated duplicate modal popups when clicking cards or links.',
      'Smoothed Voice Call receipt card expand/collapse transitions to eliminate width jumps and text reflow on collapse.',
    ],
    items: [
      {
        zh: '修复桌面端与 Web 端交互式画布（Canvas）在旧版 Host 下的白屏渲染问题，自动同步深浅主题，并消除点击卡片或链接弹出双层弹窗的问题。',
        en: 'Fixed blank interactive Canvas rendering on Desktop and Web UI against Legacy Host, synced light/dark themes, and eliminated duplicate modal popups when clicking cards or links.',
        platforms: ['all'],
      },
      {
        zh: '优化语音通话回执卡片展开与收起过渡动效，消除收起时的宽度跳变与文字回流。',
        en: 'Smoothed Voice Call receipt card expand/collapse transitions to eliminate width jumps and text reflow on collapse.',
        platforms: ['all'],
      },
    ],
  },
  {
    version: '0.1.17',
    date: '2026-12-24',
    highlightsZh: [
      '修复旧版 Host 语音通话记录显示与按需转写拉取；移动端通知提示音对齐桌面客户端（支持 5 种内置音效与自定义音频导入）。',
      '新增基于 Gear-CDC 与 RBBUNDLE1 的 macOS 真增量更新（补丁缩小至 <1 MB，支持离线签名与公证校验并自动回退）。',
      '桌面端自动更新重启成功后弹出更新成功提示 Toast。',
    ],
    highlightsEn: [
      'Fixed Legacy Host voice call receipt display and on-demand transcript fetching; unified mobile notification sounds with desktop (5 built-in chimes plus custom audio import).',
      'Added true macOS incremental updates powered by Gear-CDC and RBBUNDLE1 (<1 MB patches with strict codesign/notarization validation and automatic fallback).',
      'Desktop app now shows a success toast after relaunching from an automatic update.',
    ],
    items: [
      {
        zh: '修复旧版 Host 语音通话记录显示与按需转写拉取；移动端通知提示音对齐桌面客户端（支持 5 种内置音效与自定义音频导入）。',
        en: 'Fixed Legacy Host voice call receipt display and on-demand transcript fetching; unified mobile notification sounds with desktop (5 built-in chimes plus custom audio import).',
        platforms: ['all'],
      },
      {
        zh: '新增基于 Gear-CDC 与 RBBUNDLE1 的 macOS 真增量更新（补丁缩小至 <1 MB，支持离线签名与公证校验并自动回退）。',
        en: 'Added true macOS incremental updates powered by Gear-CDC and RBBUNDLE1 (<1 MB patches with strict codesign/notarization validation and automatic fallback).',
        platforms: ['mac'],
      },
      {
        zh: '桌面端自动更新重启成功后弹出更新成功提示 Toast。',
        en: 'Desktop app now shows a success toast after relaunching from an automatic update.',
        platforms: ['desktop'],
      },
    ],
  },
  {
    version: '0.1.16',
    date: '2026-12-24',
    highlightsZh: [
      '全端移除原生下拉/日期/复选框组件改用统一自研控件；新增流式回答开关（默认关闭）；管理员远程更新中心支持无感更新 Host、热更新 Web UI 与远程触发桌面端自动更新重启；用量统计默认显示今日用量。',
      '桌面端更新日志按当前平台过滤显示，不再混入其他平台记录；客户端统一命名为 RokBot。',
      'Web 端同步统一为 RokBot 品牌命名并补齐自研日期/时间/选择器组件。',
    ],
    highlightsEn: [
      'Replaced native select/date/checkbox controls across all platforms with custom RokBot controls; added streaming replies toggle (off by default); added admin remote update center (seamless Host self-update, Web UI hot-update, remote Desktop update & relaunch); Usage defaults to Today.',
      'Desktop changelog now filters entries strictly for the current platform; unified app naming to RokBot.',
      'Web UI aligned with RokBot branding and custom date/time/select controls.',
    ],
    items: [
      {
        zh: '全端移除原生下拉/日期/复选框组件改用统一自研控件；新增流式回答开关（默认关闭）；管理员远程更新中心支持无感更新 Host、热更新 Web UI 与远程触发桌面端自动更新重启；用量统计默认显示今日用量。',
        en: 'Replaced native select/date/checkbox controls across all platforms with custom RokBot controls; added streaming replies toggle (off by default); added admin remote update center (seamless Host self-update, Web UI hot-update, remote Desktop update & relaunch); Usage defaults to Today.',
        platforms: ['all'],
      },
      {
        zh: '桌面端更新日志按当前平台过滤显示，不再混入其他平台记录；客户端统一命名为 RokBot。',
        en: 'Desktop changelog now filters entries strictly for the current platform; unified app naming to RokBot.',
        platforms: ['desktop'],
      },
      {
        zh: 'Web 端同步统一为 RokBot 品牌命名并补齐自研日期/时间/选择器组件。',
        en: 'Web UI aligned with RokBot branding and custom date/time/select controls.',
        platforms: ['web'],
      },
    ],
  },
  {
    version: '0.1.7',
    date: '2026-12-23',
    highlightsZh: [
      'macOS 桌面端对齐修复：修复未聚焦窗口误清未读/Dock 角标、App Translocation 场景自动更新失败、空闲自动更新未安装、透明 Toast 遮挡点击、Cmd+H 唤醒与菜单本地化。',
      'macOS 窗口交互优化：修复紧凑宽度及顶部横幅与交通灯重叠、弹窗全屏状态动态同步、独立窗口重复按钮与拖拽遮罩。',
      'Web 浏览器端修复：修复重载丢 Token 与重复账号、CORS 预检拦截二进制上传（迁移包/测速）、HTTPS 下 VNC 混合内容拦截、旧版 Host SSE 通知/PDF/语音/测速/更新检查兼容。',
    ],
    highlightsEn: [
      'macOS desktop parity: fixed unfocused window clearing unread/Dock badges, App Translocation auto-update swap safety, idle auto-update install, click-blocking toast overlay, Cmd+H wake, and localized Dock/app menus.',
      'macOS window polish: fixed traffic-light clearance in compact mode and top banners, dynamic fullscreen padding, duplicate popout controls, and modal no-drag backdrops.',
      'Browser Web fixes: fixed reload token loss and duplicate accounts, base64 upload CORS preflight (migrate/speedtest), HTTPS VNC mixed content, and Legacy Host SSE notifications/PDF/audio/diagnostics/update checks.',
    ],
    items: [
      {
        zh: 'macOS 桌面端对齐修复：修复未聚焦窗口误清未读/Dock 角标、App Translocation 场景自动更新失败、空闲自动更新未安装、透明 Toast 遮挡点击、Cmd+H 唤醒与菜单本地化。',
        en: 'macOS desktop parity: fixed unfocused window clearing unread/Dock badges, App Translocation auto-update swap safety, idle auto-update install, click-blocking toast overlay, Cmd+H wake, and localized Dock/app menus.',
        platforms: ['mac'],
      },
      {
        zh: 'macOS 窗口交互优化：修复紧凑宽度及顶部横幅与交通灯重叠、弹窗全屏状态动态同步、独立窗口重复按钮与拖拽遮罩。',
        en: 'macOS window polish: fixed traffic-light clearance in compact mode and top banners, dynamic fullscreen padding, duplicate popout controls, and modal no-drag backdrops.',
        platforms: ['mac'],
      },
      {
        zh: 'Web 浏览器端修复：修复重载丢 Token 与重复账号、CORS 预检拦截二进制上传（迁移包/测速）、HTTPS 下 VNC 混合内容拦截、旧版 Host SSE 通知/PDF/语音/测速/更新检查兼容。',
        en: 'Browser Web fixes: fixed reload token loss and duplicate accounts, base64 upload CORS preflight (migrate/speedtest), HTTPS VNC mixed content, and Legacy Host SSE notifications/PDF/audio/diagnostics/update checks.',
        platforms: ['web'],
      },
    ],
  },
  {
    version: '0.1.6',
    date: '2026-12-23',
    highlightsZh: [
      '秒开冷启动缓存：持久记忆上次选中的 Bot、头像与最近对话尾部，重启客户端无需重新加载。',
      '桌面端应用内增量更新：Windows 支持 app.asar RBDELTA1 差分补丁，macOS 支持原子替换，实时显示进度并自动重启。',
      '精简「关于与更新」页面冗余卡片，新增独立更新日志弹窗，并优化进行中状态原始工具名展示。',
      'Android 修复连接旧版 Host 打开文件/视频附件报错 ENOENT 的问题。',
    ],
    highlightsEn: [
      'Instant cold-start caching: persists last selected Bot, avatar, and recent transcript tails across restarts.',
      'In-app desktop delta updates: Windows app.asar RBDELTA1 patches and atomic macOS replacement with live progress and auto-relaunch.',
      'Cleaned up redundant cards in About & Updates, added dedicated Changelog modal, and formatted raw active tool names.',
      'Android: fixed ENOENT errors when opening remote file/video attachments on legacy Host.',
    ],
    items: [
      {
        zh: '秒开冷启动缓存：持久记忆上次选中的 Bot、头像与最近对话尾部，重启客户端无需重新加载。',
        en: 'Instant cold-start caching: persists last selected Bot, avatar, and recent transcript tails across restarts.',
        platforms: ['all'],
      },
      {
        zh: '应用内增量更新：支持 app.asar RBDELTA1 差分补丁，实时显示进度并自动重启。',
        en: 'In-app delta updates: supports app.asar RBDELTA1 patches with live progress and auto-relaunch.',
        platforms: ['win'],
      },
      {
        zh: '应用内增量更新：支持原子替换，实时显示进度并自动重启。',
        en: 'In-app delta updates: supports atomic app replacement with live progress and auto-relaunch.',
        platforms: ['mac'],
      },
      {
        zh: '精简「关于与更新」页面冗余卡片，新增独立更新日志弹窗，并优化进行中状态原始工具名展示。',
        en: 'Cleaned up redundant cards in About & Updates, added dedicated Changelog modal, and formatted raw active tool names.',
        platforms: ['all'],
      },
    ],
  },
  {
    version: '0.1.5',
    date: '2026-12-22',
    highlightsZh: [
      '兼容旧版 Host 实时事件流与列表字段，左侧 Bot 列表预览与运行状态实时同步。',
      '修复聊天底部左下角 Bot 实时动态效果。',
      '新消息完整自动弹出，快速滚动到底部不再回弹抖动。',
      '新增开机自启动设置，修复通知点击跳转与当前会话重复弹窗。',
    ],
    highlightsEn: [
      'Tolerant SSE & roster parsing for legacy Host with live sidebar preview and running-state sync.',
      'Fixed bottom-left animated Bot living indicator in active chats.',
      'Auto-revealed incoming messages fully and eliminated jump-to-bottom rebound jitter.',
      'Added desktop auto-start setting and fixed notification click focus & active-chat suppression.',
    ],
    items: [
      {
        zh: '兼容旧版 Host 实时事件流与列表字段，左侧 Bot 列表预览与运行状态实时同步。',
        en: 'Tolerant SSE & roster parsing for legacy Host with live sidebar preview and running-state sync.',
        platforms: ['all'],
      },
      {
        zh: '修复聊天底部左下角 Bot 实时动态效果。',
        en: 'Fixed bottom-left animated Bot living indicator in active chats.',
        platforms: ['all'],
      },
      {
        zh: '新消息完整自动弹出，快速滚动到底部不再回弹抖动。',
        en: 'Auto-revealed incoming messages fully and eliminated jump-to-bottom rebound jitter.',
        platforms: ['all'],
      },
      {
        zh: '新增开机自启动设置，修复通知点击跳转与当前会话重复弹窗。',
        en: 'Added desktop auto-start setting and fixed notification click focus & active-chat suppression.',
        platforms: ['desktop'],
      },
    ],
  },
  {
    version: '0.1.4',
    date: '2026-12-22',
    highlightsZh: [
      '全新桌面端定制安装/卸载引导，默认优先尝试 Tailcat 直连。',
      '强化图片/视频查看器（拖拽平移、工具栏点击与右键菜单）及链接悬停预览卡片。',
      '延迟测速新增上下行带宽测试，数据迁移支持从旧版导入。',
    ],
    highlightsEn: [
      'Redesigned desktop setup/uninstall wizard with Tailcat-first direct connection.',
      'Enhanced image/video lightbox (pan drag, toolbar actions, context menu) and link hover preview cards.',
      'Added upload/download speed tests to diagnostics and legacy import guidance.',
    ],
    items: [
      {
        zh: '全新桌面端定制安装/卸载引导，默认优先尝试 Tailcat 直连。',
        en: 'Redesigned desktop setup/uninstall wizard with Tailcat-first direct connection.',
        platforms: ['desktop'],
      },
      {
        zh: '强化图片/视频查看器（拖拽平移、工具栏点击与右键菜单）及链接悬停预览卡片。',
        en: 'Enhanced image/video lightbox (pan drag, toolbar actions, context menu) and link hover preview cards.',
        platforms: ['all'],
      },
      {
        zh: '延迟测速新增上下行带宽测试，数据迁移支持从旧版导入。',
        en: 'Added upload/download speed tests to diagnostics and legacy import guidance.',
        platforms: ['all'],
      },
    ],
  },
  {
    version: '0.1.3',
    date: '2026-12-21',
    highlightsZh: [
      '私有部署多端原生工作区与 Cloudflare R2 增量更新通道上线。',
      '支持多 Bot 对话、语音条展开转写与连续播放、Bot 专属模型配置与云电脑体验优化。',
    ],
    highlightsEn: [
      'Launched self-hosted multi-platform workspace with Cloudflare R2 incremental update feeds.',
      'Added multi-Bot exchanges, inline voice transcript & continuous playback, per-Bot models, and cloud computer polish.',
    ],
    items: [
      {
        zh: '私有部署工作区与 Cloudflare R2 增量更新通道上线。',
        en: 'Launched self-hosted workspace with Cloudflare R2 incremental update feeds.',
        platforms: ['all'],
      },
      {
        zh: '支持多 Bot 对话、语音条展开转写与连续播放、Bot 专属模型配置与云电脑体验优化。',
        en: 'Added multi-Bot exchanges, inline voice transcript & continuous playback, per-Bot models, and cloud computer polish.',
        platforms: ['all'],
      },
    ],
  },
];

function bulletMatchesPlatform(tags: BulletTag[] | undefined, platform: ChangelogPlatform): boolean {
  if (!tags || tags.length === 0 || tags.includes('all')) return true;
  if (tags.includes(platform)) return true;
  if (tags.includes('desktop') && (platform === 'win' || platform === 'mac' || platform === 'linux')) return true;
  return false;
}

const OTHER_PLATFORM_PATTERNS: Record<ChangelogPlatform, RegExp[]> = {
  win: [/\bandroid\b/i, /\bios\b/i, /\bmacos\b/i, /\bmac\b(?:\s*端|桌面)/i, /\blinux\b/i, /web\s*浏览器端/i, /安卓端|苹果端/i],
  mac: [/\bandroid\b/i, /\bios\b/i, /\bwindows\b/i, /\bwin32\b/i, /\blinux\b/i, /web\s*浏览器端/i, /安卓端|苹果端/i],
  linux: [/\bandroid\b/i, /\bios\b/i, /\bmacos\b/i, /\bwindows\b/i, /\bwin32\b/i, /web\s*浏览器端/i, /安卓端|苹果端/i],
  web: [/\bandroid\b/i, /\bios\b/i, /\bmacos\b/i, /\bwindows\b/i, /\bwin32\b/i, /\blinux\b/i, /安卓端|苹果端/i],
};

export function filterBulletsForPlatform(lines: string[], platform?: ChangelogPlatform): string[] {
  if (!platform) return lines;
  const patterns = OTHER_PLATFORM_PATTERNS[platform] ?? [];
  return lines.filter((line) => !patterns.some((re) => re.test(line)));
}

export function filterChangelogForPlatform(
  releases: ChangelogRelease[],
  platform?: ChangelogPlatform,
): ChangelogRelease[] {
  if (!platform) return releases;
  const out: ChangelogRelease[] = [];
  for (const rel of releases) {
    if (rel.items && rel.items.length > 0) {
      const matched = rel.items.filter((item) => bulletMatchesPlatform(item.platforms, platform));
      if (matched.length === 0) continue;
      out.push({
        ...rel,
        highlightsZh: matched.map((m) => m.zh),
        highlightsEn: matched.map((m) => m.en),
      });
      continue;
    }
    const zh = filterBulletsForPlatform(rel.highlightsZh, platform);
    const en = filterBulletsForPlatform(rel.highlightsEn, platform);
    if (zh.length === 0 && en.length === 0) continue;
    out.push({
      ...rel,
      highlightsZh: zh.length > 0 ? zh : en,
      highlightsEn: en.length > 0 ? en : zh,
    });
  }
  return out;
}

function splitNotesToBullets(raw: string): string[] {
  const cleaned = raw.trim();
  if (!cleaned) return [];
  const lines = cleaned
    .split(/\r?\n|;\s+|；/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim())
    .filter(Boolean);
  return lines.length > 0 ? lines : [cleaned];
}

function normalizeVersion(v: string): string {
  return v.trim().replace(/^v/i, '');
}

function compareVersionsDesc(a: string, b: string): number {
  const pa = normalizeVersion(a).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = normalizeVersion(b).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export async function fetchRemoteChangelogRelease(
  baseUrl = 'https://updates.rokbot.cosfoc.com',
  platform?: ChangelogPlatform,
): Promise<ChangelogRelease | null> {
  if (typeof fetch !== 'function') return null;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 4000) : null;
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/releases.json`, {
      cache: 'no-store',
      signal: controller?.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      updatedAt?: string;
      win?: {
        versionName?: string;
        version?: string;
        releaseNotes?: string;
        notes?: string;
        releaseNotesZh?: string;
        releaseNotesEn?: string;
        releaseNotesByLocale?: Record<string, string>;
        publishedAt?: string;
      };
      mac?: {
        versionName?: string;
        version?: string;
        releaseNotes?: string;
        notes?: string;
        releaseNotesZh?: string;
        releaseNotesEn?: string;
        releaseNotesByLocale?: Record<string, string>;
        publishedAt?: string;
      };
      linux?: {
        versionName?: string;
        version?: string;
        releaseNotes?: string;
        notes?: string;
        releaseNotesZh?: string;
        releaseNotesEn?: string;
        releaseNotesByLocale?: Record<string, string>;
        publishedAt?: string;
      };
      web?: {
        versionName?: string;
        version?: string;
        releaseNotes?: string;
        notes?: string;
        releaseNotesZh?: string;
        releaseNotesEn?: string;
        releaseNotesByLocale?: Record<string, string>;
        publishedAt?: string;
      };
    };
    const pick = platform
      ? data?.[platform]
      : data?.win?.releaseNotes || data?.win?.notes || data?.win?.releaseNotesZh || data?.win?.releaseNotesEn
        ? data.win
        : data?.mac;
    const versionRaw = pick?.versionName || pick?.version;
    const byLocaleRaw =
      pick?.releaseNotesByLocale && typeof pick.releaseNotesByLocale === 'object' && !Array.isArray(pick.releaseNotesByLocale)
        ? pick.releaseNotesByLocale
        : undefined;
    const notesRaw = pick?.releaseNotes || pick?.notes || '';
    const zhRaw = pick?.releaseNotesZh || byLocaleRaw?.['zh-CN'] || byLocaleRaw?.zh || notesRaw;
    const enRaw = pick?.releaseNotesEn || byLocaleRaw?.en || notesRaw;
    if (!versionRaw || (!zhRaw && !enRaw && !notesRaw)) return null;
    const zhBullets = filterBulletsForPlatform(splitNotesToBullets(zhRaw || enRaw), platform);
    const enBullets = filterBulletsForPlatform(splitNotesToBullets(enRaw || zhRaw), platform);
    if (zhBullets.length === 0 && enBullets.length === 0) return null;
    const highlightsByLocale: Record<string, string[]> = {};
    if (byLocaleRaw) {
      for (const [loc, text] of Object.entries(byLocaleRaw)) {
        if (typeof text !== 'string' || !text.trim()) continue;
        const b = filterBulletsForPlatform(splitNotesToBullets(text), platform);
        if (b.length > 0) highlightsByLocale[loc] = b;
      }
    }
    const dateRaw = pick?.publishedAt || data?.updatedAt || '';
    const dateMatch = /^\d{4}-\d{2}-\d{2}/.exec(dateRaw);
    return {
      version: normalizeVersion(versionRaw),
      date: dateMatch ? dateMatch[0] : '',
      highlightsZh: zhBullets.length > 0 ? zhBullets : enBullets,
      highlightsEn: enBullets.length > 0 ? enBullets : zhBullets,
      ...(Object.keys(highlightsByLocale).length > 0 ? { highlightsByLocale } : {}),
    };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function mergeChangelog(
  remote: ChangelogRelease | null,
  builtin: ChangelogRelease[] = BUILTIN_CHANGELOG,
  platform?: ChangelogPlatform,
): ChangelogRelease[] {
  const base = filterChangelogForPlatform([...builtin], platform);
  if (!remote) return base.sort((a, b) => compareVersionsDesc(a.version, b.version));
  const remoteVer = normalizeVersion(remote.version);
  const existingIdx = base.findIndex((r) => normalizeVersion(r.version) === remoteVer);
  if (existingIdx >= 0) {
    return base.sort((a, b) => compareVersionsDesc(a.version, b.version));
  }
  const filteredRemote = filterChangelogForPlatform([{ ...remote, version: remoteVer }], platform);
  return [
    ...filteredRemote,
    ...base,
  ].sort((a, b) => compareVersionsDesc(a.version, b.version));
}
