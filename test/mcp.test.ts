import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { record } from "../src/rpc.js";
import { version } from "../src/server.js";

const cli = resolve("dist/cli.js");
const helper = resolve("test/fixtures/format.mjs");
const source = "namespace sample;\npub fn f(x: bool) -> bool { x }\n";
const name = "--there are spaces.🩸";

function project(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mcp 🩸 ")));
  const root = join(dir, "project");
  mkdirSync(root);
  const write = (file: string, data: string | Buffer) => writeFileSync(join(root, file), data);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  write("package.blood", 'Package { name: "sample", src: "." }\n');
  write(name, source);
  return { dir, root, write };
}

async function session(t: TestContext, root: string, args: string[] = [], modern = false) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "--mcp", "--root", root, ...args],
    cwd: tmpdir(),
  });
  const client = new Client(
    { name: "blood-tests", version: "1" },
    {
      versionNegotiation: { mode: modern ? { pin: "2026-07-28" } : "legacy" },
    },
  );
  t.after(() => client.close());
  await client.connect(transport, { timeout: 15_000 });
  assert.equal(client.getNegotiatedProtocolVersion(), modern ? "2026-07-28" : "2025-11-25");
  assert.equal(client.getServerVersion()?.version, version);
  const { tools } = await client.listTools();
  const guidance = client.getInstructions();
  assert(guidance && guidance.length <= 512);
  assert.deepEqual(
    guidance.match(/blood_[a-z_]+/g),
    tools.map((tool) => tool.name),
  );
  for (const tool of tools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.outputSchema?.type, "object");
    assert.equal(tool.annotations?.readOnlyHint, tool.name !== "blood_apply_format");
  }
  const call = async (
    name: string,
    input: Record<string, unknown>,
    expectedError = false,
  ): Promise<Record<string, unknown>> => {
    const result = await client.callTool({ name, arguments: input });
    const block = result.content[0];
    assert(block?.type === "text");
    assert.equal(!!result.isError, expectedError, block.text.slice(0, 200));
    if (expectedError) return { error: block.text };
    assert(record(result.structuredContent));
    assert.deepEqual(JSON.parse(block.text), result.structuredContent);
    return result.structuredContent;
  };
  return { client, names: tools.map((tool) => tool.name), call };
}

for (const modern of [false, true]) {
  test(`MCP ${modern ? "2026" : "2025"} client discovers only local analysis by default`, async (t) => {
    const { root } = project(t);
    const { names, call } = await session(t, root, [], modern);
    assert.deepEqual(names, ["blood_diagnostics", "blood_inspect"]);
    const [bad, good, saved] = await Promise.all([
      call("blood_diagnostics", { path: name, text: "fn broken(" }),
      call("blood_diagnostics", { path: "new.blood", text: "pub fn answer() {}" }),
      call("blood_diagnostics", { path: name }),
    ]);
    assert.equal(bad.status, "issues");
    assert.equal(good.status, "clean");
    assert.equal(saved.status, "clean");
    assert.equal(saved.encoding, "utf-16");
    assert.deepEqual(saved.diagnostics, []);
    assert(!existsSync(join(root, "new.blood")));
    assert.equal(readFileSync(join(root, name), "utf8"), source);
    await call("blood_diagnostics", { path: name, executable: helper }, true);
    assert.equal((await call("blood_diagnostics", { path: name })).status, "clean");
  });

  test(`MCP ${modern ? "2026" : "2025"} releases cancelled queue slots while another call is busy`, async (t) => {
    const { root } = project(t);
    const { client, call } = await session(t, root, ["--bloodier", helper], modern);
    const running = new AbortController();
    const waiting = new AbortController();
    const hang = (signal: AbortSignal) =>
      client.callTool(
        { name: "blood_format", arguments: { path: "hang.blood", text: source } },
        { signal },
      );
    const active = assert.rejects(hang(running.signal), /cancel active/);
    const queued = Promise.all(
      Array.from({ length: 7 }, () => assert.rejects(hang(waiting.signal), /cancel queued/)),
    );
    const full = await call("blood_diagnostics", { path: name }, true);
    assert.match(String(full.error), /queue is full/);
    waiting.abort(Error("cancel queued"));
    await queued;
    // The replacement request arrives before cancellation of the active job.
    const fresh = client.callTool({ name: "blood_diagnostics", arguments: { path: name } });
    await client.listTools();
    running.abort(Error("cancel active"));
    await active;
    const result = await fresh;
    assert(!result.isError, JSON.stringify(result.content));
    assert(record(result.structuredContent));
    assert.equal(result.structuredContent.status, "clean");
  });
}

