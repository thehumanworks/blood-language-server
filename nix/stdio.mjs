// Exercise the installed server without a checkout or tools on PATH.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Peer } from "../build/test/peer.js";
import { checkMcp } from "../scripts/installed-mcp.mjs";

const [, , command, version] = process.argv;
const cwd = mkdtempSync(join(tmpdir(), "blood consumer "));
const env = { HOME: cwd, PATH: "" };
function run(args, status = 0) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 15000 });
  assert.equal(result.status, status, result.stderr);
  return result;
}
assert.equal(run(["--version"]).stdout.trim(), version);
assert.match(run(["--help"]).stdout, /--stdio/);
assert.match(run(["--blood", "relative"], 2).stderr, /absolute executable path/);
assert.equal(run(["--unknown"], 2).stdout, "");

await checkMcp(command, cwd, env, version);

const peer = Peer.spawn(command, ["--stdio"], { cwd, env });
try {
  const init = await peer.initialize({}, pathToFileURL(cwd).href);
  assert(!init.capabilities.documentFormattingProvider);
  const uri = pathToFileURL(join(cwd, "main.blood")).href;
  peer.notify("textDocument/didOpen", {
    textDocument: { uri, version: 1, languageId: "blood", text: "pub fn answer() -> i64 { 42 }\n" },
  });
  const symbols = await peer.request("textDocument/documentSymbol", { textDocument: { uri } });
  assert(symbols.some((symbol) => symbol.name === "answer" && symbol.location.uri === uri));
  await peer.close();
} finally {
  peer.kill();
}
