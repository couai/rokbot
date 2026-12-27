import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// MARK: - JSON Helpers

func emitJSON(_ object: [String: Any]) {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [])) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    fflush(stdout)
}

func errorDict(_ message: String, extra: [String: Any] = [:]) -> [String: Any] {
    var payload: [String: Any] = ["ok": false, "error": message]
    for (k, v) in extra { payload[k] = v }
    return payload
}

func parseArgs(_ args: [String]) -> (command: String, flags: [String: String]) {
    let cmd = args.count > 1 ? args[1] : "permissions"
    var flags: [String: String] = [:]
    var i = 2
    while i < args.count {
        let key = args[i]
        if key.hasPrefix("--") {
            let name = String(key.dropFirst(2))
            if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
                flags[name] = args[i + 1]
                i += 2
                continue
            } else {
                flags[name] = "true"
            }
        }
        i += 1
    }
    return (cmd, flags)
}

// MARK: - Carbon Keycodes (HIToolbox/Events.h)

let macKeyCodeMap: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25,
    "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33,
    "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40,
    ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47,
    "tab": 48, "space": 49, " ": 49, "`": 50, "backspace": 51, "delete": 51,
    "escape": 53, "esc": 53,
    "forwarddelete": 117, "del": 117,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "home": 115, "pageup": 116, "end": 119, "pagedown": 121,
    "left": 123, "arrowleft": 123,
    "right": 124, "arrowright": 124,
    "down": 125, "arrowdown": 125,
    "up": 126, "arrowup": 126,
]

// MARK: - Permissions & Displays

func handlePermissions() -> [String: Any] {
    let screenGranted = CGPreflightScreenCaptureAccess()
    let axGranted = AXIsProcessTrusted()
    let engine: String
    if #available(macOS 14.0, *) {
        engine = "screen-capture-kit"
    } else {
        engine = "core-graphics"
    }
    return [
        "ok": true,
        "screenRecording": screenGranted ? "granted" : "denied",
        "accessibility": axGranted ? "granted" : "denied",
        "platform": "darwin",
        "canPrompt": true,
        "engine": engine,
    ]
}

func currentDisplays() -> [[String: Any]] {
    let mainScreenHeight = NSScreen.screens.first?.frame.height ?? 900
    var result: [[String: Any]] = []
    for (idx, screen) in NSScreen.screens.enumerated() {
        let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
        let displayID = num?.uint32Value ?? CGMainDisplayID()
        let frame = screen.frame
        let cgY = mainScreenHeight - (frame.origin.y + frame.height)
        result.append([
            "id": String(displayID),
            "name": screen.localizedName,
            "x": Int(round(frame.origin.x)),
            "y": Int(round(cgY)),
            "width": Int(round(frame.width)),
            "height": Int(round(frame.height)),
            "scaleFactor": Double(screen.backingScaleFactor),
            "isPrimary": idx == 0 || displayID == CGMainDisplayID(),
        ])
    }
    return result
}

func handleDisplays() -> [String: Any] {
    return [
        "ok": true,
        "displays": currentDisplays(),
    ]
}

// MARK: - Image Processing & Screenshot (ScreenCaptureKit)

struct CropRect {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

func parseCrop(_ raw: String?) -> CropRect? {
    guard let raw = raw, !raw.isEmpty else { return nil }
    let parts = raw.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    guard parts.count == 4, parts[2] > 0, parts[3] > 0 else { return nil }
    return CropRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
}

func encodeCGImage(_ image: CGImage, format: String, quality: Double) -> (data: Data, mimeType: String)? {
    let mutable = NSMutableData()
    let isJpeg = format.lowercased() == "jpeg" || format.lowercased() == "jpg"
    let uti = isJpeg ? UTType.jpeg.identifier : UTType.png.identifier
    guard let dest = CGImageDestinationCreateWithData(mutable, uti as CFString, 1, nil) else {
        return nil
    }
    var props: [CFString: Any] = [:]
    if isJpeg {
        props[kCGImageDestinationLossyCompressionQuality] = max(0.1, min(1.0, quality / 100.0))
    }
    CGImageDestinationAddImage(dest, image, props as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return (mutable as Data, isJpeg ? "image/jpeg" : "image/png")
}

func resizeCGImage(_ image: CGImage, targetWidth: Int) -> CGImage {
    let srcW = image.width
    let srcH = image.height
    guard srcW > 0, srcH > 0, targetWidth > 0, targetWidth != srcW else { return image }
    let dstW = min(2560, max(1, targetWidth))
    let dstH = max(1, Int(round(Double(srcH) * Double(dstW) / Double(srcW))))
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: dstW,
        height: dstH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return image
    }
    ctx.interpolationQuality = .high
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: dstW, height: dstH))
    return ctx.makeImage() ?? image
}

func cappedWidth(srcW: Int, srcH: Int, maxEdge: Int) -> Int {
    guard srcW > 0, srcH > 0, maxEdge > 0 else { return srcW }
    let longest = max(srcW, srcH)
    guard longest > maxEdge else { return srcW }
    let scale = Double(maxEdge) / Double(longest)
    return max(1, Int(round(Double(srcW) * scale)))
}

