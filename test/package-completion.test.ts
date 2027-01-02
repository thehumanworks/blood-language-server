import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { completion } from "../src/assist.js";
import { lockForParser, officialDependencies, officialPins } from "../src/project.js";
import { initializeSyntax, parseSyntax } from "../src/syntax.js";
import { Workspace } from "../src/workspace.js";

await initializeSyntax();
const rev = "c28f09053cb2fdabfd3bd6ee6aa8222ad3614309";
const hash = "blake3:5b107830bbc0b97d96ddcebf7ebe692a9e31ed70d28d3b88a320bdb50f7ab366";
const src = ".Blood",
  name = "http";
const dep = (n = name, s = src) => `Dep { name: "${n}", source: ${s} }`;
const manifest = (deps = dep()) => `Package { name:"example", deps:[${deps}] }`;
const pin = `LockedDep { name:"http", url:"https://github.com/anomalyco/blood.git", commit:"${rev}", path:"pkg/http", hash:"${hash}" }`;
const lock = (p = pin) => `Lock { deps:[${p}] }`;
test("direct catalogue edges are structural, never text, test-only edges, or grants", () => {
  for (const [input, want] of [
    [manifest(), ["http"]],
    [manifest(dep(name, ".Workspace")), []],
    [manifest(dep(name, '.Git {url:"other",rev:"v1"}')), []],
    [manifest(`${dep()} ${dep()}`), []],
    [manifest(""), []],
    [manifest().replace("deps:", "test_deps:"), []],
    ['Package { name:"x", grants:[Grant {via:["http"],source:.Blood}] }', []],
    ['// Dep {name:"http",source:.Blood}\nPackage {name:"x"}', []],
  ] as const)
    assert.deepEqual(officialDependencies(input, parseSyntax(input)), want, input);
  assert.equal(lockForParser('const x="Lock {}"'), undefined);
  for (const [v, len] of [
    [lock(), 1],
    [lock(`${pin} ${pin}`), 0],
    [lock(pin.replace("anomalyco", "different")), 0],
    [lock(pin.replace("LockedDep", "Dep")), 0],
    [lock().replace("deps:", "schema_version:2, deps:"), 0],
  ] as const) {
    const t = lockForParser(v);
    assert(t);
    assert.equal(officialPins(t, parseSyntax(t)).size, len, v);
  }
});
test("same running workspace isolates roots, shares updated overlays and invalidates stale or wrong lock pins", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "blood-lsp-http-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const roots = [join(dir, "a"), join(dir, "b")];
  for (const r of roots) mkdirSync(r);
  const uri = (p: string) => pathToFileURL(p).href;
  const write = (root: string, file: string, value: string) =>
    writeFileSync(join(root, file), value);
  const [a, b] = roots as [string, string];
  const ws = new Workspace({ encoding: "utf-16", log: () => {}, analyzed: () => {} });
  t.after(() => ws.dispose());
  const sig = new AbortController().signal;
  const wait = () => ws.ready(undefined, sig, 15000);
  for (const root of roots) {
    write(root, "package.blood", root === a ? manifest() : manifest(""));
    write(root, "package.lock", lock());
    write(root, "main.blood", "namespace example\nfn a() {}");
  }
  ws.setRoots(roots.map(uri));
  await wait();
  let v = 1;
  async function labels(root: string, head: string) {
    const u = uri(join(root, "main.blood")),
      prefix = `namespace example\nfn run() { ${head}`,
      text = `${prefix} }`;
    if (ws.document(u)) ws.change(u, ++v, [{ text }]);
    else ws.open(u, ++v, text);
    const doc = ws.document(u);
    assert(doc);
    const syntax = await ws.ready(doc, sig, 15000);
    assert(syntax);
    return completion({
      document: doc,
      syntax,
      index: await ws.assistanceIndex(u, sig),
      offset: prefix.length,
    }).items.map((item) => item.label);
  }
  assert((await labels(a, "http.MethodSet.e")).includes("empty"));
  assert((await labels(a, "http.Method.G")).includes("Get"));
  assert((await labels(a, "std.")).includes("Vec"));
  assert.deepEqual(await labels(b, "http."), []);
  assert.deepEqual(await labels(a, "tls."), []);
  assert.deepEqual(await labels(a, "http.STANDARD_METHOD_MASK"), []);
  assert((await labels(a, "http.Client.ge")).includes("get"));
  assert((await labels(a, "http.Client.open")).includes("open"));
  assert((await labels(a, "http.Client.exec")).includes("execute_all"));
  assert.deepEqual((await labels(a, "http.ClientStubCtrl.clear_")).sort(), [
    "clear_requests",
    "clear_routes",
  ]);
  assert((await labels(a, "http.OpenedRes")).includes("OpenedResponse"));
  assert(
    (
      await labels(a, "let methods: http.MethodSet = http.MethodSet.empty(); methods.cont")
    ).includes("contains"),
  );
  assert.deepEqual(await labels(a, "let http: u64 = 0u64; http.Me"), []);
  // The parent owns a lock, but a nested project not declared as a member does not.
  const child = join(a, "nested");
  mkdirSync(child);
  write(child, "package.blood", manifest());
  write(child, "main.blood", "fn child() {}");
  ws.refresh();
  await wait();
  assert.deepEqual(await labels(child, "http."), []);
  write(a, "workspace.blood", 'Workspace {members:["nested"]}');
  ws.refresh();
  await wait();
  assert((await labels(child, "http.MethodSet.em")).includes("empty"));
  assert.deepEqual(await labels(a, "http."), []);
  const workspaceUri = uri(join(a, "workspace.blood"));
  ws.open(workspaceUri, 1, 'Workspace {members:["elsewhere"]}');
  assert.deepEqual(await labels(child, "http."), []);
  ws.close(workspaceUri);
  await wait();
  // A nearer genuine workspace owns its member; the outer matching glob
  // never lends its lock past that boundary. A same-named source module is
  // not a workspace and does not stop discovery.
  const inner = join(child, "inner");
  mkdirSync(inner);
  write(inner, "package.blood", manifest());
  write(inner, "main.blood", "fn ok() {}");
  write(a, "workspace.blood", 'Workspace { members:["**"] }');
  write(child, "workspace.blood", 'Workspace { members:["inner"] }');
  assert.deepEqual(await labels(inner, "http."), []);
  write(child, "package.lock", lock());
  assert((await labels(inner, "http.MethodSet.em")).includes("empty"));
  unlinkSync(join(child, "package.lock"));
  write(child, "workspace.blood", "namespace ordinary\nfn hello() {}");
  assert((await labels(inner, "http.MethodSet.em")).includes("empty"));
  unlinkSync(join(child, "workspace.blood"));
  unlinkSync(join(a, "workspace.blood"));
  ws.refresh();
  await wait();
  write(a, "package.blood", manifest().replace("deps:", 'src:"src", deps:'));
  ws.refresh();
  await wait();
  assert.deepEqual(await labels(a, "http."), []);
  write(a, "package.blood", manifest());
  ws.refresh();
  await wait();
  assert(ws.coverageIssue(uri(join(a, "main.blood"))));
  // No refresh() or watch notification: external package operations must be
  // visible to the same editor, and no whole-project re-index may be started.
  const generationBeforeRefreshless = ws.generation;
  write(a, "package.blood", manifest(""));
  assert.deepEqual(await labels(a, "http."), []);
  write(a, "package.blood", manifest());
  assert((await labels(a, "http.MethodSet.em")).includes("empty"));
  // labels() itself changes one live source; there is no additional refresh epoch.
  assert.equal(ws.generation, generationBeforeRefreshless + 2);
  const lockUri = uri(join(a, "package.lock"));
  ws.open(lockUri, 1, lock().replace(rev, "f".repeat(40)));
  assert.deepEqual(await labels(a, "http."), []);
  ws.close(lockUri);
  await wait();
  const manifestUri = uri(join(a, "package.blood"));
  ws.open(manifestUri, 1, manifest(""));
  assert.deepEqual(await labels(a, "http."), []);
  ws.close(manifestUri);
  await wait();
  for (const changed of [
    pin.replace(hash, `blake3:${"0".repeat(64)}`),
    pin.replace(rev, "f".repeat(40)),
    pin.replace("pkg/http", "pkg/other"),
    pin.replace("anomalyco", "other"),
    `${pin} ${pin}`,
  ]) {
    write(a, "package.lock", lock(changed));
    ws.refresh();
    await wait();
    assert.deepEqual(await labels(a, "http."), []);
  }
  write(a, "package.lock", lock());
  ws.refresh();
  await wait();
  assert((await labels(a, "http.MethodSet.e")).includes("empty"));
  // Adding a different first-party package grants its own symbols, not HTTP.
  write(a, "package.blood", manifest(dep("ansi")));
  write(
    a,
    "package.lock",
    lock(
      pin
        .replaceAll('http"', 'ansi"')
        .replace(hash, "blake3:6288eb46ff4aa7d3f93197f80cbd12d68df81f75f21918159efac4388dd7db5c"),
    ),
  );
  ws.refresh();
  await wait();
  assert((await labels(a, "ansi.str")).includes("strip_into"));
  assert.deepEqual(await labels(a, "http."), []);
  write(a, "package.blood", manifest());
  unlinkSync(join(a, "package.lock"));
  symlinkSync(join(b, "package.lock"), join(a, "package.lock"));
  ws.refresh();
  await wait();
  assert.deepEqual(await labels(a, "http."), []);
});
