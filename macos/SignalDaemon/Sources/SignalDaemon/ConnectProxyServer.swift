import Darwin
import Foundation

/// Authenticated loopback HTTP CONNECT proxy (127.0.0.1:41937) for SignalBrowser.app.
/// Enforces: (1) Proxy-Authorization token, (2) libproc caller process verification, (3) strict host allowlist,
/// and (4) clean DoH resolution bypassing local DNS blocking.
final class ConnectProxyServer: @unchecked Sendable {
    private let config: DaemonConfig
    private let resolver: DoHResolver
    private let verifier: CallerVerifier
    private var listenFD: Int32 = -1
    private let expectedAuthHeader: String

    init(config: DaemonConfig, resolver: DoHResolver) {
        self.config = config
        self.resolver = resolver
        self.verifier = CallerVerifier(allowDevCaller: config.allowDevCaller)
        let raw = "signalbrowser:\(config.proxyToken)"
        self.expectedAuthHeader = "Basic " + Data(raw.utf8).base64EncodedString()
    }

    func bindSocket() throws {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw POSIXError(.init(rawValue: errno) ?? .EIO)
        }
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = config.proxyPort.bigEndian
        inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr)

        let rc = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard rc == 0 else {
            let err = errno
            Darwin.close(fd)
            throw POSIXError(.init(rawValue: err) ?? .EADDRINUSE)
        }
        guard Darwin.listen(fd, 128) == 0 else {
            let err = errno
            Darwin.close(fd)
            throw POSIXError(.init(rawValue: err) ?? .EIO)
        }
        self.listenFD = fd
    }

    func startAcceptLoop() {
        let fd = self.listenFD
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            while true {
                var clientAddr = sockaddr_in()
                var addrLen = socklen_t(MemoryLayout<sockaddr_in>.size)
                let clientFD = withUnsafeMutablePointer(to: &clientAddr) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                        Darwin.accept(fd, sa, &addrLen)
                    }
                }
                if clientFD < 0 {
                    if errno == EINTR { continue }
                    break
                }
                let clientPort = UInt16(bigEndian: clientAddr.sin_port)
                DispatchQueue.global(qos: .userInitiated).async {
                    self.handleClient(fd: clientFD, clientPort: clientPort)
                }
            }
        }
    }

    func stop() {
        if listenFD >= 0 {
            Darwin.close(listenFD)
            listenFD = -1
        }
    }

    private func handleClient(fd: Int32, clientPort: UInt16) {
        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

        // Set short read timeout while reading CONNECT header
        var tv = timeval(tv_sec: 10, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        guard let headerBlock = readHTTPHeader(fd: fd) else {
            Darwin.close(fd)
            return
        }

        let lines = headerBlock.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else {
            sendError(fd: fd, status: "400 Bad Request", body: "Malformed request")
            Darwin.close(fd)
            return
        }

        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2, parts[0] == "CONNECT" else {
            sendError(fd: fd, status: "405 Method Not Allowed", body: "Only CONNECT supported")
            Darwin.close(fd)
            return
        }

        // Gate 1: Verify Proxy-Authorization token
        var authHeader: String?
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                if name == "proxy-authorization" {
                    authHeader = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                    break
                }
            }
        }
        guard authHeader == expectedAuthHeader else {
            sendProxyAuthRequired(fd: fd)
            Darwin.close(fd)
            return
        }

        // Gate 2: Verify calling process on loopback
        if config.strictCaller {
            let check = verifier.verifyLoopbackClient(clientPort: clientPort, serverPort: config.proxyPort)
            if !check.allowed {
                fputs("[signal-daemon] REJECTED caller port=\(clientPort): \(check.reason)\n", stderr)
                sendError(fd: fd, status: "403 Forbidden", body: "Unauthorized client process")
                Darwin.close(fd)
                return
            }
        }

        // Parse host:port
        let authority = String(parts[1])
        guard let lastColon = authority.lastIndex(of: ":") else {
            sendError(fd: fd, status: "400 Bad Request", body: "Missing port")
            Darwin.close(fd)
            return
        }
        let host = String(authority[..<lastColon]).trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let port = UInt16(authority[authority.index(after: lastColon)...]) ?? 443

        guard port == 443 || port == 80 else {
            sendError(fd: fd, status: "403 Forbidden", body: "Port not allowed")
            Darwin.close(fd)
            return
        }

        // Gate 3: Strict host allowlist
        guard config.isHostAllowedForProxy(host) else {
            fputs("[signal-daemon] BLOCKED proxy host: \(host)\n", stderr)
            sendError(fd: fd, status: "403 Forbidden", body: "Host blocked by SignalBrowser allowlist")
            Darwin.close(fd)
            return
        }

        // Gate 4: Resolve upstream cleanly via DoH (bypassing local 127.0.0.1:53 block)
        let ips = resolver.resolveIPv4(host: host)
        guard !ips.isEmpty else {
            sendError(fd: fd, status: "502 Bad Gateway", body: "Upstream DoH resolution failed")
            Darwin.close(fd)
            return
        }

        guard let upstreamFD = connectUpstream(ips: ips, port: port) else {
            sendError(fd: fd, status: "502 Bad Gateway", body: "Upstream connect failed")
            Darwin.close(fd)
            return
        }

        // Clear header timeout for long-lived TLS tunnel
        var zeroTV = timeval(tv_sec: 0, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &zeroTV, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(upstreamFD, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

        let ok = "HTTP/1.1 200 Connection Established\r\n\r\n"
        _ = writeAll(fd: fd, data: Data(ok.utf8))

        // Bidirectional pipe
        let group = DispatchGroup()
        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            self.pump(from: fd, to: upstreamFD)
            Darwin.shutdown(upstreamFD, SHUT_WR)
            group.leave()
        }
        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            self.pump(from: upstreamFD, to: fd)
            Darwin.shutdown(fd, SHUT_WR)
            group.leave()
        }
        group.wait()
        Darwin.close(upstreamFD)
        Darwin.close(fd)
    }

    private func connectUpstream(ips: [String], port: UInt16) -> Int32? {
        for ip in ips {
            let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
            if fd < 0 { continue }
            var tv = timeval(tv_sec: 8, tv_usec: 0)
            setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = port.bigEndian
            if inet_pton(AF_INET, ip, &addr.sin_addr) != 1 {
                Darwin.close(fd)
                continue
            }

            let rc = withUnsafePointer(to: &addr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    Darwin.connect(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
            if rc == 0 {
                var zeroTV = timeval(tv_sec: 0, tv_usec: 0)
                setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &zeroTV, socklen_t(MemoryLayout<timeval>.size))
                return fd
            }
            Darwin.close(fd)
        }
        return nil
    }

    private func readHTTPHeader(fd: Int32) -> String? {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        let delimiter = Data("\r\n\r\n".utf8)
        while buffer.count < 16384 {
            let n = Darwin.read(fd, &chunk, chunk.count)
            if n <= 0 { return nil }
            buffer.append(chunk, count: n)
            if let range = buffer.range(of: delimiter) {
                return String(data: buffer[..<range.lowerBound], encoding: .utf8)
            }
        }
        return nil
    }

    private func pump(from src: Int32, to dst: Int32) {
        var buf = [UInt8](repeating: 0, count: 32768)
        while true {
            let n = Darwin.read(src, &buf, buf.count)
            if n <= 0 { break }
            var offset = 0
            while offset < n {
                let written = buf.withUnsafeBytes { raw in
                    Darwin.write(dst, raw.baseAddress!.advanced(by: offset), n - offset)
                }
                if written <= 0 { return }
                offset += written
            }
        }
    }

    private func writeAll(fd: Int32, data: Data) -> Bool {
        data.withUnsafeBytes { raw in
            var offset = 0
            while offset < data.count {
                let n = Darwin.write(fd, raw.baseAddress!.advanced(by: offset), data.count - offset)
                if n <= 0 { return false }
                offset += n
            }
            return true
        }
    }

    private func sendProxyAuthRequired(fd: Int32) {
        let resp = "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"SignalProxy\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        _ = writeAll(fd: fd, data: Data(resp.utf8))
    }

    private func sendError(fd: Int32, status: String, body: String) {
        let bodyData = Data(body.utf8)
        let resp = "HTTP/1.1 \(status)\r\nContent-Type: text/plain\r\nContent-Length: \(bodyData.count)\r\nConnection: close\r\n\r\n\(body)"
        _ = writeAll(fd: fd, data: Data(resp.utf8))
    }
}
