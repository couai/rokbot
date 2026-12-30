package dev.rokbot.app.ui.components

import android.util.Base64
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.SpringSpec
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.unit.IntOffset
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.node.CompositionLocalConsumerModifierNode
import androidx.compose.ui.node.LayoutModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.currentValueOf
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.unit.Constraints
import coil3.SingletonImageLoader
import coil3.memory.MemoryCache
import dev.rokbot.app.ui.chat.fastStringFingerprint
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.app.ui.theme.LocalReducedMotion
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotMotion
import dev.rokbot.design.tokens.RokBotPad
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.RokBotType
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import dev.rokbot.nativeapp.RokBotAvatarManager
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

val LocalAvatarStyle = staticCompositionLocalOf { BotAvatarStyle.defaultStyle }

fun Modifier.rokBotSoftShadow(
    shapeRadiusDp: Dp = 22.dp,
    isCircle: Boolean = false,
    offsetY: Dp = 4.dp,
    blurRadius: Dp = 22.dp,
    alpha: Float = 0.07f
): Modifier {
    val clampedAlpha = alpha.coerceIn(0f, 1f)
    if (clampedAlpha <= 0f || blurRadius <= 0.dp) return this
    val elevation = (blurRadius * 0.45f).coerceAtMost(12.dp)
    val shape = if (isCircle) CircleShape else RoundedCornerShape(shapeRadiusDp)
    val tint = Color.Black.copy(alpha = (clampedAlpha * 2.2f).coerceIn(0f, 0.35f))
    return this.shadow(
        elevation = elevation,
        shape = shape,
        clip = false,
        ambientColor = tint,
        spotColor = tint
    )
}

@Composable
fun CircleIconButton(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = RokBotPalette.textPrimary,
    size: Dp = RokBotSize.circleButton,
    badgeCount: Int = 0
) {
    val colors = RokBotPalette
    val interactionSource = remember { MutableInteractionSource() }
    Box(
        modifier = modifier
            .sizeIn(minWidth = RokBotSize.minTouchTarget, minHeight = RokBotSize.minTouchTarget)
            .semantics { this.contentDescription = contentDescription },
        contentAlignment = Alignment.Center
    ) {
        Surface(
            onClick = onClick,
            interactionSource = interactionSource,
            shape = CircleShape,
            color = colors.glassSurface,
            border = BorderStroke(1.dp, colors.glassStroke),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier
                .size(size)
                .rokBotPressScale(pressedScale = 0.95f, interactionSource = interactionSource)
                .rokBotSoftShadow(isCircle = true)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = tint,
                    modifier = Modifier.size(20.dp)
                )
            }
        }
        if (badgeCount > 0) {
            Box(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(4.dp)
                    .size(16.dp)
                    .clip(CircleShape)
                    .background(colors.warning),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = if (badgeCount > 9) "9+" else badgeCount.toString(),
                    color = Color.White,
                    fontSize = 9.sp,
                    fontWeight = FontWeight.Bold
                )
            }
        }
    }
}

@Composable
fun AgentAvatar(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    size: Dp = RokBotSize.listAvatar,
    showRunningDot: Boolean = false,
    dimmed: Boolean = false,
    livingState: BotLivingState? = null,
    pokeTrigger: Int = 0,
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    val globalStyle = LocalAvatarStyle.current
    val resolvedGlobal = remember(globalStyle) {
        globalStyle
    }
    val effectiveStyle = BotAvatarStyle.fromId(
        agent.avatarStyle?.takeIf { it.isNotBlank() } ?: resolvedGlobal.id.ifBlank { RokBotAvatarManager.getStyle(context) }
    )
    val alpha = if (dimmed) 0.6f else 1f
    val isActive = showRunningDot || agent.isRunning || agent.isComposingMessage

    Box(modifier = modifier.size(size)) {
        val customAvatarUrl = remember(agent.id, agent.avatarUrl, agent.avatarDataUrl, agent.avatarVersion, gatewayUrl) {
            resolveAvatarUrl(agent, gatewayUrl)
        }
        val stableCacheKey = remember(agent.id, agent.avatarVersion, customAvatarUrl) {
            buildStableAvatarCacheKey(agent.id, agent.avatarVersion, customAvatarUrl)
        }
        val isGroupMosaic = agent.isGroup && agent.memberIds.isNotEmpty()
        val members = remember(agent.isGroup, agent.memberIds, allAgents) {
            if (isGroupMosaic) agent.memberIds.take(4).mapNotNull { id -> allAgents.find { it.id == id } }
            else emptyList()
        }
        Box(
            modifier = Modifier
                .fillMaxSize()
                .alpha(alpha)
                .then(if (agent.isGroup && (members.size >= 2 || !customAvatarUrl.isNullOrBlank())) Modifier.clip(CircleShape) else Modifier)
        ) {
            if (agent.isGroup && !customAvatarUrl.isNullOrBlank()) {
                val coilModel = rememberAvatarCoilModel(customAvatarUrl)
                val context = LocalContext.current
                val memKey = remember(customAvatarUrl, stableCacheKey) {
                    stableCacheKey ?: avatarDataMemKey(customAvatarUrl)
                }
                var customLoaded by remember(customAvatarUrl, memKey) {
                    mutableStateOf(
                        SingletonImageLoader.get(context).memoryCache?.get(MemoryCache.Key(memKey)) != null
                    )
                }
                if (!customLoaded) {
                    if (members.size >= 2) {
                        GroupAvatarMosaic(
                            members = members,
                            gatewayUrl = gatewayUrl,
                            fallbackStyle = effectiveStyle,
                            size = size,
                            dimmed = dimmed
                        )
                    } else {
                        SingleAvatarCore(
                            id = agent.id,
                            name = agent.name,
                            avatarUrl = null,
                            size = size
                        )
                    }
                }
                if (coilModel != null) {
                    RetryableAvatarAsyncImage(
                        avatarUrl = customAvatarUrl,
                        coilModel = coilModel,
                        stableCacheKey = stableCacheKey,
                        size = size,
                        dimmed = dimmed,
                        onLoadedChange = { customLoaded = it },
                        modifier = Modifier
                            .fillMaxSize()
                            .clip(CircleShape)
                    )
                }
            } else if (members.size >= 2) {
                GroupAvatarMosaic(
                    members = members,
                    gatewayUrl = gatewayUrl,
                    fallbackStyle = effectiveStyle,
                    size = size,
                    dimmed = dimmed
                )
            } else {
                BotAvatarLeaf(
                    agent = agent,
                    avatarUrl = customAvatarUrl,
                    style = effectiveStyle,
                    size = size,
                    isActive = isActive,
                    dimmed = dimmed,
                    livingState = livingState,
                    pokeTrigger = pokeTrigger
                )
            }
        }

        if (showRunningDot) {
            RunningStatusDot(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .offset(x = 1.dp, y = 1.dp)
            )
        }
    }
}

