package dev.rokbot.app.ui.chat

import android.content.Context
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.PhoneCallback
import androidx.compose.material.icons.rounded.Call
import androidx.compose.material.icons.rounded.CallEnd
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat
import android.app.Activity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.IncomingVoiceCallEvent
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.BotLivingState
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.tr

@Composable
fun IncomingCallOverlayHost(
    repository: ChatRepository,
    voiceCallController: VoiceCallSessionController,
    gatewayUrl: String?,
    modifier: Modifier = Modifier
) {
    val incomingCall by repository.activeIncomingCall.collectAsState()
    val homeState by repository.homeState.collectAsState()
    val context = LocalContext.current

    LaunchedEffect(incomingCall?.callId, incomingCall?.expiresAtMs) {
        val cur = incomingCall ?: return@LaunchedEffect
        dev.rokbot.nativeapp.NotificationService.cancelIncomingCallNotification(context)
        val remainingMs = cur.expiresAtMs - System.currentTimeMillis()
        if (remainingMs <= 0L) {
            repository.dismissIncomingCall(cur.callId)
        } else {
            kotlinx.coroutines.delay(remainingMs)
            repository.dismissIncomingCall(cur.callId)
        }
    }

    AnimatedVisibility(
        visible = incomingCall != null && !voiceCallController.hasActiveCall,
        enter = fadeIn(tween(220)) + scaleIn(initialScale = 1.03f, animationSpec = tween(260)),
        exit = fadeOut(tween(180)) + scaleOut(targetScale = 1.02f, animationSpec = tween(180)),
        modifier = modifier.fillMaxSize()
    ) {
        val call = incomingCall ?: return@AnimatedVisibility
        val matchedAgent = homeState.agents.firstOrNull { it.id == call.agentId }
            ?: AgentSummary(
                id = call.agentId,
                name = call.agentName ?: call.agentId,
                title = call.agentTitle.orEmpty(),
                avatarColor = call.avatarColor ?: "#3B82F6",
                avatarShape = call.avatarShape ?: "orb",
                avatarStyle = call.avatarStyle,
                avatarUrl = call.avatarUrl
            )

        IncomingCallOverlayContent(
            call = call,
            agent = matchedAgent,
            allAgents = homeState.agents.ifEmpty { listOf(matchedAgent) },
            gatewayUrl = gatewayUrl,
            onDecline = {
                dev.rokbot.nativeapp.NotificationService.cancelIncomingCallNotification(context)
                repository.declineIncomingCall(call)
            },
            onAccept = {
                dev.rokbot.nativeapp.NotificationService.cancelIncomingCallNotification(context)
                repository.acceptIncomingCall(call)
                voiceCallController.startOrExpandCall(
                    agent = matchedAgent,
                    agents = homeState.agents.ifEmpty { listOf(matchedAgent) },
                    gateway = gatewayUrl,
                    callId = call.callId,
                    incomingCallId = call.callId
                )
            }
        )
    }
}

