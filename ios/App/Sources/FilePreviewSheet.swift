import PDFKit
import QuickLook
import RokBotCore
import SwiftUI
import UIKit
import WebKit

// MARK: - 6-Mode FilePreviewSheet (Replacing raw QLPreviewController as primary router)

enum OfficeDocumentKind: Equatable {
    case word
    case excel
    case powerpoint

    var displayTitle: String {
        switch self {
        case .word: return L10n.t("Word 文档", "Word Document")
        case .excel: return L10n.t("Excel 表格", "Excel Spreadsheet")
        case .powerpoint: return L10n.t("PowerPoint 演示文稿", "PowerPoint Presentation")
        }
    }

    var shortBadge: String {
        switch self {
        case .word: return "DOCX"
        case .excel: return "XLSX"
        case .powerpoint: return "PPTX"
        }
    }
}

enum FilePreviewMode: Equatable {
    case pdf
    case html
    case markdown
    case code(isJSON: Bool, lang: String)
    case csv(delimiter: Character)
    case office(OfficeDocumentKind)
    case binary

    static func resolve(filename: String, mimeType: String?) -> FilePreviewMode {
        let ext = (filename as NSString).pathExtension.lowercased()
        let mime = (mimeType ?? "").lowercased()
        if ext == "pdf" || mime == "application/pdf" {
            return .pdf
        }
        if ext == "docx" || ext == "doc"
            || mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            || mime == "application/msword" {
            return .office(.word)
        }
        if ext == "xlsx" || ext == "xls"
            || mime == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            || mime == "application/vnd.ms-excel" {
            return .office(.excel)
        }
        if ext == "pptx" || ext == "ppt"
            || mime == "application/vnd.openxmlformats-officedocument.presentationml.presentation"
            || mime == "application/vnd.ms-powerpoint" {
            return .office(.powerpoint)
        }
        if ext == "html" || ext == "htm" || ext == "xhtml" || mime == "text/html" {
            return .html
        }
        if ext == "md" || ext == "markdown" || ext == "mdx" || mime == "text/markdown" {
            return .markdown
        }
        if ext == "csv" || mime == "text/csv" {
            return .csv(delimiter: ",")
        }
        if ext == "tsv" || mime == "text/tab-separated-values" {
            return .csv(delimiter: "\t")
        }
        if ext == "json" || ext == "jsonl" || mime == "application/json" {
            return .code(isJSON: true, lang: "json")
        }
        let codeExts: Set<String> = [
            "txt", "log", "xml", "yaml", "yml", "toml", "ini", "conf", "cfg", "env", "plist",
            "swift", "kt", "kts", "java", "m", "mm", "c", "cc", "cpp", "h", "hpp",
            "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs",
            "sh", "bash", "zsh", "sql", "css", "scss", "dart", "php", "lua", "r"
        ]
        if codeExts.contains(ext) || mime.hasPrefix("text/") || mime == "application/xml" {
            return .code(isJSON: false, lang: ext.isEmpty ? "txt" : ext)
        }
        return .binary
    }
}

struct FilePreviewSheet: View {
    private static let maxTextPreviewBytes = 512 * 1024

    let filename: String
    let mimeType: String?
    let sizeBytes: Int?
    let fileURL: URL

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var textContent: String? = nil
    @State private var isTruncated = false
    @State private var totalFileBytes: Int64 = 0
    @State private var copied = false
    @State private var showQuickLook = false
    @State private var loadError: String? = nil

