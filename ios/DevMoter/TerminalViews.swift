import SwiftUI
import UIKit

// MARK: - Text renderer (TextKit, selectable scrollback)

/// Native scrollback renderer: appends only what changed to the text storage instead of
/// re-laying out the whole log, so thousands of lines stay smooth.
struct TerminalTextView: UIViewRepresentable {
    @ObservedObject var session: TerminalSession

    func makeUIView(context: Context) -> UITextView {
        let view = SizingTextView(usingTextLayoutManager: true)
        view.onLayout = { [weak session] cols, rows in session?.resize(cols: cols, rows: rows) }
        view.isEditable = false
        view.isSelectable = true
        view.backgroundColor = TerminalTheme.background
        view.textContainerInset = UIEdgeInsets(top: 8, left: 8, bottom: 8, right: 8)
        view.alwaysBounceVertical = true
        view.delegate = context.coordinator
        view.dataDetectorTypes = []
        view.accessibilityLabel = "ターミナル出力"
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.render(session.buffer, into: view)
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, UITextViewDelegate {
        private var generation = -1
        private var dropped = 0
        private var lengths: [Int] = []

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            guard let view = scrollView as? SizingTextView, !view.isAdjusting,
                  view.isTracking || view.isDecelerating || UIAccessibility.isVoiceOverRunning else { return }
            view.noteUserScroll()
        }

        func render(_ buffer: TerminalBuffer, into view: UITextView) {
            let storage = view.textStorage
            let nearBottom = (view as? SizingTextView)?.followsTail
                ?? (view.contentOffset.y + view.bounds.height >= view.contentSize.height - 48)
            storage.beginEditing()
            if generation != buffer.generation || buffer.dropped - dropped >= lengths.count {
                storage.setAttributedString(NSAttributedString())
                (view as? SizingTextView)?.resumeFollowing()
                lengths = []
                generation = buffer.generation
                dropped = buffer.dropped
            } else if buffer.dropped > dropped {
                let count = buffer.dropped - dropped
                let length = lengths.prefix(count).reduce(0, +)
                storage.deleteCharacters(in: NSRange(location: 0, length: length))
                (view as? SizingTextView)?.shiftAnchor(by: -length)
                lengths.removeFirst(count)
                dropped = buffer.dropped
            }
            let start = max(lengths.count - 1, 0)
            let offset = lengths.prefix(start).reduce(0, +)
            storage.deleteCharacters(in: NSRange(location: offset, length: storage.length - offset))
            lengths.removeSubrange(start...)
            let tail = NSMutableAttributedString()
            for index in start..<buffer.lines.count {
                let line = NSMutableAttributedString(attributedString: TerminalTheme.attributed(buffer.lines[index]))
                if index < buffer.lines.count - 1 {
                    line.append(NSAttributedString(string: "\n", attributes: TerminalTheme.attributes(TermStyle())))
                }
                lengths.append(line.length)
                tail.append(line)
            }
            storage.append(tail)
            storage.endEditing()
            if nearBottom || (view as? SizingTextView)?.followsTail == true {
                view.layoutIfNeeded()
                (view as? SizingTextView)?.scrollToTail()
            }
        }
    }
}

/// Reports how many terminal cells fit so the PC's PTY wraps at the visible width, and keeps
/// the reading position (latest output, or where the user scrolled to) across rotation and
/// keyboard changes.
final class SizingTextView: UITextView {
    var onLayout: ((Int, Int) -> Void)?
    private(set) var followsTail = true
    private(set) var isAdjusting = false
    private var anchor: Int?
    private var lastSize = CGSize.zero
    private static let cell = ("M" as NSString).size(withAttributes: [.font: TerminalTheme.regular])

    func noteUserScroll() {
        followsTail = contentOffset.y + bounds.height >= contentSize.height - 48
        let top = CGPoint(x: textContainerInset.left, y: contentOffset.y + textContainerInset.top)
        anchor = followsTail ? nil : closestPosition(to: top).map { offset(from: beginningOfDocument, to: $0) }
    }

