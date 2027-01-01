package dev.rokbot.app

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.core.content.ContextCompat
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.zIndex
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import androidx.lifecycle.ViewModel
import androidx.lifecycle.lifecycleScope
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.AgentExchangeScreen
import dev.rokbot.app.ui.chat.ChatScreen
import dev.rokbot.app.ui.chat.IncomingCallOverlayHost
import dev.rokbot.app.ui.chat.LocalActivePluginDeepLinks
import dev.rokbot.app.ui.chat.LocalInAppLinkHandler
import dev.rokbot.app.ui.chat.LocalVoiceCallController
import dev.rokbot.app.ui.chat.ResolvedPluginDeepLink
import dev.rokbot.app.ui.chat.VoiceCallSessionController
import dev.rokbot.app.ui.chat.VoiceCallSessionHost
import dev.rokbot.app.ui.chat.buildActivePluginDeepLinkRules
import dev.rokbot.app.ui.chat.buildPluginPanelUrl
import dev.rokbot.app.ui.chat.isHostRelativeUrl
import dev.rokbot.app.ui.chat.isInAppDeepLinkUrl
import dev.rokbot.app.ui.chat.isPluginScopedUrl
import dev.rokbot.app.ui.chat.resolveActivePluginDeepLink
import dev.rokbot.app.ui.components.LocalAvatarStyle
import dev.rokbot.app.ui.components.LocalBackSwipeCompleting
import dev.rokbot.app.ui.components.LocalToastController
import dev.rokbot.app.ui.components.RouteScrollRegistry
import dev.rokbot.app.ui.components.RokBotBackSwipeContainer
import dev.rokbot.app.ui.components.RokBotToastController
import dev.rokbot.app.ui.components.RokBotToastTone
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.ToastHost
import dev.rokbot.app.ui.components.selectEffectiveHttpGatewayUrl
import dev.rokbot.app.ui.connectors.ConnectorsScreen
import dev.rokbot.app.ui.detail.AutomationScreen
import dev.rokbot.app.ui.detail.AvatarStyleScreen
import dev.rokbot.app.ui.detail.BotDetailScreen
import dev.rokbot.app.ui.detail.CanvasScreen
import dev.rokbot.app.ui.detail.LibraryScreen
import dev.rokbot.app.ui.detail.SkillDetailScreen
import dev.rokbot.app.ui.home.HomeScreen
import dev.rokbot.app.ui.home.HomeScrollPositionHolder
import dev.rokbot.app.ui.home.ThreadsScreen
import dev.rokbot.app.ui.pairing.ConnectDeepLink
import dev.rokbot.app.ui.pairing.PairingScreen
import dev.rokbot.app.ui.pairing.WelcomeScreen
import dev.rokbot.app.ui.plugins.LocalOpenWorkbenchHandler
import dev.rokbot.app.ui.plugins.LocalWorkbenchWebViewCache
import dev.rokbot.app.ui.plugins.PluginWebPanelDialog
import dev.rokbot.app.ui.plugins.PluginWorkbenchScreen
import dev.rokbot.app.ui.plugins.WorkbenchWebViewCache
import dev.rokbot.app.ui.settings.*
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotTheme
import dev.rokbot.app.ui.theme.clamrokbotDensity
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.Localize
import dev.rokbot.nativeapp.NotificationService
import dev.rokbot.nativeapp.PushManager
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.UiChrome
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID
import kotlin.math.roundToInt

private data class RootConfig(
    val isPaired: Boolean,
    val appearance: String,
    val language: String,
    val avatarStyle: String
)

private data class PendingDeepLink(
    val uri: Uri,
    val verifiedInternalCall: Boolean
)

internal class MainActivityViewModel : ViewModel() {
    val voiceCallController = VoiceCallSessionController()
    val workbenchWebViewCache = WorkbenchWebViewCache()

    override fun onCleared() {
        workbenchWebViewCache.clearAndDestroy()
        voiceCallController.clearSession()
        super.onCleared()
    }
}

class MainActivity : ComponentActivity() {
    private val pendingDeepLink = MutableStateFlow<PendingDeepLink?>(null)
    private val pendingWorkbenchRoute = MutableStateFlow<String?>(null)
    private val activePluginDeepLinkPanel = MutableStateFlow<Triple<String, String, String>?>(null)
    private val activityViewModel: MainActivityViewModel by viewModels()
    internal val voiceCallController: VoiceCallSessionController
        get() = activityViewModel.voiceCallController
    internal val workbenchWebViewCache: WorkbenchWebViewCache
        get() = activityViewModel.workbenchWebViewCache
    private var resumeRefreshJob: Job? = null

    private val repository: ChatRepository
        get() = (application as RokBotApp).repository

    override fun onCreate(savedInstanceState: Bundle?) {
        val initialDark = UiChrome.isDark(this)
        UiChrome.applyThemeBeforeCreate(this)
        val initialBarStyle = if (initialDark) {
            SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
        } else {
            SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
        }
        enableEdgeToEdge(statusBarStyle = initialBarStyle, navigationBarStyle = initialBarStyle)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window?.isStatusBarContrastEnforced = false
            window?.isNavigationBarContrastEnforced = false
        }
        super.onCreate(savedInstanceState)

        val launchConnectParams = if (savedInstanceState == null) {
            intent?.data?.toString()?.let { ConnectDeepLink.parse(it) }
        } else {
            null
        }
        if (savedInstanceState == null) {
            handleIncomingIntent(intent)
        }

        setContent {
            val rootConfig by remember(repository) {
                repository.homeState
                    .map { RootConfig(it.isPaired, it.appearance, it.language, it.avatarStyle) }
                    .distinctUntilChanged()
            }.collectAsState(
                initial = repository.homeState.value.let {
                    RootConfig(it.isPaired, it.appearance, it.language, it.avatarStyle)
                }
            )
            val pluginRuntime by remember(repository) {
                repository.homeState
                    .map { it.pluginRuntime }
                    .distinctUntilChanged()
            }.collectAsState(initial = repository.homeState.value.pluginRuntime)
            val activePluginDeepLinks = remember(pluginRuntime) {
                buildActivePluginDeepLinkRules(pluginRuntime)
            }
            val pendingCallCrash by repository.pendingCallCrashRecovery.collectAsState()
            val context = LocalContext.current
            val scope = rememberCoroutineScope()
            val effectiveLocaleCode = remember(rootConfig.language, rootConfig.isPaired) {
                Localize.getEffectiveLocaleCode(context)
            }
            val isChinese = effectiveLocaleCode == "zh-CN"
            val layoutDir = if (Localize.findEntry(effectiveLocaleCode).rtl) {
                androidx.compose.ui.unit.LayoutDirection.Rtl
            } else {
                androidx.compose.ui.unit.LayoutDirection.Ltr
            }
            var resolvedGateway by remember { mutableStateOf(selectEffectiveHttpGatewayUrl(null, Storage.getGatewayUrl(context))) }
            val liveGateway by repository.api.liveGatewayUrl.collectAsState()
            val activeGatewayUrl = remember(liveGateway, resolvedGateway, rootConfig.isPaired) {
                selectEffectiveHttpGatewayUrl(liveGateway ?: resolvedGateway, Storage.getGatewayUrl(context))
            }
            var pairingGeneration by rememberSaveable { mutableIntStateOf(0) }
            var lastPairedForNav by rememberSaveable { mutableStateOf(rootConfig.isPaired) }
            if (lastPairedForNav != rootConfig.isPaired) {
                if (lastPairedForNav && !rootConfig.isPaired) {
                    pairingGeneration += 1
                }
                lastPairedForNav = rootConfig.isPaired
            }
            val navController = key(pairingGeneration) { rememberNavController() }
            val unpairedNavController = key(pairingGeneration) { rememberNavController() }
            val voiceCallController = this@MainActivity.voiceCallController
            LaunchedEffect(activeGatewayUrl) {
                val gw = activeGatewayUrl
                if (!gw.isNullOrBlank() && voiceCallController.hasActiveCall && voiceCallController.gatewayUrl.isNullOrBlank()) {
                    voiceCallController.updateGatewayUrl(gw)
                }
            }
            val toastController = remember { RokBotToastController() }
            val deepLink by pendingDeepLink.collectAsState()
            val workbenchDeepLink by pendingWorkbenchRoute.collectAsState()
            val pluginDeepLinkPanel by activePluginDeepLinkPanel.collectAsState()
            val initialConnectParams = remember(launchConnectParams) { launchConnectParams }
            val unpairedStartRoute = remember(initialConnectParams) {
                val hasDirectConnect = initialConnectParams != null && (
                    initialConnectParams.autoPair ||
                        !initialConnectParams.url.isNullOrBlank() ||
                        !initialConnectParams.tailcat.isNullOrBlank() ||
                        !initialConnectParams.username.isNullOrBlank() ||
                        !initialConnectParams.password.isNullOrBlank()
                    )
                if (hasDirectConnect) "pairing" else "welcome"
            }
            var prefillHost by remember { mutableStateOf<String?>(null) }
            var prefillUsername by remember { mutableStateOf<String?>(null) }
            var prefillPassword by remember { mutableStateOf<String?>(null) }
            var pendingPostPairTab by remember { mutableStateOf<String?>(null) }
            var pendingConnectTheme by remember { mutableStateOf<String?>(null) }
            var notificationPermissionPrompted by remember { mutableStateOf(false) }

            val notificationPermLauncher = rememberLauncherForActivityResult(
                contract = ActivityResultContracts.RequestPermission()
            ) { granted ->
                NotificationService.createChannels(context)
                NotificationService.sync(context, true)
                PushManager.getInstance(context).syncDeviceAsync(AppContextHolder.isForeground(), true)
                if (!granted) {
                    Toast.makeText(
                        context,
                        if (isChinese) "请在系统设置中开启通知权限以接收 Bot 回复提醒" else "Enable notifications in System Settings to receive Bot alerts",
                        Toast.LENGTH_SHORT
                    ).show()
                }
            }

            LaunchedEffect(rootConfig.isPaired, navController) {
                if (rootConfig.isPaired) {
                    resolvedGateway = repository.api.resolveGatewayUrl(forceRefresh = true)
                    repository.loadSnapshotThenRefresh()
                    NotificationService.createChannels(context)
                    NotificationService.sync(context, false)
                    PushManager.getInstance(context).syncDeviceAsync(AppContextHolder.isForeground(), false)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                        !notificationPermissionPrompted &&
                        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                    ) {
                        notificationPermissionPrompted = true
                        notificationPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                    }
                    val tab = pendingPostPairTab
                    if (tab != null) {
                        pendingPostPairTab = null
                        navigateToTab(navController, tab)
                    }
                } else {
                    workbenchWebViewCache.clearAndDestroy()
                    resolvedGateway = null
                    voiceCallController.clearSession()
                }
            }

