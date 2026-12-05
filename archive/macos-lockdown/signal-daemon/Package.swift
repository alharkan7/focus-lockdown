// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "SignalDaemon",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "signal-daemon", targets: ["SignalDaemon"])
    ],
    targets: [
        .executableTarget(
            name: "SignalDaemon",
            path: "Sources/SignalDaemon"
        )
    ]
)
