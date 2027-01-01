import Foundation

// MARK: - Transcript Entry & Normaliser (API_CONTRACT §6)

public enum ApprovalStatus: String, Sendable, Hashable, Codable {
    case pending
    case approved
    case alwaysAllowed = "always-allowed"
    case denied
    case expired
}

public struct ApprovalActionOption: Sendable, Hashable, Codable, Identifiable {
    public var id: String // "deny" | "allow-once" | "always"
    public var label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

public struct ApprovalSource: Sendable, Hashable, Codable {
    public var kind: String
    public var subagentId: String?
    public var subagentType: String?
    public var workerName: String?
    public var taskSummary: String?

    public init(
        kind: String,
        subagentId: String? = nil,
        subagentType: String? = nil,
        workerName: String? = nil,
        taskSummary: String? = nil
    ) {
        self.kind = kind
        self.subagentId = subagentId
        self.subagentType = subagentType
        self.workerName = workerName
        self.taskSummary = taskSummary
    }
}

public struct NormalisedApproval: Sendable, Hashable, Codable, Identifiable {
    public var id: String { requestId.isEmpty ? "\(approvalType):\(title)" : requestId }
    public var approvalType: String
    public var status: ApprovalStatus
    public var requestId: String
    public var toolName: String?
    public var title: String
    public var subtitle: String?
    public var detail: String?
    public var reason: String?
    public var command: String?
    public var expiresAtMs: Double?
    public var actions: [ApprovalActionOption]
    public var source: ApprovalSource? = nil
}

public struct FormFieldDescriptor: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var label: String
    public var type: String
    public var options: [String]
    public var required: Bool
}

public struct FormOptionDescriptor: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var label: String
    public var value: String
    public var description: String?

    public init(id: String, label: String, value: String, description: String? = nil) {
        self.id = id
        self.label = label
        self.value = value
        self.description = description
    }
}

public struct FormStepDescriptor: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var prompt: String
    public var helpText: String?
    public var multiSelect: Bool
    public var allowCustom: Bool
    public var options: [FormOptionDescriptor]

    public init(
        id: String,
        prompt: String,
        helpText: String? = nil,
        multiSelect: Bool = false,
        allowCustom: Bool = false,
        options: [FormOptionDescriptor] = []
    ) {
        self.id = id
        self.prompt = prompt
        self.helpText = helpText
        self.multiSelect = multiSelect
        self.allowCustom = allowCustom
        self.options = options
    }
}

public struct NormalisedForm: Sendable, Hashable, Codable {
    public var formType: String // "widget" | "user-form"
    public var requestId: String
    public var prompt: String
    public var title: String?
    public var description: String?
    public var helpText: String?
    public var multiSelect: Bool
    public var allowCustom: Bool
    public var steps: [FormStepDescriptor]
    public var fields: [FormFieldDescriptor]
    public var options: [FormOptionDescriptor]
    public var resolved: Bool
    public var dismissed: Bool
    public var valueText: String?

    public init(
        formType: String,
        requestId: String,
        prompt: String,
        title: String? = nil,
        description: String? = nil,
        helpText: String? = nil,
        multiSelect: Bool = false,
        allowCustom: Bool = false,
        steps: [FormStepDescriptor] = [],
        fields: [FormFieldDescriptor] = [],
        options: [FormOptionDescriptor] = [],
        resolved: Bool = false,
        dismissed: Bool = false,
        valueText: String? = nil
    ) {
        self.formType = formType
        self.requestId = requestId
        self.prompt = prompt
        self.title = title
        self.description = description
        self.helpText = helpText
        self.multiSelect = multiSelect
        self.allowCustom = allowCustom
        self.steps = steps
        self.fields = fields
        self.options = options
        self.resolved = resolved
        self.dismissed = dismissed
        self.valueText = valueText
    }
}

public struct NormalisedRoutineSuggestion: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var name: String
    public var cron: String
    public var prompt: String
    public var triggerType: String
    public var accepted: Bool
    public var dismissed: Bool

    public init(
        id: String,
        name: String,
        cron: String = "0 9 * * *",
        prompt: String,
        triggerType: String = "cron",
        accepted: Bool = false,
        dismissed: Bool = false
    ) {
        self.id = id
        self.name = name
        self.cron = cron
        self.prompt = prompt
        self.triggerType = triggerType
        self.accepted = accepted
        self.dismissed = dismissed
    }
}

public struct AttachmentRef: Sendable, Hashable, Codable, Identifiable {
    public var id: String { path ?? name }
    public var kind: String
    public var path: String?
    public var name: String
    public var mimeType: String?
    public var width: Int?
    public var height: Int?
    public var sizeBytes: Int?
    public var dataUrl: String?
    public var transcript: String?
    public var caption: String?
    public var sourceEntryId: String?
    public var durationMs: Double?
    public var peaks: [Double]?
    public var audioStatus: String?
    public var audioError: String?
    public var liveStreamUrl: String?

    public init(
        kind: String,
        path: String? = nil,
        name: String,
        mimeType: String? = nil,
        width: Int? = nil,
        height: Int? = nil,
        sizeBytes: Int? = nil,
        dataUrl: String? = nil,
        transcript: String? = nil,
        caption: String? = nil,
        sourceEntryId: String? = nil,
        durationMs: Double? = nil,
        peaks: [Double]? = nil,
        audioStatus: String? = nil,
        audioError: String? = nil,
        liveStreamUrl: String? = nil
    ) {
        self.kind = kind
        self.path = path
        self.name = name
        self.mimeType = mimeType
        self.width = width
        self.height = height
        self.sizeBytes = sizeBytes
        self.dataUrl = dataUrl
        self.transcript = transcript
        self.caption = caption
        self.sourceEntryId = sourceEntryId
        self.durationMs = durationMs
        self.peaks = peaks
        self.audioStatus = audioStatus
        self.audioError = audioError
        self.liveStreamUrl = liveStreamUrl
    }
}

public enum LocalSendStatus: String, Sendable, Hashable, Codable {
    case sending
    case failed
}

public struct TranscriptAuthor: Sendable, Hashable, Codable {
    public var id: String
    public var name: String
    public var kind: String?
}

/// Canonical transcript entry covering all 14 kinds in `API_CONTRACT` §6.2 while
/// preserving unknown kinds and original wire JSON for forward compatibility.
public struct TranscriptEntry: Sendable, Hashable, Identifiable, Codable {
    public var id: String
    public var kind: String
    public var seq: Double?
    public var timestampMs: Double
    public var batchId: String?
    public var clientNonce: String?
    public var requestId: String?
    public var branched: Bool
    public var author: TranscriptAuthor?
    public var replyTo: String?
    public var senderName: String?

    // Payload projections
    public var role: String?
    public var content: String?
    public var channel: String?
    public var fromAgent: String?
    public var toAgent: String?
    public var isStreaming: Bool
    public var durationMs: Double?
    public var toolCallId: String?
    public var toolName: String?
    public var toolInput: JSONValue?
    public var toolStatus: String?
    public var toolOutput: String?
    public var toolIsError: Bool
    public var attachments: [AttachmentRef]
    public var messageType: String?
    public var mergedEntryIds: [String]?

