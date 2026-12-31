import AVFoundation
import Foundation
import RokBotCore
import UIKit
import UserNotifications

extension Notification.Name {
    static let rokBotOpenAgentFromNotification = Notification.Name("RokBotOpenAgentFromNotification")
    static let rokBotOpenDeepLinkFromNotification = Notification.Name("RokBotOpenDeepLinkFromNotification")
}

@MainActor
@Observable
final class LocalNotificationManager: NSObject, UNUserNotificationCenterDelegate {
    static let shared = LocalNotificationManager()

    private enum DefaultsKey {
        static let selectedSound = "rokbot_notification_sound"
        static let playSound = "rokbot_play_notification_sound"
        static let customSoundName = "rokbot_custom_notification_sound_name"
        static let customSoundFileName = "rokbot_custom_notification_sound_file"
    }

    static let customSoundStoredFileName = "rokbot-custom-sound.wav"
    nonisolated static let incomingCallCategoryId = "ROKBOT_INCOMING_CALL"
    nonisolated static let incomingCallAcceptActionId = "ROKBOT_CALL_ACCEPT"
    nonisolated static let incomingCallDeclineActionId = "ROKBOT_CALL_DECLINE"

    private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    private(set) var apnsDeviceTokenHex: String?
    private(set) var selectedSound: String
    private(set) var playSound: Bool
    private(set) var customSoundName: String?
    private(set) var customSoundFileName: String?
    private var deliveredIds = Set<String>()
    private var deliveredOrder: [String] = []
    private var weakSession: AppSessionViewModel?

    private override init() {
        let defaults = UserDefaults.standard
        let rawSound = defaults.string(forKey: DefaultsKey.selectedSound)
        self.selectedSound = NotificationSoundCatalog.normalize(rawSound)
        if defaults.object(forKey: DefaultsKey.playSound) != nil {
            self.playSound = defaults.bool(forKey: DefaultsKey.playSound)
        } else {
            self.playSound = true
        }
        self.customSoundName = defaults.string(forKey: DefaultsKey.customSoundName)
        self.customSoundFileName = defaults.string(forKey: DefaultsKey.customSoundFileName)
        super.init()
    }

    var librarySoundsDirectory: URL {
        let base = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("Sounds", isDirectory: true)
    }