            val accountSwitchEpoch by repository.accountSwitchEpoch.collectAsState()
            LaunchedEffect(accountSwitchEpoch) {
                if (accountSwitchEpoch > 0L) {
                    workbenchWebViewCache.clearAndDestroy()
                }
            }

            LaunchedEffect(navController) {
                repository.authExpiredEvents.collect {
                    if (repository.homeState.value.isPaired) {
                        navController.navigate("pairing?host=&username=&password=") {
                            launchSingleTop = true
                        }
                    }
                }
            }

            LaunchedEffect(workbenchDeepLink, rootConfig.isPaired, navController) {
                val wbRoute = workbenchDeepLink ?: return@LaunchedEffect
                if (!rootConfig.isPaired) return@LaunchedEffect
                pendingWorkbenchRoute.value = null
                navController.navigate(wbRoute) { launchSingleTop = true }
            }

            LaunchedEffect(deepLink, rootConfig.isPaired, navController, unpairedNavController) {
                val pending = deepLink ?: return@LaunchedEffect
                pendingDeepLink.value = null
                val uri = pending.uri
                val connectParams = ConnectDeepLink.parse(uri.toString())
                if (connectParams != null) {
                    val targetHost = connectParams.url ?: connectParams.tailcat
                    val hasPairingParams = connectParams.autoPair ||
                        !targetHost.isNullOrBlank() ||
                        !connectParams.username.isNullOrBlank() ||
                        !connectParams.password.isNullOrBlank()
                    if (hasPairingParams) {
                        // Never auto-pair or persist appearance from an unconfirmed deep link;
                        // prefill PairingScreen and require explicit user confirmation.
                        pendingPostPairTab = connectParams.tab
                        pendingConnectTheme = connectParams.theme
                        prefillHost = targetHost
                        prefillUsername = connectParams.username
                        prefillPassword = connectParams.password
                        if (rootConfig.isPaired) {
                            navController.navigate(
                                buildPairingNavRoute(
                                    host = targetHost,
                                    username = connectParams.username,
                                    password = connectParams.password
                                )
                            )
                        } else {
                            unpairedNavController.navigate("pairing") {
                                launchSingleTop = true
                            }
                        }
                    } else if (connectParams.tab != null && rootConfig.isPaired) {
                        navigateToTab(navController, connectParams.tab)
                    }
                    return@LaunchedEffect
                }
                dispatchDeepLink(
                    uri = uri,
                    navController = navController,
                    voiceCallController = voiceCallController,
                    gatewayUrl = activeGatewayUrl,
                    verifiedInternalCall = pending.verifiedInternalCall
                )
            }

            val rootDensity = LocalDensity.current
            val clampedDensity = remember(rootDensity) { clamrokbotDensity(rootDensity) }

