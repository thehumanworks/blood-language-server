import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type {
  InitializeResult,
  PublishDiagnosticsParams,
  TextEdit,
} from "vscode-languageserver-protocol";
import { frame, Peer } from "./peer.js";

function start(t: TestContext, ...args: string[]): Peer {
  const peer = Peer.spawn(process.execPath, ["dist/cli.js", "--stdio", ...args]);
  t.after(() => peer.kill());
  return peer;
}

test("exit without shutdown fails even before initialization", async (t) => {
  const peer = start(t);
  peer.notify("exit");
  await peer.exited(1);
});

test("premature messages, duplicate initialization, invalid requests and orderly exit", async (t) => {
  const peer = start(t);
  peer.notify("textDocument/didOpen", {
    textDocument: { uri: "untitled:early", languageId: "blood", text: "pub fn (", version: 1 },
  });
  await assert.rejects(peer.request("shutdown"), { code: -32002 });
  const { capabilities } = await peer.initialize();
  assert.equal(capabilities.positionEncoding ?? "utf-16", "utf-16");
  assert(!capabilities.documentFormattingProvider);
  assert(!capabilities.semanticTokensProvider);
  assert(!capabilities.codeActionProvider);
  assert(capabilities.renameProvider);
  assert(capabilities.renameProvider === true || !capabilities.renameProvider.prepareProvider);
  await assert.rejects(peer.request("initialize", { processId: null, capabilities: {} }), {
    code: -32600,
  });
  await assert.rejects(peer.request("textDocument/hover", {}), { code: -32602 });
  peer.notify("$/experimental", {});
  peer.notify("example/notification");
  await assert.rejects(peer.request("$/experimental"), { code: -32601 });
  assert.equal(await peer.request("shutdown"), null);
  await assert.rejects(peer.request("workspace/symbol", { query: "" }), { code: -32600 });
  peer.notify("exit");
  await peer.exited(0);
  assert(!peer.notifications.some((n) => n.method === "textDocument/publishDiagnostics"));
});

test("fragmented Unicode and headers, coalesced requests, mixed IDs and parse recovery", async (t) => {
  const peer = start(t);
  const init = peer.response(0);
  const encoded = Buffer.concat([
    Buffer.from("Content-Type: application/vscode-jsonrpc; charset=utf8\r\n"),
    frame({
      jsonrpc: "2.0",
      method: "initialize",
      id: 0,
      params: {
        processId: null,
        capabilities: { general: { positionEncodings: ["unknown"] } },
        clientInfo: { name: "🌠é" },
        rootUri: null,
      },
    }),
  ]);
  const star = encoded.indexOf("🌠");
  let startAt = 0;
  for (const end of [1, encoded.indexOf("\r\n\r\n") + 3, star + 1, star + 3, encoded.length]) {
    peer.child.stdin.write(encoded.subarray(startAt, end));
    await setImmediate();
    startAt = end;
  }
  assert.equal(
    ((await init).result as InitializeResult).capabilities.positionEncoding ?? "utf-16",
    "utf-16",
  );
  peer.notify("initialized", {});

  const ids = [1, "1", "", "🌠é", -1];
  const malformed = peer.response(null);
  const replies = ids.map((id) => peer.response(id));
  peer.child.stdin.write(
    Buffer.concat([
      Buffer.from("Content-Length: 1\r\n\r\n{"),
      ...ids.map((id) => frame({ jsonrpc: "2.0", method: "unknown/request", id })),
    ]),
  );
  const [error, ...results] = await Promise.all([malformed, ...replies]);
  assert.equal(error?.error?.code, -32700);
  for (const reply of results) assert.equal(reply.error?.code, -32601);
  await peer.close();
});

