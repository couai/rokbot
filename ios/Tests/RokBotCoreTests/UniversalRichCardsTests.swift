import Foundation
import Testing
@testable import RokBotCore

struct UniversalRichCardsTests {
    @Test func canonicalAliasesResolveCorrectly() {
        #expect(RichCardAliasHelper.canonicalType("summary-card") == "summary")
        #expect(RichCardAliasHelper.canonicalType("metrics") == "summary")
        #expect(RichCardAliasHelper.canonicalType("compare") == "comparison")
        #expect(RichCardAliasHelper.canonicalType("timeline") == "steps")
        #expect(RichCardAliasHelper.canonicalType("alert") == "callout")
        #expect(RichCardAliasHelper.canonicalType("blocks") == "bento")
        #expect(RichCardAliasHelper.canonicalType("html") == "html-card")
        #expect(RichCardAliasHelper.canonicalType("pdf-card") == "document-card")
    }

    @Test func parsesMarkdownCalloutPrefixes() {
        let tip = parseMarkdownCalloutPrefix("[!TIP]\nUse modular cards for 60fps.")
        #expect(tip?.kind == .tip)
        #expect(tip?.body == "Use modular cards for 60fps.")

        let warn = parseMarkdownCalloutPrefix("[!warning] Careful here")
        #expect(warn?.kind == .warning)
        #expect(warn?.body == "Careful here")

        #expect(parseMarkdownCalloutPrefix("Normal quote text") == nil)
        #expect(parseMarkdownCalloutPrefix("[!UNKNOWN]\nBody") == nil)
    }

    @Test func extractsAllSevenNewCardModels() throws {
        let decoder = JSONDecoder()

        let summaryRaw = try decoder.decode(JSONValue.self, from: Data(#"""
        {"cardType":"summary","title":"Perf","data":{"badge":"Live","tone":"success","metrics":[{"label":"P95","value":"2ms","delta":"-45%","trend":"down"}],"bullets":["Fast"],"tags":["ui"]}}
        """#.utf8))
        let summary = SummaryCardData.extract(from: "", raw: summaryRaw)
        #expect(summary?.metrics.count == 1)
        #expect(summary?.tags == ["ui"])

        let cmpRaw = try decoder.decode(JSONValue.self, from: Data(#"""
        {"cardType":"compare","data":{"options":[{"name":"Native","recommended":true,"pros":["60fps"]},{"name":"WebView","cons":["Heavy"]}],"verdict":"Native wins"}}
        """#.utf8))
        let cmp = ComparisonCardData.extract(from: "", raw: cmpRaw)
        #expect(cmp?.options.count == 2)
        #expect(cmp?.verdict == "Native wins")

        let stepsRaw = try decoder.decode(JSONValue.self, from: Data(#"""
        {"cardType":"timeline","data":{"steps":[{"title":"Schema","status":"done"},{"title":"UI","status":"active"}]}}
        """#.utf8))
        let steps = StepsCardData.extract(from: "", raw: stepsRaw)
        #expect(steps?.progressPct == 50)
        #expect(steps?.steps.count == 2)

        let calloutRaw = try decoder.decode(JSONValue.self, from: Data(#"""
        {"cardType":"alert","title":"Heads up","data":{"tone":"warning","body":"Strip scripts"}}
        """#.utf8))
        let callout = CalloutCardData.extract(from: "", raw: calloutRaw)
        #expect(callout?.tone == "warning")
        #expect(callout?.body == "Strip scripts")

        let bentoRaw = try decoder.decode(JSONValue.self, from: Data(#"""
        {"cardType":"bento","data":{"blocks":[{"type":"header","title":"Status"},{"type":"text","content":"OK"},{"type":"divider"},{"type":"tags","items":["a","b"]}]}}
        """#.utf8))
        let bento = BentoCardData.extract(from: "", raw: bentoRaw)
        #expect(bento?.blocks.count == 4)

        let htmlRaw = try decoder.decode(JSONValue.self, from: Data(#"""
        {"cardType":"html-card","title":"Widget","data":{"html":"<canvas></canvas>","snapshotEngine":"oasis","previewImagePath":"/a/b.png"}}
        """#.utf8))
        let html = HtmlCardData.extract(from: "", raw: htmlRaw)
        #expect(html?.interactive == true)
        #expect(html?.snapshotEngine == "oasis")

        let docRaw = try decoder.decode(JSONValue.self, from: Data(#"""
        {"cardType":"document-card","title":"Report","data":{"path":"/a/r.pdf","fileName":"r.pdf","pageCount":3,"engine":"vmprint","highlights":["H1","H2"]}}
        """#.utf8))
        let doc = DocumentCardData.extract(from: "", raw: docRaw)
        #expect(doc?.engine == "vmprint")
        #expect(doc?.pageCount == 3)
        #expect(doc?.highlights == ["H1", "H2"])
    }
}