/**
 * Clips custom uploaded or AI-generated Bot avatars cleanly to the Bot's canonical organic silhouette.
 */
class BotAvatarClipShape(private val shapeKey: String) : Shape {
    override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline {
        val s = minOf(size.width, size.height)
        if (s <= 0f) return Outline.Rectangle(Rect.Zero)
        return Outline.Generic(buildCanonicalShapePath(shapeKey, s))
    }
}

private val avatarDataUriByteCache = object : android.util.LruCache<String, ByteArray>(4 * 1024 * 1024) {
    override fun sizeOf(key: String, value: ByteArray): Int = value.size
}

internal fun clearAvatarDataUriByteCache() {
    synchronized(avatarDataUriByteCache) { avatarDataUriByteCache.evictAll() }
}

internal fun avatarDataMemKey(source: String): String {
    return "avatar_mem:${source.length}:${fastStringFingerprint(source)}"
}

@Composable
internal fun rememberAvatarCoilModel(source: String?): Any? {
    if (source.isNullOrBlank()) return null
    val isBase64Data = remember(source) { source.startsWith("data:") && source.contains(";base64,") }
    if (!isBase64Data) return source
    val cacheKey = remember(source) { avatarDataMemKey(source) }
    val cached = remember(cacheKey) { synchronized(avatarDataUriByteCache) { avatarDataUriByteCache.get(cacheKey) } }
    var decodedBytes by remember(cacheKey) { mutableStateOf(cached) }
    LaunchedEffect(cacheKey, source) {
        if (decodedBytes != null) return@LaunchedEffect
        val decoded = withContext(Dispatchers.Default) {
            val b64 = source.substringAfter(";base64,")
            runCatching { Base64.decode(b64, Base64.DEFAULT) }.getOrNull()
        }
        if (decoded != null) {
            synchronized(avatarDataUriByteCache) {
                avatarDataUriByteCache.put(cacheKey, decoded)
            }
            decodedBytes = decoded
        }
    }
    return decodedBytes
}

@Composable
fun OverlappingGroupAvatars(
    members: List<AgentSummary>,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    avatarSize: Dp = 24.dp,
    maxShown: Int = 3,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val shown = members.take(maxShown)
    if (shown.isEmpty()) return
    val step = avatarSize * 0.64f
    val totalWidth = avatarSize + step * (shown.size - 1)
    Box(
        modifier = modifier
            .width(totalWidth)
            .height(avatarSize),
        contentAlignment = Alignment.CenterStart
    ) {
        shown.forEachIndexed { idx, member ->
            Box(
                modifier = Modifier
                    .offset(x = step * idx)
                    .size(avatarSize)
                    .clip(CircleShape)
                    .background(colors.bgCard)
                    .padding(1.5.dp),
                contentAlignment = Alignment.Center
            ) {
                AgentAvatar(
                    agent = member,
                    allAgents = allAgents,
                    gatewayUrl = gatewayUrl,
                    size = avatarSize - 3.dp
                )
            }
        }
    }
}

internal fun buildStableAvatarCacheKey(
    agentId: String,
    avatarVersion: String?,
    resolvedUrl: String?
): String? {
    if (agentId.isBlank() || resolvedUrl.isNullOrBlank() || resolvedUrl.startsWith("data:")) {
        return null
    }
    val version = avatarVersion?.trim()?.takeIf { it.isNotEmpty() && it != "0" }
    if (version != null) {
        return "bot_avatar:$agentId:v:$version"
    }
    val pathAndQuery = runCatching {
        val uri = java.net.URI(resolvedUrl)
        val path = uri.rawPath.orEmpty()
        val query = uri.rawQuery?.takeIf { it.isNotEmpty() }?.let { "?$it" }.orEmpty()
        "$path$query"
    }.getOrNull()?.takeIf { it.isNotBlank() } ?: return null
    return "bot_avatar:$agentId:$pathAndQuery"
}

