import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { SemanticIndex } from "../src/resolve.js";
import { initializeSyntax, parseSyntax } from "../src/syntax.js";

// Authored fixtures. A checker alone accepts both the intended behavior and
// several silently captured programs, so assert the results in Blood's VM.
const defs = `namespace demo
pub trait Named { fn number() -> u64; }
pub struct X {}
impl Named for X { fn number() -> u64 { 8 } }
pub fn T.number() -> u64 { 9 }
pub fn dispatch<T: Named>() -> u64 { T.number() }
pub struct Row { num: u64, other: u64 = 1 }
pub fn read(r: Row) -> u64 { r.num }
pub fn Row.get(r: Row) -> u64 { r.num }
pub fn build(num: u64) -> Row { Row { num } }
pub fn label(num: u64) -> u64 { read(num: num) }
pub fn pick(x: u64, opt: Option<u64>) -> u64 {
    let .Some(x) = opt else { return x }
    x
}
pub fn first(x: u64) -> Vec<u64> { [x + 1 for x in 0..x] }
pub fn printValue(x: u64) -> str { "$x $$x \${x} $x.name \${x+1}" }
`;
const tests = `namespace demo
test "before and after" {
    assert dispatch<X>() == 8
    let r = build(7)
    let Row { num, .. } = r
    assert num == 7
    assert r.get() == 7
    assert read(r) == 7
    assert demo.read(r) == 7
    assert label(4) == 4
    assert pick(8,.None) == 8
    assert pick(8,.Some(3)) == 3
    assert first(3)[2] == 3
    assert printValue(3) == "3 $$x 3 3.name 4"
}
`;

test("compare workspace edits with blood rewrite, then execute refactored code", {
  skip: !process.env.BLOOD_BIN,
}, async (t) => {
  const exe = process.env.BLOOD_BIN;
  assert(exe && isAbsolute(exe));
  await initializeSyntax();
  const base = mkdtempSync(join(tmpdir(), "blood-index-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, "workspace");
  mkdirSync(cwd);
  const index = new SemanticIndex();
  const files = new Map<string, string>();
  function put(uri: string, source: string) {
    const { root, declarations, complete } = parseSyntax(source);
    assert(complete, source);
    index.update({
      uri,
      source,
      root,
      declarations,
      complete,
      packageId: "app",
      version: null,
      writable: true,
    });
    files.set(uri, source);
    writeFileSync(join(cwd, uri), source);
  }
  function blood(...args: string[]) {
    return JSON.parse(
      execFileSync(exe as string, ["--json", "--db", join(base, "db"), ...args], {
        cwd,
        timeout: 30000,
        encoding: "utf8",
      }),
    );
  }
  function rename(uri: string, query: string, offset: number, newName: string) {
    const source = files.get(uri);
    assert(source);
    assert(source.includes(query));
    const plan = index.rename(uri, source.indexOf(query) + offset, newName);
    assert(plan.ok, JSON.stringify(plan));
    for (const [path, text] of files) {
      let updated = text;
      for (const e of plan.edits.filter((e) => e.uri === path).reverse()) {
        updated = updated.slice(0, e.start) + e.newText + updated.slice(e.end);
      }
      if (updated !== text) put(path, updated);
    }
  }
  const definitions = "defs.blood";
  const checks = "checks.blood";
  put("workspace.blood", 'Workspace { members: ["."] }\n');
  put("package.blood", 'Package { name: "demo" }\n');
  put(definitions, defs);
  put(checks, tests);
  index.setComplete(true);
  assert.equal(blood("test", "--offline", "--engine", "vm").passed, 1);
  writeFileSync(
    join(base, "rules.blood"),
    'Migration { rules: [.Rename { from: "demo.read", to: "demo.lookup", origin: .Workspace }] }',
  );
  const oracle = blood("rewrite", "../rules.blood", "--apply", "--allow-dirty");
  assert.equal(oracle.ok, true);
  const native = [definitions, checks].map((uri) => readFileSync(join(cwd, uri), "utf8"));
  rename(definitions, "read(", 0, "lookup");
  assert.deepEqual(native, [files.get(definitions), files.get(checks)]);
  rename(definitions, "<T: Named>", 1, "U");
  rename(definitions, "num:", 0, "count");
  rename(definitions, "Row.get", 4, "fetch");
  rename(definitions, "build(num:", 6, "amount");
  rename(definitions, ".Some(x)", 6, "value");
  rename(definitions, "for x", 4, "item");
  rename(definitions, "printValue(x", 11, "r#if");
  assert.equal(blood("test", "--offline", "--engine", "vm").passed, 1);
});
