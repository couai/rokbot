package dev.rokbot.nativeapp

import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import dev.rokbot.app.ui.settings.AppUpdateScreen
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.LocalLocaleCode
import dev.rokbot.app.ui.theme.RokBotTheme

/**
 * Hosts the redesigned Compose [AppUpdateScreen] for legacy intents, notifications,
 * deep links, and AppUpdater foreground prompts.
 */
class UpdateActivity : ComponentActivity() {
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

        val startDownload = intent?.getBooleanExtra(EXTRA_START_DOWNLOAD, false) ?: false
        val autoInstall = intent?.getBooleanExtra(EXTRA_AUTO_INSTALL, false) ?: false
        val appearance = Storage.getThemePreference(this) ?: "auto"
        val effectiveLocaleCode = Localize.getEffectiveLocaleCode(this)
        val isChinese = effectiveLocaleCode == "zh-CN"
        val layoutDir = if (Localize.findEntry(effectiveLocaleCode).rtl) {
            LayoutDirection.Rtl
        } else {
            LayoutDirection.Ltr
        }

        setContent {
            CompositionLocalProvider(
                LocalIsChinese provides isChinese,
                LocalLocaleCode provides effectiveLocaleCode,
                androidx.compose.ui.platform.LocalLayoutDirection provides layoutDir
            ) {
                RokBotTheme(appearance = appearance) {
                    AppUpdateScreen(
                        onBack = { finish() },
                        startDownload = startDownload,
                        autoInstall = autoInstall
                    )
                }
            }
        }
    }

    companion object {
        const val EXTRA_START_DOWNLOAD = "rokbot_update_start_download"
        const val EXTRA_AUTO_INSTALL = "rokbot_update_auto_install"
    }
}
