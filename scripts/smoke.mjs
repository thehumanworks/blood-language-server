// npm run smoke builds the independent test client. Everything being exercised
// here is installed from the tarball into a fresh consumer outside the checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Peer } from "../build/test/peer.js";
import { checkMcp } from "./installed-mcp.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const cwd = mkdtempSync(join(tmpdir(), "blood consumer "));
try {
  const [archive] = JSON.parse(
    execFileSync("npm", ["pack", "--json", "--silent", "--pack-destination", cwd], {
      cwd: project,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
  console.log(`Packed ${archive.name} at ${archive.size} bytes, ${archive.unpackedSize} unpacked`);
  for (const name of [
    "@modelcontextprotocol/server",
    "@modelcontextprotocol/core",
    "@opentelemetry/api",
    "zod",
    "web-tree-sitter",
    "vscode-languageserver-protocol",
    "vscode-jsonrpc",
    "vscode-languageserver-types",
  ]) {
    assert(archive.bundled.includes(name), `Missing bundled dependency ${name}`);
    const license = name.startsWith("vscode-") ? "License.txt" : "LICENSE";
    assert(
      archive.files.some((file) => file.path === `node_modules/${name}/${license}`),
      `Missing ${name} license`,
    );
  }
  // npm install fixes executable bits on bins, which can hide a broken tarball.
  const cli = archive.files.find((file) => file.path === "dist/cli.js");
  assert(cli && (cli.mode & 0o111) === 0o111, "Packed CLI must be executable");
  writeFileSync(join(cwd, "package.json"), '{"private":true,"type":"module"}');
  execFileSync(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--omit=dev",
      "--no-audit",
      "--no-fund",
      "--offline",
      "--cache",
      join(cwd, "empty-cache"),
      `./${archive.filename}`,
    ],
    { cwd, stdio: "inherit" },
  );

  // Resolve /usr/bin/env node, with neither Blood nor a local toolchain on PATH.
  const bin = join(cwd, ".bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  const env = { PATH: bin, HOME: cwd };
  const text = "namespace smoke\n\npub fn answer() -> i64 { 42 }\n";
  const consumer = join(cwd, "consumer.mjs");
  writeFileSync(
    consumer,
    `
    import assert from "node:assert/strict";
    import { initializeSyntax, parseSyntax } from "blood-language-server";
    import { serveMcp } from "blood-language-server/mcp";
    assert.equal(typeof serveMcp, "function");
    await initializeSyntax();
    const syntax = parseSyntax(${JSON.stringify(text)});
    assert.equal(syntax.complete, true);
    assert(syntax.declarations.some(({name}) => name === "answer"));
  `,
  );
  execFileSync(process.execPath, [consumer], { cwd, env, stdio: "inherit", timeout: 15_000 });

  const command = join(cwd, "node_modules", ".bin", "blood-language-server");
  accessSync(command, constants.X_OK);
  await checkMcp(command, cwd, env, archive.version);
  const server = Peer.spawn(command, ["--stdio"], { cwd, env });
  try {
    const uri = pathToFileURL(join(cwd, "unsaved.blood")).href;
    const init = await server.initialize({}, pathToFileURL(cwd).href);
    assert(init.capabilities.documentSymbolProvider);
    assert(!init.capabilities.documentFormattingProvider);
    server.notify("textDocument/didOpen", {
      textDocument: { uri, version: 1, languageId: "blood", text },
    });
    const symbols = await server.request("textDocument/documentSymbol", { textDocument: { uri } });
    assert(symbols.some((symbol) => symbol.name === "answer" && symbol.location.uri === uri));
    await server.close();
    console.log(
      `Installed ${archive.id} passed public API, LSP and MCP checks on Node ${process.version}`,
    );
  } finally {
    server.kill();
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