@Composable
private fun IncomingCallOverlayContent(
    call: IncomingVoiceCallEvent,
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    onDecline: () -> Unit,
    onAccept: () -> Unit
) {
    val context = LocalContext.current
    val view = LocalView.current
    val haptics = rememberRokBotHaptics()
    val displayName = call.agentName?.takeIf { it.isNotBlank() } ?: agent.name
    val displayTitle = call.agentTitle?.takeIf { it.isNotBlank() } ?: agent.title
    val accentColor = parseHexColorOrDefault(call.avatarColor ?: agent.avatarColor, Color(0xFF3B82F6))

    SideEffect {
        val window = (context as? Activity)?.window ?: return@SideEffect
        val controller = WindowCompat.getInsetsController(window, view)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false
    }

    DisposableEffect(call.callId) {
        val window = (context as? Activity)?.window
        val controller = window?.let { WindowCompat.getInsetsController(it, view) }
        val prevLightStatus = controller?.isAppearanceLightStatusBars
        val prevLightNav = controller?.isAppearanceLightNavigationBars
        controller?.isAppearanceLightStatusBars = false
        controller?.isAppearanceLightNavigationBars = false
        val vibrator = getSystemVibrator(context)
        runCatching {
            val timings = longArrayOf(0, 350, 1200, 350, 1200)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator?.vibrate(VibrationEffect.createWaveform(timings, 0))
            } else {
                @Suppress("DEPRECATION")
                vibrator?.vibrate(timings, 0)
            }
        }
        onDispose {
            runCatching { vibrator?.cancel() }
            if (prevLightStatus != null) controller.isAppearanceLightStatusBars = prevLightStatus
            if (prevLightNav != null) controller.isAppearanceLightNavigationBars = prevLightNav
        }
    }

    val infinite = rememberInfiniteTransition(label = "incoming_call")
    val ring1 by infinite.animateFloat(
        initialValue = 0.68f,
        targetValue = 1.24f,
        animationSpec = infiniteRepeatable(tween(2100, easing = LinearEasing), RepeatMode.Restart),
        label = "ring1"
    )
    val ring1Alpha by infinite.animateFloat(
        initialValue = 0.58f,
        targetValue = 0f,
        animationSpec = infiniteRepeatable(tween(2100, easing = LinearEasing), RepeatMode.Restart),
        label = "ring1Alpha"
    )
    val ring2 by infinite.animateFloat(
        initialValue = 0.68f,
        targetValue = 1.18f,
        animationSpec = infiniteRepeatable(tween(2100, delayMillis = 680, easing = LinearEasing), RepeatMode.Restart),
        label = "ring2"
    )
    val ring2Alpha by infinite.animateFloat(
        initialValue = 0.45f,
        targetValue = 0f,
        animationSpec = infiniteRepeatable(tween(2100, delayMillis = 680, easing = LinearEasing), RepeatMode.Restart),
        label = "ring2Alpha"
    )
    val pulse by infinite.animateFloat(
        initialValue = 1f,
        targetValue = 1.07f,
        animationSpec = infiniteRepeatable(tween(1050, easing = FastOutSlowInEasing), RepeatMode.Reverse),
        label = "acceptPulse"
    )
    val ringingTextAlpha by infinite.animateFloat(
        initialValue = 0.45f,
        targetValue = 0.90f,
        animationSpec = infiniteRepeatable(tween(1100, easing = FastOutSlowInEasing), RepeatMode.Reverse),
        label = "ringingAlpha"
    )

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(
                Brush.verticalGradient(
                    colors = listOf(
                        Color(0xFF141822),
                        Color(0xFF0D1016),
                        Color(0xFF07090D)
                    )
                )
            )
            .background(
                Brush.radialGradient(
                    colors = listOf(
                        accentColor.copy(alpha = 0.36f),
                        accentColor.copy(alpha = 0.12f),
                        Color.Transparent
                    ),
                    radius = 900f
                )
            )
            .statusBarsPadding()
            .navigationBarsPadding()
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 24.dp, vertical = 22.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.SpaceBetween
        ) {
            // Top liquid-glass badge
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = Color.White.copy(alpha = 0.11f),
                border = BorderStroke(0.8.dp, Color.White.copy(alpha = 0.18f))
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.PhoneCallback,
                        contentDescription = null,
                        tint = Color(0xFF34D399),
                        modifier = Modifier.size(15.dp)
                    )
                    Text(
                        text = if (call.urgent) tr("紧急语音来电", "Urgent Voice Call")
                        else tr("语音来电", "Incoming Voice Call"),
                        color = Color.White.copy(alpha = 0.92f),
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            }

            // Center sonar rings + avatar + caller details
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier.size(216.dp)
                ) {
                    Box(
                        modifier = Modifier
                            .size(210.dp)
                            .scale(ring1)
                            .alpha(ring1Alpha)
                            .border(1.5.dp, accentColor.copy(alpha = 0.72f), CircleShape)
                    )
                    Box(
                        modifier = Modifier
                            .size(176.dp)
                            .scale(ring2)
                            .alpha(ring2Alpha)
                            .border(1.2.dp, Color.White.copy(alpha = 0.48f), CircleShape)
                    )
                    Box(
                        modifier = Modifier
                            .size(132.dp)
                            .clip(CircleShape)
                            .background(Color.White.copy(alpha = 0.08f))
                            .border(1.dp, Color.White.copy(alpha = 0.22f), CircleShape),
                        contentAlignment = Alignment.Center
                    ) {
                        AgentAvatar(
                            agent = agent,
                            allAgents = allAgents,
                            gatewayUrl = gatewayUrl,
                            size = 110.dp,
                            livingState = BotLivingState.SPAWNING
                        )
                    }
                }

                Spacer(Modifier.height(14.dp))

                Text(
                    text = displayName,
                    color = Color.White,
                    fontSize = 30.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )

                if (displayTitle.isNotBlank()) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = displayTitle,
                        color = Color.White.copy(alpha = 0.62f),
                        fontSize = 14.5.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }

                if (!call.reason.isNullOrBlank()) {
                    Spacer(Modifier.height(22.dp))
                    Surface(
                        shape = RoundedCornerShape(20.dp),
                        color = Color.White.copy(alpha = 0.10f),
                        border = BorderStroke(0.8.dp, Color.White.copy(alpha = 0.16f)),
                        modifier = Modifier.widthIn(max = 316.dp)
                    ) {
                        Text(
                            text = call.reason,
                            color = Color.White.copy(alpha = 0.92f),
                            fontSize = 14.5.sp,
                            lineHeight = 21.sp,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.padding(horizontal = 18.dp, vertical = 13.dp)
                        )
                    }
                }

                Spacer(Modifier.height(20.dp))
                Text(
                    text = tr("正在响铃…", "Ringing…"),
                    color = Color.White.copy(alpha = ringingTextAlpha),
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium
                )
            }

            // Bottom Decline / Answer buttons
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 24.dp, vertical = 28.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Box(
                        modifier = Modifier
                            .size(74.dp)
                            .shadow(16.dp, CircleShape, ambientColor = Color(0xFFEF4444), spotColor = Color(0xFFEF4444))
                            .clip(CircleShape)
                            .background(Color(0xFFEF4444))
                            .clickable {
                                haptics.reject()
                                onDecline()
                            },
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.CallEnd,
                            contentDescription = tr("挂断", "Decline"),
                            tint = Color.White,
                            modifier = Modifier.size(30.dp)
                        )
                    }
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = tr("挂断", "Decline"),
                        color = Color.White.copy(alpha = 0.88f),
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.Medium
                    )
                }

                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Box(
                        modifier = Modifier
                            .size(74.dp)
                            .scale(pulse)
                            .shadow(16.dp, CircleShape, ambientColor = Color(0xFF22C55E), spotColor = Color(0xFF22C55E))
                            .clip(CircleShape)
                            .background(Color(0xFF22C55E))
                            .clickable {
                                haptics.confirm()
                                onAccept()
                            },
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Call,
                            contentDescription = tr("接听", "Answer"),
                            tint = Color.White,
                            modifier = Modifier.size(30.dp)
                        )
                    }
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = tr("接听", "Answer"),
                        color = Color.White.copy(alpha = 0.88f),
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.Medium
                    )
                }
            }
        }
    }
}

private fun parseHexColorOrDefault(raw: String?, fallback: Color): Color {
    if (raw.isNullOrBlank()) return fallback
    return runCatching { Color(android.graphics.Color.parseColor(raw)) }.getOrDefault(fallback)
}

private fun getSystemVibrator(context: Context): Vibrator? {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val mgr = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
        mgr?.defaultVibrator
    } else {
        @Suppress("DEPRECATION")
        context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
    }
}
