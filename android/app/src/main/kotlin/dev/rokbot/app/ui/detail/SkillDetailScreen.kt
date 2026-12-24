package dev.rokbot.app.ui.detail

import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.SkillDiffResponse
import dev.rokbot.app.data.model.SkillItem
import dev.rokbot.app.data.model.SkillReviewItem
import dev.rokbot.app.data.model.SkillRevision
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.InsetDivider
import dev.rokbot.app.ui.components.InsetGroup
import dev.rokbot.app.ui.components.SectionLabel
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.SquircleSheetShape
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

internal fun buildUnifiedLineDiff(fromText: String, toText: String): String {
    val a = if (fromText.isEmpty()) emptyList() else fromText.split('\n')
    val b = if (toText.isEmpty()) emptyList() else toText.split('\n')
    val max = maxOf(a.size, b.size)
    val lines = ArrayList<String>(max * 2)
    for (i in 0 until max) {
        val oldLine = a.getOrNull(i)
        val newLine = b.getOrNull(i)
        if (oldLine == newLine) {
            if (oldLine != null) lines.add(" $oldLine")
        } else {
            if (oldLine != null) lines.add("-$oldLine")
            if (newLine != null) lines.add("+$newLine")
        }
    }
    return lines.joinToString("\n")
}

@Composable
fun SkillChangeDiffView(
    diffUnified: String,
    fromVersion: Int,
    toVersion: Int,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val lines = remember(diffUnified) {
        if (diffUnified.isBlank()) emptyList() else diffUnified.split('\n')
    }
    Surface(
        shape = SquircleShape(RokBotRadius.card),
        color = colors.bgCodeBlock,
        border = BorderStroke(RokBotSize.border, colors.border),
        modifier = modifier.fillMaxWidth()
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.bgCodeHeader)
                    .padding(horizontal = 12.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Icon(Icons.Rounded.CompareArrows, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text(
                    text = "v$fromVersion → v$toVersion",
                    color = colors.textPrimary,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    fontFamily = FontFamily.Monospace
                )
            }
            if (lines.isEmpty()) {
                Text(
                    text = tr("无内容变更", "No changes"),
                    color = colors.textMuted,
                    fontSize = 12.sp,
                    modifier = Modifier.padding(12.dp)
                )
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(vertical = 6.dp)
                ) {
                    lines.forEach { rawLine ->
                        val isAdd = rawLine.startsWith("+")
                        val isDel = rawLine.startsWith("-")
                        val rowBg = when {
                            isAdd -> colors.success.copy(alpha = if (colors.isDark) 0.18f else 0.11f)
                            isDel -> colors.danger.copy(alpha = if (colors.isDark) 0.18f else 0.11f)
                            else -> Color.Transparent
                        }
                        val txtColor = when {
                            isAdd -> colors.success
                            isDel -> colors.danger
                            else -> colors.textSecondary
                        }
                        Text(
                            text = rawLine.ifEmpty { " " },
                            color = txtColor,
                            fontSize = 11.5.sp,
                            fontFamily = FontFamily.Monospace,
                            lineHeight = 16.sp,
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(rowBg)
                                .padding(horizontal = 10.dp, vertical = 1.dp)
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun SkillDetailScreen(
    agentId: String,
    initialSkill: SkillItem,
    repository: ChatRepository,
    onBack: () -> Unit,
    onSkillUpdated: () -> Unit = {}
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()

    var skill by remember(initialSkill.id) { mutableStateOf(initialSkill) }
    var name by remember(initialSkill.id) { mutableStateOf(initialSkill.name) }
    var description by remember(initialSkill.id) { mutableStateOf(initialSkill.description.orEmpty()) }
    var content by remember(initialSkill.id) { mutableStateOf(initialSkill.content) }
    var expectedVersion by remember(initialSkill.id) { mutableIntStateOf(initialSkill.version.coerceAtLeast(1)) }

    var revisions by remember(initialSkill.id) { mutableStateOf<List<SkillRevision>>(emptyList()) }
    var diff by remember(initialSkill.id) { mutableStateOf<SkillDiffResponse?>(null) }
    var loadingHistory by remember(initialSkill.id) { mutableStateOf(true) }
    var saving by remember { mutableStateOf(false) }
    var showConflictAlert by remember { mutableStateOf(false) }
    var conflictDetail by remember { mutableStateOf("") }
    var showReviewQueue by remember { mutableStateOf(false) }

    suspend fun reloadAll() {
        loadingHistory = true
        val revs = runCatching { repository.api.getSkillRevisions(skill.id) }.getOrDefault(emptyList())
        revisions = revs
        val latestVer = revs.maxOfOrNull { it.version }?.takeIf { it > 0 } ?: skill.version.coerceAtLeast(1)
        expectedVersion = latestVer
        diff = runCatching { repository.api.getSkillDiff(skill.id) }.getOrNull()
        loadingHistory = false
    }

    LaunchedEffect(skill.id) {
        reloadAll()
    }

    fun saveSkill(ignoreVersionConflict: Boolean = false) {
        if (saving) return
        saving = true
        scope.launch {
            runCatching {
                repository.api.updateSkillWithVersion(
                    skillId = skill.id,
                    name = name.trim(),
                    description = description.trim(),
                    content = content,
                    expectedVersion = if (ignoreVersionConflict) null else expectedVersion
                )
            }.onSuccess { obj ->
                haptics.confirm()
                val nextVer = obj["version"]?.toString()?.toIntOrNull() ?: (expectedVersion + 1)
                expectedVersion = nextVer
                skill = skill.copy(name = name.trim(), description = description.trim(), content = content, version = nextVer)
                onSkillUpdated()
                reloadAll()
                Toast.makeText(context, if (isZh) "已保存技能 v$nextVer" else "Saved skill v$nextVer", Toast.LENGTH_SHORT).show()
            }.onFailure { err ->
                haptics.reject()
                if (err is HostHttpException && err.statusCode == 409) {
                    conflictDetail = err.message
                    showConflictAlert = true
                } else {
                    Toast.makeText(context, err.message ?: (if (isZh) "保存失败" else "Save failed"), Toast.LENGTH_LONG).show()
                }
            }
            saving = false
        }
    }

    Scaffold(
        containerColor = if (colors.isDark) colors.bgPaper else colors.bgSidebar,
        topBar = {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .statusBarsPadding()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                CircleIconButton(
                    icon = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = tr("返回", "Back"),
                    onClick = onBack
                )
                Spacer(Modifier.width(10.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = skill.name,
                        color = colors.textPrimary,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = "v$expectedVersion · ${skill.authorType ?: "user"}",
                        color = colors.textMuted,
                        fontSize = 12.sp
                    )
                }
                TextButton(onClick = { showReviewQueue = true }) {
                    Text(tr("待审队列", "Reviews"), color = colors.blueAccent, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                }
                Button(
                    enabled = name.isNotBlank() && !saving,
                    onClick = { saveSkill(ignoreVersionConflict = false) },
                    shape = RoundedCornerShape(RokBotRadius.pill)
                ) {
                    Text(if (saving) tr("保存中…", "Saving…") else tr("保存", "Save"), fontSize = 13.sp)
                }
            }
        }
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            OutlinedTextField(
                value = name,
                onValueChange = { name = it },
                label = { Text(tr("技能名称", "Skill Name")) },
                singleLine = true,
                enabled = !saving,
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = description,
                onValueChange = { description = it },
                label = { Text(tr("描述", "Description")) },
                singleLine = true,
                enabled = !saving,
                modifier = Modifier.fillMaxWidth()
            )
            OutlinedTextField(
                value = content,
                onValueChange = { content = it },
                label = { Text(tr("技能指令内容", "Skill Content")) },
                minLines = 6,
                maxLines = 14,
                enabled = !saving,
                modifier = Modifier.fillMaxWidth()
            )

            SectionLabel(tr("最近变更对比", "Recent Change Diff"))
            if (loadingHistory) {
                CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp)
            } else if (diff != null) {
                val d = diff!!
                SkillChangeDiffView(
                    diffUnified = d.diffUnified,
                    fromVersion = d.fromVersion,
                    toVersion = d.toVersion
                )
            }

            SectionLabel(tr("版本历史 (${revisions.size})", "Version History (${revisions.size})"))
            if (revisions.isEmpty()) {
                Text(tr("暂无历史版本", "No revisions yet"), color = colors.textMuted, fontSize = 13.sp)
            } else {
                InsetGroup {
                    revisions.forEachIndexed { idx, rev ->
                        if (idx > 0) InsetDivider()
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable {
                                    scope.launch {
                                        val prevVer = (rev.version - 1).coerceAtLeast(0)
                                        diff = runCatching {
                                            repository.api.getSkillDiff(skill.id, fromVersion = prevVer, toVersion = rev.version)
                                        }.getOrNull()
                                    }
                                }
                                .padding(horizontal = 14.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = "v${rev.version.coerceAtLeast(1)} · ${rev.summary.ifBlank { rev.id }}",
                                    color = colors.textPrimary,
                                    fontSize = 13.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                if (rev.createdAtMs > 0L) {
                                    Text(
                                        text = SimpleDateFormat("MM/dd HH:mm", Locale.getDefault()).format(Date(rev.createdAtMs)),
                                        color = colors.textMuted,
                                        fontSize = 11.5.sp
                                    )
                                }
                            }
                            TextButton(onClick = {
                                scope.launch {
                                    val restored = runCatching { repository.api.restoreSkillRevision(skill.id, rev.id) }.getOrDefault(false)
                                    if (restored) {
                                        content = rev.content
                                        haptics.confirm()
                                        onSkillUpdated()
                                        reloadAll()
                                        Toast.makeText(context, if (isZh) "已恢复版本" else "Revision restored", Toast.LENGTH_SHORT).show()
                                    }
                                }
                            }) {
                                Text(tr("恢复", "Restore"), fontSize = 12.sp)
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(24.dp))
        }
    }

    if (showConflictAlert) {
        AlertDialog(
            onDismissRequest = { showConflictAlert = false },
            containerColor = colors.bgCard,
            title = { Text(tr("版本冲突 (409)", "Version Conflict (409)"), color = colors.textPrimary) },
            text = {
                Text(
                    text = tr(
                        "该技能已被其他会话或审查更新（$conflictDetail）。你可以重新加载最新版本，或强制覆盖。",
                        "This skill was updated elsewhere ($conflictDetail). Reload the latest version or force overwrite."
                    ),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showConflictAlert = false
                    scope.launch {
                        val latest = runCatching { repository.api.listAgentSkills(agentId).find { it.id == skill.id } }.getOrNull()
                        if (latest != null) {
                            skill = latest
                            name = latest.name
                            description = latest.description.orEmpty()
                            content = latest.content
                        }
                        reloadAll()
                    }
                }) { Text(tr("重新加载最新", "Reload Latest")) }
            },
            dismissButton = {
                TextButton(onClick = {
                    showConflictAlert = false
                    saveSkill(ignoreVersionConflict = true)
                }) { Text(tr("强制覆盖", "Force Overwrite"), color = colors.danger) }
            }
        )
    }

    if (showReviewQueue) {
        SkillReviewQueueSheet(
            agentId = agentId,
            repository = repository,
            onDismiss = { showReviewQueue = false },
            onResolved = {
                scope.launch {
                    onSkillUpdated()
                    reloadAll()
                }
            }
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SkillReviewQueueSheet(
    agentId: String,
    repository: ChatRepository,
    onDismiss: () -> Unit,
    onResolved: () -> Unit = {}
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    var reviews by remember { mutableStateOf<List<SkillReviewItem>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var busyId by remember { mutableStateOf<String?>(null) }

    suspend fun reload() {
        loading = true
        reviews = runCatching { repository.api.listSkillReviews(agentId = agentId) }.getOrDefault(emptyList())
        loading = false
    }

    LaunchedEffect(agentId) { reload() }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape(RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.85f)
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Text(
                text = tr("技能变更审查队列", "Skill Review Queue"),
                color = colors.textPrimary,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold
            )
            when {
                loading -> Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(strokeWidth = 2.dp)
                }
                reviews.isEmpty() -> Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) {
                    Text(tr("暂无待审查或历史提案", "No skill proposals in queue"), color = colors.textMuted, fontSize = 14.sp)
                }
                else -> {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        verticalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        items(reviews, key = { it.id }) { rev ->
                            val isPending = rev.status.equals("pending", ignoreCase = true)
                            val diffText = remember(rev.id, rev.previousContent, rev.proposedContent) {
                                buildUnifiedLineDiff(rev.previousContent, rev.proposedContent)
                            }
                            Surface(
                                shape = SquircleShape(RokBotRadius.card),
                                color = colors.bgCard,
                                border = BorderStroke(RokBotSize.border, colors.border)
                            ) {
                                Column(
                                    modifier = Modifier.padding(12.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(rev.skillName, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                                            if (rev.reason.isNotBlank()) {
                                                Text(rev.reason, color = colors.textSecondary, fontSize = 12.sp)
                                            }
                                        }
                                        Surface(
                                            shape = RoundedCornerShape(RokBotRadius.pill),
                                            color = when {
                                                isPending -> colors.warning.copy(alpha = 0.16f)
                                                rev.status == "approved" -> colors.success.copy(alpha = 0.16f)
                                                else -> colors.danger.copy(alpha = 0.16f)
                                            }
                                        ) {
                                            Text(
                                                text = rev.status.uppercase(Locale.US),
                                                color = when {
                                                    isPending -> colors.warning
                                                    rev.status == "approved" -> colors.success
                                                    else -> colors.danger
                                                },
                                                fontSize = 10.5.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                                            )
                                        }
                                    }

                                    SkillChangeDiffView(
                                        diffUnified = diffText,
                                        fromVersion = 0,
                                        toVersion = 1
                                    )

                                    if (isPending) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                                        ) {
                                            OutlinedButton(
                                                enabled = busyId != rev.id,
                                                onClick = {
                                                    busyId = rev.id
                                                    scope.launch {
                                                        runCatching { repository.api.rejectSkillReview(rev.id) }
                                                            .onSuccess { haptics.tick(); reload(); onResolved() }
                                                            .onFailure { Toast.makeText(context, it.message ?: "Failed", Toast.LENGTH_SHORT).show() }
                                                        busyId = null
                                                    }
                                                },
                                                modifier = Modifier.weight(1f)
                                            ) {
                                                Text(tr("拒绝", "Reject"), color = colors.danger)
                                            }
                                            Button(
                                                enabled = busyId != rev.id,
                                                onClick = {
                                                    busyId = rev.id
                                                    scope.launch {
                                                        runCatching { repository.api.approveSkillReview(rev.id) }
                                                            .onSuccess { haptics.confirm(); reload(); onResolved() }
                                                            .onFailure { Toast.makeText(context, it.message ?: "Failed", Toast.LENGTH_SHORT).show() }
                                                        busyId = null
                                                    }
                                                },
                                                modifier = Modifier.weight(1f)
                                            ) {
                                                Text(tr("批准合并", "Approve"))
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
    }
}