func cropAndScale(
    _ image: CGImage,
    logicalW: Int,
    logicalH: Int,
    crop: CropRect?,
    targetWidth: Int?
) -> (image: CGImage, appliedCrop: [String: Int]?) {
    var current = image
    var appliedCrop: [String: Int]? = nil
    if let crop = crop, logicalW > 0, logicalH > 0 {
        let scaleX = Double(image.width) / Double(logicalW)
        let scaleY = Double(image.height) / Double(logicalH)
        let cx = max(0, min(image.width - 1, Int(round(crop.x * scaleX))))
        let cy = max(0, min(image.height - 1, Int(round(crop.y * scaleY))))
        let cw = max(1, min(image.width - cx, Int(round(crop.width * scaleX))))
        let ch = max(1, min(image.height - cy, Int(round(crop.height * scaleY))))
        if let sub = image.cropping(to: CGRect(x: cx, y: cy, width: cw, height: ch)) {
            current = sub
            appliedCrop = [
                "x": Int(round(crop.x)),
                "y": Int(round(crop.y)),
                "width": Int(round(crop.width)),
                "height": Int(round(crop.height)),
            ]
        }
    }
    if let tw = targetWidth, tw > 0 {
        current = resizeCGImage(current, targetWidth: tw)
    }
    return (current, appliedCrop)
}

@available(macOS 14.0, *)
private var cachedShareableContent: SCShareableContent? = nil
@available(macOS 14.0, *)
private var cachedShareableContentAt: TimeInterval = 0

@available(macOS 14.0, *)
func getShareableContent(allowCache: Bool) async throws -> SCShareableContent {
    let now = Date().timeIntervalSince1970
    if allowCache, let cached = cachedShareableContent, now - cachedShareableContentAt < 1.0 {
        return cached
    }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    cachedShareableContent = content
    cachedShareableContentAt = now
    return content
}

func handleScreenshot(_ flags: [String: String]) -> [String: Any] {
    let format = flags["format"] ?? "jpeg"
    let quality = Double(flags["quality"] ?? "80") ?? 80
    let crop = parseCrop(flags["crop"])
    let targetWidth = flags["target-width"].flatMap { Int($0) }
    let maxEdge = flags["max-edge"].flatMap { Int($0) } ?? 1440
    let requestedDisplayID = flags["display-id"].flatMap { UInt32($0) }
    let requestedWindowID = flags["window-id"].flatMap { UInt32($0) }
    let excludePid = flags["exclude-pid"].flatMap { pid_t($0) }
    let excludeWindowIds = parseWindowIdSet(flags["exclude-window-ids"])
    let showsCursor = flags["hide-cursor"] != "true"

    let displays = currentDisplays()
    let chosenMeta = displays.first {
        if let req = requestedDisplayID, let idStr = $0["id"] as? String {
            return idStr == String(req)
        }
        return ($0["isPrimary"] as? Bool) == true
    } ?? displays.first

    let displayID = (chosenMeta?["id"] as? String).flatMap { UInt32($0) } ?? CGMainDisplayID()
    let logicalW = chosenMeta?["width"] as? Int ?? 1440
    let logicalH = chosenMeta?["height"] as? Int ?? 900
    let scaleFactor = chosenMeta?["scaleFactor"] as? Double ?? 1.0

    var captured: CGImage?
    var engineUsed = "screen-capture-kit"
    var captureErrorMessage: String?

    if #available(macOS 14.0, *) {
        let captureOnce = { (allowCache: Bool) -> (CGImage?, String?) in
            let sem = DispatchSemaphore(value: 0)
            var img: CGImage?
            var errMsg: String?
            Task {
                do {
                    let content = try await getShareableContent(allowCache: allowCache)
                    if let reqWin = requestedWindowID,
                       let targetWin = content.windows.first(where: { $0.windowID == reqWin }) {
                        let filter = SCContentFilter(desktopIndependentWindow: targetWin)
                        let config = SCStreamConfiguration()
                        config.width = max(1, Int(round(targetWin.frame.width * scaleFactor)))
                        config.height = max(1, Int(round(targetWin.frame.height * scaleFactor)))
                        config.showsCursor = showsCursor
                        img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                    } else if let targetDisplay = content.displays.first(where: { $0.displayID == displayID }) ?? content.displays.first {
                        let excludedWindows: [SCWindow] = content.windows.filter { win in
                            if let pid = excludePid, pid > 0, win.owningApplication?.processID == pid {
                                return true
                            }
                            return excludeWindowIds.contains(win.windowID)
                        }
                        let filter = SCContentFilter(display: targetDisplay, excludingWindows: excludedWindows)
                        let config = SCStreamConfiguration()
                        if crop == nil && targetWidth == nil && maxEdge > 0 {
                            let cw = cappedWidth(srcW: logicalW, srcH: logicalH, maxEdge: maxEdge)
                            let ch = max(1, Int(round(Double(logicalH) * Double(cw) / Double(max(1, logicalW)))))
                            config.width = max(1, cw)
                            config.height = max(1, ch)
                        } else {
                            config.width = max(1, Int(round(Double(targetDisplay.width) * scaleFactor)))
                            config.height = max(1, Int(round(Double(targetDisplay.height) * scaleFactor)))
                        }
                        config.showsCursor = showsCursor
                        img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                    }
                } catch {
                    errMsg = error.localizedDescription
                }
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + 8.0)
            return (img, errMsg)
        }
        let first = captureOnce(true)
        if let img = first.0 {
            captured = img
            engineUsed = "screen-capture-kit"
        } else {
            cachedShareableContent = nil
            let retry = captureOnce(false)
            captured = retry.0
            captureErrorMessage = retry.1 ?? first.1
        }
    } else {
        captureErrorMessage = "ScreenCaptureKit requires macOS 14.0+"
    }

    guard let rawImage = captured else {
        return errorDict(captureErrorMessage ?? "Failed to capture screen via ScreenCaptureKit (check Screen Recording permission)")
    }

    let finalTargetWidth: Int?
    if let tw = targetWidth, tw > 0 {
        finalTargetWidth = tw
    } else if crop == nil && maxEdge > 0 {
        finalTargetWidth = cappedWidth(srcW: rawImage.width, srcH: rawImage.height, maxEdge: maxEdge)
    } else {
        finalTargetWidth = nil
    }

    let finalTuple = cropAndScale(
        rawImage,
        logicalW: logicalW,
        logicalH: logicalH,
        crop: crop,
        targetWidth: finalTargetWidth
    )
    guard let encoded = encodeCGImage(finalTuple.image, format: format, quality: quality) else {
        return errorDict("Failed to encode screenshot")
    }

    var payload: [String: Any] = [
        "ok": true,
        "base64": encoded.data.base64EncodedString(),
        "mimeType": encoded.mimeType,
        "width": finalTuple.image.width,
        "height": finalTuple.image.height,
        "logicalWidth": logicalW,
        "logicalHeight": logicalH,
        "scaleFactor": scaleFactor,
        "displayId": String(displayID),
        "engine": engineUsed,
    ]
    if let cropMeta = finalTuple.appliedCrop {
        payload["cropBounds"] = cropMeta
    }
    return payload
}

