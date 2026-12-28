package dev.rokbot.app.live

import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.widget.WidgetDeckProgress

/**
 * Pure Kotlin natural-language task formatter shared across:
 *  - Android 16 Fluid Cloud / Live Updates capsules
 *  - Desktop Smart Widget & Legacy Status Widget
 *  - In-app Chat task capsule
 *
 * Zero Android framework dependency so it runs cleanly in JVM unit tests and
 * sanitizes stale ratios (`42/42`), goal round counters (`目标轮次 3/10`), and
 * generic labels (`运行脚本`, `bash`) even when connected to an older Host.
 */
object TaskDescriptionFormatter {
    private val BARE_RATIO_RE = Regex("^\\d+\\s*/\\s*\\d+$")
    private val GOAL_ROUND_RE = Regex(
        "^(?:目标轮次|目标|goal\\s*round|round|goal)\\s*\\d+\\s*/\\s*\\d+$",
        RegexOption.IGNORE_CASE
    )
    private val ROUND_STEP_PREFIX_RE = Regex(
        "^(?:round\\s+\\d+(?:\\s*/\\s*\\d+)?|第\\s*\\d+\\s*[轮步]|step\\s*#?\\d+|执行命令\\s*[:：]|command\\s*[:：])\\s*(?:[·•:：—\\-]\\s*)?",
        RegexOption.IGNORE_CASE
    )
    private val PURE_STEP_OR_ROUND_RE = Regex(
        "^(?:正在推进第\\s*\\d+\\s*[轮步].*|第\\s*\\d+\\s*[轮步].*|working on step\\s*\\d+.*|step\\s*#?\\d+|round\\s+\\d+(?:\\s*/\\s*\\d+)?)$",
        RegexOption.IGNORE_CASE
    )
    private val INTERNAL_PROMPT_PREFIX_RE = Regex(
        "^\\s*(?:\\[(?:background command finished|system|message from|voice call|automation|reminder|heartbeat|tool|subagent)\\b|<system\\b)",
        RegexOption.IGNORE_CASE
    )
    private val FORKED_HEADER_RE = Regex("^\\[Forked subagent task[^\\]]*]\\s*", RegexOption.IGNORE_CASE)
    private val FENCED_CODE_RE = Regex("```[\\s\\S]*?```")
    private val THINK_BLOCK_RE = Regex("<think>[\\s\\S]*?(?:</think>|$)", RegexOption.IGNORE_CASE)
    private val IMAGE_MD_RE = Regex("!\\[[^\\]]*]\\([^)]*\\)")
    private val LINK_MD_RE = Regex("\\[([^\\]]+)]\\([^)]*\\)")
    private val URL_RE = Regex("https?://\\S+", RegexOption.IGNORE_CASE)
    private val INLINE_CODE_RE = Regex("`([^`]+)`")
    private val MD_EMPH_RE = Regex("[*_~]+")
    private val MD_LINE_PREFIX_RE = Regex("^\\s{0,3}(?:#{1,6}|>|[-*+])\\s+", RegexOption.MULTILINE)
    private val POLITE_LEAD_IN_ZH_RE = Regex("^(?:麻烦你?|请)?(?:能不能|可以|能否)?(?:再)?(?:帮我|给我|为我|请你|帮忙|我想让你)\\s*")
    private val POLITE_LEAD_IN_EN_RE = Regex("^(?:please\\s+)?(?:could\\s+you\\s+|can\\s+you\\s+)?(?:help\\s+me\\s+|please\\s+)", RegexOption.IGNORE_CASE)
    private val CHITCHAT_ONLY_RE = Regex(
        "^(?:你好|您好|在吗|在不在|好的?|嗯+|哦+|啊+|谢谢|多谢|辛苦了?|收到|行|可以|ok|okay|hi|hello|hey|thanks?|thx|got it|sure|yes|no|好的谢谢|没问题|知道了|明白)[。！!？?,.，\\s]*$",
        RegexOption.IGNORE_CASE
    )
    private val STATUS_CHECK_ZH_RE = Regex(
        "^(?:现在|目前|请问|喂|嘿)?\\s*(?:进展|进度|情况|测试|任务)?\\s*(?:如何|怎么样|咋样|咋样了|怎么样了|好了吗|好了没|弄好了吗|做完了吗|搞定了吗|完成了吗|卡住了吗|卡了吗|还在跑吗|还在做吗|还在弄吗|在干嘛|在做什么|什么情况|跑到哪了|哪一步了|还要多久|多久)[？?！!。\\s]*$"
    )
    private val STATUS_CHECK_EN_RE = Regex(
        "^(?:status|progress|update|any updates?|how(?:'s| is) it going|how far along|are you done|done yet|still running|still working|stuck|what are you doing|eta)[?!.\\s]*$",
        RegexOption.IGNORE_CASE
    )
    private val RAW_SHELL_PREFIX_RE = Regex(
        "^(?:/(?:usr/)?bin/)?(?:bash|sh|zsh|dash|fish|python3?|node|tsx|ts-node|ruby|perl)\\s+",
        RegexOption.IGNORE_CASE
    )
    private val RAW_PATH_PREFIX_RE = Regex("^(?:/(?:usr|bin|opt|var|tmp|home|Users)/)")
    private val RAW_TOOL_TOKEN_RE = Regex("^[a-zA-Z][a-zA-Z0-9_.:-]*$")
    private val WHITESPACE_RE = Regex("\\s+")
    private val CJK_CHAR_RE = Regex("[\\u4e00-\\u9fff]")

