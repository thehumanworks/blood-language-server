import assert from "node:assert/strict";
import { test } from "node:test";
import { type RenameResult, type SemanticFile, SemanticIndex } from "../src/resolve.js";
import { standardLibrary } from "../src/stdlib.js";
import { initializeSyntax, parseSyntax } from "../src/syntax.js";

await initializeSyntax();

function file(source: string, uri = "a", packageId = "demo"): SemanticFile {
  const { root, declarations, complete, diagnostics } = parseSyntax(source);
  assert(complete, JSON.stringify({ source, diagnostics }));
  return {
    uri,
    source,
    root,
    declarations,
    complete,
    packageId,
    writable: true,
    version: uri === "a" ? 1 : null,
  };
}

function workspace(...files: SemanticFile[]) {
  const index = new SemanticIndex();
  for (const file of files) index.update(file);
  index.setComplete(true);
  return index;
}

function apply(source: string, result: RenameResult, uri = "a") {
  assert(result.ok, JSON.stringify(result));
  let previous = source.length;
  for (const e of result.edits.filter((e) => e.uri === uri).reverse()) {
    assert(e.start < e.end && e.end <= previous);
    previous = e.start;
    source = source.slice(0, e.start) + e.newText + source.slice(e.end);
  }
  return source;
}

// Expected declaration indices refer to the sequence of x tokens in source
// order. A declaration resolves to itself, even before its scope begins.
const scopes: [string, number[]][] = [
  ["fn f(x: u64) -> u64 { let x = x + 1; x }", [0, 1, 0, 1]],
  ["fn f(x:u64, o: Option<u64>) -> u64 { let .Some(x) = o else { return x }; x }", [0, 1, 0, 1]],
  [
    "fn f(x:u64, o: Option<u64>) -> u64 { if o is .Some(x) && x > 0 { x } else { x } }",
    [0, 1, 1, 1, 0],
  ],
  ["fn f(x:u64, o: Option<u64>) -> bool { !(o is .Some(x)) || x > 0 }", [0, 1, 1]],
  [
    "fn f(x:u64, o: Option<u64>) -> u64 { match o { .Some(x) if x > 1 => x, _ => x } }",
    [0, 1, 1, 1, 0],
  ],
  ["fn f(x:u64) -> Vec<u64> { [x + 1 for x in 0..x if x > 0] }", [0, 2, 2, 0, 2]],
  [
    "fn f(x:u64) -> u64 { loop (x = x, y = x + 2) { if x == 0 { break y }; continue(x - 1, y) } }",
    [0, 1, 0, 0, 1, 1],
  ],
  ["fn f(x:u64) -> u64 { for x in 0..x { if x > 4 { break x } } else { x } }", [0, 1, 0, 1, 1, 0]],
  ["fn f(x:u64) -> u64 { let g: fn(u64) -> u64 = |x: u64| -> u64 x + 1; g(x) }", [0, 1, 1, 0]],
  ["fn f(x:u64) -> u64 { let g: fn(u64) -> u64 = { x => x + 1 }; g(x) }", [0, 1, 1, 0]],
  ["fn f(x: str) -> str from { x } { x }", [0, 0, 0]],
  ["const x: u64 = 7\nfn f(x:u64, n:u64 = x) -> u64 { x + n }", [0, 1, 0, 1]],
];

test("reference identity follows lexical and control-flow scopes", () => {
  for (const [source, expected] of scopes) {
    const index = workspace(file(source));
    const positions = [...source.matchAll(/\bx\b/g)].map((m) => m.index);
    const declarations = positions.map((pos) => index.resolveAt("a", pos)?.symbol?.selection.start);
    assert.deepEqual(
      declarations,
      expected.map((i) => positions[i]),
      source,
    );
    for (const target of new Set(expected)) {
      const at = positions[target];
      assert.notEqual(at, undefined);
      const id = index.resolveAt("a", at ?? 0)?.symbol?.id;
      assert(id);
      const refs = index.references(id, true).map((h) => h.start);
      assert.deepEqual(
        refs,
        positions.filter((_, i) => expected[i] === target),
        source,
      );
      const edits = index.rename("a", at ?? 0, "renamed");
      const updated = apply(source, edits);
      const expectedText = source.replace(/\bx\b/g, (x, offset) =>
        refs.includes(offset) ? "renamed" : x,
      );
      assert.equal(updated, expectedText, source);
      assert(parseSyntax(updated).complete);
    }
  }
});