    /// After the screen is cleared there is no history left to read; follow new output again.
    func resumeFollowing() {
        followsTail = true
        anchor = nil
    }

    /// Scrollback trimmed from the top shifts every character offset.
    func shiftAnchor(by delta: Int) {
        guard let current = anchor else { return }
        let shifted = current + delta
        anchor = max(0, shifted)
    }

    func scrollToTail() {
        adjust {
            // TextKit 2 only estimates the height of text it has not laid out yet, so let it
            // lay out the end first; otherwise "bottom" lands somewhere in old output.
            scrollRangeToVisible(NSRange(location: textStorage.length, length: 0))
            // Each layout pass refines the height estimate around the new offset; repeat until it settles.
            for _ in 0..<4 {
                let bottom = max(-adjustedContentInset.top, contentSize.height - bounds.height + adjustedContentInset.bottom)
                guard abs(bottom - contentOffset.y) > 0.5 else { break }
                setContentOffset(CGPoint(x: 0, y: bottom), animated: false)
                layoutIfNeeded()
            }
        }
    }

    private func adjust(_ body: () -> Void) {
        isAdjusting = true
        body()
        isAdjusting = false
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        NotificationCenter.default.removeObserver(self)
        guard window != nil else { return }
        // The keyboard resizes the view in an animation; settle on the tail once it ends.
        for name in [UIResponder.keyboardDidShowNotification, UIResponder.keyboardDidHideNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(keyboardSettled), name: name, object: nil)
        }
    }

    @objc private func keyboardSettled() {
        if followsTail { scrollToTail() }
    }

    override func adjustedContentInsetDidChange() {
        super.adjustedContentInsetDidChange()
        if followsTail { scrollToTail() }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.size != lastSize, !isAdjusting {
            lastSize = bounds.size
            restorePosition()
        }
        let width = bounds.width - textContainerInset.left - textContainerInset.right - textContainer.lineFragmentPadding * 2
        let height = bounds.height - textContainerInset.top - textContainerInset.bottom
        guard width > 0, height > 0 else { return }
        let cols = Int(width / Self.cell.width), rows = Int(height / TerminalTheme.regular.lineHeight)
        MainActor.assumeIsolated { onLayout?(cols, rows) }
    }

    private func restorePosition() {
        // TextKit 2 estimates unlaid-out text; lay it out so offsets match the new width.
        if let layout = textLayoutManager { layout.ensureLayout(for: layout.documentRange) }
        if followsTail {
            scrollToTail()
            // The keyboard animates the frame; settle on the final layout as well.
            DispatchQueue.main.async { [weak self] in
                if self?.followsTail == true { self?.scrollToTail() }
            }
        } else if let anchor, let position = position(from: beginningOfDocument, offset: anchor) {
            let y = caretRect(for: position).minY - textContainerInset.top
            adjust { setContentOffset(CGPoint(x: 0, y: max(-adjustedContentInset.top, y)), animated: false) }
        }
    }
}

// MARK: - Metal renderer (GPU-composited screen)

/// Draws only the visible rows with Canvas and rasterises them through Metal (`drawingGroup`),
/// so very large or fast-scrolling output costs one GPU pass per frame. Drag to scroll back.
struct MetalTerminalView: View {
    @ObservedObject var session: TerminalSession
    @State private var scrollback = 0
    @State private var dragStart = 0
    private let lineHeight: CGFloat = 16
    private let font = Font.system(size: TerminalTheme.fontSize, design: .monospaced)

