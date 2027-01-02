import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { scan } from "../src/inventory.js";
import { Workspace } from "../src/workspace.js";

function fixture(t: TestContext) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "blood-lsp-disk-")));
  t.after(() => rmSync(parent, { force: true, recursive: true }));
  const root = join(parent, "physical", "Blood #1");
  mkdirSync(root, { recursive: true });
  const uri = (...segments: string[]) => pathToFileURL(join(root, ...segments)).href;
  const write = (name: string, data: string) => writeFileSync(join(root, name), data);
  return { root, parent, uri, write, signal: new AbortController().signal };
}

function project(t: TestContext) {
  const f = fixture(t);
  const messages: string[] = [];
  const workspace = new Workspace({
    encoding: "utf-16",
    log: (s) => messages.push(s),
    analyzed: () => {},
  });
  t.after(() => workspace.dispose());
  const wait = () => workspace.ready(undefined, f.signal, 12000);
  return { ...f, workspace, wait, messages };
}

const declaration = "namespace demo\npub fn original() -> i64 { 8 }\n";
const caller = "namespace demo\npub fn use() -> i64 { original() }\n";
const manifest = 'Package { name: "demo" }';
for (const rootAlias of [true, false]) {
  test(`canonical workspace ownership with a symlinked ${rootAlias ? "root" : "document"} prefix`, async (t) => {
    const { workspace, parent, uri, write, wait, signal } = project(t);
    symlinkSync(join(parent, "physical"), join(parent, "alias"));
    const alias = pathToFileURL(join(parent, "alias", "Blood #1")).href;
    write("package.blood", manifest);
    write("definitions.blood", declaration);
    write("main.blood", caller);
    const editorUri = rootAlias ? uri("main.blood") : `${alias}/main.blood`;
    workspace.setRoots([rootAlias ? alias : uri()]);
    workspace.open(editorUri, 1, caller);
    await wait();
    assert(workspace.safeForTools(editorUri));
    const hit = workspace.index.resolveAt(editorUri, caller.indexOf("original"));
    assert(hit?.symbol);
    const refs = workspace.index.references(hit.symbol.id, true);
    assert.equal(refs.length, 2);
    assert.deepEqual(
      new Set(refs.map((ref) => ref.uri)),
      new Set([editorUri, uri("definitions.blood")]),
    );
    assert(await workspace.verifyInventory(signal));
    const edit = workspace.index.rename(editorUri, hit.start, "revised");
    assert(edit.ok);
    assert.equal(edit.edits.length, 2);
    assert(edit.edits.some((e) => e.uri === editorUri && e.version === 1));
    const other = rootAlias ? `${alias}/main.blood` : uri("main.blood");
    assert.equal(workspace.open(other, 3, caller), false);
    assert.equal(await workspace.verifyInventory(signal), false);
    workspace.close(other);
    assert(await workspace.verifyInventory(signal));
    workspace.close(editorUri);
    await wait();
    assert(workspace.source(uri("main.blood")));
  });
}

test("include callers in node_modules and nested target, plus the emoji extension", async (t) => {
  const { workspace, root, uri, write, wait, signal } = project(t);
  mkdirSync(join(root, "node_modules"));
  mkdirSync(join(root, "src/target"), { recursive: true });
  write("package.blood", manifest);
  write("main.blood", declaration);
  write("src/target/uses.🩸", caller);
  write("node_modules/helper.blood", caller.replace("use", "second"));
  workspace.setRoots([uri()]);
  workspace.open(uri("main.blood"), 4, declaration);
  await wait();
  assert(await workspace.verifyInventory(signal));
  const edit = workspace.index.rename(
    uri("main.blood"),
    declaration.indexOf("original"),
    "revised",
  );
  assert(edit.ok);
  assert.deepEqual(
    new Set(edit.edits.map((e) => e.uri)),
    new Set([uri("main.blood"), uri("src/target/uses.🩸"), uri("node_modules/helper.blood")]),
  );
  write("src/target/uses.blood", caller);
  workspace.refresh();
  await wait();
  assert.equal(await workspace.verifyInventory(signal), false);
});