test("a local rename does not depend on project completeness", () => {
  const index = new SemanticIndex();
  const source = "fn add(n:u64) -> u64 { n + n }";
  index.update(file(source));
  assert(!index.rename("a", 3, "plus").ok);
  assert.equal(
    apply(source, index.rename("a", source.indexOf("n:"), "a")),
    "fn add(a:u64) -> u64 { a + a }",
  );
});

test("namespace switches, package visibility, and exact qualified names", () => {
  const a = "namespace p\npriv fn run() -> u64 { 7 }\nfn first() -> u64 { p.run() }";
  const b =
    "namespace p\nfn sibling() -> u64 { run() }\nnamespace p.q\nfn other() -> u64 { p.run() }";
  const pub = "namespace p\npub fn run() -> u64 { 42 }";
  const index = workspace(file(a), file(b, "b"));
  const call = b.indexOf("run()");
  const qualified = b.lastIndexOf("run()");
  assert.equal(index.resolveAt("b", call)?.symbol?.uri, "a");
  assert.equal(index.resolveAt("b", qualified)?.symbol, undefined);
  assert.equal(index.resolveAt("a", a.lastIndexOf("run"))?.symbol?.uri, "a");
  index.update(file(pub, "c", "other"));
  assert.equal(index.resolveAt("b", call)?.symbol?.uri, "a");
  assert.equal(index.resolveAt("b", qualified)?.symbol?.uri, "c");
  assert.equal(index.resolveAt("a", a.lastIndexOf("run"))?.symbol?.uri, "c");
  index.update(file(b, "b", "unrelated"));
  assert.equal(index.resolveAt("b", call)?.symbol?.uri, "c");
  index.remove("c");
  assert.equal(index.resolveAt("b", call)?.symbol, undefined);
});

test("a companion uses its lexical namespace before its binding namespace", () => {
  const a = "namespace p\nstruct Row { n: u64 }\nfn Row.get(r: Row) -> u64 { r.n }";
  const b = "namespace p\nfn Row.more(r: Row) -> u64 { get(r) + r.get() + Row.get(r) }";
  const index = workspace(file(a), file(b, "b"));
  const qualified = () =>
    [...b.matchAll(/\bget\b/g)].map((m) => index.resolveAt("b", m.index)?.symbol?.qualifiedName);
  assert.deepEqual(qualified(), ["p.Row.get", "p.Row.get", "p.Row.get"]);
  assert.equal(index.resolveAt("b", b.indexOf("r.get") + 2)?.implicitReceiver, true);
  index.update(file("namespace p\nfn get(r: Row) -> u64 { 0 }", "c"));
  assert.deepEqual(qualified(), ["p.get", "p.Row.get", "p.Row.get"]);
  const plan = index.rename("a", a.indexOf("get"), "read");
  assert.equal(apply(b, plan, "b"), b.replaceAll(".get(", ".read("));
  const lower = "namespace p\nfn item.get() {}\nstruct item {}";
  index.update(file(lower, "d"));
  assert.equal(index.resolveAt("d", lower.indexOf("get"))?.symbol?.qualifiedName, "p.item.get");
  index.update(file(lower.split("struct")[0] ?? "", "d"));
  assert.equal(index.resolveAt("d", lower.indexOf("get"))?.symbol?.qualifiedName, "item.get");
});

test("field shorthand and labeled arguments retain their independent roles", () => {
  const a = [
    "namespace demo",
    "struct Row { num: u64, other: u64 = 1 }",
    "fn read(r: Row) -> u64 { r.num }",
    "fn f(num: u64) -> u64 { read(num: num) }",
    "fn build(num: u64) -> Row { Row { num } }",
    "fn get(r: Row) -> u64 { let Row { num, .. } = r; num }",
    "struct Other { num: str }",
    "fn unrelated(r: Other) -> str { r.num }",
  ].join("\n");
  const index = workspace(file(a));
  const edit = index.rename("a", a.indexOf("num"), "count");
  const after = apply(a, edit);
  assert(after.includes("read(count: num)"));
  assert(after.includes("Row { count: num }"));
  assert(after.includes("let Row { count: num, .. } = r; num"));
  assert(after.endsWith("str { r.num }"));
  assert(parseSyntax(after).complete);
  const local = index.rename("a", a.indexOf("num, .."), "amount");
  assert(apply(a, local).includes("let Row { num: amount, .. } = r; amount"));
  const parameter = index.rename("a", a.indexOf("build(num") + 6, "amount");
  assert(apply(a, parameter).includes("build(amount: u64) -> Row { Row { num: amount } }"));
});

