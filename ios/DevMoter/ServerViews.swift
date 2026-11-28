import SwiftUI

struct ServerRootView: View {
    let profile: ConnectionProfile
    @State private var api: DevMoterAPI
    @State private var signedOut = false

    init(profile: ConnectionProfile) {
        self.profile = profile
        _api = State(initialValue: DevMoterAPI(profile: profile))
    }

    var body: some View {
        Group {
            if signedOut || !api.hasCredentials {
                ContentUnavailableView {
                    Label("再ペアリングが必要です", systemImage: "qrcode")
                } description: {
                    Text("PCで devmoter connect を実行し、ホーム画面からQRコードを読み取り直してください。")
                } actions: {
                    HomeButton().glassButton(prominent: true)
                }
            } else {
                TabView {
                    SessionsView(api: api, onUnauthorized: unauthorized)
                        .tabItem { Label("セッション", systemImage: "bubble.left.and.text.bubble.right") }
                    TerminalHomeView(api: api, onUnauthorized: unauthorized)
                        .tabItem { Label("ターミナル", systemImage: "terminal") }
                    AgentRunsView(api: api, onUnauthorized: unauthorized)
                        .tabItem { Label("エージェント", systemImage: "person.2.wave.2") }
                    HostView(api: api, onUnauthorized: unauthorized)
                        .tabItem { Label("PC", systemImage: "desktopcomputer") }
                }
            }
        }
        .task {
            Notifier.shared.requestAuthorization()
            while !Task.isCancelled && !signedOut {
                switch await ActivityWatcher.check(api) {
                case .success: Haptics.success()
                case .attention: Haptics.warning()
                case .none: break
                }
                try? await Task.sleep(for: .seconds(6))
            }
        }
    }

    private func unauthorized() {
        api.signOut()
        signedOut = true
    }
}

private struct HomeButton: View {
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        Button("ホーム", systemImage: "house") { dismiss() }
    }
}

private extension View {
    func homeToolbar() -> some View {
        toolbar { ToolbarItem(placement: .topBarLeading) { HomeButton() } }
    }
}

private func describe(_ error: Error, onUnauthorized: () -> Void) -> String {
    Haptics.error()
    if let api = error as? APIError {
        if api.isUnauthorized { onUnauthorized() }
        return api.message
    }
    return error.localizedDescription
}

// MARK: - OpenCode sessions

struct SessionSummary: Identifiable, Hashable {
    let id: String
    let title: String
    let updated: Date?

    init?(_ json: [String: Any]) {
        guard let id = JSON.string(json["id"]) else { return nil }
        self.id = id
        let title = (json["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.title = title.isEmpty ? "無題のセッション" : title
        let time = json["time"] as? [String: Any]
        updated = JSON.date(time?["updated"] ?? time?["created"])
    }
}

struct SessionsView: View {
    let api: DevMoterAPI
    let onUnauthorized: () -> Void
    @State private var sessions: [SessionSummary] = []
    @State private var running: Set<String> = []
    @State private var error = ""
    @State private var loading = true
    @State private var path: [SessionSummary] = []

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red) }
                ForEach(sessions) { session in
                    NavigationLink(value: session) {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(session.title).lineLimit(1)
                                if let updated = session.updated {
                                    Text(updated, style: .relative).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            if running.contains(session.id) { ProgressView().controlSize(.small) }
                        }
                    }
                }
            }
            .overlay { if loading && sessions.isEmpty { ProgressView() } }
            .overlay {
                if !loading && sessions.isEmpty && error.isEmpty {
                    ContentUnavailableView("セッションはまだありません", systemImage: "bubble.left")
                }
            }
            .offlineBanner(root: true)
            .navigationTitle("セッション")
            .homeToolbar()
            .navigationDestination(for: SessionSummary.self) { session in
                ChatView(api: api, session: session, onUnauthorized: onUnauthorized,
                         previous: neighbor(of: session, by: -1), next: neighbor(of: session, by: 1),
                         onSwitch: { path = [$0] })
                .id(session.id)
            }
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button("新規", systemImage: "square.and.pencil") { Task { await create() } }
                }
            }
            .refreshable { await load() }
            .task { await load() }
        }
    }

    private func neighbor(of session: SessionSummary, by step: Int) -> SessionSummary? {
        guard let index = sessions.firstIndex(of: session), sessions.indices.contains(index + step) else { return nil }
        return sessions[index + step]
    }

    private static let listPath = "/api/opencode/session?limit=80"

    private func apply(_ list: Any) {
        sessions = JSON.list(list, key: "sessions").compactMap(SessionSummary.init)
            .sorted { ($0.updated ?? .distantPast) > ($1.updated ?? .distantPast) }
    }

    private func load() async {
        defer { loading = false }
        if sessions.isEmpty, let cached = api.cached(Self.listPath) { apply(cached) }
        do {
            apply(try await api.cachedGet(Self.listPath).json)
            let active = (try? await api.get("/api/opencode/session/active")) as? [String: Any] ?? [:]
            running = Set(active.keys)
            error = ""
        } catch {
            self.error = describe(error, onUnauthorized: onUnauthorized)
        }
    }

    private func create() async {
        do {
            let created = try await api.post("/api/opencode/session", [:]) as? [String: Any] ?? [:]
            guard let session = SessionSummary(created) else { throw APIError(status: 0, message: "セッションを作成できませんでした。") }
            sessions.insert(session, at: 0)
            path = [session]
        } catch {
            self.error = describe(error, onUnauthorized: onUnauthorized)
        }
    }
}

