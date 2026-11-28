import SwiftUI
import VisionKit
import AVFoundation

struct HomeView: View {
    @EnvironmentObject private var store: ProfileStore
    @State private var openProfile: ConnectionProfile?
    @State private var showScanner = false
    @State private var pairing: PairingLink?
    @State private var connectedProfile: ConnectionProfile?
    @State private var error = ""

    var body: some View {
        NavigationStack {
            List {
                if !store.profiles.isEmpty {
                    Section("接続済みのPC") {
                        ForEach(store.profiles) { profile in
                            Button { Haptics.tap(); openProfile = profile } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(profile.name).foregroundStyle(.primary)
                                        Text(profile.origin.absoluteString).font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                                }
                            }
                        }
                        .onDelete { store.remove(at: $0) }
                    }
                }

                Section {
                    Button { Haptics.tap(); requestScanner() } label: {
                        Label("QRコードを読み取る", systemImage: "qrcode.viewfinder")
                            .font(.headline)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 6)
                    }
                    .glassButton(prominent: true)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                    if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red) }
                } header: {
                    Text("QRで接続")
                } footer: {
                    Text("接続はPCが表示するQRコードからのみ行えます。")
                }

                Section("PCでQRコードを表示する手順") {
                    Step(number: 1, text: "PCでDevMoterサーバーを起動し、HTTPSの公開URL（例: Tailscale Serve の https://<PC名>.<tailnet>.ts.net）を用意します。")
                    Step(number: 2, text: "同じPCのターミナルで次を実行します。", code: "devmoter connect --origin https://<PC名>.<tailnet>.ts.net")
                    Step(number: 3, text: "ターミナルにQRコードが表示されます（有効期限5分）。上の「QRコードを読み取る」で読み取ります。")
                    Step(number: 4, text: "iPhoneに表示された6桁の確認コードを、PCのターミナルに入力して承認します。")
                    Step(number: 5, text: "承認されると接続先が保存され、次回からは一覧から開けます。")
                }
            }
            .navigationTitle("DevMoter")
            .fullScreenCover(item: $openProfile) { ServerRootView(profile: $0) }
            .sheet(isPresented: $showScanner) {
                NavigationStack {
                    PairingScanner(onCode: { raw in
                        showScanner = false
                        if let link = PairingLink.parse(raw) { Haptics.success(); error = ""; pairing = link }
                    }, onFailure: {
                        showScanner = false
                        Haptics.error()
                        error = "QRコードを読み取れませんでした。"
                    })
                    .ignoresSafeArea()
                    .navigationTitle("PCのQRコードを読み取る")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { showScanner = false } } }
                }
            }
            .sheet(item: $pairing, onDismiss: {
                if let profile = connectedProfile { connectedProfile = nil; openProfile = profile }
            }) { link in
                PairingView(link: link) { origin, cookies in
                    let profile = store.upsert(origin: origin)
                    CookieVault.save(cookies, profile: profile.id)
                    connectedProfile = profile
                    pairing = nil
                } onCancel: { pairing = nil }
                .interactiveDismissDisabled()
            }
        }
    }

    private func requestScanner() {
        guard DataScannerViewController.isSupported else {
            error = "この端末はカメラでのQR読み取りに対応していません。"; return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            if DataScannerViewController.isAvailable { showScanner = true } else { error = "カメラを利用できません。" }
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { allowed in
                DispatchQueue.main.async {
                    if allowed && DataScannerViewController.isAvailable { showScanner = true }
                    else { error = "カメラを利用できません。" }
                }
            }
        default:
            error = "設定アプリでDevMoterのカメラ権限を許可してください。"
        }
    }
}

extension PairingLink: Identifiable { var id: String { token } }

private struct Step: View {
    let number: Int
    let text: String
    var code: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("\(number)").font(.subheadline.monospacedDigit().bold()).foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 6) {
                Text(text).font(.subheadline)
                if let code {
                    Text(code)
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .glassSurface(cornerRadius: 8)
                }
            }
        }
        .padding(.vertical, 2)
    }
}

/// Runs the phone half of the host pairing: begin -> show the code -> poll redeem until the PC approves.
struct PairingView: View {
    let link: PairingLink
    let onConnected: (URL, [HTTPCookie]) -> Void
    let onCancel: () -> Void
    @State private var code = ""
    @State private var status = "PCに接続しています…"
    @State private var failed = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                Text(link.origin.host ?? "").font(.subheadline).foregroundStyle(.secondary)
                if code.isEmpty {
                    if !failed { ProgressView() }
                } else {
                    VStack(spacing: 12) {
                        Text("PCのターミナルにこのコードを入力してください").font(.subheadline)
                        Text(code).font(.system(size: 44, weight: .semibold, design: .monospaced)).kerning(6)
                            .textSelection(.enabled)
                    }
                    .padding(24)
                    .glassSurface(cornerRadius: 24)
                }
                Text(status).font(.footnote).foregroundStyle(failed ? .red : .secondary).multilineTextAlignment(.center)
            }
            .padding()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .navigationTitle("ペアリング")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(failed ? "閉じる" : "キャンセル") { onCancel() } } }
            .task { await run() }
        }
    }

    private func run() async {
        let api = DevMoterAPI(profile: ConnectionProfile(name: link.origin.host ?? "DevMoter", origin: link.origin), persists: false)
        do {
            let begun = try await api.post("/api/mobile-login/begin", ["token": link.token]) as? [String: Any] ?? [:]
            guard let claim = begun["claim"] as? String, claim.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil,
                  let shown = begun["code"] as? String, shown.range(of: "^[0-9]{6}$", options: .regularExpression) != nil else {
                throw APIError(status: 0, message: "サーバーの応答が不正です。")
            }
            code = shown
            Haptics.tap()
            status = "PCでの承認を待っています…"
            while !Task.isCancelled && Date() < link.expiresAt {
                try await Task.sleep(for: .seconds(2))
                let result = try await api.post("/api/mobile-login/redeem", ["claim": claim]) as? [String: Any] ?? [:]
                if result["state"] as? String == "connected" {
                    Haptics.success()
                    Notifier.shared.requestAuthorization()
                    onConnected(link.origin, api.currentCookies)
                    return
                }
            }
            if !Task.isCancelled { failed = true; Haptics.warning(); status = "有効期限が切れました。PCで devmoter connect をやり直してください。" }
        } catch is CancellationError {
        } catch {
            failed = true
            Haptics.error()
            status = (error as? APIError)?.message ?? error.localizedDescription
        }
    }
}

struct PairingScanner: UIViewControllerRepresentable {
    let onCode: (String) -> Void
    let onFailure: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode, onFailure: onFailure) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced, recognizesMultipleItems: false, isHighFrameRateTrackingEnabled: false,
            isPinchToZoomEnabled: true, isGuidanceEnabled: true, isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        DispatchQueue.main.async {
            do { try scanner.startScanning() } catch { context.coordinator.onFailure() }
        }
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.stopScanning()
        scanner.delegate = nil
    }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let onCode: (String) -> Void
        let onFailure: () -> Void
        private var finished = false
        init(onCode: @escaping (String) -> Void, onFailure: @escaping () -> Void) {
            self.onCode = onCode; self.onFailure = onFailure
        }
        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            guard !finished else { return }
            for item in addedItems {
                if case .barcode(let barcode) = item, let raw = barcode.payloadStringValue, PairingLink.parse(raw) != nil {
                    finished = true
                    dataScanner.stopScanning()
                    onCode(raw)
                    return
                }
            }
        }
        func dataScanner(_ dataScanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            guard !finished else { return }
            finished = true
            onFailure()
        }
    }
}