@Composable
private fun RetryableAvatarAsyncImage(
    avatarUrl: String,
    coilModel: Any,
    stableCacheKey: String?,
    size: Dp,
    dimmed: Boolean,
    onLoadedChange: (Boolean) -> Unit = {},
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    val sizePx = with(androidx.compose.ui.platform.LocalDensity.current) { size.roundToPx().coerceAtLeast(32) }
    var loadFailed by remember(avatarUrl) { mutableStateOf(false) }
    var retryEpoch by remember(avatarUrl) { mutableIntStateOf(0) }
    LaunchedEffect(dimmed, loadFailed, avatarUrl) {
        if (loadFailed && !dimmed && avatarUrl.isNotBlank()) {
            delay(300L)
            loadFailed = false
            retryEpoch++
        }
    }
    val memKey = remember(avatarUrl, stableCacheKey) { stableCacheKey ?: avatarDataMemKey(avatarUrl) }
    val requestModel = remember(coilModel, memKey, sizePx, retryEpoch, context) {
        val b = ImageRequest.Builder(context)
            .data(coilModel)
            .size(sizePx, sizePx)
            .memoryCacheKey(memKey)
        if (coilModel !is ByteArray && stableCacheKey != null) {
            b.diskCacheKey(stableCacheKey)
        }
        b.build()
    }
    key(avatarUrl, retryEpoch) {
        AsyncImage(
            model = requestModel,
            contentDescription = null,
            contentScale = ContentScale.Crop,
            onSuccess = {
                loadFailed = false
                onLoadedChange(true)
            },
            onError = {
                loadFailed = true
                onLoadedChange(false)
            },
            modifier = modifier
        )
    }
}

@Composable
private fun BotAvatarLeaf(
    agent: AgentSummary,
    avatarUrl: String?,
    style: BotAvatarStyle,
    size: Dp,
    isActive: Boolean,
    dimmed: Boolean = false,
    livingState: BotLivingState? = null,
    pokeTrigger: Int = 0
) {
    val baseColor = remember(agent.id, agent.avatarColor) {
        parseAgentColor(agent.avatarColor) ?: AvatarHelpers.colorFor(agent.id)
    }
    val shapeKey = remember(agent.id, agent.avatarShape) {
        resolveShapeKey(agent.id, agent.avatarShape)
    }
    val reducedMotion = LocalReducedMotion.current
    val shouldWiggle = !reducedMotion && (
        isActive ||
            livingState == BotLivingState.WORKING ||
            livingState == BotLivingState.THINKING ||
            livingState == BotLivingState.STREAMING
        )
    val wigglePhaseState: State<Float>? = if (shouldWiggle) {
        val transition = rememberInfiniteTransition(label = "avatar_wiggle_${agent.id}")
        transition.animateFloat(
            initialValue = 0f,
            targetValue = (2.0 * kotlin.math.PI).toFloat(),
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1150, easing = LinearEasing),
                repeatMode = RepeatMode.Restart
            ),
            label = "wiggle_phase"
        )
    } else {
        null
    }
    val coilModel = rememberAvatarCoilModel(avatarUrl)
    val stableCacheKey = remember(agent.id, agent.avatarVersion, avatarUrl) {
        buildStableAvatarCacheKey(agent.id, agent.avatarVersion, avatarUrl)
    }
    val hasRemoteAvatar = !avatarUrl.isNullOrBlank() && coilModel != null
    val context = LocalContext.current
    val memKey = remember(avatarUrl, stableCacheKey) {
        avatarUrl?.let { stableCacheKey ?: avatarDataMemKey(it) }
    }
    var remoteLoaded by remember(avatarUrl, memKey) {
        mutableStateOf(
            memKey != null && SingletonImageLoader.get(context).memoryCache?.get(MemoryCache.Key(memKey)) != null
        )
    }
    Box(
        modifier = Modifier
            .fillMaxSize()
            .then(
                if (shouldWiggle) {
                    Modifier.graphicsLayer {
                        val wigglePhase = wigglePhaseState?.value ?: 0f
                        val s = kotlin.math.sin(wigglePhase.toDouble()).toFloat()
                        val s2 = kotlin.math.sin((wigglePhase * 2f).toDouble()).toFloat()
                        rotationZ = s * 6.5f
                        translationY = -kotlin.math.abs(s) * (this.size.minDimension * 0.045f)
                        scaleX = 1f + s2 * 0.035f
                        scaleY = 1f - s2 * 0.035f
                    }
                } else {
                    Modifier
                }
            )
    ) {
        if (!hasRemoteAvatar || !remoteLoaded) {
            RokBotLivingAvatar(
                id = agent.id,
                style = style,
                shapeKey = shapeKey,
                baseColor = baseColor,
                size = size,
                isActive = isActive,
                livingState = livingState,
                pokeTrigger = pokeTrigger,
                animateIdleOrb = false,
                modifier = Modifier.fillMaxSize()
            )
        }
        if (hasRemoteAvatar && avatarUrl != null && coilModel != null) {
            RetryableAvatarAsyncImage(
                avatarUrl = avatarUrl,
                coilModel = coilModel,
                stableCacheKey = stableCacheKey,
                size = size,
                dimmed = dimmed,
                onLoadedChange = { remoteLoaded = it },
                modifier = Modifier
                    .fillMaxSize()
                    .clip(CircleShape)
            )
        }
    }
}

private fun parseAgentColor(raw: String?): Color? = AvatarHelpers.parseColor(raw)

private fun resolveShapeKey(id: String, rawShape: String?): String {
    val clean = rawShape?.trim()?.lowercase().orEmpty()
    if (clean.isNotEmpty()) {
        return normalizeShapeKey(clean)
    }
    val shapes = listOf("blob", "cloud", "hex", "heart")
    return shapes[kotlin.math.abs(id.hashCode()) % shapes.size]
}

@Composable
fun SingleAvatarCore(
    id: String,
    name: String,
    avatarUrl: String?,
    size: Dp,
    modifier: Modifier = Modifier
) {
    val bgColor = AvatarHelpers.colorFor(id)
    val initials = AvatarHelpers.initials(name)
    Box(
        modifier = modifier
            .fillMaxSize()
            .background(bgColor),
        contentAlignment = Alignment.Center
    ) {
        Text(
            text = initials,
            color = Color.White,
            fontSize = (size.value * 0.38f).sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1
        )
        if (!avatarUrl.isNullOrBlank()) {
            val coilModel = rememberAvatarCoilModel(avatarUrl)
            if (coilModel != null) {
                RetryableAvatarAsyncImage(
                    avatarUrl = avatarUrl,
                    coilModel = coilModel,
                    stableCacheKey = null,
                    size = size,
                    dimmed = false,
                    modifier = Modifier.fillMaxSize()
                )
            }
        }
    }
}

