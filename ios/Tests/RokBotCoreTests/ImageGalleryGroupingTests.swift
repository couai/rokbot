import Testing
import Foundation
@testable import RokBotCore

@Suite("ImageGalleryGroupingTests")
struct ImageGalleryGroupingTests {
    private func makeImageSendMessage(
        id: String,
        caption: String,
        timestampMs: Double,
        requestId: String? = nil,
        replyTo: String? = nil
    ) -> TranscriptEntry {
        var obj: [String: JSONValue] = [
            "kind": .string("send-message"),
            "id": .string(id),
            "timestampMs": .number(timestampMs),
            "message": .object([
                "type": .string("image"),
                "content": .string(caption),
                "attachments": .array([
                    .object([
                        "kind": .string("image"),
                        "path": .string("/tmp/\(id).png"),
                        "fileName": .string("\(id).png"),
                        "mimeType": .string("image/png"),
                        "caption": .string(caption),
                    ])
                ]),
            ]),
        ]
        if let requestId {
            obj["requestId"] = .string(requestId)
        }
        if let replyTo {
            obj["replyTo"] = .string(replyTo)
        }
        return TranscriptNormaliser.normalise(.object(obj))!
    }

    @Test("send-message image moves caption to attachment and clears entry content")
    func parsesCaptionedImageSendMessage() {
        let entry = makeImageSendMessage(id: "img-1", caption: "08 | 女子新学社", timestampMs: 1_000)
        #expect(entry.content == nil)
        #expect(entry.messageType == "image")
        #expect(entry.attachments.count == 1)
        #expect(entry.attachments[0].caption == "08 | 女子新学社")
        #expect(entry.attachments[0].sourceEntryId == "img-1")
    }

    @Test("merges 9 consecutive captioned images even when span exceeds 120s via chain timestamp")
    func mergesNineConsecutiveCaptionedImages() {
        let base: Double = 1_700_000_000_000
        let entries = (1...9).map { idx in
            makeImageSendMessage(
                id: "img-\(idx)",
                caption: "0\(idx) | 截图",
                timestampMs: base + Double(idx) * 20_000
            )
        }
        let merged = TranscriptNormaliser.mergeConsecutiveImageEntries(entries)
        #expect(merged.count == 1)
        #expect(merged[0].attachments.count == 9)
        #expect(merged[0].mergedEntryIds?.count == 9)
        #expect(merged[0].attachments[7].caption == "08 | 截图")
        #expect(merged[0].attachments[7].sourceEntryId == "img-8")
    }

    @Test("intervening text message or replyTo splits galleries")
    func respectsTextAndReplyBoundaries() {
        let base: Double = 1_700_000_000_000
        let e1 = makeImageSendMessage(id: "i1", caption: "01", timestampMs: base, requestId: "r1")
        let e2 = makeImageSendMessage(id: "i2", caption: "02", timestampMs: base + 1_000, requestId: "r1")
        let txt = TranscriptNormaliser.normalise(.object([
            "kind": .string("send-message"),
            "id": .string("t1"),
            "timestampMs": .number(base + 2_000),
            "message": .object(["type": .string("text"), "content": .string("分隔文字")]),
        ]))!
        let e3 = makeImageSendMessage(id: "i3", caption: "03", timestampMs: base + 3_000, requestId: "r1")
        let e4 = makeImageSendMessage(id: "i4", caption: "04", timestampMs: base + 4_000, requestId: "r1", replyTo: "i1")

        let merged = TranscriptNormaliser.mergeConsecutiveImageEntries([e1, e2, txt, e3, e4])
        #expect(merged.count == 4)
        #expect(merged[0].attachments.count == 2)
        #expect(merged[1].id == "t1")
        #expect(merged[2].id == "i3")
        #expect(merged[3].id == "i4")
    }
}
