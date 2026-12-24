package dev.rokbot.app.ui.chat

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ChevronLeft
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Remove
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.repo.FormFieldSpec
import dev.rokbot.app.data.repo.FormOptionSpec
import dev.rokbot.app.data.repo.FormStepSpec
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.components.LocalBotTint
import dev.rokbot.app.ui.components.RokBotSwitch
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.dampedColorSpring
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotMotion
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.math.roundToInt

data class SettledChoiceEntry(
    val badge: String?,
    val label: String
)

data class SettledStepReceipt(
    val prompt: String,
    val choices: List<SettledChoiceEntry>
)

private fun isOtherOption(opt: String): Boolean {
    val norm = opt.trim().lowercase()
    return norm == "其他" || norm == "other" || norm.startsWith("其他（") || norm.startsWith("other (")
}

private fun formatSubmittedSummary(raw: String?): String {
    if (raw.isNullOrBlank()) return ""
    val trimmed = raw.trim()
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        val parsed = runCatching { Json.parseToJsonElement(trimmed) as? JsonObject }.getOrNull()
        if (parsed != null && parsed.isNotEmpty()) {
            return parsed.entries.joinToString(" · ") { (k, v) ->
                val vStr = when (v) {
                    is JsonPrimitive -> v.content
                    is JsonArray -> v.joinToString(", ") { (it as? JsonPrimitive)?.content ?: it.toString() }
                    else -> v.toString()
                }
                "$k: $vStr"
            }
        }
    }
    return trimmed
}

/**
 * Matches a submitted widget value against [options] so settled receipts preserve
 * the chosen `[A]` / `[B]` keycap badge!
 */
fun resolveReceiptChoices(
    rawAnswer: String?,
    options: List<FormOptionSpec>
): List<SettledChoiceEntry> {
    val clean = rawAnswer?.trim().orEmpty()
    if (clean.isEmpty()) return emptyList()
    val parts = clean.split('\n', ',').map { it.trim() }.filter { it.isNotEmpty() }
    val tokens = if (parts.isNotEmpty()) parts else listOf(clean)
    return tokens.map { tok ->
        val idx = options.indexOfFirst { opt ->
            opt.value.equals(tok, ignoreCase = true) || opt.label.equals(tok, ignoreCase = true)
        }
        if (idx >= 0) {
            val badge = ('A' + (idx % 26)).toString()
            SettledChoiceEntry(badge = badge, label = options[idx].label)
        } else {
            SettledChoiceEntry(badge = null, label = tok)
        }
    }
}

/**
 * Parses multi-step settled answers (`prompt\nanswer\n\nprompt2\nanswer2`) or maps single-step answers
 * into browsable [SettledStepReceipt] items.
 */
fun buildSettledStepReceipts(
    item: NormalizedChatItem.FormCard,
    rawSubmitted: String?,
    stepAnswerCache: Map<Int, List<String>>
): List<SettledStepReceipt> {
    if (item.steps.isEmpty()) return emptyList()
    val rawBlocks = rawSubmitted.orEmpty()
        .split(Regex("\\n\\s*\\n"))
        .map { it.trim() }
        .filter { it.isNotEmpty() }

    return item.steps.mapIndexed { idx, step ->
        val cached = stepAnswerCache[idx].orEmpty()
        val parsedLines = rawBlocks.getOrNull(idx)
            ?.split('\n')
            ?.map { it.trim() }
            ?.filter { it.isNotEmpty() }
            .orEmpty()
        val rawAns = when {
            cached.isNotEmpty() -> cached.joinToString("\n")
            parsedLines.size >= 2 -> parsedLines.drop(1).joinToString("\n")
            parsedLines.size == 1 -> parsedLines.first()
            else -> ""
        }
        val choices = resolveReceiptChoices(rawAns, step.options)
        SettledStepReceipt(prompt = step.prompt, choices = choices)
    }
}

/**
 * Rich interactive form & choice card supporting:
 * - `[A]`/`[B]` keycap choice cards with optional descriptions & values
 * - Multi-step wizard & browsable settled stepper
 * - Multi-select & conditional `allowCustom` (never injecting fake `"其他"` when `!allowCustom`)
 * - `Skip` action & inline `"Try again"` error recovery
 * - Structured multi-field forms (boolean switch, slider, number stepper, select, multi-select, text/textarea)
 */