// MARK: - Native CoreGraphics Input Actions

func parseDoubleFlag(_ flags: [String: String], _ key: String, fallback: Double = 0) -> Double {
    guard let raw = flags[key], let v = Double(raw), v.isFinite else { return fallback }
    return v
}

func resolveMouseButton(_ raw: String?) -> (CGMouseButton, CGEventType, CGEventType, CGEventType) {
    switch (raw ?? "left").lowercased() {
    case "right":
        return (.right, .rightMouseDown, .rightMouseUp, .rightMouseDragged)
    case "middle":
        return (.center, .otherMouseDown, .otherMouseUp, .otherMouseDragged)
    default:
        return (.left, .leftMouseDown, .leftMouseUp, .leftMouseDragged)
    }
}

func postEvent(_ ev: CGEvent?) {
    ev?.post(tap: .cghidEventTap)
}

func handleMouseMove(_ flags: [String: String]) -> [String: Any] {
    let x = parseDoubleFlag(flags, "x")
    let y = parseDoubleFlag(flags, "y")
    let pt = CGPoint(x: x, y: y)
    postEvent(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left))
    return ["ok": true, "x": Int(round(x)), "y": Int(round(y))]
}

func handleMouseClick(_ flags: [String: String]) -> [String: Any] {
    let x = parseDoubleFlag(flags, "x")
    let y = parseDoubleFlag(flags, "y")
    let pt = CGPoint(x: x, y: y)
    let count = max(1, min(3, Int(flags["count"] ?? "1") ?? 1))
    let (btn, downType, upType, _) = resolveMouseButton(flags["button"])
    postEvent(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: btn))
    usleep(8_000)
    for i in 1...count {
        if let d = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: btn) {
            d.setIntegerValueField(.mouseEventClickState, value: Int64(i))
            d.post(tap: .cghidEventTap)
        }
        usleep(12_000)
        if let u = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn) {
            u.setIntegerValueField(.mouseEventClickState, value: Int64(i))
            u.post(tap: .cghidEventTap)
        }
        if i < count {
            usleep(25_000)
        }
    }
    return ["ok": true, "x": Int(round(x)), "y": Int(round(y)), "count": count]
}

func handleMouseDrag(_ flags: [String: String]) -> [String: Any] {
    let fx = parseDoubleFlag(flags, "from-x")
    let fy = parseDoubleFlag(flags, "from-y")
    let tx = parseDoubleFlag(flags, "to-x")
    let ty = parseDoubleFlag(flags, "to-y")
    let durationMs = max(0, min(5000, Int(flags["duration-ms"] ?? "250") ?? 250))
    let (btn, downType, upType, dragType) = resolveMouseButton(flags["button"])
    let p0 = CGPoint(x: fx, y: fy)
    let p1 = CGPoint(x: tx, y: ty)
    postEvent(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p0, mouseButton: btn))
    usleep(8_000)
    postEvent(CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: p0, mouseButton: btn))
    let steps = max(5, min(40, durationMs > 0 ? durationMs / 16 : 10))
    let stepUs = durationMs > 0 ? useconds_t((durationMs * 1000) / steps) : 0
    for i in 1...steps {
        let t = Double(i) / Double(steps)
        let pt = CGPoint(x: fx + (tx - fx) * t, y: fy + (ty - fy) * t)
        postEvent(CGEvent(mouseEventSource: nil, mouseType: dragType, mouseCursorPosition: pt, mouseButton: btn))
        if stepUs > 0 {
            usleep(stepUs)
        }
    }
    postEvent(CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: p1, mouseButton: btn))
    return ["ok": true]
}

