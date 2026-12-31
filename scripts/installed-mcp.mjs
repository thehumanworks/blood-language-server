// A small wire probe independent of the SDK. Installed packages must work
// without dev dependencies, even after the Nix installer prunes the client.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

export async function checkMcp(command, cwd, env, version, withCompiler = false) {
  const child = spawn(command, ["--mcp", "--root", cwd], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 15_000,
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
    assert.deepEqual(
      tools.map((tool) => tool.name),
      withCompiler ? ["blood_diagnostics", "blood_lint"] : ["blood_diagnostics"],
    );
    const result = await call(3, "tools/call", {
      name: "blood_diagnostics",
      arguments: { path: "unsaved.🩸", text: "pub fn broken(" },
    });
    assert(!result.isError);
    assert.equal(result.structuredContent.status, "issues");
    assert(result.structuredContent.diagnostics.some((issue) => issue.code.startsWith("syntax.")));
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    if (withCompiler) {
      const lint = await call(4, "tools/call", {
        name: "blood_lint",
        arguments: { path: "lib.blood" },
      });
      assert(!lint.isError, JSON.stringify(lint.content));
      assert.equal(lint.structuredContent.status, "findings");
      assert(lint.structuredContent.findings.some((issue) => issue.rule === "unused_local"));
    }
  } finally {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  }
}