test("MCP startup refuses ambiguous modes, absent roots and unconfigured writes", () => {
  for (const args of [
    ["--mcp"],
    ["--root", "."],
    ["--allow-write"],
    ["--mcp", "--stdio", "--root", "."],
    ["--mcp", "--root", ".", "--allow-write"],
    ["--mcp", "--root", "/"],
    ["--mcp", "--root", cli],
    ["--mcp", "--root", ".", "--blood", "relative"],
    ["--mcp", "--root", ".", "--bloodier", resolve("no-such-file")],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.status, 2, args.join(" "));
    assert.equal(result.stdout, "");
    assert(result.stderr);
  }
});

test("MCP accepts only bounded visible Blood files below the selected root", async (t) => {
  const { dir, root, write } = project(t);
  write("../outside.blood", source);
  symlinkSync(dir, join(root, "escape"));
  symlinkSync(join(dir, "outside.blood"), join(root, "alias.blood"));
  linkSync(join(dir, "outside.blood"), join(root, "link.blood"));
  mkdirSync(join(root, "dir.blood"));
  write("bad.blood", Buffer.from([0xff, 0x80]));
  write("big.blood", "x".repeat(512 * 1024 + 1));
  const { call, names } = await session(t, root, ["--bloodier", helper]);
  assert.deepEqual(names, ["blood_diagnostics", "blood_inspect", "blood_format"]);
  for (const path of [
    "../outside.blood",
    join(dir, "outside.blood"),
    "escape/outside.blood",
    "alias.blood",
    "link.blood",
    "dir.blood",
    "././x.blood",
    "d/../x.blood",
    "x\\z.blood",
    "C:hello.blood",
    "note.txt",
    "file:///a.blood",
    ".hidden/a.blood",
    "abc\0.blood",
    "a//z.blood",
    "",
    ".blood",
  ]) {
    await call("blood_format", { path, text: source }, true);
  }
  for (const path of ["missing.blood", "bad.blood", "big.blood"])
    await call("blood_diagnostics", { path }, true);
  for (const text of ["\ud800", "🩸".repeat(132000)])
    await call("blood_diagnostics", { path: name, text }, true);
  // The target parses, but its unreadable siblings prevent package coverage.
  const partial = await call("blood_diagnostics", { path: name });
  assert.equal(partial.status, "incomplete");
  assert.equal(partial.scope, "document");
  assert.equal(readFileSync(join(dir, "outside.blood"), "utf8"), source);
});

test("preview settings stop at root or Git and never read a linked config", async (t) => {
  const { root, write } = project(t);
  const { call } = await session(t, root, ["--bloodier", helper]);
  write("../bloodier.json", "{}");
  mkdirSync(join(root, "nested"));
  const file = "nested/file.blood";
  const input = { path: file, text: source };
  const args = async () => {
    const result = await call("blood_format", input);
    const record = JSON.parse(String(result.formatted));
    assert.equal(record.input, source);
    return record.args;
  };
  const prefix = ["--stdin-filepath", join(root, file)];
  assert.deepEqual(await args(), [...prefix, "--no-config", "-"]);
  write("bloodier.json", "{}");
  assert.deepEqual(await args(), [...prefix, "--config", join(root, "bloodier.json"), "-"]);
  write("nested/.git", "gitdir: ignored");
  assert.deepEqual(await args(), [...prefix, "--no-config", "-"]);
  symlinkSync(join(root, "bloodier.json"), join(root, "nested/bloodier.json"));
  await call("blood_format", input, true);
  assert(!existsSync(join(root, file)));
  const summary = await call("blood_format", { path: name, summaryOnly: true });
  assert.equal(summary.formatted, undefined);
  assert.match(String(summary.expected), /^[0-9a-f]{64}:[0-9a-f]{64}$/);
});