test("bare interpolation, escaped words, comments, raw strings and UTF-16 offsets", () => {
  const source = `/// 🌙 q\r\nfn f(r#q: u64) -> str {\r// q\rlet _ = r"$q"\n"🌙 $q $$q \${r#q} $q.name"\n}`;
  const index = workspace(file(source));
  const start = source.indexOf("r#q");
  const q = index.resolveAt("a", start + 3);
  assert(q?.symbol && q.declaration);
  assert.deepEqual(
    index.references(q.symbol.id, false).map((r) => source.slice(r.start, r.end)),
    ["q", "r#q", "q"],
  );
  const renamed = apply(source, index.rename("a", start, "r#if"));
  assert.equal(
    renamed,
    `/// 🌙 q\r\nfn f(r#if: u64) -> str {\r// q\rlet _ = r"$q"\n"🌙 \${r#if} $$q \${r#if} \${r#if}.name"\n}`,
  );
  assert(parseSyntax(renamed).complete);
});

test("versioned project rename is all-or-nothing, includes recursion, and leaves self unchanged", () => {
  const a = "namespace p\nfn old(n:u64) -> u64 { if n == 0 { 0 } else { self(n-1) + old(n-1) } }";
  const b = "namespace p\nfn caller() -> u64 { old(3) + p.old(2) }";
  const index = workspace(file(a), file(b, "b"));
  const plan = index.rename("b", b.indexOf("old"), "next");
  assert.equal(apply(a, plan), a.replaceAll("old", "next"));
  assert.equal(apply(b, plan, "b"), b.replaceAll("old", "next"));
  assert(plan.ok);
  assert.deepEqual(
    plan.edits.map((e) => e.version),
    [1, 1, null, null],
  );
  index.update({ ...file(b, "b"), writable: false });
  assert(!index.rename("a", a.indexOf("old"), "next").ok);
  index.update({ ...file(b, "b"), complete: false });
  assert(!index.rename("a", a.indexOf("old"), "next").ok);
  index.update(file(b, "b"));
  index.update(file('Package { name: "demo", entry: "p.old" }', "manifest"));
  assert(!index.prepareRename("a", a.indexOf("old")));
  assert(!index.rename("a", a.indexOf("old"), "next").ok);
});

test("refuse capture of edited, untouched and previously unknown references", () => {
  const examples = [
    "fn f(x:u64) -> u64 { let y = 2u64; x + y }",
    "const y:u64 = 9\nfn f(x:u64) -> u64 { x + y }",
    "fn f(x:u64) -> u64 { x + y }",
    "fn f(x:u64, y:u64) -> u64 { x }",
    "fn f(x:u64) -> u64 { x + y.z() }",
    "fn x() {}\nfn y() {}",
    "fn x() {}\nfn f(y: u64) { x() }",
    "fn x() {}\nfn f() { y() }",
    "fn x() {}\nfn f() { quote { x() } }",
    "struct A { x:u64, y:u64 }",
    "struct A { x:u64 }\nfn f() { unknown.x }",
  ];
  for (const source of examples) {
    const index = workspace(file(source));
    const at = source.indexOf("x");
    assert(!index.rename("a", at, "y").ok, source);
    assert.equal(index.resolveAt("a", at)?.symbol?.name, "x");
  }
});

test("reject invalid names, malformed documents, and ambiguous bindings", () => {
  const source = "fn old(x: u64) -> u64 { x }";
  const index = workspace(file(source));
  for (const value of [
    "_",
    "self",
    "Self",
    "alpha-beta",
    "if",
    "::",
    "x\n",
    "é",
    "x".repeat(129),
    "r#",
    "r#r#ok",
  ]) {
    assert(!index.rename("a", source.indexOf("x"), value).ok, value);
  }
  assert(index.rename("a", source.indexOf("x"), "x".repeat(128)).ok);
  const broken = "fn old(x:u64) -> u64 { x";
  index.update({ ...file(source), source: broken, ...parseSyntax(broken) });
  assert(!index.rename("a", broken.indexOf("x"), "ok").ok);
  index.update(file(source));
  index.update(file(source, "b"));
  index.update(file("fn call() { old(5) }", "c"));
  assert.equal(index.resolveAt("c", 12)?.symbol, undefined);
  assert(!index.rename("c", 12, "new").ok);
});