    // Normalised views
    public var approval: NormalisedApproval?
    public var form: NormalisedForm?
    public var routineSuggestion: NormalisedRoutineSuggestion?
    public var handoffReason: String?
    public var handoffVncUrl: String?
    public var handoffPreviewDataUrl: String?
    public var handoffResolved: Bool
    public var subagentId: String?
    public var subagentName: String?
    public var subagentStatus: String?
    public var subagentSummary: String?
    public var turnStatus: String?
    public var turnError: String?
    public var compactionSummary: String?
    public var call: VoiceCallRecord?
    public var voiceCallReceipt: VoiceCallReceipt?
    public var voiceMemo: Bool = false
    public var editedAtMs: Double?
    public var regeneratedFromEntryId: String?
    public var replyCount: Int?

    // Local optimistic / outbox metadata
    public var localSendStatus: LocalSendStatus?
    public var localSendError: String?

    public var raw: JSONValue

    public init(id: String, kind: String, seq: Double? = nil, timestampMs: Double = Date().timeIntervalSince1970 * 1000,
                role: String? = nil, content: String? = nil, isStreaming: Bool = false,
                clientNonce: String? = nil, replyTo: String? = nil,
                attachments: [AttachmentRef] = [],
                call: VoiceCallRecord? = nil,
                voiceCallReceipt: VoiceCallReceipt? = nil,
                voiceMemo: Bool = false,
                localSendStatus: LocalSendStatus? = nil, localSendError: String? = nil,
                raw: JSONValue = .object([:])) {
        self.id = id
        self.kind = kind
        self.seq = seq
        self.timestampMs = timestampMs
        self.batchId = nil
        self.clientNonce = clientNonce
        self.requestId = nil
        self.branched = false
        self.author = nil
        self.replyTo = replyTo
        self.senderName = nil
        self.role = role
        self.content = content
        self.channel = nil
        self.fromAgent = nil
        self.toAgent = nil
        self.isStreaming = isStreaming
        self.durationMs = nil
        self.toolCallId = nil
        self.toolName = nil
        self.toolInput = nil
        self.toolStatus = nil
        self.toolOutput = nil
        self.toolIsError = false
        self.attachments = attachments
        self.messageType = nil
        self.mergedEntryIds = nil
        self.approval = nil
        self.form = nil
        self.routineSuggestion = nil
        self.handoffReason = nil
        self.handoffVncUrl = nil
        self.handoffPreviewDataUrl = nil
        self.handoffResolved = false
        self.subagentId = nil
        self.subagentName = nil
        self.subagentStatus = nil
        self.subagentSummary = nil
        self.turnStatus = nil
        self.turnError = nil
        self.compactionSummary = nil
        self.call = call
        self.voiceCallReceipt = voiceCallReceipt
        self.voiceMemo = voiceMemo
        self.editedAtMs = nil
        self.regeneratedFromEntryId = nil
        self.replyCount = nil
        self.localSendStatus = localSendStatus
        self.localSendError = localSendError
        self.raw = raw
    }
}

// MARK: - Reactions & Feedback (persisted on the wire entry)

extension TranscriptEntry {
    /// Canonical quick-reaction bar (7 emoji) shown by the long-press overlay.
    public static let quickReactions: [String] = ["👍", "❤️", "😂", "😮", "😢", "🔥", "👎"]

    /// Extended 28-emoji picker behind the `+` button.
    public static let extendedReactions: [String] = [
        "👍", "👎", "❤️", "🔥", "😂", "😮", "😢", "😡",
        "🎉", "👏", "🙏", "💯", "🤔", "😍", "🥳", "😎",
        "🤯", "😅", "🙌", "💪", "✅", "❌", "⭐️", "💡",
        "👀", "🚀", "🤝", "☕️",
    ]

    /// `reactions: { emoji: [reactorId] }` as carried on transcript entries.
    public var reactions: [String: [String]] {
        get { TranscriptNormaliser.parseReactions(raw["reactions"]) }
        set {
            var obj = raw.object ?? [:]
            let cleaned = newValue.filter { !$0.value.isEmpty }
            if cleaned.isEmpty {
                obj.removeValue(forKey: "reactions")
            } else {
                obj["reactions"] = .object(cleaned.mapValues { .array($0.map(JSONValue.string)) })
            }
            raw = .object(obj)
        }
    }

    /// Legacy thumbs feedback (`"up"` / `"down"`) if the Host recorded one.
    public var feedback: String? {
        get { raw["feedback"]?.text }
        set {
            var obj = raw.object ?? [:]
            if let newValue { obj["feedback"] = .string(newValue) } else { obj.removeValue(forKey: "feedback") }
            raw = .object(obj)
        }
    }

    /// Reactions sorted for display: quick-bar order first, then by count, then alphabetically.
    public var reactionSummaries: [ReactionSummary] {
        let map = reactions
        let order = Self.extendedReactions
        return map.map { ReactionSummary(emoji: $0.key, reactors: $0.value) }
            .sorted { a, b in
                let ia = order.firstIndex(of: a.emoji) ?? Int.max
                let ib = order.firstIndex(of: b.emoji) ?? Int.max
                if ia != ib { return ia < ib }
                return a.emoji < b.emoji
            }
    }

    public var isQueued: Bool {
        raw["queued"]?.bool ?? (raw["status"]?.string == "queued")
    }

    /// Estimates spoken audio duration in milliseconds from transcript text for borderless voice memos.
    public static func estimateSpokenDurationMs(_ text: String) -> Double {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return 0 }
        var cjkCount = 0
        var latinPart = ""
        latinPart.reserveCapacity(trimmed.count)
        for scalar in trimmed.unicodeScalars {
            let v = scalar.value
            if (0x4E00...0x9FFF).contains(v) || (0x3040...0x30FF).contains(v) || (0xAC00...0xD7AF).contains(v) {
                cjkCount += 1
            } else {
                latinPart.unicodeScalars.append(scalar)
            }
        }
        let words = latinPart.split(whereSeparator: { $0.isWhitespace || $0.isPunctuation }).count
        let cjkSeconds = Double(cjkCount) / 4.2
        let wordSeconds = Double(words) / 2.5
        let totalSeconds = max(1.2, cjkSeconds + wordSeconds)
        return (totalSeconds * 1000.0).rounded()
    }

    /// Returns a copy with `reactor`'s reaction toggled (optimistic local mutation).
    public func togglingReaction(_ emoji: String, reactor: String) -> TranscriptEntry {
        var copy = self
        var map = reactions
        var list = map[emoji] ?? []
        if let idx = list.firstIndex(of: reactor) { list.remove(at: idx) } else { list.append(reactor) }
        map[emoji] = list
        copy.reactions = map
        return copy
    }
}

public struct ReactionSummary: Sendable, Hashable, Identifiable {
    public var emoji: String
    public var reactors: [String]
    public var id: String { emoji }
    public var count: Int { reactors.count }
    public func includes(_ reactor: String) -> Bool { reactors.contains(reactor) }
}

public enum TranscriptNormaliser {
    /// Parses the wire `reactions` object. Tolerates arrays of reactor ids, a bare count number,
    /// and drops empty / malformed buckets.
    public static func parseReactions(_ value: JSONValue?) -> [String: [String]] {
        guard let obj = value?.object else { return [:] }
        var out: [String: [String]] = [:]
        for (emoji, v) in obj {
            if let arr = v.array {
                let ids = arr.compactMap { $0.string }
                if !ids.isEmpty { out[emoji] = ids }
            } else if let n = v.int, n > 0 {
                out[emoji] = (0..<n).map { "anon-\($0)" }
            }
        }
        return out
    }

