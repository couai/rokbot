import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// MARK: - JSON Helpers

func emitJSON(_ object: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [])) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    exit(0)
}

func emitError(_ message: String, extra: [String: Any] = [:]) -> Never {
    var payload: [String: Any] = ["ok": false, "error": message]
    for (k, v) in extra { payload[k] = v }
    emitJSON(payload)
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

// MARK: - Permissions & Displays

func handlePermissions() -> Never {
    let screenGranted = CGPreflightScreenCaptureAccess()
    let axGranted = AXIsProcessTrusted()
    let engine = {
        if #available(macOS 14.0, *) { return "screen-capture-kit" }
        return "core-graphics"
    }()
    emitJSON([
        "ok": true,
        "screenRecording": screenGranted ? "granted" : "denied",
        "accessibility": axGranted ? "granted" : "denied",
        "platform": "darwin",
        "canPrompt": true,
        "engine": engine,
    ])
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

func handleDisplays() -> Never {
    emitJSON([
        "ok": true,
        "displays": currentDisplays(),
    ])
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

func handleScreenshot(_ flags: [String: String]) -> Never {
    let format = flags["format"] ?? "png"
    let quality = Double(flags["quality"] ?? "85") ?? 85
    let crop = parseCrop(flags["crop"])
    let targetWidth = flags["target-width"].flatMap { Int($0) }
    let requestedDisplayID = flags["display-id"].flatMap { UInt32($0) }
    let requestedWindowID = flags["window-id"].flatMap { UInt32($0) }
    let excludePid = flags["exclude-pid"].flatMap { pid_t($0) }
    let excludeWindowIds = parseWindowIdSet(flags["exclude-window-ids"])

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
        let sem = DispatchSemaphore(value: 0)
        Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                if let reqWin = requestedWindowID,
                   let targetWin = content.windows.first(where: { $0.windowID == reqWin }) {
                    let filter = SCContentFilter(desktopIndependentWindow: targetWin)
                    let config = SCStreamConfiguration()
                    config.width = max(1, Int(round(targetWin.frame.width * scaleFactor)))
                    config.height = max(1, Int(round(targetWin.frame.height * scaleFactor)))
                    config.showsCursor = false
                    captured = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                    engineUsed = "screen-capture-kit"
                } else if let targetDisplay = content.displays.first(where: { $0.displayID == displayID }) ?? content.displays.first {
                    let excludedWindows: [SCWindow] = content.windows.filter { win in
                        if let pid = excludePid, pid > 0, win.owningApplication?.processID == pid {
                            return true
                        }
                        return excludeWindowIds.contains(win.windowID)
                    }
                    let filter = SCContentFilter(display: targetDisplay, excludingWindows: excludedWindows)
                    let config = SCStreamConfiguration()
                    config.width = max(1, Int(round(Double(targetDisplay.width) * scaleFactor)))
                    config.height = max(1, Int(round(Double(targetDisplay.height) * scaleFactor)))
                    config.showsCursor = false
                    captured = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                    engineUsed = "screen-capture-kit"
                }
            } catch {
                captureErrorMessage = error.localizedDescription
            }
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 8.0)
    } else {
        captureErrorMessage = "ScreenCaptureKit requires macOS 14.0+"
    }

    guard let rawImage = captured else {
        emitError(captureErrorMessage ?? "Failed to capture screen via ScreenCaptureKit (check Screen Recording permission)")
    }

    let finalTuple = cropAndScale(
        rawImage,
        logicalW: logicalW,
        logicalH: logicalH,
        crop: crop,
        targetWidth: targetWidth ?? (crop == nil ? logicalW : nil)
    )
    guard let encoded = encodeCGImage(finalTuple.image, format: format, quality: quality) else {
        emitError("Failed to encode screenshot")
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
    emitJSON(payload)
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

func handleUiTree(_ flags: [String: String]) -> Never {
    let maxDepth = min(8, max(1, Int(flags["max-depth"] ?? "4") ?? 4))
    let maxNodes = min(500, max(10, Int(flags["max-nodes"] ?? "120") ?? 120))
    guard AXIsProcessTrusted() else {
        emitError("Accessibility permission denied", extra: ["appName": "", "windowTitle": "", "nodes": []])
    }
    guard let target = targetApplication(pidFlag: flags["pid"]) else {
        emitJSON(["ok": true, "appName": "", "windowTitle": "", "nodes": []])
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
    while cursor < queue.count && nodes.count < maxNodes {
        let item = queue[cursor]
        cursor += 1
        let role = axString(item.el, kAXRoleAttribute as CFString) ?? ""
        let title = axString(item.el, kAXTitleAttribute as CFString)
        let desc = axString(item.el, kAXDescriptionAttribute as CFString)
        let value = axString(item.el, kAXValueAttribute as CFString)
        let frame = axFrame(item.el)
        let actions = axActions(item.el)

        if !role.isEmpty {
            var node: [String: Any] = ["role": role]
            if let t = title, !t.isEmpty { node["title"] = t }
            if let d = desc, !d.isEmpty { node["description"] = d }
            if let v = value, !v.isEmpty { node["value"] = String(v.prefix(120)) }
            if let f = frame {
                node["x"] = Int(round(f.origin.x))
                node["y"] = Int(round(f.origin.y))
                node["width"] = Int(round(f.size.width))
                node["height"] = Int(round(f.size.height))
            }
            if !actions.isEmpty { node["actions"] = actions }
            nodes.append(node)
        }
        if item.depth < maxDepth {
            for child in axChildren(item.el) {
                queue.append((child, item.depth + 1))
            }
        }
    }

    emitJSON([
        "ok": true,
        "pid": Int(target.pid),
        "appName": target.appName,
        "windowTitle": windowTitle,
        "nodes": nodes,
        "engine": "ax-ui-element",
    ])
}

func handleAxPress(_ flags: [String: String]) -> Never {
    guard AXIsProcessTrusted() else {
        emitJSON(["ok": false, "fallbackRequired": true, "reason": "Accessibility permission denied"])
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
                emitJSON([
                    "ok": true,
                    "pressed": true,
                    "method": "ax-press",
                    "role": role,
                    "title": title,
                ])
            }
        }
    }

    // 2. BFS search inside target app for role/title match
    if (desiredRole != nil && !desiredRole!.isEmpty) || (desiredTitle != nil && !desiredTitle!.isEmpty) {
        guard let target = targetApplication(pidFlag: flags["pid"]) else {
            emitJSON(["ok": false, "fallbackRequired": true, "reason": "No target application found"])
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
                    emitJSON([
                        "ok": true,
                        "pressed": true,
                        "method": "ax-press",
                        "role": axString(item.el, kAXRoleAttribute as CFString) ?? "",
                        "title": axString(item.el, kAXTitleAttribute as CFString) ?? "",
                    ])
                }
            }
            if item.depth < 6 {
                for child in axChildren(item.el) {
                    queue.append((child, item.depth + 1))
                }
            }
        }
    }

    emitJSON([
        "ok": false,
        "fallbackRequired": true,
        "reason": "No pressable AX element matched criteria",
    ])
}

