import CoreGraphics
import Foundation

// MARK: - Cleanroom Markdown Block Parser

public enum MarkdownTableAlignment: String, Sendable, Equatable {
    case leading
    case center
    case trailing
}

public struct MarkdownTaskItem: Sendable, Equatable {
    public var isChecked: Bool
    public var content: String

    public init(isChecked: Bool, content: String) {
        self.isChecked = isChecked
        self.content = content
    }
}

public struct MarkdownNestedListItem: Sendable, Equatable, Identifiable {
    public var id: Int
    public var indentLevel: Int
    public var isOrdered: Bool
    public var number: Int?
    public var isTask: Bool
    public var isChecked: Bool
    public var content: String

    public init(
        id: Int,
        indentLevel: Int,
        isOrdered: Bool,
        number: Int? = nil,
        isTask: Bool = false,
        isChecked: Bool = false,
        content: String
    ) {
        self.id = id
        self.indentLevel = indentLevel
        self.isOrdered = isOrdered
        self.number = number
        self.isTask = isTask
        self.isChecked = isChecked
        self.content = content
    }
}

public enum MarkdownBlockSegment: Identifiable, Sendable, Equatable {
    case prose(id: String, blocks: [MarkdownBlock])
    case table(id: String, headers: [String], alignments: [MarkdownTableAlignment], rows: [[String]])

    public var id: String {
        switch self {
        case .prose(let id, _): return id
        case .table(let id, _, _, _): return id
        }
    }
}

public enum MarkdownBlock: Identifiable, Sendable, Equatable {
    case heading(id: Int, level: Int, content: String)
    case paragraph(id: Int, content: String)
    case bulletList(id: Int, items: [String])
    case orderedList(id: Int, items: [MarkdownOrderedItem])
    case nestedList(id: Int, items: [MarkdownNestedListItem])
    case taskList(id: Int, items: [MarkdownTaskItem])
    case quote(id: Int, content: String)
    case code(id: Int, lang: String, content: String, isUnclosed: Bool)
    case mermaid(id: Int, source: String, diagram: MermaidDiagramGraph)
    case math(id: Int, content: String, isUnclosed: Bool)
    case thinking(id: Int, content: String, isUnclosed: Bool)
    case table(id: Int, headers: [String], alignments: [MarkdownTableAlignment], rows: [[String]])
    case thematicBreak(id: Int)

    public var id: Int {
        switch self {
        case .heading(let id, _, _),
             .paragraph(let id, _),
             .bulletList(let id, _),
             .orderedList(let id, _),
             .nestedList(let id, _),
             .taskList(let id, _),
             .quote(let id, _),
             .code(let id, _, _, _),
             .mermaid(let id, _, _),
             .math(let id, _, _),
             .thinking(let id, _, _),
             .table(let id, _, _, _),
             .thematicBreak(let id):
            return id
        }
    }
}

public struct MarkdownOrderedItem: Sendable, Equatable {
    public var number: Int
    public var content: String

    public init(number: Int, content: String) {
        self.number = number
        self.content = content
    }
}

private final class MarkdownBlockCacheBox: NSObject {
    let source: String
    let blocks: [MarkdownBlock]
    init(source: String, blocks: [MarkdownBlock]) {
        self.source = source
        self.blocks = blocks
    }
}

private final class MarkdownSegmentCacheBox: NSObject {
    let source: String
    let segments: [MarkdownBlockSegment]
    init(source: String, segments: [MarkdownBlockSegment]) {
        self.source = source
        self.segments = segments
    }
}

private final class MarkdownParseCache: @unchecked Sendable {
    private let cache: NSCache<NSString, MarkdownBlockCacheBox> = {
        let c = NSCache<NSString, MarkdownBlockCacheBox>()
        c.countLimit = 256
        return c
    }()
    private let segmentCache: NSCache<NSString, MarkdownSegmentCacheBox> = {
        let c = NSCache<NSString, MarkdownSegmentCacheBox>()
        c.countLimit = 256
        return c
    }()

    private func compactKey(_ raw: String) -> NSString {
        "\(raw.count):\(MarkdownBlockParser.fastHash64(raw))" as NSString
    }

    func get(_ raw: String) -> [MarkdownBlock]? {
        let key = compactKey(raw)
        guard let box = cache.object(forKey: key), box.source == raw else { return nil }
        return box.blocks
    }

    func set(_ blocks: [MarkdownBlock], for raw: String) {
        let key = compactKey(raw)
        cache.setObject(MarkdownBlockCacheBox(source: raw, blocks: blocks), forKey: key)
    }

    func getSegments(_ raw: String) -> [MarkdownBlockSegment]? {
        let key = compactKey(raw)
        guard let box = segmentCache.object(forKey: key), box.source == raw else { return nil }
        return box.segments
    }

    func setSegments(_ segments: [MarkdownBlockSegment], for raw: String) {
        let key = compactKey(raw)
        segmentCache.setObject(MarkdownSegmentCacheBox(source: raw, segments: segments), forKey: key)
    }
}

public enum MarkdownBlockParser {
    private static let parseCache = MarkdownParseCache()

    /// Fast deterministic 64-bit FNV-1a hash for compact cache keys (avoids embedding 12KB+ strings in NSString keys).
    public static func fastHash64(_ text: String) -> UInt64 {
        var hash: UInt64 = 14695981039346656037
        for b in text.utf8 {
            hash ^= UInt64(b)
            hash &*= 1099511628211
        }
        return hash
    }

    public static func parse(_ raw: String, cacheable: Bool = true) -> [MarkdownBlock] {
        if cacheable, let cached = parseCache.get(raw) {
            return cached
        }
        let parsed = parseUncached(raw)
        if cacheable {
            parseCache.set(parsed, for: raw)
        }
        return parsed
    }

    /// Pre-warms block and segment caches off the main thread for recently loaded non-streaming messages.
    public static func prewarmBlocks(for contents: [String], maxItems: Int = 60) {
        guard !contents.isEmpty else { return }
        for text in contents.prefix(maxItems) {
            guard !text.isEmpty, text.count <= 24_000 else { continue }
            _ = segmentBlocks(from: text, cacheable: true)
        }
    }

    /// Segments parsed blocks into ordered prose runs and standalone tables so tables stay in exact document position.
    public static func segmentBlocks(from raw: String, cacheable: Bool = true) -> [MarkdownBlockSegment] {
        if cacheable, let cached = parseCache.getSegments(raw) {
            return cached
        }
        let blocks = parse(raw, cacheable: cacheable)
        var segments: [MarkdownBlockSegment] = []
        var currentProse: [MarkdownBlock] = []
        var runIdx = 0

        func flushProse() {
            guard !currentProse.isEmpty else { return }
            segments.append(.prose(id: "prose-\(runIdx)-\(currentProse[0].id)", blocks: currentProse))
            runIdx += 1
            currentProse.removeAll(keepingCapacity: true)
        }

        for block in blocks {
            if case .table(let tid, let headers, let alignments, let rows) = block {
                flushProse()
                segments.append(.table(id: "table-\(tid)", headers: headers, alignments: alignments, rows: rows))
            } else {
                currentProse.append(block)
            }
        }
        flushProse()
        if cacheable {
            parseCache.setSegments(segments, for: raw)
        }
        return segments
    }

