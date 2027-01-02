package dev.rokbot.app

import dev.rokbot.app.ui.chat.cards.MarkdownCalloutKind
import dev.rokbot.app.ui.chat.cards.canonicalRichCardType
import dev.rokbot.app.ui.chat.cards.parseMarkdownCallout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UniversalRichCardsTest {
    @Test
    fun canonicalizesUniversalHtmlAndDocumentCardAliases() {
        assertEquals("summary", canonicalRichCardType("summary-card"))
        assertEquals("summary", canonicalRichCardType("metrics"))
        assertEquals("summary", canonicalRichCardType("KPI"))
        assertEquals("comparison", canonicalRichCardType("compare"))
        assertEquals("steps", canonicalRichCardType("timeline"))
        assertEquals("steps", canonicalRichCardType("checklist"))
        assertEquals("callout", canonicalRichCardType("alert"))
        assertEquals("callout", canonicalRichCardType("note"))
        assertEquals("bento", canonicalRichCardType("blocks"))
        assertEquals("html-card", canonicalRichCardType("html"))
        assertEquals("html-card", canonicalRichCardType("html_card"))
        assertEquals("document-card", canonicalRichCardType("pdf-card"))
        assertEquals("document-card", canonicalRichCardType("document"))
        assertEquals("finance-quote", canonicalRichCardType("stock"))
    }

    @Test
    fun parsesMarkdownCalloutBlocks() {
        val tip = parseMarkdownCallout(listOf("[!TIP]", "Native cards stay at 60fps."))
        assertEquals(MarkdownCalloutKind.TIP, tip?.kind)
        assertEquals(listOf("Native cards stay at 60fps."), tip?.bodyLines)

        val warn = parseMarkdownCallout(listOf("[!warning] Strip scripts in static mode"))
        assertEquals(MarkdownCalloutKind.WARNING, warn?.kind)
        assertEquals(listOf("Strip scripts in static mode"), warn?.bodyLines)

        assertNull(parseMarkdownCallout(listOf("Just a normal quote")))
        assertNull(parseMarkdownCallout(listOf("[!UNKNOWN] Nope")))
        assertNull(parseMarkdownCallout(emptyList()))
    }
}