func handleMouseScroll(_ flags: [String: String]) -> [String: Any] {
    let x = parseDoubleFlag(flags, "x")
    let y = parseDoubleFlag(flags, "y")
    let dx = Int32(max(-5000, min(5000, Int(round(parseDoubleFlag(flags, "delta-x"))))))
    let dy = Int32(max(-5000, min(5000, Int(round(parseDoubleFlag(flags, "delta-y"))))))
    let pt = CGPoint(x: x, y: y)
    postEvent(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left))
    if let sv = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
        sv.post(tap: .cghidEventTap)
    }
    return ["ok": true, "x": Int(round(x)), "y": Int(round(y)), "deltaX": Int(dx), "deltaY": Int(dy)]
}

func postKey(keyCode: CGKeyCode, flags: CGEventFlags = []) {
    if let kd = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true) {
        kd.flags = flags
        kd.post(tap: .cghidEventTap)
    }
    if let ku = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false) {
        ku.flags = flags
        ku.post(tap: .cghidEventTap)
    }
}

func postUnicodeChunk(_ str: String) {
    let utf16 = Array(str.utf16)
    var idx = 0
    while idx < utf16.count {
        let end = min(utf16.count, idx + 16)
        let slice = Array(utf16[idx..<end])
        if let kd = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true) {
            slice.withUnsafeBufferPointer { ptr in
                if let base = ptr.baseAddress {
                    kd.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: base)
                }
            }
            kd.post(tap: .cghidEventTap)
        }
        if let ku = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
            slice.withUnsafeBufferPointer { ptr in
                if let base = ptr.baseAddress {
                    ku.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: base)
                }
            }
            ku.post(tap: .cghidEventTap)
        }
        idx = end
    }
}

func handleTypeText(_ flags: [String: String]) -> [String: Any] {
    var text = flags["text"] ?? ""
    if let b64 = flags["text-b64"], let data = Data(base64Encoded: b64), let decoded = String(data: data, encoding: .utf8) {
        text = decoded
    }
    guard !text.isEmpty else {
        return errorDict("type-text requires non-empty text or text-b64")
    }
    let delayMs = max(0, min(200, Int(flags["delay-ms"] ?? "0") ?? 0))
    let pasteFallback = flags["paste-fallback"] != "false"
    let hasNonAscii = text.unicodeScalars.contains { !$0.isASCII }

    // Fast path for non-ASCII / long strings: clipboard paste + restore previous string.
    if pasteFallback && delayMs == 0 && (hasNonAscii || text.count > 24) {
        let pb = NSPasteboard.general
        let previous = pb.string(forType: .string)
        pb.clearContents()
        pb.setString(text, forType: .string)
        usleep(20_000)
        postKey(keyCode: 9, flags: .maskCommand) // Cmd+V
        usleep(80_000)
        if let prev = previous, !prev.isEmpty {
            pb.clearContents()
            pb.setString(prev, forType: .string)
        }
        return ["ok": true, "method": "clipboard-paste", "typedLength": text.count]
    }

    var buf = ""
    for ch in text {
        if ch == "\r" { continue }
        if ch == "\n" {
            if !buf.isEmpty {
                postUnicodeChunk(buf)
                buf = ""
            }
            postKey(keyCode: 36)
            if delayMs > 0 { usleep(useconds_t(delayMs * 1000)) }
        } else if ch == "\t" {
            if !buf.isEmpty {
                postUnicodeChunk(buf)
                buf = ""
            }
            postKey(keyCode: 48)
            if delayMs > 0 { usleep(useconds_t(delayMs * 1000)) }
        } else if delayMs > 0 {
            postUnicodeChunk(String(ch))
            usleep(useconds_t(delayMs * 1000))
        } else {
            buf.append(ch)
        }
    }
    if !buf.isEmpty {
        postUnicodeChunk(buf)
    }
    return ["ok": true, "method": "cgevent", "typedLength": text.count]
}

func handleHotkey(_ flags: [String: String]) -> [String: Any] {
    guard let rawKeys = flags["keys"], !rawKeys.isEmpty else {
        return errorDict("hotkey requires --keys (comma-separated)")
    }
    let parts = rawKeys.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.filter { !$0.isEmpty }
    guard let last = parts.last else {
        return errorDict("hotkey requires non-empty keys")
    }
    guard let keyCode = macKeyCodeMap[last] else {
        return errorDict("Unsupported macOS key name: \(last)")
    }
    var cgFlags: CGEventFlags = []
    for rawMod in parts.dropLast() {
        switch rawMod {
        case "cmd", "command", "meta", "super", "win":
            cgFlags.insert(.maskCommand)
        case "ctrl", "control":
            cgFlags.insert(.maskControl)
        case "alt", "option", "opt":
            cgFlags.insert(.maskAlternate)
        case "shift":
            cgFlags.insert(.maskShift)
        default:
            return errorDict("Unsupported macOS modifier key: \(rawMod)")
        }
    }
    postKey(keyCode: keyCode, flags: cgFlags)
    return ["ok": true, "keys": parts]
}

// MARK: - Accessibility Tree & Background AXPress

func axString(_ el: AXUIElement, _ attr: CFString) -> String? {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &val) == .success, let v = val else { return nil }
    if let s = v as? String { return s }
    return nil
}

func axFrame(_ el: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let pr = posRef, let sr = sizeRef else { return nil }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(pr as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sr as! AXValue, .cgSize, &sz) else { return nil }
    return CGRect(origin: pt, size: sz)
}

