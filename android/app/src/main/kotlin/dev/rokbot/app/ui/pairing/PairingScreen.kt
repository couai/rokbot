package dev.rokbot.app.ui.pairing

import android.content.ClipboardManager
import android.content.Context
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.NativeActivityLauncher
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.settings.ChangePasswordDialog
import dev.rokbot.app.ui.settings.LanguagePickerDialog
import dev.rokbot.app.ui.settings.friendlyLanguageLabel
import dev.rokbot.app.ui.settings.readEffectiveLanguageKey
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.HostProfile
import dev.rokbot.nativeapp.LanHostScanner
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import dev.rokbot.nativeapp.UiChrome
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets

data class ConnectDeepLinkParams(
    val url: String? = null,
    val tailcat: String? = null,
    val username: String? = null,
    val password: String? = null,
    val autoPair: Boolean = false,
    val tab: String? = null,
    val theme: String? = null
)

object ConnectDeepLink {
    fun parse(rawUri: String?): ConnectDeepLinkParams? {
        if (rawUri.isNullOrBlank()) return null
        val trimmed = rawUri.trim()
        val parsed = runCatching { URI.create(trimmed) }.getOrNull() ?: return null
        val scheme = parsed.scheme?.lowercase().orEmpty()
        if (scheme != "rokbot-local" && scheme != "rokbot") return null
        val host = parsed.host?.lowercase().orEmpty()
        val path = parsed.path?.trim('/')?.lowercase().orEmpty()
        if (host != "connect" && path != "connect") return null

        val params = parseQuery(parsed.rawQuery)
        val url = params["url"]?.trim()?.takeIf { it.isNotBlank() }
        val tailcat = params["tailcat"]?.trim()?.takeIf { it.isNotBlank() }
        val username = params["username"]?.trim()?.takeIf { it.isNotBlank() }
        val password = params["password"]?.takeIf { it.isNotBlank() }
        val autoVal = params["auto"]?.trim()?.lowercase()
        val autoPair = autoVal == "1" || autoVal == "true" || autoVal == "yes"
        val tab = params["tab"]?.trim()?.lowercase()?.takeIf { it.isNotBlank() }
        val theme = params["theme"]?.trim()?.lowercase()?.takeIf { it in setOf("light", "dark", "auto") }
        return ConnectDeepLinkParams(
            url = url,
            tailcat = tailcat,
            username = username,
            password = password,
            autoPair = autoPair,
            tab = tab,
            theme = theme
        )
    }