    private val GENERIC_EXACT_LABELS = setOf(
        "working",
        "idle",
        "running",
        "active",
        "in progress",
        "live",
        "live step",
        "processing",
        "处理中",
        "正在处理",
        "正在处理中",
        "正在处理…",
        "正在处理中…",
        "进行中",
        "推进中",
        "任务进行中",
        "实时执行",
        "运行中",
        "推进目标",
        "working on goal",
        "运行脚本",
        "在远程电脑运行脚本",
        "running script",
        "执行命令",
        "在远程电脑执行命令",
        "正在运行命令",
        "正在执行终端命令",
        "running command",
        "running remote command",
        "后台命令",
        "后台处理中",
        "分析与处理数据",
        "processing data",
        "执行操作",
        "running action",
        "shell",
        "bash",
        "zsh",
        "sh",
        "thinking",
        "reasoning"
    )

    private val STALE_RATIO_LABEL_RE = Regex(
        "^(?:进行中|running|目标|goal)\\s*(\\d+)\\s*/\\s*(\\d+)$",
        RegexOption.IGNORE_CASE
    )
    private val LEADING_SHORT_FILLER_ZH_RE = Regex("^(?:正在|继续|开始|在远程电脑|帮我)")

    /**
     * Returns true only when there is a genuine, unfinished checklist ratio (e.g. 2/5 with open=3).
     * Rejects stale completed historical counters like `42/42` or `open == 0`.
     */
    fun hasGenuineOpenTaskRatio(done: Int?, total: Int?, open: Int?): Boolean {
        val safeTotal = total ?: return false
        if (safeTotal <= 0) return false
        val safeDone = (done ?: 0).coerceAtLeast(0)
        if (safeDone >= safeTotal) return false
        if (open != null && open <= 0) return false
        return true
    }

    fun isGenericOrNoisyTaskLabel(raw: String?): Boolean {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return true
        val lower = trimmed.lowercase().trimEnd('…', '.')
        if (GENERIC_EXACT_LABELS.contains(lower)) return true
        if (BARE_RATIO_RE.matches(trimmed)) return true
        if (GOAL_ROUND_RE.matches(trimmed)) return true
        if (PURE_STEP_OR_ROUND_RE.matches(trimmed)) return true
        if (trimmed.startsWith("目标轮次") || lower.startsWith("goal round")) return true
        if (RAW_SHELL_PREFIX_RE.containsMatchIn(trimmed) || RAW_PATH_PREFIX_RE.containsMatchIn(trimmed)) return true
        if (RAW_TOOL_TOKEN_RE.matches(trimmed)) return true
        // Reject composite raw tool tokens like "computer_window · bash"
        val parts = trimmed.split(Regex("\\s*[·•]\\s*")).map { it.trim() }.filter { it.isNotEmpty() }
        if (parts.isNotEmpty() && parts.all { RAW_TOOL_TOKEN_RE.matches(it) }) return true
        return false
    }

