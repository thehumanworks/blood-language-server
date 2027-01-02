import assert from "node:assert/strict";
import { test } from "node:test";
import type { CompletionItem, SignatureHelp, TextEdit } from "vscode-languageserver-protocol";
import { type AssistContext, completion, hover, signatureHelp } from "../src/assist.js";
import { SemanticIndex } from "../src/resolve.js";
import { isStandardLibrary, standardLibrary } from "../src/stdlib.js";
import { initializeSyntax, parseSyntax } from "../src/syntax.js";
import { type Encoding, Text } from "../src/text.js";

await initializeSyntax();
const uri = "file:///example/main.blood";
const withStd = new SemanticIndex();
for (const file of standardLibrary()) withStd.update(file);

function query(
  marked: string,
  index = new SemanticIndex(),
  encoding: Encoding = "utf-16",
): AssistContext {
  const offset = marked.indexOf("^");
  assert(offset >= 0 && offset === marked.lastIndexOf("^"), "Expected one cursor");
  const text = marked.replace("^", "");
  const source = new Text(text, encoding);
  const syntax = parseSyntax(text);
  index.update({
    uri,
    packageId: "example",
    version: 1,
    writable: true,
    declarations: syntax.declarations,
    source: text,
    root: syntax.root,
    complete: syntax.complete,
  });
  return { document: { uri, version: 1, source }, index, syntax, offset };
}

function labels(context: AssistContext) {
  return completion(context).items.map((item) => item.label);
}

function edit(item?: CompletionItem): TextEdit {
  assert(item?.textEdit && "range" in item.textEdit);
  return item.textEdit;
}

function active(help: SignatureHelp | null) {
  const signature = help?.signatures[0];
  assert(signature);
  const label = signature.parameters?.[help?.activeParameter ?? 0]?.label;
  assert(label);
  return typeof label === "string" ? label : signature.label.slice(...label);
}

test("bundled declarations match the pinned public inventory and use virtual locations", () => {
  const files = standardLibrary();
  assert.equal(files.length, 293);
  assert(files.every((file) => !file.writable && isStandardLibrary(file.uri) && !file.source));
  const top = files.flatMap((file) => file.declarations);
  assert.equal(top.length, 6509);
  assert.equal(top.filter((d) => d.prelude).length, 25);
  assert(
    !top.some((d) => d.private || d.kind === "impl" || d.children.some((child) => child.private)),
  );
  assert(top.some((d) => d.name === "std.url.QueryParams.parse"));
  const stdio = top.find((d) => d.name === "std.sys.Stdio");
  assert(
    stdio?.children.some((c) => c.name === "write_out" && c.documentation?.includes("<stdout>")),
  );
  assert(!stdio?.children.some((c) => c.name === "write_out_progress"));
});

test("completion replaces exactly one raw identifier and preserves astral text", () => {
  for (const encoding of ["utf-8", "utf-16", "utf-32"] as const) {
    const doc = query('fn run(r#if: str) { "🌙"\r\n "é🌙" r#i^zz }', undefined, encoding);
    const item = completion(doc).items.find((item) => item.label === "if");
    const { range, newText } = edit(item);
    const applied = doc.document.source.apply([{ range, text: newText }]);
    assert.equal(applied.text, 'fn run(r#if: str) { "🌙"\r\n "é🌙" r#if }');
  }
});

test("dotted completion is scoped to the receiver even with an incomplete tail", () => {
  const header =
    'namespace p\nstruct Book { title: str }\nfn Book.pages(b: Book) -> u64 { 2 }\nfn Book.new() -> Book { Book { title: "" } }\n';
  const values = labels(query(`${header}fn f(b: Book) { b.^ }`));
  assert(values.includes("title") && values.includes("pages"));
  assert(!values.includes("new") && !values.includes("Book"));
  assert(labels(query(`${header}fn f() { Book.n^ }`)).includes("new"));
  assert.deepEqual(labels(query(`${header}fn f() { unknown.^ }`)), []);
  assert.deepEqual(labels(query(`${header}fn f() { Book.t^ }`)), []);
});

