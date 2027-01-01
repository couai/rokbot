import Foundation

public enum DoubleSandboxedPreviewPolicy {
    public static func isAllowedPreviewOrigin(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme?.lowercased() == "https"
            && url.host?.lowercased() == "rokbot-preview.local"
            && url.port == nil
            && url.user == nil
            && url.password == nil
    }

    private static func isAllowedInternalFrameURL(_ url: URL?) -> Bool {
        guard let url else { return true }
        let urlStr = url.absoluteString
        if urlStr.isEmpty
            || urlStr == "about:srcdoc"
            || urlStr.hasPrefix("about:srcdoc#")
            || urlStr == "about:blank"
            || urlStr.hasPrefix("about:blank#")
        {
            return true
        }
        guard url.scheme?.lowercased() == "about",
              url.host == nil,
              url.port == nil,
              url.user == nil,
              url.password == nil,
              url.query == nil else {
            return false
        }
        let path = url.path.lowercased()
        if path == "srcdoc" || path == "blank" {
            return true
        }
        let spec = ((url as NSURL).resourceSpecifier ?? "").lowercased()
        if spec == "srcdoc"
            || spec.hasPrefix("srcdoc#")
            || spec == "blank"
            || spec.hasPrefix("blank#")
        {
            return true
        }
        let lowerStr = urlStr.lowercased()
        if !lowerStr.contains("?"),
           (lowerStr.hasPrefix("about:srcdoc%23") || lowerStr.hasPrefix("about:blank%23"))
        {
            return true
        }
        return false
    }

    public static func shouldAllowNavigation(
        url: URL?,
        isMainFrame: Bool?,
        allowInitialLoad: Bool
    ) -> Bool {
        let isInternalFrameURL = isAllowedInternalFrameURL(url)
        if isMainFrame == false {
            return isInternalFrameURL
        }
        if allowInitialLoad && (isInternalFrameURL || isAllowedPreviewOrigin(url)) {
            return true
        }
        return false
    }
}

public enum DoubleSandboxedHTMLBuilder {
    public static let strictCSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'"