    private var mode: FilePreviewMode {
        FilePreviewMode.resolve(filename: filename, mimeType: mimeType)
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            Group {
                if let loadError {
                    VStack(spacing: 12) {
                        FileKindIcon(filename: filename, mimeType: mimeType, size: 56)
                        Text(loadError)
                            .font(.subheadline)
                            .foregroundStyle(p.danger)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    VStack(spacing: 0) {
                        if isTruncated {
                            truncationBanner(palette: p)
                            RokBotDivider()
                        }
                        switch mode {
                        case .pdf:
                            PDFDocumentPreviewer(url: fileURL, palette: p)
                        case .html:
                            HTMLDocumentPreviewer(
                                html: textContent ?? "",
                                filename: filename,
                                palette: p,
                                isDark: scheme == .dark
                            )
                        case .markdown:
                            ScrollView {
                                MarkdownRenderer(
                                    text: textContent ?? "",
                                    textColor: p.textPrimary,
                                    accentColor: p.blueAccent,
                                    surfaceColor: p.bgSurface2,
                                    borderColor: p.border
                                )
                                .padding(18)
                            }
                        case .code(let isJSON, let lang):
                            CodeFilePreviewer(
                                rawText: textContent ?? "",
                                isJSON: isJSON && !isTruncated,
                                lang: lang,
                                palette: p
                            )
                        case .csv(let delimiter):
                            CSVStickyTablePreviewer(
                                rawText: textContent ?? "",
                                delimiter: delimiter,
                                isTruncated: isTruncated,
                                palette: p
                            )
                        case .office(let kind):
                            OfficeDocumentPreviewer(
                                kind: kind,
                                filename: filename,
                                mimeType: mimeType,
                                sizeBytes: sizeBytes,
                                fileURL: fileURL,
                                palette: p,
                                onOpenQuickLook: { showQuickLook = true }
                            )
                        case .binary:
                            BinaryFallbackPreviewer(
                                filename: filename,
                                mimeType: mimeType,
                                sizeBytes: sizeBytes,
                                fileURL: fileURL,
                                palette: p,
                                onOpenQuickLook: { showQuickLook = true }
                            )
                        }
                    }
                }
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(filename)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if let textContent, !textContent.isEmpty {
                        Button {
                            RokBotHaptics.confirm()
                            UIPasteboard.general.string = formattedCopyText(textContent)
                            copied = true
                            Task {
                                try? await Task.sleep(nanoseconds: 1_500_000_000)
                                await MainActor.run { copied = false }
                            }
                        } label: {
                            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        }
                        .accessibilityLabel(L10n.t("复制", "Copy"))
                    }
                    ShareLink(item: fileURL) {
                        Image(systemName: "arrow.down.to.line")
                    }
                    .accessibilityLabel(L10n.t("下载 / 保存", "Download / Save"))
                }
            }
            .sheet(isPresented: $showQuickLook) {
                QuickLookPreviewSheet(url: fileURL)
            }
            .task(id: fileURL) {
                await loadTextIfNeeded()
            }
        }
    }

    @ViewBuilder
    private func truncationBanner(palette p: RokBotPalette) -> some View {
        let totalStr = ByteCountFormatter.string(fromByteCount: totalFileBytes, countStyle: .file)
        let limitStr = ByteCountFormatter.string(fromByteCount: Int64(Self.maxTextPreviewBytes), countStyle: .file)
        HStack(spacing: 8) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(p.warning)
            Text(L10n.t(
                "文件较大（\(totalStr)），为保证流畅仅预览前 \(limitStr)",
                "Large file (\(totalStr)) — showing first \(limitStr) only"
            ))
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(p.textSecondary)
            .lineLimit(2)
            Spacer(minLength: 4)
            Button(L10n.t("Quick Look", "Quick Look")) {
                showQuickLook = true
            }
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(p.blueAccent)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(p.bgSurface2)
    }

    private func formattedCopyText(_ raw: String) -> String {
        if case .code(true, _) = mode, !isTruncated {
            return prettyPrintedJSON(raw) ?? raw
        }
        return raw
    }

    private func loadTextIfNeeded() async {
        switch mode {
        case .html, .markdown, .code, .csv:
            let url = fileURL
            let limit = Self.maxTextPreviewBytes
            let loaded = await Task.detached(priority: .userInitiated) {
                Self.readBoundedTextPreview(from: url, maxBytes: limit)
            }.value
            if let loaded {
                textContent = loaded.text
                isTruncated = loaded.isTruncated
                totalFileBytes = loaded.totalBytes
                loadError = nil
            } else {
                textContent = nil
                isTruncated = false
                totalFileBytes = 0
                loadError = L10n.t("无法读取或解码此文本文件", "Unable to read or decode text file")
            }
        case .pdf, .office, .binary:
            textContent = nil
            isTruncated = false
            totalFileBytes = 0
            loadError = nil
        }
    }

    private nonisolated static func readBoundedTextPreview(
        from url: URL,
        maxBytes: Int
    ) -> (text: String, isTruncated: Bool, totalBytes: Int64)? {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let sizeNum = attrs[.size] as? NSNumber else {
            return nil
        }
        let totalBytes = sizeNum.int64Value
        guard let handle = try? FileHandle(forReadingFrom: url) else {
            return nil
        }
        defer { try? handle.close() }
        let chunk = (try? handle.read(upToCount: maxBytes)) ?? Data()
        let truncated = totalBytes > Int64(chunk.count)
        if let utf8 = decodeUTF8HandlingTrailingSplit(chunk) {
            return (utf8, truncated, totalBytes)
        }
        if let utf16 = String(data: chunk, encoding: .utf16) {
            return (utf16, truncated, totalBytes)
        }
        if let latin1 = String(data: chunk, encoding: .isoLatin1) {
            return (latin1, truncated, totalBytes)
        }
        return nil
    }

    private nonisolated static func decodeUTF8HandlingTrailingSplit(_ data: Data) -> String? {
        if let direct = String(data: data, encoding: .utf8) {
            return direct
        }
        // If we cut cleanly at maxBytes in the middle of a multi-byte UTF-8 sequence, trim up to 3 trailing bytes.
        for trim in 1...min(3, data.count) {
            let slice = data.dropLast(trim)
            if let decoded = String(data: slice, encoding: .utf8) {
                return decoded
            }
        }
        return nil
    }
}

private func prettyPrintedJSON(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let data = trimmed.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]),
          let pretty = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]),
          let out = String(data: pretty, encoding: .utf8) else {
        return nil
    }
    return out
}

// MARK: - Mode 1: PDFKit PDFView with Pinch-to-Zoom & Page Counter Pill

private struct PDFDocumentPreviewer: View {
    let url: URL
    let palette: RokBotPalette

    @State private var currentPage = 1
    @State private var totalPages = 0

    var body: some View {
        ZStack(alignment: .bottom) {
            PDFKitViewRepresentable(url: url, currentPage: $currentPage, totalPages: $totalPages)
                .ignoresSafeArea(edges: .bottom)

            if totalPages > 0 {
                Text("\(currentPage) / \(totalPages)")
                    .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(.white)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Color.black.opacity(0.68))
                    .clipShape(Capsule())
                    .overlay(Capsule().stroke(Color.white.opacity(0.16), lineWidth: 0.75))
                    .padding(.bottom, 16)
                    .allowsHitTesting(false)
            }
        }
    }
}

private struct PDFKitViewRepresentable: UIViewRepresentable {
    let url: URL
    @Binding var currentPage: Int
    @Binding var totalPages: Int

    func makeCoordinator() -> Coordinator {
        Coordinator(currentPage: $currentPage, totalPages: $totalPages)
    }

    func makeUIView(context: Context) -> PDFView {
        let pdfView = PDFView()
        pdfView.autoScales = true
        pdfView.displayMode = .singlePageContinuous
        pdfView.displayDirection = .vertical
        pdfView.usePageViewController(false)
        pdfView.backgroundColor = .clear
        if let doc = PDFDocument(url: url) {
            pdfView.document = doc
            DispatchQueue.main.async {
                totalPages = doc.pageCount
                currentPage = doc.pageCount > 0 ? 1 : 0
            }
        }
        context.coordinator.observe(pdfView)
        return pdfView
    }

    func updateUIView(_ pdfView: PDFView, context: Context) {
        if pdfView.document?.documentURL != url, let doc = PDFDocument(url: url) {
            pdfView.document = doc
            DispatchQueue.main.async {
                totalPages = doc.pageCount
                currentPage = doc.pageCount > 0 ? 1 : 0
            }
        }
    }

    @MainActor
    final class Coordinator: NSObject {
        @Binding var currentPage: Int
        @Binding var totalPages: Int
        nonisolated(unsafe) private var token: NSObjectProtocol?

        init(currentPage: Binding<Int>, totalPages: Binding<Int>) {
            _currentPage = currentPage
            _totalPages = totalPages
        }

