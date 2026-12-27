package dev.rokbot.app

import android.content.Context
import androidx.core.content.ContextCompat
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.ui.connectors.ALL_OFFICIAL_BRAND_RES_IDS
import dev.rokbot.app.ui.connectors.resolveOfficialBrandAsset
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ModelBrandIconDrawableTest {

    @Test
    fun allOfficialVendorDrawablesInflateCleanly() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        assertEquals(50, ALL_OFFICIAL_BRAND_RES_IDS.size)
        for ((key, resId) in ALL_OFFICIAL_BRAND_RES_IDS) {
            val drawable = ContextCompat.getDrawable(context, resId)
            assertNotNull("Expected drawable for brand '$key' to inflate cleanly", drawable)
        }
    }

    @Test
    fun brandAliasesResolveToCanonicalOfficialAssets() {
        assertNotNull(resolveOfficialBrandAsset("codex"))
        assertNotNull(resolveOfficialBrandAsset("openai-codex"))
        assertNotNull(resolveOfficialBrandAsset("anthropic-claude"))
        assertNotNull(resolveOfficialBrandAsset("google-gemini"))
        assertNotNull(resolveOfficialBrandAsset("gemini-cli"))
        assertNotNull(resolveOfficialBrandAsset("github-copilot"))
        assertNotNull(resolveOfficialBrandAsset("qwen-portal"))
        assertNotNull(resolveOfficialBrandAsset("agy-remote"))
        assertNotNull(resolveOfficialBrandAsset("antigravity-remote"))
    }
}