@Composable
private fun GroupAvatarMosaic(
    members: List<AgentSummary>,
    gatewayUrl: String?,
    fallbackStyle: BotAvatarStyle,
    size: Dp,
    dimmed: Boolean = false
) {
    val colors = RokBotPalette
    val shown = members.take(4)
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.bgSurface2),
        verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        if (shown.size <= 2) {
            val cellSize = (size * 0.43f).coerceAtLeast(10.dp)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically
            ) {
                shown.forEach { m ->
                    val memberAvatarUrl = remember(m.id, m.avatarUrl, m.avatarDataUrl, m.avatarVersion, gatewayUrl) {
                        resolveAvatarUrl(m, gatewayUrl)
                    }
                    Box(modifier = Modifier.size(cellSize), contentAlignment = Alignment.Center) {
                        BotAvatarLeaf(
                            agent = m,
                            avatarUrl = memberAvatarUrl,
                            style = BotAvatarStyle.fromId(m.avatarStyle ?: fallbackStyle.id),
                            size = cellSize,
                            isActive = false,
                            dimmed = dimmed
                        )
                    }
                }
            }
        } else {
            val cellSize = (size * 0.40f).coerceAtLeast(9.dp)
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically
            ) {
                shown.take(2).forEach { m ->
                    val memberAvatarUrl = remember(m.id, m.avatarUrl, m.avatarDataUrl, m.avatarVersion, gatewayUrl) {
                        resolveAvatarUrl(m, gatewayUrl)
                    }
                    Box(modifier = Modifier.size(cellSize), contentAlignment = Alignment.Center) {
                        BotAvatarLeaf(
                            agent = m,
                            avatarUrl = memberAvatarUrl,
                            style = BotAvatarStyle.fromId(m.avatarStyle ?: fallbackStyle.id),
                            size = cellSize,
                            isActive = false,
                            dimmed = dimmed
                        )
                    }
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically
            ) {
                shown.drop(2).forEach { m ->
                    val memberAvatarUrl = remember(m.id, m.avatarUrl, m.avatarDataUrl, m.avatarVersion, gatewayUrl) {
                        resolveAvatarUrl(m, gatewayUrl)
                    }
                    Box(modifier = Modifier.size(cellSize), contentAlignment = Alignment.Center) {
                        BotAvatarLeaf(
                            agent = m,
                            avatarUrl = memberAvatarUrl,
                            style = BotAvatarStyle.fromId(m.avatarStyle ?: fallbackStyle.id),
                            size = cellSize,
                            isActive = false,
                            dimmed = dimmed
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun RunningStatusDot(modifier: Modifier = Modifier) {
    val colors = RokBotPalette
    val reducedMotion = LocalReducedMotion.current
    val alphaState: State<Float>? = if (!reducedMotion) {
        val transition = rememberInfiniteTransition(label = "running_pulse")
        transition.animateFloat(
            initialValue = 1f,
            targetValue = 0.45f,
            animationSpec = infiniteRepeatable(
                animation = tween(900),
                repeatMode = RepeatMode.Reverse
            ),
            label = "running_alpha"
        )
    } else {
        null
    }

    Box(
        modifier = modifier
            .size(RokBotSize.statusDot)
            .clip(CircleShape)
            .background(colors.bgPaper)
            .padding(RokBotSize.statusDotRing)
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer { alpha = alphaState?.value ?: 1f }
                .clip(CircleShape)
                .background(colors.success)
        )
    }
}

fun selectEffectiveHttpGatewayUrl(liveGatewayUrl: String?, storedGatewayUrl: String?): String? {
    val live = liveGatewayUrl?.trim()?.trimEnd('/')
    if (!live.isNullOrEmpty() && (live.startsWith("http://", ignoreCase = true) || live.startsWith("https://", ignoreCase = true))) {
        return live
    }
    val stored = storedGatewayUrl?.trim()?.trimEnd('/')
    if (!stored.isNullOrEmpty() && (stored.startsWith("http://", ignoreCase = true) || stored.startsWith("https://", ignoreCase = true))) {
        return stored
    }
    return null
}

fun resolveAvatarUrl(agent: AgentSummary, gatewayUrl: String?): String? {
    val dataUrl = agent.avatarDataUrl?.trim()?.takeIf { it.isNotEmpty() }
    if (dataUrl != null) return dataUrl
    val version = agent.avatarVersion?.trim()?.takeIf { it.isNotEmpty() && it != "0" }
    val raw = agent.avatarUrl?.trim()?.takeIf { it.isNotEmpty() }
    if (raw != null) {
        val resolved = when {
            raw.startsWith("http://", ignoreCase = true) ||
                raw.startsWith("https://", ignoreCase = true) ||
                raw.startsWith("data:", ignoreCase = true) -> raw
            else -> {
                val base = selectEffectiveHttpGatewayUrl(gatewayUrl, null) ?: return null
                val path = if (raw.startsWith("/")) raw else "/$raw"
                "$base$path"
            }
        }
        if (version != null && !resolved.startsWith("data:", ignoreCase = true) && !resolved.contains("v=")) {
            val sep = if (resolved.contains("?")) "&" else "?"
            val encodedVer = java.net.URLEncoder.encode(version, "UTF-8").replace("+", "%20")
            return "$resolved${sep}v=$encodedVer"
        }
        return resolved
    }
    if (version != null && agent.id.isNotBlank()) {
        val base = selectEffectiveHttpGatewayUrl(gatewayUrl, null) ?: return null
        val encodedId = java.net.URLEncoder.encode(agent.id, "UTF-8").replace("+", "%20")
        val encodedVer = java.net.URLEncoder.encode(version, "UTF-8").replace("+", "%20")
        return "$base/avatars/$encodedId?v=$encodedVer"
    }
    return null
}

@Composable
fun SectionLabel(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        color = RokBotPalette.textSecondary,
        fontSize = RokBotType.sectionLabelSize,
        fontWeight = RokBotType.sectionLabelWeight,
        modifier = modifier.padding(
            start = 6.dp,
            top = RokBotPad.sectionLabelTop,
            bottom = RokBotPad.sectionLabelBottom
        )
    )
}

@Composable
fun InsetGroup(
    modifier: Modifier = Modifier,
    highlighted: Boolean = false,
    content: @Composable ColumnScope.() -> Unit
) {
    val colors = RokBotPalette
    val borderStroke = if (highlighted) BorderStroke(1.5.dp, colors.blueAccent) else null
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = SquircleShape(RokBotRadius.card),
        color = colors.bgCard,
        border = borderStroke,
        shadowElevation = 0.dp,
        tonalElevation = 0.dp
    ) {
        Column(content = content)
    }
}

@Composable
fun InsetDivider() {
    HorizontalDivider(
        modifier = Modifier.padding(start = RokBotPad.dividerInset),
        thickness = RokBotSize.divider,
        color = RokBotPalette.border
    )
}

@Composable
fun InsetNavRow(
    title: String,
    subtitle: String? = null,
    trailingText: String? = null,
    leadingIcon: ImageVector? = null,
    trailingIcon: ImageVector? = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
    titleColor: Color = RokBotPalette.textPrimary,
    enabled: Boolean = true,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val interactionSource = remember { MutableInteractionSource() }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = RokBotSize.rowMin)
            .rokBotPressScale(enabled = enabled, pressedScale = 0.97f, interactionSource = interactionSource)
            .clickable(
                interactionSource = interactionSource,
                indication = LocalIndication.current,
                enabled = enabled,
                onClick = {
                    haptics.lightClick()
                    onClick()
                }
            )
            .padding(
                start = RokBotPad.rowLeft,
                top = RokBotPad.rowTop,
                end = RokBotPad.rowRight,
                bottom = RokBotPad.rowBottom
            )
            .alpha(if (enabled) 1f else 0.48f),
        verticalAlignment = Alignment.CenterVertically
    ) {
        if (leadingIcon != null) {
            Icon(
                imageVector = leadingIcon,
                contentDescription = null,
                tint = if (titleColor == colors.danger) colors.danger else colors.textPrimary,
                modifier = Modifier
                    .padding(end = 12.dp)
                    .size(22.dp)
            )
        }
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                color = titleColor,
                fontSize = RokBotType.navRowSize,
                fontWeight = RokBotType.navRowWeight,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )
            if (!subtitle.isNullOrBlank()) {
                Spacer(Modifier.height(2.dp))
                Text(
                    text = subtitle,
                    color = colors.textSecondary,
                    fontSize = 13.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        if (!trailingText.isNullOrBlank()) {
            Spacer(Modifier.width(8.dp))
            Text(
                text = trailingText,
                color = colors.textMuted,
                fontSize = 14.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
        if (trailingIcon != null) {
            Spacer(Modifier.width(6.dp))
            Icon(
                imageVector = trailingIcon,
                contentDescription = null,
                tint = colors.textMuted,
                modifier = Modifier.size(18.dp)
            )
        }
    }
}

@Composable
fun InsetToggleRow(
    title: String,
    subtitle: String? = null,
    checked: Boolean,
    leadingIcon: ImageVector? = null,
    enabled: Boolean = true,
    onCheckedChange: (Boolean) -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = RokBotSize.rowMin)
            .clickable(enabled = enabled) {
                haptics.switchToggle()
                onCheckedChange(!checked)
            }
            .padding(
                start = RokBotPad.rowLeft,
                top = RokBotPad.rowTop,
                end = RokBotPad.rowRight,
                bottom = RokBotPad.rowBottom
            )
            .alpha(if (enabled) 1f else 0.5f),
        verticalAlignment = Alignment.CenterVertically
    ) {
        if (leadingIcon != null) {
            Icon(
                imageVector = leadingIcon,
                contentDescription = null,
                tint = colors.textPrimary,
                modifier = Modifier
                    .padding(end = 12.dp)
                    .size(22.dp)
            )
        }
        Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
            Text(
                text = title,
                color = colors.textPrimary,
                fontSize = RokBotType.navRowSize,
                fontWeight = RokBotType.navRowWeight
            )
            if (!subtitle.isNullOrBlank()) {
                Spacer(Modifier.height(2.dp))
                Text(
                    text = subtitle,
                    color = colors.textMuted,
                    fontSize = 13.sp
                )
            }
        }
        RokBotSwitch(
            checked = checked,
            enabled = enabled,
            onCheckedChange = onCheckedChange
        )
    }
}

