package dev.rokbot.app.ui.chat

import android.widget.Toast
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupProperties
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.components.LocalBotTint
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.SquircleSheetShape
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.TimeFormatter
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private val APPROVAL_CODE_LIGHT = Color(0xFF2E8B57)
private val APPROVAL_CODE_DARK = Color(0xFF4ADE80)
private val APPROVAL_CAUTION_AMBER = Color(0xFFB77400)

internal fun shouldShowApprovalExpandLink(codeText: String): Boolean {
    if (codeText.isBlank()) return false
    return codeText.lines().size > 3 || codeText.length > 130
}

/**
 * Pure state holder for [ApprovalCardView]'s AnswerLock concurrency guard:
 * - Tracks which decision is currently in flight (renders inline spinner on clicked button)
 * - Disables & dims (`0.45f`) all sibling buttons & split menu until resolved or failed
 * - Stores inline error message & retry callback on failure
 */
@Immutable
data class ApprovalAnswerLock(
    val inFlightDecision: String? = null,
    val errorMessage: String? = null
) {
    val isLocked: Boolean get() = inFlightDecision != null
    fun buttonAlpha(decision: String): Float = when {
        !isLocked -> 1f
        inFlightDecision == decision -> 1f
        else -> 0.45f
    }
}

/**
 * Groups consecutive pending [NormalizedChatItem.ApprovalCard] entries into stack runs
 * so multi-pending approvals render inside a single pager [ApprovalStackCard].
 */
fun groupPendingApprovalRuns(items: List<NormalizedChatItem>): List<List<NormalizedChatItem.ApprovalCard>> {
    val runs = mutableListOf<List<NormalizedChatItem.ApprovalCard>>()
    val current = mutableListOf<NormalizedChatItem.ApprovalCard>()
    for (item in items) {
        if (item is NormalizedChatItem.ApprovalCard && item.status.equals("pending", ignoreCase = true)) {
            current.add(item)
        } else {
            if (current.isNotEmpty()) {
                runs.add(current.toList())
                current.clear()
            }
        }
    }
    if (current.isNotEmpty()) runs.add(current.toList())
    return runs
}

internal data class ApprovalSourceMeta(
    val icon: ImageVector,
    val labelZh: String,
    val labelEn: String
)

internal fun resolveApprovalSourceMeta(
    approvalType: String,
    connectorName: String? = null
): ApprovalSourceMeta = when (approvalType) {
    "local-tool-permission" -> ApprovalSourceMeta(Icons.Rounded.Terminal, "终端命令", "Terminal")
    "connector-grant" -> ApprovalSourceMeta(
        Icons.Rounded.Extension,
        connectorName?.takeIf { it.isNotBlank() } ?: "连接器授权",
        connectorName?.takeIf { it.isNotBlank() } ?: "Connector"
    )
    "credential-request" -> ApprovalSourceMeta(Icons.Rounded.Key, "凭证请求", "Credential")
    "virtual-card-approval", "x-money-challenge" -> ApprovalSourceMeta(Icons.Rounded.CreditCard, "支付验证", "Payment")
    "cookie-origin-approval" -> ApprovalSourceMeta(Icons.Rounded.Language, "浏览器权限", "Browser")
    "publish-approval" -> ApprovalSourceMeta(Icons.Rounded.Publish, "发布确认", "Publish")
    else -> ApprovalSourceMeta(Icons.Rounded.Computer, "电脑权限", "Computer")
}

internal fun hasCautionCommandRisk(item: NormalizedChatItem.ApprovalCard): Boolean {
    if (!item.cautionText.isNullOrBlank()) return true
    if (item.approvalType in setOf("virtual-card-approval", "x-money-challenge", "publish-approval", "cookie-origin-approval")) {
        return true
    }
    val cmd = (item.command ?: item.detail).orEmpty().lowercase()
    return cmd.contains("rm -rf") || cmd.contains("sudo ") || cmd.contains("chmod ") ||
        cmd.contains("mkfs") || cmd.contains("dd if=") || cmd.contains("curl ") && cmd.contains("| sh")
}

internal fun buildVisibleWhitespaceCode(raw: String, codeColor: Color, markerColor: Color): AnnotatedString {
    if (raw.isEmpty()) return AnnotatedString("")
    var leadingEnd = 0
    while (leadingEnd < raw.length && (raw[leadingEnd] == ' ' || raw[leadingEnd] == '\t')) leadingEnd++
    var trailingStart = raw.length
    while (trailingStart > leadingEnd && (raw[trailingStart - 1] == ' ' || raw[trailingStart - 1] == '\t')) trailingStart--

    return buildAnnotatedString {
        if (leadingEnd > 0) {
            withStyle(SpanStyle(color = markerColor, fontWeight = FontWeight.Bold)) {
                for (i in 0 until leadingEnd) append(if (raw[i] == '\t') '→' else '·')
            }
        }
        withStyle(SpanStyle(color = codeColor)) {
            append(raw.substring(leadingEnd, trailingStart))
        }
        if (trailingStart < raw.length) {
            withStyle(SpanStyle(color = markerColor, fontWeight = FontWeight.Bold)) {
                for (i in trailingStart until raw.length) append(if (raw[i] == '\t') '→' else '·')
            }
        }
    }
}

data class ApprovalStackPagerState(
    val current: Int,
    val total: Int,
    val onPrev: () -> Unit,
    val onNext: () -> Unit
)

