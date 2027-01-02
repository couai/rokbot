import RokBotCore
import SwiftUI
import UIKit

// MARK: - Inline Bot Mention Link Helper (shared across MarkdownRenderer & User Bubbles)

enum InlineBotMentionHelper {
    static let scheme = "rokbot-mention"

    static func resolveMentionedBots(in text: String, knownBots: [AgentSummary]) -> [AgentSummary] {
        guard !knownBots.isEmpty, text.contains("@") else { return [] }
        let sorted = knownBots.sorted { $0.name.count > $1.name.count }
        var matched: [AgentSummary] = []
        var seen = Set<String>()
        for bot in sorted where !bot.name.isEmpty {
            let needle = "@\(bot.name)"
            var searchStart = text.startIndex
            while searchStart < text.endIndex,
                  let range = text.range(of: needle, options: [.caseInsensitive], range: searchStart..<text.endIndex) {
                if BotMentionBoundaryHelper.hasValidPrefixBoundary(in: text, before: range.lowerBound)
                    && BotMentionBoundaryHelper.hasValidSuffixBoundary(in: text, after: range.upperBound) {
                    if seen.insert(bot.id).inserted {
                        matched.append(bot)
                    }
                    break
                }
                searchStart = range.upperBound
            }
        }
        return matched
    }

    static func applyBotMentions(
        to base: AttributedString,
        knownBots: [AgentSummary],
        isDark: Bool,
        fontSize: CGFloat = 15,
        botsAlreadySorted: Bool = false
    ) -> AttributedString {
        let plain = String(base.characters)
        guard plain.contains("@") else { return base }

        var result = base
        let sorted = botsAlreadySorted ? knownBots : knownBots.sorted { $0.name.count > $1.name.count }
        var occupiedRanges: [Range<String.Index>] = []

        // Match @everyone / @all cleanly WITHOUT linking to sorted.first!
        for alias in ["@everyone", "@all"] {
            var searchStart = plain.startIndex
            while searchStart < plain.endIndex,
                  let range = plain.range(of: alias, options: [.caseInsensitive], range: searchStart..<plain.endIndex) {
                let validBoundary = BotMentionBoundaryHelper.hasValidPrefixBoundary(in: plain, before: range.lowerBound)
                    && BotMentionBoundaryHelper.hasValidSuffixBoundary(in: plain, after: range.upperBound)
                let isOccupied = occupiedRanges.contains { $0.overlaps(range) }
                if validBoundary && !isOccupied,
                   let lower = AttributedString.Index(range.lowerBound, within: result),
                   let upper = AttributedString.Index(range.upperBound, within: result),
                   lower < upper {
                    occupiedRanges.append(range)
                    result[lower..<upper].font = .system(size: fontSize, weight: .semibold)
                    result[lower..<upper].foregroundColor = isDark ? Color(rokHex: "#93C5FD") : Color(rokHex: "#006CEB")
                    result[lower..<upper].backgroundColor = (isDark ? Color(rokHex: "#2A92FE") : Color(rokHex: "#1084FE")).opacity(0.14)
                }
                searchStart = range.upperBound
            }
        }

        for bot in sorted where !bot.name.isEmpty {
            let token = "@\(bot.name)"
            var searchStart = plain.startIndex
            while searchStart < plain.endIndex,
                  let range = plain.range(of: token, options: [.caseInsensitive], range: searchStart..<plain.endIndex) {
                let validBoundary = BotMentionBoundaryHelper.hasValidPrefixBoundary(in: plain, before: range.lowerBound)
                    && BotMentionBoundaryHelper.hasValidSuffixBoundary(in: plain, after: range.upperBound)
                let isOccupied = occupiedRanges.contains { $0.overlaps(range) }
                if validBoundary && !isOccupied,
                   let lower = AttributedString.Index(range.lowerBound, within: result),
                   let upper = AttributedString.Index(range.upperBound, within: result),
                   lower < upper {
                    occupiedRanges.append(range)
                    let hue = BotHueTokens.forAgent(bot, isDark: isDark)
                    result[lower..<upper].font = .system(size: fontSize, weight: .semibold)
                    result[lower..<upper].foregroundColor = hue.strong
                    result[lower..<upper].backgroundColor = hue.pale
                    if let encoded = bot.id.addingPercentEncoding(withAllowedCharacters: .urlHostAllowed),
                       let url = URL(string: "\(scheme)://\(encoded)") {
                        result[lower..<upper].link = url
                    }
                }
                searchStart = range.upperBound
            }
        }

        return result
    }
}

@MainActor
enum MarkdownInlineAttributedBuilder {
    private final class AttributedBox: NSObject {
        let source: String
        let value: AttributedString
        init(source: String, value: AttributedString) {
            self.source = source
            self.value = value
        }
    }

    nonisolated(unsafe) private static let cache: NSCache<NSString, AttributedBox> = {
        let c = NSCache<NSString, AttributedBox>()
        c.countLimit = 2000
        return c
    }()

    nonisolated static func prewarm(texts: [String], isDark: Bool, fontSize: CGFloat, isChinese: Bool, maxItems: Int = 40) {
        guard !texts.isEmpty else { return }
        let p = RokBotPalette.forScheme(isDark ? .dark : .light)
        for raw in texts.prefix(maxItems) {
            guard !raw.isEmpty, raw.count <= 12_000 else { continue }
            let segments = MarkdownBlockParser.segmentBlocks(from: raw, cacheable: true)
            for seg in segments {
                guard case .prose(_, let blocks) = seg else { continue }
                for block in blocks {
                    switch block {
                    case .paragraph(_, let text), .quote(_, let text):
                        guard !text.isEmpty, text.count <= 6_000, !text.contains("@") else { continue }
                        let key = "\(isDark ? 1 : 0)|\(Int(fontSize * 10))|0||\(text.count):\(MarkdownBlockParser.fastHash64(text))" as NSString
                        if cache.object(forKey: key) != nil { continue }
                        let built = buildInlineCore(markdown: text, palette: p, fontSize: fontSize, isChinese: isChinese)
                        cache.setObject(AttributedBox(source: text, value: built), forKey: key)
                    case .code(_, let lang, let code, let isUnclosed):
                        guard !isUnclosed, !code.isEmpty, code.count <= 12_000 else { continue }
                        _ = highlightWithCleanroomTokenizer(code: code, lang: lang, palette: p)
                    default:
                        continue
                    }
                }
            }
        }
    }

    nonisolated private static func buildInlineCore(
        markdown: String,
        palette p: RokBotPalette,
        fontSize: CGFloat,
        isChinese: Bool
    ) -> AttributedString {
        let mathSegments = InlineMathParser.splitSegments(markdown)
        var combined = AttributedString()
        for seg in mathSegments {
            if seg.isMath {
                var mathAttr = AttributedString(LatexMathPrettyFormatter.format(seg.text))
                mathAttr.font = .system(size: fontSize, weight: .medium, design: .serif).italic()
                mathAttr.foregroundColor = p.textPrimary
                combined.append(mathAttr)
            } else {
                let processed = linkifyPluginPaths(in: seg.text, isChinese: isChinese)
                var attr: AttributedString
                if let parsed = try? AttributedString(
                    markdown: processed,
                    options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
                ) {
                    attr = parsed
                } else {
                    attr = AttributedString(processed)
                }
                for run in attr.runs {
                    if run.inlinePresentationIntent?.contains(.code) == true {
                        attr[run.range].font = .system(size: fontSize * 0.93, design: .monospaced)
                        attr[run.range].foregroundColor = p.textPrimary
                    }
                }
                if seg.text.contains("://") {
                    attr = autolinkBareHttpUrls(in: attr)
                }
                combined.append(attr)
            }
        }
        return combined
    }

    private static var lastKnownBotsKey: String = ""
    private static var cachedSortedBots: [AgentSummary] = []
    private static var botsRevision: Int = 0

    private static func sortedBots(for bots: [AgentSummary]) -> ([AgentSummary], Int) {
        if bots.isEmpty { return ([], 0) }
        var hasher = Hasher()
        hasher.combine(bots.count)
        for b in bots {
            hasher.combine(b.id)
            hasher.combine(b.name)
            hasher.combine(b.avatarColor ?? "")
        }
        let key = "\(bots.count):\(hasher.finalize())"
        if key != lastKnownBotsKey {
            lastKnownBotsKey = key
            cachedSortedBots = bots.sorted { $0.name.count > $1.name.count }
            botsRevision &+= 1
        }
        return (cachedSortedBots, botsRevision)
    }

    static func build(
        markdown: String,
        palette p: RokBotPalette,
        fontSize: CGFloat,
        knownBots: [AgentSummary] = [],
        findQuery: String = "",
        isActiveFindEntry: Bool = false,
        activeFindOccurrence: Int = 0,
        cacheable: Bool = true
    ) -> AttributedString {
        let q = findQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let (sortedBotsList, currentBotsRev) = markdown.contains("@") ? sortedBots(for: knownBots) : ([], 0)
        let cacheKey: NSString?
        if cacheable && markdown.count <= 12000 && !isActiveFindEntry {
            cacheKey = "\(p.isDark ? 1 : 0)|\(Int(fontSize * 10))|\(currentBotsRev)|\(q)|\(markdown.count):\(MarkdownBlockParser.fastHash64(markdown))" as NSString
            if let hit = cache.object(forKey: cacheKey!), hit.source == markdown {
                return hit.value
            }
        } else {
            cacheKey = nil
        }

        let mathSegments = InlineMathParser.splitSegments(markdown)
        var combined = buildInlineCore(
            markdown: markdown,
            palette: p,
            fontSize: fontSize,
            isChinese: L10n.isChinese
        )
        _ = mathSegments

        if !sortedBotsList.isEmpty {
            combined = InlineBotMentionHelper.applyBotMentions(
                to: combined,
                knownBots: sortedBotsList,
                isDark: p.isDark,
                fontSize: fontSize,
                botsAlreadySorted: true
            )
        }
        if !q.isEmpty {
            combined = RokBotFindHighlightHelper.apply(
                to: combined,
                query: q,
                isActiveEntry: isActiveFindEntry,
                activeOccurrence: activeFindOccurrence
            )
        }
        if let cacheKey {
            cache.setObject(AttributedBox(source: markdown, value: combined), forKey: cacheKey)
        }
        return combined
    }

