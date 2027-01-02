package dev.rokbot.app.ui.plugins

import android.app.Activity
import android.content.Context
import android.content.MutableContextWrapper
import android.net.Uri
import android.view.ViewGroup
import android.webkit.ValueCallback
import android.webkit.WebView
import androidx.compose.runtime.staticCompositionLocalOf
import dev.rokbot.app.data.model.AgyMachineInfo
import dev.rokbot.app.data.model.WorkbenchProxyMachineInfo

/**
 * Mutable callback delegate wired into a cached [WebView]'s clients so re-attaching a live
 * [WebView] across screen open/close transitions always notifies the currently mounted composable
 * instead of stale disposed Compose state.
 */
class WorkbenchWebViewCallbacks {
    var onProgressChanged: ((Int) -> Unit)? = null
    var onPageCommitVisible: ((String?) -> Unit)? = null
    var onPageFinished: ((String?) -> Unit)? = null
    var onNavigationStateChanged: ((Boolean, String?) -> Unit)? = null
    var onError: ((String) -> Unit)? = null
    var onRenderProcessGone: (() -> Unit)? = null
    var onRecoverWorkbenchEntry: (() -> Unit)? = null
    var onShowFileChooser: ((ValueCallback<Array<Uri>>, Array<String>) -> Boolean)? = null

    fun clear() {
        onProgressChanged = null
        onPageCommitVisible = null
        onPageFinished = null
        onNavigationStateChanged = null
        onError = null
        onRenderProcessGone = null
        onRecoverWorkbenchEntry = null
        onShowFileChooser = null
    }
}

class CachedWorkbenchEntry(
    val tabId: String,
    val contextWrapper: MutableContextWrapper,
    val webView: WebView,
    val callbacks: WorkbenchWebViewCallbacks,
    var gatewayUrl: String,
    var pluginId: String,
    var targetKey: String,
    var pageCommitted: Boolean = false,
    var isLoaded: Boolean = false,
    var canGoBack: Boolean = false,
    var currentUrl: String? = null,
    var lastThemeParam: String = "",
    var lastLangParam: String = "",
    var lastDeliveredPrompt: String? = null,
    var hasDispatchedLoad: Boolean = false
)

/**
 * Activity-scoped persistent cache for workbench [WebView]s and machine lists so reopening
 * Antigravity Remote or Coding Workbench is instant (0ms reload, 0 flash, preserved SPA state).
 *
 * Uses [MutableContextWrapper] swapped back to `applicationContext` on detach so dialogs/file
 * choosers work while active without leaking the [Activity].
 */
class WorkbenchWebViewCache {
    private val entries = LinkedHashMap<String, CachedWorkbenchEntry>()
    var cachedGatewayUrl: String? = null
        private set
    var cachedAccountKey: String? = null
        private set
    var cachedAgyMachines: List<AgyMachineInfo>? = null
    var cachedWbMachines: List<WorkbenchProxyMachineInfo>? = null

    fun get(tabId: String): CachedWorkbenchEntry? = entries[tabId]

    fun put(entry: CachedWorkbenchEntry) {
        val prev = entries.put(entry.tabId, entry)
        if (prev != null && prev !== entry) {
            destroyEntry(prev)
        }
    }

    fun removeAndDestroy(tabId: String) {
        entries.remove(tabId)?.let(::destroyEntry)
    }

    fun ensureGateway(gatewayUrl: String?, accountKey: String? = null) {
        val normalized = gatewayUrl?.trim()?.trimEnd('/').orEmpty()
        if (normalized.isEmpty()) return
        val normalizedAccount = accountKey?.trim().orEmpty()
        val prev = cachedGatewayUrl
        val prevAccount = cachedAccountKey
        if ((prev != null && prev != normalized) ||
            (normalizedAccount.isNotEmpty() && prevAccount != null && prevAccount != normalizedAccount)
        ) {
            clearAndDestroy()
        }
        cachedGatewayUrl = normalized
        if (normalizedAccount.isNotEmpty()) {
            cachedAccountKey = normalizedAccount
        }
    }

    fun attachToContext(tabId: String, context: Context): CachedWorkbenchEntry? {
        val entry = entries[tabId] ?: return null
        val activity = context as? Activity
        if (activity != null) {
            entry.contextWrapper.baseContext = activity
        }
        (entry.webView.parent as? ViewGroup)?.removeView(entry.webView)
        runCatching { entry.webView.onResume() }
        return entry
    }

    fun detachTab(tabId: String) {
        val entry = entries[tabId] ?: return
        entry.callbacks.clear()
        (entry.webView.parent as? ViewGroup)?.removeView(entry.webView)
        runCatching { entry.webView.onPause() }
        runCatching {
            entry.contextWrapper.baseContext = entry.contextWrapper.applicationContext
        }
    }

    fun detachAll() {
        entries.keys.toList().forEach(::detachTab)
    }

    fun clearAndDestroy() {
        val snapshot = entries.values.toList()
        entries.clear()
        cachedAgyMachines = null
        cachedWbMachines = null
        cachedGatewayUrl = null
        cachedAccountKey = null
        snapshot.forEach(::destroyEntry)
    }

    private fun destroyEntry(entry: CachedWorkbenchEntry) {
        entry.callbacks.clear()
        (entry.webView.parent as? ViewGroup)?.removeView(entry.webView)
        runCatching {
            entry.webView.stopLoading()
            entry.webView.destroy()
        }
        runCatching {
            entry.contextWrapper.baseContext = entry.contextWrapper.applicationContext
        }
    }
}

val LocalWorkbenchWebViewCache = staticCompositionLocalOf<WorkbenchWebViewCache?> { null }