/**
 * Stack pager wrapping 2+ consecutive [NormalizedChatItem.ApprovalCard] items:
 * - Embeds `‹ 1 / N ›` stepper into CardActions leading slot
 * - Collapses a fully settled stack into a single batch [CardSettledRow]
 */
@Composable
fun ApprovalStackCard(
    items: List<NormalizedChatItem.ApprovalCard>,
    onResolve: suspend (item: NormalizedChatItem.ApprovalCard, decision: String, extraPayload: JsonObject?) -> Result<Unit>,
    onOpenComputer: ((String?) -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    if (items.isEmpty()) return
    if (items.size == 1) {
        ApprovalCardView(
            item = items.first(),
            totalPendingInStack = 1,
            onResolveAsync = { decision, extra -> onResolve(items.first(), decision, extra) },
            onOpenComputer = onOpenComputer,
            modifier = modifier
        )
        return
    }
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    var activeIndex by remember(items.size) { mutableIntStateOf(0) }
    val localStatuses = remember(items.map { it.entryId }) { mutableStateMapOf<String, Pair<String, String?>>() }
    var showBatchSheet by remember { mutableStateOf(false) }

    val allSettled = items.all { card ->
        (localStatuses[card.entryId]?.first ?: card.status) != "pending"
    }
    if (allSettled) {
        val approvedCount = items.count { (localStatuses[it.entryId]?.first ?: it.status) == "approved" }
        val batchStatus = if (approvedCount == items.size) "approved" else "denied"
        val firstCard = items.first()
        val firstMeta = resolveApprovalSourceMeta(firstCard.approvalType, firstCard.connectorName)
        val settledShape = SquircleShape(24.dp)
        Surface(
            shape = settledShape,
            color = colors.bgCard,
            border = BorderStroke(RokBotSize.border, colors.borderSubtle),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = modifier
                .fillMaxWidth()
                .then(
                    if (!colors.isDark) {
                        Modifier.rokBotSoftShadow(shapeRadiusDp = 24.dp, blurRadius = 22.dp, offsetY = 4.dp, alpha = 0.035f)
                    } else {
                        Modifier
                    }
                )
        ) {
            CardSettledRow(
                title = tr(
                    "已处理 ${items.size} 项操作 ($approvedCount 项允许)",
                    "Settled ${items.size} approvals ($approvedCount allowed)"
                ),
                status = batchStatus,
                decision = null,
                icon = firstMeta.icon,
                onClick = {
                    haptics.tick()
                    showBatchSheet = true
                }
            )
        }
        if (showBatchSheet) {
            ApprovalDetailSheet(
                item = items.first().copy(
                    status = batchStatus,
                    title = tr("${items.size} 项操作摘要", "${items.size} Actions Summary")
                ),
                codeText = items.joinToString("\n\n") { it.title + (it.command?.let { c -> "\n$c" } ?: "") },
                onDismiss = { showBatchSheet = false }
            )
        }
        return
    }

    val safeIdx = activeIndex.coerceIn(0, items.lastIndex)
    val activeItem = items[safeIdx]
    val pendingCount = items.count { (localStatuses[it.entryId]?.first ?: it.status) == "pending" }
    val pager = ApprovalStackPagerState(
        current = safeIdx + 1,
        total = items.size,
        onPrev = {
            if (safeIdx > 0) {
                haptics.tick()
                activeIndex = safeIdx - 1
            }
        },
        onNext = {
            if (safeIdx < items.lastIndex) {
                haptics.tick()
                activeIndex = safeIdx + 1
            }
        }
    )

    ApprovalCardView(
        item = activeItem,
        totalPendingInStack = pendingCount.coerceAtLeast(1),
        stackPager = pager,
        onResolveAsync = { decision, extra ->
            if (decision == "allow-all") {
                var lastRes: Result<Unit> = Result.success(Unit)
                for (pending in items) {
                    if ((localStatuses[pending.entryId]?.first ?: pending.status) == "pending") {
                        lastRes = onResolve(pending, "allow-once", extra)
                        if (lastRes.isSuccess) {
                            localStatuses[pending.entryId] = "approved" to "allow-once"
                        } else {
                            break
                        }
                    }
                }
                lastRes
            } else {
                val res = onResolve(activeItem, decision, extra)
                if (res.isSuccess) {
                    val settledSt = if (decision == "deny") "denied" else "approved"
                    localStatuses[activeItem.entryId] = settledSt to decision
                    val nextPending = items.indexOfFirst {
                        it.entryId != activeItem.entryId && (localStatuses[it.entryId]?.first ?: it.status) == "pending"
                    }
                    if (nextPending >= 0) activeIndex = nextPending
                }
                res
            }
        },
        onOpenComputer = onOpenComputer,
        modifier = modifier
    )
}

@Composable
fun ApprovalCardView(
    item: NormalizedChatItem.ApprovalCard,
    onResolve: (decision: String) -> Unit = {},
    totalPendingInStack: Int = 1,
    stackPager: ApprovalStackPagerState? = null,
    onResolveAsync: (suspend (decision: String, extraPayload: JsonObject?) -> Result<Unit>)? = null,
    onOpenComputer: ((String?) -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    var localResolvedStatus by remember(item.entryId) { mutableStateOf<String?>(null) }
    var localResolvedDecision by remember(item.entryId) { mutableStateOf<String?>(null) }
    var answerLock by remember(item.entryId) { mutableStateOf(ApprovalAnswerLock()) }
    var lastAttempt by remember(item.entryId) { mutableStateOf<Pair<String, JsonObject?>?>(null) }
    var showDetailSheet by remember { mutableStateOf(false) }
    var secretInput by remember(item.entryId) { mutableStateOf("") }
    var secretVisible by remember(item.entryId) { mutableStateOf(false) }
    var remainingSec by remember(item.expiresAtMs) {
        mutableLongStateOf(item.expiresAtMs?.let { ((it - System.currentTimeMillis()) / 1000L).coerceAtLeast(0L) } ?: -1L)
    }

    LaunchedEffect(item.expiresAtMs, item.status) {
        val exp = item.expiresAtMs ?: return@LaunchedEffect
        if (item.status != "pending") return@LaunchedEffect
        while (true) {
            val rem = ((exp - System.currentTimeMillis()) / 1000L).coerceAtLeast(0L)
            remainingSec = rem
            if (rem <= 0L) break
            delay(1000L)
        }
    }

    val effectiveStatus = when {
        localResolvedStatus != null -> localResolvedStatus!!
        item.status == "pending" && remainingSec == 0L -> "expired"
        else -> item.status
    }
    val effectiveDecision = localResolvedDecision ?: item.resolvedDecision
    val sourceMeta = remember(item.approvalType, item.connectorName) {
        resolveApprovalSourceMeta(item.approvalType, item.connectorName)
    }
    val isCaution = remember(item) { hasCautionCommandRisk(item) }
    val codeText = remember(item.command, item.detail, item.path, item.url, item.host, item.domain) {
        listOfNotNull(
            item.command?.takeIf { it.isNotBlank() },
            item.detail?.takeIf { it.isNotBlank() && it != item.command },
            item.path?.takeIf { it.isNotBlank() && it != item.detail && it != item.command },
            item.url?.takeIf { it.isNotBlank() && it != item.detail },
            item.domain?.takeIf { it.isNotBlank() } ?: item.host?.takeIf { it.isNotBlank() }
        ).joinToString("\n")
    }

    fun triggerResolve(decision: String, extraPayload: JsonObject? = null) {
        if (answerLock.isLocked) return
        lastAttempt = decision to extraPayload
        if (onResolveAsync == null) {
            if (decision == "deny") haptics.reject() else haptics.confirm()
            localResolvedStatus = if (decision == "deny") "denied" else "approved"
            localResolvedDecision = decision
            onResolve(decision)
            return
        }
        answerLock = ApprovalAnswerLock(inFlightDecision = decision, errorMessage = null)
        scope.launch {
            val res = onResolveAsync(decision, extraPayload)
            res.onSuccess {
                if (decision == "deny") haptics.reject() else haptics.confirm()
                answerLock = ApprovalAnswerLock()
                localResolvedStatus = if (decision == "deny") "denied" else "approved"
                localResolvedDecision = decision
            }.onFailure { err ->
                haptics.reject()
                answerLock = ApprovalAnswerLock(
                    inFlightDecision = null,
                    errorMessage = err.message?.takeIf { it.isNotBlank() }
                        ?: if (isZh) "操作失败，请重试" else "Action failed. Please try again."
                )
            }
        }
    }

    val isSettledNow = effectiveStatus != "pending"
    val displayTitle = remember(item.title, item.approvalType, isZh) {
        humanizeApprovalTitle(item.title, item.approvalType, isZh)
    }

    Surface(
        shape = SquircleShape(24.dp),
        color = colors.bgCard,
        border = BorderStroke(
            RokBotSize.border,
            if (isCaution && !isSettledNow) APPROVAL_CAUTION_AMBER.copy(alpha = 0.45f) else colors.borderSubtle
        ),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = modifier
            .fillMaxWidth()
            .then(
                if (!colors.isDark) {
                    Modifier.rokBotSoftShadow(shapeRadiusDp = 24.dp, blurRadius = 22.dp, offsetY = 4.dp, alpha = 0.035f)
                } else {
                    Modifier
                }
            )
            .animateContentSize(animationSpec = tween(260, easing = FastOutSlowInEasing))
    ) {
        AnimatedContent(
            targetState = isSettledNow,
            transitionSpec = {
                fadeIn(tween(260, easing = FastOutSlowInEasing)) togetherWith
                    fadeOut(tween(260, easing = FastOutSlowInEasing))
            },
            label = "approval_settled_crossfade"
        ) { isSettled ->
            if (isSettled) {
                CardSettledRow(
                    title = displayTitle,
                    status = effectiveStatus,
                    decision = effectiveDecision,
                    icon = sourceMeta.icon,
                    onClick = {
                        haptics.tick()
                        showDetailSheet = true
                    }
                )
            } else {
                Column(modifier = Modifier.fillMaxWidth()) {
                    // Compact CardTitleBar: 20x20 source icon + 14sp source label + countdown
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 16.dp, end = 14.dp, top = 12.dp, bottom = 4.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Surface(
                            shape = RoundedCornerShape(6.dp),
                            color = colors.bgSurface2,
                            border = BorderStroke(RokBotSize.border, colors.borderSubtle),
                            shadowElevation = 0.dp,
                            tonalElevation = 0.dp,
                            modifier = Modifier.size(20.dp)
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(
                                    imageVector = sourceMeta.icon,
                                    contentDescription = null,
                                    tint = if (isCaution) APPROVAL_CAUTION_AMBER else colors.textPrimary,
                                    modifier = Modifier.size(13.dp)
                                )
                            }
                        }
                        Spacer(Modifier.width(8.dp))
                        Text(
                            text = tr(sourceMeta.labelZh, sourceMeta.labelEn),
                            color = colors.textSecondary,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f)
                        )
                        val workerSrc = item.source?.takeIf { it.kind == "worker" }
                        if (workerSrc != null) {
                            val workerLabel = workerSrc.workerName?.takeIf { it.isNotBlank() }
                                ?: workerSrc.subagentType?.takeIf { it.isNotBlank() }
                                ?: "worker"
                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = colors.bgSurface2,
                                modifier = Modifier.padding(end = 6.dp)
                            ) {
                                Text(
                                    text = tr("后台任务: $workerLabel", "Worker: $workerLabel"),
                                    color = colors.textSecondary,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp)
                                )
                            }
                        }
                        if (remainingSec > 0L) {
                            val m = remainingSec / 60L
                            val s = remainingSec % 60L
                            Text(
                                text = "%d:%02d".format(m, s),
                                color = colors.warning,
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                style = TextStyle(fontFeatureSettings = "tnum")
                            )
                        }
                    }

                    // Compact CardHeader
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 2.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp)
                    ) {
                        Text(
                            text = displayTitle,
                            color = colors.textPrimary,
                            fontSize = 16.sp,
                            fontWeight = FontWeight.SemiBold,
                            lineHeight = 22.sp,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis
                        )
                        val subtitleText = (item.subtitle?.takeIf { it.isNotBlank() }
                            ?: item.reason?.takeIf { it.isNotBlank() })
                            ?.takeIf { sub ->
                                !sub.equals(displayTitle, ignoreCase = true) &&
                                    !sub.equals(codeText, ignoreCase = true)
                            }
                        if (!subtitleText.isNullOrBlank()) {
                            Text(
                                text = subtitleText,
                                color = colors.textSecondary,
                                fontSize = 13.5.sp,
                                lineHeight = 18.sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }

                    // Compact ConsentTextBlock (max 3 lines, tap for ApprovalDetailSheet)
                    if (codeText.isNotBlank()) {
                        val codeColor = if (colors.isDark) APPROVAL_CODE_DARK else APPROVAL_CODE_LIGHT
                        val markerColor = colors.textMuted.copy(alpha = 0.7f)
                        val annotatedCode = remember(codeText, codeColor, markerColor) {
                            buildVisibleWhitespaceCode(codeText, codeColor, markerColor)
                        }
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = colors.bgSurface2,
                            border = BorderStroke(RokBotSize.border, colors.borderSubtle),
                            shadowElevation = 0.dp,
                            tonalElevation = 0.dp,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp)
                                .padding(top = 6.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .clickable {
                                    haptics.tick()
                                    showDetailSheet = true
                                }
                        ) {
                            Box(modifier = Modifier.fillMaxWidth()) {
                                Text(
                                    text = annotatedCode,
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 13.sp,
                                    lineHeight = 18.sp,
                                    maxLines = 3,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(start = 12.dp, end = 36.dp, top = 8.dp, bottom = 8.dp)
                                )
                                IconButton(
                                    onClick = {
                                        haptics.tick()
                                        copyToClipboard(context, codeText)
                                        Toast.makeText(context, if (isZh) "已复制" else "Copied", Toast.LENGTH_SHORT).show()
                                    },
                                    modifier = Modifier
                                        .align(Alignment.TopEnd)
                                        .padding(2.dp)
                                        .size(30.dp)
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.ContentCopy,
                                        contentDescription = tr("复制", "Copy"),
                                        tint = colors.textMuted,
                                        modifier = Modifier.size(14.dp)
                                    )
                                }
                            }
                        }
                        if (shouldShowApprovalExpandLink(codeText)) {
                            Text(
                                text = tr("查看完整内容 ›", "Show full details ›"),
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier
                                    .padding(horizontal = 16.dp)
                                    .padding(top = 4.dp)
                                    .clickable {
                                        haptics.tick()
                                        showDetailSheet = true
                                    }
                            )
                        }
                    }

                    // Credential-request secret input
                    if (item.isCredentialRequest || item.approvalType == "credential-request") {
                        OutlinedTextField(
                            value = secretInput,
                            onValueChange = { secretInput = it },
                            enabled = !answerLock.isLocked,
                            singleLine = true,
                            label = {
                                Text(
                                    text = item.secretFieldLabel?.takeIf { it.isNotBlank() }
                                        ?: item.secretPrompt?.takeIf { it.isNotBlank() }
                                        ?: tr("输入凭证值", "Enter credential"),
                                    fontSize = 13.sp
                                )
                            },
                            visualTransformation = if (secretVisible) VisualTransformation.None else PasswordVisualTransformation(),
                            trailingIcon = {
                                IconButton(onClick = { secretVisible = !secretVisible }) {
                                    Icon(
                                        imageVector = if (secretVisible) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                        contentDescription = null,
                                        modifier = Modifier.size(18.dp)
                                    )
                                }
                            },
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp)
                                .padding(top = 8.dp)
                        )
                    }

                    // #B77400 caution footnote
                    val cautionDisplay = item.cautionText?.takeIf { it.isNotBlank() }
                        ?: if (isCaution) tr("此操作具有较高权限影响，请确认命令内容。", "This action carries elevated impact. Verify carefully before allowing.") else null
                    if (!cautionDisplay.isNullOrBlank()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp)
                                .padding(top = 6.dp),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(5.dp)
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.WarningAmber,
                                contentDescription = null,
                                tint = APPROVAL_CAUTION_AMBER,
                                modifier = Modifier
                                    .padding(top = 1.dp)
                                    .size(14.dp)
                            )
                            Text(
                                text = cautionDisplay,
                                color = APPROVAL_CAUTION_AMBER,
                                fontSize = 12.sp,
                                lineHeight = 16.sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }

                    // Inline error + Retry banner
                    AnimatedVisibility(visible = !answerLock.errorMessage.isNullOrBlank()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp)
                                .padding(top = 8.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(colors.danger.copy(alpha = 0.12f))
                                .padding(horizontal = 10.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Icon(Icons.Rounded.ErrorOutline, contentDescription = null, tint = colors.danger, modifier = Modifier.size(15.dp))
                            Text(
                                text = answerLock.errorMessage.orEmpty(),
                                color = colors.danger,
                                fontSize = 12.sp,
                                modifier = Modifier.weight(1f)
                            )
                            TextButton(
                                onClick = {
                                    lastAttempt?.let { (d, extra) -> triggerResolve(d, extra) }
                                },
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                modifier = Modifier.height(26.dp)
                            ) {
                                Text(tr("重试", "Retry"), color = colors.danger, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                            }
                        }
                    }

                    val isComputerApproval = item.approvalType == "cookie-origin-approval" ||
                        item.approvalType == "forever-box-handoff" ||
                        item.toolName?.contains("computer", ignoreCase = true) == true ||
                        !item.handoffRequestId.isNullOrBlank()
                    if (isComputerApproval && onOpenComputer != null) {
                        OutlinedButton(
                            onClick = {
                                haptics.lightClick()
                                onOpenComputer(item.handoffRequestId ?: item.entryId)
                            },
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            border = BorderStroke(RokBotSize.border, colors.border),
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp)
                                .padding(top = 8.dp)
                                .height(34.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 0.dp)
                        ) {
                            Icon(Icons.Rounded.Computer, contentDescription = null, modifier = Modifier.size(15.dp))
                            Spacer(Modifier.width(6.dp))
                            Text(tr("在云电脑中查看", "Open Cloud Computer"), fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
                        }
                    }

                    // Compact CardActions bar
                    BoxWithConstraints(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp)
                            .padding(top = 10.dp, bottom = 14.dp)
                    ) {
                        val isNarrow = maxWidth < 290.dp
                        val btnHeight = 34.dp
                        val primaryTint = if (isCaution) APPROVAL_CAUTION_AMBER else colors.accent
                        val primaryOnTint = if (isCaution) Color.White else colors.accentText

                        if (item.isCredentialRequest || item.approvalType == "credential-request") {
                            val canSubmitSecret = secretInput.isNotBlank() && !answerLock.isLocked
                            if (isNarrow) {
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(
                                        onClick = {
                                            triggerResolve("submit", buildJsonObject { put("value", secretInput) })
                                        },
                                        enabled = canSubmitSecret,
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        colors = ButtonDefaults.buttonColors(containerColor = primaryTint, contentColor = primaryOnTint),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(btnHeight)
                                            .alpha(answerLock.buttonAlpha("submit"))
                                    ) {
                                        if (answerLock.inFlightDecision == "submit") {
                                            CircularProgressIndicator(color = primaryOnTint, strokeWidth = 2.dp, modifier = Modifier.size(14.dp))
                                        } else {
                                            Text(tr("提交凭证", "Submit"), fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                                        }
                                    }
                                    GhostDenyButton(
                                        height = btnHeight,
                                        answerLock = answerLock,
                                        modifier = Modifier.fillMaxWidth(),
                                        onClick = { triggerResolve("deny") }
                                    )
                                }
                            } else {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.End,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    GhostDenyButton(
                                        height = btnHeight,
                                        answerLock = answerLock,
                                        onClick = { triggerResolve("deny") }
                                    )
                                    Spacer(Modifier.width(8.dp))
                                    Button(
                                        onClick = {
                                            triggerResolve("submit", buildJsonObject { put("value", secretInput) })
                                        },
                                        enabled = canSubmitSecret,
                                        shape = RoundedCornerShape(RokBotRadius.pill),
                                        colors = ButtonDefaults.buttonColors(containerColor = primaryTint, contentColor = primaryOnTint),
                                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 0.dp),
                                        modifier = Modifier
                                            .height(btnHeight)
                                            .alpha(answerLock.buttonAlpha("submit"))
                                    ) {
                                        if (answerLock.inFlightDecision == "submit") {
                                            CircularProgressIndicator(color = primaryOnTint, strokeWidth = 2.dp, modifier = Modifier.size(14.dp))
                                        } else {
                                            Text(tr("提交", "Submit"), fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                                        }
                                    }
                                }
                            }
                        } else if (isNarrow) {
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                if (stackPager != null) {
                                    StackPagerLeadingSlot(pager = stackPager)
                                }
                                CardSplitAction(
                                    primaryLabel = tr("允许", "Allow"),
                                    height = btnHeight,
                                    fillMaxWidth = true,
                                    primaryBg = primaryTint,
                                    primaryInk = primaryOnTint,
                                    answerLock = answerLock,
                                    totalPendingInStack = totalPendingInStack,
                                    rulePreview = item.rulePreview,
                                    onPrimary = { triggerResolve("allow-once") },
                                    onAlways = { triggerResolve("always") },
                                    onAllowAll = { triggerResolve("allow-all") }
                                )
                                GhostDenyButton(
                                    height = btnHeight,
                                    answerLock = answerLock,
                                    modifier = Modifier.fillMaxWidth(),
                                    onClick = { triggerResolve("deny") }
                                )
                            }
                        } else {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.End,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                if (stackPager != null) {
                                    StackPagerLeadingSlot(pager = stackPager)
                                    Spacer(Modifier.weight(1f))
                                }
                                GhostDenyButton(
                                    height = btnHeight,
                                    answerLock = answerLock,
                                    onClick = { triggerResolve("deny") }
                                )
                                Spacer(Modifier.width(8.dp))
                                CardSplitAction(
                                    primaryLabel = tr("允许", "Allow"),
                                    height = btnHeight,
                                    fillMaxWidth = false,
                                    primaryBg = primaryTint,
                                    primaryInk = primaryOnTint,
                                    answerLock = answerLock,
                                    totalPendingInStack = totalPendingInStack,
                                    rulePreview = item.rulePreview,
                                    onPrimary = { triggerResolve("allow-once") },
                                    onAlways = { triggerResolve("always") },
                                    onAllowAll = { triggerResolve("allow-all") }
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    if (showDetailSheet) {
        ApprovalDetailSheet(
            item = item.copy(status = effectiveStatus, resolvedDecision = effectiveDecision),
            codeText = codeText,
            onDismiss = { showDetailSheet = false }
        )
    }
}

@Composable
private fun GhostDenyButton(
    height: Dp,
    answerLock: ApprovalAnswerLock,
    modifier: Modifier = Modifier,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    Surface(
        onClick = {
            haptics.tick()
            onClick()
        },
        enabled = !answerLock.isLocked,
        interactionSource = interaction,
        shape = RoundedCornerShape(RokBotRadius.pill),
        color = if (pressed) colors.bgSurface2 else Color.Transparent,
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = modifier
            .height(height)
            .alpha(answerLock.buttonAlpha("deny") * if (pressed) 0.72f else 1f)
    ) {
        Box(
            modifier = Modifier.padding(horizontal = 14.dp),
            contentAlignment = Alignment.Center
        ) {
            if (answerLock.inFlightDecision == "deny") {
                CircularProgressIndicator(color = colors.textPrimary, strokeWidth = 2.dp, modifier = Modifier.size(14.dp))
            } else {
                Text(
                    text = tr("暂不", "Not now"),
                    color = colors.textSecondary,
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1
                )
            }
        }
    }
}

/**
 * Joined split primary action (`Allow once` + `0.30` alpha vertical hairline + `30.dp ▾` trigger)
 * opening an `AndroidSandMenuOverlay`-style floating glass popover.
 */
@Composable
fun CardSplitAction(
    primaryLabel: String,
    height: Dp,
    fillMaxWidth: Boolean,
    primaryBg: Color,
    primaryInk: Color,
    answerLock: ApprovalAnswerLock,
    totalPendingInStack: Int,
    rulePreview: String? = null,
    onPrimary: () -> Unit,
    onAlways: () -> Unit,
    onAllowAll: () -> Unit
) {
    val colors = RokBotPalette
    val density = LocalDensity.current
    val haptics = rememberRokBotHaptics()
    var showMenu by remember { mutableStateOf(false) }

    val splitDisabled = answerLock.isLocked
    val primaryLoading = answerLock.inFlightDecision == "allow-once" ||
        answerLock.inFlightDecision == "always" ||
        answerLock.inFlightDecision == "allow-all"
    val splitAlpha = if (splitDisabled && !primaryLoading) 0.45f else 1f

    Box(modifier = if (fillMaxWidth) Modifier.fillMaxWidth() else Modifier.wrapContentWidth()) {
        Surface(
            shape = RoundedCornerShape(RokBotRadius.pill),
            color = primaryBg,
            modifier = (if (fillMaxWidth) Modifier.fillMaxWidth() else Modifier)
                .height(height)
                .alpha(splitAlpha)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = if (fillMaxWidth) Modifier.fillMaxWidth() else Modifier
            ) {
                Box(
                    modifier = (if (fillMaxWidth) Modifier.weight(1f) else Modifier)
                        .fillMaxHeight()
                        .clickable(enabled = !splitDisabled) {
                            haptics.tick()
                            onPrimary()
                        }
                        .padding(horizontal = 14.dp),
                    contentAlignment = Alignment.Center
                ) {
                    if (primaryLoading) {
                        CircularProgressIndicator(color = primaryInk, strokeWidth = 2.dp, modifier = Modifier.size(14.dp))
                    } else {
                        Text(
                            text = primaryLabel,
                            color = primaryInk,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1
                        )
                    }
                }
                Box(
                    modifier = Modifier
                        .width(0.8.dp)
                        .height(16.dp)
                        .background(primaryInk.copy(alpha = 0.30f))
                )
                Box(
                    modifier = Modifier
                        .width(30.dp)
                        .fillMaxHeight()
                        .clickable(enabled = !splitDisabled) {
                            haptics.tick()
                            showMenu = !showMenu
                        },
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        imageVector = Icons.Rounded.KeyboardArrowDown,
                        contentDescription = tr("更多选项", "More options"),
                        tint = primaryInk,
                        modifier = Modifier.size(18.dp)
                    )
                }
            }
        }

        if (showMenu) {
            val popTransition = remember { MutableTransitionState(false).apply { targetState = true } }
            val yOffset = -with(density) { (height + 8.dp).roundToPx() }
            Popup(
                alignment = Alignment.TopEnd,
                offset = IntOffset(0, yOffset),
                onDismissRequest = { showMenu = false },
                properties = PopupProperties(focusable = true)
            ) {
                androidx.compose.animation.AnimatedVisibility(
                    visibleState = popTransition,
                    enter = fadeIn(tween(130)) + scaleIn(
                        initialScale = 0.92f,
                        transformOrigin = TransformOrigin(1f, 1f),
                        animationSpec = tween(150)
                    ),
                    exit = fadeOut(tween(100)) + scaleOut(
                        targetScale = 0.92f,
                        transformOrigin = TransformOrigin(1f, 1f),
                        animationSpec = tween(100)
                    )
                ) {
                    Surface(
                        shape = RoundedCornerShape(22.dp),
                        color = colors.glassSurface,
                        border = BorderStroke(1.dp, colors.glassStroke),
                        shadowElevation = 0.dp,
                        tonalElevation = 0.dp,
                        modifier = Modifier
                            .widthIn(min = 216.dp, max = 264.dp)
                            .rokBotSoftShadow(shapeRadiusDp = 22.dp)
                    ) {
                        Column(modifier = Modifier.padding(vertical = 5.dp)) {
                            SplitPopoverRow(
                                title = tr("允许一次", "Allow once"),
                                subtitle = null,
                                icon = Icons.Rounded.Check,
                                onClick = {
                                    showMenu = false
                                    onPrimary()
                                }
                            )
                            HorizontalDivider(
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 2.dp),
                                thickness = RokBotSize.divider,
                                color = colors.borderSubtle
                            )
                            SplitPopoverRow(
                                title = tr("始终允许", "Allow always"),
                                subtitle = rulePreview?.takeIf { it.isNotBlank() } ?: tr("添加到你的允许规则", "Adds to your Allow rules"),
                                icon = Icons.Rounded.VerifiedUser,
                                onClick = {
                                    showMenu = false
                                    onAlways()
                                }
                            )
                            if (totalPendingInStack > 1) {
                                HorizontalDivider(
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 2.dp),
                                    thickness = RokBotSize.divider,
                                    color = colors.borderSubtle
                                )
                                SplitPopoverRow(
                                    title = tr("全部允许 ($totalPendingInStack)", "Allow all $totalPendingInStack"),
                                    subtitle = null,
                                    icon = Icons.Rounded.DoneAll,
                                    onClick = {
                                        showMenu = false
                                        onAllowAll()
                                    }
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SplitPopoverRow(
    title: String,
    subtitle: String?,
    icon: ImageVector,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable {
                haptics.menuSelect()
                onClick()
            }
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = colors.textSecondary,
            modifier = Modifier.size(18.dp)
        )
        Spacer(Modifier.width(10.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                color = colors.textPrimary,
                fontSize = 14.5.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    color = colors.textMuted,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}

@Composable
private fun StackPagerLeadingSlot(pager: ApprovalStackPagerState) {
    val colors = RokBotPalette
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp)
    ) {
        Surface(
            onClick = pager.onPrev,
            enabled = pager.current > 1,
            shape = CircleShape,
            color = colors.bgSurface2,
            modifier = Modifier.size(28.dp)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    Icons.Rounded.ChevronLeft,
                    contentDescription = tr("上一项", "Previous"),
                    tint = if (pager.current > 1) colors.textPrimary else colors.textMuted.copy(alpha = 0.4f),
                    modifier = Modifier.size(16.dp)
                )
            }
        }
        Text(
            text = "${pager.current}/${pager.total}",
            color = colors.textSecondary,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            style = TextStyle(fontFeatureSettings = "tnum")
        )
        Surface(
            onClick = pager.onNext,
            enabled = pager.current < pager.total,
            shape = CircleShape,
            color = colors.bgSurface2,
            modifier = Modifier.size(28.dp)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    Icons.Rounded.ChevronRight,
                    contentDescription = tr("下一项", "Next"),
                    tint = if (pager.current < pager.total) colors.textPrimary else colors.textMuted.copy(alpha = 0.4f),
                    modifier = Modifier.size(16.dp)
                )
            }
        }
    }
}

internal fun humanizeApprovalTitle(
    rawTitle: String,
    approvalType: String?,
    isZh: Boolean
): String {
    val trimmed = rawTitle.trim()
    val norm = trimmed.lowercase()
    val mapped = when {
        norm == "approve box_exec" || norm == "box_exec" || norm.endsWith(" box_exec") ->
            if (isZh) "运行命令" else "Run command"
        norm == "approve box_browser" || norm == "box_browser" || norm.endsWith(" box_browser") ->
            if (isZh) "浏览器操作" else "Browser action"
        norm == "approve box_file" || norm == "box_file" || norm.endsWith(" box_file") ->
            if (isZh) "文件操作" else "File action"
        norm == "approve box_computer" || norm == "box_computer" || norm.endsWith(" box_computer") ->
            if (isZh) "操控电脑" else "Computer action"
        norm.startsWith("approve ") && trimmed.substring(8).contains('_') -> {
            val toolHuman = trimmed.substring(8)
                .split('_')
                .filter { it.isNotBlank() }
                .joinToString(" ") { part -> part.replaceFirstChar { it.uppercase() } }
            if (isZh) "允许 $toolHuman" else "Allow $toolHuman"
        }
        else -> null
    }
    if (mapped != null) return mapped
    if (trimmed.isBlank()) {
        return when (approvalType?.lowercase()) {
            "computer" -> if (isZh) "操控电脑" else "Computer action"
            "connector" -> if (isZh) "连接器权限" else "Connector permission"
            "credential-request" -> if (isZh) "凭证授权" else "Credential request"
            else -> if (isZh) "需要授权" else "Approval required"
        }
    }
    return trimmed
}

@Composable
fun CardSettledRow(
    title: String,
    status: String,
    decision: String?,
    icon: ImageVector? = null,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val label = when {
        decision == "always" -> tr("已始终允许", "Allowed always")
        status == "approved" -> tr("已允许", "Allowed")
        status == "denied" -> tr("已拒绝", "Denied")
        else -> tr("已过期", "Expired")
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .alpha(if (pressed) 0.65f else 1f)
            .clickable(
                interactionSource = interaction,
                indication = LocalIndication.current,
                onClick = onClick
            )
            .padding(start = 16.dp, end = 14.dp, top = 12.dp, bottom = 12.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Surface(
            shape = RoundedCornerShape(6.dp),
            color = colors.bgSurface2,
            border = BorderStroke(RokBotSize.border, colors.borderSubtle),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier.size(20.dp)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = icon ?: if (status == "approved") Icons.Rounded.CheckCircle else Icons.Rounded.Block,
                    contentDescription = null,
                    tint = if (status == "approved") colors.success else colors.textMuted,
                    modifier = Modifier.size(13.dp)
                )
            }
        }
        Spacer(Modifier.width(8.dp))
        Text(
            text = title,
            color = colors.textPrimary,
            fontSize = 14.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f)
        )
        Spacer(Modifier.width(8.dp))
        Text(
            text = label,
            color = colors.textMuted,
            fontSize = 14.sp,
            fontWeight = FontWeight.Normal,
            maxLines = 1
        )
        Spacer(Modifier.width(4.dp))
        Icon(
            imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
            contentDescription = tr("查看详情", "Details"),
            tint = colors.textMuted,
            modifier = Modifier.size(16.dp)
        )
    }
}

