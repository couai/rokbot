import Foundation
import Testing
@testable import RokBotCore

@Suite("LinkFaviconExtractor")
struct LinkFaviconExtractorTests {
    @Test("skips SVG, handles href-before-rel, prioritizes raster, appends fallbacks")
    func rasterFirstAndSvgSkip() {
        let html = """
        <!doctype html><html><head>
          <link rel="icon" type="image/svg+xml" href="/brand.svg" />
          <link rel="shortcut icon" href="/legacy.ico" />
          <link href="/assets/icon-32.png?v=1&amp;s=32" type="image/png" rel="icon" />
          <link rel="apple-touch-icon" href="/apple.png" />
          <link rel="icon" href="/assets/icon-32.png?v=1&amp;s=32" />
          <link rel="icon" href="data:image/png;base64,AAAA" />
        </head></html>
        """
        let base = URL(string: "https://example.com/posts/hello")!
        let result = LinkFaviconExtractor.extractCandidates(html: html, baseUrl: base).map(\.absoluteString)
        #expect(result == [
            "https://example.com/assets/icon-32.png?v=1&s=32",
            "https://example.com/apple.png",
            "https://example.com/legacy.ico",
            "https://example.com/favicon.ico",
            "https://example.com/apple-touch-icon.png",
        ])
    }

    @Test("appends origin fallbacks when HTML has no link tags")
    func emptyHtmlFallbacks() {
        let base = URL(string: "https://docs.example.org:8443/guide")!
        let result = LinkFaviconExtractor.extractCandidates(html: "<html><head></head></html>", baseUrl: base).map(\.absoluteString)
        #expect(result == [
            "https://docs.example.org:8443/favicon.ico",
            "https://docs.example.org:8443/apple-touch-icon.png",
        ])
    }
}
