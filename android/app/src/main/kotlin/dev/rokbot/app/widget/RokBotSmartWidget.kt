package dev.rokbot.app.widget

import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalContext
import androidx.glance.LocalSize
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.provideContent
import androidx.glance.appwidget.updateAll
import androidx.glance.background
import androidx.glance.color.ColorProvider
import androidx.glance.unit.ColorProvider as GlanceColorProvider
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxHeight
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import dev.rokbot.app.MainActivity
import dev.rokbot.app.R
import dev.rokbot.app.RokBotStatusWidgetProvider
import dev.rokbot.nativeapp.Localize
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Minimalist Jetpack Glance Smart Widget for RokBot:
 * - 4x2 (Medium): Plan 1 "1 Hero + 3 Direct Quick-Jump Tiles" (zero text buttons, tight balanced layout)
 * - 4x1 (Compact): Single-row hero focus with circular voice button
 * - 2x2 (Small): Plan 2 "Pure 4-Grid Bot Wall" (tactile rounded tiles, each cell opens that Bot)
 * - 2x1 (Tiny): Single compact hero pill (avatar + name + status)
 */
class RokBotSmartWidget : GlanceAppWidget() {

    companion object {
        private val COMPACT_2X1_SIZE = DpSize(110.dp, 48.dp)
        private val COMPACT_4X1_SIZE = DpSize(220.dp, 48.dp)
        private val SMALL_2X2_SIZE = DpSize(110.dp, 140.dp)
        private val MEDIUM_4X2_SIZE = DpSize(220.dp, 155.dp)

        private val BgCard = ColorProvider(day = Color(0xFFFFFFFF), night = Color(0xFF1E1E22))
        private val BgSecondary = ColorProvider(day = Color(0xFFF2F2F7), night = Color(0xFF2C2C32))
        private val TextPrimary = ColorProvider(day = Color(0xFF141414), night = Color(0xFFF5F5F7))
        private val TextSecondary = ColorProvider(day = Color(0xFF6E6E73), night = Color(0xFFA1A1AA))
        private val TextMuted = ColorProvider(day = Color(0xFF8E8E93), night = Color(0xFF71717A))
        private val PendingColor = ColorProvider(day = Color(0xFFD97706), night = Color(0xFFFBBF24))
        private val RunningColor = ColorProvider(day = Color(0xFF16A34A), night = Color(0xFF4ADE80))
        private val UnreadColor = ColorProvider(day = Color(0xFF2563EB), night = Color(0xFF60A5FA))

        internal fun buildLaunchIntent(context: Context, uriString: String?, startVoice: Boolean = false): Intent {
            return Intent(context, MainActivity::class.java).apply {
                if (!uriString.isNullOrBlank()) {
                    action = Intent.ACTION_VIEW
                    data = Uri.parse(uriString)
                    putExtra(RokBotStatusWidgetProvider.EXTRA_START_VOICE_CALL, startVoice)
                } else {
                    action = Intent.ACTION_MAIN
                }
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            }
        }
    }

    override val sizeMode: SizeMode = SizeMode.Responsive(
        setOf(COMPACT_2X1_SIZE, COMPACT_4X1_SIZE, SMALL_2X2_SIZE, MEDIUM_4X2_SIZE)
    )

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val snapshot = WidgetDeckStore.loadOrBuildFallback(context)
        val isZh = runCatching { Localize.isChinese(context) }.getOrDefault(false)
        val isDark = (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        val ringArgb = if (isDark) 0xFF1E1E22.toInt() else 0xFFFFFFFF.toInt()

        provideContent {
            val size = LocalSize.current
            val isWide = size.width >= 210.dp
            val isCompactHeight = size.height < 145.dp
            SmartWidgetSurface(
                snapshot = snapshot,
                isWide = isWide,
                isCompactHeight = isCompactHeight,
                isZh = isZh,
                isDark = isDark,
                ringArgb = ringArgb
            )
        }
    }

