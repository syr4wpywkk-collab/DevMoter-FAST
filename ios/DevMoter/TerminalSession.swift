import Foundation
import QuartzCore
import UIKit

/// One PC terminal (PTY) streamed over the authenticated WebSocket, with resume-after-seq
/// reconnects and display-link-paced rendering (up to 120 Hz on ProMotion).
@MainActor
final class TerminalSession: ObservableObject {
    enum Phase: Equatable { case connecting, live, reconnecting(Int), closed(String) }

    let api: DevMoterAPI
    let id: String
    let title: String
    let persistent: Bool
    private let token: String?
    @Published private(set) var phase = Phase.connecting
    @Published private(set) var revision = 0
    @Published private(set) var alternateScreen = false
    let buffer = TerminalBuffer()
    /// Raw output kept so the VT view can rebuild the screen when it is opened mid-session.
    private(set) var history: [UInt8] = []
    var vtSink: ((ArraySlice<UInt8>) -> Void)?
    private static let historyLimit = 512 * 1024

    private var lastSeq = 0
    private var pending = ""
    private var escapeTail = ""
    private var socket: URLSessionWebSocketTask?
    private var loop: Task<Void, Never>?
    private var link: CADisplayLink?
    private var size = (cols: 80, rows: 24)
    private var closedByUser = false

    init(api: DevMoterAPI, id: String, title: String, token: String?, persistent: Bool) {
        self.api = api
        self.id = id
        self.title = title
        self.token = token
        self.persistent = persistent
    }

    static func create(api: DevMoterAPI, projectId: String, persistent: Bool) async throws -> TerminalSession {
        let created = try await api.post("/api/terminal/sessions", ["projectId": projectId, "persistent": persistent],
                                         headers: ["x-devmoter-terminal-entry": "explicit"]) as? [String: Any] ?? [:]
        guard let session = created["session"] as? [String: Any], let id = JSON.string(session["id"]) else {
            throw APIError(status: 0, message: "ターミナルを作成できませんでした。")
        }
        let name = (session["projectName"] as? String) ?? (session["name"] as? String) ?? "ターミナル"
        return TerminalSession(api: api, id: id, title: name, token: created["token"] as? String, persistent: persistent)
    }

    private var base: String { "/api/terminal/sessions/" + JSON.pathSegment(id) }
    private var tokenHeaders: [String: String] { token.map { ["x-devmoter-terminal-token": $0] } ?? [:] }

    func start() {
        guard loop == nil else { return }
        startDisplayLink()
        loop = Task { [weak self] in await self?.run() }
    }

    func stop() {
        loop?.cancel()
        loop = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        link?.invalidate()
        link = nil
    }

    func terminate() async {
        closedByUser = true
        stop()
        _ = try? await api.delete(base, headers: tokenHeaders)
        phase = .closed("終了しました")
    }

    private func run() async {
        var attempt = 0
        while !Task.isCancelled && !closedByUser {
            phase = attempt == 0 ? .connecting : .reconnecting(attempt)
            do {
                try await connectOnce { attempt = 0 }
                if case .closed = phase { return }
            } catch let error as APIError where error.isUnauthorized || error.status == 404 || error.status == 403 {
                phase = .closed(error.message)
                return
            } catch is CancellationError {
                return
            } catch {}
            if closedByUser || Task.isCancelled { return }
            attempt += 1
            let delay = min(15.0, 0.5 * pow(2.0, Double(min(attempt, 5))))
            try? await Task.sleep(for: .seconds(delay))
        }
    }