const bloodier = process.env.BLOODIER_EXECUTABLE;
test("actual Bloodier previews preserve project settings and guarded apply refuses stale pairs", {
  skip: !bloodier,
}, async (t) => {
  assert(bloodier);
  const { root, write } = project(t);
  const { names, call } = await session(t, root, ["--bloodier", bloodier, "--allow-write"], true);
  assert.deepEqual(names, [
    "blood_diagnostics",
    "blood_inspect",
    "blood_format",
    "blood_apply_format",
  ]);
  const input = '\uFEFFfn f(){\r\nlet x="🍁"\r\nx\r\n}\r\n';
  const path = "work.🩸";
  const saved = () => readFileSync(join(root, path), "utf8");
  write(path, input);
  write("bloodier.json", '{"indentWidth":2}');
  const first = await call("blood_format", { path });
  assert.equal(first.formatted, '\uFEFFfn f() {\r\n  let x = "🍁"\r\n  x\r\n}\r\n');
  assert.equal(saved(), input);
  const direct = spawnSync(bloodier, ["--preview", "--", join(root, path)], { encoding: "utf8" });
  assert.equal(direct.status, 0, direct.stderr);
  const cliResult = JSON.parse(direct.stdout);
  assert.deepEqual(first, { path, ...cliResult });
  const token = { path, expected: cliResult.expected };
  await call("blood_apply_format", { ...token, text: input }, true);
  await call("blood_apply_format", { path, expected: "invalid" }, true);
  write(path, `${input} `);
  await call("blood_apply_format", token, true);
  assert.equal(saved(), `${input} `);
  write(path, input);
  write("bloodier.json", '{"indentWidth":4}');
  await call("blood_apply_format", token, true);
  assert.equal(saved(), input);
  write("bloodier.json", '{"indentWidth":2}');
  assert.equal((await call("blood_apply_format", token)).changed, true);
  assert.equal(saved(), first.formatted);
  const second = await call("blood_format", { path });
  assert.equal(second.changed, false);
  assert.equal(
    (await call("blood_apply_format", { path, expected: second.expected })).changed,
    false,
  );
  write(path, "fn broken(");
  await call("blood_format", { path }, true);
  assert.equal(saved(), "fn broken(");
  const large = `//${"a".repeat(509)}\n`.repeat(1024);
  assert.equal(large.length, 512 * 1024);
  write(path, large);
  write("bloodier.json", '{"endOfLine":"crlf"}');
  const cliPreview = spawnSync(bloodier, ["--preview", join(root, path)], { encoding: "utf8" });
  assert.equal(cliPreview.status, 0, cliPreview.stderr);
  const oversized = JSON.parse(cliPreview.stdout);
  assert(oversized.formatted.length > large.length);
  await call("blood_format", { path }, true);
  await call("blood_apply_format", { path, expected: oversized.expected }, true);
  assert.equal(saved(), large);
});

const compiler = process.env.BLOOD_BIN;
test("optional compiler is the only provider of native lint and checks the saved project", {
  skip: !compiler,
}, async (t) => {
  assert(compiler);
  const { root, write } = project(t);
  const { names, call } = await session(t, root, ["--blood", compiler]);
  assert.deepEqual(names, [
    "blood_diagnostics",
    "blood_inspect",
    "blood_native_diagnostics",
    "blood_lint",
  ]);
  write(name, source.replace("{ x }", "{ let unused = 1u64; x }"));
  const warning = await call("blood_lint", { path: name });
  assert.equal(warning.status, "findings");
  assert.match(JSON.stringify(warning.findings), /unused_local/);
  await call("blood_lint", { path: name, text: source }, true);
  await call("blood_lint", { path: "../lib.blood" }, true);
  write(name, "pub fn f() -> u64 { true }");
  assert.equal((await call("blood_lint", {})).status, "rejected");
});

