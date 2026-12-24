package dev.rokbot.app.ui.detail

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.provider.Settings
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.PhotoCamera
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsControllerCompat
import coil3.compose.AsyncImage
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.AvatarGenerateResponse
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.theme.AvatarColorSwatch
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch
import java.io.File
import java.net.SocketTimeoutException

enum class AvatarEditorTab {
    BOT,
    GENERATE,
    UPLOAD
}

private sealed class DraftAvatarImage {
    object Existing : DraftAvatarImage()
    object Cleared : DraftAvatarImage()
    data class NewImage(val pngBase64: String, val previewBitmap: Bitmap) : DraftAvatarImage()
}

private data class ShapeGridEntry(
    val id: String,
    val labelZh: String,
    val labelEn: String
)

/**
 * 14 organic silhouettes matching reference 1.31.0 `Bot` tab (4 + 5 + 5 layout),
 * including all 6 canonical cross-platform shapes (`blob`, `cloud`, `tile`, `heart`, `star`, `hex`).
 */
private val AVATAR_SHAPE_ROWS: List<List<ShapeGridEntry>> = listOf(
    listOf(
        ShapeGridEntry("blob", "流体球", "Blob"),
        ShapeGridEntry("cloud", "云朵", "Cloud"),
        ShapeGridEntry("tile", "圆角方块", "Tile"),
        ShapeGridEntry("sparkle", "星芒", "Sparkle")
    ),
    listOf(
        ShapeGridEntry("clover", "四叶草", "Clover"),
        ShapeGridEntry("heart", "心形", "Heart"),
        ShapeGridEntry("flower", "花朵", "Flower"),
        ShapeGridEntry("teardrop", "水滴", "Teardrop"),
        ShapeGridEntry("tablet", "胶囊", "Tablet")
    ),
    listOf(
        ShapeGridEntry("wedge", "三角", "Wedge"),
        ShapeGridEntry("house", "小屋", "House"),
        ShapeGridEntry("star", "星形", "Star"),
        ShapeGridEntry("hex", "六边形", "Hex"),
        ShapeGridEntry("pebble", "鹅卵石", "Pebble")
    )
)

/** 2×6 rainbow grid order matching reference 1.31.0, backed strictly by [AvatarHelpers.allPalette]. */
private val AVATAR_COLOR_ROWS: List<List<String>> = listOf(
    listOf("black", "brown", "red", "orange", "yellow", "lemon"),
    listOf("green", "cyan", "blue", "violet", "magenta", "gray")
)

