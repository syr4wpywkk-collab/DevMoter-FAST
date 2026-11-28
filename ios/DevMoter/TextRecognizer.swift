import PhotosUI
import SwiftUI
@preconcurrency import Vision

/// On-device OCR (Vision) for screenshots: Japanese and English, nothing leaves the phone.
enum TextRecognizer {
    static func recognize(_ image: CGImage) async throws -> String {
        try await withCheckedThrowingContinuation { continuation in
            let request = VNRecognizeTextRequest { request, error in
                if let error { continuation.resume(throwing: error); return }
                let lines = (request.results as? [VNRecognizedTextObservation] ?? [])
                    .sorted { $0.boundingBox.minY > $1.boundingBox.minY || ($0.boundingBox.minY == $1.boundingBox.minY && $0.boundingBox.minX < $1.boundingBox.minX) }
                    .compactMap { $0.topCandidates(1).first?.string }
                continuation.resume(returning: lines.joined(separator: "\n"))
            }
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = true
            request.recognitionLanguages = ["ja-JP", "en-US"]
            DispatchQueue.global(qos: .userInitiated).async {
                do { try VNImageRequestHandler(cgImage: image).perform([request]) }
                catch { continuation.resume(throwing: error) }
            }
        }
    }

    static func recognize(_ item: PhotosPickerItem) async throws -> String {
        guard let data = try await item.loadTransferable(type: Data.self),
              let image = UIImage(data: data)?.cgImage else {
            throw APIError(status: 0, message: "画像を読み込めませんでした。")
        }
        return try await recognize(image)
    }
}

/// Picks a screenshot and hands back the recognised text.
struct ScreenshotTextPicker: ViewModifier {
    @Binding var isPresented: Bool
    var onText: (String) -> Void
    var onError: (String) -> Void
    @State private var item: PhotosPickerItem?

    func body(content: Content) -> some View {
        content
            .photosPicker(isPresented: $isPresented, selection: $item, matching: .images, preferredItemEncoding: .current)
            .onChange(of: item) { _, picked in
                guard let picked else { return }
                item = nil
                Task {
                    do {
                        let text = try await TextRecognizer.recognize(picked)
                        if text.isEmpty { onError("文字が見つかりませんでした。") } else { Haptics.success(); onText(text) }
                    } catch let failure as APIError {
                        onError(failure.message)
                    } catch {
                        onError(error.localizedDescription)
                    }
                }
            }
    }
}

extension View {
    func screenshotTextPicker(isPresented: Binding<Bool>, onText: @escaping (String) -> Void, onError: @escaping (String) -> Void) -> some View {
        modifier(ScreenshotTextPicker(isPresented: isPresented, onText: onText, onError: onError))
    }
}