    @Composable
    private fun SmartWidgetSurface(
        snapshot: WidgetDeckSnapshot,
        isWide: Boolean,
        isCompactHeight: Boolean,
        isZh: Boolean,
        isDark: Boolean,
        ringArgb: Int
    ) {
        val context = LocalContext.current
        val isMedium = isWide && !isCompactHeight
        val isCompact4x1 = isWide && isCompactHeight
        val isCompact2x1 = !isWide && isCompactHeight
        val padH = when {
            isCompact4x1 -> 12.dp
            isMedium -> 14.dp
            else -> 10.dp
        }
        val padV = when {
            isCompact2x1 -> 8.dp
            isCompact4x1 -> 10.dp
            isMedium -> 14.dp
            else -> 10.dp
        }

        Box(
            modifier = GlanceModifier
                .fillMaxSize()
                .cornerRadius(22.dp)
                .background(BgCard)
                .padding(horizontal = padH, vertical = padV)
        ) {
            if (!snapshot.isPaired) {
                EmptyStateView(
                    title = "RokBot",
                    subtitle = if (isZh) "轻触连接你的 RokBot Host" else "Tap to connect your RokBot Host",
                    shape = "squircle",
                    color = "black",
                    isDark = isDark,
                    ringArgb = ringArgb,
                    onClickIntent = buildLaunchIntent(context, null)
                )
            } else {
                val hero = snapshot.resolvedHero
                if (hero == null) {
                    EmptyStateView(
                        title = "RokBot",
                        subtitle = if (isZh) "点按创建你的第一个 Bot" else "Tap to create your first Bot",
                        shape = "blob",
                        color = "blue",
                        isDark = isDark,
                        ringArgb = ringArgb,
                        onClickIntent = buildLaunchIntent(context, "rokbot-local://home")
                    )
                } else if (isCompact2x1) {
                    Compact2x1HeroContent(
                        hero = hero,
                        isZh = isZh,
                        isDark = isDark,
                        ringArgb = ringArgb
                    )
                } else if (isCompact4x1) {
                    Compact4x1HeroContent(
                        hero = hero,
                        isZh = isZh,
                        isDark = isDark,
                        ringArgb = ringArgb
                    )
                } else if (isMedium) {
                    MediumPlan1Content(
                        hero = hero,
                        quickJump = snapshot.resolvedQuickJump,
                        isZh = isZh,
                        isDark = isDark,
                        ringArgb = ringArgb
                    )
                } else if (snapshot.wallItems.size >= 2) {
                    SmallPlan2WallContent(
                        items = snapshot.wallItems,
                        isZh = isZh,
                        isDark = isDark,
                        ringArgb = ringArgb
                    )
                } else {
                    SmallSingleHeroContent(
                        hero = hero,
                        isZh = isZh,
                        isDark = isDark,
                        ringArgb = ringArgb
                    )
                }
            }
        }
    }

    @Composable
    private fun Compact2x1HeroContent(
        hero: WidgetDeckItem,
        isZh: Boolean,
        isDark: Boolean,
        ringArgb: Int
    ) {
        val context = LocalContext.current
        val heroBitmap = WidgetAvatarBitmapRenderer.render(
            shapeKey = hero.avatarShape,
            colorKey = hero.avatarColor,
            statusKind = hero.statusKind,
            sizePx = 96,
            isDark = isDark,
            ringColorArgb = ringArgb
        )

        Row(
            modifier = GlanceModifier
                .fillMaxSize()
                .clickable(actionStartActivity(buildLaunchIntent(context, hero.resolvedChatUri()))),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Image(
                provider = ImageProvider(heroBitmap),
                contentDescription = hero.name,
                modifier = GlanceModifier.size(36.dp)
            )
            Spacer(modifier = GlanceModifier.width(8.dp))
            Column(modifier = GlanceModifier.defaultWeight()) {
                Text(
                    text = hero.name,
                    maxLines = 1,
                    style = TextStyle(
                        color = TextPrimary,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Bold
                    )
                )
                Text(
                    text = hero.compactStatusLabel(isZh),
                    maxLines = 1,
                    style = TextStyle(
                        color = if (hero.statusKind == "idle") TextMuted else statusTextColor(hero.statusKind),
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium
                    )
                )
            }
        }
    }