    private static let thinkXMLTags = [
        "think",
        "thinking",
        "thought",
        "reasoning",
        "antthinking",
        "inner_monologue",
        "reflection",
        "scratchpad",
    ]
    private static let thinkSpecialDelimiters: [(String, String)] = [
        ("<|thought|>", "<|/thought|>"),
        ("<|think|>", "<|/think|>"),
        ("<|begin_of_thought|>", "<|end_of_thought|>"),
    ]
    private static let maxThinkOpenTagLen = 64

    /// Strips reasoning blocks outside Markdown code fences and inline backtick spans,
    /// including unclosed streaming blocks and prefill-opened orphan leading closing tags.
    public static func stripThinkingTags(_ raw: String) -> String {
        guard !raw.isEmpty, raw.contains("<") else { return raw }
        let chars = Array(raw)
        let n = chars.count
        var out = ""
        out.reserveCapacity(n)
        var i = 0
        var inFenceChar: Character? = nil
        var inFenceLen = 0
        var inlineBackticks = 0
        var atLineStart = true
        var seenClosedBlock = false

        func isAttrWs(_ c: Character) -> Bool {
            c == " " || c == "\t" || c == "\r" || c == "\n"
        }

        func sliceLower(_ start: Int, _ count: Int) -> String {
            let end = min(n, start + count)
            return String(chars[start..<end]).lowercased()
        }

        func matchOpen(_ start: Int) -> (Int, String)? {
            let window = sliceLower(start, maxThinkOpenTagLen)
            for (open, close) in thinkSpecialDelimiters {
                if window.hasPrefix(open) {
                    return (start + open.count, close)
                }
            }
            guard start + 2 < n, chars[start] == "<", chars[start + 1] != "/" else { return nil }
            for tag in thinkXMLTags {
                let prefix = "<\(tag)"
                guard window.hasPrefix(prefix) else { continue }
                let after = start + prefix.count
                guard after < n else { return nil }
                if chars[after] == ">" {
                    return (after + 1, "</\(tag)>")
                }
                guard isAttrWs(chars[after]) else { continue }
                let limit = min(n, start + maxThinkOpenTagLen)
                var p = after + 1
                while p < limit {
                    if chars[p] == "<" { return nil }
                    if chars[p] == ">" { return (p + 1, "</\(tag)>") }
                    p += 1
                }
                return nil
            }
            return nil
        }

        func matchClose(_ start: Int) -> Int? {
            let window = sliceLower(start, maxThinkOpenTagLen)
            for (_, close) in thinkSpecialDelimiters {
                if window.hasPrefix(close) {
                    return start + close.count
                }
            }
            guard start + 3 < n, chars[start] == "<", chars[start + 1] == "/" else { return nil }
            for tag in thinkXMLTags {
                let stem = "</\(tag)"
                guard window.hasPrefix(stem) else { continue }
                var p = start + stem.count
                while p < n && isAttrWs(chars[p]) { p += 1 }
                if p < n && chars[p] == ">" { return p + 1 }
            }
            return nil
        }

        func findClose(_ from: Int, _ closeTag: String) -> (Int, Int)? {
            let lowerClose = closeTag.lowercased()
            let closeChars = Array(lowerClose)
            if lowerClose.hasPrefix("<|") {
                var idx = from
                while idx + closeChars.count <= n {
                    if chars[idx] == "<" && sliceLower(idx, closeChars.count) == lowerClose {
                        return (idx, idx + closeChars.count)
                    }
                    idx += 1
                }
                return nil
            }
            let stem = String(lowerClose.dropLast())
            let stemLen = stem.count
            var idx = from
            while idx + stemLen < n {
                if chars[idx] == "<" && sliceLower(idx, stemLen) == stem {
                    var p = idx + stemLen
                    while p < n && isAttrWs(chars[p]) { p += 1 }
                    if p < n && chars[p] == ">" { return (idx, p + 1) }
                }
                idx += 1
            }
            return nil
        }

        while i < n {
            if atLineStart {
                var ws = i
                while ws < n && (chars[ws] == " " || chars[ws] == "\t") && ws - i < 3 { ws += 1 }
                if ws < n && (chars[ws] == "`" || chars[ws] == "~") {
                    let fc = chars[ws]
                    var fe = ws
                    while fe < n && chars[fe] == fc { fe += 1 }
                    let flen = fe - ws
                    if flen >= 3 {
                        var lineEnd = fe
                        while lineEnd < n && chars[lineEnd] != "\n" { lineEnd += 1 }
                        if lineEnd < n { lineEnd += 1 }
                        let trailing = String(chars[fe..<lineEnd]).trimmingCharacters(in: .whitespacesAndNewlines)
                        if inFenceChar == nil {
                            inFenceChar = fc
                            inFenceLen = flen
                            inlineBackticks = 0
                        } else if inFenceChar == fc && flen >= inFenceLen && trailing.isEmpty {
                            inFenceChar = nil
                            inFenceLen = 0
                        }
                        out.append(contentsOf: chars[i..<lineEnd])
                        i = lineEnd
                        atLineStart = true
                        continue
                    }
                }
            }

            let ch = chars[i]
            if inFenceChar != nil {
                out.append(ch)
                atLineStart = ch == "\n" || ch == "\r"
                i += 1
                continue
            }

            if ch == "`" {
                var end = i
                while end < n && chars[end] == "`" { end += 1 }
                let count = end - i
                if inlineBackticks == 0 { inlineBackticks = count }
                else if inlineBackticks == count { inlineBackticks = 0 }
                out.append(contentsOf: chars[i..<end])
                atLineStart = false
                i = end
                continue
            }

            if inlineBackticks == 0 && ch == "<" {
                if let (contentStart, closeTag) = matchOpen(i) {
                    if let (_, closeEnd) = findClose(contentStart, closeTag) {
                        seenClosedBlock = true
                        var nextIdx = closeEnd
                        while nextIdx < n && isAttrWs(chars[nextIdx]) {
                            if !out.isEmpty && out.last != "\n" { break }
                            nextIdx += 1
                        }
                        i = nextIdx
                        atLineStart = out.isEmpty || out.last == "\n"
                    } else {
                        i = n
                    }
                    continue
                }
                if let closeEnd = matchClose(i) {
                    var nextIdx = closeEnd
                    if !seenClosedBlock {
                        out = ""
                        seenClosedBlock = true
                        inFenceChar = nil
                        inFenceLen = 0
                        inlineBackticks = 0
                        while nextIdx < n && isAttrWs(chars[nextIdx]) {
                            nextIdx += 1
                        }
                        atLineStart = true
                    }
                    i = nextIdx
                    continue
                }
            }

            out.append(ch)
            atLineStart = ch == "\n" || ch == "\r"
            i += 1
        }

        while let first = out.first, first == "\r" || first == "\n" {
            out.removeFirst()
        }
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func parseUncached(_ raw: String) -> [MarkdownBlock] {
        let stripped = stripThinkingTags(raw)
        let normalized = stripped.replacingOccurrences(of: "\r\n", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        var blocks: [MarkdownBlock] = []
        var idx = 0
        var nextId = 0
        var paraBuffer: [String] = []

        func flushParagraph() {
            let joined = paraBuffer.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !joined.isEmpty {
                blocks.append(.paragraph(id: nextId, content: joined))
                nextId += 1
            }
            paraBuffer.removeAll(keepingCapacity: true)
        }

        while idx < lines.count {
            let line = lines[idx]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            // 1. Fenced code block (supports ``` and ~~~, closed or streaming unclosed)
            if let fence = parseFencePrefix(trimmed) {
                flushParagraph()
                let lang = String(trimmed.dropFirst(fence.count)).trimmingCharacters(in: .whitespaces)
                var codeLines: [String] = []
                idx += 1
                var closed = false
                while idx < lines.count {
                    let candidate = lines[idx].trimmingCharacters(in: .whitespaces)
                    if candidate.hasPrefix(fence), candidate.dropFirst(fence.count).trimmingCharacters(in: .whitespaces).isEmpty {
                        idx += 1
                        closed = true
                        break
                    }
                    codeLines.append(lines[idx])
                    idx += 1
                }
                let body = codeLines.joined(separator: "\n")
                if closed && lang.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "mermaid" {
                    let graph = MermaidDiagramParser.parse(body)
                    blocks.append(.mermaid(id: nextId, source: body, diagram: graph))
                } else {
                    blocks.append(.code(
                        id: nextId,
                        lang: lang,
                        content: body,
                        isUnclosed: !closed
                    ))
                }
                nextId += 1
                continue
            }

            // 3. Display math block ($$ ... $$, single-line or multi-line, closed or streaming unclosed)
            if trimmed.hasPrefix("$$") {
                flushParagraph()
                let afterOpen = String(trimmed.dropFirst(2))
                if let closeRange = afterOpen.range(of: "$$"), !afterOpen.trimmingCharacters(in: .whitespaces).isEmpty {
                    let body = String(afterOpen[..<closeRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                    blocks.append(.math(id: nextId, content: body, isUnclosed: false))
                    nextId += 1
                    idx += 1
                    continue
                }
                var mathLines: [String] = []
                let firstRemainder = afterOpen.trimmingCharacters(in: .whitespaces)
                if !firstRemainder.isEmpty {
                    mathLines.append(firstRemainder)
                }
                idx += 1
                var closed = false
                while idx < lines.count {
                    let candidate = lines[idx].trimmingCharacters(in: .whitespaces)
                    if candidate == "$$" {
                        closed = true
                        idx += 1
                        break
                    }
                    if candidate.hasSuffix("$$") && candidate.count >= 2 {
                        let bodyPart = String(candidate.dropLast(2)).trimmingCharacters(in: .whitespaces)
                        if !bodyPart.isEmpty {
                            mathLines.append(bodyPart)
                        }
                        closed = true
                        idx += 1
                        break
                    }
                    mathLines.append(lines[idx])
                    idx += 1
                }
                blocks.append(.math(
                    id: nextId,
                    content: mathLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines),
                    isUnclosed: !closed
                ))
                nextId += 1
                continue
            }

            // 4. Thematic break (---, ***, ___)
            if isThematicBreak(trimmed) {
                flushParagraph()
                blocks.append(.thematicBreak(id: nextId))
                nextId += 1
                idx += 1
                continue
            }

            // 5. ATX Heading (# ... ######)
            if let heading = parseHeading(trimmed) {
                flushParagraph()
                blocks.append(.heading(id: nextId, level: heading.level, content: heading.text))
                nextId += 1
                idx += 1
                continue
            }

            // 6. GFM Table (header row + separator row)
            if trimmed.contains("|"), idx + 1 < lines.count,
               let alignments = parseTableSeparator(lines[idx + 1]) {
                flushParagraph()
                let headers = splitTableCells(trimmed)
                let colCount = max(headers.count, alignments.count)
                let normalizedHeaders = padRow(headers, to: colCount)
                let normalizedAlignments = padAlignments(alignments, to: colCount)
                idx += 2
                var rows: [[String]] = []
                while idx < lines.count {
                    let rowLine = lines[idx].trimmingCharacters(in: .whitespaces)
                    if rowLine.isEmpty || !rowLine.contains("|") { break }
                    rows.append(padRow(splitTableCells(rowLine), to: colCount))
                    idx += 1
                }
                blocks.append(.table(id: nextId, headers: normalizedHeaders, alignments: normalizedAlignments, rows: rows))
                nextId += 1
                continue
            }

            // 7. Blockquote (> ...)
            if trimmed.hasPrefix(">") {
                flushParagraph()
                var qLines: [String] = []
                while idx < lines.count {
                    let qt = lines[idx].trimmingCharacters(in: .whitespaces)
                    guard qt.hasPrefix(">") else { break }
                    let body = qt.dropFirst()
                    qLines.append(body.hasPrefix(" ") ? String(body.dropFirst()) : String(body))
                    idx += 1
                }
                blocks.append(.quote(id: nextId, content: qLines.joined(separator: "\n")))
                nextId += 1
                continue
            }

            // 8. Lists (Task list, Bullet list, Ordered list, with nested indent support)
            if parseAnyListLine(line) != nil {
                flushParagraph()
                var rawItems: [MarkdownNestedListItem] = []
                var itemId = 0
                while idx < lines.count, let parsedItem = parseAnyListLine(lines[idx], id: itemId) {
                    rawItems.append(parsedItem)
                    itemId += 1
                    idx += 1
                }
                let hasNesting = rawItems.contains { $0.indentLevel > 0 }
                let hasMixedKinds = Set(rawItems.map { ($0.isOrdered ? 2 : 0) + ($0.isTask ? 1 : 0) }).count > 1
                if !hasNesting && !hasMixedKinds, let first = rawItems.first {
                    if first.isTask {
                        blocks.append(.taskList(
                            id: nextId,
                            items: rawItems.map { MarkdownTaskItem(isChecked: $0.isChecked, content: $0.content) }
                        ))
                    } else if first.isOrdered {
                        blocks.append(.orderedList(
                            id: nextId,
                            items: rawItems.enumerated().map { MarkdownOrderedItem(number: $0.element.number ?? ($0.offset + 1), content: $0.element.content) }
                        ))
                    } else {
                        blocks.append(.bulletList(id: nextId, items: rawItems.map(\.content)))
                    }
                } else {
                    blocks.append(.nestedList(id: nextId, items: rawItems))
                }
                nextId += 1
                continue
            }

            // 11. Blank line or paragraph continuation
            if trimmed.isEmpty {
                flushParagraph()
            } else {
                paraBuffer.append(line)
            }
            idx += 1
        }

        flushParagraph()
        return blocks
    }

    private static func parseFencePrefix(_ trimmed: String) -> String? {
        if trimmed.hasPrefix("```") {
            let ticks = String(trimmed.prefix(while: { $0 == "`" }))
            return ticks.count >= 3 ? ticks : nil
        }
        if trimmed.hasPrefix("~~~") {
            let tildes = String(trimmed.prefix(while: { $0 == "~" }))
            return tildes.count >= 3 ? tildes : nil
        }
        return nil
    }

    private static func isThematicBreak(_ trimmed: String) -> Bool {
        let stripped = trimmed.filter { !$0.isWhitespace }
        guard stripped.count >= 3 else { return false }
        return stripped.allSatisfy { $0 == "-" } || stripped.allSatisfy { $0 == "*" } || stripped.allSatisfy { $0 == "_" }
    }

    private static func parseHeading(_ trimmed: String) -> (level: Int, text: String)? {
        guard trimmed.hasPrefix("#") else { return nil }
        let hashes = trimmed.prefix(while: { $0 == "#" })
        guard (1...6).contains(hashes.count) else { return nil }
        let rest = trimmed.dropFirst(hashes.count)
        guard rest.first == " " || rest.first == "\t" else { return nil }
        let text = rest.trimmingCharacters(in: .whitespaces)
        return (hashes.count, text)
    }

    private static func isBulletLine(_ trimmed: String) -> Bool {
        trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("+ ")
    }

    private static func parseTaskListLine(_ trimmed: String) -> MarkdownTaskItem? {
        guard isBulletLine(trimmed) else { return nil }
        let rest = String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespaces)
        if rest.hasPrefix("[ ] ") || rest == "[ ]" {
            let content = rest.count > 4 ? String(rest.dropFirst(4)).trimmingCharacters(in: .whitespaces) : ""
            return MarkdownTaskItem(isChecked: false, content: content)
        }
        if rest.hasPrefix("[x] ") || rest.hasPrefix("[X] ") || rest == "[x]" || rest == "[X]" {
            let content = rest.count > 4 ? String(rest.dropFirst(4)).trimmingCharacters(in: .whitespaces) : ""
            return MarkdownTaskItem(isChecked: true, content: content)
        }
        return nil
    }

    private static func leadingIndentLevel(_ line: String) -> Int {
        var spaces = 0
        for ch in line {
            if ch == " " {
                spaces += 1
            } else if ch == "\t" {
                spaces += 2
            } else {
                break
            }
        }
        return min(6, spaces / 2)
    }

    private static func parseAnyListLine(_ line: String, id: Int = 0) -> MarkdownNestedListItem? {
        let indent = leadingIndentLevel(line)
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if let task = parseTaskListLine(trimmed) {
            return MarkdownNestedListItem(
                id: id,
                indentLevel: indent,
                isOrdered: false,
                number: nil,
                isTask: true,
                isChecked: task.isChecked,
                content: task.content
            )
        }
        if isBulletLine(trimmed) {
            return MarkdownNestedListItem(
                id: id,
                indentLevel: indent,
                isOrdered: false,
                number: nil,
                isTask: false,
                isChecked: false,
                content: String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespaces)
            )
        }
        if let ord = parseOrderedListLine(trimmed) {
            return MarkdownNestedListItem(
                id: id,
                indentLevel: indent,
                isOrdered: true,
                number: ord.number,
                isTask: false,
                isChecked: false,
                content: ord.content
            )
        }
        return nil
    }

    private static func parseOrderedListLine(_ trimmed: String) -> MarkdownOrderedItem? {
        let digits = trimmed.prefix(while: { $0.isNumber })
        guard !digits.isEmpty, let num = Int(digits) else { return nil }
        let rest = trimmed.dropFirst(digits.count)
        guard rest.hasPrefix(". ") || rest.hasPrefix(") ") else { return nil }
        let content = String(rest.dropFirst(2)).trimmingCharacters(in: .whitespaces)
        return MarkdownOrderedItem(number: num, content: content)
    }

    private static func parseTableSeparator(_ line: String) -> [MarkdownTableAlignment]? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.contains("|") && trimmed.contains("-") else { return nil }
        let cells = splitTableCells(trimmed)
        guard !cells.isEmpty else { return nil }
        var alignments: [MarkdownTableAlignment] = []
        for cell in cells {
            let c = cell.trimmingCharacters(in: .whitespaces)
            guard !c.isEmpty else { return nil }
            let startsColon = c.hasPrefix(":")
            let endsColon = c.hasSuffix(":")
            let inner = c.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            guard inner.count >= 1, inner.allSatisfy({ $0 == "-" }) else { return nil }
            if startsColon && endsColon {
                alignments.append(.center)
            } else if endsColon {
                alignments.append(.trailing)
            } else {
                alignments.append(.leading)
            }
        }
        return alignments
    }