@Composable
fun InteractiveFormCard(
    item: NormalizedChatItem.FormCard,
    onRespondWidget: (String) -> Unit,
    onSubmitForm: (JsonObject) -> Unit,
    onDismiss: () -> Unit,
    onRespondWidgetAsync: (suspend (String) -> Result<Unit>)? = null,
    onSubmitFormAsync: (suspend (JsonObject) -> Result<Unit>)? = null,
    onDismissAsync: (suspend () -> Result<Unit>)? = null,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val botTint = LocalBotTint.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()
    val accentColor = if (botTint.enabled) botTint.strong else sand.blueAccent
    val onAccentColor = if (botTint.enabled) botTint.onSolid else Color.White

    var localSubmittedSummary by remember(item.entryId) { mutableStateOf<String?>(null) }
    var localDismissed by remember(item.entryId) { mutableStateOf(false) }
    var isSubmitting by remember(item.entryId) { mutableStateOf(false) }
    var submitError by remember(item.entryId) { mutableStateOf<String?>(null) }
    var pendingRetry by remember(item.entryId) { mutableStateOf<(() -> Unit)?>(null) }
    val stepSelections = remember(item.entryId) { mutableStateMapOf<Int, List<String>>() }

    val isLocked = item.resolved || localSubmittedSummary != null || localDismissed
    val rawSummary = localSubmittedSummary ?: item.resolvedSummary
    val receiptSummary = remember(rawSummary) { formatSubmittedSummary(rawSummary) }
    val effectiveOptions = remember(item.optionItems, item.options) {
        if (item.optionItems.isNotEmpty()) item.optionItems
        else item.options.mapIndexed { idx, s -> FormOptionSpec(id = "${item.entryId}-$idx", label = s, value = s) }
    }

    val genericSubmitFailMsg = tr("提交失败，请重试", "Submission failed. Please try again.")

    fun runWidgetSubmit(value: String, labelSummary: String) {
        if (isSubmitting) return
        val asyncFn = onRespondWidgetAsync
        if (asyncFn == null) {
            haptics.confirm()
            localSubmittedSummary = labelSummary
            onRespondWidget(value)
            return
        }
        isSubmitting = true
        submitError = null
        pendingRetry = { runWidgetSubmit(value, labelSummary) }
        scope.launch {
            val res = asyncFn(value)
            isSubmitting = false
            res.onSuccess {
                haptics.confirm()
                submitError = null
                pendingRetry = null
                localSubmittedSummary = labelSummary
            }.onFailure { err ->
                haptics.reject()
                submitError = err.message?.takeIf { it.isNotBlank() } ?: genericSubmitFailMsg
            }
        }
    }

    fun runFormSubmit(payload: JsonObject, summary: String) {
        if (isSubmitting) return
        val asyncFn = onSubmitFormAsync
        if (asyncFn == null) {
            haptics.confirm()
            localSubmittedSummary = summary
            onSubmitForm(payload)
            return
        }
        isSubmitting = true
        submitError = null
        pendingRetry = { runFormSubmit(payload, summary) }
        scope.launch {
            val res = asyncFn(payload)
            isSubmitting = false
            res.onSuccess {
                haptics.confirm()
                submitError = null
                pendingRetry = null
                localSubmittedSummary = summary
            }.onFailure { err ->
                haptics.reject()
                submitError = err.message?.takeIf { it.isNotBlank() } ?: genericSubmitFailMsg
            }
        }
    }

    fun runDismiss(dismissLabel: String) {
        if (isSubmitting) return
        val asyncFn = onDismissAsync
        if (asyncFn == null) {
            haptics.tick()
            localDismissed = true
            localSubmittedSummary = dismissLabel
            onDismiss()
            return
        }
        isSubmitting = true
        submitError = null
        pendingRetry = { runDismiss(dismissLabel) }
        scope.launch {
            val res = asyncFn()
            isSubmitting = false
            res.onSuccess {
                haptics.tick()
                submitError = null
                pendingRetry = null
                localDismissed = true
                localSubmittedSummary = dismissLabel
            }.onFailure { err ->
                haptics.reject()
                submitError = err.message?.takeIf { it.isNotBlank() } ?: genericSubmitFailMsg
            }
        }
    }

    Surface(
        shape = SquircleShape(20.dp),
        color = colors.bgCard,
        border = BorderStroke(RokBotSize.border, colors.borderSubtle),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = modifier
            .fillMaxWidth(0.88f)
            .widthIn(max = 330.dp)
            .then(
                if (!colors.isDark) {
                    Modifier.rokBotSoftShadow(shapeRadiusDp = 20.dp, blurRadius = 20.dp, offsetY = 4.dp, alpha = 0.045f)
                } else {
                    Modifier
                }
            )
            .animateContentSize(animationSpec = tween(260, easing = FastOutSlowInEasing))
    ) {
        AnimatedContent(targetState = isLocked, label = "form_lock_state") { locked ->
            if (locked) {
                LockedSubmittedReceipt(
                    item = item,
                    effectiveOptions = effectiveOptions,
                    rawAnswer = rawSummary,
                    formattedSummary = receiptSummary,
                    isDismissed = item.dismissed || localDismissed,
                    stepSelections = stepSelections,
                    accentColor = accentColor,
                    onAccentColor = onAccentColor
                )
            } else {
                Column {
                    if (item.formType == "widget" || (item.fields.isEmpty() && (effectiveOptions.isNotEmpty() || item.steps.isNotEmpty()))) {
                        val widgetDismissLabel = tr("已跳过", "Skipped")
                        WidgetFormBody(
                            item = item,
                            effectiveOptions = effectiveOptions,
                            stepSelections = stepSelections,
                            isSubmitting = isSubmitting,
                            accentColor = accentColor,
                            onAccentColor = onAccentColor,
                            onSubmit = { value, summary -> runWidgetSubmit(value, summary) },
                            onDismiss = { runDismiss(widgetDismissLabel) }
                        )
                    } else {
                        val formDismissLabel = tr("已跳过", "Skipped")
                        StructuredFormBody(
                            item = item,
                            isSubmitting = isSubmitting,
                            accentColor = accentColor,
                            onAccentColor = onAccentColor,
                            onSubmit = { obj, summary -> runFormSubmit(obj, summary) },
                            onDismiss = { runDismiss(formDismissLabel) }
                        )
                    }

                    // Inline "Try again" error recovery banner
                    AnimatedVisibility(visible = !submitError.isNullOrBlank()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 16.dp, end = 16.dp, bottom = 14.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.danger.copy(alpha = 0.10f))
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ErrorOutline,
                                contentDescription = null,
                                tint = colors.danger,
                                modifier = Modifier.size(16.dp)
                            )
                            Text(
                                text = submitError.orEmpty(),
                                color = colors.danger,
                                fontSize = 12.5.sp,
                                modifier = Modifier.weight(1f)
                            )
                            if (pendingRetry != null) {
                                Surface(
                                    onClick = { pendingRetry?.invoke() },
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = colors.danger
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Refresh,
                                            contentDescription = null,
                                            tint = Color.White,
                                            modifier = Modifier.size(13.dp)
                                        )
                                        Text(
                                            text = tr("重试", "Try again"),
                                            color = Color.White,
                                            fontSize = 12.sp,
                                            fontWeight = FontWeight.SemiBold
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun LockedSubmittedReceipt(
    item: NormalizedChatItem.FormCard,
    effectiveOptions: List<FormOptionSpec>,
    rawAnswer: String?,
    formattedSummary: String,
    isDismissed: Boolean,
    stepSelections: Map<Int, List<String>>,
    accentColor: Color,
    onAccentColor: Color
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    var answersExpanded by remember(item.entryId) { mutableStateOf(true) }
    val settledSteps = remember(item, rawAnswer, stepSelections.size) {
        buildSettledStepReceipts(item, rawAnswer, stepSelections)
    }
    var settledStepIdx by remember(item.entryId) { mutableIntStateOf(0) }
    val matchedChoices = remember(rawAnswer, effectiveOptions, isDismissed) {
        if (isDismissed) emptyList() else resolveReceiptChoices(rawAnswer, effectiveOptions)
    }
    val hasExpandableAnswers = !isDismissed && (settledSteps.size >= 2 || matchedChoices.isNotEmpty() || formattedSummary.isNotBlank())
    val headerInteraction = remember { MutableInteractionSource() }
    val headerPressed by headerInteraction.collectIsPressedAsState()
    val chevronDeg by animateFloatAsState(
        targetValue = if (answersExpanded) 180f else 0f,
        animationSpec = tween(200),
        label = "settled_form_chevron"
    )

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .alpha(if (headerPressed) 0.70f else 1f)
                .then(
                    if (hasExpandableAnswers) {
                        Modifier.clickable(
                            interactionSource = headerInteraction,
                            indication = LocalIndication.current
                        ) {
                            haptics.tick()
                            answersExpanded = !answersExpanded
                        }
                    } else Modifier
                ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Icon(
                imageVector = Icons.Rounded.CheckCircle,
                contentDescription = null,
                tint = if (isDismissed) colors.textMuted else colors.success,
                modifier = Modifier.size(18.dp)
            )
            Text(
                text = item.title?.takeIf { it.isNotBlank() }
                    ?: item.prompt.ifBlank { tr("表单反馈", "Form response") },
                color = colors.textPrimary,
                fontSize = 14.5.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Surface(
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = (if (isDismissed) colors.textMuted else colors.success).copy(alpha = 0.14f)
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Lock,
                        contentDescription = null,
                        tint = if (isDismissed) colors.textMuted else colors.success,
                        modifier = Modifier.size(11.dp)
                    )
                    Text(
                        text = if (isDismissed) tr("已跳过", "Skipped") else tr("已提交", "Submitted"),
                        color = if (isDismissed) colors.textMuted else colors.success,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            }
            if (hasExpandableAnswers) {
                Icon(
                    imageVector = Icons.Rounded.ExpandMore,
                    contentDescription = null,
                    tint = colors.textMuted,
                    modifier = Modifier
                        .size(18.dp)
                        .graphicsLayer { rotationZ = chevronDeg }
                )
            }
        }

        if (answersExpanded && !isDismissed && settledSteps.size >= 2) {
            val safeIdx = settledStepIdx.coerceIn(0, settledSteps.lastIndex)
            val curStep = settledSteps[safeIdx]
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = colors.bgSurface2,
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(
                    modifier = Modifier.padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text(
                            text = curStep.prompt,
                            color = colors.textPrimary,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f)
                        )
                        Spacer(Modifier.width(8.dp))
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Surface(
                                onClick = {
                                    if (safeIdx > 0) {
                                        haptics.tick()
                                        settledStepIdx = safeIdx - 1
                                    }
                                },
                                enabled = safeIdx > 0,
                                shape = CircleShape,
                                color = colors.bgCard,
                                modifier = Modifier.size(24.dp)
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(
                                        imageVector = Icons.Rounded.ChevronLeft,
                                        contentDescription = tr("上一步", "Previous step"),
                                        tint = if (safeIdx > 0) colors.textPrimary else colors.textMuted,
                                        modifier = Modifier.size(16.dp)
                                    )
                                }
                            }
                            Text(
                                text = "${safeIdx + 1}/${settledSteps.size}",
                                color = colors.textMuted,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                style = androidx.compose.ui.text.TextStyle(fontFeatureSettings = "tnum")
                            )
                            Surface(
                                onClick = {
                                    if (safeIdx < settledSteps.lastIndex) {
                                        haptics.tick()
                                        settledStepIdx = safeIdx + 1
                                    }
                                },
                                enabled = safeIdx < settledSteps.lastIndex,
                                shape = CircleShape,
                                color = colors.bgCard,
                                modifier = Modifier.size(24.dp)
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(
                                        imageVector = Icons.Rounded.ChevronRight,
                                        contentDescription = tr("下一步", "Next step"),
                                        tint = if (safeIdx < settledSteps.lastIndex) colors.textPrimary else colors.textMuted,
                                        modifier = Modifier.size(16.dp)
                                    )
                                }
                            }
                        }
                    }

                    curStep.choices.forEach { entry ->
                        SettledChoiceRow(entry = entry, accentColor = accentColor, onAccentColor = onAccentColor)
                    }
                }
            }
        } else if (answersExpanded && !isDismissed && matchedChoices.isNotEmpty() && matchedChoices.any { it.badge != null }) {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = colors.bgSurface2,
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    matchedChoices.forEach { entry ->
                        SettledChoiceRow(entry = entry, accentColor = accentColor, onAccentColor = onAccentColor)
                    }
                }
            }
        } else if (answersExpanded && formattedSummary.isNotBlank() && !isDismissed) {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = colors.bgSurface2,
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(
                    text = formattedSummary,
                    color = colors.textSecondary,
                    fontSize = 13.sp,
                    lineHeight = 18.sp,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)
                )
            }
        }
    }
}

