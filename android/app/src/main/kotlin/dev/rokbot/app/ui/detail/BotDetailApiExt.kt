package dev.rokbot.app.ui.detail

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.core.content.FileProvider
import dev.rokbot.app.BuildConfig
import dev.rokbot.app.NativeActivityLauncher
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.SkillItem
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.nativeapp.LibraryActivity
import dev.rokbot.nativeapp.Storage
import java.io.File
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

/**
 * Bot Detail–only Host calls that are not (yet) exposed by [HostApiService].
 *
 * Unlike the lenient helpers in HostApiService (which swallow errors into Booleans), these throw a
 * [HostHttpException] carrying the Host's error message so the UI can surface a real Toast.
 * Endpoints (host-native `local-routes.ts`):
 *   POST   /local/skills            { agentId, name, description, content }
 *   PUT    /local/skills/:id        { name?, description?, content?, summary? }
 *   DELETE /local/skills/:id
 */
private val detailJsonMedia = "application/json; charset=utf-8".toMediaType()

private fun encodeDetailSegment(value: String): String =
    URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20")

internal suspend fun HostApiService.detailRequest(
    context: Context,
    method: String,
    path: String,
    body: JsonObject? = null
): String = withContext(Dispatchers.IO) {
    val base = resolveGatewayUrl()?.trimEnd('/') ?: throw HostHttpException(0, "Not connected to Host")
    val token = Storage.getToken(context) ?: throw HostHttpException(401, "Missing token")
    val builder = Request.Builder()
        .url("$base$path")
        .header("Authorization", "Bearer $token")
        .header("x-rokbot-client", "rokbot-android-native/${BuildConfig.VERSION_NAME}")
    val payload = (body ?: JsonObject(emptyMap())).toString().toRequestBody(detailJsonMedia)
    when (method) {
        "GET" -> builder.get()
        "POST" -> builder.post(payload)
        "PUT" -> builder.put(payload)
        "DELETE" -> builder.delete(body?.toString()?.toRequestBody(detailJsonMedia))
        else -> builder.method(method, payload)
    }
    okHttpClient.newCall(builder.build()).execute().use { resp ->
        val text = resp.body?.string().orEmpty()
        if (!resp.isSuccessful) throw HostHttpException(resp.code, parseErrorMessage(resp.code, text))
        text
    }
}

internal suspend fun HostApiService.createLocalSkill(
    context: Context,
    agentId: String,
    name: String,
    description: String,
    content: String
): SkillItem {
    val raw = detailRequest(context, "POST", "/local/skills", buildJsonObject {
        put("agentId", agentId)
        put("name", name)
        put("description", description)
        put("content", content)
    })
    val obj = runCatching { HostEventDecoder.json.parseToJsonElement(raw).jsonObject }.getOrNull()
    val skillElem = obj?.get("skill") ?: obj
    return skillElem?.let { runCatching { HostEventDecoder.json.decodeFromJsonElement<SkillItem>(it) }.getOrNull() }
        ?: SkillItem(name = name, description = description, content = content)
}

internal suspend fun HostApiService.updateLocalSkill(
    context: Context,
    skillId: String,
    name: String,
    description: String?,
    content: String
) {
    detailRequest(context, "PUT", "/local/skills/${encodeDetailSegment(skillId)}", buildJsonObject {
        put("name", name)
        if (description != null) put("description", description)
        put("content", content)
    })
}

internal suspend fun HostApiService.deleteLocalSkill(context: Context, skillId: String) {
    detailRequest(context, "DELETE", "/local/skills/${encodeDetailSegment(skillId)}")
}

internal fun Context.detailToast(message: String, long: Boolean = false) {
    Toast.makeText(this, message, if (long) Toast.LENGTH_LONG else Toast.LENGTH_SHORT).show()
}

internal fun Throwable.detailMessage(fallback: String): String =
    (message ?: localizedMessage)?.takeIf { it.isNotBlank() } ?: fallback

/** Opens the per-Bot Library with the Bot's display name in the header (not its raw id). */
internal fun launchLibraryFor(context: Context, agentId: String, agentName: String?) {
    val intent = Intent(context, LibraryActivity::class.java).apply {
        putExtra(LibraryActivity.EXTRA_AGENT_ID, agentId)
        if (!agentName.isNullOrBlank()) putExtra(LibraryActivity.EXTRA_AGENT_NAME, agentName)
        if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    context.startActivity(intent)
}

/** Opens per-Bot Proactive Interaction settings directly from Bot Detail. */
internal fun launchProactiveSettingsFor(context: Context, agentId: String, agentName: String?) {
    NativeActivityLauncher.launchProactiveSettings(context, agentId, agentName)
}

/** Opens per-Bot Task Progress board directly from Bot Detail. */
internal fun launchTaskProgressFor(context: Context, agentId: String, agentName: String?) {
    NativeActivityLauncher.launchTaskProgress(context, agentId, agentName)
}

/**
 * Creates a temporary JPEG destination inside `cacheDir/camera_avatars/` and exposes it via
 * [FileProvider] for `ActivityResultContracts.TakePicture()`.
 */
internal fun createAvatarCameraUri(context: Context): Pair<Uri, File> {
    val dir = File(context.cacheDir, "camera_avatars").apply { mkdirs() }
    val file = File(dir, "capture-${UUID.randomUUID()}.jpg")
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
    return uri to file
}

/**
 * Single-write Bot profile save helper that avoids duplicate `updateAgent` + `patchAgentAppearance`
 * network requests, and optionally clears a custom uploaded/AI avatar when switching to an organic look.
 */
internal suspend fun HostApiService.saveBotProfileSingleWrite(
    agentId: String,
    name: String? = null,
    title: String? = null,
    description: String? = null,
    avatarStyle: String? = null,
    avatarShape: String? = null,
    avatarColor: String? = null,
    clearCustomAvatar: Boolean = false
): AgentSummary {
    val updated = updateAgent(
        id = agentId,
        name = name,
        title = title,
        description = description,
        avatarStyle = avatarStyle,
        avatarShape = avatarShape,
        avatarColor = avatarColor
    )
    return if (clearCustomAvatar) {
        runCatching { setAgentAvatarBytes(agentId, "") }
            .getOrElse { updated.copy(avatarUrl = null, avatarDataUrl = null, avatarVersion = null) }
    } else {
        updated
    }
}
