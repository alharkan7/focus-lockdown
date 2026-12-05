import Foundation

struct BlocklistConfig: Decodable, Sendable {
    let globalDnsBlocks: [String]
    let vpnPerAppBlocks: [String]

    enum CodingKeys: String, CodingKey {
        case globalDnsBlocks = "global_dns_blocks"
        case vpnPerAppBlocks = "vpn_per_app_blocks"
    }

    static let loaded: BlocklistConfig = {
        let candidates: [URL?] = [
            Bundle.main.url(forResource: "blocklist", withExtension: "json"),
            Bundle.main.url(forResource: "blocklist", withExtension: "json", subdirectory: "Resources"),
            Bundle.module.url(forResource: "blocklist", withExtension: "json", subdirectory: "Resources")
        ]
        for url in candidates.compactMap({ $0 }) {
            if let data = try? Data(contentsOf: url),
               let cfg = try? JSONDecoder().decode(BlocklistConfig.self, from: data) {
                return cfg
            }
        }
        return BlocklistConfig(
            globalDnsBlocks: ["instagram.com", "tiktok.com"],
            vpnPerAppBlocks: ["x.com", "twitter.com", "youtube.com", "youtu.be", "googlevideo.com"]
        )
    }()
}

enum DomainFence {
    private static let authAllowedHosts: Set<String> = [
        "accounts.google.com",
        "accounts.youtube.com",
        "myaccount.google.com",
        "consent.google.com",
        "consent.youtube.com",
        "appleid.apple.com",
        "challenges.cloudflare.com"
    ]

    private static let authAllowedSuffixes: [String] = [
        ".arkoselabs.com",
        ".funcaptcha.com"
    ]

    private static let blockedPathsOnAllowedHosts: [String] = [
        "/explore",
        "/i/grok",
        "/shorts"
    ]

    private static var filteredDomains: [String] {
        BlocklistConfig.loaded.vpnPerAppBlocks.map { $0.lowercased() }
    }

    private static var totalBanDomains: [String] {
        BlocklistConfig.loaded.globalDnsBlocks.map { $0.lowercased() } + ["musical.ly"]
    }

    static func isAllowedInsideWebView(_ url: URL?) -> Bool {
        guard let url else { return false }
        let scheme = (url.scheme ?? "").lowercased()
        if scheme == "about" || scheme == "blob" || scheme == "data" {
            return true
        }
        guard scheme == "https" || scheme == "http" else { return false }
        guard let host = url.host?.lowercased(), !host.isEmpty else { return false }

        if isTotalBan(url) { return false }

        let hostAllowed = authAllowedHosts.contains(host)
            || authAllowedSuffixes.contains(where: { host.hasSuffix($0) })
            || filteredDomains.contains(where: { host == $0 || host.hasSuffix("." + $0) })
        if !hostAllowed { return false }

        if isBlockedDistractionPath(url) { return false }
        return true
    }

    static func isBlockedDistractionPath(_ url: URL?) -> Bool {
        let path = (url?.path ?? "").lowercased()
        return blockedPathsOnAllowedHosts.contains(where: { path == $0 || path.hasPrefix($0 + "/") })
    }

    static func isTotalBan(_ url: URL?) -> Bool {
        guard let host = url?.host?.lowercased() else { return false }
        return totalBanDomains.contains(where: { host == $0 || host.hasSuffix("." + $0) })
    }
}
