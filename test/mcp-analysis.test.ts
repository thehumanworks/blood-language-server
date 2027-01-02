import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Analysis, diagnosticsOutput } from "../src/mcp/analysis.js";
import { inspectOutput } from "../src/mcp/inspect.js";
import { Workspace } from "../src/workspace.js";

const manifest = 'Package { name: "demo" }';
const same = "namespace demo\npub fn same() {}\n";
const next = same.replace("same", "next");

function project(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "blood mcp #")));
  const write = (path: string, text: string) => writeFileSync(join(root, path), text);
  const remove = (path: string) => rmSync(join(root, path));
  write("package.blood", manifest);
  const analysis = new Analysis(root);
  t.after(async () => {
    await analysis.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const check = async (path = "main.blood", text = same, signal = new AbortController().signal) =>
    diagnosticsOutput.parse(await analysis.diagnostics(path, text, signal));
  const inspect = async (
    path: string,
    source: string,
    line: number,
    character: number,
    signal = new AbortController().signal,
  ) => inspectOutput.parse(await analysis.inspect(path, source, { line, character }, true, signal));
  return { root, write, remove, check, inspect };
}

test("local MCP syntax uses zero-based UTF-16 ranges on unsaved emoji sources", async (t) => {
  const { check, root } = project(t);
  const line = 'pub fn hello() -> str { "🩸" } @';
  const result = await check("new.🩸", `namespace demo\r\n${line}\r\n`);
  assert.equal(result.path, "new.🩸");
  assert.equal(result.status, "issues");
  assert.equal(result.encoding, "utf-16");
  assert.equal(result.truncated, false);
  const [error] = result.diagnostics;
  assert.equal(error?.source, "blood-language-server");
  assert.equal(error.code, "syntax.error");
  assert.equal(error.severity, 1);
  assert.match(error.message, /syntax/);
  assert.deepEqual(error.range, {
    start: { line: 1, character: line.indexOf("@") },
    end: { line: 1, character: line.length },
  });
  assert.deepEqual(readdirSync(root), ["package.blood"]);
  assert.equal((await check("new.🩸")).status, "clean");
});

test("diagnostics refresh same-size sibling edits, membership, additions and removals", async (t) => {
  const { check, write, remove } = project(t);
  write("lib.🩸", next);
  assert.equal((await check()).status, "clean");
  write("lib.🩸", same);
  const duplicate = await check();
  assert.equal(duplicate.scope, "package");
  assert.equal(duplicate.status, "issues");
  assert.deepEqual(
    duplicate.diagnostics.map((d) => d.code),
    ["duplicate_definition"],
  );
  write("lib.🩸", next);
  assert.equal((await check()).status, "clean");
  write("second.blood", same);
  assert.equal((await check()).status, "issues");
  remove("second.blood");
  assert.equal((await check()).status, "clean");
  write("lib.🩸", same);
  remove("package.blood");
  const detached = await check();
  assert.equal(detached.scope, "document");
  assert.equal(detached.status, "incomplete");
  assert.match(detached.caveat ?? "", /manifest/);
  assert.deepEqual(detached.diagnostics, []);
  assert.equal((await check("main.blood", `${same}pub fn same() {}`)).diagnostics.length, 2);
  write("package.blood", manifest);
  assert.equal((await check()).status, "issues");
});

test("quoted test and property duplicates respect package and document coverage", async (t) => {
  const { check, write, remove } = project(t);
  const source = 'namespace demo\ntest "🩸 sample" { assert true }\n';
  const property = 'prop "🩸 sample" { assert true }';
  write("lib_tests.blood", `namespace demo\n${property}`);
  const duplicate = await check("main_tests.blood", source);
  assert.equal(duplicate.status, "issues");
  assert.equal(duplicate.scope, "package");
  assert.deepEqual(
    duplicate.diagnostics.map((d) => d.code),
    ["duplicate_definition"],
  );
  assert.deepEqual(duplicate.diagnostics[0]?.range, {
    start: { line: 1, character: 5 },
    end: { line: 1, character: 16 },
  });
  for (const title of ["🩸 sample ", "🩸 Sample"])
    assert.equal(
      (await check("main_tests.blood", source.replace("🩸 sample", title))).status,
      "clean",
    );
  remove("package.blood");
  assert.deepEqual((await check("main_tests.blood", source)).diagnostics, []);
  const local = await check("main_tests.blood", source + property);
  assert.equal(local.scope, "document");
  assert.deepEqual(
    local.diagnostics.map((d) => d.code),
    ["duplicate_definition", "duplicate_definition"],
  );
  const multiline = await check("main_tests.blood", 'test "a\\nb" {}\nprop "a\\u{a}b" {}');
  assert.equal(
    multiline.diagnostics[0]?.message,
    'Duplicate definition of "a\\nb" in this package',
  );
  const malformed = await check("main_tests.blood", source + property.slice(0, -1));
  assert(malformed.diagnostics.some((d) => d.code.startsWith("syntax.")));
  assert(!malformed.diagnostics.some((d) => d.code === "duplicate_definition"));
});

test("one-shot overlays never shadow a later file's on-disk siblings", async (t) => {
  const { check, write, root } = project(t);
  write("main.blood", same);
  write("lib.blood", next);
  assert.equal((await check("main.blood", next)).status, "issues");
  assert.equal((await check("lib.blood", next)).status, "clean");
  assert.equal((await check("lib.blood", same)).status, "issues");
  assert.equal((await check()).status, "clean");
  assert.equal(readFileSync(join(root, "main.blood"), "utf8"), same);
  assert.equal(readFileSync(join(root, "lib.blood"), "utf8"), next);
});

test("an inventory change during verification cannot produce stale duplicates or a clean bill", async (t) => {
  const { check, write } = project(t);
  write("lib.blood", same);
  const verify = Workspace.prototype.verifyInventory;
  t.mock.method(
    Workspace.prototype,
    "verifyInventory",
    function (this: Workspace, signal: AbortSignal) {
      write("lib.blood", next);
      return verify.call(this, signal);
    },
    { times: 1 },
  );
  const changed = await check();
  assert.equal(changed.status, "incomplete");
  assert.equal(changed.scope, "document");
  assert.deepEqual(changed.diagnostics, []);
  assert(changed.caveat);
  assert.equal((await check()).status, "clean");
  write("lib.blood", "pub fn broken(");
  assert.equal((await check()).status, "incomplete");
});

test("aborted diagnostics release their overlay and permit immediate parser reuse", async (t) => {
  const { check, write } = project(t);
  write("draft.blood", next);
  const abort = new AbortController();
  const pending = check("draft.blood", same, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(check("draft.blood", same, abort.signal), { name: "AbortError" });
  assert.equal((await check()).status, "clean");
});

test("duplicate reports explicitly flag limits on item count and message length", async (t) => {
  const { check } = project(t);
  const many = await check("many.blood", "pub fn same() {}\n".repeat(120));
  assert.equal(many.diagnostics.length, 50);
  assert.equal(many.truncated, true);
  const namespace = Array(5).fill("a".repeat(100)).join(".");
  const huge = await check(
    "huge.blood",
    `namespace ${namespace}\npub fn same() {}\npub fn same() {}`,
  );
  assert.equal(huge.truncated, true);
  assert.equal(huge.diagnostics.length, 2);
  assert(huge.diagnostics.every((d) => d.message.length <= 512));
});

test("a valid syntax tree can still exceed the semantic index path limit", async (t) => {
  const { check, write } = project(t);
  const namespace = Array(129).fill("a").join(".");
  const source = `namespace ${namespace}\npub fn same() {}\npub fn same() {}`;
  const result = await check("main.blood", source);
  assert.equal(result.status, "incomplete");
  assert.match(result.caveat ?? "", /index/);
  write("lib.blood", source);
  assert.equal((await check()).status, "incomplete");
});

test("deadline expiry drops package results and never claims a clean check", async (t) => {
  const { check, write } = project(t);
  write("lib.blood", same);
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal, { times: 1 });
  t.mock.method(
    Workspace.prototype,
    "verifyInventory",
    async () => {
      deadline.abort();
      return true;
    },
    { times: 1 },
  );
  const result = await check();
  assert.equal(result.scope, "document");
  assert.equal(result.status, "incomplete");
  assert.match(result.caveat ?? "", /timed out/);
  assert.deepEqual(result.diagnostics, []);
  assert.equal((await check()).status, "issues");
});

test("inspection never returns an old declaration after its verified sibling changes", async (t) => {
  const { write, inspect } = project(t);
  const caller = "namespace demo\npub fn caller() { same() }\n";
  write("lib.blood", same);
  const verify = Workspace.prototype.verifyIndexedInventory;
  t.mock.method(
    Workspace.prototype,
    "verifyIndexedInventory",
    function (this: Workspace, signal: AbortSignal) {
      write("lib.blood", next);
      return verify.call(this, signal);
    },
    { times: 1 },
  );
  const stale = await inspect("main.blood", caller, 1, 18);
  assert.equal(stale.status, "unavailable");
  assert.equal(stale.coverage, "partial");
  assert.equal(stale.symbol, undefined);
  assert.equal(stale.references, undefined);
  assert.equal((await inspect("main.blood", caller, 1, 18)).status, "unresolved");
});

test("inspection reports exact lexical identity rather than same-spelled unrelated names", async (t) => {
  const { write, inspect } = project(t);
  const line = "pub fn caller(value: i64) -> i64 { value }";
  const caller = `namespace demo\n${line}\n`;
  write("lib.blood", 'namespace demo\npub fn value() -> str { "unused" }\n');
  const result = await inspect("main.blood", caller, 1, line.lastIndexOf("value"));
  assert.equal(result.status, "resolved");
  assert.equal(result.symbol?.kind, "parameter");
  assert.equal(result.symbol?.definition?.path, "main.blood");
  assert.deepEqual(result.symbol?.definition?.range, {
    start: { line: 1, character: line.indexOf("value") },
    end: { line: 1, character: line.indexOf("value") + 5 },
  });
  assert.equal(result.references?.length, 1);
});

test("standard library inspection labels bundled signatures without inventing a local source path", async (t) => {
  const { inspect } = project(t);
  const line = "pub fn empty() -> Vec<i64> { Vec.new<i64>() }";
  const result = await inspect("main.blood", `namespace demo\n${line}\n`, 1, line.indexOf("Vec"));
  assert.equal(result.status, "resolved");
  assert.equal(result.symbol?.origin, "stdlib");
  assert.equal(result.symbol?.qualifiedName, "std.Vec");
  assert.equal(result.symbol?.definition, undefined);
});

test("inspection bounds documentation and abundant references", async (t) => {
  const { write, inspect } = project(t);
  const title = "🩸".repeat(3500);
  write("lib.blood", `namespace demo\n/// ${title}\nfn target() {}\n`);
  const repeated = `namespace demo\npub fn use() {\n${"target();\n".repeat(140)}}\n`;
  const result = await inspect("main.blood", repeated, 2, 0);
  assert.equal(result.status, "resolved");
  assert.equal(result.truncated, true);
  assert(result.symbol?.documentation?.isWellFormed());
  assert((result.symbol?.documentation?.length ?? 0) <= 4096);
  assert.equal(result.references?.length, 100);
  assert(Buffer.byteLength(JSON.stringify(result)) <= 64 * 1024);
});

test("canceled inspection releases its overlay before the next call", async (t) => {
  const { write, inspect } = project(t);
  write("lib.blood", same);
  const caller = "namespace demo\npub fn caller() { same() }\n";
  const abort = new AbortController();
  const pending = inspect("main.blood", caller, 1, 18, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(inspect("main.blood", caller, 1, 18, abort.signal), { name: "AbortError" });
  assert.equal((await inspect("main.blood", caller, 1, 18)).status, "resolved");
});
