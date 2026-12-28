package dev.rokbot.app.ui.settings

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.BitmapDrawable
import android.widget.Toast
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material3.*
import androidx.compose.runtime.*
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.rokbot.app.data.model.AdminUpdatesOverviewResponse
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.RokBotMarkdown
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.InsetDivider
import dev.rokbot.app.ui.components.InsetGroup
import dev.rokbot.app.ui.components.RokBotSwitch
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotColors
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.nativeapp.AppUpdater
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.UpdateManager

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

private fun loadAppLauncherBitmap(context: Context): ImageBitmap? = runCatching {
    val drawable = context.packageManager.getApplicationIcon(context.packageName)
    if (drawable is BitmapDrawable && drawable.bitmap != null) {
        drawable.bitmap.asImageBitmap()
    } else {
        val sizePx = (context.resources.displayMetrics.density * 76f).toInt().coerceAtLeast(152)
        val bmp = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        drawable.setBounds(0, 0, canvas.width, canvas.height)
        drawable.draw(canvas)
        bmp.asImageBitmap()
    }
}.getOrNull()

internal fun shouldToastUpdateUpToDate(manualCheckPending: Boolean, state: Int): Boolean =
    manualCheckPending && state == AppUpdater.STATE_UP_TO_DATE

/**
 * Normalizes minor Markdown quirks found in release notes (for example accidental
 * horizontal whitespace before a closing `**`, such as `- **标题 (#459) **: 说明`)
 * while leaving fenced code blocks, inline backticks, and escaped characters intact.
 */
internal fun normalizeReleaseNotesMarkdown(raw: String): String {
    val cleaned = raw.replace("\r\n", "\n").replace("\r", "\n").trim()
    if (cleaned.isEmpty()) return ""
    val lines = cleaned.split('\n')
    val out = ArrayList<String>(lines.size)
    var fenceChar: Char? = null
    var fenceLen = 0

    for (line in lines) {
        val trimmedStart = line.trimStart()
        if (fenceChar == null) {
            if (trimmedStart.startsWith("```") || trimmedStart.startsWith("~~~")) {
                val ch = trimmedStart[0]
                val len = trimmedStart.takeWhile { it == ch }.length
                if (len >= 3) {
                    fenceChar = ch
                    fenceLen = len
                }
                out.add(line)
                continue
            }
        } else {
            val ch = fenceChar
            if (trimmedStart.startsWith(ch.toString().repeat(fenceLen)) &&
                trimmedStart.all { it == ch || it == ' ' || it == '\t' }
            ) {
                fenceChar = null
                fenceLen = 0
            }
            out.add(line)
            continue
        }
        out.add(normalizeReleaseNotesLine(line))
    }
    return out.joinToString("\n")
}

private fun normalizeReleaseNotesLine(line: String): String {
    if (!line.contains("**")) return line
    val sb = StringBuilder(line.length)
    var i = 0
    val n = line.length
    while (i < n) {
        val ch = line[i]
        if (ch == '\\' && i + 1 < n) {
            sb.append(ch).append(line[i + 1])
            i += 2
            continue
        }
        if (ch == '`') {
            var endRun = i
            while (endRun < n && line[endRun] == '`') endRun++
            val tickLen = endRun - i
            var j = endRun
            var matchStart = -1
            while (j < n) {
                if (line[j] == '`') {
                    var k = j
                    while (k < n && line[k] == '`') k++
                    if (k - j == tickLen) {
                        matchStart = j
                        break
                    }
                    j = k
                } else {
                    j++
                }
            }
            if (matchStart >= 0) {
                sb.append(line, i, matchStart + tickLen)
                i = matchStart + tickLen
            } else {
                sb.append(line, i, endRun)
                i = endRun
            }
            continue
        }
        if (ch == '*' && i + 1 < n && line[i + 1] == '*' &&
            (i + 2 >= n || line[i + 2] != '*') &&
            i + 2 < n && !line[i + 2].isWhitespace()
        ) {
            var j = i + 2
            var closeIdx = -1
            while (j < n) {
                val c = line[j]
                if (c == '\\' && j + 1 < n) {
                    j += 2
                    continue
                }
                if (c == '`') {
                    var endRun = j
                    while (endRun < n && line[endRun] == '`') endRun++
                    val tickLen = endRun - j
                    var p = endRun
                    var matched = false
                    while (p < n) {
                        if (line[p] == '`') {
                            var q = p
                            while (q < n && line[q] == '`') q++
                            if (q - p == tickLen) {
                                j = q
                                matched = true
                                break
                            }
                            p = q
                        } else {
                            p++
                        }
                    }
                    if (!matched) j = endRun
                    continue
                }
                if (c == '*' && j + 1 < n && line[j + 1] == '*' &&
                    (j + 2 >= n || line[j + 2] != '*')
                ) {
                    closeIdx = j
                    break
                }
                j++
            }
            if (closeIdx > i + 2) {
                val inner = line.substring(i + 2, closeIdx)
                val trimmedEnd = inner.trimEnd(' ', '\t')
                if (trimmedEnd.isNotEmpty()) {
                    sb.append("**").append(trimmedEnd).append("**")
                } else {
                    sb.append(line, i, closeIdx + 2)
                }
                i = closeIdx + 2
                continue
            }
            sb.append("**")
            i += 2
            continue
        }
        sb.append(ch)
        i++
    }
    return sb.toString()
}