        func observe(_ pdfView: PDFView) {
            token = NotificationCenter.default.addObserver(
                forName: .PDFViewPageChanged,
                object: pdfView,
                queue: .main
            ) { [weak self, weak pdfView] _ in
                MainActor.assumeIsolated {
                    guard let self, let pdfView, let doc = pdfView.document else { return }
                    self.totalPages = doc.pageCount
                    if let page = pdfView.currentPage {
                        let idx = doc.index(for: page)
                        if idx != NSNotFound {
                            self.currentPage = idx + 1
                        }
                    }
                }
            }
        }

        deinit {
            if let token {
                NotificationCenter.default.removeObserver(token)
            }
        }
    }
}

// MARK: - Mode 2: HTML Preview | Source + Double-Sandboxed WKWebView

private struct HTMLDocumentPreviewer: View {
    let html: String
    let filename: String
    let palette: RokBotPalette
    let isDark: Bool

    private enum Tab: Hashable { case preview, source }
    @State private var tab: Tab = .preview

    var body: some View {
        VStack(spacing: 0) {
            RokBotSegmentedTabs(
                options: [
                    RokBotSegmentedTabOption(value: Tab.preview, label: L10n.t("预览", "Preview")),
                    RokBotSegmentedTabOption(value: Tab.source, label: L10n.t("源码", "Source")),
                ],
                selection: $tab,
                isCompact: true
            )
            .frame(width: 210)
            .padding(.vertical, 10)

            RokBotDivider()

            if tab == .preview {
                DoubleSandboxedHTMLWebView(
                    rawHTML: html,
                    isDark: isDark,
                    interactive: true
                )
            } else {
                CodeFilePreviewer(
                    rawText: html,
                    isJSON: false,
                    lang: "html",
                    palette: palette
                )
            }
        }
    }
}

/// Double-sandboxed `WKWebView`:
/// 1) Wraps arbitrary HTML in `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="...">`.
/// 2) Enforces strict CSP (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'`).
/// 3) Wipes WebRTC / media device globals before inline scripts execute.
/// 4) Blocks all external navigation requests inside `WKNavigationDelegate`.
struct DoubleSandboxedHTMLWebView: UIViewRepresentable {
    let rawHTML: String
    let isDark: Bool
    var interactive: Bool = true
    var scaleToFitPreview: Bool = false

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true
        cfg.websiteDataStore = .nonPersistent()
        cfg.allowsInlineMediaPlayback = true

        let webView = WKWebView(frame: .zero, configuration: cfg)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.isUserInteractionEnabled = interactive
        webView.scrollView.isScrollEnabled = interactive
        webView.scrollView.bounces = interactive
        loadSandboxed(into: webView, coordinator: context.coordinator)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        webView.isUserInteractionEnabled = interactive
        webView.scrollView.isScrollEnabled = interactive
        loadSandboxed(into: webView, coordinator: context.coordinator)
    }

    private func loadSandboxed(into webView: WKWebView, coordinator: Coordinator) {
        webView.isOpaque = true
        webView.backgroundColor = .white
        webView.scrollView.backgroundColor = .white
        let wrapped = DoubleSandboxedHTMLBuilder.buildOuterDocument(
            innerHTML: rawHTML,
            isDark: false,
            previewScale: scaleToFitPreview
        )
        if coordinator.lastLoadedHTML != wrapped {
            coordinator.lastLoadedHTML = wrapped
            coordinator.allowInitialLoad = true
            webView.loadHTMLString(wrapped, baseURL: URL(string: "https://rokbot-preview.local/"))
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var lastLoadedHTML: String = ""
        var allowInitialLoad = true

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
        ) {
            let urlStr = navigationAction.request.url?.absoluteString ?? ""
            let isPreviewOrigin = urlStr.hasPrefix("https://rokbot-preview.local")
            if navigationAction.targetFrame?.isMainFrame == false &&
                (urlStr == "about:srcdoc" || urlStr == "about:blank" || urlStr.isEmpty || isPreviewOrigin) {
                decisionHandler(.allow)
                return
            }
            if allowInitialLoad && (urlStr == "about:blank" || urlStr == "about:srcdoc" || urlStr.isEmpty || isPreviewOrigin) {
                if navigationAction.targetFrame?.isMainFrame == true {
                    allowInitialLoad = false
                }
                decisionHandler(.allow)
                return
            }
            decisionHandler(.cancel)
        }
    }
}

enum DoubleSandboxedHTMLBuilder {
    static let strictCSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'"

    static let webRTCWipeScript = """
    <script>
    (function(){
      try {
        var noop = function(){ throw new Error('Disabled in sandbox'); };
        ['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection','RTCSessionDescription','RTCIceCandidate'].forEach(function(k){
          try { Object.defineProperty(window, k, { value: undefined, configurable: false, writable: false }); } catch(e) { window[k] = undefined; }
        });
        if (navigator) {
          try { Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: false }); } catch(e) {}
          try { navigator.getUserMedia = noop; navigator.webkitGetUserMedia = noop; } catch(e) {}
        }
      } catch(e) {}
    })();
    </script>
    """

    static func buildOuterDocument(innerHTML: String, isDark: Bool, previewScale: Bool = false) -> String {
        let bg = isDark ? "#141414" : "#FCFCFC"
        let fg = isDark ? "#F5F5F7" : "#141414"
        let hasShell = innerHTML.range(of: #"(?i)<!doctype|<html\b"#, options: .regularExpression) != nil
        let innerBody: String
        if hasShell {
            let cspMeta = "<meta http-equiv=\"Content-Security-Policy\" content=\"\(strictCSP)\">"
            if let headRange = innerHTML.range(of: #"(?i)<head[^>]*>"#, options: .regularExpression) {
                var patched = innerHTML
                patched.insert(contentsOf: cspMeta + webRTCWipeScript, at: headRange.upperBound)
                innerBody = patched
            } else {
                innerBody = cspMeta + webRTCWipeScript + innerHTML
            }
        } else {
            innerBody = """
            <!doctype html>
            <html data-theme="\(isDark ? "dark" : "light")">
            <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width,initial-scale=1">
            <meta http-equiv="Content-Security-Policy" content="\(strictCSP)">
            <style>html,body{margin:0;padding:12px;background:\(bg);color:\(fg);font-family:-apple-system,system-ui,sans-serif;}</style>
            \(webRTCWipeScript)
            </head>
            <body>\(innerHTML)</body>
            </html>
            """
        }
        let escapedSrcDoc = escapeHTMLAttribute(innerBody)
        let previewStyle = previewScale
            ? "transform:scale(0.65);transform-origin:top left;width:153.85%;height:153.85%;"
            : "width:100%;height:100%;"

        return """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; child-src 'self' about: data: blob:; frame-src 'self' about: data: blob:;">
        <style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:\(bg);}iframe{border:0;\(previewStyle)}</style>
        </head>
        <body>
        <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="\(escapedSrcDoc)"></iframe>
        </body>
        </html>
        """
    }

    static func escapeHTMLAttribute(_ raw: String) -> String {
        var out = ""
        out.reserveCapacity(raw.count + raw.count / 10)
        for ch in raw {
            switch ch {
            case "&": out += "&amp;"
            case "\"": out += "&quot;"
            case "<": out += "&lt;"
            case ">": out += "&gt;"
            default: out.append(ch)
            }
        }
        return out
    }
}

// MARK: - Mode 4: Code & Pretty-Printed JSON with Single-Pass Highlighter

private struct CodeFilePreviewer: View {
    let rawText: String
    let isJSON: Bool
    let lang: String
    let palette: RokBotPalette