    private static func splitTableCells(_ line: String) -> [String] {
        var s = line.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("|") { s.removeFirst() }
        if s.hasSuffix("|") && !s.hasSuffix("\\|") { s.removeLast() }

        var cells: [String] = []
        var current = ""
        var idx = s.startIndex
        var codeFenceLen = 0

        while idx < s.endIndex {
            let ch = s[idx]
            if ch == "\\" {
                let nextIdx = s.index(after: idx)
                if nextIdx < s.endIndex {
                    let nextCh = s[nextIdx]
                    if codeFenceLen == 0 && nextCh == "|" {
                        current.append("|")
                        idx = s.index(after: nextIdx)
                        continue
                    }
                    if codeFenceLen == 0 && nextCh == "\\" {
                        current.append("\\")
                        idx = s.index(after: nextIdx)
                        continue
                    }
                }
                current.append(ch)
                idx = nextIdx
                continue
            }

            if ch == "`" {
                var runEnd = idx
                var runCount = 0
                while runEnd < s.endIndex, s[runEnd] == "`" {
                    runCount += 1
                    runEnd = s.index(after: runEnd)
                }
                if codeFenceLen == 0 {
                    codeFenceLen = runCount
                } else if runCount == codeFenceLen {
                    codeFenceLen = 0
                }
                current.append(contentsOf: s[idx..<runEnd])
                idx = runEnd
                continue
            }

            if ch == "|" && codeFenceLen == 0 {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current.removeAll(keepingCapacity: true)
                idx = s.index(after: idx)
                continue
            }

            current.append(ch)
            idx = s.index(after: idx)
        }

        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }

