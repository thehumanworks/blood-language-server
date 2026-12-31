// Measure full stdio round trips, including warm edits and background indexing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { arch, cpus, loadavg, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Peer } from "../build/test/peer.js";

const files = Number(process.argv[2] ?? 64);
const samples = Number(process.argv[3] ?? 40);
assert(Number.isInteger(files) && files >= 1 && files <= 512);
assert(Number.isInteger(samples) && samples >= 5 && samples <= 1000);
const root = realpathSync(mkdtempSync(join(tmpdir(), "blood bench ")));
const peer = Peer.spawn(process.execPath, ["dist/cli.js", "--stdio"]);
const start = performance.now();
const uri = pathToFileURL(join(root, "main.blood")).href;
const textDocument = { uri };
const method = (methodName, params = {}) =>
  peer.request(`textDocument/${methodName}`, { textDocument, ...params });
const result = {
  node: process.version,
  host: [platform(), arch(), cpus()[0]?.model],
  load: loadavg(),
  files,
  samples,
};
function rss() {
  const kb = Number(
    execFileSync("ps", ["-o", "rss=", "-p", String(peer.child.pid)], { encoding: "utf8" }),
  );
  return Math.round(kb / 1024);
}
function summary(times) {
  times.sort((a, b) => a - b);
  const ms = (q) => Number(times[Math.ceil(times.length * q) - 1].toFixed(2));
  return { medianMs: ms(0.5), p95Ms: ms(0.95), maxMs: ms(1) };
}
function library(i) {
  return (
    "namespace bench\n" +
    Array.from(
      { length: 64 },
      (_, n) => `pub fn calc_${i}_${n}(x: i64) -> i64 { x + ${n} }\n`,
    ).join("")
  );
}

try {
  let bytes = 0;
  const write = (name, text) => {
    writeFileSync(join(root, name), text);
    bytes += Buffer.byteLength(text);
  };
  write("package.blood", 'Package { name: "bench" }\n');
  for (let i = 0; i < files; i++) write(`lib-${i}.blood`, library(i));
  write("z.blood", "namespace bench\npub fn indexReady() {}\n");
  result.diskBytes = bytes;
  const prefix =
    "namespace bench\n/// Identity.\npub fn identity(x: i64) -> i64 { x }\npub fn use(x: i64) -> i64 { identity(x) }\n";
  const text = prefix + library(files) + library(files + 1);
  result.openBytes = Buffer.byteLength(text);
  await peer.initialize({}, pathToFileURL(root).href);
  result.initializeMs = Math.round(performance.now() - start);
  const t0 = performance.now();
  peer.notify("textDocument/didOpen", {
    textDocument: { uri, version: 1, languageId: "blood", text },
  });
  const position = { line: 3, character: 30 };
  const jobs = {
    hover: () => method("hover", { position }),
    completion: () => method("completion", { position }),
    signature: () => method("signatureHelp", { position: { line: 3, character: 37 } }),
    definition: () => method("definition", { position }),
    references: () => method("references", { position, context: { includeDeclaration: true } }),
    outline: () => method("documentSymbol"),
  };
  const first = await jobs.hover();
  assert(first);
  result.firstHoverMs = Math.round(performance.now() - t0);
  const during = [];
  for (let i = 0; i < 10; i++) {
    const t = performance.now();
    assert(await jobs.hover());
    during.push(performance.now() - t);
  }
  result.concurrentHover = summary(during);
  while (!(await peer.request("workspace/symbol", { query: "indexReady" })).length) {
    assert(performance.now() - t0 < 120000, "Workspace indexing timed out");
  }
  result.indexMs = Math.round(performance.now() - t0);
  result.indexedRssMiB = rss();
  result.warm = {};
  for (const [name, run] of Object.entries(jobs)) {
    const times = [];
    for (let i = 0; i <= samples; i++) {
      const t = performance.now();
      const response = await run();
      assert(response, `missing ${name}`);
      if (name === "completion") assert(response.items.some((item) => item.label === "identity"));
      if (name === "references") assert.equal(response.length, 2);
      if (i) times.push(performance.now() - t);
    }
    result.warm[name] = summary(times);
  }
  const edits = [];
  for (let i = 0; i < samples; i++) {
    const t = performance.now();
    peer.notify("textDocument/didChange", {
      textDocument: { uri, version: i + 2 },
      contentChanges: [
        {
          range: { start: { line: 1, character: 4 }, end: { line: 1, character: 5 } },
          text: i % 2 ? "I" : "i",
        },
      ],
    });
    const info = await jobs.hover();
    assert(info.contents.value.includes(i % 2 ? "Identity." : "identity."));
    edits.push(performance.now() - t);
  }
  result.editAndHover = summary(edits);
  result.afterEditsRssMiB = rss();
  await peer.close();
  console.log(JSON.stringify(result, null, 2));
} finally {
  peer.kill();
  rmSync(root, { recursive: true, force: true });
}
