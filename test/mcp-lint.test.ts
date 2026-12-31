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
import { lint, lintOutput } from "../src/mcp/lint.js";

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "blood lint 🩸")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "sample");
  mkdirSync(root);
  const write = (file: string, data: string) => writeFileSync(join(root, file), data);
  write("package.blood", 'Package { name: "sample", src: "." }\n');
  const stub = join(dir, "fake lint.mjs");
  writeFileSync(stub, `#!/usr/bin/env node\n${readFileSync("test/fixtures/mcp-lint.mjs")}`, {
    mode: 0o700,
  });
  const run = (code: number, output: unknown, path?: string, signal = t.signal) => {
    write("reply", JSON.stringify({ code, output }));
    return lint(root, path, stub, signal);
  };
  return { root, dir, write, run, stub };
}

const clean = { schema_version: 1, count: 0, errors: 0, warnings: 0, advice: 0, findings: [] };
const warning = {
  rule: "unused_local",
  severity: "warning",
  def_name: "sample.f",
  message: "local binding `unused` is never read",
  suggestion: null,
  fixable: false,
};
const report = { ...clean, count: 1, warnings: 1, findings: [warning] };

test("saved lint runs once with offline frozen arguments and removes its private store", async (t) => {
  const { run, root, write } = fixture(t);
  const file = "--fix 🩸.blood";
  write(file, "namespace sample;\n");
  const result = await run(1, report, file);
  assert.deepEqual(lintOutput.parse(result), {
    status: "findings",
    warnings: 1,
    advice: 0,
    findings: [warning],
    diagnostics: [],
    truncated: false,
  });
  const trace = JSON.parse(readFileSync(join(root, "trace"), "utf8"));
  assert.deepEqual(trace, {
    args: ["lint", "--json", "--frozen", "--db", join(trace.TMPDIR, "db"), "--", `./${file}`],
    TMPDIR: trace.TMPDIR,
    BLOOD_OFFLINE: "1",
    BLOOD_TOOLCHAIN: "local",
    BLOOD_TOOLCHAIN_AUTO: "0",
  });
  assert.equal(existsSync(trace.TMPDIR), false);
  assert.equal((await run(0, clean)).status, "no_findings");
});

test("cancelled and oversized lint runs clean up their scratch directories", async (t) => {
  const { root, run } = fixture(t);
  const trace = join(root, "trace");
  const abort = new AbortController();
  const pending = assert.rejects(run(0, "hang", undefined, abort.signal), /cancelled/);
  const deadline = Date.now() + 5000;
  while (!existsSync(trace) && Date.now() < deadline) await sleep(10);
  abort.abort(new Error("cancelled"));
  await pending;
  await assert.rejects(run(0, "overflow"), /output limit/);
  const runs = readFileSync(trace, "utf8").trim().split("\n");
  assert.equal(runs.length, 2);
  for (const line of runs) assert.equal(existsSync(JSON.parse(line).TMPDIR), false);
});

test("compiler rejection is data, malformed reports and tool failures are errors", async (t) => {
  const { run } = fixture(t);
  const failure = { route: "query-v2", stage: "load", ok: false, diagnostics: ["syntax error"] };
  assert.deepEqual(await run(1, failure), {
    status: "rejected",
    stage: "load",
    warnings: 0,
    advice: 0,
    findings: [],
    diagnostics: failure.diagnostics,
    truncated: false,
  });
  await assert.rejects(
    run(2, { ok: false, error: "invalid_config", message: "invalid config" }),
    /invalid_config/,
  );
  await assert.rejects(
    run(1, { ok: false, error: "host_refused", message: "drift" }),
    /host_refused/,
  );
  await assert.rejects(run(0, failure));
  await assert.rejects(run(1, { ...failure, diagnostics: [] }));
  await assert.rejects(run(1, clean));
  await assert.rejects(run(0, report));
  await assert.rejects(run(0, { ...clean, ok: false }));
  const reversed = { ...warning, span: { byte_lo: 9, byte_hi: 3 } };
  await assert.rejects(run(1, { ...report, findings: [reversed] }));
  await assert.rejects(run(1, { ...report, warnings: 2 }));
  await assert.rejects(run(0, { ...clean, schema_version: 2 }));
  await assert.rejects(run(0, "not json"));
});

