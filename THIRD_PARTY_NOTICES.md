# Third-Party Notices

DevMoter FAST is an independent source-available project.

## Runtime integrations

DevMoter FAST communicates with software installed and authenticated separately by the user:

- **OpenCode** — upstream project licensed under the MIT License.
- **OpenAI Codex CLI / app-server** — upstream project licensed under the Apache License 2.0.

DevMoter FAST does not bundle either upstream application's source code or credentials. Their names are used only to describe interoperability. OpenCode, OpenAI, Codex, and other referenced product names and marks belong to their respective owners. This project is not affiliated with or endorsed by those upstream projects or providers.

## Qwen Code provider data

`server/qwen-code-providers.mjs` is generated from the provider presets of **Qwen Code** v0.26.6 (QwenLM/qwen-code, commit 042c023, `packages/core/src/providers/presets/*.ts` and `all-providers.ts`): provider names, base URLs, API-key variable names and model IDs, so the Qwen Code model picker offers exactly what the CLI's `/auth` menu offers. Qwen Code is licensed under the Apache License 2.0, Copyright 2025 Google LLC and Copyright 2025-2026 Qwen Team. No Qwen Code source is bundled; the CLI is installed separately by the user.

## JavaScript development dependencies

The project uses npm development dependencies including TypeScript, Vite, and c8, plus their transitive dependencies. Their respective license notices remain available in the packages distributed by their maintainers and in npm package metadata.

DevMoter FAST itself is licensed under the PolyForm Strict License 1.0.0. See `LICENSE`; the README's License section lists the folders with their own licenses.

## Bundled Markdown dependencies

The Codex browser UI bundles independently maintained libraries for parsing and sanitizing assistant Markdown:

- **Marked** — MIT, Copyright (c) 2018+, MarkedJS; Copyright (c) 2011-2018, Christopher Jeffrey. Source: https://github.com/markedjs/marked. Distributed license: [public/licenses/marked.txt](./public/licenses/marked.txt).
- **DOMPurify** — Apache-2.0 OR MPL-2.0, Copyright (c) Cure53 and other contributors. Source: https://github.com/cure53/DOMPurify. This distribution uses the Apache-2.0 option; see [public/licenses/dompurify.txt](./public/licenses/dompurify.txt). The library's copyright header is retained in the browser bundle.

Resolved versions are recorded in `package-lock.json`. The license copies are included in Vite's static output under `/licenses/`. jsdom is used only by development tests and is not bundled into the browser UI.

## Bundled office engines

`server/office/xlsx-engine.mjs` is generated from vendored `@devmoter/xlsx`
sources (devmoter-office, `packages/xlsx`) retained under `vendor/xlsx/`.
Origin, license and runtime dependencies (jszip, fast-xml-parser — both MIT,
resolved externally) are recorded in `vendor/xlsx/NOTICE.md`.

`server/office/pdf-engine.mjs` is generated from vendored `@devmoter/pdf`
sources (devmoter-office, `packages/pdf`) retained under `vendor/pdf/`.
Origin, license and runtime dependencies (pdf-lib + @pdf-lib/fontkit — MIT,
pdfjs-dist — Apache-2.0, resolved externally) are recorded in
`vendor/pdf/NOTICE.md`.

The PDF viewer uses the **PDF.js** legacy build (pdfjs-dist 4.2.67,
Apache-2.0, Copyright Mozilla Foundation) vendored under `vendor/pdfjs/`
(pdf.mjs + pdf.worker.mjs + license copy); the matching minified builds are
served statically from `public/pdfjs/` and loaded at runtime so the viewer
stays out of the JS bundle. See `vendor/pdfjs/NOTICE.md`.

`server/office/pptx-engine.mjs` is generated from vendored `@devmoter/pptx`
sources (devmoter-office, `packages/pptx`) retained under `vendor/pptx/`.
Origin, license and runtime dependencies (jszip, fast-xml-parser, pptxgenjs —
all MIT, resolved externally) are recorded in `vendor/pptx/NOTICE.md`.

## Bundled visual assets

The current source tree does not bundle upstream provider logos, third-party photographs, illustrations, or font files. Provider names are presented textually for interoperability. See `RELEASE_LEGAL_AUDIT.md` for the review rule that applies before adding third-party visual assets.

## DevMoter Base database engines

`base/engines/` vendors the unmodified sources of PostgreSQL (PostgreSQL License), SQLite (public domain), DuckDB (MIT) and Valkey (BSD-3-Clause), each pinned to an upstream commit in `base/engines/manifest.json`. Each engine keeps its upstream license file (`COPYRIGHT`, `LICENSE.md`, `LICENSE`, `COPYING`); see `base/engines/UPSTREAM.md`. The PolyForm Strict License of `base/` does not apply to them.

## Connection QR codes

**QR Code Generator for JavaScript** — MIT, Copyright (c) 2009 Kazuhiko Arase. Pinned source and license: [vendor/qrcode-generator/NOTICE.md](./vendor/qrcode-generator/NOTICE.md). Used server-side only; no external QR service receives tokens.

## Reference-only OSS (not bundled)

Candidate OSS whose code is not held in this repository is recorded in
`docs/oss-sources.md` (upstream URL, pinned tree SHA, license). This
includes Hermes Agent (Nous Research, MIT), whose vendored copy was
removed on 2026-12-19.
