import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Diagnostic } from "vscode-languageserver-protocol";
import { prepare } from "../src/compiler/scope.js";
import { Compiler } from "../src/compiler.js";
import { type Overlay, Text } from "../src/text.js";

const origin = { line: 0, character: 0 };
const manifest = 'Package { name: "hello" }\n';
const uri = (path: string) => pathToFileURL(path).href;
async function until(check: () => boolean, why: () => string, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(why());
    await sleep(8);
  }
}

type Batch = ReadonlyMap<string, readonly Diagnostic[]>;
function fixture(t: TestContext, mode = "normal", path?: string, aliasRoot = false) {
  const dir = mkdtempSync(join(tmpdir(), "blood compiler é#"));
  const root = join(dir, "app");
  const executable = join(dir, "fake compiler.mjs");
  mkdirSync(root);
  writeFileSync(executable, `#!/usr/bin/env node\n${readFileSync("test/fixtures/compiler.mjs")}`, {
    mode: 0o700,
  });
  const write = (name: string, text: string) => writeFileSync(join(root, name), text);
  write("package.blood", manifest);
  write("mode", mode);
  const batches: Batch[] = [];
  const messages: string[] = [];
  const prefix = join(dir, "short");
  if (mode === "alias") symlinkSync(dir, prefix);
  const alias = join(prefix, "app");
  const canonical = realpathSync(root);
  const rootUri = uri(aliasRoot ? alias : root);
  const compiler = new Compiler({
    executable: path ?? executable,
    rootUri,
    publish: (batch) => batches.push(batch),
    log: (message) => messages.push(message),
    debounceMs: 5,
    timeoutMs: mode === "hung" ? 1200 : 15_000,
  });
  t.after(async () => {
    await compiler.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  function doc(text: string, name = "main.blood", version = 1): Overlay {
    return { uri: uri(join(root, name)), version, source: new Text(text, "utf-8") };
  }
  const trace = () =>
    existsSync(join(root, "trace")) ? readFileSync(join(root, "trace"), "utf8") : "";
  const why = () => JSON.stringify({ trace: trace(), messages });
  async function checked(...documents: Overlay[]) {
    compiler.sync(documents);
    const next = batches.length; // skip synchronous invalidation
    await until(() => batches.length > next, why, path ? 20_000 : 5000);
    const result = batches[next];
    assert.ok(result);
    return result;
  }
  return {
    compiler,
    root,
    alias,
    canonical,
    rootUri,
    doc,
    write,
    messages,
    batches,
    trace,
    why,
    checked,
  };
}

test("only the final current overlay wave may publish, including same-version reopen", async (t) => {
  const { compiler, doc, write, trace, batches, why, checked } = fixture(t, "hold");
  const a = doc("bad");
  compiler.sync([a]);
  await until(() => trace().includes("waiting"), why);
  assert.equal(batches.length, 0);
  compiler.sync([]);
  compiler.sync([doc("ok")]);
  write("release", "");
  await until(() => batches.length > 0, why);
  assert.deepEqual(batches, [new Map()]);
  const b = doc("bad", "dependency.blood");
  const changed = await checked(doc("ok"), b);
  assert.equal(changed.get(a.uri)?.[0]?.message, "invalid 🩸");
  assert.equal(await compiler.hover(a.uri, origin), undefined);
  compiler.sync([doc("ok")]);
  assert.equal(batches.at(-1)?.size, 0);
  const repeated = await checked(doc("ok"), b);
  assert.deepEqual(repeated, changed);
  assert.match(trace(), /didSave/);
  // A changes first, so the compiler sees an intermediate invalid dependency.
  const clean = await checked(doc("also ok"), doc("ok", "dependency.blood"));
  assert.equal(clean.size, 0);
  assert.equal((await checked(doc("ok"))).size, 0);
  await compiler.dispose();
  assert.match(trace(), /shutdown\nexit\n$/);
});

test("a late dependency error cannot overwrite the unchanged file after repair", async (t) => {
  const { compiler, doc, write, trace, batches, why, checked } = fixture(t);
  const a = doc("ok");
  await checked(a);
  write("mode", "hold");
  compiler.sync([a, doc("bad", "lib.blood")]);
  await until(() => trace().includes("waiting"), why);
  compiler.sync([a, doc("updated", "lib.blood", 2)]);
  write("release", "");
  await until(() => batches.length === 2, why);
  assert.ok(batches.every((batch) => batch.size === 0));
  write("mode", "unrelated");
  assert.equal((await checked(a)).size, 0);
  assert.equal(await compiler.hover(a.uri, origin), undefined);
});

test("only ready, current, uncanceled navigation may be returned", async (t) => {
  const { compiler, doc, write, checked } = fixture(t);
  const a = doc("yes");
  assert.equal(await compiler.hover(a.uri, origin), undefined);
  await checked(a);
  assert.equal((await compiler.hover(a.uri, origin))?.contents, "result");
  assert.equal((await compiler.definition(a.uri, origin))?.uri, a.uri);
  write("mode", "outside");
  assert.equal(await compiler.definition(a.uri, origin), undefined);
  const old = compiler.hover(a.uri, origin);
  compiler.sync([a]);
  assert.equal(await old, undefined);
  await checked(a);
  write("mode", "slow");
  const abort = new AbortController();
  const cancelled = compiler.hover(a.uri, origin, abort.signal);
  abort.abort();
  assert.equal(await cancelled, undefined);
  assert.equal(await compiler.hover(a.uri, origin), undefined);
});

test("a diagnostic that splits a scalar is discarded with its child", async (t) => {
  const { compiler, doc, messages, batches, why } = fixture(t);
  compiler.sync([doc("😀"), doc("bad", "lib.blood")]);
  await until(() => messages.length > 0, why);
  assert.equal(batches.length, 0);
  assert.match(messages[0] ?? "", /invalid/);
});

test("child failures stay local and a later revision can recover", async (t) => {
  for (const mode of ["junk", "oversize", "crash", "unsupported", "error", "hung"]) {
    const { compiler, doc, messages, batches, why, write, checked, trace } = fixture(t, mode);
    compiler.sync([doc("bad")]);
    await until(() => messages.length > 0, why);
    const pid = Number(trace().match(/pid (\d+)/)?.[1]);
    assert.ok(pid > 0, why());
    assert.equal(batches.length, 0);
    write("mode", "normal");
    assert.equal((await checked(doc("bad"))).size, 1);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    await compiler.dispose();
  }
});

test("absolute executable, bounded input, missing child and disposal", async (t) => {
  for (const executable of ["relative", join(tmpdir(), "missing blood executable")]) {
    const { compiler, doc, messages, batches, why } = fixture(t, "normal", executable);
    compiler.sync([doc("ok")]);
    await until(() => messages.length > 0, why);
    assert.equal(batches.length, 0);
  }
  const { compiler, doc, trace, why, batches } = fixture(t, "hold");
  compiler.sync([doc("bad")]);
  await until(() => trace().includes("waiting"), why);
  await Promise.all([compiler.dispose(), compiler.dispose()]);
  compiler.sync([doc("ok")]);
  assert.equal(batches.length, 0);
});

test("compiler scope rejects parent workspaces, unsaved manifests, symlinks and aliases", async (t) => {
  const { root, rootUri, doc, write } = fixture(t);
  const a = doc("ok");
  const external = doc("ok", "../outside.blood");
  const virtual = { ...a, uri: "untitled:foo" };
  assert.equal((await prepare(rootUri, [a, external, virtual])).documents.size, 1);
  await assert.rejects(prepare(virtual.uri, [a]), /local/);
  await assert.rejects(
    prepare(rootUri, [a, { ...a, uri: a.uri.replace("main.", "%6dain.") }]),
    /ambiguous/,
  );
  await assert.rejects(prepare(rootUri, [doc("changed", "package.blood")]), /save manifest/);
  await assert.rejects(prepare(rootUri, [doc(" ".repeat(2 * 1024 * 1024 + 1))]), /limit/);
  symlinkSync(join(root, ".."), join(root, "linked"));
  await assert.rejects(prepare(rootUri, [doc("ok", "linked/bad.blood")]), /ambiguous/);
  write("../workspace.blood", 'Workspace { members: ["app"] }');
  await assert.rejects(prepare(rootUri, [a]), /enclosing/);
  write("workspace.blood", "namespace ordinary");
  await assert.rejects(prepare(rootUri, [a]), /enclosing/);
  write("workspace.blood", "\uFEFF#!blood\r/// Docs\n. // C\nWorkspace { members: [] }");
  assert.equal((await prepare(rootUri, [doc("ok", "more.🩸")])).documents.size, 1);
});

test("canonical native paths preserve editor URIs across parent directory aliases", async (t) => {
  for (const aliasRoot of [true, false]) {
    const { compiler, rootUri, canonical, alias, doc, write, checked } = fixture(
      t,
      "alias",
      undefined,
      aliasRoot,
    );
    const prefix = aliasRoot ? canonical : alias;
    const opened = { ...doc("bad"), uri: uri(join(prefix, "main.blood")) };
    const scope = await prepare(rootUri, [opened]);
    const key = uri(join(canonical, "main.blood"));
    assert.deepEqual([...scope.documents.keys()], [key]);
    assert.equal((await checked(opened)).get(opened.uri)?.[0]?.code, "fake");
    await checked({ ...opened, source: new Text("ok") });
    assert.equal((await compiler.definition(opened.uri, origin))?.uri, opened.uri);
    write("lib.blood", "ok");
    write("mode", "closed");
    assert.equal(
      (await compiler.definition(opened.uri, origin))?.uri,
      uri(join(canonical, "lib.blood")),
    );
    await assert.rejects(
      prepare(rootUri, [
        opened,
        { ...opened, uri: uri(join(aliasRoot ? alias : canonical, "main.blood")) },
      ]),
      /ambiguous/,
    );
    symlinkSync(join(canonical, ".."), join(canonical, "escape"));
    const unsafe = { ...opened, uri: uri(join(prefix, "escape", "outside.blood")) };
    await assert.rejects(prepare(rootUri, [unsafe]), /ambiguous/);
    await compiler.dispose();
  }
});

test("Blood 0.0.28 checks unsaved text, changed dependencies and UTF-16 ranges", {
  skip: process.env.BLOOD_BIN
    ? false
    : "set BLOOD_BIN to a trusted absolute Blood 0.0.28 executable",
  timeout: 60_000,
}, async (t) => {
  const { compiler, canonical, alias, doc, write, messages, checked, why } = fixture(
    t,
    "alias",
    process.env.BLOOD_BIN,
    true,
  );
  const source = 'namespace hello\r\n\r\npub fn main() -> i64 { let _ = "😀点"; greeting() }\r\n';
  const library = "namespace hello\n\npub fn greeting() -> i64 { 42 }\n";
  write("main.blood", source.replace("greeting", "bad_disk_contents"));
  write("lib.blood", library);
  const a = doc(source);
  const b = { ...doc(library, "lib.blood"), uri: uri(join(alias, "lib.blood")) };
  assert.equal((await checked(a)).size, 0, why());
  const at = { line: 2, character: 41 };
  const expected = { start: { line: 2, character: 38 }, end: { line: 2, character: 48 } };
  assert.deepEqual((await compiler.hover(a.uri, at))?.range, expected);
  assert.deepEqual(await compiler.definition(a.uri, at), {
    uri: uri(join(canonical, "lib.blood")),
    range: { start: { line: 2, character: 7 }, end: { line: 2, character: 15 } },
  });
  const changed = doc(library.replace("greeting", "other"), "lib.blood", 2);
  const report = await checked(a, changed);
  assert.equal(report.get(a.uri)?.[0]?.code, "unbound_name");
  assert.deepEqual(report.get(a.uri)?.[0]?.range, expected);
  assert.deepEqual(await checked(a, changed), report);
  const clean = await checked(a, b);
  assert.equal(clean.get(a.uri)?.length, 0);
  assert.equal((await compiler.definition(a.uri, at))?.uri, b.uri);
  const broken = { ...doc("namespace hello\n\nfn broken(", "lib.blood", 3), uri: b.uri };
  assert.equal((await checked(a, broken)).get(b.uri)?.[0]?.code, "unclosed_delimiter");
  assert.equal(await compiler.hover(a.uri, at), undefined);
  const fresh = doc("namespace hello\rpub fn extra() -> i64 { missing() }", "extra.blood");
  assert.equal((await checked(a, fresh)).get(fresh.uri)?.[0]?.code, "unbound_name");
  const typed = doc("namespace hello\npub fn more() -> i64 { true }", "more.🩸");
  assert.equal((await checked(a, typed)).get(typed.uri)?.[0]?.code, "type_mismatch");
  const moved = doc(
    'namespace hello\nfn take(move v: str) {}\nfn f() {let s="abc"; take(move s);take(move s)}',
    "more.blood",
  );
  const error = (await checked(a, moved)).get(moved.uri)?.[0];
  assert.equal(error?.code, "use_after_move");
  assert.match(String(error?.message), /moved here/);
  assert.deepEqual(messages, []);
  await compiler.dispose();
});

test("Blood 0.0.28 refreshes a workspace member after disk changes", {
  skip: !process.env.BLOOD_BIN,
  timeout: 60_000,
}, async (t) => {
  const { compiler, root, alias, doc, write, messages, checked, why, batches } = fixture(
    t,
    "alias",
    process.env.BLOOD_BIN,
  );
  rmSync(join(root, "package.blood"));
  mkdirSync(join(root, "pkg"));
  write("workspace.blood", 'Workspace { members: ["pkg"] }');
  write("pkg/package.blood", manifest);
  write("pkg/lib.blood", "namespace hello\npub fn helper() -> i64 { 42 }");
  const main = {
    ...doc("namespace hello\npub fn main() -> i64 { helper() }", "pkg/main.blood"),
    uri: uri(join(alias, "pkg", "main.blood")),
  };
  assert.equal((await checked(main)).size, 0);
  write("pkg/lib.blood", "namespace hello\npub fn another() -> i64 { 33 }");
  compiler.sync([main], true);
  await until(() => batches.length === 2, why, 20_000);
  assert.equal(batches[1]?.get(main.uri)?.[0]?.code, "unbound_name");
  const bad = doc('Package { name: "hello", deps: [}', "pkg/package.blood");
  compiler.sync([main, bad]);
  await until(() => messages.length > 0, why);
  assert.match(messages[0] ?? "", /save manifest/);
  assert.equal(batches.at(-1)?.size, 0);
  write("pkg/package.blood", bad.source.text);
  assert.equal((await checked(main, bad)).get(bad.uri)?.[0]?.code, "manifest_refused");
});
