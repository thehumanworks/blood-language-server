// Generate distributable, immutable editor declarations. No runtime compiler, network or cache reads.
// npm run build && uv run scripts/package-pins.py <clean Blood v0.0.30 source> > pins.json
// node scripts/package-apis.mjs <same source> pins.json <release share/skill/pkg.sig> [--check]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { initializeSyntax, parseSyntax } from "../dist/syntax.js";

const [source, pinFile, sigFile, check] = process.argv.slice(2);
const pins = JSON.parse(readFileSync(pinFile, "utf8"));
const sigs = readFileSync(sigFile, "utf8");
assert.equal(
  createHash("sha256").update(sigs).digest("hex"),
  "fbe735802247aa46fb72a3025c3f0e9088b2e0c9afa8fe81f075ad2d17816f88",
);
const catalog = new Map();
let scope;
for (const line of sigs.split("\n")) {
  if (line.startsWith("# package ")) {
    scope = line.slice(10);
    if (!catalog.has(scope)) catalog.set(scope, new Map());
    continue;
  }
  const m =
    /^(?:(?:linear|shareable|extern) )*(fn|struct|enum|type|trait|service|const|layer|bundle) ((?:r#)?[\w.]+)/.exec(
      line,
    );
  // Trait implementations are not independent completion targets. Every
  // named signature must be parsed; fail if a new release adds a new spelling.
  if (m && scope) catalog.get(scope).set(m[2].replaceAll("r#", ""), m[1]);
  else if (line.trim() && !line.startsWith("#") && !/^impl(?:[ <])/.test(line))
    throw Error(`Unknown named release signature: ${line}`);
}
const output = [];
const emitted = new Set();
await initializeSyntax();
const names = new Set(Object.keys(pins));
const full = (d) =>
  d.name.includes(".") && /^[a-z]/.test(d.name)
    ? d.name
    : [d.namespace, d.name].filter(Boolean).join(".");
const publicChild = (d) => ({
  ...d,
  children: d.children.filter((c) => !c.private).map(publicChild),
});
for (const pkg of [...names].sort()) {
  const dir = join(source, pkg);
  const manifest = readFileSync(join(dir, "package.blood"), "utf8");
  const name =
    /^\s*name:\s*"([^"]+)"/m.exec(manifest)?.[1] ??
    /Package\s*\{\s*name:\s*"([^"]+)"/.exec(manifest)?.[1];
  const exported = catalog.get(name);
  if (!exported) continue;
  const files = {};
  for (const file of readdirSync(dir, { recursive: true }).sort()) {
    if (
      !file.endsWith(".blood") ||
      /(?:^|\/)(?:package|tests|[^/]+_(?:tests|spec))\.blood$/.test(file)
    )
      continue;
    let nested = false;
    for (let p = dirname(join(pkg, file)); p !== pkg; p = dirname(p))
      if (names.has(p)) {
        nested = true;
        break;
      }
    if (nested) continue;
    const bytes = readFileSync(join(dir, file), "utf8");
    const syntax = parseSyntax(bytes, { maxNodes: 800000, timeoutMs: 20000 });
    if (syntax.diagnostics.some((d) => d.code === "syntax.limit"))
      throw Error(`Incomplete source parse: ${join(pkg, file)}`);
    const decls = syntax.declarations
      .filter((d) => !d.private && exported.get(full(d)) === d.kind)
      .map(publicChild);
    if (decls.length) files[file] = decls;
  }
  // Inclusion filters alone cannot detect an accidentally dropped declaration.
  // Check the whole release surface, including qualified trait/service operations.
  const actual = new Set();
  function record(d, name) {
    actual.add(name);
    for (const c of d.children) record(c, `${name}.${c.name}`);
  }
  for (const decls of Object.values(files)) for (const d of decls) record(d, full(d));
  const missing = [...exported.keys()].filter((name) => !actual.has(name));
  assert.deepEqual(missing, [], `${name}: missing public declarations: ${missing.join(", ")}`);
  if (Object.keys(files).length) {
    assert(!emitted.has(name), `Duplicate package ${name}`);
    emitted.add(name);
    const compressed = gzipSync(JSON.stringify(files), { level: 9 }).toString("base64");
    output.push(JSON.stringify({ name, path: pkg, hash: pins[pkg], files: compressed }));
  }
}
assert.deepEqual([...emitted].sort(), [...catalog.keys()].sort(), "Missing release package");
const data = `${output.join("\n")}\n`;
const url = new URL("../data/packages.jsonl", import.meta.url);
if (check === "--check") {
  // Different zlib releases can encode the identical JSON with different bytes.
  const rows = readFileSync(url, "utf8").trimEnd().split("\n");
  assert.equal(rows.length, output.length);
  for (const [i, line] of rows.entries()) {
    const actual = JSON.parse(line),
      expected = JSON.parse(output[i]);
    assert.deepEqual(
      [actual.name, actual.path, actual.hash],
      [expected.name, expected.path, expected.hash],
    );
    assert(
      gunzipSync(Buffer.from(actual.files, "base64")).equals(
        gunzipSync(Buffer.from(expected.files, "base64")),
      ),
      expected.name,
    );
  }
} else writeFileSync(url, data);
console.log(`${output.length} locked first-party APIs, ${Buffer.byteLength(data)} bytes`);
