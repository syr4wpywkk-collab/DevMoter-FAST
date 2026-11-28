import SwiftTerm
import SwiftUI
import UIKit

/// Full VT100/xterm emulation (cursor addressing, alternate screen, scroll regions) for
/// full-screen programs such as vim, top and less. Fed from the same session stream.
struct VTTerminalView: UIViewRepresentable {
    @ObservedObject var session: TerminalSession

    func makeUIView(context: Context) -> TerminalView {
        let view = TerminalView(frame: .zero, font: .monospacedSystemFont(ofSize: 13, weight: .regular))
        view.nativeBackgroundColor = .black
        view.nativeForegroundColor = UIColor(white: 0.9, alpha: 1)
        view.terminalDelegate = context.coordinator
        view.feed(byteArray: session.history[...])
        session.vtSink = { [weak view] bytes in view?.feed(byteArray: bytes) }
        DispatchQueue.main.async { _ = view.becomeFirstResponder() }
        return view
    }

    func updateUIView(_ view: TerminalView, context: Context) {
        context.coordinator.session = session
    }

    static func dismantleUIView(_ view: TerminalView, coordinator: Coordinator) {
        MainActor.assumeIsolated { coordinator.session.vtSink = nil }
    }

    func makeCoordinator() -> Coordinator { Coordinator(session: session) }

    final class Coordinator: NSObject, TerminalViewDelegate {
        var session: TerminalSession
        init(session: TerminalSession) { self.session = session }

        func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
            MainActor.assumeIsolated { session.resize(cols: newCols, rows: newRows) }
        }

        func send(source: TerminalView, data: ArraySlice<UInt8>) {
            let text = String(decoding: data, as: UTF8.self)
            MainActor.assumeIsolated { session.send(text) }
        }

        func bell(source: TerminalView) {
            MainActor.assumeIsolated { Haptics.tap() }
        }

        func clipboardCopy(source: TerminalView, content: Data) {
            if let text = String(data: content, encoding: .utf8) { UIPasteboard.general.string = text }
        }

        // The PC side must never read the phone's clipboard (OSC 52 query).
        func clipboardRead(source: TerminalView) -> Data? { nil }

        func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
            guard let url = URL(string: link), url.scheme == "https" || url.scheme == "http" else { return }
            MainActor.assumeIsolated { UIApplication.shared.open(url) }
        }

        func setTerminalTitle(source: TerminalView, title: String) {}
        func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
        func scrolled(source: TerminalView, position: Double) {}
        func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
        func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    }
}