    var body: some View {
        let displayText = isJSON ? (prettyPrintedJSON(rawText) ?? rawText) : rawText
        let highlighted = highlightWithCleanroomTokenizer(code: displayText, lang: lang, palette: palette)
        ScrollView([.vertical, .horizontal]) {
            Text(highlighted)
                .font(.system(size: 13.5, design: .monospaced))
                .lineSpacing(3.5)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
        }
        .background(palette.bgPaper)
    }
}

private final class HighlightCacheBox: NSObject {
    let source: String
    let value: AttributedString
    init(source: String, value: AttributedString) {
        self.source = source
        self.value = value
    }
}

private enum HighlightAttributedCache {
    nonisolated(unsafe) static let cache: NSCache<NSString, HighlightCacheBox> = {
        let c = NSCache<NSString, HighlightCacheBox>()
        c.countLimit = 128
        return c
    }()
}

func highlightWithCleanroomTokenizer(code: String, lang: String, palette p: RokBotPalette) -> AttributedString {
    let cacheKey: NSString? = code.count <= 24_000
        ? "\(p.isDark ? 1 : 0)|\(lang)|\(code.count):\(MarkdownBlockParser.fastHash64(code))" as NSString
        : nil
    if let cacheKey, let hit = HighlightAttributedCache.cache.object(forKey: cacheKey), hit.source == code {
        return hit.value
    }

    var result = AttributedString(code)
    result.foregroundColor = p.textSecondary

    let stringColor = p.isDark ? Color(rokHex: "#86EFAC") : Color(rokHex: "#15803D")
    let keywordColor = p.isDark ? Color(rokHex: "#93C5FD") : Color(rokHex: "#1D4ED8")
    let typeColor = p.isDark ? Color(rokHex: "#C4B5FD") : Color(rokHex: "#6D28D9")
    let attrColor = p.isDark ? Color(rokHex: "#F472B6") : Color(rokHex: "#BE185D")
    let commentColor = p.textMuted
    let numberColor = p.isDark ? Color(rokHex: "#FCD34D") : Color(rokHex: "#B45309")

    let tokens = CleanroomSyntaxTokenizer.tokenize(code: code, lang: lang)
    for token in tokens {
        guard let attrRange = Range(token.range, in: result) else { continue }
        switch token.kind {
        case .plain:
            break
        case .comment:
            result[attrRange].foregroundColor = commentColor
        case .string:
            result[attrRange].foregroundColor = stringColor
        case .keyword:
            result[attrRange].foregroundColor = keywordColor
        case .typeName:
            result[attrRange].foregroundColor = typeColor
        case .attribute:
            result[attrRange].foregroundColor = attrColor
        case .number:
            result[attrRange].foregroundColor = numberColor
        case .shellCommand:
            result[attrRange].foregroundColor = p.codeCommand
        }
    }
    if let cacheKey {
        HighlightAttributedCache.cache.setObject(HighlightCacheBox(source: code, value: result), forKey: cacheKey)
    }
    return result
}

// MARK: - Mode 5: CSV/TSV Table with Sticky Header Row & Pinned Row-Index Column

private struct CSVScrollOriginKey: PreferenceKey {
    static let defaultValue: CGPoint = .zero
    static func reduce(value: inout CGPoint, nextValue: () -> CGPoint) {
        value = nextValue()
    }
}

private struct CSVStickyTablePreviewer: View {
    private static let maxPreviewRows = 500

    let rawText: String
    let delimiter: Character
    let isTruncated: Bool
    let palette: RokBotPalette

    @State private var scrollOffset: CGPoint = .zero

    private var parsedRows: (rows: [[String]], rowCapped: Bool) {
        var effectiveText = rawText
        if isTruncated, let lastNewline = effectiveText.lastIndex(of: "\n") {
            effectiveText = String(effectiveText[..<lastNewline])
        }
        let all = parseDelimitedTable(effectiveText, delimiter: delimiter, maxRows: Self.maxPreviewRows + 1)
        if all.count > Self.maxPreviewRows {
            return (Array(all.prefix(Self.maxPreviewRows)), true)
        }
        return (all, false)
    }