internal fun computeRokBotSwitchDragFraction(
    currentFraction: Float,
    dragDeltaPx: Float,
    travelPx: Float
): Float {
    if (travelPx <= 0f) return currentFraction.coerceIn(0f, 1f)
    return (currentFraction + dragDeltaPx / travelPx).coerceIn(0f, 1f)
}

internal fun didSwitchCrossDetent(
    previousFraction: Float,
    nextFraction: Float
): Boolean = (previousFraction < 0.5f && nextFraction >= 0.5f) ||
    (previousFraction >= 0.5f && nextFraction < 0.5f)

internal fun resolveSwitchDropState(fraction: Float): Boolean = fraction >= 0.5f

@Composable
fun RokBotSwitch(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true
) {
    val colors = RokBotPalette
    val botTint = LocalBotTint.current
    val haptics = rememberRokBotHaptics()
    val reducedMotion = LocalReducedMotion.current
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val switchInteraction = remember { MutableInteractionSource() }
    val isPressed by switchInteraction.collectIsPressedAsState()
    val currentChecked by rememberUpdatedState(checked)
    val currentOnCheckedChange by rememberUpdatedState(onCheckedChange)

    val releaseSpring = remember {
        spring<Float>(
            dampingRatio = Spring.DampingRatioMediumBouncy,
            stiffness = Spring.StiffnessMedium
        )
    }

    val fractionAnim = remember { Animatable(if (checked) 1f else 0f) }
    var activeDragFraction by remember { mutableStateOf<Float?>(null) }

    LaunchedEffect(checked, reducedMotion) {
        if (activeDragFraction == null) {
            val target = if (checked) 1f else 0f
            if (reducedMotion) {
                fractionAnim.snapTo(target)
            } else {
                fractionAnim.animateTo(target, releaseSpring)
            }
        }
    }

    val isDragging = activeDragFraction != null
    val displayFraction = (activeDragFraction ?: fractionAnim.value).coerceIn(0f, 1f)
    val onTrackColor = if (botTint.enabled) botTint.strong else colors.switchTrackOn
    val onThumbColor = if (botTint.enabled) botTint.onSolid else colors.switchThumbOn
    val trackColor = lerp(colors.switchTrackOff, onTrackColor, displayFraction)
    val thumbColor = lerp(colors.switchThumbOff, onThumbColor, displayFraction)

    val thumbWidth by animateDpAsState(
        targetValue = if (enabled && !reducedMotion && (isPressed || isDragging)) 26.dp else 22.dp,
        animationSpec = if (reducedMotion) snap() else spring(
            dampingRatio = Spring.DampingRatioMediumBouncy,
            stiffness = Spring.StiffnessMedium
        ),
        label = "switch_thumb_width"
    )
    val maxThumbOffset = (50.dp - 3.dp - thumbWidth).coerceAtLeast(3.dp)
    val thumbOffset = lerp(3.dp, maxThumbOffset, displayFraction)
    val dragTravelPx = with(density) { (50.dp - 6.dp - 26.dp).toPx().coerceAtLeast(1f) }

    val borderMod = if (!colors.isDark && displayFraction < 0.5f) {
        Modifier.border(1.dp, colors.border, CircleShape)
    } else {
        Modifier
    }

    Box(
        modifier = modifier
            .rokBotPressScale(enabled = enabled, pressedScale = 0.96f, interactionSource = switchInteraction)
            .size(width = 50.dp, height = 28.dp)
            .alpha(if (enabled) 1f else 0.45f)
            .clip(CircleShape)
            .background(trackColor)
            .then(borderMod)
            .pointerInput(enabled, dragTravelPx, reducedMotion) {
                if (!enabled) return@pointerInput
                var f = if (currentChecked) 1f else 0f
                detectHorizontalDragGestures(
                    onDragStart = {
                        f = activeDragFraction ?: fractionAnim.value.coerceIn(0f, 1f)
                        activeDragFraction = f
                    },
                    onHorizontalDrag = { change, dragAmount ->
                        change.consume()
                        val prev = f
                        f = computeRokBotSwitchDragFraction(prev, dragAmount, dragTravelPx)
                        activeDragFraction = f
                        if (didSwitchCrossDetent(prev, f)) {
                            haptics.detent()
                        }
                    },
                    onDragEnd = {
                        val nextChecked = resolveSwitchDropState(f)
                        val dropFraction = f
                        scope.launch {
                            fractionAnim.snapTo(dropFraction)
                            activeDragFraction = null
                            if (nextChecked != currentChecked) {
                                currentOnCheckedChange(nextChecked)
                            } else {
                                val rest = if (nextChecked) 1f else 0f
                                if (reducedMotion) fractionAnim.snapTo(rest) else fractionAnim.animateTo(rest, releaseSpring)
                            }
                        }
                    },
                    onDragCancel = {
                        val dropFraction = f
                        scope.launch {
                            fractionAnim.snapTo(dropFraction)
                            activeDragFraction = null
                            val rest = if (currentChecked) 1f else 0f
                            if (reducedMotion) fractionAnim.snapTo(rest) else fractionAnim.animateTo(rest, releaseSpring)
                        }
                    }
                )
            }
            .toggleable(
                value = checked,
                enabled = enabled,
                role = Role.Switch,
                interactionSource = switchInteraction,
                indication = null,
                onValueChange = { next ->
                    haptics.switchToggle()
                    onCheckedChange(next)
                }
            ),
        contentAlignment = Alignment.CenterStart
    ) {
        Box(
            modifier = Modifier
                .offset(x = thumbOffset)
                .size(width = thumbWidth, height = 22.dp)
                .shadow(elevation = 1.5.dp, shape = CircleShape)
                .clip(CircleShape)
                .background(thumbColor)
        )
    }
}