/**
 * Unified 1:1 Bot / Group Avatar Editor modal (`ref-10`, `ref-10b`, `ref-10c`):
 * - Top bar: `[ < Back | "Avatar" | Done (solid prominent pill) ]` with unsaved-changes guard
 * - Centered 3-pill segmented tabs (`Bot | Generate | Upload` for Bots; `Generate | Upload` for Groups)
 * - Live 104dp Hero Preview Stage (cropped photo / AI generation spinner / animated [RokBotLivingAvatar])
 * - Integrated `Bot` (5 living styles + 14 organic shapes + 12 canonical color swatches + Reset),
 *   `Generate` (multiline prompt + 4 presets + classified Host errors + 256×256 square crop),
 *   and `Upload` (Photo Picker + Camera with runtime permission + shared [AdjustPhotoScreen]).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BotAvatarEditorSheet(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    globalAvatarStyle: BotAvatarStyle,
    repository: ChatRepository,
    initialTab: AvatarEditorTab? = null,
    onDismiss: () -> Unit,
    onSaved: (zh: String, en: String) -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()

    val existingCustomUrl = remember(agent.avatarUrl, agent.avatarDataUrl, agent.avatarVersion, gatewayUrl) {
        resolveAvatarUrl(agent, gatewayUrl)
    }
    val hasSavedCustomPhoto = !existingCustomUrl.isNullOrBlank()

    val savedStyle = remember(agent.avatarStyle, globalAvatarStyle) {
        BotAvatarStyle.fromId(agent.avatarStyle?.takeIf { it.isNotBlank() } ?: globalAvatarStyle.id)
    }
    val savedShape = remember(agent.avatarShape) {
        normalizeShapeKey(agent.avatarShape)
    }
    val savedColorId = remember(agent.avatarColor, agent.id) {
        resolveInitialColorId(agent)
    }

    val availableTabs = remember(agent.isGroup) {
        if (agent.isGroup) {
            listOf(AvatarEditorTab.GENERATE, AvatarEditorTab.UPLOAD)
        } else {
            listOf(AvatarEditorTab.BOT, AvatarEditorTab.GENERATE, AvatarEditorTab.UPLOAD)
        }
    }

    val defaultTab = remember(agent.id, agent.isGroup, hasSavedCustomPhoto, initialTab) {
        when {
            initialTab != null && initialTab in availableTabs -> initialTab
            agent.isGroup -> AvatarEditorTab.UPLOAD
            hasSavedCustomPhoto -> AvatarEditorTab.UPLOAD
            else -> AvatarEditorTab.BOT
        }
    }

    var activeTab by remember(agent.id, defaultTab) { mutableStateOf(defaultTab) }
    var draftStyle by remember(agent.id, savedStyle) { mutableStateOf(savedStyle) }
    var draftShape by remember(agent.id, savedShape) { mutableStateOf(savedShape) }
    var draftColorId by remember(agent.id, savedColorId) { mutableStateOf(savedColorId) }
    var draftImage by remember(agent.id) { mutableStateOf<DraftAvatarImage>(DraftAvatarImage.Existing) }

    var isSaving by remember { mutableStateOf(false) }
    var isGenerating by remember { mutableStateOf(false) }
    var isOpeningPicker by remember { mutableStateOf(false) }
    var showDiscardAlert by remember { mutableStateOf(false) }
    var showCameraPermissionDialog by remember { mutableStateOf(false) }

    // Upload / Camera -> AdjustPhotoScreen state
    var pendingCropUri by remember { mutableStateOf<Uri?>(null) }
    var pendingCameraUri by remember { mutableStateOf<Uri?>(null) }
    var pendingCameraFile by remember { mutableStateOf<File?>(null) }

    // AI Generate state
    var prompt by remember { mutableStateOf("") }
    var generateError by remember { mutableStateOf<String?>(null) }
    var hasGeneratedOnce by remember { mutableStateOf(false) }

    DisposableEffect(Unit) {
        onDispose {
            (draftImage as? DraftAvatarImage.NewImage)?.previewBitmap?.let { bmp ->
                if (!bmp.isRecycled) bmp.recycle()
            }
            pendingCameraFile?.delete()
        }
    }

    fun replaceDraftImage(next: DraftAvatarImage) {
        val prev = (draftImage as? DraftAvatarImage.NewImage)?.previewBitmap
        draftImage = next
        if (prev != null && !prev.isRecycled && prev !== (next as? DraftAvatarImage.NewImage)?.previewBitmap) {
            prev.recycle()
        }
    }

    val draftSwatch = remember(draftColorId) {
        AvatarHelpers.swatchFor(draftColorId) ?: AvatarHelpers.corePalette.first()
    }
    val rawDraftPreviewColor = if (colors.isDark) draftSwatch.darkColor else draftSwatch.color
    val draftPreviewColor by animateColorAsState(
        targetValue = rawDraftPreviewColor,
        animationSpec = tween(durationMillis = 220),
        label = "avatar_draft_color_crossfade"
    )

    val appearanceChanged = !agent.isGroup && (
        draftStyle != savedStyle ||
            draftShape != savedShape ||
            draftColorId != savedColorId
        )
    val imageChanged = when (draftImage) {
        is DraftAvatarImage.NewImage -> true
        is DraftAvatarImage.Cleared -> hasSavedCustomPhoto
        is DraftAvatarImage.Existing -> false
    }
    val isDirty = appearanceChanged || imageChanged
    val isBusy = isSaving || isGenerating

    val isAlreadyDefaultBot = !agent.isGroup &&
        !hasSavedCustomPhoto &&
        draftImage !is DraftAvatarImage.NewImage &&
        draftStyle == BotAvatarStyle.defaultStyle &&
        draftShape == "blob" &&
        draftColorId == "blue"

    val hasAnyCustomImage = when (draftImage) {
        is DraftAvatarImage.NewImage -> true
        is DraftAvatarImage.Existing -> hasSavedCustomPhoto
        is DraftAvatarImage.Cleared -> false
    }

    fun requestClose() {
        if (isBusy) return
        if (isDirty) {
            showDiscardAlert = true
        } else {
            onDismiss()
        }
    }

    // Photo pickers
    val pickVisualMedia = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        isOpeningPicker = false
        if (uri != null) {
            pendingCropUri = uri
        }
    }
    val legacyImagePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        isOpeningPicker = false
        if (uri != null) {
            pendingCropUri = uri
        }
    }

    fun launchPhotoPicker() {
        if (isOpeningPicker || isBusy) return
        isOpeningPicker = true
        runCatching {
            pickVisualMedia.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
        }.onFailure {
            runCatching {
                legacyImagePicker.launch("image/*")
            }.onFailure { err ->
                isOpeningPicker = false
                haptics.reject()
                context.detailToast(
                    if (isZh) "无法打开相册: ${err.detailMessage("")}" else "Couldn't open photo picker",
                    long = true
                )
            }
        }
    }

    // Camera capture
    val takePictureLauncher = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { captured ->
        isOpeningPicker = false
        val uri = pendingCameraUri
        if (captured && uri != null) {
            pendingCropUri = uri
        } else {
            pendingCameraFile?.delete()
            pendingCameraFile = null
            pendingCameraUri = null
        }
    }

    fun launchCameraNow() {
        if (isBusy) return
        val hasCamera = context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
        if (!hasCamera) {
            haptics.reject()
            context.detailToast(if (isZh) "此设备没有可用相机" else "No camera available on this device")
            return
        }
        isOpeningPicker = true
        runCatching {
            pendingCameraFile?.delete()
            val (uri, file) = createAvatarCameraUri(context)
            pendingCameraUri = uri
            pendingCameraFile = file
            takePictureLauncher.launch(uri)
        }.onFailure { err ->
            isOpeningPicker = false
            haptics.reject()
            context.detailToast(
                if (isZh) "无法打开相机: ${err.detailMessage("")}" else "Couldn't open camera",
                long = true
            )
        }
    }

    val cameraPermissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            launchCameraNow()
        } else {
            isOpeningPicker = false
            showCameraPermissionDialog = true
        }
    }

    fun requestTakePhoto() {
        if (isOpeningPicker || isBusy) return
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        if (granted) {
            launchCameraNow()
        } else {
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    fun runAiGeneration() {
        val cleanPrompt = prompt.trim()
        if (cleanPrompt.isEmpty() || isGenerating || isSaving) return
        isGenerating = true
        generateError = null
        scope.launch {
            runCatching {
                val resp = repository.api.generateAvatar(cleanPrompt, agent.id)
                val b64 = resp.resolvedImageBase64
                if (b64.isNullOrBlank()) {
                    throw AvatarGenerateUiException(classifyAvatarGenerateResponseError(resp, isZh))
                }
                val rawBytes = Base64.decode(b64, Base64.DEFAULT)
                AvatarPhotoLoader.centerCropToSquarePng(rawBytes).getOrThrow()
            }.onSuccess { (normalizedB64, bmp) ->
                haptics.confirm()
                hasGeneratedOnce = true
                generateError = null
                replaceDraftImage(DraftAvatarImage.NewImage(normalizedB64, bmp))
            }.onFailure { err ->
                haptics.reject()
                generateError = when (err) {
                    is AvatarGenerateUiException -> err.userMessage
                    else -> classifyAvatarGenerateThrowable(err, isZh)
                }
            }
            isGenerating = false
        }
    }

    fun commitChanges() {
        if (!isDirty || isBusy) return
        isSaving = true
        scope.launch {
            val result = runCatching {
                when (val img = draftImage) {
                    is DraftAvatarImage.NewImage -> {
                        val updated = repository.api.setAgentAvatarBytes(agent.id, img.pngBase64)
                        repository.updateAgentAvatarLocal(agent.id, updated)
                        if (appearanceChanged) {
                            repository.api.saveBotProfileSingleWrite(
                                agentId = agent.id,
                                avatarStyle = draftStyle.id,
                                avatarShape = draftShape,
                                avatarColor = draftColorId,
                                clearCustomAvatar = false
                            )
                            repository.updateAgentAppearanceLocal(
                                agentId = agent.id,
                                avatarStyle = draftStyle.id,
                                avatarShape = draftShape,
                                avatarColor = draftColorId,
                                clearCustomAvatar = false
                            )
                        }
                    }
                    is DraftAvatarImage.Cleared -> {
                        if (!agent.isGroup) {
                            repository.api.saveBotProfileSingleWrite(
                                agentId = agent.id,
                                avatarStyle = draftStyle.id,
                                avatarShape = draftShape,
                                avatarColor = draftColorId,
                                clearCustomAvatar = hasSavedCustomPhoto
                            )
                            repository.updateAgentAppearanceLocal(
                                agentId = agent.id,
                                avatarStyle = draftStyle.id,
                                avatarShape = draftShape,
                                avatarColor = draftColorId,
                                clearCustomAvatar = hasSavedCustomPhoto
                            )
                        } else if (hasSavedCustomPhoto) {
                            repository.clearAgentCustomAvatar(agent.id)
                        }
                    }
                    is DraftAvatarImage.Existing -> {
                        if (appearanceChanged) {
                            repository.api.saveBotProfileSingleWrite(
                                agentId = agent.id,
                                avatarStyle = draftStyle.id,
                                avatarShape = draftShape,
                                avatarColor = draftColorId,
                                clearCustomAvatar = false
                            )
                            repository.updateAgentAppearanceLocal(
                                agentId = agent.id,
                                avatarStyle = draftStyle.id,
                                avatarShape = draftShape,
                                avatarColor = draftColorId,
                                clearCustomAvatar = false
                            )
                        }
                    }
                }
                runCatching { repository.refreshHomeFromHost() }
            }

            result.onSuccess {
                isSaving = false
                haptics.confirm()
                val resetMsg = draftImage is DraftAvatarImage.Cleared && hasSavedCustomPhoto &&
                    (agent.isGroup || (draftStyle == BotAvatarStyle.defaultStyle && draftShape == "blob" && draftColorId == "blue"))
                if (resetMsg) {
                    if (agent.isGroup) {
                        onSaved("已恢复成员拼接头像", "Reset to members' avatars")
                    } else {
                        onSaved("已恢复默认头像", "Avatar reset to default")
                    }
                } else {
                    onSaved("头像已更新", "Avatar updated")
                }
            }.onFailure { err ->
                isSaving = false
                haptics.reject()
                val detail = err.detailMessage("")
                context.detailToast(
                    if (isZh) "头像保存失败${if (detail.isNotBlank()) ": $detail" else ""}"
                    else "Couldn't save avatar${if (detail.isNotBlank()) ": $detail" else ""}",
                    long = true
                )
            }
        }
    }

    Dialog(
        onDismissRequest = { requestClose() },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false
        )
    ) {
        val dialogView = LocalView.current
        val isDark = colors.isDark
        val useLightSystemBars = !isDark && pendingCropUri == null
        SideEffect {
            val dialogWindow = (dialogView.parent as? DialogWindowProvider)?.window
            if (dialogWindow != null) {
                WindowCompat.setDecorFitsSystemWindows(dialogWindow, false)
                val controller = WindowInsetsControllerCompat(dialogWindow, dialogView)
                controller.isAppearanceLightStatusBars = useLightSystemBars
                controller.isAppearanceLightNavigationBars = useLightSystemBars
            }
        }

        BackHandler(enabled = !isBusy) {
            if (pendingCropUri != null) {
                pendingCropUri = null
            } else {
                requestClose()
            }
        }

        Box(modifier = Modifier.fillMaxSize()) {
            Surface(
                modifier = Modifier.fillMaxSize(),
                color = colors.bgPaper
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .statusBarsPadding()
                        .navigationBarsPadding()
                ) {
                    // Top App Bar: [ < Back | "Avatar" | Done ]
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 10.dp)
                    ) {
                        CircleIconButton(
                            icon = Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = tr("返回", "Back"),
                            onClick = { requestClose() },
                            modifier = Modifier.align(Alignment.CenterStart)
                        )
                        Text(
                            text = tr("头像", "Avatar"),
                            color = colors.textPrimary,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.align(Alignment.Center)
                        )
                        Button(
                            enabled = isDirty && !isBusy && !isOpeningPicker,
                            onClick = {
                                commitChanges()
                            },
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            contentPadding = PaddingValues(horizontal = 20.dp, vertical = 10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.accent,
                                contentColor = colors.accentText,
                                disabledContainerColor = colors.accent.copy(alpha = 0.30f),
                                disabledContentColor = colors.accentText.copy(alpha = 0.70f)
                            ),
                            modifier = Modifier.align(Alignment.CenterEnd)
                        ) {
                            if (isSaving) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = colors.accentText
                                )
                            } else {
                                Text(
                                    text = tr("完成", "Done"),
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                            }
                        }
                    }

                    // Scrollable Content
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 16.dp),
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        Spacer(Modifier.height(6.dp))

                        // Centered Segmented Source Tabs (Bot | Generate | Upload)
                        val tabListDesc = tr("头像来源", "Avatar source")
                        RokBotSegmentedTabs(
                            items = availableTabs,
                            selectedIndex = availableTabs.indexOf(activeTab).coerceAtLeast(0),
                            onSelect = { idx ->
                                val nextTab = availableTabs[idx]
                                if (!isBusy && activeTab != nextTab) {
                                    activeTab = nextTab
                                }
                            },
                            labelProvider = { tab ->
                                when (tab) {
                                    AvatarEditorTab.BOT -> if (isZh) "形象" else "Bot"
                                    AvatarEditorTab.GENERATE -> if (isZh) "生成" else "Generate"
                                    AvatarEditorTab.UPLOAD -> if (isZh) "上传" else "Upload"
                                }
                            },
                            modifier = Modifier
                                .fillMaxWidth()
                                .semantics { contentDescription = tabListDesc }
                        )

                        Spacer(Modifier.height(22.dp))

                        // Hero Live Preview Stage (104dp)
                        AvatarHeroPreviewStage(
                            agent = agent,
                            allAgents = allAgents,
                            gatewayUrl = gatewayUrl,
                            existingCustomUrl = existingCustomUrl,
                            draftStyle = draftStyle,
                            draftShape = draftShape,
                            draftColor = draftPreviewColor,
                            draftImage = draftImage,
                            isGenerating = isGenerating
                        )

                        Spacer(Modifier.height(24.dp))

                        // Active Tab Pane
                        AnimatedContent(
                            targetState = activeTab,
                            transitionSpec = { fadeIn() togetherWith fadeOut() },
                            label = "avatar_editor_pane"
                        ) { tab ->
                            when (tab) {
                                AvatarEditorTab.BOT -> BotOrganicAvatarPane(
                                    draftStyle = draftStyle,
                                    draftShape = draftShape,
                                    draftColorId = draftColorId,
                                    draftColor = draftPreviewColor,
                                    enabled = !isBusy,
                                    canReset = !isAlreadyDefaultBot,
                                    onSelectStyle = { st ->
                                        haptics.tick()
                                        draftStyle = st
                                        replaceDraftImage(DraftAvatarImage.Cleared)
                                    },
                                    onSelectShape = { shapeKey ->
                                        haptics.tick()
                                        draftShape = shapeKey
                                        replaceDraftImage(DraftAvatarImage.Cleared)
                                    },
                                    onSelectColor = { colorId ->
                                        haptics.tick()
                                        draftColorId = colorId
                                        replaceDraftImage(DraftAvatarImage.Cleared)
                                    },
                                    onResetDefault = {
                                        haptics.tick()
                                        draftStyle = BotAvatarStyle.defaultStyle
                                        draftShape = "blob"
                                        draftColorId = "blue"
                                        replaceDraftImage(DraftAvatarImage.Cleared)
                                    }
                                )

                                AvatarEditorTab.GENERATE -> AvatarGeneratePane(
                                    prompt = prompt,
                                    onPromptChange = {
                                        prompt = it
                                        if (generateError != null) generateError = null
                                    },
                                    isGenerating = isGenerating,
                                    hasGeneratedOnce = hasGeneratedOnce,
                                    errorMessage = generateError,
                                    enabled = !isSaving,
                                    onSelectPreset = { presetPrompt ->
                                        haptics.tick()
                                        prompt = presetPrompt
                                        generateError = null
                                    },
                                    onGenerate = { runAiGeneration() }
                                )

                                AvatarEditorTab.UPLOAD -> AvatarUploadPane(
                                    isBusy = isBusy || isOpeningPicker,
                                    onChooseFromPhotos = { launchPhotoPicker() },
                                    onTakePhoto = { requestTakePhoto() }
                                )
                            }
                        }

                        // Group Reset Action below active pane
                        if (agent.isGroup) {
                            Spacer(Modifier.height(16.dp))
                            TextButton(
                                enabled = hasAnyCustomImage && !isBusy,
                                onClick = {
                                    haptics.tick()
                                    replaceDraftImage(DraftAvatarImage.Cleared)
                                }
                            ) {
                                Text(
                                    text = tr("恢复成员拼接头像", "Reset to members' avatars"),
                                    color = if (hasAnyCustomImage && !isBusy) colors.blueAccent else colors.textMuted,
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.Medium
                                )
                            }
                        }

                        Spacer(Modifier.height(28.dp))
                    }
                }
            }

            // Shared AdjustPhotoScreen Overlay after Photo Picker / Camera capture
            pendingCropUri?.let { cropUri ->
                AdjustPhotoScreen(
                    imageUri = cropUri,
                    shapeClipKey = if (agent.isGroup) null else draftShape,
                    onChooseAnother = {
                        pendingCropUri = null
                        launchPhotoPicker()
                    },
                    onDismiss = {
                        pendingCropUri = null
                    },
                    onConfirm = { pngBase64, previewBitmap ->
                        replaceDraftImage(DraftAvatarImage.NewImage(pngBase64, previewBitmap))
                        pendingCropUri = null
                    }
                )
            }
        }
    }

    if (showDiscardAlert) {
        AlertDialog(
            onDismissRequest = { showDiscardAlert = false },
            containerColor = colors.bgCard,
            title = {
                Text(
                    tr("放弃未保存的更改？", "Discard changes?"),
                    color = colors.textPrimary
                )
            },
            text = {
                Text(
                    tr("你的头像修改尚未保存，离开后将不会生效。", "Your avatar changes haven't been saved yet."),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showDiscardAlert = false
                    onDismiss()
                }) {
                    Text(tr("放弃", "Discard"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { showDiscardAlert = false }) {
                    Text(tr("继续编辑", "Keep editing"))
                }
            }
        )
    }

    if (showCameraPermissionDialog) {
        AlertDialog(
            onDismissRequest = { showCameraPermissionDialog = false },
            containerColor = colors.bgCard,
            title = {
                Text(
                    tr("相机权限未开启", "Camera access is off"),
                    color = colors.textPrimary
                )
            },
            text = {
                Text(
                    tr("请在系统设置中开启相机权限，以便拍照设置头像。", "Enable camera access in Settings to take photos."),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showCameraPermissionDialog = false
                    runCatching {
                        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                            data = Uri.fromParts("package", context.packageName, null)
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        context.startActivity(intent)
                    }
                }) {
                    Text(tr("打开相机设置", "Open Camera Settings"))
                }
            },
            dismissButton = {
                TextButton(onClick = { showCameraPermissionDialog = false }) {
                    Text(tr("取消", "Cancel"))
                }
            }
        )
    }
}

@Composable
private fun AvatarHeroPreviewStage(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    existingCustomUrl: String?,
    draftStyle: BotAvatarStyle,
    draftShape: String,
    draftColor: Color,
    draftImage: DraftAvatarImage,
    isGenerating: Boolean
) {
    val colors = RokBotPalette
    val stageSize = 104.dp
    val clipShape = remember(agent.isGroup, draftShape) {
        if (agent.isGroup) CircleShape else BotAvatarClipShape(draftShape)
    }
    val generatingDesc = tr("正在生成头像", "Generating avatar")

    Box(
        modifier = Modifier.size(stageSize),
        contentAlignment = Alignment.Center
    ) {
        if (isGenerating) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .clip(CircleShape)
                    .background(colors.bgSurface2)
                    .semantics { contentDescription = generatingDesc },
                contentAlignment = Alignment.Center
            ) {
                CircularProgressIndicator(
                    color = colors.textPrimary,
                    strokeWidth = 2.5.dp,
                    modifier = Modifier.size(28.dp)
                )
            }
        } else {
            when (draftImage) {
                is DraftAvatarImage.NewImage -> {
                    val imgBmp = remember(draftImage.previewBitmap) {
                        draftImage.previewBitmap.asImageBitmap()
                    }
                    Image(
                        bitmap = imgBmp,
                        contentDescription = tr("新头像预览", "New avatar preview"),
                        contentScale = ContentScale.Crop,
                        modifier = Modifier
                            .fillMaxSize()
                            .clip(clipShape)
                            .background(colors.bgSurface2)
                    )
                }

                is DraftAvatarImage.Existing -> {
                    if (!existingCustomUrl.isNullOrBlank()) {
                        val coilModel = rememberAvatarCoilModel(existingCustomUrl)
                        Box(modifier = Modifier.fillMaxSize()) {
                            if (agent.isGroup) {
                                AgentAvatar(
                                    agent = agent.copy(avatarUrl = null, avatarDataUrl = null, avatarVersion = null),
                                    allAgents = allAgents,
                                    gatewayUrl = gatewayUrl,
                                    size = stageSize,
                                    showRunningDot = false
                                )
                            } else {
                                RokBotLivingAvatar(
                                    id = "editor_bg_${agent.id}",
                                    style = draftStyle,
                                    shapeKey = draftShape,
                                    baseColor = draftColor,
                                    size = stageSize,
                                    isActive = true
                                )
                            }
                            if (coilModel != null) {
                                key(existingCustomUrl) {
                                    AsyncImage(
                                        model = coilModel,
                                        contentDescription = tr("当前头像预览", "Current avatar preview"),
                                        contentScale = ContentScale.Crop,
                                        modifier = Modifier
                                            .fillMaxSize()
                                            .clip(clipShape)
                                    )
                                }
                            }
                        }
                    } else if (agent.isGroup) {
                        AgentAvatar(
                            agent = agent.copy(avatarUrl = null, avatarDataUrl = null, avatarVersion = null),
                            allAgents = allAgents,
                            gatewayUrl = gatewayUrl,
                            size = stageSize,
                            showRunningDot = false
                        )
                    } else {
                        AnimatedContent(
                            targetState = draftStyle to draftShape,
                            transitionSpec = {
                                fadeIn(tween(220)) togetherWith fadeOut(tween(180))
                            },
                            label = "living_avatar_crossfade"
                        ) { (st, sh) ->
                            RokBotLivingAvatar(
                                id = "editor_live_${agent.id}",
                                style = st,
                                shapeKey = sh,
                                baseColor = draftColor,
                                size = stageSize,
                                isActive = true
                            )
                        }
                    }
                }

                is DraftAvatarImage.Cleared -> {
                    if (agent.isGroup) {
                        AgentAvatar(
                            agent = agent.copy(avatarUrl = null, avatarDataUrl = null, avatarVersion = null),
                            allAgents = allAgents,
                            gatewayUrl = gatewayUrl,
                            size = stageSize,
                            showRunningDot = false
                        )
                    } else {
                        AnimatedContent(
                            targetState = draftStyle to draftShape,
                            transitionSpec = {
                                fadeIn(tween(220)) togetherWith fadeOut(tween(180))
                            },
                            label = "cleared_avatar_crossfade"
                        ) { (st, sh) ->
                            RokBotLivingAvatar(
                                id = "editor_cleared_${agent.id}",
                                style = st,
                                shapeKey = sh,
                                baseColor = draftColor,
                                size = stageSize,
                                isActive = true
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BotOrganicAvatarPane(
    draftStyle: BotAvatarStyle,
    draftShape: String,
    draftColorId: String,
    draftColor: Color,
    enabled: Boolean,
    canReset: Boolean,
    onSelectStyle: (BotAvatarStyle) -> Unit,
    onSelectShape: (String) -> Unit,
    onSelectColor: (String) -> Unit,
    onResetDefault: () -> Unit
) {
    val colors = RokBotPalette

    InsetGroup {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 14.dp, bottom = 4.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            // RokBot Signature 5 Living Styles horizontal strip (orb #1 official default)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .holdBackSwipeWhileDragging()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                BotAvatarStyle.all.forEach { st ->
                    val selected = st == draftStyle
                    Surface(
                        onClick = { onSelectStyle(st) },
                        enabled = enabled,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = if (selected) colors.bgSurface2 else Color.Transparent,
                        border = BorderStroke(
                            width = if (selected) 1.5.dp else 1.dp,
                            color = if (selected) colors.textPrimary.copy(alpha = 0.45f) else colors.border
                        )
                    ) {
                        Row(
                            modifier = Modifier.padding(start = 6.dp, end = 10.dp, top = 5.dp, bottom = 5.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            RokBotLivingAvatar(
                                id = "style_chip_${st.id}",
                                style = st,
                                shapeKey = draftShape,
                                baseColor = draftColor,
                                size = 22.dp
                            )
                            Spacer(Modifier.width(6.dp))
                            Text(
                                text = tr(st.nameZh, st.nameEn),
                                color = if (selected) colors.textPrimary else colors.textSecondary,
                                fontSize = 12.sp,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal
                            )
                        }
                    }
                }
            }

            Spacer(Modifier.height(16.dp))

            // 14 Organic Shapes in 4 + 5 + 5 centered grid (1:1 ref-10c)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                AVATAR_SHAPE_ROWS.forEach { rowShapes ->
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        rowShapes.forEach { entry ->
                            val selected = draftShape == entry.id
                            val shapeDesc = tr(entry.labelZh, entry.labelEn)
                            Box(
                                modifier = Modifier
                                    .size(50.dp)
                                    .clip(RoundedCornerShape(16.dp))
                                    .then(
                                        if (selected) {
                                            Modifier.border(
                                                width = 2.dp,
                                                color = colors.textMuted.copy(alpha = 0.65f),
                                                shape = RoundedCornerShape(16.dp)
                                            )
                                        } else {
                                            Modifier
                                        }
                                    )
                                    .clickable(enabled = enabled) { onSelectShape(entry.id) }
                                    .semantics { contentDescription = shapeDesc },
                                contentAlignment = Alignment.Center
                            ) {
                                RokBotLivingAvatar(
                                    id = "shape_pick_${entry.id}",
                                    style = draftStyle,
                                    shapeKey = entry.id,
                                    baseColor = draftColor,
                                    size = 38.dp
                                )
                            }
                        }
                    }
                }
            }

            Spacer(Modifier.height(18.dp))

            // 12 Canonical Color Swatches in 2×6 grid (1:1 ref-10c)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                AVATAR_COLOR_ROWS.forEach { rowColorIds ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        rowColorIds.forEach { colorId ->
                            val swatch = AvatarHelpers.swatchFor(colorId) ?: return@forEach
                            ColorSwatchCell(
                                swatch = swatch,
                                selected = draftColorId == swatch.id,
                                enabled = enabled,
                                onClick = { onSelectColor(swatch.id) }
                            )
                        }
                    }
                }
            }

            Spacer(Modifier.height(14.dp))

            // Hairline divider + Reset to default row (1:1 ref-10c)
            HorizontalDivider(
                modifier = Modifier.padding(horizontal = 16.dp),
                thickness = RokBotSize.divider,
                color = colors.border
            )

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .defaultMinSize(minHeight = 50.dp)
                    .clickable(enabled = enabled && canReset, onClick = onResetDefault)
                    .padding(horizontal = 18.dp, vertical = 12.dp)
                    .alpha(if (canReset && enabled) 1f else 0.38f),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = tr("恢复默认", "Reset to default"),
                    color = colors.blueAccent,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.Normal
                )
            }
        }
    }
}

@Composable
private fun ColorSwatchCell(
    swatch: AvatarColorSwatch,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val fill = if (colors.isDark) swatch.darkColor else swatch.color
    val checkTint = if (fill.luminance() > 0.65f) Color.Black else Color.White
    val desc = tr(swatch.labelZh, swatch.labelEn)

    Box(
        modifier = Modifier
            .size(44.dp)
            .clip(CircleShape)
            .clickable(enabled = enabled, onClick = onClick)
            .semantics { contentDescription = desc },
        contentAlignment = Alignment.Center
    ) {
        if (selected) {
            Box(
                modifier = Modifier
                    .size(38.dp)
                    .border(
                        width = 2.dp,
                        color = colors.textMuted.copy(alpha = 0.72f),
                        shape = CircleShape
                    )
            )
        }
        Box(
            modifier = Modifier
                .size(28.dp)
                .clip(CircleShape)
                .background(fill)
                .then(
                    if (swatch.id == "black" && colors.isDark) {
                        Modifier.border(1.dp, colors.border, CircleShape)
                    } else {
                        Modifier
                    }
                ),
            contentAlignment = Alignment.Center
        ) {
            if (selected) {
                Icon(
                    imageVector = Icons.Rounded.Check,
                    contentDescription = null,
                    tint = checkTint,
                    modifier = Modifier.size(15.dp)
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AvatarGeneratePane(
    prompt: String,
    onPromptChange: (String) -> Unit,
    isGenerating: Boolean,
    hasGeneratedOnce: Boolean,
    errorMessage: String?,
    enabled: Boolean,
    onSelectPreset: (String) -> Unit,
    onGenerate: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val presets = remember(isZh) {
        if (isZh) {
            listOf(
                "赛博工程师" to "赛博工程师，霓虹蓝紫光影，极简头像",
                "星空猫咪" to "星空猫咪，柔和夜空星云背景，可爱扁平插画",
                "温暖柴犬" to "温暖柴犬，暖橙阳光配色，圆润现代图标",
                "极简几何" to "极简几何，清新高级渐变立体图形"
            )
        } else {
            listOf(
                "Cyber Engineer" to "Cyber engineer portrait, neon blue violet lighting, clean avatar",
                "Starry Cat" to "Starry cat in soft nebula night sky, cute modern flat illustration",
                "Warm Shiba" to "Warm shiba inu dog, sunny amber palette, clean rounded emblem",
                "Minimal Geo" to "Minimal geometric 3D gradient emblem, crisp modern avatar"
            )
        }
    }
    val canGenerate = prompt.trim().isNotEmpty() && !isGenerating && enabled

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        // Soft gray rounded multiline box matching ref-10b
        TextField(
            value = prompt,
            onValueChange = { onPromptChange(it.take(500)) },
            placeholder = {
                Text(
                    text = tr("描述你想要的头像…", "Describe your avatar..."),
                    color = colors.textMuted,
                    fontSize = 15.sp
                )
            },
            enabled = !isGenerating && enabled,
            minLines = 4,
            maxLines = 6,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Go),
            keyboardActions = KeyboardActions(onGo = { if (canGenerate) onGenerate() }),
            shape = RoundedCornerShape(20.dp),
            colors = TextFieldDefaults.colors(
                focusedContainerColor = colors.bgSurface2,
                unfocusedContainerColor = colors.bgSurface2,
                disabledContainerColor = colors.bgSurface2.copy(alpha = 0.65f),
                focusedIndicatorColor = Color.Transparent,
                unfocusedIndicatorColor = Color.Transparent,
                disabledIndicatorColor = Color.Transparent,
                focusedTextColor = colors.textPrimary,
                unfocusedTextColor = colors.textPrimary
            ),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 112.dp)
        )

        // 4 Quick Preset Chips
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            presets.forEach { (label, fullPrompt) ->
                val active = prompt.trim() == fullPrompt
                Surface(
                    onClick = { onSelectPreset(fullPrompt) },
                    enabled = !isGenerating && enabled,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = if (active) colors.accent else colors.bgCard,
                    border = BorderStroke(RokBotSize.border, if (active) colors.accent else colors.border)
                ) {
                    Text(
                        text = label,
                        color = if (active) colors.accentText else colors.textPrimary,
                        fontSize = 13.sp,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                    )
                }
            }
        }

        if (!errorMessage.isNullOrBlank()) {
            Text(
                text = errorMessage,
                color = colors.danger,
                fontSize = 13.sp,
                lineHeight = 18.sp,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 4.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite }
            )
        }

        // Full-width Generate / Try again pill button matching ref-10b
        val useSecondaryStyle = hasGeneratedOnce && !isGenerating
        Button(
            enabled = canGenerate,
            onClick = onGenerate,
            shape = RoundedCornerShape(RokBotRadius.pill),
            colors = if (useSecondaryStyle) {
                ButtonDefaults.buttonColors(
                    containerColor = colors.bgSurface2,
                    contentColor = colors.textPrimary,
                    disabledContainerColor = colors.bgSurface2.copy(alpha = 0.6f),
                    disabledContentColor = colors.textMuted
                )
            } else {
                ButtonDefaults.buttonColors(
                    containerColor = colors.accent,
                    contentColor = colors.accentText,
                    disabledContainerColor = colors.bgSurface2,
                    disabledContentColor = colors.textMuted
                )
            },
            modifier = Modifier
                .fillMaxWidth()
                .height(50.dp)
        ) {
            if (isGenerating) {
                CircularProgressIndicator(
                    modifier = Modifier.size(18.dp),
                    strokeWidth = 2.dp,
                    color = colors.textMuted
                )
                Spacer(Modifier.width(10.dp))
                Text(
                    text = tr("生成中…", "Generating…"),
                    fontSize = 16.sp,
                    fontWeight = FontWeight.Medium
                )
            } else {
                Text(
                    text = if (hasGeneratedOnce) tr("换一张", "Try again") else tr("生成", "Generate"),
                    fontSize = 16.sp,
                    fontWeight = FontWeight.Medium
                )
            }
        }
    }
}

@Composable
private fun AvatarUploadPane(
    isBusy: Boolean,
    onChooseFromPhotos: () -> Unit,
    onTakePhoto: () -> Unit
) {
    val colors = RokBotPalette

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        InsetGroup {
            InsetNavRow(
                title = tr("从相册选择", "Choose from Photos"),
                leadingIcon = Icons.Rounded.Image,
                enabled = !isBusy,
                onClick = onChooseFromPhotos
            )
            InsetDivider()
            InsetNavRow(
                title = tr("拍照", "Take photo"),
                leadingIcon = Icons.Rounded.PhotoCamera,
                enabled = !isBusy,
                onClick = onTakePhoto
            )
        }
        Text(
            text = tr("支持最大 25 MB 的图片，选择后可裁剪调整。", "Images up to 25 MB. You can crop it next."),
            color = colors.textMuted,
            fontSize = 13.sp,
            textAlign = TextAlign.Start,
            modifier = Modifier.padding(horizontal = 8.dp)
        )
    }
}

private class AvatarGenerateUiException(val userMessage: String) : Exception(userMessage)

private fun resolveInitialColorId(agent: AgentSummary): String {
    AvatarHelpers.canonicalColorId(agent.avatarColor)?.let { return it }
    val fallbackColor = AvatarHelpers.parseColor(agent.avatarColor) ?: AvatarHelpers.colorFor(agent.id)
    return AvatarHelpers.canonicalColorId(colorToProfileHex(fallbackColor)) ?: "blue"
}

private fun classifyAvatarGenerateResponseError(resp: AvatarGenerateResponse, isZh: Boolean): String {
    val parsed = resp.parsedError
    val verbatim = resp.errorMessage?.takeIf { it.isNotBlank() }
    val statusCode = parsed?.providerStatusCode
    val code = parsed?.code?.lowercase().orEmpty()
    return when {
        resp.isModelRestricted || code.contains("not-configured") || code.contains("not_configured") -> {
            verbatim ?: if (isZh) {
                "尚未配置图片生成模型，请在 Host 管理后台的媒体服务中设置默认生图模型。"
            } else {
                "Image generation is not configured. Set a default image model under Media services in the Host admin."
            }
        }
        resp.isContentSafetyBlocked || code.contains("safety") || code.contains("policy") -> {
            if (isZh) {
                "图片服务根据内容安全策略拒绝了此描述，请换一种表达再试。"
            } else {
                "The image provider declined this description under its content policy. Try describing the look in your own words."
            }
        }
        statusCode == 429 || statusCode == 503 || code.contains("busy") || code.contains("unavailable") -> {
            if (isZh) {
                "图片生成服务暂时繁忙，请稍后再试。"
            } else {
                "The image provider isn't available right now. Try again in a moment."
            }
        }
        statusCode == 400 || code.contains("rejected") -> {
            verbatim ?: if (isZh) {
                "图片服务未能接受此描述，请调整描述后重试。"
            } else {
                "The image provider rejected this description. Try rewording it."
            }
        }
        verbatim != null -> verbatim
        else -> if (isZh) "头像生成失败，请重试。" else "Couldn't generate an avatar. Try again."
    }
}

private fun classifyAvatarGenerateThrowable(err: Throwable, isZh: Boolean): String {
    if (err is SocketTimeoutException) {
        return if (isZh) "头像生成超时，请稍后再试。" else "Avatar generation timed out. Try again later."
    }
    if (err is HostHttpException) {
        val msg = err.message?.takeIf { it.isNotBlank() }
        return when (err.statusCode) {
            429, 503 -> if (isZh) "图片生成服务暂时繁忙，请稍后再试。" else "The image provider isn't available right now. Try again in a moment."
            504 -> if (isZh) "头像生成超时，请稍后再试。" else "Avatar generation timed out. Try again later."
            else -> msg ?: if (isZh) "头像生成失败，请重试。" else "Couldn't generate an avatar. Try again."
        }
    }
    val msg = err.message?.takeIf { it.isNotBlank() }
    return msg ?: if (isZh) "头像生成失败，请重试。" else "Couldn't generate an avatar. Try again."
}
