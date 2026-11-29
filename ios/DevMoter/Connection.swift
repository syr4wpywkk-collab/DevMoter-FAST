import Foundation
import Security

struct ConnectionProfile: Identifiable, Codable, Hashable {
    var id = UUID()
    var name: String
    var origin: URL

    static func validatedOrigin(_ value: String) -> URL? {
        guard var components = URLComponents(string: value.trimmingCharacters(in: .whitespacesAndNewlines)),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              (components.port == nil || (1...65535).contains(components.port!)),
              components.percentEncodedPath.isEmpty || components.percentEncodedPath == "/" else { return nil }
        components.scheme = "https"
        components.host = host.lowercased()
        if components.port == 443 { components.port = nil }
        components.path = "/"
        return components.url
    }
}

/// A host-login QR printed by `devmoter connect`: https://<origin>/pair.html#devmoter-connect=<token>
struct PairingLink: Equatable {
    let origin: URL
    let token: String
    let expiresAt: Date

    static func parse(_ input: String) -> PairingLink? {
        let raw = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard raw.utf8.count <= 1024,
              var components = URLComponents(string: raw),
              components.percentEncodedPath == "/pair.html",
              let fragment = components.percentEncodedFragment,
              fragment.range(of: "^devmoter-connect=[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else { return nil }
        components.path = "/"
        components.fragment = nil
        guard let base = components.url,
              let origin = ConnectionProfile.validatedOrigin(base.absoluteString) else { return nil }
        let token = String(fragment.dropFirst("devmoter-connect=".count))
        return PairingLink(origin: origin, token: token, expiresAt: Date().addingTimeInterval(300))
    }
}

final class ProfileStore: ObservableObject {
    @Published private(set) var profiles: [ConnectionProfile] = []
    private let key = "connectionProfiles"

    init() {
        if let data = UserDefaults.standard.data(forKey: key),
           let decoded = try? JSONDecoder().decode([ConnectionProfile].self, from: data) {
            profiles = decoded
        }
    }

    @discardableResult
    func upsert(origin: URL) -> ConnectionProfile {
        if let existing = profiles.first(where: { $0.origin == origin }) { return existing }
        let profile = ConnectionProfile(name: origin.host ?? "DevMoter", origin: origin)
        profiles.append(profile)
        save()
        return profile
    }

    func remove(at offsets: IndexSet) {
        for index in offsets {
            CookieVault.clear(profile: profiles[index].id)
            ResponseCache.shared.clear(profile: profiles[index].id)
        }
        profiles.remove(atOffsets: offsets)
        save()
    }

    private func save() {
        if let data = try? JSONEncoder().encode(profiles) { UserDefaults.standard.set(data, forKey: key) }
    }
}

/// Session cookies are credentials, so each profile keeps its own jar in the Keychain.
enum CookieVault {
    private static let service = "com.devmoter.fast.cookies"

    static func load(profile: UUID) -> [HTTPCookie] {
        var query = base(profile)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let list = try? JSONSerialization.jsonObject(with: data) as? [[String: String]] else { return [] }
        return list.compactMap { entry in
            var props: [HTTPCookiePropertyKey: Any] = [:]
            for (k, v) in entry { props[HTTPCookiePropertyKey(k)] = v }
            if let expires = entry[HTTPCookiePropertyKey.expires.rawValue], let seconds = Double(expires) {
                props[.expires] = Date(timeIntervalSince1970: seconds)
            }
            guard let cookie = HTTPCookie(properties: props) else { return nil }
            if let expiry = cookie.expiresDate, expiry < Date() { return nil }
            return cookie
        }
    }