    @Composable
    private fun Compact4x1HeroContent(
        hero: WidgetDeckItem,
        isZh: Boolean,
        isDark: Boolean,
        ringArgb: Int
    ) {
        val context = LocalContext.current
        val heroBitmap = WidgetAvatarBitmapRenderer.render(
            shapeKey = hero.avatarShape,
            colorKey = hero.avatarColor,
            statusKind = hero.statusKind,
            sizePx = 112,
            isDark = isDark,
            ringColorArgb = ringArgb
        )

        Row(
            modifier = GlanceModifier.fillMaxSize(),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Row(
                modifier = GlanceModifier
                    .defaultWeight()
                    .fillMaxHeight()
                    .clickable(actionStartActivity(buildLaunchIntent(context, hero.resolvedChatUri()))),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Image(
                    provider = ImageProvider(heroBitmap),
                    contentDescription = hero.name,
                    modifier = GlanceModifier.size(44.dp)
                )
                Spacer(modifier = GlanceModifier.width(10.dp))
                Column(modifier = GlanceModifier.defaultWeight()) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            text = hero.name,
                            maxLines = 1,
                            style = TextStyle(
                                color = TextPrimary,
                                fontSize = 15.5.sp,
                                fontWeight = FontWeight.Bold
                            )
                        )
                        Spacer(modifier = GlanceModifier.width(6.dp))
                        Text(
                            text = hero.localizedReason(isZh),
                            maxLines = 1,
                            style = TextStyle(
                                color = statusTextColor(hero.statusKind),
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.Medium
                            )
                        )
                    }
                    Spacer(modifier = GlanceModifier.height(2.dp))
                    Text(
                        text = hero.preview,
                        maxLines = 2,
                        style = TextStyle(
                            color = TextSecondary,
                            fontSize = 12.5.sp
                        )
                    )
                }
            }

            val voiceUri = hero.resolvedVoiceUri()
            if (voiceUri != null) {
                Spacer(modifier = GlanceModifier.width(8.dp))
                Box(
                    modifier = GlanceModifier
                        .size(34.dp)
                        .cornerRadius(17.dp)
                        .background(BgSecondary)
                        .clickable(actionStartActivity(buildLaunchIntent(context, voiceUri, startVoice = true))),
                    contentAlignment = Alignment.Center
                ) {
                    Image(
                        provider = ImageProvider(R.drawable.ic_widget_mic),
                        contentDescription = if (isZh) "语音通话" else "Voice Call",
                        modifier = GlanceModifier.size(16.dp)
                    )
                }
            }
        }
    }

    @Composable
    private fun MediumPlan1Content(
        hero: WidgetDeckItem,
        quickJump: List<WidgetDeckItem>,
        isZh: Boolean,
        isDark: Boolean,
        ringArgb: Int
    ) {
        val context = LocalContext.current
        val heroBitmap = WidgetAvatarBitmapRenderer.render(
            shapeKey = hero.avatarShape,
            colorKey = hero.avatarColor,
            statusKind = hero.statusKind,
            sizePx = 128,
            isDark = isDark,
            ringColorArgb = ringArgb
        )

        Column(modifier = GlanceModifier.fillMaxSize()) {
            // Top Hero Zone (~50% height, zero text buttons, full-area tap opens chat)
            Row(
                modifier = GlanceModifier
                    .fillMaxWidth()
                    .defaultWeight(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Row(
                    modifier = GlanceModifier
                        .defaultWeight()
                        .fillMaxHeight()
                        .clickable(actionStartActivity(buildLaunchIntent(context, hero.resolvedChatUri()))),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Image(
                        provider = ImageProvider(heroBitmap),
                        contentDescription = hero.name,
                        modifier = GlanceModifier.size(52.dp)
                    )
                    Spacer(modifier = GlanceModifier.width(12.dp))
                    Column(modifier = GlanceModifier.defaultWeight()) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                text = hero.name,
                                maxLines = 1,
                                style = TextStyle(
                                    color = TextPrimary,
                                    fontSize = 16.5.sp,
                                    fontWeight = FontWeight.Bold
                                )
                            )
                            Spacer(modifier = GlanceModifier.width(6.dp))
                            Text(
                                text = hero.localizedReason(isZh),
                                maxLines = 1,
                                style = TextStyle(
                                    color = statusTextColor(hero.statusKind),
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium
                                )
                            )
                        }
                        Spacer(modifier = GlanceModifier.height(3.dp))
                        Text(
                            text = hero.preview,
                            maxLines = 3,
                            style = TextStyle(
                                color = TextSecondary,
                                fontSize = 13.sp
                            )
                        )
                    }
                }

                // Single minimalist circular voice button (non-group only)
                val voiceUri = hero.resolvedVoiceUri()
                if (voiceUri != null) {
                    Spacer(modifier = GlanceModifier.width(8.dp))
                    Box(
                        modifier = GlanceModifier
                            .size(36.dp)
                            .cornerRadius(18.dp)
                            .background(BgSecondary)
                            .clickable(actionStartActivity(buildLaunchIntent(context, voiceUri, startVoice = true))),
                        contentAlignment = Alignment.Center
                    ) {
                        Image(
                            provider = ImageProvider(R.drawable.ic_widget_mic),
                            contentDescription = if (isZh) "语音通话" else "Voice Call",
                            modifier = GlanceModifier.size(17.dp)
                        )
                    }
                }
            }

            if (quickJump.isNotEmpty()) {
                Spacer(modifier = GlanceModifier.height(12.dp))

                // Bottom 3 direct quick-jump tiles (~50% height, equal-width rounded sub-cards)
                Row(
                    modifier = GlanceModifier
                        .fillMaxWidth()
                        .defaultWeight(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    quickJump.take(3).forEachIndexed { idx, item ->
                        if (idx > 0) Spacer(modifier = GlanceModifier.width(8.dp))
                        val miniBmp = WidgetAvatarBitmapRenderer.render(
                            shapeKey = item.avatarShape,
                            colorKey = item.avatarColor,
                            statusKind = item.statusKind,
                            sizePx = 96,
                            isDark = isDark,
                            ringColorArgb = if (isDark) 0xFF2C2C32.toInt() else 0xFFF2F2F7.toInt()
                        )
                        Column(
                            modifier = GlanceModifier
                                .defaultWeight()
                                .fillMaxHeight()
                                .cornerRadius(16.dp)
                                .background(BgSecondary)
                                .padding(horizontal = 6.dp, vertical = 8.dp)
                                .clickable(actionStartActivity(buildLaunchIntent(context, item.resolvedChatUri()))),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Image(
                                provider = ImageProvider(miniBmp),
                                contentDescription = item.name,
                                modifier = GlanceModifier.size(30.dp)
                            )
                            Spacer(modifier = GlanceModifier.height(4.dp))
                            Text(
                                text = item.name,
                                maxLines = 1,
                                style = TextStyle(
                                    color = TextPrimary,
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.Medium
                                )
                            )
                            Text(
                                text = item.compactStatusLabel(isZh),
                                maxLines = 1,
                                style = TextStyle(
                                    color = if (item.statusKind == "idle") TextMuted else statusTextColor(item.statusKind),
                                    fontSize = 10.5.sp
                                )
                            )
                        }
                    }
                }
            }
        }
    }

    @Composable
    private fun SmallPlan2WallContent(
        items: List<WidgetDeckItem>,
        isZh: Boolean,
        isDark: Boolean,
        ringArgb: Int
    ) {
        val topRow = items.take(2)
        val bottomRow = items.drop(2).take(2)
        val tileRingArgb = if (isDark) 0xFF2C2C32.toInt() else 0xFFF2F2F7.toInt()

        Column(
            modifier = GlanceModifier.fillMaxSize(),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Row(
                modifier = GlanceModifier.fillMaxWidth().defaultWeight(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                topRow.forEachIndexed { idx, item ->
                    if (idx > 0) Spacer(modifier = GlanceModifier.width(8.dp))
                    WallCell(
                        item = item,
                        isZh = isZh,
                        isDark = isDark,
                        ringArgb = tileRingArgb,
                        modifier = GlanceModifier.defaultWeight().fillMaxHeight()
                    )
                }
                if (topRow.size == 1) {
                    Spacer(modifier = GlanceModifier.width(8.dp))
                    Spacer(modifier = GlanceModifier.defaultWeight())
                }
            }
            if (bottomRow.isNotEmpty()) {
                Spacer(modifier = GlanceModifier.height(8.dp))
                Row(
                    modifier = GlanceModifier.fillMaxWidth().defaultWeight(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    bottomRow.forEachIndexed { idx, item ->
                        if (idx > 0) Spacer(modifier = GlanceModifier.width(8.dp))
                        WallCell(
                            item = item,
                            isZh = isZh,
                            isDark = isDark,
                            ringArgb = tileRingArgb,
                            modifier = GlanceModifier.defaultWeight().fillMaxHeight()
                        )
                    }
                    if (bottomRow.size == 1) {
                        Spacer(modifier = GlanceModifier.width(8.dp))
                        Spacer(modifier = GlanceModifier.defaultWeight())
                    }
                }
            }
        }
    }

    @Composable
    private fun WallCell(
        item: WidgetDeckItem,
        isZh: Boolean,
        isDark: Boolean,
        ringArgb: Int,
        modifier: GlanceModifier
    ) {
        val context = LocalContext.current
        val bmp = WidgetAvatarBitmapRenderer.render(
            shapeKey = item.avatarShape,
            colorKey = item.avatarColor,
            statusKind = item.statusKind,
            sizePx = 96,
            isDark = isDark,
            ringColorArgb = ringArgb
        )
        Column(
            modifier = modifier
                .cornerRadius(16.dp)
                .background(BgSecondary)
                .padding(horizontal = 4.dp, vertical = 6.dp)
                .clickable(actionStartActivity(buildLaunchIntent(context, item.resolvedChatUri()))),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Image(
                provider = ImageProvider(bmp),
                contentDescription = item.name,
                modifier = GlanceModifier.size(40.dp)
            )
            Spacer(modifier = GlanceModifier.height(5.dp))
            Text(
                text = item.name,
                maxLines = 1,
                style = TextStyle(
                    color = TextPrimary,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium
                )
            )
            Spacer(modifier = GlanceModifier.height(1.dp))
            Text(
                text = item.compactStatusLabel(isZh),
                maxLines = 1,
                style = TextStyle(
                    color = if (item.statusKind == "idle") TextMuted else statusTextColor(item.statusKind),
                    fontSize = 10.5.sp
                )
            )
        }
    }

    @Composable
    private fun SmallSingleHeroContent(
        hero: WidgetDeckItem,
        isZh: Boolean,
        isDark: Boolean,
        ringArgb: Int
    ) {
        val context = LocalContext.current
        val bmp = WidgetAvatarBitmapRenderer.render(
            shapeKey = hero.avatarShape,
            colorKey = hero.avatarColor,
            statusKind = hero.statusKind,
            sizePx = 96,
            isDark = isDark,
            ringColorArgb = ringArgb
        )
        Column(
            modifier = GlanceModifier
                .fillMaxSize()
                .clickable(actionStartActivity(buildLaunchIntent(context, hero.resolvedChatUri())))
        ) {
            Row(
                modifier = GlanceModifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Image(
                    provider = ImageProvider(bmp),
                    contentDescription = hero.name,
                    modifier = GlanceModifier.size(38.dp)
                )
                Spacer(modifier = GlanceModifier.defaultWeight())
                Text(
                    text = hero.compactStatusLabel(isZh),
                    maxLines = 1,
                    style = TextStyle(
                        color = statusTextColor(hero.statusKind),
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium
                    )
                )
            }
            Spacer(modifier = GlanceModifier.defaultWeight())
            Text(
                text = hero.name,
                maxLines = 1,
                style = TextStyle(
                    color = TextPrimary,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Bold
                )
            )
            Spacer(modifier = GlanceModifier.height(2.dp))
            Text(
                text = hero.preview,
                maxLines = 2,
                style = TextStyle(
                    color = TextSecondary,
                    fontSize = 12.sp
                )
            )
        }
    }

    @Composable
    private fun EmptyStateView(
        title: String,
        subtitle: String,
        shape: String,
        color: String,
        isDark: Boolean,
        ringArgb: Int,
        onClickIntent: Intent
    ) {
        val bmp = WidgetAvatarBitmapRenderer.render(
            shapeKey = shape,
            colorKey = color,
            statusKind = "idle",
            sizePx = 92,
            isDark = isDark,
            ringColorArgb = ringArgb
        )
        Column(
            modifier = GlanceModifier
                .fillMaxSize()
                .clickable(actionStartActivity(onClickIntent))
        ) {
            Image(
                provider = ImageProvider(bmp),
                contentDescription = title,
                modifier = GlanceModifier.size(36.dp)
            )
            Spacer(modifier = GlanceModifier.defaultWeight())
            Text(
                text = title,
                maxLines = 1,
                style = TextStyle(color = TextPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold)
            )
            Spacer(modifier = GlanceModifier.height(2.dp))
            Text(
                text = subtitle,
                maxLines = 2,
                style = TextStyle(color = TextSecondary, fontSize = 12.sp)
            )
        }
    }

    private fun statusTextColor(statusKind: String): GlanceColorProvider = when (statusKind) {
        "pending" -> PendingColor
        "running" -> RunningColor
        "unread" -> UnreadColor
        else -> TextMuted
    }
}

class RokBotSmartWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = RokBotSmartWidget()

    override fun onEnabled(context: Context) {
        super.onEnabled(context)
        WidgetDeckRefreshScheduler.ensurePeriodicScheduled(context)
        WidgetDeckRefreshScheduler.enqueueImmediateRefresh(context, "enabled")
    }

    override fun onUpdate(
        context: Context,
        appWidgetManager: android.appwidget.AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        super.onUpdate(context, appWidgetManager, appWidgetIds)
        WidgetDeckRefreshScheduler.ensurePeriodicScheduled(context)
        WidgetDeckRefreshScheduler.enqueueImmediateRefresh(context, "appwidget_update")
    }

    override fun onDisabled(context: Context) {
        super.onDisabled(context)
        WidgetDeckRefreshScheduler.cancelAll(context)
    }
}

object RokBotSmartWidgetUpdater {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    fun requestRefresh(context: Context) {
        val appCtx = context.applicationContext
        scope.launch {
            runCatching { RokBotSmartWidget().updateAll(appCtx) }
        }
    }
}