    public static let webRTCWipeScript = """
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

    public static func buildOuterDocument(innerHTML: String, isDark: Bool, previewScale: Bool = false) -> String {
        let bg = isDark ? "#141414" : "#FCFCFC"
        let fg = isDark ? "#F5F5F7" : "#141414"
        let sanitizedInner = sanitizeInnerHTML(innerHTML)
        let hasShell = containsDocumentShellTag(sanitizedInner)
        let innerBody: String
        if hasShell {
            let cspMeta = "<meta http-equiv=\"Content-Security-Policy\" content=\"\(strictCSP)\">"
            let injection = findCSPInjectionPoint(in: sanitizedInner)
            let payload = injection.needsHeadWrapper
                ? "<head>\(cspMeta)\(webRTCWipeScript)</head>"
                : "\(cspMeta)\(webRTCWipeScript)"
            var patched = sanitizedInner
            patched.insert(contentsOf: payload, at: injection.index)
            innerBody = patched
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
            <body>\(sanitizedInner)</body>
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

    private static let rawTextElementTagNames: Set<String> = [
        "script", "style", "textarea", "title", "noscript", "xmp", "noembed", "noframes",
    ]
    private static let httpEquivAttrRegex = try? NSRegularExpression(
        pattern: #"(?i)(?:^|[\s/"'])http-equiv\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))"#
    )

    /// Strips `<base ...>` tags and existing `<meta ... http-equiv="Content-Security-Policy" ...>` tags
    /// outside HTML comments and rawtext/RCDATA elements before injecting the strict sandbox CSP.
    public static func sanitizeInnerHTML(_ rawHTML: String) -> String {
        var out = ""
        out.reserveCapacity(rawHTML.count)
        var idx = rawHTML.startIndex
        while idx < rawHTML.endIndex {
            guard let lt = rawHTML[idx...].firstIndex(of: "<") else {
                out.append(contentsOf: rawHTML[idx...])
                break
            }
            if lt > idx {
                out.append(contentsOf: rawHTML[idx..<lt])
            }
            if rawHTML[lt...].hasPrefix("<!--") {
                let commentEnd = findCommentEnd(in: rawHTML, from: lt)
                out.append(contentsOf: rawHTML[lt..<commentEnd])
                idx = commentEnd
                continue
            }
            if let tagName = matchedTagName(in: rawHTML, at: lt) {
                if rawTextElementTagNames.contains(tagName) {
                    let tagEnd = findTagEnd(in: rawHTML, from: lt)
                    let elementEnd = findRawTextElementEnd(in: rawHTML, tagName: tagName, from: tagEnd)
                    out.append(contentsOf: rawHTML[lt..<elementEnd])
                    idx = elementEnd
                    continue
                }
                if tagName == "base" || tagName == "meta" {
                    let tagEnd = findTagEnd(in: rawHTML, from: lt)
                    if tagName == "base" {
                        idx = tagEnd
                        continue
                    }
                    let tagText = String(rawHTML[lt..<tagEnd])
                    if isCSPMetaTag(tagText) {
                        idx = tagEnd
                        continue
                    }
                    out.append(tagText)
                    idx = tagEnd
                    continue
                }
            }
            out.append("<")
            idx = rawHTML.index(after: lt)
        }
        return out
    }

    private static func findCommentEnd(in html: String, from lt: String.Index) -> String.Index {
        guard let afterOpen = html.index(lt, offsetBy: 4, limitedBy: html.endIndex) else {
            return html.endIndex
        }
        // HTML5 abrupt-closing comments: `<!-->` and `<!--->`.
        if html[afterOpen...].hasPrefix(">") {
            return html.index(after: afterOpen)
        }
        if html[afterOpen...].hasPrefix("->") {
            return html.index(afterOpen, offsetBy: 2)
        }
        let normalClose = html[afterOpen...].range(of: "-->")
        let bangClose = html[afterOpen...].range(of: "--!>")
        switch (normalClose, bangClose) {
        case let (.some(a), .some(b)):
            return a.lowerBound <= b.lowerBound ? a.upperBound : b.upperBound
        case let (.some(a), .none):
            return a.upperBound
        case let (.none, .some(b)):
            return b.upperBound
        case (.none, .none):
            return html.endIndex
        }
    }

    private static func findRawTextElementEnd(
        in html: String,
        tagName: String,
        from contentStart: String.Index
    ) -> String.Index {
        let needle = "</\(tagName)"
        var cursor = contentStart
        while cursor < html.endIndex,
              let closeRange = html.range(of: needle, options: [.caseInsensitive], range: cursor..<html.endIndex) {
            if closeRange.upperBound < html.endIndex {
                let nextChar = html[closeRange.upperBound]
                if nextChar == ">" || nextChar == "/" || nextChar.isWhitespace {
                    return findTagEnd(in: html, from: closeRange.lowerBound)
                }
                cursor = closeRange.upperBound
            } else {
                return html.endIndex
            }
        }
        return html.endIndex
    }

    private static func containsDocumentShellTag(_ html: String) -> Bool {
        var idx = html.startIndex
        while idx < html.endIndex {
            guard let lt = html[idx...].firstIndex(of: "<") else { break }
            if html[lt...].hasPrefix("<!--") {
                idx = findCommentEnd(in: html, from: lt)
                continue
            }
            if let tagName = matchedTagName(in: html, at: lt) {
                let tagEnd = findTagEnd(in: html, from: lt)
                if rawTextElementTagNames.contains(tagName) {
                    idx = findRawTextElementEnd(in: html, tagName: tagName, from: tagEnd)
                    continue
                }
                if tagName == "!doctype" || tagName == "html" {
                    return true
                }
                idx = tagEnd
                continue
            }
            idx = html.index(after: lt)
        }
        return false
    }

    private static func findCSPInjectionPoint(in html: String) -> (index: String.Index, needsHeadWrapper: Bool) {
        var idx = html.startIndex
        while idx < html.endIndex && html[idx] == "\u{FEFF}" {
            idx = html.index(after: idx)
        }
        let defaultStart = idx
        var doctypeEnd: String.Index?
        var htmlEnd: String.Index?

        while idx < html.endIndex {
            guard let lt = html[idx...].firstIndex(of: "<") else { break }
            if !html[idx..<lt].allSatisfy(\.isWhitespace) {
                return (htmlEnd ?? doctypeEnd ?? defaultStart, true)
            }
            if html[lt...].hasPrefix("<!--") {
                idx = findCommentEnd(in: html, from: lt)
                continue
            }
            guard let tagName = matchedTagName(in: html, at: lt) else {
                return (htmlEnd ?? doctypeEnd ?? defaultStart, true)
            }
            let tagEnd = findTagEnd(in: html, from: lt)
            switch tagName {
            case "!doctype":
                if doctypeEnd == nil { doctypeEnd = tagEnd }
            case "html":
                if htmlEnd == nil { htmlEnd = tagEnd }
            case "head":
                return (tagEnd, false)
            default:
                // Stop before any non-head/non-html/non-comment body-opening token (`<template>`, `<noscript>`, `<div>`, etc.).
                return (htmlEnd ?? doctypeEnd ?? defaultStart, true)
            }
            idx = tagEnd
        }
        return (htmlEnd ?? doctypeEnd ?? defaultStart, true)
    }

    private static func matchedTagName(in html: String, at lt: String.Index) -> String? {
        var cursor = html.index(after: lt)
        guard cursor < html.endIndex else { return nil }
        var name = ""
        while cursor < html.endIndex {
            let ch = html[cursor]
            if ch.isWhitespace || ch == "/" || ch == ">" {
                break
            }
            name.append(ch)
            if name.count > 16 { return nil }
            cursor = html.index(after: cursor)
        }
        return name.isEmpty ? nil : name.lowercased()
    }

    private static func findTagEnd(in html: String, from lt: String.Index) -> String.Index {
        var cursor = html.index(after: lt)
        var activeQuote: Character?
        while cursor < html.endIndex {
            let ch = html[cursor]
            if let q = activeQuote {
                if ch == q {
                    activeQuote = nil
                }
            } else if ch == "\"" || ch == "'" {
                activeQuote = ch
            } else if ch == ">" {
                return html.index(after: cursor)
            }
            cursor = html.index(after: cursor)
        }
        return html.endIndex
    }

    private static func isCSPMetaTag(_ tagText: String) -> Bool {
        guard let regex = httpEquivAttrRegex else { return false }
        let nsRange = NSRange(tagText.startIndex..<tagText.endIndex, in: tagText)
        let matches = regex.matches(in: tagText, range: nsRange)
        for match in matches {
            for group in 1...3 {
                let r = match.range(at: group)
                if r.location != NSNotFound, let swiftRange = Range(r, in: tagText) {
                    let rawVal = String(tagText[swiftRange])
                    let val = decodeHTMLEntities(rawVal)
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                        .lowercased()
                    if val == "content-security-policy" || val == "content-security-policy-report-only" {
                        return true
                    }
                }
            }
        }
        return false
    }

    private static let namedHTMLEntities: [String: String] = [
        "amp": "&",
        "quot": "\"",
        "apos": "'",
        "lt": "<",
        "gt": ">",
        "hyphen": "-",
        "dash": "-",
        "colon": ":",
        "tab": "\t",
        "newline": "\n",
        "nbsp": " ",
    ]

    private static func decodeHTMLEntities(_ raw: String) -> String {
        guard raw.contains("&") else { return raw }
        var out = ""
        out.reserveCapacity(raw.count)
        var i = raw.startIndex
        while i < raw.endIndex {
            let ch = raw[i]
            guard ch == "&" else {
                out.append(ch)
                i = raw.index(after: i)
                continue
            }
            let afterAmp = raw.index(after: i)
            guard afterAmp < raw.endIndex else {
                out.append(ch)
                break
            }
            if raw[afterAmp] == "#" {
                let afterHash = raw.index(after: afterAmp)
                if afterHash < raw.endIndex && (raw[afterHash] == "x" || raw[afterHash] == "X") {
                    var cursor = raw.index(after: afterHash)
                    let hexStart = cursor
                    while cursor < raw.endIndex, raw[cursor].isHexDigit {
                        cursor = raw.index(after: cursor)
                    }
                    if cursor > hexStart,
                       let code = UInt32(raw[hexStart..<cursor], radix: 16),
                       code > 0,
                       let scalar = UnicodeScalar(code) {
                        out.append(Character(scalar))
                        i = (cursor < raw.endIndex && raw[cursor] == ";") ? raw.index(after: cursor) : cursor
                        continue
                    }
                } else {
                    var cursor = afterHash
                    let decStart = cursor
                    while cursor < raw.endIndex, raw[cursor].isNumber {
                        cursor = raw.index(after: cursor)
                    }
                    if cursor > decStart,
                       let code = UInt32(raw[decStart..<cursor], radix: 10),
                       code > 0,
                       let scalar = UnicodeScalar(code) {
                        out.append(Character(scalar))
                        i = (cursor < raw.endIndex && raw[cursor] == ";") ? raw.index(after: cursor) : cursor
                        continue
                    }
                }
            } else {
                var cursor = afterAmp
                while cursor < raw.endIndex, raw[cursor].isLetter || raw[cursor].isNumber, raw.distance(from: afterAmp, to: cursor) < 12 {
                    cursor = raw.index(after: cursor)
                }
                if cursor < raw.endIndex, raw[cursor] == ";" {
                    let name = String(raw[afterAmp..<cursor]).lowercased()
                    if let decoded = namedHTMLEntities[name] {
                        out.append(decoded)
                        i = raw.index(after: cursor)
                        continue
                    }
                }
            }
            out.append(ch)
            i = afterAmp
        }
        return out
    }

    public static func escapeHTMLAttribute(_ raw: String) -> String {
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
