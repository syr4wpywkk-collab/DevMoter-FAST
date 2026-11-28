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
        context.coordinator.view = view
        DispatchQueue.main.async { _ = view.becomeFirstResponder() }
        return view
    }

    func updateUIView(_ view: TerminalView, context: Context) {
        context.coordinator.session = session
    }

    static func dismantleUIView(_ view: TerminalView, coordinator: Coordinator) {
        // SwiftTerm's CADisplayLink retains the view until it is invalidated.
        view.updateUiClosed()
        MainActor.assumeIsolated { coordinator.session.vtSink = nil }
    }

    func makeCoordinator() -> Coordinator { Coordinator(session: session) }

    final class Coordinator: NSObject, TerminalViewDelegate {
        var session: TerminalSession
        weak var view: TerminalView?
        private var replayed = false
        private var replaying = false
        init(session: TerminalSession) { self.session = session }

        func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
            MainActor.assumeIsolated {
                session.resize(cols: newCols, rows: newRows)
                if !replayed, newCols >= 20, newRows >= 5 { replayHistory() }
            }
        }

        /// Rebuild the screen once the view has its real size, so wrapped history is not lost.
        /// Replies to queries in old output (cursor position, device attributes) would land in
        /// the current shell, so they are dropped while replaying.
        @MainActor
        private func replayHistory() {
            guard let view else { return }
            replayed = true
            replaying = true
            view.feed(byteArray: session.history[...])
            replaying = false
            session.vtSink = { [weak view] bytes in view?.feed(byteArray: bytes) }
        }

        func send(source: TerminalView, data: ArraySlice<UInt8>) {
            guard !replaying else { return }
            let text = String(decoding: data, as: UTF8.self)
            MainActor.assumeIsolated { session.send(text) }
        }

        func bell(source: TerminalView) {
            MainActor.assumeIsolated { Haptics.tap() }
        }

        // OSC 52 comes from whatever the PC prints (logs, remote files): never let it
        // overwrite or read the phone's clipboard. Selecting text and copying still works.
        func clipboardCopy(source: TerminalView, content: Data) {}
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
