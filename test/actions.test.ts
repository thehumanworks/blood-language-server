import assert from "node:assert/strict";
import test from "node:test";
import type { CodeAction, CodeActionParams, Diagnostic } from "vscode-languageserver-protocol";
import { codeActions } from "../src/actions.js";
import { initializeSyntax, parseSyntax } from "../src/syntax.js";
import { Text } from "../src/text.js";

await initializeSyntax();

const uri = "file:///actions.blood";
const version = 36;

function query(
  text: string,
  options: {
    selection?: string;
    only?: string[];
    server?: Diagnostic[];
    client?: Diagnostic[];
    unversioned?: boolean;
    encoding?: "utf-8" | "utf-16" | "utf-32";
  } = {},
) {
  const source = new Text(text, options.encoding);
  const start = options.selection ? text.indexOf(options.selection) : 0;
  const end = options.selection ? start : text.length;
  assert(start >= 0);
  const context: CodeActionParams["context"] = { diagnostics: options.client ?? [] };
  if (options.only) context.only = options.only;
  return codeActions(
    { uri, version, source },
    parseSyntax(text),
    { textDocument: { uri }, range: source.range({ start, end }), context },
    options.server ?? [],
    !options.unversioned,
  );
}

function nextText(text: string, result: CodeAction[], kind: string, source = new Text(text)) {
  assert.equal(result.length, 1, text);
  const action = result[0];
  assert.equal(action?.kind, kind);
  const change = action?.edit?.documentChanges?.[0];
  assert(change && "edits" in change);
  assert.deepEqual(change.textDocument, { uri, version });
  assert.equal(change.edits.length, 1);
  const edit = change.edits[0];
  assert(edit && "newText" in edit);
  return source.apply([{ range: edit.range, text: edit.newText }]).text;
}

test("repair common obsolete forms with one versioned edit and no compiler", () => {
  // The corrected forms were also checked together with blood check 0.0.28.
  for (const [before, after, marker] of [
    ["let mut   x = 0u64; x += 1; x", "let x = 0u64; x += 1; x", "x ="],
    ["let mut r#mut = 5u64", "let r#mut = 5u64", "mut"],
    ["let assert mut .Some(v) = s", "let assert .Some(v) = s", "mut"],
    ["_ = 5u64", "let _ = 5u64", "_"],
    ["assert let .Some(v) = s", "let assert .Some(v) = s", "let"],
    ["loop (i: u64 = 0) { recur(i + 1) }", "loop (i: u64 = 0) { continue(i + 1) }", "recur"],
    ["region { () }", "provide { std.mem.Arena } { () }", "region"],
  ] as const) {
    const text = `fn f() { ${before} }`;
    const result = query(text, { selection: marker, only: ["quickfix"] });
    const next = nextText(text, result, "quickfix");
    assert.equal(next, `fn f() { ${after} }`);
    assert(parseSyntax(next).complete, next);
  }
});

test("only authoritative, current diagnostics can be attached to edits", () => {
  const text = 'fn f() { let s = "🍎"; let mut x = 5u64 }';
  for (const encoding of ["utf-8", "utf-16", "utf-32"] as const) {
    const source = new Text(text, encoding);
    const start = text.indexOf("mut");
    const diag = {
      range: source.range({ start, end: start + 3 }),
      code: "old_syntax",
      source: "blood",
      message: "retired syntax",
    };
    const forged = { ...diag, message: "forged message" };
    const stale = { ...diag, range: source.range({ start: start - 1, end: start + 2 }) };
    const result = query(text, {
      encoding,
      selection: "mut",
      client: [forged],
      server: [diag, stale],
    });
    assert.deepEqual(result[0]?.diagnostics, [diag]);
    assert.equal(nextText(text, result, "quickfix", source), text.replace("mut ", ""));
    assert.equal(query(text, { encoding, client: [forged] })[0]?.diagnostics, undefined);
    assert.deepEqual(query(text, { encoding, selection: "fn", client: [forged] }), []);
    assert.deepEqual(
      query(text.replace("mut x", "r#mut"), { encoding, client: [forged], server: [stale] }),
      [],
    );
  }
});

