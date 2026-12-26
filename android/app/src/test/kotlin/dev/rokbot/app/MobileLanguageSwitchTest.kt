package dev.rokbot.app

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.nativeapp.Localize
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class MobileLanguageSwitchTest {
    private lateinit var context: Context
    private lateinit var db: LocalCacheDb
    private lateinit var repository: ChatRepository

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        Localize.clearPackCache()
        Localize.setPreferredLanguage(context, Localize.LANG_AUTO)
        val client = OkHttpClient()
        val api = HostApiService(context, client)
        val stream = HostEventStream(context, client) { null }
        db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        repository = ChatRepository(context, api, stream, db)
    }

    @After
    fun tearDown() {
        db.close()
    }

    @Test
    fun `Localize persists and resolves all 38 supported locales plus auto and legacy zh`() {
        assertEquals(38, Localize.SUPPORTED_LOCALES.size)

        for (entry in Localize.SUPPORTED_LOCALES) {
            Localize.setPreferredLanguage(context, entry.code)
            assertEquals(entry.code, Localize.getPreferredLanguage(context))
            assertEquals(entry.code, Localize.getEffectiveLocaleCode(context))
            assertEquals(entry.rtl, Localize.isRtl(context))
        }

        Localize.setPreferredLanguage(context, "zh")
        assertEquals("zh-CN", Localize.getPreferredLanguage(context))
        assertEquals("zh-CN", Localize.getEffectiveLocaleCode(context))

        Localize.setPreferredLanguage(context, "auto")
        assertEquals("auto", Localize.getPreferredLanguage(context))
    }

    @Test
    fun `ChatRepository setLanguage persists canonical codes instead of reverting to auto`() {
        val samples = listOf("ja", "ko", "zh-CN", "zh-TW", "en", "ar", "pt-PT", "fr")
        for (code in samples) {
            repository.setLanguage(code)
            assertEquals("homeState.language must persist $code", code, repository.homeState.value.language)
            assertEquals("SharedPreferences must persist $code", code, Localize.getPreferredLanguage(context))

            repository.refreshPreferencesFromStorage()
            assertEquals("refreshPreferencesFromStorage must retain $code", code, repository.homeState.value.language)
        }

        // Legacy aliases normalize cleanly
        repository.setLanguage("zh")
        assertEquals("zh-CN", repository.homeState.value.language)
        assertEquals("zh-CN", Localize.getPreferredLanguage(context))

        // Explicit auto/system modes map to auto
        repository.setLanguage("system")
        assertEquals("auto", repository.homeState.value.language)
        assertEquals("auto", Localize.getPreferredLanguage(context))

        repository.setLanguage("auto")
        assertEquals("auto", repository.homeState.value.language)
        assertEquals("auto", Localize.getPreferredLanguage(context))
    }

    @Test
    fun `Localize tForCode returns translated Japanese strings for newly synced mobile keys`() {
        val pairs = listOf(
            "偏好设置" to "Preferences",
            "外观与交互" to "Appearance & Interaction",
            "设置" to "Settings",
            "语言" to "Language"
        )
        for ((zh, en) in pairs) {
            val ja = Localize.tForCode(context, "ja", zh, en)
            assertTrue("Expected non-empty translation for '$en' in ja", ja.isNotBlank())
            assertNotEquals("Expected translated ja string for '$en', not English fallback", en, ja)
        }
    }
}
