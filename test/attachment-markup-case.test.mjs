import test from "node:test";
import assert from "node:assert/strict";
import { verifyUploadAttachment } from "../server/attachment-format.mjs";

function check(text) {
  return verifyUploadAttachment({ buffer: Buffer.from(text), declaredMime: "text/plain", fileName: "sample.txt" });
}

test("recognizes mixed-case document headers as markup", () => {
  for (const header of ["<HtMl>", "<!DoCtYpE hTmL>", "<SvG/>", '<?XmL version="1.0"?><SvG/>']) {
    assert.throws(() => check(header), /Active markup attachment/);
  }
});

test("allows ordinary plain text mentioning document types", () => {
  assert.equal(check("My HTML and SVG notes").mime, "text/plain");
});
