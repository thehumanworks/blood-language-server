import assert from "node:assert/strict";
import test from "node:test";
import type { SemanticTokensLegend } from "vscode-languageserver-protocol";
import { SemanticIndex } from "../src/resolve.js";
import { semanticLegend, semanticTokens } from "../src/semantic.js";
import { initializeSyntax, parseSyntax, type Syntax, type SyntaxNode } from "../src/syntax.js";
import { type Encoding, type Span, Text } from "../src/text.js";

await initializeSyntax();
const uri = "file:///sample.blood";
const encodings: Encoding[] = ["utf-8", "utf-16", "utf-32"];

function indexFile(text: string, syntax: Syntax) {
  const index = new SemanticIndex();
  index.update({
    uri,
    version: 1,
    packageId: "p",
    source: text,
    writable: true,
    declarations: syntax.declarations,
    complete: syntax.complete,
    root: syntax.root,
  });
  return index;
}

// Decode against an independent boundary table. Any illegal column, overlap,
// line break, nonpositive width or unsupported legend entry fails the test.
function decode(text: string, encoding: Encoding, data: number[], legend: SemanticTokensLegend) {
  const lines = text.split(/\r\n?|\n/).map((line) => {
    const offsets = new Map([[0, 0]]);
    let wire = 0;
    let units = 0;
    for (const c of line) {
      wire += encoding === "utf-8" ? Buffer.byteLength(c) : encoding === "utf-16" ? c.length : 1;
      units += c.length;
      offsets.set(wire, units);
    }
    return { line, offsets };
  });
  const words: string[] = [];
  let row = 0,
    column = 0,
    end = 0;
  assert.equal(data.length % 5, 0);
  for (let i = 0; i < data.length; i += 5) {
    const [dr, dc, width, kind, flags] = data.slice(i, i + 5) as [
      number,
      number,
      number,
      number,
      number,
    ];
    assert(dr >= 0 && dc >= 0 && width > 0);
    row += dr;
    column = dr ? dc : column + dc;
    assert(dr > 0 || column >= end);
    end = column + width;
    const line = lines[row];
    assert(line);
    const a = line.offsets.get(column);
    const b = line.offsets.get(end);
    assert(a !== undefined && b !== undefined);
    const role = legend.tokenTypes[kind];
    assert(role);
    assert(flags >= 0 && flags < 2 ** legend.tokenModifiers.length);
    const markers = legend.tokenModifiers.filter((_, bit) => flags & (1 << bit));
    words.push([line.line.slice(a, b), role, ...markers].join(":"));
  }
  return words;
}

function tokens(text: string, encoding: Encoding = "utf-16", span?: Span, legend = semanticLegend) {
  const syntax = parseSyntax(text);
  assert(syntax.complete, JSON.stringify(syntax.diagnostics));
  const source = new Text(text, encoding);
  const response = semanticTokens(
    { uri, source, version: 1 },
    syntax,
    indexFile(text, syntax),
    span && source.range(span),
    legend,
  );
  return decode(text, encoding, response.data, legend);
}

test("semantic roles refine identifiers inside interpolated strings across encodings", () => {
  const text = `/// Chat\r\npub fn greet(name: str) -> str { "🍁 $name:\${name}" }`;
  for (const encoding of encodings) {
    assert.deepEqual(tokens(text, encoding), [
      "/// Chat:comment:documentation",
      "pub:keyword",
      "fn:keyword",
      "greet:function:declaration",
      "name:parameter:declaration",
      "str:type:defaultLibrary",
      "->:operator",
      "str:type:defaultLibrary",
      '"🍁 :string',
      "$:operator",
      "name:parameter",
      "::string",
      "${:operator",
      "name:parameter",
      "}:operator",
      '":string',
    ]);
  }
});

test("declarations, receivers, properties, constants, assignments and shortened legends", () => {
  const text = [
    "namespace demo",
    "struct Color { r: u64 }",
    "const RED: u64 = 1u64",
    "fn Color.red(c: Color) -> u64 { c.r }",
    "fn f(c: Color) -> u64 { let n = RED; n += 1; c.red() + n }",
  ].join("\r");
  const full = tokens(text);
  for (const token of [
    "demo:namespace:declaration",
    "Color:struct:declaration",
    "r:property:declaration",
    "RED:variable:declaration:readonly",
    "RED:variable:readonly",
    "red:method:declaration",
    "r:property",
    "n:variable:declaration",
    "n:variable:modification",
    "red:method",
  ])
    assert(full.includes(token), token);
  const start = text.indexOf("red");
  assert.deepEqual(tokens(text, "utf-8", { start, end: start + 3 }), ["red:method:declaration"]);
  const legend = { tokenTypes: ["function", "type", "variable"], tokenModifiers: ["modification"] };
  const limited = tokens(text, "utf-32", undefined, legend);
  for (const token of ["red:function", "Color:type", "n:variable:modification", "r:variable"]) {
    assert(limited.includes(token), token);
  }
  assert.deepEqual(tokens(text, "utf-16", undefined, { tokenTypes: [], tokenModifiers: [] }), []);
});

