import Foundation

struct DaemonConfigFile: Codable, Sendable {
    var proxyPort: UInt16?
    var dnsPort: UInt16?
    var proxyToken: String?
    var strictCaller: Bool?
    var allowDevCaller: Bool?
    var dropUser: String?
    var blockedDomains: [String]?
    var proxyAllowedDomains: [String]?
    var proxyDeniedDomains: [String]?
    var upstreamDNS: [String]?
}

struct DaemonConfig: Sendable {
    let proxyPort: UInt16
    let dnsPort: UInt16
    let enableDNS: Bool
    let proxyToken: String
    let strictCaller: Bool
    let allowDevCaller: Bool
    let dropUser: String?
    let blockedDomains: [String]
    let proxyAllowedDomains: [String]
    let proxyDeniedDomains: [String]
    let upstreamDNS: [String]

    static let defaultBlockedDomains: [String] = [
        "instagram.com",
        "cdninstagram.com",
        "tiktok.com",
        "tiktokcdn.com",
        "tiktokv.com",
        "musical.ly",
        "x.com",
        "twitter.com",
        "twimg.com",
        "t.co",
        "youtube.com",
        "youtu.be",
        "googlevideo.com",
        "ytimg.com",
        "youtube-nocookie.com",
        "mask.icloud.com",
        "mask-h2.icloud.com",
        "use-application-dns.net"
    ]

    static let proxyAllowedExact: Set<String> = [
        "x.com",
        "twitter.com",
        "twimg.com",
        "t.co",
        "youtube.com",
        "youtu.be",
        "googlevideo.com",
        "ytimg.com",
        "ggpht.com",
        "accounts.google.com",
        "accounts.youtube.com",
        "myaccount.google.com",
        "consent.google.com",
        "consent.youtube.com",
        "www.google.com",
        "apis.google.com",
        "clients1.google.com",
        "play.google.com",
        "jnn-pa.googleapis.com",
        "youtubei.googleapis.com",
        "appleid.apple.com",
        "appleid.cdn-apple.com",
        "challenges.cloudflare.com",
        "api.typesafe.ai",
        "openrouter.ai",
        "generativelanguage.googleapis.com"
    ]

    static let proxyAllowedSuffixes: [String] = [
        ".x.com",
        ".twitter.com",
        ".twimg.com",
        ".youtube.com",
        ".googlevideo.com",
        ".ytimg.com",
        ".ggpht.com",
        ".googleusercontent.com",
        ".gstatic.com",
        ".googleapis.com",
        ".arkoselabs.com",
        ".funcaptcha.com",
        ".appleid.apple.com"
    ]

    func isDomainBlockedForSystemDNS(_ host: String) -> Bool {
        let h = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        if h.isEmpty { return false }
        for blocked in blockedDomains {
            if h == blocked || h.hasSuffix("." + blocked) {
                return true
            }
        }
        return false
    }

    func isHostAllowedForProxy(_ host: String) -> Bool {
        let h = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        if h.isEmpty { return false }
        // Reject raw IP addresses so callers cannot bypass domain allowlist
        if h.allSatisfy({ $0.isNumber || $0 == "." || $0 == ":" }) {
            return false
        }
        // Explicit denylist (global_dns_blocks from blocklist.yaml) always wins
        for denied in proxyDeniedDomains {
            if h == denied || h.hasSuffix("." + denied) {
                return false
            }
        }
        for allowed in proxyAllowedDomains {
            if h == allowed || h.hasSuffix("." + allowed) {
                return true
            }
        }
        if Self.proxyAllowedExact.contains(h) {
            return true
        }
        for suffix in Self.proxyAllowedSuffixes {
            if h.hasSuffix(suffix) {
                return true
            }
        }
        return false
    }

    static func parseCLI() -> DaemonConfig {
        var configPath: String?
        var proxyOnly = false
        var proxyPortOverride: UInt16?
        var dnsPortOverride: UInt16?
        var tokenOverride: String?
        var strictCallerOverride: Bool?
        var allowDevCallerOverride: Bool?
        var dropUserOverride: String?

        var i = 1
        let args = CommandLine.arguments
        while i < args.count {
            switch args[i] {
            case "--config":
                i += 1
                if i < args.count { configPath = args[i] }
            case "--proxy-only":
                proxyOnly = true
            case "--proxy-port":
                i += 1
                if i < args.count { proxyPortOverride = UInt16(args[i]) }
            case "--dns-port":
                i += 1
                if i < args.count { dnsPortOverride = UInt16(args[i]) }
            case "--token":
                i += 1
                if i < args.count { tokenOverride = args[i] }
            case "--token-file":
                i += 1
                if i < args.count,
                   let content = try? String(contentsOfFile: args[i], encoding: .utf8) {
                    tokenOverride = content.trimmingCharacters(in: .whitespacesAndNewlines)
                }
            case "--strict-caller":
                strictCallerOverride = true
            case "--no-strict-caller":
                strictCallerOverride = false
            case "--allow-dev-caller":
                allowDevCallerOverride = true
            case "--drop-user":
                i += 1
                if i < args.count { dropUserOverride = args[i] }
            default:
                break
            }
            i += 1
        }

        var fileCfg = DaemonConfigFile()
        if let path = configPath,
           let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
           let decoded = try? JSONDecoder().decode(DaemonConfigFile.self, from: data) {
            fileCfg = decoded
        }

        let token = tokenOverride ?? fileCfg.proxyToken ?? ProcessInfo.processInfo.environment["SIGNAL_PROXY_TOKEN"] ?? ""
        if token.isEmpty {
            fputs("[signal-daemon] FATAL: proxy token required (--token, --token-file, config.proxyToken, or SIGNAL_PROXY_TOKEN)\n", stderr)
            exit(2)
        }

        let blocked = (fileCfg.blockedDomains ?? defaultBlockedDomains)
            .map { $0.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ". ")) }
            .filter { !$0.isEmpty }
        let proxyAllowed = (fileCfg.proxyAllowedDomains ?? [])
            .map { $0.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ". ")) }
            .filter { !$0.isEmpty }
        let proxyDenied = (fileCfg.proxyDeniedDomains ?? ["instagram.com", "tiktok.com", "musical.ly"])
            .map { $0.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ". ")) }
            .filter { !$0.isEmpty }

        return DaemonConfig(
            proxyPort: proxyPortOverride ?? fileCfg.proxyPort ?? 41937,
            dnsPort: dnsPortOverride ?? fileCfg.dnsPort ?? 53,
            enableDNS: !proxyOnly,
            proxyToken: token,
            strictCaller: strictCallerOverride ?? fileCfg.strictCaller ?? true,
            allowDevCaller: allowDevCallerOverride ?? fileCfg.allowDevCaller ?? false,
            dropUser: dropUserOverride ?? fileCfg.dropUser,
            blockedDomains: blocked,
            proxyAllowedDomains: proxyAllowed,
            proxyDeniedDomains: proxyDenied,
            upstreamDNS: fileCfg.upstreamDNS ?? ["1.1.1.1", "8.8.8.8"]
        )
    }
}
