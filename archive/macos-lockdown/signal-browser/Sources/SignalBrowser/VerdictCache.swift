import Foundation
import SQLite3

struct CachedVerdict: Sendable {
    let itemId: String
    let platform: String
    let allow: Bool
    let topic: String
    let relevanceProb: Double
}

final class VerdictCache: @unchecked Sendable {
    private var db: OpaquePointer?
    private let lock = NSLock()
    private let transientDestructor = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = appSupport.appendingPathComponent("SignalBrowser", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let dbURL = dir.appendingPathComponent("signal_verdicts.db")

        if sqlite3_open(dbURL.path, &db) == SQLITE_OK {
            execSQL("""
                CREATE TABLE IF NOT EXISTS verdict_cache (
                    item_id TEXT PRIMARY KEY,
                    platform TEXT NOT NULL,
                    allow INTEGER NOT NULL,
                    topic TEXT,
                    relevance_prob REAL,
                    created_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_verdict_created_at ON verdict_cache(created_at);
                PRAGMA journal_mode=WAL;
            """)
            pruneOlderThanDays(30)
        }
    }

    deinit {
        if let db {
            sqlite3_close(db)
        }
    }

    func getBatch(ids: [String]) -> [String: CachedVerdict] {
        guard !ids.isEmpty else { return [:] }
        lock.lock()
        defer { lock.unlock() }
        guard let db else { return [:] }

        let placeholders = Array(repeating: "?", count: ids.count).joined(separator: ",")
        let sql = "SELECT item_id, platform, allow, topic, relevance_prob FROM verdict_cache WHERE item_id IN (\(placeholders))"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return [:] }
        defer { sqlite3_finalize(stmt) }

        for (index, id) in ids.enumerated() {
            sqlite3_bind_text(stmt, Int32(index + 1), id, -1, transientDestructor)
        }

        var results: [String: CachedVerdict] = [:]
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let idC = sqlite3_column_text(stmt, 0),
                  let platC = sqlite3_column_text(stmt, 1) else { continue }
            let id = String(cString: idC)
            let platform = String(cString: platC)
            let allow = sqlite3_column_int(stmt, 2) == 1
            let topic = sqlite3_column_text(stmt, 3).map { String(cString: $0) } ?? "Other"
            let rel = sqlite3_column_double(stmt, 4)
            results[id] = CachedVerdict(itemId: id, platform: platform, allow: allow, topic: topic, relevanceProb: rel)
        }
        return results
    }

    func put(_ verdict: CachedVerdict) {
        lock.lock()
        defer { lock.unlock() }
        guard let db else { return }

        let sql = """
            INSERT OR REPLACE INTO verdict_cache
            (item_id, platform, allow, topic, relevance_prob, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return }
        defer { sqlite3_finalize(stmt) }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        sqlite3_bind_text(stmt, 1, verdict.itemId, -1, transientDestructor)
        sqlite3_bind_text(stmt, 2, verdict.platform, -1, transientDestructor)
        sqlite3_bind_int(stmt, 3, verdict.allow ? 1 : 0)
        sqlite3_bind_text(stmt, 4, verdict.topic, -1, transientDestructor)
        sqlite3_bind_double(stmt, 5, verdict.relevanceProb)
        sqlite3_bind_int64(stmt, 6, nowMs)
        _ = sqlite3_step(stmt)
    }

    func pruneOlderThanDays(_ days: Int) {
        lock.lock()
        defer { lock.unlock() }
        guard let db else { return }
        let cutoff = Int64(Date().timeIntervalSince1970 * 1000.0) - Int64(days) * 86_400_000
        let sql = "DELETE FROM verdict_cache WHERE created_at < ?"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_int64(stmt, 1, cutoff)
        _ = sqlite3_step(stmt)
    }

    func clearAll() {
        lock.lock()
        defer { lock.unlock() }
        execSQL("DELETE FROM verdict_cache;")
    }

    func syncConfigHash(_ hash: String) {
        let key = "signalbrowser.criteriaConfigHash"
        let previous = UserDefaults.standard.string(forKey: key)
        if previous != hash {
            clearAll()
            UserDefaults.standard.set(hash, forKey: key)
        }
    }

    private func execSQL(_ sql: String) {
        guard let db else { return }
        sqlite3_exec(db, sql, nil, nil, nil)
    }
}