test("escaped, generic, contextual and scalar names retain their actual roles", () => {
  const text = `fn id<T>(x: T) -> T { x }
fn f(r#fn: u64, str: str, scope: str) -> u64 {
  let y = scope; let s = "$str:\${str}"; id<u64>(r#fn)
}`;
  const full = tokens(text);
  assert.equal(full.filter((x) => x === "T:typeParameter").length, 2);
  assert.equal(full.filter((x) => x === "str:parameter").length, 2);
  for (const token of [
    "T:typeParameter:declaration",
    "r#fn:parameter:declaration",
    "r#fn:parameter",
    "scope:parameter",
    "id:function",
  ])
    assert(full.includes(token), token);
  assert(!full.includes("str:keyword"));
  const form = tokens("@derive(Copy) pub enum Color { Red, Blue }\nfn f() -> Color { .Red }");
  assert(form.includes("Red:enumMember:declaration:readonly"));
  assert(form.includes("derive:decorator"));
  assert(tokens('Package { name: "sample" }').includes("name:property"));
});

test("self expressions remain keywords regardless of resolution, distinct from Self and names", () => {
  const text = [
    "type Month = u8 where self >= 1 && self <= 12",
    "fn Count.next(x: Count) { self.r#type(true, 'a') }",
    "trait Copy { fn clone(x: Self) -> Self; }",
    "@self fn f(r#self: u64) -> u64 { r#self }",
  ].join("\n");
  for (const encoding of encodings) {
    assert.deepEqual(
      tokens(text, encoding).filter((token) => /^(?:r#)?[sS]elf:/.test(token)),
      [
        "self:keyword",
        "self:keyword",
        "self:keyword",
        "Self:type:defaultLibrary",
        "Self:type:defaultLibrary",
        "self:decorator",
        "r#self:parameter:declaration",
        "r#self:parameter",
      ],
    );
  }
});

test("literal data stays literal and single-line, including empty lines and clipped ranges", () => {
  const text = `test "$a \${b}" { let raw = r##"$a"##; b"bytes"; c"c" }`;
  const full = tokens(text).filter((t) => t.endsWith(":string"));
  assert.deepEqual(full, [
    `"$a \${b}":string`,
    'r##"$a"##:string',
    'b"bytes":string',
    'c"c":string',
  ]);
  for (const encoding of encodings) {
    const block = 'fn f() -> str { """\r\n    apple\r\n\r\n    🎹pear\r\n    """ }';
    const start = block.indexOf("apple") + 2;
    const end = block.indexOf("pear") + 1;
    assert.deepEqual(tokens(block, encoding, { start, end }), ["ple:string", "    🎹p:string"]);
    assert.deepEqual(tokens(block, encoding, { start, end: start }), []);
  }
});

test("block holes resolve names while byte and C strings keep their dollars", () => {
  const text = `fn f(x: str) -> str {
  let bytes = b"$x"
  let cstr = c"$$x"
  """
    hello $x \${x}
    """
}`;
  const result = tokens(text);
  assert.equal(result.filter((t) => t === "x:parameter").length, 2);
  assert(result.includes('b"$x":string'));
  assert(result.includes('c"$$x":string'));
  assert(tokens("fn f() { foo@#abcd() }").includes("@#abcd:decorator"));
  const holes = tokens("fn f() { ?3: u64 }");
  assert(holes.includes("?:operator"));
  assert(holes.includes("3:number"));
});

function* inputs(depth: number, text = ""): Generator<string> {
  yield text;
  if (depth) for (const c of ["a", "é", "🌱", "🌲", "\r", "\n"]) yield* inputs(depth - 1, text + c);
}

test("exhaustive ordered token subsets round-trip on the editing model's alphabet", () => {
  const index = new SemanticIndex();
  let count = 0;
  for (const text of inputs(3)) {
    let offset = 0;
    const leaves: SyntaxNode[] = [];
    for (const c of text) {
      if (c !== "\r" && c !== "\n")
        leaves.push({
          start: offset,
          end: offset + c.length,
          type: "number",
          named: true,
          children: [],
        });
      offset += c.length;
    }
    for (const encoding of encodings) {
      const source = new Text(text, encoding);
      for (let mask = 0; mask < 2 ** leaves.length; mask++) {
        const children = leaves.filter((_, i) => mask & (1 << i));
        const root = { type: "source_file", named: true, start: 0, end: text.length, children };
        const syntax = {
          root,
          complete: true,
          declarations: [],
          tokens: children,
          diagnostics: [],
          folds: [],
        };
        const { data } = semanticTokens({ uri, source, version: 1 }, syntax, index);
        const expected = children.map((n) => `${text.slice(n.start, n.end)}:number`);
        assert.deepEqual(decode(text, encoding, data, semanticLegend), expected);
        ++count;
      }
    }
  }
  assert.equal(count, 3333);
});

test("interrupted source prefixes emit only valid tokens", () => {
  const sample = `/// 🌡\r\nfn read<Z>(x: Z) -> str { let a = "🍎 \${"${"$"}x"} $x"; a }\rtest "α" { r#"🍒"# }`;
  let text = "";
  for (const symbol of sample) {
    text += symbol;
    const syntax = parseSyntax(text);
    const index = indexFile(text, syntax);
    for (const encoding of encodings) {
      const source = new Text(text, encoding);
      const { data } = semanticTokens({ uri, source, version: 1 }, syntax, index);
      decode(text, encoding, data, semanticLegend);
    }
  }
});
