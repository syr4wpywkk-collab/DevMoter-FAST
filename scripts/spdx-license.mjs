// Pure-JS SPDX license expression parser and permissive-first policy evaluator.
// Supports identifiers, WITH exceptions, AND/OR operators, and parentheses.
// Never silently ignores parse errors, empty expressions, NONE, or NOASSERTION.

export const DEFAULT_ALLOWED_LICENSES = Object.freeze([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "Unlicense",
  "CC0-1.0",
  "Zlib",
  "BSL-1.0",
  "Python-2.0",
  "PSF-2.0",
  "BlueOak-1.0.0",
]);

export const DEFAULT_ALLOWED_EXCEPTIONS = Object.freeze([
  "LLVM-exception",
  "Classpath-exception-2.0",
]);

const SPECIAL_TOKENS = new Set(["AND", "OR", "WITH", "(", ")"]);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.\-+]*$/;

export function tokenizeSpdx(expression) {
  if (typeof expression !== "string") {
    throw new TypeError("SPDX expression must be a string");
  }
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new Error("SPDX expression is empty");
  }
  const tokens = [];
  const raw = trimmed.replace(/\(/g, " ( ").replace(/\)/g, " ) ").trim().split(/\s+/);
  for (const part of raw) {
    if (!part) continue;
    if (SPECIAL_TOKENS.has(part)) {
      tokens.push({ type: part === "(" ? "LPAREN" : part === ")" ? "RPAREN" : part, value: part });
    } else if (ID_PATTERN.test(part)) {
      tokens.push({ type: "ID", value: part });
    } else {
      throw new Error(`Invalid SPDX token: ${part}`);
    }
  }
  return tokens;
}

// Grammar (precedence: parentheses > WITH > AND > OR):
//   expr := orExpr
//   orExpr := andExpr ("OR" andExpr)*
//   andExpr := primary ("AND" primary)*
//   primary := "(" orExpr ")" | ID ("WITH" ID)?
export function parseSpdx(expression) {
  const tokens = tokenizeSpdx(expression);
  let pos = 0;

  function peek() {
    return tokens[pos] ?? null;
  }

  function consume(expectedType) {
    const tok = tokens[pos];
    if (!tok || (expectedType && tok.type !== expectedType)) {
      throw new Error(
        `Unexpected token ${tok ? tok.value : "EOF"}${expectedType ? `, expected ${expectedType}` : ""}`
      );
    }
    pos += 1;
    return tok;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === "OR") {
      consume("OR");
      const right = parseAnd();
      left = { type: "OR", left, right };
    }
    return left;
  }

  function parseAnd() {
    let left = parsePrimary();
    while (peek()?.type === "AND") {
      consume("AND");
      const right = parsePrimary();
      left = { type: "AND", left, right };
    }
    return left;
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) {
      throw new Error("Unexpected end of SPDX expression");
    }
    if (tok.type === "LPAREN") {
      consume("LPAREN");
      const inner = parseOr();
      consume("RPAREN");
      return inner;
    }
    if (tok.type === "ID") {
      const idTok = consume("ID");
      if (peek()?.type === "WITH") {
        consume("WITH");
        const excTok = consume("ID");
        return { type: "WITH", license: idTok.value, exception: excTok.value };
      }
      return { type: "LICENSE", id: idTok.value };
    }
    throw new Error(`Unexpected token: ${tok.value}`);
  }

  const ast = parseOr();
  if (pos < tokens.length) {
    throw new Error(`Unexpected trailing token: ${tokens[pos].value}`);
  }
  return ast;
}

export function evaluateSpdxPolicy(expression, options = {}) {
  const allowedLicenses = new Set(options.allowedLicenses ?? DEFAULT_ALLOWED_LICENSES);
  const allowedExceptions = new Set(options.allowedExceptions ?? DEFAULT_ALLOWED_EXCEPTIONS);

  let ast;
  try {
    ast = parseSpdx(expression);
  } catch (err) {
    return {
      allowed: false,
      expression,
      selected: [],
      reasons: [err instanceof Error ? err.message : String(err)],
    };
  }

  function evalNode(node) {
    if (node.type === "LICENSE") {
      if (node.id === "NONE" || node.id === "NOASSERTION") {
        return {
          allowed: false,
          selected: [],
          reasons: [`Unresolved license marker: ${node.id}`],
        };
      }
      if (allowedLicenses.has(node.id)) {
        return { allowed: true, selected: [node.id], reasons: [] };
      }
      return {
        allowed: false,
        selected: [],
        reasons: [`License not in allowlist: ${node.id}`],
      };
    }

    if (node.type === "WITH") {
      const baseAllowed = allowedLicenses.has(node.license);
      const excAllowed = allowedExceptions.has(node.exception);
      if (baseAllowed && excAllowed) {
        return {
          allowed: true,
          selected: [`${node.license} WITH ${node.exception}`],
          reasons: [],
        };
      }
      const reasons = [];
      if (!baseAllowed) reasons.push(`License not in allowlist: ${node.license}`);
      if (!excAllowed) reasons.push(`Exception not in allowlist: ${node.exception}`);
      return { allowed: false, selected: [], reasons };
    }

    if (node.type === "AND") {
      const left = evalNode(node.left);
      const right = evalNode(node.right);
      return {
        allowed: left.allowed && right.allowed,
        selected: left.allowed && right.allowed ? [...left.selected, ...right.selected] : [],
        reasons: [...left.reasons, ...right.reasons],
      };
    }

    if (node.type === "OR") {
      const left = evalNode(node.left);
      if (left.allowed) {
        return {
          allowed: true,
          selected: left.selected,
          reasons: [],
        };
      }
      const right = evalNode(node.right);
      if (right.allowed) {
        return {
          allowed: true,
          selected: right.selected,
          reasons: [],
        };
      }
      return {
        allowed: false,
        selected: [],
        reasons: [...left.reasons, ...right.reasons],
      };
    }

    return {
      allowed: false,
      selected: [],
      reasons: [`Unknown AST node type: ${node.type}`],
    };
  }

  const result = evalNode(ast);
  return {
    allowed: result.allowed,
    expression,
    selected: result.selected,
    reasons: result.reasons,
  };
}
