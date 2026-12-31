// Exercise actual workspace edits on the three Blood 0.0.28 starter programs.
// Only run the compiler on temporary copies of verified source files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Peer } from "../build/test/peer.js";

const starters = {
  "tour.blood": "783551c54cb3a654bb9f3676d390d22029d197c4a5be50fb5f6694a33da759db",
  "io.blood": "ee6589c606ec32c805037ae9e86222a25c7c3328c663ae86499542b0fb97b0fd",
  "top3.blood": "cfcd2659931183210cd7108551dbb5fd0401a58e0033c95fbbc96af285cf95cf",
};
const upstream = process.argv[2];
assert(upstream, "Pass the root of a Blood 0.0.28 checkout");
const {
  BLOOD_BIN: compiler,
  BLOODIER_EXECUTABLE: formatter,
  BLOOD_HIGHLIGHT_EXECUTABLE: highlighter,
} = process.env;
assert(compiler && isAbsolute(compiler), "Set BLOOD_BIN to an absolute path");
for (const tool of [formatter, highlighter]) if (tool) assert(isAbsolute(tool));

// The pinned inputs are LF only. JavaScript string offsets match the default
// UTF-16 wire encoding, so this client needs no server-side position helpers.
function offset(doc, { line, character }) {
  assert(Number.isInteger(line) && Object.hasOwn(doc.lines, line));
  assert(Number.isInteger(character) && character >= 0 && character <= doc.lines[line].length);
  return doc.starts[line] + character;
}

async function plan(cwd, docs) {
  const server = Peer.spawn(process.execPath, [resolve("dist/cli.js"), "--stdio"], { cwd });
  let accepted = 0;
  try {
    await server.initialize(
      { workspace: { workspaceEdit: { documentChanges: true } } },
      pathToFileURL(cwd).href,
    );
    for (const [uri, { text }] of docs) {
      server.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: "blood", version: 1, text },
      });
    }
    for (const [uri, doc] of docs) {
      for (const [line, source] of doc.lines.entries()) {
        for (const match of source.matchAll(/\b[A-Za-z_]\w*\b/g)) {
          const position = { line, character: match.index };
          const at = { textDocument: { uri }, position };
          const def = await server.request("textDocument/definition", at);
          const here = Array.isArray(def) ? def[0] : def;
          if (here?.uri !== uri || offset(doc, here.range.start) !== offset(doc, position))
            continue;
          const newName = (/^[A-Z]/.test(match[0]) ? "Probe" : "probe") + accepted;
          let edit;
          try {
            edit = await server.request("textDocument/rename", { ...at, newName });
          } catch (error) {
            if (error.code === -32803) continue; // Conservative refusal.
            throw error;
          }
          const batch = [];
          for (const { textDocument, edits } of edit.documentChanges) {
            const target = docs.get(textDocument.uri);
            assert(target && textDocument.version === 1, "Edit targeted an unknown snapshot");
            for (const { range, newText } of edits) {
              const start = offset(target, range.start);
              const end = offset(target, range.end);
              assert(start < end && newText.includes(newName));
              batch.push({ target, start, end, newText });
            }
          }
          assert(batch.some((e) => e.target === doc && e.start === offset(doc, position)));
          // Different declarations can share a field shorthand. Keep one
          // complete rename when two independent requests overlap.
          if (batch.some((e) => e.target.edits.some((p) => e.start < p.end && p.start < e.end)))
            continue;
          for (const { target, ...change } of batch) target.edits.push(change);
          accepted++;
        }
      }
    }
    await server.close();
  } finally {
    server.kill();
  }
  return accepted;
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "blood starters ")));
try {
  const options = {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, BLOOD_TOOLCHAIN: "local", BLOOD_NO_VERDICT_CACHE: "1" },
  };
  assert.match(execFileSync(compiler, ["--version"], options), /^blood 0\.0\.28 /);
  const docs = new Map();
  for (const [file, hash] of Object.entries(starters)) {
    const bytes = readFileSync(join(upstream, "skills/blood/examples", file));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), hash, file);
    const text = bytes.toString("utf8");
    const lines = text.split("\n");
    const starts = [0];
    for (const line of lines) starts.push(starts.at(-1) + line.length + 1);
    const path = join(root, file);
    writeFileSync(path, bytes);
    docs.set(pathToFileURL(path).href, { text, lines, starts, path, edits: [] });
  }
  writeFileSync(join(root, "package.blood"), 'Package { name: "demo" }\n');
  const accepted = await plan(root, docs);
  const edits = [...docs.values()].reduce((n, doc) => n + doc.edits.length, 0);
  // Review both changes in coverage and the native outcomes on upgrades.
  assert.deepEqual({ accepted, edits }, { accepted: 108, edits: 290 });
  console.log({ accepted, edits });
  function test(label) {
    if (highlighter) {
      for (const { path } of docs.values()) {
        const output = execFileSync(highlighter, ["--color=never", path], options);
        assert.equal(output, readFileSync(path, "utf8"));
      }
    }
    const report = execFileSync(
      compiler,
      ["--db", join(root, `.db-${label}`), "--no-color", "test", "--offline", "--engine", "native"],
      options,
    );
    assert.match(report, /\bexecuted=14 passed=14 failed=0 skipped=0 refused=0\b/);
    console.log(label, report.trim());
  }
  for (const name of ["original", "renamed"]) {
    if (name === "renamed") {
      for (const doc of docs.values()) {
        let text = doc.text;
        let limit = text.length;
        for (const { start, end, newText } of doc.edits.sort((a, b) => b.start - a.start)) {
          assert(end <= limit, "Overlapping edit ranges");
          text = text.slice(0, start) + newText + text.slice(end);
          limit = start;
        }
        writeFileSync(doc.path, text);
      }
    }
    test(name);
    if (formatter) {
      const files = Object.keys(starters);
      execFileSync(formatter, ["--no-config", "--write", ...files], options);
      execFileSync(formatter, ["--no-config", "--check", ...files], options);
      test(`${name}-formatted`);
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