for (const modern of [false, true]) {
  test(`MCP ${modern ? "2026" : "2025"} inspection resolves real cross-file symbols and unsaved references`, async (t) => {
    const { root, write } = project(t);
    const declaration =
      "namespace sample\n/// Greeting API.\npub fn greet(name: str) -> str { name }\n";
    const line = 'pub fn call() -> str { let x = "🩸"; greet(x) }';
    const caller = `namespace sample\r\n${line}\r\n`;
    write("greeting.🩸", declaration);
    const { call } = await session(t, root, [], modern);
    const position = { line: 1, character: line.indexOf("greet") };
    const args = { path: "draft.blood", text: caller, position, includeReferences: true };
    const resolved = await call("blood_inspect", args);
    assert.equal(resolved.status, "resolved");
    assert.equal(resolved.coverage, "project");
    assert.equal(resolved.encoding, "utf-16");
    assert.equal(resolved.truncated, false);
    assert.deepEqual(resolved.occurrence, {
      start: position,
      end: { line: 1, character: position.character + 5 },
    });
    assert(record(resolved.symbol));
    assert.equal(resolved.symbol.name, "greet");
    assert.equal(resolved.symbol.qualifiedName, "sample.greet");
    assert.equal(resolved.symbol.documentation, "Greeting API.");
    assert.equal(resolved.symbol.origin, "project");
    assert.deepEqual(resolved.symbol.definition, {
      path: "greeting.🩸",
      range: { start: { line: 2, character: 7 }, end: { line: 2, character: 12 } },
    });
    assert.deepEqual(resolved.references, [
      { path: "draft.blood", range: resolved.occurrence, write: false },
    ]);
    assert(!existsSync(join(root, "draft.blood")));

    // Same-length sibling edits must replace the old target immediately.
    write("greeting.🩸", declaration.replace("greet", "other"));
    const gone = await call("blood_inspect", args);
    assert.equal(gone.status, "unresolved");
    assert(!("symbol" in gone));
    write("greeting.🩸", declaration);
    assert.equal((await call("blood_inspect", args)).status, "resolved");

    // Partial syntax can still recover the completed use.
    const partial = await call("blood_inspect", {
      ...args,
      text: `${caller}pub fn broken(`,
    });
    assert.equal(partial.coverage, "partial");
    assert.equal(partial.status, "resolved");
    assert(partial.caveat);

    // UTF-16 selection must not silently clamp or split a Unicode scalar.
    for (const invalid of [
      { line: 1, character: line.indexOf("🩸") + 1 },
      { line: 50, character: 0 },
      { line: 1, character: 9999 },
      { line: -1, character: 0 },
    ]) {
      await call("blood_inspect", { ...args, position: invalid }, true);
    }
    await call("blood_inspect", { ...args, path: "../outside.blood" }, true);
    await call("blood_inspect", { ...args, unexpected: 1 }, true);
    const withoutReferences = await call("blood_inspect", {
      ...args,
      includeReferences: false,
    });
    assert.equal(withoutReferences.status, "resolved");
    assert(!("references" in withoutReferences));
  });
}