struct TranscriptItem: Identifiable, Equatable {
    enum Kind { case user, assistant, reasoning, tool, notice }
    let id: String
    let kind: Kind
    let text: String
}

private func transcript(from context: Any) -> (items: [TranscriptItem], idle: Bool) {
    var items: [TranscriptItem] = []
    let list = JSON.list(context, key: "context")
    for (index, entry) in list.enumerated() {
        let id = JSON.string(entry["id"]) ?? "item-\(index)"
        switch entry["type"] as? String {
        case "user":
            let text = (entry["text"] as? String) ?? ""
            if !text.isEmpty { items.append(TranscriptItem(id: id, kind: .user, text: text)) }
        case "assistant":
            for (partIndex, part) in JSON.list(entry["content"]).enumerated() {
                let partID = "\(id)-\(partIndex)"
                switch part["type"] as? String {
                case "text":
                    if let text = part["text"] as? String, !text.isEmpty { items.append(TranscriptItem(id: partID, kind: .assistant, text: text)) }
                case "reasoning":
                    if let text = part["text"] as? String, !text.isEmpty { items.append(TranscriptItem(id: partID, kind: .reasoning, text: text)) }
                case "tool":
                    let name = (part["tool"] as? String) ?? (part["name"] as? String) ?? "tool"
                    let state = (part["state"] as? [String: Any])?["status"] as? String ?? (part["status"] as? String) ?? ""
                    items.append(TranscriptItem(id: partID, kind: .tool, text: state.isEmpty ? name : "\(name) · \(state)"))
                default: break
                }
            }
            if let failure = entry["error"] {
                let message = (failure as? [String: Any])?["message"] as? String ?? (failure as? String) ?? "エラーが発生しました"
                items.append(TranscriptItem(id: "\(id)-error", kind: .notice, text: message))
            }
        default: break
        }
    }
    let idle = list.last.map { ($0["type"] as? String) == "idle" } ?? true
    return (items, idle)
}

struct PendingPermission: Identifiable {
    let id: String
    let summary: String
    init?(_ json: [String: Any]) {
        guard let id = JSON.string(json["id"]) else { return nil }
        self.id = id
        let action = (json["action"] as? String) ?? (json["permission"] as? String) ?? "操作"
        let resources = (json["resources"] as? [String]) ?? (json["patterns"] as? [String]) ?? []
        summary = resources.isEmpty ? action : "\(action): \(resources.prefix(3).joined(separator: ", "))"
    }
}

struct PendingQuestion: Identifiable {
    struct Item {
        let header: String
        let question: String
        let options: [String]
        let multiple: Bool
        let custom: Bool
    }
    let id: String
    let items: [Item]
    init?(_ json: [String: Any]) {
        guard let id = JSON.string(json["id"]) else { return nil }
        self.id = id
        items = JSON.list(json["questions"]).map { q in
            Item(header: (q["header"] as? String) ?? "",
                 question: (q["question"] as? String) ?? "",
                 options: JSON.list(q["options"]).compactMap { $0["label"] as? String },
                 multiple: (q["multiple"] as? Bool) ?? false,
                 custom: (q["custom"] as? Bool) ?? true)
        }
    }
}

