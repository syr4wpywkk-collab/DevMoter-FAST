import test from "node:test";
import assert from "node:assert/strict";
import {
  parseSpdx,
  evaluateSpdxPolicy,
} from "../scripts/spdx-license.mjs";

test("parseSpdx handles single license identifiers", () => {
  assert.deepEqual(parseSpdx("MIT"), { type: "LICENSE", id: "MIT" });
  assert.deepEqual(parseSpdx("Apache-2.0"), { type: "LICENSE", id: "Apache-2.0" });
});

test("parseSpdx handles WITH exceptions", () => {
  assert.deepEqual(parseSpdx("Apache-2.0 WITH LLVM-exception"), {
    type: "WITH",
    license: "Apache-2.0",
    exception: "LLVM-exception",
  });
});

test("parseSpdx respects AND/OR precedence and parentheses", () => {
  assert.deepEqual(parseSpdx("MIT OR Apache-2.0 AND BSD-3-Clause"), {
    type: "OR",
    left: { type: "LICENSE", id: "MIT" },
    right: {
      type: "AND",
      left: { type: "LICENSE", id: "Apache-2.0" },
      right: { type: "LICENSE", id: "BSD-3-Clause" },
    },
  });

  assert.deepEqual(parseSpdx("(MIT OR GPL-3.0-only) AND ISC"), {
    type: "AND",
    left: {
      type: "OR",
      left: { type: "LICENSE", id: "MIT" },
      right: { type: "LICENSE", id: "GPL-3.0-only" },
    },
    right: { type: "LICENSE", id: "ISC" },
  });
});

test("parseSpdx rejects empty, malformed, and trailing tokens", () => {
  assert.throws(() => parseSpdx(""), /empty/);
  assert.throws(() => parseSpdx("   "), /empty/);
  assert.throws(() => parseSpdx("(MIT"), /EOF/);
  assert.throws(() => parseSpdx("MIT OR"), /Unexpected end/);
  assert.throws(() => parseSpdx("MIT GPL-3.0"), /Unexpected trailing/);
  assert.throws(() => parseSpdx("MIT; rm -rf"), /Invalid SPDX token/);
});

test("evaluateSpdxPolicy allows permissive single licenses and WITH exceptions", () => {
  assert.deepEqual(evaluateSpdxPolicy("MIT"), {
    allowed: true,
    expression: "MIT",
    selected: ["MIT"],
    reasons: [],
  });

  const withRes = evaluateSpdxPolicy("Apache-2.0 WITH LLVM-exception");
  assert.equal(withRes.allowed, true);
  assert.deepEqual(withRes.selected, ["Apache-2.0 WITH LLVM-exception"]);
});

test("evaluateSpdxPolicy selects allowed branch for OR expressions", () => {
  const res = evaluateSpdxPolicy("GPL-3.0-only OR Apache-2.0");
  assert.equal(res.allowed, true);
  assert.deepEqual(res.selected, ["Apache-2.0"]);

  const dompurify = evaluateSpdxPolicy("Apache-2.0 OR MPL-2.0");
  assert.equal(dompurify.allowed, true);
  assert.deepEqual(dompurify.selected, ["Apache-2.0"]);
});

test("evaluateSpdxPolicy rejects disallowed licenses, exceptions, AND failures, NONE, NOASSERTION", () => {
  const gpl = evaluateSpdxPolicy("GPL-3.0-only");
  assert.equal(gpl.allowed, false);
  assert.match(gpl.reasons[0], /not in allowlist/);

  const badExc = evaluateSpdxPolicy("Apache-2.0 WITH Unknown-exception");
  assert.equal(badExc.allowed, false);
  assert.match(badExc.reasons[0], /Exception not in allowlist/);

  const andFail = evaluateSpdxPolicy("MIT AND MPL-2.0");
  assert.equal(andFail.allowed, false);
  assert.deepEqual(andFail.selected, []);

  assert.equal(evaluateSpdxPolicy("NONE").allowed, false);
  assert.equal(evaluateSpdxPolicy("NOASSERTION").allowed, false);
  assert.equal(evaluateSpdxPolicy("").allowed, false);
});
