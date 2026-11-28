import SwiftUI
import UIKit

/// A key on the command keyboard bar above the system keyboard.
struct BarKey: Identifiable {
    enum Action {
        case send(String)      // raw bytes straight to the terminal
        case insert(String)    // text into the field, at the cursor
        case control           // sticky Ctrl for the next typed letter
        case dismiss
    }
    let id = UUID()
    let title: String
    let accessibility: String
    let action: Action

    static let terminal: [BarKey] = [
        BarKey(title: "esc", accessibility: "エスケープ", action: .send("\u{1b}")),
        BarKey(title: "tab", accessibility: "タブ補完", action: .send("\t")),
        BarKey(title: "ctrl", accessibility: "コントロール", action: .control),
        BarKey(title: "^C", accessibility: "中断", action: .send("\u{03}")),
        BarKey(title: "↑", accessibility: "上", action: .send("\u{1b}[A")),
        BarKey(title: "↓", accessibility: "下", action: .send("\u{1b}[B")),
        BarKey(title: "←", accessibility: "左", action: .send("\u{1b}[D")),
        BarKey(title: "→", accessibility: "右", action: .send("\u{1b}[C")),
        BarKey(title: "|", accessibility: "パイプ", action: .insert("|")),
        BarKey(title: "~", accessibility: "チルダ", action: .insert("~")),
        BarKey(title: "/", accessibility: "スラッシュ", action: .insert("/")),
        BarKey(title: "-", accessibility: "ハイフン", action: .insert("-")),
        BarKey(title: "&&", accessibility: "かつ", action: .insert(" && ")),
        BarKey(title: ">", accessibility: "リダイレクト", action: .insert(">")),
        BarKey(title: "$", accessibility: "ドル", action: .insert("$")),
        BarKey(title: "^D", accessibility: "入力終了", action: .send("\u{04}")),
        BarKey(title: "^L", accessibility: "画面クリア", action: .send("\u{0c}")),
        BarKey(title: "⌄", accessibility: "キーボードを閉じる", action: .dismiss)
    ]

    static let code: [BarKey] = [
        BarKey(title: "tab", accessibility: "インデント", action: .insert("    ")),
        BarKey(title: "{", accessibility: "波括弧", action: .insert("{")),
        BarKey(title: "}", accessibility: "閉じ波括弧", action: .insert("}")),
        BarKey(title: "(", accessibility: "括弧", action: .insert("(")),
        BarKey(title: ")", accessibility: "閉じ括弧", action: .insert(")")),
        BarKey(title: "[", accessibility: "角括弧", action: .insert("[")),
        BarKey(title: "]", accessibility: "閉じ角括弧", action: .insert("]")),
        BarKey(title: "<", accessibility: "小なり", action: .insert("<")),
        BarKey(title: ">", accessibility: "大なり", action: .insert(">")),
        BarKey(title: "=", accessibility: "イコール", action: .insert("=")),
        BarKey(title: ";", accessibility: "セミコロン", action: .insert(";")),
        BarKey(title: "\"", accessibility: "ダブルクォート", action: .insert("\"")),
        BarKey(title: "'", accessibility: "シングルクォート", action: .insert("'")),
        BarKey(title: "`", accessibility: "バッククォート", action: .insert("`")),
        BarKey(title: "#", accessibility: "シャープ", action: .insert("#")),
        BarKey(title: "⌄", accessibility: "キーボードを閉じる", action: .dismiss)
    ]
}

/// UIKit accessory bar shared by the terminal input and the code editor. It sits on the
/// keyboard itself, so it tracks the keyboard frame and its keys never steal focus.
final class KeyboardBarView: UIInputView {
    var onKey: ((BarKey) -> Void)?
    private(set) var controlArmed = false { didSet { refreshControl() } }
    private var controlButton: UIButton?

    init(keys: [BarKey]) {
        super.init(frame: CGRect(x: 0, y: 0, width: 0, height: 44), inputViewStyle: .keyboard)
        allowsSelfSizing = true
        let scroll = UIScrollView()
        scroll.showsHorizontalScrollIndicator = false
        scroll.translatesAutoresizingMaskIntoConstraints = false
        let stack = UIStackView()
        stack.axis = .horizontal
        stack.spacing = 6
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(scroll)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            scroll.leadingAnchor.constraint(equalTo: leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: trailingAnchor),
            scroll.topAnchor.constraint(equalTo: topAnchor),
            scroll.bottomAnchor.constraint(equalTo: bottomAnchor),
            scroll.heightAnchor.constraint(equalToConstant: 44),
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 8),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -8),
            stack.centerYAnchor.constraint(equalTo: scroll.centerYAnchor),
            stack.heightAnchor.constraint(equalToConstant: 34)
        ])
        for key in keys {
            var config = UIButton.Configuration.gray()
            config.title = key.title
            config.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12)
            config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
                var attributes = incoming
                attributes.font = UIFont.monospacedSystemFont(ofSize: 15, weight: .medium)
                return attributes
            }
            let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in self?.press(key) })
            button.accessibilityLabel = key.accessibility
            button.widthAnchor.constraint(greaterThanOrEqualToConstant: 40).isActive = true
            if case .control = key.action { controlButton = button }
            stack.addArrangedSubview(button)
        }
    }

    required init?(coder: NSCoder) { nil }

    private func press(_ key: BarKey) {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        if case .control = key.action { controlArmed.toggle(); return }
        onKey?(key)
    }

    /// Consumes the armed Ctrl modifier: returns the control byte for `text` if Ctrl was armed.
    func consumeControl(for text: String) -> String? {
        guard controlArmed, let scalar = text.lowercased().unicodeScalars.first, text.count == 1 else { return nil }
        controlArmed = false
        switch scalar.value {
        case 0x61...0x7a: return String(UnicodeScalar(UInt8(scalar.value - 0x60)))
        case 0x5b: return "\u{1b}"
        case 0x5c: return "\u{1c}"
        case 0x5d: return "\u{1d}"
        case 0x20: return "\u{00}"
        default: return nil
        }
    }

    private func refreshControl() {
        guard let controlButton else { return }
        var config = controlArmed ? UIButton.Configuration.filled() : UIButton.Configuration.gray()
        config.title = "ctrl"
        config.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12)
        controlButton.configuration = config
        controlButton.accessibilityValue = controlArmed ? "オン" : "オフ"
    }
}

/// Keys above the keyboard while writing a prompt in a chat session.
struct PromptKeyBar: ToolbarContent {
    @Binding var draft: String
    var onScan: () -> Void

    var body: some ToolbarContent {
        ToolbarItemGroup(placement: .keyboard) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    key("/") { draft += "/" }
                    key("@") { draft += "@" }
                    key("`") { draft += "`" }
                    key("```") { draft += draft.isEmpty || draft.hasSuffix("\n") ? "```\n" : "\n```\n" }
                    key("改行") { draft += "\n" }
                    Button("画像から文字", systemImage: "text.viewfinder", action: onScan)
                        .labelStyle(.iconOnly)
                        .accessibilityLabel("スクリーンショットから文字を読み取る")
                    Button("消去", systemImage: "delete.left") { draft = "" }
                        .labelStyle(.iconOnly)
                        .disabled(draft.isEmpty)
                }
            }
            Button("完了") { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
        }
    }

    private func key(_ title: String, action: @escaping () -> Void) -> some View {
        Button(title) { Haptics.tap(); action() }
            .font(.body.monospaced())
            .buttonStyle(.bordered)
    }
}
