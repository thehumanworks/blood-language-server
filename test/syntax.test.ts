import assert from "node:assert/strict";
import test from "node:test";
import {
  child,
  identifier,
  initializeSyntax,
  parseSyntax,
  pathAt,
  type Span,
  type Syntax,
  type SyntaxNode,
  selectionSpans,
  spelling,
} from "../src/syntax.js";

await Promise.all([initializeSyntax(), initializeSyntax()]);

function complete(text: string): Syntax {
  const result = parseSyntax(text);
  assert.deepEqual(result.diagnostics, [], text);
  assert(result.complete);
  return result;
}

function contains(outer: Span, inner: Span): void {
  assert(outer.start <= inner.start && inner.start <= inner.end && inner.end <= outer.end);
}

function spans(text: string, result: Syntax) {
  const whole = { start: 0, end: text.length };
  const check = (node: SyntaxNode) => {
    let end = node.start;
    if (node.missing) assert.equal(node.start, node.end);
    for (const c of node.children) {
      contains(node, c);
      assert(end <= c.start);
      check(c);
      end = c.end;
    }
  };
  assert.equal(result.root.start, 0);
  assert.equal(result.root.end, text.length);
  check(result.root);
  let end = 0;
  for (const token of result.tokens) {
    assert(end <= token.start && token.start < token.end);
    if (result.complete) assert.match(text.slice(end, token.start), /^\s*$/);
    end = token.end;
  }
  if (result.complete) assert.match(text.slice(end), /^\s*$/);
  for (const range of [...result.diagnostics, ...result.folds]) contains(whole, range);
  assert.equal(result.complete, result.diagnostics.length === 0);
}

test("qualified and escaped names, namespace changes, docs before and between attributes", () => {
  for (const eol of ["\n", "\r\n", "\r"]) {
    const text = [
      "\uFEFF#!/usr/bin/env blood",
      "/// ſ K 💡",
      "namespace a.b;",
      "/// Line one",
      "// A note",
      "@prelude",
      "///",
      '@attr("/// ignored")',
      "/// Line two",
      "priv fn A.r#fn<T>(mut r#for: T, n: i64 = 1) -> T fails Error = r#for",
      "namespace c;",
      "pub fn std.i64.run() {}",
    ].join(eol);
    const result = complete(text);
    spans(text, result);
    const [ns, fn, other, last] = result.declarations;
    assert(ns && fn && other && last);
    assert.equal(ns.documentation, "ſ K 💡");
    assert.equal(ns.name, "a.b");
    assert.equal(fn.namespace, ns.name);
    assert.equal(fn.name, "A.fn");
    assert.equal(fn.documentation, "Line one\n\nLine two");
    assert.equal(fn.prelude, true);
    assert(fn.private);
    assert.equal(spelling(text, fn.selection), "r#fn");
    assert.equal(identifier(text, fn.selection), "fn");
    assert.equal(fn.signature, "priv fn A.r#fn<T>(mut r#for: T, n: i64 = 1) -> T fails Error");
    assert.equal(fn.type, "T");
    assert.deepEqual(
      fn.parameters?.map((p) => [p.name, p.label, p.optional]),
      [
        ["for", "mut r#for: T", false],
        ["n", "n: i64 = 1", true],
      ],
    );
    assert.equal(other.namespace, "");
    assert.equal(last.namespace, "c");
    assert.equal(last.name, "std.i64.run");
    assert(!last.private);
  }
});

test("documentation does not cross a blank line or attach to a statement", () => {
  for (const text of [
    "/// orphan\n\nfn f() {}",
    "/// hi\r\n  \r\nfn f() {}",
    "fn f(){\n/// broken\nlet x=2\n}",
    "/// eof",
    "fn earlier() {} /// inline\nfn later() {}",
  ]) {
    const s = parseSyntax(text);
    assert(!s.complete);
    assert.deepEqual(
      s.diagnostics.map((d) => d.code),
      ["syntax.doc"],
    );
    assert(s.declarations.every((d) => d.documentation === undefined));
  }
});

