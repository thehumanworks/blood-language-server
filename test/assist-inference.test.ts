import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { type AssistContext, completion, hover, signatureHelp } from "../src/assist.js";
import { SemanticIndex } from "../src/resolve.js";
import { standardLibrary } from "../src/stdlib.js";
import { initializeSyntax, parseSyntax } from "../src/syntax.js";
import { Text } from "../src/text.js";

await initializeSyntax();
const index = new SemanticIndex();
for (const file of standardLibrary()) index.update(file);
const declarations = `namespace demo
@derive(Copy)
pub struct Row { count: u64 }
pub fn Row.add(r: Row, extra: u64) -> u64 { r.count + extra }
pub enum Wrap<T> { Full { item: T }, Empty }
pub enum Pair<A, B> { Both(A, B), Empty }
`;

function put(uri: string, text: string, offset = 0, packageId = "sample"): AssistContext {
  const syntax = parseSyntax(text);
  index.update({
    uri,
    version: 1,
    source: text,
    root: syntax.root,
    declarations: syntax.declarations,
    packageId,
    writable: true,
    complete: syntax.complete,
  });
  return { index, syntax, document: { uri, version: 1, source: new Text(text) }, offset };
}

put("file:///types.blood", declarations);

function editing(marked: string) {
  const source = `namespace demo\nfn f(r: Row, o: Option<Row>, rows: Vec<Row>, w: Wrap<Row>, pair: Pair<str,Row>) { ${marked}`;
  return put("file:///use.blood", source.replace("^", ""), source.indexOf("^"));
}

function names(body: string) {
  return completion(editing(body)).items.map((item) => item.label);
}

test("projection in a partial buffer preserves a concrete row across sibling files", () => {
  for (const source of [
    "for row in rows { row.^",
    "for row in [r, r] { row.^",
    "if o is .Some(row) { row.^",
    "match o { .Some(row) => row.^",
    "let .Some(row) = o else { return }; row.^",
    "if w is .Full(row) { row.^",
    "match pair { .Both(_, row) => row.^",
    "let row = rows.get(0)?; row.^",
    "let row = rows[0]; row.^",
    "rows[0].^",
    "rows.get(0)?.^",
    "let xs = Vec.new<Row>(); xs[0].^",
    "let xs = Vec.new<Row>(); for row in xs { row.^",
    "let xs = [r]; xs[0].^",
    "let xs = [Row { count: 1 }, r]; xs[0].^",
    "let xs = [r; 2]; for row in xs { row.^",
    "let xs = [row.^ for row in rows] }",
  ])
    assert.deepEqual(names(source), ["add", "count"], source);
});

test("inferred fixed arrays and unknown element types stay distinct", () => {
  for (const source of [
    "let rows = [r]; rows.^",
    "let rows = [r, r]; rows.^",
    "let rows = [r; 2]; rows.^",
  ]) {
    const choices = completion(editing(source)).items;
    assert(!choices.some((i) => i.label === "push" || i.label === "add"), source);
    assert(
      choices.some((i) => i.label === "len"),
      source,
    );
    // 0.0.30 has std.slice.count(predicate); this is not the element's count field.
    const counts = choices.filter((i) => i.label === "count");
    assert.equal(counts.length, 1, source);
    assert.match(counts[0]?.detail ?? "", /^pub fn std\.slice\.count</);
  }
  assert(names("let xs = Vec.new<Row>(); xs.^").includes("push"));
  const shadowed = names('if o is .Some(x) { let x = "str"; x.^');
  assert(shadowed.includes("trim") && !shadowed.includes("add"));
  for (const source of [
    "let rows = []; rows[0].^",
    "let rows = [r, missing]; rows[0].^",
    "let rows = [r, 1u64]; for row in rows { row.^",
    "let rows = [r, 1u64]; rows[0].^",
    "let row = o; row.^",
    "if w is .Absent(row) { row.^",
  ])
    assert(!names(source).includes("count"), source);
});

test("projected members share hover and signature help", () => {
  const doc = editing("rows[0].co^unt }");
  const info = hover(doc);
  assert(info && typeof info.contents === "object" && "kind" in info.contents);
  assert(info.contents.value.includes("count: u64"));
  const call = signatureHelp(editing("rows[0].add(^) }"));
  assert.deepEqual(call?.signatures[0]?.parameters, [{ label: "extra: u64" }]);
});