    private static func padRow(_ cells: [String], to count: Int) -> [String] {
        if cells.count >= count { return Array(cells.prefix(count)) }
        return cells + Array(repeating: "", count: count - cells.count)
    }

    private static func padAlignments(_ align: [MarkdownTableAlignment], to count: Int) -> [MarkdownTableAlignment] {
        if align.count >= count { return Array(align.prefix(count)) }
        return align + Array(repeating: .leading, count: count - align.count)
    }
}

// MARK: - ProseMirror RichText JSON Parser

public enum ProseMirrorRichTextParser {
    public static func parseIfJSON(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("{"), trimmed.contains("\"doc\""),
              let data = trimmed.data(using: .utf8),
              let json = try? JSONValue.decode(data),
              json["type"]?.string == "doc" else {
            return nil
        }
        let md = toMarkdown(json)
        return md.isEmpty ? nil : md
    }

    public static func toMarkdown(_ doc: JSONValue) -> String {
        guard let content = doc["content"]?.array else {
            return doc["text"]?.string ?? ""
        }
        return renderBlocks(content).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func renderBlocks(_ nodes: [JSONValue], listDepth: Int = 0) -> String {
        var out: [String] = []
        for node in nodes {
            let type = node["type"]?.string ?? ""
            switch type {
            case "paragraph":
                let text = renderInline(node["content"]?.array ?? [])
                out.append(text)
            case "heading":
                let level = min(6, max(1, node["attrs"]?["level"]?.int ?? 1))
                let text = renderInline(node["content"]?.array ?? [])
                out.append(String(repeating: "#", count: level) + " " + text)
            case "blockquote":
                let inner = renderBlocks(node["content"]?.array ?? [], listDepth: listDepth)
                let quoted = inner.components(separatedBy: "\n").map { "> \($0)" }.joined(separator: "\n")
                out.append(quoted)
            case "codeBlock":
                let lang = node["attrs"]?["language"]?.string ?? ""
                let body = renderInline(node["content"]?.array ?? [], rawOnly: true)
                out.append("```\(lang)\n\(body)\n```")
            case "bulletList":
                let items = node["content"]?.array ?? []
                let prefix = String(repeating: "  ", count: listDepth) + "- "
                var lines: [String] = []
                for item in items {
                    let rendered = renderListItem(item, listDepth: listDepth)
                    if let first = rendered.first {
                        lines.append(prefix + first)
                    }
                    lines.append(contentsOf: rendered.dropFirst())
                }
                out.append(lines.joined(separator: "\n"))
            case "orderedList":
                let start = node["attrs"]?["start"]?.int ?? 1
                let items = node["content"]?.array ?? []
                let indent = String(repeating: "  ", count: listDepth)
                var lines: [String] = []
                for (idx, item) in items.enumerated() {
                    let rendered = renderListItem(item, listDepth: listDepth)
                    if let first = rendered.first {
                        lines.append("\(indent)\(start + idx). \(first)")
                    }
                    lines.append(contentsOf: rendered.dropFirst())
                }
                out.append(lines.joined(separator: "\n"))
            case "horizontalRule":
                out.append("---")
            default:
                if let nested = node["content"]?.array {
                    let inner = renderBlocks(nested, listDepth: listDepth)
                    if !inner.isEmpty { out.append(inner) }
                } else if let text = node["text"]?.string {
                    out.append(text)
                }
            }
        }
        return out.joined(separator: "\n\n")
    }

    private static func renderListItem(_ item: JSONValue, listDepth: Int) -> [String] {
        let children = item["content"]?.array ?? []
        var lines: [String] = []
        for child in children {
            let t = child["type"]?.string ?? ""
            if t == "bulletList" || t == "orderedList" {
                let nested = renderBlocks([child], listDepth: listDepth + 1)
                if !nested.isEmpty {
                    lines.append(contentsOf: nested.components(separatedBy: "\n"))
                }
            } else if t == "paragraph" {
                lines.append(renderInline(child["content"]?.array ?? []))
            } else {
                let block = renderBlocks([child], listDepth: listDepth + 1)
                if !block.isEmpty {
                    lines.append(contentsOf: block.components(separatedBy: "\n"))
                }
            }
        }
        return lines
    }

    private static func renderInline(_ nodes: [JSONValue], rawOnly: Bool = false) -> String {
        var buf = ""
        for node in nodes {
            let type = node["type"]?.string ?? ""
            switch type {
            case "hardBreak":
                buf += "\n"
            case "mention":
                let label = node["attrs"]?["label"]?.text ?? node["attrs"]?["id"]?.text ?? "bot"
                buf += label.hasPrefix("@") ? label : "@\(label)"
            case "text":
                var txt = node["text"]?.string ?? ""
                if !rawOnly, let marks = node["marks"]?.array {
                    for mark in marks {
                        switch mark["type"]?.string {
                        case "bold", "strong":
                            txt = "**\(txt)**"
                        case "italic", "em":
                            txt = "*\(txt)*"
                        case "strike":
                            txt = "~~\(txt)~~"
                        case "code":
                            txt = "`\(txt)`"
                        case "link":
                            if let href = mark["attrs"]?["href"]?.text, !href.isEmpty {
                                txt = "[\(txt)](\(href))"
                            }
                        default:
                            break
                        }
                    }
                }
                buf += txt
            default:
                if let sub = node["content"]?.array {
                    buf += renderInline(sub, rawOnly: rawOnly)
                } else if let txt = node["text"]?.string {
                    buf += txt
                }
            }
        }
        return buf
    }
}

// MARK: - Single-Pass Cleanroom Syntax Tokenizer

public enum CleanroomSyntaxTokenKind: Sendable, Equatable {
    case plain
    case comment
    case string
    case keyword
    case typeName
    case attribute
    case number
    case shellCommand
}

public struct CleanroomSyntaxToken: Sendable, Equatable {
    public var kind: CleanroomSyntaxTokenKind
    public var range: Range<String.Index>
    public var text: String

