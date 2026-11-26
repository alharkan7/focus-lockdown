import Darwin
import Foundation

func dropPrivilegesIfConfigured(_ username: String?) {
    guard let username, !username.isEmpty else { return }
    guard geteuid() == 0 else {
        fputs("[signal-daemon] Not running as root; skipping privilege drop to \(username)\n", stderr)
        return
    }
    guard let pw = getpwnam(username) else {
        fputs("[signal-daemon] FATAL: user '\(username)' not found\n", stderr)
        exit(3)
    }
    let gid = pw.pointee.pw_gid
    let uid = pw.pointee.pw_uid
    if setgid(gid) != 0 || setuid(uid) != 0 {
        fputs("[signal-daemon] FATAL: failed to drop privileges to \(username)\n", stderr)
        exit(4)
    }
    fputs("[signal-daemon] Dropped privileges to \(username) (uid=\(uid), gid=\(gid))\n", stderr)
}

signal(SIGPIPE, SIG_IGN)

let config = DaemonConfig.parseCLI()
let resolver = DoHResolver()
let proxy = ConnectProxyServer(config: config, resolver: resolver)
var dnsServer: DNSFilterServer?

do {
    if config.enableDNS {
        let dns = DNSFilterServer(config: config)
        try dns.bindSocket()
        dnsServer = dns
    }
    try proxy.bindSocket()
} catch {
    fputs("[signal-daemon] FATAL bind error: \(error)\n", stderr)
    exit(1)
}

// Drop root AFTER binding privileged port 53 so outbound sockets belong to _signalproxy (allowed by pf)
dropPrivilegesIfConfigured(config.dropUser)

dnsServer?.startLoop()
proxy.startAcceptLoop()

let dnsStatus = config.enableDNS ? "DNS 127.0.0.1:\(config.dnsPort) (\(config.blockedDomains.count) blocked)" : "DNS disabled (--proxy-only)"
fputs("[signal-daemon] Ready | Proxy 127.0.0.1:\(config.proxyPort) (strictCaller=\(config.strictCaller)) | \(dnsStatus)\n", stderr)

dispatchMain()
