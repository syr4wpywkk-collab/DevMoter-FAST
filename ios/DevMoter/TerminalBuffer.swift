import UIKit

enum TermColor: Equatable {
    case palette(Int)
    case rgb(UInt8, UInt8, UInt8)

    private static let base: [UInt32] = [
        0x1d1f21, 0xcc4b4b, 0x5fa85f, 0xc8a23c, 0x4f7fcf, 0xa868c2, 0x3fa5a5, 0xc5c8c6,
        0x6b6e70, 0xe06c6c, 0x7cc27c, 0xe0c060, 0x6f9ae8, 0xc58ad8, 0x5ec4c4, 0xf2f2f0
    ]

    var uiColor: UIColor {
        switch self {
        case .rgb(let r, let g, let b):
            return UIColor(red: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: 1)
        case .palette(let index):
            let value: UInt32
            switch index {
            case 0..<16: value = Self.base[index]
            case 16..<232:
                let n = index - 16
                let levels: [UInt32] = [0, 95, 135, 175, 215, 255]
                value = levels[n / 36] << 16 | levels[(n / 6) % 6] << 8 | levels[n % 6]
            default:
                let level = UInt32(8 + (min(index, 255) - 232) * 10)
                value = level << 16 | level << 8 | level
            }
            return UIColor(red: CGFloat(value >> 16 & 0xff) / 255, green: CGFloat(value >> 8 & 0xff) / 255, blue: CGFloat(value & 0xff) / 255, alpha: 1)
        }
    }
}

struct TermStyle: Equatable {
    var foreground: TermColor?
    var bold = false
    var dim = false
    var inverse = false
}

struct TermRun: Equatable {
    var text: String
    var style: TermStyle
}

/// Scrollback for the native terminal: a small VT parser that keeps SGR colour, carriage-return
/// overwrites (progress bars), backspace and clear-screen, and drops other control sequences.
/// Lines only change at the tail, so renderers redraw just the last line plus what was appended.
final class TerminalBuffer {
    private(set) var lines: [[TermRun]] = [[]]
    /// Absolute index of `lines[0]`; grows as old scrollback is trimmed.
    private(set) var dropped = 0
    /// Bumped when the whole screen is cleared, forcing renderers to rebuild.
    private(set) var generation = 0
    let maxLines: Int

    private enum State { case text, escape, csi, osc, oscEscape, charset }
    private var state = State.text
    private var params = ""
    private var style = TermStyle()
    private var carriage = false

    init(maxLines: Int = 5000) { self.maxLines = maxLines }

    var plainText: String { lines.map { $0.map(\.text).joined() }.joined(separator: "\n") }

    func feed(_ text: String) {
        for scalar in text.unicodeScalars { consume(scalar) }
        if lines.count > maxLines {
            let excess = lines.count - maxLines
            lines.removeFirst(excess)
            dropped += excess
        }
    }

    func reset() {
        lines = [[]]
        dropped = 0
        generation += 1
        style = TermStyle()
        state = .text
        carriage = false
    }

    private func consume(_ scalar: Unicode.Scalar) {
        switch state {
        case .text:
            switch scalar.value {
            case 0x1b: state = .escape
            case 0x0a: lines.append([]); carriage = false
            case 0x0d: carriage = true
            case 0x08: backspace()
            case 0x09: put("\t")
            case 0x00..<0x20, 0x7f: break
            default: put(Character(scalar))
            }
        case .escape:
            switch scalar {
            case "[": state = .csi; params = ""
            case "]": state = .osc
            case "(", ")": state = .charset
            default: state = .text
            }
        case .charset:
            state = .text
        case .csi:
            if (0x40...0x7e).contains(scalar.value) {
                finishCSI(Character(scalar))
                state = .text
            } else if params.count < 64 {
                params.unicodeScalars.append(scalar)
            }
        case .osc:
            if scalar.value == 0x07 { state = .text } else if scalar.value == 0x1b { state = .oscEscape }
        case .oscEscape:
            state = scalar == "\\" ? .text : .osc
        }
    }

    private func put(_ character: Character) {
        if carriage {
            lines[lines.count - 1] = []
            carriage = false
        }
        var line = lines[lines.count - 1]
        if let last = line.last, last.style == style {
            line[line.count - 1].text.append(character)
        } else {
            line.append(TermRun(text: String(character), style: style))
        }
        lines[lines.count - 1] = line
    }

    private func backspace() {
        var line = lines[lines.count - 1]
        guard !line.isEmpty else { return }
        line[line.count - 1].text.removeLast()
        if line[line.count - 1].text.isEmpty { line.removeLast() }
        lines[lines.count - 1] = line
    }

    private func finishCSI(_ final: Character) {
        switch final {
        case "m": applySGR()
        case "K":
            if params.isEmpty || params == "0" || params == "2", carriage || params == "2" {
                lines[lines.count - 1] = []
                carriage = false
            }
        case "J":
            if params == "2" || params == "3" { reset() }
        default: break
        }
    }

    private func applySGR() {
        var codes = params.split(separator: ";", omittingEmptySubsequences: false).map { Int($0) ?? 0 }
        if codes.isEmpty { codes = [0] }
        var index = 0
        while index < codes.count {
            let code = codes[index]
            switch code {
            case 0: style = TermStyle()
            case 1: style.bold = true
            case 2: style.dim = true
            case 7: style.inverse = true
            case 22: style.bold = false; style.dim = false
            case 27: style.inverse = false
            case 30...37: style.foreground = .palette(code - 30)
            case 39: style.foreground = nil
            case 90...97: style.foreground = .palette(code - 82)
            case 38:
                if index + 2 < codes.count, codes[index + 1] == 5 {
                    style.foreground = .palette(codes[index + 2]); index += 2
                } else if index + 4 < codes.count, codes[index + 1] == 2 {
                    style.foreground = .rgb(UInt8(clamping: codes[index + 2]), UInt8(clamping: codes[index + 3]), UInt8(clamping: codes[index + 4]))
                    index += 4
                }
            case 48:
                if index + 1 < codes.count { index += codes[index + 1] == 5 ? 2 : 4 }
            default: break
            }
            index += 1
        }
    }
}

enum TerminalTheme {
    static let background = UIColor(red: 0.07, green: 0.08, blue: 0.09, alpha: 1)
    static let foreground = UIColor(red: 0.85, green: 0.86, blue: 0.84, alpha: 1)
    static let fontSize: CGFloat = 13
    static let regular = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
    static let bold = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .bold)

    static func attributes(_ style: TermStyle) -> [NSAttributedString.Key: Any] {
        var color = style.foreground?.uiColor ?? foreground
        if style.dim { color = color.withAlphaComponent(0.6) }
        var attributes: [NSAttributedString.Key: Any] = [.font: style.bold ? bold : regular, .foregroundColor: color]
        if style.inverse {
            attributes[.foregroundColor] = background
            attributes[.backgroundColor] = color
        }
        return attributes
    }

    static func attributed(_ line: [TermRun]) -> NSAttributedString {
        let result = NSMutableAttributedString()
        for run in line { result.append(NSAttributedString(string: run.text, attributes: attributes(run.style))) }
        return result
    }
}