    public init(kind: CleanroomSyntaxTokenKind, range: Range<String.Index>, text: String) {
        self.kind = kind
        self.range = range
        self.text = text
    }
}

public enum CleanroomSyntaxTokenizer {
    private static let keywords: Set<String> = [
        "func", "let", "var", "struct", "class", "enum", "protocol", "extension", "import", "return",
        "if", "else", "for", "while", "switch", "case", "default", "guard", "defer", "try", "catch",
        "await", "async", "throws", "throw", "public", "private", "internal", "fileprivate", "open",
        "static", "final", "mutating", "self", "Self", "super", "init", "where", "some", "any",
        "true", "false", "nil", "null", "undefined", "None", "True", "False",
        "const", "function", "export", "interface", "type", "from", "def", "in", "as", "is",
        "fn", "pub", "impl", "use", "match", "package", "go", "chan", "yield", "lambda",
        "SELECT", "FROM", "WHERE", "INSERT", "UPDATE", "DELETE", "CREATE", "TABLE", "JOIN", "ORDER", "BY", "GROUP",
    ]

    /// Combined single-pass lexer pattern so strings like `"https://example.com"` are consumed atomically
    /// and never partially overwritten as `//` line comments.
    private static let masterRegex: NSRegularExpression? = {
        let pattern = [
            #"(?<blockComment>/\*[\s\S]*?\*/)"#,
            #"(?<lineComment>//[^\n]*|#[^\n]*)"#,
            #"(?<string>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)"#,
            #"(?<attribute>@[A-Za-z_][A-Za-z0-9_]*)"#,
            #"(?<number>\b\d+(?:\.\d+)?\b)"#,
            #"(?<identifier>\b[A-Za-z_][A-Za-z0-9_]*\b)"#,
        ].joined(separator: "|")
        return try? NSRegularExpression(pattern: pattern)
    }()