    fun summarizeUserPromptForTask(raw: String?, maxLen: Int = 44): String? {
        val input = raw?.trim().orEmpty()
        if (input.isEmpty()) return null
        if (INTERNAL_PROMPT_PREFIX_RE.containsMatchIn(input)) return null
        if (STATUS_CHECK_ZH_RE.matches(input) || STATUS_CHECK_EN_RE.matches(input)) return null

        var text = input
        text = FORKED_HEADER_RE.replace(text, "")
        text = THINK_BLOCK_RE.replace(text, " ")
        text = FENCED_CODE_RE.replace(text, " ")
        text = IMAGE_MD_RE.replace(text, "")
        text = LINK_MD_RE.replace(text, "$1")
        text = URL_RE.replace(text, " ")
        text = INLINE_CODE_RE.replace(text, "$1")
        text = MD_EMPH_RE.replace(text, "")
        text = MD_LINE_PREFIX_RE.replace(text, "")
        text = text.trim()

        val firstLine = text
            .split(Regex("\\r?\\n"))
            .map { it.trim() }
            .firstOrNull { it.isNotEmpty() && !INTERNAL_PROMPT_PREFIX_RE.containsMatchIn(it) }
            ?: return null

        text = WHITESPACE_RE.replace(firstLine, " ").trim()
        repeat(2) {
            val next = text.replaceFirst(ROUND_STEP_PREFIX_RE, "").trim()
            if (next != text) text = next
        }
        val sentence = Regex("^([^。！？!?；;\\n]{2,})").find(text)?.groupValues?.getOrNull(1)
        if (!sentence.isNullOrBlank()) {
            text = sentence.trim()
        }
        text = text
            .replaceFirst(POLITE_LEAD_IN_ZH_RE, "")
            .replaceFirst(POLITE_LEAD_IN_EN_RE, "")
            .trimEnd('。', '！', '!', '？', '?', '，', ',', ';', '；', ':', '：', ' ')
            .trim()

        if (text.isEmpty()) return null
        if (CHITCHAT_ONLY_RE.matches(text)) return null
        if (STATUS_CHECK_ZH_RE.matches(text) || STATUS_CHECK_EN_RE.matches(text)) return null
        if (RAW_SHELL_PREFIX_RE.containsMatchIn(text) || RAW_PATH_PREFIX_RE.containsMatchIn(text)) return null
        if (RAW_TOOL_TOKEN_RE.matches(text)) return null
        if (GENERIC_EXACT_LABELS.contains(text.lowercase())) return null

        val cjkCount = CJK_CHAR_RE.findAll(text).count()
        if (cjkCount > 0 && text.replace(" ", "").length <= 2) return null
        if (cjkCount == 0 && text.length < 4) return null

        return clipText(text, maxLen)
    }

    fun cleanNaturalTaskText(
        raw: String?,
        isZh: Boolean,
        maxLen: Int = 64,
        allowGenericAction: Boolean = false
    ): String? {
        var text = raw?.trim().orEmpty()
        if (text.isEmpty()) return null
        text = THINK_BLOCK_RE.replace(text, " ")
        text = FENCED_CODE_RE.replace(text, " ")
        text = LINK_MD_RE.replace(text, "$1")
        text = INLINE_CODE_RE.replace(text, "$1")
        text = MD_EMPH_RE.replace(text, "")
        text = WHITESPACE_RE.replace(text, " ").trim()

        if (PURE_STEP_OR_ROUND_RE.matches(text) || GOAL_ROUND_RE.matches(text) || BARE_RATIO_RE.matches(text)) {
            return null
        }

        // Strip repeated leading "第 4 步 · ", "Step 4 · ", "Round 2/5 · ", "执行命令: "
        repeat(3) {
            val stripped = text.replaceFirst(ROUND_STEP_PREFIX_RE, "").trim()
            if (stripped != text) text = stripped
        }
        if (text.isEmpty() || PURE_STEP_OR_ROUND_RE.matches(text) || GOAL_ROUND_RE.matches(text) || BARE_RATIO_RE.matches(text)) {
            return null
        }

        // Replace generic script labels with friendlier natural phrasing
        val lower = text.lowercase()
        text = when {
            lower == "运行脚本" || lower == "在远程电脑运行脚本" ->
                if (isZh) "分析与处理数据" else "Processing data"
            lower.startsWith("运行脚本 · ") || lower.startsWith("在远程电脑运行脚本 · ") -> {
                val tail = text.substringAfter("·").trim()
                if (isZh && tail.isNotEmpty() && !RAW_SHELL_PREFIX_RE.containsMatchIn(tail)) {
                    "分析与处理数据 · $tail"
                } else {
                    if (isZh) "分析与处理数据" else "Processing data"
                }
            }
            lower == "running script" -> if (isZh) "分析与处理数据" else "Processing data"
            else -> text
        }

        // Map raw tool tokens (including "computer_window · bash") to friendly semantic labels
        val parts = text.split(Regex("\\s*[·•]\\s*")).map { it.trim() }.filter { it.isNotEmpty() }
        if (parts.isNotEmpty() && parts.all { RAW_TOOL_TOKEN_RE.matches(it) }) {
            val mapped = parts.asReversed().firstNotNullOfOrNull { mapRawToolName(it, isZh) }
            if (mapped != null) {
                return if (!allowGenericAction && isGenericOrNoisyTaskLabel(mapped)) null else clipText(mapped, maxLen)
            }
            return null
        }

        // Avoid leaking raw shell command lines as headline
        if (RAW_SHELL_PREFIX_RE.containsMatchIn(text)) {
            val inferred = inferActionFromCommand(text, isZh)
            return if (!allowGenericAction && (inferred == null || isGenericOrNoisyTaskLabel(inferred))) {
                null
            } else {
                inferred?.let { clipText(it, maxLen) }
            }
        }

        if (!allowGenericAction && isGenericOrNoisyTaskLabel(text)) {
            return null
        }
        return clipText(text, maxLen)
    }

