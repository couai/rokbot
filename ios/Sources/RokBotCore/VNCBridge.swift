import Foundation

// MARK: - VNC Bridge Message & Sticky Key State (Cleanroom Core)

public struct VNCWatchClickPoint: Sendable, Equatable {
    public let x: Double
    public let y: Double
    public let normalized: Bool

    public init(x: Double, y: Double, normalized: Bool = false) {
        self.x = x
        self.y = y
        self.normalized = normalized
    }
}

public struct VNCBridgeMessage: Sendable, Equatable {
    public var version: Int?
    public var phase: String?
    public var width: Int?
    public var height: Int?
    public var zoom: Double?
    public var pointerMode: String?
    public var remoteClipboard: String?
    public var viewOnly: Bool?
    public var holdFrame: Bool?
    public var isWatchClick: Bool
    public var watchClickPoint: VNCWatchClickPoint?
    public var hapticPreset: RokBotHapticPreset?
    public var clipboardCopied: Bool
    public var latencyMs: Int?
    public var errorMessage: String?

    public init(
        version: Int? = nil,
        phase: String? = nil,
        width: Int? = nil,
        height: Int? = nil,
        zoom: Double? = nil,
        pointerMode: String? = nil,
        remoteClipboard: String? = nil,
        viewOnly: Bool? = nil,
        holdFrame: Bool? = nil,
        isWatchClick: Bool = false,
        watchClickPoint: VNCWatchClickPoint? = nil,
        hapticPreset: RokBotHapticPreset? = nil,
        clipboardCopied: Bool = false,
        latencyMs: Int? = nil,
        errorMessage: String? = nil
    ) {
        self.version = version
        self.phase = phase
        self.width = width
        self.height = height
        self.zoom = zoom
        self.pointerMode = pointerMode
        self.remoteClipboard = remoteClipboard
        self.viewOnly = viewOnly
        self.holdFrame = holdFrame
        self.isWatchClick = isWatchClick
        self.watchClickPoint = watchClickPoint
        self.hapticPreset = hapticPreset
        self.clipboardCopied = clipboardCopied
        self.latencyMs = latencyMs
        self.errorMessage = errorMessage
    }

    /// Parses a `rokbotVnc` bridge dictionary payload; returns `nil` for non-dictionary inputs or unsupported versions.
    public static func parse(_ body: Any) -> VNCBridgeMessage? {
        guard let dict = body as? [String: Any] else { return nil }
        let version = (dict["rokbotVnc"] as? NSNumber)?.intValue ?? (dict["rokbotVnc"] as? Int)
        if let version, version != 1 {
            return nil
        }

        let eventName = (dict["event"] as? String ?? dict["type"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let phase = (dict["phase"] as? String).flatMap { $0.isEmpty ? nil : $0 }

        let width: Int?
        let height: Int?
        if let w = (dict["width"] as? NSNumber)?.intValue ?? (dict["width"] as? Int), w > 0,
           let h = (dict["height"] as? NSNumber)?.intValue ?? (dict["height"] as? Int), h > 0 {
            width = w
            height = h
        } else {
            width = nil
            height = nil
        }

        let zoom: Double? = (dict["zoom"] as? NSNumber).flatMap { num in
            let z = num.doubleValue
            return (z.isFinite && z >= 1.0 && z <= 4.0) ? z : nil
        }

        let pointerMode: String? = (dict["pointerMode"] as? String).flatMap { mode in
            (mode == "trackpad" || mode == "direct") ? mode : nil
        }

        let remoteClipboard = dict["remoteClipboard"] as? String
        let viewOnly = dict["viewOnly"] as? Bool
        let holdFrame = dict["holdFrame"] as? Bool

        let isWatchClick = eventName == "watchClick" || (dict["watchClick"] as? Bool == true)
        var watchClickPoint: VNCWatchClickPoint? = nil
        if isWatchClick {
            if let x = (dict["nx"] as? NSNumber)?.doubleValue,
               let y = (dict["ny"] as? NSNumber)?.doubleValue,
               x.isFinite, y.isFinite {
                watchClickPoint = VNCWatchClickPoint(x: x, y: y, normalized: true)
            } else if let x = (dict["x"] as? NSNumber)?.doubleValue,
                      let y = (dict["y"] as? NSNumber)?.doubleValue,
                      x.isFinite, y.isFinite {
                watchClickPoint = VNCWatchClickPoint(x: x, y: y, normalized: false)
            }
        }

        let rawHaptic = (dict["haptic"] as? String ?? dict["haptics"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let hapticPreset: RokBotHapticPreset? = rawHaptic.flatMap(Self.mapHapticPreset)

        let clipboardCopied = eventName == "clipboardCopied" || (dict["clipboardCopied"] as? Bool == true)
        let rawLatency = (dict["latencyMs"] as? NSNumber)?.intValue
            ?? (dict["latencyMs"] as? Int)
            ?? (dict["rttMs"] as? NSNumber)?.intValue
            ?? (dict["rttMs"] as? Int)
        let latencyMs = rawLatency.flatMap { $0 >= 0 ? $0 : nil }
        let errorMessage = (dict["error"] as? String ?? dict["message"] as? String)
            .flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }

        return VNCBridgeMessage(
            version: version,
            phase: phase,
            width: width,
            height: height,
            zoom: zoom,
            pointerMode: pointerMode,
            remoteClipboard: remoteClipboard,
            viewOnly: viewOnly,
            holdFrame: holdFrame,
            isWatchClick: isWatchClick,
            watchClickPoint: watchClickPoint,
            hapticPreset: hapticPreset,
            clipboardCopied: clipboardCopied,
            latencyMs: latencyMs,
            errorMessage: errorMessage
        )
    }

    public static func mapHapticPreset(_ raw: String) -> RokBotHapticPreset? {
        switch raw.lowercased() {
        case "heavy", "heavyclick", "heavy_click", "longpress":
            return .heavyClick
        case "light", "lightclick", "light_click", "tap", "click":
            return .lightClick
        case "tick", "selection", "select":
            return .tick
        case "detent", "snap":
            return .detent
        case "confirm", "success":
            return .confirm
        case "reject", "error", "fail":
            return .reject
        default:
            return nil
        }
    }
}

public struct VNCModifierState: Sendable, Equatable {
    public var ctrl: Bool = false
    public var alt: Bool = false
    public var meta: Bool = false

    public init(ctrl: Bool = false, alt: Bool = false, meta: Bool = false) {
        self.ctrl = ctrl
        self.alt = alt
        self.meta = meta
    }

    public var hasActiveModifier: Bool { ctrl || alt || meta }

    public mutating func clearAll() {
        ctrl = false
        alt = false
        meta = false
    }
}