struct ChatView: View {
    let api: DevMoterAPI
    let session: SessionSummary
    let onUnauthorized: () -> Void
    var previous: SessionSummary?
    var next: SessionSummary?
    var onSwitch: (SessionSummary) -> Void = { _ in }
    @State private var items: [TranscriptItem] = []
    @State private var scanning = false
    /// Unsent prompts survive switching sessions (in memory, per session).
    @MainActor private static var drafts: [String: String] = [:]
    @State private var swipe: CGFloat = 0
    @State private var cachedAt: Date?
    @State private var idle = true
    @State private var draft = ""
    @State private var sending = false
    @State private var error = ""
    @State private var permission: PendingPermission?
    @State private var question: PendingQuestion?
    @State private var answers: [Int: Set<String>] = [:]
    @State private var customAnswers: [Int: String] = [:]
    @FocusState private var focused: Bool

    private var base: String { "/api/opencode/session/" + JSON.pathSegment(session.id) }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if let cachedAt { OfflineNote(date: cachedAt) }
                    ForEach(items) { MessageRow(item: $0).equatable().id($0.id) }
                    if !idle { ProgressView().padding(.vertical, 4).id("running") }
                }
                .padding()
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: items.count) { _, _ in
                if let last = items.last { withAnimation { proxy.scrollTo(last.id, anchor: .bottom) } }
            }
        }
        .offset(x: swipe)
        .simultaneousGesture(sessionSwipe)
        .safeAreaInset(edge: .bottom) { composer }
        .screenshotTextPicker(isPresented: $scanning) { text in
            draft += (draft.isEmpty || draft.hasSuffix("\n") ? "" : "\n") + text
            focused = true
        } onError: { error = $0 }
        .offlineBanner()
        .navigationTitle(session.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !idle {
                ToolbarItem(placement: .primaryAction) {
                    Button("停止", systemImage: "stop.circle") { Task { await interrupt() } }
                }
            }
            ToolbarItemGroup(placement: .secondaryAction) {
                Button("前のセッション", systemImage: "chevron.up") { if let previous { switchTo(previous) } }
                    .keyboardShortcut("[", modifiers: .command)
                    .disabled(previous == nil)
                Button("次のセッション", systemImage: "chevron.down") { if let next { switchTo(next) } }
                    .keyboardShortcut("]", modifiers: .command)
                    .disabled(next == nil)
            }
            PromptKeyBar(draft: $draft) { scanning = true }
        }
        .task { await poll() }
        .onAppear { if draft.isEmpty { draft = Self.drafts[session.id] ?? "" } }
        .onChange(of: draft) { _, value in Self.drafts[session.id] = value.isEmpty ? nil : value }
    }

    /// Horizontal swipe on the transcript jumps to the neighbouring session (left = older).
    private var sessionSwipe: some Gesture {
        DragGesture(minimumDistance: 24)
            .onChanged { value in
                let dx = value.translation.width
                guard abs(dx) > abs(value.translation.height) * 2 else { return }
                let target = dx < 0 ? next : previous
                swipe = target == nil ? dx / 6 : dx / 2
            }
            .onEnded { value in
                let dx = value.translation.width
                let horizontal = abs(dx) > abs(value.translation.height) * 2
                let target = dx < 0 ? next : previous
                if horizontal, abs(dx) > 90 || abs(value.predictedEndTranslation.width) > 240, let target {
                    switchTo(target)
                }
                withAnimation(.snappy) { swipe = 0 }
            }
    }

    private func switchTo(_ target: SessionSummary) {
        Haptics.tap()
        onSwitch(target)
    }

    private var composer: some View {
        VStack(spacing: 6) {
            if let permission {
                VStack(alignment: .leading, spacing: 8) {
                    Text("承認待ち: \(permission.summary)").font(.footnote)
                    HStack {
                        Button("一度だけ許可") { Task { await reply(permission, "once") } }.glassButton(prominent: true)
                        Button("常に許可") { Task { await reply(permission, "always") } }.glassButton()
                        Button("拒否", role: .destructive) { Task { await reply(permission, "reject") } }.glassButton()
                    }.font(.footnote)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let question { questionCard(question) }
            if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red).frame(maxWidth: .infinity, alignment: .leading) }
            HStack(alignment: .bottom, spacing: 8) {
                TextField("指示を入力", text: $draft, axis: .vertical)
                    .lineLimit(1...6)
                    .focused($focused)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .glassSurface(cornerRadius: 20)
                Button { Task { await send() } } label: {
                    Image(systemName: "arrow.up.circle.fill").font(.title2)
                }
                .contextMenu {
                    Button("スクリーンショットから文字", systemImage: "text.viewfinder") { scanning = true }
                }
                .disabled(sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityLabel("送信")
            }
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
    }

    private func questionCard(_ request: PendingQuestion) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(request.items.enumerated()), id: \.offset) { index, item in
                if !item.header.isEmpty { Text(item.header).font(.caption).foregroundStyle(.secondary) }
                Text(item.question).font(.footnote)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack {
                        ForEach(item.options, id: \.self) { label in
                            let chosen = answers[index]?.contains(label) ?? false
                            Button(label) {
                                Haptics.tap()
                                var set = item.multiple ? (answers[index] ?? []) : []
                                if chosen { set.remove(label) } else { set.insert(label) }
                                answers[index] = set
                            }
                            .glassButton(prominent: chosen)
                        }
                    }
                }
                if item.custom {
                    TextField("自由に回答", text: Binding(get: { customAnswers[index] ?? "" }, set: { customAnswers[index] = $0 }))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .glassSurface(cornerRadius: 12)
                }
            }
            HStack {
                Button("回答する") { Task { await answer(request) } }
                    .glassButton(prominent: true)
                    .disabled(request.items.indices.contains { answerList($0).isEmpty })
                Button("拒否", role: .destructive) { Task { await rejectQuestion(request) } }.glassButton()
            }
        }
        .font(.footnote)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func poll() async {
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: .seconds(idle && permission == nil && question == nil ? 8 : 1))
        }
    }

    private func refresh() async {
        if items.isEmpty, let cached = api.cached(base + "/context") { items = transcript(from: cached).items }
        do {
            let result = try await api.cachedGet(base + "/context")
            cachedAt = result.cachedAt
            let parsed = transcript(from: result.json)
            // Only rows whose text changed re-render; unchanged rows keep their layout.
            if parsed.items != items { items = parsed.items }
            if parsed.idle != idle { idle = parsed.idle }
            guard result.cachedAt == nil else { return }
            let pending = (try? await api.get(base + "/permission")).map { JSON.list($0, key: "permissions") } ?? []
            permission = pending.first.flatMap(PendingPermission.init)
            let questions = (try? await api.get(base + "/question")).map { JSON.list($0, key: "questions") } ?? []
            let next = questions.first.flatMap(PendingQuestion.init)
            if next?.id != question?.id { answers = [:]; customAnswers = [:] }
            question = next
            error = ""
        } catch is CancellationError {
        } catch {
            self.error = describe(error, onUnauthorized: onUnauthorized)
        }
    }

    private func send() async {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        sending = true
        defer { sending = false }
        do {
            try await api.post(base + "/prompt", ["text": text])
            Haptics.tap()
            draft = ""
            idle = false
            items.append(TranscriptItem(id: "local-\(UUID().uuidString)", kind: .user, text: text))
            await refresh()
        } catch {
            self.error = describe(error, onUnauthorized: onUnauthorized)
        }
    }

    private func interrupt() async {
        do { try await api.post(base + "/interrupt"); Haptics.warning(); await refresh() }
        catch { self.error = describe(error, onUnauthorized: onUnauthorized) }
    }

    private func answerList(_ index: Int) -> [String] {
        let selected = Array(answers[index] ?? [])
        let typed = (customAnswers[index] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !typed.isEmpty else { return selected }
        let multiple = question?.items.indices.contains(index) == true && question!.items[index].multiple
        return multiple ? selected + [typed] : [typed]
    }

    private func answer(_ request: PendingQuestion) async {
        let id = JSON.pathSegment(request.id)
        let body = request.items.indices.map(answerList)
        do {
            try await api.post(base + "/question/\(id)/reply", ["answers": body])
            Haptics.success()
            question = nil
            answers = [:]
            customAnswers = [:]
            await refresh()
        }
        catch { self.error = describe(error, onUnauthorized: onUnauthorized) }
    }

    private func rejectQuestion(_ request: PendingQuestion) async {
        let id = JSON.pathSegment(request.id)
        do {
            try await api.post(base + "/question/\(id)/reject")
            Haptics.warning()
            question = nil
            answers = [:]
            customAnswers = [:]
            await refresh()
        }
        catch { self.error = describe(error, onUnauthorized: onUnauthorized) }
    }

    private func reply(_ request: PendingPermission, _ decision: String) async {
        let id = JSON.pathSegment(request.id)
        do {
            try await api.post(base + "/permission/\(id)/reply", ["decision": decision])
            decision == "reject" ? Haptics.warning() : Haptics.success()
            permission = nil
            await refresh()
        }
        catch { self.error = describe(error, onUnauthorized: onUnauthorized) }
    }
}