// MARK: - Point & Area Screen Inspection (Point & Chat)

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

func handleInspectPoint(_ flags: [String: String]) -> Never {
    guard let xStr = flags["x"], let yStr = flags["y"],
          let x = Double(xStr), let y = Double(yStr) else {
        emitError("inspect-point requires --x and --y")
    }
    let excludePid = flags["exclude-pid"].flatMap { pid_t($0) }
    let excludeWindowIds = parseWindowIdSet(flags["exclude-window-ids"])
    let pt = CGPoint(x: x, y: y)
    let snapshot = onScreenNormalWindows(excludePid: excludePid, excludeWindowIds: excludeWindowIds)
    guard let hitWin = snapshot.windows.first(where: { $0.frame.contains(pt) }) else {
        emitJSON(["ok": true, "target": NSNull()])
    }
    var target = windowTargetDict(hitWin)

    // Skip sub-element AX hit-testing when the owning app also hosts an excluded
    // fullscreen pick overlay (i.e. RokBot itself), because AXUIElementCopyElementAtPosition
    // would hit the transparent overlay instead of the real window underneath.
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

    emitJSON([
        "ok": true,
        "target": target,
        "axTrusted": AXIsProcessTrusted(),
    ])
}

func handleInspectArea(_ flags: [String: String]) -> Never {
    guard let xStr = flags["x"], let yStr = flags["y"],
          let wStr = flags["width"], let hStr = flags["height"],
          let x = Double(xStr), let y = Double(yStr),
          let w = Double(wStr), let h = Double(hStr),
          w > 0, h > 0 else {
        emitError("inspect-area requires --x, --y, --width, --height (> 0)")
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
        emitJSON(["ok": true, "target": NSNull()])
    }
    emitJSON([
        "ok": true,
        "target": windowTargetDict(chosen),
    ])
}

// MARK: - Entry Point

let parsed = parseArgs(CommandLine.arguments)
switch parsed.command {
case "permissions":
    handlePermissions()
case "displays":
    handleDisplays()
case "screenshot":
    handleScreenshot(parsed.flags)
case "ui-tree":
    handleUiTree(parsed.flags)
case "ax-press":
    handleAxPress(parsed.flags)
case "inspect-point":
    handleInspectPoint(parsed.flags)
case "inspect-area":
    handleInspectArea(parsed.flags)
default:
    emitError("Unknown command: \(parsed.command)")
}
