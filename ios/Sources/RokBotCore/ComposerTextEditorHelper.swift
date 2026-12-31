import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// Pure text highlighting & UTF-16 caret boundary utilities shared by the iOS composer and unit tests.
public enum ComposerHighlightEngine {
    private static let mentionRegex = try? NSRegularExpression(
        pattern: "(?:^|(?<=[^A-Za-z0-9_]))@[\\p{L}\\p{N}._\\-]+"
    )
    private static let slashRegex = try? NSRegularExpression(
        pattern: "(?:^|(?<=\\s))/[A-Za-z0-9_\\-:]+"
    )

    /// Returns sorted, non-overlapping UTF-16 ranges for `@mention` and `/command` tokens.
    public static func highlightRanges(in text: String) -> [NSRange] {
        guard !text.isEmpty, text.contains("@") || text.contains("/") else {
            return []
        }
        let ns = text as NSString
        let fullRange = NSRange(location: 0, length: ns.length)
        var raw: [NSRange] = []
        if text.contains("@"), let mentionRegex {
            for match in mentionRegex.matches(in: text, range: fullRange) where match.range.length > 0 {
                raw.append(match.range)
            }
        }
        if text.contains("/"), let slashRegex {
            for match in slashRegex.matches(in: text, range: fullRange) where match.range.length > 0 {
                raw.append(match.range)
            }
        }
        guard raw.count > 1 else { return raw }
        raw.sort { lhs, rhs in
            if lhs.location != rhs.location { return lhs.location < rhs.location }
            return lhs.length > rhs.length
        }
        var merged: [NSRange] = []
        merged.reserveCapacity(raw.count)
        for range in raw {
            if let last = merged.last, range.location < NSMaxRange(last) {
                continue
            }
            merged.append(range)
        }
        return merged
    }

    /// Clamps a desired UTF-16 offset into `text` without splitting composed character sequences (emoji / surrogate pairs).
    public static func safeUTF16CaretOffset(in text: String, desiredUTF16Offset: Int) -> Int {
        let ns = text as NSString
        let len = ns.length
        let clamped = max(0, min(desiredUTF16Offset, len))
        guard clamped > 0, clamped < len else { return clamped }
        let seq = ns.rangeOfComposedCharacterSequence(at: clamped)
        if clamped > seq.location && clamped < NSMaxRange(seq) {
            return NSMaxRange(seq)
        }
        return clamped
    }
}

public struct ComposerExternalSyncAction: Equatable, Sendable {
    public let shouldReplaceText: Bool
    public let shouldUpdateCaret: Bool
    public let targetCaretUTF16Offset: Int

    public init(shouldReplaceText: Bool, shouldUpdateCaret: Bool, targetCaretUTF16Offset: Int) {
        self.shouldReplaceText = shouldReplaceText
        self.shouldUpdateCaret = shouldUpdateCaret
        self.targetCaretUTF16Offset = targetCaretUTF16Offset
    }
}

/// Tracks external `ChatViewModel` text mutations and explicit caret requests so SwiftUI `updateUIView`
/// passes triggered during typing, IME composition, or suggestion/ghost updates never overwrite live
/// `UITextView` contents or jump the cursor backwards.
public struct ComposerExternalSyncTracker: Sendable {
    public private(set) var lastEditorIdentity: ObjectIdentifier?
    public private(set) var lastExternalTextRevision: Int
    public private(set) var lastCaretRequestRevision: Int

    public init(
        editorIdentity: ObjectIdentifier? = nil,
        externalTextRevision: Int = 0,
        caretRequestRevision: Int = 0
    ) {
        self.lastEditorIdentity = editorIdentity
        self.lastExternalTextRevision = externalTextRevision
        self.lastCaretRequestRevision = caretRequestRevision
    }