test("outline preserves all item families, containers and tuple variant types", () => {
  const text = [
    "struct Shape {\n/// Count",
    "priv n: i64 }",
    "enum Either<T> { Left {\n/// Payload",
    "value:T }, Pair(str,Vec<Option<T>>) }",
    "type Alias = Shape",
    "const CAP: i64 = 3",
    "trait Area { fn area(self: Self) -> i64 }",
    "impl Area for Shape { fn area(self: Self) -> i64 = 1 }",
    "extern service Api { fn read(n:i64) -> i64 }",
    "layer Live(rate: i64): Api { let state = 0 fn read(n:i64) -> i64 = n }",
    "bundle Both = { Api }",
    `test "$name \${literal}" {}`,
    'prop "$name"(n:i64) { assert n == n }',
  ].join("\n");
  const result = complete(text);
  spans(text, result);
  const ds = result.declarations;
  assert.deepEqual(
    ds.map((d) => d.kind),
    [
      "struct",
      "enum",
      "type",
      "const",
      "trait",
      "impl",
      "service",
      "layer",
      "bundle",
      "test",
      "prop",
    ],
  );
  assert.equal(ds[0]?.children[0]?.documentation, "Count");
  assert(ds[0]?.children[0]?.private);
  assert.equal(ds[1]?.children[0]?.children[0]?.documentation, "Payload");
  assert.deepEqual(
    ds[1]?.children[1]?.parameters?.map((p) => [p.name, p.type]),
    [
      ["0", "str"],
      ["1", "Vec<Option<T>>"],
    ],
  );
  assert.equal(ds[2]?.type, "Shape");
  assert.equal(ds[3]?.type, "i64");
  assert.equal(ds[5]?.name, "Area for Shape");
  assert.equal(ds[5]?.children[0]?.signature, "fn area(self: Self) -> i64");
  assert.deepEqual(
    ds[7]?.children.map((c) => c.kind),
    ["let", "fn"],
  );
  assert.equal(ds[9]?.name, `$name \${literal}`);
  assert(!result.tokens.some((t) => t.type.startsWith("interpolation")));
});

test("package, workspace and migration data have manifest outlines", () => {
  for (const text of [
    'Package { name: "hello" }',
    ".Workspace { packages: [] }",
    "Migration { rules: [] }",
  ]) {
    const s = complete(text);
    assert.equal(s.declarations[0]?.kind, "manifest");
    assert.equal(s.declarations[0]?.name, text.split(" ")[0]?.replace(".", ""));
  }
});

test("folds use syntax delimiters, respect interpolation boundaries and group whole-line comments", () => {
  const text = [
    "// one",
    "/// two",
    "fn f() { // not a whole line",
    "  // only one",
    '  let x = r##" } ] // "##',
    '  let y = "${call(',
    "    1,",
    "    2,",
    '  )}"',
    "}",
  ].join("\r\n");
  const syntax = complete(text);
  spans(text, syntax);
  assert.deepEqual(
    syntax.folds.map((f) => [f.kind, text[f.start], text[f.end - 1]]),
    [
      ["comment", "/", "o"],
      [undefined, "{", "}"],
      [undefined, "$", "}"],
      [undefined, "(", ")"],
    ],
  );
  assert.equal(syntax.tokens.filter((t) => t.type === "${").length, 1);
  assert.equal(pathAt(syntax, text.indexOf("call")).at(-1)?.type, "identifier");
});

test("half-open selection paths handle adjacent punctuation, whitespace, EOF and duplicate spans", () => {
  const text = "    fn f(x:i64){x.foo(2)}\n";
  const result = complete(text);
  const inside = text.indexOf("foo");
  assert.equal(pathAt(result, inside + 3).at(-1)?.type, "(");
  assert.equal(pathAt(result, inside - 1).at(-1)?.type, ".");
  assert.equal(pathAt(result, 1).length, 1);
  assert.deepEqual(selectionSpans(result, text.length), [{ start: 0, end: text.length }]);
  for (let i = 0; i < text.length; i++) {
    let range = { start: i, end: i };
    for (const parent of selectionSpans(result, i)) {
      contains(parent, range);
      assert.notDeepEqual(parent, range);
      range = parent;
    }
    assert.deepEqual(range, { start: 0, end: text.length });
  }
});