test("dotted completion includes public qualified services and excludes private operations", () => {
  assert(labels(query("fn f() { std.sy^ }", withStd)).includes("sys"));
  const operations = labels(query("fn f() { std.sys.Stdio.wri^ }", withStd));
  assert(operations.includes("write_out") && !operations.includes("write_out_progress"));
  assert(!labels(query("fn f() { std.r^ }", withStd)).includes("rt"));
  assert(labels(query("fn f(xs: Vec<u64>) { xs.pu^ }", withStd)).includes("push"));
  assert(labels(query("fn f(s: str) { s.tri^ }", withStd)).includes("trim"));
});

test("code holes allow local names and member completion but strings and comments are silent", () => {
  for (const contents of [
    '"lo^"',
    'r#"lo^"#',
    'b"lo^"',
    'c"lo^"',
    "'l^'",
    "// lo^\n",
    '"$$lo^"',
    '"$local.lo^"',
    '"lo^',
  ]) {
    const context = query(`fn f(local: str) { ${contents} }`);
    assert.deepEqual(labels(context), [], contents);
    assert.equal(hover(context), null, contents);
    assert.equal(signatureHelp(context), null, contents);
  }
  const hole = query('fn f(local: str) { "$lo^" }');
  assert.deepEqual(labels(hole), ["local"]);
  assert(labels(query(`fn f(local: str) { "\${local.tri^()}" }`, withStd)).includes("trim"));
});

test("syntax-aware completion preserves existing object and package fields", () => {
  const prefix = "struct Config { port: u64, host: str }\nfn main() { Config { port: 5, ";
  const result = completion(query(`${prefix}^ } }`));
  assert(!result.items.some((item) => item.label === "port"));
  assert.equal(edit(result.items.find((item) => item.label === "host")).newText, "host: ");
  const config = query('Package { name: "x"\n^ }');
  assert(labels(config).includes("version") && !labels(config).includes("name"));
  assert.deepEqual(labels(query("Workspace { mem^ }")), ["members"]);
  assert(labels(query("@der^\nstruct Config {}")).includes("derive"));
});

test("hover includes the declaration and its attached docs, with safe Markdown rendering", () => {
  const context = query(
    'namespace demo\n/// [read](command:run) <img src=x>\n// aside\n@inline\n/// Return the input.\npub fn echo(value: str) -> str { value }\nfn f() { e^cho("x") }',
  );
  const plain = hover(context);
  assert(plain && typeof plain.contents === "object" && "kind" in plain.contents);
  assert.equal(plain.contents.kind, "plaintext");
  assert(plain.contents.value.includes("fn echo(value: str) -> str"));
  assert(plain.contents.value.includes("[read](command:run) <img src=x>\nReturn the input."));
  assert(plain.range);
  const { start, end } = context.document.source.span(plain.range);
  assert.equal(context.document.source.text.slice(start, end), "echo");
  const rich = hover({ ...context, markdown: true });
  assert(rich && typeof rich.contents === "object" && "kind" in rich.contents);
  assert.equal(rich.contents.kind, "markdown");
  assert(rich.contents.value.startsWith("```blood\n"));
  assert(!rich.contents.value.includes("](command:") && !rich.contents.value.includes("<img"));
});

const header =
  "fn outer(a: u64, b: u64, c: u64, d: u64) {}\nfn inner<A,B>(left: A,right: B) {}\nfn caller() { ";
test("signature recovery ignores separators inside nested expressions and opaque tokens", () => {
  for (const arg of [
    "inner<u64,u64>(1,2)",
    "inner<Vec<str>,Vec<(str,u64)>>(x,y)",
    "(1,2)",
    "[1,2]",
    'r#"x),("#',
    '"x),("',
    `"\${inner(1,2)}"`,
    "a < b",
    "a >> b",
    "Row { n: 1, v: 2 }",
    "|x,y| x+y",
    "{ x,y => x+y }",
    "1 // (,),\n",
  ]) {
    const context = query(`${header}outer(${arg}, ^2, 3, 4) }`);
    assert.equal(active(signatureHelp(context)), "b: u64", arg);
  }
  assert.equal(active(signatureHelp(query(`${header}outer(1\n2\n^3\n4) }`))), "c: u64");
  assert.equal(active(signatureHelp(query(`${header}outer(inner(1, ^`))), "right: B");
  assert.equal(active(signatureHelp(query(`${header}outer(1, inner(2,3), ^`))), "c: u64");
  assert.equal(signatureHelp(query(`${header}outer(1, unknown(^)) }`)), null);
  assert.equal(signatureHelp(query(`${header}outer\n(^) }`)), null);
  assert.equal(signatureHelp(query(`${header}outer(1,2)^ }`)), null);
});

