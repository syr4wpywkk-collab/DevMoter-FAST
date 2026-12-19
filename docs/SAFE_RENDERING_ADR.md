# ADR: Safe Rendering of Code, Diffs, Markdown, Math, and Diagrams (FX05 / #979)

- **Status:** Accepted (baseline hardening slice; candidate dependencies remain unapproved)
- **Issue:** #979 (migrated from Devmoter-OS #567)

## Context

FAST renders untrusted chat messages containing Markdown, fenced code blocks, tables, and links via a single pipeline in `src/chat-markdown.mjs`. Issue #979 calls for:
- Keeping FAST's ownership strictly limited to display, copy, and existing approved actions (no Git apply/commit, no Office editing, no arbitrary file writes, no LSP server startup).
- Unifying the rendering pipeline with raw HTML off by default, allowed URL schemes only, final sanitization, and blocked remote resources.
- Enforcing upper bounds and plain-text fallback for oversized inputs, deep nesting, and render failures.
- Adding no unapproved dependencies.

## Decision

1. **Single Pipeline (`marked` + `DOMPurify`):** Keep `src/chat-markdown.mjs` as the sole chat Markdown renderer. Raw HTML tokens are escaped (`escapeHtml`), Markdown images never trigger remote fetches, links allow only `http:`, `https:`, and `mailto:` (with `target="_blank"` and `rel="noopener noreferrer"` for external references), and output always passes through `DOMPurify` with an explicit tag/attribute allowlist and `ALLOW_ARIA_ATTR: false`, `ALLOW_DATA_ATTR: false`.
2. **Bounds & Plain-Text Fallback:** Enforce `CHAT_MARKDOWN_LIMITS`:
   - `maxBytes`: 256 KiB (larger inputs, including 10 MB requests, render a truncated plain-text preview with `textContent` and a notice).
   - `fallbackPreviewChars`: 16 KiB preview cap inside the fallback.
   - `maxNestingDepth`: 32 (excessively nested blockquotes/lists fall back to plain text).
   - `try/catch` around parsing and sanitization falls back to plain text on unexpected errors so source text stays readable.
3. **Code Block UX:** Preserve per-block Copy (reading the original source closure, not the DOM) and Wrap toggles for mobile/long-line readability, and wrap tables in `.dm-markdown-table` for horizontal scrolling.
4. **Candidate Dependencies (Unapproved):** The following remain **unapproved** and are NOT installed:
   - FAST-021 Monaco (future read-only lazy viewer only, if approved)
   - FAST-024 Shiki (theme/grammar license review required)
   - FAST-028 diff2html (untrusted text handling required)
   - FAST-029 Prettier (display-only formatting if approved)
   - FAST-030 vscode-languageserver-node (ADR required before any LSP connection)
   - FAST-042–045 remark / rehype / remark-gfm / rehype-sanitize (not needed while `marked` + `DOMPurify` serves as the unified pipeline)
   - FAST-046 KaTeX (must use `trust: false` and font license review if approved)
   - FAST-048 Mermaid (must use `strict` security level and SVG sanitization if approved)

## Rollback

Revert the changes to `src/chat-markdown.mjs`, `test/chat-markdown.test.mjs`, and this ADR. No database migrations, API contracts, or dependencies are affected.