func axActions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success, let arr = names as? [String] else {
        return []
    }
    return arr
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &ref) == .success,
          let arr = ref as? [AXUIElement] else {
        return []
    }
    return arr
}

func targetApplication(pidFlag: String?) -> (pid: pid_t, appName: String)? {
    if let raw = pidFlag, let pid = pid_t(raw), pid > 0 {
        let app = NSRunningApplication(processIdentifier: pid)
        return (pid, app?.localizedName ?? "pid:\(pid)")
    }
    guard let front = NSWorkspace.shared.frontmostApplication else { return nil }
    return (front.processIdentifier, front.localizedName ?? "")
}

let containerRoles: Set<String> = [
    "AXGroup",
    "AXScrollArea",
    "AXSplitGroup",
    "AXLayoutArea",
    "AXUnknown",
    "AXWebArea",
    "AXSection",
    "AXList",
    "AXTable",
    "AXOutline",
]

let interactiveActions: Set<String> = [
    "AXPress",
    "AXConfirm",
    "AXShowMenu",
    "AXOpen",
    "AXIncrement",
    "AXDecrement",
]

func handleUiTree(_ flags: [String: String]) -> [String: Any] {
    let maxDepth = min(8, max(1, Int(flags["max-depth"] ?? "6") ?? 6))
    let maxNodes = min(500, max(10, Int(flags["max-nodes"] ?? "120") ?? 120))
    let maxVisited = 1500
    guard AXIsProcessTrusted() else {
        return errorDict("Accessibility permission denied", extra: ["appName": "", "windowTitle": "", "nodes": []])
    }
    guard let target = targetApplication(pidFlag: flags["pid"]) else {
        return ["ok": true, "appName": "", "windowTitle": "", "nodes": []]
    }
    let appEl = AXUIElementCreateApplication(target.pid)
    var winRef: CFTypeRef?
    let rootEl: AXUIElement
    var windowTitle = ""
    if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
       let w = winRef {
        rootEl = w as! AXUIElement
        windowTitle = axString(rootEl, kAXTitleAttribute as CFString) ?? ""
    } else {
        rootEl = appEl
    }

    var nodes: [[String: Any]] = []
    var queue: [(el: AXUIElement, depth: Int)] = [(rootEl, 0)]
    var cursor = 0
    var nextId = 1
    while cursor < queue.count && cursor < maxVisited && nodes.count < maxNodes {
        let item = queue[cursor]
        cursor += 1
        let role = axString(item.el, kAXRoleAttribute as CFString) ?? ""
        let title = axString(item.el, kAXTitleAttribute as CFString)
        let desc = axString(item.el, kAXDescriptionAttribute as CFString)
        let value = axString(item.el, kAXValueAttribute as CFString)
        let frame = axFrame(item.el)
        let actions = axActions(item.el)
        let usefulActions = actions.filter { interactiveActions.contains($0) }

        let hasText = (title?.isEmpty == false) || (desc?.isEmpty == false) || (value?.isEmpty == false)
        let hasAction = !usefulActions.isEmpty
        let isEmptyContainer = containerRoles.contains(role) && !hasText && !hasAction

        if !role.isEmpty && !isEmptyContainer {
            var node: [String: Any] = ["id": nextId, "role": role]
            nextId += 1
            if let t = title, !t.isEmpty { node["title"] = t }
            if let d = desc, !d.isEmpty { node["description"] = d }
            if let v = value, !v.isEmpty { node["value"] = String(v.prefix(80)) }
            if let f = frame, f.width > 0 && f.height > 0 {
                node["x"] = Int(round(f.origin.x))
                node["y"] = Int(round(f.origin.y))
                node["width"] = Int(round(f.size.width))
                node["height"] = Int(round(f.size.height))
                node["cx"] = Int(round(f.midX))
                node["cy"] = Int(round(f.midY))
            }
            if !usefulActions.isEmpty {
                node["actions"] = usefulActions
            }
            nodes.append(node)
        }
        if item.depth < maxDepth && queue.count < maxVisited {
            for child in axChildren(item.el) {
                queue.append((child, item.depth + 1))
                if queue.count >= maxVisited { break }
            }
        }
    }

    return [
        "ok": true,
        "pid": Int(target.pid),
        "appName": target.appName,
        "windowTitle": windowTitle,
        "nodes": nodes,
        "engine": "ax-ui-element",
    ]
}