test("labeled options occupy a single argument and labels never repeat", () => {
  const code =
    "struct Opt { first: u64, second: u64 }\nfn use(n: u64, opts: Opt, more: u64 = 0) {}\nfn g() { use(1, first: 2, ";
  assert.equal(active(signatureHelp(query(`${code}second: ^3) }`))), "opts: Opt");
  const result = completion(query(`${code}^) }`));
  assert(!result.items.some((item) => item.label === "first"));
  assert.equal(edit(result.items.find((item) => item.label === "second")).newText, "second: ");
});

test("signature labels use UTF-16 offsets independently of the negotiated source encoding", () => {
  for (const encoding of ["utf-8", "utf-16", "utf-32"] as const) {
    const doc = query(
      'fn title(value: str = "🥾", n: u64 = 5) -> str { value }\nfn main() { title("é", ^2) }',
      undefined,
      encoding,
    );
    const help = signatureHelp({ ...doc, labelOffsetSupport: true });
    assert(Array.isArray(help?.signatures[0]?.parameters?.[1]?.label));
    assert.equal(active(help), "n: u64 = 5");
    assert.equal(signatureHelp(doc)?.signatures[0]?.parameters?.[1]?.label, "n: u64 = 5");
  }
});

test("instance and static calls distinguish the implicit receiver", () => {
  assert.equal(
    active(signatureHelp(query("fn f(mut v: Vec<u64>) { v.push(^) }", withStd))),
    "move x: T",
  );
  assert.equal(
    active(signatureHelp(query("fn f(mut v: Vec<u64>) { Vec.push(^) }", withStd))),
    "mut v: std.Vec<T>",
  );
  assert.equal(
    active(signatureHelp(query("fn f() { std.sys.Stdio.write_out(^) }", withStd))),
    "bytes: [u8]",
  );
  assert.equal(active(signatureHelp(query("fn f() { Option.Some(^) }", withStd))), "value: T");
  assert.equal(
    active(signatureHelp(query("enum E { Point(u64, str) } fn f() { E.Point(4,^) }"))),
    "str",
  );
});

test("implicit enum variants follow the scrutinee or expected type", () => {
  for (const expr of [
    "if x is .^ { }",
    "match x { .^ }",
    "let value: Option<u64> = .^",
    "return .^",
  ]) {
    const doc = query(`fn f(x: Option<u64>) -> Option<u64> { ${expr} }`, withStd);
    assert.deepEqual(labels(doc), ["None", "Some"], expr);
  }
  assert.deepEqual(labels(query("fn f() { Option<u64>.No^ }", withStd)), ["None"]);
});

test("word selection respects effects, literal heads and generic specialization", () => {
  const needed = labels(query("fn f() needs { std.sys.^ } {}", withStd));
  assert(needed.includes("Stdio") && !needed.includes("IoError"));
  const failures = labels(query("fn f() fails { std.sys.^ } {}", withStd));
  assert(failures.includes("IoError") && !failures.includes("Stdio"));
  assert(labels(query("fn f() { let x: ^ }")).includes("u64"));
  assert(labels(query('fn f() { let x = "one"\n x.tri^ }', withStd)).includes("trim"));
  assert(labels(query("fn f() { let x=5u64\n x.to^ }", withStd)).includes("to_i32"));
  assert(labels(query("fn f(xs: Vec<u8>) { xs.push_b^ }", withStd)).includes("push_byte"));
  assert(!labels(query("fn f(xs: Vec<u64>) { xs.push_b^ }", withStd)).includes("push_byte"));
  assert(labels(query("fn f(xs: [u8]) { xs.is_valid^ }", withStd)).includes("is_valid_utf8"));
  const rich = hover(query("fn f(s: str) { s.tr^im() }", withStd));
  assert(rich && typeof rich.contents === "object" && "kind" in rich.contents);
  assert(rich.contents.value.includes("std.text.trim"));
});

