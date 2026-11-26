import Darwin
import Foundation

/// Inspects macOS loopback TCP sockets via libproc to verify that incoming proxy connections
/// originate from WebKit's networking process belonging to SignalBrowser.app (not curl/Chrome/Safari).
final class CallerVerifier: Sendable {
    let allowDevCaller: Bool

    private typealias ResponsibilityFn = @convention(c) (pid_t) -> pid_t

    init(allowDevCaller: Bool) {
        self.allowDevCaller = allowDevCaller
    }

    func verifyLoopbackClient(clientPort: UInt16, serverPort: UInt16) -> (allowed: Bool, reason: String) {
        guard let pid = findPIDForLoopbackTCP(localPort: clientPort, remotePort: serverPort) else {
            return (false, "could not resolve peer PID for port \(clientPort)")
        }

        let path = executablePath(for: pid) ?? "<unknown>"
        let isWebKitNetworking = path.contains("com.apple.WebKit.Networking")
        let isSignalBrowser = path.hasSuffix("/SignalBrowser.app/Contents/MacOS/SignalBrowser")
            || (allowDevCaller && path.hasSuffix("/SignalBrowserMac"))

        if isSignalBrowser {
            return (true, "direct SignalBrowser pid=\(pid)")
        }

        if isWebKitNetworking {
            // Check responsible application via macOS responsibility API
            if let respPid = responsiblePID(for: pid), let respPath = executablePath(for: respPid) {
                if respPath == "/Applications/SignalBrowser.app/Contents/MacOS/SignalBrowser" {
                    return (true, "WebKit.Networking pid=\(pid) responsible=/Applications/SignalBrowser.app(\(respPid))")
                }
                if allowDevCaller && respPath.hasSuffix("/SignalBrowser.app/Contents/MacOS/SignalBrowser") {
                    return (true, "WebKit.Networking pid=\(pid) dev-responsible=\(respPath)")
                }
                return (false, "WebKit.Networking pid=\(pid) belongs to unauthorized app: \(respPath)")
            }
            // Fallback: WebKit.Networking paired with Proxy-Authorization secret
            return (true, "WebKit.Networking pid=\(pid) (responsibility unavailable, token verified)")
        }

        return (false, "unauthorized caller pid=\(pid) path=\(path)")
    }

    private func responsiblePID(for pid: pid_t) -> pid_t? {
        guard let sym = dlsym(dlopen(nil, RTLD_NOW), "responsibility_get_pid_responsible_for_pid") else {
            return nil
        }
        let fn = unsafeBitCast(sym, to: ResponsibilityFn.self)
        let rpid = fn(pid)
        return rpid > 0 ? rpid : nil
    }

    private func executablePath(for pid: pid_t) -> String? {
        var buf = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        let len = proc_pidpath(pid, &buf, UInt32(buf.count))
        if len <= 0 { return nil }
        return buf.withUnsafeBufferPointer { ptr -> String? in
            guard let base = ptr.baseAddress else { return nil }
            return String(cString: base)
        }
    }

    private func findPIDForLoopbackTCP(localPort: UInt16, remotePort: UInt16) -> pid_t? {
        let countGuess = proc_listallpids(nil, 0)
        if countGuess <= 0 { return nil }
        let capacity = Int(countGuess) + 64
        var pids = [pid_t](repeating: 0, count: capacity)
        let byteSize = Int32(capacity * MemoryLayout<pid_t>.stride)
        let actualBytes = proc_listallpids(&pids, byteSize)
        if actualBytes <= 0 { return nil }
        let pidCount = Int(actualBytes) / MemoryLayout<pid_t>.stride

        let expectedLocalPortBE = Int32(localPort.bigEndian)
        let expectedRemotePortBE = Int32(remotePort.bigEndian)

        for idx in 0..<pidCount {
            let pid = pids[idx]
            if pid <= 0 { continue }

            let fdBytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, nil, 0)
            if fdBytes <= 0 { continue }

            let fdCount = Int(fdBytes) / MemoryLayout<proc_fdinfo>.stride
            var fds = [proc_fdinfo](repeating: proc_fdinfo(), count: fdCount)
            let got = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, &fds, fdBytes)
            if got <= 0 { continue }
            let actualFds = Int(got) / MemoryLayout<proc_fdinfo>.stride

            for fIdx in 0..<actualFds {
                if fds[fIdx].proc_fdtype != PROX_FDTYPE_SOCKET { continue }
                var sinfo = socket_fdinfo()
                let sGot = proc_pidfdinfo(
                    pid,
                    fds[fIdx].proc_fd,
                    PROC_PIDFDSOCKETINFO,
                    &sinfo,
                    Int32(MemoryLayout<socket_fdinfo>.stride)
                )
                if sGot != Int32(MemoryLayout<socket_fdinfo>.stride) { continue }
                if sinfo.psi.soi_kind != SOCKINFO_TCP { continue }

                let ini = sinfo.psi.soi_proto.pri_tcp.tcpsi_ini
                if ini.insi_lport == expectedLocalPortBE && ini.insi_fport == expectedRemotePortBE {
                    return pid
                }
            }
        }
        return nil
    }
}