test("all alternatives of a pattern define one binding", () => {
  const source =
    "enum Motion { Up(u64), Down(u64), Still }\nfn direction(x: Motion) -> u64 { match x { .Up(n) | .Down(n) => n, .Still => 0 } }";
  const index = workspace(file(source));
  const first = source.indexOf("Up(n)") + 3;
  const second = source.indexOf("Down(n)") + 5;
  const declaration = index.resolveAt("a", first);
  assert(declaration?.symbol);
  assert.equal(index.resolveAt("a", second)?.symbol?.id, declaration.symbol.id);
  assert.equal(index.references(declaration.symbol.id, false).length, 1);
  assert.equal(index.references(declaration.symbol.id, true).length, 3);
  assert.equal(
    apply(source, index.rename("a", second, "steps")),
    source.replaceAll(/\bn\b/g, "steps"),
  );
  const variant = source.indexOf("Up(");
  assert.equal(apply(source, index.rename("a", variant, "Rise")), source.replaceAll("Up", "Rise"));
});

test("layer operations capture state, while their parameters take priority", () => {
  const source =
    "service Counter { fn count() -> u64; }\nlayer Counter.Simple(n: u64): Counter { fn count() -> u64 { i } let i: u64 = n }";
  const index = workspace(file(source));
  const at = source.indexOf("{ i }") + 2;
  assert.equal(index.resolveAt("a", at)?.symbol?.kind, "let");
  assert.equal(apply(source, index.rename("a", at, "total")), source.replaceAll(/\bi\b/g, "total"));
});

test("completion at incomplete EOF and explicit primitive literal types", () => {
  const source = 'fn f(v: Vec<u64>) { let n = 5u64; let ok = true; let s = "text"; v.push(';
  const index = workspace({ ...file("fn f() {}"), source, ...parseSyntax(source) });
  assert.deepEqual(
    index
      .visibleAt("a", source.length)
      .filter((b) => b.kind !== "fn")
      .map((b) => [b.name, b.type]),
    [
      ["v", "Vec<u64>"],
      ["n", "u64"],
      ["ok", "bool"],
      ["s", "str"],
    ],
  );
  assert(!index.rename("a", source.indexOf("n ="), "x").ok);
});

test("reject duplicate declaration sites and test name collisions", () => {
  const source = "fn old() {}";
  const index = workspace(file(source), file(source, "b"));
  assert(!index.rename("a", 3, "next").ok);
  index.update(file('test "next" {}', "b"));
  assert(!index.rename("a", 3, "next").ok);
});

test("clause expressions cannot turn the function body into shorthand edits", () => {
  for (const source of [
    "fn f(x:u64) -> u64 ensures |y| y == x { x }",
    "fn f(x:bool) -> bool requires x { x }",
  ]) {
    const index = workspace({ ...file("fn stub() {}"), source, ...parseSyntax(source) });
    const result = index.rename("a", source.indexOf("x:"), "orig");
    if (result.ok) assert.equal(apply(source, result), source.replaceAll(/\bx\b/g, "orig"));
    else assert(!index.prepareRename("a", source.indexOf("x:")));
  }
});

test("bare patterns prefer the matched enum over a same-named global", () => {
  for (const other of ["fn Cat() -> u64 { 1 }", "struct Cat {}", "const Cat:u64=3"]) {
    const source = `enum A { Cat, Dog }\n${other}\nfn f(v:A)->u64 { match v { Cat=>1,Dog=>0 }}`;
    const index = workspace(file(source));
    const at = source.lastIndexOf("Cat");
    assert.equal(index.resolveAt("a", at)?.symbol?.qualifiedName, "A.Cat");
    const renamed = apply(source, index.rename("a", at, "Kitty"));
    assert.equal(renamed, source.replace("Cat,", "Kitty,").replace("Cat=>", "Kitty=>"));
    const declaration = source.indexOf(other) + other.indexOf("Cat");
    assert.equal(
      apply(source, index.rename("a", declaration, "Kitty")),
      source.replace(other, other.replace("Cat", "Kitty")),
    );
  }
});

test("reject synthetic impl marker collisions, dotted test titles and grammar changes", () => {
  for (const [source, from, to] of [
    [
      "trait Read { fn read(v:Self)->u64 }\nstruct Row { n:u64 }\nimpl Read for Row { fn read(v:Row)->u64 { v.n }}\nfn x()->u64 {0}",
      "x",
      "Read_for_Row",
    ],
    ['pub struct S {}\npub fn S.x() {}\ntest "S.fresh" { S.x() }', "x", "fresh"],
    ["fn id<T>(move x:T)->T { x }", "T", "String"],
    ["fn f(x:u64)->u64 { let t = x\n x }", "x", "is"],
  ] as const) {
    const index = workspace(file(source));
    assert(!index.rename("a", source.indexOf(from), to).ok, source);
  }
});

