import Darwin
import Foundation

/// Local UDP + TCP DNS filter bound to 127.0.0.1:53.
/// Returns instant NXDOMAIN for blocked exact & wildcard domains; forwards everything else upstream.
final class DNSFilterServer: @unchecked Sendable {
    private let config: DaemonConfig
    private var udpFD: Int32 = -1
    private var tcpFD: Int32 = -1

    init(config: DaemonConfig) {
        self.config = config
    }

    func bindSocket() throws {
        // 1. Bind UDP socket
        let ufd = Darwin.socket(AF_INET, SOCK_DGRAM, 0)
        guard ufd >= 0 else {
            throw POSIXError(.init(rawValue: errno) ?? .EIO)
        }
        var one: Int32 = 1
        setsockopt(ufd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = config.dnsPort.bigEndian
        inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr)

        let urc = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.bind(ufd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard urc == 0 else {
            let err = errno
            Darwin.close(ufd)
            throw POSIXError(.init(rawValue: err) ?? .EACCES)
        }

        // 2. Bind TCP socket (for truncated DNS retries)
        let tfd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard tfd >= 0 else {
            Darwin.close(ufd)
            throw POSIXError(.init(rawValue: errno) ?? .EIO)
        }
        setsockopt(tfd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
        let trc = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.bind(tfd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard trc == 0, Darwin.listen(tfd, 64) == 0 else {
            let err = errno
            Darwin.close(ufd)
            Darwin.close(tfd)
            throw POSIXError(.init(rawValue: err) ?? .EACCES)
        }

        self.udpFD = ufd
        self.tcpFD = tfd
    }

    func startLoop() {
        let ufd = self.udpFD
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            var buf = [UInt8](repeating: 0, count: 4096)
            while true {
                var clientAddr = sockaddr_in()
                var addrLen = socklen_t(MemoryLayout<sockaddr_in>.size)
                let n = withUnsafeMutablePointer(to: &clientAddr) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                        Darwin.recvfrom(ufd, &buf, buf.count, 0, sa, &addrLen)
                    }
                }
                if n <= 0 {
                    if errno == EINTR { continue }
                    break
                }
                let query = Data(buf[0..<n])
                let addrCopy = clientAddr
                DispatchQueue.global(qos: .userInitiated).async {
                    self.handleUDPQuery(query: query, clientAddr: addrCopy, replyFD: ufd)
                }
            }
        }

        let tfd = self.tcpFD
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            while true {
                let clientFD = Darwin.accept(tfd, nil, nil)
                if clientFD < 0 {
                    if errno == EINTR { continue }
                    break
                }
                DispatchQueue.global(qos: .userInitiated).async {
                    self.handleTCPClient(fd: clientFD)
                }
            }
        }
    }

    func stop() {
        if udpFD >= 0 {
            Darwin.close(udpFD)
            udpFD = -1
        }
        if tcpFD >= 0 {
            Darwin.close(tcpFD)
            tcpFD = -1
        }
    }

    private func handleUDPQuery(query: Data, clientAddr: sockaddr_in, replyFD: Int32) {
        guard let (qname, questionEnd) = parseDNSQuestion(query) else { return }

        if config.isDomainBlockedForSystemDNS(qname) {
            let reply = buildNXDomainReply(query: query, questionEnd: questionEnd)
            sendUDPReply(reply, to: clientAddr, fd: replyFD)
            return
        }

        for upstream in config.upstreamDNS {
            if let upstreamReply = forwardUDP(query: query, upstreamIP: upstream) {
                sendUDPReply(upstreamReply, to: clientAddr, fd: replyFD)
                return
            }
        }
    }

    private func handleTCPClient(fd: Int32) {
        defer { Darwin.close(fd) }
        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
        var tv = timeval(tv_sec: 4, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        guard let lenData = readExact(fd: fd, count: 2) else { return }
        let msgLen = (Int(lenData[0]) << 8) | Int(lenData[1])
        guard msgLen >= 17, msgLen <= 4096, let query = readExact(fd: fd, count: msgLen) else { return }
        guard let (qname, questionEnd) = parseDNSQuestion(query) else { return }

        let reply: Data?
        if config.isDomainBlockedForSystemDNS(qname) {
            reply = buildNXDomainReply(query: query, questionEnd: questionEnd)
        } else {
            reply = config.upstreamDNS.lazy.compactMap { self.forwardTCP(query: query, upstreamIP: $0) }.first
        }

        if let reply {
            var framed = Data(capacity: 2 + reply.count)
            framed.append(UInt8((reply.count >> 8) & 0xFF))
            framed.append(UInt8(reply.count & 0xFF))
            framed.append(reply)
            _ = writeAll(fd: fd, data: framed)
        }
    }

    private func parseDNSQuestion(_ packet: Data) -> (String, Int)? {
        guard packet.count >= 17 else { return nil }
        var idx = 12
        var labels: [String] = []
        while idx < packet.count {
            let len = Int(packet[idx])
            idx += 1
            if len == 0 {
                let end = idx + 4
                guard end <= packet.count else { return nil }
                return (labels.joined(separator: "."), end)
            }
            if (len & 0xC0) != 0 { return nil }
            guard idx + len <= packet.count else { return nil }
            let slice = packet[idx..<(idx + len)]
            guard let label = String(data: slice, encoding: .ascii) else { return nil }
            labels.append(label.lowercased())
            idx += len
        }
        return nil
    }

    private func buildNXDomainReply(query: Data, questionEnd: Int) -> Data {
        var out = Data(capacity: questionEnd)
        out.append(query[0])
        out.append(query[1])
        let rd = query[2] & 0x01
        out.append(0x80 | rd)
        out.append(0x83)
        out.append(contentsOf: [0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
        out.append(query[12..<questionEnd])
        return out
    }

    private func forwardUDP(query: Data, upstreamIP: String) -> Data? {
        let sock = Darwin.socket(AF_INET, SOCK_DGRAM, 0)
        guard sock >= 0 else { return nil }
        defer { Darwin.close(sock) }

        var tv = timeval(tv_sec: 3, tv_usec: 0)
        setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(53).bigEndian
        guard inet_pton(AF_INET, upstreamIP, &addr.sin_addr) == 1 else { return nil }

        let sent = query.withUnsafeBytes { raw in
            withUnsafePointer(to: &addr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    Darwin.sendto(sock, raw.baseAddress, query.count, 0, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
        }
        guard sent == query.count else { return nil }

        var respBuf = [UInt8](repeating: 0, count: 4096)
        let n = Darwin.recv(sock, &respBuf, respBuf.count, 0)
        guard n > 12 else { return nil }
        return Data(respBuf[0..<n])
    }

    private func forwardTCP(query: Data, upstreamIP: String) -> Data? {
        let sock = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard sock >= 0 else { return nil }
        defer { Darwin.close(sock) }

        var tv = timeval(tv_sec: 4, tv_usec: 0)
        setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(53).bigEndian
        guard inet_pton(AF_INET, upstreamIP, &addr.sin_addr) == 1 else { return nil }

        let rc = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.connect(sock, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard rc == 0 else { return nil }

        var framed = Data(capacity: 2 + query.count)
        framed.append(UInt8((query.count >> 8) & 0xFF))
        framed.append(UInt8(query.count & 0xFF))
        framed.append(query)
        guard writeAll(fd: sock, data: framed) else { return nil }

        guard let lenBytes = readExact(fd: sock, count: 2) else { return nil }
        let respLen = (Int(lenBytes[0]) << 8) | Int(lenBytes[1])
        guard respLen > 12, respLen <= 65535 else { return nil }
        return readExact(fd: sock, count: respLen)
    }

    private func readExact(fd: Int32, count: Int) -> Data? {
        var out = Data(count: count)
        var offset = 0
        while offset < count {
            let n = out.withUnsafeMutableBytes { raw in
                Darwin.read(fd, raw.baseAddress!.advanced(by: offset), count - offset)
            }
            if n <= 0 { return nil }
            offset += n
        }
        return out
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

    private func sendUDPReply(_ data: Data, to addr: sockaddr_in, fd: Int32) {
        var mutableAddr = addr
        data.withUnsafeBytes { raw in
            withUnsafePointer(to: &mutableAddr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    _ = Darwin.sendto(fd, raw.baseAddress, data.count, 0, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
        }
    }
}
