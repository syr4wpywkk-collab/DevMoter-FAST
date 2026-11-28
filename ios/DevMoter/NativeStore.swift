import Foundation
import Network
import SQLite3

/// On-device SQLite cache of what the PC last returned (session lists, transcripts, file previews),
/// keyed per paired profile, so screens draw instantly on launch and stay readable offline.
final class ResponseCache {
    static let shared = ResponseCache()
    private var db: OpaquePointer?
    private let queue = DispatchQueue(label: "com.devmoter.fast.cache")
    private static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    static let maxBytes = 2 * 1024 * 1024

    private init() {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var url = dir.appendingPathComponent("cache.sqlite")
        guard sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK else {
            db = nil; return
        }
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: url.path)
        exec("PRAGMA journal_mode=WAL")
        exec("CREATE TABLE IF NOT EXISTS responses (profile TEXT NOT NULL, key TEXT NOT NULL, body BLOB NOT NULL, updated REAL NOT NULL, PRIMARY KEY(profile, key))")
    }

    private func exec(_ sql: String) { sqlite3_exec(db, sql, nil, nil, nil) }

    func store(_ json: Any, profile: UUID, key: String) {
        guard JSONSerialization.isValidJSONObject(json),
              let data = try? JSONSerialization.data(withJSONObject: json), data.count <= Self.maxBytes else { return }
        queue.async { [self] in
            var statement: OpaquePointer?
            guard sqlite3_prepare_v2(db, "INSERT OR REPLACE INTO responses (profile, key, body, updated) VALUES (?, ?, ?, ?)", -1, &statement, nil) == SQLITE_OK else { return }
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_text(statement, 1, profile.uuidString, -1, Self.transient)
            sqlite3_bind_text(statement, 2, key, -1, Self.transient)
            _ = data.withUnsafeBytes { sqlite3_bind_blob(statement, 3, $0.baseAddress, Int32(data.count), Self.transient) }
            sqlite3_bind_double(statement, 4, Date().timeIntervalSince1970)
            sqlite3_step(statement)
        }
    }

    func load(profile: UUID, key: String) -> (json: Any, updated: Date)? {
        queue.sync { [self] in
            var statement: OpaquePointer?
            guard sqlite3_prepare_v2(db, "SELECT body, updated FROM responses WHERE profile = ? AND key = ?", -1, &statement, nil) == SQLITE_OK else { return nil }
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_text(statement, 1, profile.uuidString, -1, Self.transient)
            sqlite3_bind_text(statement, 2, key, -1, Self.transient)
            guard sqlite3_step(statement) == SQLITE_ROW, let bytes = sqlite3_column_blob(statement, 0) else { return nil }
            let data = Data(bytes: bytes, count: Int(sqlite3_column_bytes(statement, 0)))
            guard let json = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else { return nil }
            return (json, Date(timeIntervalSince1970: sqlite3_column_double(statement, 1)))
        }
    }

    func clear(profile: UUID) {
        queue.async { [self] in
            var statement: OpaquePointer?
            guard sqlite3_prepare_v2(db, "DELETE FROM responses WHERE profile = ?", -1, &statement, nil) == SQLITE_OK else { return }
            defer { sqlite3_finalize(statement) }
            sqlite3_bind_text(statement, 1, profile.uuidString, -1, Self.transient)
            sqlite3_step(statement)
        }
    }
}

extension DevMoterAPI {
    /// GET that writes through to the SQLite cache and falls back to it when the PC is unreachable.
    func cachedGet(_ path: String, key: String? = nil) async throws -> (json: Any, cachedAt: Date?) {
        let cacheKey = key ?? path
        do {
            let json = try await get(path)
            ResponseCache.shared.store(json, profile: profile.id, key: cacheKey)
            return (json, nil)
        } catch let error as APIError where error.status == 0 {
            if let cached = ResponseCache.shared.load(profile: profile.id, key: cacheKey) { return (cached.json, cached.updated) }
            throw error
        }
    }

    func cached(_ path: String) -> Any? { ResponseCache.shared.load(profile: profile.id, key: path)?.json }

    func updateCache(_ path: String, with json: Any) { ResponseCache.shared.store(json, profile: profile.id, key: path) }
}

/// Network path + server reachability, shown as an offline banner and used to resume streams.
final class Connectivity: ObservableObject {
    static let shared = Connectivity()
    @Published private(set) var pathAvailable = true
    @Published private(set) var serverReachable = true
    @Published private(set) var expensive = false
    private let monitor = NWPathMonitor()

    var isOffline: Bool { !pathAvailable || !serverReachable }

    private init() {
        monitor.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async {
                guard let self else { return }
                let available = path.status == .satisfied
                if available && !self.pathAvailable { self.serverReachable = true }
                self.pathAvailable = available
                self.expensive = path.isExpensive || path.isConstrained
            }
        }
        monitor.start(queue: DispatchQueue(label: "com.devmoter.fast.path"))
    }

    func reachedServer() {
        DispatchQueue.main.async { if !self.serverReachable { self.serverReachable = true } }
    }

    func serverDown() {
        DispatchQueue.main.async { self.serverReachable = false }
    }

    func failed(_ error: URLError) {
        guard Self.isTransient(error) else { return }
        DispatchQueue.main.async { self.serverReachable = false }
    }

    static func isTransient(_ error: URLError) -> Bool {
        [.networkConnectionLost, .timedOut, .notConnectedToInternet, .cannotConnectToHost,
         .cannotFindHost, .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff].contains(error.code)
    }

    static func message(for error: URLError) -> String {
        switch error.code {
        case .notConnectedToInternet, .dataNotAllowed: return "オフラインです。保存済みの内容を表示しています。"
        case .timedOut: return "PCからの応答がタイムアウトしました。"
        case .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed: return "PCに接続できません。PCとTailscaleの状態を確認してください。"
        case .networkConnectionLost: return "通信が切断されました。再接続しています…"
        case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot:
            return "PCのHTTPS証明書を検証できません。"
        default: return error.localizedDescription
        }
    }
}