func handleAxPress(_ flags: [String: String]) -> [String: Any] {
    guard AXIsProcessTrusted() else {
        return ["ok": false, "fallbackRequired": true, "reason": "Accessibility permission denied"]
    }
    let desiredRole = flags["role"]?.trimmingCharacters(in: .whitespaces).lowercased()
    let desiredTitle = flags["title"]?.trimmingCharacters(in: .whitespaces).lowercased()

    // 1. Direct coordinate hit-test if x & y are provided
    if let xStr = flags["x"], let yStr = flags["y"], let x = Float(xStr), let y = Float(yStr) {
        let sys = AXUIElementCreateSystemWide()
        var hit: AXUIElement?
        if AXUIElementCopyElementAtPosition(sys, x, y, &hit) == .success, let el = hit {
            let role = axString(el, kAXRoleAttribute as CFString) ?? ""
            let title = axString(el, kAXTitleAttribute as CFString) ?? ""
            let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
            if err == .success {
                return [
                    "ok": true,
                    "pressed": true,
                    "method": "ax-press",
                    "role": role,
                    "title": title,
                ]
            }
        }
    }

    // 2. BFS search inside target app for role/title match
    if (desiredRole != nil && !desiredRole!.isEmpty) || (desiredTitle != nil && !desiredTitle!.isEmpty) {
        guard let target = targetApplication(pidFlag: flags["pid"]) else {
            return ["ok": false, "fallbackRequired": true, "reason": "No target application found"]
        }
        let appEl = AXUIElementCreateApplication(target.pid)
        var queue: [(el: AXUIElement, depth: Int)] = [(appEl, 0)]
        var cursor = 0
        let maxVisited = 350
        while cursor < queue.count && cursor < maxVisited {
            let item = queue[cursor]
            cursor += 1
            let role = (axString(item.el, kAXRoleAttribute as CFString) ?? "").lowercased()
            let title = (axString(item.el, kAXTitleAttribute as CFString) ?? "").lowercased()
            let desc = (axString(item.el, kAXDescriptionAttribute as CFString) ?? "").lowercased()

            let roleMatch = desiredRole == nil || desiredRole!.isEmpty || role == desiredRole!
            let titleMatch = desiredTitle == nil || desiredTitle!.isEmpty || title.contains(desiredTitle!) || desc.contains(desiredTitle!)
            if roleMatch && titleMatch && (role != "" || title != "") {
                let err = AXUIElementPerformAction(item.el, kAXPressAction as CFString)
                if err == .success {
                    return [
                        "ok": true,
                        "pressed": true,
                        "method": "ax-press",
                        "role": axString(item.el, kAXRoleAttribute as CFString) ?? "",
                        "title": axString(item.el, kAXTitleAttribute as CFString) ?? "",
                    ]
                }
            }
            if item.depth < 6 {
                for child in axChildren(item.el) {
                    queue.append((child, item.depth + 1))
                }
            }
        }
    }

    return [
        "ok": false,
        "fallbackRequired": true,
        "reason": "No pressable AX element matched criteria",
    ]
}

// MARK: - Window Queries & Focus

struct CGWindowInfoEntry {
    let windowId: Int
    let pid: pid_t
    let appName: String
    let bundleId: String?
    let title: String
    let frame: CGRect
}

func rectDict(_ rect: CGRect) -> [String: Int] {
    return [
        "x": Int(round(rect.origin.x)),
        "y": Int(round(rect.origin.y)),
        "width": Int(round(rect.size.width)),
        "height": Int(round(rect.size.height)),
    ]
}

func parseWindowIdSet(_ raw: String?) -> Set<UInt32> {
    guard let raw = raw, !raw.isEmpty else { return [] }
    var out = Set<UInt32>()
    for part in raw.split(separator: ",") {
        if let v = UInt32(part.trimmingCharacters(in: .whitespaces)), v > 0 {
            out.insert(v)
        }
    }
    return out
}

func onScreenNormalWindows(
    excludePid: pid_t?,
    excludeWindowIds: Set<UInt32> = []
) -> (windows: [CGWindowInfoEntry], excludedOwnerPids: Set<pid_t>) {
    guard let rawList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return ([], [])
    }
    var out: [CGWindowInfoEntry] = []
    var excludedOwnerPids = Set<pid_t>()
    for entry in rawList {
        guard let pidNum = entry[kCGWindowOwnerPID as String] as? Int else { continue }
        let pid = pid_t(pidNum)
        let winId = (entry[kCGWindowNumber as String] as? Int) ?? 0
        if winId > 0 && excludeWindowIds.contains(UInt32(winId)) {
            excludedOwnerPids.insert(pid)
            continue
        }
        guard let layer = entry[kCGWindowLayer as String] as? Int, layer == 0 || layer == 3 else { continue }
        if let ex = excludePid, ex > 0, pid == ex { continue }
        if let alpha = entry[kCGWindowAlpha as String] as? Double, alpha <= 0.05 { continue }
        guard let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
              rect.width >= 20,
              rect.height >= 20 else {
            continue
        }
        let ownerName = (entry[kCGWindowOwnerName as String] as? String) ?? ""
        if ownerName == "Window Server" || ownerName == "Dock" || ownerName == "SystemUIServer" {
            continue
        }
        let title = (entry[kCGWindowName as String] as? String) ?? ""
        let bundleId = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
        out.append(CGWindowInfoEntry(
            windowId: winId,
            pid: pid,
            appName: ownerName,
            bundleId: bundleId,
            title: title,
            frame: rect
        ))
    }
    return (out, excludedOwnerPids)
}

func windowTargetDict(_ win: CGWindowInfoEntry) -> [String: Any] {
    var d: [String: Any] = [
        "appName": win.appName,
        "appPid": Int(win.pid),
        "windowId": win.windowId,
        "windowTitle": win.title,
        "windowFrame": rectDict(win.frame),
    ]
    if let b = win.bundleId, !b.isEmpty {
        d["appBundleId"] = b
    }
    return d
}