test("forked and live indexes isolate updates, removals and invalidation", () => {
  const defs = file("namespace pkg\nfn old() {}", "defs");
  const caller = file("fn use() { pkg.old() }");
  const live = workspace(defs, caller);
  const before = live.resolveAt("a", 15)?.symbol;
  assert(before);
  const copy = live.fork();
  copy.update(file("namespace pkg\nfn next() {}", "defs"));
  assert.equal(copy.resolveAt("a", 15)?.symbol, undefined);
  assert.equal(live.resolveAt("a", 15)?.symbol, before);
  assert.deepEqual(live.namespaces(), ["pkg"]);
  live.remove("defs");
  assert.equal(live.resolveAt("a", 15)?.symbol, undefined);
  assert.deepEqual(live.namespaces(), []);
  assert.deepEqual(copy.namespaces(), ["pkg"]);
  copy.update(file("fn use() { pkg.next() }"));
  assert.equal(copy.resolveAt("a", 15)?.symbol?.name, "next");
  assert(copy.rename("a", 15, "again").ok);
});

test("member completion preserves primitive aliases through function calls", () => {
  const source =
    "fn text(s:str)->str {s}\nfn f(s:str) { let x=s; let y=text(s); x.trim(); y.trim() }";
  const index = workspace(file(source));
  for (const m of source.matchAll(/\.trim/g)) {
    const result = index.membersAt("a", m.index + 1);
    assert.equal(result.kind, "value");
    assert.equal(result.receiver?.type, "str");
  }
});

test("a decoded test title also reserves the declaration key", () => {
  const source = 'fn x() {}\ntest "fr\\u{65}sh" { x() }';
  const index = workspace(file(source));
  assert(!index.rename("a", 3, "fresh").ok);
});

test("generic dispatch takes precedence over a same-spelled global function", () => {
  const source =
    "trait Named { fn number() -> u64; }\nfn T.number() -> u64 { 9 }\nfn f<T: Named>() -> u64 { T.number() }";
  const index = workspace(file(source));
  const call = source.lastIndexOf("T.number");
  const param = source.indexOf("T:");
  assert.equal(index.resolveAt("a", call)?.symbol?.selection.start, param);
  assert.equal(index.resolveAt("a", call + 2)?.symbol?.qualifiedName, "Named.number");
  const after = apply(source, index.rename("a", param, "U"));
  assert.equal(after, source.replace("<T:", "<U:").replace("{ T.number()", "{ U.number()"));
  const shadowed = "fn g<T: Named>(T: Row) -> u64 { T.number() }";
  const value = workspace(file(shadowed));
  assert.equal(value.resolveAt("a", shadowed.lastIndexOf("T."))?.symbol?.kind, "parameter");
  const fromStd = "fn f<T: std.Default>() -> T { T.default() }";
  assert.equal(
    apply(fromStd, workspace(file(fromStd)).rename("a", 5, "U")),
    fromStd.replaceAll("T", "U"),
  );
});

test("renaming nominal declarations cannot create a duplicate generated marker", () => {
  const source = "@derive(Eq)\nstruct Row { n:u64 }\nfn Eq_for_Record()->u64 {0}";
  const index = workspace(file(source));
  assert(!index.rename("a", source.indexOf("Row"), "Record").ok);
  const explicit =
    "trait Read { fn read(v:Self)->u64 }\nstruct Row { n:u64 }\nimpl Read for Row { fn read(v:Row)->u64 { v.n }}\nfn Readable_for_Row()->u64 {0}";
  assert(!workspace(file(explicit)).rename("a", explicit.indexOf("Read"), "Readable").ok);
});

test("renaming an uppercase field in a pattern cannot expose a bare case name", () => {
  for (const expr of ["let Row { X } = r; X", "match r { Row { X } => X }"]) {
    const source = `struct Row { X:u64 }\nfn get(r:Row) -> u64 { ${expr} }`;
    const index = workspace(file(source));
    assert(!index.rename("a", source.indexOf("X:"), "count").ok);
    const local = index.rename("a", source.lastIndexOf("X"), "n");
    assert(apply(source, local).includes("Row { X: n }"));
  }
});

test("preserve names used by derived codecs, enum tags and exported functions", () => {
  for (const [source, name] of [
    ["@derive(std.Json)\nstruct Data { x:u64 }", "x"],
    ["@derive(Copy, std.Json, std.Eq)\nenum Entry { One { x:u64 } }", "x"],
    ["@derive(std.JsonSchema)\nenum Entry { One }", "One"],
    ["@derive(std.Name)\nenum Entry { One }", "One"],
    ["@derive(cli.Value)\nenum Entry { One }", "One"],
    ['@export("external")\npub fn go() -> u64 { 1 }', "go"],
    ['@c_fn("callback")\npub fn go() -> u64 { 1 }', "go"],
  ] as const) {
    const index = workspace(file(source));
    const at = source.lastIndexOf(name);
    assert(!index.prepareRename("a", at), source);
    assert(!index.rename("a", at, name === "One" ? "First" : "fresh").ok, source);
  }
  const normal = "@derive(Copy, std.Eq, std.Hash)\nstruct Data { x:u64 }";
  assert(workspace(file(normal)).rename("a", normal.indexOf("x:"), "fresh").ok);
});