    var body: some View {
        GeometryReader { proxy in
            let rows = max(1, Int((proxy.size.height - 16) / lineHeight))
            let lines = session.buffer.lines
            let end = max(0, lines.count - scrollback)
            let visible = Array(lines[max(0, end - rows)..<end])
            Canvas(rendersAsynchronously: true) { context, _ in
                for (row, line) in visible.enumerated() {
                    var x: CGFloat = 8
                    let y = 8 + CGFloat(row) * lineHeight
                    for run in line {
                        let color = Color(uiColor: run.style.foreground?.uiColor ?? TerminalTheme.foreground)
                        let text = context.resolve(Text(run.text).font(font).fontWeight(run.style.bold ? .bold : .regular).foregroundStyle(color))
                        let size = text.measure(in: CGSize(width: .infinity, height: lineHeight))
                        context.draw(text, at: CGPoint(x: x, y: y), anchor: .topLeading)
                        x += size.width
                    }
                }
            }
            .drawingGroup(opaque: true)
            .background(Color(uiColor: TerminalTheme.background))
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 4)
                    .onChanged { value in
                        if value.translation == .zero { dragStart = scrollback }
                        let delta = Int(value.translation.height / lineHeight)
                        scrollback = max(0, min(lines.count - rows, dragStart + delta))
                    }
                    .onEnded { _ in dragStart = scrollback }
            )
            .overlay(alignment: .bottomTrailing) {
                if scrollback > 0 {
                    Button("最新へ", systemImage: "arrow.down.to.line") { scrollback = 0; dragStart = 0 }
                        .buttonStyle(.borderedProminent)
                        .padding(8)
                }
            }
            .accessibilityElement()
            .accessibilityLabel("ターミナル出力")
            .accessibilityValue(visible.suffix(3).map { $0.map(\.text).joined() }.joined(separator: "\n"))
            .onChange(of: proxy.size) { _, size in session.resize(cols: Int((size.width - 16) / 7.8), rows: rows) }
            .onAppear { session.resize(cols: Int((proxy.size.width - 16) / 7.8), rows: rows) }
        }
    }
}

// MARK: - Input

/// Command line with the keyboard bar. Line mode edits locally (IME works) and sends on return;
/// key mode forwards every keystroke for full-screen programs such as vim or top.
struct TerminalInputField: UIViewRepresentable {
    let session: TerminalSession
    @Binding var keyMode: Bool

    func makeUIView(context: Context) -> UITextField {
        let field = UITextField()
        field.font = UIFont.monospacedSystemFont(ofSize: 15, weight: .regular)
        field.autocorrectionType = .no
        field.autocapitalizationType = .none
        field.spellCheckingType = .no
        field.smartQuotesType = .no
        field.smartDashesType = .no
        field.smartInsertDeleteType = .no
        field.returnKeyType = .send
        field.borderStyle = .none
        field.placeholder = "コマンド"
        field.accessibilityLabel = "ターミナル入力"
        field.delegate = context.coordinator
        let bar = KeyboardBarView(keys: BarKey.terminal)
        bar.onKey = { [weak field, coordinator = context.coordinator] key in coordinator.handle(key, field: field) }
        field.inputAccessoryView = bar
        context.coordinator.bar = bar
        return field
    }