    private fun parseQuery(rawQuery: String?): Map<String, String> {
        if (rawQuery.isNullOrBlank()) return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (pair in rawQuery.split('&')) {
            if (pair.isBlank()) continue
            val idx = pair.indexOf('=')
            val k = if (idx >= 0) pair.substring(0, idx) else pair
            val v = if (idx >= 0) pair.substring(idx + 1) else ""
            val dk = runCatching { URLDecoder.decode(k, StandardCharsets.UTF_8.name()) }.getOrDefault(k)
            val dv = runCatching { URLDecoder.decode(v, StandardCharsets.UTF_8.name()) }.getOrDefault(v)
            if (dk.isNotBlank()) out[dk] = dv
        }
        return out
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun PairingScreen(
    repository: ChatRepository,
    isModal: Boolean = false,
    initialHost: String? = null,
    initialUsername: String? = null,
    initialPassword: String? = null,
    forceLoginForm: Boolean = false,
    onPairedSuccess: () -> Unit,
    onBack: (() -> Unit)? = null,
    onOpenAbout: () -> Unit = {}
) {
    val state by repository.homeState.collectAsState()
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    val keyboardController = LocalSoftwareKeyboardController.current
    val scope = rememberCoroutineScope()
    val hostFocusRequester = remember { FocusRequester() }
    val usernameFocusRequester = remember { FocusRequester() }
    val passwordFocusRequester = remember { FocusRequester() }
    val hostBringIntoView = remember { BringIntoViewRequester() }
    val usernameBringIntoView = remember { BringIntoViewRequester() }
    val passwordBringIntoView = remember { BringIntoViewRequester() }

    var showPairingForm by remember(state.isPaired, initialHost, initialUsername, initialPassword, forceLoginForm) {
        mutableStateOf(
            forceLoginForm ||
                !state.isPaired ||
                !initialHost.isNullOrBlank() ||
                !initialUsername.isNullOrBlank() ||
                !initialPassword.isNullOrBlank()
        )
    }
    var keepPreviousAccount by remember(forceLoginForm) { mutableStateOf(forceLoginForm) }
    var hostInput by remember {
        mutableStateOf(
            initialHost?.takeIf { it.isNotBlank() }
                ?: Storage.getGatewayUrl(context)?.takeIf { it.isNotBlank() }
                ?: Storage.getPreconfiguredHost(context)
        )
    }
    var username by remember(initialUsername) {
        mutableStateOf(initialUsername?.takeIf { it.isNotBlank() }.orEmpty())
    }
    var password by remember(initialPassword) {
        mutableStateOf(initialPassword?.takeIf { it.isNotBlank() }.orEmpty())
    }
    var showPassword by remember { mutableStateOf(false) }
    var useTailcat by remember { mutableStateOf(false) }
    var scannedTailcatLink by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(initialHost, initialUsername, initialPassword) {
        if (!initialHost.isNullOrBlank()) {
            hostInput = initialHost
            if (TailcatManager.looksLikeTailcatInput(initialHost)) {
                scannedTailcatLink = initialHost
                useTailcat = true
            } else {
                scannedTailcatLink = null
            }
        }
        if (!initialUsername.isNullOrBlank()) {
            username = initialUsername
        }
        if (!initialPassword.isNullOrBlank()) {
            password = initialPassword
        }
    }
    var showQrScanner by remember { mutableStateOf(false) }
    var isPairing by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var logoState by remember { mutableStateOf(RokBotLogoState.IDLE) }

    var discoveredHosts by remember { mutableStateOf<List<LanHostScanner.DiscoveredHost>>(emptyList()) }
    var isScanningLan by remember { mutableStateOf(false) }
    var showUnpairConfirm by remember { mutableStateOf(false) }
    var showChangePassword by remember { mutableStateOf(false) }

    var accountsReloadTick by remember { mutableIntStateOf(0) }
    var savedAccounts by remember {
        mutableStateOf(runCatching { ConnectionHistory.load(context) }.getOrDefault(emptyList()))
    }
    var pendingSwitchAccount by remember { mutableStateOf<ConnectionHistory.Entry?>(null) }
    var isSwitchingAccount by remember { mutableStateOf(false) }
    var renamingAccount by remember { mutableStateOf<ConnectionHistory.Entry?>(null) }
    var renameDraft by remember { mutableStateOf("") }
    var removingAccount by remember { mutableStateOf<ConnectionHistory.Entry?>(null) }

    LaunchedEffect(state.isPaired, state.profile.displayName, accountsReloadTick) {
        savedAccounts = withContext(Dispatchers.IO) {
            runCatching { ConnectionHistory.load(context) }.getOrDefault(emptyList())
        }
    }

    fun startLanScan() {
        if (isScanningLan) return
        isScanningLan = true
        discoveredHosts = emptyList()
        LanHostScanner.scan(context, object : LanHostScanner.ScanCallback {
            override fun onHostFound(host: LanHostScanner.DiscoveredHost) {
                if (discoveredHosts.none { it.url == host.url }) {
                    discoveredHosts = discoveredHosts + host
                }
            }

            override fun onScanFinished(allHosts: List<LanHostScanner.DiscoveredHost>) {
                isScanningLan = false
            }
        })
    }

    fun submitLogin() {
        val cleanHost = hostInput.trim()
        val cleanUser = username.trim()
        if (cleanHost.isBlank()) {
            errorMessage = if (isZh) "请输入 Host 地址" else "Please enter a Host address"
            logoState = RokBotLogoState.ERROR
            return
        }
        if (cleanUser.isBlank()) {
            errorMessage = if (isZh) "请输入账号用户名" else "Please enter your username"
            logoState = RokBotLogoState.ERROR
            return
        }
        if (password.isEmpty()) {
            errorMessage = if (isZh) "请输入密码" else "Please enter your password"
            logoState = RokBotLogoState.ERROR
            return
        }

        isPairing = true
        errorMessage = null
        logoState = RokBotLogoState.CONNECTING
        scope.launch {
            val res = repository.pairWithHost(
                rawHost = cleanHost,
                username = cleanUser,
                password = password,
                useTailcat = useTailcat,
                addConnection = state.isPaired || keepPreviousAccount,
                explicitTailcatLink = scannedTailcatLink
            )
            res.onSuccess { needsModel ->
                logoState = RokBotLogoState.SUCCESS
                isPairing = false
                keepPreviousAccount = false
                accountsReloadTick++
                haptics.confirm()
                Toast.makeText(context, if (isZh) "登录成功" else "Signed in!", Toast.LENGTH_SHORT).show()
                delay(350L)
                val isMember = Storage.getAccountRole(context).equals("member", ignoreCase = true)
                if (needsModel && !isMember) {
                    NativeActivityLauncher.launchModels(context)
                }
                onPairedSuccess()
            }.onFailure { err ->
                isPairing = false
                logoState = RokBotLogoState.ERROR
                haptics.reject()
                errorMessage = err.message ?: (if (isZh) "登录失败" else "Sign in failed")
            }
        }
    }

    fun handleMagicLinkOrPaste(raw: String, fromQr: Boolean = false) {
        val parsed = ConnectQrParser.parse(raw)
        if (parsed != null) {
            val chosen = ConnectQrParser.choosePreferredHost(parsed)
            if (!chosen.isNullOrBlank()) {
                hostInput = chosen
            }
            if (!chosen.isNullOrBlank() && TailcatManager.looksLikeTailcatInput(chosen)) {
                scannedTailcatLink = chosen
                useTailcat = true
            } else if (!parsed.tailcat.isNullOrBlank()) {
                scannedTailcatLink = parsed.tailcat
                useTailcat = chosen.isNullOrBlank()
            } else {
                scannedTailcatLink = null
            }
            parsed.username?.let { username = it }
            parsed.password?.let { password = it }
            parsed.theme?.let { repository.setAppearance(it) }
            errorMessage = null
            logoState = RokBotLogoState.IDLE
            haptics.confirm()
            Toast.makeText(
                context,
                if (isZh) "已填入 Host 连接信息" else "Host connection details filled",
                Toast.LENGTH_SHORT
            ).show()
            if (parsed.autoPair && !parsed.password.isNullOrBlank()) {
                submitLogin()
            } else if (username.isNotBlank() && password.isEmpty()) {
                passwordFocusRequester.requestFocus()
            } else if (username.isBlank()) {
                usernameFocusRequester.requestFocus()
            }
        } else if (fromQr) {
            haptics.reject()
            Toast.makeText(
                context,
                if (isZh) "未识别到有效的 RokBot 连接二维码" else "Unrecognized RokBot QR code",
                Toast.LENGTH_SHORT
            ).show()
        } else {
            hostInput = raw.trim()
            if (TailcatManager.looksLikeTailcatInput(hostInput)) {
                scannedTailcatLink = hostInput
                useTailcat = true
            } else {
                scannedTailcatLink = null
            }
        }
    }

    val backdropBrush = Brush.radialGradient(
        colors = listOf(
            colors.blueAccent.copy(alpha = if (colors.isDark) 0.14f else 0.08f),
            colors.bgPaper
        )
    )

    Scaffold(containerColor = colors.bgPaper) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(backdropBrush)
                .padding(innerPadding)
                .imePadding()
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 18.dp, vertical = 12.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                // Top bar: Back / Theme / Language
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    if (onBack != null && (isModal || !state.isPaired)) {
                        CircleIconButton(
                            icon = Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = tr("返回", "Back"),
                            onClick = {
                                keyboardController?.hide()
                                haptics.lightClick()
                                onBack()
                            }
                        )
                    }
                    Spacer(Modifier.weight(1f))
                    // Quick language picker pill (38 languages + System)
                    var showLanguagePicker by remember { mutableStateOf(false) }
                    val currentLangKey = readEffectiveLanguageKey(context, state.language)
                    Surface(
                        onClick = {
                            haptics.tick()
                            showLanguagePicker = true
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.bgCard,
                        border = BorderStroke(RokBotSize.border, colors.border)
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp)
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Translate,
                                contentDescription = tr("语言", "Language"),
                                tint = colors.textPrimary,
                                modifier = Modifier.size(14.dp)
                            )
                            Text(
                                text = friendlyLanguageLabel(currentLangKey),
                                color = colors.textPrimary,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                    if (showLanguagePicker) {
                        LanguagePickerDialog(
                            currentLangKey = currentLangKey,
                            onSelect = { repository.setLanguage(it) },
                            onDismiss = { showLanguagePicker = false }
                        )
                    }
                    Spacer(Modifier.width(8.dp))
                    // Quick theme toggle
                    CircleIconButton(
                        icon = if (colors.isDark) Icons.Rounded.DarkMode else Icons.Rounded.LightMode,
                        contentDescription = tr("切换外观", "Toggle theme"),
                        onClick = {
                            val next = when (state.appearance) {
                                "auto" -> "light"
                                "light" -> "dark"
                                else -> "auto"
                            }
                            repository.setAppearance(next)
                        }
                    )
                }

                Spacer(Modifier.height(10.dp))

                var showHostSessionInfoSheet by remember { mutableStateOf(false) }

                if (state.isPaired && !showPairingForm) {
                    ConnectedDiagnosticsCard(
                        context = context,
                        gatewayUrl = Storage.getGatewayUrl(context).orEmpty(),
                        routeLabel = state.routeLabel,
                        onSignInAnotherAccount = {
                            keepPreviousAccount = true
                            username = ""
                            password = ""
                            errorMessage = null
                            logoState = RokBotLogoState.IDLE
                            showPairingForm = true
                        },
                        onChangePassword = { showChangePassword = true },
                        onEditConnection = {
                            keepPreviousAccount = false
                            errorMessage = null
                            showPairingForm = true
                        },
                        onOpenFullDiagnostics = { showHostSessionInfoSheet = true },
                        onUnpair = { showUnpairConfirm = true }
                    )
                    if (showHostSessionInfoSheet) {
                        HostSessionInfoSheet(
                            context = context,
                            repository = repository,
                            gatewayUrl = Storage.getGatewayUrl(context).orEmpty(),
                            routeLabel = state.routeLabel,
                            onDismiss = { showHostSessionInfoSheet = false }
                        )
                    }
                } else {
                    // Flagship Glass Card
                    Surface(
                        shape = RoundedCornerShape(24.dp),
                        color = colors.bgCard,
                        border = BorderStroke(RokBotSize.border, colors.borderSubtle),
                        shadowElevation = 0.dp,
                        tonalElevation = 0.dp,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(20.dp),
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            RokBotLivingLogo(
                                state = logoState,
                                size = 80.dp
                            )
                            Spacer(Modifier.height(14.dp))
                            Text(
                                text = if (keepPreviousAccount) {
                                    tr("登录其他账号", "Sign In Another Account")
                                } else if (state.isPaired) {
                                    tr("添加或更换 Host", "Connect Another Host")
                                } else {
                                    tr("连接与登录", "Connect & Sign In")
                                },
                                color = colors.textPrimary,
                                fontSize = 23.sp,
                                fontWeight = FontWeight.Bold
                            )
                            Spacer(Modifier.height(6.dp))
                            Text(
                                text = tr(
                                    "输入 Host 地址与账号密码登录（支持管理员与成员账号）。",
                                    "Sign in with your Host URL, username, and password (admin or member)."
                                ),
                                color = colors.textSecondary,
                                fontSize = 13.sp,
                                textAlign = TextAlign.Center
                            )

                            Spacer(Modifier.height(18.dp))

                            val hostTapSource = remember { MutableInteractionSource() }
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .bringIntoViewRequester(hostBringIntoView)
                                    .clickable(interactionSource = hostTapSource, indication = null) {
                                        hostFocusRequester.requestFocus()
                                        keyboardController?.show()
                                    }
                            ) {
                                OutlinedTextField(
                                    value = hostInput,
                                    onValueChange = {
                                        hostInput = it
                                        if (TailcatManager.looksLikeTailcatInput(it)) {
                                            scannedTailcatLink = it.trim()
                                            useTailcat = true
                                        } else {
                                            scannedTailcatLink = null
                                        }
                                        errorMessage = null
                                        if (logoState == RokBotLogoState.ERROR) logoState = RokBotLogoState.IDLE
                                    },
                                    label = { Text(tr("Host 地址", "Host address")) },
                                    placeholder = { Text(tr("https://host.example.com 或 tailcat://...", "https://host.example.com or tailcat://...")) },
                                    trailingIcon = {
                                        IconButton(onClick = { showQrScanner = true }) {
                                            Icon(
                                                imageVector = Icons.Rounded.QrCodeScanner,
                                                contentDescription = tr("扫码连接", "Scan QR"),
                                                tint = colors.textSecondary
                                            )
                                        }
                                    },
                                    singleLine = true,
                                    keyboardOptions = KeyboardOptions(
                                        keyboardType = KeyboardType.Uri,
                                        imeAction = ImeAction.Next
                                    ),
                                    keyboardActions = KeyboardActions(
                                        onNext = {
                                            usernameFocusRequester.requestFocus()
                                            keyboardController?.show()
                                        }
                                    ),
                                    shape = RoundedCornerShape(RokBotRadius.input),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .focusRequester(hostFocusRequester)
                                        .onFocusChanged {
                                            if (it.isFocused) {
                                                keyboardController?.show()
                                                scope.launch { hostBringIntoView.bringIntoView() }
                                            }
                                        }
                                )
                            }

                            Spacer(Modifier.height(10.dp))

                            // Action chips: Scan QR / Paste / LAN Scan
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                ActionChipPill(
                                    icon = Icons.Rounded.QrCodeScanner,
                                    label = tr("扫码连接", "Scan QR"),
                                    onClick = { showQrScanner = true }
                                )
                                ActionChipPill(
                                    icon = Icons.Rounded.ContentPaste,
                                    label = tr("粘贴链接", "Paste"),
                                    onClick = {
                                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                        val txt = cm?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()
                                        if (!txt.isNullOrBlank()) {
                                            handleMagicLinkOrPaste(txt)
                                        } else {
                                            Toast.makeText(context, if (isZh) "剪贴板为空" else "Clipboard is empty", Toast.LENGTH_SHORT).show()
                                        }
                                    }
                                )
                                ActionChipPill(
                                    icon = Icons.Rounded.Radar,
                                    label = if (isScanningLan) tr("扫描中…", "Scanning…") else tr("扫描局域网", "Scan LAN"),
                                    onClick = { startLanScan() }
                                )
                            }

                            if (discoveredHosts.isNotEmpty()) {
                                Spacer(Modifier.height(10.dp))
                                Column(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalArrangement = Arrangement.spacedBy(6.dp)
                                ) {
                                    discoveredHosts.forEach { dHost ->
                                        Surface(
                                            onClick = { hostInput = dHost.url },
                                            shape = RoundedCornerShape(12.dp),
                                            color = colors.bgSurface2,
                                            border = BorderStroke(RokBotSize.border, colors.border),
                                            modifier = Modifier.fillMaxWidth()
                                        ) {
                                            Row(
                                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                                                verticalAlignment = Alignment.CenterVertically
                                            ) {
                                                Icon(Icons.Rounded.Dns, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(16.dp))
                                                Spacer(Modifier.width(8.dp))
                                                Text(
                                                    text = "${dHost.source} · ${dHost.label}",
                                                    color = colors.textPrimary,
                                                    fontSize = 13.sp,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                    modifier = Modifier.weight(1f)
                                                )
                                                Text(tr("填入", "Use"), color = colors.blueAccent, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                                            }
                                        }
                                    }
                                }
                            }

                            Spacer(Modifier.height(14.dp))

                            val userTapSource = remember { MutableInteractionSource() }
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .bringIntoViewRequester(usernameBringIntoView)
                                    .clickable(interactionSource = userTapSource, indication = null) {
                                        usernameFocusRequester.requestFocus()
                                        keyboardController?.show()
                                    }
                            ) {
                                OutlinedTextField(
                                    value = username,
                                    onValueChange = {
                                        username = it
                                        errorMessage = null
                                        if (logoState == RokBotLogoState.ERROR) logoState = RokBotLogoState.IDLE
                                    },
                                    label = { Text(tr("账号", "Username")) },
                                    placeholder = { Text(tr("管理员或成员用户名", "Admin or member username")) },
                                    leadingIcon = {
                                        Icon(Icons.Rounded.Person, contentDescription = null, tint = colors.textMuted)
                                    },
                                    singleLine = true,
                                    keyboardOptions = KeyboardOptions(
                                        keyboardType = KeyboardType.Ascii,
                                        imeAction = ImeAction.Next
                                    ),
                                    keyboardActions = KeyboardActions(
                                        onNext = {
                                            passwordFocusRequester.requestFocus()
                                            keyboardController?.show()
                                        }
                                    ),
                                    shape = RoundedCornerShape(RokBotRadius.input),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .focusRequester(usernameFocusRequester)
                                        .onFocusChanged {
                                            if (it.isFocused) {
                                                keyboardController?.show()
                                                scope.launch { usernameBringIntoView.bringIntoView() }
                                            }
                                        }
                                )
                            }
                            Spacer(Modifier.height(10.dp))
                            val passTapSource = remember { MutableInteractionSource() }
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .bringIntoViewRequester(passwordBringIntoView)
                                    .clickable(interactionSource = passTapSource, indication = null) {
                                        passwordFocusRequester.requestFocus()
                                        keyboardController?.show()
                                    }
                            ) {
                                OutlinedTextField(
                                    value = password,
                                    onValueChange = {
                                        password = it
                                        errorMessage = null
                                        if (logoState == RokBotLogoState.ERROR) logoState = RokBotLogoState.IDLE
                                    },
                                    label = { Text(tr("密码", "Password")) },
                                    leadingIcon = {
                                        Icon(Icons.Rounded.Lock, contentDescription = null, tint = colors.textMuted)
                                    },
                                    trailingIcon = {
                                        IconButton(onClick = { showPassword = !showPassword }) {
                                            Icon(
                                                imageVector = if (showPassword) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility,
                                                contentDescription = tr("显示密码", "Toggle password visibility"),
                                                tint = colors.textMuted
                                            )
                                        }
                                    },
                                    visualTransformation = if (showPassword) VisualTransformation.None else PasswordVisualTransformation(),
                                    singleLine = true,
                                    keyboardOptions = KeyboardOptions(
                                        keyboardType = KeyboardType.Password,
                                        imeAction = ImeAction.Done
                                    ),
                                    keyboardActions = KeyboardActions(onDone = {
                                        keyboardController?.hide()
                                        submitLogin()
                                    }),
                                    shape = RoundedCornerShape(RokBotRadius.input),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .focusRequester(passwordFocusRequester)
                                        .onFocusChanged {
                                            if (it.isFocused) {
                                                keyboardController?.show()
                                                scope.launch { passwordBringIntoView.bringIntoView() }
                                            }
                                        }
                                )
                            }

                            Spacer(Modifier.height(10.dp))
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = colors.bgSurface2.copy(alpha = 0.72f),
                                border = BorderStroke(RokBotSize.border, colors.borderSubtle),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        if (!TailcatManager.looksLikeTailcatInput(hostInput)) {
                                            useTailcat = !useTailcat
                                        }
                                    }
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = tr("尝试 Tailcat 连接", "Try Tailcat connection"),
                                            color = colors.textPrimary,
                                            fontSize = 13.5.sp,
                                            fontWeight = FontWeight.SemiBold
                                        )
                                        Text(
                                            text = tr("优先加密直连，不可用时自动回退", "Prefers encrypted tunnel with auto-fallback"),
                                            color = colors.textMuted,
                                            fontSize = 11.5.sp
                                        )
                                    }
                                    RokBotSwitch(
                                        checked = useTailcat || TailcatManager.looksLikeTailcatInput(hostInput),
                                        onCheckedChange = {
                                            if (!TailcatManager.looksLikeTailcatInput(hostInput)) {
                                                useTailcat = it
                                            }
                                        }
                                    )
                                }
                            }

                            if (!errorMessage.isNullOrBlank()) {
                                Spacer(Modifier.height(8.dp))
                                Text(
                                    text = errorMessage.orEmpty(),
                                    color = colors.danger,
                                    fontSize = 13.sp,
                                    textAlign = TextAlign.Center
                                )
                            }

                            Spacer(Modifier.height(14.dp))
                            Button(
                                onClick = { submitLogin() },
                                enabled = !isPairing,
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = colors.accent,
                                    contentColor = colors.accentText
                                ),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(48.dp)
                            ) {
                                if (isPairing) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(18.dp),
                                        strokeWidth = 2.dp,
                                        color = colors.accentText
                                    )
                                    Spacer(Modifier.width(8.dp))
                                }
                                Text(
                                    text = if (isPairing) tr("正在登录…", "Signing in…") else tr("登录", "Sign In"),
                                    fontWeight = FontWeight.Bold,
                                    fontSize = 15.sp
                                )
                            }

                            if (state.isPaired) {
                                Spacer(Modifier.height(8.dp))
                                TextButton(onClick = { showPairingForm = false }) {
                                    Text(tr("返回当前连接诊断", "Back to current connection"), color = colors.textSecondary)
                                }
                            }
                        }
                    }
                }

                // Saved Accounts
                if (savedAccounts.isNotEmpty()) {
                    SectionLabel(tr("已保存的账号与连接", "Saved Accounts & Connections"))
                    InsetGroup {
                        savedAccounts.forEachIndexed { idx, entry ->
                            if (idx > 0) InsetDivider()
                            val active = ConnectionHistory.isCurrent(context, entry)
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .defaultMinSize(minHeight = 56.dp)
                                    .clickable(enabled = !active && !isSwitchingAccount) {
                                        pendingSwitchAccount = entry
                                    }
                                    .padding(start = 14.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(
                                    imageVector = if (active) Icons.Rounded.CheckCircle else Icons.Rounded.Dns,
                                    contentDescription = null,
                                    tint = if (active) colors.textPrimary else colors.textSecondary,
                                    modifier = Modifier.size(20.dp)
                                )
                                Spacer(Modifier.width(12.dp))
                                Column(modifier = Modifier.weight(1f)) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                                    ) {
                                        Text(
                                            text = entry.displayName(),
                                            color = colors.textPrimary,
                                            fontSize = 15.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f, fill = false)
                                        )
                                        if (active) {
                                            Surface(
                                                shape = RoundedCornerShape(RokBotRadius.pill),
                                                color = colors.accent.copy(alpha = 0.12f),
                                                border = BorderStroke(RokBotSize.border, colors.border)
                                            ) {
                                                Text(
                                                    text = tr("当前", "Active"),
                                                    color = colors.textPrimary,
                                                    fontSize = 10.5.sp,
                                                    fontWeight = FontWeight.SemiBold,
                                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp)
                                                )
                                            }
                                        }
                                    }
                                    Text(
                                        text = entry.accountMetaLine(context).ifBlank { entry.address },
                                        color = colors.textSecondary,
                                        fontSize = 12.5.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                                IconButton(
                                    onClick = {
                                        renamingAccount = entry
                                        renameDraft = entry.displayName()
                                    },
                                    modifier = Modifier.size(40.dp)
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Edit,
                                        contentDescription = tr("重命名", "Rename"),
                                        tint = colors.textSecondary,
                                        modifier = Modifier.size(18.dp)
                                    )
                                }
                                if (!active) {
                                    IconButton(
                                        onClick = { removingAccount = entry },
                                        modifier = Modifier.size(40.dp)
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.DeleteOutline,
                                            contentDescription = tr("移除账号", "Remove account"),
                                            tint = colors.danger,
                                            modifier = Modifier.size(18.dp)
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                Spacer(Modifier.height(14.dp))
                TextButton(onClick = onOpenAbout) {
                    Text(tr("关于 RokBot", "About RokBot"), color = colors.textSecondary, fontSize = 13.sp)
                }
                Spacer(Modifier.height(24.dp))
            }
        }
    }

    pendingSwitchAccount?.let { entry ->
        AlertDialog(
            onDismissRequest = { if (!isSwitchingAccount) pendingSwitchAccount = null },
            containerColor = colors.bgCard,
            title = { Text(tr("切换账号？", "Switch account?"), color = colors.textPrimary) },
            text = {
                Text(
                    text = tr(
                        "将切换到「${entry.displayName()}」（${entry.accountMetaLine(context).ifBlank { entry.address }}）。当前账号凭证将保留在已保存列表中。",
                        "Switch to \"${entry.displayName()}\" (${entry.accountMetaLine(context).ifBlank { entry.address }})? Your current account stays saved."
                    ),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                Button(
                    enabled = !isSwitchingAccount,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText),
                    onClick = {
                        isSwitchingAccount = true
                        scope.launch {
                            repository.switchSavedAccount(entry.id)
                                .onSuccess {
                                    isSwitchingAccount = false
                                    pendingSwitchAccount = null
                                    accountsReloadTick++
                                    haptics.confirm()
                                    onPairedSuccess()
                                }
                                .onFailure { err ->
                                    isSwitchingAccount = false
                                    pendingSwitchAccount = null
                                    haptics.reject()
                                    Toast.makeText(
                                        context,
                                        err.message ?: if (isZh) "切换账号失败" else "Switch failed",
                                        Toast.LENGTH_LONG
                                    ).show()
                                }
                        }
                    }
                ) {
                    if (isSwitchingAccount) {
                        CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = colors.accentText)
                        Spacer(Modifier.width(6.dp))
                    }
                    Text(if (isSwitchingAccount) tr("切换中…", "Switching…") else tr("切换", "Switch"))
                }
            },
            dismissButton = {
                TextButton(enabled = !isSwitchingAccount, onClick = { pendingSwitchAccount = null }) {
                    Text(tr("取消", "Cancel"), color = colors.textSecondary)
                }
            }
        )
    }

    renamingAccount?.let { entry ->
        AlertDialog(
            onDismissRequest = { renamingAccount = null },
            containerColor = colors.bgCard,
            title = { Text(tr("重命名连接", "Rename Account"), color = colors.textPrimary) },
            text = {
                OutlinedTextField(
                    value = renameDraft,
                    onValueChange = { if (it.length <= 60) renameDraft = it },
                    placeholder = { Text(tr("留空则恢复默认名称", "Leave blank to use default name")) },
                    singleLine = true,
                    shape = RoundedCornerShape(RokBotRadius.input),
                    modifier = Modifier.fillMaxWidth()
                )
            },
            confirmButton = {
                Button(
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText),
                    onClick = {
                        UiChrome.renameSavedConnection(context, entry.id, renameDraft.trim())
                        renamingAccount = null
                        accountsReloadTick++
                        haptics.confirm()
                        Toast.makeText(context, if (isZh) "已更新名称" else "Name updated", Toast.LENGTH_SHORT).show()
                    }
                ) { Text(tr("保存", "Save")) }
            },
            dismissButton = {
                TextButton(onClick = { renamingAccount = null }) {
                    Text(tr("取消", "Cancel"), color = colors.textSecondary)
                }
            }
        )
    }

    removingAccount?.let { entry ->
        AlertDialog(
            onDismissRequest = { removingAccount = null },
            containerColor = colors.bgCard,
            title = { Text(tr("移除已保存账号？", "Remove saved account?"), color = colors.textPrimary) },
            text = {
                Text(
                    text = tr(
                        "将从本设备移除「${entry.displayName()}」的本地登录凭证。",
                        "Removes the locally saved credentials for \"${entry.displayName()}\" from this device."
                    ),
                    color = colors.textSecondary
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    val removed = UiChrome.deleteSavedConnection(context, entry.id)
                    removingAccount = null
                    accountsReloadTick++
                    if (removed) {
                        haptics.confirm()
                        Toast.makeText(context, if (isZh) "已移除" else "Removed", Toast.LENGTH_SHORT).show()
                    }
                }) { Text(tr("移除", "Remove"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(onClick = { removingAccount = null }) {
                    Text(tr("取消", "Cancel"), color = colors.textSecondary)
                }
            }
        )
    }

    if (showChangePassword) {
        ChangePasswordDialog(
            repository = repository,
            onDismiss = { showChangePassword = false }
        )
    }

    if (showQrScanner) {
        QrScannerDialog(
            onDismiss = { showQrScanner = false },
            onScanned = { raw ->
                showQrScanner = false
                handleMagicLinkOrPaste(raw, fromQr = true)
            }
        )
    }

    if (showUnpairConfirm) {
        AlertDialog(
            onDismissRequest = { showUnpairConfirm = false },
            containerColor = colors.bgCard,
            title = { Text(tr("退出当前设备会话？", "Disconnect this device?"), color = colors.textPrimary) },
            text = { Text(tr("将清除本地设备凭证，之后需重新登录。", "Local credentials will be cleared."), color = colors.textSecondary) },
            confirmButton = {
                TextButton(onClick = {
                    showUnpairConfirm = false
                    scope.launch {
                        repository.unpairCurrentHost()
                        accountsReloadTick++
                        showPairingForm = true
                    }
                }) { Text(tr("退出连接", "Disconnect"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(onClick = { showUnpairConfirm = false }) { Text(tr("取消", "Cancel"), color = colors.textSecondary) }
            }
        )
    }
}

@Composable
private fun ConnectedDiagnosticsCard(
    context: Context,
    gatewayUrl: String,
    routeLabel: String?,
    onSignInAnotherAccount: () -> Unit,
    onChangePassword: () -> Unit,
    onEditConnection: () -> Unit,
    onOpenFullDiagnostics: () -> Unit,
    onUnpair: () -> Unit
) {
    val colors = RokBotPalette
    val hostName = remember { HostProfile.hostName(context).orEmpty() }
    val username = remember { Storage.getAccountUsername(context).orEmpty() }
    val role = remember { Storage.getAccountRole(context).orEmpty() }
    val accountName = remember {
        HostProfile.displayName(context)?.takeIf { it.isNotBlank() }
            ?: Storage.getAccountDisplayName(context)?.takeIf { it.isNotBlank() }
            ?: hostName.ifBlank { "RokBot Host" }
    }

    InsetGroup {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                RokBotLivingLogo(state = RokBotLogoState.IDLE, size = 40.dp)
                Spacer(Modifier.width(12.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        Text(
                            text = accountName,
                            color = colors.textPrimary,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false)
                        )
                        if (role.isNotBlank()) {
                            val isAdmin = role.equals("admin", ignoreCase = true)
                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = if (isAdmin) colors.accent.copy(alpha = 0.12f) else colors.bgSurface2,
                                border = BorderStroke(RokBotSize.border, colors.border)
                            ) {
                                Text(
                                    text = if (isAdmin) tr("管理员", "Admin") else tr("成员", "Member"),
                                    color = colors.textPrimary,
                                    fontSize = 10.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp)
                                )
                            }
                        }
                    }
                    Text(
                        text = listOfNotNull(
                            username.takeIf { it.isNotBlank() }?.let { "@$it" },
                            gatewayUrl.takeIf { it.isNotBlank() },
                            routeLabel?.uppercase()
                        ).joinToString(" · "),
                        color = colors.textSecondary,
                        fontSize = 13.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
            Text(
                text = "${tr("设备 ID：", "Device ID: ")}${Storage.getDeviceId(context).orEmpty()}",
                color = colors.textMuted,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace
            )
        }
        InsetDivider()
        InsetNavRow(
            title = tr("登录其他账号", "Sign in another account"),
            subtitle = tr("保留当前账号，随时一键切换", "Keep current account saved for quick switching"),
            leadingIcon = Icons.Rounded.PersonAdd,
            onClick = onSignInAnotherAccount
        )
        InsetDivider()
        InsetNavRow(
            title = tr("修改密码", "Change Password"),
            leadingIcon = Icons.Rounded.Key,
            onClick = onChangePassword
        )
        InsetDivider()
        InsetNavRow(
            title = tr("Host 会话信息", "Host Session Info"),
            subtitle = tr("查看节点路线、设备标识与登录状态", "Inspect Host route, device ID & session state"),
            leadingIcon = Icons.Rounded.Info,
            onClick = onOpenFullDiagnostics
        )
        InsetDivider()
        InsetNavRow(
            title = tr("切换或重新登录 Host", "Host Sign-In Settings"),
            leadingIcon = Icons.Rounded.Edit,
            onClick = onEditConnection
        )
        InsetDivider()
        InsetNavRow(
            title = tr("断开当前连接", "Disconnect"),
            leadingIcon = Icons.Rounded.LinkOff,
            titleColor = colors.danger,
            trailingIcon = null,
            onClick = onUnpair
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun HostSessionInfoSheet(
    context: Context,
    repository: ChatRepository,
    gatewayUrl: String,
    routeLabel: String?,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val hostName = remember { HostProfile.hostName(context).orEmpty().ifBlank { "RokBot Host" } }
    val username = remember { Storage.getAccountUsername(context).orEmpty() }
    val displayName = remember {
        HostProfile.displayName(context)?.takeIf { it.isNotBlank() }
            ?: Storage.getAccountDisplayName(context)?.takeIf { it.isNotBlank() }
            ?: username
    }
    val role = remember { Storage.getAccountRole(context).orEmpty() }
    val deviceId = remember { Storage.getDeviceId(context).orEmpty() }
    val activeRoute = routeLabel?.uppercase()?.takeIf { it.isNotBlank() } ?: "DIRECT"

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Text(
                text = tr("Host 会话信息", "Host Session Info"),
                color = colors.textPrimary,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold
            )
            InsetGroup {
                InsetInfoRow(label = tr("Host 名称", "Host Name"), value = hostName)
                InsetDivider()
                InsetInfoRow(label = tr("Host 地址", "Host URL"), value = gatewayUrl.ifBlank { "-" })
                InsetDivider()
                InsetInfoRow(label = tr("连接通道", "Route"), value = activeRoute)
                if (username.isNotBlank() || displayName.isNotBlank()) {
                    InsetDivider()
                    InsetInfoRow(
                        label = tr("账号", "Account"),
                        value = listOfNotNull(
                            displayName.takeIf { it.isNotBlank() },
                            username.takeIf { it.isNotBlank() }?.let { "@$it" },
                            role.takeIf { it.isNotBlank() }
                        ).joinToString(" · ")
                    )
                }
                if (deviceId.isNotBlank()) {
                    InsetDivider()
                    InsetInfoRow(label = tr("设备 ID", "Device ID"), value = deviceId)
                }
            }
            Button(
                onClick = {
                    haptics.tick()
                    repository.reconnectNow()
                    onDismiss()
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText),
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(tr("刷新会话流", "Refresh Event Stream"))
            }
            Spacer(Modifier.height(10.dp))
        }
    }
}

@Composable
private fun InsetInfoRow(label: String, value: String) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(label, color = colors.textSecondary, fontSize = 13.sp, modifier = Modifier.width(104.dp))
        Text(
            text = value,
            color = colors.textPrimary,
            fontSize = 13.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f)
        )
    }
}

@Composable
private fun ActionChipPill(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(RokBotRadius.pill),
        color = colors.bgSurface2,
        border = BorderStroke(RokBotSize.border, colors.border)
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(icon, contentDescription = null, tint = colors.textPrimary, modifier = Modifier.size(15.dp))
            Spacer(Modifier.width(6.dp))
            Text(label, color = colors.textPrimary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
        }
    }
}
