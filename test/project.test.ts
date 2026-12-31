import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { inspectManifest, type ProjectManifest, projectMembership } from "../src/project.js";
import { initializeSyntax, parseSyntax } from "../src/syntax.js";
import { Workspace } from "../src/workspace.js";

await initializeSyntax();

const root = "/checkout";
const pkg = 'Package { name: "demo" }';

function membership(texts: Record<string, string>, sources: string[]) {
  const manifests = new Map<string, ProjectManifest>();
  for (const [file, text] of Object.entries(texts)) {
    const path = join(root, file);
    const report = inspectManifest(path, text, parseSyntax(text));
    if (report) manifests.set(path, report);
  }
  const paths = [...Object.keys(texts), ...sources].map((p) => join(root, p));
  const result = projectMembership([root], paths, manifests);
  if (result.issue) assert.deepEqual(result.members, new Set(paths));
  return {
    issue: result.issue,
    names: [...result.members].map((p) => p.slice(root.length + 1)).sort(),
  };
}

test("package-relative src keeps test files, emoji aliases and a workspace.blood module", () => {
  const report = membership(
    {
      "package.blood":
        '/// Docs\r\nPackage { name:"demo", src:"./src/", unloaded: [], batches: [] }',
      "src/workspace.blood": "namespace demo\npub fn f() {}",
    },
    ["src/main.blood", "src/x_tests.blood", "src/lib.🩸", "src2/stale.blood", "elsewhere.blood"],
  );
  assert.equal(report.issue, undefined);
  assert.deepEqual(report.names, [
    "package.blood",
    "src/lib.🩸",
    "src/main.blood",
    "src/workspace.blood",
    "src/x_tests.blood",
  ]);
});

test("workspace members select packages, independent of the default command target", () => {
  const manifests = {
    "package.blood": 'Package {name:"root", entry: "app.main"}',
    "app/package.blood":
      'Package {name:"app",src:"code",deps:[Dep {name:"shared",source:.Path {path:"../libs/base"}}]}',
    "libs/base/package.blood": 'Package {name:"shared", deps:[Dep{name:"std"}]}',
    "libs/deep/extra/package.blood":
      'Package { name: "extra", test_deps:[Dep{name:"app",source:.Workspace}] }',
  };
  const files = [
    "root.blood",
    "app/code/main.blood",
    "app/other.blood",
    "libs/base/utils.blood",
    "libs/deep/extra/file.blood",
    "libs/unowned.blood",
  ];
  for (const glob of ["libs/*", "libs/**"]) {
    const report = membership(
      {
        ...manifests,
        "workspace.blood": `Workspace { members: ["app", // Members\n "${glob}", "libs/base"], default:["app"] }`,
      },
      files,
    );
    assert.equal(report.issue, undefined);
    const expected = [
      "workspace.blood",
      "package.blood",
      "app/package.blood",
      "app/code/main.blood",
      "libs/base/package.blood",
      "libs/base/utils.blood",
    ];
    if (glob.endsWith("**"))
      expected.push("libs/deep/extra/package.blood", "libs/deep/extra/file.blood");
    assert.deepEqual(report.names, expected.sort());
  }
});

test("nested packages stop a standalone package's source walk", () => {
  const result = membership({ "package.blood": pkg, "archive/package.blood": pkg }, [
    "module.blood",
    "archive/notes.blood",
  ]);
  assert.equal(result.issue, undefined);
  assert.deepEqual(result.names, ["module.blood", "package.blood"]);
});

