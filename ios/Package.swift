// swift-tools-version: 6.0
// RokBot for iOS — cleanroom core library.
import PackageDescription

let package = Package(
    name: "RokBotCore",
    defaultLocalization: "en",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "RokBotCore", targets: ["RokBotCore"]),
        .library(name: "RokBotLiveActivityKit", targets: ["RokBotLiveActivityKit"]),
    ],
    targets: [
        .target(
            name: "RokBotLiveActivityKit",
            path: "Sources/RokBotLiveActivityKit"
        ),
        .target(
            name: "RokBotCore",
            path: "Sources/RokBotCore",
            resources: [
                .copy("Resources"),
            ]
        ),
        .testTarget(
            name: "RokBotCoreTests",
            dependencies: ["RokBotCore", "RokBotLiveActivityKit"],
            path: "Tests/RokBotCoreTests"
        ),
    ],
    swiftLanguageModes: [.v6]
)