    func updateUIView(_ field: UITextField, context: Context) {
        context.coordinator.parent = self
        field.placeholder = keyMode ? "キー入力モード" : "コマンド"
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UITextFieldDelegate {
        var parent: TerminalInputField
        weak var bar: KeyboardBarView?
        init(_ parent: TerminalInputField) { self.parent = parent }

        @MainActor
        func handle(_ key: BarKey, field: UITextField?) {
            switch key.action {
            case .send(let bytes):
                if bytes == "\u{03}", !parent.keyMode { field?.text = "" }
                syncLine(field)
                parent.session.send(bytes)
            case .insert(let text):
                if parent.keyMode { parent.session.send(text) } else { field?.insertText(text) }
            case .dismiss: field?.resignFirstResponder()
            case .control: break
            }
        }

        /// Line mode edits locally; before keys that act on the remote line (Tab completion,
        /// history arrows, Ctrl combos) hand the typed text to the shell so both sides agree.
        @MainActor
        private func syncLine(_ field: UITextField?) {
            guard !parent.keyMode, let field, let text = field.text, !text.isEmpty else { return }
            parent.session.send(text)
            field.text = ""
        }

        func textField(_ field: UITextField, shouldChangeCharactersIn range: NSRange, replacementString string: String) -> Bool {
            MainActor.assumeIsolated {
                if let control = bar?.consumeControl(for: string) {
                    if control == "\u{03}", !parent.keyMode { field.text = "" }
                    syncLine(field)
                    parent.session.send(control)
                    return false
                }
                guard parent.keyMode else { return true }
                parent.session.send(string.isEmpty ? "\u{7f}" : string.replacingOccurrences(of: "\n", with: "\r"))
                return false
            }
        }

        func textFieldShouldReturn(_ field: UITextField) -> Bool {
            MainActor.assumeIsolated {
                let line = parent.keyMode ? "" : (field.text ?? "")
                parent.session.send(line + "\r")
                field.text = ""
                Haptics.tap()
            }
            return false
        }
    }
}

// MARK: - Screens

struct TerminalScreen: View {
    @StateObject var session: TerminalSession
    @AppStorage("terminal.metal") private var metal = false
    @AppStorage("terminal.vt") private var vt = false
    @State private var keyMode = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            Group {
                if fullScreen { VTTerminalView(session: session) }
                else if metal { MetalTerminalView(session: session) } else { TerminalTextView(session: session) }
            }
            .overlay(alignment: .top) { statusBanner }
            if !fullScreen {
                Divider()
                HStack(spacing: 8) {
                    Text(keyMode ? "⌨" : "$").font(.body.monospaced()).foregroundStyle(.secondary)
                    TerminalInputField(session: session, keyMode: $keyMode)
                        .frame(height: 36)
                }
                .padding(.horizontal)
                .padding(.vertical, 4)
                .background(.bar)
            }
        }
        .background(Color(uiColor: TerminalTheme.background).ignoresSafeArea())
        .offlineBanner()
        .navigationTitle(session.title)
        .navigationBarTitleDisplayMode(.inline)
        // toolbarColorScheme only takes effect over a visible bar background.
        .toolbarBackground(Color(uiColor: TerminalTheme.background), for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbarColorScheme(.dark, for: .navigationBar)
        .toolbar {
            // iOS 26 can drop the inline title after rotation; draw it explicitly.
            ToolbarItem(placement: .principal) {
                Text(session.title).font(.headline).lineLimit(1).foregroundStyle(.white)
            }
            ToolbarItem(placement: .primaryAction) {
                Menu("表示", systemImage: "ellipsis.circle") {
                    Toggle("全画面ターミナル（VT）", systemImage: "rectangle.inset.filled", isOn: $vt)
                    Toggle("キー入力モード", systemImage: "keyboard", isOn: $keyMode).disabled(fullScreen)
                    Toggle("Metal描画", systemImage: "cpu", isOn: $metal).disabled(fullScreen)
                    Button("出力をコピー", systemImage: "doc.on.doc") { UIPasteboard.general.string = session.buffer.plainText }
                    Button("ターミナルを終了", systemImage: "xmark.octagon", role: .destructive) {
                        Task { await session.terminate(); dismiss() }
                    }
                }
            }
        }
        .onAppear { session.start() }
        .onDisappear { session.stop() }
    }

    /// vim/top/less switch to the alternate screen; show them with full VT emulation.
    private var fullScreen: Bool { vt || session.alternateScreen }

    @ViewBuilder
    private var statusBanner: some View {
        switch session.phase {
        case .live: EmptyView()
        case .connecting: banner("接続中…", color: .secondary)
        case .reconnecting(let attempt): banner("再接続中… (\(attempt))", color: .orange)
        case .closed(let reason): banner(reason, color: .red)
        }
    }

    private func banner(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(color)
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
            .background(.regularMaterial, in: Capsule())
            .padding(.top, 8)
    }
}