test("lint bounds item count and text without splitting Unicode scalars", async (t) => {
  const { run } = fixture(t);
  const findings = Array.from({ length: 101 }, () => warning);
  const many = await run(1, { ...report, count: 101, warnings: 101, findings });
  assert.equal(many.warnings, 101);
  assert.equal(many.findings.length, 100);
  assert.equal(many.truncated, true);
  const long = await run(1, { ...report, findings: [{ ...warning, message: "🩸".repeat(5000) }] });
  assert.equal(long.truncated, true);
  const text = long.findings[0]?.message;
  assert.ok(text && text.length <= 2048 && !text.includes("�"));
  const diagnostics = Array(100).fill("🩸".repeat(800));
  const large = await run(1, { route: "query-v2", stage: "check", ok: false, diagnostics });
  assert.ok(large.truncated && large.diagnostics.length > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(large.diagnostics)) <= 64 * 1024);
});

test("lint requires the enclosing workspace and regular root manifests and config", async (t) => {
  const { dir, root, run } = fixture(t);
  symlinkSync("package.blood", join(root, "blood-lint.json"));
  await assert.rejects(run(0, clean), /blood-lint.json/);
  rmSync(join(root, "blood-lint.json"));
  writeFileSync(join(dir, "workspace.blood"), 'Workspace { members: ["sample"] }\n');
  await assert.rejects(run(0, clean), /enclosing/);
  rmSync(join(root, "package.blood"));
  await assert.rejects(run(0, clean), /root/);
  symlinkSync(join(dir, "workspace.blood"), join(root, "workspace.blood"));
  await assert.rejects(run(0, clean), /workspace/);
  assert.equal(existsSync(join(root, "trace")), false);
});

test("Blood 0.0.28 lint distinguishes advice, warnings and failed checking", {
  skip: !process.env.BLOOD_BIN,
}, async (t) => {
  const { root, write } = fixture(t);
  const compiler = process.env.BLOOD_BIN;
  assert.ok(compiler);
  const file = "lib.blood";
  const check = (source: string) => {
    write(file, `namespace sample;\n${source}\n`);
    return lint(root, file, compiler, t.signal);
  };
  const advice = await check("pub struct Pair { pub x: u64, pub y: u64 }");
  assert.equal(advice.status, "findings");
  assert.equal(advice.advice, 1);
  assert.equal(advice.findings[0]?.rule, "unmarked_copy");
  const result = await check('pub fn f() -> u64 { let _ = "🩸"; let unused = 1u64; 3u64 }');
  assert.equal(result.findings[0]?.rule, "unused_local");
  assert.equal(result.findings[0]?.span?.byte_lo, 54);
  assert.equal(result.findings[0]?.span?.col, 34);
  write("blood-lint.json", '{"allow":["unused_local"]}');
  assert.equal((await lint(root, undefined, compiler, t.signal)).status, "no_findings");
  const failed = await check("pub fn f() -> u64 { true }");
  assert.equal(failed.status, "rejected");
  assert.equal(failed.stage, "check");
  assert.match(failed.diagnostics.join("\n"), /type_mismatch/);
});

test("project or scoped lint cannot return stale results after a disk edit", async (t) => {
  const { root, write, stub } = fixture(t);
  for (const change of ["sibling.blood", "blood-lint.json", "package.lock"]) {
    for (const file of [undefined, "main.blood"]) {
      write("main.blood", "pub fn f() {}");
      write(change, "before");
      write("reply", JSON.stringify({ code: 0, output: clean, change }));
      await assert.rejects(lint(root, file, stub, t.signal), /changed during lint/);
    }
  }
});

test("the compiler can omit unloaded files even when the file was selected", {
  skip: !process.env.BLOOD_BIN,
}, async (t) => {
  const { root, write } = fixture(t);
  const compiler = process.env.BLOOD_BIN;
  assert(compiler);
  write("package.blood", 'Package { name: "demo", src: ".", unloaded: ["skip.blood"] }');
  write("main.blood", "pub fn loaded() -> bool { true }");
  write("skip.blood", "pub fn unloaded() -> u64 { true }");
  const unloaded = await lint(root, "skip.blood", compiler, t.signal);
  assert.equal(unloaded.status, "no_findings");
  assert.match(unloaded.caveat ?? "", /unloaded/);
  write("package.blood", 'Package { name: "demo", src: "." }');
  assert.equal((await lint(root, "skip.blood", compiler, t.signal)).status, "rejected");
});