private struct MessageRow: View, Equatable {
    let item: TranscriptItem

    var body: some View {
        switch item.kind {
        case .user:
            HStack {
                Spacer(minLength: 40)
                Text(item.text)
                    .textSelection(.enabled)
                    .padding(10)
                    .background(Color.accentColor.opacity(0.15), in: RoundedRectangle(cornerRadius: 12))
            }
        case .assistant:
            MarkdownView(text: item.text).equatable()
        case .reasoning:
            DisclosureGroup("思考") { Text(item.text).font(.footnote).foregroundStyle(.secondary).textSelection(.enabled) }
                .font(.footnote)
        case .tool:
            Label(item.text, systemImage: "wrench.and.screwdriver").font(.caption.monospaced()).foregroundStyle(.secondary)
        case .notice:
            Label(item.text, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
        }
    }
}

// MARK: - Agent runs

struct AgentRun: Identifiable {
    let id: String
    let task: String
    let state: String
    let output: String
    let error: String?
    let waitingApproval: Bool

    init?(_ json: [String: Any]) {
        guard let id = JSON.string(json["id"]) else { return nil }
        self.id = id
        task = (json["task"] as? String) ?? (json["title"] as? String) ?? id
        state = (json["state"] as? String) ?? "unknown"
        output = (json["output"] as? String) ?? ""
        error = json["error"] as? String
        waitingApproval = json["pendingApproval"] != nil && !(json["pendingApproval"] is NSNull)
    }

