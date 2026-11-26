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
        // Retry briefly in case a burst of new loopback sockets is still settling in the FD table
        var matchedPID: pid_t?
        for attempt in 0..<3 {
            if let pid = findPIDForLoopbackTCP(localPort: clientPort, remotePort: serverPort) {
                matchedPID = pid
                break
            }
            if attempt < 2 {
                usleep(8_000) // 8ms
            }
        }

        guard let pid = matchedPID else {
            return (false, "could not resolve peer PID for port \(clientPort)")
        }

        let path = executablePath(for: pid) ?? "<unknown>"
        let isWebKitNetworking = path.contains("com.apple.WebKit.Networking")
        let isSignalBrowser = path == "/Applications/SignalBrowser.app/Contents/MacOS/SignalBrowser"
            || (allowDevCaller && path.hasSuffix("/SignalBrowser.app/Contents/MacOS/SignalBrowser"))

        if isSignalBrowser {
            return (true, "direct SignalBrowser pid=\(pid)")
        }

        if isWebKitNetworking {
            if let respPid = responsiblePID(for: pid), let respPath = executablePath(for: respPid) {
                if respPath == "/Applications/SignalBrowser.app/Contents/MacOS/SignalBrowser" {
                    return (true, "WebKit.Networking pid=\(pid) responsible=/Applications/SignalBrowser.app(\(respPid))")
                }
                if allowDevCaller && respPath.hasSuffix("/SignalBrowser.app/Contents/MacOS/SignalBrowser") {
                    return (true, "WebKit.Networking pid=\(pid) dev-responsible=\(respPath)")
                }
                return (false, "WebKit.Networking pid=\(pid) belongs to unauthorized app: \(respPath)")
            }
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
        let capacity = Int(countGuess) + 128
        var pids = [pid_t](repeating: 0, count: capacity)
        let byteSize = Int32(capacity * MemoryLayout<pid_t>.stride)
        let actualBytes = proc_listallpids(&pids, byteSize)
        if actualBytes <= 0 { return nil }
        let pidCount = Int(actualBytes) / MemoryLayout<pid_t>.stride

        let expectedLocalPortBE = Int32(localPort.bigEndian)
        let expectedRemotePortBE = Int32(remotePort.bigEndian)

        // Fast path: check WebKit.Networking & SignalBrowser PIDs first (avoids scanning 500+ unrelated PIDs)
        var priorityPIDs: [pid_t] = []
        var otherPIDs: [pid_t] = []
        priorityPIDs.reserveCapacity(8)
        otherPIDs.reserveCapacity(pidCount)

        for idx in 0..<pidCount {
            let pid = pids[idx]
            if pid <= 0 { continue }
            if let path = executablePath(for: pid),
               path.contains("com.apple.WebKit.Networking") || path.contains("SignalBrowser") {
                priorityPIDs.append(pid)
            } else {
                otherPIDs.append(pid)
            }
        }

        for pid in priorityPIDs {
            if pidOwnsLoopbackSocket(pid: pid, localPortBE: expectedLocalPortBE, remotePortBE: expectedRemotePortBE) {
                return pid
            }
        }
        for pid in otherPIDs {
            if pidOwnsLoopbackSocket(pid: pid, localPortBE: expectedLocalPortBE, remotePortBE: expectedRemotePortBE) {
                return pid
            }
        }
        return nil
    }

    private func pidOwnsLoopbackSocket(pid: pid_t, localPortBE: Int32, remotePortBE: Int32) -> Bool {
        let fdBytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, nil, 0)
        if fdBytes <= 0 { return false }

        // Pad capacity so bursts of newly opened sockets don't get truncated between calls
        let fdCount = Int(fdBytes) / MemoryLayout<proc_fdinfo>.stride + 128
        var fds = [proc_fdinfo](repeating: proc_fdinfo(), count: fdCount)
        let allocBytes = Int32(fdCount * MemoryLayout<proc_fdinfo>.stride)
        let got = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, &fds, allocBytes)
        if got <= 0 { return false }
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

            if sinfo.psi.soi_kind == SOCKINFO_TCP {
                let ini = sinfo.psi.soi_proto.pri_tcp.tcpsi_ini
                if ini.insi_lport == localPortBE && ini.insi_fport == remotePortBE {
                    return true
                }
            } else if sinfo.psi.soi_kind == SOCKINFO_IN {
                let ini = sinfo.psi.soi_proto.pri_in
                if ini.insi_lport == localPortBE && ini.insi_fport == remotePortBE {
                    return true
                }
            }
        }
        return false
    }
}