    fun formatProgressHeadlineAndDetail(
        progress: ActiveProgress?,
        fallbackUserTask: String?,
        isRunning: Boolean,
        isZh: Boolean
    ): Pair<String, String?> {
        val pendingApprovals = progress?.pendingApprovals ?: 0
        val planStatus = progress?.planStatus
        val goalStatus = progress?.goalStatus
        val workers = ((progress?.runningWorkers ?: 0) + (progress?.runningJobs ?: 0)).coerceAtLeast(0)
        val hasRatio = hasGenuineOpenTaskRatio(progress?.done, progress?.total, progress?.open)

        val cleanGoal = cleanNaturalTaskText(progress?.goalObjective, isZh, maxLen = 60)
        val cleanPlan = cleanNaturalTaskText(progress?.planTitle, isZh, maxLen = 60)
        val cleanWorkerTitle = progress?.workersPreview?.firstOrNull()?.title?.let {
            summarizeUserPromptForTask(it, 48) ?: cleanNaturalTaskText(it, isZh, maxLen = 48)
        }
        val cleanTitle = cleanNaturalTaskText(progress?.title, isZh, maxLen = 56)
        val cleanSummary = cleanNaturalTaskText(progress?.summary, isZh, maxLen = 56)
        val cleanStepStrict = cleanNaturalTaskText(progress?.currentStep, isZh, maxLen = 56)
        val cleanUserHint = summarizeUserPromptForTask(fallbackUserTask, 48)

        val headline = when {
            planStatus == "awaiting_approval" ->
                cleanPlan?.let { if (isZh) "计划待确认：$it" else "Review plan: $it" }
                    ?: if (isZh) "计划待你确认" else "Plan awaiting review"
            pendingApprovals > 0 ->
                if (isZh) "有操作等待你确认" else "Action needs approval"
            goalStatus == "blocked" ->
                cleanGoal ?: if (isZh) "任务需要你介入" else "Task needs your input"
            goalStatus == "active" && cleanGoal != null -> cleanGoal
            planStatus == "planning" && cleanPlan != null -> cleanPlan
            else -> cleanWorkerTitle
                ?: cleanTitle
                ?: cleanSummary
                ?: cleanStepStrict
                ?: cleanUserHint
                ?: progress?.workersPreview?.firstOrNull()?.activity?.let {
                    cleanNaturalTaskText(it, isZh, maxLen = 48, allowGenericAction = true)
                }
                ?: cleanNaturalTaskText(progress?.currentStep, isZh, maxLen = 48, allowGenericAction = true)
                ?: progress?.liveStep?.toolName?.let { mapRawToolName(it, isZh) }
                ?: if (isZh) "正在处理你的请求" else "Working on your request"
        }

        val liveActionCandidate = progress?.workersPreview?.firstOrNull()?.activity?.let {
            cleanNaturalTaskText(it, isZh, maxLen = 48, allowGenericAction = true)
        } ?: cleanNaturalTaskText(progress?.currentStep, isZh, maxLen = 48, allowGenericAction = true)
            ?: progress?.liveStep?.toolName?.let { mapRawToolName(it, isZh) }

        val formattedLiveAction = liveActionCandidate
            ?.takeIf { !isSameMeaning(it, headline) && !GOAL_ROUND_RE.matches(it) && !BARE_RATIO_RE.matches(it) }
            ?.let { rawAct ->
                val lower = rawAct.lowercase()
                if (isZh &&
                    !rawAct.startsWith("正在") &&
                    !rawAct.startsWith("在") &&
                    !rawAct.startsWith("等待") &&
                    !rawAct.startsWith("待") &&
                    !rawAct.startsWith("已完成") &&
                    !lower.startsWith("处理中")
                ) {
                    "正在$rawAct"
                } else {
                    rawAct
                }
            }

        val detail: String? = when {
            formattedLiveAction != null -> formattedLiveAction
            hasRatio ->
                if (isZh) "已完成 ${progress!!.done ?: 0}/${progress.total} 项任务"
                else "${progress!!.done ?: 0} of ${progress.total} tasks done"
            workers > 0 && !isRunning ->
                if (isZh) "后台持续处理中，主聊可随时对话" else "Running in background · Chat ready"
            workers > 0 && isRunning ->
                if (isZh) "多路并行处理中" else "Working across tasks"
            else -> null
        }

        return headline to detail
    }

