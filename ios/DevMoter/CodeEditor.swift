import SwiftUI
import UIKit

// MARK: - Editor

/// TextKit code view: monospaced, no autocorrect/smart punctuation, code keys above the
/// keyboard and lightweight syntax colouring applied off the typing path.
struct CodeTextView: UIViewRepresentable {
    @Binding var text: String
    let language: String
    let editable: Bool

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView(usingTextLayoutManager: true)
        view.font = Syntax.font
        view.autocorrectionType = .no
        view.autocapitalizationType = .none
        view.spellCheckingType = .no
        view.smartQuotesType = .no
        view.smartDashesType = .no
        view.smartInsertDeleteType = .no
        view.keyboardDismissMode = .interactive
        view.alwaysBounceVertical = true
        view.textContainerInset = UIEdgeInsets(top: 12, left: 8, bottom: 12, right: 8)
        view.delegate = context.coordinator
        let bar = KeyboardBarView(keys: BarKey.code)
        bar.onKey = { [weak view] key in
            switch key.action {
            case .insert(let snippet): if view?.isEditable == true { view?.insertText(snippet) }
            case .dismiss: view?.resignFirstResponder()
            default: break
            }
        }
        context.coordinator.bar = bar
        view.inputAccessoryView = editable ? bar : nil
        view.text = text
        context.coordinator.highlight(view)
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.parent = self
        if view.isEditable != editable {
            view.isEditable = editable
            view.inputAccessoryView = editable ? context.coordinator.bar : nil
            view.reloadInputViews()
        }
        if view.text != text {
            view.text = text
            context.coordinator.highlight(view)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: CodeTextView
        var bar: KeyboardBarView?
        private var pending: DispatchWorkItem?
        init(_ parent: CodeTextView) { self.parent = parent }

        func textViewDidChange(_ view: UITextView) {
            parent.text = view.text
            pending?.cancel()
            let work = DispatchWorkItem { [weak self, weak view] in if let view { self?.highlight(view) } }
            pending = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
        }

        /// Keeps indentation on return.
        func textView(_ view: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            guard text == "\n" else { return true }
            let content = view.text as NSString
            let lineRange = content.lineRange(for: NSRange(location: range.location, length: 0))
            let line = content.substring(with: lineRange)
            let indent = line.prefix { $0 == " " || $0 == "\t" }
            view.insertText("\n" + indent)
            return false
        }

        func highlight(_ view: UITextView) {
            let storage = view.textStorage
            guard storage.length <= 200_000 else { return }
            let selection = view.selectedRange
            storage.beginEditing()
            Syntax.apply(to: storage, language: parent.language)
            storage.endEditing()
            view.selectedRange = selection
        }
    }
}

enum Syntax {
    static let font = UIFont.monospacedSystemFont(ofSize: 14, weight: .regular)
    private static let keywords = ["func", "let", "var", "if", "else", "for", "while", "return", "import", "struct", "class", "enum",
                                   "case", "switch", "guard", "const", "function", "async", "await", "export", "from", "def",
                                   "true", "false", "nil", "null", "undefined", "try", "catch", "throw", "new", "self", "this",
                                   "interface", "type", "extends", "implements", "public", "private", "static", "in", "of", "do"]
    private static let rules: [(NSRegularExpression, UIColor)] = [
        (try! NSRegularExpression(pattern: "\\b(" + keywords.joined(separator: "|") + ")\\b"), .systemPink),
        (try! NSRegularExpression(pattern: "\\b\\d+(\\.\\d+)?\\b"), .systemOrange),
        (try! NSRegularExpression(pattern: "\"(\\\\.|[^\"\\\\\\n])*\"|'(\\\\.|[^'\\\\\\n])*'|`[^`]*`"), .systemGreen),
        (try! NSRegularExpression(pattern: "//[^\\n]*|#(?!include)[^\\n]*|/\\*[\\s\\S]*?\\*/", options: []), .systemGray)
    ]
    private static let markdownRules: [(NSRegularExpression, UIColor)] = [
        (try! NSRegularExpression(pattern: "^#{1,6} .*$", options: .anchorsMatchLines), .systemBlue),
        (try! NSRegularExpression(pattern: "`[^`\\n]+`|^```.*$", options: .anchorsMatchLines), .systemGreen),
        (try! NSRegularExpression(pattern: "^\\s*([-*+]|\\d+\\.) ", options: .anchorsMatchLines), .systemOrange)
    ]

    static func apply(to storage: NSTextStorage, language: String) {
        let full = NSRange(location: 0, length: storage.length)
        storage.setAttributes([.font: font, .foregroundColor: UIColor.label], range: full)
        let lower = language.lowercased()
        if ["text", "plaintext", ""].contains(lower) { return }
        let set = lower == "markdown" ? markdownRules : rules
        let string = storage.string
        for (regex, color) in set {
            for match in regex.matches(in: string, range: full) {
                storage.addAttribute(.foregroundColor, value: color, range: match.range)
            }
        }
    }
}

// MARK: - Files

