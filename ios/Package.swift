// swift-tools-version: 6.0
// RokBot for iOS — cleanroom core library.
import PackageDescription

let package = Package(
    name: "RokBotCore",
    defaultLocalization: "en",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "RokBotCore", targets: ["RokBotCore"]),
    ],
    targets: [
        .target(
            name: "RokBotCore",
            path: "Sources/RokBotCore",
            resources: [
                .copy("Resources"),
            ]
        ),
        .testTarget(
            name: "RokBotCoreTests",
            dependencies: ["RokBotCore"],
            path: "Tests/RokBotCoreTests"
        ),
    ],
    swiftLanguageModes: [.v6]
)