test("a local with the same spelling never captures the service of a provider", () => {
  const source =
    "service Counter { fn get() -> u64; }\nlayer Simple: Counter { fn get() -> u64 { 1 } }\nfn f(Counter:u64) -> u64 { provide { Counter = Simple } { Counter } }";
  const index = workspace(file(source));
  const use = source.indexOf("Counter =");
  assert.equal(index.resolveAt("a", use)?.symbol?.kind, "service");
  assert.equal(index.resolveAt("a", source.lastIndexOf("Counter"))?.symbol?.kind, "parameter");
  assert(
    apply(source, index.rename("a", source.indexOf("Counter:u64"), "count")).includes(
      "provide { Counter = Simple } { count }",
    ),
  );
});

test("duplicate reporting ignores fields, namespace repeats, other packages and incomplete files", () => {
  const one = file("namespace p\npriv fn helper() {}\nstruct One { n:u64 }");
  const two = file("namespace p\nfn helper() {}\nstruct Two { n:u64 }", "b");
  const foreign = file("namespace p\npriv fn helper() {}", "c", "other");
  const index = workspace(one, two, foreign);
  for (const uri of ["a", "b"])
    assert.deepEqual(
      index.duplicateDeclarations(uri).map((b) => b.name),
      ["helper"],
    );
  assert.deepEqual(index.duplicateDeclarations("c"), []);
  index.update({ ...two, complete: false });
  assert.deepEqual(index.duplicateDeclarations("a"), []);
  index.remove("b");
  assert.deepEqual(index.duplicateDeclarations("a"), []);
});

test("test and property titles reserve lexical keys without entering name lookup", () => {
  const source = [
    "namespace p",
    'test "sub.sam\\u{70}le" { assert true }',
    'prop "sample" { assert true }',
    "fn sub.sample() {}",
    "fn caller() { sample() }",
  ].join("\n");
  const sibling = file('namespace p.sub\nprop r#"sample"# { assert true }', "b");
  const foreign = file("namespace p\nfn sample() {}", "c", "other");
  const index = workspace(file(source), sibling);
  const call = source.lastIndexOf("sample");
  const kinds = (uri: string) => index.duplicateDeclarations(uri).map((s) => s.kind);
  assert.deepEqual(
    index.duplicateDeclarations("a").map((s) => s.qualifiedName),
    ["p.sub.sample"],
  );
  assert.deepEqual(kinds("b"), ["prop"]);
  assert.equal(index.resolveAt("a", call)?.symbol, undefined);
  assert.deepEqual(
    index.inNamespace("p").map((s) => s.name),
    ["caller"],
  );
  for (const offset of [source.indexOf("sub."), source.indexOf('"sample"')]) {
    assert.equal(index.prepareRename("a", offset), undefined);
    assert(!index.rename("a", offset, "other").ok);
  }
  const fork = index.fork();
  index.update({ ...sibling, complete: false });
  assert.deepEqual(index.duplicateDeclarations("a"), []);
  index.update(foreign);
  assert.deepEqual(index.duplicateDeclarations("a"), []);
  index.update(file("namespace p\npriv fn r#sample() {}", "b"));
  assert.deepEqual(kinds("a"), ["prop"]);
  assert.deepEqual(kinds("b"), ["fn"]);
  assert.equal(index.resolveAt("a", call)?.symbol?.uri, "b");
  assert.deepEqual(index.duplicateDeclarations("c"), []);
  assert.deepEqual(
    fork.duplicateDeclarations("a").map((s) => s.kind),
    ["test"],
  );
  fork.remove("b");
  assert.deepEqual(fork.duplicateDeclarations("a"), []);
});