test("EOF repair recovers function-local call structure and returns only original offsets", () => {
  for (const tail of ["", " // note"]) {
    const text = `fn main(x:i64) { let y=x\n f(y,${tail}`;
    const result = parseSyntax(text);
    assert(!result.complete);
    assert.deepEqual(
      result.diagnostics.map((d) => d.message),
      ["Expected )", "Expected }"],
    );
    assert(result.diagnostics.every((d) => d.start === text.length));
    const fn = result.root.children[0];
    assert(fn && child(fn, "body"));
    assert(pathAt(result, text.indexOf("f(y")).some((n) => n.type === "call_expr"));
    spans(text, result);
  }
});

test("malformed syntax produces diagnostics and keeps subsequent intact items", () => {
  for (const source of ["fn f(){ let n = }", "fn f(){ a. }", "fn f(){ /* wrong */ }"]) {
    const text = `${source}\nfn next() {}`;
    const s = parseSyntax(text);
    assert(!s.complete);
    assert.equal(s.declarations.at(-1)?.name, "next");
    assert(s.diagnostics.some((d) => d.code === "syntax.missing" || d.code === "syntax.error"));
    spans(text, s);
  }
});

test("quotas and mid-parse cancellation leave an independent next parser", () => {
  let checks = 0;
  const code = "fn f() { f(x) }\n".repeat(120);
  for (const options of [
    { maxNodes: 5 },
    { maxDepth: 2 },
    { timeoutMs: 0 },
    { cancelled: () => ++checks > 1 },
  ]) {
    const s = parseSyntax(code, options);
    assert.equal(s.complete, false);
    assert.equal(s.diagnostics[0]?.code, "syntax.limit");
    assert.equal(s.declarations.length, 0);
    assert.equal(complete("fn following() {}").declarations[0]?.name, "following");
  }
  assert.equal(parseSyntax(" ".repeat(2 * 1024 * 1024 + 1)).diagnostics[0]?.code, "syntax.limit");
  assert.equal(
    parseSyntax(`fn f(){ ${"(".repeat(1000)}${")".repeat(1000)} }`).diagnostics[0]?.code,
    "syntax.limit",
  );
});

test("seeded mutations and incomplete prefixes preserve ownership and span invariants", () => {
  const base = `/// hi\nfn f(v: Vec<i64>) -> str { let x = v[0]\n"\${show(x)} $x" }\n`;
  const changes = ["/*", '"', "$", "\\", "r#", "}", "🩸", "\r\n", "///", "{{", "fn", ">>", ""];
  let seed = 313;
  const choose = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  for (let i = 0; i <= base.length; i++) {
    const text = base.slice(0, i);
    spans(text, parseSyntax(text));
  }
  for (let i = 0; i < 160; i++) {
    const at = choose(base.length);
    const text = base.slice(0, at) + changes[choose(changes.length)] + base.slice(at + choose(7));
    const s = parseSyntax(text);
    spans(text, s);
    for (const token of s.tokens) {
      assert.equal(pathAt(s, token.start).at(-1), token);
    }
  }
});

test("identifier and namespace limits count the decoded spelling", () => {
  const name = "z".repeat(128);
  complete(`fn r#${name}() {}`);
  const tooLong = parseSyntax(`fn ${name}x() {}`);
  assert.match(tooLong.diagnostics[0]?.message ?? "", /128/);
  const ns = Array(8).fill(name).join(".");
  assert.match(parseSyntax(`namespace ${ns};`).diagnostics[0]?.message ?? "", /1024/);
  assert.throws(() => parseSyntax("", { maxDepth: Number.NaN }), RangeError);
});

test("Unicode and CRLF edits cannot split a scalar or line terminator", () => {
  const base = 'fn f(x:T) { let s="text $x" }';
  for (const inserted of ["💡", "\r\n", "\\\r\n", "\r\r\n"]) {
    for (let i = 0; i <= base.length; i++) {
      const text = base.slice(0, i) + inserted + base.slice(i);
      const s = parseSyntax(text);
      for (const item of [...s.tokens, ...s.diagnostics]) {
        for (const boundary of [item.start, item.end]) {
          assert(text.slice(0, boundary).isWellFormed());
          assert.notEqual(text.slice(boundary - 1, boundary + 1), "\r\n");
        }
      }
    }
  }
});

