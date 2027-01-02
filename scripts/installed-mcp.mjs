// A small wire probe independent of the SDK. Installed packages must work
// without dev dependencies, even after the Nix installer prunes the client.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export async function checkMcp(command, cwd, env, version, mode = "server") {
  assert(["server", "native", "agent"].includes(mode));
  const launcher = mode === "agent";
  const args = launcher ? ["--root", cwd, "--allow-write"] : ["--mcp", "--root", cwd];
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "inherit"],
    timeout: launcher ? 45_000 : 15_000,
    killSignal: "SIGKILL",
  });
  const closed = once(child, "close").catch((error) => [error]);
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  async function call(id, method, params) {
    send({ id, method, params });
    const { done, value } = await replies.next();
    assert(!done, `Installed server closed during ${method}`);
    const reply = JSON.parse(value);
    assert.equal(reply.jsonrpc, "2.0");
    assert.equal(reply.id, id);
    assert(!reply.error, value);
    return reply.result;
  }
  try {
    const init = await call(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "blood-installed-check", version: "1" },
    });
    assert.equal(init.protocolVersion, "2025-11-25");
    assert.equal(init.serverInfo.version, version);
    send({ method: "notifications/initialized" });
    const { tools } = await call(2, "tools/list", {});
    const expected = ["blood_diagnostics", "blood_inspect"];
    if (mode !== "server") expected.push("blood_native_diagnostics", "blood_lint");
    if (launcher) expected.push("blood_format", "blood_apply_format");
    assert.deepEqual(
      tools.map((tool) => tool.name),
      expected,
    );
    const result = await call(3, "tools/call", {
      name: "blood_diagnostics",
      arguments: { path: "unsaved.🩸", text: "pub fn broken(" },
    });
    assert(!result.isError);
    assert.equal(result.structuredContent.status, "issues");
    assert(result.structuredContent.diagnostics.some((issue) => issue.code.startsWith("syntax.")));
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    const inspect = await call(7, "tools/call", {
      name: "blood_inspect",
      arguments: {
        path: "probe.blood",
        text: "pub fn probe() {}",
        position: { line: 0, character: 7 },
      },
    });
    assert(!inspect.isError, JSON.stringify(inspect.content));
    assert.equal(inspect.structuredContent.status, "resolved");
    assert.equal(inspect.structuredContent.symbol.name, "probe");
    assert.equal(inspect.structuredContent.symbol.definition.path, "probe.blood");
    if (mode !== "server") {
      const native = await call(8, "tools/call", {
        name: "blood_native_diagnostics",
        arguments: { path: "draft.blood", text: "pub fn draft() -> i64 { true }" },
      });
      assert(!native.isError, JSON.stringify(native.content));
      assert.equal(native.structuredContent.status, "issues");
      assert(native.structuredContent.diagnostics.some((issue) => issue.code === "type_mismatch"));
      const lint = await call(4, "tools/call", {
        name: "blood_lint",
        arguments: { path: "lib.blood" },
      });
      assert(!lint.isError, JSON.stringify(lint.content));
      assert.equal(lint.structuredContent.status, "findings");
      assert(lint.structuredContent.findings.some((issue) => issue.rule === "unused_local"));
    }
    if (launcher) {
      const path = "lib.blood";
      const saved = () => readFileSync(join(cwd, path), "utf8");
      const before = saved();
      const preview = await call(5, "tools/call", { name: "blood_format", arguments: { path } });
      assert(!preview.isError, JSON.stringify(preview.content));
      assert(preview.structuredContent.changed);
      assert.equal(saved(), before);
      const apply = await call(6, "tools/call", {
        name: "blood_apply_format",
        arguments: { path, expected: preview.structuredContent.expected },
      });
      assert(!apply.isError, JSON.stringify(apply.content));
      assert(apply.structuredContent.changed);
      assert.equal(saved(), preview.structuredContent.formatted);
    }
  } finally {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  }
}