            CompositionLocalProvider(
                LocalDensity provides clampedDensity,
                LocalIsChinese provides isChinese,
                dev.rokbot.app.ui.theme.LocalLocaleCode provides effectiveLocaleCode,
                androidx.compose.ui.platform.LocalLayoutDirection provides layoutDir,
                LocalAvatarStyle provides BotAvatarStyle.fromId(rootConfig.avatarStyle),
                LocalVoiceCallController provides voiceCallController,
                LocalToastController provides toastController,
                LocalActivePluginDeepLinks provides activePluginDeepLinks,
                LocalWorkbenchWebViewCache provides workbenchWebViewCache,
                LocalOpenWorkbenchHandler provides { tabId, machineId, conversationId, prompt ->
                    pendingWorkbenchRoute.value = buildWorkbenchNavRoute(
                        tabId = tabId,
                        machineId = machineId,
                        conversationId = conversationId,
                        prompt = prompt
                    )
                },
                LocalInAppLinkHandler provides { rawUrl ->
                    if (isInAppDeepLinkUrl(rawUrl)) {
                        dispatchDeepLink(Uri.parse(rawUrl), navController, voiceCallController, activeGatewayUrl)
                        true
                    } else {
                        false
                    }
                }
            ) {
                RokBotTheme(appearance = rootConfig.appearance) {
                    Surface(
                        modifier = Modifier.fillMaxSize(),
                        color = RokBotPalette.bgPaper
                    ) {
                        Box(modifier = Modifier.fillMaxSize()) {
                            AnimatedContent(
                                targetState = rootConfig.isPaired,
                            transitionSpec = {
                                fadeIn(tween(240, easing = RokNavEasing)) togetherWith
                                    fadeOut(tween(180, easing = RokNavEasing))
                            },
                            label = "root_pairing_transition"
                        ) { paired ->
                            if (!paired) {
                                val isDarkTheme = RokBotPalette.isDark
                                NavHost(
                                    navController = unpairedNavController,
                                    startDestination = unpairedStartRoute,
                                    enterTransition = {
                                        slideInHorizontally(tween(300, easing = RokNavEasing)) { it / 3 } +
                                            fadeIn(tween(260, easing = RokNavEasing))
                                    },
                                    exitTransition = {
                                        slideOutHorizontally(tween(300, easing = RokNavEasing)) { -it / 5 } +
                                            fadeOut(tween(220), targetAlpha = 0.88f)
                                    },
                                    popEnterTransition = {
                                        slideInHorizontally(tween(300, easing = RokNavEasing)) { -it / 5 } +
                                            fadeIn(tween(260), initialAlpha = 0.88f)
                                    },
                                    popExitTransition = {
                                        slideOutHorizontally(tween(300, easing = RokNavEasing)) { it / 3 } +
                                            fadeOut(tween(220))
                                    }
                                ) {
                                    composable("welcome") {
                                        WelcomeScreen(
                                            isDark = isDarkTheme,
                                            isChinese = isChinese,
                                            currentLanguageKey = dev.rokbot.app.ui.settings.readEffectiveLanguageKey(context, rootConfig.language),
                                            onGetStarted = {
                                                unpairedNavController.navigate("pairing") {
                                                    launchSingleTop = true
                                                }
                                            },
                                            onToggleAppearance = {
                                                repository.setAppearance(if (isDarkTheme) "light" else "dark")
                                            },
                                            onSelectLanguage = { langKey ->
                                                repository.setLanguage(langKey)
                                            }
                                        )
                                    }
                                    composable("pairing") {
                                        PairingScreen(
                                            repository = repository,
                                            isModal = false,
                                            initialHost = prefillHost,
                                            initialUsername = prefillUsername,
                                            initialPassword = prefillPassword,
                                            onPairedSuccess = {
                                                prefillHost = null
                                                prefillUsername = null
                                                prefillPassword = null
                                                pendingConnectTheme?.let { repository.setAppearance(it) }
                                                pendingConnectTheme = null
                                                repository.onPairingStateChanged()
                                            },
                                            onBack = if (!rootConfig.isPaired) {
                                                {
                                                    if (!unpairedNavController.popBackStack()) {
                                                        unpairedNavController.navigate("welcome") {
                                                            launchSingleTop = true
                                                        }
                                                    }
                                                }
                                            } else null,
                                            onOpenAbout = {
                                                NativeActivityLauncher.launchAbout(this@MainActivity)
                                            }
                                        )
                                    }
                                }
                            } else {
                                RokBotNavHost(
                                    navController = navController,
                                    repository = repository,
                                    gatewayUrl = activeGatewayUrl,
                                    voiceCallController = voiceCallController,
                                    onSignedOut = {
                                        workbenchWebViewCache.clearAndDestroy()
                                        voiceCallController.clearSession()
                                        ChatRepository.clearPersistentWebViewAndMediaCaches(this@MainActivity)
                                        repository.onPairingStateChanged()
                                    },
                                    onModalPairedSuccess = {
                                        prefillHost = null
                                        prefillUsername = null
                                        prefillPassword = null
                                        pendingConnectTheme?.let { repository.setAppearance(it) }
                                        pendingConnectTheme = null
                                        val tab = pendingPostPairTab
                                        pendingPostPairTab = null
                                        if (tab != null) {
                                            navigateToTab(navController, tab)
                                        }
                                    },
                                    onModalPairingCancelled = {
                                        pendingConnectTheme = null
                                        pendingPostPairTab = null
                                    }
                                )
                            }
                        }

                        ToastHost(
                            controller = toastController,
                            modifier = Modifier.zIndex(90f)
                        )

                        pendingCallCrash?.let { crashedCall ->
                            if (rootConfig.isPaired) {
                                val botLabel = crashedCall.agentName.ifBlank { crashedCall.agentId }
                                androidx.compose.material3.AlertDialog(
                                    onDismissRequest = { repository.dismissInterruptedVoiceCall() },
                                    shape = SquircleShape(dev.rokbot.design.tokens.RokBotRadius.card),
                                    title = {
                                        androidx.compose.material3.Text(
                                            tr("恢复中断的语音通话记录？", "Recover interrupted voice call?")
                                        )
                                    },
                                    text = {
                                        androidx.compose.material3.Text(
                                            tr(
                                                "检测到与「$botLabel」的通话意外中断（${crashedCall.turns.size} 条对话片段）。是否保存为通话记录？",
                                                "A voice call with \"$botLabel\" ended unexpectedly (${crashedCall.turns.size} turns). Save its transcript receipt?"
                                            )
                                        )
                                    },
                                    confirmButton = {
                                        val crashSavedMsg = tr("已恢复通话记录", "Call transcript saved")
                                        androidx.compose.material3.TextButton(
                                            onClick = {
                                                val recovered = repository.recoverInterruptedVoiceCall()
                                                if (recovered != null) {
                                                    toastController.show(
                                                        crashSavedMsg,
                                                        RokBotToastTone.SUCCESS
                                                    )
                                                    navController.navigate(buildChatNavRoute(recovered.agentId)) {
                                                        launchSingleTop = true
                                                    }
                                                }
                                            }
                                        ) {
                                            androidx.compose.material3.Text(tr("保存记录", "Save Transcript"))
                                        }
                                    },
                                    dismissButton = {
                                        androidx.compose.material3.TextButton(
                                            onClick = { repository.dismissInterruptedVoiceCall() }
                                        ) {
                                            androidx.compose.material3.Text(tr("丢弃", "Discard"))
                                        }
                                    }
                                )
                            }
                        }

                        pluginDeepLinkPanel?.let { (_, panelTitle, panelUrl) ->
                            PluginWebPanelDialog(
                                title = panelTitle,
                                url = panelUrl,
                                gatewayOrigin = activeGatewayUrl,
                                authToken = Storage.getToken(this@MainActivity)?.takeIf { it.isNotBlank() },
                                onDismiss = { activePluginDeepLinkPanel.value = null }
                            )
                        }
                        }
                    }
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        repository.refreshPreferencesFromStorage()
        val pairedNow = Storage.isPaired(this)
        if (pairedNow != repository.homeState.value.isPaired) {
            repository.onPairingStateChanged()
        } else if (pairedNow) {
            repository.markForegroundActivityResumed()
            NotificationService.sync(this)
            PushManager.getInstance(this).syncDeviceAsync(true, false)
            resumeRefreshJob?.cancel()
            resumeRefreshJob = lifecycleScope.launch(Dispatchers.IO) {
                repository.performForegroundResumeRefresh()
            }
        }
    }

    override fun onDestroy() {
        if (!isChangingConfigurations) {
            workbenchWebViewCache.clearAndDestroy()
        }
        super.onDestroy()
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= android.content.ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
            level >= android.content.ComponentCallbacks2.TRIM_MEMORY_COMPLETE
        ) {
            workbenchWebViewCache.clearAndDestroy()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    internal fun setLockScreenCallWake(enabled: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(enabled)
            setTurnScreenOn(enabled)
        } else {
            @Suppress("DEPRECATION")
            val flags = WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            if (enabled) {
                window.addFlags(flags)
            } else {
                window.clearFlags(flags)
            }
        }
    }

    internal companion object {
        internal fun shouldKeepLockScreenCallWake(
            hasIncomingCall: Boolean,
            hasActiveCall: Boolean
        ): Boolean = hasIncomingCall || hasActiveCall
    }

    private fun clearConsumedIntent(intent: Intent?) {
        if (intent == null) return
        val hasDeepLinkOrCall = intent.data != null ||
            intent.action == Intent.ACTION_VIEW ||
            intent.hasExtra(NotificationService.EXTRA_CALL_ID) ||
            intent.hasExtra(NotificationService.EXTRA_AGENT_ID) ||
            intent.hasExtra(RokBotStatusWidgetProvider.EXTRA_START_VOICE_CALL)
        if (!hasDeepLinkOrCall) return
        intent.action = null
        intent.data = null
        intent.replaceExtras(null as Bundle?)
    }

    private fun handleIncomingIntent(intent: Intent?) {
        try {
            val data = intent?.data
            val isVerifiedInternal = NotificationService.isVerifiedInternalCallIntent(this, intent)
            val extraCallId = intent?.getStringExtra(NotificationService.EXTRA_CALL_ID)?.takeIf { it.isNotBlank() }
            val uriCallId = data?.getQueryParameter("incomingCallId")?.takeIf { it.isNotBlank() }
            if ((extraCallId != null || uriCallId != null) && isVerifiedInternal) {
                NotificationService.cancelIncomingCallNotification(this)
                setLockScreenCallWake(true)
                val callAction = data?.getQueryParameter("callAction")
                if (callAction != "accept" && extraCallId != null) {
                    val now = System.currentTimeMillis()
                    repository.presentIncomingCallFromIntent(
                        dev.rokbot.app.data.model.IncomingVoiceCallEvent(
                            callId = extraCallId,
                            agentId = intent.getStringExtra(NotificationService.EXTRA_AGENT_ID).orEmpty().ifBlank { "agent-default" },
                            agentName = intent.getStringExtra(NotificationService.EXTRA_AGENT_NAME),
                            agentTitle = intent.getStringExtra(NotificationService.EXTRA_AGENT_TITLE),
                            avatarColor = intent.getStringExtra(NotificationService.EXTRA_AVATAR_COLOR),
                            avatarShape = intent.getStringExtra(NotificationService.EXTRA_AVATAR_SHAPE),
                            avatarStyle = intent.getStringExtra(NotificationService.EXTRA_AVATAR_STYLE)?.takeIf { it.isNotBlank() },
                            avatarUrl = intent.getStringExtra(NotificationService.EXTRA_AVATAR_URL)?.takeIf { it.isNotBlank() },
                            reason = intent.getStringExtra(NotificationService.EXTRA_REASON),
                            urgent = intent.getBooleanExtra(NotificationService.EXTRA_URGENT, false),
                            createdAtMs = now,
                            expiresAtMs = intent.getLongExtra(NotificationService.EXTRA_EXPIRES_AT_MS, now + 45_000L)
                        )
                    )
                }
            }
            if (data == null) return
            if (BuildConfig.DEBUG && data.scheme == "rokbot-local" && data.host == "debug" && data.path == "/live-activity") {
                val mode = data.getQueryParameter("mode") ?: "all"
                dev.rokbot.app.live.LiveActivityManager.triggerDebugPreview(this, mode)
                return
            }
            if (BuildConfig.DEBUG && data.scheme == "rokbot-local" && data.host == "debug" && data.path == "/incoming-call") {
                repository.showDebugIncomingCall(
                    agentId = data.getQueryParameter("agentId"),
                    agentName = data.getQueryParameter("name"),
                    reason = data.getQueryParameter("reason"),
                    urgent = data.getQueryParameter("urgent") == "1"
                )
                return
            }
            if (BuildConfig.DEBUG && data.scheme == "rokbot-local" && data.host == "debug" && data.path == "/proactive-settings") {
                startActivity(
                    Intent(this, dev.rokbot.nativeapp.ProactiveSettingsActivity::class.java).apply {
                        putExtra(dev.rokbot.nativeapp.ProactiveSettingsActivity.EXTRA_DEBUG_PREVIEW, true)
                    }
                )
                return
            }
            pendingDeepLink.value = PendingDeepLink(uri = data, verifiedInternalCall = isVerifiedInternal)
        } finally {
            clearConsumedIntent(intent)
        }
    }

    private fun openPluginDeepLinkPanel(
        resolved: ResolvedPluginDeepLink,
        gatewayUrl: String?
    ) {
        lifecycleScope.launch {
            val base = (selectEffectiveHttpGatewayUrl(gatewayUrl, null)
                ?: selectEffectiveHttpGatewayUrl(repository.api.currentGatewayUrl(), null)
                ?: selectEffectiveHttpGatewayUrl(repository.api.resolveGatewayUrl(), null)
                ?: selectEffectiveHttpGatewayUrl(Storage.getGatewayUrl(this@MainActivity), null))
                .orEmpty()
                .trimEnd('/')
            val isZh = Localize.isChinese(this@MainActivity)
            if (base.isBlank()) {
                Toast.makeText(
                    this@MainActivity,
                    if (isZh) "未连接到 Host，无法打开插件页面" else "Host unavailable for plugin page",
                    Toast.LENGTH_SHORT
                ).show()
                return@launch
            }
            val isDark = UiChrome.isDark(this@MainActivity)
            val themeParam = if (isDark) "dark" else "light"
            val langParam = if (isZh) "zh" else "en"
            val ticketInfo = repository.api.issuePluginUiTicket(resolved.rule.pluginId)
            val rawUrl = buildPluginPanelUrl(
                gatewayBaseUrl = base,
                resolved = resolved,
                ticket = ticketInfo?.first,
                ticketUiUrl = ticketInfo?.second,
                theme = themeParam,
                lang = langParam
            )
            val title = resolved.rule.resolveTitle(isZh)
            activePluginDeepLinkPanel.value = Triple(resolved.rule.pluginId, title, rawUrl)
        }
    }

    private fun openHostRelativeExternalUrl(relativePath: String, gatewayUrl: String?) {
        lifecycleScope.launch {
            val base = (selectEffectiveHttpGatewayUrl(gatewayUrl, null)
                ?: selectEffectiveHttpGatewayUrl(repository.api.currentGatewayUrl(), null)
                ?: selectEffectiveHttpGatewayUrl(repository.api.resolveGatewayUrl(), null)
                ?: selectEffectiveHttpGatewayUrl(Storage.getGatewayUrl(this@MainActivity), null))
                .orEmpty()
                .trimEnd('/')
            val resolved = if (base.isNotBlank()) "$base$relativePath" else ""
            val opened = resolved.isNotBlank() && runCatching {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(resolved)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }.isSuccess
            if (!opened) {
                Toast.makeText(
                    this@MainActivity,
                    if (Localize.isChinese(this@MainActivity)) "无法打开链接" else "Unable to open link",
                    Toast.LENGTH_SHORT
                ).show()
            }
        }
    }

    private fun isAboutDeepLink(uri: Uri?): Boolean {
        if (uri == null) return false
        val normalized = AppContextHolder.normalizeDeepLink(uri.toString()) ?: return false
        return normalized.contains("/about")
    }

    private fun navigateToTab(navController: NavHostController, tab: String) {
        when (tab.lowercase()) {
            "home" -> navController.navigate("home") {
                popUpTo(navController.graph.startDestinationId) { inclusive = false }
                launchSingleTop = true
            }
            "connectors" -> navController.navigate("connectors?agentId=") { launchSingleTop = true }
            "avatar" -> navController.navigate("avatar-style?agentId=") { launchSingleTop = true }
            "settings" -> navController.navigate("settings?anchor=") { launchSingleTop = true }
            "chat" -> {
                val firstAgent = repository.homeState.value.agents.firstOrNull()?.id
                if (!firstAgent.isNullOrBlank()) {
                    navController.navigate("chat/${Uri.encode(firstAgent)}") { launchSingleTop = true }
                }
            }
        }
    }

    private fun dispatchDeepLink(
        uri: Uri,
        navController: NavHostController,
        voiceCallController: VoiceCallSessionController? = null,
        gatewayUrl: String? = null,
        verifiedInternalCall: Boolean = false
    ) {
        if (uri.scheme?.equals("rokbot", ignoreCase = true) == true &&
            uri.host?.equals("oauth", ignoreCase = true) == true
        ) {
            val status = uri.getQueryParameter("status") ?: "ok"
            val connectorId = uri.getQueryParameter("connectorId")
            val error = uri.getQueryParameter("error")
            repository.emitOAuthCallback(
                ChatRepository.OAuthCallbackEvent(status = status, connectorId = connectorId, error = error)
            )
            return
        }
        val raw = uri.toString()
        val normalized = AppContextHolder.normalizeDeepLink(raw) ?: raw
        val parsed = Uri.parse(normalized)
        val host = parsed.host?.lowercase().orEmpty()

        if (!Storage.isPaired(this)) {
            if (isAboutDeepLink(parsed)) {
                NativeActivityLauncher.launchAbout(this)
            }
            return
        }

        if (isPluginScopedUrl(raw)) {
            val activeRules = buildActivePluginDeepLinkRules(repository.homeState.value.pluginRuntime)
            val resolved = resolveActivePluginDeepLink(raw, activeRules)
            if (resolved != null) {
                if (resolved.rule.openMode == "workbench") {
                    val tabId = resolved.rule.workbenchTabId ?: resolved.rule.pluginId
                    val machine = resolved.target.queryParams.firstOrNull { it.first == "machine" || it.first == "machineId" }?.second.orEmpty()
                    val conv = resolved.target.queryParams.firstOrNull { it.first == "c" || it.first == "conversationId" }?.second
                        ?: resolved.target.relativePath?.let { Regex("/c/([^/?#]+)").find(it)?.groupValues?.getOrNull(1) }.orEmpty()
                    pendingWorkbenchRoute.value = buildWorkbenchNavRoute(
                        tabId = tabId,
                        machineId = machine,
                        conversationId = conv
                    )
                } else {
                    openPluginDeepLinkPanel(resolved, gatewayUrl)
                }
            } else {
                Toast.makeText(
                    this,
                    if (Localize.isChinese(this)) "该插件未启用或未安装" else "This plugin is not enabled or installed",
                    Toast.LENGTH_SHORT
                ).show()
            }
            return
        }

        if (isHostRelativeUrl(raw)) {
            val canvasMatch = Regex("/canvas/app/([^/?#\\s]+)", RegexOption.IGNORE_CASE).find(raw)
            val canvasId = canvasMatch?.groupValues?.getOrNull(1)?.takeIf { it.isNotBlank() }
            if (canvasId != null) {
                NativeActivityLauncher.launchCanvas(this, canvasId, null)
            } else {
                openHostRelativeExternalUrl(raw.trim(), gatewayUrl)
            }
            return
        }

        if (host == "updates" || host == "update") {
            startActivity(Intent(this, dev.rokbot.nativeapp.UpdateActivity::class.java))
            return
        }

        if (host == "agent") {
            val agentId = AppContextHolder.parseAgentId(parsed) ?: parsed.pathSegments.firstOrNull()
            if (!agentId.isNullOrBlank()) {
                repository.primeChatFromMemoryCache(agentId)
                navController.navigate("home") {
                    popUpTo(navController.graph.startDestinationId) { inclusive = false }
                    launchSingleTop = true
                }
                navController.navigate("chat/${Uri.encode(agentId)}")
                val startVoice = verifiedInternalCall &&
                    (uri.getQueryParameter("voice") == "1" || parsed.getQueryParameter("voice") == "1")
                val incomingCallId = (uri.getQueryParameter("incomingCallId") ?: parsed.getQueryParameter("incomingCallId"))?.takeIf { it.isNotBlank() }
                val callAction = (uri.getQueryParameter("callAction") ?: parsed.getQueryParameter("callAction"))?.lowercase()
                if (verifiedInternalCall && incomingCallId != null) {
                    NotificationService.cancelIncomingCallNotification(this)
                    if (callAction == "accept" || startVoice) {
                        val agents = repository.homeState.value.agents
                        val target = agents.find { it.id == agentId }
                            ?: dev.rokbot.app.data.model.AgentSummary(id = agentId, name = agentId)
                        repository.acceptIncomingCallById(incomingCallId)
                        if (!target.isGroup && voiceCallController != null) {
                            val immediateGateway = selectEffectiveHttpGatewayUrl(
                                gatewayUrl,
                                repository.api.currentGatewayUrl()
                            ) ?: selectEffectiveHttpGatewayUrl(null, Storage.getGatewayUrl(this))
                            voiceCallController.startOrExpandCall(
                                agent = target,
                                agents = agents,
                                gateway = immediateGateway,
                                callId = incomingCallId,
                                incomingCallId = incomingCallId
                            )
                            if (immediateGateway == null) {
                                lifecycleScope.launch(Dispatchers.IO) {
                                    val resolved = selectEffectiveHttpGatewayUrl(
                                        repository.api.resolveGatewayUrl(),
                                        null
                                    )
                                    if (!resolved.isNullOrBlank()) {
                                        withContext(Dispatchers.Main) {
                                            voiceCallController.updateGatewayUrl(resolved)
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        lifecycleScope.launch(Dispatchers.IO) {
                            repository.refreshActiveIncomingCall()
                        }
                    }
                } else if (startVoice && voiceCallController != null) {
                    val agents = repository.homeState.value.agents
                    val target = agents.find { it.id == agentId }
                        ?: dev.rokbot.app.data.model.AgentSummary(id = agentId, name = agentId)
                    if (!target.isGroup) {
                        val immediateGateway = selectEffectiveHttpGatewayUrl(
                            gatewayUrl,
                            repository.api.currentGatewayUrl()
                        ) ?: selectEffectiveHttpGatewayUrl(null, Storage.getGatewayUrl(this))
                        voiceCallController.startOrExpandCall(target, agents, immediateGateway)
                        if (immediateGateway == null) {
                            lifecycleScope.launch(Dispatchers.IO) {
                                val resolved = selectEffectiveHttpGatewayUrl(
                                    repository.api.resolveGatewayUrl(),
                                    null
                                )
                                if (!resolved.isNullOrBlank()) {
                                    withContext(Dispatchers.Main) {
                                        voiceCallController.updateGatewayUrl(resolved)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            return
        }

        if (host == "settings") {
            val anchor = parsed.pathSegments.firstOrNull()?.lowercase().orEmpty()
            when (anchor) {
                "connectors" -> {
                    navController.navigate("connectors?agentId=")
                    return
                }
                "avatar-style" -> {
                    navController.navigate("avatar-style?agentId=")
                    return
                }
                "connection" -> {
                    navController.navigate("pairing?host=&username=&password=")
                    return
                }
                "diagnostics", "diagnostic" -> {
                    navController.navigate("settings?anchor=diagnostics")
                    navController.navigate("settings/sub/${SettingsSubpageRoute.DIAGNOSTICS.route}")
                    return
                }
                "appearance", "theme" -> {
                    navController.navigate("settings?anchor=$anchor")
                    navController.navigate("settings/sub/${SettingsSubpageRoute.APPEARANCE.route}")
                    return
                }
                "widget", "widgets", "widget-style" -> {
                    navController.navigate("settings?anchor=widget-style")
                    navController.navigate("settings/sub/${SettingsSubpageRoute.WIDGET_STYLE.route}")
                    return
                }
                "language" -> {
                    navController.navigate("settings?anchor=$anchor")
                    navController.navigate("settings/sub/${SettingsSubpageRoute.LANGUAGE.route}")
                    return
                }
                "timezone" -> {
                    navController.navigate("settings?anchor=$anchor")
                    navController.navigate("settings/sub/${SettingsSubpageRoute.TIMEZONE.route}")
                    return
                }
                "notification-sound", "sound" -> {
                    navController.navigate("settings?anchor=$anchor")
                    navController.navigate("settings/sub/${SettingsSubpageRoute.SOUND_PREVIEW.route}")
                    return
                }
                "auto-review" -> {
                    navController.navigate("settings?anchor=$anchor")
                    navController.navigate("settings/sub/${SettingsSubpageRoute.AUTO_REVIEW.route}")
                    return
                }
                "haptics" -> {
                    navController.navigate("settings?anchor=$anchor")
                    navController.navigate("settings/sub/${SettingsSubpageRoute.HAPTICS.route}")
                    return
                }
                "input-suggestions", "suggestions" -> {
                    navController.navigate("settings?anchor=$anchor")
                    navController.navigate("settings/sub/${SettingsSubpageRoute.INPUT_SUGGESTIONS.route}")
                    return
                }
                "model", "models" -> {
                    navController.navigate("settings?anchor=$anchor")
                    navController.navigate("settings/sub/${SettingsSubpageRoute.MODELS.route}")
                    return
                }
                "account", "profile" -> {
                    navController.navigate("settings?anchor=$anchor")
                    navController.navigate("settings/sub/${SettingsSubpageRoute.ACCOUNT_PROFILE.route}")
                    return
                }
                "usage" -> {
                    NativeActivityLauncher.launchUsage(navController.context)
                    return
                }
                "computers" -> {
                    navController.navigate("computers")
                    return
                }
                "push", "push-settings" -> {
                    navController.navigate("push-settings")
                    return
                }
                "update", "updates" -> {
                    navController.navigate("updates?startDownload=false&autoInstall=false") { launchSingleTop = true }
                    return
                }
                "notifications" -> {
                    navController.navigate("settings?anchor=notifications") { launchSingleTop = true }
                    return
                }
                "vault", "secrets" -> {
                    navController.navigate("vault?agentId=") { launchSingleTop = true }
                    return
                }
                "device-tools" -> {
                    navController.navigate("device-tools") { launchSingleTop = true }
                    return
                }
                "devices", "manage-devices" -> {
                    navController.navigate("manage-devices") { launchSingleTop = true }
                    return
                }
            }
            if (NativeActivityLauncher.launchSettingsDeepLink(this, normalized)) {
                return
            }
            navController.navigate("settings?anchor=${Uri.encode(anchor)}")
        }
    }
}

private val RokNavEasing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)

internal fun buildChatNavRoute(
    agentId: String,
    jumpEntryId: String? = null,
    jumpToken: String? = null,
    openSearch: Boolean = false
): String {
    val encodedAgent = Uri.encode(agentId)
    val params = mutableListOf<String>()
    if (!jumpEntryId.isNullOrBlank()) {
        val token = jumpToken?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        params += "jumpEntryId=${Uri.encode(jumpEntryId)}"
        params += "jumpToken=${Uri.encode(token)}"
    }
    if (openSearch) {
        params += "openSearch=true"
    }
    return if (params.isEmpty()) "chat/$encodedAgent" else "chat/$encodedAgent?${params.joinToString("&")}"
}

/** Builds a `pairing` route with single-encoded optional connection prefill query parameters. */
internal fun buildPairingNavRoute(
    host: String? = null,
    username: String? = null,
    password: String? = null
): String =
    "pairing?host=${Uri.encode(host.orEmpty())}&username=${Uri.encode(username.orEmpty())}&password=${Uri.encode(password.orEmpty())}"

/** Builds a `workbench` route with single-encoded optional tab, machine, conversation, and prompt query parameters. */
internal fun buildWorkbenchNavRoute(
    tabId: String? = null,
    machineId: String? = null,
    conversationId: String? = null,
    prompt: String? = null
): String =
    "workbench?tabId=${Uri.encode(tabId.orEmpty())}&machineId=${Uri.encode(machineId.orEmpty())}&conversationId=${Uri.encode(conversationId.orEmpty())}&prompt=${Uri.encode(prompt.orEmpty())}"

/**
 * Reads a string argument already decoded once by Navigation Compose when populating
 * [NavBackStackEntry.arguments], avoiding double-decoding corruption on `%` sequences.
 */
internal fun NavBackStackEntry?.navStringArg(key: String): String =
    this?.arguments?.getString(key).orEmpty()

/**
 * Reads an optional non-blank string argument already decoded once by Navigation Compose.
 */
internal fun NavBackStackEntry?.navOptionalStringArg(key: String): String? =
    this?.arguments?.getString(key)?.takeIf { it.isNotBlank() }

@Composable
private fun RokBotNavHost(
    navController: NavHostController,
    repository: ChatRepository,
    gatewayUrl: String?,
    voiceCallController: VoiceCallSessionController,
    onSignedOut: () -> Unit,
    onModalPairedSuccess: () -> Unit = {},
    onModalPairingCancelled: () -> Unit = {}
) {
    var consumedInteractivePop by remember { mutableStateOf(false) }
    val hapticsEnabled by remember(repository) {
        repository.homeState.map { it.hapticsEnabled }.distinctUntilChanged()
    }.collectAsState(initial = repository.homeState.value.hapticsEnabled)
    val routeScrollRegistry = remember { RouteScrollRegistry() }
    val homeScrollPositionHolder = routeScrollRegistry.home
    LaunchedEffect(consumedInteractivePop) {
        if (consumedInteractivePop) {
            delay(160L)
            consumedInteractivePop = false
        }
    }
    val currentBackStackEntry by navController.currentBackStackEntryAsState()
    val currentRoutePattern = currentBackStackEntry?.destination?.route.orEmpty()
    val isOnChatOrDetailRoute = currentRoutePattern.startsWith("chat/") || currentRoutePattern.startsWith("detail/")
    val quickNavigateFromCompletingBack: (fromEntryId: String, route: String) -> Unit = { fromEntryId, route ->
        if (navController.currentBackStackEntry?.id == fromEntryId) {
            consumedInteractivePop = true
            navController.popBackStack()
        }
        navController.navigate(route) {
            launchSingleTop = true
        }
    }
    val quickOpenChatFromCompletingBack: (fromEntryId: String, tappedAgentId: String) -> Unit = { fromEntryId, tappedAgentId ->
        repository.primeChatFromMemoryCache(tappedAgentId)
        quickNavigateFromCompletingBack(fromEntryId, buildChatNavRoute(tappedAgentId))
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(RokBotPalette.bgPaper)
    ) {
        NavHost(
            navController = navController,
            startDestination = "home",
            enterTransition = {
                consumedInteractivePop = false
                slideInHorizontally(animationSpec = tween(320, easing = RokNavEasing)) { it }
            },
            exitTransition = {
                slideOutHorizontally(animationSpec = tween(320, easing = RokNavEasing)) {
                    -(it * 0.28f).roundToInt()
                } + fadeOut(animationSpec = tween(320, easing = RokNavEasing), targetAlpha = 0.86f)
            },
            popEnterTransition = {
                if (consumedInteractivePop) {
                    EnterTransition.None
                } else {
                    slideInHorizontally(animationSpec = tween(280, easing = RokNavEasing)) {
                        -(it * 0.28f).roundToInt()
                    } + fadeIn(animationSpec = tween(280, easing = RokNavEasing), initialAlpha = 0.86f)
                }
            },
            popExitTransition = {
                if (consumedInteractivePop) {
                    ExitTransition.None
                } else {
                    slideOutHorizontally(animationSpec = tween(280, easing = RokNavEasing)) { it }
                }
            }
        ) {
        composable("home") {
            HomeScreen(
                repository = repository,
                gatewayUrl = gatewayUrl,
                onOpenChat = { agentId ->
                    repository.primeChatFromMemoryCache(agentId)
                    navController.navigate(buildChatNavRoute(agentId)) {
                        launchSingleTop = true
                    }
                },
                onOpenSettings = {
                    navController.navigate("settings?anchor=")
                },
                onOpenSettingsTarget = { target ->
                    when (target) {
                        is dev.rokbot.app.ui.home.SettingsSearchTarget.Subpage -> {
                            navController.navigate("settings?anchor=${Uri.encode(target.anchor)}") { launchSingleTop = true }
                            navController.navigate("settings/sub/${target.route.route}")
                        }
                        is dev.rokbot.app.ui.home.SettingsSearchTarget.SettingsHome -> {
                            navController.navigate("settings?anchor=${Uri.encode(target.anchor)}") { launchSingleTop = true }
                        }
                        dev.rokbot.app.ui.home.SettingsSearchTarget.Connectors -> navController.navigate("connectors?agentId=")
                        dev.rokbot.app.ui.home.SettingsSearchTarget.AvatarStyle -> navController.navigate("avatar-style?agentId=")
                        dev.rokbot.app.ui.home.SettingsSearchTarget.Computers -> navController.navigate("computers")
                        dev.rokbot.app.ui.home.SettingsSearchTarget.Vault -> navController.navigate("vault?agentId=")
                        dev.rokbot.app.ui.home.SettingsSearchTarget.DeviceTools -> navController.navigate("device-tools")
                        dev.rokbot.app.ui.home.SettingsSearchTarget.PushSettings -> navController.navigate("push-settings")
                        dev.rokbot.app.ui.home.SettingsSearchTarget.Updates -> {
                            navController.navigate("updates?startDownload=false&autoInstall=false") { launchSingleTop = true }
                        }
                        dev.rokbot.app.ui.home.SettingsSearchTarget.Usage -> NativeActivityLauncher.launchUsage(navController.context)
                        dev.rokbot.app.ui.home.SettingsSearchTarget.Proactive -> NativeActivityLauncher.launchProactiveSettings(navController.context)
                        dev.rokbot.app.ui.home.SettingsSearchTarget.TaskProgress -> NativeActivityLauncher.launchTaskProgress(navController.context)
                        dev.rokbot.app.ui.home.SettingsSearchTarget.CodingWorkbench ->
                            navController.navigate("workbench?tabId=coding-workbench&machineId=&conversationId=&prompt=") { launchSingleTop = true }
                        dev.rokbot.app.ui.home.SettingsSearchTarget.Migrate -> NativeActivityLauncher.launchMigrate(navController.context)
                        dev.rokbot.app.ui.home.SettingsSearchTarget.About -> NativeActivityLauncher.launchAbout(navController.context)
                    }
                },
                onOpenConnectors = {
                    navController.navigate("connectors?agentId=")
                },
                onOpenWorkbench = { tabId ->
                    navController.navigate("workbench?tabId=${Uri.encode(tabId.orEmpty())}&machineId=&conversationId=&prompt=") {
                        launchSingleTop = true
                    }
                },
                onOpenPairing = {
                    navController.navigate("pairing?host=&username=&password=")
                },
                onOpenNotificationSettings = {
                    // Settings home, highlighting the Notifications section (master switch,
                    // frequency, sound preview, push provider).
                    navController.navigate("settings?anchor=notifications") { launchSingleTop = true }
                },
                onOpenChatEntry = { agentId, entryId ->
                    navController.navigate(buildChatNavRoute(agentId, jumpEntryId = entryId))
                },
                onOpenBotDetail = { agentId ->
                    navController.navigate("detail/${Uri.encode(agentId)}")
                },
                onOpenThreads = {
                    navController.navigate("threads")
                },
                onOpenUpdates = { autoInstall ->
                    navController.navigate("updates?startDownload=false&autoInstall=$autoInstall") {
                        launchSingleTop = true
                    }
                },
                onOpenDiagnostics = {
                    navController.navigate("settings/sub/${SettingsSubpageRoute.DIAGNOSTICS.route}")
                },
                scrollPositionHolder = homeScrollPositionHolder
            )
        }

        composable(
            route = "chat/{agentId}?jumpEntryId={jumpEntryId}&jumpToken={jumpToken}&openSearch={openSearch}",
            arguments = listOf(
                navArgument("agentId") { type = NavType.StringType },
                navArgument("jumpEntryId") { type = NavType.StringType; defaultValue = "" },
                navArgument("jumpToken") { type = NavType.StringType; defaultValue = "" },
                navArgument("openSearch") { type = NavType.BoolType; defaultValue = false }
            )
        ) { entry ->
            val agentId = entry.navStringArg("agentId")
            val jumpEntryId = entry.navOptionalStringArg("jumpEntryId")
            val jumpToken = entry.navOptionalStringArg("jumpToken")
            val openSearch = entry.arguments?.getBoolean("openSearch") ?: false
            val consumedTokenInSavedState = entry.savedStateHandle.get<String>("consumed_jump_token")
            val effectiveJumpToken = jumpToken ?: jumpEntryId
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember {
                derivedStateOf { repository.homeState.value.hapticsEnabled }
            }
            val interactiveBack: () -> Unit = {
                if (navController.currentBackStackEntry?.id == entry.id) {
                    consumedInteractivePop = true
                    if (!navController.popBackStack()) {
                        consumedInteractivePop = false
                    }
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                if (navController.currentBackStackEntry?.id == entry.id) {
                    consumedInteractivePop = false
                    navController.popBackStack()
                }
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ ->
                    UnderlyingRoutePreview(
                        previousEntry = previousEntry,
                        repository = repository,
                        gatewayUrl = gatewayUrl,
                        onQuickOpenChat = { tappedId -> quickOpenChatFromCompletingBack(entry.id, tappedId) },
                        onQuickNavigateRoute = { route -> quickNavigateFromCompletingBack(entry.id, route) },
                        homeScrollPositionHolder = homeScrollPositionHolder,
                        scrollRegistry = routeScrollRegistry
                    )
                }
            ) {
                ChatScreen(
                    agentId = agentId,
                    repository = repository,
                    gatewayUrl = gatewayUrl,
                    onBack = buttonOrSystemBack,
                    onOpenBotDetail = { id ->
                        navController.navigate("detail/${Uri.encode(id)}")
                    },
                    onOpenBotChat = { id ->
                        if (id != agentId) {
                            repository.primeChatFromMemoryCache(id)
                            navController.navigate(buildChatNavRoute(id))
                        }
                    },
                    onOpenSkillDetail = { targetAgentId, skillId ->
                        navController.navigate("skill-detail/${Uri.encode(targetAgentId)}/${Uri.encode(skillId)}")
                    },
                    onOpenAgentExchange = { selfId, peerId, peerName ->
                        navController.navigate(
                            "agent-exchange/${Uri.encode(selfId)}/${Uri.encode(peerId)}?peerName=${Uri.encode(peerName)}"
                        )
                    },
                    initialJumpEntryId = if (effectiveJumpToken != null && consumedTokenInSavedState == effectiveJumpToken) null else jumpEntryId,
                    initialJumpToken = effectiveJumpToken,
                    initialOpenSearch = openSearch,
                    onConsumeJump = { token ->
                        entry.savedStateHandle["consumed_jump_token"] = token
                    },
                    onOpenDiagnostics = {
                        navController.navigate("settings/sub/${SettingsSubpageRoute.DIAGNOSTICS.route}")
                    }
                )
            }
        }

        composable(
            route = "agent-exchange/{agentId}/{peerAgentId}?peerName={peerName}",
            arguments = listOf(
                navArgument("agentId") { type = NavType.StringType },
                navArgument("peerAgentId") { type = NavType.StringType },
                navArgument("peerName") { type = NavType.StringType; defaultValue = "" }
            )
        ) { entry ->
            val selfId = entry.navStringArg("agentId")
            val peerId = entry.navStringArg("peerAgentId")
            val peerName = entry.navStringArg("peerName")
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember {
                derivedStateOf { repository.homeState.value.hapticsEnabled }
            }
            val interactiveBack: () -> Unit = {
                if (navController.currentBackStackEntry?.id == entry.id) {
                    consumedInteractivePop = true
                    if (!navController.popBackStack()) {
                        (navController.context as? android.app.Activity)?.finish()
                    }
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                if (navController.currentBackStackEntry?.id == entry.id) {
                    if (!navController.popBackStack()) {
                        (navController.context as? android.app.Activity)?.finish()
                    }
                }
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ ->
                    UnderlyingRoutePreview(
                        previousEntry = previousEntry,
                        repository = repository,
                        gatewayUrl = gatewayUrl,
                        onQuickOpenChat = { tappedId -> quickOpenChatFromCompletingBack(entry.id, tappedId) },
                        onQuickNavigateRoute = { route -> quickNavigateFromCompletingBack(entry.id, route) },
                        homeScrollPositionHolder = homeScrollPositionHolder,
                        scrollRegistry = routeScrollRegistry
                    )
                }
            ) {
                AgentExchangeScreen(
                    agentId = selfId,
                    peerAgentId = peerId,
                    peerName = peerName,
                    repository = repository,
                    gatewayUrl = gatewayUrl,
                    onBack = buttonOrSystemBack,
                    onOpenPeerChat = { targetPeerId ->
                        if (targetPeerId.isNotBlank() && targetPeerId != selfId) {
                            repository.primeChatFromMemoryCache(targetPeerId)
                            navController.navigate(buildChatNavRoute(targetPeerId))
                        }
                    },
                    scrollRegistry = routeScrollRegistry
                )
            }
        }

        composable(
            route = "detail/{agentId}",
            arguments = listOf(navArgument("agentId") { type = NavType.StringType })
        ) { entry ->
            val agentId = entry.navStringArg("agentId")
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember {
                derivedStateOf { repository.homeState.value.hapticsEnabled }
            }
            val interactiveBack: () -> Unit = {
                if (navController.currentBackStackEntry?.id == entry.id) {
                    consumedInteractivePop = true
                    if (!navController.popBackStack()) {
                        consumedInteractivePop = false
                    }
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                if (navController.currentBackStackEntry?.id == entry.id) {
                    consumedInteractivePop = false
                    navController.popBackStack()
                }
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ ->
                    UnderlyingRoutePreview(
                        previousEntry = previousEntry,
                        repository = repository,
                        gatewayUrl = gatewayUrl,
                        onQuickOpenChat = { tappedId -> quickOpenChatFromCompletingBack(entry.id, tappedId) },
                        onQuickNavigateRoute = { route -> quickNavigateFromCompletingBack(entry.id, route) },
                        homeScrollPositionHolder = homeScrollPositionHolder,
                        scrollRegistry = routeScrollRegistry
                    )
                }
            ) {
                BotDetailScreen(
                    agentId = agentId,
                    repository = repository,
                    gatewayUrl = gatewayUrl,
                    onBack = buttonOrSystemBack,
                    onOpenChat = { newId ->
                        navController.navigate(buildChatNavRoute(newId)) {
                            popUpTo("home") { inclusive = false }
                        }
                    },
                    onOpenAvatarStyle = { id ->
                        navController.navigate("avatar-style?agentId=${Uri.encode(id)}")
                    },
                    onOpenToolsPermissions = { id ->
                        navController.navigate("connectors?agentId=${Uri.encode(id)}")
                    },
                    onOpenUsage = { id ->
                        NativeActivityLauncher.launchUsage(navController.context, agentId = id)
                    },
                    onOpenLibrary = { id, name ->
                        navController.navigate("library/${Uri.encode(id)}?agentName=${Uri.encode(name)}")
                    },
                    onOpenSearch = { id ->
                        navController.navigate(buildChatNavRoute(id, openSearch = true))
                    },
                    onOpenAutomations = { id ->
                        navController.navigate("automations/${Uri.encode(id)}")
                    },
                    onOpenVault = { id ->
                        navController.navigate("vault?agentId=${Uri.encode(id)}")
                    },
                    onOpenSkillDetail = { id, sk ->
                        navController.navigate("skill-detail/${Uri.encode(id)}/${Uri.encode(sk.id)}")
                    },
                    onDeleted = {
                        navController.popBackStack("home", inclusive = false)
                    },
                    scrollRegistry = routeScrollRegistry
                )
            }
        }

        composable(
            route = "settings?anchor={anchor}",
            arguments = listOf(navArgument("anchor") { type = NavType.StringType; defaultValue = "" })
        ) { entry ->
            val anchor = entry.navOptionalStringArg("anchor")
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember {
                derivedStateOf { repository.homeState.value.hapticsEnabled }
            }
            val interactiveBack: () -> Unit = {
                if (navController.currentBackStackEntry?.id == entry.id) {
                    consumedInteractivePop = true
                    if (!navController.popBackStack()) {
                        consumedInteractivePop = false
                    }
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                if (navController.currentBackStackEntry?.id == entry.id) {
                    consumedInteractivePop = false
                    navController.popBackStack()
                }
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ ->
                    UnderlyingRoutePreview(
                        previousEntry = previousEntry,
                        repository = repository,
                        gatewayUrl = gatewayUrl,
                        onQuickOpenChat = { tappedId -> quickOpenChatFromCompletingBack(entry.id, tappedId) },
                        onQuickNavigateRoute = { route -> quickNavigateFromCompletingBack(entry.id, route) },
                        homeScrollPositionHolder = homeScrollPositionHolder,
                        scrollRegistry = routeScrollRegistry
                    )
                }
            ) {
                SettingsHomeScreen(
                    repository = repository,
                    gatewayUrl = gatewayUrl,
                    initialAnchor = anchor,
                    onClose = buttonOrSystemBack,
                    onOpenSubpage = { sub ->
                        navController.navigate("settings/sub/${sub.route}")
                    },
                    onOpenConnectors = {
                        navController.navigate("connectors?agentId=")
                    },
                    onOpenWorkbench = { tabId ->
                        navController.navigate(buildWorkbenchNavRoute(tabId = tabId)) {
                            launchSingleTop = true
                        }
                    },
                    onOpenAvatarStyle = {
                        navController.navigate("avatar-style?agentId=")
                    },
                    onOpenPairing = {
                        navController.navigate("pairing?host=&username=&password=")
                    },
                    onOpenUsage = {
                        NativeActivityLauncher.launchUsage(navController.context)
                    },
                    onOpenComputers = {
                        navController.navigate("computers")
                    },
                    onOpenPushSettings = {
                        navController.navigate("push-settings")
                    },
                    onOpenVault = {
                        navController.navigate("vault?agentId=")
                    },
                    onOpenDeviceTools = {
                        navController.navigate("device-tools")
                    },
                    onOpenManageDevices = {
                        navController.navigate("manage-devices")
                    },
                    onOpenUpdates = {
                        navController.navigate("updates?startDownload=false&autoInstall=false") {
                            launchSingleTop = true
                        }
                    },
                    scrollRegistry = routeScrollRegistry,
                    onSignedOut = onSignedOut
                )
            }
        }

        composable(
            route = "connectors?agentId={agentId}",
            arguments = listOf(navArgument("agentId") { type = NavType.StringType; defaultValue = "" })
        ) { entry ->
            val agentId = entry.navOptionalStringArg("agentId")
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember {
                derivedStateOf { repository.homeState.value.hapticsEnabled }
            }
            val interactiveBack: () -> Unit = {
                consumedInteractivePop = true
                if (!navController.popBackStack()) {
                    consumedInteractivePop = false
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ ->
                    UnderlyingRoutePreview(previousEntry, repository, gatewayUrl, scrollRegistry = routeScrollRegistry)
                }
            ) {
                ConnectorsScreen(
                    repository = repository,
                    initialAgentId = agentId,
                    onBack = buttonOrSystemBack,
                    onOpenComputers = {
                        navController.navigate("computers")
                    }
                )
            }
        }

        composable(
            route = "avatar-style?agentId={agentId}",
            arguments = listOf(navArgument("agentId") { type = NavType.StringType; defaultValue = "" })
        ) { entry ->
            val agentId = entry.navOptionalStringArg("agentId")
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember {
                derivedStateOf { repository.homeState.value.hapticsEnabled }
            }
            val interactiveBack: () -> Unit = {
                consumedInteractivePop = true
                if (!navController.popBackStack()) {
                    consumedInteractivePop = false
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ ->
                    UnderlyingRoutePreview(previousEntry, repository, gatewayUrl, scrollRegistry = routeScrollRegistry)
                }
            ) {
                AvatarStyleScreen(
                    repository = repository,
                    agentId = agentId,
                    onBack = buttonOrSystemBack
                )
            }
        }

        composable(
            route = "pairing?host={host}&username={username}&password={password}",
            arguments = listOf(
                navArgument("host") { type = NavType.StringType; defaultValue = "" },
                navArgument("username") { type = NavType.StringType; defaultValue = "" },
                navArgument("password") { type = NavType.StringType; defaultValue = "" }
            )
        ) { entry ->
            val context = LocalContext.current
            val host = entry.navOptionalStringArg("host")
            val user = entry.navOptionalStringArg("username")
            val pass = entry.navOptionalStringArg("password")
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember {
                derivedStateOf { repository.homeState.value.hapticsEnabled }
            }
            val interactiveBack: () -> Unit = {
                onModalPairingCancelled()
                consumedInteractivePop = true
                if (!navController.popBackStack()) {
                    consumedInteractivePop = false
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                onModalPairingCancelled()
                consumedInteractivePop = false
                navController.popBackStack()
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ ->
                    UnderlyingRoutePreview(previousEntry, repository, gatewayUrl, scrollRegistry = routeScrollRegistry)
                }
            ) {
                PairingScreen(
                    repository = repository,
                    isModal = true,
                    initialHost = host,
                    initialUsername = user,
                    initialPassword = pass,
                    onPairedSuccess = {
                        onModalPairedSuccess()
                        consumedInteractivePop = false
                        navController.popBackStack()
                    },
                    onBack = buttonOrSystemBack,
                    onOpenAbout = { NativeActivityLauncher.launchAbout(context) }
                )
            }
        }

        composable(
            route = "settings/sub/{route}",
            arguments = listOf(navArgument("route") { type = NavType.StringType })
        ) { entry ->
            val route = entry.navStringArg("route")
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val interactiveBack: () -> Unit = {
                consumedInteractivePop = true
                if (!navController.popBackStack()) {
                    consumedInteractivePop = false
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            val hapticsEnabled by remember {
                derivedStateOf { repository.homeState.value.hapticsEnabled }
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ ->
                    UnderlyingRoutePreview(previousEntry, repository, gatewayUrl, scrollRegistry = routeScrollRegistry)
                }
            ) {
                when (route) {
                    SettingsSubpageRoute.APPEARANCE.route -> AppearanceSubpage(
                        repository = repository,
                        onBack = buttonOrSystemBack,
                        onOpenAvatarStyle = { navController.navigate("avatar-style?agentId=") },
                        onOpenLanguage = { navController.navigate("settings/sub/${SettingsSubpageRoute.LANGUAGE.route}") },
                        onOpenHaptics = { navController.navigate("settings/sub/${SettingsSubpageRoute.HAPTICS.route}") }
                    )
                    SettingsSubpageRoute.LANGUAGE.route -> LanguageSubpage(repository, buttonOrSystemBack)
                    SettingsSubpageRoute.TIMEZONE.route -> TimezoneSubpage(repository, buttonOrSystemBack)
                    SettingsSubpageRoute.SOUND_PREVIEW.route -> SoundPreviewSubpage(
                        repository = repository,
                        onBack = buttonOrSystemBack,
                        onOpenPushSettings = { navController.navigate("push-settings") }
                    )
                    SettingsSubpageRoute.HAPTICS.route -> HapticsSubpage(repository, buttonOrSystemBack)
                    SettingsSubpageRoute.AUTO_REVIEW.route -> AutoReviewRulesSubpage(repository, buttonOrSystemBack)
                    SettingsSubpageRoute.CONNECTORS.route -> ConnectorsSubpage(repository, buttonOrSystemBack)
                    SettingsSubpageRoute.INPUT_SUGGESTIONS.route -> InputSuggestionsSubpage(repository, buttonOrSystemBack)
                    SettingsSubpageRoute.ACCOUNT_PROFILE.route -> AccountProfileSubpage(
                        repository = repository,
                        onBack = buttonOrSystemBack,
                        onOpenPairing = { navController.navigate("pairing?host=&username=&password=") },
                        onOpenManageDevices = { navController.navigate("manage-devices") }
                    )
                    SettingsSubpageRoute.MODELS.route -> ModelSettingsSubpage(
                        repository = repository,
                        onBack = buttonOrSystemBack
                    )
                    SettingsSubpageRoute.DIAGNOSTICS.route -> DiagnosticsSubpage(
                        repository = repository,
                        onBack = buttonOrSystemBack,
                        onOpenPairing = { navController.navigate("pairing?host=&username=&password=") }
                    )
                    SettingsSubpageRoute.WIDGET_STYLE.route -> WidgetStyleSubpage(
                        repository = repository,
                        onBack = buttonOrSystemBack
                    )
                }
            }
        }

        composable(
            route = "usage?agentId={agentId}",
            arguments = listOf(navArgument("agentId") { type = NavType.StringType; defaultValue = "" })
        ) { entry ->
            val agentId = entry.navOptionalStringArg("agentId")
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember { derivedStateOf { repository.homeState.value.hapticsEnabled } }
            val interactiveBack: () -> Unit = {
                consumedInteractivePop = true
                if (!navController.popBackStack()) {
                    consumedInteractivePop = false
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ -> UnderlyingRoutePreview(previousEntry, repository, gatewayUrl, scrollRegistry = routeScrollRegistry) }
            ) {
                UsageScreen(
                    repository = repository,
                    initialAgentId = agentId,
                    onBack = buttonOrSystemBack
                )
            }
        }

        composable(route = "push-settings") { entry ->
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember { derivedStateOf { repository.homeState.value.hapticsEnabled } }
            val interactiveBack: () -> Unit = {
                consumedInteractivePop = true
                if (!navController.popBackStack()) {
                    consumedInteractivePop = false
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ -> UnderlyingRoutePreview(previousEntry, repository, gatewayUrl, scrollRegistry = routeScrollRegistry) }
            ) {
                PushSettingsScreen(
                    repository = repository,
                    onBack = buttonOrSystemBack
                )
            }
        }

        composable(
            route = "library/{agentId}?agentName={agentName}",
            arguments = listOf(
                navArgument("agentId") { type = NavType.StringType },
                navArgument("agentName") { type = NavType.StringType; defaultValue = "" }
            )
        ) { entry ->
            val agentId = entry.navStringArg("agentId")
            val agentName = entry.navStringArg("agentName")
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember { derivedStateOf { repository.homeState.value.hapticsEnabled } }
            val interactiveBack: () -> Unit = {
                consumedInteractivePop = true
                if (!navController.popBackStack()) {
                    consumedInteractivePop = false
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ -> UnderlyingRoutePreview(previousEntry, repository, gatewayUrl, scrollRegistry = routeScrollRegistry) }
            ) {
                LibraryScreen(
                    agentId = agentId,
                    agentName = agentName,
                    repository = repository,
                    onBack = buttonOrSystemBack,
                    onOpenCanvas = { canvasId ->
                        navController.navigate("canvas/${Uri.encode(canvasId)}")
                    }
                )
            }
        }

        composable(route = "computers") { entry ->
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember { derivedStateOf { repository.homeState.value.hapticsEnabled } }
            val interactiveBack: () -> Unit = {
                consumedInteractivePop = true
                if (!navController.popBackStack()) {
                    consumedInteractivePop = false
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ -> UnderlyingRoutePreview(previousEntry, repository, gatewayUrl, scrollRegistry = routeScrollRegistry) }
            ) {
                ComputersScreen(
                    repository = repository,
                    onBack = buttonOrSystemBack
                )
            }
        }

        composable(
            route = "canvas/{canvasId}",
            arguments = listOf(navArgument("canvasId") { type = NavType.StringType })
        ) { entry ->
            val canvasId = entry.navStringArg("canvasId")
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            CanvasScreen(
                canvasId = canvasId,
                repository = repository,
                gatewayUrl = gatewayUrl,
                onBack = buttonOrSystemBack
            )
        }

        composable(
            route = "automations/{agentId}",
            arguments = listOf(navArgument("agentId") { type = NavType.StringType })
        ) { entry ->
            val agentId = entry.navStringArg("agentId")
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            AutomationScreen(
                agentId = agentId,
                gatewayUrl = gatewayUrl,
                repository = repository,
                onBack = buttonOrSystemBack
            )
        }

        composable(
            route = "skill-detail/{agentId}/{skillId}",
            arguments = listOf(
                navArgument("agentId") { type = NavType.StringType },
                navArgument("skillId") { type = NavType.StringType }
            )
        ) { entry ->
            val agentId = entry.navStringArg("agentId")
            val skillId = entry.navStringArg("skillId")
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            var loadedSkill by remember(agentId, skillId) { mutableStateOf<dev.rokbot.app.data.model.SkillItem?>(null) }
            LaunchedEffect(agentId, skillId) {
                loadedSkill = runCatching {
                    repository.api.listAgentSkills(agentId).find {
                        it.id == skillId || it.name.equals(skillId, ignoreCase = true)
                    }
                }.getOrNull() ?: dev.rokbot.app.data.model.SkillItem(id = skillId, agentId = agentId, name = skillId)
            }
            val skillObj = loadedSkill
            if (skillObj != null) {
                SkillDetailScreen(
                    agentId = agentId,
                    initialSkill = skillObj,
                    repository = repository,
                    onBack = buttonOrSystemBack
                )
            } else {
                Box(Modifier.fillMaxSize()) {
                    CircularProgressIndicator(modifier = Modifier.align(androidx.compose.ui.Alignment.Center))
                }
            }
        }

        composable(route = "threads") {
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            ThreadsScreen(
                repository = repository,
                gatewayUrl = gatewayUrl,
                onBack = buttonOrSystemBack,
                onOpenThread = { agentId, rootEntryId ->
                    navController.navigate(buildChatNavRoute(agentId, jumpEntryId = rootEntryId))
                }
            )
        }

        composable(
            route = "vault?agentId={agentId}",
            arguments = listOf(navArgument("agentId") { type = NavType.StringType; defaultValue = "" })
        ) { entry ->
            val agentId = entry.navOptionalStringArg("agentId")
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            VaultScreen(
                repository = repository,
                initialAgentId = agentId,
                onBack = buttonOrSystemBack
            )
        }

        composable(route = "device-tools") {
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            DeviceToolsScreen(onBack = buttonOrSystemBack)
        }

        composable(
            route = "updates?startDownload={startDownload}&autoInstall={autoInstall}",
            arguments = listOf(
                navArgument("startDownload") { type = NavType.BoolType; defaultValue = false },
                navArgument("autoInstall") { type = NavType.BoolType; defaultValue = false }
            )
        ) { entry ->
            val startDownload = entry.arguments?.getBoolean("startDownload") ?: false
            val autoInstall = entry.arguments?.getBoolean("autoInstall") ?: false
            val previousEntry = remember(entry.id) { navController.previousBackStackEntry }
            val hapticsEnabled by remember {
                derivedStateOf { repository.homeState.value.hapticsEnabled }
            }
            val interactiveBack: () -> Unit = {
                if (navController.currentBackStackEntry?.id == entry.id) {
                    consumedInteractivePop = true
                    if (!navController.popBackStack()) {
                        consumedInteractivePop = false
                    }
                }
            }
            val buttonOrSystemBack: () -> Unit = {
                if (navController.currentBackStackEntry?.id == entry.id) {
                    consumedInteractivePop = false
                    navController.popBackStack()
                }
            }
            RokBotBackSwipeContainer(
                onBack = interactiveBack,
                onNonInteractiveBack = buttonOrSystemBack,
                hapticsEnabled = hapticsEnabled,
                underlyingContent = { _, _ ->
                    UnderlyingRoutePreview(
                        previousEntry = previousEntry,
                        repository = repository,
                        gatewayUrl = gatewayUrl,
                        onQuickOpenChat = { tappedId -> quickOpenChatFromCompletingBack(entry.id, tappedId) },
                        onQuickNavigateRoute = { route -> quickNavigateFromCompletingBack(entry.id, route) },
                        homeScrollPositionHolder = homeScrollPositionHolder,
                        scrollRegistry = routeScrollRegistry
                    )
                }
            ) {
                AppUpdateScreen(
                    onBack = buttonOrSystemBack,
                    startDownload = startDownload,
                    autoInstall = autoInstall,
                    repository = repository
                )
            }
        }

        composable(
            route = "workbench?tabId={tabId}&machineId={machineId}&conversationId={conversationId}&prompt={prompt}",
            arguments = listOf(
                navArgument("tabId") { type = NavType.StringType; defaultValue = "" },
                navArgument("machineId") { type = NavType.StringType; defaultValue = "" },
                navArgument("conversationId") { type = NavType.StringType; defaultValue = "" },
                navArgument("prompt") { type = NavType.StringType; defaultValue = "" }
            ),
            enterTransition = { EnterTransition.None },
            exitTransition = { ExitTransition.None },
            popEnterTransition = { EnterTransition.None },
            popExitTransition = { ExitTransition.None }
        ) { entry ->
            val tabId = entry.navOptionalStringArg("tabId")
            val machineId = entry.navOptionalStringArg("machineId")
            val convId = entry.navOptionalStringArg("conversationId")
            val prompt = entry.navOptionalStringArg("prompt")
            PluginWorkbenchScreen(
                repository = repository,
                initialTabId = tabId,
                initialMachineId = machineId,
                initialConversationId = convId,
                initialPrompt = prompt,
                onClose = { navController.popBackStack() },
                onOpenMarketplace = {
                    navController.navigate("connectors?agentId=") { launchSingleTop = true }
                }
            )
        }
        composable(route = "manage-devices") {
            val context = LocalContext.current
            val buttonOrSystemBack: () -> Unit = {
                consumedInteractivePop = false
                navController.popBackStack()
            }
            ManageDevicesScreen(
                repository = repository,
                onBack = buttonOrSystemBack,
                onCurrentDeviceRevoked = {
                    if (Storage.isPaired(context)) {
                        (context as? ComponentActivity)?.lifecycleScope?.launch {
                            repository.unpairCurrentHost()
                            onSignedOut()
                        } ?: run {
                            dev.rokbot.nativeapp.ConnectionHistory.forgetCurrent(context)
                            Storage.clearCredentials(context)
                            AppContextHolder.onPairingChanged()
                            onSignedOut()
                        }
                    } else {
                        onSignedOut()
                    }
                }
            )
        }
        }

        VoiceCallSessionHost(
            controller = voiceCallController,
            repository = repository,
            isOnChatOrDetailRoute = isOnChatOrDetailRoute,
            showFloatingMinimizedPill = currentRoutePattern.isNotBlank() &&
                currentRoutePattern != "home" &&
                !currentRoutePattern.startsWith("chat/"),
            modifier = Modifier.zIndex(50f)
        )

        val navContext = LocalContext.current
        val activeIncoming by repository.activeIncomingCall.collectAsState()
        val shouldWakeForCall = MainActivity.shouldKeepLockScreenCallWake(
            hasIncomingCall = activeIncoming != null,
            hasActiveCall = voiceCallController.hasActiveCall
        )
        LaunchedEffect(shouldWakeForCall) {
            (navContext as? MainActivity)?.setLockScreenCallWake(shouldWakeForCall)
        }

        IncomingCallOverlayHost(
            repository = repository,
            voiceCallController = voiceCallController,
            gatewayUrl = gatewayUrl,
            modifier = Modifier.zIndex(80f)
        )
    }
}

@Composable
private fun UnderlyingRoutePreview(
    previousEntry: NavBackStackEntry?,
    repository: ChatRepository,
    gatewayUrl: String?,
    onQuickOpenChat: ((String) -> Unit)? = null,
    onQuickNavigateRoute: ((String) -> Unit)? = null,
    homeScrollPositionHolder: HomeScrollPositionHolder? = null,
    scrollRegistry: RouteScrollRegistry? = null
) {
    val isBackCompleting = LocalBackSwipeCompleting.current
    val routePattern = previousEntry?.destination?.route.orEmpty()
    when {
        routePattern.startsWith("chat/") -> {
            val agentId = previousEntry.navStringArg("agentId")
            ChatScreen(
                agentId = agentId,
                repository = repository,
                gatewayUrl = gatewayUrl,
                onBack = {},
                onOpenBotDetail = {},
                onOpenBotChat = {}
            )
        }
        routePattern.startsWith("detail/") -> {
            val agentId = previousEntry.navStringArg("agentId")
            BotDetailScreen(
                agentId = agentId,
                repository = repository,
                gatewayUrl = gatewayUrl,
                onBack = {},
                onOpenChat = {},
                onOpenAvatarStyle = {},
                onOpenToolsPermissions = {},
                onDeleted = {},
                scrollRegistry = scrollRegistry
            )
        }
        routePattern.startsWith("settings/sub/") -> {
            val subRoute = previousEntry.navStringArg("route")
            when (subRoute) {
                SettingsSubpageRoute.APPEARANCE.route -> AppearanceSubpage(repository = repository, onBack = {})
                SettingsSubpageRoute.LANGUAGE.route -> LanguageSubpage(repository) {}
                SettingsSubpageRoute.TIMEZONE.route -> TimezoneSubpage(repository) {}
                SettingsSubpageRoute.SOUND_PREVIEW.route -> SoundPreviewSubpage(repository = repository, onBack = {})
                SettingsSubpageRoute.HAPTICS.route -> HapticsSubpage(repository) {}
                SettingsSubpageRoute.AUTO_REVIEW.route -> AutoReviewRulesSubpage(repository) {}
                SettingsSubpageRoute.CONNECTORS.route -> ConnectorsSubpage(repository) {}
                SettingsSubpageRoute.INPUT_SUGGESTIONS.route -> InputSuggestionsSubpage(repository) {}
                SettingsSubpageRoute.ACCOUNT_PROFILE.route -> AccountProfileSubpage(repository = repository, onBack = {})
                SettingsSubpageRoute.MODELS.route -> ModelSettingsSubpage(repository = repository, onBack = {})
                SettingsSubpageRoute.DIAGNOSTICS.route -> DiagnosticsSubpage(repository = repository, onBack = {}, onOpenPairing = {})
                SettingsSubpageRoute.WIDGET_STYLE.route -> WidgetStyleSubpage(repository = repository, onBack = {})
            }
        }
        routePattern.startsWith("agent-exchange/") -> {
            val selfId = previousEntry.navStringArg("agentId")
            val peerId = previousEntry.navStringArg("peerAgentId")
            val peerName = previousEntry.navStringArg("peerName")
            AgentExchangeScreen(
                agentId = selfId,
                peerAgentId = peerId,
                peerName = peerName,
                repository = repository,
                gatewayUrl = gatewayUrl,
                onBack = {},
                scrollRegistry = scrollRegistry
            )
        }
        routePattern.startsWith("usage") -> {
            val agentId = previousEntry.navOptionalStringArg("agentId")
            UsageScreen(repository = repository, initialAgentId = agentId, onBack = {})
        }
        routePattern.startsWith("push-settings") -> {
            PushSettingsScreen(repository = repository, onBack = {})
        }
        routePattern.startsWith("library/") -> {
            val agentId = previousEntry.navStringArg("agentId")
            val agentName = previousEntry.navStringArg("agentName")
            LibraryScreen(agentId = agentId, agentName = agentName, repository = repository, onBack = {})
        }
        routePattern.startsWith("computers") -> {
            ComputersScreen(repository = repository, onBack = {})
        }
        routePattern.startsWith("settings") -> {
            val anchor = previousEntry.navOptionalStringArg("anchor")
            SettingsHomeScreen(
                repository = repository,
                gatewayUrl = gatewayUrl,
                initialAnchor = anchor,
                onClose = {},
                onOpenSubpage = {},
                onOpenConnectors = {},
                onOpenAvatarStyle = {},
                onOpenPairing = {},
                scrollRegistry = scrollRegistry,
                onSignedOut = {}
            )
        }
        routePattern.startsWith("connectors") -> {
            val agentId = previousEntry.navOptionalStringArg("agentId")
            ConnectorsScreen(
                repository = repository,
                initialAgentId = agentId,
                onBack = {}
            )
        }
        routePattern.startsWith("avatar-style") -> {
            val agentId = previousEntry.navOptionalStringArg("agentId")
            AvatarStyleScreen(
                repository = repository,
                agentId = agentId,
                onBack = {}
            )
        }
        routePattern.startsWith("pairing") -> {
            val host = previousEntry.navOptionalStringArg("host")
            val user = previousEntry.navOptionalStringArg("username")
            val pass = previousEntry.navOptionalStringArg("password")
            PairingScreen(
                repository = repository,
                isModal = true,
                initialHost = host,
                initialUsername = user,
                initialPassword = pass,
                onPairedSuccess = {},
                onBack = {},
                onOpenAbout = {}
            )
        }
        else -> {
            HomeScreen(
                repository = repository,
                gatewayUrl = gatewayUrl,
                onOpenChat = { tappedAgentId ->
                    if (isBackCompleting) {
                        onQuickOpenChat?.invoke(tappedAgentId)
                    }
                },
                onOpenSettings = {
                    if (isBackCompleting) {
                        onQuickNavigateRoute?.invoke("settings?anchor=")
                    }
                },
                onOpenConnectors = {
                    if (isBackCompleting) {
                        onQuickNavigateRoute?.invoke("connectors?agentId=")
                    }
                },
                onOpenWorkbench = { tabId ->
                    if (isBackCompleting) {
                        onQuickNavigateRoute?.invoke("workbench?tabId=${Uri.encode(tabId.orEmpty())}&machineId=&conversationId=&prompt=")
                    }
                },
                onOpenPairing = {
                    if (isBackCompleting) {
                        onQuickNavigateRoute?.invoke("pairing?host=&username=&password=")
                    }
                },
                onOpenChatEntry = { tappedAgentId, entryId ->
                    if (isBackCompleting) {
                        onQuickNavigateRoute?.invoke(buildChatNavRoute(tappedAgentId, jumpEntryId = entryId))
                    }
                },
                onOpenBotDetail = { tappedAgentId ->
                    if (isBackCompleting) {
                        onQuickNavigateRoute?.invoke("detail/${Uri.encode(tappedAgentId)}")
                    }
                },
                onOpenUpdates = { autoInstall ->
                    if (isBackCompleting) {
                        onQuickNavigateRoute?.invoke("updates?startDownload=false&autoInstall=$autoInstall")
                    }
                },
                scrollPositionHolder = homeScrollPositionHolder
            )
        }
    }
}