test("native MCP compiler feedback detects an unsaved type and ownership error without writes", {
  skip: !process.env.BLOOD_BIN,
  timeout: 60_000,
}, async (t) => {
  const { root, write } = project(t);
  const saved = "namespace sample\npub fn twice(x: i64) -> i64 { x * 2 }\n";
  write("math.blood", saved);
  const file = "draft.🩸";
  const line = 'pub fn call() -> i64 { let _ = "🩸"; twice(true) }';
  // Place CR at byte 63 and LF at byte 64, across the native line index's SIMD boundary.
  const header = "namespace sample //".padEnd(63, " ");
  const source = `${header}\r\n${line}\r\n`;
  const { names, call } = await session(t, root, ["--blood", process.env.BLOOD_BIN as string]);
  assert(names.includes("blood_native_diagnostics"));
  const local = await call("blood_diagnostics", { path: file, text: source });
  assert.equal(local.status, "clean");
  const native = await call("blood_native_diagnostics", { path: file, text: source });
  assert.equal(native.status, "issues");
  assert.equal(native.compiler, "0.0.30");
  assert.equal(native.encoding, "utf-16");
  assert(Array.isArray(native.diagnostics));
  const mismatch = native.diagnostics.find((d) => d.code === "type_mismatch");
  assert(mismatch);
  assert.equal(mismatch.source, "blood");
  // The native error spans the invalid argument after a two-unit emoji.
  assert.deepEqual(mismatch.range, {
    start: { line: 1, character: line.indexOf("true") },
    end: { line: 1, character: line.indexOf("true") + 4 },
  });
  assert(!existsSync(join(root, file)));
  assert.equal(readFileSync(join(root, "math.blood"), "utf8"), saved);
  const fixed = await call("blood_native_diagnostics", {
    path: file,
    text: source.replace("true", "21"),
  });
  assert.equal(fixed.status, "no_diagnostics");
  assert.deepEqual(fixed.diagnostics, []);
  assert.match(String(fixed.caveat), /does not certify/);
  const moved = await call("blood_native_diagnostics", {
    path: file,
    text: 'namespace sample\nfn take(move v: str) {}\nfn moved() { let s="abc"; take(move s); take(move s) }',
  });
  assert.equal(moved.status, "issues");
  assert(Array.isArray(moved.diagnostics));
  assert(moved.diagnostics.some((d) => d.code === "use_after_move"));
  assert(!existsSync(join(root, file)));
  // New in 0.0.30: a view of a borrowed buffer header cannot escape its local.
  const prefix = "namespace sample\nfn lend(b: buf<u64>) -> view buf<u64> { b }\n";
  const body = "fn exposed(bs: Vec<buf<u64>>) -> view buf<u64> { let cur = bs[0]; lend(cur) }";
  const escaped = await call("blood_native_diagnostics", { path: file, text: prefix + body });
  assert.equal(escaped.status, "issues");
  assert(Array.isArray(escaped.diagnostics));
  assert(escaped.diagnostics.some((d) => d.code === "view_escapes"));
  const safe = await call("blood_native_diagnostics", {
    path: file,
    text: prefix + body.replace("let cur = bs[0]; lend(cur)", "lend(bs[0])"),
  });
  assert.equal(safe.status, "no_diagnostics");
  assert(!existsSync(join(root, file)));
  // Blood's open-definition check can report a fault only on a closed
  // dependency. Do not turn the unmatched native diagnostics into success.
  write("math.blood", saved.replace("x * 2", "true"));
  const closed = await call("blood_native_diagnostics", {
    path: file,
    text: source.replace("true", "21"),
  });
  assert.equal(closed.status, "incomplete");
  assert.deepEqual(closed.diagnostics, []);
  assert.match(String(closed.caveat), /unmatched/);

  // An excluded new file produces no native diagnostic even for invalid code.
  // Preserve the deliberately weaker no_diagnostics contract.
  mkdirSync(join(root, "src"));
  write("src/valid.blood", "namespace sample\npub fn valid() {}");
  write("package.blood", 'Package { name: "sample", src: "src" }');
  const excluded = await call("blood_native_diagnostics", { path: file, text: source });
  assert.equal(excluded.status, "no_diagnostics");
  assert.match(String(excluded.caveat), /does not certify a file is loaded/);
  await call(
    "blood_native_diagnostics",
    { path: "package.blood", text: 'Package { name: "wrong" }' },
    true,
  );
  await call("blood_native_diagnostics", { path: "../outside.blood", text: source }, true);
});

test("a mismatched compiler cannot serve native MCP diagnostics; local tools remain available", {
  timeout: 30_000,
}, async (t) => {
  const { root, write } = project(t);
  write("mode", "unsupported");
  const probe = join(root, "unsupported.mjs");
  writeFileSync(probe, `#!${process.execPath}\n${readFileSync("test/fixtures/compiler.mjs")}`, {
    mode: 0o700,
  });
  const { call } = await session(t, root, ["--blood", probe]);
  const native = await call("blood_native_diagnostics", { path: name }, true);
  assert.match(String(native.error), /expected Blood 0.0.30/);
  assert.equal((await call("blood_diagnostics", { path: name })).status, "clean");
});