@Composable
fun ShimmerBox(modifier: Modifier = Modifier) {
    val colors = RokBotPalette
    val reducedMotion = LocalReducedMotion.current
    val alphaState: State<Float>? = if (!reducedMotion) {
        val transition = rememberInfiniteTransition(label = "shimmer")
        transition.animateFloat(
            initialValue = 0.45f,
            targetValue = 0.9f,
            animationSpec = infiniteRepeatable(
                animation = tween(RokBotMotion.shimmerPeriodMs / 2),
                repeatMode = RepeatMode.Reverse
            ),
            label = "shimmer_alpha"
        )
    } else {
        null
    }
    Box(
        modifier = modifier
            .graphicsLayer { alpha = alphaState?.value ?: 0.7f }
            .background(colors.bgSurface2, RoundedCornerShape(RokBotRadius.pill))
    )
}

/**
 * Calibrated damped spring specs attached to [RokBotMotion] (`dampingRatio = 0.82f, stiffness = 460f`).
 */
fun <T> RokBotMotion.dampedSpring(
    dampingRatio: Float = 0.82f,
    stiffness: Float = 460f,
    visibilityThreshold: T? = null
): SpringSpec<T> = spring(
    dampingRatio = dampingRatio,
    stiffness = stiffness,
    visibilityThreshold = visibilityThreshold
)