@Composable
private fun SettledChoiceRow(
    entry: SettledChoiceEntry,
    accentColor: Color,
    onAccentColor: Color
) {
    val colors = RokBotPalette
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        if (entry.badge != null) {
            Box(
                modifier = Modifier
                    .size(22.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .background(accentColor),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = entry.badge,
                    color = onAccentColor,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.Bold
                )
            }
        }
        Text(
            text = entry.label,
            color = colors.textPrimary,
            fontSize = 13.5.sp,
            fontWeight = FontWeight.Medium,
            modifier = Modifier.weight(1f, fill = false)
        )
    }
}

@Composable
private fun WidgetFormBody(
    item: NormalizedChatItem.FormCard,
    effectiveOptions: List<FormOptionSpec>,
    stepSelections: MutableMap<Int, List<String>>,
    isSubmitting: Boolean,
    accentColor: Color,
    onAccentColor: Color,
    onSubmit: (value: String, summary: String) -> Unit,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val focusManager = LocalFocusManager.current
    var stepIndex by remember(item.entryId) { mutableIntStateOf(0) }
    val stepCustomInputs = remember(item.entryId) { mutableStateMapOf<Int, String>() }
    var validationError by remember(item.entryId) { mutableStateOf<String?>(null) }

    val steps: List<FormStepSpec> = remember(item, effectiveOptions) {
        if (item.steps.isNotEmpty()) {
            item.steps
        } else {
            listOf(
                FormStepSpec(
                    prompt = item.prompt,
                    options = effectiveOptions,
                    multiSelect = item.multiSelect,
                    allowCustom = item.allowCustom || effectiveOptions.isEmpty(),
                    helpText = item.helpText
                )
            )
        }
    }
    val isMultiStep = steps.size >= 2
    val activeIdx = stepIndex.coerceIn(0, steps.lastIndex)
    val currentStep = steps[activeIdx]
    val selectedValues = stepSelections[activeIdx].orEmpty()
    val customText = stepCustomInputs[activeIdx].orEmpty()
    val isLastStep = !isMultiStep || activeIdx >= steps.lastIndex
    val emptyResponseErr = tr("请选择或输入内容后再提交", "Please select or enter a response")

    fun commitStep(answers: List<String>) {
        val cleaned = answers.map { it.trim() }.filter { it.isNotEmpty() }
        if (cleaned.isEmpty()) return
        stepSelections[activeIdx] = cleaned
        if (!isMultiStep) {
            onSubmit(cleaned.joinToString("\n"), cleaned.joinToString("\n"))
            return
        }
        if (activeIdx < steps.lastIndex) {
            stepIndex = activeIdx + 1
            return
        }
        val merged = steps.mapIndexed { idx, st ->
            val promptLine = st.prompt.replace(Regex("\\s+"), " ").trim()
            val ans = (stepSelections[idx] ?: emptyList()).joinToString("\n")
            "$promptLine\n$ans"
        }.joinToString("\n\n")
        onSubmit(merged, merged)
    }

    fun submitCurrentStep() {
        val parts = validateWidgetStepAnswers(
            multiSelect = currentStep.multiSelect,
            selectedValues = selectedValues,
            customText = customText
        )
        if (parts.isEmpty()) {
            haptics.reject()
            validationError = emptyResponseErr
        } else {
            validationError = null
            commitStep(parts)
        }
    }

    Column(
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        val hasSeparateTitle = !item.title.isNullOrBlank()
        val headingPrompt = currentStep.prompt.ifBlank { item.prompt }
        val headerTitle = if (hasSeparateTitle) item.title.orEmpty() else headingPrompt
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                if (headerTitle.isNotBlank()) {
                    Text(
                        text = headerTitle,
                        color = colors.textPrimary,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                        lineHeight = 23.sp
                    )
                }
                if (hasSeparateTitle && headingPrompt.isNotBlank() && headingPrompt != item.title) {
                    Text(
                        text = headingPrompt,
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Medium,
                        lineHeight = 21.sp
                    )
                }
            }
            if (isMultiStep) {
                Box(modifier = Modifier.padding(top = 4.dp)) {
                    FormStepDots(
                        totalSteps = steps.size,
                        activeIndex = activeIdx,
                        accentColor = accentColor
                    )
                }
            }
            Box(
                modifier = Modifier
                    .size(28.dp)
                    .clip(CircleShape)
                    .clickable(enabled = !isSubmitting, onClick = onDismiss),
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    imageVector = Icons.Rounded.Close,
                    contentDescription = tr("跳过", "Skip"),
                    tint = colors.textMuted,
                    modifier = Modifier.size(18.dp)
                )
            }
        }

        val effectiveHelp = currentStep.helpText ?: item.helpText
        if (!effectiveHelp.isNullOrBlank()) {
            Text(
                text = effectiveHelp,
                color = colors.textSecondary,
                fontSize = 13.sp,
                lineHeight = 18.sp
            )
        }

        if (currentStep.options.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                currentStep.options.forEachIndexed { idx, opt ->
                    val badgeChar = ('A' + (idx % 26)).toString()
                    val isSelected = opt.value in selectedValues
                    ChoiceOptionCard(
                        badge = badgeChar,
                        label = opt.label,
                        description = opt.description,
                        selected = isSelected,
                        accentColor = accentColor,
                        onAccentColor = onAccentColor,
                        showCheckWhenSelected = currentStep.multiSelect,
                        enabled = !isSubmitting,
                        onClick = {
                            haptics.tick()
                            validationError = null
                            if (currentStep.multiSelect) {
                                val next = if (isSelected) selectedValues - opt.value else selectedValues + opt.value
                                stepSelections[activeIdx] = next
                            } else {
                                commitStep(listOf(opt.value))
                            }
                        }
                    )
                }
            }
        }

        // Only render custom input when allowCustom == true (or when no options exist)
        if (currentStep.allowCustom || currentStep.options.isEmpty()) {
            val useSingleLine = currentStep.options.isNotEmpty()
            OutlinedTextField(
                value = customText,
                onValueChange = {
                    stepCustomInputs[activeIdx] = it
                    validationError = null
                },
                enabled = !isSubmitting,
                placeholder = { Text(tr("输入回答…", "Type your reply…")) },
                singleLine = useSingleLine,
                minLines = if (currentStep.options.isEmpty()) 2 else 1,
                maxLines = if (useSingleLine) 1 else 4,
                isError = !validationError.isNullOrBlank(),
                keyboardOptions = KeyboardOptions(
                    imeAction = if (isLastStep) ImeAction.Done else ImeAction.Next
                ),
                keyboardActions = KeyboardActions(
                    onNext = { submitCurrentStep() },
                    onDone = {
                        focusManager.clearFocus()
                        submitCurrentStep()
                    }
                ),
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth()
            )
        }

        if (!validationError.isNullOrBlank()) {
            Text(
                text = validationError.orEmpty(),
                color = colors.danger,
                fontSize = 12.sp
            )
        }

        val effectivePrivacy = item.privacyNote?.takeIf { it.isNotBlank() }
        if (!effectivePrivacy.isNullOrBlank()) {
            FormPrivacyNoteRow(note = effectivePrivacy)
        }

        val showBackBtn = isMultiStep && activeIdx > 0
        val showSubmitBtn = currentStep.multiSelect || currentStep.allowCustom || currentStep.options.isEmpty()
        if (showBackBtn || showSubmitBtn) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = if (showBackBtn) Arrangement.SpaceBetween else Arrangement.End,
                verticalAlignment = Alignment.CenterVertically
            ) {
                if (showBackBtn) {
                    TextButton(
                        enabled = !isSubmitting,
                        onClick = {
                            haptics.tick()
                            stepIndex = (activeIdx - 1).coerceAtLeast(0)
                        }
                    ) {
                        Text(tr("上一步", "Back"), color = colors.textSecondary)
                    }
                }

                if (showSubmitBtn) {
                    Button(
                        enabled = !isSubmitting,
                        onClick = { submitCurrentStep() },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(containerColor = accentColor, contentColor = onAccentColor)
                    ) {
                        if (isSubmitting) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = onAccentColor
                            )
                        } else {
                            Text(
                                text = if (isMultiStep && activeIdx < steps.lastIndex) tr("下一步", "Next") else tr("提交", "Submit"),
                                color = onAccentColor
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun StructuredFormBody(
    item: NormalizedChatItem.FormCard,
    isSubmitting: Boolean,
    accentColor: Color,
    onAccentColor: Color,
    onSubmit: (JsonObject, String) -> Unit,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val focusManager = LocalFocusManager.current
    val textValues = remember(item.entryId) { mutableStateMapOf<String, String>() }
    val multiValues = remember(item.entryId) { mutableStateMapOf<String, Set<String>>() }
    val boolValues = remember(item.entryId) { mutableStateMapOf<String, Boolean>() }
    val sliderValues = remember(item.entryId) { mutableStateMapOf<String, Float>() }
    val otherTextValues = remember(item.entryId) { mutableStateMapOf<String, String>() }
    val otherSelectedFlags = remember(item.entryId) { mutableStateMapOf<String, Boolean>() }
    val fieldErrors = remember(item.entryId) { mutableStateMapOf<String, String>() }
    var validationError by remember(item.entryId) { mutableStateOf<String?>(null) }
    val requiredSummaryErr = tr("请检查并填写带 * 的必填项", "Please complete all required fields")

    fun submitStructuredForm() {
        val errors = validateStructuredForm(
            fields = item.fields,
            textValues = textValues,
            multiValues = multiValues,
            boolValues = boolValues,
            sliderValues = sliderValues,
            otherSelectedFlags = otherSelectedFlags,
            otherTextValues = otherTextValues
        )
        fieldErrors.clear()
        fieldErrors.putAll(errors)
        if (errors.isEmpty()) {
            validationError = null
            val payload = buildStructuredFormPayload(
                fields = item.fields,
                textValues = textValues,
                multiValues = multiValues,
                boolValues = boolValues,
                sliderValues = sliderValues,
                otherSelectedFlags = otherSelectedFlags,
                otherTextValues = otherTextValues
            )
            onSubmit(payload, formatSubmittedSummary(payload.toString()))
        } else {
            validationError = requiredSummaryErr
            haptics.reject()
        }
    }

    val lastSingleLineFieldIndex = remember(item.fields) {
        item.fields.indexOfLast { field ->
            val t = field.type.lowercase().trim()
            t !in setOf("boolean", "bool", "switch", "toggle", "slider", "range", "textarea", "multiline", "longtext")
        }
    }

    Column(
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        val hasSeparateTitle = !item.title.isNullOrBlank()
        val headerTitle = if (hasSeparateTitle) item.title.orEmpty() else item.prompt
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                if (headerTitle.isNotBlank()) {
                    Text(
                        text = headerTitle,
                        color = colors.textPrimary,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                        lineHeight = 23.sp
                    )
                }
                if (hasSeparateTitle && item.prompt.isNotBlank() && item.prompt != item.title) {
                    Text(
                        text = item.prompt,
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Medium,
                        lineHeight = 21.sp
                    )
                }
            }
            Box(
                modifier = Modifier
                    .size(28.dp)
                    .clip(CircleShape)
                    .clickable(enabled = !isSubmitting, onClick = onDismiss),
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    imageVector = Icons.Rounded.Close,
                    contentDescription = tr("跳过", "Skip"),
                    tint = colors.textMuted,
                    modifier = Modifier.size(18.dp)
                )
            }
        }
        if (!item.helpText.isNullOrBlank()) {
            Text(
                text = item.helpText,
                color = colors.textSecondary,
                fontSize = 13.sp,
                lineHeight = 18.sp
            )
        }

        item.fields.forEachIndexed { fieldIndex, field ->
            val fType = field.type.lowercase().trim()
            val error = fieldErrors[field.id]
            val fieldImeAction = if (fieldIndex >= lastSingleLineFieldIndex) ImeAction.Done else ImeAction.Next
            val fieldKeyboardActions = KeyboardActions(
                onNext = { focusManager.moveFocus(FocusDirection.Down) },
                onDone = {
                    focusManager.clearFocus()
                    submitStructuredForm()
                }
            )
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                val labelText = if (field.required) "${field.label} *" else field.label
                when {
                    fType in setOf("boolean", "bool", "switch", "toggle") -> {
                        val defaultBool = field.defaultValue?.equals("true", true) == true
                        val checked = boolValues[field.id] ?: defaultBool
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = colors.bgSurface2.copy(alpha = 0.55f),
                            border = BorderStroke(RokBotSize.border, colors.borderSubtle),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Text(
                                    text = labelText,
                                    color = colors.textPrimary,
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.Medium,
                                    modifier = Modifier.weight(1f).padding(end = 10.dp)
                                )
                                RokBotSwitch(
                                    checked = checked,
                                    enabled = !isSubmitting,
                                    onCheckedChange = { next ->
                                        boolValues[field.id] = next
                                        fieldErrors.remove(field.id)
                                        validationError = null
                                    }
                                )
                            }
                        }
                    }

                    fType in setOf("multi-select", "multiselect", "multi_select", "multi", "checkbox", "checkboxes") -> {
                        Text(labelText, color = colors.textSecondary, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                        val selectedSet = multiValues[field.id].orEmpty()
                        val useOther = otherSelectedFlags[field.id] == true
                        val hasExplicitOther = field.options.any(::isOtherOption)
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            field.options.forEachIndexed { idx, opt ->
                                val isOther = isOtherOption(opt)
                                val checked = if (isOther) useOther else (opt in selectedSet)
                                ChoiceOptionCard(
                                    badge = ('A' + (idx % 26)).toString(),
                                    label = opt,
                                    selected = checked,
                                    accentColor = accentColor,
                                    onAccentColor = onAccentColor,
                                    showCheckWhenSelected = true,
                                    enabled = !isSubmitting,
                                    onClick = {
                                        haptics.tick()
                                        fieldErrors.remove(field.id)
                                        validationError = null
                                        if (isOther) {
                                            otherSelectedFlags[field.id] = !useOther
                                        } else {
                                            multiValues[field.id] = if (opt in selectedSet) selectedSet - opt else selectedSet + opt
                                        }
                                    }
                                )
                            }
                            if (!hasExplicitOther && item.allowCustom) {
                                ChoiceOptionCard(
                                    badge = ('A' + (field.options.size % 26)).toString(),
                                    label = tr("其他", "Other"),
                                    selected = useOther,
                                    accentColor = accentColor,
                                    onAccentColor = onAccentColor,
                                    showCheckWhenSelected = true,
                                    enabled = !isSubmitting,
                                    onClick = {
                                        haptics.tick()
                                        fieldErrors.remove(field.id)
                                        validationError = null
                                        otherSelectedFlags[field.id] = !useOther
                                    }
                                )
                            }
                        }
                        AnimatedVisibility(visible = useOther) {
                            OutlinedTextField(
                                value = otherTextValues[field.id].orEmpty(),
                                onValueChange = {
                                    otherTextValues[field.id] = it
                                    fieldErrors.remove(field.id)
                                    validationError = null
                                },
                                enabled = !isSubmitting,
                                placeholder = { Text(tr("请输入其他选项…", "Specify other…")) },
                                singleLine = true,
                                keyboardOptions = KeyboardOptions(imeAction = fieldImeAction),
                                keyboardActions = fieldKeyboardActions,
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }

                    fType in setOf("choice", "select", "radio", "single", "single-select") || field.options.isNotEmpty() -> {
                        Text(labelText, color = colors.textSecondary, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                        val selected = textValues[field.id]
                        val useOther = otherSelectedFlags[field.id] == true
                        val hasExplicitOther = field.options.any(::isOtherOption)
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            field.options.forEachIndexed { idx, opt ->
                                val isOther = isOtherOption(opt)
                                val isSelected = if (isOther) useOther else (!useOther && selected == opt)
                                ChoiceOptionCard(
                                    badge = ('A' + (idx % 26)).toString(),
                                    label = opt,
                                    selected = isSelected,
                                    accentColor = accentColor,
                                    onAccentColor = onAccentColor,
                                    enabled = !isSubmitting,
                                    onClick = {
                                        haptics.tick()
                                        fieldErrors.remove(field.id)
                                        validationError = null
                                        if (isOther) {
                                            otherSelectedFlags[field.id] = true
                                            textValues.remove(field.id)
                                        } else {
                                            otherSelectedFlags[field.id] = false
                                            textValues[field.id] = opt
                                        }
                                    }
                                )
                            }
                            if (!hasExplicitOther && item.allowCustom) {
                                ChoiceOptionCard(
                                    badge = ('A' + (field.options.size % 26)).toString(),
                                    label = tr("其他", "Other"),
                                    selected = useOther,
                                    accentColor = accentColor,
                                    onAccentColor = onAccentColor,
                                    enabled = !isSubmitting,
                                    onClick = {
                                        haptics.tick()
                                        fieldErrors.remove(field.id)
                                        otherSelectedFlags[field.id] = !useOther
                                        if (otherSelectedFlags[field.id] == true) {
                                            textValues.remove(field.id)
                                        }
                                    }
                                )
                            }
                        }
                        AnimatedVisibility(visible = useOther) {
                            OutlinedTextField(
                                value = otherTextValues[field.id].orEmpty(),
                                onValueChange = {
                                    otherTextValues[field.id] = it
                                    fieldErrors.remove(field.id)
                                    validationError = null
                                },
                                enabled = !isSubmitting,
                                placeholder = { Text(tr("请输入其他选项…", "Specify other…")) },
                                singleLine = true,
                                keyboardOptions = KeyboardOptions(imeAction = fieldImeAction),
                                keyboardActions = fieldKeyboardActions,
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }

                    fType in setOf("slider", "range") -> {
                        val minVal = field.minValue ?: field.options.getOrNull(0)?.toFloatOrNull() ?: 0f
                        val maxVal = (field.maxValue ?: field.options.getOrNull(1)?.toFloatOrNull())?.takeIf { it > minVal } ?: 100f
                        val current = sliderValues[field.id] ?: ((minVal + maxVal) / 2f).roundToInt().toFloat()
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Text(labelText, color = colors.textSecondary, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = accentColor.copy(alpha = 0.14f)
                            ) {
                                Text(
                                    text = current.roundToInt().toString(),
                                    color = accentColor,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    fontFamily = FontFamily.Monospace,
                                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp)
                                )
                            }
                        }
                        Slider(
                            value = current.coerceIn(minVal, maxVal),
                            enabled = !isSubmitting,
                            onValueChange = { next ->
                                sliderValues[field.id] = next.roundToInt().toFloat()
                                fieldErrors.remove(field.id)
                                validationError = null
                            },
                            valueRange = minVal..maxVal,
                            colors = SliderDefaults.colors(
                                thumbColor = accentColor,
                                activeTrackColor = accentColor
                            )
                        )
                    }

                    fType in setOf("number", "int", "float", "numeric") -> {
                        val rawNum = textValues[field.id].orEmpty()
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            OutlinedTextField(
                                value = rawNum,
                                onValueChange = {
                                    textValues[field.id] = it
                                    fieldErrors.remove(field.id)
                                    validationError = null
                                },
                                enabled = !isSubmitting,
                                label = { Text(labelText) },
                                placeholder = field.placeholder?.let { p -> { Text(p) } },
                                singleLine = true,
                                keyboardOptions = KeyboardOptions(
                                    keyboardType = KeyboardType.Number,
                                    imeAction = fieldImeAction
                                ),
                                keyboardActions = fieldKeyboardActions,
                                isError = error != null,
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.weight(1f)
                            )
                            Surface(
                                onClick = {
                                    haptics.tick()
                                    val cur = rawNum.toIntOrNull() ?: 0
                                    textValues[field.id] = (cur - 1).toString()
                                    fieldErrors.remove(field.id)
                                    validationError = null
                                },
                                enabled = !isSubmitting,
                                shape = RoundedCornerShape(10.dp),
                                color = colors.bgSurface2,
                                border = BorderStroke(RokBotSize.border, colors.border),
                                modifier = Modifier.size(40.dp)
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(Icons.Rounded.Remove, contentDescription = null, tint = colors.textPrimary, modifier = Modifier.size(18.dp))
                                }
                            }
                            Surface(
                                onClick = {
                                    haptics.tick()
                                    val cur = rawNum.toIntOrNull() ?: 0
                                    textValues[field.id] = (cur + 1).toString()
                                    fieldErrors.remove(field.id)
                                    validationError = null
                                },
                                enabled = !isSubmitting,
                                shape = RoundedCornerShape(10.dp),
                                color = colors.bgSurface2,
                                border = BorderStroke(RokBotSize.border, colors.border),
                                modifier = Modifier.size(40.dp)
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(Icons.Rounded.Add, contentDescription = null, tint = colors.textPrimary, modifier = Modifier.size(18.dp))
                                }
                            }
                        }
                    }

                    fType in setOf("textarea", "multiline", "longtext") -> {
                        OutlinedTextField(
                            value = textValues[field.id].orEmpty(),
                            onValueChange = {
                                textValues[field.id] = it
                                fieldErrors.remove(field.id)
                                validationError = null
                            },
                            enabled = !isSubmitting,
                            label = { Text(labelText) },
                            placeholder = field.placeholder?.let { p -> { Text(p) } },
                            minLines = 3,
                            maxLines = 6,
                            isError = error != null,
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth()
                        )
                    }

                    else -> {
                        OutlinedTextField(
                            value = textValues[field.id].orEmpty(),
                            onValueChange = {
                                textValues[field.id] = it
                                fieldErrors.remove(field.id)
                                validationError = null
                            },
                            enabled = !isSubmitting,
                            label = { Text(labelText) },
                            placeholder = field.placeholder?.let { p -> { Text(p) } },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(imeAction = fieldImeAction),
                            keyboardActions = fieldKeyboardActions,
                            isError = error != null,
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                }

                if (!error.isNullOrBlank()) {
                    Text(
                        text = error,
                        color = colors.danger,
                        fontSize = 11.5.sp
                    )
                }
            }
        }

        if (!validationError.isNullOrBlank()) {
            Text(
                text = validationError.orEmpty(),
                color = colors.danger,
                fontSize = 12.sp
            )
        }

        val effectivePrivacy = item.privacyNote?.takeIf { it.isNotBlank() }
        if (!effectivePrivacy.isNullOrBlank()) {
            FormPrivacyNoteRow(note = effectivePrivacy)
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.End,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Button(
                enabled = !isSubmitting,
                onClick = { submitStructuredForm() },
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(containerColor = accentColor, contentColor = onAccentColor)
            ) {
                if (isSubmitting) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = onAccentColor
                    )
                } else {
                    Text(tr("提交", "Submit"), color = onAccentColor)
                }
            }
        }
    }
}

