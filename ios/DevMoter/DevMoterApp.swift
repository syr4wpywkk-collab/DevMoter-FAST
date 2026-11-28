import SwiftUI

@main
struct DevMoterApp: App {
    @StateObject private var store = ProfileStore()
    @Environment(\.scenePhase) private var scenePhase

    init() { Notifier.shared.activate() }

    var body: some Scene {
        WindowGroup { HomeView().environmentObject(store) }
            .onChange(of: scenePhase) { _, phase in
                if phase == .background { ActivityWatcher.scheduleRefresh() }
            }
            .backgroundTask(.appRefresh(ActivityWatcher.refreshTaskID)) {
                ActivityWatcher.scheduleRefresh()
                await ActivityWatcher.checkAllProfiles()
            }
    }
}
