import CommonCrypto
import CryptoKit
import Foundation
import Security
import SQLite3
import WebKit

struct ChromeProfileCandidate: Sendable {
    let dirName: String
    let displayName: String
    let cookiesURL: URL
    let hasXAuth: Bool
    let hasYTAuth: Bool
    let matchingCount: Int
}

enum ChromeImportError: Error, LocalizedError {
    case noChromeDirectory
    case noMatchingProfiles
    case keychainDenied(OSStatus)
    case keyDerivationFailed
    case sqliteOpenFailed

    var errorDescription: String? {
        switch self {
        case .noChromeDirectory:
            return "Google Chrome data folder was not found."
        case .noMatchingProfiles:
            return "No Chrome profile with X or YouTube cookies was found."
        case let .keychainDenied(status):
            return "macOS Keychain access to 'Chrome Safe Storage' was denied or unavailable (OSStatus \(status))."
        case .keyDerivationFailed:
            return "Failed to derive Chrome cookie decryption key."
        case .sqliteOpenFailed:
            return "Could not open Chrome's Cookies SQLite database."
        }
    }
}

enum ChromeCookieImporter {
    private static let allowedDomainSuffixes = [
        "x.com",
        "twitter.com",
        "youtube.com",
        "google.com"
    ]

    private static var chromeRootURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Google/Chrome", isDirectory: true)
    }

    static func discoverProfiles() throws -> [ChromeProfileCandidate] {
        let fm = FileManager.default
        guard fm.fileExists(atPath: chromeRootURL.path) else {
            throw ChromeImportError.noChromeDirectory
        }

        let displayNames = loadProfileDisplayNames()
        let contents = (try? fm.contentsOfDirectory(at: chromeRootURL, includingPropertiesForKeys: [.isDirectoryKey])) ?? []
        var candidates: [ChromeProfileCandidate] = []

        for dir in contents {
            let name = dir.lastPathComponent
            guard name == "Default" || name.hasPrefix("Profile ") else { continue }
            let cookiesURL = dir.appendingPathComponent("Cookies")
            guard fm.fileExists(atPath: cookiesURL.path) else { continue }

            let summary = inspectProfileCookies(cookiesURL: cookiesURL)
            if summary.count > 0 {
                candidates.append(ChromeProfileCandidate(
                    dirName: name,
                    displayName: displayNames[name] ?? name,
                    cookiesURL: cookiesURL,
                    hasXAuth: summary.hasX,
                    hasYTAuth: summary.hasYT,
                    matchingCount: summary.count
                ))
            }
        }

        // Rank profiles with both X and YouTube auth first, then highest cookie count
        candidates.sort { a, b in
            let scoreA = (a.hasXAuth ? 2 : 0) + (a.hasYTAuth ? 2 : 0)
            let scoreB = (b.hasXAuth ? 2 : 0) + (b.hasYTAuth ? 2 : 0)
            if scoreA != scoreB { return scoreA > scoreB }
            return a.matchingCount > b.matchingCount
        }

        guard !candidates.isEmpty else {
            throw ChromeImportError.noMatchingProfiles
        }
        return candidates
    }

    static func extractCookies(from profile: ChromeProfileCandidate) throws -> [HTTPCookie] {
        let masterPassword = try readChromeSafeStoragePassword()
        let aesKey = try deriveChromeAESKey(password: masterPassword)

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sb-chrome-import-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let tempDB = copySQLiteWithSidecars(src: profile.cookiesURL, into: tempDir)
        var db: OpaquePointer?
        guard sqlite3_open_v2(tempDB.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let db else {
            throw ChromeImportError.sqliteOpenFailed
        }
        defer { sqlite3_close(db) }

        let dbMetaVersion = readMetaVersion(db: db)

        let sql = """
            SELECT host_key, name, path, value, encrypted_value, expires_utc, is_secure, is_httponly, samesite
            FROM cookies
            WHERE host_key LIKE '%x.com'
               OR host_key LIKE '%twitter.com'
               OR host_key LIKE '%youtube.com'
               OR host_key LIKE '%google.com'
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
            throw ChromeImportError.sqliteOpenFailed
        }
        defer { sqlite3_finalize(stmt) }

        var cookies: [HTTPCookie] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let hostC = sqlite3_column_text(stmt, 0),
                  let nameC = sqlite3_column_text(stmt, 1),
                  let pathC = sqlite3_column_text(stmt, 2) else { continue }

            let hostKey = String(cString: hostC)
            guard isAllowedCookieHost(hostKey) else { continue }

            let name = String(cString: nameC)
            let path = String(cString: pathC)
            let plainVal = sqlite3_column_text(stmt, 3).map { String(cString: $0) } ?? ""
            let encLen = Int(sqlite3_column_bytes(stmt, 4))
            let encPtr = sqlite3_column_blob(stmt, 4)
            let expiresUTC = sqlite3_column_int64(stmt, 5)
            let isSecure = sqlite3_column_int(stmt, 6) != 0
            let isHttpOnly = sqlite3_column_int(stmt, 7) != 0
            let sameSiteInt = sqlite3_column_int(stmt, 8)

            let value: String
            if !plainVal.isEmpty {
                value = plainVal
            } else if encLen > 0, let encPtr {
                let blob = Data(bytes: encPtr, count: encLen)
                guard let decrypted = decryptV10Cookie(blob: blob, key: aesKey, hostKey: hostKey, metaVersion: dbMetaVersion) else {
                    continue
                }
                value = decrypted
            } else {
                continue
            }

            guard !value.isEmpty else { continue }

            var props: [HTTPCookiePropertyKey: Any] = [
                .domain: hostKey,
                .path: path.isEmpty ? "/" : path,
                .name: name,
                .value: value,
                .version: 0
            ]

            if isSecure {
                props[.secure] = "TRUE"
            }
            if isHttpOnly {
                props[HTTPCookiePropertyKey("HttpOnly")] = "TRUE"
            }
            if expiresUTC > 0 {
                // Chrome uses microseconds since 1601-01-01 UTC
                let unixSec = Double(expiresUTC) / 1_000_000.0 - 11_644_473_600.0
                if unixSec > Date().timeIntervalSince1970 {
                    props[.expires] = Date(timeIntervalSince1970: unixSec)
                } else {
                    continue // Skip already expired cookies
                }
            }
            switch sameSiteInt {
            case 1:
                props[.sameSitePolicy] = HTTPCookieStringPolicy.sameSiteLax
            case 2:
                props[.sameSitePolicy] = HTTPCookieStringPolicy.sameSiteStrict
            default:
                break
            }

            if let cookie = HTTPCookie(properties: props) {
                cookies.append(cookie)
            }
        }
        return cookies
    }

    @MainActor
    static func installIntoWebKit(cookies: [HTTPCookie], dataStore: WKWebsiteDataStore) async -> Int {
        let store = dataStore.httpCookieStore
        for cookie in cookies {
            await store.setCookie(cookie)
        }
        return cookies.count
    }

    // MARK: - Helpers

    private static func isAllowedCookieHost(_ hostKey: String) -> Bool {
        let h = hostKey.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        for suffix in allowedDomainSuffixes {
            if h == suffix || h.hasSuffix("." + suffix) {
                return true
            }
        }
        return false
    }

    private static func loadProfileDisplayNames() -> [String: String] {
        let localState = chromeRootURL.appendingPathComponent("Local State")
        guard let data = try? Data(contentsOf: localState),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let profile = root["profile"] as? [String: Any],
              let infoCache = profile["info_cache"] as? [String: [String: Any]] else {
            return [:]
        }
        var out: [String: String] = [:]
        for (dir, meta) in infoCache {
            let name = (meta["name"] as? String) ?? dir
            let userName = (meta["user_name"] as? String) ?? ""
            out[dir] = userName.isEmpty ? name : "\(name) (\(userName))"
        }
        return out
    }

    private static func inspectProfileCookies(cookiesURL: URL) -> (hasX: Bool, hasYT: Bool, count: Int) {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sb-inspect-\(UUID().uuidString)", isDirectory: true)
        guard (try? FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)) != nil else {
            return (false, false, 0)
        }
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let tempDB = copySQLiteWithSidecars(src: cookiesURL, into: tempDir)
        var db: OpaquePointer?
        guard sqlite3_open_v2(tempDB.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let db else {
            return (false, false, 0)
        }
        defer { sqlite3_close(db) }

        let sql = """
            SELECT host_key, name FROM cookies
            WHERE host_key LIKE '%x.com' OR host_key LIKE '%twitter.com'
               OR host_key LIKE '%youtube.com' OR host_key LIKE '%google.com'
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return (false, false, 0) }
        defer { sqlite3_finalize(stmt) }

        var hasX = false
        var hasYT = false
        var count = 0
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let hostC = sqlite3_column_text(stmt, 0),
                  let nameC = sqlite3_column_text(stmt, 1) else { continue }
            let host = String(cString: hostC).lowercased()
            let name = String(cString: nameC)
            guard isAllowedCookieHost(host) else { continue }
            count += 1
            if (host.hasSuffix("x.com") || host.hasSuffix("twitter.com")) && name == "auth_token" {
                hasX = true
            }
            if (host.hasSuffix("youtube.com") || host.hasSuffix("google.com"))
                && (name == "SID" || name == "__Secure-3PSID" || name == "LOGIN_INFO") {
                hasYT = true
            }
        }
        return (hasX, hasYT, count)
    }

    private static func copySQLiteWithSidecars(src: URL, into dir: URL) -> URL {
        let fm = FileManager.default
        let dst = dir.appendingPathComponent("Cookies")
        try? fm.copyItem(at: src, to: dst)
        for suffix in ["-wal", "-shm"] {
            let sideSrc = URL(fileURLWithPath: src.path + suffix)
            if fm.fileExists(atPath: sideSrc.path) {
                try? fm.copyItem(at: sideSrc, to: URL(fileURLWithPath: dst.path + suffix))
            }
        }
        return dst
    }

    private static func readMetaVersion(db: OpaquePointer) -> Int {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT value FROM meta WHERE key = 'version'", -1, &stmt, nil) == SQLITE_OK else {
            return 0
        }
        defer { sqlite3_finalize(stmt) }
        if sqlite3_step(stmt) == SQLITE_ROW, let valC = sqlite3_column_text(stmt, 0) {
            return Int(String(cString: valC)) ?? 0
        }
        return 0
    }

    private static func readChromeSafeStoragePassword() throws -> String {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "Chrome Safe Storage",
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data,
              let pwd = String(data: data, encoding: .utf8) else {
            throw ChromeImportError.keychainDenied(status)
        }
        return pwd
    }

    private static func deriveChromeAESKey(password: String) throws -> Data {
        let salt = Array("saltysalt".utf8)
        let pwdCChars = Array(password.utf8).map { Int8(bitPattern: $0) }
        var derived = [UInt8](repeating: 0, count: 16)
        let status = CCKeyDerivationPBKDF(
            CCPBKDFAlgorithm(kCCPBKDF2),
            pwdCChars, pwdCChars.count,
            salt, salt.count,
            CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA1),
            1003,
            &derived, derived.count
        )
        guard status == kCCSuccess else {
            throw ChromeImportError.keyDerivationFailed
        }
        return Data(derived)
    }

    private static func decryptV10Cookie(blob: Data, key: Data, hostKey: String, metaVersion: Int) -> String? {
        guard blob.count > 3 else { return nil }
        let prefix = String(data: blob.prefix(3), encoding: .ascii)
        guard prefix == "v10" else { return nil }

        let ciphertext = blob.dropFirst(3)
        let iv = Data(repeating: 0x20, count: 16) // 16 ASCII spaces
        var outBuf = [UInt8](repeating: 0, count: ciphertext.count + kCCBlockSizeAES128)
        var outLen = 0

        let status = key.withUnsafeBytes { keyPtr in
            iv.withUnsafeBytes { ivPtr in
                ciphertext.withUnsafeBytes { ctPtr in
                    CCCrypt(
                        CCOperation(kCCDecrypt),
                        CCAlgorithm(kCCAlgorithmAES128),
                        CCOptions(kCCOptionPKCS7Padding),
                        keyPtr.baseAddress, key.count,
                        ivPtr.baseAddress,
                        ctPtr.baseAddress, ciphertext.count,
                        &outBuf, outBuf.count,
                        &outLen
                    )
                }
            }
        }
        guard status == kCCSuccess, outLen > 0 else { return nil }
        var plain = Data(outBuf[0..<outLen])

        // Chromium 130+ (meta version >= 24) prepends 32-byte SHA-256(host_key) to plaintext
        if metaVersion >= 24, plain.count >= 32 {
            let expectedHash = Data(SHA256.hash(data: Data(hostKey.utf8)))
            if plain.prefix(32) == expectedHash {
                plain = plain.dropFirst(32)
            } else {
                // Still strip leading 32 bytes if UTF-8 decode fails otherwise
                if String(data: plain, encoding: .utf8) == nil {
                    plain = plain.dropFirst(32)
                }
            }
        }
        return String(data: plain, encoding: .utf8)
    }
}