func handleActiveWindow() -> [String: Any] {
    guard let front = NSWorkspace.shared.frontmostApplication else {
        return ["ok": true, "window": NSNull()]
    }
    let pid = front.processIdentifier
    let appName = front.localizedName ?? ""
    var winTitle = ""
    var bounds = CGRect(x: 0, y: 0, width: 1200, height: 800)
    var winId = "win-\(pid)"

    let snapshot = onScreenNormalWindows(excludePid: nil).windows
    if let match = snapshot.first(where: { $0.pid == pid }) {
        winTitle = match.title
        bounds = match.frame
        winId = "win-\(match.windowId)"
    }
    if AXIsProcessTrusted() {
        let appEl = AXUIElementCreateApplication(pid)
        var winRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
           let w = winRef {
            let axWin = w as! AXUIElement
            if let t = axString(axWin, kAXTitleAttribute as CFString), !t.isEmpty {
                winTitle = t
            }
            if let f = axFrame(axWin) {
                bounds = f
            }
        }
    }
    let winDict: [String: Any] = [
        "id": winId,
        "appName": appName,
        "title": winTitle,
        "pid": Int(pid),
        "bounds": rectDict(bounds),
        "x": Int(round(bounds.origin.x)),
        "y": Int(round(bounds.origin.y)),
        "width": Int(round(bounds.size.width)),
        "height": Int(round(bounds.size.height)),
        "isFocused": true,
        "focused": true,
        "isMinimized": false,
    ]
    return ["ok": true, "window": winDict]
}

func handleListWindows() -> [String: Any] {
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let rawWins = onScreenNormalWindows(excludePid: nil).windows
    var windows: [[String: Any]] = []
    for (idx, w) in rawWins.enumerated() {
        let isFocused = (frontPid != nil && w.pid == frontPid) || idx == 0
        windows.append([
            "id": String(w.windowId),
            "appName": w.appName,
            "title": w.title,
            "pid": Int(w.pid),
            "bounds": rectDict(w.frame),
            "x": Int(round(w.frame.origin.x)),
            "y": Int(round(w.frame.origin.y)),
            "width": Int(round(w.frame.size.width)),
            "height": Int(round(w.frame.size.height)),
            "isFocused": isFocused,
            "focused": isFocused,
            "isMinimized": false,
        ])
    }
    return ["ok": true, "windows": windows]
}

func handleFocusWindow(_ flags: [String: String]) -> [String: Any] {
    let desiredPid = flags["pid"].flatMap { pid_t($0) }
    let desiredWinId = flags["window-id"]?.trimmingCharacters(in: .whitespaces)
    let desiredApp = flags["app-name"]?.trimmingCharacters(in: .whitespaces).lowercased()
    let desiredTitle = flags["title"]?.trimmingCharacters(in: .whitespaces).lowercased()

    var targetPid: pid_t? = desiredPid
    if targetPid == nil {
        let wins = onScreenNormalWindows(excludePid: nil).windows
        if let wid = desiredWinId, !wid.isEmpty, let num = Int(wid.replacingOccurrences(of: "win-", with: "")),
           let m = wins.first(where: { $0.windowId == num }) {
            targetPid = m.pid
        }
        if targetPid == nil, let title = desiredTitle, !title.isEmpty,
           let m = wins.first(where: { $0.title.lowercased().contains(title) || $0.appName.lowercased().contains(title) }) {
            targetPid = m.pid
        }
        if targetPid == nil, let appName = desiredApp, !appName.isEmpty {
            if let m = wins.first(where: { $0.appName.lowercased().contains(appName) }) {
                targetPid = m.pid
            } else if let running = NSWorkspace.shared.runningApplications.first(where: {
                ($0.localizedName?.lowercased().contains(appName) == true) ||
                ($0.bundleIdentifier?.lowercased().contains(appName) == true)
            }) {
                targetPid = running.processIdentifier
            }
        }
    }

    guard let pid = targetPid, let app = NSRunningApplication(processIdentifier: pid) else {
        return ["ok": true, "focused": false]
    }
    let activated: Bool
    if #available(macOS 14.0, *) {
        activated = app.activate()
    } else {
        activated = app.activate(options: [.activateIgnoringOtherApps])
    }
    if AXIsProcessTrusted() {
        let appEl = AXUIElementCreateApplication(pid)
        var winRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
           let w = winRef {
            AXUIElementPerformAction(w as! AXUIElement, kAXRaiseAction as CFString)
        }
    }
    return ["ok": true, "focused": activated, "pid": Int(pid)]
}

// MARK: - Point & Area Screen Inspection (Point & Chat)

func axUrlString(_ el: AXUIElement) -> String? {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXURLAttribute as CFString, &val) == .success, let v = val else {
        return nil
    }
    if let url = v as? URL { return url.absoluteString }
    if let nsUrl = v as? NSURL { return nsUrl.absoluteString }
    if let str = v as? String { return str }
    return nil
}