    fun extractCapsuleShortText(
        headline: String?,
        liveAction: String?,
        phase: LiveActivityPhase,
        isZh: Boolean,
        maxChars: Int = 7
    ): String {
        when (phase) {
            LiveActivityPhase.DONE -> return if (isZh) "已完成" else "Done"
            LiveActivityPhase.ERROR -> return if (isZh) "已出错" else "Error"
            LiveActivityPhase.WAITING_APPROVAL -> return if (isZh) "待确认" else "Review"
            else -> Unit
        }

        val cleanedHeadline = headline.orEmpty()
            .replaceFirst(LEADING_SHORT_FILLER_ZH_RE, "")
            .trim()
        val firstClause = cleanedHeadline
            .split(Regex("[，,、:：·•—\\-。！!？?\\s]+"))
            .firstOrNull { it.isNotBlank() }
            .orEmpty()

        if (isZh && firstClause.isNotEmpty() && !isGenericOrNoisyTaskLabel(firstClause)) {
            val cpLen = firstClause.codePointCount(0, firstClause.length)
            if (cpLen in 2..maxChars && CJK_CHAR_RE.containsMatchIn(firstClause)) {
                return firstClause
            }
        }

        val combined = listOfNotNull(liveAction, headline).joinToString(" ").lowercase()
        val keywordTag = inferShortSemanticTag(combined, isZh)
        if (keywordTag != null) return truncateCodePoints(keywordTag, maxChars)

        return when (phase) {
            LiveActivityPhase.SUBAGENTS -> if (isZh) "后台处理" else "Working"
            else -> if (isZh) "处理中" else "Working"
        }
    }

    fun sanitizeWidgetReasonLabel(
        rawZh: String,
        rawEn: String,
        isZh: Boolean,
        statusKind: String,
        progress: WidgetDeckProgress?
    ): String {
        val raw = (if (isZh) rawZh else rawEn).trim()
        if (statusKind != "running") {
            return raw.ifBlank {
                when (statusKind) {
                    "pending" -> if (isZh) "待确认" else "Action"
                    "unread" -> if (isZh) "未读" else "Unread"
                    else -> if (isZh) "常用" else "Recent"
                }
            }
        }
        if (raw.isEmpty()) return if (isZh) "处理中" else "Working"
        val lower = raw.lowercase()
        if (lower.startsWith("目标") || lower.startsWith("goal")) {
            return if (isZh) "推进目标" else "On goal"
        }
        if (lower == "实时执行" || lower == "live step" || lower == "运行脚本" || lower == "running script") {
            return if (isZh) "处理中" else "Working"
        }
        val ratioMatch = STALE_RATIO_LABEL_RE.matchEntire(raw)
        if (ratioMatch != null) {
            val d = ratioMatch.groupValues[1].toIntOrNull()
            val t = ratioMatch.groupValues[2].toIntOrNull()
            return if (hasGenuineOpenTaskRatio(d, t, progress?.open)) {
                if (isZh) "进行中 $d/$t" else "Running $d/$t"
            } else {
                if (isZh) "处理中" else "Working"
            }
        }
        if (BARE_RATIO_RE.matches(raw)) {
            val parts = raw.split('/').map { it.trim().toIntOrNull() }
            val d = parts.getOrNull(0)
            val t = parts.getOrNull(1)
            return if (hasGenuineOpenTaskRatio(d, t, progress?.open)) raw
            else if (isZh) "处理中" else "Working"
        }
        return raw
    }