    public static func tokenize(code: String, lang: String) -> [CleanroomSyntaxToken] {
        guard !code.isEmpty, let regex = masterRegex else { return [] }
        let ns = code as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        let matches = regex.matches(in: code, range: fullRange)
        let isShell = ["bash", "sh", "zsh", "shell"].contains(lang.lowercased())

        var tokens: [CleanroomSyntaxToken] = []
        tokens.reserveCapacity(matches.count)

        for m in matches {
            guard let range = Range(m.range, in: code) else { continue }
            let text = String(code[range])
            let kind: CleanroomSyntaxTokenKind
            if m.range(withName: "blockComment").location != NSNotFound || m.range(withName: "lineComment").location != NSNotFound {
                kind = .comment
            } else if m.range(withName: "string").location != NSNotFound {
                kind = .string
            } else if m.range(withName: "attribute").location != NSNotFound {
                kind = .attribute
            } else if m.range(withName: "number").location != NSNotFound {
                kind = .number
            } else if m.range(withName: "identifier").location != NSNotFound {
                if keywords.contains(text) {
                    kind = .keyword
                } else if isShell && isLineLeadingShellToken(in: code, at: range.lowerBound) {
                    kind = .shellCommand
                } else if let first = text.first, first.isUppercase, text.count >= 2 {
                    kind = .typeName
                } else {
                    continue
                }
            } else {
                continue
            }
            tokens.append(CleanroomSyntaxToken(kind: kind, range: range, text: text))
        }
        return tokens
    }

    private static func isLineLeadingShellToken(in code: String, at index: String.Index) -> Bool {
        var cursor = index
        while cursor > code.startIndex {
            let prev = code.index(before: cursor)
            let ch = code[prev]
            if ch == "\n" { return true }
            if ch != " " && ch != "\t" && ch != "$" { return false }
            cursor = prev
        }
        return true
    }
}

// MARK: - Inline Math ($...$) Parser

public struct InlineMathSegment: Sendable, Equatable {
    public var text: String
    public var isMath: Bool