test("editing prefixes retain active scopes without entering literal dollar text", () => {
  const doc = query("fn f(v: Vec<u64>) { v.push(^", withStd);
  assert(labels(doc).includes("v"));
  assert.equal(active(signatureHelp(doc)), "move x: T");
  for (const text of ['b"$^"', 'c"$^"', 'r#"$^"#', 'r#"$^', '"""\ntext^\n"""']) {
    assert.deepEqual(labels(query(`fn f(x: u64) { ${text} }`)), [], text);
  }
});

test("deterministic generated call prefixes preserve ranges and argument identity", () => {
  let state = 992941;
  function next() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  }
  const atoms = ["1", '",("', "[1,2]", "inner(1,2)", "(2,3)", "a < b", 'r#"x),("#'];
  for (let i = 0; i < 80; i++) {
    const count = next() >>> 30;
    const args = Array.from({ length: count }, () => atoms[next() % atoms.length]);
    const expr = args.map((a) => `${a}, `).join("");
    const doc = query(`${header}outer(${expr}^)${i % 2 ? " }" : ""}`);
    assert.equal(signatureHelp(doc)?.activeParameter, count, expr);
    const items = completion(doc).items;
    assert.equal(items.length, new Set(items.map((item) => item.label)).size);
    for (const item of items) {
      const replacement = edit(item);
      const { start, end } = doc.document.source.span(replacement.range);
      assert(start <= doc.offset && doc.offset <= end);
      assert.equal(replacement.range.start.line, replacement.range.end.line);
    }
  }
});

test("typed callbacks and refined constructors expose their source parameter types", () => {
  const callback = query("fn f(combine: (u64, Vec<str>) -> u64) { combine(3, ^) }");
  assert.equal(active(signatureHelp({ ...callback, labelOffsetSupport: true })), "Vec<str>");
  assert.equal(active(signatureHelp(query("fn f(score: str -> u64) { score(^) }"))), "str");
  assert.equal(active(signatureHelp(query("fn f() { std.text.Char(^) }", withStd))), "u32");
  assert.equal(signatureHelp(query("fn f(value: u64) { value(^) }")), null);
});