test("avoid edits inside comments, quoted data, member calls and incompatible forms", () => {
  for (const body of [
    "let r#mut = 1",
    "let mut = 1",
    "let mutable = 1",
    "let _ = 1",
    "x.recur(1)",
    "loop { x.recur(1) }",
    "loop { r#recur(1) }",
    "recur(1)",
    "assert let .Some(v) = s else { return }",
    "assert\nlet x = 1",
    "quote { _ = 1 }",
    '// let mut x = 0\n"region { }"',
    'r"let mut x = 0"',
    '"$$name"',
    'sql"$name"',
    'b"$name"',
    'c"$$name"',
    `"\${x + 1}"`,
    `"\${r#if}"`,
    `"\${true}"`,
    '"$try"',
    `"\${x}tail"`,
    `"\${x}9"`,
    `"\${x}_test"`,
    `"\${x}.len()"`,
    `"\${x}"\nlet y =`,
  ]) {
    const text = `fn f() { ${body} }`;
    assert.deepEqual(query(text), [], text);
  }
  assert.deepEqual(query('test "$name" {}'), []);
  assert.deepEqual(query(`prop "\${name}" {}`), []);
  assert.deepEqual(query('Package { name: "$name" }'), []);
});

test("interpolation toggle respects kind prefixes, boundaries and unversioned clients", () => {
  const text = 'fn f(name: str) -> str { "Hi 🫑 $name!" }';
  const braced = text.replace("$name", `\${name}`);
  const expanded = query(text, { only: ["refactor"], selection: "$name" });
  assert.equal(nextText(text, expanded, "refactor.rewrite"), braced);
  assert.equal(
    nextText(braced, query(braced, { only: ["refactor.rewrite"] }), "refactor.rewrite"),
    text,
  );
  assert.deepEqual(query(text, { only: ["quickfix", "refactor.extract"] }), []);
  const changes = query(text, { unversioned: true })[0]?.edit?.changes;
  assert.equal(changes?.[uri]?.[0]?.newText, `\${name}`);
  assert.deepEqual(query(text, { selection: "Hi" }), []);
});

test("refuse every ASCII character which could extend an interpolation", () => {
  for (const suffix of "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_") {
    const text = `fn f() { "\${name}${suffix}" }`;
    assert.deepEqual(query(text), [], text);
  }
  for (const suffix of [";", " ", ".", "🌏", "$$"]) {
    const text = `fn f() { "\${name}${suffix}" }`;
    assert.equal(
      nextText(text, query(text), "refactor.rewrite"),
      text.replace(`\${name}`, "$name"),
    );
  }
});

test("the production rewrite preserves all 1,111 suffixes in the bounded model", () => {
  let checked = 0;
  function probe(suffix: string, length: number) {
    const before = `fn f(name: str) -> str { "\${name}${suffix}" }`;
    const actions = query(before, { selection: `\${name}`, only: ["refactor"] });
    const adjacent = /^[A-Za-z0-9_]/.test(suffix);
    const ambiguous = suffix.startsWith("#") || /^\.[A-Za-z_]/.test(suffix);
    if (adjacent || ambiguous) assert.deepEqual(actions, [], before);
    else {
      const after = nextText(before, actions, "refactor.rewrite");
      // Compare the scanner's newly visible name and all remaining literal text.
      assert.deepEqual(after.match(/"\$([A-Za-z_]\w*)(.*)"/)?.slice(1), ["name", suffix]);
    }
    ++checked;
    if (length > 0) for (const c of "xA_9$é.}# ") probe(suffix + c, length - 1);
  }
  probe("", 3);
  assert.equal(checked, 1111);
});
