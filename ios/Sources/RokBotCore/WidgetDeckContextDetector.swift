import Foundation
#if os(iOS) && canImport(AVFoundation)
import AVFoundation
#endif

/// Zero-permission, read-only local context detector for smart widget ranking.
///
/// Queries the current audio output route without activating `AVAudioSession`,
/// so background audio playback is never interrupted.
public enum WidgetDeckContextDetector {
    private static let externalAudioPorts: Set<String> = [
        "BluetoothA2DPOutput",
        "BluetoothHFP",
        "BluetoothLE",
        "Headphones",
        "CarAudio",
        "USBAudio",
    ]

    public static func isExternalAudioPort(_ portRawValue: String) -> Bool {
        externalAudioPorts.contains(portRawValue)
    }

    public static func resolveContext(outputPortRawValues: [String]) -> String {
        outputPortRawValues.contains(where: isExternalAudioPort) ? "audio" : "default"
    }

    public static func currentContext() -> String {
        #if os(iOS) && canImport(AVFoundation)
        let ports = AVAudioSession.sharedInstance().currentRoute.outputs.map { $0.portType.rawValue }
        return resolveContext(outputPortRawValues: ports)
        #else
        return "default"
        #endif
    }
}