    static func save(_ cookies: [HTTPCookie], profile: UUID) {
        let list: [[String: String]] = cookies.map { cookie in
            var entry: [String: String] = [
                HTTPCookiePropertyKey.name.rawValue: cookie.name,
                HTTPCookiePropertyKey.value.rawValue: cookie.value,
                HTTPCookiePropertyKey.domain.rawValue: cookie.domain,
                HTTPCookiePropertyKey.path.rawValue: cookie.path
            ]
            if cookie.isSecure { entry[HTTPCookiePropertyKey.secure.rawValue] = "TRUE" }
            if let expiry = cookie.expiresDate { entry[HTTPCookiePropertyKey.expires.rawValue] = String(expiry.timeIntervalSince1970) }
            return entry
        }
        guard let data = try? JSONSerialization.data(withJSONObject: list) else { return }
        clear(profile: profile)
        var query = base(profile)
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(query as CFDictionary, nil)
    }

    static func clear(profile: UUID) {
        SecItemDelete(base(profile) as CFDictionary)
    }

    private static func base(_ profile: UUID) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: profile.uuidString]
    }
}

struct APIError: LocalizedError {
    let status: Int
    let message: String
    var errorDescription: String? { message }
    var isUnauthorized: Bool { status == 401 || status == 403 }
}

/// JSON client for one paired DevMoter server. Requests carry the server's own
/// Origin so its same-origin mutation guard accepts them, plus the paired device cookie.
final class DevMoterAPI {
    let profile: ConnectionProfile
    private let session: URLSession
    private var cookies: [HTTPCookie]
    private let lock = NSLock()
    private let persists: Bool

    /// `persists: false` keeps cookies in memory only (used while pairing, before a profile is saved).
    init(profile: ConnectionProfile, persists: Bool = true) {
        self.profile = profile
        self.persists = persists
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 30
        session = URLSession(configuration: config)
        cookies = persists ? CookieVault.load(profile: profile.id) : []
    }

    var hasCredentials: Bool { lock.withLock { !cookies.isEmpty } }
    var currentCookies: [HTTPCookie] { lock.withLock { cookies } }

    func signOut() {
        lock.withLock { cookies = [] }
        CookieVault.clear(profile: profile.id)
    }

    /// GETs are idempotent, so transient network failures are retried with backoff.
    func get(_ path: String) async throws -> Any {
        var attempt = 0
        while true {
            do {
                let value = try await send("GET", path, body: nil)
                Connectivity.shared.reachedServer()
                return value
            } catch let error as URLError where Connectivity.isTransient(error) && attempt < 2 && !Task.isCancelled {
                attempt += 1
                try await Task.sleep(for: .milliseconds(attempt == 1 ? 400 : 1500))
            } catch let error as URLError {
                Connectivity.shared.failed(error)
                throw APIError(status: 0, message: Connectivity.message(for: error))
            } catch let error as APIError where (502...504).contains(error.status) {
                // The HTTPS front (e.g. Tailscale Serve) is up but DevMoter on the PC is not.
                Connectivity.shared.serverDown()
                throw APIError(status: 0, message: "PCのDevMoterが応答していません。保存済みの内容を表示しています。")
            }
        }
    }

    @discardableResult
    func post(_ path: String, _ body: [String: Any] = [:], headers: [String: String] = [:]) async throws -> Any {
        try await mutate("POST", path, body: body, headers: headers)
    }

    @discardableResult
    func put(_ path: String, _ body: [String: Any]) async throws -> Any {
        try await mutate("PUT", path, body: body, headers: [:])
    }

    private func mutate(_ method: String, _ path: String, body: [String: Any], headers: [String: String]) async throws -> Any {
        do {
            let value = try await send(method, path, body: body, headers: headers)
            Connectivity.shared.reachedServer()
            return value
        } catch let error as URLError {
            Connectivity.shared.failed(error)
            throw APIError(status: 0, message: Connectivity.message(for: error))
        }
    }

    @discardableResult
    func delete(_ path: String, headers: [String: String] = [:]) async throws -> Any {
        do {
            return try await send("DELETE", path, body: nil, headers: headers)
        } catch let error as URLError {
            Connectivity.shared.failed(error)
            throw APIError(status: 0, message: Connectivity.message(for: error))
        }
    }