    private func connectOnce(onOpen: () -> Void) async throws {
        let grant = try await api.post(base + "/socket-ticket", [:], headers: tokenHeaders) as? [String: Any] ?? [:]
        guard let ticket = grant["ticket"] as? String else { throw APIError(status: 0, message: "接続チケットを取得できません。") }
        let task = try api.webSocket(base + "/socket?after=\(lastSeq)", protocols: ["devmoter-terminal.v1", "devmoter-ticket." + ticket])
        socket = task
        task.resume()
        var opened = false
        defer { if socket === task { socket = nil } }
        while !Task.isCancelled {
            let message: URLSessionWebSocketTask.Message
            do {
                message = try await task.receive()
            } catch {
                if task.closeCode == .normalClosure { phase = .closed("ターミナルは終了しました"); return }
                if task.closeCode == .policyViolation { phase = .closed("このデバイスでは利用できません"); return }
                throw error
            }
            if !opened {
                opened = true
                onOpen()
                phase = .live
                sendResize()
                Connectivity.shared.reachedServer()
            }
            guard case .string(let text) = message,
                  let item = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { continue }
            if let seq = item["seq"] as? Int {
                guard seq > lastSeq else { continue }
                lastSeq = seq
            }
            if let data = item["data"] as? String { enqueue(data) }
        }
    }

    // MARK: Rendering cadence

    private func enqueue(_ data: String) {
        pending += data
        link?.isPaused = false
    }

    private func startDisplayLink() {
        let link = CADisplayLink(target: DisplayLinkProxy(self), selector: #selector(DisplayLinkProxy.tick))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 120, preferred: 120)
        link.isPaused = true
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    fileprivate func flush() {
        guard !pending.isEmpty else { link?.isPaused = true; return }
        // Cap per-frame parsing so a burst of logs never blocks a frame.
        let chunk: String
        if pending.utf8.count > 96 * 1024 {
            let end = pending.index(pending.startIndex, offsetBy: 64 * 1024, limitedBy: pending.endIndex) ?? pending.endIndex
            chunk = String(pending[..<end])
            pending.removeSubrange(..<end)
        } else {
            chunk = pending
            pending = ""
        }
        buffer.feed(chunk)
        record(Array(chunk.utf8))
        trackAlternateScreen(chunk)
        revision &+= 1
    }

    private func record(_ bytes: [UInt8]) {
        history.append(contentsOf: bytes)
        if history.count > Self.historyLimit {
            var cut = history.count - Self.historyLimit * 3 / 4
            if let newline = history[cut...].firstIndex(of: 0x0a) { cut = newline + 1 }
            history.removeSubrange(..<cut)
        }
        vtSink?(bytes[...])
    }

    // Output chunks can split an escape sequence, so the end of the previous chunk is searched too.
    private func trackAlternateScreen(_ chunk: String) {
        let text = escapeTail + chunk
        escapeTail = String(text.suffix(7))
        guard text.contains("\u{1b}[?") else { return }
        var latest: (String.Index, Bool)?
        for mode in ["1049", "1047", "47"] {
            for (suffix, on) in [("h", true), ("l", false)] {
                if let range = text.range(of: "\u{1b}[?" + mode + suffix, options: .backwards),
                   latest == nil || range.lowerBound > latest!.0 {
                    latest = (range.lowerBound, on)
                }
            }
        }
        if let latest, latest.1 != alternateScreen { alternateScreen = latest.1 }
    }

    // MARK: Input

    func send(_ data: String) {
        guard !data.isEmpty else { return }
        if let socket, socket.state == .running, case .live = phase {
            let payload = (try? JSONSerialization.data(withJSONObject: ["type": "input", "data": data])).flatMap { String(data: $0, encoding: .utf8) } ?? ""
            socket.send(.string(payload)) { _ in }
        } else {
            Task { _ = try? await api.post(base + "/input", ["data": data], headers: tokenHeaders) }
        }
    }

    func resize(cols: Int, rows: Int) {
        let cols = max(20, min(cols, 400)), rows = max(5, min(rows, 200))
        guard cols != size.cols || rows != size.rows else { return }
        size = (cols, rows)
        sendResize()
    }

    private func sendResize() {
        guard let socket else { return }
        let payload = (try? JSONSerialization.data(withJSONObject: ["type": "resize", "cols": size.cols, "rows": size.rows])).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        socket.send(.string(payload)) { _ in }
    }
}

/// CADisplayLink retains its target; the proxy keeps the session releasable.
private final class DisplayLinkProxy: NSObject {
    weak var session: TerminalSession?
    init(_ session: TerminalSession) { self.session = session }
    @objc func tick() { MainActor.assumeIsolated { session?.flush() } }
}
