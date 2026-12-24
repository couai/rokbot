package dev.rokbot.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import dev.rokbot.nativeapp.*

object NativeActivityLauncher {
    fun launchPairing(context: Context, fromModal: Boolean = true) {
        val intent = Intent(context, PairingActivity::class.java).apply {
            putExtra(PairingActivity.EXTRA_FROM_RN_MODAL, fromModal)
        }
        startWithTransition(context, intent)
    }

    fun launchCreateGroup(context: Context) {
        startSimple(context, CreateGroupActivity::class.java)
    }

    fun launchModels(context: Context) {
        startSimple(context, ModelsActivity::class.java)
    }

    fun launchUsage(context: Context, agentId: String? = null, range: String? = null) {
        val intent = Intent(context, UsageActivity::class.java).apply {
            if (!agentId.isNullOrBlank()) putExtra(UsageActivity.EXTRA_AGENT_ID, agentId)
            if (!range.isNullOrBlank()) putExtra(UsageActivity.EXTRA_RANGE, range)
        }
        startWithTransition(context, intent)
    }

    fun launchPlugins(context: Context) {
        startSimple(context, PluginsActivity::class.java)
    }

    fun launchPluginWorkbench(context: Context) {
        startSimple(context, PluginWorkbenchActivity::class.java)
    }

    fun launchComputers(context: Context) {
        startSimple(context, ComputersActivity::class.java)
    }

    fun launchComputerViewer(
        context: Context,
        agentId: String,
        agentName: String? = null,
        interactive: Boolean = false,
        handoffRequestId: String? = null
    ) {
        val intent = Intent(context, ComputerViewerActivity::class.java).apply {
            putExtra("agentId", agentId)
            if (!agentName.isNullOrBlank()) putExtra("agentName", agentName)
            putExtra(ComputerViewerActivity.EXTRA_INTERACTIVE, interactive)
            if (!handoffRequestId.isNullOrBlank()) {
                putExtra(ComputerViewerActivity.EXTRA_HANDOFF_REQUEST_ID, handoffRequestId)
            }
        }
        startWithTransition(context, intent)
    }

    fun launchLibrary(context: Context, agentId: String? = null, agentName: String? = null) {
        val intent = Intent(context, LibraryActivity::class.java).apply {
            if (!agentId.isNullOrBlank()) putExtra(LibraryActivity.EXTRA_AGENT_ID, agentId)
            if (!agentName.isNullOrBlank()) putExtra(LibraryActivity.EXTRA_AGENT_NAME, agentName)
        }
        startWithTransition(context, intent)
    }

    fun launchCanvas(context: Context, canvasId: String? = null, title: String? = null) {
        val intent = Intent(context, CanvasActivity::class.java).apply {
            if (!canvasId.isNullOrBlank()) putExtra(CanvasActivity.EXTRA_CANVAS_ID, canvasId)
            if (!title.isNullOrBlank()) putExtra(CanvasActivity.EXTRA_TITLE, title)
        }
        startWithTransition(context, intent)
    }

    fun launchBotContext(context: Context, agentId: String, agentName: String? = null) {
        val intent = Intent(context, BotContextActivity::class.java).apply {
            putExtra(BotContextActivity.EXTRA_AGENT_ID, agentId)
            if (!agentName.isNullOrBlank()) putExtra(BotContextActivity.EXTRA_AGENT_NAME, agentName)
        }
        startWithTransition(context, intent)
    }

    fun launchTaskProgress(context: Context, agentId: String? = null, agentName: String? = null) {
        val intent = Intent(context, TaskProgressActivity::class.java).apply {
            if (!agentId.isNullOrBlank()) putExtra(TaskProgressActivity.EXTRA_AGENT_ID, agentId)
            if (!agentName.isNullOrBlank()) putExtra(TaskProgressActivity.EXTRA_AGENT_NAME, agentName)
        }
        startWithTransition(context, intent)
    }

    fun launchProfile(context: Context) = startSimple(context, ProfileActivity::class.java)
    fun launchAvatarStyle(context: Context) = startSimple(context, AvatarStyleActivity::class.java)
    fun launchPushSettings(context: Context) {
        val intent = Intent(context, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse("rokbot-local://settings/push")
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        startWithTransition(context, intent)
    }
    fun launchSuggestionsSettings(context: Context) = startSimple(context, SuggestionsSettingsActivity::class.java)
    fun launchProactiveSettings(
        context: Context,
        agentId: String? = null,
        agentName: String? = null
    ) {
        val intent = Intent(context, ProactiveSettingsActivity::class.java).apply {
            if (!agentId.isNullOrBlank()) putExtra(ProactiveSettingsActivity.EXTRA_AGENT_ID, agentId)
            if (!agentName.isNullOrBlank()) putExtra(ProactiveSettingsActivity.EXTRA_AGENT_NAME, agentName)
        }
        startWithTransition(context, intent)
    }
    fun launchMigrate(context: Context) = startSimple(context, MigrateActivity::class.java)
    fun launchUpdates(context: Context) = startSimple(context, UpdateActivity::class.java)
    fun launchAbout(context: Context) = startSimple(context, AboutActivity::class.java)

    fun launchSettingsDeepLink(context: Context, url: String): Boolean {
        return try {
            val cls = Class.forName("dev.rokbot.nativeapp.SettingsDeepLinkRouter")
            val m = cls.getDeclaredMethod("tryOpen", Context::class.java, String::class.java)
            m.isAccessible = true
            (m.invoke(null, context, url) as? Boolean) == true
        } catch (_: Throwable) {
            false
        }
    }

    private fun startSimple(context: Context, cls: Class<*>) {
        startWithTransition(context, Intent(context, cls))
    }

    private fun startWithTransition(context: Context, intent: Intent) {
        if (context !is Activity) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
        if (context is Activity) {
            UiChrome.applyEnterTransition(context)
        }
    }
}