@Composable
private fun UpdateReleaseNotesSection(
    releaseNotes: String,
    colors: RokBotColors
) {
    val normalized = remember(releaseNotes) { normalizeReleaseNotesMarkdown(releaseNotes) }
    if (normalized.isEmpty()) return
    Spacer(Modifier.height(16.dp))
    HorizontalDivider(color = colors.borderSubtle)
    Spacer(Modifier.height(14.dp))
    Text(
        text = tr("更新内容", "What's New"),
        color = colors.textSecondary,
        fontSize = 12.5.sp,
        fontWeight = FontWeight.SemiBold
    )
    Spacer(Modifier.height(8.dp))
    RokBotMarkdown(
        content = normalized,
        textColor = colors.textPrimary,
        compact = true,
        modifier = Modifier.fillMaxWidth()
    )
}

private fun sanitizeUpdateError(raw: String, isZh: Boolean): String {
    val clean = raw.trim()
    if (clean.isEmpty()) {
        return if (isZh) "暂时无法连接更新服务，请稍后重试" else "Unable to reach the update service. Please try again later."
    }
    return clean
        .removePrefix("检查更新失败：")
        .removePrefix("Update check failed:")
        .removePrefix("下载更新失败：")
        .removePrefix("Download failed:")
        .trim()
        .take(160)
        .ifEmpty {
            if (isZh) "检查更新失败，请稍后重试" else "Update check failed. Please try again."
        }
}

/**
 * Consumer-grade Software Update screen matching RokBot's monochrome Sand theme.
 * Intentionally exposes NO manual manifest URL / update path inputs.
 */
