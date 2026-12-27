import Foundation
import RokBotCore

#if ROKBOT_HAS_TAILCAT_IOS && !targetEnvironment(simulator)
@_silgen_name("RBTailcatIdentity")
private func rbTailcatIdentity() -> UnsafeMutablePointer<CChar>?

@_silgen_name("RBTailcatStart")
private func rbTailcatStart(_ config: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>?

@_silgen_name("RBTailcatStatus")
private func rbTailcatStatus(_ handle: Int32) -> UnsafeMutablePointer<CChar>?

@_silgen_name("RBTailcatStop")
private func rbTailcatStop(_ handle: Int32)

@_silgen_name("RBTailcatFree")
private func rbTailcatFree(_ ptr: UnsafeMutablePointer<CChar>?)

private struct NativeStartEnvelope: Decodable {
    var handle: Int32?
    var status: TailcatTunnelStatus?
    var error: String?
}

final class NativeTailcatRuntime: TailcatNativeRuntime, @unchecked Sendable {
    private let queue = DispatchQueue(label: "dev.rokbot.tailcat.cgo")

    var isAvailable: Bool { true }

    private static func takeString(_ ptr: UnsafeMutablePointer<CChar>?) -> String? {
        guard let ptr else { return nil }
        defer { rbTailcatFree(ptr) }
        return String(cString: ptr)
    }

    func generateIdentityJSON() -> String? {
        queue.sync {
            Self.takeString(rbTailcatIdentity())
        }
    }

    func startTunnel(configJSON: String) -> (handle: Int32, status: TailcatTunnelStatus?, error: String?) {
        queue.sync {
            let raw: String? = configJSON.withCString { cStr in
                Self.takeString(rbTailcatStart(cStr))
            }
            guard let raw, let data = raw.data(using: .utf8),
                  let env = try? JSONDecoder().decode(NativeStartEnvelope.self, from: data) else {
                return (0, nil, "Failed to decode Tailcat start response")
            }
            return (env.handle ?? 0, env.status, env.error)
        }
    }

    func tunnelStatus(handle: Int32) -> TailcatTunnelStatus? {
        queue.sync {
            guard let raw = Self.takeString(rbTailcatStatus(handle)),
                  let data = raw.data(using: .utf8) else {
                return nil
            }
            return try? JSONDecoder().decode(TailcatTunnelStatus.self, from: data)
        }
    }

    func stopTunnel(handle: Int32) {
        queue.sync {
            rbTailcatStop(handle)
        }
    }
}
#endif

enum NativeTailcatBootstrap {
    static func register() {
        #if ROKBOT_HAS_TAILCAT_IOS && !targetEnvironment(simulator)
        TailcatRuntimeRegistry.register(NativeTailcatRuntime())
        #endif
    }
}