struct ProjectFilesView: View {
    let api: DevMoterAPI
    let projectId: String
    let title: String
    var path = ""
    @State private var entries: [[String: Any]] = []
    @State private var cachedAt: Date?
    @State private var error = ""
    @State private var loading = true

    private var endpoint: String {
        var components = URLComponents()
        components.path = "/api/projects/\(JSON.pathSegment(projectId))/files"
        components.queryItems = [URLQueryItem(name: "path", value: path)]
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return components.string ?? ""
    }

    var body: some View {
        List {
            if let cachedAt { OfflineNote(date: cachedAt) }
            if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red) }
            ForEach(entries.indices, id: \.self) { index in
                let entry = entries[index]
                let name = (entry["name"] as? String) ?? ""
                let entryPath = (entry["path"] as? String) ?? name
                if entry["kind"] as? String == "directory" {
                    NavigationLink {
                        ProjectFilesView(api: api, projectId: projectId, title: name, path: entryPath)
                    } label: { Label(name, systemImage: "folder") }
                } else if entry["previewable"] as? Bool == true && entry["kind"] as? String == "text" {
                    NavigationLink {
                        CodeFileView(api: api, projectId: projectId, path: entryPath)
                    } label: { Label(name, systemImage: "doc.text") }
                } else {
                    Label(name, systemImage: "doc").foregroundStyle(.secondary)
                }
            }
        }
        .overlay { if loading && entries.isEmpty { ProgressView() } }
        .offlineBanner()
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
    }

    private static func entries(_ json: Any) -> [[String: Any]] {
        JSON.list((json as? [String: Any])?["browser"], key: "entries")
    }

    private func load() async {
        defer { loading = false }
        if entries.isEmpty, let cached = api.cached(endpoint) { entries = Self.entries(cached) }
        do {
            let result = try await api.cachedGet(endpoint)
            entries = Self.entries(result.json)
            cachedAt = result.cachedAt
            error = ""
        } catch is CancellationError {
        } catch let failure as APIError {
            error = failure.message
        } catch {
            self.error = error.localizedDescription
        }
    }
}

struct CodeFileView: View {
    let api: DevMoterAPI
    let projectId: String
    let path: String
    @State private var text = ""
    @State private var saved = ""
    @State private var language = "text"
    @State private var cachedAt: Date?
    @State private var error = ""
    @State private var saving = false
    @State private var loaded = false

    /// The PC only accepts writes to Markdown files; other code opens read-only.
    private var writable: Bool { ["md", "markdown"].contains((path as NSString).pathExtension.lowercased()) && cachedAt == nil }

    private var endpoint: String {
        var components = URLComponents()
        components.path = "/api/projects/\(JSON.pathSegment(projectId))/preview"
        components.queryItems = [URLQueryItem(name: "path", value: path)]
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return components.string ?? ""
    }

    var body: some View {
        VStack(spacing: 0) {
            if let cachedAt { OfflineNote(date: cachedAt).padding(.horizontal).padding(.vertical, 4) }
            if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red).padding(.horizontal) }
            CodeTextView(text: $text, language: language, editable: writable)
                .overlay { if !loaded { ProgressView() } }
        }
        .offlineBanner()
        .navigationTitle((path as NSString).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if writable {
                ToolbarItem(placement: .primaryAction) {
                    Button("保存") { Task { await save() } }.disabled(saving || text == saved)
                }
            }
            ToolbarItem(placement: .secondaryAction) {
                Button("コピー", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
            }
        }
        .task { await load() }
    }

    private func load() async {
        defer { loaded = true }
        if let cached = (api.cached(endpoint) as? [String: Any])?["preview"] as? [String: Any] { apply(cached) }
        do {
            let result = try await api.cachedGet(endpoint)
            if let json = (result.json as? [String: Any])?["preview"] as? [String: Any] { apply(json) }
            cachedAt = result.cachedAt
            error = ""
        } catch let failure as APIError {
            error = failure.message
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func apply(_ json: [String: Any]) {
        guard json["kind"] as? String == "text" else {
            error = "このファイルはプレビューできません。"
            return
        }
        let content = (json["content"] as? String) ?? ""
        if text == saved { text = content }
        saved = content
        language = (json["language"] as? String) ?? "text"
    }

    private func save() async {
        saving = true
        defer { saving = false }
        let submitted = text
        do {
            try await api.put("/api/projects/\(JSON.pathSegment(projectId))/file", ["path": path, "content": submitted])
            saved = submitted
            if var preview = (api.cached(endpoint) as? [String: Any])?["preview"] as? [String: Any] {
                preview["content"] = submitted
                api.updateCache(endpoint, with: ["preview": preview])
            }
            Haptics.success()
        } catch let failure as APIError {
            Haptics.error()
            error = failure.message
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// Shown when a screen is drawn from the on-device cache instead of the PC.
struct OfflineNote: View {
    let date: Date
    var body: some View {
        Label {
            Text("オフライン表示（\(date.formatted(.relative(presentation: .named)))に保存）")
        } icon: {
            Image(systemName: "icloud.slash")
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
    }
}