test("project rename re-reads the whole source inventory before editing", async (t) => {
  const { workspace, uri, write, wait, signal } = project(t);
  write("package.blood", manifest);
  write("main.blood", declaration);
  write("lib.blood", caller);
  workspace.setRoots([uri()]);
  workspace.open(uri("main.blood"), 7, declaration);
  await wait();
  for (const [file, text] of [
    ["lib.blood", caller.replace("original", "abcdefgh")],
    ["unseen.🩸", caller.replace("use", "another")],
    ["package.blood", 'Package { name: "demo", entry:"demo.original" }'],
  ] as const) {
    assert(await workspace.verifyInventory(signal));
    write(file, text);
    assert.equal(await workspace.verifyInventory(signal), false);
    await wait();
  }
  assert.equal(
    workspace.index.prepareRename(uri("main.blood"), declaration.indexOf("original")),
    undefined,
  );
});

test("never read through in-workspace symlinks or trust incomplete inventories", async (t) => {
  const { root, parent, workspace, uri, write, wait, signal } = project(t);
  write("main.blood", declaration);
  writeFileSync(join(parent, "outside.blood"), caller);
  symlinkSync(parent, join(root, "egress"));
  symlinkSync(join(parent, "outside.blood"), join(root, "caller.blood"));
  workspace.setRoots([uri()]);
  workspace.open(uri("main.blood"), 4, declaration);
  await wait();
  assert(!workspace.source(uri("caller.blood")));
  assert(!workspace.source(uri("egress/outside.blood")));
  assert(!workspace.safeForTools(uri("caller.blood")));
  assert(!workspace.safeForTools(uri("egress/outside.blood")));
  assert(!(await workspace.verifyInventory(signal)));
  assert(!workspace.index.rename(uri("main.blood"), declaration.indexOf("original"), "target").ok);
});

test("invalid UTF-8 filenames never alias real replacement characters", {
  skip: process.platform !== "linux",
}, async (t) => {
  const { root, write, signal } = fixture(t);
  const name = (suffix: string) =>
    Buffer.concat([Buffer.from(`${root}/invalid`), Buffer.from([0xff]), Buffer.from(suffix)]);
  writeFileSync(name(".txt"), declaration);
  write("invalid�.blood", caller);
  assert.equal((await scan([root], signal)).incomplete, undefined);
  writeFileSync(name(".blood"), declaration);
  const snapshot = await scan([root], signal);
  assert.match(snapshot.incomplete ?? "", /undecodable/);
  assert.equal(snapshot.files.size, 1);
  assert.equal(snapshot.files.get(join(root, "invalid�.blood"))?.text, caller);
});

test("overlapping roots deduplicate files and a changed folder set removes old symbols", async (t) => {
  const { workspace, root, uri, write, wait } = project(t);
  mkdirSync(join(root, "a"));
  mkdirSync(join(root, "b"));
  write("a/package.blood", manifest);
  write("b/package.blood", manifest);
  write("a/defs.blood", declaration.replace("pub", "priv"));
  write("a/here.blood", caller);
  write("b/there.blood", caller.replace("use", "consumer"));
  workspace.setRoots([uri(), uri("a")]);
  await wait();
  const offset = caller.indexOf("original");
  assert.equal(
    workspace.index.resolveAt(uri("a/here.blood"), offset)?.symbol?.uri,
    uri("a/defs.blood"),
  );
  assert.equal(workspace.index.resolveAt(uri("b/there.blood"), offset + 5)?.symbol, undefined);
  workspace.setRoots([uri("b")]);
  await wait();
  assert(!workspace.source(uri("a/defs.blood")));
  assert(workspace.source(uri("b/there.blood")));
});