    var body: some View {
        let parsed = parsedRows
        let rows = parsed.rows
        if rows.isEmpty {
            ContentUnavailableView(L10n.t("空表格", "Empty table"), systemImage: "tablecells")
        } else {
            let header = rows[0]
            let dataRows = Array(rows.dropFirst())
            let colCount = max(1, rows.map(\.count).max() ?? 1)
            let indexColWidth: CGFloat = 46

            ScrollView([.horizontal, .vertical]) {
                LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
                    Section {
                        // Data rows with pinned row-index column
                        ForEach(Array(dataRows.enumerated()), id: \.offset) { rIdx, row in
                            HStack(spacing: 0) {
                                Text("\(rIdx + 1)")
                                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                                    .monospacedDigit()
                                    .foregroundStyle(palette.textMuted)
                                    .frame(width: indexColWidth, height: 36)
                                    .background(palette.bgSurface2)
                                    .overlay(alignment: .trailing) {
                                        Rectangle().fill(palette.border).frame(width: 0.7)
                                    }
                                    .offset(x: max(0, -scrollOffset.x))
                                    .zIndex(2)

                                ForEach(0..<colCount, id: \.self) { col in
                                    let val = col < row.count ? row[col] : ""
                                    Text(val)
                                        .font(.system(size: 13))
                                        .monospacedDigit()
                                        .foregroundStyle(palette.textPrimary)
                                        .lineLimit(2)
                                        .frame(width: 140, height: 36, alignment: .leading)
                                        .padding(.horizontal, 10)
                                        .background(palette.bgCard)
                                        .overlay(alignment: .trailing) {
                                            Rectangle().fill(palette.borderSubtle).frame(width: 0.7)
                                        }
                                }
                            }
                            .overlay(alignment: .bottom) {
                                Rectangle().fill(palette.borderSubtle).frame(height: 0.7)
                            }
                        }

                        if parsed.rowCapped {
                            Text(L10n.t(
                                "表格行数较多，已仅展示前 \(Self.maxPreviewRows) 行",
                                "Large table — showing first \(Self.maxPreviewRows) rows"
                            ))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(palette.textSecondary)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                        }
                    } header: {
                        // Sticky Header Row
                        HStack(spacing: 0) {
                            Text("#")
                                .font(.system(size: 12, weight: .bold, design: .monospaced))
                                .foregroundStyle(palette.textMuted)
                                .frame(width: indexColWidth, height: 38)
                                .background(palette.tableHeaderBg)
                                .overlay(alignment: .trailing) {
                                    Rectangle().fill(palette.border).frame(width: 0.7)
                                }
                                .offset(x: max(0, -scrollOffset.x))
                                .zIndex(4)

                            ForEach(0..<colCount, id: \.self) { col in
                                let val = col < header.count ? header[col] : ""
                                Text(val)
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(palette.textPrimary)
                                    .lineLimit(1)
                                    .frame(width: 140, height: 38, alignment: .leading)
                                    .padding(.horizontal, 10)
                                    .background(palette.tableHeaderBg)
                                    .overlay(alignment: .trailing) {
                                        Rectangle().fill(palette.border).frame(width: 0.7)
                                    }
                            }
                        }
                        .overlay(alignment: .bottom) {
                            Rectangle().fill(palette.border).frame(height: 0.8)
                        }
                    }
                }
                .background(
                    GeometryReader { geo in
                        let origin = geo.frame(in: .named("csv-scroll-space")).origin
                        Color.clear.preference(key: CSVScrollOriginKey.self, value: origin)
                    }
                )
            }
            .coordinateSpace(name: "csv-scroll-space")
            .onPreferenceChange(CSVScrollOriginKey.self) { origin in
                scrollOffset = origin
            }
        }
    }
}

func parseDelimitedTable(_ raw: String, delimiter: Character, maxRows: Int = Int.max) -> [[String]] {
    guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
    var rows: [[String]] = []
    var currentRow: [String] = []
    var cell = ""
    var inQuotes = false
    let chars = Array(raw)
    var i = 0
    while i < chars.count {
        let ch = chars[i]
        if ch == "\"" {
            if inQuotes && i + 1 < chars.count && chars[i + 1] == "\"" {
                cell.append("\"")
                i += 1
            } else {
                inQuotes.toggle()
            }
        } else if ch == delimiter && !inQuotes {
            currentRow.append(cell)
            cell = ""
        } else if (ch == "\n" || ch == "\r") && !inQuotes {
            if ch == "\r" && i + 1 < chars.count && chars[i + 1] == "\n" {
                i += 1
            }
            currentRow.append(cell)
            cell = ""
            if currentRow.contains(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }) {
                rows.append(currentRow)
                if rows.count >= maxRows {
                    return rows
                }
            }
            currentRow = []
        } else {
            cell.append(ch)
        }
        i += 1
    }
    if (!cell.isEmpty || !currentRow.isEmpty) && rows.count < maxRows {
        currentRow.append(cell)
        if currentRow.contains(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }) {
            rows.append(currentRow)
        }
    }
    return rows
}

// MARK: - Mode 6: Office (.docx / .xlsx / .pptx) QuickLook + Bounded OOXML Metadata Summary

private struct OOXMLMetadataSummary: Equatable {
    let entryCount: Int
    let sheetCount: Int
    let slideCount: Int
    let hasWordDocument: Bool
}

private struct OfficeDocumentPreviewer: View {
    let kind: OfficeDocumentKind
    let filename: String
    let mimeType: String?
    let sizeBytes: Int?
    let fileURL: URL
    let palette: RokBotPalette
    let onOpenQuickLook: () -> Void

    @State private var summary: OOXMLMetadataSummary? = nil
    @State private var canQuickLookInline: Bool = false