func handleInspectPoint(_ flags: [String: String]) -> [String: Any] {
    guard let xStr = flags["x"], let yStr = flags["y"],
          let x = Double(xStr), let y = Double(yStr) else {
        return errorDict("inspect-point requires --x and --y")
    }
    let excludePid = flags["exclude-pid"].flatMap { pid_t($0) }
    let excludeWindowIds = parseWindowIdSet(flags["exclude-window-ids"])
    let pt = CGPoint(x: x, y: y)
    let snapshot = onScreenNormalWindows(excludePid: excludePid, excludeWindowIds: excludeWindowIds)
    guard let hitWin = snapshot.windows.first(where: { $0.frame.contains(pt) }) else {
        return ["ok": true, "target": NSNull()]
    }
    var target = windowTargetDict(hitWin)

    if AXIsProcessTrusted() && !snapshot.excludedOwnerPids.contains(hitWin.pid) {
        let appEl = AXUIElementCreateApplication(hitWin.pid)
        var hitEl: AXUIElement?
        if AXUIElementCopyElementAtPosition(appEl, Float(x), Float(y), &hitEl) == .success,
           let el = hitEl {
            let role = axString(el, kAXRoleAttribute as CFString) ?? ""
            let roleDesc = axString(el, kAXRoleDescriptionAttribute as CFString)
            let title = axString(el, kAXTitleAttribute as CFString)
            let desc = axString(el, kAXDescriptionAttribute as CFString)
            let label = (title?.isEmpty == false ? title : desc)
            let value = axString(el, kAXValueAttribute as CFString).map { String($0.prefix(400)) }
            let url = axUrlString(el)
            var elDict: [String: Any] = [:]
            if !role.isEmpty { elDict["role"] = role }
            if let rd = roleDesc, !rd.isEmpty { elDict["roleDescription"] = rd }
            if let l = label, !l.isEmpty { elDict["label"] = l }
            if let v = value, !v.isEmpty { elDict["value"] = v }
            if let u = url, !u.isEmpty { elDict["url"] = u }

            if let f = axFrame(el), f.width >= 8, f.height >= 8 {
                let clipped = f.intersection(hitWin.frame)
                if !clipped.isNull && clipped.width >= 8 && clipped.height >= 8 {
                    let winArea = max(1.0, hitWin.frame.width * hitWin.frame.height)
                    let elArea = clipped.width * clipped.height
                    if elArea < winArea * 0.995 || elArea >= 64 {
                        elDict["frame"] = rectDict(clipped)
                    }
                }
            }
            if !elDict.isEmpty {
                target["element"] = elDict
            }
        }
    }

    return [
        "ok": true,
        "target": target,
        "axTrusted": AXIsProcessTrusted(),
    ]
}

func handleInspectArea(_ flags: [String: String]) -> [String: Any] {
    guard let xStr = flags["x"], let yStr = flags["y"],
          let wStr = flags["width"], let hStr = flags["height"],
          let x = Double(xStr), let y = Double(yStr),
          let w = Double(wStr), let h = Double(hStr),
          w > 0, h > 0 else {
        return errorDict("inspect-area requires --x, --y, --width, --height (> 0)")
    }
    let excludePid = flags["exclude-pid"].flatMap { pid_t($0) }
    let excludeWindowIds = parseWindowIdSet(flags["exclude-window-ids"])
    let area = CGRect(x: x, y: y, width: w, height: h)
    let windows = onScreenNormalWindows(excludePid: excludePid, excludeWindowIds: excludeWindowIds).windows
    var bestWin: CGWindowInfoEntry? = nil
    var bestOverlap: Double = 0
    for win in windows {
        let inter = win.frame.intersection(area)
        if !inter.isNull && !inter.isEmpty {
            let overlap = Double(inter.width * inter.height)
            if overlap > bestOverlap {
                bestOverlap = overlap
                bestWin = win
            }
        }
    }
    guard let chosen = bestWin else {
        return ["ok": true, "target": NSNull()]
    }
    return [
        "ok": true,
        "target": windowTargetDict(chosen),
    ]
}

// MARK: - Command Dispatch & Persistent Daemon Loop

func dispatchCommand(_ cmd: String, _ flags: [String: String]) -> [String: Any] {
    switch cmd {
    case "permissions":
        return handlePermissions()
    case "displays":
        return handleDisplays()
    case "screenshot":
        return handleScreenshot(flags)
    case "ui-tree":
        return handleUiTree(flags)
    case "ax-press":
        return handleAxPress(flags)
    case "mouse-move":
        return handleMouseMove(flags)
    case "mouse-click":
        return handleMouseClick(flags)
    case "mouse-drag":
        return handleMouseDrag(flags)
    case "mouse-scroll":
        return handleMouseScroll(flags)
    case "type-text":
        return handleTypeText(flags)
    case "hotkey":
        return handleHotkey(flags)
    case "active-window":
        return handleActiveWindow()
    case "list-windows":
        return handleListWindows()
    case "focus-window":
        return handleFocusWindow(flags)
    case "inspect-point":
        return handleInspectPoint(flags)
    case "inspect-area":
        return handleInspectArea(flags)
    default:
        return errorDict("Unknown command: \(cmd)")
    }
}

func runDaemon() -> Never {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            emitJSON(errorDict("Invalid JSON request"))
            continue
        }
        let reqId = req["id"]
        let cmd = (req["cmd"] as? String) ?? ""
        var flags: [String: String] = [:]
        if let rawFlags = req["flags"] as? [String: Any] {
            for (k, v) in rawFlags {
                if let s = v as? String {
                    flags[k] = s
                } else if let n = v as? NSNumber {
                    flags[k] = n.stringValue
                } else if let b = v as? Bool {
                    flags[k] = b ? "true" : "false"
                }
            }
        }
        var resp = autoreleasepool {
            dispatchCommand(cmd, flags)
        }
        if let id = reqId {
            resp["id"] = id
        }
        emitJSON(resp)
    }
    exit(0)
}

// MARK: - Entry Point

let parsed = parseArgs(CommandLine.arguments)
if parsed.command == "daemon" {
    runDaemon()
} else {
    emitJSON(dispatchCommand(parsed.command, parsed.flags))
    exit(0)
}