test("collection and payload types preserve the declaration environment", () => {
  const std = {
    ...file(
      `namespace std
@prelude pub struct Vec<T> {}
pub fn Vec.new<T>() -> Vec<T> { Vec {} }
pub fn Vec.get<T>(v:Vec<T>,i:u64) -> T { v.get(i) }
@prelude pub enum Option<T> { Some { value:T }, None }
`,
      "std",
      "blood-stdlib",
    ),
    writable: false,
  };
  const prefix = "namespace p\nstruct Row { id:u64 }\nenum Maybe<T> { Found(T), Nothing }\n";
  const samples = [
    "fn f(rows: Vec<Row>) { for row in rows { row.id } }",
    "fn f(rows: [Row]) { for row in rows { row.id } }",
    "fn f(rows: [Row; 3]) { [row.id for row in rows] }",
    "fn f(rows: Vec<Row>) { let row = rows[0]; row.id }",
    "fn f(rows: Vec<Row>) { let row = rows.get(0)?; row.id }",
    "fn f() { let rows = Vec.new<Row>(); for row in rows { row.id } }",
    "fn f(opt: Option<Row>) { if opt is .Some(row) { row.id } }",
    "fn f(opt: Option<Row>) { let .Some(row) = opt else { return }; row.id }",
    "fn f(opt: Maybe<Row>) { match opt { .Found(row) => row.id, .Nothing => 0 } }",
    "fn f(opt: Maybe<Row>) { match opt { Maybe.Found(row) => row.id, .Nothing => 0 } }",
  ];
  for (const sample of samples) {
    const source = prefix + sample;
    const index = workspace(std, file(source));
    const offset = source.lastIndexOf("row.id");
    const receiver = index.resolveAt("a", offset)?.symbol;
    assert(receiver, sample);
    assert.equal(index.typeOf(receiver.id)?.qualifiedName, "p.Row", sample);
    assert.equal(index.resolveAt("a", offset + 4)?.symbol?.qualifiedName, "p.Row.id", sample);
    assert.deepEqual(
      index.membersAt("a", offset + 4).members.map((b) => b.name),
      ["id"],
      sample,
    );
  }
  const primitive = "fn f(rows:Vec<str>) { for row in rows { row.trim() } }";
  const index = workspace(std, file(primitive));
  assert.equal(index.membersAt("a", primitive.indexOf(".trim") + 1).receiver?.type, "str");
});

test("resolveTypeAt honors private names and independent packages", () => {
  const source = "namespace p\nfn f(r:Row) { r.id }";
  const index = workspace(file("namespace p\npriv struct Row { id:u64 }"), file(source, "b"));
  assert.equal(index.resolveTypeAt("b", source.indexOf("r.id"), "Row")?.qualifiedName, "p.Row");
  assert.equal(index.resolveTypeAt("b", source.indexOf("r.id"), "p.Row"), undefined);
  index.update(file(source, "b", "other"));
  assert.equal(index.resolveTypeAt("b", source.indexOf("r.id"), "Row"), undefined);
});

test("incomplete match arms retain their binders and array values stay distinct from elements", () => {
  const source =
    "struct Row { id:u64 }\nenum Maybe { Some(Row), None }\nfn f(o:Maybe) { match o { .Some(r) => r.";
  const index = workspace({ ...file("fn stub() {}"), source, ...parseSyntax(source) });
  assert(index.visibleAt("a", source.length).some((b) => b.name === "r"));
  assert.deepEqual(
    index.membersAt("a", source.length).members.map((b) => b.name),
    ["id"],
  );
  const literal = "struct Row { id:u64 }\nfn f(r: Row) { let rows = [r]; rows.id }";
  index.update(file(literal));
  assert.equal(index.resolveAt("a", literal.lastIndexOf("id"))?.symbol, undefined);
});

test("qualified and implicit variants distinguish the fields of each case", () => {
  const source =
    "enum Choice { Left { n:u64 }, Right { n:u64 } }\nfn make() -> Choice { Choice.Left { n:1 } }\nfn get(c:Choice)->u64 { match c { .Left { n }=>n, .Right { n:v }=>v } }";
  const index = workspace(file(source));
  const first = index.resolveAt("a", source.indexOf("n:u64"))?.symbol;
  assert(first);
  assert.equal(index.references(first.id, true).length, 3);
  const renamed = apply(source, index.rename("a", first.selection.start, "count"));
  assert(renamed.includes("Choice.Left { count:1 }"));
  assert(renamed.includes(".Left { count: n }=>n, .Right { n:v }=>v"));
});