test("evict old syntax trees while retaining unsaved semantic records", async (t) => {
  const { workspace, uri, write, wait, signal } = project(t);
  write("package.blood", manifest);
  write("a.blood", declaration.replace("original", "disk"));
  workspace.setRoots([uri()]);
  const chunk = `//${" ".repeat(200000)}\n`;
  for (const name of ["a", "b", "c"])
    workspace.open(
      uri(`${name}.blood`),
      1,
      chunk + declaration.replace("original", `draft_${name}`),
    );
  await wait();
  const oldest = workspace.document(uri("a.blood"));
  assert(oldest && !oldest.syntax);
  assert(workspace.index.symbols().some((s) => s.name === "draft_a"));
  const restored = await workspace.ready(oldest, signal, 10);
  assert(restored?.declarations.some((d) => d.name === "draft_a"));
  assert(!workspace.index.symbols().some((s) => s.name === "disk" && s.uri === oldest.uri));
});

test("project rename refuses a nested package with potential sibling callers", async (t) => {
  const { workspace, uri, write, wait, parent, signal } = project(t);
  write("package.blood", manifest);
  write("main.blood", declaration);
  workspace.setRoots([uri()]);
  workspace.open(uri("main.blood"), 1, declaration);
  await wait();
  assert(await workspace.verifyInventory(signal));
  writeFileSync(join(parent, "workspace.blood"), 'Workspace { members:["physical/*"] }');
  assert(!(await workspace.verifyInventory(signal)));
  await wait();
  assert(!workspace.index.rename(uri("main.blood"), declaration.indexOf("original"), "revised").ok);
});

test("a root change cannot make two accepted overlays owners of the same canonical path", async (t) => {
  const { workspace, parent, uri, write, wait, signal } = project(t);
  symlinkSync(join(parent, "physical"), join(parent, "alias"));
  const alias = pathToFileURL(join(parent, "alias", "Blood #1", "main.blood")).href;
  const canonical = uri("main.blood");
  write("package.blood", manifest);
  write("main.blood", declaration);
  // Without a root the spellings are separate detached buffers.
  assert(workspace.open(alias, 1, declaration));
  assert(workspace.open(canonical, 9, declaration.replace("original", "other")));
  await wait();
  // Selecting the real root folds the spellings together. Keep the first
  // accepted owner and require the rejected URI to close/reopen.
  workspace.setRoots([uri()]);
  await wait();
  assert.equal(workspace.document(alias)?.source.text, declaration);
  assert.equal(workspace.document(canonical), undefined);
  assert.equal(workspace.source(canonical), undefined);
  assert(!workspace.allValid);
  assert(!(await workspace.verifyInventory(signal)));
  assert(!workspace.change(canonical, 10, [{ text: declaration }]));
  assert(workspace.close(canonical));
  assert(workspace.allValid);
  assert(await workspace.verifyInventory(signal));
  assert.equal(workspace.open(canonical, 11, declaration), false);
  assert(workspace.close(alias));
  await wait();
  assert.equal(workspace.open(canonical, 12, declaration), false);
  assert(workspace.close(canonical));
  assert(workspace.open(canonical, 1, declaration));
  await wait();
  assert(await workspace.verifyInventory(signal));
});

test("a detached overlay becoming canonical replaces its previously indexed disk identity", async (t) => {
  const { workspace, parent, uri, write, wait } = project(t);
  symlinkSync(join(parent, "physical"), join(parent, "alias"));
  const alias = pathToFileURL(join(parent, "alias", "Blood #1", "main.blood")).href;
  const canonical = uri("main.blood");
  write("package.blood", manifest);
  write("main.blood", declaration);
  // The outer root does not canonicalize the alias spelling to its nested child.
  workspace.setRoots([pathToFileURL(parent).href]);
  await wait();
  assert(workspace.open(alias, 1, declaration.replace("original", "draft")));
  await wait();
  workspace.setRoots([uri()]);
  await wait();
  assert.equal(workspace.source(canonical), undefined);
  assert(
    workspace.index.symbols().some((symbol) => symbol.uri === alias && symbol.name === "draft"),
  );
  assert(!workspace.index.symbols().some((symbol) => symbol.uri === canonical));
});
