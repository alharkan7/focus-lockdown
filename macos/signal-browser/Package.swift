// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "SignalBrowser",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "SignalBrowser", targets: ["SignalBrowser"])
    ],
    targets: [
        .executableTarget(
            name: "SignalBrowser",
            path: "Sources/SignalBrowser",
            resources: [
                .copy("Resources")
            ],
            linkerSettings: [
                .linkedLibrary("sqlite3"),
                .linkedFramework("AppKit"),
                .linkedFramework("WebKit"),
                .linkedFramework("Network"),
                .linkedFramework("Security")
            ]
        )
    ]
)