@Composable
private fun ChoiceOptionCard(
    badge: String,
    label: String,
    description: String? = null,
    selected: Boolean,
    accentColor: Color,
    onAccentColor: Color,
    showCheckWhenSelected: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val bg by animateColorAsState(
        targetValue = if (selected) accentColor.copy(alpha = 0.10f) else Color.Transparent,
        animationSpec = RokBotMotion.dampedColorSpring,
        label = "choice_card_bg"
    )
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(bg)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 4.dp, vertical = 7.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Surface(
            shape = CircleShape,
            color = if (selected) accentColor else colors.bgSurface2.copy(alpha = 0.72f),
            border = BorderStroke(0.8.dp, if (selected) accentColor else colors.borderSubtle),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier
                .padding(top = 1.dp)
                .size(26.dp)
        ) {
            Box(contentAlignment = Alignment.Center) {
                if (selected && showCheckWhenSelected) {
                    Icon(
                        imageVector = Icons.Rounded.Check,
                        contentDescription = null,
                        tint = onAccentColor,
                        modifier = Modifier.size(14.dp)
                    )
                } else {
                    Text(
                        text = badge,
                        color = if (selected) onAccentColor else colors.textMuted,
                        fontSize = 12.5.sp,
                        lineHeight = 13.sp,
                        fontWeight = FontWeight.Medium,
                        style = TextStyle(platformStyle = PlatformTextStyle(includeFontPadding = false))
                    )
                }
            }
        }
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = label,
                color = colors.textPrimary,
                fontSize = 15.5.sp,
                lineHeight = 22.sp,
                fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal
            )
            if (!description.isNullOrBlank()) {
                Text(
                    text = description,
                    color = colors.textSecondary,
                    fontSize = 12.5.sp,
                    lineHeight = 17.sp
                )
            }
        }
    }
}

