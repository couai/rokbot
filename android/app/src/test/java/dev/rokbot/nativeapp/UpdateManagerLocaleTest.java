package dev.rokbot.nativeapp;

import org.junit.Test;
import java.util.HashMap;
import java.util.Map;
import static org.junit.Assert.assertEquals;

public class UpdateManagerLocaleTest {
    @Test
    public void resolvesLocalizedReleaseNotesAcrossLocalesAndFallback() {
        Map<String, String> byLocale = new HashMap<>();
        byLocale.put("zh-CN", "简体更新说明");
        byLocale.put("en", "English notes");
        byLocale.put("ja", "日本語ノート");
        byLocale.put("pt", "Notas PT");

        assertEquals(
                "简体更新说明",
                UpdateManager.resolveLocalizedReleaseNotes("zh-CN", "English notes", "简体更新说明", "English notes", byLocale)
        );
        assertEquals(
                "简体更新说明",
                UpdateManager.resolveLocalizedReleaseNotes("zh-TW", "English notes", "简体更新说明", "English notes", byLocale)
        );
        assertEquals(
                "English notes",
                UpdateManager.resolveLocalizedReleaseNotes("en", "English notes", "简体更新说明", "English notes", byLocale)
        );
        assertEquals(
                "日本語ノート",
                UpdateManager.resolveLocalizedReleaseNotes("ja-JP", "English notes", "简体更新说明", "English notes", byLocale)
        );
        assertEquals(
                "Notas PT",
                UpdateManager.resolveLocalizedReleaseNotes("pt-PT", "English notes", "简体更新说明", "English notes", byLocale)
        );
        assertEquals(
                "English notes",
                UpdateManager.resolveLocalizedReleaseNotes("fr-FR", "English notes", "简体更新说明", "English notes", byLocale)
        );

        // String JSON overload (plain JVM android.jar stubs JSONObject, so tests zh/en/fallback paths cleanly)
        assertEquals(
                "简体更新说明",
                UpdateManager.resolveLocalizedReleaseNotes("zh-CN", "English notes", "简体更新说明", "English notes", "")
        );
        assertEquals(
                "简体更新说明",
                UpdateManager.resolveLocalizedReleaseNotes("zh-TW", "English notes", "简体更新说明", "English notes", "")
        );
        assertEquals(
                "English notes",
                UpdateManager.resolveLocalizedReleaseNotes("en", "English notes", "简体更新说明", "English notes", "")
        );
        // Legacy single-field manifest fallback
        assertEquals(
                "Legacy only",
                UpdateManager.resolveLocalizedReleaseNotes("zh-CN", "Legacy only", "", "", "")
        );
        // Missing EN falls back to ZH
        assertEquals(
                "只有中文",
                UpdateManager.resolveLocalizedReleaseNotes("en", "", "只有中文", "", "")
        );
    }
}