    /// Opens a WebSocket to the paired server with its own Origin and the device cookie.
    func webSocket(_ path: String, protocols: [String]) throws -> URLSessionWebSocketTask {
        guard var components = URLComponents(url: try resolve(path), resolvingAgainstBaseURL: true) else {
            throw APIError(status: 0, message: "接続先URLが不正です。")
        }
        components.scheme = "wss"
        guard let url = components.url else { throw APIError(status: 0, message: "接続先URLが不正です。") }
        var request = URLRequest(url: url)
        request.setValue(originHeader, forHTTPHeaderField: "origin")
        request.setValue(protocols.joined(separator: ", "), forHTTPHeaderField: "sec-websocket-protocol")
        attachCookies(to: &request, url: try resolve(path))
        return session.webSocketTask(with: request)
    }

    private var originHeader: String {
        profile.origin.absoluteString.hasSuffix("/") ? String(profile.origin.absoluteString.dropLast()) : profile.origin.absoluteString
    }

    private func resolve(_ path: String) throws -> URL {
        guard let url = URL(string: path, relativeTo: profile.origin)?.absoluteURL,
              url.host == profile.origin.host, url.scheme == "https" else {
            throw APIError(status: 0, message: "接続先URLが不正です。")
        }
        return url
    }

    private func attachCookies(to request: inout URLRequest, url: URL) {
        let jar = lock.withLock { cookies }
        for (field, value) in HTTPCookie.requestHeaderFields(with: jar.filter { cookieMatches($0, url) }) {
            request.setValue(value, forHTTPHeaderField: field)
        }
    }

    private func send(_ method: String, _ path: String, body: [String: Any]?, headers: [String: String] = [:]) async throws -> Any {
        let url = try resolve(path)
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "accept")
        request.setValue(originHeader, forHTTPHeaderField: "origin")
        for (field, value) in headers { request.setValue(value, forHTTPHeaderField: field) }
        if let body {
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.setValue(UUID().uuidString, forHTTPHeaderField: "x-pocket-operation-id")
        }
        attachCookies(to: &request, url: url)

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw APIError(status: 0, message: "応答がありません。") }
        store(http, url: url)
        let json: Any = data.isEmpty ? [:] : ((try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])) ?? [:])
        guard (200..<300).contains(http.statusCode) else {
            let message = ((json as? [String: Any])?["error"] as? String) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw APIError(status: http.statusCode, message: message)
        }
        // Newer OpenCode wraps proxied results as {"data": ...}, which the web client unwraps too.
        if path.hasPrefix("/api/opencode/"), let object = json as? [String: Any], let data = object["data"] { return data }
        return json
    }

    private func cookieMatches(_ cookie: HTTPCookie, _ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        return (host == domain || host.hasSuffix("." + domain)) && url.path.hasPrefix(cookie.path)
    }

    private func store(_ response: HTTPURLResponse, url: URL) {
        var headers: [String: String] = [:]
        for (key, value) in response.allHeaderFields {
            if let k = key as? String, let v = value as? String { headers[k] = v }
        }
        let fresh = HTTPCookie.cookies(withResponseHeaderFields: headers, for: url)
        guard !fresh.isEmpty else { return }
        let updated: [HTTPCookie] = lock.withLock {
            var next = cookies.filter { old in !fresh.contains { $0.name == old.name && $0.path == old.path } }
            next += fresh.filter { cookie in !(cookie.value.isEmpty || (cookie.expiresDate.map { $0 < Date() } ?? false)) }
            cookies = next
            return next
        }
        if persists { CookieVault.save(updated, profile: profile.id) }
    }
}

enum JSON {
    static func string(_ value: Any?) -> String? {
        if let s = value as? String { return s }
        if let n = value as? NSNumber { return n.stringValue }
        return nil
    }
    static func date(_ value: Any?) -> Date? {
        guard let n = value as? NSNumber else { return nil }
        let raw = n.doubleValue
        return Date(timeIntervalSince1970: raw > 1e12 ? raw / 1000 : raw)
    }
    static func pathSegment(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#"))) ?? value
    }

    static func list(_ value: Any?, key: String? = nil) -> [[String: Any]] {
        if let array = value as? [[String: Any]] { return array }
        if let key, let object = value as? [String: Any], let array = object[key] as? [[String: Any]] { return array }
        return []
    }
}