    public static let approvalTypes: Set<String> = [
        "auto-review-approval",
        "local-tool-permission",
        "connector-grant",
        "virtual-card-approval",
        "meeting-join-consent",
        "cookie-origin-approval",
        "publish-approval",
        "x-money-challenge",
        "credential-request",
    ]

    public static let nonDeletableKinds: Set<String> = [
        "request-id", "tool-call", "tool-result", "reasoning", "thinking",
        "status", "context-compaction", "memory-extraction",
        "introduction-pending", "runner-event", "turn-started", "turn-ended",
        "approval", "form", "handoff", "subagent",
        "voice-call", "voice-call-receipt",
    ]

    public static let hiddenWireKinds: Set<String> = [
        "request-id", "status", "memory-extraction",
        "introduction-pending", "runner-event",
        "reasoning", "thinking",
    ]

    private static let chatEntryKinds: Set<String> = [
        "message", "send-message", "user-attachment", "approval", "form",
    ]

    private static let questionSupersededMs: Double = 120_000

    public static func normalise(_ json: JSONValue, nowMs: Double = Date().timeIntervalSince1970 * 1000) -> TranscriptEntry? {
        guard let rawKind = json["kind"]?.string else { return nil }
        let id = json["id"]?.text ?? UUID().uuidString
        let ts = json["timestampMs"]?.double ?? json["createdAtMs"]?.double ?? nowMs

        // Map legacy `thinking` to `reasoning`
        let kind = rawKind == "thinking" ? "reasoning" : rawKind

        var entry = TranscriptEntry(id: id, kind: kind, seq: json["seq"]?.double, timestampMs: ts, raw: json)
        entry.batchId = json["batchId"]?.text
        entry.clientNonce = json["clientNonce"]?.text
        entry.requestId = json["requestId"]?.text
        entry.branched = json["branched"]?.bool ?? false
        entry.replyTo = json["replyTo"]?.text
        entry.senderName = json["senderName"]?.text
        entry.editedAtMs = json["editedAtMs"]?.double
        entry.regeneratedFromEntryId = json["regeneratedFromEntryId"]?.text
        entry.replyCount = json["replyCount"]?.int
        entry.voiceMemo = json["voiceMemo"]?.bool
            ?? json["voice_memo"]?.bool
            ?? json["message"]?["voiceMemo"]?.bool
            ?? json["message"]?["voice_memo"]?.bool
            ?? false
        if let callJson = json["call"], let record = VoiceCallRecord(json: callJson, fallbackId: id) {
            entry.call = record
        }
        if let a = json["author"], let aid = a["id"]?.text {
            entry.author = TranscriptAuthor(id: aid, name: a["name"]?.text ?? aid, kind: a["kind"]?.text)
        }

        switch kind {
        case "voice-call", "voice-call-receipt":
            entry.kind = "voice-call"
            let receipt = normaliseVoiceCallReceipt(entry: entry, json: json, msg: json["message"])
            entry.voiceCallReceipt = receipt
            if entry.call == nil {
                entry.call = VoiceCallRecord(
                    callId: receipt.callId,
                    durationMs: receipt.durationMs,
                    startedAtMs: receipt.startedAtMs,
                    endedAtMs: receipt.endedAtMs,
                    ending: receipt.ending,
                    description: receipt.summary,
                    summary: receipt.summary,
                    turns: receipt.turns
                )
            }

        case "message":
            entry.role = json["role"]?.string ?? "assistant"
            let rawText = json["content"]?.string ?? json["message"]?["content"]?.string ?? json["message"]?["text"]?.string ?? ""
            if let rt = json["richText"] ?? json["message"]?["richText"], !rt.isNull {
                let parsed = ProseMirrorRichTextParser.toMarkdown(rt)
                entry.content = parsed.isEmpty ? rawText : parsed
            } else if let pm = ProseMirrorRichTextParser.parseIfJSON(rawText) {
                entry.content = pm
            } else {
                entry.content = rawText
            }
            entry.channel = json["channel"]?.text
            entry.fromAgent = json["fromAgent"]?["id"]?.text ?? json["fromAgent"]?.text
            entry.toAgent = json["toAgent"]?["id"]?.text ?? json["toAgent"]?.text
            entry.isStreaming = json["isStreaming"]?.bool ?? false
            entry.attachments = parseAttachments(from: json)

        case "agent-message":
            entry.role = json["role"]?.string ?? "assistant"
            let rawText = json["content"]?.string ?? json["message"]?["content"]?.string ?? json["message"]?["text"]?.string ?? ""
            if let rt = json["richText"] ?? json["message"]?["richText"], !rt.isNull {
                let parsed = ProseMirrorRichTextParser.toMarkdown(rt)
                entry.content = parsed.isEmpty ? rawText : parsed
            } else if let pm = ProseMirrorRichTextParser.parseIfJSON(rawText) {
                entry.content = pm
            } else {
                entry.content = rawText
            }
            entry.fromAgent = json["fromAgent"]?["id"]?.text ?? json["fromAgent"]?.text
            entry.toAgent = json["toAgent"]?["id"]?.text ?? json["toAgent"]?.text
            entry.attachments = parseAttachments(from: json)

        case "user-attachment":
            entry.role = "user"
            let path = json["file_path"]?.text ?? json["path"]?.text
            let name = json["file_name"]?.text ?? json["fileName"]?.text ?? (path.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "attachment")
            let mime = json["mimeType"]?.text ?? json["mime_type"]?.text ?? json["type"]?.text
            let attKind = inferAttachmentKind(mime: mime, filename: name)
            entry.attachments = [AttachmentRef(kind: attKind, path: path, name: name, mimeType: mime,
                                               width: json["width"]?.int, height: json["height"]?.int,
                                               sizeBytes: json["sizeBytes"]?.int,
                                               transcript: json["transcript"]?.text ?? json["transcription"]?.text,
                                               durationMs: json["durationMs"]?.double ?? json["duration_ms"]?.double,
                                               peaks: json["peaks"]?.array?.compactMap(\.double))]

        case "reasoning":
            entry.content = json["text"]?.string ?? json["content"]?.string ?? ""
            entry.isStreaming = json["isStreaming"]?.bool ?? false
            entry.durationMs = json["durationMs"]?.double

        case "tool-call":
            entry.toolCallId = json["toolCallId"]?.text ?? id
            entry.toolName = json["name"]?.text ?? "tool"
            entry.toolInput = json["input"]
            entry.toolStatus = json["status"]?.text ?? "running"

        case "tool-result":
            entry.toolCallId = json["toolCallId"]?.text ?? id
            if let str = json["output"]?.string {
                entry.toolOutput = str
            } else if let obj = json["output"], !obj.isNull, let d = try? obj.encoded(), let s = String(data: d, encoding: .utf8) {
                entry.toolOutput = s
            }
            entry.toolIsError = json["isError"]?.bool ?? false

        case "approval":
            entry.approval = parseNormalisedApproval(json, nowMs: nowMs)

        case "form":
            entry.form = parseNormalisedForm(json)

        case "handoff":
            entry.handoffReason = json["reason"]?.text ?? L10n.t("需要你接管电脑", "Take over computer")
            entry.handoffVncUrl = json["vncUrl"]?.text
            entry.handoffPreviewDataUrl = json["snapshot"]?.text ?? json["preview"]?.text ?? json["screenshot"]?.text ?? json["imageDataUrl"]?.text
            entry.handoffResolved = json["resolved"]?.bool ?? false

        case "routine-suggestion", "routine_suggestion", "automation-suggestion":
            entry.routineSuggestion = parseRoutineSuggestion(from: json, msg: json["routineSuggestion"] ?? json["routine"] ?? json["automation"] ?? json["suggestion"] ?? json, id: id)

        case "subagent":
            entry.subagentId = json["subagentId"]?.text ?? id
            entry.subagentName = json["name"]?.text ?? "Subagent"
            entry.subagentStatus = json["status"]?.text ?? "running"
            entry.subagentSummary = json["summary"]?.text

        case "context-compaction":
            entry.compactionSummary = json["summary"]?.text

        case "turn-ended":
            entry.turnStatus = json["status"]?.text
            entry.turnError = json["error"]?.text

        case "send-message":
            let msg = json["message"] ?? .object([:])
            let msgType = msg["type"]?.string ?? "text"
            let msgTypeLower = msgType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            entry.messageType = msgTypeLower
            entry.channel = msg["channel"]?.text ?? json["channel"]?.text
            entry.fromAgent = json["fromAgent"]?["id"]?.text ?? json["fromAgent"]?.text ?? msg["fromAgent"]?["id"]?.text ?? msg["fromAgent"]?.text
            entry.toAgent = json["toAgent"]?["id"]?.text ?? json["toAgent"]?.text ?? msg["toAgent"]?["id"]?.text ?? msg["toAgent"]?.text
            entry.isStreaming = json["streaming"]?.bool ?? false
            entry.role = "assistant"
            entry.attachments = parseAttachments(from: msg)
            if entry.attachments.isEmpty {
                entry.attachments = parseAttachments(from: json)
            }

            if msgType == "voice-call-receipt" || msgType == "voice-call" {
                entry.kind = "voice-call"
                let receipt = normaliseVoiceCallReceipt(entry: entry, json: json, msg: msg)
                entry.voiceCallReceipt = receipt
                if entry.call == nil {
                    entry.call = VoiceCallRecord(
                        callId: receipt.callId,
                        durationMs: receipt.durationMs,
                        startedAtMs: receipt.startedAtMs,
                        endedAtMs: receipt.endedAtMs,
                        ending: receipt.ending,
                        description: receipt.summary,
                        summary: receipt.summary,
                        turns: receipt.turns
                    )
                }
            } else if approvalTypes.contains(msgType) {
                entry.kind = "approval"
                entry.approval = normaliseApproval(from: json, msg: msg, approvalType: msgType, id: id, nowMs: nowMs)
            } else if msgType == "widget" || msgType == "user-form" {
                entry.kind = "form"
                entry.form = normaliseForm(from: json, msg: msg, formType: msgType, id: id)
            } else if msgType == "routine-suggestion" || msgType == "routine_suggestion" || msgType == "automation-suggestion" {
                entry.kind = "routine-suggestion"
                entry.routineSuggestion = parseRoutineSuggestion(
                    from: json,
                    msg: msg["routineSuggestion"] ?? msg["routine"] ?? msg["automation"] ?? msg["suggestion"] ?? msg,
                    id: id
                )
            } else {
                let rawText = msg["content"]?.string ?? msg["text"]?.string ?? msg["caption"]?.string ?? ""
                let resolvedText: String
                if let rt = msg["richText"] ?? json["richText"], !rt.isNull {
                    let parsed = ProseMirrorRichTextParser.toMarkdown(rt)
                    resolvedText = parsed.isEmpty ? rawText : parsed
                } else if let pm = ProseMirrorRichTextParser.parseIfJSON(rawText) {
                    resolvedText = pm
                } else {
                    resolvedText = rawText
                }

                let isAllImages = !entry.attachments.isEmpty && entry.attachments.allSatisfy {
                    inferAttachmentKind(mime: $0.mimeType, filename: $0.name) == "image" || $0.kind.lowercased() == "image"
                }
                let isAllVideos = !entry.attachments.isEmpty && entry.attachments.allSatisfy {
                    inferAttachmentKind(mime: $0.mimeType, filename: $0.name) == "video" || $0.kind.lowercased() == "video"
                }
                let isCaptionedMedia = !entry.isStreaming
                    && entry.fromAgent == nil
                    && entry.toAgent == nil
                    && !entry.voiceMemo
                    && (((msgTypeLower == "image" || msgTypeLower == "photo") && isAllImages)
                        || (msgTypeLower == "video" && isAllVideos))

                if isCaptionedMedia {
                    let captionText = resolvedText.trimmingCharacters(in: .whitespacesAndNewlines)
                    entry.attachments = entry.attachments.enumerated().map { idx, att in
                        var copy = att
                        copy.sourceEntryId = copy.sourceEntryId ?? entry.id
                        if !captionText.isEmpty && (copy.caption?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) && idx == 0 {
                            copy.caption = captionText
                        }
                        return copy
                    }
                    entry.content = nil
                } else {
                    entry.content = resolvedText
                }
            }

        default:
            if entry.call != nil {
                entry.voiceCallReceipt = normaliseVoiceCallReceipt(entry: entry, json: json, msg: json["message"])
            }
            break
        }

        return entry
    }