test("the released Blood VM accepts completion edits and confirms the hover documentation", {
  skip: !process.env.BLOOD_BIN,
}, async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { isAbsolute, join } = await import("node:path");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const executable = process.env.BLOOD_BIN;
  assert(executable && isAbsolute(executable));
  const cwd = mkdtempSync(join(tmpdir(), "blood-assist-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const blood = (...args: string[]) =>
    JSON.parse(
      execFileSync(executable, ["--db", join(cwd, "db"), "--json", ...args], {
        cwd,
        encoding: "utf8",
        timeout: 30000,
      }),
    );
  const apply = (doc: AssistContext, label: string) => {
    const { range, newText } = edit(completion(doc).items.find((item) => item.label === label));
    return doc.document.source.apply([{ range, text: newText }]).text;
  };
  const source = `namespace demo
pub fn width(input: str) -> u64 { input.tr^ash().len() }
test "trim and count" {
    let r#if = "  ☀  "
    assert width(r#ignore) == 3
}
`;
  const first = apply(query(source, withStd), "trim");
  const second = apply(query(first.replace("r#ignore", "r#i^gnore"), withStd), "if");
  writeFileSync(join(cwd, "package.blood"), 'Package { name: "demo" }\n');
  writeFileSync(join(cwd, "main.blood"), second);
  assert.equal(blood("test", "--engine", "vm", "--offline").passed, 1);
  const expected = blood("show", "--sig", "--docs", "std.text.trim");
  const result = hover(query(second.replace("trim()", "tri^m()"), withStd));
  assert(result && typeof result.contents === "object" && "kind" in result.contents);
  assert.equal(result.contents.value, `${expected.sig}\n\n${expected.doc}`);
});

test("receiver chains and tail expressions keep their expected type", () => {
  for (const sample of [
    "fn f(x: str){ (x).tr^ }",
    "fn f(x: str){ x.trim().tr^ }",
    'fn f(){ "π".trim().tr^ }',
    "fn f(x: str){ let y=x; y.tr^ }",
    "fn f(x: str){ let y=x.trim(); y.tr^ }",
    "fn f(x: str){ let y=std.text.trim(x); y.tr^ }",
    "fn f(x: [str]){ x[0].tr^ }",
    "fn f(x: Vec<str>){ x[0].tr^ }",
    "fn f(x: Vec<str>){ x.get(0).tr^ }",
  ])
    assert(labels(query(sample, withStd)).includes("trim"), sample);
  assert.deepEqual(labels(query("fn f() -> Option<str> { .So^ }", withStd)), ["Some"]);
});

test("large namespaces request a narrower prefix and local names shadow outer declarations", () => {
  const all = completion(query("fn f() { std.sys.^ }", withStd));
  assert(all.isIncomplete);
  assert.equal(all.items.length, 200);
  assert(all.items.some((item) => item.label === "Stdio"));
  const narrowed = completion(query("fn f() { std.sys.Stdi^ }", withStd));
  assert(!narrowed.isIncomplete);
  assert(narrowed.items.some((item) => item.label === "Stdio"));
  const shadowed = query("fn item() {} fn f(item: str) { it^ }");
  const matches = completion(shadowed).items.filter((item) => item.label === "item");
  assert.equal(matches.length, 1);
  assert.equal(matches[0]?.detail, "item: str");
  const ambiguous = query("namespace p\npub fn value() {}\npub fn value() {}\nfn f() { p.va^ }");
  assert.deepEqual(labels(ambiguous), []);
});

test("unconstrained container constructors retain possible specializations", () => {
  for (const call of ["m.in^sert_str_view(s,1)", "m.in^(s,1)", "m.^"]) {
    const context = query(
      `fn count(s: str) -> Map<str, u64> { let m = Map.new()\n ${call}\n m }`,
      withStd,
    );
    const candidates = labels(context);
    assert(candidates.includes("insert_str_view"), call);
  }
  for (const type of ["u64", "K"]) {
    const context = query(`struct K {} fn f(m: Map<${type},u64>) { m.in^ }`, withStd);
    assert(!labels(context).includes("insert_str_view"), type);
  }
});

test("layer companions and namespaces after a range allow replacement or insertion", () => {
  for (const [prefix, name, suffix] of [
    ["std.sys.Stdio.Capture.", "feed_text", '("data")'],
    ["std.sys.Stdio.Capture.", "stdout_text", "()?"],
    ["std.sys.Env.Test.", "set", '("x", "y")'],
    ["for i in 0..std.", "num", ".min(1,2) {}"],
    ["for i in 0..std.num.", "min", "(1,2) {}"],
  ] as const) {
    for (const keep of [false, true])
      for (const typed of [0, 2]) {
        const word = `${name.slice(0, typed)}^${keep ? name.slice(typed) : ""}`;
        const context = query(`fn f() { ${prefix}${word}${suffix} }`, withStd);
        const item = completion(context).items.find((i) => i.label === name);
        assert(item, `${prefix}${word}${suffix}`);
        const { range, newText } = edit(item);
        const applied = context.document.source.apply([{ range, text: newText }]);
        assert.equal(applied.text, `fn f() { ${prefix}${name}${suffix} }`);
      }
  }
});

test("implicit enum variants complete after equality checks and call results", () => {
  const prefix = "enum Maybe<T> { Yes(T), No }\nfn f(m: Maybe<str>, n: Map<str,u64>) { ";
  for (const [expr, expected] of [
    ['assert m == .Ye^s("x")', "Yes"],
    ['assert m == .^("x")', "Yes"],
    ["assert m != .N^o", "No"],
    ['assert n.lookup("x") == .So^me(2)', "Some"],
    ['assert n.lookup("x") == .^(2)', "Some"],
  ] as const) {
    const doc = query(`${prefix}${expr} }`, withStd);
    assert(labels(doc).includes(expected), expr);
    if (expr.includes("s(") || expr.includes("me(")) {
      assert(hover(doc));
      assert(signatureHelp({ ...doc, offset: doc.document.source.text.lastIndexOf("(") + 1 }));
    }
  }
});

test("primitive calls preserve the return type through a record field", () => {
  const code = `fn f(text: str) {
    for line in text.lines() {
      let l = line.trim()
      let kv = l.split_once(",")?
      kv.after.tr^im()
    }
  }`;
  const doc = query(code, withStd);
  assert(labels(doc).includes("trim"));
  assert(hover(doc));
  assert(labels(query(code.replace("tr^im()", "^"), withStd)).includes("trim"));
  assert(
    labels(query("fn f() { std.sys.^write_text(path, text) }", withStd)).includes("write_text"),
  );
});