    fun sanitizeWidgetPreview(
        raw: String?,
        progress: WidgetDeckProgress?,
        fallbackUserTask: String?,
        statusKind: String,
        isZh: Boolean
    ): String {
        val cleanedRaw = cleanNaturalTaskText(raw, isZh, maxLen = 96)
        val cleanedStep = cleanNaturalTaskText(progress?.currentStep, isZh, maxLen = 96)
        val cleanedHint = summarizeUserPromptForTask(fallbackUserTask, 48)

        if (statusKind == "running") {
            return when {
                cleanedStep != null && cleanedRaw != null && !isSameMeaning(cleanedStep, cleanedRaw) && cleanedRaw.length <= 40 && cleanedStep.length <= 40 ->
                    "$cleanedRaw · $cleanedStep"
                cleanedStep != null -> cleanedStep
                cleanedRaw != null -> cleanedRaw
                cleanedHint != null -> cleanedHint
                else -> cleanNaturalTaskText(progress?.currentStep ?: raw, isZh, maxLen = 96, allowGenericAction = true)
                    ?: if (isZh) "正在整理并处理你的请求…" else "Working on your request…"
            }
        }
        if (statusKind == "pending") {
            return cleanedRaw ?: cleanedStep ?: if (isZh) "等待你的确认" else "Waiting for your confirmation"
        }
        return raw?.trim().orEmpty()
            .takeIf { it.isNotEmpty() }
            ?: cleanedStep
            ?: if (isZh) "点按开始对话" else "Tap to start chatting"
    }

    fun mapRawToolName(toolName: String, isZh: Boolean): String? {
        val lower = toolName.trim().lowercase()
        if (lower.isEmpty()) return null
        return when {
            lower.contains("web_search") || lower.contains("search_web") || lower.contains("websearch") ->
                if (isZh) "搜索网页" else "Searching web"
            lower.contains("web_fetch") || lower.contains("webfetch") || lower.contains("fetch_url") || lower.contains("read_webpage") ->
                if (isZh) "阅读网页" else "Reading webpage"
            lower.contains("browser") || lower.contains("playwright") || lower.contains("oasis") ->
                if (isZh) "操作浏览器" else "Using browser"
            lower.contains("screenshot") || lower.contains("observe") ->
                if (isZh) "查看屏幕画面" else "Viewing screen"
            lower.contains("read_file") || lower.contains("doc_extract") ->
                if (isZh) "读取文件" else "Reading file"
            lower.contains("write_file") || lower.contains("edit_file") || lower.contains("apply_patch") ->
                if (isZh) "修改代码" else "Editing file"
            lower.contains("grep") || lower.contains("glob") || lower.contains("search_files") ->
                if (isZh) "检索代码" else "Searching code"
            lower.contains("list_files") ->
                if (isZh) "浏览目录文件" else "Listing files"
            lower == "box_exec" || lower == "await_shell" || lower == "run_command" || lower == "shell" || lower == "bash" || lower == "zsh" || lower == "sh" ->
                if (isZh) "执行命令" else "Running command"
            lower.contains("computer") || lower.contains("gui") || lower.contains("cua_") ->
                if (isZh) "操作电脑界面" else "Operating computer"
            lower.contains("image") ->
                if (isZh) "生成图片" else "Generating image"
            lower.contains("video") ->
                if (isZh) "生成视频" else "Generating video"
            lower.contains("voice") || lower.contains("tts") || lower.contains("synthesize") ->
                if (isZh) "合成语音" else "Generating speech"
            lower.contains("transcribe") ->
                if (isZh) "转写语音" else "Transcribing audio"
            lower.contains("memory") || lower.contains("notes") || lower.contains("note") ->
                if (isZh) "查阅与整理笔记" else "Working with notes"
            else -> null
        }
    }

