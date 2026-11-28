import SwiftUI

/// Block-level Markdown for long answers: headings, lists, quotes, rules, tables and fenced
/// code (horizontally scrollable, copyable). Parsed blocks are cached per text, so a streaming
/// reply only re-parses the message that actually changed.
struct MarkdownView: View, Equatable {
    let text: String

    static func == (lhs: Self, rhs: Self) -> Bool { lhs.text == rhs.text }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(MarkdownBlock.parse(text)) { block in
                view(for: block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func view(for block: MarkdownBlock) -> some View {
        switch block.kind {
        case .heading(let level):
            Text(inline(block.text))
                .font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
                .padding(.top, level <= 2 ? 4 : 0)
        case .paragraph:
            Text(inline(block.text)).textSelection(.enabled)
        case .bullet(let depth):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(depth == 0 ? "•" : "◦").foregroundStyle(.secondary)
                Text(inline(block.text)).textSelection(.enabled)
            }
            .padding(.leading, CGFloat(depth) * 16)
        case .numbered(let marker, let depth):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker).monospacedDigit().foregroundStyle(.secondary)
                Text(inline(block.text)).textSelection(.enabled)
            }
            .padding(.leading, CGFloat(depth) * 16)
        case .quote:
            Text(inline(block.text))
                .foregroundStyle(.secondary)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Rectangle().fill(.tertiary).frame(width: 3) }
        case .rule:
            Divider()
        case .code(let language):
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Text(language.isEmpty ? "code" : language).font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    Button("コピー", systemImage: "doc.on.doc") { UIPasteboard.general.string = block.text; Haptics.tap() }
                        .labelStyle(.iconOnly)
                        .font(.caption)
                }
                .padding(.horizontal, 12)
                .padding(.top, 8)
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(block.text)
                        .font(.footnote.monospaced())
                        .textSelection(.enabled)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(12)
                }
            }
            .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
        case .table:
            ScrollView(.horizontal, showsIndicators: false) {
                Text(block.text).font(.footnote.monospaced()).textSelection(.enabled).fixedSize()
            }
        }
    }

    private func inline(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
    }
}

struct MarkdownBlock: Identifiable {
    enum Kind: Equatable {
        case heading(Int), paragraph, bullet(Int), numbered(String, Int), quote, rule, code(String), table
    }
    let id: Int
    let kind: Kind
    let text: String

    private static let cache: NSCache<NSString, Box> = {
        let cache = NSCache<NSString, Box>()
        cache.countLimit = 300
        return cache
    }()
    private final class Box { let blocks: [MarkdownBlock]; init(_ blocks: [MarkdownBlock]) { self.blocks = blocks } }

    static func parse(_ text: String) -> [MarkdownBlock] {
        let key = text as NSString
        if let hit = cache.object(forKey: key) { return hit.blocks }
        let blocks = build(text)
        cache.setObject(Box(blocks), forKey: key)
        return blocks
    }

    private static func build(_ text: String) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        var quote: [String] = []
        var table: [String] = []
        var code: [String]?
        var language = ""
        func add(_ kind: Kind, _ text: String) { blocks.append(MarkdownBlock(id: blocks.count, kind: kind, text: text)) }
        func flush() {
            if !paragraph.isEmpty { add(.paragraph, paragraph.joined(separator: "\n")); paragraph = [] }
            if !quote.isEmpty { add(.quote, quote.joined(separator: "\n")); quote = [] }
            if !table.isEmpty { add(.table, table.joined(separator: "\n")); table = [] }
        }

        for raw in text.components(separatedBy: "\n") {
            let trimmed = raw.trimmingCharacters(in: .whitespaces)
            if var lines = code {
                if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                    add(.code(language), lines.joined(separator: "\n"))
                    code = nil
                } else {
                    lines.append(raw)
                    code = lines
                }
                continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                flush()
                language = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                code = []
                continue
            }
            if trimmed.isEmpty { flush(); continue }
            let depth = (raw.prefix { $0 == " " }.count) / 2
            if let level = headingLevel(trimmed) {
                flush()
                add(.heading(level), String(trimmed.dropFirst(level)).trimmingCharacters(in: .whitespaces))
            } else if trimmed.allSatisfy({ "-*_ ".contains($0) }) && trimmed.filter({ $0 != " " }).count >= 3 {
                flush(); add(.rule, "")
            } else if trimmed.hasPrefix(">") {
                if !paragraph.isEmpty || !table.isEmpty { let q = quote; quote = []; flush(); quote = q }
                quote.append(String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces))
            } else if trimmed.hasPrefix("|") {
                if !paragraph.isEmpty || !quote.isEmpty { let t = table; table = []; flush(); table = t }
                table.append(trimmed)
            } else if let marker = ["- ", "* ", "+ "].first(where: { trimmed.hasPrefix($0) }) {
                flush()
                var item = String(trimmed.dropFirst(marker.count))
                if item.hasPrefix("[ ] ") { item = "☐ " + item.dropFirst(4) } else if item.lowercased().hasPrefix("[x] ") { item = "☑ " + item.dropFirst(4) }
                add(.bullet(min(depth, 4)), item)
            } else if let dot = trimmed.firstIndex(where: { $0 == "." || $0 == ")" }),
                      dot > trimmed.startIndex, trimmed[..<dot].allSatisfy(\.isNumber),
                      trimmed.index(after: dot) < trimmed.endIndex, trimmed[trimmed.index(after: dot)] == " " {
                flush()
                add(.numbered(String(trimmed[...dot]), min(depth, 4)), String(trimmed[trimmed.index(dot, offsetBy: 2)...]))
            } else {
                if !quote.isEmpty || !table.isEmpty { let p = paragraph; paragraph = []; flush(); paragraph = p }
                paragraph.append(raw)
            }
        }
        if let lines = code { add(.code(language), lines.joined(separator: "\n")) }
        flush()
        return blocks
    }

    private static func headingLevel(_ line: String) -> Int? {
        let hashes = line.prefix { $0 == "#" }.count
        guard (1...6).contains(hashes), line.dropFirst(hashes).first == " " else { return nil }
        return hashes
    }
}
