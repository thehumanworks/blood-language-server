// Exercise Codex's own stdio MCP client without a login or model turn.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const {
  BLOOD_BIN: blood,
  BLOODIER_EXECUTABLE: bloodier,
  BLOOD_SERVER_EXECUTABLE: server,
} = process.env;
for (const path of [blood, bloodier, server]) {
  if (path) assert(isAbsolute(path), `Expected an absolute executable path: ${path}`);
}

const path = "lib.blood";
const source = "namespace sample;\npub fn f(x: bool) -> bool { let unused = 1u64; x }\n";

async function verify(root, call) {
  const file = join(root, path);
  const broken = await call("blood_diagnostics", { path, text: source.replace("}", "") });
  assert.equal(broken.status, "issues");
  assert(broken.diagnostics.some(({ code }) => code === "syntax.missing"));
  const saved = await call("blood_diagnostics", { path });
  assert.equal(saved.status, "clean");
  assert.deepEqual(saved.diagnostics, []);
  assert.equal(readFileSync(file, "utf8"), source);
  console.log("Codex MCP diagnostics passed for unsaved and saved text");
  const inspected = await call("blood_inspect", {
    path,
    position: { line: 1, character: source.split("\n")[1].lastIndexOf("x") },
    includeReferences: true,
  });
  assert.equal(inspected.status, "resolved");
  assert.equal(inspected.symbol.kind, "parameter");
  assert.equal(inspected.symbol.name, "x");
  assert.equal(inspected.symbol.definition.path, path);
  assert.equal(inspected.references.length, 1);
  console.log("Codex MCP inspection resolved a parameter and its use");

  if (blood) {
    const native = await call("blood_native_diagnostics", {
      path,
      text: source.replace(" x }", " 1 }"),
    });
    assert.equal(native.status, "issues");
    assert(native.diagnostics.some(({ code }) => code === "type_mismatch"));
    assert.equal(readFileSync(file, "utf8"), source);
    console.log("Codex MCP compiler diagnostics caught an unsaved type mismatch");
    const lint = await call("blood_lint", { path });
    assert.equal(lint.status, "findings");
    assert(lint.findings.some(({ rule }) => rule === "unused_local"));
    console.log("Codex MCP lint found unused_local");
  }
  if (bloodier) {
    const preview = await call("blood_format", { path });
    assert.equal(preview.changed, true);
    assert.notEqual(preview.formatted, source);
    assert.equal(readFileSync(file, "utf8"), source);

    const edited = source.replace("unused", "another");
    writeFileSync(file, edited);
    await call("blood_apply_format", { path, expected: preview.expected }, true);
    assert.equal(readFileSync(file, "utf8"), edited);
    const fresh = await call("blood_format", { path });
    assert.notEqual(fresh.formatted, edited);
    assert.match(fresh.formatted, /another/);
    await call("blood_apply_format", { path, expected: fresh.expected });
    assert.equal(readFileSync(file, "utf8"), fresh.formatted);
    console.log("Codex MCP formatting passed preview, stale refusal and apply");
  }
}

async function run(home) {
  const root = join(home, "sample");
  const temp = join(home, "tmp");
  mkdirSync(root);
  mkdirSync(temp);
  writeFileSync(join(root, "package.blood"), 'Package { name: "sample", src: "." }\n');
  writeFileSync(join(root, path), source);
  const args = server ? [] : [fileURLToPath(new URL("../dist/cli.js", import.meta.url))];
  args.push("--mcp", "--root", root);
  if (blood) args.push("--blood", blood);
  if (bloodier) args.push("--bloodier", bloodier, "--allow-write");
  writeFileSync(
    join(home, "config.toml"),
    `check_for_update_on_startup = false
# Keep any model connection prewarming local. The test never starts a turn.
model_provider = "localtest"
[model_providers.localtest]
name = "Local test"
base_url = "http://127.0.0.1:1/v1"
wire_api = "responses"
[analytics]
enabled = false
[mcp_servers.blood]
command = ${JSON.stringify(server || process.execPath)}
args = ${JSON.stringify(args)}
`,
  );
  const app = spawn("codex", ["app-server", "--stdio"], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, TMPDIR: temp },
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 60_000,
  });
  const closed = once(app, "close").catch((error) => [error]);
  const lines = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
  const send = (message) => app.stdin.write(`${JSON.stringify(message)}\n`);
  let id = 0;
  // One request at a time. Ignore interleaved startup and thread notifications.
  async function rpc(method, params) {
    send({ id: ++id, method, params });
    for (;;) {
      const { done, value } = await lines.next();
      if (done) throw Error(`Codex closed during ${method}: ${await closed}`);
      const reply = JSON.parse(value);
      if (reply.method || reply.id !== id) continue;
      if (reply.error) throw Error(`${method}: ${reply.error.message}`);
      return reply.result;
    }
  }
  try {
    await rpc("initialize", {
      clientInfo: { name: "blood-smoke", title: null, version: "1" },
      capabilities: null,
    });
    send({ method: "initialized" });
    const { thread } = await rpc("thread/start", { ephemeral: true });
    const threadId = thread.id;
    const { data } = await rpc("mcpServerStatus/list", { threadId, serverName: "blood" });
    assert.equal(
      data[0]?.runtimeStatus,
      "connected",
      data[0]?.toolsError ?? "Blood MCP unavailable",
    );
    await verify(root, async (tool, input, expectError = false) => {
      assert(data[0].tools[tool], `Codex did not discover ${tool}`);
      const result = await rpc("mcpServer/tool/call", {
        threadId,
        server: "blood",
        tool,
        arguments: input,
      });
      assert.equal(
        result.isError ?? false,
        expectError,
        `${tool}: ${JSON.stringify(result.content)}`,
      );
      return result.structuredContent;
    });
  } finally {
    app.stdin.end();
    await closed;
  }
}

const home = realpathSync(mkdtempSync(join(tmpdir(), "blood-codex-")));
try {
  await run(home);
} finally {
  rmSync(home, { recursive: true, force: true });
}