    nonisolated private static let pluginPathRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"`(/(?:plugins|plugin-ui)/[A-Za-z0-9._-]+(?:/[^\s`]+)?|/local/plugins/[A-Za-z0-9._-]+/ui(?:/[^\s`]+)?)`|(?<![A-Za-z0-9_/\(\[`=])(/(?:plugins|plugin-ui)/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]*[A-Za-z0-9/_~%-])?|/local/plugins/[A-Za-z0-9._-]+/ui(?:/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]*[A-Za-z0-9/_~%-])?)"#
    )

    nonisolated private static let pluginConvRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"/c/([A-Za-z0-9_-]{6,})"#
    )

    nonisolated static func formatFriendlyPluginLabel(for rawPath: String, isChinese: Bool) -> String {
        let segs = rawPath.split(separator: "/").map(String.init)
        let pluginId: String = {
            if segs.count >= 2 && (segs[0] == "plugins" || segs[0] == "plugin-ui") { return segs[1] }
            if segs.count >= 4 && segs[0] == "local" && segs[1] == "plugins" && segs[3] == "ui" { return segs[2] }
            return "plugin"
        }()
        let base: String = {
            switch pluginId {
            case "agy-remote": return isChinese ? "反重力远程" : "Antigravity Remote"
            case "coding-workbench": return isChinese ? "编码工作台" : "Coding Workbench"
            default: return pluginId
            }
        }()
        if let convRegex = pluginConvRegex,
           let m = convRegex.firstMatch(in: rawPath, range: NSRange(rawPath.startIndex..., in: rawPath)),
           let r = Range(m.range(at: 1), in: rawPath) {
            return "\(base) · \(String(rawPath[r].prefix(8)))"
        }
        return base
    }

    nonisolated static func linkifyPluginPaths(in text: String, isChinese: Bool) -> String {
        guard text.contains("/plugins/") || text.contains("/plugin-ui/") || text.contains("/local/plugins/"),
              let regex = pluginPathRegex else {
            return text
        }
        let nsRange = NSRange(text.startIndex..., in: text)
        let matches = regex.matches(in: text, range: nsRange)
        if matches.isEmpty { return text }
        var out = text
        for m in matches.reversed() {
            let pathRange = m.range(at: 1).location != NSNotFound ? m.range(at: 1) : m.range(at: 2)
            guard let fullR = Range(m.range, in: out),
                  let pathR = Range(pathRange, in: out) else { continue }
            // Skip if already the URL destination of a markdown link `](`
            if fullR.lowerBound > out.startIndex {
                let prev = out[out.index(before: fullR.lowerBound)]
                if prev == "(" || prev == "[" { continue }
            }
            let rawMatched = String(out[pathR])
            let trailingSet = CharacterSet(charactersIn: ".,;:)。，；：）")
            var cleanEnd = rawMatched.endIndex
            while cleanEnd > rawMatched.startIndex {
                let prev = rawMatched.index(before: cleanEnd)
                if rawMatched[prev].unicodeScalars.allSatisfy({ trailingSet.contains($0) }) {
                    cleanEnd = prev
                } else {
                    break
                }
            }
            let rawPath = String(rawMatched[..<cleanEnd])
            let trailing = m.range(at: 1).location != NSNotFound ? "" : String(rawMatched[cleanEnd...])
            guard !rawPath.isEmpty else { continue }
            let label = formatFriendlyPluginLabel(for: rawPath, isChinese: isChinese)
            out.replaceSubrange(fullR, with: "[\(label)](\(rawPath))\(trailing)")
        }
        return out
    }

    nonisolated(unsafe) private static let bareUrlDetector: NSDataDetector? = try? NSDataDetector(
        types: NSTextCheckingResult.CheckingType.link.rawValue
    )

    nonisolated private static func autolinkBareHttpUrls(in input: AttributedString) -> AttributedString {
        guard let detector = bareUrlDetector else { return input }
        var result = input
        var updates: [(Range<String.Index>, URL)] = []
        let plain = String(result.characters)

        for run in result.runs {
            if run.link != nil { continue }
            if run.inlinePresentationIntent?.contains(.code) == true { continue }
            let slice = String(result[run.range].characters)
            guard slice.contains("://") else { continue }
            let runOffset = result.characters.distance(from: result.characters.startIndex, to: run.range.lowerBound)
            let nsSlice = slice as NSString
            let matches = detector.matches(in: slice, options: [], range: NSRange(location: 0, length: nsSlice.length))
            for m in matches {
                guard let url = m.url,
                      let scheme = url.scheme?.lowercased(),
                      scheme == "http" || scheme == "https",
                      let localRange = Range(m.range, in: slice) else { continue }
                let startOff = runOffset + slice.distance(from: slice.startIndex, to: localRange.lowerBound)
                let endOff = runOffset + slice.distance(from: slice.startIndex, to: localRange.upperBound)
                guard startOff >= 0, endOff > startOff,
                      let globalStart = plain.index(plain.startIndex, offsetBy: startOff, limitedBy: plain.endIndex),
                      let globalEnd = plain.index(plain.startIndex, offsetBy: endOff, limitedBy: plain.endIndex),
                      globalStart < globalEnd else { continue }
                updates.append((globalStart..<globalEnd, url))
            }
        }

        for (strRange, url) in updates {
            if let lower = AttributedString.Index(strRange.lowerBound, within: result),
               let upper = AttributedString.Index(strRange.upperBound, within: result),
               lower < upper {
                result[lower..<upper].link = url
            }
        }
        return result
    }
}

/// Cleanroom Markdown renderer powered by `MarkdownBlockParser`:
/// - `17/24` body prose, `20/25 semibold` H1-H3, `17/24 semibold` H4, `15/24 semibold` H5-H6
/// - Minimal soft-wrapping `CodeBlock` (`quaternaryFill`, `r = 8`, no header bar, no border, top-right `34×34` copy icon)
/// - Clean `Blockquote` (`2pt` bar, no box, supports nested quotes)
/// - Nested lists (`5×5` dot / `15pt` tabular-nums in `textMuted`)
/// - Standalone `TableCard` (`r = 20`, `strokeSoft` rules, no zebra striping, full inline rich text, `26×4` bottom track)
/// - Inline `$...$` math, email-safe `@bot` mentions, and inline find highlights
struct MarkdownRenderer: View {
    let text: String
    var preparsedBlocks: [MarkdownBlock]? = nil
    var textColor: Color
    var accentColor: Color
    var surfaceColor: Color
    var borderColor: Color
    var findQuery: String = ""
    var isActiveFindEntry: Bool = false
    var activeFindOccurrence: Int = 0
    var excludeTables: Bool = false
    var knownBots: [AgentSummary] = []
    var wrapContentWidth: Bool = false
    var onTapBotMention: ((AgentSummary) -> Void)? = nil
    var onOpenDeepLink: ((URL) -> Void)? = nil
    var onTableDragActive: ((Bool) -> Void)? = nil
    var cacheable: Bool = true
    var compact: Bool = false

    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let allBlocks = preparsedBlocks ?? MarkdownBlockParser.parse(text, cacheable: cacheable)
        let blocks = excludeTables ? allBlocks.filter {
            if case .table = $0 { return false }
            return true
        } : allBlocks

