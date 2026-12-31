// Measure validated end-to-end SDK calls, including disk refreshes and
// subprocess startup. The formatter runs only in read-only preview mode.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { arch, cpus, loadavg, platform, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const {
  BLOOD_BIN: blood,
  BLOODIER_EXECUTABLE: bloodier,
  BLOOD_SERVER_EXECUTABLE: server,
} = process.env;
for (const program of [server, blood, bloodier]) if (program) assert(isAbsolute(program));
const root = realpathSync(mkdtempSync(join(tmpdir(), "blood-mcp-bench-")));
const path = "lib.blood";
const source = "namespace sample;\npub fn f(x: bool) -> bool { let unused = 1u64; x }\n";
const args = server ? [] : [fileURLToPath(new URL("../dist/cli.js", import.meta.url))];
args.push("--mcp", "--root", root);
if (blood) args.push("--blood", blood);
if (bloodier) args.push("--bloodier", bloodier);
const transport = new StdioClientTransport({
  command: server || process.execPath,
  args,
  cwd: root,
});
const client = new Client(
  { name: "blood-benchmark", version: "1" },
  { versionNegotiation: { mode: { pin: "2026-07-28" } } },
);
const report = {
  node: process.version,
  host: [platform(), arch(), cpus()[0]?.model],
  load: loadavg(),
  sourceBytes: Buffer.byteLength(source),
};

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert(!result.isError, JSON.stringify(result.content));
  assert(result.structuredContent);
  return result.structuredContent;
}

async function measure(samples, task) {
  const durations = [];
  for (let i = 0; i < samples; ++i) {
    const start = performance.now();
    await task(i);
    durations.push(performance.now() - start);
  }
  durations.sort((a, b) => a - b);
  const ms = (q) => Number(durations[Math.ceil(samples * q) - 1].toFixed(2));
  return { samples, medianMs: ms(0.5), p95Ms: ms(0.95), maxMs: ms(1) };
}

try {
  writeFileSync(join(root, "package.blood"), 'Package { name: "sample", src: "." }\n');
  writeFileSync(join(root, path), source);
  const start = performance.now();
  await client.connect(transport, { timeout: 15000 });
  await client.listTools();
  report.startAndListMs = Math.round(performance.now() - start);
  assert.equal((await call("blood_diagnostics", { path })).status, "clean");
  report.startThroughFirstCheckMs = Math.round(performance.now() - start);
  report.edits = await measure(40, async (index) => {
    const text = `${source}// ${index}\n${index % 2 ? "pub fn broken(" : ""}`;
    const reply = await call("blood_diagnostics", { path, text });
    assert.equal(reply.status, index % 2 ? "issues" : "clean");
    assert.equal(reply.scope, index % 2 ? "document" : "package");
  });
  if (blood) {
    report.lint = await measure(20, async () => {
      const reply = await call("blood_lint", { path });
      assert.equal(reply.status, "findings");
      assert(reply.findings.some((finding) => finding.rule === "unused_local"));
    });
  }
  if (bloodier) {
    report.preview = await measure(20, async () => {
      const reply = await call("blood_format", { path });
      assert(reply.changed && reply.formatted.includes("unused"));
    });
  }
  assert.equal(readFileSync(join(root, path), "utf8"), source);
  const rss = execFileSync("ps", ["-o", "rss=", "-p", String(transport.pid)], { encoding: "utf8" });
  report.finalServerRssMiB = Math.round(Number(rss) / 1024);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await client.close();
  rmSync(root, { recursive: true, force: true });
}