internal fun validateWidgetStepAnswers(
    multiSelect: Boolean,
    selectedValues: List<String>,
    customText: String
): List<String> = buildList {
    if (multiSelect) {
        addAll(selectedValues.map { it.trim() }.filter { it.isNotEmpty() })
    }
    val trimmedCustom = customText.trim()
    if (trimmedCustom.isNotEmpty()) add(trimmedCustom)
}

internal fun validateStructuredForm(
    fields: List<FormFieldSpec>,
    textValues: Map<String, String>,
    multiValues: Map<String, Set<String>>,
    boolValues: Map<String, Boolean>,
    sliderValues: Map<String, Float>,
    otherSelectedFlags: Map<String, Boolean>,
    otherTextValues: Map<String, String>
): Map<String, String> {
    val errors = LinkedHashMap<String, String>()
    for (field in fields) {
        val fType = field.type.lowercase().trim()
        val useOther = otherSelectedFlags[field.id] == true
        val otherText = otherTextValues[field.id]?.trim().orEmpty()

        when {
            fType in setOf("boolean", "bool", "switch", "toggle") -> {
                Unit
            }
            fType in setOf("slider", "range") -> {
                val has = sliderValues.containsKey(field.id)
                if (field.required && !has && field.options.isEmpty()) {
                    Unit
                }
            }
            fType in setOf("multi-select", "multiselect", "multi_select", "multi", "checkbox", "checkboxes") -> {
                val chosen = multiValues[field.id].orEmpty()
                if (useOther && otherText.isEmpty()) {
                    errors[field.id] = "请填写「其他」的具体内容 / Please specify 'Other'"
                } else if (field.required && chosen.isEmpty() && !useOther) {
                    errors[field.id] = "请至少选择一项 / Please select at least one"
                }
            }
            fType in setOf("choice", "select", "radio", "single", "single-select") || field.options.isNotEmpty() -> {
                val chosen = textValues[field.id]?.trim().orEmpty()
                if (useOther && otherText.isEmpty()) {
                    errors[field.id] = "请填写「其他」的具体内容 / Please specify 'Other'"
                } else if (field.required && chosen.isEmpty() && !useOther) {
                    errors[field.id] = "请选择一项 / Please choose an option"
                }
            }
            fType in setOf("number", "int", "float", "numeric") -> {
                val raw = textValues[field.id]?.trim().orEmpty()
                if (field.required && raw.isEmpty()) {
                    errors[field.id] = "此项为必填 / Required"
                } else if (raw.isNotEmpty() && raw.toDoubleOrNull() == null) {
                    errors[field.id] = "请输入有效数字 / Enter a valid number"
                }
            }
            else -> {
                val raw = textValues[field.id]?.trim().orEmpty()
                if (field.required && raw.isEmpty()) {
                    errors[field.id] = "此项为必填 / Required"
                }
            }
        }
    }
    return errors
}