struct TerminalHomeView: View {
    let api: DevMoterAPI
    let onUnauthorized: () -> Void
    @State private var projects: [[String: Any]] = []
    @State private var kept: [[String: Any]] = []
    @State private var persistent = false
    @State private var opening: String?
    @State private var error = ""
    @State private var path: [TerminalRoute] = []

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red) }
                Section {
                    Toggle("tmuxで保持する", isOn: $persistent)
                } footer: {
                    Text("保持するとアプリを閉じてもPC側でシェルが残ります。PCにtmuxが必要です。")
                }
                if !kept.isEmpty {
                    Section("保持中のターミナル") {
                        ForEach(kept.indices, id: \.self) { index in
                            let item = kept[index]
                            let id = JSON.string(item["id"]) ?? ""
                            let title = (item["projectName"] as? String) ?? (item["name"] as? String) ?? "ターミナル"
                            Button {
                                Task { await reattach(id: id, title: title) }
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(title).foregroundStyle(.primary)
                                    Text((item["name"] as? String) ?? id).font(.caption.monospaced()).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
                Section("プロジェクトで開く") {
                    ForEach(projects.indices, id: \.self) { index in
                        let project = projects[index]
                        let id = JSON.string(project["id"]) ?? ""
                        Button {
                            Task { await open(projectId: id) }
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text((project["name"] as? String) ?? id).foregroundStyle(.primary)
                                    if let path = project["path"] as? String {
                                        Text(path).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
                                    }
                                }
                                Spacer()
                                if opening == id { ProgressView().controlSize(.small) }
                            }
                        }
                        .disabled(opening != nil || (project["available"] as? Bool) == false)
                    }
                }
            }
            .overlay {
                if projects.isEmpty && error.isEmpty { ContentUnavailableView("プロジェクトがありません", systemImage: "folder") }
            }
            .offlineBanner(root: true)
            .navigationTitle("ターミナル")
            .navigationDestination(for: TerminalRoute.self) { TerminalScreen(session: $0.session) }
            .refreshable { await load() }
            .task { await load() }
            .onChange(of: path) { old, new in
                // A one-off shell closes when its screen is popped; tmux-kept ones stay for reattach.
                for route in old where !new.contains(route) && !route.session.persistent {
                    Task { await route.session.terminate() }
                }
                if new.count < old.count { Task { await load() } }
            }
        }
    }

    private func reattach(id: String, title: String) async {
        do {
            _ = try await api.post("/api/terminal/sessions/" + JSON.pathSegment(id) + "/claim", [:],
                                   headers: ["x-devmoter-terminal-entry": "explicit"])
            path.append(TerminalRoute(session: TerminalSession(api: api, id: id, title: title, token: nil, persistent: true)))
        } catch let failure as APIError {
            await load()
            if failure.isUnauthorized { onUnauthorized() }
            error = failure.message
        } catch {
            await load()
            self.error = error.localizedDescription
        }
    }

    private func load() async {
        do {
            projects = JSON.list(try await api.cachedGet("/api/projects").json, key: "projects")
            kept = JSON.list(try? await api.get("/api/terminal/sessions"), key: "sessions")
                .filter { ($0["persistent"] as? Bool) == true && ($0["closed"] as? Bool) != true }
            error = ""
        } catch is CancellationError {
        } catch let failure as APIError {
            if failure.isUnauthorized { onUnauthorized() }
            error = failure.message
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func open(projectId: String) async {
        opening = projectId
        defer { opening = nil }
        do {
            let session = try await TerminalSession.create(api: api, projectId: projectId, persistent: persistent)
            Haptics.success()
            path.append(TerminalRoute(session: session))
        } catch let failure as APIError {
            Haptics.error()
            if failure.isUnauthorized { onUnauthorized() }
            error = failure.status == 501 ? "PCでtmuxが使えないため保持できません。保持をオフにしてください。" : failure.message
        } catch {
            self.error = error.localizedDescription
        }
    }
}

struct TerminalRoute: Hashable {
    let session: TerminalSession
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.session === rhs.session }
    func hash(into hasher: inout Hasher) { hasher.combine(ObjectIdentifier(session)) }
}
