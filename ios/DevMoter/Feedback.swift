import SwiftUI
import UIKit
import UserNotifications
import BackgroundTasks

enum Haptics {
    static func success() { UINotificationFeedbackGenerator().notificationOccurred(.success) }
    static func warning() { UINotificationFeedbackGenerator().notificationOccurred(.warning) }
    static func error() { UINotificationFeedbackGenerator().notificationOccurred(.error) }
    static func tap() { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
}

final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = Notifier()

    func activate() {
        UNUserNotificationCenter.current().delegate = self
    }

    func requestAuthorization() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    func post(title: String, body: String, id: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        content.threadIdentifier = "devmoter"
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }
}

/// Compares what the PC reports now with what was seen last time and notifies on changes:
/// a session reply finished, an agent run completed / failed / needs approval.
enum ActivityWatcher {
    static let refreshTaskID = "com.devmoter.fast.refresh"

    enum Outcome { case none, success, attention }

    @discardableResult
    static func check(_ api: DevMoterAPI) async -> Outcome {
        guard api.hasCredentials else { return .none }
        var now: [String: String] = [:]
        var titles: [String: String] = [:]
        if let active = (try? await api.get("/api/opencode/session/active")) as? [String: Any] {
            for key in active.keys { now["session:" + key] = "running" }
        } else { return .none }
        if let runs = try? await api.get("/api/agent-runs") {
            for run in JSON.list(runs, key: "runs").compactMap(AgentRun.init) {
                now["run:" + run.id] = run.state
                titles["run:" + run.id] = run.task
            }
        }
        let key = "watch." + api.profile.id.uuidString
        let previous = UserDefaults.standard.dictionary(forKey: key) as? [String: String]
        UserDefaults.standard.set(now, forKey: key)
        guard let previous else { return .none }

        var outcome = Outcome.none
        let host = api.profile.name
        for (id, state) in previous where id.hasPrefix("session:") && state == "running" && now[id] == nil {
            Notifier.shared.post(title: "応答が完了しました", body: host, id: id + "-done-\(Date().timeIntervalSince1970)")
            if outcome == .none { outcome = .success }
        }
        for (id, state) in now where id.hasPrefix("run:") && previous[id] != state {
            let task = titles[id] ?? ""
            switch state {
            case "completed":
                Notifier.shared.post(title: "エージェントが完了しました", body: task, id: id + "-completed")
                if outcome == .none { outcome = .success }
            case "failed":
                Notifier.shared.post(title: "エージェントが失敗しました", body: task, id: id + "-failed")
                outcome = .attention
            case "waiting_for_approval":
                Notifier.shared.post(title: "承認が必要です", body: task, id: id + "-approval-\(Date().timeIntervalSince1970)")
                outcome = .attention
            default: break
            }
        }
        return outcome
    }

    static func checkAllProfiles() async {
        let profiles = ProfileStore().profiles
        for profile in profiles { await check(DevMoterAPI(profile: profile)) }
    }

    static func scheduleRefresh() {
        let request = BGAppRefreshTaskRequest(identifier: refreshTaskID)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }
}

// MARK: - Liquid Glass (iOS 26), with material fallback on iOS 17-25

extension View {
    @ViewBuilder
    func glassSurface(cornerRadius: CGFloat = 16) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            self.glassEffect(.regular, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        } else {
            self.background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        }
        #else
        self.background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        #endif
    }

    @ViewBuilder
    func glassButton(prominent: Bool = false) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            if prominent { self.buttonStyle(.glassProminent) } else { self.buttonStyle(.glass) }
        } else if prominent {
            self.buttonStyle(.borderedProminent)
        } else {
            self.buttonStyle(.bordered)
        }
        #else
        if prominent { self.buttonStyle(.borderedProminent) } else { self.buttonStyle(.bordered) }
        #endif
    }
}
