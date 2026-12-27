import Foundation

/// Extracts raster-first, non-SVG favicon candidates from HTML `<link>` tags in any attribute order,
/// followed by `/favicon.ico` and `/apple-touch-icon.png` origin fallbacks.
public enum LinkFaviconExtractor: Sendable {
    public static func extractCandidates(html: String, baseUrl: URL) -> [URL] {
        var rasterIcons: [URL] = []
        var otherIcons: [URL] = []

        if !html.isEmpty,
           let linkRegex = try? NSRegularExpression(pattern: #"<link\b[^>]*>"#, options: [.caseInsensitive]) {
            let nsHtml = html as NSString
            let matches = linkRegex.matches(in: html, range: NSRange(location: 0, length: nsHtml.length))
            for match in matches {
                let tag = nsHtml.substring(with: match.range)
                guard let relRaw = extractAttr("rel", from: tag)?.lowercased(), !relRaw.isEmpty else { continue }
                let relTokens = relRaw.split(whereSeparator: { $0.isWhitespace }).map(String.init)
                guard relTokens.contains("icon")
                    || relTokens.contains("apple-touch-icon")
                    || relTokens.contains("apple-touch-icon-precomposed") else {
                    continue
                }
                guard let hrefRaw = extractAttr("href", from: tag) else { continue }
                let href = decodeBasicEntities(hrefRaw).trimmingCharacters(in: .whitespacesAndNewlines)
                let lowerHref = href.lowercased()
                guard !href.isEmpty,
                      !lowerHref.hasPrefix("data:"),
                      !lowerHref.hasPrefix("javascript:") else { continue }

                let typeAttr = (extractAttr("type", from: tag) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard let resolved = URL(string: href, relativeTo: baseUrl)?.absoluteURL,
                      let scheme = resolved.scheme?.lowercased(),
                      scheme == "http" || scheme == "https" else { continue }

                let pathLower = resolved.path.lowercased()
                if typeAttr.contains("svg") || pathLower.hasSuffix(".svg") {
                    continue
                }

                let isRaster = relTokens.contains("apple-touch-icon")
                    || relTokens.contains("apple-touch-icon-precomposed")
                    || typeAttr.hasPrefix("image/png")
                    || typeAttr.hasPrefix("image/webp")
                    || typeAttr.hasPrefix("image/jpeg")
                    || typeAttr.hasPrefix("image/jpg")
                    || typeAttr.hasPrefix("image/gif")
                    || pathLower.hasSuffix(".png")
                    || pathLower.hasSuffix(".webp")
                    || pathLower.hasSuffix(".jpg")
                    || pathLower.hasSuffix(".jpeg")
                    || pathLower.hasSuffix(".gif")

                if isRaster {
                    rasterIcons.append(resolved)
                } else {
                    otherIcons.append(resolved)
                }
            }
        }

        var fallbacks: [URL] = []
        if let scheme = baseUrl.scheme?.lowercased(),
           scheme == "http" || scheme == "https",
           let host = baseUrl.host, !host.isEmpty {
            let portPart = baseUrl.port.map { ":\($0)" } ?? ""
            let origin = "\(scheme)://\(host)\(portPart)"
            if let ico = URL(string: "\(origin)/favicon.ico") {
                fallbacks.append(ico)
            }
            if let touch = URL(string: "\(origin)/apple-touch-icon.png") {
                fallbacks.append(touch)
            }
        }

        var seen = Set<String>()
        var result: [URL] = []
        for candidate in rasterIcons + otherIcons + fallbacks {
            let key = candidate.absoluteString
            if seen.insert(key).inserted {
                result.append(candidate)
            }
        }
        return result
    }

    private static func extractAttr(_ name: String, from tag: String) -> String? {
        let escaped = NSRegularExpression.escapedPattern(for: name)
        let pattern = #"\b\#(escaped)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
              let m = re.firstMatch(in: tag, range: NSRange(location: 0, length: (tag as NSString).length)) else {
            return nil
        }
        let ns = tag as NSString
        for group in 1...3 {
            let r = m.range(at: group)
            if r.location != NSNotFound && r.length > 0 {
                return ns.substring(with: r)
            }
        }
        return nil
    }

    private static func decodeBasicEntities(_ raw: String) -> String {
        raw
            .replacingOccurrences(of: "&amp;", with: "&")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&#39;", with: "'")
            .replacingOccurrences(of: "&apos;", with: "'")
    }
}