test("unsupported selection and dependency forms retain navigation but disable global edits", () => {
  for (const field of [
    'src:"../escape"',
    'src:"/absolute"',
    'src:"src//sub"',
    'src:"hidden/.cache"',
    'src:"$path"',
    'src:r"src"',
    'src:"src",src:"legacy"',
    'r#src:"src"',
    "src: computed",
    'src:""',
    'unloaded:["legacy/"]',
    'batches:[Batch { name:"demo", include:["src/*.blood"] }]',
    'deps:[Dep {name:"ext",source:.Blood}]',
    'deps:[Dep {name:"ext",source:.Git {url:"git"}}]',
    'test_deps:[Dep {name:"missing"}]',
    'test_deps:[Dep {name:"demo",source:.Path {path:"../other"}}]',
    'unexpected: "new"',
    'src: "unterminated',
  ]) {
    const result = membership({ "package.blood": `Package { name:"demo", ${field} }` }, [
      "src/a.blood",
      "legacy/sample.blood",
    ]);
    if (field === 'src:""') assert.equal(result.issue, undefined);
    else assert(result.issue, field);
  }
  for (const member of [
    '"../other"',
    '"app/**/bad"',
    '"../*"',
    '"missing"',
    '"app","app"',
    '"app",bad',
    "",
  ]) {
    const result = membership(
      {
        "workspace.blood": `Workspace { members: [${member}] }`,
        "app/package.blood": pkg,
      },
      ["app/main.blood"],
    );
    assert(result.issue, member);
  }
});

test("the policy fails closed at unresolved boundaries and unsupported roots", () => {
  const demo = { "package.blood": pkg };
  assert(membership({}, ["loose.blood"]).issue);
  assert(membership(demo, ["target/generated.blood"]).issue);
  assert(membership(demo, ["sub/package.🩸"]).issue);
  assert(membership(demo, ["sub/Package.blood"]).issue);
  assert(membership(demo, ["sub/workspace.blood"]).issue);
  assert(
    membership({ ...demo, "sub/workspace.blood": 'Workspace { members:["."] }' }, ["main.blood"])
      .issue,
  );
  assert(
    membership(
      { ...demo, "package.blood": 'Package {name:"demo",src:"sub"}', "sub/package.blood": pkg },
      ["sub/main.blood"],
    ).issue,
  );
  assert(
    membership(
      {
        "app/package.blood": pkg,
        "lib/package.blood": pkg,
        "workspace.blood": 'Workspace {members:["*"]}',
      },
      ["app/a.blood", "lib/b.blood"],
    ).issue,
  );
  assert(projectMembership([root, `${root}/sub`], [], new Map()).issue);
  assert(projectMembership([`${root}/`], [], new Map()).issue);
  assert(projectMembership([root], ["/external/foo.blood"], new Map()).issue);
});

// Compare reverse ownership to independent forward walks. Four possible
// package boundaries, two src choices each and every explicit member subset.
test("all 4096 small nested package and workspace configurations", () => {
  const dirs = ["", "a/", "a/x/", "b/"];
  const files = [...new Set(dirs.flatMap((d) => [`${d}main.blood`, `${d}x/tests.blood`]))];
  const ws = join(root, "workspace.blood");
  for (let layout = 0; layout < 256; ++layout) {
    const packages = dirs.filter((_, i) => layout & (1 << i));
    const src = (d: string) => (layout & (16 << dirs.indexOf(d)) ? "x" : ".");
    const manifests = new Map<string, ProjectManifest>();
    for (const dir of packages) {
      manifests.set(join(root, dir, "package.blood"), {
        kind: "package",
        name: `pkg${dirs.indexOf(dir)}`,
        src: src(dir),
      });
    }
    for (let mask = 0; mask < 16; mask++) {
      const selected = dirs.filter((_, i) => mask & (1 << i));
      manifests.set(ws, { kind: "workspace", members: selected.map((d) => d.slice(0, -1) || ".") });
      const result = projectMembership(
        [root],
        [...manifests.keys(), ...files.map((p) => join(root, p))],
        manifests,
      );
      const expected = new Set([ws]);
      if (packages.includes("")) expected.add(join(root, "package.blood"));
      let complete = selected.length > 0;
      for (const dir of selected) {
        if (!packages.includes(dir)) complete = false;
        expected.add(join(root, dir, "package.blood"));
        const prefix = dir + (src(dir) === "x" ? "x/" : "");
        const claimed = files.filter(
          (path) =>
            path.startsWith(prefix) &&
            !packages.some(
              (other) => other !== dir && other.startsWith(dir) && path.startsWith(other),
            ),
        );
        if (!claimed.length) complete = false;
        for (const file of claimed) expected.add(join(root, file));
      }
      assert.equal(!result.issue, complete, JSON.stringify({ layout, mask }));
      if (complete) assert.deepEqual(result.members, expected);
    }
  }
});

