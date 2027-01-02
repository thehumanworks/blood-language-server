// Rebuild declarative editor metadata from the pinned Blood sources.
// The distribution contains this output and the corresponding MIT notice.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { initializeSyntax, parseSyntax } from "../dist/syntax.js";

const revision = "c28f09053cb2fdabfd3bd6ee6aa8222ad3614309";
const inventory = "b585581ab6a87b124b5c43f8edb71f9a95a4cab4ee9cb00bc9c95418d55a166e";
const output = new URL("../data/stdlib.json", import.meta.url);
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { check: { type: "boolean" }, map: { type: "string" } },
});
const [root] = positionals;
if (!root || positionals.length !== 1) {
  throw new Error(
    "Usage: npm run stdlib -- <Blood source root> [--check] [--map <compiler-map.json>]",
  );
}

const paths = readdirSync(join(root, "std"), { recursive: true })
  .filter(
    (file) => file.endsWith(".blood") && !file.endsWith("_tests.blood") && file !== "package.blood",
  )
  .map((file) => `std/${file}`)
  .sort();
const digest = createHash("sha256");
const files = {};
const names = new Map();

// Bare names and uppercase companions are relative to the lexical namespace.
// The standard library uses absolute names for its lowercase dotted paths.
function fullName(decl) {
  return decl.name.includes(".") && /^[a-z]/.test(decl.name)
    ? decl.name
    : `${decl.namespace || "std"}.${decl.name}`;
}

function visible(decl) {
  return !decl.private && !["namespace", "impl", "test", "prop"].includes(decl.kind);
}

function exported(decl) {
  return { ...decl, children: decl.children.filter(visible).map(exported) };
}

await initializeSyntax();
for (const path of paths) {
  const bytes = readFileSync(join(root, path));
  digest.update(`${createHash("sha256").update(bytes).digest("hex")}  ${path}\n`);
  const syntax = parseSyntax(bytes.toString("utf8"), { maxNodes: 800000, timeoutMs: 20000 });
  if (!syntax.complete)
    throw new Error(`${path} incomplete \n${JSON.stringify(syntax.diagnostics.slice(0, 3))}`);
  const declarations = [];
  for (const decl of syntax.declarations.filter(visible)) {
    const name = fullName(decl);
    if (name.startsWith("std.rt.")) continue;
    if (names.has(name))
      throw new Error(`Duplicate export ${name} in ${names.get(name)} and ${path}`);
    names.set(name, path);
    declarations.push(exported(decl));
  }
  if (declarations.length) files[path] = declarations;
}
assert.equal(digest.digest("hex"), inventory, `Expected unmodified Blood ${revision} sources`);

if (values.map) {
  const { sigs, skipped } = JSON.parse(readFileSync(values.map, "utf8"));
  assert.equal(skipped, 0);
  const expected = new Map(
    sigs
      .filter(({ kind, name }) => kind !== "impl" && !name.startsWith("std.rt."))
      .map(({ name, file }) => [name, file]),
  );
  const mismatch = [...new Set([...expected.keys(), ...names.keys()])].filter(
    (name) => expected.get(name) !== names.get(name),
  );
  if (mismatch.length)
    throw new Error(
      `${mismatch.length} names differ from Blood. First 10: ${mismatch.slice(0, 10).join(", ")}`,
    );
}
assert.equal(names.size, 6509, "Unexpected export count for Blood 0.0.30");
const data = `${JSON.stringify({ version: "0.0.30", revision, files })}\n`;
if (values.check) {
  if (data !== readFileSync(output, "utf8")) throw new Error("Rebuild data/stdlib.json");
} else {
  writeFileSync(output, data);
}
console.log(
  `${names.size} exports in ${Object.keys(files).length} files, ${Buffer.byteLength(data)} bytes`,
);