// Delay the formatter until after the client sees that it has read the buffer.
// A stale job must never produce edits, even after reopening at the same version.
test("formatting, cancellation, ID reuse and close during an outstanding edit", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "blood format "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const command = join(root, "test formatter");
  const file = join(root, "main.blood");
  const ready = join(root, "ready");
  const release = join(root, "release");
  writeFileSync(
    command,
    `#!/usr/bin/env node
    const fs = require("node:fs");
    setTimeout(() => process.exit(1), 10_000).unref();
    const text = fs.readFileSync(0, "utf8");
    fs.writeFileSync(${JSON.stringify(ready)}, "");
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(release)})) return;
      clearInterval(timer);
      process.stdout.write(text.replace("fn  ", "fn "));
    }, 10);
  `,
    { mode: 0o755 },
  );
  const peer = start(t, "--bloodier", command);
  const { capabilities } = await peer.initialize({}, pathToFileURL(root).href);
  assert(capabilities.documentFormattingProvider);
  const textDocument = { uri: pathToFileURL(file).href };
  const open = (text: string) =>
    peer.notify("textDocument/didOpen", {
      textDocument: { ...textDocument, languageId: "blood", text, version: 1 },
    });
  const params = { textDocument, options: { tabSize: 2, insertSpaces: true } };
  const id = "formatter";
  function format() {
    return peer.request<TextEdit[] | null>("textDocument/formatting", params, id);
  }
  async function waitForStart() {
    const deadline = Date.now() + 5_000;
    while (!existsSync(ready)) {
      assert(Date.now() < deadline, `Formatter failed to start ${peer.stderr}`);
      await setTimeout(10);
    }
    rmSync(ready);
  }
  const text = "pub fn  before() {}\n";
  open(text);
  await Promise.all([
    assert.rejects(format(), { code: -32800 }),
    waitForStart().then(() => peer.notify("$/cancelRequest", { id })),
  ]);
  peer.notify("$/cancelRequest", { id });

  const [stale] = await Promise.all([
    format(),
    waitForStart().then(async () => {
      peer.notify("textDocument/didClose", { textDocument });
      open(text.replace("before", "after"));
      // A request serves as a barrier before allowing the subprocess to finish.
      await peer.request("textDocument/documentSymbol", { textDocument });
      writeFileSync(release, "");
    }),
  ]);
  assert.equal(stale, null);
  assert.deepEqual(await format(), [
    {
      range: { start: { line: 0, character: 7 }, end: { line: 0, character: 8 } },
      newText: "",
    },
  ]);
  assert(!existsSync(file));
  await peer.close();
});

test("folder changes clear the rejected alias report and retain the first overlay", async (t) => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "blood folders ")));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  mkdirSync(root);
  symlinkSync(root, join(parent, "alias"));
  const canonical = pathToFileURL(join(root, "main.blood")).href;
  const alias = pathToFileURL(join(parent, "alias", "main.blood")).href;
  writeFileSync(join(root, "package.blood"), 'Package { name: "demo" }');
  writeFileSync(join(root, "main.blood"), "pub fn disk() {}");
  const peer = start(t);
  await peer.initialize({ textDocument: { publishDiagnostics: { versionSupport: true } } });
  peer.notify("textDocument/didOpen", {
    textDocument: { uri: alias, languageId: "blood", text: "pub fn retained() {}", version: 1 },
  });
  peer.notify("textDocument/didOpen", {
    textDocument: { uri: canonical, languageId: "blood", text: "pub fn broken(", version: 17 },
  });
  const diagnostic = "textDocument/publishDiagnostics";
  await peer.nextNotification<PublishDiagnosticsParams>(
    diagnostic,
    (p) => p.uri === canonical && p.diagnostics.length > 0,
  );
  peer.notify("workspace/didChangeWorkspaceFolders", {
    event: { added: [{ uri: pathToFileURL(root).href, name: "project" }], removed: [] },
  });
  await peer.nextNotification<PublishDiagnosticsParams>(
    diagnostic,
    (p) => p.uri === canonical && p.diagnostics.length === 0,
  );
  assert.equal(
    await peer.request("textDocument/documentSymbol", { textDocument: { uri: canonical } }),
    null,
  );
  const symbols = await peer.request<{ name: string }[]>("textDocument/documentSymbol", {
    textDocument: { uri: alias },
  });
  assert.deepEqual(
    symbols.map((s) => s.name),
    ["retained"],
  );
  peer.notify("textDocument/didClose", { textDocument: { uri: canonical } });
  await peer.close();
});