    var isActive: Bool { ["starting", "running", "waiting_for_approval", "queued"].contains(state) }
}

struct AgentRunsView: View {
    let api: DevMoterAPI
    let onUnauthorized: () -> Void
    @State private var runs: [AgentRun] = []
    @State private var error = ""
    @State private var loading = true

    var body: some View {
        NavigationStack {
            List {
                if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red) }
                ForEach(runs) { run in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(run.task).lineLimit(2)
                            Spacer()
                            Text(stateLabel(run.state)).font(.caption).foregroundStyle(run.isActive ? Color.accentColor : .secondary)
                        }
                        if let failure = run.error { Text(failure).font(.caption).foregroundStyle(.red) }
                        if !run.output.isEmpty { Text(run.output).font(.caption).foregroundStyle(.secondary).lineLimit(4) }
                        if run.waitingApproval {
                            HStack {
                                Button("承認") { Task { await act(run, "approval", ["decision": "accept"]) } }.glassButton(prominent: true)
                                Button("却下", role: .destructive) { Task { await act(run, "approval", ["decision": "decline"]) } }.glassButton()
                            }.font(.footnote)
                        }
                    }
                    .swipeActions {
                        if run.isActive {
                            Button("停止", role: .destructive) { Task { await act(run, "cancel", [:]) } }
                        }
                    }
                }
            }
            .overlay { if loading && runs.isEmpty { ProgressView() } }
            .overlay {
                if !loading && runs.isEmpty && error.isEmpty {
                    ContentUnavailableView("エージェントの実行はありません", systemImage: "person.2")
                }
            }
            .offlineBanner(root: true)
            .navigationTitle("エージェント")
            .homeToolbar()
            .refreshable { await load() }
            .task {
                while !Task.isCancelled {
                    await load()
                    try? await Task.sleep(for: .seconds(runs.contains(where: \.isActive) ? 3 : 15))
                }
            }
        }
    }

    private func stateLabel(_ state: String) -> String {
        switch state {
        case "starting": return "開始中"
        case "running": return "実行中"
        case "waiting_for_approval": return "承認待ち"
        case "completed": return "完了"
        case "failed": return "失敗"
        case "cancelled", "canceled": return "停止"
        default: return state
        }
    }

    private func load() async {
        defer { loading = false }
        do {
            runs = JSON.list(try await api.get("/api/agent-runs"), key: "runs").compactMap(AgentRun.init)
            error = ""
        } catch is CancellationError {
        } catch {
            self.error = describe(error, onUnauthorized: onUnauthorized)
        }
    }

    private func act(_ run: AgentRun, _ action: String, _ body: [String: Any]) async {
        let id = JSON.pathSegment(run.id)
        do {
            try await api.post("/api/agent-runs/\(id)/\(action)", body)
            (body["decision"] as? String) == "accept" ? Haptics.success() : Haptics.warning()
            await load()
        }
        catch { self.error = describe(error, onUnauthorized: onUnauthorized) }
    }
}