val RokBotMotion.dampedFloatSpring: SpringSpec<Float>
    get() = spring(dampingRatio = 0.82f, stiffness = 460f)

val RokBotMotion.dampedDpSpring: SpringSpec<Dp>
    get() = spring(dampingRatio = 0.82f, stiffness = 460f)

val RokBotMotion.dampedIntOffsetSpring: SpringSpec<IntOffset>
    get() = spring(dampingRatio = 0.82f, stiffness = 460f)

val RokBotMotion.dampedColorSpring: SpringSpec<Color>
    get() = spring(dampingRatio = 0.82f, stiffness = 460f)

val RokBotMotion.TactileSpring: SpringSpec<Float>
    get() = spring(dampingRatio = 0.78f, stiffness = 540f)

val RokBotMotion.SheetSpring: SpringSpec<Float>
    get() = spring(dampingRatio = 0.86f, stiffness = 380f)

val RokBotMotion.SwipeSpring: SpringSpec<Float>
    get() = spring(dampingRatio = 0.80f, stiffness = 420f)

val RokBotMotion.PressableBounceSpring: SpringSpec<Float>
    get() = spring(dampingRatio = 0.560f, stiffness = 420f)

/**
 * Smooth asymptotic rubber-band resistance past [limitPx] with zero hard clamping.
 */
fun RokBotMotion.rubberBand(offsetPx: Float, limitPx: Float): Float {
    if (limitPx <= 0f) return 0f
    val absOffset = kotlin.math.abs(offsetPx)
    if (absOffset <= limitPx) return offsetPx
    val excess = absOffset - limitPx
    val extra = (1f - 1f / (excess * 0.55f / limitPx + 1f)) * (limitPx * 0.65f)
    return kotlin.math.sign(offsetPx) * (limitPx + extra)
}

/**
 * Tactile spring press scale (`0.95f`-`0.97f`) with `0.560f` dampingRatio bounce on release.
 */
fun Modifier.pressableScale(
    enabled: Boolean = true,
    pressedScale: Float = 0.97f,
    interactionSource: MutableInteractionSource? = null
): Modifier = rokBotPressScale(
    enabled = enabled,
    pressedScale = pressedScale,
    interactionSource = interactionSource
)

/**
 * Tactile spring press scale (`0.95f`-`0.97f`) backed by [MutableInteractionSource] +
 * [collectIsPressedAsState] + [RokBotMotion.PressableBounceSpring] (`0.560f` dampingRatio) + [graphicsLayer].
 */
fun Modifier.rokBotPressScale(
    enabled: Boolean = true,
    pressedScale: Float = 0.97f,
    interactionSource: MutableInteractionSource? = null
): Modifier {
    if (!enabled) return this
    return if (interactionSource != null) {
        this.then(RokBotPressScaleElement(pressedScale = pressedScale, interactionSource = interactionSource))
    } else {
        composed {
            val resolvedInteraction = remember { MutableInteractionSource() }
            val density = LocalDensity.current
            val cancelSlopPx = with(density) { 8.dp.toPx() }
            Modifier
                .pointerInput(resolvedInteraction, cancelSlopPx) {
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        val press = PressInteraction.Press(down.position)
                        resolvedInteraction.tryEmit(press)
                        var ended = false
                        while (true) {
                            val event = awaitPointerEvent(PointerEventPass.Initial)
                            val change = event.changes.firstOrNull { it.id == down.id }
                            if (change == null || !change.pressed) {
                                resolvedInteraction.tryEmit(PressInteraction.Release(press))
                                ended = true
                                break
                            }
                            val dx = change.position.x - down.position.x
                            val dy = change.position.y - down.position.y
                            if (kotlin.math.hypot(dx, dy) > cancelSlopPx) {
                                resolvedInteraction.tryEmit(PressInteraction.Cancel(press))
                                ended = true
                                break
                            }
                        }
                        if (!ended) {
                            resolvedInteraction.tryEmit(PressInteraction.Cancel(press))
                        }
                    }
                }
                .then(RokBotPressScaleElement(pressedScale = pressedScale, interactionSource = resolvedInteraction))
        }
    }
}

private data class RokBotPressScaleElement(
    val pressedScale: Float,
    val interactionSource: MutableInteractionSource
) : ModifierNodeElement<RokBotPressScaleNode>() {
    override fun create(): RokBotPressScaleNode = RokBotPressScaleNode(pressedScale, interactionSource)

    override fun update(node: RokBotPressScaleNode) {
        node.updateParams(pressedScale, interactionSource)
    }

    override fun InspectorInfo.inspectableProperties() {
        name = "rokBotPressScale"
        properties["pressedScale"] = pressedScale
    }
}