test("layer helpers and range operands complete as qualified paths", () => {
  const index = workspace(...standardLibrary());
  for (const [prefix, name] of [
    ["std.sys.Stdio.Capture.", "feed_text"],
    ["std.sys.Stdio.Capture.", "stdout_text"],
    ["std.sys.Env.Test.", "set"],
    ["0..std.", "num"],
    ["0..std.num.", "min"],
  ] as const) {
    for (const suffix of ["", name.slice(0, 2), name]) {
      const source = `fn f() { ${prefix}${suffix} }`;
      index.update({ ...file("fn f() {}"), source, ...parseSyntax(source) });
      for (const length of new Set([0, suffix.length])) {
        const result = index.membersAt("a", source.indexOf(prefix) + prefix.length + length);
        const candidates = result.members.map((m) => m.name).concat(result.namespaces);
        assert.equal(result.kind, "namespace", source);
        assert(candidates.includes(name), source);
        assert(!candidates.includes("state"), source);
        if (prefix === "std.sys.Stdio.Capture.") assert(!candidates.includes("read_in"));
      }
    }
  }
  const full = 'fn f() { std.sys.Stdio.Capture.feed_text("abc") }';
  index.update(file(full));
  assert.equal(index.resolveAt("a", full.indexOf("Capture"))?.symbol?.kind, "layer");
  assert.equal(
    index.resolveAt("a", full.indexOf("feed_text"))?.symbol?.qualifiedName,
    "std.sys.Stdio.Capture.feed_text",
  );
});

test("equality on a typed value or method result supplies the implicit variant owner", () => {
  const source = `enum Maybe<T> { Yes { value:T }, No }
fn f(m: Maybe<str>, counts: Map<str,u64>) {
  assert m == .Yes("x") && m != .No
  assert counts.lookup("a") == .Some(2)
}`;
  const index = workspace(...standardLibrary(), file(source));
  for (const [name, expected] of [
    ["Yes", "Maybe.Yes"],
    ["No", "Maybe.No"],
    ["Some", "std.Option.Some"],
  ] as const) {
    assert.equal(index.resolveAt("a", source.lastIndexOf(name))?.symbol?.qualifiedName, expected);
  }
});

test("companion declarations conflict with enum cases in either direction", () => {
  for (const source of [
    "namespace scratch\npub enum A { C }\npub fn A.num() -> u64 {3}",
    'namespace scratch\npub enum A { C }\npub fn scratch.A.num() -> u64 {3}\ntest "t" { assert A.num()==3 }',
  ]) {
    const index = workspace(file(source));
    assert(!index.rename("a", source.indexOf("num"), "C").ok);
    assert(!index.rename("a", source.indexOf("C"), "num").ok);
  }
  const ordinary = "struct A { x:u64 }\nfn A.num()->u64 { 3 }\nfn read(v:A)->u64 { v.x + A.num() }";
  const index = workspace(file(ordinary));
  const updated = apply(ordinary, index.rename("a", ordinary.indexOf("num"), "x"));
  assert(updated.includes("v.x + A.x()"));
  const soa = "@derive(std.SoA)\nstruct Point { x:u64 }";
  assert(!workspace(file(soa)).rename("a", soa.indexOf("x:"), "fresh").ok);
});

test("namespace items and case names cannot take reserved operation or test keys", () => {
  for (const kind of ["trait", "service"]) {
    const source = `namespace scratch\npub ${kind} Counter { fn count() -> u64; }\npub fn Counter.mycount() -> u64 { 1 }`;
    const index = workspace(file(source));
    assert(!index.rename("a", source.indexOf("mycount"), "count").ok);
  }
  const source =
    'namespace scratch\npub enum A { B }\ntest "A.C" { assert true }\ntest "Y.B" { assert true }';
  const index = workspace(file(source));
  assert(!index.rename("a", source.indexOf("B }"), "C").ok);
  assert(!index.rename("a", source.indexOf("A {"), "Y").ok);
});

test("generic elements and trailing callback bindings resolve in the producer namespace", () => {
  const definitions =
    "namespace shop.cart\npub struct Line { amount:u64 }\npub fn list() -> Vec<Line> { [] }";
  const consumer =
    "namespace report\nstruct Line { unrelated:str }\nfn show() { let lines = shop.cart.list(); lines.sort_by { a,b => a.amount.cmp(b.amount) } }";
  const index = workspace(...standardLibrary(), file(definitions), file(consumer, "b"));
  const local = index.resolveAt("b", consumer.indexOf("lines ="))?.symbol;
  assert(local);
  assert.equal(index.elementTypeOf(local.id)?.qualifiedName, "shop.cart.Line");
  for (const pos of [consumer.indexOf("a.amount"), consumer.indexOf("b.amount")]) {
    assert.equal(index.resolveAt("b", pos + 2)?.symbol?.qualifiedName, "shop.cart.Line.amount");
    assert.equal(index.membersAt("b", pos + 2).members[0]?.name, "amount");
  }
});