// MARK: - Host

struct HostView: View {
    let api: DevMoterAPI
    let onUnauthorized: () -> Void
    @State private var health: [String: Any] = [:]
    @State private var projects: [[String: Any]] = []
    @State private var error = ""

    var body: some View {
        NavigationStack {
            List {
                if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red) }
                Section("サーバー") {
                    LabeledContent("接続先", value: api.profile.origin.host ?? "")
                    if let version = JSON.string(health["version"]) { LabeledContent("バージョン", value: version) }
                    if let backends = health["backends"] as? [String: Any] {
                        ForEach(backends.keys.sorted(), id: \.self) { key in
                            let online = ((backends[key] as? [String: Any])?["online"] as? Bool) ?? (backends[key] as? Bool) ?? false
                            LabeledContent(key, value: online ? "オンライン" : "オフライン")
                        }
                    }
                }
                if !projects.isEmpty {
                    Section("プロジェクト") {
                        ForEach(projects.indices, id: \.self) { index in
                            let project = projects[index]
                            let id = JSON.string(project["id"]) ?? ""
                            let name = (project["name"] as? String) ?? id
                            NavigationLink {
                                ProjectFilesView(api: api, projectId: id, title: name)
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(name)
                                    if let path = project["path"] as? String { Text(path).font(.caption.monospaced()).foregroundStyle(.secondary) }
                                }
                            }
                        }
                    }
                }
                Section {
                    Text("PC側でNode.js・OpenCode・ブラウザが動作し、このアプリはその操作だけを行います。").font(.footnote).foregroundStyle(.secondary)
                }
            }
            .offlineBanner(root: true)
            .navigationTitle("PC")
            .homeToolbar()
            .refreshable { await load() }
            .task { await load() }
        }
    }

    private func load() async {
        do {
            projects = JSON.list((try? await api.cachedGet("/api/projects"))?.json, key: "projects")
            health = (try await api.get("/api/health")) as? [String: Any] ?? [:]
            error = ""
        } catch is CancellationError {
        } catch {
            self.error = describe(error, onUnauthorized: onUnauthorized)
        }
    }
}

/// Offline strip under each screen's navigation bar (inside the stack so it never covers the bar).
private struct OfflineBanner: ViewModifier {
    let root: Bool
    @ObservedObject private var connectivity = Connectivity.shared

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .top, spacing: 0) {
                if connectivity.isOffline {
                    Label(connectivity.pathAvailable ? "PCに接続できません。保存済みの履歴とコードを表示しています。" : "オフラインです。保存済みの履歴とコードを表示しています。",
                          systemImage: "wifi.slash")
                        .font(.footnote)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .background(.bar)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            // A tab root's large title would be drawn behind the strip; collapse it while offline.
            .navigationBarTitleDisplayMode(root && connectivity.isOffline ? .inline : .automatic)
            .animation(.snappy, value: connectivity.isOffline)
    }
}

extension View {
    func offlineBanner(root: Bool = false) -> some View { modifier(OfflineBanner(root: root)) }
}