test("raw and block test names stay literal while block string expressions interpolate", () => {
  const text = [
    'test r##"raw $name"## {}',
    'prop """\n  block $name\n  """ {}',
    "fn f(){ let x=foo@#abcd",
    "  let y=?2: i64",
    '  """',
    "  $name",
    '  """',
    "}",
  ].join("\n");
  const s = complete(text);
  spans(text, s);
  assert.equal(s.declarations[0]?.name, "raw $name");
  assert.equal(s.declarations[1]?.name, "block $name");
  assert.equal(s.tokens.filter((t) => t.type === "interpolation_name").length, 1);
  assert.equal(s.tokens.filter((t) => t.type === "pin").length, 1);
  assert(pathAt(s, text.indexOf("?2")).some((n) => n.type === "numbered_hole"));
  const unclosed = parseSyntax('fn f(){ r##"'.repeat(20));
  assert(!unclosed.complete);
  assert(unclosed.tokens.some((t) => t.type === "unterminated_raw_string"));
});

test("the script preamble and inter-token gaps use Blood lexical rules", () => {
  for (const text of [
    "\n#!blood\nfn f() {}",
    "  \uFEFFfn f() {}",
    "fn\u200bf() {}",
    "\u2060",
    "namespace a fn b() {}",
  ]) {
    const s = parseSyntax(text);
    assert(!s.complete, text);
    assert(s.diagnostics.some((d) => d.code === "syntax.error"));
  }
  complete('\uFEFF#!blood\r\nnamespace a // comment\nfn f() { " \uFEFF\u200B" }');
});

test("production lookup matches the linear oracle on every configuration from the syntax model", () => {
  const size = 8;
  const syntax = complete(" ".repeat(size));
  const siblings = syntax.root.children;
  let probes = 0;
  function check(min: number) {
    for (let offset = 0; offset <= size; offset++) {
      const expected = siblings.find((n) => n.start <= offset && offset < n.end);
      const actual = pathAt(syntax, offset)[1];
      assert.equal(actual, expected);
      probes++;
    }
    if (siblings.length === 5) return;
    for (let start = min; start <= size; start++)
      for (let end = start; end <= size; end++) {
        siblings.push({
          start,
          end,
          named: true,
          type: "identifier",
          children: [],
          missing: start === end,
        });
        check(end);
        siblings.pop();
      }
  }
  check(0);
  assert.equal(probes, 541548);
});

test("a multibyte scalar at a Wasm input chunk boundary preserves following offsets", () => {
  for (const cut of [5118, 5119, 5120, 10238, 10239, 10240]) {
    const text = `//${" ".repeat(cut - 2)}🍒 ſ K\r\nfn ok() {}`;
    const syntax = complete(text);
    spans(text, syntax);
    const decl = syntax.declarations[0];
    assert(decl);
    assert.equal(spelling(text, decl.selection), "ok");
  }
});

test("line-leading minus distinguishes unary adjacency and binary subtraction", () => {
  for (const [expression, kind] of [
    ["-1", "unary_expr"],
    ["- 1", "binary_expr"],
  ] as const) {
    const text = `fn f(x:i64) -> i64 { x\n${expression} }`;
    const s = complete(text);
    assert(pathAt(s, text.indexOf(expression)).some((n) => n.type === kind));
  }
});

test("question mark distinguishes propagation of the name try from a numbered hole", () => {
  const propagate = "fn f(try: Result<u64, u64>) -> u64 { let _=try?\n0 }";
  const s = complete(propagate);
  assert(pathAt(s, propagate.indexOf("?")).some((n) => n.type === "question_expr"));
  const hole = "fn f(){ try?0:u64 }";
  const path = pathAt(complete(hole), hole.indexOf("?"));
  assert(path.some((n) => n.type === "try_result_expr"));
  assert(path.some((n) => n.type === "numbered_hole"));
});