    private var summarySubtitle: String? {
        guard let summary else { return nil }
        switch kind {
        case .excel where summary.sheetCount > 0:
            return L10n.t("\(summary.sheetCount) 个工作表", "\(summary.sheetCount) sheets")
        case .powerpoint where summary.slideCount > 0:
            return L10n.t("\(summary.slideCount) 页幻灯片", "\(summary.slideCount) slides")
        case .word where summary.hasWordDocument:
            return L10n.t("Word 文档包 · \(summary.entryCount) 个组件", "Word package · \(summary.entryCount) parts")
        default:
            return summary.entryCount > 0
                ? L10n.t("\(summary.entryCount) 个文档组件", "\(summary.entryCount) document parts")
                : nil
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Text(kind.shortBadge)
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .foregroundStyle(palette.blueAccent)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(palette.blueAccent.opacity(0.12))
                    .clipShape(Capsule())

                VStack(alignment: .leading, spacing: 1) {
                    Text(kind.displayTitle)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                    HStack(spacing: 6) {
                        if let sizeBytes, sizeBytes > 0 {
                            Text(ByteCountFormatter.string(fromByteCount: Int64(sizeBytes), countStyle: .file))
                        }
                        if let summarySubtitle {
                            if (sizeBytes ?? 0) > 0 { Text("·") }
                            Text(summarySubtitle)
                        }
                    }
                    .font(.system(size: 11.5))
                    .foregroundStyle(palette.textSecondary)
                }

                Spacer()

                Button {
                    RokBotHaptics.lightClick()
                    onOpenQuickLook()
                } label: {
                    Label(L10n.t("全屏", "Quick Look"), systemImage: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.textPrimary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(palette.bgSurface2)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .background(palette.bgCard)

            RokBotDivider()

            if canQuickLookInline {
                QuickLookEmbeddedView(url: fileURL)
                    .ignoresSafeArea(edges: .bottom)
            } else {
                BinaryFallbackPreviewer(
                    filename: filename,
                    mimeType: mimeType,
                    sizeBytes: sizeBytes,
                    fileURL: fileURL,
                    subtitleOverride: summarySubtitle ?? kind.displayTitle,
                    palette: palette,
                    onOpenQuickLook: onOpenQuickLook
                )
            }
        }
        .task(id: fileURL) {
            canQuickLookInline = QLPreviewController.canPreview(fileURL as NSURL)
            let url = fileURL
            summary = await Task.detached(priority: .utility) {
                Self.inspectOOXMLCentralDirectory(at: url)
            }.value
        }
    }

    /// Reads only the ZIP Central Directory (no decompression, bounded to 256 KiB) to summarize Office parts safely.
    private nonisolated static func inspectOOXMLCentralDirectory(at url: URL) -> OOXMLMetadataSummary? {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let sizeNum = attrs[.size] as? NSNumber else {
            return nil
        }
        let fileSize = sizeNum.int64Value
        guard fileSize >= 22, let handle = try? FileHandle(forReadingFrom: url) else {
            return nil
        }
        defer { try? handle.close() }

        let tailSize = Int(min(Int64(65_557), fileSize))
        let tailOffset = UInt64(fileSize - Int64(tailSize))
        guard (try? handle.seek(toOffset: tailOffset)) != nil,
              let tail = try? handle.read(upToCount: tailSize),
              tail.count >= 22 else {
            return nil
        }

        // Locate End-of-Central-Directory signature (0x06054b50 -> 50 4B 05 06)
        var eocdIndex: Int? = nil
        var i = tail.count - 22
        while i >= 0 {
            if tail[i] == 0x50 && tail[i + 1] == 0x4B && tail[i + 2] == 0x05 && tail[i + 3] == 0x06 {
                eocdIndex = i
                break
            }
            i -= 1
        }
        guard let eocd = eocdIndex, eocd + 22 <= tail.count else { return nil }

        func readU16(_ data: Data, _ offset: Int) -> UInt16 {
            UInt16(data[offset]) | (UInt16(data[offset + 1]) << 8)
        }
        func readU32(_ data: Data, _ offset: Int) -> UInt32 {
            UInt32(data[offset])
                | (UInt32(data[offset + 1]) << 8)
                | (UInt32(data[offset + 2]) << 16)
                | (UInt32(data[offset + 3]) << 24)
        }

        let cdSize = Int(readU32(tail, eocd + 12))
        let cdOffset = Int64(readU32(tail, eocd + 16))
        guard cdOffset >= 0, cdSize > 0, cdSize <= 256 * 1024, cdOffset + Int64(cdSize) <= fileSize else {
            return nil
        }
        guard (try? handle.seek(toOffset: UInt64(cdOffset))) != nil,
              let cdData = try? handle.read(upToCount: cdSize),
              cdData.count == cdSize else {
            return nil
        }

        var cursor = 0
        var entryCount = 0
        var sheetCount = 0
        var slideCount = 0
        var hasWordDocument = false
        let maxEntries = 1024

        while cursor + 46 <= cdData.count && entryCount < maxEntries {
            guard cdData[cursor] == 0x50 && cdData[cursor + 1] == 0x4B
                    && cdData[cursor + 2] == 0x01 && cdData[cursor + 3] == 0x02 else {
                break
            }
            let nameLen = Int(readU16(cdData, cursor + 28))
            let extraLen = Int(readU16(cdData, cursor + 30))
            let commentLen = Int(readU16(cdData, cursor + 32))
            let nameStart = cursor + 46
            let nameEnd = nameStart + nameLen
            guard nameEnd <= cdData.count else { break }
            if let name = String(data: cdData[nameStart..<nameEnd], encoding: .utf8) {
                let lower = name.lowercased()
                if lower == "word/document.xml" {
                    hasWordDocument = true
                } else if lower.hasPrefix("xl/worksheets/sheet") && lower.hasSuffix(".xml") {
                    sheetCount += 1
                } else if lower.hasPrefix("ppt/slides/slide") && lower.hasSuffix(".xml") {
                    slideCount += 1
                }
            }
            entryCount += 1
            cursor = nameEnd + extraLen + commentLen
        }

        guard entryCount > 0 else { return nil }
        return OOXMLMetadataSummary(
            entryCount: entryCount,
            sheetCount: sheetCount,
            slideCount: slideCount,
            hasWordDocument: hasWordDocument
        )
    }
}

private struct QuickLookEmbeddedView: UIViewControllerRepresentable {
    let url: URL

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    func makeUIViewController(context: Context) -> QLPreviewController {
        let ql = QLPreviewController()
        ql.dataSource = context.coordinator
        return ql
    }

    func updateUIViewController(_ uiViewController: QLPreviewController, context: Context) {
        if context.coordinator.url != url {
            context.coordinator.url = url
            uiViewController.reloadData()
        }
    }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
            url as NSURL
        }
    }
}

// MARK: - Mode 7: Clean Fallback Binary Card + QuickLook & Share

private struct BinaryFallbackPreviewer: View {
    let filename: String
    let mimeType: String?
    let sizeBytes: Int?
    let fileURL: URL
    var subtitleOverride: String? = nil
    let palette: RokBotPalette
    let onOpenQuickLook: () -> Void

    private var typeLabel: String {
        let ext = (filename as NSString).pathExtension.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        return ext.isEmpty ? "FILE" : ext
    }