@Composable
fun AppUpdateScreen(
    onBack: () -> Unit,
    startDownload: Boolean = false,
    autoInstall: Boolean = false,
    repository: ChatRepository? = null
) {
    val context = LocalContext.current
    val activity = remember(context) { context.findActivity() }
    val lifecycleOwner = LocalLifecycleOwner.current
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()

    val appIcon = remember(context) { loadAppLauncherBitmap(context) }
    val installedVersionName = remember(context) {
        UpdateManager.getInstalledVersionName(context).ifBlank { "0.1.0" }
    }
    val installedVersionCode = remember(context) {
        UpdateManager.getInstalledVersionCode(context)
    }

    var state by remember { mutableIntStateOf(AppUpdater.state()) }
    var info by remember { mutableStateOf(AppUpdater.info()) }
    var progress by remember { mutableIntStateOf(AppUpdater.progress()) }
    var message by remember { mutableStateOf(AppUpdater.message()) }
    var autoDownloadEnabled by remember { mutableStateOf(Storage.isAutoDownloadUpdatesEnabled(context)) }
    var manualCheckPending by remember { mutableStateOf(false) }
    var autoInstallWhenReady by remember { mutableStateOf(startDownload || autoInstall) }
    var installAfterPermission by remember { mutableStateOf(false) }
    var showUnknownSourcesDialog by remember { mutableStateOf(false) }

    // Admin-only Remote Update Center state (Host, Web UI, Desktop computers)
    val scope = rememberCoroutineScope()
    var adminOverview by remember { mutableStateOf<AdminUpdatesOverviewResponse?>(null) }
    var adminOverviewLoading by remember { mutableStateOf(false) }
    var adminActionBusy by remember { mutableStateOf<String?>(null) }
    var adminStatusNotice by remember { mutableStateOf<String?>(null) }

    fun refreshAdminOverview(forceRefresh: Boolean = false) {
        val repo = repository ?: return
        if (adminOverviewLoading) return
        adminOverviewLoading = true
        scope.launch {
            runCatching { repo.api.getUpdatesOverview(refresh = forceRefresh) }
                .onSuccess { resp ->
                    adminOverview = if (resp.canEdit) resp else null
                }
                .onFailure {
                    // Non-admins receive 403; stay hidden silently.
                }
            adminOverviewLoading = false
        }
    }

    LaunchedEffect(repository) {
        if (repository != null) {
            refreshAdminOverview(forceRefresh = false)
        }
    }

    fun triggerInstall() {
        val apk = AppUpdater.stagedApk()
        if (apk == null || !apk.isFile) {
            AppUpdater.check(context, false)
            return
        }
        if (!UpdateManager.canInstallPackages(context)) {
            showUnknownSourcesDialog = true
            return
        }
        runCatching {
            AppUpdater.notePendingInstall(context)
            UpdateManager.launchInstaller(context, apk)
        }.onFailure { err ->
            haptics.reject()
            Toast.makeText(
                context,
                if (isZh) "无法打开系统安装器：${err.message.orEmpty()}" else "Cannot open installer: ${err.message.orEmpty()}",
                Toast.LENGTH_LONG
            ).show()
        }
    }

    DisposableEffect(Unit) {
        val listener = Runnable {
            val s = AppUpdater.state()
            state = s
            info = AppUpdater.info()
            progress = AppUpdater.progress()
            message = AppUpdater.message()
        }
        AppUpdater.addListener(listener)
        onDispose { AppUpdater.removeListener(listener) }
    }

    LaunchedEffect(Unit) {
        val st = AppUpdater.state()
        when {
            startDownload && st == AppUpdater.STATE_AVAILABLE -> {
                autoInstallWhenReady = true
                AppUpdater.download(context)
            }
            (startDownload || autoInstall) && st == AppUpdater.STATE_READY -> {
                autoInstallWhenReady = false
                triggerInstall()
            }
            st != AppUpdater.STATE_CHECKING &&
                st != AppUpdater.STATE_DOWNLOADING &&
                st != AppUpdater.STATE_READY &&
                st != AppUpdater.STATE_AVAILABLE -> {
                AppUpdater.check(context, false)
            }
        }
    }

    LaunchedEffect(state, manualCheckPending, autoInstallWhenReady) {
        if (shouldToastUpdateUpToDate(manualCheckPending, state)) {
            manualCheckPending = false
            Toast.makeText(
                context,
                if (isZh) "当前已是最新版本" else "You're up to date",
                Toast.LENGTH_SHORT
            ).show()
        } else if (state != AppUpdater.STATE_CHECKING && state != AppUpdater.STATE_IDLE) {
            manualCheckPending = false
        }
        if (state == AppUpdater.STATE_READY && autoInstallWhenReady) {
            autoInstallWhenReady = false
            triggerInstall()
        }
    }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                state = AppUpdater.state()
                info = AppUpdater.info()
                progress = AppUpdater.progress()
                message = AppUpdater.message()
                if (installAfterPermission) {
                    installAfterPermission = false
                    if (UpdateManager.canInstallPackages(context)) {
                        triggerInstall()
                    } else {
                        Toast.makeText(
                            context,
                            if (isZh) "未开启允许安装应用权限，暂时无法更新" else "Install permission is still disabled",
                            Toast.LENGTH_LONG
                        ).show()
                    }
                }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val currentInfo = info
    val hasInfo = currentInfo != null && (
        state == AppUpdater.STATE_AVAILABLE ||
            state == AppUpdater.STATE_DOWNLOADING ||
            state == AppUpdater.STATE_READY ||
            state == AppUpdater.STATE_ERROR
        )
    val downloadSizeBytes = if (currentInfo != null) {
        if (currentInfo.hasDelta && currentInfo.deltaSize > 0) currentInfo.deltaSize else currentInfo.fullSize
    } else 0L
    val isDelta = currentInfo != null && currentInfo.hasDelta && currentInfo.deltaSize > 0
    val sizeLabel = if (downloadSizeBytes > 0L) UpdateManager.formatBytes(downloadSizeBytes) else null
    val releaseNotes = currentInfo?.localizedReleaseNotes(context)?.trim().orEmpty()
    val animatedProgress by animateFloatAsState(
        targetValue = when {
            state == AppUpdater.STATE_READY -> 1f
            progress in 0..100 -> progress / 100f
            else -> 0f
        },
        animationSpec = tween(220),
        label = "update_progress_anim"
    )

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.bgPaper)
            .statusBarsPadding()
            .navigationBarsPadding()
    ) {
        // Clean Top Header
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            CircleIconButton(
                icon = Icons.AutoMirrored.Rounded.ArrowBack,
                contentDescription = tr("返回", "Back"),
                onClick = onBack
            )
            Spacer(Modifier.width(12.dp))
            Text(
                text = tr("软件更新", "Software Update"),
                color = colors.textPrimary,
                fontSize = 18.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }

        Column(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Spacer(Modifier.height(22.dp))

            // App Hero Icon
            Surface(
                shape = SquircleShape(20.dp),
                color = colors.bgCardOpaque,
                border = BorderStroke(1.dp, colors.borderSubtle),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .size(76.dp)
                    .rokBotSoftShadow(shapeRadiusDp = 20.dp, offsetY = 6.dp, blurRadius = 20.dp, alpha = 0.12f)
            ) {
                if (appIcon != null) {
                    Image(
                        bitmap = appIcon,
                        contentDescription = "RokBot",
                        contentScale = ContentScale.Crop,
                        modifier = Modifier
                            .fillMaxSize()
                            .clip(SquircleShape(20.dp))
                    )
                } else {
                    Box(contentAlignment = Alignment.Center, modifier = Modifier.fillMaxSize()) {
                        Icon(
                            imageVector = Icons.Rounded.SystemUpdate,
                            contentDescription = "RokBot",
                            tint = colors.textPrimary,
                            modifier = Modifier.size(34.dp)
                        )
                    }
                }
            }

            Spacer(Modifier.height(14.dp))

            Text(
                text = "RokBot",
                color = colors.textPrimary,
                fontSize = 22.sp,
                fontWeight = FontWeight.Bold
            )

            Spacer(Modifier.height(6.dp))

            Surface(
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.bgSurface2
            ) {
                Text(
                    text = if (installedVersionCode > 0) {
                        tr("当前版本 v$installedVersionName ($installedVersionCode)", "Version $installedVersionName ($installedVersionCode)")
                    } else {
                        tr("当前版本 v$installedVersionName", "Version $installedVersionName")
                    },
                    color = colors.textSecondary,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp)
                )
            }

            Spacer(Modifier.height(26.dp))

            // Main Status & Release Notes Card
            Surface(
                shape = SquircleShape(RokBotRadius.card),
                color = colors.bgCardOpaque,
                border = BorderStroke(1.dp, colors.border),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier.fillMaxWidth()
            ) {
                AnimatedContent(
                    targetState = state,
                    transitionSpec = { fadeIn(tween(180)) togetherWith fadeOut(tween(140)) },
                    label = "update_state_card"
                ) { st ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(20.dp)
                    ) {
                        when (st) {
                            AppUpdater.STATE_CHECKING -> {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.Center
                                ) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(20.dp),
                                        strokeWidth = 2.2.dp,
                                        color = colors.textPrimary
                                    )
                                    Spacer(Modifier.width(12.dp))
                                    Text(
                                        text = tr("正在检查更新…", "Checking for updates…"),
                                        color = colors.textPrimary,
                                        fontSize = 15.sp,
                                        fontWeight = FontWeight.Medium
                                    )
                                }
                            }

                            AppUpdater.STATE_AVAILABLE -> {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(38.dp)
                                            .clip(CircleShape)
                                            .background(colors.bgSurface2),
                                        contentAlignment = Alignment.Center
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.SystemUpdate,
                                            contentDescription = null,
                                            tint = colors.textPrimary,
                                            modifier = Modifier.size(20.dp)
                                        )
                                    }
                                    Spacer(Modifier.width(12.dp))
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = tr("发现新版本", "Update available"),
                                            color = colors.textPrimary,
                                            fontSize = 15.5.sp,
                                            fontWeight = FontWeight.SemiBold
                                        )
                                        if (currentInfo != null) {
                                            val tag = buildString {
                                                append("v").append(currentInfo.availableVersionName)
                                                if (sizeLabel != null) {
                                                    append(" · ")
                                                    if (isDelta) append(tr("增量更新 ", "Delta "))
                                                    append(sizeLabel)
                                                }
                                            }
                                            Text(
                                                text = tag,
                                                color = colors.textSecondary,
                                                fontSize = 13.sp
                                            )
                                        }
                                    }
                                }
                                UpdateReleaseNotesSection(releaseNotes = releaseNotes, colors = colors)
                            }

                            AppUpdater.STATE_DOWNLOADING -> {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween
                                ) {
                                    Text(
                                        text = if (currentInfo != null) {
                                            tr("正在下载 v${currentInfo.availableVersionName}", "Downloading v${currentInfo.availableVersionName}")
                                        } else {
                                            tr("正在下载更新…", "Downloading update…")
                                        },
                                        color = colors.textPrimary,
                                        fontSize = 15.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.weight(1f)
                                    )
                                    if (progress in 0..100) {
                                        Spacer(Modifier.width(8.dp))
                                        Text(
                                            text = "$progress%",
                                            color = colors.textSecondary,
                                            fontSize = 13.5.sp,
                                            fontWeight = FontWeight.SemiBold
                                        )
                                    }
                                }
                                Spacer(Modifier.height(14.dp))
                                if (progress > 0) {
                                    LinearProgressIndicator(
                                        progress = { animatedProgress },
                                        color = colors.accent,
                                        trackColor = colors.bgSurface2,
                                        strokeCap = StrokeCap.Round,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(6.dp)
                                            .clip(RoundedCornerShape(3.dp))
                                    )
                                } else {
                                    LinearProgressIndicator(
                                        color = colors.accent,
                                        trackColor = colors.bgSurface2,
                                        strokeCap = StrokeCap.Round,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(6.dp)
                                            .clip(RoundedCornerShape(3.dp))
                                    )
                                }
                                Spacer(Modifier.height(10.dp))
                                Text(
                                    text = tr("正在准备并校验安装包，完成后即可一键安装", "Preparing and verifying update package…"),
                                    color = colors.textSecondary,
                                    fontSize = 12.5.sp
                                )
                            }

                            AppUpdater.STATE_READY -> {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(38.dp)
                                            .clip(CircleShape)
                                            .background(colors.success.copy(alpha = 0.14f)),
                                        contentAlignment = Alignment.Center
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.CheckCircle,
                                            contentDescription = null,
                                            tint = colors.success,
                                            modifier = Modifier.size(21.dp)
                                        )
                                    }
                                    Spacer(Modifier.width(12.dp))
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = if (currentInfo != null) {
                                                tr("新版本 v${currentInfo.availableVersionName} 已准备就绪", "v${currentInfo.availableVersionName} is ready to install")
                                            } else {
                                                tr("新版本已准备就绪", "Update ready to install")
                                            },
                                            color = colors.textPrimary,
                                            fontSize = 15.5.sp,
                                            fontWeight = FontWeight.SemiBold
                                        )
                                        Text(
                                            text = tr("安装包已通过完整性与签名校验", "Package verified and ready to install"),
                                            color = colors.textSecondary,
                                            fontSize = 12.5.sp
                                        )
                                    }
                                }
                                UpdateReleaseNotesSection(releaseNotes = releaseNotes, colors = colors)
                            }

                            AppUpdater.STATE_ERROR -> {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.Top
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.ErrorOutline,
                                        contentDescription = null,
                                        tint = colors.warning,
                                        modifier = Modifier.size(22.dp)
                                    )
                                    Spacer(Modifier.width(12.dp))
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = tr("更新暂不可用", "Update unavailable"),
                                            color = colors.textPrimary,
                                            fontSize = 15.sp,
                                            fontWeight = FontWeight.SemiBold
                                        )
                                        Spacer(Modifier.height(4.dp))
                                        Text(
                                            text = sanitizeUpdateError(message, isZh),
                                            color = colors.textSecondary,
                                            fontSize = 13.sp,
                                            lineHeight = 19.sp
                                        )
                                    }
                                }
                            }

                            else -> {
                                Column(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalAlignment = Alignment.CenterHorizontally
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.CheckCircle,
                                        contentDescription = null,
                                        tint = colors.success,
                                        modifier = Modifier.size(30.dp)
                                    )
                                    Spacer(Modifier.height(10.dp))
                                    Text(
                                        text = tr("已是最新版本", "You're up to date"),
                                        color = colors.textPrimary,
                                        fontSize = 16.sp,
                                        fontWeight = FontWeight.SemiBold
                                    )
                                    Spacer(Modifier.height(4.dp))
                                    Text(
                                        text = tr("当前已安装最新版本，无需更新", "You're running the latest version of RokBot"),
                                        color = colors.textSecondary,
                                        fontSize = 13.sp,
                                        textAlign = TextAlign.Center
                                    )
                                }
                            }
                        }
                    }
                }
            }

            Spacer(Modifier.height(22.dp))

            // Primary Action Button
            val primaryLabel = when (state) {
                AppUpdater.STATE_AVAILABLE -> tr("立即更新", "Download & Update")
                AppUpdater.STATE_DOWNLOADING -> if (progress in 0..100) {
                    tr("下载中 $progress%", "Downloading $progress%")
                } else {
                    tr("下载中…", "Downloading…")
                }
                AppUpdater.STATE_READY -> tr("立即安装", "Install Now")
                AppUpdater.STATE_CHECKING -> tr("正在检查…", "Checking…")
                AppUpdater.STATE_ERROR -> if (hasInfo) tr("重试下载", "Retry Download") else tr("重新检查", "Try Again")
                else -> tr("检查更新", "Check for Updates")
            }
            val primaryEnabled = state != AppUpdater.STATE_CHECKING && state != AppUpdater.STATE_DOWNLOADING
            Surface(
                onClick = {
                    if (!primaryEnabled) return@Surface
                    haptics.lightClick()
                    when {
                        state == AppUpdater.STATE_AVAILABLE -> {
                            autoInstallWhenReady = true
                            AppUpdater.download(context)
                        }
                        state == AppUpdater.STATE_READY -> {
                            triggerInstall()
                        }
                        state == AppUpdater.STATE_ERROR && hasInfo -> {
                            autoInstallWhenReady = true
                            AppUpdater.download(context)
                        }
                        else -> {
                            manualCheckPending = true
                            AppUpdater.check(context, false)
                        }
                    }
                },
                enabled = primaryEnabled,
                shape = SquircleShape(14.dp),
                color = if (primaryEnabled) colors.accent else colors.bgSurface2,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(50.dp)
            ) {
                Box(contentAlignment = Alignment.Center, modifier = Modifier.fillMaxSize()) {
                    Text(
                        text = primaryLabel,
                        color = if (primaryEnabled) colors.accentText else colors.textMuted,
                        fontSize = 15.5.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            }

            if (state == AppUpdater.STATE_AVAILABLE || state == AppUpdater.STATE_READY) {
                Spacer(Modifier.height(8.dp))
                TextButton(
                    onClick = {
                        haptics.tick()
                        manualCheckPending = true
                        AppUpdater.check(context, false)
                    }
                ) {
                    Text(
                        text = tr("重新检查", "Check again"),
                        color = colors.textSecondary,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.Medium
                    )
                }
            }

            Spacer(Modifier.height(22.dp))

            // Clean Auto-Download Preference Group
            InsetGroup {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = tr("自动下载更新", "Auto-download updates"),
                            color = colors.textPrimary,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Medium
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            text = tr("有新版本时在后台静默准备安装包", "Quietly prepare updates in the background"),
                            color = colors.textSecondary,
                            fontSize = 12.5.sp
                        )
                    }
                    Spacer(Modifier.width(12.dp))
                    RokBotSwitch(
                        checked = autoDownloadEnabled,
                        onCheckedChange = { checked ->
                            autoDownloadEnabled = checked
                            Storage.setAutoDownloadUpdatesEnabled(context, checked)
                            if (checked && AppUpdater.state() == AppUpdater.STATE_AVAILABLE && AppUpdater.info() != null) {
                                AppUpdater.maybeStartBackgroundDownload(context, AppUpdater.info())
                            }
                        }
                    )
                }
            }

            Spacer(Modifier.height(14.dp))

            val overview = adminOverview
            if (repository != null && overview != null && overview.canEdit) {
                Spacer(Modifier.height(8.dp))
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        text = tr("管理员远程更新中心", "Admin Remote Updates"),
                        color = colors.textSecondary,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                    TextButton(
                        onClick = { refreshAdminOverview(forceRefresh = true) },
                        enabled = !adminOverviewLoading && adminActionBusy == null,
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Refresh,
                            contentDescription = null,
                            tint = colors.textSecondary,
                            modifier = Modifier.size(14.dp)
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = if (adminOverviewLoading) tr("刷新中…", "Refreshing…") else tr("刷新", "Refresh"),
                            color = colors.textSecondary,
                            fontSize = 12.sp
                        )
                    }
                }
                Spacer(Modifier.height(6.dp))
                InsetGroup {
                    // Host Seamless Self-Update
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = tr("Host 服务（无感更新）", "Host Service (Seamless)"),
                                color = colors.textPrimary,
                                fontSize = 14.5.sp,
                                fontWeight = FontWeight.Medium
                            )
                            Spacer(Modifier.height(2.dp))
                            val hostSub = buildString {
                                append("v").append(overview.host.currentVersion)
                                val latest = overview.host.latestVersion
                                if (!latest.isNullOrBlank()) {
                                    append(" → v").append(latest)
                                }
                            }
                            Text(
                                text = hostSub,
                                color = colors.textSecondary,
                                fontSize = 12.sp
                            )
                        }
                        Spacer(Modifier.width(10.dp))
                        val hostBusy = adminActionBusy == "host"
                        val hostCanUpdate = overview.host.updateAvailable && !overview.host.latestVersion.isNullOrBlank()
                        val hostEnabled = adminActionBusy == null && hostCanUpdate
                        OutlinedButton(
                            onClick = {
                                if (!hostEnabled) return@OutlinedButton
                                adminActionBusy = "host"
                                adminStatusNotice = if (isZh) "正在无感更新 Host 服务…" else "Updating Host seamlessly…"
                                scope.launch {
                                    runCatching { repository.api.applyHostUpdate() }
                                        .onSuccess { res ->
                                            adminStatusNotice = if (res.restarting) {
                                                if (isZh) "Host 已更新，正在平滑重启…" else "Host updated, restarting smoothly…"
                                            } else {
                                                if (isZh) "Host 更新已触发" else "Host update triggered"
                                            }
                                            delay(2500L)
                                            refreshAdminOverview(forceRefresh = false)
                                        }
                                        .onFailure { err ->
                                            adminStatusNotice = err.message ?: if (isZh) "Host 更新失败" else "Host update failed"
                                        }
                                    adminActionBusy = null
                                }
                            },
                            enabled = hostEnabled,
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, colors.border),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp)
                        ) {
                            Text(
                                text = if (hostBusy) tr("更新中…", "Updating…") else tr("无感更新", "Update"),
                                color = if (hostEnabled) colors.textPrimary else colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium
                            )
                        }
                    }

                    InsetDivider()

                    // Web UI Hot Update
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = tr("Web UI（热更新）", "Web UI (Hot Update)"),
                                color = colors.textPrimary,
                                fontSize = 14.5.sp,
                                fontWeight = FontWeight.Medium
                            )
                            Spacer(Modifier.height(2.dp))
                            val webSub = buildString {
                                append("v").append(overview.web.currentVersion)
                                val latest = overview.web.latestVersion
                                if (!latest.isNullOrBlank()) {
                                    append(" → v").append(latest)
                                }
                            }
                            Text(
                                text = webSub,
                                color = colors.textSecondary,
                                fontSize = 12.sp
                            )
                        }
                        Spacer(Modifier.width(10.dp))
                        val webBusy = adminActionBusy == "web"
                        val webCanUpdate = overview.web.updateAvailable && !overview.web.latestVersion.isNullOrBlank()
                        val webEnabled = adminActionBusy == null && webCanUpdate
                        OutlinedButton(
                            onClick = {
                                if (!webEnabled) return@OutlinedButton
                                adminActionBusy = "web"
                                adminStatusNotice = if (isZh) "正在热更新 Web UI…" else "Hot-updating Web UI…"
                                scope.launch {
                                    runCatching { repository.api.applyWebUpdate() }
                                        .onSuccess { res ->
                                            adminStatusNotice = if (isZh) {
                                                "Web UI 已更新至 v${res.version.orEmpty()}"
                                            } else {
                                                "Web UI updated to v${res.version.orEmpty()}"
                                            }
                                            refreshAdminOverview(forceRefresh = false)
                                        }
                                        .onFailure { err ->
                                            adminStatusNotice = err.message ?: if (isZh) "Web UI 更新失败" else "Web UI update failed"
                                        }
                                    adminActionBusy = null
                                }
                            },
                            enabled = webEnabled,
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, colors.border),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp)
                        ) {
                            Text(
                                text = if (webBusy) tr("更新中…", "Updating…") else tr("热更新", "Hot Update"),
                                color = if (webEnabled) colors.textPrimary else colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium
                            )
                        }
                    }

                    // Desktop Computers Remote Update + Auto Restart
                    overview.computers.forEach { comp ->
                        InsetDivider()
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Computer,
                                contentDescription = null,
                                tint = if (comp.online) colors.textPrimary else colors.textMuted,
                                modifier = Modifier.size(18.dp)
                            )
                            Spacer(Modifier.width(10.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = comp.label?.takeIf { it.isNotBlank() }
                                        ?: comp.hostname?.takeIf { it.isNotBlank() }
                                        ?: comp.id,
                                    color = colors.textPrimary,
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                val statusLine = buildString {
                                    append(if (comp.online) tr("在线", "Online") else tr("离线", "Offline"))
                                    if (!comp.appVersion.isNullOrBlank()) append(" · v").append(comp.appVersion)
                                    if (!comp.latestVersion.isNullOrBlank() && comp.updateAvailable) {
                                        append(" → v").append(comp.latestVersion)
                                    }
                                    if (comp.updateState.isNotBlank() && comp.updateState != "idle" && comp.updateState != "up-to-date") {
                                        append(" · ").append(comp.updateState)
                                        if (comp.updateProgress in 1..99) append(" ").append(comp.updateProgress).append("%")
                                    }
                                }
                                Text(
                                    text = statusLine,
                                    color = colors.textSecondary,
                                    fontSize = 11.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            Spacer(Modifier.width(8.dp))
                            val compKey = "comp:${comp.id}"
                            val compBusy = adminActionBusy == compKey
                            val compInProgress = comp.updateState in setOf("downloading", "verifying", "installing")
                            val compCanUpdate =
                                comp.online &&
                                    comp.updateAvailable &&
                                    !comp.latestVersion.isNullOrBlank() &&
                                    !compInProgress
                            val compEnabled = adminActionBusy == null && compCanUpdate
                            OutlinedButton(
                                onClick = {
                                    if (!compEnabled) return@OutlinedButton
                                    adminActionBusy = compKey
                                    adminStatusNotice = if (isZh) "已向桌面端发送更新指令…" else "Sending update command…"
                                    scope.launch {
                                        runCatching {
                                            repository.api.applyComputerUpdate(
                                                computerId = comp.id,
                                                targetVersion = comp.latestVersion
                                            )
                                        }.onSuccess {
                                            adminStatusNotice = if (isZh) {
                                                "已通知该电脑更新并自动重启"
                                            } else {
                                                "Remote update & auto-restart queued"
                                            }
                                            delay(1500L)
                                            refreshAdminOverview(forceRefresh = false)
                                        }.onFailure { err ->
                                            adminStatusNotice = err.message ?: if (isZh) "发送更新指令失败" else "Failed to queue update"
                                        }
                                        adminActionBusy = null
                                    }
                                },
                                enabled = compEnabled,
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, colors.border),
                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp)
                            ) {
                                Text(
                                    text = if (compBusy) tr("发送中…", "Sending…") else tr("更新并重启", "Update & Restart"),
                                    color = if (compEnabled) colors.textPrimary else colors.textMuted,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.Medium
                                )
                            }
                        }
                    }
                }
                if (!adminStatusNotice.isNullOrBlank()) {
                    Spacer(Modifier.height(8.dp))
                    Text(
                        text = adminStatusNotice.orEmpty(),
                        color = colors.textSecondary,
                        fontSize = 12.sp,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.fillMaxWidth()
                    )
                }
                Spacer(Modifier.height(14.dp))
            }

            Text(
                text = tr(
                    "更新包会经过完整性与签名校验，仅可安装官方签名版本。",
                    "Updates are verified against SHA-256 and the official app signature before installation."
                ),
                color = colors.textMuted,
                fontSize = 12.sp,
                textAlign = TextAlign.Center,
                lineHeight = 17.sp,
                modifier = Modifier.padding(horizontal = 12.dp)
            )

            Spacer(Modifier.height(32.dp))
        }
    }

    if (showUnknownSourcesDialog) {
        AlertDialog(
            onDismissRequest = { showUnknownSourcesDialog = false },
            containerColor = colors.bgCardOpaque,
            shape = SquircleShape(RokBotRadius.card),
            title = {
                Text(
                    text = tr("需要允许安装应用", "Allow installing apps"),
                    color = colors.textPrimary,
                    fontWeight = FontWeight.SemiBold
                )
            },
            text = {
                Text(
                    text = tr(
                        "请在系统设置中打开“允许来自此来源的应用”，返回 RokBot 后将自动继续安装更新。",
                        "Turn on \"Allow from this source\" in Settings, then return to RokBot to continue installing the update."
                    ),
                    color = colors.textSecondary,
                    fontSize = 14.sp,
                    lineHeight = 20.sp
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        showUnknownSourcesDialog = false
                        installAfterPermission = true
                        val host = activity ?: context
                        runCatching {
                            UpdateManager.openInstallPermissionSettings(host)
                        }.onFailure { err ->
                            installAfterPermission = false
                            Toast.makeText(context, err.message ?: "Unable to open settings", Toast.LENGTH_LONG).show()
                        }
                    }
                ) {
                    Text(
                        text = tr("去设置", "Open Settings"),
                        color = colors.textPrimary,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { showUnknownSourcesDialog = false }) {
                    Text(text = tr("取消", "Cancel"), color = colors.textSecondary)
                }
            }
        )
    }
}