test("a project rename cannot edit the legacy tree outside src", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "blood membership ")));
  const uri = (path: string) => pathToFileURL(join(dir, path)).href;
  const w = new Workspace({ encoding: "utf-16", log: () => {}, analyzed: () => {} });
  t.after(async () => {
    await w.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const child of ["src", "legacy"]) mkdirSync(join(dir, child));
  const main =
    'namespace demo\npub fn original() -> u64 { 7 }\ntest "real" { assert original() == 7 }';
  const outside = "namespace demo\npub fn sample() -> u64 { original() + unavailable() }";
  const spec = 'Package { name:"demo", src:"src" }';
  writeFileSync(join(dir, "package.blood"), spec);
  writeFileSync(join(dir, "workspace.blood"), 'Workspace { members:["."] }');
  writeFileSync(join(dir, "src/main.blood"), main);
  writeFileSync(join(dir, "legacy/smoke.blood"), outside);
  const signal = new AbortController().signal;
  const source = uri("src/main.blood");
  const rename = () => w.index.rename(source, main.indexOf("original"), "revised");
  const ready = () => w.ready(w.document(source), signal, 12000);
  w.setRoots([uri("")]);
  w.open(source, 1, main);
  await ready();
  assert(await w.verifyInventory(signal));
  const plan = rename();
  assert(plan.ok);
  assert.deepEqual(
    plan.edits.map((e) => e.uri),
    [source, source],
  );
  w.open(uri("legacy/smoke.blood"), 1, outside);
  await ready();
  assert.equal(rename().ok, false);
  w.close(uri("legacy/smoke.blood"));
  await ready();
  assert.equal(rename().ok, true);
  w.open(uri("package.blood"), 1, pkg);
  await ready();
  assert.equal(rename().ok, false);
});

test("check source selection against the native loader", { skip: !process.env.BLOOD_BIN }, (t) => {
  const blood = process.env.BLOOD_BIN;
  assert(blood && isAbsolute(blood));
  const base = mkdtempSync(join(tmpdir(), "blood-discovery-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, "workspace");
  for (const folder of ["src", "legacy"]) mkdirSync(join(cwd, folder), { recursive: true });
  const ws = 'Workspace { members:["."] }';
  writeFileSync(join(cwd, "workspace.blood"), ws);
  writeFileSync(join(cwd, "src/main.blood"), "namespace demo\npub fn original() -> u64 { 7 }\n");
  writeFileSync(
    join(cwd, "legacy/smoke.blood"),
    "namespace demo\npub fn sample() -> u64 { original() + unavailable() }\n",
  );
  for (const [field, loaded, supported] of [
    [', src:"src"', false, true],
    ["", true, true],
    [', unloaded:["legacy/"]', false, false],
    [', batches:[Batch {name:"demo",include:["src/*.blood"]}]', false, false],
  ] as const) {
    const manifest = `Package { name:"demo"${field} }`;
    writeFileSync(join(cwd, "package.blood"), manifest);
    const run = spawnSync(blood, ["--db", join(base, "db"), "--json", "check", "--offline"], {
      cwd,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.ifError(run.error);
    const output = JSON.parse(run.stdout || run.stderr);
    assert.equal(output.ok, !loaded, JSON.stringify(output.diagnostics));
    if (loaded)
      assert.match(JSON.stringify(output.diagnostics), /unavailable.*legacy\/smoke.blood/);
    const plan = membership({ "workspace.blood": ws, "package.blood": manifest }, [
      "src/main.blood",
      "legacy/smoke.blood",
    ]);
    assert.equal(!plan.issue, supported);
    if (supported) assert.equal(plan.names.includes("legacy/smoke.blood"), loaded);
  }
});