    var body: some View {
        VStack(spacing: 18) {
            Spacer()
            VStack(spacing: 14) {
                FileKindIcon(filename: filename, mimeType: mimeType, size: 64)

                Text(filename)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(palette.textPrimary)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 16)

                HStack(spacing: 6) {
                    Text(subtitleOverride ?? typeLabel)
                    if let sz = sizeBytes, sz > 0 {
                        Text("·")
                        Text(ByteCountFormatter.string(fromByteCount: Int64(sz), countStyle: .file))
                    }
                }
                .font(.system(size: 13))
                .foregroundStyle(palette.textSecondary)

                HStack(spacing: 12) {
                    Button {
                        RokBotHaptics.lightClick()
                        onOpenQuickLook()
                    } label: {
                        Label(L10n.t("Quick Look 预览", "Quick Look"), systemImage: "eye")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(palette.textPrimary)
                            .padding(.horizontal, 18)
                            .frame(height: 40)
                            .background(palette.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(RokBotTactileButtonStyle())

                    ShareLink(item: fileURL) {
                        Label(L10n.t("分享 / 打开", "Share / Open"), systemImage: "square.and.arrow.up")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(palette.accentText)
                            .padding(.horizontal, 18)
                            .frame(height: 40)
                            .background(palette.accent)
                            .clipShape(Capsule())
                    }
                }
                .padding(.top, 4)
            }
            .padding(24)
            .frame(maxWidth: 340)
            .background(palette.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(palette.border, lineWidth: 0.75))
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(.horizontal, 20)
    }
}

// MARK: - Inline CanvasPreviewCard & Modal CanvasInteractiveSheet

private func looksLikeCompiledHTML(_ raw: String) -> Bool {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return trimmed.hasPrefix("<!doctype") || trimmed.hasPrefix("<html")
}

extension Notification.Name {
    static let rokbotOpenCanvasLink = Notification.Name("rokbot.openCanvasLink")
    static let rokbotSuggestionSettingsDidUpdate = Notification.Name("rokbot.suggestionSettingsDidUpdate")
}

struct CanvasPreviewCard: View {
    let ref: CanvasLinkExtractor.CanvasRef
    let http: RokBotHTTPClient
    let palette: RokBotPalette

    @Environment(\.colorScheme) private var scheme
    @State private var html: String? = nil
    @State private var title: String = "Canvas"
    @State private var isLoading = true
    @State private var allowWebView = false
    @State private var showModal = false

    var body: some View {
        Button {
            RokBotHaptics.lightClick()
            showModal = true
        } label: {
            VStack(spacing: 0) {
                ZStack(alignment: .bottom) {
                    if allowWebView, let html, !html.isEmpty {
                        DoubleSandboxedHTMLWebView(
                            rawHTML: html,
                            isDark: scheme == .dark,
                            interactive: false,
                            scaleToFitPreview: true
                        )
                        .frame(height: 164)
                        .allowsHitTesting(false)
                    } else if isLoading {
                        Rectangle()
                            .fill(palette.bgSurface2)
                            .frame(height: 164)
                            .overlay(ProgressView().scaleEffect(0.8))
                    } else {
                        Rectangle()
                            .fill(palette.bgSurface2)
                            .frame(height: 164)
                            .overlay(
                                Image(systemName: "rectangle.3.group.fill")
                                    .font(.system(size: 28, weight: .light))
                                    .foregroundStyle(palette.textMuted)
                            )
                    }

                    LinearGradient(
                        colors: [palette.bgCard.opacity(0.0), palette.bgCard.opacity(0.92), palette.bgCard],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: 44)
                    .allowsHitTesting(false)
                }

                PagePreviewFooter(
                    title: title,
                    subtitle: L10n.t("交互画布 · 点按打开", "Interactive Canvas · Tap to open"),
                    palette: palette
                )
            }
            .frame(maxWidth: 320)
            .background(palette.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(palette.border, lineWidth: 0.75))
        }
        .buttonStyle(RokBotRowPressStyle())
        .task(id: ref.id) {
            await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 180_000_000)
            guard !Task.isCancelled else { return }
            await loadCanvas()
            if !Task.isCancelled {
                allowWebView = true
            }
        }
        .sheet(isPresented: $showModal) {
            CanvasInteractiveSheet(
                title: title,
                initialHTML: html,
                ref: ref,
                http: http
            )
        }
    }

    private func loadCanvas() async {
        title = ref.title
        if let inline = ref.inlineHTML, !inline.isEmpty {
            html = inline
            isLoading = false
            return
        }
        isLoading = true
        defer { isLoading = false }
        let theme = scheme == .dark ? "dark" : "light"
        if let cid = ref.canvasId {
            if let detail = try? await http.getCanvas(id: cid), !detail.title.isEmpty {
                title = detail.title
            }
            if let fetched = try? await http.fetchCanvasFrameHTML(canvasId: cid, theme: theme), !fetched.isEmpty {
                html = fetched
                return
            }
            if let detail = try? await http.getCanvas(id: cid), looksLikeCompiledHTML(detail.html) {
                if !detail.title.isEmpty { title = detail.title }
                html = detail.html
            }
        } else if let tok = ref.publicToken {
            if let fetched = try? await http.fetchPublicCanvasHTML(token: tok, theme: theme) {
                html = fetched
            }
        }
    }
}

struct PagePreviewFooter: View {
    let title: String
    let subtitle: String
    let palette: RokBotPalette

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "sparkles.rectangle.stack")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(palette.blueAccent)
                .frame(width: 32, height: 32)
                .background(palette.blueAccent.opacity(0.12))
                .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))

            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(palette.textPrimary)
                    .lineLimit(1)
                Text(subtitle)
                    .font(.system(size: 11.5))
                    .foregroundStyle(palette.textSecondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            Image(systemName: "arrow.up.left.and.arrow.down.right")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(palette.textMuted)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(palette.bgCard)
    }
}