@Composable
fun ApprovalDetailSheet(
    item: NormalizedChatItem.ApprovalCard,
    codeText: String,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    val sourceMeta = remember(item.approvalType, item.connectorName) {
        resolveApprovalSourceMeta(item.approvalType, item.connectorName)
    }
    val statusText = when {
        item.resolvedDecision == "always" -> tr("已始终允许", "Allowed always")
        item.status == "approved" -> tr("已允许", "Allowed")
        item.status == "denied" -> tr("已拒绝", "Denied")
        else -> tr("已过期", "Expired")
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape()
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = colors.bgSurface2,
                    modifier = Modifier.size(28.dp)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(sourceMeta.icon, contentDescription = null, tint = colors.textPrimary, modifier = Modifier.size(16.dp))
                    }
                }
                Spacer(Modifier.width(10.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(tr(sourceMeta.labelZh, sourceMeta.labelEn), color = colors.textSecondary, fontSize = 12.sp)
                    Text(item.title, color = colors.textPrimary, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                }
                Surface(
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = (if (item.status == "approved") colors.success else colors.textMuted).copy(alpha = 0.14f)
                ) {
                    Text(
                        text = statusText,
                        color = if (item.status == "approved") colors.success else colors.textMuted,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                    )
                }
            }

            if (!item.subtitle.isNullOrBlank()) {
                Text(item.subtitle, color = colors.textSecondary, fontSize = 13.5.sp)
            }
            val workerSrc = item.source?.takeIf { it.kind == "worker" }
            if (workerSrc != null) {
                val workerLabel = workerSrc.workerName?.takeIf { it.isNotBlank() }
                    ?: workerSrc.subagentType?.takeIf { it.isNotBlank() }
                    ?: "worker"
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.bgSurface2,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = tr("来源 Worker: $workerLabel", "Source Worker: $workerLabel"),
                            color = colors.textSecondary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                        if (!workerSrc.taskSummary.isNullOrBlank()) {
                            Text(
                                text = workerSrc.taskSummary,
                                color = colors.textPrimary,
                                fontSize = 13.sp
                            )
                        }
                    }
                }
            }
            if (codeText.isNotBlank()) {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.bgCard,
                    border = BorderStroke(RokBotSize.border, colors.border),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(tr("详情", "Details"), color = colors.textMuted, fontSize = 11.5.sp, modifier = Modifier.weight(1f))
                            IconButton(
                                onClick = {
                                    haptics.tick()
                                    copyToClipboard(context, codeText)
                                    Toast.makeText(context, if (isZh) "已复制" else "Copied", Toast.LENGTH_SHORT).show()
                                },
                                modifier = Modifier.size(28.dp)
                            ) {
                                Icon(Icons.Rounded.ContentCopy, contentDescription = tr("复制", "Copy"), tint = colors.textMuted, modifier = Modifier.size(15.dp))
                            }
                        }
                        SelectionContainer {
                            Text(
                                text = codeText,
                                color = if (colors.isDark) APPROVAL_CODE_DARK else APPROVAL_CODE_LIGHT,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 13.sp,
                                lineHeight = 19.sp
                            )
                        }
                    }
                }
            }
            if (item.timestampMs > 0L) {
                Text(
                    text = TimeFormatter.formatSeparatorTimestamp(item.timestampMs, isZh),
                    color = colors.textMuted,
                    fontSize = 12.sp
                )
            }
            Spacer(Modifier.height(10.dp))
        }
    }
}