// An original VM fixture. Every marker abbreviates a member name to its first letter.
const fixture = `namespace demo
pub fn maybe(o: Option<Row>) -> u64 {
    if o is .Some(row) { return row.c^ }
    0
}
pub fn pattern(o: Wrap<Row>) -> u64 {
    let .Full(row) = o else { return 0 }
    row.c^
}
pub fn choose(o: Pair<u64, Row>) -> u64 {
    match o { .Both(_, row) => row.c^, .Empty => 0 }
}
pub fn total(rows: Vec<Row>) -> u64 {
    let n: u64 = 0
    for row in rows { n += row.c^ }
    n + rows[0].c^
}
pub fn from_get(rows: Vec<Row>) -> u64 fails { NotFound } {
    let row = rows.get(0)?
    row.c^
}
pub fn from_list() -> u64 {
    let rows = [Row {count: 1}, Row {count: 2}]
    let row = rows[0]
    row.c^ + rows[1].a^(1)
}
pub fn from_empty() -> u64 {
    let rows = Vec.new<Row>()
    rows.p^(Row { count: 2 })
    rows[0].c^
}
test "projected values" {
    let one = Row {count: 1}
    assert maybe(.Some(one)) == 1
    assert pattern(.Full(one)) == 1
    assert choose(.Both(9, one)) == 1
    assert total([one]) == 2
    assert from_get([one])? == 1
    assert from_list() == 4
    assert from_empty() == 2
}
`;

test("execute the projected member completion edits in the released VM", {
  skip: !process.env.BLOOD_BIN,
}, (t) => {
  const executable = process.env.BLOOD_BIN;
  assert(executable && isAbsolute(executable));
  const cwd = mkdtempSync(join(tmpdir(), "blood-projected-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const doc = put("file:///use.blood", fixture.replaceAll("^", ""));
  let result = doc.document.source;
  const markers = [...fixture.matchAll(/\.([cap])\^/g)];
  for (let i = markers.length - 1; i >= 0; i--) {
    const marker = markers[i];
    assert(marker);
    const offset = marker.index + 2 - i;
    const label = marker[1] === "c" ? "count" : marker[1] === "a" ? "add" : "push";
    const edit = completion({ ...doc, offset }).items.find(
      (item) => item.label === label,
    )?.textEdit;
    assert(edit && "range" in edit, `Missing ${label} at ${offset}`);
    result = result.apply([{ range: edit.range, text: edit.newText }]);
  }
  writeFileSync(join(cwd, "package.blood"), 'Package { name: "demo" }\n');
  writeFileSync(join(cwd, "types.blood"), declarations);
  writeFileSync(join(cwd, "main.blood"), result.text);
  const report = JSON.parse(
    execFileSync(
      executable,
      ["--db", join(cwd, "db"), "--json", "test", "--engine", "vm", "--offline"],
      { cwd, encoding: "utf8", timeout: 30000 },
    ),
  );
  assert.equal(report.passed, 1);
});

test("unknown and private element bindings do not borrow fields from a similarly named row", () => {
  put(
    "file:///other.blood",
    "namespace other\npub struct Row { pub label: str, priv hidden: str }",
    0,
    "other",
  );
  const probe = (declaration: string) => {
    const text = `namespace demo\n${declaration}`;
    return completion(put("file:///privacy.blood", text, text.length)).items.map((i) => i.label);
  };
  assert.deepEqual(probe("fn f(rows: Vec<other.Row>) { rows[0]."), ["label"]);
  assert.deepEqual(probe("fn f(rows: Vec<Missing>) { rows[0]."), []);
  assert.deepEqual(probe("fn f(a: Row, b: other.Row) { let values=[a,b]; values[0]."), []);
  assert.deepEqual(probe("struct Vec<T> { item: T }\nfn f(rows: Vec<Row>) { rows[0]."), []);
  index.remove("file:///privacy.blood");
  index.remove("file:///other.blood");
});

test("foreign collection and match results retain their declaring namespace", () => {
  put(
    "file:///shop.blood",
    `namespace shop
    pub struct Line { qty: u64 }
    pub fn Line.total(line: Line)->u64 { line.qty }
    pub fn list() -> Vec<Line> { [Line { qty: 1 }] }
    pub enum Status { Open, Paid }
    pub fn status() -> Status { .Open }`,
    0,
    "shop",
  );
  function choices(body: string) {
    const source = `namespace app\nstruct Line { local: bool }\nfn f() { ${body}`;
    const doc = put("file:///app.blood", source.replace("^", ""), source.indexOf("^"), "app");
    return completion(doc).items.map((i) => i.label);
  }
  for (const suffix of ["total() }", "() }", ""]) {
    assert.deepEqual(choices(`let lines = shop.list(); lines[0].^${suffix}`), ["qty", "total"]);
  }
  assert.deepEqual(choices("shop.list()[0].^"), ["qty", "total"]);
  for (const suffix of ["Open => 0, .Paid => 1 } }", " => 0, .Paid => 1 } }", ""]) {
    assert.deepEqual(choices(`match shop.status() { .^${suffix}`), ["Open", "Paid"]);
  }
  index.remove("file:///shop.blood");
  index.remove("file:///app.blood");
});