struct CanvasInteractiveSheet: View {
    let title: String
    let initialHTML: String?
    let ref: CanvasLinkExtractor.CanvasRef
    let http: RokBotHTTPClient

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.openURL) private var openURL

    @State private var html: String?
    @State private var reloadNonce = 0
    @State private var isLoading = false
    @State private var loadError: String?
    @State private var canvasMeta: CanvasItem?
    @State private var isUpdatingVisibility = false
    @State private var statusBanner: String?

    init(title: String, initialHTML: String?, ref: CanvasLinkExtractor.CanvasRef, http: RokBotHTTPClient) {
        self.title = title
        self.initialHTML = initialHTML
        self.ref = ref
        self.http = http
        _html = State(initialValue: initialHTML)
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            VStack(spacing: 0) {
                if let statusBanner {
                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(p.success)
                        Text(statusBanner)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(p.bgSurface2)
                }

                Group {
                    if let html, !html.isEmpty {
                        DoubleSandboxedHTMLWebView(
                            rawHTML: html,
                            isDark: scheme == .dark,
                            interactive: true,
                            scaleToFitPreview: false
                        )
                        .id(reloadNonce)
                    } else if isLoading {
                        VStack(spacing: 12) {
                            ProgressView()
                            Text(L10n.t("正在加载画布…", "Loading Canvas…"))
                                .font(.subheadline)
                                .foregroundStyle(p.textSecondary)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        VStack(spacing: 14) {
                            Image(systemName: "exclamationmark.triangle")
                                .font(.system(size: 30, weight: .light))
                                .foregroundStyle(p.danger)
                            Text(loadError ?? L10n.t("无法加载画布内容", "Unable to load canvas"))
                                .font(.subheadline)
                                .foregroundStyle(p.textSecondary)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 28)
                            Button {
                                RokBotHaptics.tick()
                                Task { await loadCanvas(forceReload: true) }
                            } label: {
                                Label(L10n.t("重试", "Retry"), systemImage: "arrow.clockwise")
                                    .font(.system(size: 14, weight: .semibold))
                            }
                            .buttonStyle(.borderedProminent)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(canvasMeta?.title.isEmpty == false ? (canvasMeta?.title ?? title) : title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if ref.canvasId != nil || canvasMeta != nil || ref.publicToken != nil {
                        Menu {
                            if let cid = ref.canvasId ?? canvasMeta?.id {
                                let isPublic = (canvasMeta?.visibility ?? "private") == "public"
                                Button {
                                    Task {
                                        await toggleVisibility(canvasId: cid, next: isPublic ? "private" : "public")
                                    }
                                } label: {
                                    Label(
                                        isPublic
                                            ? L10n.t("设为私密 (Private)", "Make Private")
                                            : L10n.t("公开分享 (Public)", "Make Public"),
                                        systemImage: isPublic ? "lock" : "globe"
                                    )
                                }
                                .disabled(isUpdatingVisibility)
                            }

                            if (canvasMeta?.visibility ?? "private") == "public" || ref.publicToken != nil {
                                Button {
                                    Task { await copyPublicLink() }
                                } label: {
                                    Label(L10n.t("复制公开链接", "Copy Public Link"), systemImage: "link")
                                }
                            }

                            Button {
                                Task { await openCanvasInSafari() }
                            } label: {
                                Label(L10n.t("在 Safari 中打开", "Open in Safari"), systemImage: "safari")
                            }
                        } label: {
                            Image(systemName: "square.and.arrow.up")
                        }
                        .accessibilityLabel(L10n.t("分享与可见性", "Share & visibility"))
                    }

                    Button {
                        RokBotHaptics.tick()
                        Task { await loadCanvas(forceReload: true) }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .disabled(isLoading)
                }
            }
            .task {
                await loadCanvas(forceReload: html == nil || html?.isEmpty == true)
            }
        }
    }

    private func loadCanvas(forceReload: Bool) async {
        isLoading = true
        loadError = nil
        defer { isLoading = false }
        let theme = scheme == .dark ? "dark" : "light"

        if let cid = ref.canvasId {
            if let meta = try? await http.getCanvas(id: cid) {
                canvasMeta = meta
            }
            if forceReload || (html == nil || html?.isEmpty == true) {
                if let fetched = try? await http.fetchCanvasFrameHTML(canvasId: cid, theme: theme), !fetched.isEmpty {
                    html = fetched
                    reloadNonce += 1
                    return
                }
                if let metaHtml = canvasMeta?.html, looksLikeCompiledHTML(metaHtml) {
                    html = metaHtml
                    reloadNonce += 1
                    return
                }
                if let detail = try? await http.getCanvas(id: cid) {
                    canvasMeta = detail
                    if looksLikeCompiledHTML(detail.html) {
                        html = detail.html
                        reloadNonce += 1
                        return
                    }
                }
                if html == nil || html?.isEmpty == true {
                    loadError = L10n.t("画布加载失败，请检查网络连接", "Failed to load canvas content")
                }
            }
        } else if let tok = ref.publicToken {
            if forceReload || (html == nil || html?.isEmpty == true) {
                if let fetched = try? await http.fetchPublicCanvasHTML(token: tok, theme: theme), !fetched.isEmpty {
                    html = fetched
                    reloadNonce += 1
                } else if html == nil || html?.isEmpty == true {
                    loadError = L10n.t("公开画布不可用或已撤销", "Public canvas unavailable")
                }
            }
        } else if html == nil || html?.isEmpty == true {
            loadError = L10n.t("缺少画布标识", "Missing canvas reference")
        }
    }

    private func toggleVisibility(canvasId: String, next: String) async {
        guard !isUpdatingVisibility else { return }
        isUpdatingVisibility = true
        defer { isUpdatingVisibility = false }
        do {
            let updated = try await http.setCanvasVisibility(id: canvasId, visibility: next)
            canvasMeta = updated
            RokBotHaptics.confirm()
            statusBanner = next == "public"
                ? L10n.t("已设为公开分享", "Canvas is now public")
                : L10n.t("已设为仅自己可见", "Canvas is now private")
        } catch {
            RokBotHaptics.reject()
            statusBanner = error.localizedDescription
        }
    }

    private func resolveCanvasExternalURL() async -> URL? {
        let base = await http.currentBaseURL()
        let rawPath: String? = {
            if let pub = canvasMeta?.publicUrl, !pub.isEmpty { return pub }
            if let tok = ref.publicToken, !tok.isEmpty { return "/canvas/\(tok)" }
            if let app = canvasMeta?.appUrl, !app.isEmpty { return app }
            if let cid = ref.canvasId ?? canvasMeta?.id { return "/canvas/app/\(cid)" }
            return nil
        }()
        guard let rawPath else { return nil }
        if let direct = URL(string: rawPath), direct.scheme != nil {
            return direct
        }
        guard let base else { return nil }
        let normalized = rawPath.hasPrefix("/") ? rawPath : "/\(rawPath)"
        return URL(string: normalized, relativeTo: base)?.absoluteURL
    }

    private func copyPublicLink() async {
        guard let url = await resolveCanvasExternalURL() else { return }
        UIPasteboard.general.string = url.absoluteString
        RokBotHaptics.confirm()
        statusBanner = L10n.t("已复制公开链接", "Public link copied")
    }

    private func openCanvasInSafari() async {
        guard let url = await resolveCanvasExternalURL() else { return }
        RokBotHaptics.tick()
        openURL(url)
    }
}