private class RokBotPressScaleNode(
    var pressedScale: Float,
    private var interactionSource: MutableInteractionSource
) : Modifier.Node(), LayoutModifierNode, CompositionLocalConsumerModifierNode {
    private val scaleAnim = Animatable(1f)
    private var collectJob: Job? = null
    private var animJob: Job? = null

    override fun onAttach() {
        startCollecting()
    }

    override fun onDetach() {
        collectJob?.cancel()
        collectJob = null
        animJob?.cancel()
        animJob = null
    }

    fun updateParams(nextScale: Float, nextSource: MutableInteractionSource) {
        pressedScale = nextScale
        if (interactionSource !== nextSource) {
            interactionSource = nextSource
            if (isAttached) {
                startCollecting()
            }
        }
    }

    private fun startCollecting() {
        collectJob?.cancel()
        collectJob = coroutineScope.launch {
            var activeCount = 0
            interactionSource.interactions.collect { interaction ->
                val wasPressed = activeCount > 0
                when (interaction) {
                    is PressInteraction.Press -> activeCount++
                    is PressInteraction.Release, is PressInteraction.Cancel -> activeCount = (activeCount - 1).coerceAtLeast(0)
                }
                val isPressed = activeCount > 0
                if (isPressed != wasPressed) {
                    val reduced = currentValueOf(LocalReducedMotion)
                    animJob?.cancel()
                    animJob = launch {
                        val target = if (isPressed && !reduced) pressedScale else 1f
                        if (reduced) {
                            scaleAnim.snapTo(target)
                        } else if (isPressed) {
                            scaleAnim.animateTo(target, tween(durationMillis = 90, easing = FastOutSlowInEasing))
                        } else {
                            scaleAnim.animateTo(target, RokBotMotion.PressableBounceSpring)
                        }
                    }
                }
            }
        }
    }

    override fun MeasureScope.measure(measurable: Measurable, constraints: Constraints): MeasureResult {
        val placeable = measurable.measure(constraints)
        return layout(placeable.width, placeable.height) {
            val s = scaleAnim.value
            if (s == 1f && !scaleAnim.isRunning) {
                placeable.place(0, 0)
            } else {
                placeable.placeWithLayer(0, 0) {
                    scaleX = s
                    scaleY = s
                }
            }
        }
    }
}

/**
 * Spring-sliding segmented pill tabs driven by [RokBotMotion.dampedDpSpring].
 */
@Composable
fun <T> RokBotSegmentedTabs(
    items: List<T>,
    selectedIndex: Int,
    onSelect: (Int) -> Unit,
    labelProvider: (T) -> String,
    modifier: Modifier = Modifier,
    containerColor: Color = RokBotPalette.bgSurface2,
    indicatorColor: Color = RokBotPalette.glassSurface,
    selectedTextColor: Color = RokBotPalette.textPrimary,
    unselectedTextColor: Color = RokBotPalette.textSecondary
) {
    if (items.isEmpty()) return
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val reducedMotion = LocalReducedMotion.current
    val safeIndex = selectedIndex.coerceIn(0, items.lastIndex)

    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(RokBotRadius.pill),
        color = containerColor,
        border = null,
        shadowElevation = 0.dp,
        tonalElevation = 0.dp
    ) {
        BoxWithConstraints(
            modifier = Modifier
                .fillMaxWidth()
                .padding(3.dp)
        ) {
            val tabWidth = maxWidth / items.size
            val indicatorOffset by animateDpAsState(
                targetValue = tabWidth * safeIndex,
                animationSpec = if (reducedMotion) snap() else RokBotMotion.dampedDpSpring,
                label = "segmented_tab_indicator"
            )

            Box(
                modifier = Modifier
                    .offset(x = indicatorOffset)
                    .width(tabWidth)
                    .height(34.dp)
                    .rokBotSoftShadow(
                        shapeRadiusDp = RokBotRadius.pill,
                        offsetY = 1.dp,
                        blurRadius = 6.dp,
                        alpha = if (colors.isDark) 0.18f else 0.06f
                    )
                    .clip(RoundedCornerShape(RokBotRadius.pill))
                    .background(indicatorColor)
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                items.forEachIndexed { idx, item ->
                    val isSelected = idx == safeIndex
                    val textColor by animateColorAsState(
                        targetValue = if (isSelected) selectedTextColor else unselectedTextColor,
                        animationSpec = if (reducedMotion) snap() else RokBotMotion.dampedColorSpring,
                        label = "segmented_tab_text_$idx"
                    )
                    val interaction = remember(idx) { MutableInteractionSource() }
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .height(34.dp)
                            .clip(RoundedCornerShape(RokBotRadius.pill))
                            .clickable(
                                interactionSource = interaction,
                                indication = null
                            ) {
                                if (!isSelected) {
                                    haptics.tick()
                                    onSelect(idx)
                                }
                            },
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = labelProvider(item),
                            color = textColor,
                            fontSize = 13.sp,
                            fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(horizontal = 8.dp)
                        )
                    }
                }
            }
        }
    }
}

/**
 * Prevents Material3 1.4+ ModalBottomSheet's spring `settle()` from receiving leftover upward
 * scroll/fling velocity (`available.y < 0`) when a scrollable child hits its bottom edge,
 * which otherwise launches the sheet upward past its Expanded anchor and bounces back.
 * Preserves downward pull/fling (`available.y > 0`) at scroll top so swipe-to-dismiss works.
 */
internal object BlockModalSheetBottomBounceNestedScroll : NestedScrollConnection {
    override fun onPostScroll(
        consumed: Offset,
        available: Offset,
        source: NestedScrollSource
    ): Offset = if (available.y < 0f) Offset(0f, available.y) else Offset.Zero

    override suspend fun onPostFling(consumed: Velocity, available: Velocity): Velocity =
        if (available.y < 0f) Velocity(0f, available.y) else Velocity.Zero
}

fun Modifier.blockModalSheetBottomBounce(): Modifier =
    nestedScroll(BlockModalSheetBottomBounceNestedScroll)
