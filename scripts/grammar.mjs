// Keep generated C and SDK downloads out of the project tree.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Language, Parser } from "web-tree-sitter";

const grammar = join(import.meta.dirname, "../vendor/tree-sitter-blood");
const modulePath = join(grammar, "blood.wasm");
const lockPath = join(grammar, "wasm-lock.json");
const compiler = { treeSitter: "0.26.11", abi: 15, wasiSdk: 29 };
const sources = ["grammar.js", "tree-sitter.json", "src/scanner.c"];
const generated = ["src/parser.c", "src/tree_sitter/parser.h"];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const mode = process.argv[2];
assert(
  !mode || mode === "--write" || mode === "--verify",
  "Use --write, --verify, or no arguments",
);

function verify(directory, bytes, files) {
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  for (const [key, value] of Object.entries(compiler)) assert.equal(lock[key], value, key);
  for (const file of files) {
    assert.equal(digest(readFileSync(join(directory, file))), lock.inputs[file], file);
  }
  assert.equal(digest(bytes), lock.wasm, "Generated grammar differs from its lock");
  assert(
    bytes.equals(readFileSync(modulePath)),
    "Generated grammar differs from the vendored module",
  );
}

async function smoke(bytes) {
  await Parser.init();
  const language = await Language.load(bytes);
  assert.equal(language.abiVersion, compiler.abi);
  const parser = new Parser().setLanguage(language);
  const tree = parser.parse("/// ſ K\npub fn sample<T>(x: T) -> T ensures |y| y == x { x }");
  assert.equal(tree?.rootNode.hasError, false);
  assert.equal(tree.rootNode.lastNamedChild?.childForFieldName("body")?.type, "block");
  tree.delete();
  parser.delete();
  console.log("SHA256", digest(bytes));
}

if (mode === "--verify") {
  const bytes = readFileSync(modulePath);
  verify(grammar, bytes, sources);
  await smoke(bytes);
} else {
  const version = execFileSync("tree-sitter", ["--version"], { encoding: "utf8" });
  assert.equal(version.split(" ")[1]?.trim(), compiler.treeSitter);
  const dir = mkdtempSync(join(tmpdir(), "blood-grammar-"));
  try {
    for (const file of [...sources, "package.json"]) cpSync(join(grammar, file), join(dir, file));
    const run = (...args) => execFileSync("tree-sitter", args, { cwd: dir, stdio: "inherit" });
    run("generate", "--abi", String(compiler.abi));
    // The linker embeds this basename in the Wasm module name.
    const basename = "tree-sitter-blood.wasm";
    run("build", "--wasm", "--output", basename);
    const bytes = readFileSync(join(dir, basename));
    await smoke(bytes);
    const files = [...sources, ...generated];
    if (mode === "--write") {
      const inputs = Object.fromEntries(files.map((f) => [f, digest(readFileSync(join(dir, f)))]));
      writeFileSync(modulePath, bytes);
      writeFileSync(
        lockPath,
        `${JSON.stringify({ ...compiler, inputs, wasm: digest(bytes) }, null, 2)}\n`,
      );
    } else verify(dir, bytes, files);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