private fun buildStructuredFormPayload(
    fields: List<FormFieldSpec>,
    textValues: Map<String, String>,
    multiValues: Map<String, Set<String>>,
    boolValues: Map<String, Boolean>,
    sliderValues: Map<String, Float>,
    otherSelectedFlags: Map<String, Boolean>,
    otherTextValues: Map<String, String>
): JsonObject = buildJsonObject {
    for (field in fields) {
        val fType = field.type.lowercase().trim()
        val useOther = otherSelectedFlags[field.id] == true
        val otherText = otherTextValues[field.id]?.trim().orEmpty()
        when {
            fType in setOf("boolean", "bool", "switch", "toggle") -> {
                val defaultBool = field.defaultValue?.equals("true", true) == true
                put(field.id, boolValues[field.id] ?: defaultBool)
            }
            fType in setOf("slider", "range") -> {
                val minVal = field.minValue ?: field.options.getOrNull(0)?.toFloatOrNull() ?: 0f
                val maxVal = (field.maxValue ?: field.options.getOrNull(1)?.toFloatOrNull())?.takeIf { it > minVal } ?: 100f
                val v = (sliderValues[field.id] ?: ((minVal + maxVal) / 2f)).roundToInt()
                put(field.id, v)
            }
            fType in setOf("multi-select", "multiselect", "multi_select", "multi", "checkbox", "checkboxes") -> {
                val list = multiValues[field.id].orEmpty().toMutableList()
                if (useOther && otherText.isNotEmpty()) list.add(otherText)
                put(field.id, list.joinToString(", "))
            }
            fType in setOf("choice", "select", "radio", "single", "single-select") || field.options.isNotEmpty() -> {
                val v = if (useOther) otherText else textValues[field.id].orEmpty()
                put(field.id, v)
            }
            else -> {
                put(field.id, textValues[field.id].orEmpty())
            }
        }
    }
}

