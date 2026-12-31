package dev.rokbot.nativeapp

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class UsageRequestPerfTest {

    @Test
    fun formatTokenShortMatchesWebConventions() {
        assertEquals("0", UsageModel.formatTokenShort(0))
        assertEquals("850", UsageModel.formatTokenShort(850))
        assertEquals("3.9K", UsageModel.formatTokenShort(3_860))
        assertEquals("128K", UsageModel.formatTokenShort(128_400))
        assertEquals("1M", UsageModel.formatTokenShort(999_950))
        assertEquals("1M", UsageModel.formatTokenShort(1_048_576))
        assertEquals("1.3B", UsageModel.formatTokenShort(1_250_000_000L))
    }

    @Test
    fun requestPerfMetricsParseAndFallbackWith1msClampGuard() {
        val json = JSONObject(
            """
            {
              "version": 2,
              "range": { "id": "today", "from": "2026-12-27", "to": "2026-12-27", "unit": "hour", "days": 1 },
              "totals": { "requests": 3, "input": 138400, "output": 4060, "total": 142460 },
              "requests": {
                "total": 3,
                "offset": 0,
                "limit": 20,
                "items": [
                  {
                    "id": "r1",
                    "model": "claude-sonnet-4",
                    "input": 128400,
                    "cached": 100152,
                    "output": 3860,
                    "durationMs": 73600,
                    "ttftMs": 250,
                    "generationMs": 73350,
                    "cacheHitRate": 0.78,
                    "outputTokensPerSec": 52.6
                  },
                  {
                    "id": "r2",
                    "model": "gpt-5",
                    "input": 10000,
                    "cached": 5000,
                    "output": 200,
                    "durationMs": 2000,
                    "ttftMs": 1999,
                    "generationMs": 1
                  },
                  {
                    "id": "r3",
                    "model": "gpt-5",
                    "input": 0,
                    "cached": 0,
                    "output": 0
                  },
                  {
                    "id": "r4",
                    "model": "auto/deepseek-v4.1-flash",
                    "input": 1000,
                    "cached": 0,
                    "output": 1065,
                    "reasoning": 943,
                    "durationMs": 5051,
                    "ttftMs": 5041,
                    "generationMs": 10
                  },
                  {
                    "id": "r5",
                    "model": "auto/deepseek-v4.1-flash",
                    "input": 1000,
                    "cached": 0,
                    "output": 426,
                    "durationMs": 7800,
                    "ttftMs": 7795,
                    "generationMs": 5,
                    "outputTokensPerSec": null
                  }
                ]
              }
            }
            """.trimIndent()
        )
        val report = UsageReport.parse(json)
        assertEquals(5, report.items.size)

        val r1 = report.items[0]
        assertEquals(250L, r1.ttftMs)
        assertEquals(0.78, UsageReport.effectiveCacheHitRate(r1)!!, 0.0001)
        assertEquals(52.6, UsageReport.effectiveRequestOutputTps(r1)!!, 0.0001)

        val r2 = report.items[1]
        assertEquals(0.5, UsageReport.effectiveCacheHitRate(r2)!!, 0.0001)
        assertEquals(100.0, UsageReport.effectiveRequestOutputTps(r2)!!, 0.0001)

        val r3 = report.items[2]
        assertNull(UsageReport.effectiveCacheHitRate(r3))
        assertNull(UsageReport.effectiveRequestOutputTps(r3))

        val r4 = report.items[3]
        assertEquals(24.2, UsageReport.effectiveRequestOutputTps(r4)!!, 0.0001)

        val r5 = report.items[4]
        assertNull(UsageReport.effectiveRequestOutputTps(r5))
    }
}