    public init(text: String, isMath: Bool) {
        self.text = text
        self.isMath = isMath
    }
}

public enum InlineMathParser {
    private static let inlineMathRegex = try? NSRegularExpression(pattern: #"(?<!\\|\$|[A-Za-z0-9_])\$(?!\s|\$)([^$\n]+?)(?<!\\|\s|\$)\$(?!\$|[A-Za-z0-9_])"#)
    private static let envVarRegex = try? NSRegularExpression(pattern: #"^[A-Z][A-Z0-9_]*_[A-Z0-9_]+$"#)
    private static let latexCommandRegex = try? NSRegularExpression(pattern: #"\\[A-Za-z]+"#)
    private static let cjkOrFullwidthRegex = try? NSRegularExpression(pattern: #"[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]"#)

    public static func splitSegments(_ input: String) -> [InlineMathSegment] {
        guard input.contains("$"), let regex = inlineMathRegex else {
            return [InlineMathSegment(text: input, isMath: false)]
        }
        let ns = input as NSString
        let matches = regex.matches(in: input, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else {
            return [InlineMathSegment(text: input, isMath: false)]
        }

        var segments: [InlineMathSegment] = []
        var cursor = input.startIndex
        for m in matches {
            guard let fullRange = Range(m.range, in: input),
                  let innerRange = Range(m.range(at: 1), in: input) else { continue }
            let inner = String(input[innerRange]).trimmingCharacters(in: .whitespaces)
            // Skip pure numeric amounts like "$10 and $20"
            if inner.allSatisfy({ $0.isNumber || $0 == "." || $0 == "," }) {
                continue
            }
            let innerNs = inner as NSString
            let innerFull = NSRange(location: 0, length: innerNs.length)
            // Skip uppercase snake_case shell env vars like "$MIMO_TOKEN$"
            if let envVarRegex, envVarRegex.firstMatch(in: inner, range: innerFull) != nil {
                continue
            }
            // Skip CJK/fullwidth prose spanning unrelated '$' without any LaTeX command
            if let cjkOrFullwidthRegex,
               cjkOrFullwidthRegex.firstMatch(in: inner, range: innerFull) != nil,
               latexCommandRegex?.firstMatch(in: inner, range: innerFull) == nil {
                continue
            }
            if cursor < fullRange.lowerBound {
                segments.append(InlineMathSegment(text: String(input[cursor..<fullRange.lowerBound]), isMath: false))
            }
            segments.append(InlineMathSegment(text: inner, isMath: true))
            cursor = fullRange.upperBound
        }
        if cursor < input.endIndex {
            segments.append(InlineMathSegment(text: String(input[cursor...]), isMath: false))
        }
        return segments
    }
}

// MARK: - Email-Safe @Bot Mention Boundary & Caret Trigger Helpers

public enum BotMentionBoundaryHelper {
    public static func hasValidPrefixBoundary(in text: String, before index: String.Index) -> Bool {
        guard index > text.startIndex else { return true }
        let prevChar = text[text.index(before: index)]
        guard let ascii = prevChar.asciiValue else { return true }
        let isAsciiAlnum = (ascii >= 48 && ascii <= 57) || (ascii >= 65 && ascii <= 90) || (ascii >= 97 && ascii <= 122)
        return !isAsciiAlnum
    }

    public static func hasValidSuffixBoundary(in text: String, after index: String.Index) -> Bool {
        guard index < text.endIndex else { return true }
        let nextChar = text[index]
        guard let ascii = nextChar.asciiValue else { return true }
        let isAsciiAlnum = (ascii >= 48 && ascii <= 57) || (ascii >= 65 && ascii <= 90) || (ascii >= 97 && ascii <= 122) || ascii == 95
        return !isAsciiAlnum
    }

    /// Extracts an active `@query` immediately preceding `caretUTF16Offset`, enforcing email-safe prefix boundaries.
    public static func activeMentionQuery(in text: String, caretUTF16Offset: Int) -> (query: String, replacementRangeUTF16: NSRange)? {
        let ns = text as NSString
        let clampedOffset = max(0, min(caretUTF16Offset, ns.length))
        let prefix = ns.substring(to: clampedOffset)
        guard let atIdx = prefix.lastIndex(of: "@") else { return nil }
        guard hasValidPrefixBoundary(in: prefix, before: atIdx) else { return nil }
        let afterAt = prefix[prefix.index(after: atIdx)...]
        if afterAt.contains(where: { $0 == " " || $0 == "\n" || $0 == "\t" }) {
            return nil
        }
        let startUTF16 = prefix.distance(from: prefix.startIndex, to: atIdx)
        let utf16Start = (String(prefix[..<atIdx]) as NSString).length
        _ = startUTF16
        let range = NSRange(location: utf16Start, length: clampedOffset - utf16Start)
        return (String(afterAt), range)
    }
}

// MARK: - ActiveThinkingStatusRow Elapsed Formatter (>= 60s only)

public enum ActiveThinkingFormatter {
    public static func formatElapsed(_ seconds: Int) -> String? {
        guard seconds >= 60 else { return nil }
        let totalMinutes = seconds / 60
        if totalMinutes < 60 {
            return "\(totalMinutes)m"
        }
        let hours = totalMinutes / 60
        let mins = totalMinutes % 60
        return mins > 0 ? "\(hours)h \(mins)m" : "\(hours)h"
    }
}

// MARK: - ImageSizing & LightboxPanMath

public enum ImageSizing {
    public static func boxSize(width: Int?, height: Int?, isPad: Bool) -> CGSize {
        let maxW: CGFloat = isPad ? 380 : 260
        let maxH: CGFloat = isPad ? 380 : 300
        guard let w = width, let h = height, w > 0, h > 0 else {
            return CGSize(width: 200, height: 140)
        }
        let rawRatio = CGFloat(w) / CGFloat(h)
        let clampedRatio = min(3.0, max(1.0 / 3.0, rawRatio))
        if clampedRatio >= maxW / maxH {
            let finalW = maxW
            let finalH = max(60, finalW / clampedRatio)
            return CGSize(width: finalW, height: min(maxH, finalH))
        } else {
            let finalH = maxH
            let finalW = max(60, finalH * clampedRatio)
            return CGSize(width: min(maxW, finalW), height: finalH)
        }
    }
}

public enum LightboxPanMath {
    public static func clampOffset(_ offset: CGSize, imageDisplaySize: CGSize, pageSize: CGSize, scale: CGFloat) -> CGSize {
        guard scale > 1.0 else { return .zero }
        let maxX = max(0, (imageDisplaySize.width * scale - pageSize.width) / 2.0)
        let maxY = max(0, (imageDisplaySize.height * scale - pageSize.height) / 2.0)
        return CGSize(
            width: min(maxX, max(-maxX, offset.width)),
            height: min(maxY, max(-maxY, offset.height))
        )
    }
}

// MARK: - Markdown CSV Formatter & Mermaid Diagram Parser (Track D1)

public enum MarkdownCSVFormatter {
    public static func formatCSV(headers: [String], rows: [[String]]) -> String {
        var lines: [String] = []
        if !headers.isEmpty {
            lines.append(headers.map(escapeField).joined(separator: ","))
        }
        for row in rows {
            let normalized = headers.isEmpty
                ? row
                : (row.count >= headers.count ? Array(row.prefix(headers.count)) : row + Array(repeating: "", count: headers.count - row.count))
            lines.append(normalized.map(escapeField).joined(separator: ","))
        }
        return lines.joined(separator: "\n")
    }

    private static func escapeField(_ raw: String) -> String {
        let needsQuotes = raw.contains(",") || raw.contains("\"") || raw.contains("\n") || raw.contains("\r")
        if !needsQuotes { return raw }
        return "\"\(raw.replacingOccurrences(of: "\"", with: "\"\""))\""
    }
}

public enum MermaidDiagramKind: String, Sendable, Equatable {
    case flowchart
    case sequence
    case state
    case other

    public var displayTitle: String {
        switch self {
        case .flowchart: return "Flowchart"
        case .sequence: return "Sequence"
        case .state: return "State"
        case .other: return "Mermaid"
        }
    }
}

public enum MermaidDirection: String, Sendable, Equatable {
    case topToBottom
    case leftToRight
}

public enum MermaidNodeShape: String, Sendable, Equatable {
    case rect
    case round
    case diamond
    case circle
    case database
}

public struct MermaidNode: Identifiable, Sendable, Equatable {
    public var id: String
    public var label: String
    public var shape: MermaidNodeShape

    public init(id: String, label: String, shape: MermaidNodeShape = .rect) {
        self.id = id
        self.label = label
        self.shape = shape
    }
}

public struct MermaidEdge: Identifiable, Sendable, Equatable {
    public var id: String { "\(index):\(fromId)->\(toId)" }
    public var index: Int
    public var fromId: String
    public var toId: String
    public var label: String?
    public var isDashed: Bool

    public init(index: Int, fromId: String, toId: String, label: String? = nil, isDashed: Bool = false) {
        self.index = index
        self.fromId = fromId
        self.toId = toId
        self.label = label
        self.isDashed = isDashed
    }
}

public struct MermaidDiagramGraph: Sendable, Equatable {
    public var kind: MermaidDiagramKind
    public var direction: MermaidDirection
    public var nodes: [MermaidNode]
    public var edges: [MermaidEdge]

    public init(
        kind: MermaidDiagramKind = .flowchart,
        direction: MermaidDirection = .topToBottom,
        nodes: [MermaidNode] = [],
        edges: [MermaidEdge] = []
    ) {
        self.kind = kind
        self.direction = direction
        self.nodes = nodes
        self.edges = edges
    }

    public var isRenderable: Bool {
        !nodes.isEmpty
    }
}

public enum MermaidDiagramParser {
    public static func parse(_ raw: String) -> MermaidDiagramGraph {
        let lines = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .components(separatedBy: "\n")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty && !$0.hasPrefix("%%") }

        var kind: MermaidDiagramKind = .flowchart
        var direction: MermaidDirection = .topToBottom
        var nodeOrder: [String] = []
        var nodeMap: [String: MermaidNode] = [:]
        var edges: [MermaidEdge] = []

        func upsertNode(_ rawId: String, label: String? = nil, shape: MermaidNodeShape = .rect) {
            let id = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty else { return }
            let cleanLabel = (label?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            if var existing = nodeMap[id] {
                if let cleanLabel, existing.label == existing.id || existing.label.isEmpty {
                    existing.label = cleanLabel
                }
                if existing.shape == .rect && shape != .rect {
                    existing.shape = shape
                }
                nodeMap[id] = existing
            } else {
                nodeOrder.append(id)
                nodeMap[id] = MermaidNode(id: id, label: cleanLabel ?? id, shape: shape)
            }
        }

        for (lineIdx, line) in lines.enumerated() {
            let lower = line.lowercased()
            if lineIdx == 0 {
                if lower.hasPrefix("sequencediagram") {
                    kind = .sequence
                    direction = .leftToRight
                    continue
                } else if lower.hasPrefix("statediagram") {
                    kind = .state
                    direction = .topToBottom
                    continue
                } else if lower.hasPrefix("flowchart") || lower.hasPrefix("graph") {
                    kind = .flowchart
                    if lower.contains(" lr") || lower.contains(" rl") {
                        direction = .leftToRight
                    } else {
                        direction = .topToBottom
                    }
                    continue
                } else if lower.hasPrefix("classdiagram") || lower.hasPrefix("erdiagram") || lower.hasPrefix("gitgraph") {
                    kind = .other
                    continue
                }
            }

            if lower.hasPrefix("subgraph ") || lower == "end" || lower.hasPrefix("classdef ") || lower.hasPrefix("style ") || lower.hasPrefix("linkstyle ") || lower.hasPrefix("direction ") {
                if lower.hasPrefix("direction lr") { direction = .leftToRight }
                continue
            }

            if kind == .sequence {
                if lower.hasPrefix("participant ") || lower.hasPrefix("actor ") {
                    let rest = line.drop(while: { !$0.isWhitespace }).trimmingCharacters(in: .whitespaces)
                    if let asRange = rest.range(of: " as ", options: .caseInsensitive) {
                        let id = String(rest[..<asRange.lowerBound]).trimmingCharacters(in: .whitespaces)
                        let alias = String(rest[asRange.upperBound...]).trimmingCharacters(in: .whitespaces)
                        upsertNode(id, label: alias, shape: .round)
                    } else {
                        upsertNode(rest, shape: .round)
                    }
                    continue
                }
                if let seqEdge = parseSequenceLine(line, index: edges.count) {
                    upsertNode(seqEdge.fromId, shape: .round)
                    upsertNode(seqEdge.toId, shape: .round)
                    edges.append(seqEdge)
                    continue
                }
                continue
            }

            if kind == .state && lower.hasPrefix("state ") {
                if let asRange = line.range(of: " as ", options: .caseInsensitive) {
                    let prefix = String(line.dropFirst(6)[..<asRange.lowerBound])
                        .trimmingCharacters(in: CharacterSet(charactersIn: " \"'"))
                    let id = String(line[asRange.upperBound...]).trimmingCharacters(in: .whitespaces)
                    upsertNode(id, label: prefix, shape: .round)
                    continue
                }
            }

            if let parsed = parseFlowOrStateEdgeLine(line) {
                let fromNode = parseNodeToken(parsed.lhs)
                let toNode = parseNodeToken(parsed.rhs)
                if !fromNode.id.isEmpty && !toNode.id.isEmpty {
                    upsertNode(fromNode.id, label: fromNode.label, shape: fromNode.shape)
                    upsertNode(toNode.id, label: toNode.label, shape: toNode.shape)
                    edges.append(MermaidEdge(
                        index: edges.count,
                        fromId: fromNode.id,
                        toId: toNode.id,
                        label: parsed.label,
                        isDashed: parsed.isDashed
                    ))
                    continue
                }
            }

            let standalone = parseNodeToken(line)
            if !standalone.id.isEmpty && standalone.label != standalone.id {
                upsertNode(standalone.id, label: standalone.label, shape: standalone.shape)
            }
        }

        let orderedNodes = nodeOrder.compactMap { nodeMap[$0] }
        return MermaidDiagramGraph(kind: kind, direction: direction, nodes: orderedNodes, edges: edges)
    }

    private static func parseSequenceLine(_ line: String, index: Int) -> MermaidEdge? {
        let operators = ["-->>", "->>", "-->", "->", "-x", "--x"]
        for op in operators {
            if let range = line.range(of: op) {
                let rawFrom = String(line[..<range.lowerBound])
                    .trimmingCharacters(in: .whitespaces)
                    .trimmingCharacters(in: CharacterSet(charactersIn: "+-"))
                let rest = String(line[range.upperBound...])
                let parts = rest.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
                let rawTo = String(parts[0])
                    .trimmingCharacters(in: .whitespaces)
                    .trimmingCharacters(in: CharacterSet(charactersIn: "+-"))
                let label = parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespaces) : nil
                guard !rawFrom.isEmpty, !rawTo.isEmpty else { return nil }
                return MermaidEdge(
                    index: index,
                    fromId: rawFrom,
                    toId: rawTo,
                    label: (label?.isEmpty == false) ? label : nil,
                    isDashed: op.hasPrefix("--")
                )
            }
        }
        return nil
    }

    private static func parseFlowOrStateEdgeLine(_ line: String) -> (lhs: String, rhs: String, label: String?, isDashed: Bool)? {
        // Handle inline labeled dotted/solid arrows first: `A -. label .-> B` and `A -- text --> B`
        if let midStart = line.range(of: " -. "),
           let arrowEnd = line.range(of: " .-> ", range: midStart.upperBound..<line.endIndex) {
            let lhs = String(line[..<midStart.lowerBound]).trimmingCharacters(in: .whitespaces)
            let lbl = String(line[midStart.upperBound..<arrowEnd.lowerBound]).trimmingCharacters(in: .whitespaces)
            let rhs = String(line[arrowEnd.upperBound...]).trimmingCharacters(in: .whitespaces)
            if !lhs.isEmpty, !rhs.isEmpty {
                return (lhs, rhs, lbl.isEmpty ? nil : lbl, true)
            }
        }
        if let midStart = line.range(of: " -- "),
           let arrowEnd = line.range(of: " --> ", range: midStart.upperBound..<line.endIndex) {
            let lhs = String(line[..<midStart.lowerBound]).trimmingCharacters(in: .whitespaces)
            let lbl = String(line[midStart.upperBound..<arrowEnd.lowerBound]).trimmingCharacters(in: .whitespaces)
            let rhs = String(line[arrowEnd.upperBound...]).trimmingCharacters(in: .whitespaces)
            if !lhs.isEmpty, !rhs.isEmpty {
                return (lhs, rhs, lbl.isEmpty ? nil : lbl, false)
            }
        }
        // Handle operators & optional |label|: A -->|label| B, A -.-> B, A ==> B
        let pipeOperators = ["==>", "-.->", "-->", "---", "->"]
        for op in pipeOperators {
            if let range = line.range(of: op) {
                let lhs = String(line[..<range.lowerBound]).trimmingCharacters(in: .whitespaces)
                var rhs = String(line[range.upperBound...]).trimmingCharacters(in: .whitespaces)
                var label: String?
                if rhs.hasPrefix("|"), let closeBar = rhs.dropFirst().firstIndex(of: "|") {
                    let lbl = String(rhs[rhs.index(after: rhs.startIndex)..<closeBar]).trimmingCharacters(in: .whitespaces)
                    if !lbl.isEmpty { label = lbl }
                    rhs = String(rhs[rhs.index(after: closeBar)...]).trimmingCharacters(in: .whitespaces)
                }
                if !lhs.isEmpty, !rhs.isEmpty {
                    return (lhs, rhs, label, op.contains("."))
                }
            }
        }
        return nil
    }

    private static func parseNodeToken(_ token: String) -> MermaidNode {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == "[*]" {
            return MermaidNode(id: "start_end", label: "●", shape: .circle)
        }
        let shapeDelimiters: [(open: String, close: String, shape: MermaidNodeShape)] = [
            ("[(", ")]", .database),
            ("((", "))", .circle),
            ("([", "])", .round),
            ("[", "]", .rect),
            ("(", ")", .round),
            ("{", "}", .diamond),
        ]
        for delim in shapeDelimiters {
            if let openRange = trimmed.range(of: delim.open),
               let closeRange = trimmed.range(of: delim.close, options: .backwards),
               openRange.upperBound <= closeRange.lowerBound {
                let id = String(trimmed[..<openRange.lowerBound]).trimmingCharacters(in: .whitespaces)
                let label = String(trimmed[openRange.upperBound..<closeRange.lowerBound])
                    .trimmingCharacters(in: CharacterSet(charactersIn: " \"'`"))
                if !id.isEmpty {
                    return MermaidNode(id: id, label: label.isEmpty ? id : label, shape: delim.shape)
                }
            }
        }
        let simpleId = trimmed.split(whereSeparator: { $0.isWhitespace || $0 == ";" }).first.map(String.init) ?? trimmed
        return MermaidNode(id: simpleId, label: simpleId, shape: .rect)
    }
}