        VStack(alignment: .leading, spacing: compact ? 8 : 10) {
            ForEach(blocks) { block in
                renderBlock(block, palette: p)
            }
        }
        .frame(maxWidth: wrapContentWidth ? nil : .infinity, alignment: .leading)
        .environment(\.openURL, OpenURLAction { url in
            if url.scheme == InlineBotMentionHelper.scheme,
               let host = url.host?.removingPercentEncoding,
               let bot = knownBots.first(where: { $0.id == host }),
               let onTapBotMention {
                RokBotHaptics.lightClick()
                onTapBotMention(bot)
                return .handled
            }
            if let canvasId = CanvasLinkExtractor.extractCanvasId(from: url) {
                RokBotHaptics.lightClick()
                NotificationCenter.default.post(name: .rokbotOpenCanvasLink, object: canvasId)
                return .handled
            }
            if let scheme = url.scheme?.lowercased(),
               scheme == "rokbot" || scheme == "rokbot-local",
               let onOpenDeepLink {
                RokBotHaptics.lightClick()
                onOpenDeepLink(url)
                return .handled
            }
            if url.scheme == nil,
               (url.path.hasPrefix("/plugins/") || url.path.hasPrefix("/plugin-ui/") || url.path.hasPrefix("/local/plugins/")),
               let onOpenDeepLink {
                RokBotHaptics.lightClick()
                onOpenDeepLink(url)
                return .handled
            }
            if let safe = ChatViewModel.safeExternalOpenURL(url) {
                return .systemAction(safe)
            }
            return .discarded
        })
    }

    @ViewBuilder
    private func renderBlock(_ block: MarkdownBlock, palette p: RokBotPalette) -> some View {
        switch block {
        case .heading(_, let level, let content):
            inlineText(content, palette: p, fontSize: headingSize(level))
                .font(.system(size: headingSize(level), weight: .semibold))
                .foregroundStyle(textColor)
                .frame(maxWidth: wrapContentWidth ? nil : .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, level <= 3 ? 4 : 2)

        case .paragraph(_, let content):
            let bodySize: CGFloat = compact ? 13.5 : 17.5
            inlineText(content, palette: p, fontSize: bodySize)
                .font(.system(size: bodySize))
                .lineSpacing(compact ? 3 : 5)
                .foregroundStyle(textColor)
                .tint(accentColor)
                .frame(maxWidth: wrapContentWidth ? nil : .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)

        case .bulletList(_, let items):
            let itemSize: CGFloat = compact ? 13.5 : 17
            VStack(alignment: .leading, spacing: compact ? 4 : 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .top, spacing: 9) {
                        Circle()
                            .fill(p.textMuted)
                            .frame(width: 5, height: 5)
                            .padding(.top, compact ? 7 : 9)
                        inlineText(item, palette: p, fontSize: itemSize)
                            .font(.system(size: itemSize))
                            .lineSpacing(compact ? 2.5 : 4)
                            .foregroundStyle(textColor)
                            .tint(accentColor)
                            .frame(maxWidth: wrapContentWidth ? nil : .infinity, alignment: .leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .frame(maxWidth: wrapContentWidth ? nil : .infinity, alignment: .leading)

        case .orderedList(_, let items):
            let itemSize: CGFloat = compact ? 13.5 : 17
            let numSize: CGFloat = compact ? 13 : 15
            VStack(alignment: .leading, spacing: compact ? 4 : 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .top, spacing: 8) {
                        Text("\(item.number).")
                            .font(.system(size: numSize, weight: .medium))
                            .monospacedDigit()
                            .foregroundStyle(p.textMuted)
                            .frame(minWidth: 20, alignment: .trailing)
                            .padding(.top, 1.5)
                        inlineText(item.content, palette: p, fontSize: itemSize)
                            .font(.system(size: itemSize))
                            .lineSpacing(compact ? 2.5 : 4)
                            .foregroundStyle(textColor)
                            .tint(accentColor)
                            .frame(maxWidth: wrapContentWidth ? nil : .infinity, alignment: .leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .frame(maxWidth: wrapContentWidth ? nil : .infinity, alignment: .leading)

        case .nestedList(_, let items):
            let itemSize: CGFloat = compact ? 13.5 : 17
            let numSize: CGFloat = compact ? 13 : 15
            let taskIconSize: CGFloat = compact ? 14 : 16
            VStack(alignment: .leading, spacing: compact ? 4 : 5) {
                ForEach(items) { item in
                    HStack(alignment: .top, spacing: 8) {
                        if item.isTask {
                            Image(systemName: item.isChecked ? "checkmark.square.fill" : "square")
                                .font(.system(size: taskIconSize, weight: .semibold))
                                .foregroundStyle(item.isChecked ? accentColor : p.textMuted)
                                .padding(.top, 3)
                        } else if item.isOrdered {
                            Text("\(item.number ?? 1).")
                                .font(.system(size: numSize, weight: .medium))
                                .monospacedDigit()
                                .foregroundStyle(p.textMuted)
                                .frame(minWidth: 20, alignment: .trailing)
                                .padding(.top, 1.5)
                        } else {
                            Circle()
                                .fill(item.indentLevel > 0 ? p.textMuted.opacity(0.68) : p.textMuted)
                                .frame(width: 5, height: 5)
                                .padding(.top, compact ? 7 : 9)
                        }
                        inlineText(item.content, palette: p, fontSize: itemSize)
                            .font(.system(size: itemSize))
                            .lineSpacing(compact ? 2.5 : 4)
                            .strikethrough(item.isTask && item.isChecked, color: textColor.opacity(0.45))
                            .foregroundStyle(item.isTask && item.isChecked ? textColor.opacity(0.65) : textColor)
                            .tint(accentColor)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.leading, CGFloat(item.indentLevel) * 16)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

        case .taskList(_, let items):
            let itemSize: CGFloat = compact ? 13.5 : 17
            let taskIconSize: CGFloat = compact ? 14 : 16
            VStack(alignment: .leading, spacing: compact ? 5 : 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .top, spacing: 9) {
                        Image(systemName: item.isChecked ? "checkmark.square.fill" : "square")
                            .font(.system(size: taskIconSize, weight: .semibold))
                            .foregroundStyle(item.isChecked ? accentColor : p.textMuted)
                            .padding(.top, 3)
                        inlineText(item.content, palette: p, fontSize: itemSize)
                            .font(.system(size: itemSize))
                            .lineSpacing(compact ? 2.5 : 4)
                            .strikethrough(item.isChecked, color: textColor.opacity(0.45))
                            .foregroundStyle(item.isChecked ? textColor.opacity(0.65) : textColor)
                            .tint(accentColor)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

        case .quote(_, let content):
            if let callout = parseMarkdownCalloutPrefix(content) {
                let cColor: Color = {
                    switch callout.kind {
                    case .note: return p.blueAccent
                    case .tip: return p.success
                    case .important: return .purple
                    case .warning: return .orange
                    case .caution: return .red
                    }
                }()
                let innerBlocks = MarkdownBlockParser.parse(callout.body)
                let quoteSize: CGFloat = compact ? 13 : 15
                HStack(alignment: .top, spacing: 10) {
                    RoundedRectangle(cornerRadius: 2, style: .continuous)
                        .fill(cColor)
                        .frame(width: 3)
                    VStack(alignment: .leading, spacing: 5) {
                        Label(L10n.t(callout.kind.labelZh, callout.kind.labelEn), systemImage: callout.kind.sfSymbol)
                            .font(.system(size: compact ? 11.5 : 12.5, weight: .semibold))
                            .foregroundStyle(cColor)
                        if innerBlocks.count == 1, case .paragraph(_, let single) = innerBlocks[0] {
                            inlineText(single, palette: p, fontSize: quoteSize)
                                .font(.system(size: quoteSize))
                                .lineSpacing(compact ? 2.5 : 3.5)
                                .foregroundStyle(textColor)
                                .tint(accentColor)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .fixedSize(horizontal: false, vertical: true)
                        } else if !innerBlocks.isEmpty {
                            ForEach(innerBlocks) { inner in
                                MarkdownRenderer(
                                    text: "",
                                    preparsedBlocks: [inner],
                                    textColor: textColor,
                                    accentColor: accentColor,
                                    surfaceColor: surfaceColor,
                                    borderColor: borderColor,
                                    findQuery: findQuery,
                                    isActiveFindEntry: isActiveFindEntry,
                                    activeFindOccurrence: activeFindOccurrence,
                                    knownBots: knownBots,
                                    onTapBotMention: onTapBotMention,
                                    onOpenDeepLink: onOpenDeepLink,
                                    onTableDragActive: onTableDragActive,
                                    compact: compact
                                )
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(cColor.opacity(p.isDark ? 0.14 : 0.08))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(cColor.opacity(0.26), lineWidth: 0.75)
                )
            } else {
                // Clean nested blockquote: 2pt textTertiary bar, NO box
                let innerBlocks = MarkdownBlockParser.parse(content)
                let quoteSize: CGFloat = compact ? 13 : 16
                HStack(alignment: .top, spacing: 10) {
                    RoundedRectangle(cornerRadius: 1, style: .continuous)
                        .fill(p.textMuted.opacity(0.72))
                        .frame(width: 2)
                    VStack(alignment: .leading, spacing: 6) {
                        if innerBlocks.count == 1, case .paragraph(_, let single) = innerBlocks[0] {
                            inlineText(single, palette: p, fontSize: quoteSize)
                                .font(.system(size: quoteSize))
                                .lineSpacing(compact ? 2.5 : 3.5)
                                .foregroundStyle(textColor.opacity(0.84))
                                .tint(accentColor)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .fixedSize(horizontal: false, vertical: true)
                        } else {
                            ForEach(innerBlocks) { inner in
                                MarkdownRenderer(
                                    text: "",
                                    preparsedBlocks: [inner],
                                    textColor: textColor.opacity(0.84),
                                    accentColor: accentColor,
                                    surfaceColor: surfaceColor,
                                    borderColor: borderColor,
                                    findQuery: findQuery,
                                    isActiveFindEntry: isActiveFindEntry,
                                    activeFindOccurrence: activeFindOccurrence,
                                    knownBots: knownBots,
                                    onTapBotMention: onTapBotMention,
                                    onOpenDeepLink: onOpenDeepLink,
                                    onTableDragActive: onTableDragActive,
                                    compact: compact
                                )
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, 2)
                .frame(maxWidth: .infinity, alignment: .leading)
            }

        case .thematicBreak:
            Rectangle()
                .fill(borderColor)
                .frame(height: 0.7)
                .padding(.vertical, 4)

        case .code(_, let lang, let code, let isUnclosed):
            MinimalCodeBlockCard(
                lang: lang,
                code: code,
                isStreaming: isUnclosed,
                palette: p,
                findQuery: findQuery,
                isActiveFindEntry: isActiveFindEntry,
                activeFindOccurrence: activeFindOccurrence
            )

        case .mermaid(_, let source, let diagram):
            MermaidDiagramCard(
                source: source,
                diagram: diagram,
                accentColor: accentColor,
                palette: p
            )

        case .math(_, let expression, let isUnclosed):
            MathDisplayCard(
                expression: expression,
                isStreaming: isUnclosed,
                accentColor: accentColor,
                palette: p,
                findQuery: findQuery,
                isActiveFindEntry: isActiveFindEntry,
                activeFindOccurrence: activeFindOccurrence
            )

        case .thinking(_, _, _):
            EmptyView()

        case .table(_, let headers, let alignments, let rows):
            StandaloneMarkdownTableCard(
                headers: headers,
                alignments: alignments,
                rows: rows,
                textColor: textColor,
                accentColor: accentColor,
                palette: p,
                findQuery: findQuery,
                isActiveFindEntry: isActiveFindEntry,
                activeFindOccurrence: activeFindOccurrence,
                knownBots: knownBots,
                onTableDragActive: onTableDragActive
            )
        }
    }

    private func headingSize(_ level: Int) -> CGFloat {
        if compact {
            switch level {
            case 1, 2, 3: return 15.5
            case 4: return 14.5
            default: return 13.5
            }
        }
        switch level {
        case 1, 2, 3: return 20
        case 4: return 17
        default: return 15
        }
    }

    @ViewBuilder
    private func inlineText(_ markdown: String, palette p: RokBotPalette, fontSize: CGFloat) -> some View {
        let attr = MarkdownInlineAttributedBuilder.build(
            markdown: markdown,
            palette: p,
            fontSize: fontSize,
            knownBots: knownBots,
            findQuery: findQuery,
            isActiveFindEntry: isActiveFindEntry,
            activeFindOccurrence: activeFindOccurrence,
            cacheable: cacheable
        )
        if InlineLinkRichText.hasHttpLinks(in: attr) {
            InlineLinkRichText(attributed: attr, palette: p)
        } else {
            Text(attr)
        }
    }
}

@MainActor
final class InlineLinkFaviconStore {
    static let shared = InlineLinkFaviconStore()
    nonisolated private static let safariUserAgent =
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
    private let cache = NSCache<NSString, UIImage>()
    private var failedOrigins: [String: Date] = [:]
    private let negativeTTL: TimeInterval = 300
    private var inflightTasks: [String: Task<UIImage?, Never>] = [:]
    private var activeHostFetches = 0
    private let maxHostFetches = 3
    private var generation: UInt64 = 0
    var hostFaviconFetcher: (@Sendable (String) async -> String?)? = nil

    func clearAll() {
        generation &+= 1
        cache.removeAllObjects()
        failedOrigins.removeAll()
        for (_, task) in inflightTasks {
            task.cancel()
        }
        inflightTasks.removeAll()
        activeHostFetches = 0
        hostFaviconFetcher = nil
    }

    func cachedIcon(for url: URL) -> UIImage? {
        guard let origin = Self.originKey(for: url) else { return nil }
        return cache.object(forKey: origin as NSString)
    }

    func cachedIcon(for urlString: String) -> UIImage? {
        guard let url = URL(string: urlString.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
        return cachedIcon(for: url)
    }

    func seed(urlString: String, rawFavicon: String?) {
        let scale = max(2.0, UIScreen.main.scale)
        guard let rawFavicon, !rawFavicon.isEmpty,
              let url = URL(string: urlString.trimmingCharacters(in: .whitespacesAndNewlines)),
              let origin = Self.originKey(for: url),
              cache.object(forKey: origin as NSString) == nil else { return }
        failedOrigins.removeValue(forKey: origin)
        let expectedGen = generation
        Task.detached(priority: .utility) { [origin, rawFavicon, scale, expectedGen] in
            guard let decoded = DataURLImageDecoder.decode(rawFavicon),
                  decoded.size.width > 0, decoded.size.height > 0 else { return }
            let icon = Self.renderRoundedIcon(decoded, scale: scale)
            await MainActor.run {
                let store = InlineLinkFaviconStore.shared
                guard store.generation == expectedGen else { return }
                if store.cache.object(forKey: origin as NSString) == nil {
                    store.cache.setObject(icon, forKey: origin as NSString)
                    store.failedOrigins.removeValue(forKey: origin)
                }
            }
        }
    }

    func prefetchAndNotify(urls: [URL]) async -> Bool {
        var didFetchAny = false
        let expectedGen = generation
        for url in urls {
            guard generation == expectedGen else { break }
            guard let origin = Self.originKey(for: url) else { continue }
            if cache.object(forKey: origin as NSString) != nil {
                continue
            }
            if let failedAt = failedOrigins[origin] {
                if Date().timeIntervalSince(failedAt) < negativeTTL {
                    continue
                }
                failedOrigins.removeValue(forKey: origin)
            }
            if let existing = inflightTasks[origin] {
                if await existing.value != nil, generation == expectedGen {
                    didFetchAny = true
                }
                continue
            }

            let allowHostFallback = activeHostFetches < maxHostFetches ? hostFaviconFetcher : nil
            if allowHostFallback != nil {
                activeHostFetches += 1
            }
            let scale = max(2.0, UIScreen.main.scale)
            let task = Task.detached(priority: .utility) { [origin, pageUrl = url, allowHostFallback, scale] in
                await Self.fetchFaviconImage(origin: origin, pageUrl: pageUrl, scale: scale, hostFetcher: allowHostFallback)
            }
            inflightTasks[origin] = task
            let icon = await task.value
            guard generation == expectedGen else { break }
            inflightTasks.removeValue(forKey: origin)
            if allowHostFallback != nil {
                activeHostFetches = max(0, activeHostFetches - 1)
            }
            if let icon {
                cache.setObject(icon, forKey: origin as NSString)
                failedOrigins.removeValue(forKey: origin)
                didFetchAny = true
            } else {
                failedOrigins[origin] = Date()
            }
        }
        return didFetchAny
    }

    nonisolated static func originKey(for url: URL) -> String? {
        guard ChatViewModel.isAllowedLinkPreviewURL(url),
              let scheme = url.scheme?.lowercased(),
              let host = url.host?.lowercased(), !host.isEmpty else { return nil }
        let port = url.port.map { ":\($0)" } ?? ""
        return "\(scheme)://\(host)\(port)"
    }

    nonisolated private static func renderRoundedIcon(_ raw: UIImage, scale: CGFloat) -> UIImage {
        let target = CGSize(width: 14, height: 14)
        let format = UIGraphicsImageRendererFormat()
        format.scale = max(2.0, scale)
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: target, format: format)
        return renderer.image { _ in
            UIBezierPath(roundedRect: CGRect(origin: .zero, size: target), cornerRadius: 3).addClip()
            raw.draw(in: CGRect(origin: .zero, size: target))
        }.withRenderingMode(.alwaysOriginal)
    }

    nonisolated private static func fetchFaviconImage(
        origin: String,
        pageUrl: URL,
        scale: CGFloat,
        hostFetcher: (@Sendable (String) async -> String?)?
    ) async -> UIImage? {
        let defaultIco = "\(origin)/favicon.ico"
        if let icoUrl = URL(string: defaultIco),
           let img = await downloadIcon(from: icoUrl, scale: scale) {
            return img
        }
        let headCandidates = await extractIconUrlsFromHead(pageUrl: pageUrl)
        for candidate in headCandidates.prefix(4) {
            if candidate.absoluteString.caseInsensitiveCompare(defaultIco) == .orderedSame { continue }
            if let img = await downloadIcon(from: candidate, scale: scale) {
                return img
            }
        }
        if let touchUrl = URL(string: "\(origin)/apple-touch-icon.png"),
           let img = await downloadIcon(from: touchUrl, scale: scale) {
            return img
        }
        if let pngUrl = URL(string: "\(origin)/favicon.png"),
           let img = await downloadIcon(from: pngUrl, scale: scale) {
            return img
        }
        if let hostFetcher,
           let fallbackRaw = await hostFetcher(pageUrl.absoluteString)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !fallbackRaw.isEmpty {
            if fallbackRaw.lowercased().hasPrefix("data:") {
                if let decoded = DataURLImageDecoder.decode(fallbackRaw),
                   decoded.size.width > 0, decoded.size.height > 0 {
                    return renderRoundedIcon(decoded, scale: scale)
                }
            } else if let remoteUrl = URL(string: fallbackRaw),
                      ChatViewModel.isAllowedLinkPreviewURL(remoteUrl),
                      let img = await downloadIcon(from: remoteUrl, scale: scale) {
                return img
            }
        }
        return nil
    }

    nonisolated private static func looksLikeMarkup(_ data: Data) -> Bool {
        var bytes = [UInt8](data.prefix(64))
        if bytes.count >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF {
            bytes.removeFirst(3)
        }
        let trimmed = bytes.drop(while: { $0 <= 32 })
        guard !trimmed.isEmpty,
              let prefix = String(bytes: trimmed.prefix(16), encoding: .ascii)?.lowercased() else {
            return true
        }
        return prefix.hasPrefix("<svg") || prefix.hasPrefix("<?xml") || prefix.hasPrefix("<!doctype") || prefix.hasPrefix("<html")
    }

    nonisolated private static func downloadIcon(from url: URL, scale: CGFloat) async -> UIImage? {
        let headers = [
            "User-Agent": safariUserAgent,
            "Accept": "image/png,image/webp,image/jpeg,image/gif,image/x-icon,image/vnd.microsoft.icon,*/*;q=0.5",
        ]
        guard let (data, http, _) = await ChatViewModel.fetchLinkPreviewImageData(
            url: url,
            maxBytes: ChatViewModel.linkPreviewIconMaxBytes,
            extraHeaders: headers
        ),
              !data.isEmpty else { return nil }
        let ct = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
        if ct.contains("svg") || ct.contains("text/html") || ct.contains("application/xhtml") {
            return nil
        }
        if looksLikeMarkup(data) {
            return nil
        }
        guard let raw = UIImage(data: data), raw.size.width > 0, raw.size.height > 0 else { return nil }
        return renderRoundedIcon(raw, scale: scale)
    }

    nonisolated private static func extractIconUrlsFromHead(pageUrl: URL) async -> [URL] {
        let headers = [
            "User-Agent": safariUserAgent,
            "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
        ]
        guard let (data, baseUrl) = await ChatViewModel.fetchLinkPreviewHTML(
            url: pageUrl,
            maxBytes: ChatViewModel.linkPreviewMaxBytes,
            extraHeaders: headers
        ) else { return [] }
        let html = String(data: data, encoding: .utf8)
            ?? String(data: data, encoding: .isoLatin1)
            ?? ""
        return LinkFaviconExtractor.extractCandidates(html: html, baseUrl: baseUrl)
    }
}

private struct InlineLinkRichText: View {
    let attributed: AttributedString
    let palette: RokBotPalette

    @State private var faviconTick: Int = 0

    static func hasHttpLinks(in attr: AttributedString) -> Bool {
        for run in attr.runs {
            if let url = run.link, InlineLinkFaviconStore.originKey(for: url) != nil {
                return true
            }
        }
        return false
    }

    private var httpUrls: [URL] {
        var out: [URL] = []
        for run in attributed.runs {
            if let url = run.link, InlineLinkFaviconStore.originKey(for: url) != nil {
                out.append(url)
            }
        }
        return out
    }

    var body: some View {
        let store = InlineLinkFaviconStore.shared
        let _ = faviconTick
        let urls = httpUrls
        let cachedCountAtRender = urls.reduce(0) { $0 + (store.cachedIcon(for: $1) != nil ? 1 : 0) }
        let combined: Text = {
            var acc = Text("")
            var lastLinkOrigin: String? = nil
            for run in attributed.runs {
                let slice = AttributedString(attributed[run.range])
                if let url = run.link, let origin = InlineLinkFaviconStore.originKey(for: url) {
                    if lastLinkOrigin != origin {
                        if let icon = store.cachedIcon(for: url) {
                            acc = acc + Text(Image(uiImage: icon).renderingMode(.original)).baselineOffset(-1.5) + Text("\u{2060} ")
                        } else {
                            acc = acc + Text(Image(systemName: "globe")).foregroundStyle(palette.textMuted) + Text("\u{2060} ")
                        }
                        lastLinkOrigin = origin
                    }
                    acc = acc + Text(slice)
                } else {
                    lastLinkOrigin = nil
                    acc = acc + Text(slice)
                }
            }
            return acc
        }()

        combined
            .task(id: urls.map(\.absoluteString).joined(separator: "|")) {
                await ChatScrollActivityMonitor.shared.waitUntilScrollSettles(settleNs: 180_000_000)
                guard !Task.isCancelled else { return }
                let fetched = await store.prefetchAndNotify(urls: urls)
                let cachedCountAfter = urls.reduce(0) { $0 + (store.cachedIcon(for: $1) != nil ? 1 : 0) }
                if fetched || cachedCountAfter != cachedCountAtRender {
                    faviconTick &+= 1
                }
            }
    }
}

struct InlineBotChipButton: View {
    let bot: AgentSummary
    let onTap: () -> Void
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let hue = BotHueTokens.forAgent(bot, isDark: scheme == .dark)
        Button {
            RokBotHaptics.lightClick()
            onTap()
        } label: {
            HStack(spacing: 4) {
                RokBotLivingAvatar(
                    style: bot.explicitAvatarStyle ?? .orb,
                    seed: bot.id,
                    name: bot.name,
                    shape: bot.avatarShape ?? "blob",
                    accentHex: bot.avatarColor,
                    size: 12,
                    isActive: false
                )
                Text(bot.name)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(hue.strong)
                    .lineLimit(1)
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(hue.pale)
            .clipShape(Capsule())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Inline Find Highlight Helper (shared with ChatView bubbles)

enum RokBotFindHighlightHelper {
    static let softYellow = Color(rokHex: "#FACC15").opacity(0.35)
    static let strongYellow = Color(rokHex: "#FACC15")
    static let strongInk = Color(rokHex: "#111111")

    static func apply(
        to base: AttributedString,
        query: String,
        isActiveEntry: Bool,
        activeOccurrence: Int
    ) -> AttributedString {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return base }
        let plain = String(base.characters)
        guard !plain.isEmpty else { return base }

        var result = base
        var searchStart = plain.startIndex
        var occurrence = 0
        while searchStart < plain.endIndex,
              let range = plain.range(of: q, options: [.caseInsensitive, .diacriticInsensitive], range: searchStart..<plain.endIndex) {
            if let lower = AttributedString.Index(range.lowerBound, within: result),
               let upper = AttributedString.Index(range.upperBound, within: result),
               lower < upper {
                let isCurrent = isActiveEntry && occurrence == activeOccurrence
                result[lower..<upper].backgroundColor = isCurrent ? strongYellow : softYellow
                if isCurrent {
                    result[lower..<upper].foregroundColor = strongInk
                }
            }
            occurrence += 1
            searchStart = range.upperBound
        }
        return result
    }

    static func highlightedText(
        _ raw: String,
        query: String,
        isActiveEntry: Bool,
        activeOccurrence: Int
    ) -> Text {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return Text(raw) }
        let attr = apply(
            to: AttributedString(raw),
            query: q,
            isActiveEntry: isActiveEntry,
            activeOccurrence: activeOccurrence
        )
        return Text(attr)
    }
}

// MARK: - Collapsible Thinking Accordion

private struct CollapsibleThinkingAccordion: View {
    let content: String
    let isStreaming: Bool
    let accentColor: Color
    let palette: RokBotPalette
    var findQuery: String = ""
    var isActiveFindEntry: Bool = false
    var activeFindOccurrence: Int = 0

    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                RokBotHaptics.tick()
                withAnimation(.spring(response: 0.30, dampingFraction: 0.82)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "brain.head.profile")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(isStreaming ? accentColor : palette.textSecondary)

                    Text(isStreaming ? L10n.t("思考中…", "Thinking…") : L10n.t("思考过程", "Thought process"))
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.textSecondary)

                    if isStreaming {
                        Circle()
                            .fill(accentColor)
                            .frame(width: 6, height: 6)
                    }

                    Spacer(minLength: 4)

                    Image(systemName: "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.textMuted)
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(palette.toolBubble)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(palette.border.opacity(0.7), lineWidth: 0.7)
                )
            }
            .buttonStyle(.plain)

            if expanded && !content.isEmpty {
                let baseAttr = AttributedString(content)
                let finalAttr = findQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? baseAttr
                    : RokBotFindHighlightHelper.apply(
                        to: baseAttr,
                        query: findQuery,
                        isActiveEntry: isActiveFindEntry,
                        activeOccurrence: activeFindOccurrence
                    )
                Text(finalAttr)
                    .font(.system(size: 13.5))
                    .lineSpacing(2.5)
                    .foregroundStyle(palette.textSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(12)
                    .background(palette.bgSurface2.opacity(0.7))
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(palette.border.opacity(0.6), lineWidth: 0.7)
                    )
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Math Display Block Card

private struct MathDisplayCard: View {
    let expression: String
    let isStreaming: Bool
    let accentColor: Color
    let palette: RokBotPalette
    var findQuery: String = ""
    var isActiveFindEntry: Bool = false
    var activeFindOccurrence: Int = 0

    @State private var copied = false

    var body: some View {
        let rendered = LatexMathPrettyFormatter.format(expression)

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                HStack(spacing: 5) {
                    Image(systemName: "function")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(accentColor)
                    Text(L10n.t("公式", "Math"))
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.textSecondary)
                }

                if isStreaming {
                    Circle()
                        .fill(accentColor)
                        .frame(width: 6, height: 6)
                }

                Spacer()

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    UIPasteboard.general.string = expression
                    withAnimation(.spring(response: 0.24, dampingFraction: 0.72)) {
                        copied = true
                    }
                    Task {
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        withAnimation(.easeOut(duration: 0.2)) {
                            copied = false
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 10.5, weight: .semibold))
                            .contentTransition(.symbolEffect(.replace))
                        Text(copied ? L10n.t("已复制", "Copied") : L10n.t("复制", "Copy"))
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(copied ? palette.success : palette.textSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3.5)
                    .background(palette.bgCard.opacity(0.65))
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(palette.bgCodeHeader)

            ScrollView(.horizontal, showsIndicators: true) {
                let baseAttr = AttributedString(rendered)
                let finalAttr = findQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? baseAttr
                    : RokBotFindHighlightHelper.apply(
                        to: baseAttr,
                        query: findQuery,
                        isActiveEntry: isActiveFindEntry,
                        activeOccurrence: activeFindOccurrence
                    )
                Text(finalAttr)
                    .font(.system(size: 15.5, weight: .medium, design: .serif))
                    .italic()
                    .foregroundStyle(palette.textPrimary)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity, alignment: .center)
            }
            .background(palette.bgCodeBlock)
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(palette.border, lineWidth: 1)
        )
    }
}

private enum LatexMathPrettyFormatter {
    private static let replacements: [(String, String)] = [
        ("\\alpha", "α"), ("\\beta", "β"), ("\\gamma", "γ"), ("\\delta", "δ"),
        ("\\epsilon", "ε"), ("\\theta", "θ"), ("\\lambda", "λ"), ("\\mu", "μ"),
        ("\\pi", "π"), ("\\sigma", "σ"), ("\\phi", "φ"), ("\\omega", "ω"),
        ("\\Delta", "Δ"), ("\\Sigma", "∑"), ("\\Omega", "Ω"), ("\\Pi", "∏"),
        ("\\sum", "∑"), ("\\prod", "∏"), ("\\int", "∫"), ("\\infty", "∞"),
        ("\\partial", "∂"), ("\\nabla", "∇"), ("\\sqrt", "√"),
        ("\\leq", "≤"), ("\\geq", "≥"), ("\\neq", "≠"), ("\\approx", "≈"),
        ("\\equiv", "≡"), ("\\times", "×"), ("\\cdot", "·"), ("\\div", "÷"),
        ("\\pm", "±"), ("\\rightarrow", "→"), ("\\to", "→"), ("\\leftarrow", "←"),
        ("\\Rightarrow", "⇒"), ("\\Leftrightarrow", "⇔"), ("\\in", "∈"),
        ("\\notin", "∉"), ("\\subset", "⊂"), ("\\forall", "∀"), ("\\exists", "∃"),
    ]

    static func format(_ raw: String) -> String {
        var out = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        for (tex, sym) in replacements {
            out = out.replacingOccurrences(of: tex, with: sym)
        }
        return out
    }
}

// MARK: - Standalone GFM Table Card (Hairline Rules, Zero Zebra Striping, Live Scroll Track, Copy & Fullscreen)

private struct TableScrollMetricsKey: PreferenceKey {
    struct Metrics: Equatable {
        var minX: CGFloat = 0
        var width: CGFloat = 0
    }
    static let defaultValue = Metrics()
    static func reduce(value: inout Metrics, nextValue: () -> Metrics) {
        value = nextValue()
    }
}

struct StandaloneMarkdownTableCard: View {
    let headers: [String]
    let alignments: [MarkdownTableAlignment]
    let rows: [[String]]
    let textColor: Color
    let accentColor: Color
    let palette: RokBotPalette
    var findQuery: String = ""
    var isActiveFindEntry: Bool = false
    var activeFindOccurrence: Int = 0
    var knownBots: [AgentSummary] = []
    var onTableDragActive: ((Bool) -> Void)? = nil

    @State private var viewportWidth: CGFloat = 0
    @State private var contentMetrics = TableScrollMetricsKey.Metrics()
    @State private var copiedTable = false
    @State private var copiedCSV = false
    @State private var showFullscreenReader = false

    private var canScrollHorizontally: Bool {
        contentMetrics.width > viewportWidth + 2
    }

    private var scrollProgress: CGFloat {
        let maxScroll = max(1, contentMetrics.width - viewportWidth)
        guard contentMetrics.width > viewportWidth + 2 else { return 0 }
        return min(1, max(0, -contentMetrics.minX / maxScroll))
    }

    private var thumbRatio: CGFloat {
        guard contentMetrics.width > 0, viewportWidth > 0 else { return 1 }
        return min(1, max(0.28, viewportWidth / contentMetrics.width))
    }

    private var formattedMarkdownTable: String {
        let headerLine = "| " + headers.joined(separator: " | ") + " |"
        let sepLine = "| " + headers.map { _ in "---" }.joined(separator: " | ") + " |"
        let bodyLines = rows.map { row in
            "| " + row.joined(separator: " | ") + " |"
        }
        return ([headerLine, sepLine] + bodyLines).joined(separator: "\n")
    }

    private var formattedCSV: String {
        MarkdownCSVFormatter.formatCSV(headers: headers, rows: rows)
    }

    var body: some View {
        VStack(spacing: 0) {
            // Subtle utility bar: Copy Markdown + Copy CSV + Fullscreen table reader
            HStack(spacing: 6) {
                Spacer(minLength: 0)
                Button {
                    RokBotHaptics.tick()
                    UIPasteboard.general.string = formattedMarkdownTable
                    withAnimation(.spring(response: 0.24, dampingFraction: 0.72)) {
                        copiedTable = true
                    }
                    Task {
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        await MainActor.run {
                            withAnimation(.easeOut(duration: 0.2)) {
                                copiedTable = false
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: copiedTable ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 11, weight: .semibold))
                        Text(copiedTable ? L10n.t("已复制", "Copied") : L10n.t("复制表格", "Copy table"))
                            .font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(copiedTable ? palette.success : palette.textSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(palette.bgSurface2.opacity(0.75))
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    RokBotHaptics.tick()
                    UIPasteboard.general.string = formattedCSV
                    withAnimation(.spring(response: 0.24, dampingFraction: 0.72)) {
                        copiedCSV = true
                    }
                    Task {
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        await MainActor.run {
                            withAnimation(.easeOut(duration: 0.2)) {
                                copiedCSV = false
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: copiedCSV ? "checkmark" : "tablecells")
                            .font(.system(size: 11, weight: .semibold))
                        Text(copiedCSV ? L10n.t("已复制 CSV", "Copied CSV") : L10n.t("复制 CSV", "Copy CSV"))
                            .font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(copiedCSV ? palette.success : palette.textSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(palette.bgSurface2.opacity(0.75))
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    RokBotHaptics.lightClick()
                    showFullscreenReader = true
                } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.textSecondary)
                        .frame(width: 24, height: 24)
                        .background(palette.bgSurface2.opacity(0.75))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("全屏查看表格", "Open table reader"))
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(palette.tableHeaderBg)

            Rectangle()
                .fill(palette.border.opacity(0.65))
                .frame(height: 0.6)

            ScrollView(.horizontal, showsIndicators: false) {
                tableGrid
                    .equatable()
                    .padding(.trailing, 4)
                    .background(
                        GeometryReader { geo in
                            let frame = geo.frame(in: .named("table-scroll-space"))
                            Color.clear.preference(
                                key: TableScrollMetricsKey.self,
                                value: TableScrollMetricsKey.Metrics(minX: frame.minX, width: frame.width)
                            )
                        }
                    )
            }
            .coordinateSpace(name: "table-scroll-space")
            .background(
                GeometryReader { geo in
                    Color.clear
                        .onAppear {
                            if abs(geo.size.width - viewportWidth) > 1 {
                                viewportWidth = geo.size.width
                            }
                        }
                        .onChange(of: geo.size.width) { _, w in
                            if abs(w - viewportWidth) > 1 {
                                viewportWidth = w
                            }
                        }
                }
            )
            .onPreferenceChange(TableScrollMetricsKey.self) { metrics in
                if abs(metrics.minX - contentMetrics.minX) > 2 || abs(metrics.width - contentMetrics.width) > 1 {
                    contentMetrics = metrics
                }
            }

            // 26 x 4pt live bottom scroll track cue
            HStack {
                Spacer()
                let trackW: CGFloat = 26
                let thumbW = max(8, trackW * thumbRatio)
                let maxTravel = max(0, trackW - thumbW)
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(palette.textMuted.opacity(0.20))
                        .frame(width: trackW, height: 4)
                    Capsule()
                        .fill(palette.textMuted.opacity(canScrollHorizontally ? 0.68 : 0.34))
                        .frame(width: thumbW, height: 4)
                        .offset(x: maxTravel * scrollProgress)
                }
                Spacer()
            }
            .padding(.vertical, 5)
            .background(palette.bgCard)
        }
        .background(palette.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(palette.border, lineWidth: 0.7)
        )
        .sheet(isPresented: $showFullscreenReader) {
            FullscreenTableReaderSheet(
                headers: headers,
                alignments: alignments,
                rows: rows,
                markdownTable: formattedMarkdownTable,
                accentColor: accentColor
            )
        }
    }

    private var tableGrid: MarkdownTableGridView {
        MarkdownTableGridView(
            headers: headers,
            alignments: alignments,
            rows: rows,
            palette: palette,
            textColor: textColor,
            accentColor: accentColor,
            knownBots: knownBots,
            findQuery: findQuery,
            isActiveFindEntry: isActiveFindEntry,
            activeFindOccurrence: activeFindOccurrence,
            renderCell: { inlineCell($0) },
            textAlign: { textAlign(for: $0) },
            gridAlign: { gridAlign(for: $0) }
        )
    }

    private func gridAlign(for col: Int) -> HorizontalAlignment {
        guard alignments.indices.contains(col) else { return .leading }
        switch alignments[col] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    private func textAlign(for col: Int) -> Alignment {
        guard alignments.indices.contains(col) else { return .leading }
        switch alignments[col] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    private func inlineCell(_ raw: String) -> Text {
        Text(
            MarkdownInlineAttributedBuilder.build(
                markdown: raw,
                palette: palette,
                fontSize: 13,
                knownBots: knownBots,
                findQuery: findQuery,
                isActiveFindEntry: isActiveFindEntry,
                activeFindOccurrence: activeFindOccurrence
            )
        )
    }
}

private struct MarkdownTableGridView: View, Equatable {
    let headers: [String]
    let alignments: [MarkdownTableAlignment]
    let rows: [[String]]
    let palette: RokBotPalette
    let textColor: Color
    let accentColor: Color
    let knownBots: [AgentSummary]
    let findQuery: String
    let isActiveFindEntry: Bool
    let activeFindOccurrence: Int
    let renderCell: (String) -> Text
    let textAlign: (Int) -> Alignment
    let gridAlign: (Int) -> HorizontalAlignment

    nonisolated static func == (lhs: MarkdownTableGridView, rhs: MarkdownTableGridView) -> Bool {
        lhs.headers == rhs.headers
            && lhs.alignments == rhs.alignments
            && lhs.rows == rhs.rows
            && lhs.palette.isDark == rhs.palette.isDark
            && lhs.findQuery == rhs.findQuery
            && lhs.isActiveFindEntry == rhs.isActiveFindEntry
            && lhs.activeFindOccurrence == rhs.activeFindOccurrence
            && lhs.knownBots.count == rhs.knownBots.count
    }

    var body: some View {
        Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
            GridRow {
                ForEach(Array(headers.enumerated()), id: \.offset) { idx, cell in
                    renderCell(cell)
                        .font(.system(size: 13, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(palette.textPrimary)
                        .fixedSize(horizontal: cell.count <= 28, vertical: true)
                        .frame(maxWidth: cell.count > 28 ? 240 : nil, alignment: textAlign(idx))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .gridColumnAlignment(gridAlign(idx))
                }
            }
            .background(palette.tableHeaderBg)

            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                Rectangle()
                    .fill(palette.border)
                    .frame(height: 0.7)
                    .gridCellUnsizedAxes(.horizontal)

                GridRow {
                    ForEach(Array(row.enumerated()), id: \.offset) { cIdx, cell in
                        renderCell(cell)
                            .font(.system(size: 13))
                            .monospacedDigit()
                            .foregroundStyle(textColor)
                            .tint(accentColor)
                            .lineLimit(5)
                            .fixedSize(horizontal: cell.count <= 28, vertical: true)
                            .frame(maxWidth: cell.count > 28 ? 240 : nil, alignment: textAlign(cIdx))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                    }
                }
                .background(palette.bgCard)
            }
        }
    }
}

private struct FullscreenTableReaderSheet: View {
    let headers: [String]
    let alignments: [MarkdownTableAlignment]
    let rows: [[String]]
    let markdownTable: String
    let accentColor: Color

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var copied = false

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            ScrollView([.horizontal, .vertical]) {
                Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                    GridRow {
                        ForEach(Array(headers.enumerated()), id: \.offset) { idx, cell in
                            Text(cell)
                                .font(.system(size: 14, weight: .semibold))
                                .monospacedDigit()
                                .foregroundStyle(p.textPrimary)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)
                                .frame(minWidth: 90, alignment: alignFor(idx))
                        }
                    }
                    .background(p.tableHeaderBg)

                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        Rectangle()
                            .fill(p.border)
                            .frame(height: 0.7)
                            .gridCellUnsizedAxes(.horizontal)
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { cIdx, cell in
                                Text(cell)
                                    .font(.system(size: 14))
                                    .monospacedDigit()
                                    .foregroundStyle(p.textPrimary)
                                    .textSelection(.enabled)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 9)
                                    .frame(minWidth: 90, alignment: alignFor(cIdx))
                            }
                        }
                        .background(p.bgCard)
                    }
                }
                .background(p.bgCard)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(p.border, lineWidth: 0.7)
                )
                .padding(16)
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(L10n.t("表格阅读器", "Table Reader"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        RokBotHaptics.confirm()
                        UIPasteboard.general.string = markdownTable
                        copied = true
                    } label: {
                        Label(
                            copied ? L10n.t("已复制", "Copied") : L10n.t("复制表格", "Copy table"),
                            systemImage: copied ? "checkmark" : "doc.on.doc"
                        )
                    }
                }
            }
        }
    }

    private func alignFor(_ col: Int) -> Alignment {
        guard alignments.indices.contains(col) else { return .leading }
        switch alignments[col] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }
}

// MARK: - Minimal Soft-Wrapping Code Block (`quaternaryFill`, r=8, No Header, No Border, 34x34 Copy Icon)

private struct MinimalCodeBlockCard: View {
    let lang: String
    let code: String
    let isStreaming: Bool
    let palette: RokBotPalette
    var findQuery: String = ""
    var isActiveFindEntry: Bool = false
    var activeFindOccurrence: Int = 0

    @State private var copied = false
    @State private var showLineNumbers = false
    @State private var wordWrap = true

    private var codeLines: [String] {
        code.components(separatedBy: "\n")
    }

    var body: some View {
        let highlighted = highlightWithCleanroomTokenizer(code: code, lang: lang, palette: palette)
        let finalAttr = findQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? highlighted
            : RokBotFindHighlightHelper.apply(
                to: highlighted,
                query: findQuery,
                isActiveEntry: isActiveFindEntry,
                activeOccurrence: activeFindOccurrence
            )

        VStack(alignment: .leading, spacing: 0) {
            // Compact utility bar: language label + # (line numbers) + Wrap + Copy
            HStack(spacing: 6) {
                if !lang.isEmpty {
                    Text(lang.lowercased())
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(palette.textMuted)
                }
                Spacer(minLength: 0)

                Button {
                    RokBotHaptics.tick()
                    withAnimation(.spring(response: 0.22, dampingFraction: 0.8)) {
                        showLineNumbers.toggle()
                    }
                } label: {
                    Text("#")
                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                        .foregroundStyle(showLineNumbers ? palette.blueAccent : palette.textMuted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(showLineNumbers ? palette.blueAccent.opacity(0.14) : Color.clear)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("切换行号", "Toggle line numbers"))

                Button {
                    RokBotHaptics.tick()
                    withAnimation(.spring(response: 0.22, dampingFraction: 0.8)) {
                        wordWrap.toggle()
                    }
                } label: {
                    Text("Wrap")
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(wordWrap ? palette.blueAccent : palette.textMuted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(wordWrap ? palette.blueAccent.opacity(0.14) : Color.clear)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("切换自动换行", "Toggle word wrap"))

                Button {
                    RokBotHaptics.tick()
                    UIPasteboard.general.string = code
                    withAnimation(.spring(response: 0.24, dampingFraction: 0.72)) {
                        copied = true
                    }
                    Task {
                        try? await Task.sleep(nanoseconds: 1_600_000_000)
                        withAnimation(.easeOut(duration: 0.2)) {
                            copied = false
                        }
                    }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(copied ? palette.success : palette.textSecondary)
                        .contentTransition(.symbolEffect(.replace))
                        .frame(width: 28, height: 26)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? L10n.t("已复制", "Copied") : L10n.t("复制代码", "Copy code"))
            }
            .padding(.horizontal, 10)
            .padding(.top, 5)
            .padding(.bottom, 2)

            Group {
                if wordWrap {
                    codeContentView(finalAttr: finalAttr)
                } else {
                    ScrollView(.horizontal, showsIndicators: true) {
                        codeContentView(finalAttr: finalAttr)
                            .fixedSize(horizontal: true, vertical: true)
                    }
                }
            }
            .padding(.bottom, 8)
            .padding(.top, 2)
            .padding(.horizontal, 12)
        }
        .background(palette.bgCodeBlock)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    @ViewBuilder
    private func codeContentView(finalAttr: AttributedString) -> some View {
        if showLineNumbers {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .trailing, spacing: 0) {
                    ForEach(Array(codeLines.enumerated()), id: \.offset) { idx, _ in
                        Text("\(idx + 1)")
                            .font(.system(size: 14, design: .monospaced))
                            .lineSpacing(3)
                            .foregroundStyle(palette.textMuted.opacity(0.65))
                    }
                }
                .fixedSize(horizontal: true, vertical: false)

                Text(finalAttr)
                    .font(.system(size: 14, design: .monospaced))
                    .lineSpacing(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: !wordWrap, vertical: true)
            }
        } else {
            Text(finalAttr)
                .font(.system(size: 14, design: .monospaced))
                .lineSpacing(3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: !wordWrap, vertical: true)
        }
    }
}

// MARK: - Native SwiftUI Mermaid Diagram Card + Zoom Sheet (Track D1)

private struct MermaidDiagramCard: View {
    let source: String
    let diagram: MermaidDiagramGraph
    let accentColor: Color
    let palette: RokBotPalette

    @State private var copiedSource = false
    @State private var showZoomSheet = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "point.3.connected.trianglepath.dotted")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(accentColor)
                Text(diagram.kind.displayTitle)
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(palette.textSecondary)
                if !diagram.nodes.isEmpty {
                    Text("\(diagram.nodes.count) · \(diagram.edges.count)")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(palette.textMuted)
                }
                Spacer(minLength: 0)

                Button {
                    RokBotHaptics.tick()
                    UIPasteboard.general.string = source
                    withAnimation(.spring(response: 0.24, dampingFraction: 0.72)) {
                        copiedSource = true
                    }
                    Task {
                        try? await Task.sleep(nanoseconds: 1_500_000_000)
                        await MainActor.run {
                            withAnimation(.easeOut(duration: 0.2)) {
                                copiedSource = false
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: copiedSource ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 11, weight: .semibold))
                        Text(copiedSource ? L10n.t("已复制", "Copied") : L10n.t("复制源码", "Copy source"))
                            .font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(copiedSource ? palette.success : palette.textSecondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(palette.bgSurface2.opacity(0.85))
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    RokBotHaptics.lightClick()
                    showZoomSheet = true
                } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.textSecondary)
                        .frame(width: 24, height: 24)
                        .background(palette.bgSurface2.opacity(0.85))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.t("放大查看图表", "Zoom diagram"))
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(palette.bgSurface2.opacity(0.55))

            Divider()
                .overlay(palette.borderSubtle)

            if diagram.isRenderable {
                ScrollView(.horizontal, showsIndicators: false) {
                    MermaidVectorCanvas(diagram: diagram, accentColor: accentColor, palette: palette, scale: 1.0)
                        .padding(14)
                }
                .contentShape(Rectangle())
                .onTapGesture {
                    RokBotHaptics.lightClick()
                    showZoomSheet = true
                }
            } else {
                Text(source)
                    .font(.system(size: 13, design: .monospaced))
                    .foregroundStyle(palette.textSecondary)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .background(palette.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(palette.borderSubtle, lineWidth: 0.75)
        )
        .sheet(isPresented: $showZoomSheet) {
            MermaidZoomSheet(source: source, diagram: diagram, accentColor: accentColor, palette: palette)
        }
    }
}

private struct MermaidVectorCanvas: View {
    let diagram: MermaidDiagramGraph
    let accentColor: Color
    let palette: RokBotPalette
    let scale: CGFloat

    var body: some View {
        let layout = computeLayout()
        ZStack(alignment: .topLeading) {
            Canvas { ctx, _ in
                for edge in diagram.edges {
                    guard let fromRect = layout.frames[edge.fromId],
                          let toRect = layout.frames[edge.toId] else { continue }
                    let start = CGPoint(x: fromRect.midX, y: diagram.direction == .leftToRight && diagram.kind == .flowchart ? fromRect.midY : fromRect.maxY)
                    let end = CGPoint(x: toRect.midX, y: diagram.direction == .leftToRight && diagram.kind == .flowchart ? toRect.midY : toRect.minY)
                    let p0: CGPoint
                    let p1: CGPoint
                    if diagram.kind == .sequence {
                        let rowY = fromRect.maxY + CGFloat(edge.index) * 44.0 * scale + 26.0 * scale
                        p0 = CGPoint(x: fromRect.midX, y: rowY)
                        p1 = CGPoint(x: toRect.midX, y: rowY)
                    } else if diagram.direction == .leftToRight {
                        p0 = CGPoint(x: fromRect.maxX, y: fromRect.midY)
                        p1 = CGPoint(x: toRect.minX, y: toRect.midY)
                    } else {
                        p0 = start
                        p1 = end
                    }

                    var path = Path()
                    path.move(to: p0)
                    if diagram.kind == .sequence {
                        path.addLine(to: p1)
                    } else {
                        let midY = (p0.y + p1.y) / 2
                        let midX = (p0.x + p1.x) / 2
                        if diagram.direction == .leftToRight {
                            path.addCurve(to: p1, control1: CGPoint(x: midX, y: p0.y), control2: CGPoint(x: midX, y: p1.y))
                        } else {
                            path.addCurve(to: p1, control1: CGPoint(x: p0.x, y: midY), control2: CGPoint(x: p1.x, y: midY))
                        }
                    }

                    let style = edge.isDashed
                        ? StrokeStyle(lineWidth: 1.5 * scale, dash: [5 * scale, 4 * scale])
                        : StrokeStyle(lineWidth: 1.5 * scale)
                    ctx.stroke(path, with: .color(accentColor.opacity(0.85)), style: style)

                    // Arrowhead
                    let angle = atan2(p1.y - p0.y, p1.x - p0.x)
                    let arrowLen: CGFloat = 7.0 * scale
                    var head = Path()
                    head.move(to: p1)
                    head.addLine(to: CGPoint(x: p1.x - arrowLen * cos(angle - .pi / 6), y: p1.y - arrowLen * sin(angle - .pi / 6)))
                    head.move(to: p1)
                    head.addLine(to: CGPoint(x: p1.x - arrowLen * cos(angle + .pi / 6), y: p1.y - arrowLen * sin(angle + .pi / 6)))
                    ctx.stroke(head, with: .color(accentColor), style: StrokeStyle(lineWidth: 1.6 * scale, lineCap: .round))
                }

                // Sequence lifelines
                if diagram.kind == .sequence {
                    let bottomY = layout.size.height - 8 * scale
                    for node in diagram.nodes {
                        guard let rect = layout.frames[node.id] else { continue }
                        var lifeline = Path()
                        lifeline.move(to: CGPoint(x: rect.midX, y: rect.maxY))
                        lifeline.addLine(to: CGPoint(x: rect.midX, y: bottomY))
                        ctx.stroke(lifeline, with: .color(palette.border), style: StrokeStyle(lineWidth: 1.0 * scale, dash: [4 * scale, 4 * scale]))
                    }
                }
            }
            .frame(width: layout.size.width, height: layout.size.height)

            // Vector Node Shapes
            ForEach(diagram.nodes) { node in
                if let rect = layout.frames[node.id] {
                    nodeView(node, size: rect.size)
                        .position(x: rect.midX, y: rect.midY)
                }
            }

            // Edge Labels
            ForEach(diagram.edges) { edge in
                if let label = edge.label, !label.isEmpty,
                   let fromRect = layout.frames[edge.fromId],
                   let toRect = layout.frames[edge.toId] {
                    let pos: CGPoint = {
                        if diagram.kind == .sequence {
                            let rowY = fromRect.maxY + CGFloat(edge.index) * 44.0 * scale + 15.0 * scale
                            return CGPoint(x: (fromRect.midX + toRect.midX) / 2, y: rowY)
                        }
                        return CGPoint(x: (fromRect.midX + toRect.midX) / 2, y: (fromRect.midY + toRect.midY) / 2)
                    }()
                    Text(label)
                        .font(.system(size: 10.5 * scale, weight: .medium))
                        .foregroundStyle(palette.textSecondary)
                        .padding(.horizontal, 6 * scale)
                        .padding(.vertical, 2 * scale)
                        .background(palette.bgPaper.opacity(0.92))
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(palette.borderSubtle, lineWidth: 0.6))
                        .position(pos)
                }
            }
        }
        .frame(width: layout.size.width, height: layout.size.height)
    }

    @ViewBuilder
    private func nodeView(_ node: MermaidNode, size: CGSize) -> some View {
        let corner: CGFloat = {
            switch node.shape {
            case .circle: return min(size.width, size.height) / 2
            case .round: return 14 * scale
            case .diamond: return 6 * scale
            case .database, .rect: return 9 * scale
            }
        }()
        Text(node.label)
            .font(.system(size: 12.5 * scale, weight: .semibold))
            .foregroundStyle(palette.textPrimary)
            .multilineTextAlignment(.center)
            .lineLimit(2)
            .padding(.horizontal, 10 * scale)
            .padding(.vertical, 6 * scale)
            .frame(width: size.width, height: size.height)
            .background(palette.bgSurface2)
            .clipShape(RoundedRectangle(cornerRadius: corner, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: corner, style: .continuous)
                    .stroke(node.shape == .diamond ? accentColor : palette.border, lineWidth: node.shape == .diamond ? 1.4 : 1.0)
            )
    }

    private func computeLayout() -> (frames: [String: CGRect], size: CGSize) {
        let nodeW: CGFloat = 132 * scale
        let nodeH: CGFloat = 44 * scale
        let gapX: CGFloat = 42 * scale
        let gapY: CGFloat = 44 * scale

        var frames: [String: CGRect] = [:]
        if diagram.kind == .sequence {
            for (idx, node) in diagram.nodes.enumerated() {
                let x = CGFloat(idx) * (nodeW + gapX) + 8 * scale
                frames[node.id] = CGRect(x: x, y: 8 * scale, width: nodeW, height: nodeH)
            }
            let totalW = max(240 * scale, CGFloat(diagram.nodes.count) * (nodeW + gapX) - gapX + 16 * scale)
            let totalH = max(140 * scale, nodeH + 36 * scale + CGFloat(max(1, diagram.edges.count)) * 44 * scale)
            return (frames, CGSize(width: totalW, height: totalH))
        }

        if diagram.direction == .leftToRight {
            for (idx, node) in diagram.nodes.enumerated() {
                let col = idx
                let row = idx % 2
                let x = CGFloat(col) * (nodeW + gapX) + 8 * scale
                let y = CGFloat(row) * (nodeH + 22 * scale) + 12 * scale
                frames[node.id] = CGRect(x: x, y: y, width: nodeW, height: nodeH)
            }
            let totalW = max(240 * scale, CGFloat(diagram.nodes.count) * (nodeW + gapX) - gapX + 16 * scale)
            let totalH = diagram.nodes.count > 1 ? (nodeH * 2 + 46 * scale) : (nodeH + 24 * scale)
            return (frames, CGSize(width: totalW, height: totalH))
        }

        // Top-to-bottom flowchart/state layout (2 columns when branching)
        for (idx, node) in diagram.nodes.enumerated() {
            let y = CGFloat(idx) * (nodeH + gapY) + 8 * scale
            let xOffset: CGFloat = (idx % 2 == 1 && diagram.nodes.count > 2) ? 28 * scale : 8 * scale
            frames[node.id] = CGRect(x: xOffset, y: y, width: nodeW, height: nodeH)
        }
        let maxX = frames.values.map(\.maxX).max() ?? nodeW
        let totalW = max(240 * scale, maxX + 16 * scale)
        let totalH = max(110 * scale, CGFloat(diagram.nodes.count) * (nodeH + gapY) - gapY + 16 * scale)
        return (frames, CGSize(width: totalW, height: totalH))
    }
}

private struct MermaidZoomSheet: View {
    let source: String
    let diagram: MermaidDiagramGraph
    let accentColor: Color
    let palette: RokBotPalette
    @Environment(\.dismiss) private var dismiss
    @State private var zoomScale: CGFloat = 1.25
    @State private var showSource = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if showSource {
                    ScrollView {
                        Text(source)
                            .font(.system(size: 13.5, design: .monospaced))
                            .foregroundStyle(palette.textPrimary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(16)
                            .textSelection(.enabled)
                    }
                } else {
                    ScrollView([.horizontal, .vertical]) {
                        MermaidVectorCanvas(
                            diagram: diagram,
                            accentColor: accentColor,
                            palette: palette,
                            scale: zoomScale
                        )
                        .padding(24)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }

                Divider()
                HStack(spacing: 12) {
                    Button {
                        RokBotHaptics.tick()
                        zoomScale = max(0.8, zoomScale - 0.25)
                    } label: {
                        Image(systemName: "minus.magnifyingglass")
                    }
                    Text("\(Int((zoomScale * 100).rounded()))%")
                        .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(palette.textSecondary)
                    Button {
                        RokBotHaptics.tick()
                        zoomScale = min(2.5, zoomScale + 0.25)
                    } label: {
                        Image(systemName: "plus.magnifyingglass")
                    }
                    Spacer()
                    Button(showSource ? L10n.t("查看图表", "View Diagram") : L10n.t("查看源码", "View Source")) {
                        RokBotHaptics.tick()
                        showSource.toggle()
                    }
                    .font(.system(size: 13, weight: .semibold))
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(palette.bgSurface2)
            }
            .background(palette.bgPaper.ignoresSafeArea())
            .navigationTitle(diagram.kind.displayTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
            }
        }
    }
}