test("test titles decode scalar escapes and literal dollar signs while raw titles keep their spelling", () => {
  const text = [
    'test "fr\\u{65}sh" {}',
    'test "S.\\x66resh" {}',
    'test "a$$b\\n\\u{+1f4a1}" {}',
    'test r#"fr\\u{65}sh"# {}',
    'test """',
    "    fr\\u{65}sh",
    '    """ {}',
  ].join("\n");
  const s = complete(text);
  assert.deepEqual(
    s.declarations.map((d) => d.name),
    ["fresh", "S.fresh", "a$b\n💡", "fr\\u{65}sh", "fresh"],
  );
});

test("invalid numeric escapes cannot produce complete test or property titles", () => {
  for (const sequence of ["\\x80", "\\u{d800}", "\\u{110000}"]) {
    const source = `prop "${sequence}" {}`;
    const parsed = parseSyntax(source);
    assert(!parsed.complete);
    const [error] = parsed.diagnostics;
    assert.equal(error?.code, "syntax.error");
    assert.equal(source.slice(error.start, error.end), sequence);
  }
  complete('test r#"\\x80"# {}\nprop "\\x7f\\u{10ffff}" {}');
});

test("trailing whitespace at the end of an unfinished block remains in the body", () => {
  const text = "fn f(x:u64){ let y = x\n ";
  const s = parseSyntax(text);
  const fn = s.root.children[0];
  assert(fn);
  assert.equal(child(fn, "body")?.end, text.length);
  assert.equal(s.diagnostics[0]?.code, "syntax.missing");
  assert.equal(s.diagnostics[0]?.end, text.length);
  spans(text, s);
});

test("body-less top-level contracts never appear complete", () => {
  for (const clause of ["requires flag", "ensures |y| y == x"]) {
    const syntax = parseSyntax(`fn f(x:u64) -> u64 ${clause}`);
    assert(!syntax.complete);
  }
  complete("trait T { fn f(flag: bool) }");
});

test("embedded NUL stays inside comments and characters", () => {
  const text = "// abc\0 fn within() {}\npub fn literal() -> u32 { '\0' }\n";
  const result = complete(text);
  assert.deepEqual(
    result.declarations.map((d) => d.name),
    ["literal"],
  );
  assert.equal(result.tokens[0]?.end, text.indexOf("\n"));
  assert.equal(result.tokens.at(-2)?.type, "char");
  spans(text, result);
  assert(!parseSyntax("fn \0f() {}").complete);
});

test("top-level signatures, empty test titles and inline block strings are incomplete", () => {
  for (const text of [
    "fn f(x:u64)",
    "fn f(x:u64);",
    'test "" {}',
    'prop r#""# {}',
    'fn f(){ """inline""" }',
  ]) {
    assert(!parseSyntax(text).complete, text);
  }
});

test("contract predicates end before a function's braced body", () => {
  for (const clause of [
    "requires x",
    "requires self.x",
    "requires pred(x)",
    "ensures |y| y == x",
    "ensures { y => y == x }",
  ]) {
    const text = `fn f(x:u64) -> u64 ${clause} { x }`;
    const syntax = complete(text);
    const fn = syntax.root.children[0];
    assert(fn);
    const body = child(fn, "body");
    assert(body);
    assert.equal(spelling(text, body), "{ x }");
    assert.equal(syntax.declarations[0]?.signature, text.slice(0, body.start).trimEnd());
  }
});

test("malformed contiguous radix words are not accepted as valid adjacent expressions", () => {
  for (const literal of ["0b100bad", "0o77bad", "0xffuNO"]) {
    const source = `fn f() { ${literal} }`;
    const syntax = parseSyntax(source);
    assert.equal(syntax.complete, false, literal);
    assert(
      syntax.diagnostics.some((d) => source.slice(d.start, d.end) === literal),
      literal,
    );
  }
  for (const literal of ["0b100u8", "0o77u16", "0xffu32"]) {
    assert.equal(parseSyntax(`fn f() { ${literal} }`).complete, true, literal);
  }
});