    public mutating func evaluateUpdate(
        editorIdentity: ObjectIdentifier,
        externalTextRevision: Int,
        caretRequestRevision: Int,
        incomingText: String,
        requestedCaretUTF16Offset: Int
    ) -> ComposerExternalSyncAction {
        let identityChanged = lastEditorIdentity != editorIdentity
        let textChangedExternally = identityChanged || lastExternalTextRevision != externalTextRevision
        let caretRequested = identityChanged || lastCaretRequestRevision != caretRequestRevision

        lastEditorIdentity = editorIdentity
        lastExternalTextRevision = externalTextRevision
        lastCaretRequestRevision = caretRequestRevision

        guard textChangedExternally || caretRequested else {
            return ComposerExternalSyncAction(
                shouldReplaceText: false,
                shouldUpdateCaret: false,
                targetCaretUTF16Offset: 0
            )
        }

        let targetCaret: Int
        if caretRequested && !identityChanged {
            targetCaret = ComposerHighlightEngine.safeUTF16CaretOffset(
                in: incomingText,
                desiredUTF16Offset: requestedCaretUTF16Offset
            )
        } else if caretRequested && identityChanged && caretRequestRevision > 0 && requestedCaretUTF16Offset > 0 {
            targetCaret = ComposerHighlightEngine.safeUTF16CaretOffset(
                in: incomingText,
                desiredUTF16Offset: requestedCaretUTF16Offset
            )
        } else {
            targetCaret = (incomingText as NSString).length
        }

        return ComposerExternalSyncAction(
            shouldReplaceText: textChangedExternally,
            shouldUpdateCaret: true,
            targetCaretUTF16Offset: targetCaret
        )
    }
}

#if canImport(UIKit)
@MainActor
public enum ComposerTextHighlighter {
    public static func colorsEqual(_ lhs: UIColor?, _ rhs: UIColor?, traitCollection: UITraitCollection) -> Bool {
        switch (lhs, rhs) {
        case (nil, nil):
            return true
        case let (l?, r?):
            if l.isEqual(r) { return true }
            return l.resolvedColor(with: traitCollection).cgColor == r.resolvedColor(with: traitCollection).cgColor
        default:
            return false
        }
    }

    public static func syncTypingAttributesIfNeeded(
        on textView: UITextView,
        baseFont: UIFont,
        textColor: UIColor
    ) {
        let currentFont = textView.typingAttributes[.font] as? UIFont
        let currentColor = textView.typingAttributes[.foregroundColor] as? UIColor
        let hasUnexpectedExtra = textView.typingAttributes[.link] != nil || textView.typingAttributes[.backgroundColor] != nil
        if currentFont != baseFont
            || !colorsEqual(currentColor, textColor, traitCollection: textView.traitCollection)
            || hasUnexpectedExtra
        {
            textView.typingAttributes = [.font: baseFont, .foregroundColor: textColor]
        }
    }

    /// Updates `textStorage` font/color attributes in place only when needed, without reassigning
    /// `attributedText`, `text`, or `selectedRange`.
    @discardableResult
    public static func applyAttributesIfNeeded(
        to textView: UITextView,
        accentColor: UIColor,
        textColor: UIColor,
        baseFont: UIFont,
        boldFont: UIFont
    ) -> Bool {
        guard textView.markedTextRange == nil else { return false }

        let storage = textView.textStorage
        let fullLen = storage.length
        guard fullLen > 0 else {
            syncTypingAttributesIfNeeded(on: textView, baseFont: baseFont, textColor: textColor)
            return false
        }

        let text = storage.string
        let highlightRanges = ComposerHighlightEngine.highlightRanges(in: text)
        let fullRange = NSRange(location: 0, length: fullLen)
        let traits = textView.traitCollection

        guard needsAttributeUpdate(
            in: storage,
            fullRange: fullRange,
            highlightRanges: highlightRanges,
            accentColor: accentColor,
            textColor: textColor,
            baseFont: baseFont,
            boldFont: boldFont,
            traitCollection: traits
        ) else {
            syncTypingAttributesIfNeeded(on: textView, baseFont: baseFont, textColor: textColor)
            return false
        }

        storage.beginEditing()
        var cursor = 0
        for hRange in highlightRanges {
            if hRange.location > cursor {
                let gap = NSRange(location: cursor, length: hRange.location - cursor)
                applyRunAttributesIfNeeded(
                    to: storage,
                    range: gap,
                    font: baseFont,
                    color: textColor,
                    traitCollection: traits
                )
            }
            applyRunAttributesIfNeeded(
                to: storage,
                range: hRange,
                font: boldFont,
                color: accentColor,
                traitCollection: traits
            )
            cursor = NSMaxRange(hRange)
        }
        if cursor < fullLen {
            let tail = NSRange(location: cursor, length: fullLen - cursor)
            applyRunAttributesIfNeeded(
                to: storage,
                range: tail,
                font: baseFont,
                color: textColor,
                traitCollection: traits
            )
        }
        storage.endEditing()

        syncTypingAttributesIfNeeded(on: textView, baseFont: baseFont, textColor: textColor)
        return true
    }

