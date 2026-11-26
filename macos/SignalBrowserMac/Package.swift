// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "SignalBrowserMac",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "SignalBrowser", targets: ["SignalBrowserMac"])
    ],
    targets: [
        .executableTarget(
            name: "SignalBrowserMac",
            path: "Sources/SignalBrowserMac",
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
