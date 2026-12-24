package dev.rokbot.app.data.remote

import org.junit.Assert.*
import org.junit.Test

class SseParserTest {

    @Test
    fun parsesCommentsRetryMultilineDataAndIds() {
        val parser = SseLineParser()
        assertNull(parser.feedLine("retry: 1500").takeIf { it !is SseParserOutput.Retry })

        val retryOut = parser.feedLine("retry: 2000")
        assertTrue(retryOut is SseParserOutput.Retry)
        assertEquals(2000L, (retryOut as SseParserOutput.Retry).retryMs)

        val commentOut = parser.feedLine(": heartbeat")
        assertTrue(commentOut is SseParserOutput.Comment)
        assertEquals("heartbeat", (commentOut as SseParserOutput.Comment).text)

        assertNull(parser.feedLine("id: evt-42\r"))
        assertNull(parser.feedLine("event: message\r"))
        assertNull(parser.feedLine("data: {\"channel\":\"agent-deleted\","))
        assertNull(parser.feedLine("data: \"payload\":{\"id\":\"bot-1\"}}"))

        val frameOut = parser.feedLine("") as SseParserOutput.Frame
        assertEquals("evt-42", frameOut.frame.id)
        assertEquals("message", frameOut.frame.event)
        assertEquals("{\"channel\":\"agent-deleted\",\n\"payload\":{\"id\":\"bot-1\"}}", frameOut.frame.data)

        val decoded = HostEventDecoder.decodeEventFrame(frameOut.frame)
        assertTrue(decoded is HostEvent.AgentDeleted)
        assertEquals("bot-1", (decoded as HostEvent.AgentDeleted).id)
    }

    @Test
    fun decodesTranscriptSnapshotUsingActiveAgentId() {
        val frame = SseFrame(
            id = "snap-1",
            data = """
                {
                  "channel": "transcript",
                  "payload": {
                    "type": "snapshot",
                    "activeAgentId": "main",
                    "entries": [
                      {"kind": "message", "id": "m1", "seq": 1, "role": "user", "content": "hello", "timestampMs": 1000},
                      {"kind": "send-message", "id": "m2", "seq": 2, "streaming": false, "message": {"type": "text", "content": "hi!"}, "timestampMs": 2000}
                    ]
                  }
                }
            """.trimIndent()
        )
        val decoded = HostEventDecoder.decodeEventFrame(frame)
        assertTrue(decoded is HostEvent.TranscriptSnapshot)
        val snap = decoded as HostEvent.TranscriptSnapshot
        assertEquals("main", snap.agentId)
        assertEquals(2, snap.entries.size)
        assertEquals("hello", snap.entries[0].content)
    }

    @Test
    fun decodesDiskPressureAndNotificationFrames() {
        val nullPressure = HostEventDecoder.decodeEventFrame(
            SseFrame(data = """{"channel":"box-disk-pressure","payload":null}""")
        ) as HostEvent.DiskPressureChanged
        assertNull(nullPressure.pressure)

        val warnPressure = HostEventDecoder.decodeEventFrame(
            SseFrame(data = """{"channel":"box-disk-pressure","payload":{"level":"warn","freeBytes":1024,"totalBytes":4096}}""")
        ) as HostEvent.DiskPressureChanged
        assertEquals("warn", warnPressure.pressure?.level)
        assertEquals(1024L, warnPressure.pressure?.freeBytes)

        val notif = HostEventDecoder.decodeNotificationFrame(
            SseFrame(
                id = "n1",
                event = "notification",
                data = """{"id":"n1","type":"reply","agentId":"a1","title":"Bot","body":"Done","createdAt":"2026-12-13T00:00:00Z","deepLink":"rokbot-local://agent/a1"}"""
            )
        )
        assertNotNull(notif)
        assertEquals("a1", notif?.agentId)
        assertEquals("rokbot-local://agent/a1", notif?.deepLink)
    }

    @Test
    fun decodesModelConfigChangedEvents() {
        val withAgent = HostEventDecoder.decodeEventFrame(
            SseFrame(
                data = """{"channel":"model-config","payload":{"revision":"42","updatedAt":"2026-12-17T16:00:00Z","changedAgentId":"bot-alpha"}}"""
            )
        )
        assertTrue(withAgent is HostEvent.ModelConfigChanged)
        val ev1 = withAgent as HostEvent.ModelConfigChanged
        assertEquals("42", ev1.revision)
        assertEquals("2026-12-17T16:00:00Z", ev1.updatedAt)
        assertEquals("bot-alpha", ev1.changedAgentId)

        val defaultOnly = HostEventDecoder.decodeEventFrame(
            SseFrame(
                data = """{"channel":"model-config","payload":{"revision":"43","updatedAt":"2026-12-17T16:01:00Z"}}"""
            )
        ) as HostEvent.ModelConfigChanged
        assertEquals("43", defaultOnly.revision)
        assertNull(defaultOnly.changedAgentId)
    }

    @Test
    fun decodesActivityInboxAndVoiceCallNudgeEvents() {
        val activityEv = HostEventDecoder.decodeEventFrame(
            SseFrame(
                data = """{"channel":"activity-inbox","payload":{"action":"created","itemId":"act-1","agentId":"bot-2"}}"""
            )
        )
        assertTrue(activityEv is HostEvent.ActivityInboxChanged)
        val act = activityEv as HostEvent.ActivityInboxChanged
        assertEquals("created", act.action)
        assertEquals("act-1", act.itemId)
        assertEquals("bot-2", act.agentId)

        val nudgeEv = HostEventDecoder.decodeEventFrame(
            SseFrame(
                data = """{"channel":"voice-call-nudge","payload":{"agentId":"bot-2","callId":"call-99","reason":"transfer","label":"Join call with Nova"}}"""
            )
        )
        assertTrue(nudgeEv is HostEvent.VoiceCallNudge)
        val nudge = nudgeEv as HostEvent.VoiceCallNudge
        assertEquals("bot-2", nudge.agentId)
        assertEquals("call-99", nudge.callId)
        assertEquals("transfer", nudge.reason)
        assertEquals("Join call with Nova", nudge.label)

        val invalidNudge = HostEventDecoder.decodeEventFrame(
            SseFrame(data = """{"channel":"voice-call-nudge","payload":{"agentId":""}}""")
        )
        assertNull(invalidNudge)
    }
}
