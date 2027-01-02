import assert from "node:assert/strict";
import {
  existsSync,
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
import { confirm, snapshot } from "../src/mcp/files.js";
import { nativeDiagnostics, nativeDiagnosticsOutput } from "../src/mcp/native-diagnostics.js";

function fixture(t: TestContext, mode = "normal") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "blood mcp native ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (name: string, data: string) => writeFileSync(join(root, name), data);
  write("package.blood", 'Package { name: "demo" }');
  write("mode", mode);
  write("lib.blood", "fn same() {}");
  const executable = join(root, "compiler.mjs");
  writeFileSync(executable, `#!/usr/bin/env node\n${readFileSync("test/fixtures/compiler.mjs")}`, {
    mode: 0o700,
  });
  const trace = () =>
    existsSync(join(root, "trace")) ? readFileSync(join(root, "trace"), "utf8") : "";
  async function until(check: () => boolean) {
    const deadline = AbortSignal.timeout(8000);
    while (!check()) await sleep(5, undefined, { signal: deadline });
  }
  async function run(text = "bad", signal = new AbortController().signal) {
    const file = await snapshot(root, "draft.blood", text);
    return nativeDiagnosticsOutput.parse(await nativeDiagnostics(root, file, executable, signal));
  }
  return { root, write, run, trace, until, executable };
}

test("native diagnostics require the pinned handshake and isolate their compiler store", async (t) => {
  const { root, run, write, trace } = fixture(t, "isolated");
  const result = await run();
  assert.equal(result.compiler, "0.0.28");
  assert.equal(result.status, "issues");
  assert.equal(result.diagnostics[0]?.code, "fake");
  assert.equal(result.diagnostics[0]?.source, "blood");
  assert(!existsSync(join(root, "draft.blood")));
  const scratch = trace().match(/scratch (.+)/)?.[1];
  assert(scratch);
  assert(!existsSync(scratch), "session scratch removed before the reply");
  write("mode", "unsupported");
  await assert.rejects(run(), /expected Blood 0.0.28/);
  write("mode", "normal");
  const fresh = await run("ok");
  assert.equal(fresh.status, "no_diagnostics");
  assert.deepEqual(fresh.diagnostics, []);
});

test("unattributed compiler diagnostics cannot become a clean result or leak external paths", async (t) => {
  const { run } = fixture(t, "unrelated");
  const result = await run();
  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.diagnostics, []);
  assert.match(result.caveat, /unmatched/);
  assert(!JSON.stringify(result).includes("external.blood"));
});

test("native diagnostics reject changed sibling bytes and lock state before returning", async (t) => {
  const { run, write, trace, until } = fixture(t, "hold");
  write("package.lock", "before");
  const response = run();
  const stale = assert.rejects(response, /Saved project changed/);
  await until(() => trace().includes("waiting"));
  write("lib.blood", "fn next() {}");
  write("package.lock", "newone");
  write("release", "");
  await stale;
  write("mode", "normal");
  assert.equal((await run()).status, "issues");
});

test("native diagnostics cancellation kills the compiler and its launcher worker before queue reuse", {
  skip: process.platform === "win32",
}, async (t) => {
  const { root, run, write, trace, until } = fixture(t, "worker");
  const abort = new AbortController();
  const response = run("bad", abort.signal);
  const cancelled = assert.rejects(response, /cancel native/);
  await until(() => existsSync(join(root, "worker-ready")));
  const pid = Number(trace().match(/pid (\d+)/)?.[1]);
  assert(pid > 0);
  abort.abort(Error("cancel native"));
  await cancelled;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  write("release", "");
  await sleep(150);
  assert(!existsSync(join(root, "late")), "descendant survived cancellation");
  const scratch = trace().match(/scratch (.+)/)?.[1];
  assert(scratch && !existsSync(scratch));
  write("mode", "normal");
  assert.equal((await run("ok")).status, "no_diagnostics");
});

test("a one-shot unsaved snapshot cannot confirm after turning into a symlink", async (t) => {
  const { root } = fixture(t);
  const file = await snapshot(root, "draft.blood", "fn draft() {}");
  symlinkSync(join(root, "lib.blood"), file.absolute);
  await assert.rejects(confirm(root, file), /regular, unaliased/);
});