    var customSoundURL: URL? {
        guard let fileName = customSoundFileName, !fileName.isEmpty else { return nil }
        let url = librarySoundsDirectory.appendingPathComponent(fileName)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    func setSelectedSound(_ raw: String) {
        let normalized = NotificationSoundCatalog.normalize(raw)
        if normalized == "custom", customSoundURL == nil {
            selectedSound = NotificationSoundCatalog.defaultSoundId
        } else {
            selectedSound = normalized
        }
        UserDefaults.standard.set(selectedSound, forKey: DefaultsKey.selectedSound)
    }

    func setPlaySound(_ enabled: Bool) {
        playSound = enabled
        UserDefaults.standard.set(enabled, forKey: DefaultsKey.playSound)
    }

    func syncFromHost(_ settings: NotificationSettings) {
        if settings.hasPlaySoundField {
            setPlaySound(settings.playSound)
        }
        if settings.hasSoundField && selectedSound != "custom" {
            let norm = NotificationSoundCatalog.normalize(settings.sound)
            if norm != "custom" {
                setSelectedSound(norm)
            }
        }
    }

    /// Imports a user-selected audio file into `Library/Sounds/` (≤ 29.5s PCM WAV/CAF/AIFF so iOS UNNotificationSound accepts it).
    func importCustomSound(from sourceURL: URL) async throws -> String {
        let accessed = sourceURL.startAccessingSecurityScopedResource()
        defer { if accessed { sourceURL.stopAccessingSecurityScopedResource() } }

        let fm = FileManager.default
        let soundsDir = librarySoundsDirectory
        try fm.createDirectory(at: soundsDir, withIntermediateDirectories: true)

        let ext = sourceURL.pathExtension.lowercased()
        let allowedDirect = Set(["wav", "caf", "aiff", "aif"])
        let displayName = sourceURL.lastPathComponent

        let tempInput = fm.temporaryDirectory.appendingPathComponent("rokbot-snd-\(UUID().uuidString).\(ext.isEmpty ? "tmp" : ext)")
        try? fm.removeItem(at: tempInput)
        try fm.copyItem(at: sourceURL, to: tempInput)
        defer { try? fm.removeItem(at: tempInput) }

        let destName: String
        let destURL: URL
        let asset = AVURLAsset(url: tempInput)
        let durationSec = (try? await asset.load(.duration).seconds) ?? 0

        if allowedDirect.contains(ext), durationSec > 0, durationSec <= 29.5 {
            destName = "rokbot-custom-sound.\(ext)"
            destURL = soundsDir.appendingPathComponent(destName)
            try? fm.removeItem(at: destURL)
            try fm.copyItem(at: tempInput, to: destURL)
        } else {
            destName = Self.customSoundStoredFileName
            destURL = soundsDir.appendingPathComponent(destName)
            try? fm.removeItem(at: destURL)
            try await Self.convertAudioToNotificationWav(inputURL: tempInput, outputURL: destURL, maxSeconds: 29.0)
        }

        // Clean any previous custom file with a different extension.
        if let prev = customSoundFileName, prev != destName {
            try? fm.removeItem(at: soundsDir.appendingPathComponent(prev))
        }
        customSoundFileName = destName
        customSoundName = displayName
        selectedSound = "custom"
        let defaults = UserDefaults.standard
        defaults.set(destName, forKey: DefaultsKey.customSoundFileName)
        defaults.set(displayName, forKey: DefaultsKey.customSoundName)
        defaults.set("custom", forKey: DefaultsKey.selectedSound)
        return displayName
    }

    func clearCustomSound() {
        if let prev = customSoundFileName, !prev.isEmpty {
            try? FileManager.default.removeItem(at: librarySoundsDirectory.appendingPathComponent(prev))
        }
        customSoundFileName = nil
        customSoundName = nil
        let defaults = UserDefaults.standard
        defaults.removeObject(forKey: DefaultsKey.customSoundFileName)
        defaults.removeObject(forKey: DefaultsKey.customSoundName)
        if selectedSound == "custom" {
            setSelectedSound(NotificationSoundCatalog.defaultSoundId)
        }
    }

    nonisolated private static func convertAudioToNotificationWav(inputURL: URL, outputURL: URL, maxSeconds: Double) async throws {
        let asset = AVURLAsset(url: inputURL)
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else {
            throw NSError(domain: "RokBotSound", code: -1, userInfo: [NSLocalizedDescriptionKey: L10n.t("未找到音轨", "No audio track found")])
        }
        let reader = try AVAssetReader(asset: asset)
        let outputSettings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: 44100.0,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ]
        let trackOutput = AVAssetReaderTrackOutput(track: track, outputSettings: outputSettings)
        reader.add(trackOutput)
        reader.timeRange = CMTimeRange(start: .zero, duration: CMTime(seconds: maxSeconds, preferredTimescale: 600))
        guard reader.startReading() else {
            throw reader.error ?? NSError(domain: "RokBotSound", code: -2, userInfo: [NSLocalizedDescriptionKey: L10n.t("无法读取音频文件", "Unable to read audio file")])
        }
        var pcm = Data()
        while let sample = trackOutput.copyNextSampleBuffer(),
              let block = CMSampleBufferGetDataBuffer(sample) {
            let len = CMBlockBufferGetDataLength(block)
            if len > 0 {
                var chunk = Data(count: len)
                chunk.withUnsafeMutableBytes { ptr in
                    if let base = ptr.baseAddress {
                        CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: len, destination: base)
                    }
                }
                pcm.append(chunk)
            }
        }
        guard !pcm.isEmpty else {
            throw NSError(domain: "RokBotSound", code: -3, userInfo: [NSLocalizedDescriptionKey: L10n.t("音频内容为空", "Audio file is empty")])
        }
        try writeMono16Wav(pcm: pcm, sampleRate: 44100, to: outputURL)
    }

    nonisolated private static func writeMono16Wav(pcm: Data, sampleRate: UInt32, to url: URL) throws {
        var header = Data()
        func appendLE32(_ v: UInt32) {
            var le = v.littleEndian
            header.append(Data(bytes: &le, count: 4))
        }
        func appendLE16(_ v: UInt16) {
            var le = v.littleEndian
            header.append(Data(bytes: &le, count: 2))
        }
        let dataSize = UInt32(pcm.count)
        let byteRate = sampleRate * 2
        header.append(contentsOf: "RIFF".utf8)
        appendLE32(36 &+ dataSize)
        header.append(contentsOf: "WAVE".utf8)
        header.append(contentsOf: "fmt ".utf8)
        appendLE32(16)
        appendLE16(1) // PCM
        appendLE16(1) // mono
        appendLE32(sampleRate)
        appendLE32(byteRate)
        appendLE16(2) // block align
        appendLE16(16) // bits per sample
        header.append(contentsOf: "data".utf8)
        appendLE32(dataSize)
        var wav = header
        wav.append(pcm)
        try wav.write(to: url, options: .atomic)
    }

    func resolvedNotificationSound() -> UNNotificationSound? {
        guard playSound else { return nil }
        if selectedSound == "custom",
           let fileName = customSoundFileName,
           customSoundURL != nil {
            return UNNotificationSound(named: UNNotificationSoundName(fileName))
        }
        let key = NotificationSoundCatalog.normalize(selectedSound)
        if key != "custom", Bundle.main.url(forResource: key, withExtension: "wav") != nil {
            return UNNotificationSound(named: UNNotificationSoundName("\(key).wav"))
        }
        if Bundle.main.url(forResource: NotificationSoundCatalog.defaultSoundId, withExtension: "wav") != nil {
            return UNNotificationSound(named: UNNotificationSoundName("\(NotificationSoundCatalog.defaultSoundId).wav"))
        }
        return .default
    }

    func bindSession(_ session: AppSessionViewModel) {
        weakSession = session
        if let hex = apnsDeviceTokenHex {
            Task { await syncApnsTokenToHost(hex, session: session) }
        }
    }

    func registerNotificationCategories() {
        let acceptAction = UNNotificationAction(
            identifier: Self.incomingCallAcceptActionId,
            title: L10n.t("接听", "Accept"),
            options: [.foreground]
        )
        let declineAction = UNNotificationAction(
            identifier: Self.incomingCallDeclineActionId,
            title: L10n.t("挂断", "Decline"),
            options: [.destructive]
        )
        let incomingCategory = UNNotificationCategory(
            identifier: Self.incomingCallCategoryId,
            actions: [acceptAction, declineAction],
            intentIdentifiers: [],
            options: []
        )
        UNUserNotificationCenter.current().setNotificationCategories([incomingCategory])
    }

    func cancelIncomingCallNotification(callId: String) {
        let trimmed = callId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let identifier = "rokbot-incoming-call-\(trimmed)"
        let center = UNUserNotificationCenter.current()
        center.removeDeliveredNotifications(withIdentifiers: [identifier])
        center.removePendingNotificationRequests(withIdentifiers: [identifier])
    }

    nonisolated private static func fetchAuthorizationStatus() async -> UNAuthorizationStatus {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return settings.authorizationStatus
    }

    nonisolated private static func requestNotificationAuthorization() async throws -> Bool {
        try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
    }

    func refreshStatus() async {
        authorizationStatus = await Self.fetchAuthorizationStatus()
    }

    func requestAuthorizationIfNeeded() async {
        let status = await Self.fetchAuthorizationStatus()
        authorizationStatus = status
        if status == .notDetermined {
            let granted = (try? await Self.requestNotificationAuthorization()) ?? false
            await refreshStatus()
            if granted {
                UIApplication.shared.registerForRemoteNotifications()
            }
        } else if status == .authorized || status == .provisional {
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func openSystemNotificationSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }

    func handleDeviceToken(_ tokenData: Data) {
        let hex = tokenData.map { String(format: "%02x", $0) }.joined()
        apnsDeviceTokenHex = hex
        if let session = weakSession {
            Task { await syncApnsTokenToHost(hex, session: session) }
        }
    }

    private func syncApnsTokenToHost(_ hex: String, session: AppSessionViewModel) async {
        guard session.isPaired else { return }
        let topic = Bundle.main.bundleIdentifier ?? "dev.rokbot.app"
        #if DEBUG
        let sandbox = true
        #else
        let sandbox = false
        #endif
        _ = try? await session.http.registerPushDevice(
            deviceToken: hex,
            topic: topic,
            sandbox: sandbox
        )
    }

    func deliverLocal(
        id: String,
        title: String,
        body: String,
        agentId: String,
        type: String = "reply",
        deepLink: String? = nil
    ) {
        let dedupId = id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "local-\(UUID().uuidString)"
            : id
        if deliveredIds.contains(dedupId) { return }
        deliveredIds.insert(dedupId)
        deliveredOrder.append(dedupId)
        if deliveredOrder.count > 200 {
            let removed = deliveredOrder.removeFirst()
            deliveredIds.remove(removed)
        }

        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "RokBot" : title
        content.body = body.isEmpty ? L10n.t("你有一条新消息", "You have a new message") : body
        content.sound = resolvedNotificationSound()
        let resolvedLink = (deepLink?.isEmpty == false ? deepLink! : "rokbot-local://agent/\(agentId)")
        let isIncomingCall = type.lowercased() == "incoming-call"
        let extractedCallId: String? = {
            guard isIncomingCall,
                  let comps = URLComponents(string: resolvedLink),
                  let val = comps.queryItems?.first(where: { $0.name.lowercased() == "incomingcallid" })?.value,
                  !val.isEmpty else {
                return isIncomingCall ? dedupId : nil
            }
            return val
        }()
        var userInfo: [AnyHashable: Any] = [
            "agentId": agentId,
            "type": type,
            "deepLink": resolvedLink
        ]
        if let extractedCallId {
            userInfo["callId"] = extractedCallId
            content.categoryIdentifier = Self.incomingCallCategoryId
        }
        content.userInfo = userInfo
        if #available(iOS 15.0, *) {
            content.interruptionLevel = (type == "attention" || isIncomingCall) ? .timeSensitive : .active
        }

        let requestIdentifier = extractedCallId.map { "rokbot-incoming-call-\($0)" } ?? "rokbot-\(dedupId)"
        let request = UNNotificationRequest(
            identifier: requestIdentifier,
            content: content,
            trigger: UNTimeIntervalNotificationTrigger(timeInterval: 0.1, repeats: false)
        )
        UNUserNotificationCenter.current().add(request)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let info = notification.request.content.userInfo
        let type = (info["type"] as? String)?.lowercased()
        if type == "incoming-call" {
            let isActive = UIApplication.shared.applicationState == .active
            if isActive {
                completionHandler([])
                return
            }
        }
        if notification.request.content.sound == nil {
            completionHandler([.banner, .list, .badge])
        } else {
            completionHandler([.banner, .list, .sound, .badge])
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let agentId = info["agentId"] as? String
        let deepLink = info["deepLink"] as? String
        let type = (info["type"] as? String)?.lowercased()
        let callIdFromInfo = (info["callId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let callIdFromLink = deepLink.flatMap { URLComponents(string: $0)?.queryItems?.first(where: { $0.name.lowercased() == "incomingcallid" })?.value }
        let callId = (callIdFromInfo?.isEmpty == false ? callIdFromInfo : nil) ?? callIdFromLink

        if response.actionIdentifier == Self.incomingCallDeclineActionId, let callId, !callId.isEmpty {
            Task { @MainActor in
                self.cancelIncomingCallNotification(callId: callId)
                _ = try? await self.weakSession?.http.respondIncomingCall(callId: callId, action: "decline")
            }
            completionHandler()
            return
        }

        if response.actionIdentifier == Self.incomingCallAcceptActionId,
           let agentId, !agentId.isEmpty,
           let callId, !callId.isEmpty {
            let acceptLink = "rokbot-local://agent/\(agentId)?voice=1&incomingCallId=\(callId)"
            Task { @MainActor in
                let verifiedToken = AppSessionViewModel.issueVerifiedIncomingCallAcceptToken(agentId: agentId, callId: callId)
                self.cancelIncomingCallNotification(callId: callId)
                NotificationCenter.default.post(
                    name: .rokBotOpenDeepLinkFromNotification,
                    object: nil,
                    userInfo: [
                        "deepLink": acceptLink,
                        "verifiedIncomingCallToken": verifiedToken,
                    ]
                )
            }
            completionHandler()
            return
        }

        let lowerLink = deepLink?.lowercased() ?? ""
        let isIncomingCallLink = type == "incoming-call" || lowerLink.contains("incomingcallid=")
        let isPluginLink =
            lowerLink.hasPrefix("rokbot://plugins/") ||
            lowerLink.hasPrefix("rokbot-local://plugins/") ||
            agentId?.lowercased() == "agy-remote" ||
            agentId?.lowercased() == "coding-workbench"
        if isIncomingCallLink, let deepLink, !deepLink.isEmpty {
            Task { @MainActor in
                if let callId, !callId.isEmpty {
                    self.cancelIncomingCallNotification(callId: callId)
                }
                NotificationCenter.default.post(
                    name: .rokBotOpenDeepLinkFromNotification,
                    object: nil,
                    userInfo: ["deepLink": deepLink]
                )
            }
        } else if isPluginLink {
            let fallbackPlugin = agentId?.lowercased() == "coding-workbench" ? "coding-workbench" : "agy-remote"
            let targetLink = (deepLink?.isEmpty == false) ? deepLink! : "rokbot://plugins/\(fallbackPlugin)"
            Task { @MainActor in
                NotificationCenter.default.post(
                    name: .rokBotOpenDeepLinkFromNotification,
                    object: nil,
                    userInfo: ["deepLink": targetLink]
                )
            }
        } else if let agentId, !agentId.isEmpty {
            Task { @MainActor in
                NotificationCenter.default.post(
                    name: .rokBotOpenAgentFromNotification,
                    object: nil,
                    userInfo: ["agentId": agentId]
                )
            }
        }
        completionHandler()
    }
}