    private fun inferActionFromCommand(cmd: String, isZh: Boolean): String? {
        val lower = cmd.lowercase()
        return when {
            Regex("\\b(?:ego-browser|playwright|puppeteer|chromium|chrome)\\b").containsMatchIn(lower) ->
                if (isZh) "操作浏览器采集页面" else "Automating browser"
            Regex("\\b(?:ssh|scp|rsync)\\b").containsMatchIn(lower) ->
                if (isZh) "连接远程主机" else "Connecting to remote host"
            Regex("\\b(?:vitest|pytest|jest|go\\s+test|swift\\s+test|cargo\\s+test|npm\\s+test|pnpm\\s+test)\\b|gradlew.*\\btest\\b").containsMatchIn(lower) ->
                if (isZh) "运行测试" else "Running tests"
            Regex("\\b(?:pnpm\\s+build|npm\\s+run\\s+build|tsc|xcodebuild|gradle|cargo\\s+build|vite\\s+build|esbuild)\\b").containsMatchIn(lower) ->
                if (isZh) "编译构建" else "Building project"
            Regex("\\bgit\\s+(?:log|diff|show)\\b").containsMatchIn(lower) ->
                if (isZh) "查阅代码变更" else "Reviewing code changes"
            Regex("\\b(?:python3?|node|tsx|ts-node|ruby|perl)\\b").containsMatchIn(lower) ->
                if (isZh) "分析与处理数据" else "Processing data"
            else -> null
        }
    }

    private fun inferShortSemanticTag(textLower: String, isZh: Boolean): String? {
        return when {
            textLower.contains("测试") || textLower.contains("test") || textLower.contains("pytest") || textLower.contains("vitest") ->
                if (isZh) "运行测试" else "Testing"
            textLower.contains("编译") || textLower.contains("构建") || textLower.contains("打包") || textLower.contains("build") ->
                if (isZh) "编译构建" else "Build"
            textLower.contains("修改代码") || textLower.contains("编辑") || textLower.contains("patch") || textLower.contains("code") || textLower.contains("代码") ->
                if (isZh) "修改代码" else "Coding"
            textLower.contains("检索") || textLower.contains("搜索") || textLower.contains("查资料") || textLower.contains("查阅") || textLower.contains("网页") || textLower.contains("search") || textLower.contains("web") ->
                if (isZh) "查阅资料" else "Search"
            textLower.contains("浏览器") || textLower.contains("采集") || textLower.contains("browser") ->
                if (isZh) "操作网页" else "Browser"
            textLower.contains("远程电脑") || textLower.contains("屏幕") || textLower.contains("桌面") || textLower.contains("desktop") || textLower.contains("computer") ->
                if (isZh) "操作电脑" else "Desktop"
            textLower.contains("数据") || textLower.contains("统计") || textLower.contains("分析") || textLower.contains("报告") || textLower.contains("日志") || textLower.contains("data") || textLower.contains("analyz") ->
                if (isZh) "分析数据" else "Analyze"
            textLower.contains("整理") || textLower.contains("文档") || textLower.contains("笔记") || textLower.contains("总结") || textLower.contains("发布") || textLower.contains("doc") || textLower.contains("note") ->
                if (isZh) "整理文档" else "Notes"
            textLower.contains("图片") || textLower.contains("视频") || textLower.contains("语音") || textLower.contains("image") || textLower.contains("video") || textLower.contains("voice") ->
                if (isZh) "生成内容" else "Create"
            textLower.contains("远程主机") || textLower.contains("连接") || textLower.contains("部署") || textLower.contains("ssh") || textLower.contains("deploy") ->
                if (isZh) "连接主机" else "Remote"
            else -> null
        }
    }

    private fun isSameMeaning(a: String, b: String): Boolean {
        val na = a.trim().lowercase().removePrefix("正在").trimEnd('…', '.')
        val nb = b.trim().lowercase().removePrefix("正在").trimEnd('…', '.')
        if (na.isEmpty() || nb.isEmpty()) return true
        return na == nb || nb.contains(na) || na.contains(nb)
    }

    private fun clipText(text: String, maxLen: Int): String {
        val safeMax = maxLen.coerceAtLeast(4)
        return if (text.length > safeMax) text.take(safeMax - 1).trimEnd() + "…" else text
    }

    private fun truncateCodePoints(text: String, maxChars: Int): String {
        val limit = maxChars.coerceAtLeast(1)
        val count = text.codePointCount(0, text.length)
        if (count <= limit) return text
        val endIdx = text.offsetByCodePoints(0, limit)
        return text.substring(0, endIdx)
    }
}