    public static func isDeletable(_ entry: TranscriptEntry) -> Bool {
        if entry.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return false }
        if entry.localSendStatus != nil { return true }
        if nonDeletableKinds.contains(entry.kind) { return false }
        if entry.voiceCallReceipt != nil { return false }
        if entry.kind == "message" {
            return entry.role == "user" || entry.role == "assistant"
        }
        return entry.kind == "send-message" || entry.kind == "agent-message" || entry.kind == "user-attachment"
    }

    private static let stripMarkdownRegexes: [(NSRegularExpression, String)] = {
        let specs: [(String, String)] = [
            (#"```[a-zA-Z0-9_-]*\s*"#, " "),
            (#"```"#, " "),
            (#"!\[([^\]]*)\]\([^)]*\)"#, "$1"),
            (#"\[([^\]]+)\]\([^)]*\)"#, "$1"),
            (#"(?m)^\s{0,3}#{1,6}\s+"#, ""),
            (#"(?m)^\s{0,3}>\s?"#, ""),
            (#"(?m)^\s{0,3}[-*+]\s+"#, ""),
            (#"`([^`]+)`"#, "$1"),
            (#"\*\*([^*]+)\*\*"#, "$1"),
            (#"(?<![\p{L}\p{N}_])__(?!\s)([^_\n]*(?:_(?!_)[^_\n]*)*?)(?<!\s)__(?![\p{L}\p{N}_])"#, "$1"),
            (#"~~([^~]+)~~"#, "$1"),
            (#"(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)"#, "$1"),
            (#"(?<![\p{L}\p{N}_])_(?!\s)([^_\n]*(?:(?<=[\p{L}\p{N}])_(?=[\p{L}\p{N}])[^_\n]*)*?)(?<!\s)_(?![\p{L}\p{N}_])"#, "$1"),
            (#"\s+"#, " "),
        ]
        return specs.compactMap { pattern, template in
            guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
            return (regex, template)
        }
    }()

    /// Strips raw Markdown syntax for clean single-line previews in Home rows and Search snippets.
    public static func stripMarkdownForPreview(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var out = trimmed
        for (regex, template) in Self.stripMarkdownRegexes {
            let range = NSRange(out.startIndex..., in: out)
            out = regex.stringByReplacingMatches(in: out, options: [], range: range, withTemplate: template)
        }
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Formats notification banner body text for plain-text iOS system notifications
    /// (`UNMutableNotificationContent.body`), Live Activities, and notification lists.
    /// Normalizes `<think>`, `<br>`, truncated 200-char Markdown delimiters, and strips raw syntax.
    public static func formatNotificationBody(_ raw: String, fallback: String = "") -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return fallback }
        let normalized = trimmed.normalizedRichPreviewMarkdown
        let stripped = stripMarkdownForPreview(normalized)
        if !stripped.isEmpty {
            return stripped
        }
        let noThink = trimmed
            .replacingOccurrences(of: #"(?is)<think>.*?(?:</think>|$)"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return noThink.isEmpty ? fallback : noThink
    }

    private static func normaliseVoiceCallReceipt(
        entry: TranscriptEntry,
        json: JSONValue,
        msg: JSONValue?
    ) -> VoiceCallReceipt {
        let callObj = entry.call
        let nestedCall = msg?["call"]
        let src: JSONValue? = (nestedCall?.object != nil) ? nestedCall : msg
        let conversationTurns = json["conversation"]?["turns"]?.array
        let topLevelTurns = json["turns"]?.array

        let turns: [VoiceCallTurn]
        if let callObj, !callObj.turns.isEmpty {
            turns = callObj.turns
        } else if let arr = src?["turns"]?.array, !arr.isEmpty {
            turns = arr.enumerated().compactMap { idx, item in
                VoiceCallTurn(json: item, fallbackId: "\(entry.id)-t\(idx)")
            }
        } else if let arr = conversationTurns, !arr.isEmpty {
            turns = arr.enumerated().compactMap { idx, item in
                VoiceCallTurn(json: item, fallbackId: "\(entry.id)-t\(idx)")
            }
        } else if let arr = topLevelTurns, !arr.isEmpty {
            turns = arr.enumerated().compactMap { idx, item in
                VoiceCallTurn(json: item, fallbackId: "\(entry.id)-t\(idx)")
            }
        } else {
            turns = []
        }

        let callId: String = {
            if let c = callObj?.callId, !c.isEmpty { return c }
            if let c = src?["callId"]?.text, !c.isEmpty { return c }
            if let c = json["callId"]?.text, !c.isEmpty { return c }
            if entry.id.hasPrefix("voice-call-") {
                let stripped = String(entry.id.dropFirst("voice-call-".count))
                if !stripped.isEmpty { return stripped }
            }
            return entry.id
        }()
        let endedAt: Double = {
            if let e = callObj?.endedAtMs, e > 0 { return e }
            if let e = src?["endedAtMs"]?.double, e > 0 { return e }
            if let e = json["endedAtMs"]?.double, e > 0 { return e }
            return entry.timestampMs
        }()
        let durationMs: Double = {
            if let d = callObj?.durationMs, d > 0 { return d }
            if let d = src?["durationMs"]?.double, d > 0 { return d }
            if let d = json["durationMs"]?.double, d > 0 { return d }
            let rawStart = callObj?.startedAtMs ?? src?["startedAtMs"]?.double ?? json["startedAtMs"]?.double ?? 0
            if rawStart > 0 && endedAt > rawStart {
                return endedAt - rawStart
            }
            return 0
        }()
        let startedAt: Double = {
            if let s = callObj?.startedAtMs, s > 0 { return s }
            if let s = src?["startedAtMs"]?.double, s > 0 { return s }
            if let s = json["startedAtMs"]?.double, s > 0 { return s }
            return durationMs > 0 ? max(0, endedAt - durationMs) : endedAt
        }()
        let turnCount = callObj?.turnCount ?? src?["turnCount"]?.int ?? json["turnCount"]?.int
        let ending = callObj?.ending ?? src?["ending"]?.text
        let summaryCandidates: [String?] = [
            callObj?.description,
            callObj?.summary,
            src?["description"]?.text,
            src?["summary"]?.text,
            json["summary"]?.text,
            json["content"]?.text,
            turns.first(where: { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })?.text
        ]
        let summary = summaryCandidates.compactMap { s -> String? in
            guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
            return t
        }.first

        return VoiceCallReceipt(
            entryId: entry.id,
            callId: callId,
            durationMs: durationMs,
            startedAtMs: startedAt,
            endedAtMs: endedAt,
            ending: ending,
            summary: summary,
            turns: turns,
            turnCount: turnCount
        )
    }

    public static func isVisibleInChat(_ entry: TranscriptEntry) -> Bool {
        if entry.branched { return false }
        if hiddenWireKinds.contains(entry.kind) { return false }
        if let ch = entry.channel, ch.hasPrefix("voice:") || ch.hasPrefix("meeting:") || ch.hasPrefix("meeting-request:") {
            return false
        }
        if entry.kind == "message" {
            if entry.role == "system" { return false }
        }
        if entry.kind == "turn-started" || entry.kind == "tool-result" { return false }
        if entry.kind == "turn-ended" && entry.turnStatus != "error" { return false }
        return true
    }

    /// Derives `pendingAction` from the transcript tail per `API_CONTRACT` §6.3.
    public static func derivePendingAction(from entries: [TranscriptEntry], nowMs: Double = Date().timeIntervalSince1970 * 1000) -> PendingAction? {
        var settledQuestions = false
        var latestBotAt: Double? = nil

        for entry in entries.reversed() {
            if entry.branched { continue }
            guard chatEntryKinds.contains(entry.kind) else { continue }

            let isUser = entry.kind == "user-attachment" || (entry.kind == "message" && entry.role == "user")
            if isUser {
                settledQuestions = true
                continue
            }

            if entry.kind == "approval", let apr = entry.approval {
                let effectiveStatus: ApprovalStatus
                if apr.status == .pending, let exp = apr.expiresAtMs, nowMs >= exp {
                    effectiveStatus = .expired
                } else {
                    effectiveStatus = apr.status
                }
                if effectiveStatus == .pending {
                    return PendingAction(kind: .approval, since: entry.timestampMs, entryId: entry.id)
                }
            } else if entry.kind == "form", let form = entry.form {
                if form.resolved {
                    settledQuestions = true
                } else {
                    let superseded = latestBotAt.map { $0 - entry.timestampMs > questionSupersededMs } ?? false
                    let hasPrompt = form.formType == "user-form" || !form.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    if !settledQuestions && !superseded && hasPrompt {
                        return PendingAction(kind: .question, since: entry.timestampMs, entryId: entry.id)
                    }
                }
            }

            if entry.timestampMs > 0 && latestBotAt == nil {
                latestBotAt = entry.timestampMs
            }
        }

        return nil
    }

    // MARK: - Private helpers

    private static func parseApprovalSource(_ raw: JSONValue?) -> ApprovalSource? {
        guard let raw, let kind = raw["kind"]?.text, !kind.isEmpty else { return nil }
        return ApprovalSource(
            kind: kind,
            subagentId: raw["subagentId"]?.text,
            subagentType: raw["subagentType"]?.text,
            workerName: raw["workerName"]?.text,
            taskSummary: raw["taskSummary"]?.text
        )
    }

    private static func normaliseApproval(from json: JSONValue, msg: JSONValue, approvalType: String, id: String, nowMs: Double) -> NormalisedApproval {
        let box: JSONValue?
        switch approvalType {
        case "local-tool-permission", "connector-grant":
            box = msg["ask"]
        case "x-money-challenge":
            box = msg["challenge"]
        case "credential-request":
            box = msg["credentialRequest"]
        default:
            box = msg["approval"]
        }

        let expiresAtMs = box?["expiresAtMs"]?.double ?? box?["expiresAt"]?.double
        let rawStatus = box?["status"]?.string
        let credResolved = json["credentialResolution"].map { !$0.isNull } ?? false
        let status = mapApprovalStatus(raw: rawStatus, expiresAtMs: expiresAtMs, nowMs: nowMs, credentialResolved: credResolved)
        let title = box?["title"]?.text
            ?? box?["summary"]?.text
            ?? msg["title"]?.text
            ?? box?["toolName"]?.text
            ?? approvalType
        let detail = box?["detail"]?.text ?? box?["command"]?.text
        let source = parseApprovalSource(box?["source"]) ?? parseApprovalSource(msg["source"])

        return NormalisedApproval(
            approvalType: approvalType,
            status: status,
            requestId: box?["requestId"]?.text ?? msg["requestId"]?.text ?? json["requestId"]?.text ?? id,
            toolName: box?["toolName"]?.text,
            title: title,
            subtitle: box?["subtitle"]?.text ?? msg["content"]?.text,
            detail: detail,
            reason: box?["reason"]?.text,
            command: box?["command"]?.text,
            expiresAtMs: expiresAtMs,
            actions: [
                ApprovalActionOption(id: "deny", label: L10n.t("拒绝", "Deny")),
                ApprovalActionOption(id: "allow-once", label: L10n.t("允许一次", "Allow once")),
                ApprovalActionOption(id: "always", label: L10n.t("始终允许", "Always allow")),
            ],
            source: source
        )
    }

    private static func parseNormalisedApproval(_ json: JSONValue, nowMs: Double) -> NormalisedApproval {
        let expiresAtMs = json["expiresAtMs"]?.double
        let credResolved = json["credentialResolution"].map { !$0.isNull } ?? false
        let status = mapApprovalStatus(raw: json["status"]?.string, expiresAtMs: expiresAtMs, nowMs: nowMs, credentialResolved: credResolved)
        let source = parseApprovalSource(json["source"])
        return NormalisedApproval(
            approvalType: json["approvalType"]?.text ?? "auto-review-approval",
            status: status,
            requestId: json["requestId"]?.text ?? json["id"]?.text ?? "",
            toolName: json["toolName"]?.text,
            title: json["title"]?.text ?? L10n.t("需要确认", "Approval required"),
            subtitle: json["subtitle"]?.text,
            detail: json["detail"]?.text ?? json["command"]?.text,
            reason: json["reason"]?.text,
            command: json["command"]?.text,
            expiresAtMs: expiresAtMs,
            actions: [
                ApprovalActionOption(id: "deny", label: L10n.t("拒绝", "Deny")),
                ApprovalActionOption(id: "allow-once", label: L10n.t("允许一次", "Allow once")),
                ApprovalActionOption(id: "always", label: L10n.t("始终允许", "Always allow")),
            ],
            source: source
        )
    }

    private static func parseRoutineSuggestion(from json: JSONValue, msg: JSONValue, id: String) -> NormalisedRoutineSuggestion {
        let name = msg["name"]?.text ?? msg["title"]?.text ?? json["title"]?.text ?? L10n.t("建议的例行任务", "Suggested Routine")
        let cron = msg["cron"]?.text ?? msg["schedule"]?.text ?? "0 9 * * *"
        let prompt = msg["prompt"]?.text ?? msg["content"]?.text ?? msg["description"]?.text ?? ""
        let triggerType = msg["triggerType"]?.text ?? (cron.isEmpty ? "webhook" : "cron")
        let accepted = (json["accepted"]?.bool ?? false) || (msg["accepted"]?.bool ?? false) || json["status"]?.string == "accepted"
        let dismissed = (json["dismissed"]?.bool ?? false) || (msg["dismissed"]?.bool ?? false) || json["status"]?.string == "dismissed"
        return NormalisedRoutineSuggestion(
            id: msg["id"]?.text ?? json["requestId"]?.text ?? id,
            name: name,
            cron: cron,
            prompt: prompt,
            triggerType: triggerType,
            accepted: accepted,
            dismissed: dismissed
        )
    }

    private static func mapApprovalStatus(raw: String?, expiresAtMs: Double?, nowMs: Double, credentialResolved: Bool) -> ApprovalStatus {
        if credentialResolved { return .approved }
        switch raw {
        case "approved", "allowed": return .approved
        case "always", "always-allowed": return .alwaysAllowed
        case "denied", "rejected": return .denied
        case "expired": return .expired
        default:
            if let exp = expiresAtMs, nowMs >= exp { return .expired }
            return .pending
        }
    }

    private static func normaliseForm(from json: JSONValue, msg: JSONValue, formType: String, id: String) -> NormalisedForm {
        let container = formType == "widget" ? msg["widget"] : msg["form"]
        let prompt = container?["prompt"]?.text ?? msg["title"]?.text ?? msg["content"]?.text ?? ""
        let fields = parseFields(container?["fields"]?.array ?? [])
        let options = parseOptions(container?["options"]?.array ?? [])
        let steps = parseSteps(container?["steps"]?.array ?? [])
        let dismissed = (json["widgetDismissed"]?.bool ?? false) || (json["formDismissed"]?.bool ?? false) || (json["formResolution"]?["dismissed"]?.bool ?? false)
        let hasResponse = json["respondedValue"].map { !$0.isNull } ?? false
        let hasResolution = json["formResolution"].map { !$0.isNull } ?? false
        let resolved = formType == "widget" ? (hasResponse || dismissed || hasResolution) : (hasResolution || dismissed)
        let valueText = json["respondedValue"]?.text ?? json["formResolution"]?["summary"]?.text

        return NormalisedForm(
            formType: formType,
            requestId: container?["requestId"]?.text ?? json["requestId"]?.text ?? id,
            prompt: prompt,
            title: container?["title"]?.text,
            description: container?["description"]?.text,
            helpText: container?["helpText"]?.text,
            multiSelect: container?["multiSelect"]?.bool ?? false,
            allowCustom: container?["allowCustom"]?.bool ?? false,
            steps: steps,
            fields: fields,
            options: options,
            resolved: resolved,
            dismissed: dismissed,
            valueText: valueText
        )
    }

    private static func parseNormalisedForm(_ json: JSONValue) -> NormalisedForm {
        let box = json["form"] ?? json["widget"] ?? json
        let formType = json["formType"]?.text
            ?? (json["widget"] != nil ? "widget" : "user-form")
        let fields = parseFields(box["fields"]?.array ?? [])
        let options = parseOptions(box["options"]?.array ?? [])
        let steps = parseSteps(box["steps"]?.array ?? [])
        let dismissed = json["status"]?.string == "dismissed"
            || (json["dismissed"]?.bool ?? false)
            || (json["formDismissed"]?.bool ?? false)
            || (json["widgetDismissed"]?.bool ?? false)
            || (json["formResolution"]?["dismissed"]?.bool ?? false)
        let valueText = json["value"]?.text
            ?? json["respondedValue"]?.text
            ?? json["formResolution"]?["summary"]?.text
        let resolved = (json["resolved"]?.bool ?? false) || dismissed || valueText != nil
        return NormalisedForm(
            formType: formType,
            requestId: box["requestId"]?.text ?? json["requestId"]?.text ?? json["id"]?.text ?? "",
            prompt: box["prompt"]?.text ?? "",
            title: box["title"]?.text,
            description: box["description"]?.text,
            helpText: box["helpText"]?.text,
            multiSelect: box["multiSelect"]?.bool ?? false,
            allowCustom: box["allowCustom"]?.bool ?? false,
            steps: steps,
            fields: fields,
            options: options,
            resolved: resolved,
            dismissed: dismissed,
            valueText: valueText
        )
    }

    private static func parseSteps(_ arr: [JSONValue]) -> [FormStepDescriptor] {
        arr.enumerated().map { idx, item in
            let sid = item["id"]?.text ?? "step_\(idx)"
            let prompt = item["prompt"]?.text ?? item["title"]?.text ?? ""
            let helpText = item["helpText"]?.text
            let multiSelect = item["multiSelect"]?.bool ?? false
            let allowCustom = item["allowCustom"]?.bool ?? false
            let opts = parseOptions(item["options"]?.array ?? [])
            return FormStepDescriptor(
                id: sid,
                prompt: prompt,
                helpText: helpText,
                multiSelect: multiSelect,
                allowCustom: allowCustom,
                options: opts
            )
        }
    }

    private static func parseFields(_ arr: [JSONValue]) -> [FormFieldDescriptor] {
        arr.enumerated().compactMap { idx, item in
            guard let id = item["id"]?.text ?? item["name"]?.text ?? (idx >= 0 ? "field_\(idx)" : nil) else { return nil }
            let opts = item["options"]?.array?.compactMap { $0.string ?? $0["label"]?.string } ?? []
            return FormFieldDescriptor(
                id: id,
                label: item["label"]?.text ?? id,
                type: item["type"]?.text ?? "text",
                options: opts,
                required: item["required"]?.bool ?? false
            )
        }
    }

    private static func parseOptions(_ arr: [JSONValue]) -> [FormOptionDescriptor] {
        arr.enumerated().compactMap { idx, item in
            if let str = item.string {
                return FormOptionDescriptor(id: "\(idx)_\(str)", label: str, value: str, description: nil)
            }
            let label = item["label"]?.text ?? item["title"]?.text ?? item["value"]?.text
            let value = item["value"]?.text ?? item["id"]?.text ?? label
            guard let label, let value else { return nil }
            return FormOptionDescriptor(id: item["id"]?.text ?? "\(idx)_\(value)", label: label, value: value, description: item["description"]?.text)
        }
    }

    private static func parseAttachments(from obj: JSONValue) -> [AttachmentRef] {
        let keys = ["attachments", "selectedImages", "images", "media", "files"]
        var result: [AttachmentRef] = []
        for k in keys {
            guard let items = obj[k]?.array else { continue }
            for item in items {
                if let str = item.string {
                    let name = URL(fileURLWithPath: str).lastPathComponent
                    result.append(AttachmentRef(kind: inferAttachmentKind(mime: nil, filename: name), path: str, name: name))
                } else {
                    let path = item["path"]?.text ?? item["file_path"]?.text ?? item["url"]?.text
                    let name = item["fileName"]?.text ?? item["file_name"]?.text ?? item["name"]?.text
                        ?? path.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "file"
                    let mime = item["mimeType"]?.text ?? item["mime_type"]?.text
                    let kind = item["kind"]?.text ?? inferAttachmentKind(mime: mime, filename: name)
                    result.append(AttachmentRef(
                        kind: kind,
                        path: path,
                        name: name,
                        mimeType: mime,
                        width: item["width"]?.int,
                        height: item["height"]?.int,
                        sizeBytes: item["sizeBytes"]?.int,
                        dataUrl: item["dataUrl"]?.text,
                        transcript: item["transcript"]?.text ?? item["transcription"]?.text,
                        caption: item["caption"]?.text,
                        durationMs: item["durationMs"]?.double ?? item["duration_ms"]?.double,
                        peaks: item["peaks"]?.array?.compactMap(\.double),
                        audioStatus: item["audioStatus"]?.text ?? item["audio_status"]?.text,
                        audioError: item["audioError"]?.text ?? item["audio_error"]?.text,
                        liveStreamUrl: item["liveStreamUrl"]?.text ?? item["live_stream_url"]?.text
                    ))
                }
            }
        }
        return result
    }

    public static func inferAttachmentKind(mime: String?, filename: String) -> String {
        if let m = mime?.lowercased() {
            if m.hasPrefix("image/") { return "image" }
            if m.hasPrefix("video/") { return "video" }
            if m.hasPrefix("audio/") { return "audio" }
            if m == "application/pdf" { return "pdf" }
        }
        let ext = URL(fileURLWithPath: filename).pathExtension.lowercased()
        switch ext {
        case "png", "jpg", "jpeg", "webp", "gif", "heic": return "image"
        case "mp4", "mov", "webm", "mkv", "avi", "m4v": return "video"
        case "mp3", "wav", "m4a", "ogg", "aac": return "audio"
        case "pdf": return "pdf"
        case "md", "markdown": return "markdown"
        default: return "file"
        }
    }

    public static func isMergeableImageEntry(_ entry: TranscriptEntry) -> Bool {
        guard entry.editedAtMs == nil, !entry.isStreaming, !entry.voiceMemo else { return false }
        guard entry.fromAgent == nil, entry.toAgent == nil else { return false }
        guard !entry.attachments.isEmpty else { return false }
        let allImages = entry.attachments.allSatisfy {
            let k = $0.kind.lowercased()
            return k == "image" || inferAttachmentKind(mime: $0.mimeType, filename: $0.name) == "image"
        }
        guard allImages else { return false }
        if entry.kind == "user-attachment" {
            return true
        }
        if entry.kind == "send-message" {
            let textEmpty = (entry.content ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let mt = (entry.messageType ?? "").lowercased()
            return textEmpty && (mt.isEmpty || mt == "image" || mt == "photo")
        }
        return false
    }

    public static func canMergeImageEntries(
        _ anchor: TranscriptEntry,
        _ next: TranscriptEntry,
        lastTimestampMs: Double? = nil
    ) -> Bool {
        guard isMergeableImageEntry(anchor), isMergeableImageEntry(next) else { return false }
        guard anchor.kind == next.kind else { return false }
        if let replyTo = next.replyTo, !replyTo.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return false
        }
        let refTs = lastTimestampMs ?? anchor.timestampMs
        if anchor.kind == "user-attachment" {
            let prevBatch = anchor.batchId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let nextBatch = next.batchId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !prevBatch.isEmpty && !nextBatch.isEmpty {
                return prevBatch == nextBatch
            }
            if prevBatch.isEmpty && nextBatch.isEmpty {
                return abs(next.timestampMs - refTs) <= 60_000
            }
            return false
        }
        guard anchor.author?.id == next.author?.id, anchor.senderName == next.senderName else {
            return false
        }
        let anchorReq = anchor.requestId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let nextReq = next.requestId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !anchorReq.isEmpty && !nextReq.isEmpty && anchorReq == nextReq {
            return true
        }
        return abs(next.timestampMs - refTs) <= 120_000
    }

    public static func mergedImageEntry(_ prev: TranscriptEntry, appending next: TranscriptEntry) -> TranscriptEntry {
        var merged = prev
        let prevAtts = prev.attachments.map { att -> AttachmentRef in
            var copy = att
            copy.sourceEntryId = copy.sourceEntryId ?? prev.id
            return copy
        }
        let nextAtts = next.attachments.map { att -> AttachmentRef in
            var copy = att
            copy.sourceEntryId = copy.sourceEntryId ?? next.id
            return copy
        }
        merged.attachments = prevAtts + nextAtts
        merged.mergedEntryIds = (prev.mergedEntryIds ?? [prev.id]) + [next.id]
        return merged
    }

    public static func mergeConsecutiveImageEntries(_ entries: [TranscriptEntry]) -> [TranscriptEntry] {
        var out: [TranscriptEntry] = []
        var lastMergedTs: Double? = nil
        for entry in entries {
            if let prev = out.last, canMergeImageEntries(prev, entry, lastTimestampMs: lastMergedTs ?? prev.timestampMs) {
                out[out.count - 1] = mergedImageEntry(prev, appending: entry)
                lastMergedTs = entry.timestampMs
            } else {
                out.append(entry)
                lastMergedTs = isMergeableImageEntry(entry) ? entry.timestampMs : nil
            }
        }
        return out
    }
}

public enum CanvasLinkExtractor: Sendable {
    public struct CanvasRef: Sendable, Identifiable, Equatable {
        public let id: String
        public let canvasId: String?
        public let publicToken: String?
        public let title: String
        public let inlineHTML: String?

        public init(
            id: String,
            canvasId: String? = nil,
            publicToken: String? = nil,
            title: String = "Canvas",
            inlineHTML: String? = nil
        ) {
            self.id = id
            self.canvasId = canvasId
            self.publicToken = publicToken
            self.title = title
            self.inlineHTML = inlineHTML
        }
    }

    public static func extractCanvasId(from url: URL) -> String? {
        let scheme = url.scheme?.lowercased() ?? ""
        let pathParts = url.path.split(separator: "/").map(String.init)
        if scheme == "canvas" || scheme == "rokbot-canvas" {
            if let host = url.host, !host.isEmpty, host.lowercased() != "app" {
                return host
            }
            if let idx = pathParts.firstIndex(where: { $0.lowercased() == "app" }), pathParts.indices.contains(idx + 1) {
                return pathParts[idx + 1]
            }
            return pathParts.first
        }
        if scheme == "rokbot" || scheme == "rokbot-local" {
            if url.host?.lowercased() == "canvas", let first = pathParts.first {
                return first
            }
            if let idx = pathParts.firstIndex(where: { $0.lowercased() == "canvas" }), pathParts.indices.contains(idx + 1) {
                return pathParts[idx + 1]
            }
        }
        if let appIdx = pathParts.firstIndex(where: { $0.lowercased() == "canvas" }),
           pathParts.indices.contains(appIdx + 2),
           pathParts[appIdx + 1].lowercased() == "app" {
            return pathParts[appIdx + 2]
        }
        return nil
    }

    private static let appLinkRegex = try? NSRegularExpression(
        pattern: #"(?:https?://[^\s<>()\[\]"']+)?/canvas/app/([A-Za-z0-9._-]+)"#,
        options: [.caseInsensitive]
    )
    private static let pubLinkRegex = try? NSRegularExpression(
        pattern: #"(?:https?://[^\s<>()\[\]"']+)?/canvas/([A-Za-z0-9_-]{32,64})"#,
        options: [.caseInsensitive]
    )
    private static let deepLinkRegex = try? NSRegularExpression(
        pattern: #"(?:(?:rokbot|rokbot-local)://(?:app/v\d+/)?canvas/|rokbot-canvas://(?:[^/\s]+/)?|canvas://)([A-Za-z0-9._-]+)"#,
        options: [.caseInsensitive]
    )

    private final class CanvasRefsBox: NSObject {
        let refs: [CanvasRef]
        init(_ refs: [CanvasRef]) { self.refs = refs }
    }

    nonisolated(unsafe) private static let extractCache: NSCache<NSString, CanvasRefsBox> = {
        let c = NSCache<NSString, CanvasRefsBox>()
        c.countLimit = 256
        return c
    }()

    public static func extractRefs(from text: String, raw: JSONValue) -> [CanvasRef] {
        let hasCanvasObj = raw["canvas"] != nil
            || raw["message"]?["canvas"] != nil
            || raw["canvases"]?.array != nil
            || raw["message"]?["canvases"]?.array != nil
        if !hasCanvasObj && !text.localizedCaseInsensitiveContains("canvas") {
            return []
        }
        let cacheKey: NSString? = (!hasCanvasObj && text.count <= 16000)
            ? "\(text.count):\(text.hashValue)" as NSString
            : nil
        if let cacheKey, let cached = extractCache.object(forKey: cacheKey) {
            return cached.refs
        }
        var refs: [CanvasRef] = []
        var seen = Set<String>()

        let candidates: [JSONValue] = {
            var arr: [JSONValue] = []
            if let c = raw["canvas"] { arr.append(c) }
            if let c = raw["message"]?["canvas"] { arr.append(c) }
            if let list = raw["canvases"]?.array { arr.append(contentsOf: list) }
            if let list = raw["message"]?["canvases"]?.array { arr.append(contentsOf: list) }
            return arr
        }()
        for c in candidates {
            if let cid = c["id"]?.text, !cid.isEmpty, seen.insert("id:\(cid)").inserted {
                refs.append(CanvasRef(
                    id: "id:\(cid)",
                    canvasId: cid,
                    publicToken: c["publicToken"]?.text,
                    title: c["title"]?.text ?? "Canvas",
                    inlineHTML: c["html"]?.string
                ))
            }
        }

        if text.localizedCaseInsensitiveContains("canvas") {
            let ns = text as NSString
            let fullRange = NSRange(location: 0, length: ns.length)
            if let rx = Self.appLinkRegex {
                for m in rx.matches(in: text, range: fullRange) where m.numberOfRanges >= 2 {
                    let cid = ns.substring(with: m.range(at: 1))
                    if !cid.isEmpty && seen.insert("id:\(cid)").inserted {
                        refs.append(CanvasRef(id: "id:\(cid)", canvasId: cid, publicToken: nil, title: "Canvas", inlineHTML: nil))
                    }
                }
            }
            if let rx = Self.pubLinkRegex {
                for m in rx.matches(in: text, range: fullRange) where m.numberOfRanges >= 2 {
                    let tok = ns.substring(with: m.range(at: 1))
                    if tok.lowercased() != "app" && seen.insert("tok:\(tok)").inserted {
                        refs.append(CanvasRef(id: "tok:\(tok)", canvasId: nil, publicToken: tok, title: "Canvas", inlineHTML: nil))
                    }
                }
            }
            if let rx = Self.deepLinkRegex {
                for m in rx.matches(in: text, range: fullRange) where m.numberOfRanges >= 2 {
                    let cid = ns.substring(with: m.range(at: 1))
                    if !cid.isEmpty && seen.insert("id:\(cid)").inserted {
                        refs.append(CanvasRef(id: "id:\(cid)", canvasId: cid, publicToken: nil, title: "Canvas", inlineHTML: nil))
                    }
                }
            }
        }
        if let cacheKey {
            extractCache.setObject(CanvasRefsBox(refs), forKey: cacheKey)
        }
        return refs
    }
}