    private static func needsAttributeUpdate(
        in storage: NSTextStorage,
        fullRange: NSRange,
        highlightRanges: [NSRange],
        accentColor: UIColor,
        textColor: UIColor,
        baseFont: UIFont,
        boldFont: UIFont,
        traitCollection: UITraitCollection
    ) -> Bool {
        var needsUpdate = false
        var highlightIdx = 0

        storage.enumerateAttributes(in: fullRange, options: []) { attrs, runRange, stop in
            if attrs[.link] != nil || attrs[.backgroundColor] != nil {
                needsUpdate = true
                stop.pointee = true
                return
            }

            let runEnd = NSMaxRange(runRange)
            while highlightIdx < highlightRanges.count && NSMaxRange(highlightRanges[highlightIdx]) <= runRange.location {
                highlightIdx += 1
            }

            if highlightIdx < highlightRanges.count {
                let h = highlightRanges[highlightIdx]
                if h.location < runEnd {
                    // Run overlaps a highlight range: it must lie completely within `h` and use bold/accent.
                    let completelyInsideHighlight = runRange.location >= h.location && runEnd <= NSMaxRange(h)
                    if !completelyInsideHighlight {
                        needsUpdate = true
                        stop.pointee = true
                        return
                    }
                    let fontMatch = (attrs[.font] as? UIFont) == boldFont
                    let colorMatch = colorsEqual(attrs[.foregroundColor] as? UIColor, accentColor, traitCollection: traitCollection)
                    if !fontMatch || !colorMatch {
                        needsUpdate = true
                        stop.pointee = true
                    }
                    return
                }
            }

            // Outside highlight ranges: must use baseFont and textColor.
            let fontMatch = (attrs[.font] as? UIFont) == baseFont
            let colorMatch = colorsEqual(attrs[.foregroundColor] as? UIColor, textColor, traitCollection: traitCollection)
            if !fontMatch || !colorMatch {
                needsUpdate = true
                stop.pointee = true
            }
        }
        return needsUpdate
    }

    private static func applyRunAttributesIfNeeded(
        to storage: NSTextStorage,
        range: NSRange,
        font: UIFont,
        color: UIColor,
        traitCollection: UITraitCollection
    ) {
        storage.enumerateAttributes(in: range, options: []) { attrs, subrange, _ in
            if attrs[.link] != nil {
                storage.removeAttribute(.link, range: subrange)
            }
            if attrs[.backgroundColor] != nil {
                storage.removeAttribute(.backgroundColor, range: subrange)
            }
            let fontMatch = (attrs[.font] as? UIFont) == font
            let colorMatch = colorsEqual(attrs[.foregroundColor] as? UIColor, color, traitCollection: traitCollection)
            if !fontMatch || !colorMatch {
                storage.addAttributes([.font: font, .foregroundColor: color], range: subrange)
            }
        }
    }
}

@MainActor
public enum ComposerTextSelectionHelper {
    public static func currentCaretUTF16Offset(in textView: UITextView) -> Int {
        let len = (textView.text ?? "").utf16.count
        if let selected = textView.selectedTextRange {
            let offset = textView.offset(from: textView.beginningOfDocument, to: selected.start)
            return max(0, min(offset, len))
        }
        return max(0, min(textView.selectedRange.location, len))
    }

    /// Sets the caret only if the text view is not already collapsed at the resolved UTF-16 offset.
    public static func setCaretIfNeeded(_ textView: UITextView, utf16Offset: Int) {
        let text = textView.text ?? ""
        let safeOffset = ComposerHighlightEngine.safeUTF16CaretOffset(in: text, desiredUTF16Offset: utf16Offset)

        if let currentRange = textView.selectedTextRange {
            let currentLoc = textView.offset(from: textView.beginningOfDocument, to: currentRange.start)
            if currentLoc == safeOffset && currentRange.isEmpty {
                return
            }
        } else if textView.selectedRange.location == safeOffset && textView.selectedRange.length == 0 {
            return
        }

        if let pos = textView.position(from: textView.beginningOfDocument, offset: safeOffset),
           let newRange = textView.textRange(from: pos, to: pos)
        {
            textView.selectedTextRange = newRange
        } else {
            textView.selectedRange = NSRange(location: safeOffset, length: 0)
        }
    }
}
#endif