@Composable
private fun FormStepDots(
    totalSteps: Int,
    activeIndex: Int,
    accentColor: Color
) {
    val colors = RokBotPalette
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        for (i in 0 until totalSteps) {
            val active = i == activeIndex
            val done = i < activeIndex
            Box(
                modifier = Modifier
                    .width(if (active) 16.dp else 6.dp)
                    .height(6.dp)
                    .clip(CircleShape)
                    .background(
                        when {
                            active -> accentColor
                            done -> accentColor.copy(alpha = 0.45f)
                            else -> colors.textMuted.copy(alpha = 0.30f)
                        }
                    )
            )
        }
        Spacer(Modifier.width(4.dp))
        Text(
            text = "${activeIndex + 1}/$totalSteps",
            color = colors.textMuted,
            fontSize = 11.5.sp,
            fontWeight = FontWeight.SemiBold,
            style = androidx.compose.ui.text.TextStyle(fontFeatureSettings = "tnum")
        )
    }
}

@Composable
private fun FormPrivacyNoteRow(note: String) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Icon(
            imageVector = Icons.Rounded.VerifiedUser,
            contentDescription = null,
            tint = colors.textMuted,
            modifier = Modifier.size(14.dp)
        )
        Text(
            text = note,
            color = colors.textMuted,
            fontSize = 12.sp,
            lineHeight = 16.sp,
            modifier = Modifier.weight(1f)
        )
    }
}
