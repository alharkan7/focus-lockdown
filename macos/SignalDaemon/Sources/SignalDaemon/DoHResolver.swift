import Foundation

/// Resolves allowlisted hostnames directly via HTTPS DoH to IP literals (1.1.1.1 / 8.8.8.8),
/// completely bypassing macOS /etc/hosts and local 127.0.0.1:53 DNS blocking.
final class DoHResolver: @unchecked Sendable {
    private struct CacheEntry {
        let ips: [String]
        let expiresAt: Date
    }

    private struct DoHResponse: Decodable {
        struct Answer: Decodable {
            let type: Int
            let TTL: Int?
            let data: String
        }
        let Answer: [Answer]?
    }

    private let lock = NSLock()
    private var cache: [String: CacheEntry] = [:]
    private let session: URLSession

    init() {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 6
        cfg.timeoutIntervalForResource = 8
        cfg.connectionProxyDictionary = [:] // Never recurse through any system proxy
        self.session = URLSession(configuration: cfg)
    }

    func resolveIPv4(host: String) -> [String] {
        let key = host.lowercased()
        lock.lock()
        if let hit = cache[key], hit.expiresAt > Date() {
            lock.unlock()
            return hit.ips
        }
        lock.unlock()

        let endpoints = [
            "https://1.1.1.1/dns-query?name=\(key)&type=A",
            "https://8.8.8.8/resolve?name=\(key)&type=A"
        ]

        for endpoint in endpoints {
            if let (ips, ttl) = queryDoH(urlString: endpoint), !ips.isEmpty {
                let boundedTTL = TimeInterval(max(15, min(ttl, 180)))
                lock.lock()
                cache[key] = CacheEntry(ips: ips, expiresAt: Date().addingTimeInterval(boundedTTL))
                lock.unlock()
                return ips
            }
        }
        return []
    }

    private func queryDoH(urlString: String) -> ([String], Int)? {
        guard let url = URL(string: urlString) else { return nil }
        var req = URLRequest(url: url)
        req.setValue("application/dns-json", forHTTPHeaderField: "Accept")
        req.httpMethod = "GET"

        let sem = DispatchSemaphore(value: 0)
        final class Box: @unchecked Sendable {
            var value: ([String], Int)?
        }
        let box = Box()

        let task = session.dataTask(with: req) { data, resp, _ in
            defer { sem.signal() }
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200, let data else { return }
            guard let decoded = try? JSONDecoder().decode(DoHResponse.self, from: data) else { return }
            let answers = decoded.Answer ?? []
            let aRecords = answers.filter { $0.type == 1 }.map { $0.data }
            let minTTL = answers.compactMap { $0.TTL }.min() ?? 60
            if !aRecords.isEmpty {
                box.value = (aRecords, minTTL)
            }
        }
        task.resume()
        _ = sem.wait(timeout: .now() + 7)
        return box.value
    }
}
